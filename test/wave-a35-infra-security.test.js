'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const { transformSync } = require('next/dist/build/swc');

const ROOT = path.resolve(__dirname, '..');

function loadTs(relative) {
  const filename = path.resolve(ROOT, relative);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = instance.require.bind(instance);
  instance.require = function (name) {
    if (name === 'server-only') return {};
    return originalRequire(name);
  };
  instance._compile(
    transformSync(fs.readFileSync(filename, 'utf8'), {
      filename,
      module: { type: 'commonjs' },
      jsc: {
        parser: { syntax: 'typescript', tsx: filename.endsWith('.tsx') },
        target: 'es2022',
      },
    }).code,
    filename
  );
  return instance.exports;
}

function captureRes() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

// --- 1. scripts/start-production.js -----------------------------------------

test('start-production: splits container heap across both Node children and uses 5000ms graceful shutdown timeout', () => {
  const startProd = require('../scripts/start-production');
  assert.equal(typeof startProd.resolveChildHeapLimitMb, 'function', 'resolveChildHeapLimitMb must be exported');
  assert.equal(startProd.resolveChildHeapLimitMb(4096), 2048);
  assert.equal(startProd.resolveChildHeapLimitMb(1024), 512);
  assert.equal(startProd.resolveChildHeapLimitMb(384), 256);

  // Preserve existing contract
  assert.equal(startProd.resolveNodeOptions(''), '--max-old-space-size=4096');

  const source = fs.readFileSync(path.join(ROOT, 'scripts/start-production.js'), 'utf8');
  const childLimitCalls = source.match(/resolveChildHeapLimitMb\(/g) || [];
  assert.ok(childLimitCalls.length >= 2, 'Both API and Next.js children must use resolveChildHeapLimitMb()');
  assert.match(source, /setTimeout\(\(\)\s*=>\s*process\.exit\(exitCode\),\s*5000\)\.unref\(\)/);
});

// --- 2. server/server.js ----------------------------------------------------

test('server.js: gates PgRateLimitStore behind RATE_LIMIT_SHARED_STORE=postgres and removes dead apiLimiter', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server/server.js'), 'utf8');
  assert.doesNotMatch(source, /\bconst\s+apiLimiter\s*=/);
  assert.doesNotMatch(source, /createApiRatePolicy/);
  assert.match(source, /RATE_LIMIT_SHARED_STORE\s*===\s*['"]postgres['"]/);
  assert.doesNotMatch(source, /createTieredRateLimiter\(\{[\s\S]{0,600}\bdatabase:\s*db\s*,/);
});

test('server.js: applyForwardedClientIp validates x-edge-secret and rewrites x-forwarded-for', () => {
  const server = require('../server/server');
  assert.equal(typeof server.applyForwardedClientIp, 'function', 'server.applyForwardedClientIp must be exported');

  // Valid edge secret + valid client IP -> rewrites x-forwarded-for
  const reqValid = {
    headers: {
      'x-edge-secret': 'edge-secret-xyz',
      'x-pp-client-ip': '203.0.113.42',
      'x-forwarded-for': '127.0.0.1',
    },
  };
  assert.equal(
    server.applyForwardedClientIp(reqValid, { TRUSTED_PROXY_COUNT: '1', EDGE_SHARED_SECRET: 'edge-secret-xyz' }),
    true
  );
  assert.equal(reqValid.headers['x-forwarded-for'], '203.0.113.42');

  // Wrong edge secret -> rejected, x-forwarded-for untouched
  const reqBadSecret = {
    headers: {
      'x-edge-secret': 'wrong-secret',
      'x-pp-client-ip': '203.0.113.99',
      'x-forwarded-for': '127.0.0.1',
    },
  };
  assert.equal(
    server.applyForwardedClientIp(reqBadSecret, { TRUSTED_PROXY_COUNT: '1', EDGE_SHARED_SECRET: 'edge-secret-xyz' }),
    false
  );
  assert.equal(reqBadSecret.headers['x-forwarded-for'], '127.0.0.1');

  // Missing edge secret when EDGE_SHARED_SECRET is configured -> rejected
  const reqNoSecret = {
    headers: {
      'x-pp-client-ip': '203.0.113.99',
      'x-forwarded-for': '127.0.0.1',
    },
  };
  assert.equal(
    server.applyForwardedClientIp(reqNoSecret, { TRUSTED_PROXY_COUNT: '1', EDGE_SHARED_SECRET: 'edge-secret-xyz' }),
    false
  );
  assert.equal(reqNoSecret.headers['x-forwarded-for'], '127.0.0.1');

  // TRUSTED_PROXY_COUNT=0 -> ignored
  const reqUntrusted = {
    headers: {
      'x-edge-secret': 'edge-secret-xyz',
      'x-pp-client-ip': '203.0.113.42',
      'x-forwarded-for': '127.0.0.1',
    },
  };
  assert.equal(
    server.applyForwardedClientIp(reqUntrusted, { TRUSTED_PROXY_COUNT: '0', EDGE_SHARED_SECRET: 'edge-secret-xyz' }),
    false
  );
});

test('server.js: schedulePeriodicPgReconnect uses .unref() timer and clears itself once db.isPg becomes true', async () => {
  const server = require('../server/server');
  assert.equal(typeof server.schedulePeriodicPgReconnect, 'function', 'schedulePeriodicPgReconnect must be exported');

  let tickFn = null;
  let unrefCalled = false;
  let cleared = false;
  const fakeTimer = { unref() { unrefCalled = true; return this; } };
  let initCalls = 0;
  let runtimeCalls = 0;

  const fakeDb = {
    isPg: false,
    init() { initCalls += 1; },
  };

  const timer = server.schedulePeriodicPgReconnect({
    database: fakeDb,
    env: { DATABASE_URL: 'postgres://user:pass@db.example:5432/app' },
    intervalMs: 60_000,
    setIntervalFn(fn, ms) {
      assert.equal(ms, 60_000);
      tickFn = fn;
      return fakeTimer;
    },
    clearIntervalFn(t) {
      if (t === fakeTimer) cleared = true;
    },
    initRuntime: async () => {
      runtimeCalls += 1;
      if (runtimeCalls === 2) {
        fakeDb.isPg = true;
        return true;
      }
      return false;
    },
  });

  assert.equal(timer, fakeTimer);
  assert.equal(unrefCalled, true);
  assert.equal(cleared, false);

  // First tick: still unreachable, timer stays active
  await tickFn();
  assert.equal(initCalls, 1);
  assert.equal(runtimeCalls, 1);
  assert.equal(cleared, false);

  // Second tick: recovers -> timer clears itself
  await tickFn();
  assert.equal(initCalls, 2);
  assert.equal(runtimeCalls, 2);
  assert.equal(cleared, true);
});

// --- 3. src/lib/workspace-session.ts ----------------------------------------

test('workspace-session: v2 cookie with unknown role fails closed instead of defaulting to operator', () => {
  const sessionMod = loadTs('src/lib/workspace-session.ts');
  const env = { SCRAPER_ADMIN_TOKEN: 'test-admin-secret-999' };

  // Construct a validly signed v2 cookie with an unrecognized role ("superadmin")
  const key = crypto.createHash('sha256')
    .update('perfectproperty/workspace-session/v1\0')
    .update(env.SCRAPER_ADMIN_TOKEN)
    .update('\0')
    .update(env.SCRAPER_ADMIN_TOKEN)
    .update('\0')
    .update('1')
    .digest();
  const futureEpoch = Math.floor((Date.now() + 3600_000) / 1000);
  const payload = `v2.${futureEpoch}.superadmin.randomnonce123456`;
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const cookieVal = `${payload}.${sig}`;

  const req = new Request('https://perfectproperty.bid/api/workspace', {
    headers: { cookie: `${sessionMod.WORKSPACE_SESSION_COOKIE}=${cookieVal}` },
  });
  const parsed = sessionMod.readWorkspaceSession(req, Date.now(), env);
  assert.equal(parsed.authenticated, false);
  assert.equal(parsed.role, null);
});

test('workspace-session: workspaceMutationAllowed rejects spoofed X-Forwarded-Host in production', () => {
  const sessionMod = loadTs('src/lib/workspace-session.ts');
  const prevNodeEnv = process.env.NODE_ENV;
  const prevProxyCount = process.env.TRUSTED_PROXY_COUNT;
  const prevPublicApp = process.env.PUBLIC_APP_ORIGIN;
  const prevCors = process.env.CORS_ALLOWED_ORIGINS;

  try {
    process.env.NODE_ENV = 'production';
    process.env.TRUSTED_PROXY_COUNT = '1';
    process.env.PUBLIC_APP_ORIGIN = 'https://perfectproperty.bid';
    process.env.CORS_ALLOWED_ORIGINS = 'https://staging.perfectproperty.bid';

    // Attacker spoofs Origin + X-Forwarded-Host -> must be rejected in production
    const spoofed = new Request('http://127.0.0.1:3001/api/workspace/session', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
      },
    });
    assert.equal(sessionMod.workspaceMutationAllowed(spoofed), false);

    // Configured PUBLIC_APP_ORIGIN and CORS_ALLOWED_ORIGINS are allowed
    const legitPublic = new Request('http://127.0.0.1:3001/api/workspace/session', {
      method: 'POST',
      headers: { origin: 'https://perfectproperty.bid' },
    });
    assert.equal(sessionMod.workspaceMutationAllowed(legitPublic), true);

    const legitCors = new Request('http://127.0.0.1:3001/api/workspace/session', {
      method: 'POST',
      headers: { origin: 'https://staging.perfectproperty.bid' },
    });
    assert.equal(sessionMod.workspaceMutationAllowed(legitCors), true);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevProxyCount === undefined) delete process.env.TRUSTED_PROXY_COUNT;
    else process.env.TRUSTED_PROXY_COUNT = prevProxyCount;
    if (prevPublicApp === undefined) delete process.env.PUBLIC_APP_ORIGIN;
    else process.env.PUBLIC_APP_ORIGIN = prevPublicApp;
    if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevCors;
  }
});

// --- 4. server/security/workspace-identity.js -------------------------------

test('workspace-identity: rejects non-operator roles (viewer, member, unknown) when x-pp-role is present', () => {
  const {
    requireWorkspaceIdentity,
    isWorkspaceAuthorized,
  } = require('../server/security/workspace-identity');
  const env = { SCRAPER_ADMIN_TOKEN: 'op-secret' };

  for (const deniedRole of ['viewer', 'member', 'guest', 'superadmin']) {
    const req = { headers: { 'x-scraper-token': 'op-secret', 'x-pp-role': deniedRole } };
    const res = captureRes();
    assert.equal(requireWorkspaceIdentity(req, res, env), null, `requireWorkspaceIdentity must reject ${deniedRole}`);
    assert.equal(res.statusCode, 403, `requireWorkspaceIdentity must return 403 for ${deniedRole}`);
    assert.equal(isWorkspaceAuthorized(req, env), false, `isWorkspaceAuthorized must return false for ${deniedRole}`);
  }

  // Operator, analyst, and omitted x-pp-role remain permitted
  for (const allowedHeaders of [
    { 'x-scraper-token': 'op-secret' },
    { 'x-scraper-token': 'op-secret', 'x-pp-role': 'operator' },
    { 'x-scraper-token': 'op-secret', 'x-pp-role': 'analyst' },
  ]) {
    const req = { headers: allowedHeaders };
    const res = captureRes();
    assert.equal(requireWorkspaceIdentity(req, res, env), 'workspace:operator');
    assert.equal(isWorkspaceAuthorized(req, env), true);
  }
});

// --- 5. cloudflare/property-crawl-edge/mcp.js -------------------------------

test('cloudflare mcp: forwards x-pp-client-ip from cf-connecting-ip or x-forwarded-for to upstream API', async () => {
  const mcpUrl = pathToFileURL(path.join(ROOT, 'cloudflare/property-crawl-edge/mcp.js')).href;
  const { handleMcpRequest, resetMcpRateLimiterForTests } = await import(mcpUrl);
  resetMcpRateLimiterForTests();

  const prevFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (url, init) => {
    captured.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers || {}).entries()) });
    return new Response(JSON.stringify({ listings: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const env = { API_ORIGIN: 'https://api.example.test', EDGE_SHARED_SECRET: 'edge-sec' };

    // 1. cf-connecting-ip takes precedence
    const res1 = await handleMcpRequest(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.77',
          'x-forwarded-for': '203.0.113.1, 10.0.0.1',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search_listings', arguments: { state: 'NJ', limit: 2 } },
        }),
      }),
      env
    );
    assert.equal(res1.status, 200);
    assert.equal(captured[0].headers['x-pp-client-ip'], '198.51.100.77');
    assert.equal(captured[0].headers['x-edge-secret'], 'edge-sec');

    // 2. Falls back to first x-forwarded-for IP when cf-connecting-ip is absent
    const res2 = await handleMcpRequest(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.55, 10.0.0.2',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'search_listings', arguments: { state: 'FL', limit: 2 } },
        }),
      }),
      env
    );
    assert.equal(res2.status, 200);
    assert.equal(captured[1].headers['x-pp-client-ip'], '203.0.113.55');

    // 3. Omits x-pp-client-ip when neither header is present
    const res3 = await handleMcpRequest(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'search_listings', arguments: { state: 'OH', limit: 2 } },
        }),
      }),
      env
    );
    assert.equal(res3.status, 200);
    assert.equal(captured[2].headers['x-pp-client-ip'], undefined);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
