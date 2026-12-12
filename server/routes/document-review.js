'use strict';

/**
 * Document Review API Route
 * ==========================
 *
 * Thin HTTP wrapper over server/intelligence/document-review.js. The pure
 * module owns the state machine; this route owns:
 *   - resolving the document identifier from the URL / body
 *   - applying the review via the pure module
 *   - persisting decisions to a versioned file store
 *   - hydrating a pending queue from listing document evidence when the
 *     store has no explicit review yet (never invents documents)
 */

const {
  REVIEW_STATES,
  validateReviewInput,
  applyReview,
  normalizeReview,
  createPendingReview,
  filterByStatus,
  summarizeReviews,
} = require('../intelligence/document-review');
const { createDocumentReviewStore } = require('../intelligence/document-review-store');
const { defaultVault } = require('../storage/document-vault');
const { scanAllListings } = require('../db/listings-scan');
const { resolveOperatorToken } = require('../security/operator-token');
const { presentedRunToken, tokensMatch } = require('./scrapers');
const emailFeeds = require('../sources/email-feeds.json');
const canonicalizeEmailSourceKey = (source) => { const norm = String(source || '').trim().toLowerCase(); if (!norm || norm === 'email-notices' || norm === 'press-association-email' || norm === 'public-notices-email') return 'public-notices-email'; return norm; };
const FEED_CONFIG = emailFeeds.feeds || {};

const MAX_DOCUMENT_ID_LENGTH = 200;
const MAX_LISTING_ID_LENGTH = 200;
const MAX_BODY_BYTES = 32 * 1024;
// Seeds the review queue from the store's listings, newest sale date first.
//
// This read the first 500 rows of an arbitrarily-ordered store and called it
// hydration. Against 9,831 listings the queue was seeded from ~5% of the
// inventory and said nothing, so documents belonging to the other 9,331
// listings were simply never queued. HYDRATION_TOTAL_LIMIT already bounds the
// work; bounding the input as well only guaranteed which documents were the
// ones that got reviewed.
const HYDRATION_PER_LISTING_LIMIT = 20;
const HYDRATION_TOTAL_LIMIT = 200;

function requireOperator(req, res, env) {
  const configuredToken = resolveOperatorToken(env || process.env);
  if (!configuredToken) {
    res.status(503).json({
      error: 'Document review needs SCRAPER_ADMIN_TOKEN (or PROPERTY_OPERATOR_SECRET) on the API server.',
      requiredConfiguration: 'SCRAPER_ADMIN_TOKEN',
    });
    return false;
  }
  if (!tokensMatch(presentedRunToken(req), configuredToken)) {
    res.status(401).json({ error: 'Operator credential required for document review' });
    return false;
  }
  const role = String(req?.headers?.['x-pp-role'] || '').trim().toLowerCase();
  if (role === 'viewer' && !['GET', 'HEAD'].includes(String(req?.method || 'GET').toUpperCase())) {
    res.status(403).json({ error: 'Viewer role cannot modify document reviews' });
    return false;
  }
  return true;
}

let store = createDocumentReviewStore();
const inFlightPgLoads = new WeakMap();

async function ensureStoreLoaded(database, activeStore) {
  const pool = database && database.pool ? database.pool : activeStore?.pool;
  if (!pool || typeof activeStore?.loadPg !== 'function') return activeStore;
  if (!inFlightPgLoads.has(activeStore)) {
    const loadPromise = Promise.resolve()
      .then(() => activeStore.loadPg())
      .finally(() => {
        inFlightPgLoads.delete(activeStore);
      });
    inFlightPgLoads.set(activeStore, loadPromise);
  }
  await inFlightPgLoads.get(activeStore);
  return activeStore;
}

function getStore(database) {
  const pool = database && database.pool ? database.pool : null;
  if (pool && store.pool !== pool) {
    store = createDocumentReviewStore({ pool, storePath: store.storePath, env: process.env });
  }
  return store;
}

function cleanIdentifier(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function documentId(listingId, documentIndex, documentUrl) {
  // Documented format: `${listingId}~${documentIndex}~${documentUrl}`.
  // URL component is percent-encoded so the id stays a single path segment
  // on the Next proxy (`document-review(?:\/[^/]+)?`).
  const parts = [cleanIdentifier(listingId, MAX_LISTING_ID_LENGTH) || 'unknown'];
  if (Number.isInteger(documentIndex) && documentIndex >= 0) parts.push(String(documentIndex));
  if (typeof documentUrl === 'string' && documentUrl.trim()) {
    parts.push(encodeURIComponent(documentUrl.trim().slice(0, MAX_DOCUMENT_ID_LENGTH)));
  }
  return parts.join('~');
}

function decodeDocumentId(id) {
  const parts = String(id).split('~');
  const listingId = parts[0];
  const documentIndex = Number.isInteger(Number(parts[1])) ? Number(parts[1]) : null;
  let documentUrl = null;
  if (parts.length > 2) {
    try { documentUrl = decodeURIComponent(parts.slice(2).join('~')); } catch { documentUrl = parts.slice(2).join('~'); }
  }
  return { listingId, documentIndex, documentUrl };
}

function readJsonBody(req) {
  // server.js already awaits parseJsonBody(req) before routing; reuse req.body
  // instead of re-reading a consumed stream (that path deadlocks POST).
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  if (req.body === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const done = (body) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    // If the stream was already consumed and no body was attached, fail closed
    // rather than waiting forever for events that will never fire.
    if (req.readableEnded || req.complete) {
      done(req.body !== undefined ? req.body : {});
      return;
    }
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        req.socket.destroy();
        done(null);
      }
    });
    req.on('end', () => {
      if (!raw) return done({});
      try {
        done(JSON.parse(raw));
      } catch (_) {
        done(null);
      }
    });
    req.on('close', () => done(raw ? null : {}));
    req.on('error', () => done(null));
  });
}

function badRequest(res, error, code = 400) {
  return res.status(code).json({ error });
}

function safeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function documentContainers(listing) {
  const factDocuments = listing?.provenance?.sourceFacts?.documents;
  const mediaDocuments = listing?.provenance?.media?.documents;
  return [
    ...(Array.isArray(factDocuments) ? [{ path: 'provenance.sourceFacts.documents', documents: factDocuments }] : []),
    ...(Array.isArray(mediaDocuments) ? [{ path: 'provenance.media.documents', documents: mediaDocuments }] : []),
  ];
}

/**
 * Enumerate reviewable publisher documents on a listing.
 * Only real declared documents with a label or URL become queue candidates.
 * Duplicate (url+index) pairs across containers are collapsed.
 */
function enumerateListingDocuments(listing, perListingLimit = HYDRATION_PER_LISTING_LIMIT) {
  if (!listing?.id) return [];
  const out = [];
  const seen = new Set();
  for (const container of documentContainers(listing)) {
    for (let index = 0; index < container.documents.length && out.length < perListingLimit; index++) {
      const document = container.documents[index];
      if (!document || typeof document !== 'object' || Array.isArray(document)) continue;
      const url = safeHttpUrl(
        document.fileUrl || document.mediaUrl || document.url
        || document.documentUrl || document.documentURL || document.sourceUrl
      );
      const label = String(
        document.title || document.label || document.name
        || document.documentName || document.documentType || ''
      ).replace(/\s+/g, ' ').trim().slice(0, 200) || null;
      if (!url && !label) continue;
      const key = `${index}|${url || label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        listingId: String(listing.id),
        documentIndex: index,
        documentUrl: url,
        label,
        sourceField: `${container.path}[${index}]`,
        extractedAt: listing.sourceObservedAt || listing.provenance?.observedAt || null,
        rawText: document.rawText || null,
        evidenceSpans: document.evidenceSpans || null,
        confidenceScore: typeof document.confidenceScore === 'number' ? document.confidenceScore : null,
      });
    }
    if (out.length >= perListingLimit) break;
  }
  return out;
}

async function hydratePendingCandidates(database) {
  if (!database || typeof database.getListings !== 'function') return [];
  let listings = [];
  try {
    // sort:'date' walks newest first, so HYDRATION_TOTAL_LIMIT takes the most
    // recent listings rather than whichever ones happened to sort first.
    if (database.isPg) {
      const page = await database.getListings({ hasDocuments: true, limit: 1000, sort: 'date' });
      listings = page.listings || [];
    } else {
      const { pool } = await scanAllListings(database, {}, { pageSize: 1000, sort: 'date' });
      listings = pool;
    }
  } catch {
    return [];
  }
  const candidates = [];
  const known = new Set(store.map.keys());
  for (const listing of listings) {
    if (candidates.length >= HYDRATION_TOTAL_LIMIT) break;
    for (const doc of enumerateListingDocuments(listing)) {
      const id = documentId(doc.listingId, doc.documentIndex, doc.documentUrl);
      const altUrl = doc.documentUrl && /^https?:\/\/[^/]+\/$/.test(doc.documentUrl) ? doc.documentUrl.slice(0, -1) : null;
      const altId = altUrl ? documentId(doc.listingId, doc.documentIndex, altUrl) : null;
      if (!id || known.has(id) || (altId && known.has(altId))) continue;
      known.add(id);
      candidates.push({
        id,
        listingId: doc.listingId,
        documentIndex: doc.documentIndex,
        documentUrl: doc.documentUrl,
        label: doc.label,
        sourceField: doc.sourceField,
        review: createPendingReview({ extractedAt: doc.extractedAt }),
        hydration: 'listing-document',
        rawText: doc.rawText || listing.raw || null,
        extractedFields: {
          caseNumber: listing.provenance?.sourceFacts?.caseNumber || listing.caseNumber || listing.id,
          defendant: listing.defendant || null,
          plaintiff: listing.plaintiff || null,
          openingBid: listing.openingBid || null,
          judgmentAmount: listing.judgment || null,
          saleDate: listing.saleDate || null,
          apn: listing.apn || listing.provenance?.sourceFacts?.parcelId || null,
          confidenceScore: typeof doc.confidenceScore === 'number' && Number.isFinite(doc.confidenceScore) ? doc.confidenceScore : null,
          evidenceSpans: doc.evidenceSpans || {},
        },
      });
      if (candidates.length >= HYDRATION_TOTAL_LIMIT) break;
    }
  }
  return candidates;
}

async function handleDocumentReview(req, res, dependencies = {}) {
  const env = dependencies.env || process.env;
  const database = dependencies.database || require('../db/client');
  store = getStore(database);
  const url = new URL(req.url, 'http://localhost');
  const method = req.method;
  res.setHeader('Cache-Control', 'no-store');
  if (!requireOperator(req, res, env)) return;

  if (method === 'GET' && url.pathname === '/api/document-review') {
    await ensureStoreLoaded(database, store);
    const requestedStatus = url.searchParams.get('status');
    const hydrate = url.searchParams.get('hydrate') !== 'false';
    const stored = [...store.map.entries()].map(([id, record]) => ({
      rawText: record.rawText || null,
      extractedFields: record.extractedFields || null,
      updatedFields: record.updatedFields || null,
      reason: record.reason || null,
      reasons: record.reasons || null,
      id,
      ...normalizeReview(record),
      listingId: record.listingId || id.split('~')[0],
      documentIndex: Number.isInteger(record.documentIndex) ? record.documentIndex : null,
      documentUrl: record.documentUrl || null,
      contentHash: record.contentHash || null,
      hydration: 'store',
    }));

    let combined = stored;
    if (hydrate && (!requestedStatus || requestedStatus === 'pending')) {
      const candidates = await hydratePendingCandidates(database);
      const storedIds = new Set(stored.map((entry) => entry.id));
      combined = [
        ...candidates.filter((entry) => !storedIds.has(entry.id)),
        ...stored,
      ];
    }

    const requested = requestedStatus
      ? combined.filter((entry) => (entry.review?.status || entry.status) === requestedStatus)
      : combined;
    const statusPool = hydrate ? combined : stored;
    const summary = summarizeReviews(statusPool.map((entry) => entry.review || entry));
    return res.json({
      total: summary.total,
      byStatus: summary.byStatus,
      // A load that failed returns an empty list, which is indistinguishable
      // from "you have no reviews". Say so on the payload the user is already
      // looking at, and say where the unreadable bytes went.
      ...(store.loadError ? {
        storeError: store.loadError,
        ...(store.quarantined ? { storeQuarantinedTo: store.quarantined } : {}),
        ...(store.writesBlocked ? { writesBlocked: true } : {}),
      } : {}),
      reviews: await Promise.all(requested.map(async (entry) => {
        const review = normalizeReview(entry.review || entry);
        let rawText = entry.rawText || null;
        if (!rawText) {
          const vault = dependencies.vault || defaultVault;
          try {
            if (typeof vault.getDocument === 'function') {
              const doc = (await vault.getDocument(`reviews/${encodeURIComponent(entry.id)}.txt`))
                || (await vault.getDocument(`reviews/${encodeURIComponent(entry.listingId)}.txt`));
              if (doc?.data) rawText = doc.data.toString('utf8');
            }
          } catch (_) {}
        }
        let extractedFields = entry.extractedFields || null;
        if (entry.updatedFields && typeof entry.updatedFields === 'object') {
          extractedFields = extractedFields
            ? { ...extractedFields, ...entry.updatedFields }
            : { ...entry.updatedFields };
        }
        return {
          id: entry.id,
          listingId: entry.listingId,
          documentIndex: entry.documentIndex ?? null,
          documentUrl: entry.documentUrl ?? null,
          label: entry.label || null,
          reason: entry.reason || null,
          reasons: entry.reasons || null,
          review,
          contentHash: entry.contentHash || null,
          rawText: rawText || null,
          extractedFields: extractedFields || null,
          ...(entry.hydration ? { hydration: entry.hydration } : {}),
        };
      })),
      hydration: {
        enabled: Boolean(hydrate),
        storeCount: stored.length,
        pendingFromListings: combined.filter((e) => e.hydration === 'listing-document').length,
      },
    });
  }

  if (method === 'POST' && url.pathname === '/api/document-review') {
    const body = await readJsonBody(req);
    if (body === null) return badRequest(res, 'invalid JSON body', 400);
    const listingId = cleanIdentifier(body.listingId, MAX_LISTING_ID_LENGTH);
    if (!listingId) return badRequest(res, 'listingId is required');
    const id = documentId(listingId, body.documentIndex, body.documentUrl);
    if (!id) return badRequest(res, 'document id could not be derived');

    const previousRaw = store.pool && typeof store.getByIdPg === 'function'
      ? await store.getByIdPg(id)
      : (store.map.has(id) ? store.map.get(id) : null);
    const previous = previousRaw
      ? normalizeReview(previousRaw)
      : createPendingReview({ extractedAt: body.extractedAt });
    const result = applyReview(previous, body, {
      current: previous,
      expectedRevision: body.revision,
    });
    if (Array.isArray(result.errors) && result.errors.length) {
      const code = result.errors.find(e => e.startsWith('shape:')) ? 400
        : result.errors.find(e => e.includes('revision mismatch')) ? 409 : 422;
      return badRequest(res, result.errors.join('; '), code);
    }
    let contentHash = typeof body.contentHash === 'string' && /^[a-f0-9]{64}$/i.test(body.contentHash.trim())
      ? body.contentHash.trim().toLowerCase()
      : (typeof body.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(body.sha256.trim())
        ? body.sha256.trim().toLowerCase()
        : null);
    const rawContent = typeof body.documentContent === 'string' && body.documentContent.trim()
      ? body.documentContent
      : (typeof body.rawText === 'string' && body.rawText.trim() ? body.rawText : null);
    if (rawContent) {
      const vault = dependencies.vault || defaultVault;
      const receipt = await vault.putDocument(`reviews/${encodeURIComponent(id)}.txt`, rawContent, {
        contentType: 'text/plain',
        metadata: { listingId, documentId: id },
      });
      if (!contentHash && receipt?.sha256) contentHash = receipt.sha256;
    }
    const updatedFields = body.updatedFields && typeof body.updatedFields === 'object'
      ? body.updatedFields
      : (previousRaw?.updatedFields || null);
    let extractedFields = body.extractedFields || previousRaw?.extractedFields || null;
    if (updatedFields) {
      extractedFields = extractedFields ? { ...extractedFields, ...updatedFields } : { ...updatedFields };
    }
    const nextRecord = {
      rawText: rawContent || body.rawText || previousRaw?.rawText || null,
      extractedFields,
      updatedFields,
      ...result,
      listingId,
      documentIndex: Number.isInteger(body.documentIndex) ? body.documentIndex : null,
      documentUrl: typeof body.documentUrl === 'string' && body.documentUrl.trim()
        ? body.documentUrl.trim().slice(0, MAX_DOCUMENT_ID_LENGTH)
        : null,
      contentHash: contentHash || previousRaw?.contentHash || null,
      reason: previousRaw?.reason || body.reason || null,
      reasons: previousRaw?.reasons || body.reasons || null,
    };
    store.map.set(id, nextRecord);
    let persisted = false;
    if (store.pool && typeof store.upsertOnePg === 'function') {
      const expectedRev = previousRaw ? previous.revision : 0;
      const upsertResult = await store.upsertOnePg(id, nextRecord, expectedRev);
      if (upsertResult?.conflict) {
        if (previousRaw) store.map.set(id, previousRaw);
        else store.map.delete(id);
        return res.status(409).json({
          error: 'Document review was modified concurrently; reload and retry.',
          code: 'REVIEW_CONFLICT',
          id,
          listingId,
        });
      }
      persisted = Boolean(upsertResult?.ok);
    } else {
      persisted = typeof store.persistAsync === 'function'
        ? await store.persistAsync()
        : store.persist();
    }
    if (!persisted) {
      // Roll back the in-memory decision so GET cannot advertise durability
      // the durable backend never received.
      if (previousRaw) store.map.set(id, previousRaw);
      else store.map.delete(id);
      return res.status(503).json({
        error: 'Document review could not be persisted',
        id,
        listingId,
        contentHash: contentHash || previousRaw?.contentHash || null,
      reason: previousRaw?.reason || body.reason || null,
      reasons: previousRaw?.reasons || body.reasons || null,
      review: result,
        persisted: false,
        requiredConfiguration: 'writable document-review store (PostgreSQL or .cache)',
      });
    }
    let listingPacket = null;
    let savedListing = null;

    if (result.status === 'approved' && database) {
      const mergedFields = {
        ...(previousRaw?.extractedFields || {}),
        ...(body.extractedFields || {}),
        ...(updatedFields || {}),
      };
      const rawSnippet = rawContent || body.rawText || previousRaw?.rawText || '';
      const stateMatch = listingId.match(/email-notice-([a-z]{2})/i);
      const state = mergedFields.state || (stateMatch ? stateMatch[1].toUpperCase() : null);
      const feedInfo = FEED_CONFIG && state ? FEED_CONFIG[state] : null;
      const publisherName = feedInfo?.name || (state ? `${state} Press Association` : 'Public Notice Feed');
      const noticeUrl = body.documentUrl || previousRaw?.documentUrl || feedInfo?.portalUrl || null;
      const nowIso = new Date().toISOString();

      let existingListing = null;
      if (typeof database.getListingById === 'function') {
        try {
          existingListing = await database.getListingById(listingId);
        } catch (_) {}
      } else if (Array.isArray(database.inMemoryData?.listings)) {
        existingListing = database.inMemoryData.listings.find((l) => l.id === listingId);
      }

      const openingBid = Number(mergedFields.openingBid) > 0
        ? Number(mergedFields.openingBid)
        : (existingListing?.openingBid ?? null);
      const judgment = Number(mergedFields.judgmentAmount || mergedFields.judgment) > 0
        ? Number(mergedFields.judgmentAmount || mergedFields.judgment)
        : (existingListing?.judgment ?? null);

      listingPacket = {
        id: listingId,
        source: canonicalizeEmailSourceKey(existingListing?.source || previousRaw?.source || 'public-notices-email'),
        state: existingListing?.state || state,
        county: mergedFields.county || existingListing?.county || null,
        city: mergedFields.city || existingListing?.city || null,
        zip: mergedFields.zip || existingListing?.zip || null,
        address: mergedFields.address || mergedFields.property_address || existingListing?.address || '',
        apn: mergedFields.apn || existingListing?.apn || null,
        openingBid,
        judgment,
        saleDate: mergedFields.saleDate || existingListing?.saleDate || null,
        plaintiff: mergedFields.plaintiff || mergedFields.plaintiff_or_seller || existingListing?.plaintiff || null,
        defendant: mergedFields.defendant || existingListing?.defendant || null,
        status: existingListing?.status || 'scheduled',
        sourceUrl: existingListing?.sourceUrl || noticeUrl,
        raw: rawSnippet || existingListing?.raw || null,
        sourceObservedAt: existingListing?.sourceObservedAt || previousRaw?.extractedAt || body.extractedAt || nowIso,
        provenance: {
          ...(existingListing?.provenance || {}),
          origin: existingListing?.provenance?.origin || 'email_notice',
          observed: true,
          operatorReviewed: true,
          reviewedBy: result.reviewer || body.reviewer || 'operator',
          reviewedAt: result.reviewedAt || nowIso,
          reviewNotes: result.notes || body.notes || null,
          reviewStatus: 'approved',
          publisher: existingListing?.provenance?.publisher || publisherName,
          recordId: listingId,
          observedAt: existingListing?.provenance?.observedAt || previousRaw?.extractedAt || body.extractedAt || nowIso,
          exactSourceUrl: existingListing?.provenance?.exactSourceUrl || noticeUrl,
          sourceFacts: {
            ...(existingListing?.provenance?.sourceFacts || {}),
            caseNumber: mergedFields.caseNumber || existingListing?.provenance?.sourceFacts?.caseNumber || null,
            parcelId: mergedFields.apn || existingListing?.provenance?.sourceFacts?.parcelId || null,
            documents: [
              ...(existingListing?.provenance?.sourceFacts?.documents || []),
            ],
          },
        },
      };

      const docIndex = Number.isInteger(body.documentIndex) ? body.documentIndex : 0;
      const docEvidence = {
        title: `Statutory Legal Notice Evidence - ${mergedFields.caseNumber || listingId}`,
        url: noticeUrl,
        rawText: rawSnippet || null,
        evidenceSpans: mergedFields.evidenceSpans || {},
        confidenceScore: typeof mergedFields.confidenceScore === 'number' ? mergedFields.confidenceScore : 1.0,
        reviewStatus: 'approved',
        reviewer: result.reviewer || body.reviewer || 'operator',
        reviewedAt: result.reviewedAt || nowIso,
        notes: result.notes || body.notes || null,
      };

      if (listingPacket.provenance.sourceFacts.documents.length > docIndex) {
        listingPacket.provenance.sourceFacts.documents[docIndex] = {
          ...listingPacket.provenance.sourceFacts.documents[docIndex],
          ...docEvidence,
        };
      } else {
        listingPacket.provenance.sourceFacts.documents.push(docEvidence);
      }

      try {
        if (typeof database.createListing === 'function') {
          savedListing = await database.createListing(listingPacket);
        } else if (typeof database.upsertListing === 'function') {
          savedListing = await database.upsertListing(listingPacket);
        }
      } catch (saveErr) {
        console.warn('[document-review] Listing creation/update on approval warning:', saveErr.message);
      }
    }

    return res.status(200).json({
      id,
      listingId,
      documentIndex: body.documentIndex,
      documentUrl: body.documentUrl || null,
      contentHash: contentHash || previousRaw?.contentHash || null,
      reason: previousRaw?.reason || body.reason || null,
      reasons: previousRaw?.reasons || body.reasons || null,
      review: result,
      persisted,
      updatedFields: updatedFields || undefined,
      extractedFields: extractedFields || undefined,
      listing: savedListing || listingPacket || undefined,
    });
  }

  if (method === 'GET' && url.pathname.startsWith('/api/document-review/')) {
    let tail = '';
    try {
      tail = decodeURIComponent(url.pathname.slice('/api/document-review/'.length)).trim();
    } catch {
      return badRequest(res, 'invalid document id encoding');
    }
    if (!tail) return badRequest(res, 'document id is required');
    const record = store.pool && typeof store.getByIdPg === 'function'
      ? await store.getByIdPg(tail)
      : (store.map.has(tail) ? store.map.get(tail) : null);
    if (!record) return res.status(404).json({ error: 'review not found' });
    const vault = dependencies.vault || defaultVault;
    let vaultDocument = null;
    try {
      const archived = await vault.getDocument(`reviews/${encodeURIComponent(tail)}.txt`);
      if (archived) {
        const expectedHash = record.contentHash || null;
        vaultDocument = {
          key: archived.key,
          content: archived.data.toString('utf8'),
          sha256: archived.sha256,
          size: archived.size,
          storedAt: archived.storedAt,
          verified: expectedHash ? archived.sha256 === expectedHash : true,
        };
      }
    } catch (_) {}
    return res.json({
      id: tail,
      listingId: record.listingId || tail.split('~')[0],
      documentIndex: Number.isInteger(record.documentIndex) ? record.documentIndex : null,
      documentUrl: record.documentUrl || null,
      review: normalizeReview(record),
      contentHash: record.contentHash || null,
      ...(vaultDocument ? { vaultDocument, documentContent: vaultDocument.content } : {}),
      rawText: record.rawText || vaultDocument?.content || null,
      extractedFields: record.extractedFields || null,
      updatedFields: record.updatedFields || null,
      reason: record.reason || null,
      reasons: record.reasons || null,
      hydration: 'store',
    });
  }

  return res.status(405).json({ error: 'Method not allowed', method, allowed: ['GET', 'POST'] });
}

// Test helpers
function _resetForTests(options = {}) {
  if (options.storePath !== undefined || options.env || options.pool !== undefined) {
    store = createDocumentReviewStore({
      ...(options.storePath !== undefined ? { storePath: options.storePath } : {}),
      ...(options.pool !== undefined ? { pool: options.pool } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    return store.map.size === 0;
  }
  store.map.clear();
  return store.reset() || store.map.size === 0;
}

function _getStore() {
  return store;
}

module.exports = (req, res) => handleDocumentReview(req, res);
module.exports.handleDocumentReview = handleDocumentReview;
module.exports.REVIEW_STATES = REVIEW_STATES;
module.exports._resetForTests = _resetForTests;
module.exports._getStore = _getStore;
module.exports.getStore = getStore;
Object.defineProperty(module.exports, '_store', {
  enumerable: true,
  get() { return store.map; },
});
module.exports.enumerateListingDocuments = enumerateListingDocuments;
module.exports.documentId = documentId;
module.exports.decodeDocumentId = decodeDocumentId;
