'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const MemoryRateLimiter = require('../server/security/rate_limiter');
const {
  configureServerlessEnv,
  applyForwardedClientIp,
  createServerlessDispatcher,
} = require('../server/vercel-handler');

function mockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    setHeader(name, value) { headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; },
  };
}

function runLimiter(limiterMiddleware, req) {
  let allowed = false;
  const res = mockRes();
  limiterMiddleware(req, res, () => { allowed = true; });
  return { allowed, statusCode: res.statusCode, headers: res.headers, body: res.body };
}

test('configureServerlessEnv applies /tmp cache defaults and disables background scrapers on Vercel', () => {
  const env = { VERCEL: '1' };
  const configured = configureServerlessEnv(env);
  assert.equal(configured, true);
  assert.equal(env.SCRAPER_BACKGROUND_ENABLED, '0');
  assert.equal(env.DISCOVERY_STORAGE_PATH, os.tmpdir());
  assert.equal(env.DISCOVERY_MIN_FREE_BYTES, String(64 * 1024 * 1024));
  assert.equal(env.PROPERTY_IMAGE_CENSUS_GEOCODER_FALLBACK, '1');
  assert.equal(env.PROPERTY_IMAGE_GOOGLE_PANORAMAX_FALLBACK, '1');
  assert.equal(env.PROPERTY_IMAGE_GOOGLE_MAPILLARY_FALLBACK, '1');
  assert.equal(
    env.PROPERTY_LIVE_CACHE_PATH,
    path.join(os.tmpdir(), 'property-crawl-cache', 'live-listings.json'),
  );
  assert.equal(
    env.PROPERTY_ACCOUNTS_PATH,
    path.join(os.tmpdir(), 'property-crawl-cache', 'accounts.json'),
  );
  assert.equal(env.PROPERTY_EVIDENCE_DIR, path.join(os.tmpdir(), 'property-crawl-cache', 'discovery-snapshots'));
  assert.equal(env.PROPERTY_SOURCE_INTAKE_PATH, path.join(os.tmpdir(), 'property-crawl-cache', 'source-intake.json'));
  assert.equal(env.SCRAPER_TELEMETRY_PATH, path.join(os.tmpdir(), 'property-crawl-cache', 'scraper-telemetry.json'));
  assert.equal(env.SERVICELINK_CHECKPOINT_PATH, path.join(os.tmpdir(), 'property-crawl-cache', 'servicelink-checkpoint.json'));
  assert.equal(env.SCRAPER_TIMEOUT_MS, '20000');
});

test('configureServerlessEnv preserves explicit operator overrides on Vercel and ignores non-serverless environments', () => {
  assert.equal(configureServerlessEnv({}), false);

  const customDir = path.join(os.tmpdir(), 'custom-discovery');
  const env = {
    VERCEL: '1',
    SCRAPER_BACKGROUND_ENABLED: '1',
    DISCOVERY_STORAGE_PATH: customDir,
    DISCOVERY_MIN_FREE_BYTES: '1024',
    PROPERTY_IMAGE_CENSUS_GEOCODER_FALLBACK: '0',
    PROPERTY_IMAGE_GOOGLE_PANORAMAX_FALLBACK: '0',
    PROPERTY_IMAGE_GOOGLE_MAPILLARY_FALLBACK: '0',
    PROPERTY_EVIDENCE_DIR: path.join(customDir, 'evidence'),
    SCRAPER_TIMEOUT_MS: '90000',
  };
  assert.equal(configureServerlessEnv(env), true);
  assert.equal(env.SCRAPER_BACKGROUND_ENABLED, '1');
  assert.equal(env.DISCOVERY_STORAGE_PATH, customDir);
  assert.equal(env.DISCOVERY_MIN_FREE_BYTES, '1024');
  assert.equal(env.PROPERTY_IMAGE_CENSUS_GEOCODER_FALLBACK, '0');
  assert.equal(env.PROPERTY_IMAGE_GOOGLE_PANORAMAX_FALLBACK, '0');
  assert.equal(env.PROPERTY_IMAGE_GOOGLE_MAPILLARY_FALLBACK, '0');
  assert.equal(env.PROPERTY_EVIDENCE_DIR, path.join(customDir, 'evidence'));
  assert.equal(env.SCRAPER_TIMEOUT_MS, '90000');
});

test('createServerlessDispatcher caches verified DB check and retries after transient failures', async () => {
  let verifyCalls = 0;
  let shouldSucceed = false;
  const dispatched = [];
  const fakeDb = {
    postgresReachable: false,
    isPg: false,
    async verifyConnection() {
      verifyCalls += 1;
      if (!shouldSucceed) return false;
      this.postgresReachable = true;
      this.isPg = true;
      return true;
    },
  };
  const fakeServer = {
    listeners() {
      return [
        (req, res) => {
          dispatched.push({ url: req.url, isPg: fakeDb.isPg });
          res.end('ok');
        },
      ];
    },
  };

  const handler = createServerlessDispatcher({ server: fakeServer, db: fakeDb });
  await handler({ url: '/api/health' }, { end() {} });
  assert.equal(verifyCalls, 1);
  assert.equal(dispatched[0].isPg, false);

  shouldSucceed = true;
  await handler({ url: '/api/health' }, { end() {} });
  assert.equal(verifyCalls, 2);
  assert.equal(dispatched[1].isPg, true);

  await handler({ url: '/api/listings' }, { end() {} });
  assert.equal(verifyCalls, 2);
});

test('applyForwardedClientIp restores client IP for MemoryRateLimiter and extractClientIp when TRUSTED_PROXY_COUNT=1', async () => {
  const { extractClientIp } = await import('../src/lib/workspace-unlock-limiter.ts');
  const limiter = new MemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, trustedProxyCount: 1 }).middleware();
  const env = { TRUSTED_PROXY_COUNT: '1' };

  const reqClientA1 = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '198.51.100.10' },
  };
  const reqClientA2 = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '198.51.100.10' },
  };
  const reqClientB = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '198.51.100.11' },
  };

  assert.equal(applyForwardedClientIp(reqClientA1, env), true);
  assert.equal(applyForwardedClientIp(reqClientA2, env), true);
  assert.equal(applyForwardedClientIp(reqClientB, env), true);

  assert.equal(reqClientA1.headers['x-forwarded-for'].startsWith('198.51.100.10'), true);
  assert.equal(extractClientIp(reqClientA1, env), '198.51.100.10');
  assert.equal(extractClientIp(reqClientB, env), '198.51.100.11');

  assert.equal(runLimiter(limiter, reqClientA1).allowed, true);
  const blockedA = runLimiter(limiter, reqClientA2);
  assert.equal(blockedA.allowed, false);
  assert.equal(blockedA.statusCode, 429);

  // Distinct x-pp-client-ip behind the exact same proxy IP gets its own rate bucket.
  assert.equal(runLimiter(limiter, reqClientB).allowed, true);
});

test('applyForwardedClientIp preserves trailing proxy hop for TRUSTED_PROXY_COUNT=2 and parses IPv6/comma lists', () => {
  const limiter = new MemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, trustedProxyCount: 2 }).middleware();
  const env = { TRUSTED_PROXY_COUNT: '2' };

  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      'x-forwarded-for': '10.0.0.9, 172.64.0.1',
      'x-pp-client-ip': [' 2001:db8::1, 10.0.0.5 '],
    },
  };
  assert.equal(applyForwardedClientIp(req, env), true);
  assert.equal(req.headers['x-forwarded-for'], '2001:db8::1, 172.64.0.1');

  const reqSameUser = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      'x-forwarded-for': '172.64.0.1',
      'x-pp-client-ip': '2001:db8::1',
    },
  };
  assert.equal(applyForwardedClientIp(reqSameUser, env), true);
  assert.equal(reqSameUser.headers['x-forwarded-for'], '2001:db8::1, 172.64.0.1');

  assert.equal(runLimiter(limiter, req).allowed, true);
  assert.equal(runLimiter(limiter, reqSameUser).statusCode, 429);
});

test('applyForwardedClientIp rejects TRUSTED_PROXY_COUNT=0 and malformed x-pp-client-ip without altering bucketing', () => {
  for (const env of [{ TRUSTED_PROXY_COUNT: '0' }, {}, { TRUSTED_PROXY_COUNT: '-1' }, { TRUSTED_PROXY_COUNT: 'abc' }, { TRUSTED_PROXY_COUNT: '0.5' }]) {
    const req = {
      socket: { remoteAddress: '10.0.0.50' },
      headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '198.51.100.10' },
    };
    assert.equal(applyForwardedClientIp(req, env), false);
    assert.equal(req.headers['x-forwarded-for'], '172.64.0.1');
  }

  const zeroProxyLimiter = new MemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, trustedProxyCount: 0 }).middleware();
  const r1 = { socket: { remoteAddress: '10.0.0.50' }, headers: { 'x-pp-client-ip': '198.51.100.10' } };
  const r2 = { socket: { remoteAddress: '10.0.0.50' }, headers: { 'x-pp-client-ip': '198.51.100.11' } };
  applyForwardedClientIp(r1, { TRUSTED_PROXY_COUNT: '0' });
  applyForwardedClientIp(r2, { TRUSTED_PROXY_COUNT: '0' });
  assert.equal(runLimiter(zeroProxyLimiter, r1).allowed, true);
  assert.equal(runLimiter(zeroProxyLimiter, r2).statusCode, 429);

  const malformedValues = [
    '',
    '   ',
    ', , ',
    'not-an-ip',
    '198.51.100.10; evil=1',
    '198.51.100.10\r\nX-Injected: 1',
    '198.51.100.10\n1.2.3.4',
    '198.51.100.10 1.2.3.4',
    '1'.repeat(65),
  ];
  const proxyLimiter = new MemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, trustedProxyCount: 1 }).middleware();
  const baselineReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '172.64.0.1' },
  };
  assert.equal(runLimiter(proxyLimiter, baselineReq).allowed, true);

  for (const badValue of malformedValues) {
    const badReq = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': badValue },
    };
    assert.equal(applyForwardedClientIp(badReq, { TRUSTED_PROXY_COUNT: '1' }), false);
    assert.equal(badReq.headers['x-forwarded-for'], '172.64.0.1');
    // Still shares the overwritten proxy bucket '172.64.0.1' rather than minting a fresh bucket.
    assert.equal(runLimiter(proxyLimiter, badReq).statusCode, 429);
  }
});

test('createServerlessDispatcher applies forwarded client IP before MemoryRateLimiter runs', async () => {
  const limiter = new MemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, trustedProxyCount: 1 }).middleware();
  const fakeDb = { postgresReachable: true, isPg: true, async verifyConnection() { return true; } };
  const fakeServer = {
    listeners() {
      return [
        (req, res) => limiter(req, res, () => { res.statusCode = 200; res.end('ok'); }),
      ];
    },
  };

  const handler = createServerlessDispatcher({
    server: fakeServer,
    db: fakeDb,
    env: { TRUSTED_PROXY_COUNT: '1' },
  });

  const res1 = mockRes();
  await handler({ url: '/api/listings', socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '203.0.113.20' } }, res1);
  assert.equal(res1.statusCode, 200);

  const res2 = mockRes();
  await handler({ url: '/api/listings', socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '203.0.113.20' } }, res2);
  assert.equal(res2.statusCode, 429);

  const resOther = mockRes();
  await handler({ url: '/api/listings', socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '172.64.0.1', 'x-pp-client-ip': '203.0.113.21' } }, resOther);
  assert.equal(resOther.statusCode, 200);
});

test('proxyPropertyApi sets x-pp-client-ip from x-real-ip or first x-forwarded-for hop and ignores incoming x-pp-client-ip', async () => {
  const { proxyPropertyApi } = await import('../src/lib/property-api.ts');
  const seenHeaders = [];
  const fetchImpl = async (_url, options) => {
    seenHeaders.push(options.headers);
    return Response.json({ ok: true });
  };

  await proxyPropertyApi(
    new Request('https://app.example/api/listings', {
      headers: {
        'x-real-ip': '198.51.100.10',
        'x-forwarded-for': '203.0.113.5, 198.51.100.10',
        'x-pp-client-ip': '1.2.3.4',
      },
    }),
    { apiUrl: 'http://127.0.0.1:3000', fetchImpl },
  );
  assert.equal(seenHeaders[0].get('x-forwarded-for'), '203.0.113.5, 198.51.100.10');
  assert.equal(seenHeaders[0].get('x-pp-client-ip'), '198.51.100.10');

  await proxyPropertyApi(
    new Request('https://app.example/api/listings', {
      headers: {
        'x-forwarded-for': '203.0.113.5, 10.0.0.1',
      },
    }),
    { apiUrl: 'http://127.0.0.1:3000', fetchImpl },
  );
  assert.equal(seenHeaders[1].get('x-forwarded-for'), '203.0.113.5, 10.0.0.1');
  assert.equal(seenHeaders[1].get('x-pp-client-ip'), '203.0.113.5');

  await proxyPropertyApi(
    new Request('https://app.example/api/listings', {
      headers: {
        'x-pp-client-ip': '1.2.3.4',
      },
    }),
    { apiUrl: 'http://127.0.0.1:3000', fetchImpl },
  );
  assert.equal(seenHeaders[2].get('x-forwarded-for'), null);
  assert.equal(seenHeaders[2].get('x-pp-client-ip'), null);
});

test('proxyPropertyApi gives /api/health a 60s revalidate TTL instead of 1800s while keeping /api/listings at 1800s', async () => {
  const { proxyPropertyApi } = await import('../src/lib/property-api.ts');
  const seenOptions = [];
  const fetchImpl = async (_url, options) => {
    seenOptions.push(options);
    return Response.json({ status: 'ok' });
  };

  const healthRes = await proxyPropertyApi(
    new Request('https://app.example/api/health'),
    { apiUrl: 'http://127.0.0.1:3000', fetchImpl },
  );
  assert.deepEqual(seenOptions[0].next, { revalidate: 60 });
  assert.equal(healthRes.headers.get('cache-control'), 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');

  await proxyPropertyApi(
    new Request('https://app.example/api/listings'),
    { apiUrl: 'http://127.0.0.1:3000', fetchImpl },
  );
  assert.deepEqual(seenOptions[1].next, { revalidate: 1800 });
});

test('IngestionScheduler.runAll clears a stale isRunning lock but still skips an active fresh lock', async () => {
  const { IngestionScheduler } = require('../server/scrapers/scheduler');
  const stubDb = { createListing: async () => null };
  const scheduler = new IngestionScheduler({
    database: stubDb,
    telemetry: {
      recordRun() {},
      shouldBypassCircuit: () => false,
      recordBlocked() {},
      recordZero() {},
      getHealthReport: () => ({ systemStatus: 'idle', sources: {} }),
    },
    realScrapers: [{ sourceKey: 'hud', name: 'HUD', async scrapeFeed() { return []; }, getRawPublisherRecord() { return null; } }],
    networkEnabled: false,
    scraperTimeoutMs: 45_000,
  });

  // Active fresh lock must still be skipped
  scheduler.isRunning = true;
  scheduler.cycleStartedAt = new Date(Date.now() - 5_000).toISOString();
  const activeRes = await scheduler.runAll({ sourceIds: ['hud'], allowNetwork: true });
  assert.equal(activeRes.skipped, true);

  // Stale lock older than staleThresholdMs (>= 60_000ms) must recover and run
  scheduler.isRunning = true;
  scheduler.cycleStartedAt = new Date(Date.now() - 120_000).toISOString();
  const staleRes = await scheduler.runAll({ sourceIds: ['hud'], allowNetwork: true });
  assert.equal(staleRes.skipped, false);
  assert.equal(staleRes.sourceResults.length, 1);
  assert.equal(scheduler.isRunning, false);
});

test('configureServerlessEnv populates all /tmp cache overrides and _wireStoresAfterVerify fires on DB verify', async () => {
  const { configureServerlessEnv, createServerlessDispatcher } = require('../server/vercel-handler');
  const testEnv = { VERCEL: '1' };
  const resolved = configureServerlessEnv(testEnv);
  assert.ok(resolved);
  for (const key of [
    'PROPERTY_VAULT_DIR',
    'PROPERTY_COLLECTION_JOBS_PATH',
    'ONBOARDING_CACHE_ROOT',
    'ONBOARDING_CRAWL_CACHE_ROOT',
    'PROPERTY_EXPORT_DIR',
    'PROPERTY_MAIL_OUTBOX_DIR',
    'PROPERTY_SELECTOR_CACHE_DIR',
    'PROPERTY_ASSESSOR_CACHE_PATH',
    'PROPERTY_HAZARD_CACHE_DIR',
    'PROPERTY_GEOCODER_CACHE_PATH',
    'PROPERTY_EVIDENCE_LEDGER_PATH',
    'PROPERTY_COLLECTOR_SNAPSHOT_DIR',
    'PROPERTY_TRIGGER_WEIGHTS_PATH',
  ]) {
    assert.ok(testEnv[key], `Expected ${key} to be populated under VERCEL=1`);
    assert.ok(testEnv[key].includes('property-crawl-cache'), `Expected ${key} under tmp cache root`);
  }

  let wiredDb = null;
  const fakeServer = {
    listeners: () => [(_req, res) => { res.statusCode = 200; res.end('ok'); }],
    _wireStoresAfterVerify(database) { wiredDb = database; },
  };
  const fakeDb = {
    isPg: true,
    postgresReachable: false,
    async verifyConnection() {
      this.postgresReachable = true;
      return true;
    },
  };
  const handler = createServerlessDispatcher({ server: fakeServer, db: fakeDb, env: {} });
  let ended = false;
  await handler({ headers: {}, socket: {} }, { statusCode: 0, end() { ended = true; } });
  assert.equal(ended, true);
  assert.equal(wiredDb, fakeDb);
});

test('applyForwardedClientIp enforces EDGE_SHARED_SECRET when configured', () => {
  const { applyForwardedClientIp } = require('../server/vercel-handler');
  const env = { TRUSTED_PROXY_COUNT: '1', EDGE_SHARED_SECRET: 'edge-top-secret' };
  const reqForged = { headers: { 'x-pp-client-ip': '203.0.113.5', 'x-forwarded-for': '10.0.0.1' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(applyForwardedClientIp(reqForged, env), false);
  assert.equal(reqForged.headers['x-forwarded-for'], '10.0.0.1');

  const reqWrong = { headers: { 'x-pp-client-ip': '203.0.113.5', 'x-edge-secret': 'wrong-secret', 'x-forwarded-for': '10.0.0.1' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(applyForwardedClientIp(reqWrong, env), false);
  assert.equal(reqWrong.headers['x-forwarded-for'], '10.0.0.1');

  const reqValid = { headers: { 'x-pp-client-ip': '203.0.113.5', 'x-edge-secret': 'edge-top-secret', 'x-forwarded-for': '10.0.0.1' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(applyForwardedClientIp(reqValid, env), true);
  assert.equal(reqValid.headers['x-forwarded-for'], '203.0.113.5');
});

test('createServerlessDispatcher re-initializes nulled db.pool on subsequent request after transient failure', async () => {
  const { createServerlessDispatcher } = require('../server/vercel-handler');
  let initCalls = 0;
  let verifyCalls = 0;
  const fakeServer = {
    listeners: () => [(_req, res) => { res.statusCode = 200; res.end('ok'); }],
    _wireStoresAfterVerify() {},
  };
  const fakeDb = {
    isPg: false,
    postgresReachable: false,
    pool: null,
    init() {
      initCalls += 1;
      this.pool = { fake: true };
    },
    async verifyConnection() {
      verifyCalls += 1;
      this.isPg = true;
      this.postgresReachable = true;
      return true;
    },
  };
  const handler = createServerlessDispatcher({ server: fakeServer, db: fakeDb, env: {} });
  let ended = false;
  await handler({ headers: {}, socket: {} }, { statusCode: 0, end() { ended = true; } });
  assert.equal(ended, true);
  assert.equal(initCalls, 1);
  assert.equal(verifyCalls, 1);
});

test('server.js applyForwardedClientIp preserves TRUSTED_PROXY_COUNT=2 proxy hops and rejects unsigned prod headers', () => {
  const { applyForwardedClientIp: serverApplyIp } = require('../server/server');
  const env = { TRUSTED_PROXY_COUNT: '2', EDGE_SHARED_SECRET: 'edge-top-secret', NODE_ENV: 'production' };
  const req = {
    headers: {
      'x-pp-client-ip': '198.51.100.42',
      'x-edge-secret': 'edge-top-secret',
      'x-forwarded-for': '172.64.0.1, 10.0.0.2',
    },
    socket: { remoteAddress: '10.0.0.2' },
  };
  assert.equal(serverApplyIp(req, env), true);
  assert.equal(req.headers['x-forwarded-for'], '198.51.100.42, 10.0.0.2');

  const reqUnsignedProd = {
    headers: { 'x-pp-client-ip': '198.51.100.42', 'x-forwarded-for': '172.64.0.1, 10.0.0.2' },
    socket: { remoteAddress: '10.0.0.2' },
  };
  assert.equal(serverApplyIp(reqUnsignedProd, { TRUSTED_PROXY_COUNT: '2', NODE_ENV: 'production' }), false);
});
