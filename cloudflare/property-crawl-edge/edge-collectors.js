// Pure ESM Edge-native collectors that run inside Cloudflare Workers Paid
// ($5/mo) and forward normalized batches to ORIGIN_URL /api/scrapers/run
// with action: 'ingest-batch', eliminating heavy external scraping from
// Vercel Hobby CPU budgets.

export const EDGE_COLLECTOR_SOURCES = Object.freeze([
  'detroit-dlba',
  'mecklenburg-tax',
  'hud',
  'servicelink',
]);

const DLBA_QUERY_URL =
  'https://services2.arcgis.com/qvkbeam7Wirps6zC/arcgis/rest/services/DLBA_Owned_Properties/FeatureServer/0/query';
const DLBA_STATUSES = [
  'Auction Structure For Sale',
  'Own It Now Structure For Sale',
  'Marketed Structure For Sale',
  'Renovation Programs Structure For Sale',
  'Auction Lot For Sale',
  'Own It Now Lot For Sale',
  'Create-a-Project For Sale',
];
const DLBA_STATUS_SET = new Set(DLBA_STATUSES);

const MECKLENBURG_BASE_URL =
  'https://meckags.mecklenburgcountync.gov/server/rest/services/TaxForeclosures/MapServer/0';
const MECKLENBURG_QUERY_URL = `${MECKLENBURG_BASE_URL}/query`;

const HUD_QUERY_URL =
  'https://egis.hud.gov/arcgis/rest/services/cpdmaps/HudSfReo/MapServer/1/query';

const SERVICELINK_LISTINGS_URL =
  'https://www.servicelinkauction.com/api/listingsvc/v1/Listings';

function cleanText(value, max = 1000) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function finiteCoord(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0 || n < min || n > max) return null;
  return n;
}

function positiveNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toTitleCase(value) {
  const s = cleanText(value);
  if (!s) return '';
  return s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function dateOnly(value) {
  const s = cleanText(value, 80);
  if (!s || !Number.isFinite(Date.parse(s))) return null;
  return new Date(s).toISOString().slice(0, 10);
}

export async function collectDetroitDlba({ maxRecords = 200, offset = 0, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(500, Math.floor(Number(maxRecords) || 200)));
  const pageSize = Math.min(100, target);
  const where = `inventory_status_socrata IN (${DLBA_STATUSES.map((s) => `'${s.replace(/'/g, "''")}'`).join(',')})`;
  const listings = [];
  const seen = new Set();
  let curOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let truncated = false;

  while (listings.length < target) {
    const url = new URL(DLBA_QUERY_URL);
    url.searchParams.set('where', where);
    url.searchParams.set('outFields', '*');
    url.searchParams.set('orderByFields', 'OBJECTID ASC');
    url.searchParams.set('resultOffset', String(curOffset));
    url.searchParams.set('resultRecordCount', String(Math.min(pageSize, target - listings.length)));
    url.searchParams.set('f', 'json');

    const res = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
    });
    if (!res.ok) throw new Error(`detroit-dlba upstream HTTP ${res.status}`);
    const payload = await res.json();
    if (payload?.error) throw new Error(payload.error.message || 'detroit-dlba ArcGIS error');
    const features = Array.isArray(payload?.features) ? payload.features : [];
    const nowIso = new Date().toISOString();

    for (const f of features) {
      const a = f?.attributes || f;
      if (!a) continue;
      const status = cleanText(a.inventory_status_socrata, 120);
      if (!DLBA_STATUS_SET.has(status)) continue;
      const parcelId = cleanText(a.parcel_id, 80).replace(/\.+$/, '');
      const address = cleanText(a.name, 240);
      if (!parcelId || !/^\d+\s+[A-Za-z0-9]/.test(address)) continue;
      const id = `detroit-dlba-${parcelId}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const propType = status === 'Create-a-Project For Sale'
        ? 'Commercial'
        : (/lot/i.test(status) ? 'Vacant Land' : 'Single Family');
      const sourceUrl = `https://buildingdetroit.org/properties/${encodeURIComponent(parcelId)}`;
      const lat = finiteCoord(a.latitude, -90, 90);
      const lng = finiteCoord(a.longitude, -180, 180);
      listings.push({
        id,
        source: 'detroit-dlba',
        address,
        city: 'Detroit',
        county: 'Wayne',
        state: 'MI',
        countyFips: '26163',
        apn: parcelId,
        lat,
        lng,
        propType,
        distressType: /auction/i.test(status) ? 'foreclosure_auction' : 'reo',
        auctionProgram: status,
        status: 'active',
        sourceUrl,
        raw: `Detroit Land Bank Authority — ${status} at ${address}, Detroit, MI (Parcel ${parcelId}).`,
        provenance: {
          origin: 'live',
          observed: true,
          publisher: 'Detroit Land Bank Authority',
          recordKind: 'source_record',
          recordId: parcelId,
          sourceUrl,
          observedAt: nowIso,
        },
        sourceObservedAt: nowIso,
      });
      if (listings.length >= target) break;
    }

    if (listings.length >= target && (payload?.exceededTransferLimit || features.length > 0)) {
      truncated = true;
      curOffset += features.length;
      break;
    }
    if (features.length === 0 || !payload?.exceededTransferLimit) {
      curOffset = 0;
      break;
    }
    curOffset += features.length;
  }

  return { listings, truncated, nextOffset: truncated ? curOffset : 0 };
}

export async function collectMecklenburgTax({ maxRecords = 200, offset = 0, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(500, Math.floor(Number(maxRecords) || 200)));
  const pageSize = Math.min(100, target);
  const listings = [];
  const seen = new Set();
  let curOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let truncated = false;

  while (listings.length < target) {
    const url = new URL(MECKLENBURG_QUERY_URL);
    url.searchParams.set('where', 'situs IS NOT NULL AND parcel_id IS NOT NULL');
    url.searchParams.set('outFields', '*');
    url.searchParams.set('returnGeometry', 'false');
    url.searchParams.set('resultOffset', String(curOffset));
    url.searchParams.set('resultRecordCount', String(Math.min(pageSize, target - listings.length)));
    url.searchParams.set('f', 'json');

    const res = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
    });
    if (!res.ok) throw new Error(`mecklenburg-tax upstream HTTP ${res.status}`);
    const payload = await res.json();
    if (payload?.error) throw new Error(payload.error.message || 'mecklenburg-tax ArcGIS error');
    const features = Array.isArray(payload?.features) ? payload.features : [];
    const nowIso = new Date().toISOString();

    for (const f of features) {
      const a = f?.attributes || f;
      if (!a) continue;
      const parcelId = cleanText(a.parcel_id, 80);
      const address = cleanText(a.situs, 240);
      const objectIdNum = Number(a.objectid ?? a.OBJECTID);
      if (!parcelId || !/^\d+\s+[A-Za-z0-9]/.test(address) || !Number.isInteger(objectIdNum) || objectIdNum <= 0) {
        continue;
      }
      const id = `mecklenburg-tax-${parcelId}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const city = toTitleCase(a.po_name) || 'Charlotte';
      const zip = cleanText(a.zip, 10).replace(/\D/g, '').slice(0, 5) || null;
      const assessed = positiveNum(a.assessed_value ?? a.total_value ?? a.tax_value);
      const beds = positiveNum(a.bedrooms);
      const baths = positiveNum(a.bathrooms ?? a.full_baths);
      const propLabel = `${cleanText(a.proplabel, 80)} ${cleanText(a.proptype, 80)}`;
      const propType = /land\s*only|vacant|lot/i.test(propLabel)
        ? 'Vacant Land'
        : (/commercial|industrial|retail|office/i.test(propLabel) ? 'Commercial' : 'Single Family');
      const sourceUrl = `${MECKLENBURG_BASE_URL}/${objectIdNum}`;
      const docUrl = /^https:\/\//i.test(cleanText(a.doc_path, 500)) ? cleanText(a.doc_path, 500) : null;
      const lat = finiteCoord(a.latitude ?? f?.geometry?.y, -90, 90);
      const lng = finiteCoord(a.longitude ?? f?.geometry?.x, -180, 180);

      listings.push({
        id,
        source: 'mecklenburg-tax',
        address,
        city,
        county: 'Mecklenburg',
        state: 'NC',
        zip,
        countyFips: '37119',
        apn: parcelId,
        lat,
        lng,
        propType,
        distressType: 'tax_sale',
        auctionProgram: 'Mecklenburg County Tax Foreclosure',
        status: 'active',
        assessed,
        beds: beds ? Math.trunc(beds) : null,
        baths,
        sourceUrl,
        raw: `Mecklenburg County Tax Collector — Foreclosure on ${address}, ${city}, NC (Parcel ${parcelId}).`,
        provenance: {
          origin: 'live',
          observed: true,
          publisher: 'Mecklenburg County Tax Collector',
          recordKind: 'source_record',
          recordId: parcelId,
          sourceUrl,
          observedAt: nowIso,
          ...(docUrl ? { sourceFacts: { documents: [{ kind: 'notice', url: docUrl, label: 'Tax foreclosure notice', observedAt: nowIso }], hasDocuments: true } } : {}),
        },
        sourceObservedAt: nowIso,
      });
      if (listings.length >= target) break;
    }

    if (listings.length >= target && (payload?.exceededTransferLimit || features.length > 0)) {
      truncated = true;
      curOffset += features.length;
      break;
    }
    if (features.length === 0 || !payload?.exceededTransferLimit) {
      curOffset = 0;
      break;
    }
    curOffset += features.length;
  }

  return { listings, truncated, nextOffset: truncated ? curOffset : 0 };
}

export async function collectHud({ maxRecords = 200, offset = 0, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(500, Math.floor(Number(maxRecords) || 200)));
  const pageSize = Math.min(100, target);
  const listings = [];
  const seen = new Set();
  let curOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let truncated = false;

  while (listings.length < target) {
    const url = new URL(HUD_QUERY_URL);
    url.searchParams.set('where', 'CASE_STEP_NUMBER = 6');
    url.searchParams.set('outFields', '*');
    url.searchParams.set('orderByFields', 'OBJECTID ASC');
    url.searchParams.set('resultOffset', String(curOffset));
    url.searchParams.set('resultRecordCount', String(Math.min(pageSize, target - listings.length)));
    url.searchParams.set('f', 'json');

    const res = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
    });
    if (!res.ok) throw new Error(`hud upstream HTTP ${res.status}`);
    const payload = await res.json();
    if (payload?.error) throw new Error(payload.error.message || 'hud ArcGIS error');
    const features = Array.isArray(payload?.features) ? payload.features : [];
    const nowIso = new Date().toISOString();

    for (const f of features) {
      const p = f?.attributes;
      if (!p || Number(p.CASE_STEP_NUMBER) !== 6 || !p.CASE_NUM || !p.ADDRESS) continue;
      const caseNum = cleanText(p.CASE_NUM, 40);
      if (!/^\d{3}-\d{6}$/.test(caseNum)) continue;
      const state = cleanText(p.STATE_CODE, 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(state)) continue;
      const city = cleanText(p.CITY, 120) || null;
      const rawZip = p.DISPLAY_ZIP_CODE == null ? '' : String(p.DISPLAY_ZIP_CODE).trim().replace(/\D/g, '').slice(0, 5);
      const zip = rawZip ? rawZip.padStart(5, '0') : null;
      const address = [cleanText(p.ADDRESS, 200), city, state, zip].filter(Boolean).join(', ');
      const lat = finiteCoord(p.MAP_LATITUDE ?? f?.geometry?.y, -90, 90);
      const lng = finiteCoord(p.MAP_LONGITUDE ?? f?.geometry?.x, -180, 180);
      const objectId = Number(p.OBJECTID);
      if (!Number.isInteger(objectId) || lat === null || lng === null) continue;
      const id = `HUD-${caseNum.replace(/[^a-zA-Z0-9-]/g, '')}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const sourceUrl = `${HUD_QUERY_URL}?${new URLSearchParams({ where: `CASE_NUM = '${caseNum}'`, outFields: '*', f: 'pjson' }).toString()}`;
      listings.push({
        id,
        source: 'hud',
        state,
        county: null,
        city,
        zip,
        address,
        lat,
        lng,
        propType: 'Single Family',
        plaintiff: 'U.S. Department of Housing and Urban Development',
        auctionProgram: 'HUD REO',
        lifecycleStatus: 'publicly_listed',
        status: 'active',
        sourceUrl,
        raw: JSON.stringify(f),
        provenance: {
          origin: 'live',
          observed: true,
          publisher: 'HUD eGIS — Single Family REO',
          recordId: caseNum,
          objectId,
          caseStepNumber: 6,
          observedStatus: 'publicly listed',
          coordinates: { lat, lng, origin: 'publisher_record', verification: 'source_extracted', sourceRecordUrl: sourceUrl, observedAt: nowIso },
        },
        sourceObservedAt: nowIso,
      });
      if (listings.length >= target) break;
    }

    if (listings.length >= target && (payload?.exceededTransferLimit || features.length > 0)) {
      truncated = true;
      curOffset += features.length;
      break;
    }
    if (features.length === 0 || !payload?.exceededTransferLimit) {
      curOffset = 0;
      break;
    }
    curOffset += features.length;
  }

  return { listings, truncated, nextOffset: truncated ? curOffset : 0 };
}

export async function collectServiceLink({ maxRecords = 200, continuationToken = null, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(300, Math.floor(Number(maxRecords) || 200)));
  const listings = [];
  const seen = new Set();
  let curToken = continuationToken ? String(continuationToken).trim() : null;
  let nextContinuationToken = null;
  let truncated = false;

  for (let page = 0; page < 3 && listings.length < target; page += 1) {
    const url = new URL(SERVICELINK_LISTINGS_URL);
    url.searchParams.set('limit', String(Math.min(100, target - listings.length)));
    if (curToken) url.searchParams.set('continuationToken', curToken);

    const res = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
    });
    if (!res.ok) throw new Error(`servicelink upstream HTTP ${res.status}`);
    const payload = await res.json();
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    const nowIso = new Date().toISOString();

    for (const r of rows) {
      const listingId = cleanText(r?.listingId, 160);
      if (!listingId || !/^[A-Za-z0-9][A-Za-z0-9_-]{2,159}$/.test(listingId)) continue;
      const prop = r?.propertyInfo || {};
      const state = cleanText(prop.state, 2).toUpperCase();
      const street = cleanText(prop.address || prop.streetAddress, 240);
      const city = cleanText(prop.city, 120);
      const zip = cleanText(prop.postalCode, 20);
      if (!street || !/^[A-Z]{2}$/.test(state)) continue;
      const address = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      const sourceUrl = cleanText(r?.listingUrl || r?.url || `https://www.servicelinkauction.com/property-details/${encodeURIComponent(listingId)}`, 500);
      const id = `servicelink:${listingId}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const openingBid = positiveNum(r?.openingBid) ?? positiveNum(r?.tpsOpenBid);
      const status = r?.listingStatus || {};
      const st = (status.isAuctionClosed === true || status.isInPostAuction === true)
        ? 'closed'
        : (status.isInAuction === true ? 'active' : ((status.isInPreAuction === true || status.isComingSoon === true) ? 'scheduled' : 'active'));
      const images = [];
      if (Array.isArray(r?.images)) {
        for (const img of r.images) {
          const u = cleanText(img?.mediaUrl || img?.fileUrl || img?.url || img?.thumbnailUrl, 600);
          if (u && /^https:\/\/(?:[^/]+\.)?servicelinkauction\.com\//i.test(u) && !images.includes(u)) {
            images.push(u);
          }
          if (images.length >= 12) break;
        }
      }
      const auctionProgram = cleanText(r?.auctionProgram, 120);
      const isTrustee = /(^|\b)tps(\b|$)|trustee/i.test(auctionProgram);
      const saleDate = isTrustee
        ? dateOnly(r?.foreclosureSaleDate)
        : dateOnly(r?.auctionRunInfo?.startDate) || dateOnly(r?.auctionRunInfo?.endDate);

      listings.push({
        id,
        source: 'servicelink',
        state,
        county: cleanText(prop.county, 150) || null,
        city: city || null,
        zip: zip || null,
        address,
        lat: finiteCoord(prop.latitude, -90, 90),
        lng: finiteCoord(prop.longitude, -180, 180),
        beds: positiveNum(prop.bedrooms),
        baths: positiveNum(prop.fullBathrooms),
        sqft: positiveNum(prop.squareFeet),
        openingBid,
        saleDate,
        auctionProgram: auctionProgram || null,
        status: st,
        photo: images[0] || null,
        images,
        sourceUrl,
        provenance: {
          origin: 'live',
          observed: true,
          recordKind: 'source_record',
          recordId: listingId,
          publisher: 'ServiceLink Auction',
          exactSourceUrl: sourceUrl,
          observedAt: nowIso,
        },
        sourceObservedAt: nowIso,
      });
      if (listings.length >= target) break;
    }

    nextContinuationToken = cleanText(payload?.continuationToken || payload?.nextContinuationToken, 2048) || null;
    if (!nextContinuationToken || rows.length === 0) {
      nextContinuationToken = null;
      truncated = false;
      break;
    }
    curToken = nextContinuationToken;
    truncated = listings.length >= target;
  }

  return { listings, truncated, nextContinuationToken };
}

async function readKvCursor(env, key) {
  if (!env?.EDGE_CACHE || typeof env.EDGE_CACHE.get !== 'function') return null;
  try {
    return await env.EDGE_CACHE.get(`edge_collect_cursor:${key}`, { type: 'json' });
  } catch {
    return null;
  }
}

async function writeKvCursor(env, key, value) {
  if (!env?.EDGE_CACHE || typeof env.EDGE_CACHE.put !== 'function') return;
  try {
    await env.EDGE_CACHE.put(`edge_collect_cursor:${key}`, JSON.stringify(value), { expirationTtl: 7 * 86400 });
  } catch {}
}

async function collectSingleSource(source, { env, maxRecords = 200, fetchImpl = fetch } = {}) {
  const cursor = await readKvCursor(env, source);
  if (source === 'detroit-dlba') {
    const out = await collectDetroitDlba({ maxRecords, offset: cursor?.offset || 0, fetchImpl });
    await writeKvCursor(env, source, { offset: out.nextOffset });
    return out;
  }
  if (source === 'mecklenburg-tax') {
    const out = await collectMecklenburgTax({ maxRecords, offset: cursor?.offset || 0, fetchImpl });
    await writeKvCursor(env, source, { offset: out.nextOffset });
    return out;
  }
  if (source === 'hud') {
    const out = await collectHud({ maxRecords, offset: cursor?.offset || 0, fetchImpl });
    await writeKvCursor(env, source, { offset: out.nextOffset });
    return out;
  }
  if (source === 'servicelink') {
    const out = await collectServiceLink({ maxRecords, continuationToken: cursor?.token || null, fetchImpl });
    await writeKvCursor(env, source, { token: out.nextContinuationToken });
    return out;
  }
  throw new Error(`Unsupported edge collector source: ${source}`);
}

export async function runEdgeCollection({
  source = 'all',
  env = {},
  maxRecords = 200,
  dryRun = false,
  fetchImpl = fetch,
} = {}) {
  const startedAt = Date.now();
  const requested = source === 'all' ? EDGE_COLLECTOR_SOURCES : [String(source || '').trim().toLowerCase()];
  for (const s of requested) {
    if (!EDGE_COLLECTOR_SOURCES.includes(s)) {
      return {
        ok: false,
        status: 400,
        error: `Unsupported edge collector source: ${s}`,
        supportedSources: EDGE_COLLECTOR_SOURCES,
      };
    }
  }

  const apiOrigin = String(env?.API_ORIGIN || env?.ORIGIN_URL || 'https://property-crawl-api.vercel.app').replace(/\/+$/, '');
  const token = String(env?.SCRAPER_ADMIN_TOKEN || env?.PROPERTY_OPERATOR_SECRET || '').trim();
  const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();

  if (!dryRun && !token) {
    return { ok: false, status: 503, error: 'SCRAPER_ADMIN_TOKEN not configured on edge worker' };
  }

  let totalCollected = 0;
  let totalIngested = 0;
  let lastOriginStatus = null;
  const perSource = [];

  for (const src of requested) {
    try {
      const collected = await collectSingleSource(src, { env, maxRecords, fetchImpl });
      const items = collected.listings || [];
      totalCollected += items.length;
      let ingestedForSource = 0;
      let originStatus = 200;

      if (!dryRun && items.length > 0) {
        for (let i = 0; i < items.length; i += 250) {
          const chunk = items.slice(i, i + 250);
          const res = await fetchImpl(`${apiOrigin}/api/scrapers/run`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              ...(edgeSecret ? { 'x-edge-secret': edgeSecret } : {}),
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ action: 'ingest-batch', source: src, listings: chunk }),
            signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(25_000) : undefined,
          });
          originStatus = res.status;
          lastOriginStatus = res.status;
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(body?.error || `ingest-batch HTTP ${res.status}`);
          }
          ingestedForSource += Number(body?.accepted) || 0;
        }
        totalIngested += ingestedForSource;
      }

      perSource.push({
        source: src,
        ok: true,
        collected: items.length,
        ingested: ingestedForSource,
        truncated: Boolean(collected.truncated),
        originStatus,
      });
    } catch (err) {
      perSource.push({
        source: src,
        ok: false,
        collected: 0,
        ingested: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const allFailed = perSource.length > 0 && perSource.every((r) => !r.ok);
  return {
    ok: !allFailed,
    status: allFailed ? 502 : 200,
    source,
    collected: totalCollected,
    ingested: totalIngested,
    originStatus: lastOriginStatus,
    durationMs: Date.now() - startedAt,
    perSource,
  };
}
