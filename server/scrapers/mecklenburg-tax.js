'use strict';

const BaseScraper = require('./base');
const { standardizeListingRecord } = require('./normalization');

const SOURCE_KEY = 'mecklenburg-tax';
const PUBLISHER = 'Mecklenburg County Tax Collector';
const FEATURE_SERVER_BASE_URL =
  'https://meckags.mecklenburgcountync.gov/server/rest/services/TaxForeclosures/MapServer/0';
const FEATURE_SERVER_QUERY_URL = `${FEATURE_SERVER_BASE_URL}/query`;
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_PAGE_SIZE = 100;
const MECKLENBURG_COUNTY_FIPS = '37119';

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function toTitleCase(value) {
  const clean = normalizeText(value);
  if (!clean) return '';
  return clean
    .toLowerCase()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function finiteCoord(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0 || num < min || num > max) return null;
  return num;
}

function positiveFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function positiveInteger(value) {
  const num = positiveFinite(value);
  if (num === null) return null;
  const intVal = Math.trunc(num);
  return intVal > 0 ? intVal : null;
}

function resolvePropType(proplabel, proptype) {
  const combined = `${normalizeText(proplabel)} ${normalizeText(proptype)}`;
  if (/land\s*only|vacant|lot/i.test(combined)) return 'Vacant Land';
  if (/commercial|industrial|retail|office/i.test(combined)) return 'Commercial';
  if (/multi[-\s]?family|duplex|triplex|apartment/i.test(combined)) return 'Multi-Family';
  if (/condo|townhouse|townhome/i.test(combined)) return 'Condo';
  return 'Single Family';
}

function safeHttpsDocumentUrl(rawDocPath) {
  if (rawDocPath === null || rawDocPath === undefined) return null;
  const cleaned = String(rawDocPath).trim();
  if (!cleaned || !/^https:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned.replace(/ /g, '%20'));
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatUsd(amount) {
  const num = positiveFinite(amount);
  if (num === null) return null;
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function finalizeMecklenburgListing(listing, {
  cleanParcelId,
  distressType,
  auctionProgram,
  assessedValue,
  beds,
  baths,
}) {
  if (!listing) return null;
  listing.apn = cleanParcelId;
  listing.countyFips = MECKLENBURG_COUNTY_FIPS;
  listing.distressType = distressType;
  listing.auctionProgram = auctionProgram;
  if (assessedValue !== null) {
    listing.assessed = assessedValue;
    listing.assessedValue = assessedValue;
  }
  if (beds !== null) listing.beds = beds;
  if (baths !== null) listing.baths = baths;
  return listing;
}

/**
 * Parse a single ArcGIS MapServer feature into a canonical listing object.
 * Returns null when parcel_id, street address (situs), or numeric objectid is missing.
 */
function parseMecklenburgFeature(feature, scraper = null) {
  const attrs = feature && typeof feature === 'object'
    ? (feature.attributes && typeof feature.attributes === 'object' ? feature.attributes : feature)
    : null;
  if (!attrs) return null;

  const cleanParcelId = normalizeText(attrs.parcel_id);
  if (!cleanParcelId) return null;

  const address = normalizeText(attrs.situs);
  if (!/^\d+\s+[A-Za-z0-9]/.test(address)) return null;

  const objectIdNum = Number(attrs.objectid ?? attrs.OBJECTID);
  if (!Number.isInteger(objectIdNum) || objectIdNum <= 0) return null;

  const id = `${SOURCE_KEY}-${cleanParcelId}`;
  const sourceUrl = `${FEATURE_SERVER_BASE_URL}/${objectIdNum}`;
  const documentUrl = safeHttpsDocumentUrl(attrs.doc_path);
  const city = toTitleCase(attrs.po_name) || 'Charlotte';
  const rawZip = normalizeText(attrs.zip);
  const zip = /^\d{5}$/.test(rawZip) ? rawZip : null;

  const lat = finiteCoord(attrs.latitude, -90, 90);
  const lng = finiteCoord(attrs.longitude, -180, 180);

  const proplabel = normalizeText(attrs.proplabel);
  const proptype = normalizeText(attrs.proptype);
  const propType = resolvePropType(proplabel, proptype);

  const attorney = normalizeText(attrs.attorney) || 'County';
  const distressType = 'tax_sale';
  const auctionProgram = `Tax Foreclosure (${attorney})`;

  const dueAmount = positiveFinite(attrs.due_amount);
  const assessedValue = positiveFinite(attrs.amt_totalvalue);
  const billCount = positiveInteger(attrs.bill_count);
  const beds = positiveInteger(attrs.num_bedrooms);
  const baths = positiveFinite(attrs.cnt_fullbaths);

  const dueLabel = formatUsd(dueAmount);
  const assessedLabel = formatUsd(assessedValue);
  const cityStateZip = `${city}, NC${zip ? ` ${zip}` : ''}`;

  const detailParts = [
    dueLabel ? `delinquent tax due ${dueLabel}` : null,
    billCount !== null ? `${billCount} tax bills` : null,
    `attorney ${attorney}`,
    proplabel ? `type ${proplabel}` : null,
    assessedLabel ? `assessed value ${assessedLabel}` : null,
  ].filter(Boolean);

  const notes = `${PUBLISHER} — ${auctionProgram}${dueLabel ? ` (Tax due ${dueLabel})` : ''}.`;
  const raw = `${PUBLISHER} Tax Foreclosure for Parcel ${cleanParcelId} at ${address}, ${cityStateZip}: ${detailParts.join(', ')}.`;

  const preNormalized = {
    id,
    source: SOURCE_KEY,
    address,
    city,
    county: 'Mecklenburg',
    state: 'NC',
    ...(zip ? { zip } : {}),
    countyFips: MECKLENBURG_COUNTY_FIPS,
    apn: cleanParcelId,
    lat,
    lng,
    propType,
    distressType,
    auctionProgram,
    status: 'active',
    openingBid: null,
    estLow: null,
    estHigh: null,
    ...(assessedValue !== null ? { assessed: assessedValue, assessedValue } : {}),
    ...(beds !== null ? { beds } : {}),
    ...(baths !== null ? { baths } : {}),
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
      ...(documentUrl ? { documentUrl } : {}),
    },
  };

  const rawPayload = { feature: attrs, sourceUrl, ...(documentUrl ? { documentUrl } : {}) };
  if (scraper && typeof scraper.standardize === 'function') {
    if (typeof scraper.captureRawPublisherRecord === 'function') {
      scraper.captureRawPublisherRecord(id, rawPayload);
    }
    const listing = finalizeMecklenburgListing(scraper.standardize(preNormalized), {
      cleanParcelId,
      distressType,
      auctionProgram,
      assessedValue,
      beds,
      baths,
    });
    if (listing && scraper._publisherRecords) {
      scraper._publisherRecords.set(listing, rawPayload);
    }
    return listing;
  }

  return finalizeMecklenburgListing(standardizeListingRecord(preNormalized, { sourceKey: SOURCE_KEY }), {
    cleanParcelId,
    distressType,
    auctionProgram,
    assessedValue,
    beds,
    baths,
  });
}

class MecklenburgTaxScraper extends BaseScraper {
  constructor(options = {}) {
    super({
      name: 'MecklenburgTaxScraper',
      sourceKey: SOURCE_KEY,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? 2,
      fetchImpl: options.fetchImpl,
      sleep: options.sleep,
      random: options.random,
    });
    this.queryUrl = options.queryUrl || FEATURE_SERVER_QUERY_URL;
    this.defaultMaxRecords = options.maxRecords
      ?? (process.env.VERCEL === '1' ? 60 : 1000);
    this.lastRunReport = null;
    this._rawRecordsById = new Map();
  }

  getCollectionScope() {
    return {
      endpoint: FEATURE_SERVER_QUERY_URL,
      filters: { assetClass: 'real_estate', state: 'NC', program: 'tax_foreclosure' },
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
    url.searchParams.set('where', 'situs IS NOT NULL AND parcel_id IS NOT NULL');
    url.searchParams.set('outFields', '*');
    url.searchParams.set('returnGeometry', 'false');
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
      const body = await this.requestText(url, { timeoutMs: this.timeoutMs });
      const payload = JSON.parse(body);

      if (payload && payload.error) {
        const msg = payload.error.message || JSON.stringify(payload.error);
        throw new Error(`[MecklenburgTaxScraper] ArcGIS query error: ${msg}`);
      }

      const features = Array.isArray(payload?.features) ? payload.features : [];
      pagesFetched += 1;
      fetchedFeatures += features.length;

      for (const feature of features) {
        const listing = parseMecklenburgFeature(feature, this);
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
      if (features.length === 0) break;
      if (!payload?.exceededTransferLimit && features.length < count) break;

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

const mecklenburgTax = new MecklenburgTaxScraper();

module.exports = mecklenburgTax;
module.exports.MecklenburgTaxScraper = MecklenburgTaxScraper;
module.exports.parseMecklenburgFeature = parseMecklenburgFeature;
module.exports.SOURCE_KEY = SOURCE_KEY;
module.exports.FEATURE_SERVER_QUERY_URL = FEATURE_SERVER_QUERY_URL;
module.exports.MECKLENBURG_COUNTY_FIPS = MECKLENBURG_COUNTY_FIPS;
