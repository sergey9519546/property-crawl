import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

import worker, { OperationsAgent, EmailNoticeAgent } from '../cloudflare/property-crawl-edge/worker.js';
import { DEFAULT_VERCEL_DAILY_CRON_RUNS } from '../cloudflare/property-crawl-edge/agents.js';

const require = createRequire(import.meta.url);
const { createVercelBudgetGuard } = require('../server/security/vercel-budget-guard');
const { createServerlessDispatcher } = require('../server/vercel-handler');
const watchdog = require('../scripts/vercel-budget-watchdog');

function createSqliteCtx() {
  const db = new DatabaseSync(':memory:');
  const alarms = [];
  return {
    db,
    alarms,
    storage: {
      sql: {
        exec(query, ...params) {
          if (params.length === 0 && !/^\s*SELECT\b/i.test(query)) {
            db.exec(query);
            return { toArray: () => [] };
          }
          const stmt = db.prepare(query);
          if (/^\s*SELECT\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
            return { toArray: () => stmt.all(...params) };
          }
          stmt.run(...params);
          return { toArray: () => [] };
        },
      },
      async setAlarm(ts) {
        alarms.push(ts);
      },
    },
  };
}

function createAgentBinding(agent) {
  return {
    idFromName: (name) => name,
    get: () => ({
      fetch: (url, init = {}) => agent.fetch(new Request(url, init)),
    }),
  };
}

function createMockCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      store.set(key, res.clone());
    },
  };
}

function createExecCtx() {
  const pending = [];
  return {
    waitUntil(p) { pending.push(Promise.resolve(p)); },
    async flush() { await Promise.allSettled(pending); },
  };
}

test('Layer 1 (Cloudflare Edge): wrangler.toml sets safe 6-action/day budget-capped crons and hard budget gate blocks excess traffic until raised', async () => {
  const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /CRONS_PAUSED = "0"/);
  const cronsLine = wranglerToml.split(/\r?\n/).find((line) => line.startsWith('crons ='));
  assert.ok(cronsLine);
  assert.equal(DEFAULT_VERCEL_DAILY_CRON_RUNS, 6);
  assert.deepEqual(JSON.parse(cronsLine.replace(/^crons\s*=\s*/, '')), ['0 0,12 * * *', '0 6,18 * * *', '45 3 * * *', '15 4 * * *', '41 5 * * *']);

  const prevFetch = globalThis.fetch;
  const prevCaches = globalThis.caches;
  const mockCache = createMockCache();
  globalThis.caches = { default: mockCache };

  let upstreamCalls = 0;
  globalThis.fetch = async (url) => {
    upstreamCalls += 1;
    if (String(url).includes('/api/scrapers/run')) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'x-vercel-cpu-ms': '1050' },
      });
    }
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'x-vercel-cpu-ms': '80' },
    });
  };

  try {
    const opsCtx = createSqliteCtx();
    const emailCtx = createSqliteCtx();
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'edge-secret-token',
      VERCEL_DAILY_BUDGET_MS: '1100',
      VERCEL_MONTHLY_BUDGET_MS: '5000',
      VERCEL_DAILY_MAX_INVOCATIONS: '10',
      VERCEL_MONTHLY_MAX_INVOCATIONS: '100',
      VERCEL_DAILY_MAX_CRONS: '1',
    };
    const opsAgent = new OperationsAgent(opsCtx, env);
    const emailAgent = new EmailNoticeAgent(emailCtx, env);
    env.OPS_AGENT = createAgentBinding(opsAgent);
    env.EMAIL_AGENT = createAgentBinding(emailAgent);

    // Unauthenticated budget endpoints fail closed
    const unauthStatus = await worker.fetch(new Request('https://edge.perfectproperty.bid/edge/vercel-budget'), env, createExecCtx());
    assert.equal(unauthStatus.status, 401);
    const unauthLimits = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/edge/vercel-budget/limits', { method: 'POST', body: '{}' }),
      env,
      createExecCtx(),
    );
    assert.equal(unauthLimits.status, 401);

    // 1. Cacheable /api/coverage miss succeeds once, populates cache, and records 80ms CPU
    const ctx1 = createExecCtx();
    const list1 = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/coverage'), env, ctx1);
    assert.equal(list1.status, 200);
    assert.equal(list1.headers.get('X-Edge-Cache'), 'MISS');
    await ctx1.flush();
    assert.equal(upstreamCalls, 1);

    // 2. Dispatch cron succeeds once, records 150ms -> daily CPU now 230ms >= 100ms cap
    const dispatchOk = await opsAgent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
    }));
    assert.equal(dispatchOk.status, 200);
    assert.equal(upstreamCalls, 2);

    // 3. Subsequent /dispatch, uncached /api/enrich, and EmailNoticeAgent are blocked with 0 upstream calls
    const dispatchBlocked = await opsAgent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'prune', payload: { action: 'prune' } }),
    }));
    assert.equal(dispatchBlocked.status, 429);

    const apiBlocked = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/enrich?listingId=1'), env, createExecCtx());
    assert.equal(apiBlocked.status, 503);
    assert.equal(apiBlocked.headers.get('X-Vercel-Budget-Blocked'), '1');

    const emailDeferred = await emailAgent.fetch(new Request('https://internal/enqueue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'eml_1', from: 'a@b.com', to: 'c@d.com', subject: 'Notice', raw: 'hello' }),
    }));
    assert.equal(emailDeferred.status, 202);
    const emailDeferredJson = await emailDeferred.json();
    assert.equal(emailDeferredJson.deferredByBudget, true);
    const queuedRows = emailCtx.db.prepare('SELECT id FROM email_queue').all();
    assert.equal(queuedRows.length, 1);
    assert.equal(upstreamCalls, 2);

    // 4. Cached /api/coverage STILL serves 200 HIT even while budget is blocked!
    const listHit = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/coverage'), env, createExecCtx());
    assert.equal(listHit.status, 200);
    assert.equal(listHit.headers.get('X-Edge-Cache'), 'HIT');
    assert.equal(upstreamCalls, 2);

    // 5. Operator explicitly raises limits -> immediately unblocks
    const raiseRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/edge/vercel-budget/limits', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer edge-secret-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dailyCpuBudgetMs: 2500, dailyCronLimit: 5 }),
    }), env, createExecCtx());
    assert.equal(raiseRes.status, 200);
    const raisedJson = await raiseRes.json();
    assert.equal(raisedJson.blocked, false);
    assert.equal(raisedJson.limits.dailyCpuBudgetMs, 2500);

    const apiAllowed = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/enrich?listingId=2'), env, createExecCtx());
    assert.equal(apiAllowed.status, 200);
    assert.equal(upstreamCalls, 3);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.caches = prevCaches;
  }
});

test('Layer 2 (Origin Self-Defense): measures CPU, persists to Postgres ledger, blocks on cap, and raises limits via authenticated ops route', async () => {
  const ledger = new Map();
  const fakeDb = {
    postgresReachable: true,
    isPg: true,
    async verifyConnection() { return true; },
    pool: {
      async query(sql, params = []) {
        if (/INSERT INTO durable_kv_cache/i.test(sql) && /COALESCE/i.test(sql)) {
          const key = params[1];
          const cur = ledger.get(key) || { cpuMs: 0, wallMs: 0, invocations: 0 };
          const next = {
            cpuMs: cur.cpuMs + Number(params[2] || 0),
            wallMs: cur.wallMs + Number(params[3] || 0),
            invocations: cur.invocations + Number(params[4] || 0),
          };
          ledger.set(key, next);
          return { rows: [{ payload: next }] };
        }
        if (/INSERT INTO durable_kv_cache/i.test(sql)) {
          ledger.set('limits', JSON.parse(params[1]));
          return { rows: [] };
        }
        if (/SELECT cache_key, payload/i.test(sql)) {
          const rows = [];
          for (const k of [params[1], params[2], 'limits']) {
            if (ledger.has(k)) rows.push({ cache_key: k, payload: ledger.get(k) });
          }
          return { rows };
        }
        return { rows: [] };
      },
    },
  };

  let cpuTick = 0;
  const guard = createVercelBudgetGuard({
    db: fakeDb,
    env: {
      VERCEL: '1',
      VERCEL_BUDGET_GUARD_ENABLED: '1',
      SCRAPER_ADMIN_TOKEN: 'origin-secret',
      VERCEL_DAILY_BUDGET_MS: '100',
      VERCEL_MONTHLY_BUDGET_MS: '1000',
      VERCEL_DAILY_MAX_INVOCATIONS: '10',
      VERCEL_MONTHLY_MAX_INVOCATIONS: '100',
    },
    cpuUsageFn: (prev) => {
      if (!prev) return { user: 0, system: 0 };
      cpuTick += 1;
      return { user: 120_000, system: 0 }; // 120ms CPU per request
    },
  });

  let downstreamCalls = 0;
  const fakeServer = {
    listeners: () => [
      (req, res) => {
        downstreamCalls += 1;
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, url: req.url }));
      },
    ],
  };

  const handler = createServerlessDispatcher({
    server: fakeServer,
    db: fakeDb,
    env: { VERCEL: '1', VERCEL_BUDGET_GUARD_ENABLED: '1', SCRAPER_ADMIN_TOKEN: 'origin-secret' },
    budgetGuard: guard,
  });

  const makeMockRes = () => {
    const headers = {};
    return {
      statusCode: 200,
      headersSent: false,
      headers,
      body: '',
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(chunk = '') {
        this.headersSent = true;
        this.body = String(chunk || '');
      },
    };
  };

  // First request passes and sets X-Vercel-Cpu-Ms = 120, tripping the 100ms daily cap
  const res1 = makeMockRes();
  await handler({ url: '/api/listings', method: 'GET', headers: {} }, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.headers['x-vercel-cpu-ms'], '120');
  assert.equal(downstreamCalls, 1);

  // Second request is blocked in <1ms without hitting downstream
  const res2 = makeMockRes();
  await handler({ url: '/api/listings', method: 'GET', headers: {} }, res2);
  assert.equal(res2.statusCode, 503);
  assert.equal(res2.headers['x-vercel-budget-blocked'], '1');
  assert.equal(downstreamCalls, 1);

  // /api/health remains exempt
  const resHealth = makeMockRes();
  await handler({ url: '/api/health', method: 'GET', headers: {} }, resHealth);
  assert.equal(resHealth.statusCode, 200);
  assert.equal(downstreamCalls, 2);

  // Unauthenticated /api/ops/vercel-budget fails closed
  const resUnauth = makeMockRes();
  await handler({ url: '/api/ops/vercel-budget', method: 'GET', headers: {} }, resUnauth);
  assert.equal(resUnauth.statusCode, 401);

  // Authenticated POST raises limit to 500ms -> third request succeeds
  const resRaise = makeMockRes();
  await handler({
    url: '/api/ops/vercel-budget',
    method: 'POST',
    headers: { authorization: 'Bearer origin-secret' },
    body: { dailyCpuBudgetMs: 500 },
  }, resRaise);
  assert.equal(resRaise.statusCode, 200);
  const raiseBody = JSON.parse(resRaise.body || '{}');
  assert.equal(raiseBody.limits?.source, 'postgres');
  assert.equal(ledger.has('limits'), true);

  // Cold-start instance without VERCEL_BUDGET_GUARD_DB explicitly set must read persisted Postgres limits
  const coldGuard = createVercelBudgetGuard({
    db: fakeDb,
    env: { VERCEL: '1', VERCEL_BUDGET_GUARD_ENABLED: '1', SCRAPER_ADMIN_TOKEN: 'origin-secret' },
  });
  const coldStatus = await coldGuard.getStatus(true);
  assert.equal(coldStatus.limits.source, 'postgres');
  assert.equal(coldStatus.limits.dailyCpuBudgetMs, 500);
  const defaultGuard = createVercelBudgetGuard({ env: { VERCEL: '1', VERCEL_BUDGET_GUARD_ENABLED: '1' } });
  const defaultStatus = await defaultGuard.getStatus(true);
  assert.equal(defaultStatus.limits.dailyInvocationLimit, 15_000);
  assert.equal(defaultStatus.limits.monthlyInvocationLimit, 150_000);

  const res3 = makeMockRes();
  await handler({ url: '/api/listings', method: 'GET', headers: {} }, res3);
  assert.equal(res3.statusCode, 200);
  assert.equal(downstreamCalls, 3);
});

test('Layer 3 (Next.js Frontend Guard): blocks aggressive bots, lock flag, and per-IP bursts while allowing normal browsers', async () => {
  const mod = await import('../src/lib/security/frontend-budget-guard.ts');
  mod.resetFrontendBudgetGuardForTests();

  const locked = mod.evaluateFrontendBudgetGuard(
    new Request('https://perfectproperty.bid/listings', { headers: { 'user-agent': 'Mozilla/5.0' } }),
    { VERCEL_FRONTEND_BUDGET_LOCKED: '1' },
  );
  assert.equal(locked.allowed, false);
  assert.equal(locked.status, 503);

  const botBlocked = mod.evaluateFrontendBudgetGuard(
    new Request('https://perfectproperty.bid/listings', { headers: { 'user-agent': 'Bytespider/1.0' } }),
    {},
  );
  assert.equal(botBlocked.allowed, false);
  assert.equal(botBlocked.status, 403);

  const googleAllowed = mod.evaluateFrontendBudgetGuard(
    new Request('https://perfectproperty.bid/listings', {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'x-forwarded-for': '66.249.66.1' },
    }),
    { VERCEL_FRONTEND_BURST_PER_MIN: '2' },
    1_000,
  );
  assert.equal(googleAllowed.allowed, true);

  const secondOk = mod.evaluateFrontendBudgetGuard(
    new Request('https://perfectproperty.bid/listings', {
      headers: { 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '66.249.66.1' },
    }),
    { VERCEL_FRONTEND_BURST_PER_MIN: '2' },
    2_000,
  );
  assert.equal(secondOk.allowed, true);

  const thirdBurst = mod.evaluateFrontendBudgetGuard(
    new Request('https://perfectproperty.bid/listings', {
      headers: { 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '66.249.66.1' },
    }),
    { VERCEL_FRONTEND_BURST_PER_MIN: '2' },
    3_000,
  );
  assert.equal(thirdBurst.allowed, false);
  assert.equal(thirdBurst.status, 429);
});

test('Layer 4 (Vercel Watchdog CLI): summarizes 30d team usage, flags threshold breaches, and builds limit patches', () => {
  const summary = watchdog.summarizeTeamUsage({
    data: [
      {
        function_execution_successful_gb_hours: 180,
        function_invocation_successful_count: 500_000,
        breakdown: {
          function_execution: [{ name: 'property-crawl-api', percent: 60 }, { name: 'property-crawl', percent: 40 }],
          function_invocations: [{ name: 'property-crawl-api', percent: 60 }, { name: 'property-crawl', percent: 40 }],
        },
      },
      {
        function_execution_successful_gb_hours: 90,
        function_invocation_successful_count: 250_000,
        breakdown: {
          function_execution: [{ name: 'property-crawl-api', percent: 50 }, { name: 'property-crawl', percent: 50 }],
          function_invocations: [{ name: 'property-crawl-api', percent: 50 }, { name: 'property-crawl', percent: 50 }],
        },
      },
    ],
  });
  assert.equal(summary.gbHours, 270);
  assert.equal(summary.invocations, 750_000);
  assert.equal(summary.topProjects[0].name, 'property-crawl-api');

  const breach = watchdog.evaluateTeamThresholds(summary, { gbCap: 250, invCap: 700_000 });
  assert.equal(breach.exceeded, true);
  assert.equal(breach.reasons.length, 2);

  const patch = watchdog.buildLimitsPatch(['--daily-cpu-min', '6', '--daily-inv', '5000', '--unlock']);
  assert.deepEqual(patch, {
    dailyCpuBudgetMs: 360_000,
    dailyInvocationLimit: 5000,
    locked: false,
  });
});

test('OperationsAgent distinguishes explicit X-Vercel-Cpu-Ms: 0 from missing header wallMs fallback', () => {
  const opsCtx = createSqliteCtx();
  const agent = new OperationsAgent(opsCtx, {
    VERCEL_DAILY_BUDGET_MS: '400',
    VERCEL_MONTHLY_BUDGET_MS: '5000',
  });

  // Explicit 0ms Active CPU keeps cpuMs at 0 while tracking wallMs (does not trip 400ms cap)
  const afterZero = agent.recordVercelBudgetUsage({ cpuMs: 0, wallMs: 500, invocations: 1 });
  assert.equal(afterZero.usage.daily.cpuMs, 0);
  assert.equal(afterZero.usage.daily.wallMs, 500);
  assert.equal(afterZero.blocked, false);

  // Missing header (cpuMs: null) fails safe by charging wallMs (trips 400ms cap)
  const afterNull = agent.recordVercelBudgetUsage({ cpuMs: null, wallMs: 500, invocations: 1 });
  assert.equal(afterNull.usage.daily.cpuMs, 500);
  assert.equal(afterNull.usage.daily.wallMs, 1000);
  assert.equal(afterNull.blocked, true);
  assert.equal(afterNull.blockedReason, 'daily_cpu_cap');
});

test('OperationsAgent resetTodayUsage clears daily counter and subtracts it from monthly without raising limits', () => {
  const opsCtx = createSqliteCtx();
  const agent = new OperationsAgent(opsCtx, {
    VERCEL_DAILY_BUDGET_MS: '400',
    VERCEL_MONTHLY_BUDGET_MS: '5000',
  });

  const tripped = agent.recordVercelBudgetUsage({ cpuMs: 450, wallMs: 450, invocations: 3, isCron: true });
  assert.equal(tripped.blocked, true);
  assert.equal(tripped.usage.daily.cpuMs, 450);
  assert.equal(tripped.usage.monthly.cpuMs, 450);

  const afterReset = agent.updateVercelBudgetLimits({ resetTodayUsage: true });
  assert.equal(afterReset.blocked, false);
  assert.equal(afterReset.usage.daily.cpuMs, 0);
  assert.equal(afterReset.usage.daily.invocations, 0);
  assert.equal(afterReset.usage.monthly.cpuMs, 0);
  assert.equal(afterReset.limits.dailyCpuBudgetMs, 400);

  assert.deepEqual(watchdog.buildLimitsPatch(['--reset-today']), { resetTodayUsage: true });
});

test('server/routes/scrapers caps next-slice default scraperTimeoutMs to 18000 on Vercel and keeps 25000 off Vercel', async () => {
  const { createScrapersHandler } = require('../server/routes/scrapers');
  const runNextSlice = async (envOverrides) => {
    let capturedOpts = null;
    const handler = createScrapersHandler({
      env: { SCRAPER_ADMIN_TOKEN: 'slice-tok', ...envOverrides },
      database: {
        isPg: true,
        pool: { async query() { return { rows: [] }; } },
      },
      scheduler: {
        realScrapers: [{ sourceKey: 'hud', name: 'HUD' }],
        async runAll(opts) {
          capturedOpts = opts;
          return { totalIngested: 0, sourceResults: [] };
        },
      },
    });
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await handler({
      url: '/api/scrapers/run',
      method: 'POST',
      headers: { authorization: 'Bearer slice-tok' },
      body: { action: 'next-slice' },
    }, res);
    assert.equal(res.statusCode, 200);
    return capturedOpts;
  };

  const vercelOpts = await runNextSlice({ VERCEL: '1' });
  assert.equal(vercelOpts?.scraperTimeoutMs, 18_000);
  assert.ok(Number.isFinite(vercelOpts?.sliceDeadlineAt) && vercelOpts.sliceDeadlineAt > Date.now());
  const localOpts = await runNextSlice({});
  assert.equal(localOpts?.scraperTimeoutMs, 25_000);
  assert.equal(localOpts?.sliceDeadlineAt, undefined);
});

test('Cloudflare Edge Workers Paid offload: binds BROWSER, blocks bulk crawlers at Edge, and caches GIS/enrich APIs with tiered TTLs', async () => {
  const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /\[browser\]\s*\r?\nbinding = "BROWSER"/);

  const prevFetch = globalThis.fetch;
  const prevCaches = globalThis.caches;
  const mockCache = createMockCache();
  globalThis.caches = { default: mockCache };

  let upstreamCalls = 0;
  globalThis.fetch = async (url) => {
    upstreamCalls += 1;
    return new Response(JSON.stringify({ ok: true, url: String(url) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const env = { ORIGIN_URL: 'https://property-crawl-api.vercel.app' };

    const botRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/coverage', { headers: { 'user-agent': 'Bytespider/1.0' } }),
      env,
      createExecCtx(),
    );
    assert.equal(botRes.status, 403);
    assert.equal(botRes.headers.get('X-Vercel-Budget-Blocked'), '1');
    assert.equal(upstreamCalls, 0);

    const ctxParcel = createExecCtx();
    const parcelMiss = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/parcel-boundary?apn=123'),
      env,
      ctxParcel,
    );
    assert.equal(parcelMiss.status, 200);
    assert.equal(parcelMiss.headers.get('X-Edge-Cache'), 'MISS');
    assert.match(parcelMiss.headers.get('Cache-Control') || '', /s-maxage=3600/);
    await ctxParcel.flush();
    assert.equal(upstreamCalls, 1);

    const parcelHit = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/parcel-boundary?apn=123'),
      env,
      createExecCtx(),
    );
    assert.equal(parcelHit.status, 200);
    assert.equal(parcelHit.headers.get('X-Edge-Cache'), 'HIT');
    assert.equal(upstreamCalls, 1);

    const ctxEnrich = createExecCtx();
    const enrichMiss = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/enrich?listingId=abc'),
      env,
      ctxEnrich,
    );
    assert.equal(enrichMiss.status, 200);
    assert.equal(enrichMiss.headers.get('X-Edge-Cache'), 'MISS');
    assert.match(enrichMiss.headers.get('Cache-Control') || '', /s-maxage=3600/);
    await ctxEnrich.flush();
    assert.equal(upstreamCalls, 2);

    const enrichHit = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/enrich?listingId=abc'),
      env,
      createExecCtx(),
    );
    assert.equal(enrichHit.status, 200);
    assert.equal(enrichHit.headers.get('X-Edge-Cache'), 'HIT');
    assert.equal(upstreamCalls, 2);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.caches = prevCaches;
  }
});

test('Cloudflare Edge KV global read cache & Workers AI hard budget cap (50/day)', async () => {
  const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /binding = "EDGE_CACHE"/);
  assert.match(wranglerToml, /\[ai\]\s*\r?\nbinding = "AI"/);

  const prevFetch = globalThis.fetch;
  const prevCaches = globalThis.caches;
  // Empty PoP cache so KV read-through is exercised
  globalThis.caches = { default: { async match() { return undefined; }, async put() {} } };

  const kvMap = new Map();
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(JSON.stringify({ ok: true, fromOrigin: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const opsCtx = createSqliteCtx();
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'ai-kv-tok',
      EDGE_CACHE: {
        async get(k, opts) {
          const val = kvMap.get(k);
          if (!val) return null;
          return opts?.type === 'json' ? JSON.parse(val) : val;
        },
        async put(k, v) { kvMap.set(k, v); },
      },
      AI: {
        async run(model, input) {
          assert.match(model, /llama-3\.1-8b-instruct-fast/);
          assert.ok(Array.isArray(input.messages));
          return { response: '{"auctionDate":"2026-12-15","keyCatch":"Senior tax lien"}' };
        },
      },
    };
    const opsAgent = new OperationsAgent(opsCtx, env);
    env.OPS_AGENT = createAgentBinding(opsAgent);

    // 1. KV cache miss -> writes KV; second request -> KV-HIT with 0 upstream calls
    const ctx1 = createExecCtx();
    const missRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/coverage'), env, ctx1);
    assert.equal(missRes.status, 200);
    assert.equal(missRes.headers.get('X-Edge-Cache'), 'MISS');
    await ctx1.flush();
    assert.equal(upstreamCalls, 1);
    assert.equal(kvMap.has('edge_api:/api/coverage'), true);

    const hitRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/coverage'), env, createExecCtx());
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.headers.get('X-Edge-Cache'), 'KV-HIT');
    assert.equal(upstreamCalls, 1);

    // 2. Workers AI summarize succeeds and increments budget
    const aiRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/edge/ai/summarize', {
      method: 'POST',
      headers: { Authorization: 'Bearer ai-kv-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Sheriff sale scheduled 2026-12-15. Subject to senior tax lien.' }),
    }), env, createExecCtx());
    assert.equal(aiRes.status, 200);
    const aiJson = await aiRes.json();
    assert.equal(aiJson.ok, true);
    assert.equal(aiJson.summary?.keyCatch, 'Senior tax lien');

    const aiBudgetRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/edge/ai/budget', {
      headers: { Authorization: 'Bearer ai-kv-tok' },
    }), env, createExecCtx());
    assert.equal(aiBudgetRes.status, 200);
    const aiBudget = await aiBudgetRes.json();
    assert.equal(aiBudget.used, 1);
    assert.equal(aiBudget.dailyLimit, 50);

    // 3. Exhausting daily limit (50) returns 429
    const today = new Date().toISOString().slice(0, 10);
    opsCtx.db.prepare('UPDATE workers_ai_usage SET requests = 50 WHERE day_utc = ?').run(today);
    const cappedRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/edge/ai/summarize', {
      method: 'POST',
      headers: { Authorization: 'Bearer ai-kv-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Another notice' }),
    }), env, createExecCtx());
    assert.equal(cappedRes.status, 429);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.caches = prevCaches;
  }
});
