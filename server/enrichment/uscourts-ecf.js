'use strict';

const STATE_ECF_COURTS = Object.freeze({
  NJ: ['njb'],
  OH: ['ohnb', 'ohsb'],
  MI: ['mieb'],
  NC: ['ncwb'],
  FL: ['flsb', 'flmb'],
  CA: ['cacb'],
  PA: ['paeb'],
  IL: ['ilnb'],
  GA: ['ganb'],
  NY: ['nyeb', 'nysb'],
  AZ: ['azb'],
  CO: ['cob'],
  MD: ['mdb'],
  VA: ['vaeb'],
  WA: ['wawb'],
});

const COURT_NAMES = Object.freeze({
  njb: 'U.S. Bankruptcy Court, District of New Jersey',
  ohnb: 'U.S. Bankruptcy Court, Northern District of Ohio',
  ohsb: 'U.S. Bankruptcy Court, Southern District of Ohio',
  mieb: 'U.S. Bankruptcy Court, Eastern District of Michigan',
  ncwb: 'U.S. Bankruptcy Court, Western District of North Carolina',
  flsb: 'U.S. Bankruptcy Court, Southern District of Florida',
  flmb: 'U.S. Bankruptcy Court, Middle District of Florida',
  cacb: 'U.S. Bankruptcy Court, Central District of California',
  paeb: 'U.S. Bankruptcy Court, Eastern District of Pennsylvania',
  ilnb: 'U.S. Bankruptcy Court, Northern District of Illinois',
  ganb: 'U.S. Bankruptcy Court, Northern District of Georgia',
  nyeb: 'U.S. Bankruptcy Court, Eastern District of New York',
  nysb: 'U.S. Bankruptcy Court, Southern District of New York',
  azb: 'U.S. Bankruptcy Court, District of Arizona',
  cob: 'U.S. Bankruptcy Court, District of Colorado',
  mdb: 'U.S. Bankruptcy Court, District of Maryland',
  vaeb: 'U.S. Bankruptcy Court, Eastern District of Virginia',
  wawb: 'U.S. Bankruptcy Court, Western District of Washington',
});

const FEED_CACHE = new Map();
const MAX_FEED_CACHE = 24;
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
  parseEcfRssItems,
  lookupUsCourtsBankruptcyDockets,
};
