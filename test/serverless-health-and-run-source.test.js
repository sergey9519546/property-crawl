'use strict';

const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const { createScrapersHandler } = require('../server/routes/scrapers');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[String(k).toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    end(payload) {
      if (payload !== undefined) this.body = payload;
      return this;
    },
  };
  return res;
}

function createJsonPostReq(urlPath, payload, headers = {}) {
  const stream = new PassThrough();
  stream.method = 'POST';
  stream.url = urlPath;
  stream.body = payload;
  stream.headers = { 'content-type': 'application/json', ...headers };
  process.nextTick(() => {
    stream.end(JSON.stringify(payload));
  });
  return stream;
}

test('POST /api/scrapers/run action=run-source under VERCEL=1 enables slice, deadline, and disables assessor backfill', async () => {
  const captured = [];
  const handler = createScrapersHandler({
    env: {
      VERCEL: '1',
      SCRAPER_ADMIN_TOKEN: 'test-admin-token-123456',
    },
    scheduler: {
      validateRunOptions() {
        return ['detroit-dlba'];
      },
      async runAll(opts) {
        captured.push(opts);
        return { totalIngested: 60, totalRejected: 0, durationMs: 1200 };
      },
    },
  });

  const req = createJsonPostReq(
    '/api/scrapers/run',
    { action: 'run-source', source: 'detroit-dlba' },
    { 'x-scraper-token': 'test-admin-token-123456' }
  );
  const res = createMockRes();
  await handler(req, res, new URL('http://localhost/api/scrapers/run'));

  assert.equal(res.statusCode, 200);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].sourceIds, ['detroit-dlba']);
  assert.equal(captured[0].slice, true);
  assert.equal(captured[0].enableAssessorHarvest, false);
  assert.equal(captured[0].enableAssessorBackfill, false);
  assert.ok(Number.isFinite(captured[0].sliceDeadlineAt) && captured[0].sliceDeadlineAt > Date.now());
});

test('POST /api/scrapers/run action=run-source respects explicit slice=false and assessor backfill overrides', async () => {
  const captured = [];
  const handler = createScrapersHandler({
    env: {
      VERCEL: '1',
      SCRAPER_ADMIN_TOKEN: 'test-admin-token-123456',
    },
    scheduler: {
      validateRunOptions() {
        return ['detroit-dlba'];
      },
      async runAll(opts) {
        captured.push(opts);
        return { totalIngested: 60, totalRejected: 0, durationMs: 1200 };
      },
    },
  });

  const req = createJsonPostReq(
    '/api/scrapers/run',
    {
      action: 'run-source',
      source: 'detroit-dlba',
      slice: false,
      enableAssessorHarvest: true,
      enableAssessorBackfill: true,
      resetBreaker: true,
    },
    { 'x-scraper-token': 'test-admin-token-123456' }
  );
  const res = createMockRes();
  await handler(req, res, new URL('http://localhost/api/scrapers/run'));

  assert.equal(res.statusCode, 200);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].slice, undefined);
  assert.equal(captured[0].sliceDeadlineAt, undefined);
  assert.equal(captured[0].enableAssessorHarvest, true);
  assert.equal(captured[0].enableAssessorBackfill, true);
  assert.equal(captured[0].resetBreaker, true);
});

test('/api/health under VERCEL=1 awaits freshness diagnostics cleanly and does not poison cache on error', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');

  assert.match(serverSource, /const HEALTH_ERROR_RETRY_MS = 10_000;/);
  assert.match(serverSource, /isServerlessRuntime/);
  assert.match(serverSource, /\(!hasFreshness && cacheAgeMs < HEALTH_ERROR_RETRY_MS\)/);
  // Ensure serverless branch awaits refreshHealthDiagnostics inside Promise.race rather than firing dangling promises
  const idx = serverSource.indexOf('else if (isServerlessRuntime)');
  const serverlessBranch = serverSource.slice(idx, idx + 320);
  assert.match(serverlessBranch, /await Promise\.race\(\[/);
});
