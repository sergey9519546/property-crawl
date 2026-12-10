const { normalizeOcrText } = require('../ai/notice-parser');
const { inspectImageUrl } = require('./media-policy');
const { inspectSourceRecordUrl } = require('./source-policy');
const { getRedemptionRule, detectSeniorLienSurvival } = require('../ai/legal-rules');
const { COUNTY_ARCGIS_REGISTRY, resolveCountyKey } = require('../enrichment/arcgis-parcels');
const { isCoordInStateBounds } = require('../geo/state-bounds');
const { isNominalStartingBid } = require('../intelligence/nominal-bid');

function cleanText(value, placeholders = []) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const lowered = text.toLowerCase();
  const list = Array.isArray(placeholders) ? placeholders : (placeholders ? [placeholders] : []);
  if (list.some((placeholder) => typeof placeholder === 'string' && lowered === placeholder.toLowerCase())) return null;
  return text;
}

function normalizeOccupancy(value) {
  const text = cleanText(value, ['Unknown', 'N/A', 'NA', 'TBD', 'None']);
  if (!text) return null;
  const lowered = text.toLowerCase();
  if (/^commericial property$/.test(lowered)) return null;
  if (text.length > 48 || /(?:not available|makes no representation|subject to any unpaid)/i.test(lowered)) {
    if (/^tenant\b/i.test(lowered)) return 'Tenant-Occupied';
    return null;
  }
  if (/^owner\b/i.test(lowered) || /(?:^|[^a-z])owner[- ]?occupied(?:$|[^a-z])/.test(lowered)) return 'Owner-Occupied';
  if (/^(?:tenant|renter)\b/.test(lowered) || /(?:^|[^a-z])(?:tenant[- ]?occupied|renter[- ]?occupied|rental|leased)(?:$|[^a-z])/.test(lowered)) return 'Tenant-Occupied';
  if (/(?:^|[^a-z])(?:unoccupied|vacant)(?:$|[^a-z])/.test(lowered)) return 'Vacant';
  if (/(?:^|[^a-z])occupied(?:$|[^a-z])/.test(lowered)) return 'Occupied';
  return text;
}

function normalizeLifecycleStatus(value) {
  const text = cleanText(value, ['Unknown', 'N/A', 'NA', 'None']);
  if (!text) return null;
  const lowered = text.toLowerCase();
  if (/^(?:status\s*:\s*)?cancel(?:l?ed)\b/i.test(text)) return 'Cancelled';
  if (
    /^post\s+bankruptcy\s+sale\s+date$/i.test(text)
    || /^status\s*:\s*cleared\s+for\s+auction\b/i.test(text)
    || /^rescheduled\b/i.test(text)
    || /^scheduled(?:\s*[-:]|\s+for\b|$)/i.test(text)
    || /^auction\s+(?:begins|ends)\s*:/i.test(text)
    || /^(?:scheduled|upcoming|scheduled sale|notice of sale)$/i.test(lowered)
  ) {
    return 'Scheduled';
  }
  if (/adjourn|(?:^|[^a-z])adj(?:$|[^a-z])/i.test(lowered)) return 'Adjourned';
  if (/bankr?upt?c/i.test(lowered)) return 'Bankruptcy Stay';
  if (/^status\s*:\s*active\b/i.test(text) || /^active$/i.test(lowered)) {
    return 'Active';
  }
  if (/^coming\s+soon$/i.test(lowered)) return 'Coming Soon';
  if (/^sold\b/i.test(lowered)) return 'Sold';
  if (/^withdrawn\b/i.test(lowered)) return 'Withdrawn';
  if (/^dismissed\b/i.test(lowered)) return 'Dismissed';
  if (/^stayed\b/i.test(lowered)) return 'Stayed';
  if (/^vacated\b/i.test(lowered)) return 'Vacated';
  if (/^redeemed\b/i.test(lowered)) return 'Redeemed';
  if (/^postponed\b/i.test(lowered)) return 'Postponed';
  if (/^closed\b/i.test(lowered)) return 'Closed';
  if (/^expired\b/i.test(lowered)) return 'Expired';
  if (/^concluded\b/i.test(lowered)) return 'Concluded';
  return text;
}

function numberOrNull(value, options = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const min = options.min ?? -Infinity;
  const max = options.max ?? Infinity;
  if (parsed < min || parsed > max) return null;
  return options.integer ? Math.trunc(parsed) : parsed;
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function observationTimestamp(value) {
  const parsed = value == null || value === '' ? NaN : Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function httpsUrlOrNull(value) {
  const candidate = cleanText(value);
  if (!candidate || candidate.length > 2_048) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!url.hostname || url.hostname === 'localhost' || url.hostname.endsWith('.localhost')) return null;
    url.hash = '';
    return url.toString();
  } catch (_) {
    return null;
  }
}

/** Strip non-alphanumeric characters and uppercase an APN/parcel number. */
function normalizeApn(rawApn) {
  if (rawApn === null || rawApn === undefined || typeof rawApn === 'object' || typeof rawApn === 'symbol') return null;
  const stripped = String(rawApn).replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return stripped || null;
}

/**
 * Build a stable parcel join key: `${countyFips}-${normalizedApn}` when a
 * 5-digit county FIPS is available, otherwise the normalized APN alone.
 * Returns null when no APN is present — never fabricates a key.
 */
function buildParcelKey({ apn, countyFips, stateFips } = {}) {
  const normalizedApn = normalizeApn(apn);
  if (!normalizedApn) return null;
  const county = cleanText(countyFips);
  const state = cleanText(stateFips);
  let fips5 = null;
  if (county && /^\d{5}$/.test(county)) {
    fips5 = county;
  } else if (state && county && /^\d{2}$/.test(state) && /^\d{3}$/.test(county)) {
    fips5 = `${state}${county}`;
  }
  return fips5 ? `${fips5}-${normalizedApn}` : normalizedApn;
}

function extractCountyFips(listing) {
  if (!listing || typeof listing !== 'object') return null;
  const candidates = [
    listing.countyFips,
    listing.provenance?.countyFips,
    listing.provenance?.sourceFacts?.countyFips,
    listing.assessorParcel?.countyFips,
    listing.provenance?.derivedFields?.assessorRoll?.parcel?.countyFips,
    listing.provenance?.jurisdiction
  ];
  for (const candidate of candidates) {
    const text = cleanText(candidate);
    if (!text) continue;
    const fipsMatch = text.match(/(?:us-fips:)?(\d{5})$/i);
    if (fipsMatch) return fipsMatch[1];
  }
  const stateFips = cleanText(listing.stateFips || listing.provenance?.stateFips || listing.provenance?.sourceFacts?.stateFips);
  const countyFips = cleanText(listing.countyFips || listing.provenance?.countyFips || listing.provenance?.sourceFacts?.countyFips);
  if (stateFips && /^\d{2}$/.test(stateFips) && countyFips && /^\d{3}$/.test(countyFips)) {
    return `${stateFips}${countyFips}`;
  }
  const countyKey = resolveCountyKey(listing.state, listing.county);
  if (countyKey && COUNTY_ARCGIS_REGISTRY[countyKey]?.fips) {
    return COUNTY_ARCGIS_REGISTRY[countyKey].fips;
  }
  return null;
}

function extractRawApn(listing) {
  if (!listing || typeof listing !== 'object') return null;
  const sourceFacts = asPlainObject(listing.provenance?.sourceFacts);
  const candidates = [
    listing.apn,
    listing.parcelNumber,
    listing.parcelId,
    sourceFacts.apn,
    sourceFacts.parcelNumber,
    sourceFacts.parcelId,
    listing.assessorParcel?.rawApn,
    listing.assessorParcel?.canonicalApn,
    listing.provenance?.derivedFields?.assessorRoll?.apn,
    listing.provenance?.derivedFields?.assessorRoll?.parcel?.rawApn,
    listing.provenance?.derivedFields?.assessorRoll?.parcel?.canonicalApn
  ];
  for (const candidate of candidates) {
    const text = cleanText(candidate);
    if (text) return text;
  }
  const provenanceApn = cleanText(listing.provenance?.apn || listing.provenance?.parcelNumber || listing.provenance?.parcelId);
  if (provenanceApn) return provenanceApn;
  const rawNotice = [listing.raw, listing.description, listing.legalDescription, listing.notes].filter((s) => typeof s === 'string' && s).join(' ');
  if (rawNotice) {
    const labeledApnMatch = rawNotice.match(/\b(?:APN|Parcel\s*(?:ID|No\.?|Number|#)|Tax\s*(?:Map|Parcel|ID)|Folio|PIN)\s*[:#]?\s*([0-9]{2,5}[-.](?:[0-9A-Za-z]{1,8}[-.])*[0-9A-Za-z]{1,8}|\d{8,14})\b/i);
    if (labeledApnMatch) return cleanText(labeledApnMatch[1]);
  }
  return null;
}

const PROP_TYPE_CANONICAL = new Map([
  ['single family', 'Single Family'],
  ['single-family', 'Single Family'],
  ['single family home', 'Single Family'],
  ['single family residence', 'Single Family'],
  ['single-family residence', 'Single Family'],
  ['single family residential', 'Single Family'],
  ['single-family residential', 'Single Family'],
  ['sfr', 'Single Family'],
  ['manufactured', 'Manufactured'],
  ['manufactured home', 'Manufactured'],
  ['mobile', 'Manufactured'],
  ['mobile home', 'Manufactured'],
  ['modular', 'Manufactured'],
  ['modular home', 'Manufactured'],
  ['land', 'Land'],
  ['vacant land', 'Land'],
  ['vacant lot', 'Land'],
  ['lot', 'Land'],
  ['acreage', 'Land'],
  ['raw land', 'Land'],
  ['condo', 'Condo'],
  ['condominium', 'Condo'],
  ['condo/townhouse', 'Condo'],
  ['multi family', 'Multi Family'],
  ['multi-family', 'Multi Family'],
  ['multi family dwelling', 'Multi Family'],
  ['multi-family dwelling', 'Multi Family'],
  ['town house', 'Town House'],
  ['townhouse', 'Town House'],
  ['town home', 'Town House'],
  ['townhome', 'Town House'],
]);

function normalizePropType(value) {
  const cleaned = cleanText(value, ['Unknown', 'N/A', 'None', 'Unspecified', '-']);
  if (!cleaned) return null;
  return PROP_TYPE_CANONICAL.get(cleaned.toLowerCase()) || cleaned;
}

function collectVerifiedImages({ photo = null, gallery = [], inputImages = [], sourceValid = true } = {}) {
  if (!sourceValid) return [];
  const raw = [
    photo,
    ...(Array.isArray(gallery) ? gallery.map((item) => (typeof item === 'string' ? item : item?.url)) : []),
    ...(Array.isArray(inputImages) ? inputImages : []),
  ];
  const out = [];
  const seen = new Set();
  for (const candidate of raw) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const inspected = inspectImageUrl(candidate);
    if (!inspected.accepted || seen.has(inspected.url)) continue;
    seen.add(inspected.url);
    out.push(inspected.url);
    if (out.length === 12) break;
  }
  return out;
}

const REO_SOURCES = new Set([
  'hud', 'fannie', 'freddie', 'va', 'fdic', 'treasury', 'irs', 'gsa',
  'landbank', 'landbanksearch', 'usda', 'hud-homestore', 'fannie-homepath',
  'freddie-homesteps', 'va-vrm', 'fdic-asset-sales', 'usda-resales',
  'treasury-forfeiture', 'irs-auctions', 'gsa-real-estate-sales',
  'detroit-dlba', 'cuyahoga-landbank'
]);
const SCHEDULED_SOURCES = new Set(['trustee', 'county-trustee-sale', 'bid4assets']);
const SALE_PROXIMITY_SOURCES = new Set(['sheriff', 'civilview', 'ohio-sheriff-sale']);

function mapDistressStage(source, saleDate, auctionProgram = null) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : '';
  const program = typeof auctionProgram === 'string' ? auctionProgram.trim().toLowerCase() : '';
  if (REO_SOURCES.has(key)) return 'reo';
  if (SCHEDULED_SOURCES.has(key)) return 'scheduled';
  if (key === 'tax_sale' || key === 'mecklenburg-tax' || /tax[-_\s]?sale|tax[-_\s]?deed|tax[-_\s]?lien|tax[-_\s]?foreclosure/.test(key) || /tax[-_\s]?sale|tax[-_\s]?deed|tax[-_\s]?lien|tax[-_\s]?foreclosure/.test(program)) return 'tax_sale';
  if (SALE_PROXIMITY_SOURCES.has(key)) {
    const saleTime = saleDate ? Date.parse(saleDate) : NaN;
    if (Number.isFinite(saleTime)) {
      const daysUntilSale = (saleTime - Date.now()) / 86_400_000;
      return daysUntilSale <= 30 ? 'scheduled' : 'pre_foreclosure';
    }
    return 'pre_foreclosure';
  }
  if (key === 'servicelink' && program) {
    if (['traditional', 'reo', 'hud reo', 'bank owned'].includes(program)) return 'reo';
    if (program === 'short sale') return 'pre_foreclosure';
    if (['tps', 'cwcot'].includes(program) || /trustee|third[- ]?party|foreclosure/.test(program)) {
      const saleTime = saleDate ? Date.parse(saleDate) : NaN;
      if (Number.isFinite(saleTime)) {
        const daysUntilSale = (saleTime - Date.now()) / 86_400_000;
        return daysUntilSale <= 30 ? 'scheduled' : 'pre_foreclosure';
      }
      return 'pre_foreclosure';
    }
  }
  if (key === 'tax_sale' || /tax[-_]?sale|tax[-_]?deed/.test(key)) return 'tax_sale';
  return 'unknown';
}

function daysSince(timestamp, now = Date.now()) {
  const time = Date.parse(timestamp || '');
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.floor((now - time) / 86_400_000));
}

function isValidDocumentEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const kind = typeof entry.kind === 'string' ? entry.kind.trim().toLowerCase() : '';
  // ArcGIS parcel/feature API links are lookup pointers, not downloadable property documents.
  if (kind === 'parcel' || kind === 'feature') return false;
  return Object.values(entry).some((value) => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'boolean') return true;
    return typeof value === 'object' && Object.keys(value).length > 0;
  });
}

function hasValidDocumentList(list) {
  return Array.isArray(list) && list.some(isValidDocumentEntry);
}

/**
 * Derive tri-state document availability from observed document containers
 * without fabricating `false` when no document evidence was collected.
 */
function deriveHasDocuments(input = {}, provenance = {}) {
  const candidates = [
    input?.documents,
    provenance?.sourceFacts?.documents,
    provenance?.media?.documents,
  ];
  return candidates.some(hasValidDocumentList) ? true : null;
}

function computeTriage(listing = {}, options = {}) {
  const now = options.now ?? Date.now();
  const firstSeenCandidate = listing.firstSeenAt ?? listing.updatedAt
    ?? listing.sourceObservedAt ?? listing.fetchedAt
    ?? listing.provenance?.observedAt;
  const firstSeenTime = Date.parse(firstSeenCandidate || '');
  const isNew = Number.isFinite(firstSeenTime) && (now - firstSeenTime) <= 48 * 3_600_000;

  const lastObservedCandidate = listing.lastObservedAt ?? listing.updatedAt
    ?? listing.sourceObservedAt ?? listing.fetchedAt
    ?? listing.provenance?.observedAt;
  const stale = daysSince(lastObservedCandidate, now);

  const hasDocs = typeof listing.hasDocuments === 'boolean' ? listing.hasDocuments : deriveHasDocuments(listing, listing.provenance) === true;




  const occupancy = normalizeOccupancy(listing.occupancy);
  const occupancyKnown = Boolean(occupancy);

  const priorBid = numberOrNull(listing.priorOpeningBid, { min: 0 });
  const currentBid = numberOrNull(listing.openingBid, { min: 0 });
  const priceDropped = listing.priceDropped === true
    || (priorBid !== null && currentBid !== null && currentBid < priorBid);

  return {
    isNew,
    priceDropped,
    staleDays: stale === null ? -1 : stale,
    hasDocs,
    occupancyKnown,
    distressStage: mapDistressStage(listing.source, listing.saleDate, listing.auctionProgram ?? listing.provenance?.sourceFacts?.auctionProgram)
  };
}

function attachParcelIdentity(listing) {
  const rawApn = extractRawApn(listing);
  const countyFips = extractCountyFips(listing);
  return buildParcelKey({ apn: rawApn, countyFips });
}

function standardizeListingRecord(raw = {}, options = {}) {
  const input = asPlainObject(raw);
  const configuredSource = cleanText(options.sourceKey);
  const source = (cleanText(input.source) || configuredSource || '').toLowerCase() || null;
  const state = (cleanText(input.state, ['US']) || '').toUpperCase() || null;
  const rawNotice = input.raw == null ? null : cleanText(normalizeOcrText(String(input.raw)));
  const sourceUrl = httpsUrlOrNull(input.sourceUrl);
  const photoField = ['photo', 'photoUrl', 'imageUrl'].find((field) => typeof input[field] === 'string' && input[field].trim());
  const imageCandidate = inspectImageUrl(photoField ? input[photoField] : null);
  const sourceInspection = inspectSourceRecordUrl(source, sourceUrl);
  let photo = imageCandidate.accepted && sourceInspection.isValid ? imageCandidate.url : null;

  const openingBid = numberOrNull(input.openingBid, { min: Number.EPSILON });
  const estLow = numberOrNull(input.estLow, { min: Number.EPSILON });
  const estHigh = numberOrNull(input.estHigh, { min: Number.EPSILON });
  const validEstimateRange = estLow !== null && estHigh !== null && estHigh >= estLow;
  const mid = validEstimateRange ? (estLow + estHigh) / 2 : null;
  const ratio = openingBid !== null && mid !== null && mid > 0 ? openingBid / mid : null;
  const bidSpread = openingBid !== null && mid !== null ? Math.max(0, mid - openingBid) : null;
  const dealScore = ratio !== null && !isNominalStartingBid(openingBid, mid, input.assessed)
    ? Math.max(1, Math.min(99, Math.round((1 - ratio) * 130)))
    : null;

  const rawLat = numberOrNull(input.lat, { min: -90, max: 90 });
  const rawLng = numberOrNull(input.lng, { min: -180, max: 180 });
  const hasObservedGeocode = rawLat !== null && rawLng !== null && !(rawLat === 0 && rawLng === 0);
  const coordBoundsCheck = hasObservedGeocode && state ? isCoordInStateBounds(rawLat, rawLng, state) : { ok: hasObservedGeocode, reason: null };
  const lat = hasObservedGeocode && coordBoundsCheck.ok ? rawLat : null;
  const lng = hasObservedGeocode && coordBoundsCheck.ok ? rawLng : null;

  const derivedFields = {};
  if (mid !== null) {
    derivedFields.valuationMetrics = {
      model: 'observed-valuation-range-v1',
      inputs: ['openingBid', 'estLow', 'estHigh'],
      note: 'Bid Spread and Deal Score use the source-provided range only. Deal Score is a triage indicator, not an appraisal.'
    };
  }

  let seniorLienRisk = cleanText(input.seniorLienRisk);
  let seniorLienWarning = cleanText(input.seniorLienWarning);
  let seniorLien = null;
  if (cleanText(input.plaintiff) || rawNotice) {
    seniorLien = detectSeniorLienSurvival(input.plaintiff || '', rawNotice || '', state);
    if (!seniorLienRisk) {
      seniorLienRisk = seniorLien.riskLevel;
      seniorLienWarning = seniorLien.warning;
      derivedFields.seniorLienRisk = {
        model: 'legal-text-pattern-v1',
        inputs: ['plaintiff', 'raw'],
        note: 'Pattern flag only; not a title opinion.'
      };
    }
  }

  const auctionProgram = cleanText(input.auctionProgram);
  const distressStageSnapshot = mapDistressStage(source, input.saleDate, auctionProgram);
  const isPostForeclosureReo = distressStageSnapshot === 'reo' || (Boolean(source) && REO_SOURCES.has(source) && source !== 'irs');
  let redemptionDays = numberOrNull(input.redemptionDays, { min: 0, integer: true });
  let redemptionWarning = cleanText(input.redemptionWarning);
  if (state && /^[A-Z]{2}$/.test(state) && redemptionDays === null && (!isPostForeclosureReo || seniorLien?.hasFederalTaxLien)) {
    const redemption = getRedemptionRule(state, {
      hasFederalTaxLien: seniorLien?.hasFederalTaxLien
    });
    // The lookup stays on the record as a labeled baseline. It is not copied
    // onto redemptionDays, which readers treat as a term from this sale.
    derivedFields.redemption = {
      model: seniorLien?.hasFederalTaxLien ? 'federal-statute-overlay-v1' : 'state-statutory-rule-lookup-v1',
      inputs: ['state', ...(seniorLien?.hasFederalTaxLien ? ['federalTaxLien'] : [])],
      days: redemption.days,
      label: redemption.label,
      warning: redemption.warning,
      note: seniorLien?.hasFederalTaxLien
        ? 'Overlay of 26 U.S.C. § 7425(d) 120-day federal redemption over state baseline; docket must be verified.'
        : 'State-level baseline only; sale type and docket must be verified.'
    };
  }

  const suppliedCashToClose = numberOrNull(input.cashToClose, { min: 0 });
  const suppliedCashBasis = cleanText(input.cashToCloseBasis);
  let cashToClose = null;
  let cashToCloseDetails = asPlainObject(input.cashToCloseDetails);
  const cashModel = cleanText(cashToCloseDetails.model);
  const cashBasis = asPlainObject(cashToCloseDetails.basis);
  const isExplicitScenario = cashModel === 'explicit-cash-requirements-v2'
    && Object.values(cashBasis).some((value) => value === 'published' || value === 'assumption');
  const isPublishedTotal = suppliedCashToClose !== null
    && (suppliedCashBasis === 'published' || suppliedCashBasis === 'assumption');
  if (isExplicitScenario) {
    cashToClose = numberOrNull(
      cashToCloseDetails.totalAcquisitionCost ?? cashToCloseDetails.totalCashToClose,
      { min: 0 }
    );
  } else if (isPublishedTotal) {
    cashToClose = suppliedCashToClose;
    cashToCloseDetails = {
      model: 'reported-cash-requirement-v1',
      modelStatus: 'reported_total_only',
      totalCashToClose: suppliedCashToClose,
      totalAcquisitionCost: suppliedCashToClose,
      basis: { totalAcquisitionCost: suppliedCashBasis },
      missingInputs: ['registrationFunds', 'creditedDeposit', 'buyersPremium', 'sheriffPoundage', 'transferTax', 'delinquentTaxes', 'settlementCosts']
    };
  } else {
    // Retire v1 source/state fee guesses and un-attributed totals at ingestion.
    // The source record stays intact; only the unsupported calculation is removed.
    cashToCloseDetails = {};
  }
  if (Object.keys(cashToCloseDetails).length === 0) cashToCloseDetails = null;

  const baseProvenance = asPlainObject(input.provenance);
  const existingDerived = asPlainObject(baseProvenance.derivedFields);
  const combinedDerived = { ...existingDerived, ...derivedFields };
  if (redemptionDays !== null) delete combinedDerived.redemption;
  const sourceObservedAt = observationTimestamp(
    input.sourceObservedAt ?? input.observedAt ?? baseProvenance.observedAt ?? options.observedAt
  );
  const rawLifecycleStatus = cleanText(input.lifecycleStatus);
  const lifecycleStatus = normalizeLifecycleStatus(rawLifecycleStatus);
  const transactionOutcome = cleanText(input.transactionOutcome);
  const hasDocuments = typeof input.hasDocuments === 'boolean' ? input.hasDocuments : deriveHasDocuments(input, baseProvenance);
  const baseSourceFacts = asPlainObject(baseProvenance.sourceFacts);
  const nextSourceFacts = (rawLifecycleStatus && lifecycleStatus && rawLifecycleStatus !== lifecycleStatus && !baseSourceFacts.rawLifecycleStatus)
    ? { ...baseSourceFacts, rawLifecycleStatus }
    : (Object.keys(baseSourceFacts).length > 0 ? baseSourceFacts : null);
  const provenance = {
    origin: 'live',
    observed: true,
    recordKind: 'source_record',
    ...baseProvenance,
    ...(nextSourceFacts ? { sourceFacts: nextSourceFacts } : {}),
    observedAt: sourceObservedAt,
    ...(Object.keys(combinedDerived).length > 0 ? { derivedFields: combinedDerived } : {})
  };
  if (hasObservedGeocode && !coordBoundsCheck.ok) {
    delete provenance.coordinates;
    provenance.coordinatesRejected = {
      reason: coordBoundsCheck.reason,
      lat: rawLat,
      lng: rawLng,
      state,
      observedAt: sourceObservedAt,
    };
  }
  const existingMedia = asPlainObject(baseProvenance.media);
  const previousPhoto = asPlainObject(existingMedia.photo);
  const imageSource = previousPhoto.sourceRecordUrl
    ? inspectSourceRecordUrl(source, previousPhoto.sourceRecordUrl)
    : null;
  if ((imageSource && (!imageSource.isValid || imageSource.url !== sourceInspection.url))
      || provenance.observed !== true || provenance.origin !== 'live'
      || !cleanText(provenance.publisher) || !cleanText(provenance.recordId)) photo = null;
  if (photo) {
    provenance.media = {
      ...existingMedia,
      photo: {
        ...previousPhoto,
        url: photo,
        provider: cleanText(baseProvenance.publisher) || source,
        origin: 'publisher_record',
        verification: 'source_extracted',
        sourceRecordUrl: sourceUrl,
        observedAt: sourceObservedAt,
        host: new URL(photo).hostname,
        extraction: previousPhoto.extraction || { field: photoField, association: 'same_source_record' }
      }
    };
  } else {
    provenance.media = {
      ...existingMedia,
      photo: null,
      photoStatus: {
        state: imageCandidate.reason === 'missing_image' ? 'not_published' : 'rejected',
        reason: imageCandidate.reason || 'missing_or_mismatched_source_evidence',
        observedAt: sourceObservedAt
      }
    };
  }

  const normalizedRecord = {
    id: cleanText(input.id),
    source,
    state,
    county: cleanText(input.county, ['County', 'Unknown']),
    city: cleanText(input.city, ['City', 'Unknown']),
    zip: cleanText(input.zip, ['00000', 'Unknown']),
    address: cleanText(input.address),
    lat,
    lng,
    beds: numberOrNull(input.beds, { min: 0 }),
    baths: numberOrNull(input.baths, { min: 0 }),
    sqft: numberOrNull(input.sqft, { min: 0 }),
    year: numberOrNull(input.year, { min: 1000, max: new Date().getFullYear() + 2, integer: true }),
    propType: normalizePropType(input.propType),
    openingBid,
    estLow,
    estHigh,
    assessed: numberOrNull(input.assessed ?? input.assessedValue, { min: 0 }),
    mid,
    ratio,
    bidSpread,
    equity: bidSpread,
    dealScore,
    redemptionDays,
    redemptionWarning,
    seniorLienRisk,
    seniorLienWarning,
    cashToClose,
    cashToCloseDetails,
    saleDate: cleanText(input.saleDate),
    plaintiff: cleanText(input.plaintiff, ['—', 'Unknown']),
    defendant: cleanText(input.defendant, ['—', 'Unknown']),
    judgment: numberOrNull(input.judgment, { min: 0 }),
    attorney: cleanText(input.attorney, ['—', 'Unknown']),
    occupancy: normalizeOccupancy(input.occupancy),
    deposit: cleanText(input.deposit, ['Unknown']),
    photo,
    images: collectVerifiedImages({
      photo,
      gallery: existingMedia.gallery,
      inputImages: input.images,
      sourceValid: sourceInspection.isValid && provenance.observed === true && provenance.origin === 'live',
    }),
    sourceUrl,
    raw: rawNotice,
    price: numberOrNull(input.price, { min: 0 }),
    listingDate: cleanText(input.listingDate),
    status: cleanText(input.status),
    auctionProgram,
    lifecycleStatus,
    transactionOutcome,
    hasDocuments,
    provenance,
    sourceObservedAt
  };
  normalizedRecord.parcelKey = attachParcelIdentity({
    ...normalizedRecord,
    apn: input.apn,
    parcelNumber: input.parcelNumber,
    parcelId: input.parcelId,
    countyFips: input.countyFips,
    stateFips: input.stateFips
  });
  normalizedRecord.triage = computeTriage(normalizedRecord);
  return normalizedRecord;
}

module.exports = {
  cleanText,
  httpsUrlOrNull,
  numberOrNull,
  observationTimestamp,
  standardizeListingRecord,
  normalizeApn,
  extractRawApn,
  extractCountyFips,
  buildParcelKey,
  attachParcelIdentity,
  computeTriage,
  mapDistressStage,
  normalizePropType,
  normalizeOccupancy,
  normalizeLifecycleStatus,
  collectVerifiedImages,
  deriveHasDocuments
};
