'use strict';

// test/routes/scrapers-auth.test.js
//
// Direct unit coverage for the two pure auth helpers exported by
// server/routes/scrapers.js. They back the `requireWorkspaceIdentity` gate
// that fronts every workspace route, so silent behavior drift here
// (different header casing, different Bearer regex, token comparison that
// short-circuits on length) would silently let unauthorized callers
// through. Pin the contract.

const assert = require('node:assert/strict');
const test = require('node:test');

const scrapersRoute = require('../../server/routes/scrapers');
const { presentedRunToken, tokensMatch } = scrapersRoute;

// --- presentedRunToken ------------------------------------------------

test('presentedRunToken: reads from x-scraper-token header', () => {
  assert.equal(presentedRunToken({ headers: { 'x-scraper-token': 'abc123' } }), 'abc123');
});

test('presentedRunToken: returns trimmed value (whitespace stripped)', () => {
  assert.equal(presentedRunToken({ headers: { 'x-scraper-token': '   token   ' } }), 'token');
});

test('presentedRunToken: returns empty string when x-scraper-token is missing', () => {
  assert.equal(presentedRunToken({ headers: {} }), '');
});

test('presentedRunToken: returns empty string when x-scraper-token is whitespace-only', () => {
  assert.equal(presentedRunToken({ headers: { 'x-scraper-token': '   ' } }), '');
});

test('presentedRunToken: reads Bearer token from authorization header', () => {
  assert.equal(presentedRunToken({ headers: { authorization: 'Bearer secret-token-xyz' } }), 'secret-token-xyz');
});

test('presentedRunToken: Bearer regex is case-insensitive', () => {
  assert.equal(presentedRunToken({ headers: { authorization: 'bearer mixed-case' } }), 'mixed-case');
  assert.equal(presentedRunToken({ headers: { authorization: 'BEARER UPPER' } }), 'UPPER');
});

test('presentedRunToken: ignores non-Bearer authorization headers', () => {
  assert.equal(presentedRunToken({ headers: { authorization: 'Basic dXNlcjpwYXNz' } }), '');
  assert.equal(presentedRunToken({ headers: { authorization: 'token-without-scheme' } }), '');
});

test('presentedRunToken: x-scraper-token takes precedence over authorization', () => {
  assert.equal(
    presentedRunToken({ headers: { 'x-scraper-token': 'primary', authorization: 'Bearer secondary' } }),
    'primary'
  );
});

test('presentedRunToken: handles lowercase header key', () => {
  // Headers may come in as lowercase depending on the server; the helper
  // already case-insensitive-looks up the value via headerValue().
  assert.equal(presentedRunToken({ headers: { 'x-scraper-token': 'lowercase-key' } }), 'lowercase-key');
});

test('presentedRunToken: returns the first value when header is an array', () => {
  assert.equal(presentedRunToken({ headers: { 'x-scraper-token': ['first', 'second'] } }), 'first');
});

// --- tokensMatch ------------------------------------------------------

test('tokensMatch: returns false when either side is empty', () => {
  assert.equal(tokensMatch('', 'expected'), false);
  assert.equal(tokensMatch('presented', ''), false);
  assert.equal(tokensMatch('', ''), false);
  assert.equal(tokensMatch(null, 'expected'), false);
  assert.equal(tokensMatch('presented', undefined), false);
});

test('tokensMatch: returns true for identical tokens', () => {
  assert.equal(tokensMatch('abc123', 'abc123'), true);
});

test('tokensMatch: returns false for different tokens of the same length', () => {
  assert.equal(tokensMatch('abc123', 'abc124'), false);
  assert.equal(tokensMatch('a-token', 'b-token'), false);
});

test('tokensMatch: returns false for tokens of different lengths (hash, not raw, compare)', () => {
  // The helper SHA-256s both sides before comparing, so length differences
  // cannot early-return — both hashes are fixed-length and the comparison
  // runs end-to-end. A short token vs a long token must always fail.
  assert.equal(tokensMatch('short', 'a-much-longer-credential'), false);
});

test('tokensMatch: treats numeric-coerced strings consistently with the underlying hash', () => {
  // String coercion protects against numeric token types from headers.
  assert.equal(tokensMatch(12345, '12345'), true);
  assert.equal(tokensMatch(12345, 12345), true);
});

test('POST /api/scrapers/run action=ai-prewarm respects auth, limit, ai_cache, and budget', async () => {
  const crypto = require('node:crypto');
  const { createScrapersHandler } = scrapersRoute;
  const { buildEvidenceSummary } = require('../../server/routes/enrich');

  const listings = [
    { id: 'L-1', address: '1 First St', openingBid: 40000, source: 'sheriff', status: 'scheduled' },
    { id: 'L-2', address: '2 Second St', openingBid: 60000, source: 'sheriff', status: 'scheduled' },
    { id: 'L-3', address: '3 Third St', openingBid: 80000, source: 'sheriff', status: 'scheduled' },
    { id: 'L-4', address: '4 Fourth St', openingBid: 90000, source: 'sheriff', status: 'sold' },
  ];

  // Pre-seed ai_cache for L-1 using the exact free Gateway prompt hash
  const cacheMap = new Map();
  const promptL1 = [
    'Write a concise operator briefing summarizing ONLY the observed facts and explicitly stating all verification-required gaps below.',
    'Zero-Fabrication Rule: Never invent ARV, repair cost, title status, lien clearance, occupancy, or bidding advice not present in the evidence summary.',
    '',
    buildEvidenceSummary(listings[0]),
  ].join('\n');
  const hashL1 = crypto
    .createHash('sha256')
    .update(`nvidia/nemotron-3.5-lightning-free:${promptL1.trim()}`)
    .digest('hex');
  cacheMap.set(hashL1, {
    contentHash: hashL1,
    model: 'nvidia/nemotron-3.5-lightning-free',
    responseText: 'Pre-cached briefing for 1 First St at $40,000.',
  });

  const mockDb = {
    async getListings() {
      return { total: listings.length, listings };
    },
    async getAiCache(hash) {
      return cacheMap.get(hash) || null;
    },
    async setAiCache(record) {
      cacheMap.set(record.contentHash, record);
    },
  };

  let fetchCalls = 0;
  let seenOidc = null;
  const handler = createScrapersHandler({
    env: { SCRAPER_ADMIN_TOKEN: 'prewarm-secret' },
    database: mockDb,
    fetchFn: async (_url, init) => {
      fetchCalls += 1;
      seenOidc = init.headers.Authorization;
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: { content: 'Observed opening bid is $60,000; title and condition remain unverified.' },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        }),
      };
    },
  });

  // Unauthenticated request fails closed (401)
  let unauthStatus = null;
  await handler(
    { method: 'POST', url: '/api/scrapers/run', headers: {}, body: { action: 'ai-prewarm', limit: 1 } },
    { status(c) { unauthStatus = c; return this; }, json() {} }
  );
  assert.equal(unauthStatus, 401);

  // Limit=1 warms 1 uncached active listing (L-2), skips cached (L-1), ignores sold (L-4), stops before L-3
  let okStatus = 200;
  let payload = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: {
        authorization: 'Bearer prewarm-secret',
        'x-vercel-oidc-token': 'prewarm-oidc-tok',
      },
      body: { action: 'ai-prewarm', limit: 1 },
    },
    { status(c) { okStatus = c; return this; }, json(p) { payload = p; } }
  );
  assert.equal(okStatus, 200);
  assert.equal(seenOidc, 'Bearer prewarm-oidc-tok');
  assert.equal(fetchCalls, 1);
  assert.deepEqual(payload, {
    ok: true,
    action: 'ai-prewarm',
    attempted: 1,
    warmed: 1,
    skippedCached: 1,
    rejectedUngrounded: 0,
    failed: 0,
    totalCostUsd: 0,
    modelsUsed: ['nvidia/nemotron-3.5-lightning-free'],
    stoppedEarly: false,
    stopReason: null,
    freeOnly: false,
    elapsedMs: payload.elapsedMs,
  });
  assert.equal(typeof payload.elapsedMs, 'number');
  assert.equal(cacheMap.size, 2);

  // freeOnly=true forces AI_GATEWAY_FREE_ONLY='1' and maxDurationMs time budget prevents 504 timeouts
  let freeOnlyPayload = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer prewarm-secret' },
      body: { action: 'ai-prewarm', limit: 2, freeOnly: true, maxDurationMs: 5000 },
    },
    { status() { return this; }, json(p) { freeOnlyPayload = p; } }
  );
  assert.equal(freeOnlyPayload.ok, true);
  assert.equal(freeOnlyPayload.freeOnly, true);

  // action=run-source requires source/sourceId and routes only that source
  let missingSourceStatus = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer prewarm-secret' },
      body: { action: 'run-source' },
    },
    { status(c) { missingSourceStatus = c; return this; }, json() {} }
  );
  assert.equal(missingSourceStatus, 400);

  let capturedRunOptions = null;
  const runSourceHandler = createScrapersHandler({
    env: { SCRAPER_ADMIN_TOKEN: 'prewarm-secret' },
    scheduler: {
      async runAll(opts) {
        capturedRunOptions = opts;
        return { totalIngested: 0, totalRejected: 0, sourceResults: [] };
      },
    },
  });
  let rsStatus = 200;
  await runSourceHandler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer prewarm-secret' },
      body: { action: 'run-source', source: 'treasury' },
    },
    { status(c) { rsStatus = c; return this; }, json() {} }
  );
  assert.equal(rsStatus, 200);
  assert.deepEqual(capturedRunOptions.sourceIds, ['treasury']);
});

test('action=ingest-batch validates auth, serving source, and normalizes bulk listings', async () => {
  const { createScrapersHandler } = scrapersRoute;
  let bulkInserted = null;
  const handler = createScrapersHandler({
    env: { SCRAPER_ADMIN_TOKEN: 'batch-secret' },
    database: {
      async createListingsBulk(items) {
        bulkInserted = items;
        return { inserted: items.length };
      },
      async recordSourceObservationRun() {},
    },
  });

  let unauthStatus = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: {},
      body: { action: 'ingest-batch', source: 'detroit-dlba', listings: [] },
    },
    { status(c) { unauthStatus = c; return this; }, json() {} }
  );
  assert.equal(unauthStatus, 401);

  let badSourceStatus = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer batch-secret' },
      body: { action: 'ingest-batch', source: 'fannie', listings: [{ address: '123 Main St', state: 'MI' }] },
    },
    { status(c) { badSourceStatus = c; return this; }, json() {} }
  );
  assert.equal(badSourceStatus, 400);

  let okStatus = 200;
  let okJson = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer batch-secret' },
      body: {
        action: 'ingest-batch',
        source: 'detroit-dlba',
        listings: [
          {
            id: 'detroit-dlba-01001234',
            address: '1234 Main St',
            city: 'Detroit',
            county: 'Wayne',
            state: 'MI',
            propType: 'Single Family',
            distressType: 'reo',
            status: 'active',
            sourceUrl: 'https://buildingdetroit.org/properties/01001234',
            raw: 'Detroit Land Bank Authority — Own It Now at 1234 Main St, Detroit, MI.',
            provenance: { origin: 'live', observed: true, publisher: 'Detroit Land Bank Authority', recordId: '01001234' },
          },
        ],
      },
    },
    { status(c) { okStatus = c; return this; }, json(p) { okJson = p; } }
  );
  assert.equal(okStatus, 200);
  assert.equal(okJson?.status, 'completed');
  assert.equal(okJson?.action, 'ingest-batch');
  assert.equal(okJson?.source, 'detroit-dlba');
  assert.equal(okJson?.accepted, 1);
  assert.equal(okJson?.rejected, 0);
  assert.equal(Array.isArray(bulkInserted), true);
  assert.equal(bulkInserted.length, 1);
  assert.equal(bulkInserted[0].source, 'detroit-dlba');
});

test('action=ingest-batch rejects INCONCLUSIVE_BLOCKED, non-array, >500 batch, and invalid records via validateListingForIngestion', async () => {
  const { createScrapersHandler } = scrapersRoute;
  const handler = createScrapersHandler({
    env: { SCRAPER_ADMIN_TOKEN: 'batch-secret' },
    database: { async createListingsBulk(items) { return { inserted: items.length }; } },
  });

  let blockedStatus = null;
  await handler(
    { method: 'POST', url: '/api/scrapers/run', headers: { authorization: 'Bearer batch-secret' }, body: { action: 'ingest-batch', source: 'bid4assets', listings: [] } },
    { status(c) { blockedStatus = c; return this; }, json() {} }
  );
  assert.equal(blockedStatus, 400);

  let nonArrayStatus = null;
  await handler(
    { method: 'POST', url: '/api/scrapers/run', headers: { authorization: 'Bearer batch-secret' }, body: { action: 'ingest-batch', source: 'detroit-dlba', listings: 'bad' } },
    { status(c) { nonArrayStatus = c; return this; }, json() {} }
  );
  assert.equal(nonArrayStatus, 400);

  let overLimitStatus = null;
  await handler(
    { method: 'POST', url: '/api/scrapers/run', headers: { authorization: 'Bearer batch-secret' }, body: { action: 'ingest-batch', source: 'detroit-dlba', listings: new Array(501).fill({}) } },
    { status(c) { overLimitStatus = c; return this; }, json() {} }
  );
  assert.equal(overLimitStatus, 413);

  let rejectJson = null;
  await handler(
    {
      method: 'POST',
      url: '/api/scrapers/run',
      headers: { authorization: 'Bearer batch-secret' },
      body: {
        action: 'ingest-batch',
        source: 'detroit-dlba',
        listings: [{ id: 'detroit-dlba-bad', address: '1234 Main St', state: 'MI', sourceUrl: 'https://buildingdetroit.org/properties/bad' }],
      },
    },
    { status() { return this; }, json(p) { rejectJson = p; } }
  );
  assert.equal(rejectJson?.accepted, 0);
  assert.equal(rejectJson?.rejected, 1);
});

test('action=backup-pg exports Postgres tables, gzips, computes SHA-256, and uploads snapshot + manifest to R2', async () => {
  const { createScrapersHandler } = scrapersRoute;
  const r2Puts = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'PUT') {
      r2Puts.push({ url: String(url), method: init.method, bodyLen: init.body?.length || 0 });
    }
    return new Response('', { status: 200 });
  };
  try {
    const handler = createScrapersHandler({
      env: {
        SCRAPER_ADMIN_TOKEN: 'backup-secret',
        R2_BUCKET: 'test-vault',
        R2_ENDPOINT: 'https://r2.example.com',
        R2_ACCESS_KEY_ID: 'key-id',
        R2_SECRET_ACCESS_KEY: 'secret-key',
      },
      database: {
        isPg: true,
        pool: {
          async query(sql) {
            if (/INSERT INTO durable_kv_cache/i.test(sql)) return { rows: [] };
            if (/FROM listings/i.test(sql)) return { rows: [{ id: 'l-1', state: 'NJ' }] };
            return { rows: [] };
          },
        },
      },
    });
    let status = 200;
    let payload = null;
    await handler(
      {
        method: 'POST',
        url: '/api/scrapers/run',
        headers: { authorization: 'Bearer backup-secret' },
        body: { action: 'backup-pg' },
      },
      { status(c) { status = c; return this; }, json(p) { payload = p; } }
    );
    assert.equal(status, 200);
    assert.equal(payload?.status, 'completed');
    assert.equal(payload?.action, 'backup-pg');
    assert.equal(payload?.totalRows, 1);
    assert.match(payload?.sha256 || '', /^[a-f0-9]{64}$/);
    assert.equal(r2Puts.length, 2);
    assert.match(r2Puts[0].url, /\/snapshot\.json\.gz$/);
    assert.match(r2Puts[1].url, /\/manifest\.json$/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('pruneOldR2Backups deletes objects older than retentionDays and keeps recent backups', async () => {
  const { pruneOldR2Backups } = require('../../server/db/r2-backup');
  const deletedUrls = [];
  const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>
    <Contents><Key>backups/postgres/automated/2026-10-01/snapshot.json.gz</Key></Contents>
    <Contents><Key>backups/postgres/automated/2026-10-01/manifest.json</Key></Contents>
    <Contents><Key>backups/postgres/automated/2026-12-01/snapshot.json.gz</Key></Contents>
  </ListBucketResult>`;
  const res = await pruneOldR2Backups({
    env: {
      R2_BUCKET: 'test-vault',
      R2_ENDPOINT: 'https://r2.example.com',
      R2_ACCESS_KEY_ID: 'key-id',
      R2_SECRET_ACCESS_KEY: 'secret-key',
    },
    now: () => new Date('2026-12-04T00:00:00.000Z'),
    retentionDays: 30,
    fetchImpl: async (url, init = {}) => {
      if (init.method === 'DELETE') {
        deletedUrls.push(String(url));
        return new Response(null, { status: 204 });
      }
      return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
    },
  });
  assert.equal(res.deletedCount, 2);
  assert.deepEqual(res.deletedKeys, [
    'backups/postgres/automated/2026-10-01/snapshot.json.gz',
    'backups/postgres/automated/2026-10-01/manifest.json',
  ]);
  assert.equal(deletedUrls.length, 2);
});

test('fetchAndVerifyR2Backup verifies SHA-256 and rejects tampered gzip payloads', async () => {
  const crypto = require('node:crypto');
  const zlib = require('node:zlib');
  const { fetchAndVerifyR2Backup } = require('../../server/db/r2-backup');
  const snapshotObj = { schema: 'property-crawl.pg-backup/v1', totalRows: 1, tables: { listings: [{ id: '1' }] } };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(snapshotObj), 'utf8'));
  const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
  const manifestBuf = Buffer.from(JSON.stringify({ sha256, totalRows: 1 }), 'utf8');
  const env = {
    R2_BUCKET: 'test-vault',
    R2_ENDPOINT: 'https://r2.example.com',
    R2_ACCESS_KEY_ID: 'key-id',
    R2_SECRET_ACCESS_KEY: 'secret-key',
  };

  const ok = await fetchAndVerifyR2Backup({
    dateStr: '2026-12-04',
    env,
    fetchImpl: async (url) => {
      if (String(url).endsWith('manifest.json')) return new Response(manifestBuf, { status: 200 });
      return new Response(gz, { status: 200 });
    },
  });
  assert.equal(ok.sha256Verified, true);
  assert.equal(ok.snapshot.totalRows, 1);

  const tampered = Buffer.from(gz);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(
    () => fetchAndVerifyR2Backup({
      dateStr: '2026-12-04',
      env,
      fetchImpl: async (url) => {
        if (String(url).endsWith('manifest.json')) return new Response(manifestBuf, { status: 200 });
        return new Response(tampered, { status: 200 });
      },
    }),
    /SHA-256 mismatch/
  );
});
