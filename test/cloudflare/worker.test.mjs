import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import worker, { OperationsAgent, EmailNoticeAgent } from '../../cloudflare/property-crawl-edge/worker.js';
import { resetMcpRateLimiterForTests } from '../../cloudflare/property-crawl-edge/mcp.js';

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

function createCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.allSettled(pending);
    },
  };
}

test('Cloudflare edge worker serves /health, rejects private/traversal /vault keys, and serves public R2 objects with range/304', async () => {
  const bodyBytes = new TextEncoder().encode('0123456789ABCDEF');
  const vaultCalls = [];
  const env = {
    ORIGIN_URL: 'https://property-crawl-api.vercel.app',
    VAULT: {
      async head(key) {
        vaultCalls.push(['head', key]);
        if (key !== 'public/doc.pdf') return null;
        return {
          size: bodyBytes.length,
          httpEtag: '"etag-1"',
          etag: 'etag-1',
          writeHttpMetadata(h) { h.set('content-type', 'application/pdf'); },
        };
      },
      async get(key, opts) {
        vaultCalls.push(['get', key, opts]);
        if (key !== 'public/doc.pdf') return null;
        const headers = opts?.range;
        if (headers?.get?.('if-none-match') === '"etag-1"') {
          return {
            size: bodyBytes.length,
            httpEtag: '"etag-1"',
            etag: 'etag-1',
            writeHttpMetadata(h) { h.set('content-type', 'application/pdf'); },
          };
        }
        const isRange = headers?.get?.('range') === 'bytes=0-3';
        return {
          size: bodyBytes.length,
          httpEtag: '"etag-1"',
          etag: 'etag-1',
          range: isRange ? { offset: 0, length: 4 } : undefined,
          body: isRange ? bodyBytes.slice(0, 4) : bodyBytes,
          writeHttpMetadata(h) { h.set('content-type', 'application/pdf'); },
        };
      },
    },
  };

  const healthRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/health'), env, createCtx());
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.vaultBound, true);

  const privRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/vault/private/secret.pdf'), env, createCtx());
  assert.equal(privRes.status, 403);

  const travRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/vault/public/%2e%2e/secret.pdf'), env, createCtx());
  assert.equal(travRes.status, 403);

  const headRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/vault/public/doc.pdf', { method: 'HEAD', headers: { 'If-None-Match': '"etag-1"' } }), env, createCtx());
  assert.equal(headRes.status, 304);

  const rangeRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/vault/public/doc.pdf', { headers: { Range: 'bytes=0-3' } }), env, createCtx());
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-3/16');
  assert.equal(rangeRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(await rangeRes.text(), '0123');
});

test('Cloudflare edge worker caches CACHEABLE_PATHS without Vary: Origin, skips cache when Vary: Origin, and sets x-edge-secret', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  const mockCache = createMockCache();
  globalThis.caches = { default: mockCache };

  let upstreamCalls = 0;
  let lastUpstreamHeaders = null;
  let varyOriginMode = false;
  globalThis.fetch = async (url, init) => {
    upstreamCalls += 1;
    lastUpstreamHeaders = new Headers(init?.headers || {});
    if (String(url).includes('/api/property-image')) {
      return new Response('img', { status: 200, headers: { 'Cache-Control': 'public, max-age=3600' } });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        Vary: varyOriginMode ? 'Origin, Accept-Encoding' : 'Accept-Encoding',
      },
    });
  };

  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      EDGE_SHARED_SECRET: 'edge-shared-secret-value',
    };

    // 1. Vary: Origin blocks edge cache storage
    varyOriginMode = true;
    const ctx1 = createCtx();
    const resVary = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/sources', { headers: { 'cf-connecting-ip': '203.0.113.5' } }), env, ctx1);
    await ctx1.flush();
    assert.equal(resVary.status, 200);
    assert.equal(resVary.headers.get('X-Edge-Cache'), null);
    assert.equal(lastUpstreamHeaders.get('x-edge-secret'), 'edge-shared-secret-value');
    assert.equal(lastUpstreamHeaders.get('x-pp-client-ip'), '203.0.113.5');

    // 2. Clean Vary: Accept-Encoding populates cache (MISS -> HIT)
    varyOriginMode = false;
    const ctx2 = createCtx();
    const missRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/sources'), env, ctx2);
    await ctx2.flush();
    assert.equal(missRes.headers.get('X-Edge-Cache'), 'MISS');

    const ctx3 = createCtx();
    const hitRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/sources'), env, ctx3);
    await ctx3.flush();
    assert.equal(hitRes.headers.get('X-Edge-Cache'), 'HIT');
    assert.match(hitRes.headers.get('Cache-Control') || '', /s-maxage=3600/);
    assert.match(hitRes.headers.get('Cache-Control') || '', /stale-while-revalidate=43200/);
    assert.equal(upstreamCalls, 2);

    // 3. NO_STORE_PREFIXES forces Cache-Control: no-store, max-age=0
    const imgRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/property-image/123'), env, createCtx());
    assert.equal(imgRes.headers.get('Cache-Control'), 'no-store, max-age=0');

    // 4. Spoofed x-pp-client-ip without matching x-edge-secret is overwritten by cf-connecting-ip,
    //    whereas a trusted BFF presenting matching x-edge-secret preserves x-pp-client-ip.
    const spoofRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/health', {
        headers: { 'cf-connecting-ip': '203.0.113.5', 'x-pp-client-ip': '198.51.100.99', 'cache-control': 'no-store' },
      }),
      env,
      createCtx(),
    );
    assert.equal(spoofRes.status, 200);
    assert.equal(lastUpstreamHeaders.get('x-pp-client-ip'), '203.0.113.5');

    const trustedRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/health', {
        headers: {
          'cf-connecting-ip': '203.0.113.5',
          'x-edge-secret': 'edge-shared-secret-value',
          'x-pp-client-ip': '198.51.100.42',
          'cache-control': 'no-store',
        },
      }),
      env,
      createCtx(),
    );
    assert.equal(trustedRes.status, 200);
    assert.equal(lastUpstreamHeaders.get('x-pp-client-ip'), '198.51.100.42');

    // 5. /api/listings?ids=... bypasses edge cache
    const idsRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/listings?ids=A,B'), env, createCtx());
    assert.equal(idsRes.status, 200);
    assert.equal(idsRes.headers.get('X-Edge-Cache'), null);
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('Cloudflare edge worker scheduled() maps cron expressions to actions, aborts cleanly if token missing, and alerts on failure', async () => {
  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers || {}).entries()), body });
    if (body?.action === 'repair-enrichment') {
      return new Response('upstream failure', { status: 502 });
    }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  };

  try {
    // Missing token skips cleanly
    await worker.scheduled({ cron: '*/5 * * * *' }, {}, createCtx());
    assert.equal(calls.length, 0);

    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      EDGE_SHARED_SECRET: 'edge-sec',
      ALERT_WEBHOOK_URL: 'https://hooks.example.test/alert',
    };

    const ctxSlice = createCtx();
    await worker.scheduled({ cron: '*/5 * * * *' }, env, ctxSlice);
    await ctxSlice.flush();
    assert.equal(calls[0].body.action, 'next-slice');
    assert.equal(calls[0].headers['x-edge-secret'], 'edge-sec');

    const ctxPrune = createCtx();
    await worker.scheduled({ cron: '45 3 * * *' }, env, ctxPrune);
    await ctxPrune.flush();
    assert.equal(calls[1].body.action, 'prune');

    const ctxEnrich = createCtx();
    await worker.scheduled({ cron: '15 4 * * *' }, env, ctxEnrich);
    await ctxEnrich.flush();
    assert.equal(calls[2].body.action, 'repair-enrichment');
    assert.equal(calls[3].url, 'https://hooks.example.test/alert');
    assert.equal(calls[3].body.event, 'edge_cron_failure');
    assert.equal(calls[3].body.action, 'repair-enrichment');

    const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
    const cronsLine = wranglerToml.split(/\r?\n/).find((line) => line.startsWith('crons ='));
    assert.ok(cronsLine, 'wrangler.toml must declare crons');
    const parsedCrons = JSON.parse(cronsLine.replace(/^crons\s*=\s*/, ''));
    assert.ok(parsedCrons.length <= 5, `Expected <= 5 Workers Free crons, found ${parsedCrons.length}`);
    assert.deepEqual(parsedCrons, ['0 0,12 * * *', '0 6,18 * * *', '45 3 * * *', '15 4 * * *', '41 5 * * *']);
    assert.match(wranglerToml, /CRONS_PAUSED = "0"/);

    const ctxDailyEnrich = createCtx();
    await worker.scheduled({ cron: '15 4 * * *' }, env, ctxDailyEnrich);
    await ctxDailyEnrich.flush();
    assert.deepEqual(calls[calls.length - 2].body, { action: 'repair-enrichment' });

    const callsBeforeDigest = calls.length;
    const ctxDigest = createCtx();
    await worker.scheduled({ cron: '41 5 * * *' }, env, ctxDigest);
    await ctxDigest.flush();
    assert.deepEqual(
      calls.slice(callsBeforeDigest).map((c) => c.body.action),
      ['second-look', 'dispatch-digests']
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Cloudflare edge worker email() rejects when token missing and forwards raw MIME to /api/scrapers/run', async () => {
  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers || {}).entries()),
      body: init?.body ? JSON.parse(init.body) : null,
    });
    return new Response(JSON.stringify({ status: 'completed', action: 'email-ingest' }), { status: 200 });
  };

  try {
    let rejectedReason = null;
    await worker.email(
      {
        from: 'alerts@floridapublicnotices.com',
        to: 'ingest@perfectproperty.bid',
        raw: 'From: alerts@floridapublicnotices.com\r\nSubject: Foreclosure Notice\r\n\r\nBody text',
        setReject(reason) { rejectedReason = reason; },
      },
      {},
      createCtx()
    );
    assert.equal(rejectedReason, 'Email ingestion not configured');
    assert.equal(calls.length, 0);

    const rawMime = 'From: alerts@floridapublicnotices.com\r\nSubject: Notice of Sale\r\n\r\n123 Oak St, Miami, FL 33130';
    const rawStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(rawMime));
        controller.close();
      },
    });
    const ctx = createCtx();
    await worker.email(
      {
        from: 'alerts@floridapublicnotices.com',
        to: 'ingest@perfectproperty.bid',
        headers: new Headers({ subject: 'Notice of Sale' }),
        raw: rawStream,
      },
      {
        API_ORIGIN: 'https://property-crawl-api.vercel.app',
        SCRAPER_ADMIN_TOKEN: 'op-secret',
        EDGE_SHARED_SECRET: 'edge-sec',
      },
      ctx
    );
    await ctx.flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://property-crawl-api.vercel.app/api/scrapers/run');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['x-scraper-admin-token'], 'op-secret');
    assert.equal(calls[0].headers['x-edge-secret'], 'edge-sec');
    assert.equal(calls[0].body.action, 'email-ingest');
    assert.equal(calls[0].body.raw, rawMime);
    assert.equal(calls[0].body.subject, 'Notice of Sale');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

function createDurableObjectCtx() {
  const db = new DatabaseSync(':memory:');
  const alarms = [];
  return {
    db,
    alarms,
    storage: {
      sql: {
        exec(query, ...params) {
          if (params.length === 0 && /;\s*\S/.test(query)) {
            db.exec(query);
            return { toArray: () => [] };
          }
          const stmt = db.prepare(query);
          if (/^\s*SELECT\b/i.test(query)) {
            const rows = stmt.all(...params);
            return { toArray: () => rows };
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

function createNamespace(instance) {
  return {
    idFromName(name) {
      return `id:${name}`;
    },
    get() {
      return {
        fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          return instance.fetch(req);
        },
      };
    },
  };
}

test('OperationsAgent dispatches crons, queues 502 failures for alarm backoff recovery, alerts after max attempts, and gates /agents/operations/status', async () => {
  const prevFetch = globalThis.fetch;
  let upstreamMode = 'ok';
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body });
    if (String(url).includes('hooks.example.test')) {
      return new Response('alerted', { status: 200 });
    }
    if (upstreamMode === 'fail-502') {
      return new Response('bad gateway', { status: 502 });
    }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  };

  try {
    const doCtx = createDurableObjectCtx();
    const env = {
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      EDGE_SHARED_SECRET: 'edge-sec',
      ALERT_WEBHOOK_URL: 'https://hooks.example.test/alert',
    };
    const opsAgent = new OperationsAgent(doCtx, env);
    env.OPS_AGENT = createNamespace(opsAgent);

    // Unauthorized status probe fails closed
    const unauthStatus = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/operations/status'),
      env,
      createCtx(),
    );
    assert.equal(unauthStatus.status, 401);

    // Authorized 200 cron run logs to op_runs with 0 pending retries
    const okCtx = createCtx();
    await worker.scheduled({ cron: '*/5 * * * *' }, env, okCtx);
    await okCtx.flush();

    const status1 = await (await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/operations/status', {
        headers: { Authorization: 'Bearer op-secret' },
      }),
      env,
      createCtx(),
    )).json();
    assert.equal(status1.schema, 'property-crawl.operations-agent/v1');
    assert.equal(status1.pendingCount, 0);
    assert.equal(status1.recentRuns[0].action, 'next-slice');
    assert.equal(status1.recentRuns[0].ok, 1);

    // 502 failure queues into op_retry_queue and schedules an alarm
    upstreamMode = 'fail-502';
    const failCtx = createCtx();
    await worker.scheduled({ cron: '15 4 * * *' }, env, failCtx);
    await failCtx.flush();
    assert.equal(doCtx.alarms.length, 1);

    // Force due time to test alarm recovery
    doCtx.db.exec('UPDATE op_retry_queue SET next_run_at = 1');
    upstreamMode = 'ok';
    await opsAgent.alarm();

    const status2 = await (await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/operations/status', {
        headers: { Authorization: 'Bearer op-secret' },
      }),
      env,
      createCtx(),
    )).json();
    assert.equal(status2.pendingCount, 0);
    assert.equal(status2.recentRuns[0].action, 'repair-enrichment');
    assert.equal(status2.recentRuns[0].attempt, 2);
    assert.equal(status2.recentRuns[0].ok, 1);

    // Repeated 502s exhaust max_attempts=3 and fire operator alert
    upstreamMode = 'fail-502';
    const exhaustCtx = createCtx();
    await worker.scheduled({ cron: '45 3 * * *' }, env, exhaustCtx);
    await exhaustCtx.flush();
    doCtx.db.exec('UPDATE op_retry_queue SET next_run_at = 1');
    await opsAgent.alarm(); // attempt 2
    doCtx.db.exec('UPDATE op_retry_queue SET next_run_at = 1');
    await opsAgent.alarm(); // attempt 3 -> exhausted -> webhook alert
    assert.ok(calls.some((c) => c.url.includes('hooks.example.test') && c.body?.exhausted === true));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('EmailNoticeAgent archives raw MIME in R2, queues 504 failures in SQLite, and recovers on alarm()', async () => {
  const prevFetch = globalThis.fetch;
  let shouldFail = true;
  const r2Objects = new Map();
  globalThis.fetch = async () => {
    if (shouldFail) return new Response('gateway timeout', { status: 504 });
    return new Response(JSON.stringify({ status: 'completed', action: 'email-ingest' }), { status: 200 });
  };

  try {
    const doCtx = createDurableObjectCtx();
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      EDGE_SHARED_SECRET: 'edge-sec',
      VAULT: {
        async put(key, value) {
          r2Objects.set(key, String(value));
        },
        async get(key) {
          const val = r2Objects.get(key);
          if (!val) return null;
          return { text: async () => val };
        },
      },
    };
    const emailAgent = new EmailNoticeAgent(doCtx, env);
    env.EMAIL_AGENT = createNamespace(emailAgent);

    const rawMime = 'From: alerts@njpublicnotices.com\r\nSubject: Sheriff Sale Essex\r\n\r\n548 Sandford Ave';
    const ctx = createCtx();
    await worker.email(
      {
        from: 'alerts@njpublicnotices.com',
        to: 'notices@perfectproperty.bid',
        headers: new Headers({ subject: 'Sheriff Sale Essex' }),
        raw: rawMime,
      },
      env,
      ctx,
    );
    await ctx.flush();

    assert.equal(r2Objects.size, 1);
    const [storedKey] = r2Objects.keys();
    assert.ok(storedKey.startsWith('private/email-inbox/'));
    assert.equal(doCtx.alarms.length, 2);

    const pendingStatus = await (await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/email/status', {
        headers: { 'x-scraper-admin-token': 'op-secret' },
      }),
      env,
      createCtx(),
    )).json();
    assert.equal(pendingStatus.pendingCount, 1);
    assert.equal(pendingStatus.pending[0].attempts, 1);

    // Recover on alarm retry
    shouldFail = false;
    doCtx.db.exec('UPDATE email_queue SET next_run_at = 1');
    await emailAgent.alarm();

    const recoveredStatus = await (await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/email/status', {
        headers: { Authorization: 'Bearer op-secret' },
      }),
      env,
      createCtx(),
    )).json();
    assert.equal(recoveredStatus.pendingCount, 0);
    assert.equal(recoveredStatus.dlqCount, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('/mcp Streamable HTTP endpoint handles GET discovery, initialize, tools/list, tools/call, and JSON-RPC error codes', async () => {
  resetMcpRateLimiterForTests();
  const prevFetch = globalThis.fetch;
  const upstreamCalls = [];
  globalThis.fetch = async (url, init) => {
    upstreamCalls.push({
      url: String(url),
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers || {}).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (String(url).endsWith('/api/check-ladder')) {
      return new Response(JSON.stringify({ schema: 'perfectproperty.check-ladder.v1', summary: { activeTargetCount: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ schema: 'ok', hudSafmr: { fairMarketRent: 2430 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      EDGE_SHARED_SECRET: 'edge-sec',
    };

    const metaRes = await worker.fetch(new Request('https://edge.perfectproperty.bid/mcp'), env, createCtx());
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.name, 'perfectproperty-mcp');
    assert.equal(meta.tools.length, 5);

    const initRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      env,
      createCtx(),
    );
    const initJson = await initRes.json();
    assert.equal(initJson.result.protocolVersion, '2025-03-26');

    const callRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'underwrite_address', arguments: { address: '548-550 Sandford Ave', state: 'NJ', zip: '07106' } },
        }),
      }),
      env,
      createCtx(),
    );
    const callJson = await callRes.json();
    assert.equal(callJson.result.isError, false);
    assert.equal(callJson.result.structuredContent.hudSafmr.fairMarketRent, 2430);
    assert.equal(upstreamCalls[0].headers['x-edge-secret'], 'edge-sec');

    const badJsonRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', { method: 'POST', body: '{bad-json' }),
      env,
      createCtx(),
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error.code, -32700);

    const unknownMethodRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'nonexistent/method' }),
      }),
      env,
      createCtx(),
    );
    assert.equal((await unknownMethodRes.json()).error.code, -32601);

    const ladderCallRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'compute_check_ladder',
            arguments: {
              targets: [{ id: 'CIV-1', address: '548 Sandford Ave', state: 'NJ', source: 'civilview', maxBid: 150000 }],
              availableCapital: 40000,
            },
          },
        }),
      }),
      env,
      createCtx(),
    );
    const ladderCallJson = await ladderCallRes.json();
    assert.equal(ladderCallJson.result.isError, false);
    assert.equal(ladderCallJson.result.structuredContent.schema, 'perfectproperty.check-ladder.v1');
    assert.equal(upstreamCalls[1].url, 'https://property-crawl-api.vercel.app/api/check-ladder');
    assert.equal(upstreamCalls[1].method, 'POST');
    assert.equal(upstreamCalls[1].body.availableCapital, 40000);
  } finally {
    resetMcpRateLimiterForTests();
    globalThis.fetch = prevFetch;
  }
});

test('OperationsAgent treats HTTP 200 sourceResults errors as retryable and queues exact run-source retry for next-slice', async () => {
  const prevFetch = globalThis.fetch;
  let mode = 'slice-timeout';
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body });
    if (String(url).includes('hooks.example.test')) {
      return new Response('alerted', { status: 200 });
    }
    if (mode === 'slice-timeout') {
      return new Response(JSON.stringify({
        status: 'completed',
        result: { sourceResults: [{ sourceId: 'treasury', error: 'TreasuryForfeitureCollector timed out' }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (mode === 'captcha-blocked') {
      return new Response(JSON.stringify({
        status: 'completed',
        result: { sourceResults: [{ sourceId: 'landbank', error: 'HTTP 403 captcha challenge blocked' }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: 'completed', result: { sourceResults: [{ sourceId: 'treasury', count: 4 }] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const doCtx = createDurableObjectCtx();
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      ALERT_WEBHOOK_URL: 'https://hooks.example.test/alert',
    };
    const opsAgent = new OperationsAgent(doCtx, env);

    const dispatchRes = await opsAgent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
    }));
    assert.equal(dispatchRes.status, 202);
    const dispatchJson = await dispatchRes.json();
    assert.equal(dispatchJson.queuedForRetry, true);

    const queuedRows = doCtx.db.prepare('SELECT action, payload_json, last_error FROM op_retry_queue').all();
    assert.equal(queuedRows.length, 1);
    assert.deepEqual(JSON.parse(queuedRows[0].payload_json), {
      action: 'run-source',
      source: 'treasury',
      slice: true,
      timeoutMs: 25000,
    });
    assert.match(queuedRows[0].last_error, /treasury: TreasuryForfeitureCollector timed out/);

    const runsBeforeAlarm = doCtx.db.prepare('SELECT ok, error FROM op_runs ORDER BY id DESC LIMIT 1').all();
    assert.equal(runsBeforeAlarm[0].ok, 0);

    // Alarm retries exact run-source payload and clears queue on recovery
    mode = 'ok';
    doCtx.db.exec('UPDATE op_retry_queue SET next_run_at = 1');
    await opsAgent.alarm();
    assert.deepEqual(calls[1].body, { action: 'run-source', source: 'treasury', slice: true, timeoutMs: 25000 });
    assert.equal(doCtx.db.prepare('SELECT COUNT(*) AS c FROM op_retry_queue').get().c, 0);

    // Non-retryable captcha/403 sourceResults error fails immediately without queuing retry
    mode = 'captcha-blocked';
    const blockedRes = await opsAgent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
    }));
    assert.equal(blockedRes.status, 502);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.queuedForRetry, false);
    assert.equal(doCtx.db.prepare('SELECT COUNT(*) AS c FROM op_retry_queue').get().c, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('/mcp enforces per-IP sliding-window rate limiting with HTTP 429 and JSON-RPC -32029', async () => {
  resetMcpRateLimiterForTests();
  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      MCP_RATE_LIMIT_PER_MIN: '2',
    };

    const makePost = (ip, id) => worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }),
      }),
      env,
      createCtx(),
    );

    const r1 = await makePost('198.51.100.10', 1);
    const r2 = await makePost('198.51.100.10', 2);
    const r3 = await makePost('198.51.100.10', 3);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.equal(r3.headers.get('Retry-After'), '60');
    const errJson = await r3.json();
    assert.equal(errJson.jsonrpc, '2.0');
    assert.equal(errJson.id, null);
    assert.equal(errJson.error.code, -32029);

    // Separate client IP has its own bucket
    const otherIpRes = await makePost('198.51.100.11', 4);
    assert.equal(otherIpRes.status, 200);
  } finally {
    resetMcpRateLimiterForTests();
  }
});

test('wrangler.toml binds OPS_AGENT, EMAIL_AGENT, SQLite DO migration v1, and stays within 5 Workers Free crons', () => {
  const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /compatibility_flags = \["nodejs_compat"\]/);
  assert.match(wranglerToml, /name = "OPS_AGENT"/);
  assert.match(wranglerToml, /class_name = "OperationsAgent"/);
  assert.match(wranglerToml, /name = "EMAIL_AGENT"/);
  assert.match(wranglerToml, /class_name = "EmailNoticeAgent"/);
  assert.match(wranglerToml, /new_sqlite_classes = \["OperationsAgent", "EmailNoticeAgent"\]/);
  const cronsLine = wranglerToml.split(/\r?\n/).find((line) => line.startsWith('crons ='));
  assert.ok(cronsLine);
  const parsedCrons = JSON.parse(cronsLine.replace(/^crons\s*=\s*/, ''));
  assert.ok(parsedCrons.length <= 5);
});

test('agents.js: EmailNoticeAgent crash-recovery alarm includes attempts >= 0 and OperationsAgent retries pass timeoutMs: 25000', () => {
  const agentsSrc = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/agents.js'), 'utf8');
  assert.match(agentsSrc, /WHERE attempts >= 0 AND next_run_at <= \?/);
  assert.match(agentsSrc, /timeoutMs:\s*25000/);
});

test('OperationsAgent trips a 402 billing circuit-breaker without retrying and CRONS_PAUSED=1 skips scheduled dispatch', async () => {
  const prevFetch = globalThis.fetch;
  let upstreamHits = 0;
  let alertHits = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('hooks.example.test')) {
      alertHits += 1;
      return new Response('alerted', { status: 200 });
    }
    upstreamHits += 1;
    return new Response('Payment required DEPLOYMENT_DISABLED', { status: 402 });
  };

  try {
    const doCtx = createDurableObjectCtx();
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      ALERT_WEBHOOK_URL: 'https://hooks.example.test/alert',
    };
    const opsAgent = new OperationsAgent(doCtx, env);
    env.OPS_AGENT = createNamespace(opsAgent);

    // Emergency kill-switch skips scheduled dispatch cleanly
    const pausedCtx = createCtx();
    await worker.scheduled({ cron: '*/30 * * * *' }, { ...env, CRONS_PAUSED: '1' }, pausedCtx);
    await pausedCtx.flush();
    assert.equal(upstreamHits, 0);

    // First 402 trips breaker, alerts once, and queues zero retries
    const firstCtx = createCtx();
    await worker.scheduled({ cron: '*/30 * * * *' }, env, firstCtx);
    await firstCtx.flush();
    assert.equal(upstreamHits, 1);
    assert.equal(alertHits, 1);
    assert.equal(doCtx.db.prepare('SELECT COUNT(*) AS c FROM op_retry_queue').get().c, 0);

    // Subsequent dispatch while breaker is open skips upstream and does not spam alerts
    const secondRes = await opsAgent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
    }));
    assert.equal(secondRes.status, 503);
    const secondJson = await secondRes.json();
    assert.equal(secondJson.circuitBreakerOpen, true);
    assert.equal(upstreamHits, 1);
    assert.equal(alertHits, 1);

    const status = await (await worker.fetch(
      new Request('https://edge.perfectproperty.bid/agents/operations/status', {
        headers: { Authorization: 'Bearer op-secret' },
      }),
      env,
      createCtx(),
    )).json();
    assert.equal(status.circuitBreaker?.open, true);
    assert.equal(status.circuitBreaker?.status, 402);

    // wrangler.toml no longer hammers upstream every 5 minutes
    const wranglerToml = fs.readFileSync(path.resolve('cloudflare/property-crawl-edge/wrangler.toml'), 'utf8');
    assert.doesNotMatch(wranglerToml, /"\*\/5 \* \* \* \*"/);
    assert.match(wranglerToml, /"0 0,12 \* \* \*"/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Edge proxy never caches operator-token requests or upstream no-store responses, /mcp rejects traversal IDs, and EmailNoticeAgent preserves R2 recovery', async () => {
  const prevFetch = globalThis.fetch;
  const kvStore = new Map();
  let upstreamCalls = 0;
  globalThis.fetch = async (url) => {
    upstreamCalls += 1;
    const u = String(url);
    if (u.includes('/api/property-intelligence')) {
      return new Response(JSON.stringify({ secret: 'op-data' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(JSON.stringify({ listings: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  };

  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      API_ORIGIN: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'op-secret',
      EDGE_CACHE: {
        async get(k) { return kvStore.get(k) || null; },
        async put(k, v) { kvStore.set(k, v); },
      },
    };

    const res1 = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/listings?state=NJ', {
        headers: { 'x-scraper-admin-token': 'op-secret' },
      }),
      env,
      createCtx(),
    );
    assert.equal(res1.status, 200);
    assert.equal(kvStore.size, 0, 'x-scraper-admin-token must bypass edge KV/cache');

    const res2 = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/listings?state=NJ'),
      env,
      createCtx(),
    );
    assert.equal(res2.status, 200);
    assert.equal(upstreamCalls, 2);
    assert.equal(kvStore.size, 0, 'upstream Cache-Control: no-store must never write to EDGE_CACHE KV');

    const mcpTraversal = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_listing_dossier', arguments: { listingId: '..' } } }),
      }),
      env,
      createCtx(),
    );
    const mcpJson = await mcpTraversal.json();
    assert.equal(mcpJson.error?.code, -32602, 'path-traversal listingId ".." must be rejected');

    const doCtx = createDurableObjectCtx();
    const emailAgent = new EmailNoticeAgent(doCtx, {
      ...env,
      VAULT: {
        async get() { throw new Error('transient R2 error'); },
      },
    });
    emailAgent.ensureSchema();
    doCtx.db.exec(
      `INSERT INTO email_queue (id, r2_key, from_addr, to_addr, subject, raw_mime, attempts, max_attempts, next_run_at, last_error, created_at)
       VALUES ('eml_r2_retry', 'private/email-inbox/eml_r2_retry.eml', 'a@b.com', 'c@d.com', 'Notice', '', 1, 5, 1, 'prior', '2026-12-03T00:00:00Z')`,
    );
    await emailAgent.alarm();
    const queuedCount = doCtx.db.prepare('SELECT COUNT(*) AS c FROM email_queue WHERE id = ?').get('eml_r2_retry').c;
    const dlqCount = doCtx.db.prepare('SELECT COUNT(*) AS c FROM email_dlq WHERE id = ?').get('eml_r2_retry').c;
    assert.equal(queuedCount, 1, 'transient R2 read failure must keep notice queued for retry');
    assert.equal(dlqCount, 0, 'transient R2 read failure must not permanently DLQ the notice');

    // Wave A: high-cardinality bbox queries must not write unbounded EDGE_CACHE KV keys
    const mapRes = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/listings/map?bbox=-74.123,40.123,-73.123,41.123'),
      env,
      createCtx(),
    );
    assert.equal(mapRes.status, 200);
    assert.equal(kvStore.size, 0, '/api/listings/map bbox query must not churn EDGE_CACHE KV writes');

    // Wave A: /mcp must obey OPS_AGENT Vercel budget lock and block aggressive crawlers
    const crawlerMcp = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'AhrefsBot/7.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
      }),
      env,
      createCtx(),
    );
    assert.equal(crawlerMcp.status, 403);

    const blockedOpsEnv = {
      ...env,
      OPS_AGENT: createNamespace({
        async fetch(req) {
          if (new URL(req.url).pathname === '/vercel-budget/gate') {
            return Response.json({ ok: false, error: 'vercel_budget_cap_reached' }, { status: 503 });
          }
          return Response.json({ ok: true });
        },
      }),
    };
    const callsBeforeMcpLock = upstreamCalls;
    const lockedMcp = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'search_listings', arguments: { state: 'NJ' } } }),
      }),
      blockedOpsEnv,
      createCtx(),
    );
    const lockedMcpJson = await lockedMcp.json();
    assert.equal(upstreamCalls, callsBeforeMcpLock, '/mcp must not hit origin when OPS_AGENT budget gate blocks');
    assert.equal(lockedMcpJson.result?.isError, true);
    assert.equal(lockedMcpJson.result?.structuredContent?.error, 'vercel_budget_cap_reached');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('POST /edge/collect requires operator auth and forwards normalized batches to origin ingest-batch', async () => {
  const kvStore = new Map();
  const env = {
    ORIGIN_URL: 'https://api.example.com',
    API_ORIGIN: 'https://api.example.com',
    EDGE_SHARED_SECRET: 'edge-sec',
    SCRAPER_ADMIN_TOKEN: 'op-secret',
    EDGE_CACHE: {
      async get(key) { return kvStore.get(key) ?? null; },
      async put(key, val) { kvStore.set(key, val); },
    },
  };

  const unauthRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/collect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'detroit-dlba', maxRecords: 5 }),
    }),
    env,
    createCtx(),
  );
  assert.equal(unauthRes.status, 401);

  const prevFetch = globalThis.fetch;
  let capturedIngest = null;
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('services2.arcgis.com')) {
      return Response.json({
        features: [
          {
            attributes: {
              OBJECTID: 1,
              parcel_id: '01001234',
              name: '1234 Main St',
              inventory_status_socrata: 'Own It Now Structure For Sale',
              latitude: 42.3314,
              longitude: -83.0458,
            },
          },
        ],
        exceededTransferLimit: false,
      });
    }
    if (urlStr === 'https://api.example.com/api/scrapers/run') {
      const headers = new Headers(init.headers || {});
      capturedIngest = {
        edgeSecret: headers.get('x-edge-secret'),
        auth: headers.get('authorization'),
        body: JSON.parse(init.body),
      };
      return Response.json({
        status: 'completed',
        action: 'ingest-batch',
        source: 'detroit-dlba',
        accepted: capturedIngest.body.listings.length,
        rejected: 0,
      });
    }
    throw new Error(`Unexpected fetch URL in edge collect test: ${urlStr}`);
  };

  try {
    const res = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/edge/collect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer op-secret',
        },
        body: JSON.stringify({ source: 'detroit-dlba', maxRecords: 5 }),
      }),
      env,
      createCtx(),
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.source, 'detroit-dlba');
    assert.equal(json.collected, 1);
    assert.equal(json.ingested, 1);
    assert.equal(json.originStatus, 200);
    assert.equal(capturedIngest?.edgeSecret, 'edge-sec');
    assert.equal(capturedIngest?.auth, 'Bearer op-secret');
    assert.equal(capturedIngest?.body?.action, 'ingest-batch');
    assert.equal(capturedIngest?.body?.source, 'detroit-dlba');
    assert.equal(capturedIngest?.body?.listings?.length, 1);
    assert.equal(capturedIngest?.body?.listings?.[0]?.id, 'detroit-dlba-01001234');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('scheduled() with EDGE_NATIVE_COLLECT=1 runs edge collectors AND still dispatches next-slice without starving other sources', async () => {
  const dispatched = [];
  const kvStore = new Map();
  const env = {
    EDGE_NATIVE_COLLECT: '1',
    SCRAPER_ADMIN_TOKEN: 'op-secret',
    API_ORIGIN: 'https://api.example.com',
    EDGE_CACHE: {
      async get(k) { return kvStore.get(k) ?? null; },
      async put(k, v) { kvStore.set(k, v); },
    },
    OPS_AGENT: {
      idFromName: () => 'id-1',
      get: () => ({
        async fetch(req, init) {
          const u = new URL(typeof req === 'string' ? req : req.url);
          if (u.pathname === '/dispatch') {
            const body = init?.body ? JSON.parse(init.body) : await req.json();
            dispatched.push(body.action);
          }
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('services2.arcgis.com') || urlStr.includes('meckags.') || urlStr.includes('egis.hud.gov')) {
      return Response.json({ features: [], exceededTransferLimit: false });
    }
    if (urlStr.includes('servicelinkauction.com')) {
      return Response.json({ data: [], continuationToken: null });
    }
    return Response.json({ ok: true, accepted: 0 });
  };
  try {
    const ctx = createCtx();
    await worker.scheduled({ cron: '0 0,12 * * *' }, env, ctx);
    await ctx.flush();
    assert.deepEqual(dispatched, ['next-slice']);

    // 0 6,18 * * * dispatches next-slice without invoking edge collectors
    let edgeCalledOnOffPeak = false;
    globalThis.fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input.url;
      if (urlStr.includes('arcgis.com') || urlStr.includes('meckags.') || urlStr.includes('egis.hud.gov') || urlStr.includes('servicelinkauction.com')) {
        edgeCalledOnOffPeak = true;
      }
      return Response.json({ ok: true });
    };
    const ctxOffPeak = createCtx();
    await worker.scheduled({ cron: '0 6,18 * * *' }, env, ctxOffPeak);
    await ctxOffPeak.flush();
    assert.equal(edgeCalledOnOffPeak, false);
    assert.deepEqual(dispatched, ['next-slice', 'next-slice']);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('edge collectors respect OPS_AGENT budget gate, do not advance KV cursor on dryRun or 502, and map Mecklenburg/HUD/ServiceLink fields', async () => {
  const { collectMecklenburgTax, collectHud, collectServiceLink, runEdgeCollection } = await import('../../cloudflare/property-crawl-edge/edge-collectors.js');
  const kvStore = new Map();
  const makeKv = () => ({
    async get(k) { return kvStore.has(k) ? JSON.parse(kvStore.get(k)) : null; },
    async put(k, v) { kvStore.set(k, v); },
  });

  // Mecklenburg field parity (amt_totalvalue, num_bedrooms, cnt_fullbaths)
  const meckOut = await collectMecklenburgTax({
    maxRecords: 5,
    fetchImpl: async () => Response.json({
      features: [{ attributes: { objectid: 42, parcel_id: '07123456', situs: '100 Tryon St', po_name: 'CHARLOTTE', zip: '28202', amt_totalvalue: 250000, num_bedrooms: 3, cnt_fullbaths: 2, attorney: 'K&L', doc_path: 'https://meck.gov/doc 1.pdf' } }],
    }),
  });
  assert.equal(meckOut.listings.length, 1);
  assert.equal(meckOut.listings[0].assessed, 250000);
  assert.equal(meckOut.listings[0].beds, 3);
  assert.equal(meckOut.listings[0].baths, 2);
  assert.equal(meckOut.listings[0].auctionProgram, 'Tax Foreclosure (K&L)');
  assert.equal(meckOut.listings[0].provenance.sourceFacts.documents[0].url, 'https://meck.gov/doc%201.pdf');

  // HUD nationwide default scope (no STATE_CODE restriction) + explicit states override + outSR=4326
  let hudUrl = '';
  const hudOut = await collectHud({
    maxRecords: 5,
    fetchImpl: async (u) => {
      hudUrl = u;
      return Response.json({
        features: [
          { attributes: { OBJECTID: 9, CASE_STEP_NUMBER: 6, CASE_NUM: '381-123456', ADDRESS: '55 Main St', CITY: 'Newark', STATE_CODE: 'NJ', DISPLAY_ZIP_CODE: '7102', MAP_LATITUDE: 40.73, MAP_LONGITUDE: -74.17 } },
          { attributes: { OBJECTID: 10, CASE_STEP_NUMBER: 6, CASE_NUM: '495-123456', ADDRESS: '101 Alamo Plaza', CITY: 'San Antonio', STATE_CODE: 'TX', DISPLAY_ZIP_CODE: '78205', MAP_LATITUDE: 29.42, MAP_LONGITUDE: -98.49 } },
        ],
      });
    },
  });
  assert.match(hudUrl, /outSR=4326/);
  assert.doesNotMatch(hudUrl, /STATE_CODE/);
  assert.equal(hudOut.listings.length, 2);
  assert.equal(hudOut.listings[0].zip, '07102');
  assert.equal(hudOut.listings[1].state, 'TX');

  let hudScopedUrl = '';
  const hudScopedOut = await collectHud({
    maxRecords: 5,
    states: ['OH', 'NJ'],
    fetchImpl: async (u) => {
      hudScopedUrl = u;
      return Response.json({
        features: [{ attributes: { OBJECTID: 9, CASE_STEP_NUMBER: 6, CASE_NUM: '381-123456', ADDRESS: '55 Main St', CITY: 'Newark', STATE_CODE: 'NJ', DISPLAY_ZIP_CODE: '7102', MAP_LATITUDE: 40.73, MAP_LONGITUDE: -74.17 } }],
      });
    },
  });
  assert.match(hudScopedUrl, /STATE_CODE\+IN\+%28%27OH%27%2C%27NJ%27%29|STATE_CODE%20IN/);
  assert.equal(hudScopedOut.listings.length, 1);

  // HUD failover to services.arcgis.com when egis.hud.gov returns HTTP 526
  const hudFailoverUrls = [];
  const hudFailoverOut = await collectHud({
    maxRecords: 5,
    fetchImpl: async (u) => {
      hudFailoverUrls.push(u);
      if (String(u).includes('egis.hud.gov')) {
        return new Response('SSL handshake failed', { status: 526 });
      }
      return Response.json({
        features: [{ attributes: { OBJECTID: 12, CASE_STEP_NUMBER: 6, CASE_NUM: '011-662347', ADDRESS: '2220 E Tuscaloosa', CITY: 'Gadsden', STATE_CODE: 'OH', DISPLAY_ZIP_CODE: '43215', MAP_LATITUDE: 39.96, MAP_LONGITUDE: -82.99 } }],
      });
    },
  });
  assert.equal(hudFailoverUrls.length, 2);
  assert.match(hudFailoverUrls[0], /egis\.hud\.gov/);
  assert.match(hudFailoverUrls[1], /services\.arcgis\.com\/VTyQ9soqVukalItT\/arcgis\/rest\/services\/SF_REO\/FeatureServer\/0\/query/);
  assert.equal(hudFailoverOut.listings.length, 1);
  assert.match(hudFailoverOut.listings[0].sourceUrl, /services\.arcgis\.com\/VTyQ9soqVukalItT\/arcgis\/rest\/services\/SF_REO\/FeatureServer\/0\/query/);

  // ServiceLink interiorSqFt, raw notice, websiteUrl, truncated
  const slOut = await collectServiceLink({
    maxRecords: 5,
    fetchImpl: async () => Response.json({
      data: [{ listingId: 'SL12345678', auctionProgram: 'REO', propertyInfo: { address: '10 Oak Rd', city: 'Akron', state: 'OH', postalCode: '44301', interiorSqFt: 1450, bedrooms: 0, fullBathrooms: 1, websiteUrl: 'https://www.servicelinkauction.com/property-details/sl12345678' } }],
      continuationToken: 'tok-next',
    }),
  });
  assert.equal(slOut.listings.length, 1);
  assert.equal(slOut.listings[0].sqft, 1450);
  assert.equal(slOut.listings[0].beds, 0);
  assert.equal(slOut.listings[0].sourceUrl, 'https://www.servicelinkauction.com/property-details/sl12345678');
  assert.ok(slOut.listings[0].raw.length >= 20);
  assert.equal(slOut.truncated, true);

  // dryRun does not advance KV cursor; origin 502 does not advance KV cursor
  const dlbaMockFetch = async (u) => {
    if (String(u).includes('services2.arcgis.com')) {
      return Response.json({
        features: [{ attributes: { OBJECTID: 1, parcel_id: '01009999', name: '999 Oak St', inventory_status_socrata: 'Own It Now Structure For Sale', latitude: 42.33, longitude: -83.04 } }],
        exceededTransferLimit: true,
      });
    }
    return Response.json({ error: 'origin down' }, { status: 502 });
  };
  await runEdgeCollection({ source: 'detroit-dlba', maxRecords: 1, dryRun: true, env: { EDGE_CACHE: makeKv() }, fetchImpl: dlbaMockFetch });
  assert.equal(kvStore.has('edge_collect_cursor:detroit-dlba'), false);
  const failedOrigin = await runEdgeCollection({ source: 'detroit-dlba', maxRecords: 1, env: { EDGE_CACHE: makeKv(), SCRAPER_ADMIN_TOKEN: 'tok' }, fetchImpl: dlbaMockFetch });
  assert.equal(failedOrigin.ok, false);
  assert.equal(kvStore.has('edge_collect_cursor:detroit-dlba'), false);

  // OPS_AGENT budget gate blocks origin ingest-batch when cap reached
  const blockedRes = await runEdgeCollection({
    source: 'detroit-dlba',
    maxRecords: 1,
    env: {
      EDGE_CACHE: makeKv(),
      SCRAPER_ADMIN_TOKEN: 'tok',
      OPS_AGENT: {
        idFromName: () => 'id-1',
        get: () => ({ async fetch() { return Response.json({ ok: false, error: 'vercel_budget_cap_reached' }, { status: 503 }); } }),
      },
    },
    fetchImpl: async () => Response.json({
      features: [{ attributes: { OBJECTID: 1, parcel_id: '01009999', name: '999 Oak St', inventory_status_socrata: 'Own It Now Structure For Sale', latitude: 42.33, longitude: -83.04 } }],
    }),
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.status, 503);
  assert.equal(blockedRes.error, 'vercel_budget_cap_reached');
});

test('scheduled() with EDGE_BACKUP_PG=1 on 45 3 * * * dispatches both prune and backup-pg', async () => {
  const dispatched = [];
  const env = {
    EDGE_BACKUP_PG: '1',
    SCRAPER_ADMIN_TOKEN: 'op-secret',
    OPS_AGENT: {
      idFromName: () => 'id-1',
      get: () => ({
        async fetch(req, init) {
          const u = new URL(typeof req === 'string' ? req : req.url);
          if (u.pathname === '/dispatch') {
            const body = init?.body ? JSON.parse(init.body) : await req.json();
            dispatched.push(body.action);
          }
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const ctx = createCtx();
  await worker.scheduled({ cron: '45 3 * * *' }, env, ctx);
  await ctx.flush();
  assert.deepEqual(dispatched, ['prune', 'backup-pg']);
});

test('Cloudflare edge worker caches /api/health (900s), public analytics routes, ignores auth cookies on public GETs, and keeps /api/watchlist uncached', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  const mockCache = createMockCache();
  globalThis.caches = { default: mockCache };
  const kvStore = new Map();
  let upstreamCalls = 0;

  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', Vary: 'Accept-Encoding' },
    });
  };

  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      EDGE_CACHE: {
        async get(k, opts) {
          const val = kvStore.get(k);
          if (!val) return null;
          return opts?.type === 'json' ? JSON.parse(val.body) : val.body;
        },
        async put(k, body, opts) { kvStore.set(k, { body, opts }); },
      },
    };

    // 1. /api/health caches with s-maxage=900, stale-while-revalidate=3600, kvTtl=900
    const ctxH = createCtx();
    const healthMiss = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/health'), env, ctxH);
    await ctxH.flush();
    assert.equal(healthMiss.headers.get('X-Edge-Cache'), 'MISS');
    assert.equal(healthMiss.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=900, stale-while-revalidate=3600');
    assert.equal(kvStore.get('edge_api:/api/health')?.opts?.expirationTtl, 900);

    const healthHit = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/health'), env, createCtx());
    assert.equal(healthHit.headers.get('X-Edge-Cache'), 'HIT');

    // 2. Public analytics paths cache with s-maxage=3600, stale-while-revalidate=43200, kvTtl=3600
    const publicPaths = [
      '/api/listings/123/assessor',
      '/api/watchlist/123/comps',
      '/api/enrichment/pk-1',
      '/api/neighborhoods',
      '/api/neighborhoods/zip/10001',
      '/api/auction-calendar',
    ];
    for (const p of publicPaths) {
      const ctxP = createCtx();
      const miss = await worker.fetch(new Request(`https://edge.perfectproperty.bid${p}`), env, ctxP);
      await ctxP.flush();
      assert.equal(miss.headers.get('X-Edge-Cache'), 'MISS', `${p} should MISS first`);
      assert.equal(miss.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=3600, stale-while-revalidate=43200');
      assert.equal(kvStore.get(`edge_api:${p}`)?.opts?.expirationTtl, 604800);
      assert.equal(JSON.parse(kvStore.get(`edge_api:${p}`).body).staleAfterMs, 3600_000);
      const hit = await worker.fetch(new Request(`https://edge.perfectproperty.bid${p}`), env, createCtx());
      assert.equal(hit.headers.get('X-Edge-Cache'), 'HIT', `${p} should HIT second`);
    }

    // 3. Private /api/watchlist remains uncached
    const callsBeforeWatchlist = upstreamCalls;
    const wl1 = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/watchlist'), env, createCtx());
    const wl2 = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/watchlist'), env, createCtx());
    assert.equal(wl1.headers.get('X-Edge-Cache'), null);
    assert.equal(wl2.headers.get('X-Edge-Cache'), null);
    assert.equal(upstreamCalls, callsBeforeWatchlist + 2);

    // 4. Auth cookies do NOT bypass cache on 100% public GETs, while Authorization header DOES
    const ctxCookie = createCtx();
    const pubWithCookie = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/sources', {
        headers: { cookie: 'pp_watchlist=a; pp_member=b; pp_session=c; pp_workspace=d' },
      }),
      env,
      ctxCookie,
    );
    await ctxCookie.flush();
    assert.equal(pubWithCookie.headers.get('X-Edge-Cache'), 'MISS');

    const pubWithCookieHit = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/sources', {
        headers: { cookie: 'pp_session=xyz' },
      }),
      env,
      createCtx(),
    );
    assert.equal(pubWithCookieHit.headers.get('X-Edge-Cache'), 'HIT');

    const callsBeforeAuth = upstreamCalls;
    const pubWithAuth = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/sources', {
        headers: { authorization: 'Bearer tok' },
      }),
      env,
      createCtx(),
    );
    assert.equal(pubWithAuth.headers.get('X-Edge-Cache'), null);
    assert.equal(upstreamCalls, callsBeforeAuth + 1);

    // 5. Cookie-varying /api/property-intelligence bypasses Edge cache when auth cookies are present
    const ctxPiAnon = createCtx();
    const piAnon = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/property-intelligence?listingId=L1'),
      env,
      ctxPiAnon,
    );
    await ctxPiAnon.flush();
    assert.equal(piAnon.headers.get('X-Edge-Cache'), 'MISS');

    const callsBeforePiCookie = upstreamCalls;
    const piWithCookie = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/api/property-intelligence?listingId=L1', {
        headers: { cookie: 'pp_session=op-sess' },
      }),
      env,
      createCtx(),
    );
    assert.equal(piWithCookie.headers.get('X-Edge-Cache'), null);
    assert.equal(upstreamCalls, callsBeforePiCookie + 1);
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('Cloudflare edge worker serves STALE-KV-HIT on upstream 402 and defaults 402 breaker cooldown to 6 hours', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  globalThis.caches = { default: createMockCache() };

  const kvStore = new Map();
  kvStore.set(
    'edge_api:/api/listings?limit=5',
    JSON.stringify({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ listings: [{ id: 'cached-1' }] }),
      cachedAt: Date.now() - 120_000,
      staleAfterMs: 60_000,
    }),
  );

  globalThis.fetch = async () => new Response('Payment required DEPLOYMENT_DISABLED', { status: 402 });

  try {
    const env = {
      ORIGIN_URL: 'https://property-crawl-api.vercel.app',
      SCRAPER_ADMIN_TOKEN: 'edge-tok',
      EDGE_CACHE: {
        async get(key) {
          const raw = kvStore.get(key);
          return raw ? JSON.parse(raw) : null;
        },
        async put(key, value) {
          kvStore.set(key, value);
        },
      },
    };

    const res = await worker.fetch(new Request('https://edge.perfectproperty.bid/api/listings?limit=5'), env, createCtx());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Edge-Cache'), 'STALE-KV-HIT');
    assert.match(res.headers.get('Warning') || '', /110/);
    const json = await res.json();
    assert.equal(json.listings[0].id, 'cached-1');

    const db = new DatabaseSync(':memory:');
    const ops = new OperationsAgent(
      {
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
          async setAlarm() {},
        },
      },
      env,
    );
    const beforeMs = Date.now();
    const dispatch = await ops.fetch(
      new Request('https://internal/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
      }),
    );
    assert.equal(dispatch.status, 503);
    const body = await dispatch.json();
    assert.equal(body.circuitBreakerTripped, true);
    assert.ok(body.pausedUntil >= beforeMs + 6 * 60 * 60_000 - 5_000, 'default 402 breaker cooldown should be 6h');
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});
