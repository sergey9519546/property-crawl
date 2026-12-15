const { isUsStateOrTerritoryCode } = require('../state-codes');

const GENERIC_QUERY_KEYS = new Set([
  'county',
  'countyid',
  'filter',
  'limit',
  'page',
  'pagesize',
  'q',
  'query',
  'search',
  'sort',
  'state',
]);

const GENERIC_PATHS = new Set([
  '/asset-sales/real-estate-and-property-sales',
  '/auctions',
  '/closedrealestate',
  '/listings',
  '/properties',
  '/property-search',
  '/sales/salessearch',
  '/search',
]);

const RECORD_QUERY_KEYS = new Set([
  'aid',
  'auctionid',
  'case',
  'casenumber',
  'docket',
  'id',
  'listingid',
  'p',
  'parcel',
  'parcel_id',
  'property_id',
  'propertyid',
  'saleid',
]);

const SOURCE_HOSTS = Object.freeze({
  bid4assets: ['bid4assets.com'],
  'ca-controller-tax-sale': ['sco.ca.gov'],
  civilview: ['salesweb.civilview.com'],
  courtlistener: ['www.courtlistener.com'],
  'cuyahoga-landbank': ['cuyahogalandbank.org'],
  'detroit-dlba': ['buildingdetroit.org', 'data.detroitmi.gov', 'services2.arcgis.com'],
  'email-notices': [
    'floridapublicnotices.com',
    'publicnoticeillinois.com',
    'texaspublicnotices.com',
    'publicnoticesohio.com',
    'publicnoticepa.com',
    'georgiapublicnotice.com',
    'capublicnotice.com',
    'nypublicnotices.com',
    'njpublicnotices.com',
    'michiganpublicnotices.com',
    'ncpublicnotices.com',
    'publicnoticeads.com',
    'publicnoticecolorado.com',
    'indianapublicnotices.com',
    'publicnotice.org',
  ],
  'public-notices-email': [
    'floridapublicnotices.com',
    'publicnoticeillinois.com',
    'texaspublicnotices.com',
    'publicnoticesohio.com',
    'publicnoticepa.com',
    'georgiapublicnotice.com',
    'capublicnotice.com',
    'nypublicnotices.com',
    'njpublicnotices.com',
    'michiganpublicnotices.com',
    'ncpublicnotices.com',
    'publicnoticeads.com',
    'publicnoticecolorado.com',
    'indianapublicnotices.com',
    'publicnotice.org',
  ],
  fannie: ['homepath.fanniemae.com'],
  'fhfa-hpi': ['www.fhfa.gov'],
  'fl-dor-cadastral': ['services9.arcgis.com'],
  'government-land': ['www.usa.gov', 'www.blm.gov'],
  'local-surplus': ['www.usa.gov'],
  freddie: ['homesteps.com'],
  gsa: ['realestatesales.gov', 'www.gsa.gov'],
  hud: ['hudhomestore.gov', 'egis.hud.gov', 'services.arcgis.com'],
  'hud-usps-vacancy': ['hudgis-hud.opendata.arcgis.com', 'services.arcgis.com', 'www.huduser.gov'],
  irs: ['irsauctions.gov'],
  landbank: ['landbanksearch.com'],
  marshals: ['usmarshals.gov', 'reallook.com'],
  'mecklenburg-tax': ['meckags.mecklenburgcountync.gov', 'gis.mecklenburgcountync.gov', 'tax.mecknc.gov'],
  sheriff: [
    'sheriffsaleauction.ohio.gov',
    'realforeclose.com',
    'realtaxdeed.com',
    'realtaxlien.com',
    'hctax.net',
    'dallascounty.org',
    'tarrantcountytx.gov',
    'bexar.org',
    'traviscountytx.gov',
    'collincountytx.gov',
    'dentoncounty.gov',
    'epcounty.com',
    'fortbendcountytx.gov',
    'mctx.org',
    'wilco.org',
    'publicnoticesohio.com',
    'lgbs.com',
    'mvbalaw.com',
    'pbfcm.com',
  ],
  servicelink: ['www.servicelinkauction.com'],
  'socrata-code-enforcement': [
    'data.austintexas.gov',
    'www.dallasopendata.com',
    'data.baltimorecity.gov',
    'data.cincinnati-oh.gov',
    'data.kcmo.org',
    'data.cityoforlando.net',
    'data.cityofchicago.org',
    'data.nola.gov',
    'data.phila.gov',
  ],
  treasury: ['treasury.gov', 'cwsmarketing.com'],
  trustee: [
    'recorder.clarkcountynv.gov',
    'recorderecomm.clarkcountynv.gov',
    'recorder.washoecounty.gov',
    'icris.washoecounty.us',
    'recorder.maricopa.gov',
    'cclerk.hctx.net',
    'recording.cookcountyclerkil.gov',
    'onrecords.miamidadeclerk.gov',
    'publicsearch.us',
    'oncore.duvalclerk.com', 'or.duvalclerk.com',
    'vaclmweb1.brevardclerk.us',
    'clerk.arapahoegov.com',
  ],
  usda: ['resales.usda.gov'],
  va: ['vrmproperties.com'],
});

function normalizedHostname(value) {
  return String(value || '').trim().toLowerCase().replace(/^www\./, '');
}

function hostnameMatches(hostname, allowedRoot) {
  const host = normalizedHostname(hostname);
  const root = normalizedHostname(allowedRoot);
  return Boolean(root) && (host === root || host.endsWith(`.${root}`));
}

const TEXAS_TAX_SALE_ROOT_HOSTS = new Set([
  'www.dentoncounty.gov', 'dentoncounty.gov',
  'www.epcounty.com', 'epcounty.com',
  'www.fortbendcountytx.gov', 'fortbendcountytx.gov',
  'www.mctx.org', 'mctx.org',
  'www.wilco.org', 'wilco.org',
]);

function hasRecordQuery(url) {
  return [...url.searchParams.keys()].some((key) => RECORD_QUERY_KEYS.has(key.toLowerCase()));
}

function hasStablePathToken(url) {
  const segment = url.pathname.split('/').filter(Boolean).at(-1) || '';
  return /\d{3,}/.test(segment) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment);
}

function hasRecordIdentity(url) {
  if (hasRecordQuery(url)) return true;

  const segments = url.pathname.split('/').filter(Boolean);
  const lastSegment = (segments.at(-1) || '').toLowerCase();
  const recordPath = segments.some((segment) =>
    /^(ad|auction|asset|detail|details|listing|parcel|property|sale)/i.test(segment)
  );
  const uniqueSlug = /\d{3,}/.test(lastSegment) || lastSegment.split('-').length >= 4;
  return recordPath && uniqueSlug;
}

function hasSourceRecordShape(source, url) {
  const path = url.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  switch (source) {
    case 'bid4assets':
      return /^\/auction\/[^/]+$/.test(path) && hasStablePathToken(url);
    case 'ca-controller-tax-sale': {
      // Controller tax-defaulted sales directory and SCO-hosted tax-sale
      // schedule/parcel-list pages. County pages on non-SCO domains stay in
      // provenance only and are never used as listing sourceUrl values.
      const last = path.split('/').filter(Boolean).at(-1) || '';
      if (!last) return false;
      if (/^boe_tax_sales\.html?$/i.test(last)) return true;
      if (/^(?:boe|ard|sl)_[a-z0-9_-]*tax[a-z0-9_-]*\.(?:html?|pdf)$/i.test(last)) return true;
      return false;
    }
    case 'civilview':
      return path === '/sales/saledetails' && url.searchParams.has('PropertyId');
    case 'courtlistener':
      // Exact docket URL: /docket/{numeric_id}/ or /docket/{numeric_id}/{slug}/
      return /^\/docket\/\d{3,}(?:\/[^/]+)?\/?$/.test(path);
    case 'cuyahoga-landbank':
      return path === '/property-detail' && Boolean(url.searchParams.get('parcel_id'));
    case 'detroit-dlba':
      return /^\/properties\/[^/]+$/.test(path) && !url.search && !url.hash;
    case 'fannie':
      return /^\/(property|property-details)\/[^/]+$/.test(path) && hasStablePathToken(url);
    case 'fhfa-hpi': {
      // FHFA state HPI summary CSV. Per-row URLs identify a single state
      // observation against the publisher's public /hpi-state/csv
      // endpoint via a geo query key. The retired DataTools per-(state,
      // period) file path is rejected; no other query keys are allowed.
      if (path !== '/hpi-state/csv') return false;
      const entries = [...url.searchParams.keys()];
      if (entries.length === 0) return true;
      if (entries.length !== 1 || entries[0] !== 'geo') return false;
      return isUsStateOrTerritoryCode(url.searchParams.get('geo') || '');
    }
    case 'fl-dor-cadastral': {
      // Exact FDOR statewide-cadastral feature URL, never the service root or
      // an unbounded whole-inventory query. ArcGIS Online paths include an
      // org-id segment before /arcgis/rest/.
      const featureMatch = path.match(
        /^(?:\/[^/]+)?\/arcgis\/rest\/services\/florida_statewide_cadastral\/featureserver\/0\/(\d+)$/
      );
      if (featureMatch && !url.search) return true;
      const queryPath = /^(?:\/[^/]+)?\/arcgis\/rest\/services\/florida_statewide_cadastral\/featureserver\/0\/query$/;
      if (!queryPath.test(path)) return false;
      const allowed = new Set(['where', 'outFields', 'f', 'returnGeometry', 'outSR', 'resultRecordCount', 'resultOffset']);
      const entries = [...url.searchParams.keys()];
      const where = (url.searchParams.get('where') || '').replace(/\s+/g, '');
      return entries.every((key) => allowed.has(key))
        && new Set(entries).size === entries.length
        && ['json', 'pjson'].includes(url.searchParams.get('f') || '')
        && /OBJECTID=\d+/.test(where)
        && !/OR|UNION|1=1/i.test(where);
    }
    case 'freddie':
    case 'va':
      return /^\/property\/[^/]+$/.test(path) && hasStablePathToken(url);
    case 'gsa': {
      const host = url.hostname.toLowerCase();
      if (host === 'www.gsa.gov') {
        return path === '/real-estate/real-property-disposition/assets-identified-for-accelerated-disposition'
          && !url.search;
      }
      return (host === 'realestatesales.gov' || host === 'www.realestatesales.gov')
        && path === '/asset-details'
        && url.searchParams.has('property_id');
    }
    case 'hud':
      const host = url.hostname.toLowerCase();
      if (host === 'egis.hud.gov' || host === 'services.arcgis.com') {
        const expectedPath = host === 'egis.hud.gov'
          ? '/arcgis/rest/services/cpdmaps/hudsfreo/mapserver/1/query'
          : '/vtyq9soqvukalitt/arcgis/rest/services/sf_reo/featureserver/0/query';
        const allowed = new Set(['where', 'outFields', 'f', 'returnGeometry', 'outSR']);
        const entries = [...url.searchParams.keys()];
        return path === expectedPath
          && /^CASE_NUM\s*=\s*'[0-9]{3}-[0-9]{6}'$/.test(url.searchParams.get('where') || '')
          && entries.every((key) => allowed.has(key)) && new Set(entries).size === entries.length
          && ['json', 'pjson'].includes(url.searchParams.get('f') || '')
          && (url.searchParams.get('outFields') || '*') === '*'
          && (!url.searchParams.has('returnGeometry') || ['true', 'false'].includes(url.searchParams.get('returnGeometry')))
          && (!url.searchParams.has('outSR') || url.searchParams.get('outSR') === '4326');
      }
      return (path === '/propertydetails' || path === '/property/propertydetails') && url.searchParams.has('caseNumber');
    case 'hud-usps-vacancy': {
      // HUD GIS Open Data ArcGIS FeatureServer record URLs, never the
      // service root or an unbounded whole-inventory query. Two accepted
      // shapes mirror the publisher's public surface:
      //   1) exact feature URL: .../FeatureServer/0/{objectid}
      //   2) bounded query URL: .../FeatureServer/0/query with a fixed
      //      resultOffset pointing at a single OBJECTID (where=OBJECTID=N).
      const featureMatch = path.match(/^(?:\/[^/]+){0,8}\/featureserver\/0\/(\d+)$/);
      if (featureMatch && !url.search) return true;
      const queryPath = /^(?:\/[^/]+){0,8}\/featureserver\/0\/query$/;
      if (!queryPath.test(path)) return false;
      const allowed = new Set([
        'where', 'outFields', 'f', 'returnGeometry', 'outSR',
        'resultRecordCount', 'resultOffset'
      ]);
      const entries = [...url.searchParams.keys()];
      const where = (url.searchParams.get('where') || '').replace(/\s+/g, '');
      const outFields = (url.searchParams.get('outFields') || '*');
      const resultRecordCount = url.searchParams.get('resultRecordCount');
      const resultOffset = url.searchParams.get('resultOffset');
      return entries.every((key) => allowed.has(key))
        && new Set(entries).size === entries.length
        && ['json', 'pjson'].includes(url.searchParams.get('f') || '')
        && (outFields === '*' || outFields.split(',').every((f) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(f)))
        && /OBJECTID=\d+/.test(where)
        && !/OR|UNION|1\s*=\s*1/i.test(where)
        && (!resultRecordCount || Number.parseInt(resultRecordCount, 10) === 1)
        && (!resultOffset || /^\d+$/.test(resultOffset));
    }
    case 'irs':
      return /^\/(ad|auction)\/[^/]+$/.test(path) && (hasStablePathToken(url) || path.split('/').at(-1).split('-').length >= 3);
    case 'landbank':
      return /^\/p\/[^/]+$/.test(path) && hasStablePathToken(url);
    case 'marshals':
      return (/^\/usms-inventory\/[^/]+$/.test(path) && hasStablePathToken(url))
        || (/^\/what-we-do\/asset-forfeiture\/real-property\/.+/.test(path) && hasStablePathToken(url));
    case 'mecklenburg-tax':
      return /^\/server\/rest\/services\/taxforeclosures\/mapserver\/0\/\d+$/.test(path) && !url.search;
    case 'sheriff':
      if (path === '/' && TEXAS_TAX_SALE_ROOT_HOSTS.has(url.hostname) && hasRecordQuery(url)) return true;
      return path !== '/' && path !== '/search' && (hasRecordQuery(url) || hasStablePathToken(url) || /tax[-_]?sales?|resale/i.test(path) || url.pathname.split('/').some((seg) => /^\d{3,}$/.test(seg)));
    case 'servicelink':
      return /^\/property-details\/[a-z0-9][a-z0-9-]{7,}$/i.test(path)
        && !url.search
        && !url.hash;
    case 'treasury': {
      const last = path.split('/').at(-1) || '';
      return (hasRecordQuery(url) || (/\.s?html?$/.test(last) && last !== 'realprop.shtml'));
    }
    case 'trustee':
      if (url.hostname === 'www.cclerk.hctx.net' || url.hostname === 'cclerk.hctx.net') {
        if (path === '/applications/websearch/viewecdocs.aspx') {
          const token = url.searchParams.get('ID');
          return Boolean(token && token.length >= 40 && token.length <= 1024 && !url.hash && [...url.searchParams.keys()].every(key => key === 'ID'));
        }
      }
      return path.includes('/details') && (url.searchParams.has('id') || hasStablePathToken(url));
    case 'usda':
      return path.endsWith('/sfhpropertydetail') && url.searchParams.has('id');
    case 'email-notices':
    case 'public-notices-email':
      return path !== '/search';
    case 'government-land':
    case 'local-surplus':
    case 'socrata-code-enforcement':
      return true;
    default:
      return false;
  }
}

function inspectSourceRecordUrl(sourceValue, sourceUrl) {
  const source = String(sourceValue || '').trim().toLowerCase();
  const allowedHosts = SOURCE_HOSTS[source];
  if (!allowedHosts) return { isValid: false, error: 'unsupported_source_policy' };

  let url;
  try {
    url = new URL(String(sourceUrl || ''));
  } catch (_) {
    return { isValid: false, error: 'invalid_source_url' };
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    return { isValid: false, error: 'unsafe_source_url' };
  }
  // ServiceLink listing records are public property-detail pages on the one
  // observed production host. Do not accept tenant, API, media, or lookalike
  // subdomains merely because they share a registrable domain.
  if (source === 'servicelink' && url.hostname.toLowerCase() !== 'www.servicelinkauction.com') {
    return { isValid: false, error: 'source_host_mismatch' };
  }
  // Suffix matching would treat disposal.gsa.gov as www.gsa.gov after the
  // www. strip. GSA records are only the sales host or the one disposition list.
  if (source === 'gsa') {
    const host = url.hostname.toLowerCase();
    const allowed = host === 'realestatesales.gov' || host === 'www.realestatesales.gov' || host === 'www.gsa.gov';
    if (!allowed) return { isValid: false, error: 'source_host_mismatch' };
  } else if (!allowedHosts.some((host) => hostnameMatches(url.hostname, host))) {
    return { isValid: false, error: 'source_host_mismatch' };
  }
  if (!hasSourceRecordShape(source, url)) {
    return { isValid: false, error: 'source_url_not_exact_record' };
  }

  url.hash = '';
  return { isValid: true, error: null, url: url.toString() };
}

module.exports = {
  GENERIC_PATHS,
  GENERIC_QUERY_KEYS,
  RECORD_QUERY_KEYS,
  SOURCE_HOSTS,
  TEXAS_TAX_SALE_ROOT_HOSTS,
  hasRecordIdentity,
  hasRecordQuery,
  hasSourceRecordShape,
  hasStablePathToken,
  hostnameMatches,
  inspectSourceRecordUrl,
  normalizedHostname,
};
