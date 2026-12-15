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
const HUD_FALLBACK_QUERY_URL =
  'https://services.arcgis.com/VTyQ9soqVukalItT/arcgis/rest/services/SF_REO/FeatureServer/0/query';
const DEFAULT_HUD_STATES = Object.freeze(['OH', 'NJ']);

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

function nonNegativeNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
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

function safeHttpsDocUrl(raw) {
  const cleaned = cleanText(raw, 500).replace(/ /g, '%20');
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function resolveHudStates(statesOpt, env) {
  if (Array.isArray(statesOpt) && statesOpt.length > 0) {
    const list = statesOpt.map((s) => cleanText(s, 2).toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s));
    if (list.length > 0) return list;
  }
  const rawEnv = cleanText(env?.HUD_EDGE_STATES, 200);
  if (rawEnv) {
    const list = rawEnv.split(',').map((s) => cleanText(s, 2).toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s));
    if (list.length > 0) return list;
  }
  return [...DEFAULT_HUD_STATES];
}

export async function collectDetroitDlba({ maxRecords = 200, offset = 0, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(500, Math.floor(Number(maxRecords) || 200)));
  const pageSize = Math.min(100, target);
  const where = `inventory_status_socrata IN (${DLBA_STATUSES.map((s) => `'${s.replace(/'/g, "''")}'`).join(',')})`;
  const listings = [];
  const seen = new Set();
  let curOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let truncated = false;
  let activeHudQueryUrl = HUD_QUERY_URL;

  while (listings.length < target) {
    const requestCount = Math.min(pageSize, target - listings.length);
    const url = new URL(DLBA_QUERY_URL);
    url.searchParams.set('where', where);
    url.searchParams.set('outFields', '*');
    url.searchParams.set('orderByFields', 'OBJECTID ASC');
    url.searchParams.set('resultOffset', String(curOffset));
    url.searchParams.set('resultRecordCount', String(requestCount));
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
    let processedInPage = 0;

    for (const f of features) {
      processedInPage += 1;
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
      curOffset += processedInPage;
      break;
    }
    if (features.length === 0 || (features.length < requestCount && !payload?.exceededTransferLimit)) {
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
  let activeHudQueryUrl = HUD_QUERY_URL;

  while (listings.length < target) {
    const requestCount = Math.min(pageSize, target - listings.length);
    const url = new URL(MECKLENBURG_QUERY_URL);
    url.searchParams.set('where', 'situs IS NOT NULL AND parcel_id IS NOT NULL');
    url.searchParams.set('outFields', '*');
    url.searchParams.set('returnGeometry', 'false');
    url.searchParams.set('resultOffset', String(curOffset));
    url.searchParams.set('resultRecordCount', String(requestCount));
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
    let processedInPage = 0;

    for (const f of features) {
      processedInPage += 1;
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
      const rawZip = cleanText(a.zip, 10).replace(/\D/g, '');
      const zip = /^\d{5}$/.test(rawZip) ? rawZip : null;
      const assessed = positiveNum(a.amt_totalvalue ?? a.assessed_value ?? a.total_value ?? a.tax_value);
      const rawBeds = nonNegativeNum(a.num_bedrooms ?? a.bedrooms);
      const beds = rawBeds !== null ? Math.trunc(rawBeds) : null;
      const baths = nonNegativeNum(a.cnt_fullbaths ?? a.bathrooms ?? a.full_baths);
      const propLabel = `${cleanText(a.proplabel, 80)} ${cleanText(a.proptype, 80)}`;
      const propType = /land\s*only|vacant|lot/i.test(propLabel)
        ? 'Vacant Land'
        : (/commercial|industrial|retail|office/i.test(propLabel)
          ? 'Commercial'
          : (/multi[-\s]?family|duplex|triplex|apartment/i.test(propLabel)
            ? 'Multi-Family'
            : (/condo|townhouse|townhome/i.test(propLabel) ? 'Condo' : 'Single Family')));
      const attorney = cleanText(a.attorney, 120);
      const auctionProgram = attorney ? `Tax Foreclosure (${attorney})` : 'Mecklenburg County Tax Foreclosure';
      const sourceUrl = `${MECKLENBURG_BASE_URL}/${objectIdNum}`;
      const docUrl = safeHttpsDocUrl(a.doc_path);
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
        auctionProgram,
        status: 'active',
        assessed,
        beds,
        baths,
        sourceUrl,
        raw: `Mecklenburg County Tax Collector — ${auctionProgram} on ${address}, ${city}, NC (Parcel ${parcelId}).`,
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
      curOffset += processedInPage;
      break;
    }
    if (features.length === 0 || (features.length < requestCount && !payload?.exceededTransferLimit)) {
      curOffset = 0;
      break;
    }
    curOffset += features.length;
  }

  return { listings, truncated, nextOffset: truncated ? curOffset : 0 };
}

export async function collectHud({ maxRecords = 200, offset = 0, states = null, env = null, fetchImpl = fetch } = {}) {
  const target = Math.max(1, Math.min(500, Math.floor(Number(maxRecords) || 200)));
  const pageSize = Math.min(100, target);
  const hudStates = resolveHudStates(states, env);
  const stateFilterSql = `CASE_STEP_NUMBER = 6 AND STATE_CODE IN (${hudStates.map((s) => `'${s}'`).join(',')})`;
  const listings = [];
  const seen = new Set();
  let curOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let truncated = false;
  let activeHudQueryUrl = HUD_QUERY_URL;

  while (listings.length < target) {
    const requestCount = Math.min(pageSize, target - listings.length);
    const buildQueryUrl = (baseUrl) => {
      const u = new URL(baseUrl);
      u.searchParams.set('where', stateFilterSql);
      u.searchParams.set('outFields', '*');
      u.searchParams.set('outSR', '4326');
      u.searchParams.set('returnGeometry', 'true');
      u.searchParams.set('orderByFields', 'OBJECTID ASC');
      u.searchParams.set('resultOffset', String(curOffset));
      u.searchParams.set('resultRecordCount', String(requestCount));
      u.searchParams.set('f', 'json');
      return u.toString();
    };
    const fetchHudPage = async (baseUrl) => {
      const r = await fetchImpl(buildQueryUrl(baseUrl), {
        headers: { Accept: 'application/json' },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
      });
      if (!r.ok) throw new Error(`hud upstream HTTP ${r.status}`);
      return r;
    };
    let res;
    try {
      res = await fetchHudPage(activeHudQueryUrl);
    } catch (err) {
      if (activeHudQueryUrl === HUD_QUERY_URL && listings.length === 0) {
        activeHudQueryUrl = HUD_FALLBACK_QUERY_URL;
        res = await fetchHudPage(activeHudQueryUrl);
      } else {
        throw err;
      }
    }
    const payload = await res.json();
    if (payload?.error) throw new Error(payload.error.message || 'hud ArcGIS error');
    const features = Array.isArray(payload?.features) ? payload.features : [];
    const nowIso = new Date().toISOString();
    let processedInPage = 0;

    for (const f of features) {
      processedInPage += 1;
      const p = f?.attributes;
      if (!p || Number(p.CASE_STEP_NUMBER) !== 6 || !p.CASE_NUM || !p.ADDRESS) continue;
      const caseNum = cleanText(p.CASE_NUM, 40);
      if (!/^\d{3}-\d{6}$/.test(caseNum)) continue;
      const state = cleanText(p.STATE_CODE, 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(state) || !hudStates.includes(state)) continue;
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

      const sourceUrl = `${activeHudQueryUrl}?${new URLSearchParams({ where: `CASE_NUM = '${caseNum}'`, outFields: '*', f: 'pjson' }).toString()}`;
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
      curOffset += processedInPage;
      break;
    }
    if (features.length === 0 || (features.length < requestCount && !payload?.exceededTransferLimit)) {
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
    if (!res.ok) {
      const err = new Error(`servicelink upstream HTTP ${res.status}`);
      err.status = res.status;
      err.usedContinuationToken = Boolean(curToken);
      throw err;
    }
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
      const candidateUrl = cleanText(
        r?.propertyInfo?.websiteUrl || r?.canonicalUrl || r?.listingUrl || r?.url || '',
        500,
      );
      const sourceUrl = candidateUrl
        || `https://www.servicelinkauction.com/property-details/${encodeURIComponent(listingId)}`;
      const id = `servicelink:${listingId}`;
      if (seen.has(id)) continue;
      seen.add(id);

      const openingBid = positiveNum(r?.openingBid) ?? positiveNum(r?.tpsOpenBid);
      const status = r?.listingStatus || {};
      const st = (status.isAuctionClosed === true || status.isInPostAuction === true)
        ? 'closed'
        : (status.isInAuction === true ? 'active' : ((status.isInPreAuction === true || status.isComingSoon === true) ? 'scheduled' : 'unknown'));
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
      const occupancy = cleanText(prop.occupancyStatus, 80) || null;
      const year = positiveNum(prop.yearBuilt);
      const sqft = positiveNum(prop.interiorSqFt ?? prop.squareFeet);
      const beds = nonNegativeNum(prop.bedrooms);
      const baths = nonNegativeNum(prop.fullBathrooms);
      const rawNotice = [
        `ServiceLink Auction ${listingId}`,
        auctionProgram || 'REO / Foreclosure',
        address,
        openingBid !== null ? `Opening bid $${openingBid}` : 'Opening bid unstated',
        saleDate ? `Sale date ${saleDate}` : 'Sale date unstated',
        `Status ${st}`,
        sourceUrl,
      ].join(' — ');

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
        beds,
        baths,
        sqft,
        year,
        occupancy,
        openingBid,
        saleDate,
        auctionProgram: auctionProgram || null,
        status: st,
        photo: images[0] || null,
        images,
        sourceUrl,
        raw: rawNotice,
        provenance: {
          origin: 'live',
          observed: true,
          recordKind: 'source_record',
          recordId: listingId,
          publisher: 'ServiceLink Auction',
          exactSourceUrl: sourceUrl,
          observedAt: nowIso,
          media: {
            photo: images[0] || null,
            gallery: images.map((url) => ({ url, source: 'servicelink' })),
            galleryCount: images.length,
          },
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
    truncated = Boolean(nextContinuationToken);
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
    return { ...out, nextCursor: { offset: out.nextOffset } };
  }
  if (source === 'mecklenburg-tax') {
    const out = await collectMecklenburgTax({ maxRecords, offset: cursor?.offset || 0, fetchImpl });
    return { ...out, nextCursor: { offset: out.nextOffset } };
  }
  if (source === 'hud') {
    const out = await collectHud({ maxRecords, offset: cursor?.offset || 0, env, fetchImpl });
    return { ...out, nextCursor: { offset: out.nextOffset } };
  }
  if (source === 'servicelink') {
    try {
      const out = await collectServiceLink({ maxRecords, continuationToken: cursor?.token || null, fetchImpl });
      return { ...out, nextCursor: { token: out.nextContinuationToken } };
    } catch (err) {
      if (err?.usedContinuationToken && err?.status >= 400 && err?.status < 500) {
        await writeKvCursor(env, 'servicelink', { token: null });
      }
      throw err;
    }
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
  const normalizedSource = String(source || 'all').trim().toLowerCase() || 'all';
  const requested = normalizedSource === 'all' ? EDGE_COLLECTOR_SOURCES : [normalizedSource];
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

  const opsStub = !dryRun && env?.OPS_AGENT && typeof env.OPS_AGENT.get === 'function'
    ? env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'))
    : null;

  let totalCollected = 0;
  let totalIngested = 0;
  let lastOriginStatus = null;
  const perSource = [];

  for (const src of requested) {
    let collectedForSource = 0;
    let ingestedForSource = 0;
    try {
      const collected = await collectSingleSource(src, { env, maxRecords, fetchImpl });
      const items = collected.listings || [];
      collectedForSource = items.length;
      totalCollected += items.length;
      let originStatus = 200;

      if (!dryRun && items.length > 0) {
        for (let i = 0; i < items.length; i += 250) {
          if (opsStub) {
            const gateRes = await opsStub.fetch('https://internal/vercel-budget/gate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'cron', pathname: '/api/scrapers/run' }),
            });
            if (!gateRes.ok) {
              const gateJson = await gateRes.json().catch(() => ({}));
              return {
                ok: false,
                status: gateRes.status || 503,
                error: gateJson?.error || 'vercel_budget_cap_reached',
                source: normalizedSource,
                collected: totalCollected,
                ingested: totalIngested,
                originStatus: gateRes.status || 503,
                durationMs: Date.now() - startedAt,
                perSource,
              };
            }
          }

          const chunk = items.slice(i, i + 250);
          const reqStart = Date.now();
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
          const wallMs = Date.now() - reqStart;
          const cpuHeader = Number(res.headers?.get?.('x-vercel-cpu-ms'));
          const cpuMs = Number.isFinite(cpuHeader) && cpuHeader >= 0 ? cpuHeader : wallMs;
          if (opsStub) {
            await opsStub.fetch('https://internal/vercel-budget/record', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'cron', cpuMs, wallMs, status: res.status }),
            }).catch(() => {});
          }
          originStatus = res.status;
          lastOriginStatus = res.status;
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(body?.error || `ingest-batch HTTP ${res.status}`);
          }
          const chunkAccepted = Number(body?.accepted) || 0;
          ingestedForSource += chunkAccepted;
          totalIngested += chunkAccepted;
        }
      }

      if (!dryRun && collected.nextCursor) {
        await writeKvCursor(env, src, collected.nextCursor);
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
        collected: collectedForSource,
        ingested: ingestedForSource,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const allFailed = perSource.length > 0 && perSource.every((r) => !r.ok);
  return {
    ok: !allFailed,
    status: allFailed ? 502 : 200,
    source: normalizedSource,
    collected: totalCollected,
    ingested: totalIngested,
    originStatus: lastOriginStatus,
    durationMs: Date.now() - startedAt,
    perSource,
  };
}
