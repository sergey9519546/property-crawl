'use strict';

/**
 * Discovery and evidence catalog.  This is deliberately not a runtime-health
 * registry: an entry says where a source can be investigated, not that it is
 * currently reachable or has inventory.  Runtime health belongs to scheduler
 * telemetry and source-observed listings.
 */

const { lifecycleBySourceFromCatalog } = require('../scrapers/source-lifecycle');
const {
  NATIONWIDE_US_ENTRIES,
  CIVILVIEW_NATIONWIDE_ENTRY,
  SHERIFF_REALEAUCTION_MULTI_STATE,
} = require('./nationwide-us-catalog');
const { STATUTORY_DISTRESS_CATALOG_ENTRIES } = require('./statutory-distress-catalog');

const SCHEDULED_ADAPTER_KEYS = Object.freeze([
  'treasury', 'gsa', 'irs', 'usda', 'landbank', 'civilview', 'bid4assets',
  'sheriff', 'hud', 'fannie', 'freddie', 'va', 'marshals', 'servicelink',
  'fl-dor-cadastral', 'courtlistener', 'ca-controller-tax-sale',
  'public-notices-email', 'government-land', 'local-surplus', 'trustee',
  // Collected by the scheduler (scheduler.js realScrapers, asserted by
  // test/hud-usps-vacancy.test.js) but missing here, so its catalog entry
  // could not declare an adapterKey and the source was unjoinable.
  'hud-usps-vacancy',
  'detroit-dlba',
  'cuyahoga-landbank',
  'mecklenburg-tax'
]);

/**
 * Competitive-intelligence source status taxonomy.
 * Each status is a product claim about how far the source can be trusted for
 * opportunity ingestion, not a live-health ping (that belongs to scheduler
 * telemetry). Color hints are UI tokens only.
 */
const SOURCE_STATUSES = Object.freeze({
  VERIFIED_OFFICIAL: Object.freeze({
    label: 'Verified official',
    description: 'Government first-party publisher with a confirmed working collector.',
    color: 'green'
  }),
  VERIFIED_FIRST_PARTY: Object.freeze({
    label: 'Verified first-party',
    description: 'Commercial first-party publisher with a confirmed working collector.',
    color: 'teal'
  }),
  SCOPE_LIMITED: Object.freeze({
    label: 'Scope limited',
    description: 'Works, but only for specific jurisdictions or a bounded program.',
    color: 'amber'
  }),
  LOCAL_ROUTE: Object.freeze({
    label: 'Local route',
    description: 'Requires per-jurisdiction enrollment and verification before use.',
    color: 'blue'
  }),
  DISCOVERY_ONLY: Object.freeze({
    label: 'Discovery only',
    description: 'Catalog entry for investigation; no live collector yet.',
    color: 'slate'
  }),
  INCONCLUSIVE_BLOCKED: Object.freeze({
    label: 'Blocked',
    description: 'Not a promoted collector. Access is denied by robots, CAPTCHA, or an empty canary, or the publisher control is otherwise unresolved.',
    color: 'red'
  }),
  RETIRED: Object.freeze({
    label: 'Retired',
    description: 'No longer functional; kept for provenance and migration only.',
    color: 'gray'
  })
});

const SOURCE_STATUS_BY_ID = Object.freeze({
  'alachua-tax-deeds': 'LOCAL_ROUTE',
  'alachua-county-parcels': 'SCOPE_LIMITED',
  'servicelink': 'VERIFIED_FIRST_PARTY',
  'hud-homestore': 'SCOPE_LIMITED',
  'fannie-homepath': 'DISCOVERY_ONLY',
  'freddie-homesteps': 'DISCOVERY_ONLY',
  'usda-resales': 'VERIFIED_OFFICIAL',
  'va-vrm': 'DISCOVERY_ONLY',
  'irs-auctions': 'VERIFIED_OFFICIAL',
  'treasury-forfeiture': 'VERIFIED_OFFICIAL',
  'gsa-real-estate-sales': 'VERIFIED_OFFICIAL',
  'us-marshals': 'DISCOVERY_ONLY',
  'fdic-asset-sales': 'DISCOVERY_ONLY',
  'ncua-amac': 'DISCOVERY_ONLY',
  'blm-public-land-sales': 'DISCOVERY_ONLY',
  'cws-marketing': 'DISCOVERY_ONLY',
  'real-look': 'DISCOVERY_ONLY',
  'civilview': 'SCOPE_LIMITED',
  'bid4assets': 'INCONCLUSIVE_BLOCKED',
  'landbanksearch': 'INCONCLUSIVE_BLOCKED',
  'cuyahoga-land-bank': 'SCOPE_LIMITED',
  'landbank-detroit-dlba': 'SCOPE_LIMITED',
  'landbank-detroit-opendata-dataset': 'SCOPE_LIMITED',
  'ohio-sheriff-sale': 'LOCAL_ROUTE',
  'realeauction-sheriff-multi-state': 'LOCAL_ROUTE',
  'civilview-nationwide': 'SCOPE_LIMITED',
  'county-trustee-sale': 'LOCAL_ROUTE',
  'harris-county-tax-sale': 'LOCAL_ROUTE',
  'maricopa-tax-deed': 'LOCAL_ROUTE',
  'county-tax-sale-template': 'LOCAL_ROUTE',
  'county-surplus-property': 'LOCAL_ROUTE',
  'state-land-auctions': 'LOCAL_ROUTE',
  'state-surplus-property': 'LOCAL_ROUTE',
  'federal-register': 'DISCOVERY_ONLY',
  'jurisdiction-public-notices': 'DISCOVERY_ONLY',
  'pacer-bankruptcy': 'DISCOVERY_ONLY',
  'state-court-dockets': 'LOCAL_ROUTE',
  'florida-statewide-parcels': 'VERIFIED_OFFICIAL',
  'census-acs': 'VERIFIED_OFFICIAL',
  'hud-usps-vacancy': 'DISCOVERY_ONLY',
  'county-assessor': 'LOCAL_ROUTE',
  'county-recorder': 'LOCAL_ROUTE',
  'county-gis': 'LOCAL_ROUTE',
  'local-zoning': 'LOCAL_ROUTE',
  'fema-flood-map': 'VERIFIED_OFFICIAL',
  'epa-envirofacts': 'VERIFIED_OFFICIAL',
  'usfws-wetlands': 'VERIFIED_OFFICIAL',
  'auction-dot-com': 'DISCOVERY_ONLY',
  'hubzu': 'DISCOVERY_ONLY',
  'xome': 'DISCOVERY_ONLY',
  'realauction': 'DISCOVERY_ONLY',
  'govdeals-real-property': 'DISCOVERY_ONLY',
  'mls-licensed-feed': 'DISCOVERY_ONLY',
  ...Object.fromEntries(
    NATIONWIDE_US_ENTRIES.map((entry) => [entry.id, entry.status || 'LOCAL_ROUTE'])
  ),
  ...Object.fromEntries(
    STATUTORY_DISTRESS_CATALOG_ENTRIES.map((entry) => [entry.id, entry.status || 'LOCAL_ROUTE'])
  ),
});

const ROLES = new Set(['opportunity', 'evidence', 'discovery']);
const ACCESS = new Set(['public', 'account', 'licensed', 'jurisdiction']);
const STATUSES = new Set(Object.keys(SOURCE_STATUSES));

function source(entry) {
  if (!ROLES.has(entry.role)) throw new TypeError(`Invalid source role: ${entry.role}`);
  if (!ACCESS.has(entry.access)) throw new TypeError(`Invalid source access: ${entry.access}`);
  if (entry.propertyLookup !== undefined && typeof entry.propertyLookup !== 'boolean') {
    throw new TypeError(`propertyLookup must be a boolean: ${entry.id}`);
  }
  if (entry.adapterKey !== null && !SCHEDULED_ADAPTER_KEYS.includes(entry.adapterKey)) {
    throw new TypeError(`Unknown scheduled adapter: ${entry.adapterKey}`);
  }
  if (entry.robotsExclusion !== undefined) {
    if (!Array.isArray(entry.robotsExclusion)) {
      throw new TypeError(`robotsExclusion must be an array of strings: ${entry.id}`);
    }
    for (const path of entry.robotsExclusion) {
      if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new TypeError(`robotsExclusion paths must start with '/': ${entry.id} -> ${path}`);
      }
    }
  }
  if (entry.accessPolicy !== undefined) {
    validateAccessPolicy(entry.id, entry.accessPolicy);
  }
  const status = entry.status || SOURCE_STATUS_BY_ID[entry.id];
  if (!status || !STATUSES.has(status)) {
    throw new TypeError(`Missing or invalid source status: ${entry.id}`);
  }
  return Object.freeze({
    ...entry,
    status,
    robotsExclusion: Object.freeze([...(entry.robotsExclusion || [])]),
    accessPolicy: entry.accessPolicy ? Object.freeze({
      allowedPaths: Object.freeze((entry.accessPolicy.allowedPaths || []).map((p) => typeof p === 'string' ? Object.freeze({ path: p }) : Object.freeze({ ...p }))),
      disallowedPaths: Object.freeze([...(entry.accessPolicy.disallowedPaths || [])]),
      inventoryPaths: Object.freeze([...(entry.accessPolicy.inventoryPaths || [])])
    }) : null,
    workflow: Object.freeze({ ...entry.workflow, steps: Object.freeze([...entry.workflow.steps]) }),
    requiredEvidence: Object.freeze([...entry.requiredEvidence])
  });
}

const recordEvidence = ['exact publisher record URL', 'source-observed timestamp', 'sale terms or offer terms'];
const parcelEvidence = ['APN or legal description', 'jurisdiction record URL', 'source-observed timestamp'];

// Access-policy shape validator. Each catalog entry MAY declare
// accessPolicy, which is the source of truth for which publisher paths the
// adapter may request. Two layers:
//
//   allowedPaths      allow-list of paths the scraper may fetch; URLs not on
//                     this list are refused by validateAccessForAdapter.
//                     Each entry may also carry a queryPattern (RegExp source
//                     string) restricting the allowed query string.
//   disallowedPaths   publisher-declared off-limits paths (e.g. login-walled
//                     pages, browsing artifacts); always refused.
//   inventoryPaths    subset of allowedPaths whose pages carry individual
//                     property records; useful for distinguishing live from
//                     archive endpoints.
//
// The pre-existing top-level `robotsExclusion` field is treated as an alias
// for `accessPolicy.disallowedPaths` for adapter-level callers (so
// `isPathExcludedForAdapter` keeps working unchanged); the catalog itself
// owns the unified policy view through `accessPolicy`.
function validateAccessPolicy(sourceId, policy) {
  if (policy === null) return;
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new TypeError(`accessPolicy must be an object: ${sourceId}`);
  }
  const allowed = policy.allowedPaths;
  if (allowed !== undefined) {
    if (!Array.isArray(allowed)) {
      throw new TypeError(`accessPolicy.allowedPaths must be an array: ${sourceId}`);
    }
    for (const entry of allowed) {
      if (typeof entry === 'string') {
        if (!entry.startsWith('/')) {
          throw new TypeError(`accessPolicy.allowedPaths entries must start with '/': ${sourceId} -> ${entry}`);
        }
        continue;
      }
      if (!entry || typeof entry !== 'object') {
        throw new TypeError(`accessPolicy.allowedPaths entries must be a string or object: ${sourceId}`);
      }
      if (typeof entry.path !== 'string' || !entry.path.startsWith('/')) {
        throw new TypeError(`accessPolicy.allowedPaths[].path must start with '/': ${sourceId}`);
      }
      if (entry.queryPattern !== undefined && (typeof entry.queryPattern !== 'string' || entry.queryPattern.length > 1024)) {
        throw new TypeError(`accessPolicy.allowedPaths[].queryPattern must be a short RegExp source string: ${sourceId}`);
      }
    }
  }
  const disallowed = policy.disallowedPaths;
  if (disallowed !== undefined) {
    if (!Array.isArray(disallowed)) {
      throw new TypeError(`accessPolicy.disallowedPaths must be an array: ${sourceId}`);
    }
    for (const path of disallowed) {
      if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new TypeError(`accessPolicy.disallowedPaths entries must start with '/': ${sourceId} -> ${path}`);
      }
    }
  }
  const inventory = policy.inventoryPaths;
  if (inventory !== undefined) {
    if (!Array.isArray(inventory)) {
      throw new TypeError(`accessPolicy.inventoryPaths must be an array: ${sourceId}`);
    }
    for (const entry of inventory) {
      const path = typeof entry === 'string' ? entry : entry?.path;
      if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new TypeError(`accessPolicy.inventoryPaths entries must be a string or object with .path starting with '/': ${sourceId}`);
      }
    }
  }
}

const SOURCE_CATALOG = Object.freeze([
  source({ id: 'alachua-tax-deeds', label: 'Alachua County Tax-Deed Records', category: 'tax_sale', role: 'opportunity', coverage: 'Reviewed Alachua County case imports; no automated current county inventory.', discoveryUrl: 'https://alachuacounty.us/Depts/Clerk/TaxDeeds/Pages/TaxDeedSales.aspx', access: 'public', adapterKey: null, workflow: { primary: 'Import exact current county case records and approve the evidence before running the county pilot.', fallback: 'Use a reviewed public export or original case documents from the county-designated portals.', cadenceHours: 24, steps: ['Capture the exact case URL, publisher ID, explicit status, intact parcel IDs, observation time, and available original-document links.', 'Import structured JSON through source intake and review its original evidence.', 'Compare approved observations, run the county pilot, then confirm current availability and obtain a current purchase quote from the clerk.'] }, requiredEvidence: ['exact county portal case URL and publisher ID', 'explicit recorded case status', 'intact Alachua parcel identifiers', 'capture time and approved evidence review', 'separately identified published cost components and unresolved current quote'], notes: 'A passed auction date does not establish public-purchase availability. Program terms, a prior opening bid, and a current purchase quote remain separate. Imported evidence is not automatically published as live inventory.' }),
  source({ id: 'alachua-county-parcels', label: 'Alachua County Parcel and Planning Records', category: 'parcel_evidence', role: 'evidence', coverage: 'Bounded exact-identifier lookups of Alachua County public GIS parcel records.', discoveryUrl: 'https://maps.alachuacounty.us/server/rest/services/Hosted/ParcelsACGM/FeatureServer/0', access: 'public', adapterKey: null, propertyLookup: true, workflow: { primary: 'Query the fixed county parcel API using an intact Alachua parcel ID.', fallback: 'Inspect the county property-appraiser record and original planning references.', cadenceHours: 720, steps: ['Confirm Alachua County scope and preserve the original parcel ID.', 'Capture the exact query, assessment year, geometry, and match state.', 'Compare dated parcel facts with the offering and retain unresolved planning questions.'] }, requiredEvidence: ['Alachua parcel identifier', 'exact official query URL', 'assessment year and observation time'], notes: 'Assessor values are not market valuations. Jurisdiction and wetland-review codes require their documented meanings; planning fields do not establish development rights or occupancy.' }),
  source({ id: 'servicelink', label: 'Public Auction Network', category: 'foreclosure_auction', role: 'opportunity', coverage: 'Public auction listing feed across publisher-reported sale programs; collected coverage is bounded by the configured page budget.', discoveryUrl: 'https://www.servicelinkauction.com/', access: 'public', adapterKey: 'servicelink', workflow: { primary: 'Collect the public listings feed and preserve each exact property record and source status.', fallback: 'Use the public property record and import an authorized notice/export for review.', cadenceHours: 6, steps: ['Collect a bounded page of public listings.', 'Match the exact property record and retain its publisher identifiers.', 'Confirm current sale status, opening bid, payment terms, and location before acting.'] }, requiredEvidence: [...recordEvidence, 'publisher listing identifier', 'source-reported auction program and status'], notes: 'Public listing data only. No account, bidding, administrative, or private APIs are used. A search total is not a claim that all records were collected.' }),
  source({ id: 'hud-homestore', label: 'HUD HomeStore', category: 'government_reo', role: 'opportunity', coverage: 'Publisher offers nationwide HUD-owned inventory. When HUD_STATES is unset, the collector scope is every known HUD jurisdiction (50 states, DC, and PR). An explicit HUD_STATES list filters that scope. The page budget stays bounded, so this is not an unbounded nationwide feed. Changing the scope resets Migration 014 evidence, which was recorded for a narrower run.', discoveryUrl: 'https://www.hudhomestore.gov/', access: 'public', adapterKey: 'hud', status: 'SCOPE_LIMITED', workflow: { primary: 'Use the publisher search and exact property detail page.', fallback: 'Manual, permissioned export or broker-assisted lookup; do not bypass publisher controls.', cadenceHours: 24, steps: ['Search by target state or ZIP.', 'Capture the exact case-number detail URL.', 'Record bid period, offer rules, and observed time.'] }, requiredEvidence: [...recordEvidence, 'HUD case number'], notes: 'Catalog SCOPE_LIMITED: the publisher is official, and an unset HUD_STATES selects every known jurisdiction. An explicit HUD_STATES list filters that scope. The page budget stays bounded. Changing the scope resets Migration 014 evidence.' }),
  source({ id: 'fannie-homepath', label: 'Fannie Mae HomePath', category: 'government_reo', role: 'opportunity', coverage: 'Nationwide Fannie Mae REO marketed through HomePath.', discoveryUrl: 'https://www.homepath.com/', access: 'public', adapterKey: 'fannie', workflow: { primary: 'Use HomePath search and a stable property detail URL.', fallback: 'Use an authorized broker or approved data relationship where a public page is unavailable.', cadenceHours: 24, steps: ['Search the intended market.', 'Save the property detail URL and listing identifier.', 'Confirm First Look or offer-window terms.'] }, requiredEvidence: [...recordEvidence, 'HomePath property identifier'], notes: 'Search presentation is dynamic; public discovery is not a license for bulk collection.' }),
  source({ id: 'freddie-homesteps', label: 'Freddie Mac HomeSteps', category: 'government_reo', role: 'opportunity', coverage: 'Nationwide Freddie Mac REO marketed through HomeSteps.', discoveryUrl: 'https://www.homesteps.com/', access: 'public', adapterKey: 'freddie', workflow: { primary: 'Use HomeSteps search and exact property page.', fallback: 'Use the listing broker or authorized data relationship.', cadenceHours: 24, steps: ['Filter by target market.', 'Preserve exact property URL and identifier.', 'Confirm offer and buyer eligibility terms.'] }, requiredEvidence: [...recordEvidence, 'HomeSteps property identifier'], notes: 'Availability and data access are publisher-controlled.' }),
  source({ id: 'usda-resales', label: 'USDA RD/FSA Property Resales', category: 'government_reo', role: 'opportunity', coverage: 'Nationwide USDA rural housing, farm, and ranch resales; inventory varies by state.', discoveryUrl: 'https://www.resales.usda.gov/resales/public/searchSFH', access: 'public', adapterKey: 'usda', workflow: { primary: 'Search USDA resales by state and save the property detail page.', fallback: 'Use the relevant USDA state office contact published on the sale.', cadenceHours: 24, steps: ['Search SFH and FSA offerings separately.', 'Capture listing detail and offering terms.', 'Check sale status immediately before action.'] }, requiredEvidence: [...recordEvidence, 'USDA listing identifier'], notes: 'USAGov identifies USDA as a federal source for homes, farms, and ranches.' }),
  source({ id: 'va-vrm', label: 'VA REO / VRM Properties', category: 'government_reo', role: 'opportunity', coverage: 'Nationwide VA-owned property marketed by its contractor; inventory varies.', discoveryUrl: 'https://www.vrmproperties.com/', access: 'public', adapterKey: 'va', workflow: { primary: 'Use VRM public property search and exact listing.', fallback: 'Contact the named listing broker or property manager.', cadenceHours: 24, steps: ['Search the target geography.', 'Store exact VRM property URL.', 'Verify offer instructions and status with the publisher.'] }, requiredEvidence: [...recordEvidence, 'VA/VRM property identifier'], notes: 'Registration or broker involvement may be required to submit an offer.' }),
  source({ id: 'irs-auctions', label: 'IRS Auctions', category: 'government_seizure', role: 'opportunity', coverage: 'Official public index at https://www.irsauctions.gov/auction/items. Robots allows the index and detail pages. The collector emits only publisher asset type Real-Estate. An empty future run is an empty index, not a sale. This row does not embed a specific property.', discoveryUrl: 'https://www.irsauctions.gov/', access: 'public', adapterKey: 'irs', workflow: { primary: 'Browse auction notices and use the exact auction/ad page.', fallback: 'Contact the named IRS sale contact in the official notice.', cadenceHours: 12, steps: ['Filter for real property.', 'Capture legal description, date, deposit, and terms.', 'Recheck before bid because notices can change.'] }, requiredEvidence: [...recordEvidence, 'official IRS notice or auction ID'], notes: 'Promoted as an official collector of the public IRS auction index. The collector emits only publisher-marked real estate. An empty index is not a sale and is not current inventory. Do not infer lien priority or condition from the listing alone. This catalog row does not embed a specific property.' }),
  source({ id: 'treasury-forfeiture', label: 'Treasury Forfeiture Real Property', category: 'government_seizure', role: 'opportunity', coverage: 'Nationwide Treasury forfeited real property, commonly marketed through a contractor.', discoveryUrl: 'https://www.treasury.gov/auctions/treasury/rp/realprop.shtml', access: 'public', adapterKey: 'treasury', workflow: { primary: 'Use the Treasury real-property page and linked offering record.', fallback: 'Use the named disposal contractor and preserve its offering URL.', cadenceHours: 12, steps: ['Review active real-property offerings.', 'Capture linked property record and terms.', 'Confirm closing, title, and occupancy terms.'] }, requiredEvidence: [...recordEvidence, 'forfeiture sale notice'], notes: 'An auction collection page is discovery, not evidence for an individual property.' }),
  source({ id: 'gsa-real-estate-sales', label: 'GSA Real Estate Sales', category: 'government_surplus', role: 'opportunity', coverage: 'Official public list at https://www.gsa.gov/real-estate/real-property-disposition/assets-identified-for-accelerated-disposition. www.gsa.gov robots allow that page. The collector emits cards that name a street, city, state, and ZIP, and drops cards the publisher marks SOLD, DISPOSED, or UNDER CONTRACT. Those drops are not sale claims. realestatesales.gov robots.txt disallows the whole host, and disposal.gsa.gov disallows /s/property/*, so those hosts are not fetched. An empty open list is an empty list, not a sale. This row does not embed a specific property.', discoveryUrl: 'https://www.gsa.gov/real-estate/real-property-disposition/assets-identified-for-accelerated-disposition', access: 'public', adapterKey: 'gsa', robotsExclusion: ['/our-listing'], accessPolicy: { allowedPaths: [ { path: '/asset-details', queryPattern: 'property_id=\\d+' }, { path: '/real-estate/real-property-disposition/assets-identified-for-accelerated-disposition' } ], disallowedPaths: [ '/our-listing', '/login', '/register', '/about', '/news', '/contact', '/search', '/faqs' ], inventoryPaths: [ { path: '/asset-details' }, { path: '/real-estate/real-property-disposition/assets-identified-for-accelerated-disposition' } ] }, workflow: { primary: 'Read the public accelerated-disposition list on www.gsa.gov.', fallback: 'Contact accelerated.disposals@gsa.gov. Do not fetch realestatesales.gov or disposal.gsa.gov/s/property/.', cadenceHours: 24, steps: ['Read the allowed disposition list.', 'Keep the publisher address, type, and date listed.', 'Drop publisher-closed cards without recording a sale.'] }, requiredEvidence: [...recordEvidence, 'GSA disposition list card'], notes: 'Promoted as the official collector of the public accelerated-disposition list. realestatesales.gov robots.txt disallows the whole host, and disposal.gsa.gov disallows /s/property/*. The collector does not fetch those hosts. A card marked SOLD, DISPOSED, or UNDER CONTRACT is skipped and is not a sale claim. An empty open list is not a sale and is not current auction inventory. GSA personal-property auction APIs are not substitutes for real-estate records. /our-listing stays disallowed unless SCRAPER_RESPECT_ROBOTS=0 (operator override). This catalog row does not embed a specific property.' }),
  source({ id: 'us-marshals', label: 'U.S. Marshals Asset Forfeiture', category: 'government_seizure', role: 'opportunity', coverage: 'Nationwide DOJ forfeited real property; generally brokered and irregular.', discoveryUrl: 'https://www.usmarshals.gov/what-we-do/asset-forfeiture', access: 'public', adapterKey: 'marshals', workflow: { primary: 'Start at USMS, then use the named broker or RealLook property record.', fallback: 'Contact the assigned contractor or broker.', cadenceHours: 24, steps: ['Locate real-property disposition information.', 'Capture the broker record and USMS provenance.', 'Verify status with the named representative.'] }, requiredEvidence: [...recordEvidence, 'USMS or designated-contractor provenance'], notes: 'USMS states that most real property is sold through licensed brokers and its contractor.' }),
  source({ id: 'fdic-asset-sales', label: 'FDIC Asset Sales', category: 'government_reo', role: 'opportunity', coverage: 'Failed-bank real estate and property sales; current inventory may be empty.', discoveryUrl: 'https://www.fdic.gov/asset-sales/real-estate-and-property-sales', access: 'public', adapterKey: null, workflow: { primary: 'Use FDIC current real-estate/property sales and bargain-property pages.', fallback: 'Use FDIC Asset Sales contact and event calendar.', cadenceHours: 24, steps: ['Check current offerings.', 'Keep current listings separate from historical sales data.', 'Preserve FDIC page and any offering documents.'] }, requiredEvidence: [...recordEvidence, 'current FDIC offering document'], notes: 'The existing FDIC scraper is historical/fixture-oriented and is intentionally not scheduled as live opportunity ingestion.' }),
  source({ id: 'ncua-amac', label: 'NCUA AMAC Loan Sales & Available Real Estate', category: 'government_reo', role: 'opportunity', coverage: 'Failed or conserved credit-union asset sales; infrequent and often pooled.', discoveryUrl: 'https://ncua.gov/support-services/conservatorships-liquidations/loan-sales-available-real-estate', access: 'account', adapterKey: null, workflow: { primary: 'Monitor official NCUA sale page and interested-party sign-up.', fallback: 'Contact NCUA AMAC for current sale process.', cadenceHours: 168, steps: ['Check the scheduled asset-sales table.', 'Register or execute confidentiality documents when required.', 'Treat loan pools and individual real estate as distinct inventory.'] }, requiredEvidence: ['official NCUA sale page', 'sale-specific terms', 'qualified-bidder documentation when required'], notes: 'NCUA says a confidentiality agreement and deposit can be required; no current sale should be represented as inventory.' }),
  source({ id: 'blm-public-land-sales', label: 'BLM Federal Public Land Sales', category: 'government_land', role: 'opportunity', coverage: 'Selected undeveloped public land, primarily western states; rare and local-office administered.', discoveryUrl: 'https://www.blm.gov/programs/lands-and-realty/sales-and-exchanges/federal-public-land-sales-faqs', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Follow the target BLM state or field office sale notice.', fallback: 'Use BLM lands potentially available for disposal as a lead only.', cadenceHours: 168, steps: ['Identify the managing field office.', 'Find the official sale notice.', 'Review legal description, bid method, and eligibility.'] }, requiredEvidence: ['official BLM sale notice', 'legal description', 'bid terms and deposit requirement'], notes: 'BLM says it only occasionally sells selected parcels; it is not a nationwide inventory feed.' }),
  source({ id: 'cws-marketing', label: 'CWS Marketing Group (Treasury contractor)', category: 'government_seizure', role: 'opportunity', coverage: 'Treasury forfeiture contractor listings and broker sales; overlap with Treasury is expected.', discoveryUrl: 'https://cwsmarketing.com/auctions/real-estate/', access: 'public', adapterKey: null, workflow: { primary: 'Use contractor offering page only when linked to a specific property.', fallback: 'Reconcile every record to Treasury notice or named agency.', cadenceHours: 12, steps: ['Find real-estate offering.', 'Preserve the exact contractor detail page.', 'Link it to federal disposition provenance.'] }, requiredEvidence: [...recordEvidence, 'agency or contractor sale authority'], notes: 'Deduplicate against Treasury by source record and address; contractor page is not independent ownership evidence.' }),
  source({ id: 'real-look', label: 'RealLook (USMS real-property contractor)', category: 'government_seizure', role: 'opportunity', coverage: 'USMS brokered forfeited real property; inventory is national but intermittent.', discoveryUrl: 'https://www.reallook.com/', access: 'public', adapterKey: null, workflow: { primary: 'Use the exact RealLook property record and retain its USMS linkage.', fallback: 'Use the assigned broker contact.', cadenceHours: 24, steps: ['Search properties.', 'Capture exact listing URL.', 'Verify agency provenance and status.'] }, requiredEvidence: [...recordEvidence, 'USMS/contractor relationship evidence'], notes: 'RealLook is a contractor channel, not a substitute for title or sale terms.' }),
  source({ id: 'civilview', label: 'CivilView Sheriff/Tax Sale Platform', category: 'foreclosure_auction', role: 'opportunity', coverage: 'Participating CivilView/Sales Web jurisdictions across multiple U.S. states (sheriff and tax-sale programs); enrollment-driven, not every U.S. county.', discoveryUrl: 'https://salesweb.civilview.com/Sales/SalesSearch', access: 'jurisdiction', adapterKey: 'civilview', workflow: { primary: 'Enroll counties via CIVILVIEW_EXTRA_COUNTIES or CIVILVIEW_NATIONWIDE=1 using the published countyId registry.', fallback: 'Use the county sheriff, treasurer, or clerk publisher page.', cadenceHours: 12, steps: ['Select enrolled counties from the nationwide registry.', 'Capture exact SaleDetails record.', 'Verify notice and sale terms with the issuing office.'] }, requiredEvidence: [...recordEvidence, 'issuing county notice'], notes: 'A generic county-search page is discovery, never an exact property record. See config/nationwide-civilview.js for the multi-state id registry.' }),
  source({ id: 'bid4assets', label: 'Bid4Assets', category: 'foreclosure_auction', role: 'opportunity', coverage: 'Participating government and private auctions across multiple jurisdictions; scope varies by auction.', discoveryUrl: 'https://www.bid4assets.com/', access: 'account', adapterKey: 'bid4assets', workflow: { primary: 'Use the exact auction detail page and issuer documents.', fallback: 'Verify directly with the government agency or trustee named in auction terms.', cadenceHours: 12, steps: ['Filter to real estate.', 'Capture exact auction ID URL.', 'Read deposits, title, and redemption terms.'] }, requiredEvidence: [...recordEvidence, 'issuing-agency or trustee terms'], notes: 'Account or bidder registration may be required; marketplace inventory must retain issuer provenance.' }),
  source({ id: 'landbanksearch', label: 'Land Bank Search', category: 'land_bank', role: 'opportunity', coverage: 'Participating land banks; a discovery layer, not every U.S. land bank.', discoveryUrl: 'https://www.landbanksearch.com/', access: 'public', adapterKey: 'landbank', workflow: { primary: 'Use exact property record and reconcile to the owning land bank.', fallback: 'Use each local land bank’s official inventory.', cadenceHours: 24, steps: ['Search target market.', 'Capture property record and owning entity.', 'Verify availability and program restrictions with owner.'] }, requiredEvidence: [...recordEvidence, 'owning land-bank record'], notes: 'Terms can include redevelopment, owner-occupancy, or application obligations.' }),
  source({ id: 'cuyahoga-land-bank', label: 'Cuyahoga County Land Bank', category: 'land_bank', role: 'opportunity', coverage: 'Cuyahoga County, Ohio available-property inventory.', discoveryUrl: 'https://cuyahogalandbank.org/all-available-properties/', access: 'public', adapterKey: 'cuyahoga-landbank', workflow: { primary: 'Use the official available-properties list and individual program materials.', fallback: 'Use the land bank property inquiry process.', cadenceHours: 24, steps: ['Search by address or parcel.', 'Capture official availability and program status.', 'Confirm acquisition requirements.'] }, requiredEvidence: [...parcelEvidence, 'land-bank availability or application terms'], notes: 'This concrete jurisdiction example validates the local-land-bank workflow; it is not a nationwide proxy.' }),
  source({ id: 'ohio-sheriff-sale', label: 'Ohio Sheriff Sale Auction', category: 'foreclosure_auction', role: 'opportunity', coverage: 'Participating Ohio sheriff-sale jurisdictions.', discoveryUrl: 'https://cuyahoga.sheriffsaleauction.ohio.gov/', access: 'jurisdiction', adapterKey: 'sheriff', workflow: { primary: 'Use participating county auction record and sheriff notice.', fallback: 'Use that county sheriff civil-sales page.', cadenceHours: 12, steps: ['Choose a participating county.', 'Capture exact sale/case record.', 'Confirm court status and bidder rules.'] }, requiredEvidence: [...recordEvidence, 'county sheriff or court notice'], notes: 'Only participating counties are covered; county adoption and rules vary.' }),
  source({ id: 'county-trustee-sale', label: 'County Trustee Sale Publisher', category: 'foreclosure_auction', role: 'opportunity', coverage: 'Jurisdiction-specific nonjudicial foreclosure sales; state law and publisher vary.', discoveryUrl: 'https://www.usa.gov/state-local-governments', access: 'jurisdiction', adapterKey: 'trustee', workflow: { primary: 'Enroll the statutory trustee or county notice publisher for a selected jurisdiction.', fallback: 'Use recorder notices and the named trustee contact.', cadenceHours: 12, steps: ['Identify statutory foreclosure process.', 'Locate official notice publisher.', 'Capture exact notice, sale date, and trustee terms.'] }, requiredEvidence: ['trustee notice or sale record', 'legal description or APN', 'sale date and bidder terms'], notes: 'No universal trustee-sale endpoint exists; this is a per-jurisdiction enrollment template.' }),
  source({ id: 'harris-county-tax-sale', label: 'Harris County, TX Tax Sale', category: 'tax_sale', role: 'opportunity', coverage: 'Harris County, Texas delinquent tax, execution, and resale auctions.', discoveryUrl: 'https://www.hctax.net/Property/TaxSales', access: 'jurisdiction', adapterKey: 'sheriff', workflow: { primary: 'Use the county tax-sale notice and registered-bidder process.', fallback: 'Use the Daily Court Review named by the county and verify with the tax office.', cadenceHours: 24, steps: ['Review monthly sale notices.', 'Complete bidder registration if required.', 'Capture exact property and sale terms.'] }, requiredEvidence: ['Harris County sale notice', 'parcel or legal description', 'bidder-registration and sale terms'], notes: 'The county states sales are monthly and bidder registration is required.' }),
  source({ id: 'maricopa-tax-deed', label: 'Maricopa County, AZ Tax-Deeded Land Sales', category: 'tax_sale', role: 'opportunity', coverage: 'Maricopa County, Arizona state-held tax-deeded parcel auctions as scheduled.', discoveryUrl: 'https://www.maricopa.gov/780/Tax-Deeded-Land-Sales', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Use county tax-deeded-land sale notice.', fallback: 'Contact the County Treasurer.', cadenceHours: 168, steps: ['Monitor as-needed sale announcements.', 'Capture auction notice and parcel data.', 'Verify deed, redemption, and bidding rules.'] }, requiredEvidence: ['County Treasurer sale notice', 'parcel/legal description', 'auction terms'], notes: 'This is tax-deeded land, not a generic tax-lien feed.' }),
  source({ id: 'county-tax-sale-template', label: 'County Tax Lien/Deed Sale Template', category: 'tax_sale', role: 'opportunity', coverage: 'Any enrolled county tax collector, treasurer, or delinquent-tax office.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Enroll official county tax-sale endpoint after manual verification.', fallback: 'Use county treasurer contact and local public notice.', cadenceHours: 24, steps: ['Identify lien versus deed regime.', 'Validate issuer domain and sale calendar.', 'Capture official notice and redemption rules.'] }, requiredEvidence: ['official county notice', 'parcel/legal description', 'sale type', 'redemption and bidder terms'], notes: 'Each county must be enrolled separately; tax lien does not mean immediate ownership.' }),
  source({ id: 'county-surplus-property', label: 'County/Municipal Surplus Real Property', category: 'local_surplus', role: 'opportunity', coverage: 'Jurisdiction-specific excess land, buildings, RFPs, and sealed-bid sales.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: 'local-surplus', status: 'DISCOVERY_ONLY', workflow: { primary: 'Enroll a local surplus-property or procurement publisher.', fallback: 'Monitor city council agendas and procurement office notices.', cadenceHours: 168, steps: ['Verify the disposing authority.', 'Capture RFP, auction, or bid packet.', 'Record parcel, restrictions, and deadline.'] }, requiredEvidence: ['official disposal notice or bid packet', 'parcel/legal description', 'authority and transfer terms'], notes: 'Template collector scheduled for end coverage. Live fetch only when LOCAL_SURPLUS_DISCOVERY_URL is enrolled; otherwise skipped_not_enrolled — no invented surplus inventory.' }),
  source({ id: 'state-land-auctions', label: 'State Trust/Public Land Auction Office', category: 'government_land', role: 'opportunity', coverage: 'State-specific trust or public land sale programs.', discoveryUrl: 'https://www.usa.gov/state-governments', access: 'jurisdiction', adapterKey: 'government-land', status: 'DISCOVERY_ONLY', workflow: { primary: 'Enroll a selected state land office and sale calendar.', fallback: 'Use state procurement or land-management notices.', cadenceHours: 168, steps: ['Select a state.', 'Validate the administering agency and auction notice.', 'Capture legal description and eligibility.'] }, requiredEvidence: ['state agency sale notice', 'legal description', 'auction or bid terms'], notes: 'Template collector scheduled for end coverage (with BLM). Live fetch only when GOV_LAND_DISCOVERY_URL is enrolled; otherwise skipped_not_enrolled.' }),
  source({ id: 'state-surplus-property', label: 'State Surplus Real Property Office', category: 'government_surplus', role: 'opportunity', coverage: 'State agency excess real estate programs; state-by-state.', discoveryUrl: 'https://www.usa.gov/state-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Enroll a state surplus-property or procurement office.', fallback: 'Use state public-notice register and agency contacts.', cadenceHours: 168, steps: ['Identify state real-property disposal authority.', 'Find exact solicitation.', 'Record sale method and transfer conditions.'] }, requiredEvidence: ['state disposal notice', 'property legal description', 'bid/offer terms'], notes: 'Personal-property surplus portals should be excluded unless the offering is expressly real property.' }),
  source({ id: 'federal-register', label: 'Federal Register Notices', category: 'public_notice', role: 'discovery', coverage: 'Federal notices, proposed actions, and occasional real-property disposition signals.', discoveryUrl: 'https://www.federalregister.gov/', access: 'public', adapterKey: null, workflow: { primary: 'Search agency and real-property terms, then follow the underlying agency notice.', fallback: 'Use agency press release or official property-sale page.', cadenceHours: 24, steps: ['Search target agency and location.', 'Treat results as leads.', 'Resolve to exact agency sale record before creating listing.'] }, requiredEvidence: ['underlying agency offering record', 'source-observed timestamp'], notes: 'Federal Register notices are discovery evidence, not property inventory by themselves.' }),
  source({ id: 'jurisdiction-public-notices', label: 'Jurisdiction Public Notices', category: 'public_notice', role: 'discovery', coverage: 'County/state newspapers, clerk postings, and statutory notice systems.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Enroll a specific statutory publisher after identifying its issuing authority.', fallback: 'Use clerk, sheriff, trustee, or treasurer original notice.', cadenceHours: 12, steps: ['Identify the legal notice source.', 'Confirm publication and issuing jurisdiction.', 'Resolve each notice to its court or sale record.'] }, requiredEvidence: ['notice image/text', 'issuing authority', 'case or parcel identifier'], notes: 'Publisher names, formats, and access vary; OCR-derived fields require source verification.' }),
  source({ id: 'press-association-email', label: 'Press-Association Public Notice Email Alerts', category: 'public_notice', role: 'discovery', coverage: 'Statutory public-notice email alerts from state press-association Smart Search subscriptions (FL, IL, TX, OH, PA, GA and enrolled publishers). Operator mailbox only; no publisher-site scraping.', discoveryUrl: 'https://www.publicnoticeillinois.com/', access: 'account', adapterKey: 'public-notices-email', status: 'DISCOVERY_ONLY', workflow: { primary: 'Subscribe the operator inbox to press-association keyword alerts, then ingest mail through server/scrapers/email-ingest.js. Parse notices as evidence and resolve each to the statutory sale record before publication.', fallback: 'Manual review of the publisher public-notice search UI for the enrolled jurisdiction.', cadenceHours: 6, steps: ['Confirm the operator mailbox and keyword set.', 'Ingest unseen alert emails as evidence packets.', 'Resolve case/parcel to the issuing sheriff, trustee, or county publisher.', 'Never auto-publish a notice-only packet as an actionable listing.'] }, requiredEvidence: ['email alert message-id and body hash', 'issuing jurisdiction or statutory publisher', 'case or parcel identifier when present', 'source-observed timestamp'], notes: 'Collector adapter registered; status remains DISCOVERY_ONLY until two clean canaries pass. Implements STRATEGY.md Hack #1 email-as-API. Some press-association sites ban bots (Illinois ToS) — ingest your own subscription mail, do not scrape those sites. Parsed notice fields are candidates, not title or bid authority. Access style: operator IMAP mailbox.' }),
  source({ id: 'pacer-bankruptcy', label: 'PACER Bankruptcy and Federal Court Records', category: 'court_record', role: 'discovery', coverage: 'Nationwide federal bankruptcy, district, and appellate court indexes and records.', discoveryUrl: 'https://www.uscourts.gov/court-records/find-a-case-pacer', access: 'account', adapterKey: null, workflow: { primary: 'Use PACER Case Locator to find a case, then the court docket for supporting records.', fallback: 'Use a public clerk terminal where applicable.', cadenceHours: 24, steps: ['Search party, case, or court.', 'Record docket number and filed document reference.', 'Do not make a property listing without a sale/asset record.'] }, requiredEvidence: ['case number', 'docket entry or filed sale document', 'property linkage'], notes: 'PACER has account and fee conditions; bankruptcy filing is not itself a sale.' }),
  source({ id: 'state-court-dockets', label: 'State/Local Court Docket Publisher', category: 'court_record', role: 'evidence', coverage: 'Jurisdiction-specific foreclosure, probate, receivership, and tax litigation records.', discoveryUrl: 'https://www.ncsc.org/', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Enroll the official court docket provider for a selected jurisdiction.', fallback: 'Use clerk records or in-person public terminal.', cadenceHours: 24, steps: ['Select court and case type.', 'Verify party/case against sale notice.', 'Record docket evidence without assuming title outcome.'] }, requiredEvidence: ['court and case number', 'docket entry', 'jurisdiction source URL'], notes: 'Access and redaction policies vary by court.' }),
  source({ id: 'florida-statewide-parcels', label: 'Florida Statewide Cadastral', category: 'parcel_evidence', role: 'evidence', coverage: 'Florida Department of Revenue statewide cadastral and assessment-layer features; a queried feature still requires parcel-identity confirmation.', discoveryUrl: 'https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0', access: 'public', adapterKey: null, propertyLookup: true, workflow: { primary: 'Query the fixed official FeatureServer with an exact Florida DOR county/parcel scope or source-observed coordinates, then validate the returned parcel identity.', fallback: 'Use the county property appraiser or assessor for a parcel-specific record.', cadenceHours: 720, steps: ['Require an APN plus Florida DOR county code, or source-observed coordinates.', 'Capture the exact official query URL and returned parcel identifier.', 'Retain assessment year and cadastral facts without treating them as valuation or survey conclusions.'] }, requiredEvidence: ['Florida DOR parcel identifier', 'Florida DOR county code or source-observed coordinates', 'official FeatureServer query URL', 'assessment year and source-observed timestamp'], notes: 'A point intersection can be a candidate rather than the subject parcel. Cadastral geometry is not a boundary survey, and assessed values are not market values.' }),
  source({ id: 'census-acs', label: 'Census ACS Public Area Context', category: 'area_context', role: 'evidence', coverage: 'Nationwide Census address geography and ACS five-year tract/county context; estimates describe areas, not individual properties.', discoveryUrl: 'https://www.census.gov/data/developers/data-sets/acs-5year.html', access: 'account', adapterKey: null, propertyLookup: true, workflow: { primary: 'Use a configured Census API key to match the exact source address to Census geography, then retrieve the documented ACS five-year geography response.', fallback: 'Use county-level ACS context when a tract match is unavailable, preserving the lower geographic precision.', cadenceHours: 720, steps: ['Confirm the source address and state before geocoding.', 'Capture the Census geography match, GEOID, dataset year, period, and query URL.', 'Present vacancy, income, and home-value fields only as area estimates with margins of error.'] }, requiredEvidence: ['configured Census API key entitlement', 'Census geography match and GEOID', 'ACS dataset year and period', 'official Census query URL and source-observed timestamp'], notes: 'The operator needs a Census API key. ACS vacancy and median home value do not establish this property’s occupancy or value.' }),
  // access is 'public', not 'licensed', because the collector's DEFAULT service
  // root is the public HUD GIS Open Data ArcGIS Hub mirror
  // (hudgis-hud.opendata.arcgis.com), and sanitizeServiceRoot falls back to it.
  // The restricted HUD User product at huduser.gov is the same quarterly USPS
  // Crosswalk Statistics dataset behind registered-user eligibility; an operator
  // who holds that entitlement can point HUD_USPS_VACANCY_SERVICE_ROOT at it for
  // the direct service, but nothing about default collection requires it.
  //
  // adapterKey was null while the scheduler collected this source under the key
  // 'hud-usps-vacancy' (and SOURCE_HOSTS already listed it), so the entry was
  // unjoinable: the cadence lookup fell back to 24h instead of the declared 2160h
  // (the dataset is quarterly), no access policy or robots exclusion applied, and
  // source-network refused operator-triggered runs with "This source uses the
  // evidence import workflow". See test/sources/catalog-adapter-join.test.js.
  source({ id: 'hud-usps-vacancy', label: 'HUD/USPS Vacancy Data', category: 'vacancy_evidence', role: 'evidence', coverage: 'HUD-published USPS aggregate vacancy and no-stat counts at Census-tract context; no property-address vacancy feed.', discoveryUrl: 'https://hudgis-hud.opendata.arcgis.com/', access: 'public', adapterKey: 'hud-usps-vacancy', workflow: { primary: 'Read the public HUD GIS Open Data USPS Crosswalk Statistics service; the collector uses it by default and requires no entitlement.', fallback: 'An operator holding HUD/USPS registered-user eligibility may set HUD_USPS_VACANCY_SERVICE_ROOT to the restricted FeatureServer for the same dataset. Otherwise use Census ACS area-vacancy context.', cadenceHours: 2160, steps: ['Capture the Census tract, release quarter, and source dataset reference.', 'Record which service root answered, so public and entitlement-backed reads stay distinguishable.', 'Present results as aggregate tract context, never as proof that a property is vacant.'] }, requiredEvidence: ['Census tract and release quarter', 'dataset source reference and observed timestamp', 'responding service root (public open data, or an entitled operator FeatureServer)'], notes: 'The public HUD GIS Open Data mirror carries no entitlement requirement. HUD User access to the same dataset is restricted to registered government and nonprofit users for the stated purpose, so label which service answered rather than implying entitlement. USPS data are aggregate counts and do not identify whether a particular property is vacant.' }),
  source({ id: 'county-assessor', label: 'County Assessor/Appraiser', category: 'parcel_evidence', role: 'evidence', coverage: 'Parcel valuation and characteristics for an enrolled county.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Use official assessor search with APN/address.', fallback: 'Contact assessor office.', cadenceHours: 168, steps: ['Match parcel using APN and address.', 'Capture assessed facts and tax year.', 'Keep assessed value distinct from market value.'] }, requiredEvidence: [...parcelEvidence, 'assessment year'], notes: 'Assessor values are evidence, not an appraisal or bid recommendation.' }),
  source({ id: 'county-recorder', label: 'County Recorder/Clerk Land Records', category: 'title_evidence', role: 'evidence', coverage: 'Recorded deeds, liens, notices, and legal descriptions for an enrolled county.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Use official recorder search by grantor/grantee, instrument, or parcel.', fallback: 'Use recorder counter or certified records process.', cadenceHours: 168, steps: ['Find source instrument.', 'Capture recording number and date.', 'Escalate title conclusions to qualified title professional.'] }, requiredEvidence: ['recording/instrument number', 'recording date', 'official recorder URL'], notes: 'Recorded documents alone do not establish insurable title or lien priority.' }),
  source({ id: 'county-gis', label: 'County Parcel GIS', category: 'parcel_evidence', role: 'evidence', coverage: 'Parcel geometry and location context for an enrolled county.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Use official county GIS map/service.', fallback: 'Use assessor parcel map or GIS office contact.', cadenceHours: 168, steps: ['Match APN/address.', 'Capture source geometry and attribution.', 'Do not synthesize a boundary if the source has no parcel match.'] }, requiredEvidence: [...parcelEvidence, 'GIS layer/source attribution'], notes: 'Boundary accuracy and update cycles are jurisdiction-specific.' }),
  source({ id: 'local-zoning', label: 'Local Zoning and Planning', category: 'land_use_evidence', role: 'evidence', coverage: 'Municipal/county zoning maps, ordinances, and planning cases.', discoveryUrl: 'https://www.usa.gov/local-governments', access: 'jurisdiction', adapterKey: null, workflow: { primary: 'Use official zoning map and ordinance for a selected municipality.', fallback: 'Request zoning verification from planning department.', cadenceHours: 168, steps: ['Match parcel to jurisdiction.', 'Capture zoning district and ordinance reference.', 'Check overlays and pending cases.'] }, requiredEvidence: ['zoning map or ordinance URL', 'parcel/location match', 'effective date'], notes: 'Zoning interpretation and permitted use require local confirmation.' }),
  source({ id: 'fema-flood-map', label: 'FEMA Flood Map Service Center', category: 'hazard_evidence', role: 'evidence', coverage: 'Nationwide FEMA flood-map panels where mapped.', discoveryUrl: 'https://msc.fema.gov/portal/home', access: 'public', adapterKey: null, workflow: { primary: 'Search official FEMA map by address or coordinates.', fallback: 'Use local floodplain administrator for determination.', cadenceHours: 720, steps: ['Locate current panel.', 'Capture map panel/effective date.', 'Treat result as screening evidence.'] }, requiredEvidence: ['FEMA panel or official map URL', 'effective date', 'location match'], notes: 'FEMA mapping is not a complete flood-risk assessment.' }),
  source({ id: 'epa-envirofacts', label: 'EPA Environmental Screening', category: 'hazard_evidence', role: 'evidence', coverage: 'Nationwide EPA program data and environmental facility screening.', discoveryUrl: 'https://www.epa.gov/enviro', access: 'public', adapterKey: null, workflow: { primary: 'Use EPA program data for preliminary site screening.', fallback: 'Obtain professional environmental due diligence.', cadenceHours: 720, steps: ['Search address/nearby facilities.', 'Capture program record and source date.', 'Do not present screening hit as liability finding.'] }, requiredEvidence: ['EPA record URL or identifier', 'location relationship', 'source date'], notes: 'Environmental due diligence may require a Phase I ESA and professional review.' }),
  source({ id: 'usfws-wetlands', label: 'U.S. Fish & Wildlife Wetlands Mapper', category: 'hazard_evidence', role: 'evidence', coverage: 'Nationwide National Wetlands Inventory mapping coverage.', discoveryUrl: 'https://www.fws.gov/program/national-wetlands-inventory/wetlands-mapper', access: 'public', adapterKey: null, workflow: { primary: 'Screen parcel against official mapper.', fallback: 'Use qualified delineation and agency consultation.', cadenceHours: 720, steps: ['Match parcel/location.', 'Capture map layer attribution/date.', 'Flag uncertainty for field review.'] }, requiredEvidence: ['official mapper/source attribution', 'location match', 'map observation date'], notes: 'NWI data is screening information, not a jurisdictional wetland determination.' }),
  source({ id: 'auction-dot-com', label: 'Auction.com', category: 'marketplace', role: 'opportunity', coverage: 'Marketplace inventory across participating markets and sellers.', discoveryUrl: 'https://www.auction.com/', access: 'account', adapterKey: null, workflow: { primary: 'Use exact auction/property record and seller documents.', fallback: 'Verify with named trustee, lender, broker, or government issuer.', cadenceHours: 12, steps: ['Search target market.', 'Capture exact listing and auction ID.', 'Verify source authority and bidding terms.'] }, requiredEvidence: [...recordEvidence, 'named seller/issuer provenance'], notes: 'Commercial marketplace listings require issuer-level verification.' }),
  source({ id: 'hubzu', label: 'Hubzu', category: 'marketplace', role: 'opportunity', coverage: 'Marketplace foreclosure, REO, and auction inventory; seller coverage varies.', discoveryUrl: 'https://www.hubzu.com/', access: 'account', adapterKey: null, workflow: { primary: 'Use exact property record and auction documents.', fallback: 'Verify with the listing broker, trustee, or seller.', cadenceHours: 12, steps: ['Search target market.', 'Capture listing ID and terms.', 'Confirm current bid status before action.'] }, requiredEvidence: [...recordEvidence, 'seller or trustee evidence'], notes: 'Registration and auction-specific conditions can apply.' }),
  source({ id: 'xome', label: 'Xome Auctions', category: 'marketplace', role: 'opportunity', coverage: 'Marketplace auction and REO inventory; seller coverage varies.', discoveryUrl: 'https://www.xome.com/auctions/', access: 'account', adapterKey: null, workflow: { primary: 'Use exact property/auction record.', fallback: 'Verify through named seller, broker, or public notice.', cadenceHours: 12, steps: ['Search target market.', 'Capture record and auction ID.', 'Verify property terms and issuer.'] }, requiredEvidence: [...recordEvidence, 'issuer or listing-broker evidence'], notes: 'Marketplace listing alone is not title, condition, or legal-sale evidence.' }),
  source({ id: 'realauction', label: 'RealAuction Platform', category: 'tax_sale', role: 'opportunity', coverage: 'Participating county tax, foreclosure, and other online auctions.', discoveryUrl: 'https://www.realauction.com/', access: 'account', adapterKey: null, status: 'DISCOVERY_ONLY', workflow: { primary: 'Enroll a specific county and use exact auction record.', fallback: 'Use county tax collector/sheriff original notice.', cadenceHours: 12, steps: ['Select participating jurisdiction.', 'Capture exact auction/property ID.', 'Verify sale type, redemption, and bidder rules.'] }, requiredEvidence: [...recordEvidence, 'issuing county authority'], notes: 'The platform is not the issuer; county-specific terms govern.' }),
  source({ id: 'govdeals-real-property', label: 'GovDeals Real Property', category: 'government_surplus', role: 'opportunity', coverage: 'Participating government/school/utility surplus offerings, including occasional real estate.', discoveryUrl: 'https://www.govdeals.com/', access: 'account', adapterKey: null, workflow: { primary: 'Filter to actual real estate and use exact listing.', fallback: 'Verify directly with the disposing public agency.', cadenceHours: 24, steps: ['Confirm offering is real property, not equipment.', 'Capture listing and agency contact.', 'Obtain agency terms and authority.'] }, requiredEvidence: [...recordEvidence, 'disposing-agency evidence'], notes: 'Exclude personal property from property inventory.' }),
  source({ id: 'mls-licensed-feed', label: 'MLS / Broker-Authorized Feed', category: 'marketplace', role: 'opportunity', coverage: 'Market-specific licensed MLS or broker data, potentially including REO and short sales.', discoveryUrl: 'https://www.nar.realtor/', access: 'licensed', adapterKey: null, workflow: { primary: 'Integrate only under an MLS/IDX or broker authorization.', fallback: 'Use public listing-broker property page.', cadenceHours: 6, steps: ['Obtain data license.', 'Honor display, attribution, and refresh rules.', 'Retain original broker/source URL.'] }, requiredEvidence: ['licensed feed entitlement', 'listing-broker attribution', 'listing ID and observed timestamp'], notes: 'There is no single national MLS feed; this requires market-level licensing.' }),
  source({ id: 'fl-dor-cadastral', label: 'FL DOR Statewide Cadastral (ArcGIS REST)', category: 'parcel_evidence', role: 'evidence', coverage: 'Florida statewide cadastral parcels across all 67 counties via a single ArcGIS REST endpoint; assessor attributes plus parcel geometry.', discoveryUrl: 'https://services9.arcgis.com/Gh9awoU677aKree0/arcgis/rest/services/Florida_Statewide_Cadastral/FeatureServer/0', access: 'public', adapterKey: 'fl-dor-cadastral', propertyLookup: true, status: 'DISCOVERY_ONLY', workflow: { primary: 'Query the fixed FeatureServer with APN plus Florida DOR county code; paginate REST results and validate returned parcel identity.', fallback: 'Use the county property appraiser for a parcel-specific record.', cadenceHours: 720, steps: ['Confirm APN and Florida DOR county code before querying.', 'Capture the exact FeatureServer query URL, returned parcel ID, and assessment year.', 'Retain cadastral geometry as screening evidence, not as a boundary survey or valuation.'] }, requiredEvidence: ['Florida DOR parcel identifier and county code', 'official FeatureServer query URL', 'assessment year and source-observed timestamp'], notes: 'Collector adapter registered; status remains DISCOVERY_ONLY until two clean canaries pass. Single ArcGIS endpoint covers all 67 FL counties — assessor + parcel geometry. REST pagination required. Geometry is not a survey and assessed values are not market values. Access style: free public REST API.' }),
  source({ id: 'tx-cad-bulk', label: 'Texas Central Appraisal District Bulk Rolls', category: 'parcel_evidence', role: 'evidence', coverage: 'Texas county central appraisal district bulk property/tax rolls; multi-county assessor downloads following the Harris CAD pattern.', discoveryUrl: 'https://www.hcad.org/', access: 'public', adapterKey: null, propertyLookup: true, status: 'DISCOVERY_ONLY', workflow: { primary: 'Download the published bulk roll for the target CAD county, then match parcels by account or situs address.', fallback: 'Use the CAD public property-search page for exact account records.', cadenceHours: 720, steps: ['Identify the target Texas CAD and its bulk-download terms.', 'Capture bulk file provenance, extract date, and account identifiers.', 'Keep assessed values distinct from market values and confirm county of jurisdiction.'] }, requiredEvidence: ['CAD bulk-roll provenance and extract date', 'appraisal district account identifier', 'county CAD source URL and observed timestamp'], notes: 'Discovery-only; no collector scheduled. Harris CAD pattern; multi-county assessor/tax rolls via bulk download. Each CAD publishes independently; formats and update cadence vary. Access style: public bulk download.' }),
  source({ id: 'county-recorder-nod', label: 'County Recorder NOD/NOS Indexes', category: 'title_evidence', role: 'discovery', coverage: 'Selected county recorder grantor/grantee indexes for Notice of Default and Notice of Sale filings: Maricopa AZ, Orange CA (since 1982), Sacramento CA (to 1849), and LA Parish.', discoveryUrl: 'https://www.ocrecorder.com/', access: 'jurisdiction', adapterKey: null, status: 'DISCOVERY_ONLY', workflow: { primary: 'Enroll the official recorder index for the target county and search grantor/grantee or instrument type for NOD/NOS filings.', fallback: 'Use the county clerk counter or certified-records process for missing online years.', cadenceHours: 168, steps: ['Select the enrolled recorder county and verify index date coverage.', 'Capture instrument number, recording date, and parties for each NOD/NOS hit.', 'Resolve each filing to a parcel or legal description before treating it as a pre-foreclosure lead.'] }, requiredEvidence: ['recorder instrument number and recording date', 'grantor/grantee party names', 'parcel or legal description linkage', 'official recorder source URL'], notes: 'Discovery-only; no collector scheduled. Maricopa, Orange CA (since 1982), Sacramento (to 1849), LA Parish. Grantor-grantee indexes for pre-foreclosure discovery. Recorded notices alone do not establish insurable title, lien priority, or sale completion. Access style: per-county public scrape.' }),
  source({ id: 'courtlistener', label: 'CourtListener / RECAP', category: 'court_record', role: 'discovery', coverage: 'Nationwide federal and state court docket enrichment through the free CourtListener API and RECAP archive; a PACER alternative for docket research.', discoveryUrl: 'https://www.courtlistener.com/', access: 'public', adapterKey: 'courtlistener', status: 'DISCOVERY_ONLY', workflow: { primary: 'Use the CourtListener free API to search party or docket, then resolve RECAP documents to exact court records.', fallback: 'Use PACER or the court clerk where RECAP coverage is incomplete.', cadenceHours: 168, steps: ['Search by party, docket number, or court.', 'Capture docket ID, filed document reference, and RECAP provenance.', 'Do not create a property listing without a sale or asset record.'] }, requiredEvidence: ['CourtListener docket or RECAP document identifier', 'court and case number', 'source-observed timestamp'], notes: 'Collector adapter registered; status remains DISCOVERY_ONLY until two clean canaries pass. Free API for court docket enrichment. PACER alternative. RECAP archive. A bankruptcy or foreclosure filing is not itself a sale; rate limits and coverage vary by court. Access style: free public API.' }),
  source({ id: 'ca-controller-tax-sale', label: 'CA State Controller Tax-Defaulted Sales Directory', category: 'tax_sale', role: 'discovery', coverage: 'California county-by-county tax-defaulted property sale schedules and parcel lists published by the State Controller.', discoveryUrl: 'https://www.sco.ca.gov/boe_tax_sales.html', access: 'jurisdiction', adapterKey: 'ca-controller-tax-sale', status: 'DISCOVERY_ONLY', workflow: { primary: 'Use the Controller directory to locate the target county tax-sale schedule and linked parcel lists.', fallback: 'Contact the county tax collector named in the Controller listing.', cadenceHours: 168, steps: ['Identify the target California county sale from the Controller directory.', 'Capture the county sale notice, parcel list, and sale date.', 'Verify redemption status and bidder terms with the county before acting.'] }, requiredEvidence: ['Controller directory sale reference', 'county tax-sale notice or parcel list', 'sale date and bidder terms'], notes: 'Collector adapter registered; status remains DISCOVERY_ONLY until two clean canaries pass. County-by-county tax-sale schedule and parcel lists. The Controller directory is a discovery index; county tax-collector notices govern sale terms. Sale dates and minimum bids are never fabricated — only published values are ingested. Access style: public scrape of the Controller directory and linked county pages.' }),
  source({ id: 'fhfa-hpi', label: 'FHFA House Price Index', category: 'area_context', role: 'evidence', coverage: 'Nationwide FHFA House Price Index area context. The public state summary endpoint (https://www.fhfa.gov/hpi-state/csv) publishes seasonally adjusted percent changes per state (1 quarter, 1 year, 5 years, since 1991); per-quarter index levels are not publicly served. No index value is used for equity estimation or property valuation.', discoveryUrl: 'https://www.fhfa.gov/data/hpi', access: 'public', adapterKey: null, status: 'DISCOVERY_ONLY', workflow: { primary: 'Collect the live state summary CSV (no key required) and record the observed per-state percent changes with dataset sha256 and retrieval time.', fallback: 'For per-quarter index levels, supply an operator-procured observed quarterly series file; the public publisher no longer serves the legacy per-(state, period) file (HTTP 404).', cadenceHours: 720, steps: ['Fetch the published state summary CSV and hash the exact bytes.', 'Record per-state percent changes with retrieval time; never a period, index level, or dollar value.', 'Do not copy index values onto a listing valuation band.'] }, requiredEvidence: ['publisher state summary CSV with dataset sha256', 'source-observed retrieval timestamp', 'official query URL'], notes: 'Discovery-only. The retired hand-written index table and the HPI-to-dollar-band path are removed; statewide trend context uses the sha256-verified observed snapshot written by scripts/ingest-fhfa-hpi.js. The collector reads the live /hpi-state/csv endpoint. Do not copy index values onto a listing valuation band.' }),
  source({ id: 'census-geocoder', label: 'Census Geocoder + ACS', category: 'area_context', role: 'evidence', coverage: 'Nationwide Census address-to-tract geocoding plus ACS five-year demographic context; estimates describe areas, not individual properties.', discoveryUrl: 'https://geocoding.geo.census.gov/geocoder/', access: 'account', adapterKey: null, propertyLookup: true, status: 'DISCOVERY_ONLY', workflow: { primary: 'Use a configured Census API key to geocode the exact source address to Census geography, then retrieve ACS five-year estimates for the matched tract.', fallback: 'Use county-level ACS context when a tract match is unavailable, preserving the lower geographic precision.', cadenceHours: 720, steps: ['Confirm the source address and state before geocoding.', 'Capture geography match, GEOID, dataset year, period, and query URL.', 'Present vacancy, income, and home-value fields only as area estimates with margins of error.'] }, requiredEvidence: ['configured Census API key entitlement', 'Census geography match and GEOID', 'ACS dataset year and period', 'official Census query URL and source-observed timestamp'], notes: 'Discovery-only; no collector scheduled. Address-to-tract geocoding + ACS 5-year demographics. Free API key mandatory since May 2026. ACS estimates do not establish this property’s occupancy or value. Access style: free public API with mandatory key.' }),
  source({ id: 'mers-servicerid', label: 'MERS ServicerID', category: 'title_evidence', role: 'evidence', coverage: 'Nationwide mortgage servicer point-of-contact lookup by MIN; identifies the current servicer, not the investor stack or beneficial owner.', discoveryUrl: 'https://www.mersinc.org/', access: 'account', adapterKey: null, status: 'DISCOVERY_ONLY', workflow: { primary: 'Use an authorized MERS ServicerID account to look up the MIN and capture the current servicer contact.', fallback: 'Use the servicer named on the most recent recorded assignment or notice of default.', cadenceHours: 720, steps: ['Confirm MIN and account entitlement.', 'Capture servicer identity, effective date, and lookup provenance.', 'Treat the result as servicer contact only; do not infer investor, trustee, or ownership.'] }, requiredEvidence: ['MERS MIN', 'servicer identity and effective date', 'authorized lookup provenance'], notes: 'Discovery-only; no collector scheduled. Servicer point-of-contact lookup. Not investor stack. Account registration required; ServicerID does not establish lien priority, ownership, or sale authority. Access style: authenticated account lookup.' }),
  source({ id: 'excess-funds', label: 'Excess Funds / Unclaimed Surplus', category: 'tax_sale', role: 'discovery', coverage: 'Post-tax-sale excess proceeds and unclaimed surplus lists in selected jurisdictions: Orange Co FL Treasurer, Forsyth GA, Salt Lake Co UT, and the NY OSC map.', discoveryUrl: 'https://www.orangecountyfl.net/', access: 'jurisdiction', adapterKey: null, status: 'DISCOVERY_ONLY', workflow: { primary: 'Enroll the official treasurer, clerk, or unclaimed-property publisher for the target jurisdiction and capture surplus parcel lists.', fallback: 'Contact the named treasurer or clerk office for claim procedures.', cadenceHours: 168, steps: ['Identify the surplus-publishing authority for the target county.', 'Capture claimant-facing list, parcel or case reference, and claim deadline.', 'Verify claim eligibility and statutory deadlines with the issuing office before acting.'] }, requiredEvidence: ['official surplus or excess-funds list URL', 'parcel or case identifier', 'claim deadline and issuing authority'], notes: 'Discovery-only; no collector scheduled. Post-sale recovery: Orange Co FL Treasurer, Forsyth GA, Salt Lake Co UT, NY OSC map. Excess-funds discovery is not a purchase of the property; claim rights, deadlines, and priority claimants vary by statute. Access style: per-jurisdiction public scrape.' }),
  // Nationwide expansions: CivilView multi-state set, Realauction multi-state template,
  // and LOCAL_ROUTE tax-sale + surplus enrollment for all 50 states + DC.
  source(CIVILVIEW_NATIONWIDE_ENTRY),
  source(SHERIFF_REALEAUCTION_MULTI_STATE),
  ...NATIONWIDE_US_ENTRIES.map((entry) => source(entry)),
  ...STATUTORY_DISTRESS_CATALOG_ENTRIES.map((entry) => source(entry)),
]);

function getSource(id) {
  const normalized = String(id || '').trim().toLowerCase();
  return SOURCE_CATALOG.find((entry) => entry.id === normalized) || null;
}

function summarizeCatalog() {
  const byRole = {};
  const byCategory = {};
  const byStatus = {};
  const scheduledAdapterKeys = [];
  for (const entry of SOURCE_CATALOG) {
    byRole[entry.role] = (byRole[entry.role] || 0) + 1;
    byCategory[entry.category] = (byCategory[entry.category] || 0) + 1;
    byStatus[entry.status] = (byStatus[entry.status] || 0) + 1;
    if (entry.adapterKey) scheduledAdapterKeys.push(entry.adapterKey);
  }
  return Object.freeze({
    total: SOURCE_CATALOG.length,
    byRole: Object.freeze(byRole),
    byCategory: Object.freeze(byCategory),
    byStatus: Object.freeze(byStatus),
    lifecycleBySource: Object.freeze(lifecycleBySourceFromCatalog(SOURCE_CATALOG)),
    // Unique adapter keys only — nationwide catalog rows may reuse civilview/sheriff.
    scheduledAdapterKeys: Object.freeze([...new Set(scheduledAdapterKeys)].sort())
  });
}

function isPrivateIpv4(hostname) {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168);
}

/** Pure validation only. Never resolves, fetches, or enrolls a submitted URL. */
function validateJurisdictionDiscoveryUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch (_) { return { isValid: false, error: 'invalid_url' }; }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:') return { isValid: false, error: 'https_required' };
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || isPrivateIpv4(hostname) || hostname === '::1') return { isValid: false, error: 'private_or_local_host' };
  if (url.username || url.password || url.port || url.hash) return { isValid: false, error: 'unsafe_url_component' };
  return { isValid: true, error: null, url: url.toString() };
}

function getRobotsExclusionForAdapter(adapterKey) {
  if (typeof adapterKey !== 'string') return null;
  for (const entry of SOURCE_CATALOG) {
    if (entry.adapterKey === adapterKey) {
      return [...(entry.robotsExclusion || [])];
    }
  }
  return null;
}

function isPathExcludedForAdapter(adapterKey, path) {
  if (typeof adapterKey !== 'string' || typeof path !== 'string') return false;
  const exclusions = getRobotsExclusionForAdapter(adapterKey);
  if (!exclusions || exclusions.length === 0) return false;
  // Path matching is prefix-based: a registered exclusion of '/our-listing'
  // matches both '/our-listing' and '/our-listing/page/2'. This is more
  // permissive than robots.txt (which uses Allow/Disallow pattern matching),
  // but the catalog only records confirmed publisher exclusions and a prefix
  // match is the safe default.
  for (const excluded of exclusions) {
    if (path === excluded) return true;
    if (path.startsWith(`${excluded}/`)) return true;
  }
  return false;
}

// Catalog-driven access gate. Returns { allowed, reason, matchedPolicy }.
// Decision order:
//   1. Reject unsafe URLs (non-https, userinfo, non-default port).
//   2. If the URL host is not on the adapter's allowed host list (from
//      source-policy), reject — this prevents a catalog policy bug from
//      being bypassed by spoofed hosts.
//   3. If the path is on accessPolicy.disallowedPaths OR on the legacy
//      robotsExclusion, reject unless `respectRobots` is false.
//   4. If accessPolicy.allowedPaths is declared, the path (and optional
//      queryPattern) must match at least one entry; otherwise reject.
//   5. Otherwise allow.
//
// The `allowOverride` option lets the operator bypass policy checks for an
// individual call. It is intended for emergency recovery (e.g. manual
// backfill) and is logged via the `note` field so it can be surfaced in
// the run report.
function validateAccessForAdapter(adapterKey, url, options = {}) {
  const { respectRobots = true, allowOverride = false, now = Date.now } = options;
  if (typeof adapterKey !== 'string') {
    return { allowed: false, reason: 'adapter_key_missing', matchedPolicy: null };
  }
  if (typeof url !== 'string' || !url) {
    return { allowed: false, reason: 'url_missing', matchedPolicy: null };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return { allowed: false, reason: 'url_unparseable', matchedPolicy: null };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return { allowed: false, reason: 'unsafe_url', matchedPolicy: null };
  }
  // Host check via source-policy — do not let a catalog accessPolicy.allowedPaths
  // entry on a foreign host slip through.
  const { SOURCE_HOSTS } = require('../scrapers/source-policy');
  const allowedHosts = SOURCE_HOSTS[adapterKey];
  if (!allowedHosts) {
    return { allowed: false, reason: 'unknown_adapter', matchedPolicy: null };
  }
  const host = parsed.hostname.toLowerCase();
  const hostOk = allowedHosts.some((root) => {
    const norm = root.toLowerCase();
    return host === norm || host.endsWith(`.${norm}`);
  });
  if (!hostOk) {
    return { allowed: false, reason: 'host_not_allowed', matchedPolicy: null };
  }
  const policy = getAccessPolicyForAdapter(adapterKey);
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  // Operator override is a master switch — when set, the function permits
  // any URL on the adapter's host and reports the override so callers can
  // surface it in run reports and audit logs.
  if (allowOverride) {
    return { allowed: true, reason: 'operator_override', matchedPolicy: null, override: true };
  }
  // 3. Disallowed paths: accessPolicy.disallowedPaths OR legacy
  // top-level robotsExclusion (merged so adapter callers keep working).
  const legacyExclusion = getRobotsExclusionForAdapter(adapterKey) || [];
  const disallowed = [...(policy?.disallowedPaths || []), ...legacyExclusion];
  for (const excluded of disallowed) {
    if (path === excluded || path.startsWith(`${excluded}/`)) {
      if (respectRobots) {
        return { allowed: false, reason: 'path_disallowed', matchedPolicy: excluded };
      }
      return { allowed: true, reason: 'robots_override_active', matchedPolicy: excluded, override: true };
    }
  }
  // 4. Allow-list (catalog-declared paths the scraper may fetch).
  if (policy && Array.isArray(policy.allowedPaths) && policy.allowedPaths.length > 0) {
    const query = parsed.search ? parsed.search.slice(1) : '';
    for (const allowed of policy.allowedPaths) {
      const allowedPath = allowed.path.replace(/\/+$/, '') || '/';
      if (path !== allowedPath && !path.startsWith(`${allowedPath}/`)) continue;
      if (allowed.queryPattern) {
        let re;
        try {
          re = new RegExp(allowed.queryPattern);
        } catch (_) {
          continue;
        }
        if (!re.test(query)) continue;
      }
      return { allowed: true, reason: 'allowed_by_policy', matchedPolicy: allowed.path };
    }
    return { allowed: false, reason: 'path_not_in_allowed_list', matchedPolicy: null };
  }
  // 5. No allow-list declared → permissive default (legacy behavior).
  return { allowed: true, reason: 'no_allow_list_declared', matchedPolicy: null };
}


// ---------------------------------------------------------------------------
// Listing-admission gate (keyed on catalog status).
// ---------------------------------------------------------------------------
// The catalog status is the single source of truth for whether a source may
// surface its records as actionable sale listings. A DISCOVERY_ONLY row is an
// investigation entry: a court docket filing and a cadastral parcel are
// evidence for discovering a sale, never a sale listing themselves.
//
// The gate is deliberately an ALLOW-list, not a block-list: a source key the
// catalog does not know fails closed (it cannot serve listings), so adapter
// drift, or a scraper added without a catalog review, can never quietly
// re-open the listing feed. Flipping a catalog entry's status away from
// DISCOVERY_ONLY re-admits the source everywhere at once -- no code change.
//
// A key is matched against BOTH entry.adapterKey (what a stored listing's
// `source` field carries) and entry.id, so callers may pass either form. Any
// catalog row naming the key that declares DISCOVERY_ONLY fails the whole key:
// if the catalog is ambiguous about a source, the source does not serve.
function listingSourceAdmission(sourceKey) {
  const key = typeof sourceKey === 'string' ? sourceKey.trim().toLowerCase() : '';
  if (!key) return { source: key || null, serves: false, reason: 'NOT_IN_CATALOG' };
  let known = false;
  for (const entry of SOURCE_CATALOG) {
    if (entry.adapterKey !== key && entry.id !== key) continue;
    known = true;
    if (entry.status === 'DISCOVERY_ONLY') {
      return { source: key, serves: false, reason: 'DISCOVERY_ONLY' };
    }
  }
  return { source: key, serves: known, reason: known ? null : 'NOT_IN_CATALOG' };
}

function servesListings(sourceKey) {
  return listingSourceAdmission(sourceKey).serves;
}

function isDiscoveryOnlySource(sourceKey) {
  return !servesListings(sourceKey);
}

// Every key the gate admits, for SQL allow-lists (pgWhere, getListings) and
// tests. Computed once: SOURCE_CATALOG is frozen at module load.
let listingServingKeysCache = null;
function listingServingSourceKeys() {
  if (!listingServingKeysCache) {
    const keys = new Set();
    for (const entry of SOURCE_CATALOG) {
      if (entry.status === 'DISCOVERY_ONLY') continue;
      if (entry.adapterKey && servesListings(entry.adapterKey)) keys.add(entry.adapterKey);
      if (servesListings(entry.id)) keys.add(entry.id);
    }
    listingServingKeysCache = Object.freeze([...keys].sort());
  }
  return listingServingKeysCache;
}

// Single-quoted, SQL-escaped literal list. Built here (not at each caller) so
// the in-memory matcher and every SQL allow-list can never drift apart. The
// clause is parameter-free on purpose: pgWhere's bound-parameter positions are
// pinned by the discovery parity suite, and an inline literal list leaves
// them untouched.
let listingServingSqlCache = null;
function listingServingSourceSqlList() {
  if (!listingServingSqlCache) {
    listingServingSqlCache = listingServingSourceKeys()
      .map((key) => `'${key.replace(/'/g, "''")}'`)
      .join(',');
  }
  return listingServingSqlCache;
}

function getAccessPolicyForAdapter(adapterKey) {
  if (typeof adapterKey !== 'string') return null;
  for (const entry of SOURCE_CATALOG) {
    if (entry.adapterKey === adapterKey) return entry.accessPolicy || null;
  }
  return null;
}

module.exports = { SOURCE_CATALOG, SOURCE_STATUSES, SOURCE_STATUS_BY_ID, SCHEDULED_ADAPTER_KEYS, getSource, summarizeCatalog, validateJurisdictionDiscoveryUrl, getRobotsExclusionForAdapter, isPathExcludedForAdapter, validateAccessForAdapter, getAccessPolicyForAdapter, listingSourceAdmission, servesListings, isDiscoveryOnlySource, listingServingSourceKeys, listingServingSourceSqlList };
