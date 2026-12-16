"use strict";
const { hash } = require("./store");
// Listing-admission gate: a DISCOVERY_ONLY catalog source (court dockets,
// cadastral parcels) is discovery evidence, never an actionable sale listing.
// The catalog is the single source of truth; import the gate, never re-derive it.
const { servesListings, listingServingSourceSqlList } = require("../sources/catalog");
const { resolveStateQuery } = require("../db/us-state-query");
const { mapDistressStage } = require("../scrapers/normalization");
const { resolveCountyKey, COUNTY_ARCGIS_REGISTRY } = require("../enrichment/arcgis-parcels");
const { MARKET_CONVERSION, interpretAssessorParcel } = require("../enrichment/assessor-reading");
const { notNominalBidSql } = require("../intelligence/nominal-bid");

const ENROLLED_STATEWIDE_PREFIXES = ["FL-", "CO-", "NC-", "NY-", "WI-", "AR-", "CT-", "NJ-"];
function normalizeCountyForEnrollment(county) {
  return String(county || "")
    .trim()
    .toUpperCase()
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+(COUNTY|PARISH|BOROUGH|MUNICIPALITY|CITY AND COUNTY)$/i, "")
    .replace(/^SAINT\s+/i, "ST ")
    .replace(/\.+/g, "")
    .replace(/[-\s]+/g, " ")
    .trim();
}
const ENROLLED_COUNTY_SQL_KEYS = Object.freeze(
  Array.from(new Set(
    Object.keys(COUNTY_ARCGIS_REGISTRY)
      .filter((key) => {
        if (key.endsWith("-STATEWIDE")) return false;
        const hasPrefixRule = ENROLLED_STATEWIDE_PREFIXES.some((prefix) => key.startsWith(prefix));
        return Boolean((MARKET_CONVERSION[key] || hasPrefixRule) && interpretAssessorParcel({ countyKey: key }).enrolled);
      })
      .map((key) => {
        const idx = key.indexOf("-");
        return `${key.slice(0, idx)}-${normalizeCountyForEnrollment(key.slice(idx + 1))}`;
      }),
  )),
);
const ENROLLED_COUNTY_SQL_EXPR =
  "(upper(btrim(coalesce(state,''))) || '-' || btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(upper(btrim(coalesce(county,''))), '\\s+(COUNTY|PARISH|BOROUGH|MUNICIPALITY|CITY AND COUNTY)$', ''), '^SAINT\\s+', 'ST '), '\\.+', '', 'g'), '[-\\s]+', ' ', 'g')))";
const ENROLLED_ASSESSOR_SQL = ENROLLED_COUNTY_SQL_KEYS.length > 0
  ? `(${ENROLLED_COUNTY_SQL_EXPR} IN (${ENROLLED_COUNTY_SQL_KEYS.map((k) => `'${k.replace(/'/g, "''")}'`).join(",")}))`
  : "FALSE";
function isEnrolledAssessorRow(row) {
  const countyKey = resolveCountyKey(row?.state, row?.county);
  if (!countyKey) return false;
  const hasPrefixRule = ENROLLED_STATEWIDE_PREFIXES.some((prefix) => countyKey.startsWith(prefix));
  if (!MARKET_CONVERSION[countyKey] && !hasPrefixRule) return false;
  return Boolean(interpretAssessorParcel({ countyKey }).enrolled);
}

const MAX_SCAN = Math.max(50000, Number(process.env.DISCOVERY_MAX_SCAN) || 50000),
  MAX_LIMIT = 1000;
class DiscoveryQueryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const text = (v) =>
  String(v ?? "")
    .trim()
    .toLowerCase();
const PROP_TYPE_SYNONYMS = Object.freeze({
  'single family': 'Single Family',
  'single-family': 'Single Family',
  'single family home': 'Single Family',
  'single family residence': 'Single Family',
  'single-family residence': 'Single Family',
  'single family residential': 'Single Family',
  'single-family residential': 'Single Family',
  'sfr': 'Single Family',
  'manufactured': 'Manufactured',
  'manufactured home': 'Manufactured',
  'mobile': 'Manufactured',
  'mobile home': 'Manufactured',
  'modular': 'Manufactured',
  'modular home': 'Manufactured',
  'land': 'Land',
  'vacant land': 'Land',
  'vacant lot': 'Land',
  'lot': 'Land',
  'acreage': 'Land',
  'raw land': 'Land',
  'condo': 'Condo',
  'condominium': 'Condo',
  'condo/townhouse': 'Condo',
  'multi family': 'Multi Family',
  'multi-family': 'Multi Family',
  'multi family dwelling': 'Multi Family',
  'multi-family dwelling': 'Multi Family',
  'town house': 'Town House',
  'townhouse': 'Town House',
  'town home': 'Town House',
  'townhome': 'Town House',
});
const PROP_TYPE_UNKNOWN_LITERALS = new Set(['', 'unknown', 'n/a', 'none', 'unspecified', '-']);
const normalizeTypeValue = (v) => {
  const cleaned = String(v ?? '').trim();
  const lowered = cleaned.toLowerCase();
  if (PROP_TYPE_UNKNOWN_LITERALS.has(lowered)) return null;
  return PROP_TYPE_SYNONYMS[lowered] || cleaned;
};
const PROP_TYPE_ALIAS_SQL = Object.freeze({
  'single family': "('single family','single-family','single family home','single family residence','single-family residence','single family residential','single-family residential','sfr')",
  'manufactured': "('manufactured','manufactured home','mobile','mobile home','modular','modular home')",
  'land': "('land','vacant land','vacant lot','lot','acreage','raw land')",
  'condo': "('condo','condominium','condo/townhouse')",
  'multi family': "('multi family','multi-family','multi family dwelling','multi-family dwelling')",
  'town house': "('town house','townhouse','town home','townhome')",
});
const hasPhotoEvidence = (row) => Boolean(row?.photo) || (Array.isArray(row?.images) && row.images.length > 0);
const stripCountySuffix = (v) =>
  text(v)
    .replace(/['’]/g, "")
    .replace(/\.+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+(?:county|parish|borough)$/, "")
    .replace(/[\s-]+/g, "")
    .trim();
function cursorEncode(v) {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}
function cursorDecode(v) {
  try {
    const parsed = JSON.parse(Buffer.from(v, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error("Not an object");
    }
    return parsed;
  } catch {
    throw new DiscoveryQueryError(400, "Invalid cursor");
  }
}
function revisionOf(rows) {
  if (!Array.isArray(rows)) return null;
  return hash(
    rows
      .map((x) => [x.id, x.sourceObservedAt || x.fetchedAt || null])
      .sort((a, b) => a[0].localeCompare(b[0])),
  ).slice(0, 24);
}
function parseBool(v, name) {
  if (v == null || v === "") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new DiscoveryQueryError(400, `${name} must be true or false`);
}
// Tri-state for document evidence: true / false / "unknown" (record has no
// document-evidence conclusion). "unknown" is the honest bucket for listings
// where hasDocuments is null — never coerce it to false.
function parseTristateBool(v, name) {
  if (v == null || v === "") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "unknown") return "unknown";
  throw new DiscoveryQueryError(400, `${name} must be true, false, or unknown`);
}

// The only freshness buckets the selector can distinguish. Validating at parse
// time keeps the in-memory matcher and the SQL builder in agreement: an
// unrecognised bucket raises a 400 instead of silently matching zero rows in
// memory while the database path would have rejected it.
function parseFreshness(v) {
  if (v == null || v === "") return "";
  const bucket = String(v).trim().toLowerCase();
  if (bucket === "all" || bucket === "observed" || bucket === "unverified")
    return bucket;
  throw new DiscoveryQueryError(400, "Invalid freshness");
}
const DISTRESS_STAGE_VALUES = new Set([
  "reo",
  "pre_foreclosure",
  "scheduled",
  "tax_sale",
  "unknown",
]);
function parseDistressStage(v) {
  if (v == null || v === "") return null;
  const stage = String(v).trim().toLowerCase();
  if (stage === "all") return null;
  if (DISTRESS_STAGE_VALUES.has(stage)) return stage;
  throw new DiscoveryQueryError(400, "Invalid distressStage");
}
const DISTRESS_STAGE_SOURCE_EXPR = "lower(btrim(coalesce(source_key,'')))";
const DISTRESS_STAGE_PROGRAM_EXPR = "lower(btrim(coalesce(nullif(auction_program,''), provenance->'sourceFacts'->>'auctionProgram', '')))";
// Mirrors server/scrapers/normalization.js mapDistressStage(source, saleDate, auctionProgram)
// so PostgreSQL and in-memory filtering agree on every sale-type bucket.
const DISTRESS_STAGE_SQL =
  `(CASE `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} IN ('hud','fannie','freddie','va','fdic','treasury','irs','gsa','landbank','landbanksearch','usda','hud-homestore','fannie-homepath','freddie-homesteps','va-vrm','fdic-asset-sales','usda-resales','treasury-forfeiture','irs-auctions','gsa-real-estate-sales') THEN 'reo' `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} IN ('trustee','county-trustee-sale','bid4assets') THEN 'scheduled' `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} = 'tax_sale' OR ${DISTRESS_STAGE_SOURCE_EXPR} ~ 'tax[-_[:space:]]{0,1}sale|tax[-_[:space:]]{0,1}deed|tax[-_[:space:]]{0,1}lien' OR ${DISTRESS_STAGE_PROGRAM_EXPR} ~ 'tax[-_[:space:]]{0,1}sale|tax[-_[:space:]]{0,1}deed|tax[-_[:space:]]{0,1}lien' THEN 'tax_sale' `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} IN ('sheriff','civilview','ohio-sheriff-sale') THEN `
  + `(CASE WHEN sale_date IS NOT NULL AND (sale_date::timestamp AT TIME ZONE 'UTC') <= (NOW() + INTERVAL '30 days') THEN 'scheduled' ELSE 'pre_foreclosure' END) `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} = 'servicelink' AND ${DISTRESS_STAGE_PROGRAM_EXPR} IN ('traditional','reo','hud reo','bank owned') THEN 'reo' `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} = 'servicelink' AND ${DISTRESS_STAGE_PROGRAM_EXPR} = 'short sale' THEN 'pre_foreclosure' `
  + `WHEN ${DISTRESS_STAGE_SOURCE_EXPR} = 'servicelink' AND (${DISTRESS_STAGE_PROGRAM_EXPR} IN ('tps','cwcot') OR ${DISTRESS_STAGE_PROGRAM_EXPR} ~ 'trustee|third[- ]party|foreclosure') THEN `
  + `(CASE WHEN sale_date IS NOT NULL AND (sale_date::timestamp AT TIME ZONE 'UTC') <= (NOW() + INTERVAL '30 days') THEN 'scheduled' ELSE 'pre_foreclosure' END) `
  + `ELSE 'unknown' END)`;
function parseDate(v, name) {
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)))
    throw new DiscoveryQueryError(400, `Invalid ${name}`);
  // Date.parse rolls impossible calendar dates forward instead of failing, so
  // "2026-02-30" quietly becomes 2026-03-02 and silently shifts a sale-date
  // window. Require the parsed date to round-trip to the same Y-M-D.
  const [y, m, d] = v.split("-").map(Number);
  const round = new Date(`${v}T00:00:00Z`);
  if (
    !Number.isFinite(round.getTime()) ||
    round.getUTCFullYear() !== y ||
    round.getUTCMonth() + 1 !== m ||
    round.getUTCDate() !== d
  )
    throw new DiscoveryQueryError(400, `Invalid ${name}`);
  return v;
}
function parseBbox(v) {
  if (!v) return null;
  const n = v.split(",").map(Number);
  if (
    n.length !== 4 ||
    !n.every(Number.isFinite) ||
    n[1] < -90 ||
    n[1] > 90 ||
    n[3] < -90 ||
    n[3] > 90 ||
    n[0] < -180 ||
    n[0] > 180 ||
    n[2] < -180 ||
    n[2] > 180 ||
    n[0] === n[2] ||
    n[1] >= n[3]
  )
    throw new DiscoveryQueryError(400, "Invalid bbox");
  return n;
}
function queryFromUrl(url) {
  const get = (n) => url.searchParams.get(n);
  const limit = Number(get("limit") || 50);
  const offset = Number(get("offset") || 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new DiscoveryQueryError(
      400,
      "limit must be an integer from 1 to 1000",
    );
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000)
    throw new DiscoveryQueryError(400, "offset must be an integer from 0 to 100000");
  const maxBid = !get("maxBid") ? null : Number(get("maxBid"));
  if (maxBid !== null && (!Number.isFinite(maxBid) || maxBid < 0))
    throw new DiscoveryQueryError(400, "Invalid maxBid");
  const minScore = !get("minScore") ? null : Number(get("minScore"));
  const minEquity = !get("minEquity") ? null : Number(get("minEquity"));
  if (minScore !== null && (!Number.isFinite(minScore) || minScore < 0 || minScore > 100)) throw new DiscoveryQueryError(400, "Invalid minScore");
  if (minEquity !== null && (!Number.isFinite(minEquity) || minEquity < 0)) throw new DiscoveryQueryError(400, "Invalid minEquity");
  const lat = !get("lat") ? null : Number(get("lat"));
  const lng = !get("lng") ? null : Number(get("lng"));
  const radiusKm = !get("radiusKm") ? 100 : Number(get("radiusKm"));
  if ((lat === null) !== (lng === null) || (lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) || (lng !== null && (!Number.isFinite(lng) || lng < -180 || lng > 180)))
    throw new DiscoveryQueryError(400, "lat and lng must be valid coordinates supplied together");
  if (!Number.isFinite(radiusKm) || radiusKm <= 0 || radiusKm > 20000)
    throw new DiscoveryQueryError(400, "radiusKm must be between 0 and 20000");
  const sort = get("sort") === "bid" ? "bid-asc" : (get("sort") || "triage");
  if (!['score', 'date', 'bid-asc', 'equity', 'opportunity', 'triage', 'images'].includes(sort)) throw new DiscoveryQueryError(400, "Invalid sort");
  // Also dropped by the a58f76f refactor. A zoom outside the map's usable range
  // silently produces a query the map layer cannot render; an offset combined
  // with a cursor is ambiguous, because the two describe different positions
  // and the layer silently prefers one. Both reject rather than guess, in line
  // with every other unrecognised value in this function.
  const zoom = get("zoom") == null ? null : Number(get("zoom"));
  if (zoom !== null && (!Number.isFinite(zoom) || zoom < 0 || zoom > 20))
    throw new DiscoveryQueryError(400, "zoom must be from 0 to 20");
  const cursor = get("cursor");
  if (cursor && offset) throw new DiscoveryQueryError(400, "offset cannot be combined with cursor");
  if (minEquity !== null && minEquity > 50000000)
    throw new DiscoveryQueryError(400, "Invalid minEquity");
  // A reversed date range can only ever match zero rows, and "no results" is the
  // one answer the caller cannot act on. This check was dropped by the a58f76f
  // refactor, which inlined the two parseDate calls into the returned literal
  // and took the ordering guard with it. The test that still guarded it had
  // been failing ever since, invisibly: the quality gate classified every
  // failure in this suite as skip_env because its DATABASE_URL is unset in CI.
  // Reject, consistent with how every other unrecognised value here is handled.
  const saleFrom = parseDate(get("saleFrom"), "saleFrom");
  const saleTo = parseDate(get("saleTo"), "saleTo");
  if (saleFrom && saleTo && saleFrom > saleTo)
    throw new DiscoveryQueryError(400, "saleFrom must not be after saleTo");
  const rawMode = text(get("mode"));
  if (rawMode && rawMode !== "default" && rawMode !== "autocomplete") {
    throw new DiscoveryQueryError(400, "mode must be default or autocomplete");
  }
  return {
    q: text(get("q")),
    state: text(get("state")),
    county: text(get("county")),
    source: text(get("source")),
    type: text(get("type")),
    program: text(get("program")),
    lifecycle: text(get("lifecycle") || get("status")),
    occupancy: text(get("occupancy")),
    freshness: parseFreshness(get("freshness")),
    saleFrom,
    saleTo,
    maxBid,
    minScore,
    minEquity,
    seniorLien: text(get("seniorLien")),
    redemption: text(get("redemption")),
    hasDocuments: parseTristateBool(get("hasDocuments"), "hasDocuments"),
    hasPhoto: parseBool(get("hasPhoto"), "hasPhoto"),
    distressStage: parseDistressStage(get("distressStage")),
    excludeTerminal: parseBool(get("excludeTerminal"), "excludeTerminal"),
    isNew: parseBool(get("isNew"), "isNew"),
    priceDropped: parseBool(get("priceDropped"), "priceDropped"),
    stale: parseBool(get("stale"), "stale"),
    occupancyKnown: parseBool(get("occupancyKnown"), "occupancyKnown"),
    enrolledOnly: parseBool(get("enrolledOnly"), "enrolledOnly"),
    bbox: parseBbox(get("bbox")),
    sort,
    cursor,
    limit,
    offset,
    lat,
    lng,
    radiusKm,
    zoom,
    mode: rawMode || "default",
    ...(get("summary") === "1" || get("summary") === "true" ? { summary: true } : {}),
    ...(get("includeSuperseded") === "1" || get("includeSuperseded") === "true" ? { includeSuperseded: true } : {}),
    facets: (get("facets") || "").split(",").filter(Boolean),
  };
}
function derived(row) {
  // Document evidence is tri-state. A record that carries document evidence is
  // true, a record the publisher explicitly reported as having none is false, and
  // a record that never reached a conclusion stays null. Coercing that last case
  // to false would make `hasDocuments=unknown` unfindable and would let an
  // unexamined record satisfy `hasDocuments=false`, which is a fail-open error.
  //
  // The mirror error is also fail-open and was live here: a document container
  // that is PRESENT but EMPTY is a conclusion - we looked and there are none -
  // so it must be false, not null. Reporting it as null made
  // `hasDocuments=unknown` hunts match records that had in fact been examined.
  //
  // Documents count from EITHER provenance location, and this now mirrors
  // server/intelligence/hunts.js exactly. The two disagreed: the hunt snapshot
  // merges sourceFacts.documents and media.documents and treats a present-empty
  // container as false, while this read only sourceFacts and treated a
  // present-empty container as unknown. So the two halves of one hunt reached
  // opposite conclusions about the same listing - a `hasDocuments=true` hunt
  // missed every listing whose documents arrived through the media pipeline.
  const documentSets = [
    row.provenance?.sourceFacts?.documents,
    row.provenance?.media?.documents,
  ].filter(Array.isArray);
  const hasDocuments =
    row.hasDocuments === true || documentSets.some((documents) => documents.length > 0)
      ? true
      : row.hasDocuments === false || documentSets.length > 0
        ? false
        : null;
  return {
    program:
      row.auctionProgram || row.provenance?.sourceFacts?.auctionProgram || null,
    lifecycle: row.lifecycleStatus || row.status || null,
    outcome: row.transactionOutcome || null,
    hasDocuments,
    freshness: (row.provenance?.origin === "live" || row.provenance?.origin === "email_notice") ? "observed" : "unverified",
  };
}
function publishedRedemptionDays(row) {
  // derivedFields.redemption means the day count came from the state table
  // because the publisher omitted one. That number is not a sale term.
  if (row?.provenance?.derivedFields?.redemption) return null;
  if (row?.redemptionDays == null || row.redemptionDays === "") return null;
  const days = Number(row.redemptionDays);
  return Number.isFinite(days) ? days : null;
}
function matches(row, f) {
  const stateMatch = f.q ? resolveStateQuery(f.q) : null;
  // Admission gate. A record whose declared source is a DISCOVERY_ONLY
  // catalog entry (court docket, cadastral parcel) is never an actionable
  // sale listing, so the in-memory matcher refuses it before any filter
  // runs. A row that carries no source at all is a synthetic/parity fixture
  // shape (real ingestion requires source) and is judged on its filters
  // alone; the store-level gates exclude source-less rows from the feed.
  if (row && typeof row.source === 'string' && row.source !== ''
    && !servesListings(row.source)) return false;
  if (!f.includeSuperseded && row?.provenance?.supersededBy) return false;
  const d = derived(row);
  if (
    f.q &&
    !text(
      [
        row.id,
        row.address,
        row.city,
        row.county,
        row.state,
        row.source,
        row.provenance?.recordId,
        d.program,
      ].join(" "),
    ).includes(f.q) &&
    !(stateMatch && text(row.state).toUpperCase() === stateMatch.stateCode)
  )
    return false;
  for (const [k, v] of [
    ["state", f.state],
    ["county", f.county],
    ["source", f.source],
    ["propType", f.type],
    ["occupancy", f.occupancy],
  ]) {
    if (!v || v === "all") continue;
    const rowFieldVal = (val) => {
      if (k === "county") return stripCountySuffix(val);
      if (k === "propType") return text(normalizeTypeValue(val) || "");
      return text(val);
    };
    const filterFieldVal = (val) => {
      if (k === "county") return stripCountySuffix(val);
      if (k === "propType") return text(normalizeTypeValue(val) || "");
      return text(val);
    };
    // "unknown" is the canonical sentinel for "this field was never determined",
    // not a literal a publisher wrote. It must match a blank field, otherwise
    // selecting Unknown in the workbench can never return the records it describes.
    if (v === "unknown") {
      if (rowFieldVal(row[k]) !== "") return false;
      continue;
    }
    if (v.includes(",")) {
      const parts = v.split(",").map(filterFieldVal).filter(Boolean);
      const rowVal = rowFieldVal(row[k]);
      if (parts.length > 0 && !parts.some((p) => (p === "unknown" ? rowVal === "" : rowVal === p))) return false;
      continue;
    }
    if (rowFieldVal(row[k]) !== filterFieldVal(v)) return false;
  }
  // "unknown" is the canonical sentinel for "this field was never determined",
  // and it applies to the derived fields too. Without it, program=unknown
  // matched nothing at all here while the facet offered the bucket and the SQL
  // returned it - a filter value the caller could select and never get.
  if (f.program && f.program !== "all"
    && (f.program === "unknown" ? text(d.program) !== "" : text(d.program) !== f.program))
    return false;
  if (f.lifecycle && f.lifecycle !== "all"
    && (f.lifecycle === "unknown" ? text(d.lifecycle) !== "" : text(d.lifecycle) !== f.lifecycle))
    return false;
  if (f.freshness && f.freshness !== "all" && d.freshness !== f.freshness)
    return false;
  if (f.distressStage && mapDistressStage(row.source, row.saleDate, derived(row).program) !== f.distressStage)
    return false;
  if (f.saleFrom && (!row.saleDate || row.saleDate < f.saleFrom)) return false;
  if (f.saleTo && (!row.saleDate || row.saleDate > f.saleTo)) return false;
  if (
    f.maxBid != null &&
    (row.openingBid == null || Number(row.openingBid) > f.maxBid)
  )
    return false;
  if (f.minScore != null && (row.dealScore == null || Number(row.dealScore) < f.minScore)) return false;
  if (f.minEquity != null && (row.equity == null || Number(row.equity) < f.minEquity)) return false;
  if (f.seniorLien === "clean" && (!row.seniorLienRisk || ["high", "unknown"].includes(row.seniorLienRisk))) return false;
  if (f.seniorLien === "risk" && row.seniorLienRisk !== "high") return false;
  const publishedRedemption = publishedRedemptionDays(row);
  if (f.redemption === "immediate" && publishedRedemption !== 0) return false;
  if (f.redemption === "redemption_active" && !(publishedRedemption > 0)) return false;
  if (f.hasDocuments === "unknown") {
    if (d.hasDocuments !== null && d.hasDocuments !== undefined) return false;
  } else if (f.hasDocuments != null && d.hasDocuments !== f.hasDocuments)
    return false;
  if (f.hasPhoto !== null && hasPhotoEvidence(row) !== f.hasPhoto) return false;
  if (typeof f.excludeTerminal === 'boolean' && isTerminalForRanking(row) === f.excludeTerminal) return false;

  if (typeof f.isNew === 'boolean' && isNewObservationRow(row) !== f.isNew) return false;
  if (typeof f.priceDropped === 'boolean' && isPriceDroppedRow(row) !== f.priceDropped) return false;
  if (typeof f.stale === 'boolean' && isStaleObservationRow(row) !== f.stale) return false;
  if (typeof f.occupancyKnown === 'boolean' && isOccupancyKnownRow(row) !== f.occupancyKnown) return false;
  if (typeof f.enrolledOnly === 'boolean' && isEnrolledAssessorRow(row) !== f.enrolledOnly) return false;
  if (f.bbox) {
    const [w, s, e, n] = f.bbox,
      lat = Number(row.lat),
      lng = Number(row.lng);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < s ||
      lat > n ||
      (w <= e ? lng < w || lng > e : lng < w && lng > e)
    )
      return false;
  }
  if (f.lat != null && f.lng != null) {
    const dLat = (Number(row.lat) - f.lat) * Math.PI / 180;
    const dLng = (Number(row.lng) - f.lng) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(f.lat * Math.PI / 180) * Math.cos(Number(row.lat) * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    const distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (!Number.isFinite(distanceKm) || distanceKm > f.radiusKm) return false;
  }
  return true;
}
const TERMINAL_STATUSES = new Set([
  'sold', 'closed', 'cancelled', 'canceled', 'ended', 'completed',
  'retired', 'withdrawn', 'redeemed', 'dismissed', 'settled',
  'discontinued', 'vacated', 'writ expired', 'expired',
]);
const TERMINAL_LIFECYCLE_RE = /(?:reverted\s+to\s+(?:plaintiff|beneficiary)|(?:purchased|sold)\s*[-:]\s*(?:3rd|third)[-\s]*party|(?:purchased|sold)\s*[-:]\s*(?:plaintiff|beneficiary)|(?:^|[^a-z0-9])(?:closed|sold)(?:$|[^a-z0-9])|dismiss|settl|cancel|writ\s+expired|\bexpired\b|withdraw|discontinu|redeem|vacat)/i;
const NON_ACCEL_TERMINAL_SQL =
  "("
  + "lower(coalesce(status, '')) IN ('sold', 'closed', 'cancelled', 'canceled', 'ended', 'completed', 'retired', 'withdrawn', 'redeemed', 'dismissed', 'settled', 'discontinued', 'vacated', 'writ expired', 'expired') "
  + "OR lower(coalesce(lifecycle_status, '')) ~ '(reverted[[:space:]]+to[[:space:]]+(plaintiff|beneficiary)|(purchased|sold)[[:space:]]*[-:][[:space:]]*(3rd|third)[- [:space:]]*party|(purchased|sold)[[:space:]]*[-:][[:space:]]*(plaintiff|beneficiary)|(^|[^a-z0-9])(closed|sold)($|[^a-z0-9])|dismiss|settl|cancel|writ[[:space:]]+expired|(^|[^a-z0-9])expired($|[^a-z0-9])|withdraw|discontinu|redeem|vacat)' "
  + "OR nullif(coalesce(nullif(transaction_outcome, ''), provenance->'sourceFacts'->>'transactionOutcome', ''), '') IS NOT NULL "
  + "OR (provenance ? 'publisherAbsence') "
  + "OR (provenance ? 'supersededBy')"
  + ")";
function isTerminalForRanking(row) {
  if (!row || typeof row !== "object") return false;
  const st = String(row.status || "").trim().toLowerCase();
  if (TERMINAL_STATUSES.has(st)) return true;
  const lc = String(row.lifecycleStatus ?? row.lifecycle_status ?? "").trim();
  if (lc && TERMINAL_LIFECYCLE_RE.test(lc)) return true;
  const prov = row.provenance && typeof row.provenance === "object" ? row.provenance : null;
  const tx = row.transactionOutcome ?? row.transaction_outcome ?? prov?.sourceFacts?.transactionOutcome ?? null;
  if (tx && String(tx).trim()) return true;
  if (prov?.publisherAbsence || prov?.supersededBy) return true;
  return false;
}
function isNewObservationRow(row, now = Date.now()) {
  if (row?.triage?.isNew === true) return true;
  const ts = row?.sourceObservedAt || row?.provenance?.observedAt || row?.fetchedAt || "";
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && (now - ms) <= 48 * 3_600_000;
}
function isStaleObservationRow(row, now = Date.now()) {
  if (row?.sourceFreshness?.status === 'stale') return true;
  if (Number(row?.triage?.staleDays) > 30) return true;
  const ts = row?.sourceObservedAt || "";
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && (now - ms) > 72 * 3_600_000;
}
function isOccupancyKnownRow(row) {
  const occ = text(row?.occupancy);
  return Boolean(occ && !PROP_TYPE_UNKNOWN_LITERALS.has(occ));
}
function isPriceDroppedRow(row) {
  if (row?.triage?.priceDropped === true || row?.priceDropped === true) return true;
  if (row?.provenance?.derivedFields?.priceDropped === true) return true;
  const dropCount = Number(row?.provenance?.sourceFacts?.priceDropCount);
  if (Number.isFinite(dropCount) && dropCount > 0) return true;
  const prior = Number(row?.priorOpeningBid ?? row?.provenance?.sourceFacts?.priorOpeningBid);
  const curr = Number(row?.openingBid);
  return Number.isFinite(prior) && Number.isFinite(curr) && curr > 0 && prior > curr;
}
function positiveNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function actionableEvidenceTier(row) {
  if (!row || typeof row !== "object") return 0;
  const prov = row.provenance && typeof row.provenance === "object" ? row.provenance : null;
  const facts = prov?.sourceFacts || {};
  const hasPriceOrRoll = positiveNum(row.openingBid ?? row.opening_bid) !== null
    || positiveNum(facts.upsetPrice) !== null
    || positiveNum(facts.approximateUpsetPrice?.amount) !== null
    || Boolean(prov?.derivedFields?.assessorRoll?.parcel);
  const lat = row.lat ?? row.latitude;
  const lng = row.lng ?? row.longitude;
  const hasCoords = lat !== null && lat !== undefined && lng !== null && lng !== undefined
    && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
  return (hasPriceOrRoll ? 2 : 0) + (hasCoords ? 1 : 0);
}
function triageSortKey(row, now) {
  if (isTerminalForRanking(row)) return -1e14;
  const triagePriorityRaw = row.triagePriority ?? row.triage_priority;
  const triagePriority = triagePriorityRaw === null || triagePriorityRaw === undefined ? null : Number(triagePriorityRaw);
  const saleDateRaw = row.saleDate || row.sale_date || null;
  const saleDate = saleDateRaw ? Date.parse(saleDateRaw) : null;
  const startOfToday = Math.floor(now / 86400000) * 86400000;
  const hasSaleDate = saleDate !== null && Number.isFinite(saleDate);
  const upcoming = hasSaleDate && saleDate >= startOfToday;
  const isPastSale = hasSaleDate && saleDate < startOfToday;
  const days = upcoming ? (saleDate - startOfToday) / 86400000 : 0;
  const dateComp = upcoming ? 1e6 - Math.min(1e6, Math.max(0, days)) : 0;
  const photoStr = row.photo ?? row.photoUrl ?? row.photo_url ?? row?.provenance?.media?.photo;
  const hasPhoto = Boolean((Array.isArray(row.images) && row.images.length > 0) || (typeof photoStr === 'string' && photoStr.trim()));
  if (triagePriority !== null && Number.isFinite(triagePriority)) {
    if (isPastSale) return -1e11 + (triagePriority * 1e3);
    if (upcoming) {
      return Math.min(99.5e8, triagePriority * 1e8 + (hasPhoto ? 10e8 : 0)) + dateComp;
    }
    return triagePriority * 1e8 + (hasPhoto ? 5e7 : 0);
  }
  if (upcoming) return dateComp + (hasPhoto ? 5e7 : 0);
  if (isPastSale) return -1e12;
  return -1;
}
function compare(a, b, sort, resolvedState = null) {
  if (resolvedState && (sort === "score" || sort === "opportunity" || sort === "triage" || !sort)) {
    const aStateMatch = text(a.state).toUpperCase() === resolvedState;
    const bStateMatch = text(b.state).toUpperCase() === resolvedState;
    if (aStateMatch !== bStateMatch) return aStateMatch ? -1 : 1;
  }
  if (sort === 'triage') {
    const aTriageKey = triageSortKey(a, Date.now());
    const bTriageKey = triageSortKey(b, Date.now());
    if (aTriageKey !== bTriageKey) return bTriageKey - aTriageKey;
    return String(b.id).localeCompare(String(a.id));
  }
  let av,
    bv,
    asc = false;
  const now = Date.now();
  if (sort === "score" || sort === "opportunity") {
    const aTerm = isTerminalForRanking(a);
    const bTerm = isTerminalForRanking(b);
    if (aTerm !== bTerm) return aTerm ? 1 : -1;
  }
  if (sort === "date") {
    av = a.saleDate ? Date.parse(a.saleDate) : null;
    bv = b.saleDate ? Date.parse(b.saleDate) : null;
    asc = true;
    // Same rule as pgSort's date expression: upcoming sales first, concluded
    // and past ones after them, whatever the date inside each group.
    const aPast = av !== null && Number.isFinite(av) && av < now;
    const bPast = bv !== null && Number.isFinite(bv) && bv < now;
    if (aPast !== bPast) return aPast ? 1 : -1;
  } else if (sort === "bid-asc") {
    av = a.openingBid;
    bv = b.openingBid;
    asc = true;
  } else if (sort === "images") {
    const galleryCount = (row) => (Array.isArray(row?.images) ? row.images.length : 0);
    av = galleryCount(a) * 2 + (a?.photo ? 1 : 0);
    bv = galleryCount(b) * 2 + (b?.photo ? 1 : 0);
  } else if (sort === "equity") {
    av = a.equity;
    bv = b.equity;
  } else {
    av = a.dealScore;
    bv = b.dealScore;
  }
  const ak = Number.isFinite(Number(av)) && av !== null,
    bk = Number.isFinite(Number(bv)) && bv !== null;
  if (ak !== bk) return ak ? -1 : 1;
  if (ak && Number(av) !== Number(bv))
    return asc ? Number(av) - Number(bv) : Number(bv) - Number(av);
  if (sort === "score" || sort === "opportunity" || sort === "triage") {
    if (sort === "score" || sort === "opportunity") {
      const aTier = actionableEvidenceTier(a);
      const bTier = actionableEvidenceTier(b);
      if (aTier !== bTier) return bTier - aTier;
    }
    if (sort === "opportunity") {
      const aTriage = Number(a.triagePriority ?? a.triage_priority ?? 0);
      const bTriage = Number(b.triagePriority ?? b.triage_priority ?? 0);
      if (aTriage !== bTriage) return bTriage - aTriage;
    }
    const aDateRaw = a.saleDate || a.sale_date || null;
    const bDateRaw = b.saleDate || b.sale_date || null;
    const aDate = aDateRaw ? Date.parse(aDateRaw) : null;
    const bDate = bDateRaw ? Date.parse(bDateRaw) : null;
    const aValid = aDate !== null && Number.isFinite(aDate);
    const bValid = bDate !== null && Number.isFinite(bDate);
    const aUpcoming = aValid && aDate >= now;
    const bUpcoming = bValid && bDate >= now;
    if (aUpcoming !== bUpcoming) return aUpcoming ? -1 : 1;
    if (aUpcoming && bUpcoming && aDate !== bDate) return aDate - bDate;
    if (!aUpcoming && !bUpcoming && aValid !== bValid) return aValid ? -1 : 1;
    if (!aUpcoming && !bUpcoming && aValid && bValid && aDate !== bDate) return bDate - aDate;
    const aTriage = Number(a.triagePriority ?? a.triage_priority ?? 0);
    const bTriage = Number(b.triagePriority ?? b.triage_priority ?? 0);
    if (aTriage !== bTriage) return bTriage - aTriage;
  }
  // The id tie-break has to follow the sort direction, because pgSearch orders
  // `expr ${dir}, id ${dir}`. It used to always compare ascending, so every
  // DESC sort - score and equity, the two defaults that matter - returned
  // p1..p7 here and p7..p1 there. With the whole inventory scoring null, that
  // tie-break is the ONLY thing deciding the order, so the two backends showed
  // opposite rankings for identical data.
  return asc
    ? String(a.id).localeCompare(String(b.id))
    : String(b.id).localeCompare(String(a.id));
}
function buildFacets(rows, fields) {
  const allowed = {
    state: (r) => r.state,
    county: (r) => r.county,
    source: (r) => r.source,
    type: (r) => normalizeTypeValue(r.propType),
    program: (r) => derived(r).program,
    lifecycle: (r) => derived(r).lifecycle,
    occupancy: (r) => r.occupancy,
    freshness: (r) => derived(r).freshness,
    distressStage: (r) => mapDistressStage(r.source, r.saleDate, derived(r).program),
  };
  return Object.fromEntries(
    fields
      .filter((f) => allowed[f])
      .map((f) => {
        const counts = new Map();
        for (const r of rows) {
          const v = allowed[f](r) || "unknown";
          counts.set(String(v), (counts.get(String(v)) || 0) + 1);
        }
        return [
          f,
          [...counts]
            .map(([value, count]) => ({ value, count }))
            .sort(
              (a, b) => b.count - a.count || a.value.localeCompare(b.value),
            ),
        ];
      }),
  );
}
function pgWhere(f, start = 1, options = {}) {
  const accel = options.accelerated === true;
  const p = [],
    w = [];
  // Admission gate. The inline literal list is deliberate: pgWhere's bound
  // parameter positions are pinned by the discovery parity suite, and
  // listingServingSourceSqlList() is built parameter-free for exactly this
  // caller (see server/sources/catalog.js). DISCOVERY_ONLY and uncataloged
  // sources never enter the SQL inventory.
  w.push(`source_key IN (${listingServingSourceSqlList()})`);
  const add = (sql, v) => {
    w.push(sql.replace("?", `$${start + p.length}`));
    p.push(v);
  };
  for (const [col, v] of [
    // Order matters: it is the order the bound parameters appear in, and the
    // discovery backend suite pins which filter lands at which position.
    ["state", f.state],
    ["county", f.county],
    ["source_key", f.source],
    ["prop_type", f.type],
    // These two are derived, not stored: matches() reads the column first and
    // falls back - auction_program to provenance.sourceFacts.auctionProgram,
    // lifecycle_status to status. The SQL has to carry the same fallback or the
    // two backends select different records. Measured against the live store the
    // columns happen to be populated, which is exactly why this stayed hidden:
    // a row whose value only exists in the fallback matched in memory and not
    // in SQL. lifecycle_status also needs nullif, because '' is falsy for the
    // memory accessor and coalesce would happily return it instead of status.
    // nullif on both sides - facet and filter must name the same literal, and
    // the blank-string fold is what makes the 'unknown' sentinel on either
    // backend agree with the in-memory falsy-to-unknown rule.
    ["nullif(coalesce(auction_program, provenance->'sourceFacts'->>'auctionProgram'),'')", f.program],
    ["coalesce(nullif(lifecycle_status,''), status)", f.lifecycle],
    ["occupancy", f.occupancy],
  ]) {
    if (!v || v === "all") continue;
    const sqlCol = accel && col.startsWith("nullif(coalesce(auction_program")
      ? "discovery_program"
      : col;
    // Mirrors the in-memory matcher: "unknown" selects records whose field was
    // never determined, so it must test for NULL/blank rather than the literal.
    if (v === "unknown") {
      if (col === "prop_type") {
        w.push("(coalesce(prop_type,'')='' OR lower(btrim(prop_type)) IN ('unknown','n/a','none','-'))");
      } else {
        w.push(`coalesce(${sqlCol},'')=''`);
      }
      continue;
    }
    const isCountyCol = col === "county";
    const isTypeCol = col === "prop_type";
    const colExpr = isCountyCol
      ? "regexp_replace(btrim(regexp_replace(regexp_replace(regexp_replace(lower(coalesce(county,'')), '[''’]', '', 'g'), '\\.+', ' ', 'g'), '\\s+(county|parish|borough)\\s*$', '')), '[\\s\\-]+', '', 'g')"
      : `lower(${sqlCol})`;
    const normFilterPart = (part) => {
      if (isCountyCol) return stripCountySuffix(part);
      if (isTypeCol) return text(normalizeTypeValue(part) || part);
      return part.trim().toLowerCase();
    };
    if (v.includes(",")) {
      const rawParts = v.split(",").map(normFilterPart).filter(Boolean);
      const parts = isTypeCol ? [...new Set(rawParts.flatMap((part) => { const aliasSql = PROP_TYPE_ALIAS_SQL[part.toLowerCase()]; return aliasSql ? [part, ...Array.from(aliasSql.matchAll(/'([^']+)'/g), (m) => m[1])] : [part]; }))] : rawParts;
      if (parts.length > 0) {
        const hasUnknown = parts.includes("unknown");
        const known = parts.filter((part) => part !== "unknown");
        if (hasUnknown && known.length > 0) {
          add(`(coalesce(${sqlCol},'')='' OR ${colExpr} = ANY(?::text[]))`, known);
        } else if (hasUnknown) {
          w.push(`coalesce(${sqlCol},'')=''`);
        } else {
          add(`${colExpr} = ANY(?::text[])`, known);
        }
      }
      continue;
    }
    if (isCountyCol) {
      const idx = start + p.length;
      p.push(normFilterPart(v));
      w.push(`(lower(${sqlCol})=$${idx} OR ${colExpr}=$${idx})`);
    } else if (isTypeCol) {
      const normalizedType = normFilterPart(v);
      const aliasList = PROP_TYPE_ALIAS_SQL[normalizedType];
      if (aliasList) {
        const idx = start + p.length;
        p.push(normalizedType);
        w.push(`(lower(prop_type)=$${idx} OR lower(btrim(prop_type)) IN ${aliasList})`);
      } else {
        add(`lower(${sqlCol})=?`, normalizedType);
      }
    } else {
      add(`lower(${sqlCol})=?`, normFilterPart(v));
    }
  }
  if (f.q) {
    // The same derived program matches() searches: a record whose program only
    // exists in provenance is findable by keyword there and was invisible here,
    // which the parity matrix caught (q=hud reo returned [] against memory's
    // ["b"]).
    //
    // ILIKE treats %, _ and backslash as pattern metacharacters, but the
    // in-memory matcher is a literal .includes() substring test (see matches()
    // above). Unescaped, q=100% matched every Postgres row and none in memory.
    // Escape the metacharacters so both backends apply the same literal rule.
    const literalQuery = f.q.replace(/[\\%_]/g, (ch) => '\\' + ch);
    const qExpr = accel
      ? "discovery_search_text"
      : "(coalesce(id,'')||' '||coalesce(address,'')||' '||coalesce(city,'')||' '||coalesce(county,'')||' '||coalesce(source_key,'')||' '||coalesce(auction_program, provenance->'sourceFacts'->>'auctionProgram','')||' '||coalesce(provenance->>'recordId',''))";
    const stateMatch = resolveStateQuery(f.q);
    if (stateMatch) {
      const first = start + p.length;
      p.push(`%${literalQuery}%`, stateMatch.stateCode);
      w.push(`(${qExpr} ILIKE $${first} ESCAPE '\\' OR upper(state) = $${first + 1})`);
    } else {
      add(`${qExpr} ILIKE ? ESCAPE '\\'`, `%${literalQuery}%`);
    }
  }
  if (f.saleFrom) add("sale_date>=?", f.saleFrom);
  if (f.saleTo) add("sale_date<=?", f.saleTo);
  if (f.maxBid != null) add("opening_bid<=?", f.maxBid);
  if (f.minScore != null) add("deal_score>=?", f.minScore);
  if (f.minEquity != null) add("equity_spread>=?", f.minEquity);
  if (f.seniorLien === "clean") w.push("senior_lien_risk IS NOT NULL AND senior_lien_risk NOT IN ('high','unknown')");
  else if (f.seniorLien === "risk") w.push("senior_lien_risk='high'");
  // `#>` avoids the jsonb `?` operator, which this builder treats as a placeholder.
  // A state-table stamp lives at derivedFields.redemption and must not satisfy
  // a published-term filter. A missing provenance path stays eligible.
  if (f.redemption === "immediate") w.push("redemption_days=0 AND provenance #> '{derivedFields,redemption}' IS NULL");
  else if (f.redemption === "redemption_active") w.push("redemption_days>0 AND provenance #> '{derivedFields,redemption}' IS NULL");
  // Document evidence is tri-state and can arrive in three places, exactly as
  // derived() reads them: the has_documents column, and the sourceFacts.documents
  // and media.documents arrays. The SQL used to test `has_documents IS NULL`
  // alone, so a record whose documents arrived through either provenance
  // container was memory-true but SQL-unknown - the parity suite caught it
  // returning 16 rows where memory returned 4. A container that is present but
  // EMPTY is still a conclusion ("we looked, there are none") and must be false,
  // which is what the separate PRESENCE terms below exist for. jsonb_typeof
  // guards jsonb_array_length, which raises on a non-array, so a malformed
  // container is ignored rather than exploding the query.
  const documentArray = (container) =>
    `(CASE WHEN jsonb_typeof(provenance->'${container}'->'documents')='array' `
    + `THEN jsonb_array_length(provenance->'${container}'->'documents') END)`;
  const documentPresent = (container) =>
    `(jsonb_typeof(provenance->'${container}'->'documents')='array')`;
  // Both predicates must be total. `has_documents IS TRUE` is NULL when the
  // column is NULL, and jsonb_typeof(NULL) is NULL too, so an unguarded OR
  // chain collapses the whole comparison to NULL and `NOT NULL` filters the row
  // out instead of classifying it. Everything folds to false first.
  const docsTrue = `(coalesce(has_documents IS TRUE,false) OR greatest(coalesce(${documentArray("sourceFacts")},0),coalesce(${documentArray("media")},0))>0)`;
  const docsFalseRaw = `(coalesce(has_documents IS FALSE,false) OR coalesce(${documentPresent("sourceFacts")},false) OR coalesce(${documentPresent("media")},false))`;
  // A present container is a conclusion, but only a non-empty one means "yes",
  // and true has to win: a row whose sourceFacts.documents holds a document is
  // true even though the column is NULL and the container is "present". So
  // false is "concluded absent" AND NOT "concluded present" - the same ordering
  // derived() uses.
  const docsFalse = `((${docsFalseRaw}) AND NOT ${docsTrue})`;
  if (f.hasDocuments === "unknown") w.push(`NOT ${docsTrue} AND NOT ${docsFalse}`);
  else if (f.hasDocuments === true) w.push(docsTrue);
  else if (f.hasDocuments === false) w.push(docsFalse);
  if (f.hasPhoto === true) w.push("(nullif(photo_url,'') IS NOT NULL OR COALESCE(array_length(images,1),0) > 0)");
  else if (f.hasPhoto === false) w.push("(nullif(photo_url,'') IS NULL AND COALESCE(array_length(images,1),0) = 0)");
  if (f.freshness && f.freshness !== "all") {
    if (f.freshness === "observed") w.push(accel ? "discovery_is_live IS TRUE" : "provenance->>'origin' IN ('live', 'email_notice')");
    else if (f.freshness === "unverified")
      w.push(accel ? "discovery_is_live IS NOT TRUE" : "coalesce(provenance->>'origin','') NOT IN ('live', 'email_notice')");
    else throw new DiscoveryQueryError(400, "Invalid freshness");
  }
  if (f.distressStage) add(`${DISTRESS_STAGE_SQL} = ?`, f.distressStage);
  if (f.bbox) {
    const [west, south, east, north] = f.bbox;
    add("latitude>=?", south);
    add("latitude<=?", north);
    if (west <= east) {
      add("longitude>=?", west);
      add("longitude<=?", east);
    } else {
      const first = start + p.length;
      p.push(west, east);
      w.push(`(longitude>=$${first} OR longitude<=$${first + 1})`);
    }
  }
  if (!f.includeSuperseded) w.push("provenance #> '{supersededBy}' IS NULL");
  const terminalCond = accel ? "discovery_terminal" : NON_ACCEL_TERMINAL_SQL;
  if (f.excludeTerminal === true) w.push(`NOT ${terminalCond}`);
  else if (f.excludeTerminal === false) w.push(terminalCond);
  if (f.isNew === true) w.push("(source_observed_at IS NOT NULL AND source_observed_at >= NOW() - INTERVAL '48 hours')");
  else if (f.isNew === false) w.push("(source_observed_at IS NULL OR source_observed_at < NOW() - INTERVAL '48 hours')");
  if (f.occupancyKnown === true) w.push("(nullif(btrim(coalesce(occupancy,'')),'') IS NOT NULL AND lower(btrim(occupancy)) NOT IN ('unknown','n/a','none','unspecified','-'))");
  else if (f.occupancyKnown === false) w.push("(nullif(btrim(coalesce(occupancy,'')),'') IS NULL OR lower(btrim(occupancy)) IN ('unknown','n/a','none','unspecified','-'))");
  const priceDropSql = "((provenance->'derivedFields'->>'priceDropped') = 'true' OR ((provenance->'sourceFacts'->>'priceDropCount') ~ '^[0-9]+$' AND (provenance->'sourceFacts'->>'priceDropCount')::int > 0) OR (opening_bid > 0 AND (provenance->'sourceFacts'->>'priorOpeningBid') ~ '^[0-9]+([.][0-9]+)?$' AND (provenance->'sourceFacts'->>'priorOpeningBid')::numeric > opening_bid))";
  if (f.priceDropped === true) w.push(priceDropSql);
  else if (f.priceDropped === false) w.push(`NOT ${priceDropSql}`);
  if (f.stale === true) w.push("(source_observed_at IS NOT NULL AND source_observed_at < NOW() - INTERVAL '72 hours')");
  else if (f.stale === false) w.push("(source_observed_at IS NULL OR source_observed_at >= NOW() - INTERVAL '72 hours')");
  if (f.enrolledOnly === true) w.push(ENROLLED_ASSESSOR_SQL);
  else if (f.enrolledOnly === false) w.push(`NOT ${ENROLLED_ASSESSOR_SQL}`);
  if (f.lat != null && f.lng != null) {
    const first = start + p.length;
    w.push(`ST_DWithin(geog, ST_SetSRID(ST_MakePoint($${first},$${first + 1}),4326)::geography,$${first + 2})`);
    p.push(f.lng, f.lat, f.radiusKm * 1000);
  }
  return { sql: w.length ? ` WHERE ${w.join(" AND ")}` : "", params: p };
}
// One rule, one place. pgSearch orders `expr dir, id dir` and the memory path
// now tie-breaks ids the same way, so both read the direction from here rather
// than each deciding it.
function sortDirection(sort) {
  return sort === "date" || sort === "bid-asc" ? "ASC" : "DESC";
}
function pgSort(f, options = {}) {
  const stateMatch = f.q ? resolveStateQuery(f.q) : null;
  const stateBoostSql = stateMatch
    ? ` + (CASE WHEN upper(state) = '${stateMatch.stateCode}' THEN 2e14::float8 ELSE 0::float8 END)`
    : "";
  const accel = options.accelerated === true;
  // "Date" means soonest opportunity first, not oldest record first. Ascending
  // sale_date put every concluded auction ahead of every upcoming one - and
  // there are 2,026 of the former against 1,906 of the latter, so the first
  // page was entirely past sales. The served legacy UI has always labelled this
  // "Soonest sale date", which the plain ascending sort contradicted outright.
  //
  // Past dates are pushed beyond every future one by adding 1e12 to their
  // epoch, which keeps the expression a SINGLE float8 scalar: the cursor builds
  // a row-comparison `(${expr}, id) < ($n, $m)` and selects `${expr}::float8`,
  // so a tuple expression would break pagination. Undated rows stay NULL and
  // sort last, as before.
  if (f.sort === "date")
    return {
      expr: "(CASE WHEN sale_date >= CURRENT_DATE THEN extract(epoch from sale_date) "
        + "ELSE 1e12 + extract(epoch from sale_date) END)",
      dir: sortDirection("date"),
    };
  if (f.sort === "bid-asc")
    return { expr: "coalesce(opening_bid,1e30)", dir: sortDirection("bid-asc") };
  // Score and equity are DERIVED, exactly as the projection and matches() read
  // them: null unless the record carries an opening amount and an estimate
  // range. Sorting on the stored column ranked records by a number the API then
  // withheld, so `sort=score` could put a scored-but-unquotable record first
  // while its card showed no score - and the in-memory matcher, which sorts on
  // the derived value, put it elsewhere. Masked only because no record in the
  // live store carries a deal_score today, which is a fact about the data and
  // not about the query.
  const derivedEquity = "CASE WHEN opening_bid > 0 AND est_low > 0 AND est_high >= est_low "
    + "THEN GREATEST(0, ((est_low + est_high) / 2.0) - opening_bid) ELSE NULL END";
  const derivedScore = "CASE WHEN opening_bid > 0 AND est_low > 0 AND est_high >= est_low AND "
    + notNominalBidSql({ bid: "opening_bid", valuation: "((est_low + est_high) / 2.0)" })
    + " THEN deal_score ELSE NULL END";
  // -1 sorts last for both, matching compare()'s value-before-null: a real
  // equity spread is >= 0 (GREATEST(0, ...)) and deal_score is constrained to
  // 1..99, so nothing real collides with the sentinel.
  if (f.sort === "images")
    return {
      expr: "(COALESCE(array_length(images, 1), 0) * 2 + (CASE WHEN nullif(photo_url, '') IS NOT NULL THEN 1 ELSE 0 END))::float8",
      dir: sortDirection("images"),
    };
  if (f.sort === "equity")
    return { expr: `coalesce(${derivedEquity},-1)`, dir: sortDirection("equity") };
  const terminalSql = accel
    ? "discovery_terminal"
    : NON_ACCEL_TERMINAL_SQL;
  if (f.sort === "triage") {
    const hasPhotoSql = accel
      ? "(coalesce(array_length(images, 1), 0) > 0 OR nullif(photo_url, '') IS NOT NULL)"
      : "(nullif(provenance->'media'->>'photo', '') IS NOT NULL)";
    const upcomingBoostSql = `(CASE WHEN ${hasPhotoSql} THEN 10e8::float8 ELSE 0 END)`;
    const tieBoostSql = `(CASE WHEN ${hasPhotoSql} THEN 5e7::float8 ELSE 0 END)`;
    return {
      expr: `((CASE `
        + `WHEN ${terminalSql} THEN -1e14::float8 `
        + "WHEN sale_date IS NOT NULL AND sale_date < CURRENT_DATE AND triage_priority IS NOT NULL THEN -1e11::float8 + (triage_priority * 1e3) "
        + "WHEN sale_date IS NOT NULL AND sale_date < CURRENT_DATE THEN -1e12::float8 "
        + `WHEN triage_priority IS NOT NULL AND sale_date >= CURRENT_DATE THEN LEAST(99.5e8::float8, (triage_priority * 1e8) + ${upcomingBoostSql}) + (1e6 - LEAST(1e6, GREATEST(0, (sale_date - CURRENT_DATE)))) `
        + `WHEN triage_priority IS NOT NULL THEN (triage_priority * 1e8) + ${tieBoostSql} `
        + `WHEN sale_date >= CURRENT_DATE THEN (1e6 - LEAST(1e6, GREATEST(0, (sale_date - CURRENT_DATE)))) + ${tieBoostSql} `
        + "ELSE -1 END)" + stateBoostSql + ")",
      dir: sortDirection("triage"),
    };
  }
  if (f.sort === "score" || f.sort === "opportunity") {
    const actionTierSql = accel
      ? "discovery_action_tier"
      : "("
      + "(CASE WHEN coalesce(opening_bid, 0) > 0 "
      + "OR (CASE WHEN (provenance->'sourceFacts'->>'upsetPrice') ~ '^[0-9]+([.][0-9]+)?$' THEN (provenance->'sourceFacts'->>'upsetPrice')::numeric ELSE 0 END) > 0 "
      + "OR (CASE WHEN (provenance->'sourceFacts'->'approximateUpsetPrice'->>'amount') ~ '^[0-9]+([.][0-9]+)?$' THEN (provenance->'sourceFacts'->'approximateUpsetPrice'->>'amount')::numeric ELSE 0 END) > 0 "
      + "OR (provenance->'derivedFields'->'assessorRoll'->'parcel') IS NOT NULL "
      + "THEN 2 ELSE 0 END) "
      + "+ (CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL THEN 1 ELSE 0 END)"
      + ")";
    const dateTriageSql = "(CASE "
      + "WHEN sale_date >= CURRENT_DATE THEN 2e11 + (1e6 - LEAST(1e6, GREATEST(0, (sale_date - CURRENT_DATE)))) * 1e5 + LEAST(99999, GREATEST(0, coalesce(triage_priority, 0))) "
      + "WHEN sale_date < CURRENT_DATE THEN 1e5 + (1e6 - LEAST(1e6, GREATEST(0, (CURRENT_DATE - sale_date)))) * 1e5 + LEAST(99999, GREATEST(0, coalesce(triage_priority, 0))) "
      + "ELSE LEAST(99999, GREATEST(0, coalesce(triage_priority, 0))) END)";
    if (f.sort === "opportunity") {
      const triageBandSql = "LEAST(99, GREATEST(0, coalesce(triage_priority, 0)))";
      return {
        expr: `((CASE WHEN ${terminalSql} THEN -1e14::float8 ELSE 0::float8 END) + (CASE `
          + `WHEN ${derivedScore} IS NOT NULL THEN 1e13 + (${derivedScore} * 1e10) + (${actionTierSql} * 1e8) + (${triageBandSql} * 1e6) + floor(${dateTriageSql} / 1e6) `
          + `ELSE (${actionTierSql} * 1e12) + (${triageBandSql} * 1e9) + floor(${dateTriageSql} / 1e4) END)${stateBoostSql})`,
        dir: sortDirection("opportunity"),
      };
    }
    return {
      expr: `((CASE WHEN ${terminalSql} THEN -1e14::float8 ELSE 0::float8 END) + (CASE `
        + `WHEN ${derivedScore} IS NOT NULL THEN 1e13 + (${derivedScore} * 1e10) + (${actionTierSql} * 1e8) + floor(${dateTriageSql} / 1e4) `
        + `ELSE (${actionTierSql} * 1e12) + ${dateTriageSql} END)${stateBoostSql})`,
      dir: sortDirection("score"),
    };
  }
  throw new DiscoveryQueryError(400, "Invalid sort");
}
const REVISION_TABLE_MISSING = new WeakSet();
const REVISION_SEQ_MISSING = new WeakSet();
const PG_FACET_CACHE = new WeakMap();
const FACET_CACHE_TTL_MS = 60_000;
const FACET_CACHE_MAX_ENTRIES = 128;

function cloneFacetBuckets(facets) {
  const out = {};
  for (const [k, list] of Object.entries(facets || {})) {
    out[k] = Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
  }
  return out;
}

function getCachedFacets(pool, key) {
  if (!pool || !key) return null;
  const poolCache = PG_FACET_CACHE.get(pool);
  if (!poolCache) return null;
  const hit = poolCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    poolCache.delete(key);
    return null;
  }
  poolCache.delete(key);
  poolCache.set(key, hit);
  return { total: hit.total, facets: cloneFacetBuckets(hit.facets) };
}

function setCachedFacets(pool, key, total, facets) {
  if (!pool || !key) return;
  let poolCache = PG_FACET_CACHE.get(pool);
  if (!poolCache) {
    poolCache = new Map();
    PG_FACET_CACHE.set(pool, poolCache);
  }
  if (poolCache.has(key)) poolCache.delete(key);
  while (poolCache.size >= FACET_CACHE_MAX_ENTRIES) {
    const oldestKey = poolCache.keys().next().value;
    if (oldestKey === undefined) break;
    poolCache.delete(oldestKey);
  }
  poolCache.set(key, {
    expiresAt: Date.now() + FACET_CACHE_TTL_MS,
    total: Number(total) || 0,
    facets: cloneFacetBuckets(facets),
  });
}
function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new DiscoveryQueryError(499, "Client closed request");
    err.name = "AbortError";
    throw err;
  }
}
function getReadPool(database) {
  return typeof database?.getReadPool === "function"
    ? database.getReadPool()
    : database.pool;
}
const REVISION_INFLIGHT = new WeakMap();
const REVISION_TTL_CACHE = new WeakMap();
const REVISION_TTL_MS = 60_000;
async function pgRevisionCoalesced(database) {
  const pool = database?.pool;
  if (!pool) return null;
  const bypassTtl = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  if (!bypassTtl) {
    const cached = REVISION_TTL_CACHE.get(pool);
    if (cached && Date.now() - cached.ts < REVISION_TTL_MS) {
      return cached.value;
    }
  }
  if (REVISION_INFLIGHT.has(pool)) return REVISION_INFLIGHT.get(pool);
  const p = pgRevision(database)
    .then((value) => {
      if (!bypassTtl && value != null) {
        REVISION_TTL_CACHE.set(pool, { value, ts: Date.now() });
      }
      return value;
    })
    .finally(() => {
      if (REVISION_INFLIGHT.get(pool) === p) REVISION_INFLIGHT.delete(pool);
    });
  REVISION_INFLIGHT.set(pool, p);
  return p;
}
async function pgRevision(database) {
  const pool = getReadPool(database);
  if (!REVISION_SEQ_MISSING.has(database.pool) && !REVISION_TABLE_MISSING.has(database.pool)) {
    try {
      const r = await pool.query(
        "SELECT GREATEST(coalesce((SELECT revision FROM discovery_listing_revision WHERE singleton = TRUE), 0), coalesce((SELECT last_value FROM discovery_listing_revision_seq), 0))::text AS revision",
      );
      if (r.rows[0]?.revision != null) return String(r.rows[0].revision);
    } catch (err) {
      if (err && err.code === "42P01") {
        REVISION_SEQ_MISSING.add(database.pool);
      } else {
        throw err;
      }
    }
  }
  if (!REVISION_TABLE_MISSING.has(database.pool)) {
    try {
      const r = await pool.query(
        "SELECT revision::text AS revision FROM discovery_listing_revision WHERE singleton = TRUE",
      );
      if (r.rows[0]?.revision != null) return String(r.rows[0].revision);
    } catch (err) {
      if (err && err.code !== "42P01") throw err;
      REVISION_TABLE_MISSING.add(database.pool);
    }
  }
  const r = await pool.query(
    "SELECT md5(count(*)::text||':'||coalesce(max(updated_at)::text,'')) AS revision FROM listings",
  );
  return r.rows[0].revision;
}
async function pgSearch(database, f, options = {}) {
  const signal = options?.signal;
  throwIfAborted(signal);
  const readPool = getReadPool(database);
  const accelerated = typeof database.hasAcceleratedDiscovery === "function"
    ? await database.hasAcceleratedDiscovery()
    : database.hasDiscoveryAcceleration === true;
  throwIfAborted(signal);
  const where = pgWhere(f, 1, { accelerated });
  const sort = pgSort(f, { accelerated });
  if (f.mode === "autocomplete") {
    const params = [...where.params, f.limit, f.offset || 0];
    const rows = (
      await readPool.query(
        `SELECT id, address, city, county, state, zip FROM listings${where.sql} ORDER BY ${sort.expr} ${sort.dir},id ${sort.dir} LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )
    ).rows;
    return {
      listings: rows,
      total: rows.length,
      page: { hasMore: false, nextCursor: null },
      revision: null,
      facets: {},
    };
  }
  const revision = options?.revision ?? await pgRevisionCoalesced(database),
    binding = hash({ ...f, cursor: null }).slice(0, 24);
  throwIfAborted(signal);
  let cursorClause = "",
    params = [...where.params];
  if (f.cursor) {
    const c = cursorDecode(f.cursor);
    if (c.revision !== revision)
      throw new DiscoveryQueryError(409, "Cursor is stale; restart the search");
    if (c.binding !== binding)
      throw new DiscoveryQueryError(400, "Cursor does not match this query");
    if (!Number.isFinite(Number(c.value)) || !c.id) throw new DiscoveryQueryError(400, "Invalid cursor payload");
    params.push(Number(c.value), String(c.id));
    cursorClause = `${where.sql ? " AND" : " WHERE"} (${sort.expr},id) ${sort.dir === "ASC" ? ">" : "<"} ($${params.length - 1},$${params.length})`;
  }
  params.push(f.limit + 1, f.offset || 0);
  const select = (f.summary && database.summaryListingSelect)
    ? database.summaryListingSelect
    : database.listingSelect;
  if (!select)
    throw new DiscoveryQueryError(
      503,
      "PostgreSQL listing projection is unavailable",
    );
  // Late-row-lookup CTE: sort and paginate on lightweight indexed columns in
  // the inner CTE, then join the full LISTING_SELECT (which includes TOAST
  // columns raw_notice / provenance / cash_to_close_details) only for the
  // ≤limit result IDs.  This prevents dragging heavy TOAST pages through the
  // sort/scan for the entire filtered set.
  const rows = (
    await readPool.query(
      `WITH _page AS (
         SELECT id, ${sort.expr}::float8 AS "cursorValue"
           FROM listings${where.sql}${cursorClause}
          ORDER BY ${sort.expr} ${sort.dir}, id ${sort.dir}
          LIMIT $${params.length - 1} OFFSET $${params.length}
       )
       SELECT ${select}, p."cursorValue"
         FROM _page p
         JOIN listings USING (id)
        ORDER BY p."cursorValue" ${sort.dir}, id ${sort.dir}`,
      params,
    )
  ).rows;
  const hasMore = rows.length > f.limit;
  if (hasMore) rows.pop();
  const { mapPgListingRow } = require("../db/client");
  const listings = rows.map(({ cursorValue, ...r }) => mapPgListingRow(r));
  let total;
  const allowed = {
    state: "state",
    county: "county",
    source: "source_key",
    // type and program get the same nullif blank-fold occupancy has: the
    // filter's "unknown" sentinel is coalesce(col,'')='' (NULL or blank), so
    // a facet that leaves '' as its own bucket advertises a chip the sentinel
    // can never select. Real Postgres exposed this - the embedded engine
    // never ran these {skip: !databaseUrl} parity tests.
    type: "CASE WHEN lower(btrim(coalesce(prop_type,''))) IN ('', 'unknown', 'n/a', 'none', 'unspecified', '-') THEN NULL WHEN lower(btrim(prop_type)) IN ('single family', 'single-family', 'single family home', 'single family residence', 'single-family residence', 'single family residential', 'single-family residential', 'sfr') THEN 'Single Family' WHEN lower(btrim(prop_type)) IN ('manufactured', 'manufactured home', 'mobile', 'mobile home', 'modular', 'modular home') THEN 'Manufactured' WHEN lower(btrim(prop_type)) IN ('land', 'vacant land', 'vacant lot', 'lot', 'acreage', 'raw land') THEN 'Land' WHEN lower(btrim(prop_type)) IN ('condo', 'condominium', 'condo/townhouse') THEN 'Condo' WHEN lower(btrim(prop_type)) IN ('multi family', 'multi-family', 'multi family dwelling', 'multi-family dwelling') THEN 'Multi Family' WHEN lower(btrim(prop_type)) IN ('town house', 'townhouse', 'town home', 'townhome') THEN 'Town House' ELSE btrim(prop_type) END",
    // Program is derived too - auction_program falling back to
    // provenance.sourceFacts.auctionProgram, exactly as matches() reads it and
    // exactly as pgWhere filters it. Grouping by the bare column put any
    // record whose program lives only in provenance into the 'unknown' bucket,
    // so the facet would count it as undetermined while the filter could still
    // find it by its real program: the same lie the lifecycle facet was
    // telling, on the other field with the same fallback.
    program: "nullif(coalesce(auction_program, provenance->'sourceFacts'->>'auctionProgram'),'')",
    // Lifecycle is derived - lifecycle_status falling back to status, exactly as
    // matches() reads it and exactly as pgWhere filters it. Grouping the facet
    // by the bare column put records whose derived value is present into the
    // 'unknown' bucket, so the facet advertised 207 and selecting it returned
    // none: a value the app offered and then could not deliver. Facet and
    // filter have to bucket on the same expression or the count lies.
    lifecycle: "coalesce(nullif(lifecycle_status,''), status)",
    // The buckets here group by the stored string exactly as the publisher
    // wrote it, while pgWhere matches case-insensitively - the same rule the
    // in-memory matcher applies. So a facet count can be narrower than the
    // filter it produces, and publishers that vary casing get several chips
    // for one concept. Live: occupancy offers 'Occupied' (4,316),
    // 'OCCUPIED' (16), 'OWNER OCCUPIED' (4) and 'TENANT OCCUPIED' (1), and
    // filtering 'occupied' correctly returns all 4,332.
    //
    // The sentinel collision beside it is deliberate, not an oversight:
    // 'unknown' is the documented token for "never determined", meaning
    // blank/NULL, which is also what the in-memory matcher tests. Publishers
    // that wrote the literal text 'Unknown' (162 on type, 40 + 7 on
    // occupancy) therefore occupy their own facet bucket that no single
    // filter value can isolate. Lifecycle hits the same collision: fl-dor
    // publishes status = 'unknown' as a real value for 207 records, so the
    // facet buckets them as 'unknown' while `lifecycle=unknown` - which means
    // blank - returns none of them. Splitting the two needs a distinct token
    // in the filter API, not a query change.
    //
    // occupancy: nullif folds the blank-string bucket into the "unknown"
    // sentinel, mirroring the in-memory accessor's falsy-to-"unknown" rule
    // and pgWhere's coalesce(occupancy,'')='' test for that sentinel.
    occupancy: "nullif(occupancy,'')",
    // freshness is derived, not stored. The literals are exactly the buckets
    // derived() returns and parseFreshness accepts, so every option this
    // facet returns can be selected without a 400. The CASE is total, so it
    // can never yield the "unknown" sentinel the freshness parser rejects.
    freshness:
      "CASE WHEN provenance->>'origin' IN ('live', 'email_notice') THEN 'observed' ELSE 'unverified' END",
    distressStage: DISTRESS_STAGE_SQL,
  },
    facets = {};
  const queryAllowed = accelerated
    ? {
      ...allowed,
      program: "discovery_program",
      freshness: "CASE WHEN discovery_is_live THEN 'observed' ELSE 'unverified' END",
    }
    : allowed;
  const validFacets = f.facets.filter((field) => Boolean(queryAllowed[field]));
  for (const field of validFacets) facets[field] = [];
  const canCacheFacets =
    revision != null &&
    revision !== "" &&
    revision !== "0" &&
    revision !== "undefined" &&
    validFacets.length > 0;
  const facetCacheKey = canCacheFacets
    ? JSON.stringify({
      revision,
      accelerated: Boolean(accelerated),
      whereSql: where.sql,
      params: where.params,
      facets: validFacets,
    })
    : null;
  const cachedFacetResult = getCachedFacets(readPool, facetCacheKey);
  if (cachedFacetResult) {
    total = cachedFacetResult.total;
    for (const field of validFacets) {
      facets[field] = cachedFacetResult.facets[field] || [];
    }
  } else {
    if (accelerated && validFacets.length > 1) {
      throwIfAborted(signal);
      const selectCols = validFacets
        .map((field, idx) => `coalesce((${queryAllowed[field]})::text,'unknown') AS f${idx}`)
        .join(", ");
      const groupSets = ["()", ...validFacets.map((_, idx) => `(f${idx})`)].join(", ");
      const giCases = validFacets.map((_, idx) => `WHEN GROUPING(f${idx}) = 0 THEN ${idx}`).join(" ");
      const valCases = validFacets.map((_, idx) => `WHEN GROUPING(f${idx}) = 0 THEN f${idx}`).join(" ");
      const facetSql = `SELECT CASE ${giCases} ELSE -1 END::int AS gi, CASE ${valCases} ELSE 'unknown' END AS value, count(*)::int AS count FROM (SELECT ${selectCols} FROM listings${where.sql}) sub GROUP BY GROUPING SETS (${groupSets}) ORDER BY gi ASC, count DESC, value ASC`;
      const aggRows = (await readPool.query(facetSql, where.params)).rows;
      total = 0;
      for (const row of aggRows) {
        if (row.gi === -1) {
          total = Number(row.count);
        } else {
          const field = validFacets[row.gi];
          if (field) facets[field].push({ value: row.value, count: Number(row.count) });
        }
      }
    } else {
      throwIfAborted(signal);
      if (!hasMore && (f.offset || 0) === 0 && !f.cursor) {
        total = listings.length;
      } else {
        total = Number(
          (
            await readPool.query(
              `SELECT count(*)::int AS count FROM listings${where.sql}`,
              where.params,
            )
          ).rows[0].count,
        );
      }
      for (const field of validFacets) {
        throwIfAborted(signal);
        facets[field] = (
          await readPool.query(
            `SELECT coalesce(${queryAllowed[field]}::text,'unknown') AS value,count(*)::int AS count FROM listings${where.sql} GROUP BY 1 ORDER BY count DESC,value`,
            where.params,
          )
        ).rows;
      }
    }
    if (facetCacheKey && total !== undefined) {
      setCachedFacets(readPool, facetCacheKey, total, facets);
    }
  }
  const last = rows.at(-1);
  return {
    listings,
    total,
    page: {
      hasMore,
      nextCursor: hasMore
        ? cursorEncode({
          revision,
          binding,
          value: Number(last.cursorValue),
          id: last.id,
        })
        : null,
    },
    revision,
    facets,
  };
}
async function pgMap(database, f) {
  if (!f.bbox)
    throw new DiscoveryQueryError(400, "bbox is required for map queries");
  const where = pgWhere(f),
    zoom = Math.max(0, Math.min(20, Number(f.zoom) || 8)),
    grid = Math.max(0.0001, 360 / Math.pow(2, zoom + 4)),
    limit = Math.min(f.limit, 2000),
    params = [...where.params, grid, limit + 1];
  const sql = `SELECT ST_X(ST_Centroid(ST_Collect(geog::geometry)))::float8 AS lng,ST_Y(ST_Centroid(ST_Collect(geog::geometry)))::float8 AS lat,count(*)::int AS count,min(id) AS id,CASE WHEN count(*)=1 THEN min(address) ELSE NULL END AS address,CASE WHEN count(*)=1 THEN min(city) ELSE NULL END AS city,CASE WHEN count(*)=1 THEN min(state) ELSE NULL END AS state,CASE WHEN count(*)=1 THEN min(opening_bid)::float8 ELSE NULL END AS "openingBid",CASE WHEN count(DISTINCT source_key)=1 THEN min(source_key) ELSE 'multiple' END AS source,CASE WHEN count(DISTINCT lifecycle_status)=1 THEN min(lifecycle_status) ELSE 'mixed' END AS status FROM listings${where.sql}${where.sql ? " AND" : " WHERE"} geog IS NOT NULL GROUP BY ST_SnapToGrid(geog::geometry,$${where.params.length + 1}) ORDER BY count(*) DESC,min(id) LIMIT $${where.params.length + 2}`;
  const rows = (await getReadPool(database).query(sql, params)).rows,
    more = rows.length > limit;
  if (more) rows.pop();
  return {
    type: "FeatureCollection",
    features: rows.map((r) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [r.lng, r.lat] },
      properties: {
        id: r.id,
        count: r.count,
        source: r.source,
        status: r.status,
        ...(r.count === 1 ? {
          address: r.address ?? null,
          city: r.city ?? null,
          state: r.state ?? null,
          openingBid: Number.isFinite(Number(r.openingBid)) ? Number(r.openingBid) : null,
        } : {}),
      },
    })),
    revision: options?.revision ?? await pgRevisionCoalesced(database),
    truncated: more,
  };
}
async function load(database) {
  const r = await database.getListings({
    limit: MAX_SCAN,
    offset: 0,
    sort: "score",
  });
  if (Number(r.total) > r.listings.length)
    throw new DiscoveryQueryError(
      503,
      `Discovery inventory exceeds ${MAX_SCAN}; PostgreSQL query adapter is required`,
    );
  return r.listings;
}
async function search(database, f, options = {}) {
  if (database.isPg) return pgSearch(database, f, options);
  const all = await load(database),
    revision = revisionOf(all),
    binding = hash({ ...f, cursor: null }).slice(0, 24);
  let after = null;
  if (f.cursor) {
    const c = cursorDecode(f.cursor);
    if (c.revision !== revision)
      throw new DiscoveryQueryError(409, "Cursor is stale; restart the search");
    if (c.binding !== binding)
      throw new DiscoveryQueryError(400, "Cursor does not match this query");
    if (!c.id || typeof c.id !== 'string') throw new DiscoveryQueryError(400, "Invalid cursor payload");
    after = c.id;
  }
  // compare() carries the id tie-break, direction-aware, so paging matches
  // pgSearch's `expr ${dir}, id ${dir}` without a second comparator here.
  const filtered = all
    .filter((r) => matches(r, f))
    .sort((a, b) => compare(a, b, f.sort, resolveStateQuery(f.q)?.stateCode || null));
  let start = after ? filtered.findIndex((r) => r.id === after) + 1 : 0;
  if (after && start === 0)
    throw new DiscoveryQueryError(409, "Cursor is stale; restart the search");
  start += f.offset || 0;
  const listings = filtered.slice(start, start + f.limit);
  if (f.mode === "autocomplete") {
    const compact = listings.map((l) => ({
      id: l.id ?? null,
      address: l.address ?? null,
      city: l.city ?? null,
      county: l.county ?? null,
      state: l.state ?? null,
      zip: l.zip ?? null,
    }));
    return {
      listings: compact,
      total: compact.length,
      page: { hasMore: false, nextCursor: null },
      revision: null,
      facets: {},
    };
  }
  const hasMore = start + listings.length < filtered.length;
  return {
    listings,
    total: filtered.length,
    page: {
      hasMore,
      nextCursor: hasMore
        ? cursorEncode({ revision, binding, id: listings.at(-1).id })
        : null,
    },
    revision,
    facets: buildFacets(filtered, f.facets),
  };
}
async function map(database, f) {
  if (database.isPg) return pgMap(database, f);
  const all = (await load(database)).filter((r) => {
    if (!matches(r, f) || r.lat === null || r.lng === null) return false;
    const lat = Number(r.lat);
    const lng = Number(r.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return false;


    return true;
  });
  const cap = Math.min(f.limit, 2000),
    shown = all.slice(0, cap),
    revision = revisionOf(all);
  return {
    type: "FeatureCollection",
    features: shown.map((r) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [Number(r.lng), Number(r.lat)] },
      properties: {
        id: r.id,
        count: 1,
        source: r.source,
        status: derived(r).lifecycle,
        address: r.address ?? null,
        city: r.city ?? null,
        state: r.state ?? null,
        openingBid: r.openingBid ?? null,
      },
    })),
    revision,
    truncated: all.length > shown.length,
  };
}
module.exports = {
  DiscoveryQueryError,
  queryFromUrl,
  search,
  map,
  matches,
  parseBbox,
  revisionOf,
  // Exported so the PG/memory parity test can build the same WHERE the store
  // runs. It was referenced there but missing here, which meant that suite only
  // ever proved itself when DATABASE_URL was set and otherwise stayed silent.
  pgWhere,
  pgRevision,
  pgRevisionCoalesced,
};
