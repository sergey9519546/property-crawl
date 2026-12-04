'use strict';

const STATE_ECF_COURTS = Object.freeze({
  AL: ['alnb', 'almb'],
  AK: ['akb'],
  AZ: ['azb'],
  AR: ['areb'],
  CA: ['cacb', 'canb', 'caeb', 'casb'],
  CO: ['cob'],
  CT: ['ctb'],
  DE: ['deb'],
  DC: ['dcb'],
  FL: ['flsb', 'flmb', 'flnb'],
  GA: ['ganb', 'gamb'],
  HI: ['hib'],
  ID: ['idb'],
  IL: ['ilnb', 'ilcb'],
  IN: ['insb', 'innb'],
  IA: ['iasb', 'ianb'],
  KS: ['ksb'],
  KY: ['kywb', 'kyeb'],
  LA: ['laeb', 'lawb'],
  ME: ['meb'],
  MD: ['mdb'],
  MA: ['mab'],
  MI: ['mieb', 'miwb'],
  MN: ['mnb'],
  MS: ['mssb', 'msnb'],
  MO: ['moeb', 'mowb'],
  MT: ['mtb'],
  NE: ['neb'],
  NV: ['nvb'],
  NH: ['nhb'],
  NJ: ['njb'],
  NM: ['nmb'],
  NY: ['nyeb', 'nysb', 'nynb'],
  NC: ['ncwb', 'nceb', 'ncmb'],
  ND: ['ndb'],
  OH: ['ohnb', 'ohsb'],
  OK: ['okwb', 'oknb'],
  OR: ['orb'],
  PA: ['paeb', 'pawb', 'pamb'],
  RI: ['rib'],
  SC: ['scb'],
  SD: ['sdb'],
  TN: ['tnmb', 'tneb', 'tnwb'],
  TX: ['txnb', 'txsb', 'txwb'],
  UT: ['utb'],
  VT: ['vtb'],
  VA: ['vaeb', 'vawb'],
  WA: ['wawb', 'waeb'],
  WV: ['wvsb', 'wvnb'],
  WI: ['wieb', 'wiwb'],
  WY: ['wyb'],
});

const COURT_NAMES = Object.freeze({
  alnb: 'U.S. Bankruptcy Court, Northern District of Alabama',
  almb: 'U.S. Bankruptcy Court, Middle District of Alabama',
  akb: 'U.S. Bankruptcy Court, District of Alaska',
  azb: 'U.S. Bankruptcy Court, District of Arizona',
  areb: 'U.S. Bankruptcy Court, Eastern District of Arkansas',
  cacb: 'U.S. Bankruptcy Court, Central District of California',
  canb: 'U.S. Bankruptcy Court, Northern District of California',
  caeb: 'U.S. Bankruptcy Court, Eastern District of California',
  casb: 'U.S. Bankruptcy Court, Southern District of California',
  cob: 'U.S. Bankruptcy Court, District of Colorado',
  ctb: 'U.S. Bankruptcy Court, District of Connecticut',
  deb: 'U.S. Bankruptcy Court, District of Delaware',
  dcb: 'U.S. Bankruptcy Court, District of Columbia',
  flsb: 'U.S. Bankruptcy Court, Southern District of Florida',
  flmb: 'U.S. Bankruptcy Court, Middle District of Florida',
  flnb: 'U.S. Bankruptcy Court, Northern District of Florida',
  ganb: 'U.S. Bankruptcy Court, Northern District of Georgia',
  gamb: 'U.S. Bankruptcy Court, Middle District of Georgia',
  hib: 'U.S. Bankruptcy Court, District of Hawaii',
  idb: 'U.S. Bankruptcy Court, District of Idaho',
  ilnb: 'U.S. Bankruptcy Court, Northern District of Illinois',
  ilcb: 'U.S. Bankruptcy Court, Central District of Illinois',
  insb: 'U.S. Bankruptcy Court, Southern District of Indiana',
  innb: 'U.S. Bankruptcy Court, Northern District of Indiana',
  iasb: 'U.S. Bankruptcy Court, Southern District of Iowa',
  ianb: 'U.S. Bankruptcy Court, Northern District of Iowa',
  ksb: 'U.S. Bankruptcy Court, District of Kansas',
  kywb: 'U.S. Bankruptcy Court, Western District of Kentucky',
  kyeb: 'U.S. Bankruptcy Court, Eastern District of Kentucky',
  laeb: 'U.S. Bankruptcy Court, Eastern District of Louisiana',
  lawb: 'U.S. Bankruptcy Court, Western District of Louisiana',
  meb: 'U.S. Bankruptcy Court, District of Maine',
  mdb: 'U.S. Bankruptcy Court, District of Maryland',
  mab: 'U.S. Bankruptcy Court, District of Massachusetts',
  mieb: 'U.S. Bankruptcy Court, Eastern District of Michigan',
  miwb: 'U.S. Bankruptcy Court, Western District of Michigan',
  mnb: 'U.S. Bankruptcy Court, District of Minnesota',
  mssb: 'U.S. Bankruptcy Court, Southern District of Mississippi',
  msnb: 'U.S. Bankruptcy Court, Northern District of Mississippi',
  moeb: 'U.S. Bankruptcy Court, Eastern District of Missouri',
  mowb: 'U.S. Bankruptcy Court, Western District of Missouri',
  mtb: 'U.S. Bankruptcy Court, District of Montana',
  neb: 'U.S. Bankruptcy Court, District of Nebraska',
  nvb: 'U.S. Bankruptcy Court, District of Nevada',
  nhb: 'U.S. Bankruptcy Court, District of New Hampshire',
  njb: 'U.S. Bankruptcy Court, District of New Jersey',
  nmb: 'U.S. Bankruptcy Court, District of New Mexico',
  nyeb: 'U.S. Bankruptcy Court, Eastern District of New York',
  nysb: 'U.S. Bankruptcy Court, Southern District of New York',
  nynb: 'U.S. Bankruptcy Court, Northern District of New York',
  ncwb: 'U.S. Bankruptcy Court, Western District of North Carolina',
  nceb: 'U.S. Bankruptcy Court, Eastern District of North Carolina',
  ncmb: 'U.S. Bankruptcy Court, Middle District of North Carolina',
  ndb: 'U.S. Bankruptcy Court, District of North Dakota',
  ohnb: 'U.S. Bankruptcy Court, Northern District of Ohio',
  ohsb: 'U.S. Bankruptcy Court, Southern District of Ohio',
  okwb: 'U.S. Bankruptcy Court, Western District of Oklahoma',
  oknb: 'U.S. Bankruptcy Court, Northern District of Oklahoma',
  orb: 'U.S. Bankruptcy Court, District of Oregon',
  paeb: 'U.S. Bankruptcy Court, Eastern District of Pennsylvania',
  pawb: 'U.S. Bankruptcy Court, Western District of Pennsylvania',
  pamb: 'U.S. Bankruptcy Court, Middle District of Pennsylvania',
  rib: 'U.S. Bankruptcy Court, District of Rhode Island',
  scb: 'U.S. Bankruptcy Court, District of South Carolina',
  sdb: 'U.S. Bankruptcy Court, District of South Dakota',
  tnmb: 'U.S. Bankruptcy Court, Middle District of Tennessee',
  tneb: 'U.S. Bankruptcy Court, Eastern District of Tennessee',
  tnwb: 'U.S. Bankruptcy Court, Western District of Tennessee',
  txnb: 'U.S. Bankruptcy Court, Northern District of Texas',
  txsb: 'U.S. Bankruptcy Court, Southern District of Texas',
  txwb: 'U.S. Bankruptcy Court, Western District of Texas',
  utb: 'U.S. Bankruptcy Court, District of Utah',
  vtb: 'U.S. Bankruptcy Court, District of Vermont',
  vaeb: 'U.S. Bankruptcy Court, Eastern District of Virginia',
  vawb: 'U.S. Bankruptcy Court, Western District of Virginia',
  wawb: 'U.S. Bankruptcy Court, Western District of Washington',
  waeb: 'U.S. Bankruptcy Court, Eastern District of Washington',
  wvsb: 'U.S. Bankruptcy Court, Southern District of West Virginia',
  wvnb: 'U.S. Bankruptcy Court, Northern District of West Virginia',
  wieb: 'U.S. Bankruptcy Court, Eastern District of Wisconsin',
  wiwb: 'U.S. Bankruptcy Court, Western District of Wisconsin',
  wyb: 'U.S. Bankruptcy Court, District of Wyoming',
});

const FEED_CACHE = new Map();
const MAX_FEED_CACHE = 100;
const FEED_TTL_MS = 15 * 60 * 1000;

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? decodeXmlEntities(match[1]) : '';
}

function parseEcfRssItems(xml, courtId) {
  if (typeof xml !== 'string' || !xml.includes('<item')) return [];
  const items = [];
  const matches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const m of matches) {
    const block = m[1];
    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const description = extractTag(block, 'description');
    const pubDate = extractTag(block, 'pubDate');
    if (!title) continue;
    const caseMatch = title.match(/^(\d{2}-\d{4,6})\s+(.+)$/);
    const caseNumber = caseMatch ? caseMatch[1] : null;
    const partyTitle = caseMatch ? caseMatch[2].trim() : title;
    const chapterMatch = description.match(/Chapter:\s*(\d{1,2})/i);
    const chapter = chapterMatch ? chapterMatch[1] : null;
    const safeUrl = /^https:\/\/ecf\.[a-z0-9]+\.uscourts\.gov\//i.test(link) ? link : null;
    const parsedDate = pubDate && Number.isFinite(Date.parse(pubDate))
      ? new Date(pubDate).toISOString().slice(0, 10)
      : null;
    items.push({
      courtId,
      courtName: COURT_NAMES[courtId] || `U.S. Bankruptcy Court (${courtId.toUpperCase()})`,
      caseNumber,
      partyTitle,
      chapter,
      dateFiled: parsedDate,
      sourceUrl: safeUrl,
    });
  }
  return items;
}

function tokenizeName(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

async function fetchDistrictFeed(courtId, { fetchImpl = globalThis.fetch, timeoutMs = 7000, now = Date.now } = {}) {
  const ts = now();
  const cached = FEED_CACHE.get(courtId);
  if (cached && cached.expiresAt > ts) {
    return cached.items;
  }
  const url = `https://ecf.${courtId}.uscourts.gov/cgi-bin/rss_outside.pl`;
  const res = await fetchImpl(url, {
    headers: {
      'User-Agent': 'property-crawl-docket/1.0',
      Accept: 'application/rss+xml, application/xml, text/xml',
    },
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!res.ok) return [];
  const xml = await res.text();
  const items = parseEcfRssItems(xml, courtId);
  if (FEED_CACHE.size >= MAX_FEED_CACHE) {
    const firstKey = FEED_CACHE.keys().next().value;
    if (firstKey !== undefined) FEED_CACHE.delete(firstKey);
  }
  FEED_CACHE.set(courtId, { items, expiresAt: ts + FEED_TTL_MS });
  return items;
}

async function lookupUsCourtsBankruptcyDockets({
  state,
  caseNumber = null,
  defendant = null,
  address = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 7000,
  now = Date.now,
} = {}) {
  const st = String(state || '').trim().toUpperCase();
  const courts = STATE_ECF_COURTS[st] || [];
  if (courts.length === 0 || typeof fetchImpl !== 'function') {
    return { checkedCourts: [], candidates: [] };
  }
  const targetCase = caseNumber ? String(caseNumber).trim().toLowerCase() : '';
  const defTokens = tokenizeName(defendant);
  const addrTokens = tokenizeName(address).slice(0, 3);
  const observedAt = new Date(now()).toISOString();
  const candidates = [];
  const seenKeys = new Set();

  for (const courtId of courts) {
    let items = [];
    try {
      items = await fetchDistrictFeed(courtId, { fetchImpl, timeoutMs, now });
    } catch (_) {
      items = [];
    }
    for (const item of items) {
      const itemCase = (item.caseNumber || '').toLowerCase();
      const titleLower = item.partyTitle.toLowerCase();
      const caseMatch = Boolean(targetCase && itemCase && (itemCase === targetCase || targetCase.includes(itemCase)));
      const defMatch = defTokens.length >= 2 && defTokens.every((t) => titleLower.includes(t));
      const addrMatch = addrTokens.length >= 2 && addrTokens.every((t) => titleLower.includes(t));
      if (!caseMatch && !defMatch && !addrMatch) continue;

      const dedupeKey = `${courtId}:${item.caseNumber || item.sourceUrl || item.dateFiled}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      candidates.push({
        caseNumber: item.caseNumber,
        courtId: item.courtId,
        courtName: item.courtName,
        dateFiled: item.dateFiled,
        chapter: item.chapter,
        isBankruptcy: true,
        isActive: true,
        sourceUrl: item.sourceUrl,
        observedAt,
        provenance: {
          sourceFacts: {
            caseNumber: item.caseNumber,
            courtId: item.courtId,
            courtName: item.courtName,
          },
        },
      });
      if (candidates.length >= 10) break;
    }
    if (candidates.length >= 10) break;
  }

  return { checkedCourts: courts, candidates };
}

module.exports = {
  STATE_ECF_COURTS,
  COURT_NAMES,
  parseEcfRssItems,
  lookupUsCourtsBankruptcyDockets,
};
