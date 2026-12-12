'use strict';

const BaseScraper = require('./base');
const { standardizeListingRecord } = require('./normalization');

const SOURCE_KEY = 'detroit-dlba';
const PUBLISHER = 'Detroit Land Bank Authority';
const FEATURE_SERVER_QUERY_URL =
  'https://services2.arcgis.com/qvkbeam7Wirps6zC/arcgis/rest/services/DLBA_Owned_Properties/FeatureServer/0/query';
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_PAGE_SIZE = 100;
const WAYNE_COUNTY_FIPS = '26163';

const DLBA_FOR_SALE_STATUSES = Object.freeze([
  'Auction Structure For Sale',
  'Own It Now Structure For Sale',
  'Marketed Structure For Sale',
  'Renovation Programs Structure For Sale',
  'Auction Lot For Sale',
  'Own It Now Lot For Sale',
  'Create-a-Project For Sale',
]);

const FOR_SALE_STATUS_SET = new Set(DLBA_FOR_SALE_STATUSES);

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function cleanParcelIdValue(rawParcelId) {
  return normalizeText(rawParcelId).replace(/\.+$/, '');
}

function finiteCoord(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0 || num < min || num > max) return null;
  return num;
}

function resolvePropType(status) {
  if (status === 'Create-a-Project For Sale') return 'Commercial';
  if (/lot/i.test(status)) return 'Vacant Land';
  if (/structure/i.test(status)) return 'Single Family';
  return 'Single Family';
}

function buildWhereClause() {
  const quoted = DLBA_FOR_SALE_STATUSES.map((s) => `'${s.replace(/'/g, "''")}'`).join(',');
  return `inventory_status_socrata IN (${quoted})`;
}

function finalizeDlbaListing(listing, { cleanParcelId, distressType, auctionProgram }) {
  if (!listing) return null;
  listing.apn = cleanParcelId;
  listing.distressType = distressType;
  listing.auctionProgram = auctionProgram;
  return listing;
}

/**
 * Parse a single ArcGIS FeatureServer feature into a canonical listing object.
 * Returns null for non-for-sale statuses, missing parcel IDs, or invalid street addresses.
 */
function parseDlbaFeature(feature, scraper = null) {
  const attrs = feature && typeof feature === 'object'
    ? (feature.attributes && typeof feature.attributes === 'object' ? feature.attributes : feature)
    : null;
  if (!attrs) return null;

  const status = normalizeText(attrs.inventory_status_socrata);
  if (!FOR_SALE_STATUS_SET.has(status)) return null;

  const cleanParcelId = cleanParcelIdValue(attrs.parcel_id);
  if (!cleanParcelId) return null;

  const address = normalizeText(attrs.name);
  if (!/^\d+\s+[A-Za-z0-9]/.test(address)) return null;

  const id = `${SOURCE_KEY}-${cleanParcelId}`;
  const sourceUrl = `https://buildingdetroit.org/properties/${encodeURIComponent(cleanParcelId)}`;
  const neighborhood = normalizeText(attrs.neighborhood);
  const lat = finiteCoord(attrs.latitude, -90, 90);
  const lng = finiteCoord(attrs.longitude, -180, 180);
  const propType = resolvePropType(status);
  const distressType = /auction/i.test(status) ? 'foreclosure_auction' : 'reo';
  const notes = `${PUBLISHER} — ${status}${neighborhood ? ` (${neighborhood})` : ''}.`;
  const raw = `${PUBLISHER} — ${status} at ${address}, Detroit, MI (Parcel ${cleanParcelId})${neighborhood ? `, ${neighborhood}` : ''}.`;

  const preNormalized = {
    id,
    source: SOURCE_KEY,
    address,
    city: 'Detroit',
    county: 'Wayne',
    state: 'MI',
    countyFips: WAYNE_COUNTY_FIPS,
    apn: cleanParcelId,
    lat,
    lng,
    propType,
    distressType,
    auctionProgram: status,
    status: 'active',
    openingBid: null,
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

  const rawPayload = { feature: attrs, sourceUrl };
  if (scraper && typeof scraper.standardize === 'function') {
    if (typeof scraper.captureRawPublisherRecord === 'function') {
      scraper.captureRawPublisherRecord(id, rawPayload);
    }
    const listing = finalizeDlbaListing(scraper.standardize(preNormalized), {
      cleanParcelId,
      distressType,
      auctionProgram: status,
    });
    if (listing && scraper._publisherRecords) {
      scraper._publisherRecords.set(listing, rawPayload);
    }
    return listing;
  }

  return finalizeDlbaListing(standardizeListingRecord(preNormalized, { sourceKey: SOURCE_KEY }), {
    cleanParcelId,
    distressType,
    auctionProgram: status,
  });
}

class DetroitDlbaScraper extends BaseScraper {
  constructor(options = {}) {
    super({
      name: 'DetroitDlbaScraper',
      sourceKey: SOURCE_KEY,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? 2,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      random: options.random,
    });
    this.queryUrl = options.queryUrl || FEATURE_SERVER_QUERY_URL;
    this.defaultMaxRecords = options.maxRecords
      ?? (process.env.VERCEL === '1' ? 60 : 500);
    this.lastRunReport = null;
    this._rawRecordsById = new Map();
  }

  getCollectionScope() {
    return {
      endpoint: FEATURE_SERVER_QUERY_URL,
      filters: { assetClass: 'real_estate', state: 'MI', status: 'for_sale' },
      pageSize: DEFAULT_PAGE_SIZE,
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

  buildQueryUrl({ resultOffset = 0, resultRecordCount = DEFAULT_PAGE_SIZE } = {}) {
    const url = new URL(this.queryUrl);
    url.searchParams.set('where', buildWhereClause());
    url.searchParams.set('outFields', '*');
    url.searchParams.set('orderByFields', 'OBJECTID ASC');
    url.searchParams.set('resultOffset', String(Math.max(0, resultOffset)));
    url.searchParams.set('resultRecordCount', String(Math.max(1, resultRecordCount)));
    url.searchParams.set('f', 'json');
    return url.toString();
  }

  async scrapeFeed(options = {}) {
    const requestedMax = Number(options.maxRecords ?? this.defaultMaxRecords);
    const maxRecords = Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : this.defaultMaxRecords;
    const pageSize = Math.min(DEFAULT_PAGE_SIZE, maxRecords);
    const deadlineAt = Number.isFinite(Number(options.deadlineAt)) ? Number(options.deadlineAt) : null;

    const listings = [];
    const seenIds = new Set();
    let offset = 0;
    let pagesFetched = 0;
    let fetchedFeatures = 0;
    let skippedFeatures = 0;
    let truncated = false;

    while (listings.length < maxRecords) {
      if (deadlineAt && Date.now() >= deadlineAt) {
        truncated = true;
        break;
      }

      const remaining = maxRecords - listings.length;
      const count = Math.min(pageSize, remaining);
      const url = this.buildQueryUrl({ resultOffset: offset, resultRecordCount: count });
      const body = typeof this.executeWithRetry === 'function'
        ? await this.executeWithRetry(() => this.requestText(url, { timeoutMs: this.timeoutMs }))
        : await this.requestText(url, { timeoutMs: this.timeoutMs });
      const payload = JSON.parse(body);

      if (payload && payload.error) {
        const msg = payload.error.message || JSON.stringify(payload.error);
        throw new Error(`[DetroitDlbaScraper] ArcGIS query error: ${msg}`);
      }

      const features = Array.isArray(payload?.features) ? payload.features : [];
      pagesFetched += 1;
      fetchedFeatures += features.length;

      for (const feature of features) {
        const listing = parseDlbaFeature(feature, this);
        if (!listing) {
          skippedFeatures += 1;
          continue;
        }
        if (seenIds.has(listing.id)) continue;
        seenIds.add(listing.id);
        listings.push(listing);
        if (listings.length >= maxRecords) break;
      }

      if (listings.length >= maxRecords && (payload?.exceededTransferLimit || features.length >= count)) {
        truncated = true;
        break;
      }

      if (features.length < count || !payload?.exceededTransferLimit) {
        if (features.length === 0) break;
        if (!payload?.exceededTransferLimit && features.length < count) break;
      }

      offset += features.length;
      if (listings.length < maxRecords) {
        await this.crawlJitter({ minMs: 100, maxMs: 250 });
      }
    }

    const complete = !truncated;
    this.lastRunReport = {
      outcome: complete ? (listings.length ? 'success' : 'empty') : 'partial',
      scope: this.getCollectionScope(),
      pagesFetched,
      fetchedFeatures,
      recordsDiscovered: fetchedFeatures,
      recordsEmitted: listings.length,
      parsedListings: listings.length,
      recordsSkipped: skippedFeatures,
      skippedFeatures,
      recordsRejected: 0,
      failures: [],
      complete,
      fullSweepComplete: complete,
      truncated,
      partialSweep: truncated,
      fixtureFallbackUsed: false,
    };

    return listings;
  }
}

const detroitDlba = new DetroitDlbaScraper();

module.exports = detroitDlba;
module.exports.DetroitDlbaScraper = DetroitDlbaScraper;
module.exports.DLBA_FOR_SALE_STATUSES = DLBA_FOR_SALE_STATUSES;
module.exports.parseDlbaFeature = parseDlbaFeature;
module.exports.FEATURE_SERVER_QUERY_URL = FEATURE_SERVER_QUERY_URL;
