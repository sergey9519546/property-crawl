'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createAiCacheStore,
  createInMemoryAiCacheStore,
} = require('../server/db/ai-cache-store');
const { DatabaseClient } = require('../server/db/client');
const { readCachedNarrative } = require('../server/routes/enrich');
const ModelRouter = require('../server/ai/model_router');

function computeBriefingHash(model, analysis) {
  const prompt = [
    'Write a concise operator briefing summarizing ONLY the observed facts and explicitly stating all verification-required gaps below.',
    'Zero-Fabrication Rule: Never invent ARV, repair cost, title status, lien clearance, occupancy, or bidding advice not present in the evidence summary.',
    '',
    analysis,
  ].join('\n').trim();
  return crypto.createHash('sha256').update(`${model}:${prompt}`).digest('hex');
}

test('ai-cache-store memory getBatch handles empty/non-array input, deduplicates, and returns Map', async () => {
  const seed = new Map();
  const store = createInMemoryAiCacheStore(seed);

  await store.set({
    contentHash: 'h1',
    promptType: 'evidence-brief',
    model: 'gemini-2.5-flash-lite',
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0,
    responseText: 'Cached 1',
  });
  await store.set({
    contentHash: 'h2',
    promptType: 'evidence-brief',
    model: 'gpt-4o-mini',
    inputTokens: 12,
    outputTokens: 6,
    costUsd: 0.001,
    responseText: 'Cached 2',
  });

  for (const emptyInput of [undefined, null, '', 123, [], ['', '   ', null]]) {
    const emptyRes = await store.getBatch(emptyInput);
    assert.ok(emptyRes instanceof Map);
    assert.equal(emptyRes.size, 0);
  }

  const hits = await store.getBatch(['h1', 'h1', 'missing', '', 'h2']);
  assert.ok(hits instanceof Map);
  assert.equal(hits.size, 2);
  assert.equal(hits.get('h1').responseText, 'Cached 1');
  assert.equal(hits.get('h2').responseText, 'Cached 2');
  assert.equal(hits.has('missing'), false);
});

test('ai-cache-store PG getBatch runs one ANY($1::text[]) query and skips query on empty input', async () => {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      const hashes = params[0] || [];
      const rows = hashes
        .filter((h) => h === 'pg-h1')
        .map((h) => ({
          content_hash: h,
          model_used: 'gemini-2.5-flash-lite',
          response_text: 'PG narrative',
          prompt_type: 'evidence-brief',
          input_tokens: 20,
          output_tokens: 10,
          cost_usd: '0.000100',
          created_at: '2026-11-29T00:00:00Z',
        }));
      return { rows };
    },
  };

  const store = createAiCacheStore({ pool, isPg: true, seed: new Map() });

  const emptyMap = await store.getBatch([]);
  assert.ok(emptyMap instanceof Map);
  assert.equal(emptyMap.size, 0);
  assert.equal(calls.length, 0);

  const result = await store.getBatch(['pg-h1', 'pg-h1', 'pg-missing', '']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /WHERE content_hash = ANY\(\$1::text\[\]\)/);
  assert.deepStrictEqual(calls[0].params, [['pg-h1', 'pg-missing']]);
  assert.ok(result instanceof Map);
  assert.equal(result.size, 1);
  assert.equal(result.get('pg-h1').response_text, 'PG narrative');
});

test('DatabaseClient.getAiCacheBatch delegates to aiCacheStore.getBatch', async () => {
  const client = new DatabaseClient();
  await client.setAiCache({
    contentHash: 'client-h1',
    promptType: 'evidence-brief',
    model: 'gemini-2.5-flash-lite',
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0,
    responseText: 'Client batch hit',
  });

  const hits = await client.getAiCacheBatch(['client-h1', 'missing']);
  assert.ok(hits instanceof Map);
  assert.equal(hits.size, 1);
  assert.equal(hits.get('client-h1').responseText, 'Client batch hit');
});

test('readCachedNarrative finds gemini-2.5-flash-lite entries via a single getAiCacheBatch call', async () => {
  const analysis = '**Evidence summary — unverified**\n- Address: **123 Main St**';
  const targetHash = computeBriefingHash('gemini-2.5-flash-lite', analysis);

  let batchCalls = 0;
  let singleCalls = 0;
  let passedHashes = null;

  const mockDb = {
    async getAiCacheBatch(hashes) {
      batchCalls += 1;
      passedHashes = hashes;
      return new Map([
        [targetHash, {
          content_hash: targetHash,
          model_used: 'gemini-2.5-flash-lite',
          response_text: 'Observed 123 Main St; court and title evidence unverified.',
        }],
      ]);
    },
    async getAiCache() {
      singleCalls += 1;
      throw new Error('should not call getAiCache when getAiCacheBatch is present');
    },
  };

  const result = await readCachedNarrative(analysis, { db: mockDb, env: {} });
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
  assert.ok(Array.isArray(passedHashes) && passedHashes.includes(targetHash));
  assert.deepStrictEqual(result, {
    narrative: 'Observed 123 Main St; court and title evidence unverified.',
    model: 'gemini-2.5-flash-lite',
  });
});

test('readCachedNarrative respects model priority order when multiple cached hashes exist', async () => {
  const analysis = '**Evidence summary — unverified**\n- Address: **456 Oak Ave**';
  const gatewayModel = ModelRouter.gatewayModelChain({})[0];
  const hashGateway = computeBriefingHash(gatewayModel, analysis);
  const hash25 = computeBriefingHash('gemini-2.5-flash-lite', analysis);
  const hash20 = computeBriefingHash('gemini-2.0-flash-lite', analysis);

  const mockDb25Vs20 = {
    async getAiCacheBatch() {
      return new Map([
        [hash20, { model_used: 'gemini-2.0-flash-lite', response_text: 'From 2.0' }],
        [hash25, { model_used: 'gemini-2.5-flash-lite', response_text: 'From 2.5' }],
      ]);
    },
  };

  const res25 = await readCachedNarrative(analysis, { db: mockDb25Vs20, env: {} });
  assert.deepStrictEqual(res25, { narrative: 'From 2.5', model: 'gemini-2.5-flash-lite' });

  const mockDbGatewayVs25 = {
    async getAiCacheBatch() {
      return new Map([
        [hash25, { model_used: 'gemini-2.5-flash-lite', response_text: 'From 2.5' }],
        [hashGateway, { model_used: gatewayModel, response_text: 'From gateway' }],
      ]);
    },
  };

  const resGateway = await readCachedNarrative(analysis, { db: mockDbGatewayVs25, env: {} });
  assert.deepStrictEqual(resGateway, { narrative: 'From gateway', model: gatewayModel });
});

test('readCachedNarrative falls back to sequential getAiCache only when getAiCacheBatch is absent', async () => {
  const analysis = '**Evidence summary — unverified**\n- Address: **789 Pine Rd**';
  const targetHash = computeBriefingHash('gemini-2.5-flash-lite', analysis);
  let singleCalls = 0;

  const legacyDb = {
    async getAiCache(hash) {
      singleCalls += 1;
      if (hash === targetHash) {
        return { model_used: 'gemini-2.5-flash-lite', response_text: 'Legacy hit' };
      }
      return null;
    },
  };

  const res = await readCachedNarrative(analysis, { db: legacyDb, env: {} });
  assert.ok(singleCalls > 1);
  assert.deepStrictEqual(res, { narrative: 'Legacy hit', model: 'gemini-2.5-flash-lite' });
});
