import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

import worker from '../cloudflare/property-crawl-edge/worker.js';
import {
  CONTAINER_DEFAULTS,
  getEdgeCacheTtlSeconds,
  shouldBlockScannerPath,
} from '../cloudflare/property-crawl-app/src/container-config.js';

const require = createRequire(import.meta.url);
const {
  buildEvidenceSummary,
  extractFinePrintObservations,
} = require('../server/routes/enrich');

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('property-crawl-app container config enforces basic 1 GiB instance, max_instances=1, and 2m sleepAfter', () => {
  const toml = read('cloudflare/property-crawl-app/wrangler.toml');
  assert.match(toml, /instance_type\s*=\s*"basic"/);
  assert.match(toml, /max_instances\s*=\s*1/);
  assert.equal(CONTAINER_DEFAULTS.sleepAfter, '2m');
});

test('property-crawl-edge crons stay within 15 wakeups/day quota budget and dispatch expected actions', async () => {
  const edgeToml = read('cloudflare/property-crawl-edge/wrangler.toml');
  const cronMatch = edgeToml.match(/crons\s*=\s*\[([^\]]+)\]/);
  assert.ok(cronMatch, 'crons array must exist in property-crawl-edge/wrangler.toml');
  const crons = Array.from(cronMatch[1].matchAll(/"([^"]+)"/g)).map((m) => m[1]);
  assert.deepEqual(crons, [
    '0 */4 * * *',
    '15 */6 * * *',
    '30 */12 * * *',
    '45 3 * * *',
    '41 */12 * * *',
  ]);

  const seenActions = [];
  const env = {
    SCRAPER_ADMIN_TOKEN: 'admin-tok',
    OPS_AGENT: {
      idFromName(name) { return name; },
      get() {
        return {
          async fetch(_url, init) {
            const body = JSON.parse(init.body);
            seenActions.push(body.action);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        };
      },
    },
  };

  const pending = [];
  for (const cron of crons) {
    await worker.scheduled({ cron }, env, { waitUntil(p) { pending.push(Promise.resolve(p)); } });
  }
  await Promise.all(pending);
  assert.deepEqual(seenActions, [
    'next-slice',
    'repair-enrichment',
    'ai-prewarm',
    'prune',
    'second-look',
    'dispatch-digests',
  ]);
});

test('shouldBlockScannerPath blocks probe traffic with 404 before waking Cloudflare Container', async () => {
  assert.equal(shouldBlockScannerPath('/.env'), true);
  assert.equal(shouldBlockScannerPath('/.git/config'), true);
  assert.equal(shouldBlockScannerPath('/wp-login.php'), true);
  assert.equal(shouldBlockScannerPath('/xmlrpc.php'), true);
  assert.equal(shouldBlockScannerPath('/admin/backup.sql'), true);
  assert.equal(shouldBlockScannerPath('/listings'), false);
  assert.equal(shouldBlockScannerPath('/api/listings'), false);

  const indexSrc = read('cloudflare/property-crawl-app/src/index.js');
  const shieldIdx = indexSrc.indexOf('shouldBlockScannerPath(url.pathname)');
  const containerIdx = indexSrc.indexOf('getContainer(');
  assert.ok(shieldIdx > 0 && containerIdx > shieldIdx, 'index.js must block scanner paths before calling getContainer()');
  assert.match(indexSrc, /status:\s*404/);
});

test('getEdgeCacheTtlSeconds caches immutable Next static assets and 60s public read APIs only when unauthenticated', () => {
  assert.equal(getEdgeCacheTtlSeconds('/_next/static/chunks/app.js', 'GET'), 31536000);
  assert.equal(getEdgeCacheTtlSeconds('/api/coverage', 'GET'), 60);
  assert.equal(getEdgeCacheTtlSeconds('/api/sources', 'HEAD'), 60);
  assert.equal(getEdgeCacheTtlSeconds('/api/coverage', 'POST'), 0);
  assert.equal(getEdgeCacheTtlSeconds('/api/coverage', 'GET', new Headers({ authorization: 'Bearer tok' })), 0);
  assert.equal(getEdgeCacheTtlSeconds('/api/coverage', 'GET', new Headers({ 'cache-control': 'no-cache' })), 0);
  assert.equal(getEdgeCacheTtlSeconds('/api/hunts', 'GET'), 0);
});

test('extractFinePrintObservations and buildEvidenceSummary surface notice/remarks clauses and escape HTML', () => {
  const emptyResult = extractFinePrintObservations({ id: 'L1', address: '123 Main St' });
  assert.equal(emptyResult.hasText, false);
  assert.equal(emptyResult.clauses.length, 0);

  const summaryWithoutNotice = buildEvidenceSummary({ id: 'L1', address: '123 Main St', source: 'sheriff' });
  assert.doesNotMatch(summaryWithoutNotice, /\*\*Fine-print notice & remarks\*\*/);

  const listingWithFinePrint = {
    id: 'L2',
    address: '456 Oak Ave',
    source: 'civilview',
    noticeText: 'Sold AS-IS, subject to prior mortgage and 5% buyer premium. <script>alert(1)</script> Cashier check required.',
    raw: {
      remarks: 'Property is occupied by holdover tenant.',
    },
  };
  const parsed = extractFinePrintObservations(listingWithFinePrint);
  assert.equal(parsed.hasText, true);
  assert.ok(parsed.clauses.some((c) => c.key === 'senior_lien'));
  assert.ok(parsed.clauses.some((c) => c.key === 'buyer_premium'));
  assert.ok(parsed.clauses.some((c) => c.key === 'certified_funds'));
  assert.ok(parsed.clauses.some((c) => c.key === 'occupancy'));
  assert.ok(parsed.clauses.some((c) => c.key === 'as_is'));
  assert.doesNotMatch(parsed.excerpt, /<script>/i);

  const summaryWithNotice = buildEvidenceSummary(listingWithFinePrint);
  assert.match(summaryWithNotice, /\*\*Fine-print notice & remarks\*\*/);
  assert.match(summaryWithNotice, /Subject to senior\/prior mortgage or lien/);
  assert.match(summaryWithNotice, /Buyer's premium or auction fee clause/);
  assert.doesNotMatch(summaryWithNotice, /<script>/i);
});
