import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const {
  createAccountService,
  createFileBackend,
  generateAccessCode,
  normalizeAccessCode,
} = require('../server/accounts/store');
const { createAccountsHandler } = require('../server/routes/accounts');
const { notifyHuntWebhook } = require('../server/delivery/webhook-notify');
const {
  signHuntFeedToken,
  verifyHuntFeedToken,
  renderHuntAtomXml,
} = require('../server/delivery/hunt-feed');
const { createHuntsHandler } = require('../server/routes/hunts');
const { createHunt } = require('../server/intelligence/hunts');
const { captureException } = require('../server/telemetry/sentry');

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    rawBody: null,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.rawBody = payload; return this; },
  };
  return res;
}

function makeSqliteSql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      const isSelect = /^\s*SELECT/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

test('Piece 1: salted scrypt password registration, login, and anti-takeover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-trackc-pw-'));
  try {
    const filePath = path.join(dir, 'accounts.json');
    const backend = createFileBackend(filePath);
    const service = createAccountService({ backend, now: () => Date.now() });

    const created = await service.registerWithPassword('Buyer@Example.com', 'supersecret123');
    assert.equal(created.email, 'buyer@example.com');
    assert.equal(created.entitled, false);

    // Raw file must never store plaintext password
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    assert.equal(rawDisk.includes('supersecret123'), false);

    // Duplicate registration refused (409)
    await assert.rejects(
      () => service.registerWithPassword('buyer@example.com', 'anotherpass999'),
      (err) => err.code === 'ACCOUNT_ALREADY_EXISTS' && err.status === 409,
    );

    // Short password refused (400)
    await assert.rejects(
      () => service.registerWithPassword('other@example.com', 'short'),
      (err) => err.code === 'ACCOUNT_PASSWORD_INVALID' && err.status === 400,
    );

    // Correct password authenticates
    const loggedIn = await service.authenticateWithPassword('buyer@example.com', 'supersecret123');
    assert.equal(loggedIn.id, created.id);

    // Wrong password rejected (401)
    await assert.rejects(
      () => service.authenticateWithPassword('buyer@example.com', 'wrongpassword'),
      (err) => err.code === 'ACCOUNT_CREDENTIALS_INVALID' && err.status === 401,
    );

    // Magic-link account cannot be overwritten via password-register (409)
    const { token } = await service.issueLoginToken('magic@example.com');
    await service.consumeLoginToken(token);
    await assert.rejects(
      () => service.registerWithPassword('magic@example.com', 'takeoverAttempt1'),
      (err) => err.code === 'ACCOUNT_ALREADY_EXISTS' && err.status === 409,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Piece 2: single-use Founding Beta Pro access codes & HTTP routes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-trackc-codes-'));
  try {
    const filePath = path.join(dir, 'accounts.json');
    const backend = createFileBackend(filePath);
    const service = createAccountService({ backend, now: () => Date.now() });
    const handler = createAccountsHandler({
      service,
      env: { SCRAPER_ADMIN_TOKEN: 'op-secret-token-123456' },
    });

    const sample = generateAccessCode('pro');
    assert.match(sample, /^PP-PRO-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(normalizeAccessCode(`  ${sample.toLowerCase()}  `), sample);

    // Register via HTTP route
    const regRes = mockRes();
    await handler(
      { method: 'POST', headers: { authorization: 'Bearer op-secret-token-123456' }, body: { email: 'pro@example.com', password: 'password123' } },
      regRes,
      new URL('http://localhost/api/accounts/password-register'),
    );
    assert.equal(regRes.statusCode, 201);
    const accountId = regRes.body.account.id;

    // Mint access code via HTTP route
    const mintRes = mockRes();
    await handler(
      { method: 'POST', headers: { authorization: 'Bearer op-secret-token-123456' }, body: { tier: 'pro', durationDays: 180, note: 'beta' } },
      mintRes,
      new URL('http://localhost/api/accounts/access-codes/mint'),
    );
    assert.equal(mintRes.statusCode, 201);
    const mintedCode = mintRes.body.code;
    assert.match(mintedCode, /^PP-PRO-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // Plaintext code is NOT stored on disk
    assert.equal(fs.readFileSync(filePath, 'utf8').includes(mintedCode), false);

    // Redeem code via HTTP route
    const redeemRes = mockRes();
    await handler(
      { method: 'POST', headers: { authorization: 'Bearer op-secret-token-123456' }, body: { accountId, code: mintedCode } },
      redeemRes,
      new URL('http://localhost/api/accounts/access-codes/redeem'),
    );
    assert.equal(redeemRes.statusCode, 200);
    assert.equal(redeemRes.body.account.entitled, true);
    assert.equal(redeemRes.body.account.billingTier, 'pro');

    // Double redeem fails with 409
    const reuseRes = mockRes();
    await handler(
      { method: 'POST', headers: { authorization: 'Bearer op-secret-token-123456' }, body: { accountId, code: mintedCode } },
      reuseRes,
      new URL('http://localhost/api/accounts/access-codes/redeem'),
    );
    assert.equal(reuseRes.statusCode, 409);

    // Direct email grant works
    const granted = await service.grantEntitlementByEmail('vip@example.com', { tier: 'desk', durationDays: 90 });
    assert.equal(granted.entitled, true);
    assert.equal(granted.billingTier, 'desk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Piece 3: Discord/Slack webhook payload formatting and signed Atom RSS hunt feed', async () => {
  let capturedBody = null;
  const result = await notifyHuntWebhook(
    { id: 'hunt_000000000000000000000001', name: 'Miami <Foreclosures>', webhookUrl: 'https://hooks.example.com/webhook' },
    {
      baselineCreated: false,
      evaluatedAt: '2026-11-29T10:00:00Z',
      counts: { newMatch: 1, materialChange: 0 },
      newEvents: [
        {
          id: 'evt_1',
          type: 'new_match',
          listingId: 'lst_1',
          address: '123 Ocean Dr, Miami, FL',
          sourceId: 'sheriff',
          sourceUrl: 'https://example.com/listing/1',
          observedAt: '2026-11-29T10:00:00Z',
          message: 'Matched openingBid <= 250000',
        },
      ],
    },
    {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return { status: 200, ok: true, headers: { get: () => '' }, text: async () => 'ok' };
      },
    },
  );
  assert.equal(result.sent, true);
  assert.equal(typeof capturedBody.content, 'string');
  assert.equal(typeof capturedBody.text, 'string');
  assert.match(capturedBody.content, /Miami <Foreclosures>/);
  assert.equal(capturedBody.event, 'hunt.changes');
  assert.equal(capturedBody.changes.length, 1);

  // Atom XML & HMAC token verification
  const secret = 'feed-secret-test-key';
  const huntId = 'hunt_000000000000000000000001';
  const token = signHuntFeedToken(huntId, secret);
  assert.equal(verifyHuntFeedToken(huntId, token, secret), true);
  assert.equal(verifyHuntFeedToken(huntId, 'deadbeef'.repeat(4), secret), false);

  const xml = renderHuntAtomXml({
    hunt: { id: huntId, name: 'NJ & PA <Sheriff>' },
    events: [{ id: 'ev_1', type: 'new_match', listingId: 'sl-1', address: '456 Oak & Pine', observedAt: '2026-11-29T10:00:00Z' }],
    origin: 'https://perfectproperty.bid',
  });
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.match(xml, /NJ &amp; PA &lt;Sheriff&gt;/);
  assert.match(xml, /456 Oak &amp; Pine/);

  // Route handler check with file hunt store
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-trackc-feed-'));
  try {
    const filePath = path.join(dir, 'hunts.json');
    const hunt = createHunt(
      { name: 'Test Feed Hunt', criteria: { mode: 'all', rules: [{ field: 'state', operator: 'eq', value: 'FL' }] } },
      { filePath },
    );
    const huntsHandler = createHuntsHandler({
      filePath,
      env: { SCRAPER_ADMIN_TOKEN: 'op-secret-token-123456', HUNT_FEED_SECRET: secret },
    });
    const validToken = signHuntFeedToken(hunt.id, secret);

    const okRes = mockRes();
    await huntsHandler(
      { method: 'GET', headers: {} },
      okRes,
      new URL(`http://localhost/api/hunts/${hunt.id}/feed?token=${validToken}`),
    );
    assert.equal(okRes.statusCode, 200);
    assert.match(okRes.headers['content-type'], /application\/atom\+xml/);
    assert.match(okRes.rawBody, /Test Feed Hunt/);

    const badRes = mockRes();
    await huntsHandler(
      { method: 'GET', headers: {} },
      badRes,
      new URL(`http://localhost/api/hunts/${hunt.id}/feed?token=${'0'.repeat(32)}`),
    );
    assert.equal(badRes.statusCode, 401);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Piece 4: ListingMedia exposes 1-click Street View deep link in fallback branches', () => {
  const mediaSrc = fs.readFileSync(path.join(ROOT, 'src/components/listings/listing-media.tsx'), 'utf8');
  assert.equal(mediaSrc.includes('streetViewLaunchUrl(address, null, { lat, lng })'), true);
  assert.equal(mediaSrc.includes('href={streetViewLaunchUrl(address, null, { lat, lng })}'), true);
  assert.equal(mediaSrc.includes('streetView.status === "unavailable" || canMap'), true);
});

test('Piece 5: Cloudflare edge error sink DO storage, worker auth, and Sentry fallback', async () => {
  const { OperationsAgent } = await import('../cloudflare/property-crawl-edge/agents.js');
  const { default: worker } = await import('../cloudflare/property-crawl-edge/worker.js');

  const sql = makeSqliteSql();
  const state = {
    storage: {
      sql,
      async setAlarm() {},
    },
  };
  const agent = new OperationsAgent(state, { EDGE_SHARED_SECRET: 'edge-secret-123' });

  // Record 105 errors to verify 100-row cap
  for (let i = 0; i < 105; i += 1) {
    const res = await agent.fetch(new Request('https://internal/telemetry/error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: `evt_${i}`, level: 'error', source: 'api', errorType: 'Error', message: `err ${i}` }),
    }));
    assert.equal(res.status, 201);
  }
  const listRes = await agent.fetch(new Request('https://internal/telemetry/errors?limit=100'));
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.count, 100);
  assert.equal(listData.errors[0].eventId, 'evt_104');

  // Worker rejects unauthenticated POST /edge/telemetry/error and accepts x-edge-secret
  const env = {
    EDGE_SHARED_SECRET: 'edge-secret-123',
    SCRAPER_ADMIN_TOKEN: 'op-secret-123',
    OPS_AGENT: {
      idFromName: () => 'global',
      get: () => ({
        fetch: (u, init) => agent.fetch(u instanceof Request ? u : new Request(u, init)),
      }),
    },
  };
  const unauthRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/telemetry/error', { method: 'POST', body: '{}' }),
    env,
  );
  assert.equal(unauthRes.status, 401);

  const authPostRes = await worker.fetch(
    new Request('https://edge.perfectproperty.bid/edge/telemetry/error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-edge-secret': 'edge-secret-123' },
      body: JSON.stringify({ eventId: 'evt_worker_1', message: 'worker sink ok' }),
    }),
    env,
  );
  assert.equal(authPostRes.status, 201);

  // Sentry captureException falls back to edge sink when SENTRY_DSN is unset
  let forwardedPayload = null;
  const sinkResult = await captureException(new Error('DB failure user@example.com'), {
    dsn: '',
    edgeSinkUrl: 'https://edge.perfectproperty.bid/edge/telemetry/error',
    edgeSecret: 'edge-secret-123',
    fetch: async (_url, init) => {
      forwardedPayload = JSON.parse(init.body);
      return { ok: true, status: 201 };
    },
  });
  assert.equal(sinkResult.sent, true);
  assert.equal(sinkResult.transport, 'cloudflare-edge-sink');
  assert.equal(forwardedPayload.message.includes('user@example.com'), false);
  assert.match(forwardedPayload.message, /\[Filtered\]/);
});

test('Piece 6: OperationsAgent skips retry storm on next-slice HTTP 504 and SavedHunts surfaces Atom RSS feed', async () => {
  const { OperationsAgent } = await import('../cloudflare/property-crawl-edge/agents.js');
  const sql = makeSqliteSql();
  const agent = new OperationsAgent(
    { storage: { sql, async setAlarm() {} } },
    { SCRAPER_ADMIN_TOKEN: 'op-secret-123', API_ORIGIN: 'https://api.example.com' },
  );
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('timeout', { status: 504 });
  try {
    const res = await agent.fetch(new Request('https://internal/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'next-slice', payload: { action: 'next-slice' } }),
    }));
    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.queuedForRetry, false);
    assert.equal(body.reason, 'vercel_timeout_no_retry_storm');
  } finally {
    globalThis.fetch = origFetch;
  }

  const savedHuntsSrc = fs.readFileSync(path.join(ROOT, 'src/components/hunts/saved-hunts.tsx'), 'utf8');
  assert.equal(savedHuntsSrc.includes('selectedFeedPath'), true);
  assert.equal(savedHuntsSrc.includes('Copy RSS / Atom Feed'), true);
});

test('Piece 7: Form submissions bridge over PROPERTY_API_URL in production and /register defaults to register mode', async () => {
  const { persistFormSubmission, removeNewsletterEmail } = require('../src/lib/form-submissions');
  let postUrl = '';
  let postBody = null;
  const bridged = await persistFormSubmission(
    'contact',
    { name: 'Investor', email: 'inv@example.com', message: 'Desk inquiry' },
    {
      env: { NODE_ENV: 'production', PROPERTY_API_URL: 'https://api.example.com', SCRAPER_ADMIN_TOKEN: 'tok-123' },
      fetchImpl: async (url, init) => {
        postUrl = url;
        postBody = JSON.parse(init.body);
        return { ok: true, status: 201, json: async () => ({ ok: true }) };
      },
    },
  );
  assert.equal(bridged.ok, true);
  assert.equal(bridged.delivery, 'postgres');
  assert.equal(postUrl, 'https://api.example.com/api/accounts/form-submission');
  assert.equal(postBody.kind, 'contact');
  assert.equal(postBody.fields.email, 'inv@example.com');

  const unsub = await removeNewsletterEmail('inv@example.com', {
    env: { NODE_ENV: 'production', PROPERTY_API_URL: 'https://api.example.com', SCRAPER_ADMIN_TOKEN: 'tok-123' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, removed: 1 }) }),
  });
  assert.equal(unsub.removed, 1);

  const registerSrc = fs.readFileSync(path.join(ROOT, 'src/app/register/page.tsx'), 'utf8');
  assert.equal(registerSrc.includes('defaultMode="register"'), true);
});
