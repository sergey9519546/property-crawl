import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import worker, { OperationsAgent } from '../cloudflare/property-crawl-edge/worker.js';
import {
  DAILY_FREE_BROWSER_BUDGET_MS,
  MAX_SINGLE_RENDER_MS,
  validateBrowserRenderUrl,
  renderPublicPage,
} from '../cloudflare/property-crawl-edge/browser-render.js';

function createCtx() {
  const pending = [];
  return {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.allSettled(pending);
    },
  };
}

function createDurableObjectCtx() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    storage: {
      sql: {
        exec(query, ...params) {
          if (params.length === 0 && /;\s*\S/.test(query)) {
            db.exec(query);
            return { toArray: () => [] };
          }
          const stmt = db.prepare(query);
          if (/^\s*SELECT\b/i.test(query)) {
            return { toArray: () => stmt.all(...params) };
          }
          stmt.run(...params);
          return { toArray: () => [] };
        },
      },
      async setAlarm() {},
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

test('validateBrowserRenderUrl enforces HTTPS, strips credentials, and blocks SSRF targets', () => {
  assert.deepEqual(validateBrowserRenderUrl('https://example.com/auction/123'), {
    ok: true,
    url: 'https://example.com/auction/123',
  });

  const rejected = [
    '',
    'not-a-url',
    'http://example.com/auction',
    'ftp://example.com/file',
    'https://user:pass@example.com/auction',
    'https://user@example.com/auction',
    'https://localhost/admin',
    'https://api.localhost/admin',
    'https://printer.local/status',
    'https://metadata.internal/latest',
    'https://0.0.0.0/',
    'https://127.0.0.1/',
    'https://10.20.30.40/',
    'https://100.64.0.1/',
    'https://100.127.255.254/',
    'https://169.254.169.254/latest/meta-data/',
    'https://172.16.0.1/',
    'https://172.31.255.254/',
    'https://192.168.1.1/',
    'https://[::1]/',
    'https://[fc00::1]/',
    'https://[fd12:3456::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:169.254.169.254]/',
  ];

  for (const candidate of rejected) {
    const res = validateBrowserRenderUrl(candidate);
    assert.equal(res.ok, false, `Expected rejection for ${candidate}`);
  }
});

test('Edge /edge/render and /edge/render/budget gate operator auth (503/401) and fail closed when BROWSER is unbound', async () => {
  const doCtx = createDurableObjectCtx();
  const baseEnv = {
    ORIGIN_URL: 'https://property-crawl-api.vercel.app',
  };
  const opsAgent = new OperationsAgent(doCtx, baseEnv);
  baseEnv.OPS_AGENT = createNamespace(opsAgent);

  // /health reports browserRenderBound=false when env.BROWSER is absent
  const healthUnbound = await (await worker.fetch(
    new Request('https://edge.perfectproperty.bid/health'),
    baseEnv,
    createCtx(),
  )).json();
  assert.equal(healthUnbound.browserRenderBound, false);

  // 503 when operator token is not configured
  const unconfiguredBudget = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render/budget'),
    baseEnv,
    createCtx(),
  );
  assert.equal(unconfiguredBudget.status, 503);

  const unconfiguredRender = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    }),
    baseEnv,
    createCtx(),
  );
  assert.equal(unconfiguredRender.status, 503);

  // 401 when operator token is missing or wrong
  const authedEnv = { ...baseEnv, SCRAPER_ADMIN_TOKEN: 'op-secret' };
  const missingAuthBudget = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render/budget'),
    authedEnv,
    createCtx(),
  );
  assert.equal(missingAuthBudget.status, 401);

  const wrongAuthRender = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://example.com' }),
    }),
    authedEnv,
    createCtx(),
  );
  assert.equal(wrongAuthRender.status, 401);

  // 400 on SSRF URL even when authorized
  const ssrfRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer op-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://169.254.169.254/latest/meta-data/' }),
    }),
    authedEnv,
    createCtx(),
  );
  assert.equal(ssrfRes.status, 400);

  // 503 fail-closed when env.BROWSER is absent
  const unboundRenderRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer op-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://example.com/listing/1' }),
    }),
    authedEnv,
    createCtx(),
  );
  assert.equal(unboundRenderRes.status, 503);
  const unboundBody = await unboundRenderRes.json();
  assert.equal(unboundBody.error, 'browser_binding_unavailable');

  // Direct renderPublicPage fail-closed check
  const directUnbound = await renderPublicPage({}, { url: 'https://example.com/listing/1' });
  assert.equal(directUnbound.ok, false);
  assert.equal(directUnbound.status, 503);
  assert.equal(directUnbound.error, 'browser_binding_unavailable');
});

test('Edge /edge/render enforces strict 480_000ms/day budget (429) and clamps single render timeout', async () => {
  assert.equal(DAILY_FREE_BROWSER_BUDGET_MS, 480_000);
  assert.equal(MAX_SINGLE_RENDER_MS, 20_000);

  const doCtx = createDurableObjectCtx();
  let browserCalls = 0;
  const env = {
    ORIGIN_URL: 'https://property-crawl-api.vercel.app',
    SCRAPER_ADMIN_TOKEN: 'op-secret',
    BROWSER: {
      async fetch(endpoint, init) {
        browserCalls += 1;
        assert.equal(endpoint, 'https://browser.internal/content');
        const payload = JSON.parse(String(init.body));
        assert.equal(payload.waitUntil, 'domcontentloaded');
        return new Response(`<html><body>Rendered ${payload.url}</body></html>`, { status: 200 });
      },
    },
  };
  const opsAgent = new OperationsAgent(doCtx, env);
  env.OPS_AGENT = createNamespace(opsAgent);

  // /health reports browserRenderBound=true
  const healthBound = await (await worker.fetch(
    new Request('https://edge.perfectproperty.bid/health'),
    env,
    createCtx(),
  )).json();
  assert.equal(healthBound.browserRenderBound, true);

  // 24 requests with timeoutMs=99_999 (clamped to 20_000ms each) consume exactly 480_000ms
  for (let i = 0; i < 24; i += 1) {
    const res = await worker.fetch(
      new Request('https://edge.perfectproperty.bid/edge/render', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer op-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          url: `https://example.com/sale/${i}`,
          timeoutMs: 99_999,
          maxChars: 28,
        }),
      }),
      env,
      createCtx(),
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.html.length, 28);
  }
  assert.equal(browserCalls, 24);

  const budgetRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render/budget', {
      headers: { Authorization: 'Bearer op-secret' },
    }),
    env,
    createCtx(),
  );
  assert.equal(budgetRes.status, 200);
  const budget = await budgetRes.json();
  assert.equal(budget.budgetMs, 480_000);
  assert.equal(budget.usedMs, 480_000);
  assert.equal(budget.remainingMs, 0);
  assert.equal(budget.requests, 24);

  // 25th request must fail with 429 and NOT invoke env.BROWSER.fetch
  const exhaustedRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/render', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer op-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://example.com/sale/25', timeoutMs: 1 }),
    }),
    env,
    createCtx(),
  );
  assert.equal(exhaustedRes.status, 429);
  const exhaustedBody = await exhaustedRes.json();
  assert.equal(exhaustedBody.ok, false);
  assert.equal(exhaustedBody.error, 'daily_browser_budget_exceeded');
  assert.equal(exhaustedBody.usedMs, 480_000);
  assert.equal(exhaustedBody.remainingMs, 0);
  assert.equal(browserCalls, 24);
});
