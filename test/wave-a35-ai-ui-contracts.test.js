'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const handleEnrich = require('../server/routes/enrich');
const { parseLegalNoticeAsync } = require('../server/ai/notice-parser');
const handleParse = require('../server/routes/parse');
const { createScrapersHandler } = require('../server/routes/scrapers');
const { getHudSafmrBenchmark } = require('../server/enrichment/hud-safmr');
const { evaluateAuctionProceedProbability } = require('../server/intelligence/auction-microstructure');
const { getAuctionDepositRules } = require('../server/intelligence/escrow-optimizer');

const SAMPLE_LISTING = {
  id: 'WAVE-A35-1',
  source: 'sheriff',
  state: 'OH',
  county: 'Cuyahoga',
  address: '700 Prospect Ave',
  openingBid: 64000,
  status: 'scheduled',
};

test('enrich: freeOnly=true with paid keys and no gateway never calls paid APIs', async () => {
  let fetchCalled = false;
  const res = await handleEnrich.generateAiNarrative(SAMPLE_LISTING, {
    freeOnly: true,
    env: {
      OPENAI_API_KEY: 'sk-paid-openai',
      GEMINI_API_KEY: 'gm-paid-gemini',
    },
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('Must not call paid OpenAI/Gemini when freeOnly=true');
    },
  });

  assert.equal(fetchCalled, false);
  assert.equal(res.fallback, true);
  assert.equal(res.narrative, null);
  assert.equal(res.costUsd, 0);
  assert.equal(res.reason, 'free_only_no_gateway');
});

test('enrich: AI_GATEWAY_FREE_ONLY=1 never falls through to OpenAI or Gemini when gateway fails', async () => {
  const calledUrls = [];
  const res = await handleEnrich.generateAiNarrative(SAMPLE_LISTING, {
    env: {
      AI_GATEWAY_API_KEY: 'gw-test-token',
      AI_GATEWAY_FREE_ONLY: '1',
      OPENAI_API_KEY: 'sk-paid-openai',
      GEMINI_API_KEY: 'gm-paid-gemini',
    },
    fetchFn: async (url) => {
      calledUrls.push(String(url));
      return { ok: false, status: 429 };
    },
  });

  assert.ok(calledUrls.length > 0, 'Should have attempted free gateway models');
  for (const url of calledUrls) {
    assert.match(url, /ai-gateway\.vercel\.sh/, `Unexpected non-gateway URL called under freeOnly: ${url}`);
  }
  assert.equal(res.fallback, true);
  assert.equal(res.narrative, null);
  assert.equal(res.costUsd, 0);
});

test('enrich: Gemini uses x-goog-api-key header, gemini-2.5-flash-lite default, and non-zero CostTracker cost', async () => {
  let capturedUrl = '';
  let capturedHeaders = null;
  const res = await handleEnrich.generateAiNarrative(SAMPLE_LISTING, {
    env: {
      GEMINI_API_KEY: 'gm-secret-key-xyz',
    },
    fetchFn: async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers || {};
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: 'Observed opening bid is $64,000; title, tax, and condition remain unverified.' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 400,
            candidatesTokenCount: 100,
          },
        }),
      };
    },
  });

  assert.equal(res.fallback, false);
  assert.equal(res.provider, 'gemini');
  assert.equal(res.model, 'gemini-2.5-flash-lite');
  assert.doesNotMatch(capturedUrl, /\?key=/, 'Gemini API key must not be in URL query string');
  assert.doesNotMatch(capturedUrl, /gm-secret-key-xyz/, 'Gemini API key must not appear in URL');
  assert.match(capturedUrl, /gemini-2\.5-flash-lite:generateContent$/);
  assert.equal(capturedHeaders['x-goog-api-key'], 'gm-secret-key-xyz');
  assert.ok(res.costUsd > 0, `Expected non-zero Gemini costUsd, got ${res.costUsd}`);
});

test('notice-parser: freeOnly fails closed and never calls paid OpenAI/Gemini endpoints', async () => {
  const lowConfidenceNotice = 'Public foreclosure notice for parcel at 44 Oak Lane, taxes delinquent, contact sheriff office.';
  let fetchCalled = false;

  const parsed = await parseLegalNoticeAsync(lowConfidenceNotice, {
    allowAiFallback: true,
    freeOnly: true,
    env: {
      OPENAI_API_KEY: 'sk-paid-openai',
      GEMINI_API_KEY: 'gm-paid-gemini',
    },
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('Must not call paid LLM endpoints when freeOnly=true');
    },
  });

  assert.equal(fetchCalled, false);
  assert.equal(parsed[0]._strategy, 'deterministic_fallback');
});

test('notice-parser: default Gemini model is gemini-2.5-flash-lite', async () => {
  const lowConfidenceNotice = 'Public foreclosure notice for parcel at 44 Oak Lane, Case 2026-CV-0011, contact sheriff office.';
  let capturedUrl = '';

  await parseLegalNoticeAsync(lowConfidenceNotice, {
    allowAiFallback: true,
    env: {
      GEMINI_API_KEY: 'gm-parser-key',
    },
    fetchFn: async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ candidates: { case_number: { value: '2026-CV-0011', quote: 'Case 2026-CV-0011' } } }) }],
              },
            },
          ],
        }),
      };
    },
  });

  assert.match(capturedUrl, /gemini-2\.5-flash-lite:generateContent$/);
});

test('parse route: freeOnly fails closed before calling paid OpenAI/Gemini endpoints', async () => {
  let fetchCalled = false;
  const resultNoGw = await handleParse.callLlmWithRouting({
    prompt: 'Extract notice fields',
    freeOnly: true,
    env: {
      OPENAI_API_KEY: 'sk-paid-openai',
      GEMINI_API_KEY: 'gm-paid-gemini',
    },
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('Must not call paid endpoints under freeOnly');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(resultNoGw, null);

  const calledUrls = [];
  const resultGwFail = await handleParse.callLlmWithRouting({
    prompt: 'Extract notice fields',
    env: {
      AI_GATEWAY_API_KEY: 'gw-parse-key',
      AI_GATEWAY_FREE_ONLY: '1',
      OPENAI_API_KEY: 'sk-paid-openai',
      GEMINI_API_KEY: 'gm-paid-gemini',
    },
    fetchFn: async (url) => {
      calledUrls.push(String(url));
      return { ok: false, status: 429 };
    },
  });
  assert.equal(resultGwFail, null);
  assert.ok(calledUrls.length > 0);
  for (const url of calledUrls) {
    assert.match(url, /ai-gateway\.vercel\.sh/, `Unexpected paid URL under AI_GATEWAY_FREE_ONLY=1: ${url}`);
  }
});

test('parse route: default Gemini fallback model is gemini-2.5-flash-lite', async () => {
  let capturedUrl = '';
  const result = await handleParse.callLlmWithRouting({
    prompt: 'Extract notice fields',
    env: {
      GEMINI_API_KEY: 'gm-route-key',
    },
    fetchFn: async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ candidates: {} }) }],
              },
            },
          ],
        }),
      };
    },
  });

  assert.ok(result);
  assert.equal(result.model, 'gemini-2.5-flash-lite');
  assert.match(capturedUrl, /gemini-2\.5-flash-lite:generateContent$/);
});

test('scrapers ai-prewarm: widens candidate scan window to skip cached top rows and warm fresh listings', async () => {
  const listings = Array.from({ length: 15 }, (_, idx) => ({
    id: `PREWARM-${idx + 1}`,
    source: 'sheriff',
    state: 'OH',
    county: 'Franklin',
    address: `${100 + idx} High St`,
    openingBid: 50000 + idx * 1000,
    status: 'scheduled',
  }));

  const cacheMap = new Map();
  // Pre-cache the first 8 listings using the first free gateway model
  for (let i = 0; i < 8; i++) {
    const analysis = handleEnrich.buildEvidenceSummary(listings[i]);
    const prompt = [
      'Write a concise operator briefing summarizing ONLY the observed facts and explicitly stating all verification-required gaps below.',
      'Zero-Fabrication Rule: Never invent ARV, repair cost, title status, lien clearance, occupancy, or bidding advice not present in the evidence summary.',
      '',
      analysis,
    ].join('\n');
    const hash = crypto.createHash('sha256').update(`nvidia/nemotron-3.5-lightning-free:${prompt.trim()}`).digest('hex');
    cacheMap.set(hash, {
      response_text: `Cached summary for ${listings[i].address}`,
      model_used: 'nvidia/nemotron-3.5-lightning-free',
    });
  }

  let queriedLimit = null;
  const mockDb = {
    async listListings({ limit }) {
      queriedLimit = limit;
      return { listings: listings.slice(0, limit) };
    },
    async getAiCache(hash) {
      return cacheMap.get(hash) || null;
    },
    async setAiCache({ contentHash, responseText, model }) {
      cacheMap.set(contentHash, { response_text: responseText, model_used: model });
    },
  };

  let responseStatus = 200;
  let responsePayload = null;
  const handleScrapers = createScrapersHandler({
    database: mockDb,
    env: {
      SCRAPER_ADMIN_TOKEN: 'prewarm-secret',
      AI_GATEWAY_API_KEY: 'gw-prewarm-key',
      AI_GATEWAY_FREE_ONLY: '1',
    },
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      const userText = body.messages?.[0]?.content || '';
      const bidMatch = userText.match(/\$[0-9,]+/);
      const bidStr = bidMatch ? bidMatch[0] : '$50,000';
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: `Observed opening bid is ${bidStr}; title and condition remain unverified.` } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      };
    },
  });

  await handleScrapers(
    {
      method: 'POST',
      url: '/api/scrapers/run?action=ai-prewarm&limit=3&freeOnly=true',
      headers: { authorization: 'Bearer prewarm-secret' },
      body: { action: 'ai-prewarm', limit: 3, freeOnly: true },
    },
    {
      status(code) { responseStatus = code; return this; },
      json(payload) { responsePayload = payload; },
    }
  );

  assert.equal(responseStatus, 200);
  assert.ok(queriedLimit >= 60, `Expected candidate scan window >= 60, got ${queriedLimit}`);
  assert.equal(responsePayload.skippedCached, 8);
  assert.equal(responsePayload.warmed, 3);
  assert.equal(responsePayload.attempted, 3);
});

test('property-intelligence.tsx matches backend SAFMR, Microstructure, and Escrow contracts', () => {
  const uiPath = path.resolve(__dirname, '../src/components/listings/property-intelligence.tsx');
  const src = fs.readFileSync(uiPath, 'utf8');

  // Verify actual backend shapes first
  const safmr = getHudSafmrBenchmark({
    zip: '07102',
    bedrooms: 2,
    benchmarksData: {
      '07102': { area: 'Newark, NJ HUD Metro FMR Area', rents: [1400, 1650, 1980, 2450, 2750] },
    },
  });
  assert.ok(Array.isArray(safmr.bedroomRents) && safmr.bedroomRents.length === 5);
  assert.equal(typeof safmr.paymentStandard90Pct, 'number');
  assert.equal(typeof safmr.paymentStandard110Pct, 'number');

  const micro = evaluateAuctionProceedProbability(
    { state: 'NJ', source: 'civilview', priorPostponements: 2 },
    { totalDockets: 30, sampleSufficient: true, saleRate: 0.6, postponementRate: 0.3, stayRate: 0.05, outcomeCounts: { sold_plaintiff: 10, sold_third_party: 8 } }
  );
  assert.equal(micro.statutoryContext.jurisdiction, 'New Jersey');
  assert.equal(micro.statutoryContext.statute, 'N.J.S.A. § 2A:17-36');

  const escrow = getAuctionDepositRules('civilview', { state: 'NJ' });
  assert.match(escrow.citation, /N\.J\.S\.A/);

  // 1. HUD SAFMR card supports bedroomRents array fallback and 90%/110% calculation
  assert.match(src, /bedroomRents\?\.\[/, 'HUD SAFMR card must read dossier.hudSafmr.bedroomRents[idx]');
  assert.match(src, /Math\.round\(rent\s*\*\s*0\.9\)/, 'HUD SAFMR card must compute 90% payment standard fallback');
  assert.match(src, /Math\.round\(rent\s*\*\s*1\.1\)/, 'HUD SAFMR card must compute 110% payment standard fallback');

  // 2. Microstructure statutoryContext supports jurisdiction ?? state and statute ?? rule
  assert.match(src, /jurisdiction\s*\?\?\s*.*state/, 'Microstructure card must read jurisdiction ?? state');
  assert.match(src, /statute\s*\?\?\s*.*rule/, 'Microstructure card must read statute ?? rule');

  // 3. Escrow deposit card supports statutoryCitation ?? citation
  assert.match(src, /statutoryCitation\s*\?\?\s*.*citation/, 'Escrow card must read statutoryCitation ?? citation');
});
