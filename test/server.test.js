// Declared, not assumed. The runtime has no in-memory fallback, so a suite that
// expects listings has to say which backend it means. This one exercises route
// wiring with the provider as a test double; it is not claiming to test a
// database. Suites that want PostgreSQL configure DATABASE_URL instead.
process.env.PROPERTY_INVENTORY_BACKEND = process.env.PROPERTY_INVENTORY_BACKEND || 'memory';

const assert = require('assert');
const http = require('http');
const server = require('../server/server');
const db = require('../server/db/client');

console.log('=== RUNNING SERVER & API TEST SUITE ===');

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`  ✓ ${name}`);
      passed++;
    })
    .catch((err) => {
      console.error(`  ✗ ${name}`);
      console.error(`    ${err.message}`);
      failed++;
    });
}

function request(path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://localhost:3999${path}`, options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: data ? JSON.parse(data) : null, raw: data });
        } catch (_) {
          resolve({ status: res.statusCode, headers: res.headers, raw: data });
        }
      });
    });
    req.on('error', reject);
    // A route that is wired wrong can accept the request and then never write a
    // response, which is indistinguishable from "slow" from the client's side.
    // Without a bound here that hangs the whole suite instead of failing one
    // test, so the failure never arrives at all.
    req.setTimeout(15000, () => {
      req.destroy(new Error(`request timed out after 15s: ${path}`));
    });
    if (options.body) {
      req.write(typeof options.body === 'object' ? JSON.stringify(options.body) : options.body);
    }
    req.end();
  });
}

function operatorRequest(path, options = {}) {
  return request(path, { ...options, headers: { ...(options.headers || {}), authorization: 'Bearer server-test-operator-token' } });
}

async function run() {
  const previousAdminToken = process.env.SCRAPER_ADMIN_TOKEN;
  const operatorToken = 'server-test-operator-token';
  process.env.SCRAPER_ADMIN_TOKEN = operatorToken;
  await new Promise((resolve) => server.listen(3999, resolve));
  await db.createListing({
    id: "TEST-1",
    source: "sheriff",
    state: "OH",
    county: "Cuyahoga",
    city: "Cleveland",
    address: "123 Test St",
    openingBid: 50000,
    estLow: 100000,
    estHigh: 150000,
    mid: 125000,
    dealScore: 90
  });
  await db.createListing({
    id: "TEST-UNVERIFIED-GEO",
    source: "sheriff",
    state: "OH",
    county: "Cuyahoga",
    city: "Cleveland",
    address: "456 Unverified St",
    lat: 41.4993,
    lng: -81.6944,
    provenance: { origin: "snapshot", observed: false, recordKind: "demo" }
  });
  if (!await db.getListingById('CIV-NJ-10-2129335075')) {
    await db.createListing({
      id: 'CIV-NJ-10-2129335075',
      source: 'civilview',
      state: 'NJ',
      county: 'Camden',
      city: 'Camden',
      address: '100 Federal St',
      openingBid: 100000,
      estLow: 150000,
      estHigh: 200000,
      mid: 175000,
      dealScore: 75,
    });
  }
  if (!await db.getListingById('CIV-NJ-10-2129335092')) {
    await db.createListing({
      id: 'CIV-NJ-10-2129335092',
      source: 'civilview',
      state: 'NJ',
      county: 'Camden',
      city: 'Camden',
      address: '200 Federal St',
      openingBid: 120000,
      estLow: 160000,
      estHigh: 220000,
      mid: 190000,
      dealScore: 70,
    });
  }
  const seedResponse = await request('/api/listings?limit=100');
  const seedListings = seedResponse.body.listings;
  assert.ok(seedListings.length > 0, 'server test requires at least one seeded listing');
  const primaryListing = seedListings[0];

  await test('GET /api/health returns 200 and status ok', async () => {
    const res = await request('/api/health');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
  });

  await test('legacy asset server never exposes configuration or workspace source', async () => {
    for (const path of ['/.env.local', '/server/server.js', '/package.json', '/.git/config', '/data/listings.snapshot.json']) {
      const res = await request(path);
      assert.strictEqual(res.status, 404, path);
    }
  });

  await test('GET /api/enrichment lists the registered adapters', async () => {
    const res = await request('/api/enrichment');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.adapters),
      'the adapter list is documented as a no-auth, no-side-effect read');
    assert.ok(res.body.adapters.length > 0, 'no adapters registered');
    for (const adapter of res.body.adapters) {
      assert.ok(typeof adapter.source === 'string', 'each adapter must name its source');
    }
  });

  await test('GET /api/enrichment/:parcelKey answers 404 for an unknown parcel', async () => {
    const res = await request('/api/enrichment/NO-SUCH-PARCEL-KEY-0001');
    assert.strictEqual(res.status, 404,
      'an unknown parcel is a 404, not a hang and not a 200 with no view');
  });

  await test('every documented API route answers instead of hanging', async () => {
    // The enrichment route shipped wired as a factory that was never called, so
    // the request was accepted and nothing was ever written back. Every test
    // above still passed, because none of them asked that route anything.
    //
    // A wrong-wired route does not throw -- it holds the socket open. So the
    // only thing that catches it is actually asking each route and requiring a
    // reply. Auth failures count: a 401 is a response, a timeout is not.
    const routes = [
      '/api/health', '/api/sources', '/api/listings?limit=1', '/api/coverage',
      '/api/enrichment', '/api/enrichment/NO-SUCH-PARCEL-KEY-0001',
      '/api/neighborhoods?limit=1', '/api/auction-calendar', '/api/source-network',
      '/api/hunts', '/api/saved-searches', '/api/alerts', '/api/watchlist/x/comps',
      '/api/parse', '/api/enrich', '/api/export?format=json', '/api/scrapers',
      '/api/portfolio/dashboard', '/api/price-drops', '/api/verify-docket',
      '/api/parcel-boundary', '/api/property-image/providers', '/api/property-intelligence',
      '/api/property-signals', '/api/document-review', '/api/workspace',
      '/api/listings/compare?ids=CIV-NJ-10-2129335075,CIV-NJ-10-2129335092',
    ];
    const stalled = [];
    for (const path of routes) {
      try {
        const res = await request(path);
        assert.ok(res.status >= 200 && res.status < 600,
          `${path} returned an impossible status`);
      } catch (err) {
        stalled.push(`${path} (${err.message})`);
      }
    }
    assert.deepEqual(stalled, [],
      'these routes never answered -- a route wired as an un-called factory '
        + 'accepts the request and writes nothing, which looks exactly like slowness');
  });

  await test('GET /api/sources returns verified sources list', async () => {
    const res = await request('/api/sources');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body));
    assert.strictEqual(res.body.length, 16, `Expected 16 sources, got ${res.body.length}`);
  });

  await test('GET /api/listings returns filtered and paginated listings', async () => {
    const res = await request('/api/listings?limit=5');
    assert.strictEqual(res.status, 200);
    // The page contains at most `limit` listings.
    assert.ok(res.body.listings.length <= 5, `page size ${res.body.listings.length} exceeds limit=5`);
    // `body.total` is the FULL filtered count, not the page size.
    // Compare it to the seed page's `body.total` (which the seed call
    // captured), since both calls return the same unfiltered set when
    // no filters are applied.
    const seedTotal = seedResponse.body.total;
    assert.strictEqual(res.body.total, seedTotal, 'body.total must be the full filtered count, not the page size');
  });

  await test('GET /api/listings with state filter filters correctly', async () => {
    const res = await request('/api/listings?state=OH');
    assert.strictEqual(res.status, 200);
    res.body.listings.forEach(l => assert.strictEqual(l.state, 'OH'));
  });

  await test('GET /api/listings accepts the unknown document-evidence bucket', async () => {
    const res = await request('/api/listings?hasDocuments=unknown&limit=5');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.listings));
    res.body.listings.forEach((listing) => assert.ok(listing.hasDocuments == null));
  });

  await test('GET /api/listings?since=<ISO> returns only records observed after the cutoff', async () => {
    // Use a cutoff far in the past — every listing should qualify.
    const res = await request('/api/listings?since=2000-01-01T00:00:00.000Z&limit=100');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.delta, true);
    assert.strictEqual(res.body.since, '2000-01-01T00:00:00.000Z');
    assert.ok(Array.isArray(res.body.listings));
    assert.ok(res.body.listings.length > 0, 'expected at least one listing after since=2000');
  });

  await test('GET /api/listings?since=<future> returns an empty delta set', async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const res = await request(`/api/listings?since=${encodeURIComponent(future)}&limit=100`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.delta, true);
    assert.strictEqual(res.body.since, future);
    assert.strictEqual(res.body.listings.length, 0);
  });

  await test('GET /api/listings?since=<invalid> returns 400', async () => {
    const res = await request('/api/listings?since=not-a-date');
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /Invalid since parameter/);
  });

  await test('GET /api/listings without since does not include delta fields', async () => {
    const res = await request('/api/listings?limit=5');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.delta, undefined);
    assert.strictEqual(res.body.since, undefined);
  });

  await test('GET /api/listings/:id returns single listing', async () => {
    const res = await request(`/api/listings/${encodeURIComponent(primaryListing.id)}`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.id, primaryListing.id);
    assert.strictEqual(res.body.city, primaryListing.city);
  });

  await test('POST /api/listings is read-only and rejects public ingestion', async () => {
    const res = await request('/api/listings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        id: 'UNTRUSTED-HTTP-INSERT',
        source: 'civilview',
        state: 'NJ',
        address: '1 Fabricated Record Way',
      },
    });
    assert.strictEqual(res.status, 405);
    assert.match(res.body.error, /method not allowed/i);
    assert.strictEqual(await db.getListingById('UNTRUSTED-HTTP-INSERT'), null);
  });

  await test('GET /api/listings/compare?ids=CIV-NJ-10-2129335075,CIV-NJ-10-2129335092 returns HTTP 200 with schema property-crawl.compare/v1 and count 2', async () => {
    const res = await request('/api/listings/compare?ids=CIV-NJ-10-2129335075,CIV-NJ-10-2129335092');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.schema, 'property-crawl.compare/v1');
    assert.strictEqual(res.body.count, 2);
    assert.strictEqual(res.body.targetId, 'CIV-NJ-10-2129335075');
    assert.ok(Array.isArray(res.body.rows));
    assert.strictEqual(res.body.rows.length, 2);
  });

  await test('GET /api/listings/compare without ids returns HTTP 400 ids_required', async () => {
    const res = await request('/api/listings/compare');
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'ids_required');
  });

  await test('POST /api/scrapers/run fails closed without an admin token', async () => {
    const previous = process.env.SCRAPER_ADMIN_TOKEN;
    delete process.env.SCRAPER_ADMIN_TOKEN;
    try {
      const res = await request('/api/scrapers/run', { method: 'POST' });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.requiredConfiguration, 'SCRAPER_ADMIN_TOKEN');
    } finally {
      if (previous === undefined) delete process.env.SCRAPER_ADMIN_TOKEN;
      else process.env.SCRAPER_ADMIN_TOKEN = previous;
    }
  });

  await test('POST /api/scrapers/run accepts async trigger with options', async () => {
    const res = await operatorRequest('/api/scrapers/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-async': 'true' },
      body: JSON.stringify({ sourceIds: ['treasury'], allowNetwork: false })
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'triggered');
    assert.deepStrictEqual(res.body.options?.sourceIds, ['treasury']);
    assert.strictEqual(res.body.options?.allowNetwork, false, 'route tests must not leave a live publisher cycle running');
  });

  await test('POST /api/scrapers/run rejects invalid sourceIds with 400', async () => {
    const res = await operatorRequest('/api/scrapers/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceIds: ['nonexistent_collector_xyz'] })
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'Choose registered live source collectors');
  });

  await test('POST /api/scrapers/run x-async also rejects invalid sourceIds with 400', async () => {
    const res = await operatorRequest('/api/scrapers/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-async': 'true' },
      body: JSON.stringify({ sourceIds: ['nonexistent_collector_xyz'] })
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'Choose registered live source collectors');
  });

  await test('POST /api/parse requires the private operator credential', async () => {
    const res = await request('/api/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { noticeText: 'Test notice' }
    });
    assert.strictEqual(res.status, 401);
  });
  await test('POST /api/parse extracts structured notice and caches result', async () => {
    const res = await operatorRequest('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { noticeText: 'SHERIFF SALE: 3841 E 55th St, Cleveland, OH 44105. Judgment $71,340.' }
    });
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.parsed);
    assert.strictEqual(res.body.parsed.state, 'OH');
    assert.strictEqual(res.body.parsed.judgment_amount, 71340);
    assert.strictEqual(res.body.parsed.opening_bid, null, 'judgment must not become an opening bid');
    assert.strictEqual(res.body.parsed.estLow, null);
    assert.strictEqual(res.body.parsed.estHigh, null);
    assert.strictEqual(res.body.parsed.dealScore, null);
    assert.strictEqual(res.body.parsed.deposit_terms, null);
    assert.strictEqual(res.body.parsed.attorney, null);
    assert.strictEqual(res.body.parsed.sale_time, null);
    assert.strictEqual(res.body.reviewRequired, true);
  });

  await test('POST /api/parse keeps appraisal-only notices nullable instead of inventing a bid or valuation band', async () => {
    const res = await operatorRequest('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { noticeText: 'Case No. TRUTH-APPRAISAL-1. Property located at 21 Oak St, Dayton, OH 45402. Appraised at $150,000.' }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.parsed.appraised_value, 150000);
    assert.strictEqual(res.body.parsed.opening_bid, null);
    assert.strictEqual(res.body.parsed.opening_bid_basis, null);
    assert.strictEqual(res.body.parsed.estLow, null);
    assert.strictEqual(res.body.parsed.estHigh, null);
    assert.strictEqual(res.body.parsed.mid, null);
    assert.strictEqual(res.body.parsed.equity, null);
    assert.strictEqual(res.body.parsed.cash_to_close, null);
  });

  await test('POST /api/parse derives a bid only from an appraisal plus an explicit notice fraction', async () => {
    const res = await operatorRequest('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { noticeText: 'Case No. TRUTH-FRACTION-1. Property located at 22 Oak St, Dayton, OH 45402. Appraised at $150,000. The minimum opening bid shall be two-thirds of the appraised value.' }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.parsed.appraised_value, 150000);
    assert.strictEqual(res.body.parsed.opening_bid, 100000);
    assert.strictEqual(res.body.parsed.opening_bid_basis, 'derived_from_explicit_notice_fraction');
    assert.strictEqual(res.body.parsed.statutory_bid_fraction, 2 / 3);
    assert.match(res.body.parsed.evidence.opening_bid, /two-thirds/i);
  });

  await test('POST /api/parse does not mistake the fraction base appraisal for a stated bid', async () => {
    const res = await operatorRequest('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { noticeText: 'Case No. TRUTH-FRACTION-BASE-1. The property shall be sold at a minimum opening bid of two-thirds of the appraised value of $150,000.' }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.parsed.appraised_value, 150000);
    assert.strictEqual(res.body.parsed.opening_bid, 100000);
    assert.strictEqual(res.body.parsed.opening_bid_basis, 'derived_from_explicit_notice_fraction');
  });

  await test('POST /api/parse keeps LLM candidates separate from extracted facts', async () => {
    const originalFetch = global.fetch;
    const originalApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'test-key';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({
          candidates: {
            state: { value: 'CA', evidence: 'California' },
            opening_bid: { value: 999999, evidence: 'California' }
          }
        }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 }
      })
    });

    try {
      const res = await operatorRequest('/api/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { noticeText: 'NOTICE REF LLM-SEPARATION-2026. California is mentioned without a property locality or price.', forceLlm: true }
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.parsed.state, null);
      assert.strictEqual(res.body.parsed.opening_bid, null);
      assert.strictEqual(res.body.unverifiedCandidates.state.value, 'CA');
      assert.strictEqual(res.body.unverifiedCandidates.state.status, 'llm_candidate_unverified');
      assert.strictEqual(res.body.unverifiedCandidates.opening_bid, undefined, 'numeric candidate without matching evidence must be rejected');
      assert.strictEqual(res.body.reviewRequired, true);
    } finally {
      global.fetch = originalFetch;
      if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalApiKey;
    }
  });

  await test('POST /api/alerts and GET /api/alerts scope watchlist to device or workspace without id spoofing', async () => {
    const previousToken = process.env.SCRAPER_ADMIN_TOKEN;
    delete process.env.SCRAPER_ADMIN_TOKEN;
    try {
      const postRes = await request('/api/alerts?userId=forged-user', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { listingId: primaryListing.id }
      });
      assert.strictEqual(postRes.status, 201);
      const setCookie = Array.isArray(postRes.headers['set-cookie']) ? postRes.headers['set-cookie'][0] : postRes.headers['set-cookie'];
      const deviceId = (setCookie || '').match(/pp_watchlist=([^;]+)/);
      assert.ok(deviceId && deviceId[1].length >= 16, 'server must issue an opaque device cookie');

      const deviceGet = await request('/api/alerts?userId=forged-user', {
        headers: { cookie: `pp_watchlist=${deviceId[1]}` }
      });
      assert.strictEqual(deviceGet.status, 200);
      assert.strictEqual(deviceGet.body.savedCount, 1, 'the issuing device reads its own saved deal');
      assert.strictEqual(deviceGet.body.deals[0].id, primaryListing.id);

      const otherGet = await request('/api/alerts?userId=forged-user', {
        headers: { cookie: 'pp_watchlist=dev_OTHERDEVICEabcdef123456' }
      });
      assert.strictEqual(otherGet.body.savedCount, 0, 'a client-supplied userId cannot cross devices or impersonate another watchlist');
    } finally {
      if (previousToken === undefined) delete process.env.SCRAPER_ADMIN_TOKEN;
      else process.env.SCRAPER_ADMIN_TOKEN = previousToken;
    }
  });

  await test('POST /api/alerts uses workspace identity when the operator unlocks', async () => {
    const previousToken = process.env.SCRAPER_ADMIN_TOKEN;
    process.env.SCRAPER_ADMIN_TOKEN = 'watchlist-test-secret';
    try {
      const wsGet = await request('/api/alerts', {
        headers: { Authorization: 'Bearer watchlist-test-secret' }
      });
      assert.strictEqual(wsGet.status, 200);
      assert.strictEqual(wsGet.body.savedCount, 0, 'workspace watchlist is separate from a device watchlist');
      const badToken = await request('/api/alerts', {
        headers: { Authorization: 'Bearer wrong-token' }
      });
      assert.strictEqual(badToken.status, 401, 'a presented-but-wrong operator token fails closed');
    } finally {
      if (previousToken === undefined) delete process.env.SCRAPER_ADMIN_TOKEN;
      else process.env.SCRAPER_ADMIN_TOKEN = previousToken;
    }
  });

  await test('GET /api/export requires the private operator credential', async () => {
    const res = await request('/api/export?format=json');
    assert.strictEqual(res.status, 401);
  });
  await test('GET /api/export?format=csv returns valid CSV stream', async () => {
    const res = await operatorRequest('/api/export?format=csv');
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/csv'));
    assert.ok(res.raw.includes('Opening Bid,Est Low,Est High,Bid Spread,Deal Score (1-99, triage only),Cash Requirement Status'));
  });

  await test('GET /api/parcel-boundary fails closed when a listing has no exact coordinates', async () => {
    const res = await request('/api/parcel-boundary?listingId=TEST-1');
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.code, 'EXACT_COORDINATES_REQUIRED');
    assert.strictEqual(res.body.geometry, null);
  });

  await test('GET /api/parcel-boundary rejects snapshot coordinates as unverified', async () => {
    const res = await request('/api/parcel-boundary?listingId=TEST-UNVERIFIED-GEO');
    assert.strictEqual(res.status, 422);
    assert.strictEqual(res.body.code, 'EXACT_COORDINATES_UNVERIFIED');
    assert.strictEqual(res.body.geometry, null);
  });

  await test('POST /api/parcel-boundary returns only source geometry and source-observed facts', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [[[-80.192, 25.761], [-80.191, 25.761], [-80.191, 25.762], [-80.192, 25.762], [-80.192, 25.761]]]
          },
          properties: { ACRES: 0.25, FRONT_FEET: 54 }
        }]
      })
    });

    try {
      const res = await request('/api/parcel-boundary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          lat: 25.7617,
          lng: -80.1918,
          state: 'FL',
          sqft: 2200,
          apn: 'USER-SUPPLIED-APN'
        }
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.type, 'Feature');
      assert.strictEqual(res.body.geometry.type, 'Polygon');
      assert.strictEqual(res.body.properties.parcelId, null, 'request APN must not be presented as a source fact');
      assert.strictEqual(res.body.properties.lotAcres, 0.25);
      assert.strictEqual(res.body.properties.lotSqft, 10890);
      assert.strictEqual(res.body.properties.frontageFt, 54);
      assert.strictEqual(res.body.properties.depthFt, null);
      assert.strictEqual(res.body.properties.zoning, null);
      assert.strictEqual(res.body.properties.topography, null);
      assert.strictEqual(res.body.properties.setbacks, null);
      assert.strictEqual(res.body.properties.setbackGeometry, null);
      assert.strictEqual(res.body.properties.surveyStatus, 'not_a_survey');
      assert.match(res.body.properties.disclaimer, /not a boundary survey/i);
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('POST /api/parcel-boundary never synthesizes a polygon when the source has no match', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ type: 'FeatureCollection', features: [] })
    });

    try {
      const res = await request('/api/parcel-boundary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { lat: 25.7617, lng: -80.1918, state: 'FL' }
      });
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.code, 'PARCEL_GEOMETRY_NOT_FOUND');
      assert.strictEqual(res.body.geometry, null);
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('POST /api/parcel-boundary accepts apn + state + county and returns GeoJSON feature', async () => {
    const originalFetch = global.fetch;
    let requestedUrl = '';
    global.fetch = async (url) => {
      requestedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [[[-81.694, 41.499], [-81.693, 41.499], [-81.693, 41.500], [-81.694, 41.500], [-81.694, 41.499]]]
            },
            properties: { PARCELPIN: '101-01-001', ACRES: 0.18, FRONT_FEET: 40 }
          }]
        })
      };
    };

    try {
      const res = await request('/api/parcel-boundary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { apn: '101-01-001', state: 'OH', county: 'Cuyahoga' }
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.type, 'Feature');
      assert.strictEqual(res.body.geometry.type, 'Polygon');
      assert.strictEqual(res.body.properties.parcelId, '101-01-001');
      assert.strictEqual(res.body.properties.lotAcres, 0.18);
      assert.ok(requestedUrl.includes('cuyahogacounty.us') || requestedUrl.includes('LBRS'));
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('GET /api/parcel-boundary accepts apn + state + county via query string', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [[[-81.694, 41.499], [-81.693, 41.499], [-81.693, 41.500], [-81.694, 41.500], [-81.694, 41.499]]]
          },
          properties: { PARCELPIN: '101-01-001', ACRES: 0.18 }
        }]
      })
    });

    try {
      const res = await request('/api/parcel-boundary?apn=101-01-001&state=OH&county=Cuyahoga');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.type, 'Feature');
      assert.strictEqual(res.body.properties.parcelId, '101-01-001');
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('GET /api/parcel-boundary resolves Clark County NV via maps.clarkcountynv.gov Assessor Layers and extracts APN', async () => {
    const originalFetch = global.fetch;
    let requestedUrl = '';
    global.fetch = async (url) => {
      requestedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [[[-115.1083, 36.1936], [-115.1080, 36.1936], [-115.1080, 36.1939], [-115.1083, 36.1939], [-115.1083, 36.1936]]]
            },
            properties: { APN: '13924314002', CALC_ACRES: 0.14 }
          }]
        })
      };
    };

    try {
      const res = await request('/api/parcel-boundary?state=NV&county=Clark&lat=36.1937561&lng=-115.108197');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.type, 'Feature');
      assert.strictEqual(res.body.geometry.type, 'Polygon');
      assert.strictEqual(res.body.properties.parcelId, '13924314002');
      assert.ok(requestedUrl.startsWith('https://maps.clarkcountynv.gov/arcgis/rest/services/Assessor/Layers/MapServer/1/query'), `unexpected Clark endpoint: ${requestedUrl}`);
      assert.ok(!requestedUrl.includes('gisgate.co.clark.nv.us'));
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('GET /api/parcel-boundary resolves New York statewide parcels via NYS_Tax_Parcels_Public polygons and extracts PRINT_KEY', async () => {
    const originalFetch = global.fetch;
    let requestedUrl = '';
    global.fetch = async (url) => {
      requestedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [[[-73.7886, 41.0512], [-73.7882, 41.0512], [-73.7882, 41.0515], [-73.7886, 41.0515], [-73.7886, 41.0512]]]
            },
            properties: { PRINT_KEY: '7.340-164-10', ACRES: 0.24, CALC_ACRES: 0.2371 }
          }]
        })
      };
    };

    try {
      const res = await request('/api/parcel-boundary?state=NY&county=Westchester&lat=41.0513347&lng=-73.7884154');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.type, 'Feature');
      assert.strictEqual(res.body.geometry.type, 'Polygon');
      assert.strictEqual(res.body.properties.parcelId, '7.340-164-10');
      assert.ok(requestedUrl.startsWith('https://nysgeohub.ny.gov/arcgis/rest/services/Parcels/NYS_Tax_Parcels_Public/FeatureServer/1/query'), `unexpected NY endpoint: ${requestedUrl}`);
      assert.ok(!requestedUrl.includes('NYS_Tax_Parcel_Centroid_Points'));
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test('API throttling returns retry guidance and cannot be bypassed with forged forwarded headers', async () => {
    // The limiter is a continuously-refilling token bucket. On a loaded host the
    // old 121-request loop could take seconds and refill enough tokens to avoid a
    // 429 even though every request still used the same socket identity. Freeze
    // only this burst so it deterministically tests exhaustion and XFF spoofing.
    const originalDateNow = Date.now;
    const frozenNow = originalDateNow();
    let limited;
    try {
      Date.now = () => frozenNow;
      for (let i = 0; i < 121; i++) {
        const response = await request('/api/health', { headers: { 'x-forwarded-for': `203.0.113.${i}` } });
        if (response.status === 429) { limited = response; break; }
      }
      assert.ok(limited, 'socket budget must apply despite changing forwarded headers');
      assert.ok(Number(limited.headers['retry-after']) > 0);
      assert.strictEqual(limited.headers['x-ratelimit-limit'], '120');
    } finally {
      Date.now = originalDateNow;
    }
  });

  await new Promise((resolve) => server.close(resolve));
  if (previousAdminToken === undefined) delete process.env.SCRAPER_ADMIN_TOKEN;
  else process.env.SCRAPER_ADMIN_TOKEN = previousAdminToken;
  console.log(`--- SERVER TEST SUMMARY: ${passed} Passed, ${failed} Failed ---`);
  if (failed > 0) process.exit(1);
}

run();
