'use strict';

const BaseScraper = require('./base');
const { standardizeListingRecord } = require('./normalization');

const SOURCE_KEY = 'cuyahoga-landbank';
const PUBLISHER = 'Cuyahoga County Land Bank';
const LISTINGS_URL = 'https://cuyahogalandbank.org/all-available-properties/';
const DEFAULT_TIMEOUT_MS = 12_000;
const CUYAHOGA_COUNTY_FIPS = '39035';

const UNAVAILABLE_STATUS_RE = /pending\s+transfer|sold|closed|transferred|under\s+contract|withdrawn|demolished/i;

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripTagsAndNormalize(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCuyahogaStatus(statusText) {
  const clean = stripTagsAndNormalize(statusText);
  if (!clean) {
    return { skip: true, status: 'unknown', propType: 'Single Family', openingBid: null, statusText: '' };
  }
  if (UNAVAILABLE_STATUS_RE.test(clean)) {
    return { skip: true, status: 'sold', propType: 'Single Family', openingBid: null, statusText: clean };
  }

  const propType = /vacant\s+land|side\s*yard|lot/i.test(clean) ? 'Vacant Land' : 'Single Family';
  const status = /available\s+soon|underway/i.test(clean) ? 'scheduled' : 'active';

  let openingBid = null;
  const priceMatch = clean.match(/\$\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/);
  if (priceMatch) {
    const parsed = Number(priceMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0) {
      openingBid = parsed;
    }
  }

  return { skip: false, status, propType, openingBid, statusText: clean };
}

function extractParcelTableHtml(html) {
  const source = String(html || '');
  const byId = source.match(/<table\b[^>]*\bid\s*=\s*["']parcel-list-table["'][^>]*>([\s\S]*?)<\/table>/i);
  if (byId) return byId[1];

  const tables = [...source.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)];
  for (const match of tables) {
    if (match[1].includes('/property-detail/?parcel_id=')) {
      return match[1];
    }
  }
  return '';
}

function finalizeCuyahogaListing(listing, { cleanParcelId, distressType, auctionProgram }) {
  if (!listing) return null;
  listing.apn = cleanParcelId;
  listing.countyFips = CUYAHOGA_COUNTY_FIPS;
  listing.distressType = distressType;
  listing.auctionProgram = auctionProgram;
  return listing;
}

/**
 * Parse Cuyahoga Land Bank available-properties HTML table into canonical listings.
 */
function parseCuyahogaTableHtml(html, scraper = null) {
  const tableInner = extractParcelTableHtml(html);
  if (!tableInner) return [];

  const tbodyMatch = tableInner.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
  const rowsSource = tbodyMatch ? tbodyMatch[1] : tableInner;
  const trMatches = [...rowsSource.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];

  const listings = [];
  const seenIds = new Set();

  for (const tr of trMatches) {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)]
      .map((cell) => stripTagsAndNormalize(cell[1]));
    if (cells.length < 7) continue;

    const cleanParcelId = cells[0].replace(/\.+$/, '').trim();
    if (!cleanParcelId) continue;

    const streetNum = cells[1];
    const streetName = cells[2];
    const address = `${streetNum} ${streetName}`.replace(/\s+/g, ' ').trim();
    if (!/^\d+\s+[A-Za-z0-9]/.test(address)) continue;

    const city = cells[3] || 'Cleveland';
    const ward = cells[4];
    const datePosted = cells[5];
    const statusInfo = parseCuyahogaStatus(cells[6]);
    if (statusInfo.skip) continue;

    const id = `${SOURCE_KEY}-${cleanParcelId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const sourceUrl = `https://cuyahogalandbank.org/property-detail/?parcel_id=${encodeURIComponent(cleanParcelId)}`;
    const distressType = 'reo';
    const auctionProgram = statusInfo.statusText;
    const notes = `${PUBLISHER} — ${statusInfo.statusText}${datePosted ? ` (Posted ${datePosted})` : ''}.`;
    const raw = `${PUBLISHER} — Parcel ${cleanParcelId} at ${address}, ${city}, OH${ward ? ` (Ward ${ward})` : ''}${datePosted ? `, Posted ${datePosted}` : ''}, Status: ${statusInfo.statusText}.`;

    const preNormalized = {
      id,
      source: SOURCE_KEY,
      address,
      city,
      county: 'Cuyahoga',
      state: 'OH',
      countyFips: CUYAHOGA_COUNTY_FIPS,
      apn: cleanParcelId,
      propType: statusInfo.propType,
      distressType,
      auctionProgram,
      status: statusInfo.status,
      openingBid: statusInfo.openingBid,
      estLow: null,
      estHigh: null,
      sourceUrl,
      url: sourceUrl,
      notes,
      raw,
      provenance: {
        origin: 'live',
        observed: true,
        publisher: PUBLISHER,
        recordKind: 'source_record',
        recordId: cleanParcelId,
        sourceUrl,
      },
    };

    const rawPayload = {
      cells,
      parcelId: cleanParcelId,
      address,
      city,
      ward: ward || null,
      datePosted: datePosted || null,
      statusText: statusInfo.statusText,
      sourceUrl,
    };

    let listing = null;
    if (scraper && typeof scraper.standardize === 'function') {
      if (typeof scraper.captureRawPublisherRecord === 'function') {
        scraper.captureRawPublisherRecord(id, rawPayload);
      }
      listing = finalizeCuyahogaListing(scraper.standardize(preNormalized), {
        cleanParcelId,
        distressType,
        auctionProgram,
      });
      if (listing && scraper._publisherRecords) {
        scraper._publisherRecords.set(listing, rawPayload);
      }
    } else {
      listing = finalizeCuyahogaListing(standardizeListingRecord(preNormalized, { sourceKey: SOURCE_KEY }), {
        cleanParcelId,
        distressType,
        auctionProgram,
      });
    }

    if (listing) listings.push(listing);
  }

  return listings;
}

function parseOffsetCursor(cursor) {
  let raw = cursor;
  if (raw && typeof raw === 'object') {
    raw = raw.continuationToken
      ?? raw.nextContinuationToken
      ?? raw.nextCursor
      ?? raw.cursor
      ?? raw.offset
      ?? 0;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

class CuyahogaLandBankScraper extends BaseScraper {
  constructor(options = {}) {
    super({
      name: 'CuyahogaLandBankScraper',
      sourceKey: SOURCE_KEY,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? 2,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      random: options.random,
    });
    this.listingsUrl = options.listingsUrl || LISTINGS_URL;
    this.defaultMaxRecords = options.maxRecords
      ?? (process.env.VERCEL === '1' ? 60 : 500);
    this.lastRunReport = null;
    this._rawRecordsById = new Map();
    this._checkpoint = null;
  }

  setCheckpoint(checkpoint) {
    this._checkpoint = checkpoint ?? null;
    return this;
  }

  getCollectionScope() {
    return {
      endpoint: LISTINGS_URL,
      filters: { assetClass: 'real_estate', state: 'OH', program: 'land_bank' },
    };
  }

  standardize(raw) {
    return this.standardizeListing(raw);
  }

  captureRawPublisherRecord(id, payload) {
    if (id) {
      this._rawRecordsById.set(String(id), payload);
    }
    return payload;
  }

  getRawPublisherRecord(listing) {
    if (!listing) return null;
    if (typeof listing === 'string') {
      return this._rawRecordsById.get(listing) || null;
    }
    return this._publisherRecords.get(listing)
      || (listing.id ? this._rawRecordsById.get(listing.id) : null)
      || null;
  }

  async scrapeFeed(options = {}) {
    const requestedMax = Number(options.maxRecords ?? this.defaultMaxRecords);
    const maxRecords = Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : this.defaultMaxRecords;
    const deadlineAt = Number.isFinite(Number(options.deadlineAt)) ? Number(options.deadlineAt) : null;

    if (deadlineAt && Date.now() >= deadlineAt) {
      this.lastRunReport = {
        outcome: 'partial',
        scope: this.getCollectionScope(),
        pagesFetched: 0,
        recordsDiscovered: 0,
        recordsEmitted: 0,
        parsedListings: 0,
        recordsRejected: 0,
        failures: [],
        complete: false,
        fullSweepComplete: false,
        truncated: true,
        partialSweep: true,
        fixtureFallbackUsed: false,
      };
      return [];
    }

    const html = typeof this.executeWithRetry === 'function'
      ? await this.executeWithRetry(() => this.requestText(this.listingsUrl, { timeoutMs: this.timeoutMs }))
      : await this.requestText(this.listingsUrl, { timeoutMs: this.timeoutMs });
    const parsed = parseCuyahogaTableHtml(html, this);
    let offset = parseOffsetCursor(
      options.cursor ?? options.continuationToken ?? options.checkpoint ?? this._checkpoint,
    );
    if (offset >= parsed.length) {
      offset = 0;
    }
    const listings = parsed.slice(offset, offset + maxRecords);
    const hasMore = offset + listings.length < parsed.length;
    const nextOffset = hasMore ? offset + listings.length : 0;
    const nextToken = String(nextOffset);
    const truncated = hasMore;


    const partialSweep = hasMore ? true : offset > 0;
    const complete = hasMore ? false : offset === 0;
    const fullSweepComplete = hasMore ? false : offset === 0;
    this.lastRunReport = {
      outcome: complete ? (listings.length ? 'success' : 'empty') : 'partial',
      scope: this.getCollectionScope(),
      pagesFetched: 1,
      recordsDiscovered: parsed.length,
      recordsEmitted: listings.length,
      totalMatched: parsed.length,
      parsedListings: listings.length,
      recordsRejected: 0,
      failures: [],
      complete,
      fullSweepComplete,
      nextContinuationToken: nextToken,
      continuationToken: nextToken,
      nextCursor: nextToken,
      truncated,
      partialSweep,
      fixtureFallbackUsed: false,
    };

    return listings;
  }
}

const cuyahogaLandbank = new CuyahogaLandBankScraper();

module.exports = cuyahogaLandbank;
module.exports.CuyahogaLandBankScraper = CuyahogaLandBankScraper;
module.exports.parseCuyahogaTableHtml = parseCuyahogaTableHtml;
module.exports.parseCuyahogaStatus = parseCuyahogaStatus;
module.exports.SOURCE_KEY = SOURCE_KEY;
module.exports.LISTINGS_URL = LISTINGS_URL;
module.exports.CUYAHOGA_COUNTY_FIPS = CUYAHOGA_COUNTY_FIPS;
