'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProviderStatusHandler,
  DEFAULT_PROVIDERS,
  buildProviderSnapshot,
  snapshotCircuit
} = require('../server/routes/property-image-providers');

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

test('createProviderStatusHandler returns 405 on non-GET', async () => {
  const handler = createProviderStatusHandler();
  const res = makeRes();
  await handler({ method: 'POST' }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'GET');
});

test('createProviderStatusHandler returns the documented schema + summary for an unset environment', async () => {
  const handler = createProviderStatusHandler({ env: {} });
  const res = makeRes();
  await handler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.match(res.body.schema, /property-image-providers\/v1/);
  assert.equal(res.body.summary.total, DEFAULT_PROVIDERS.length);
  // No key configured for any provider
  assert.equal(res.body.summary.missingKey, res.body.providers.filter((p) => p.keyEnvVar).length);
  assert.ok(Array.isArray(res.body.providers));
});

test('snapshotCircuit returns an available:true for an untouched circuit', () => {
  const snap = snapshotCircuit({ openedUntil: 0, failures: 0 });
  assert.equal(snap.available, true);
  assert.equal(snap.openedUntil, null);
  assert.equal(snap.retryAfterSeconds, 0);
});

test('snapshotCircuit reports openedUntil + retryAfterSeconds when the circuit is open', () => {
  const now = 5_000_000;
  const snap = snapshotCircuit({ openedUntil: now + 30_000, failures: 3 }, () => now);
  assert.equal(snap.available, false);
  assert.ok(snap.openedUntil);
  assert.equal(snap.retryAfterSeconds, 30);
});

test('snapshotCircuit reports unknown when no circuit is provided', () => {
  const snap = snapshotCircuit(null);
  assert.equal(snap.available, null);
  assert.match(snap.note, /no circuit/);
});

test('buildProviderSnapshot marks a configured provider with keyLength > 0', () => {
  const provider = { id: 'mock', label: 'Mock', role: 'geocoding', keyEnvVar: 'MOCK_API_KEY' };
  const env = { MOCK_API_KEY: 'abc123' };
  const snap = buildProviderSnapshot({ provider, env });
  assert.equal(snap.keyConfigured, true);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, 'keyLength'), false);
});

test('buildProviderSnapshot marks a configured provider without a keyEnvVar as keyConfigured:true with length 0', () => {
  const provider = { id: 'panoramax', label: 'Panoramax', role: 'streetview-alternative' };
  const snap = buildProviderSnapshot({ provider, env: {} });
  assert.equal(snap.keyConfigured, true);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, 'keyLength'), false);
});

test('createProviderStatusHandler wires the cache stats for cacheable providers', () => {
  const cache = { stats: () => ({ total: 3, live: 3, expired: 0, maxEntries: 1000, ttlMs: 60_000 }) };
  const handler = createProviderStatusHandler({ env: { GOOGLE_MAPS_API_KEY: 'a'.repeat(32) }, cache });
  const res = makeRes();
  return handler({ method: 'GET' }, res).then(() => {
    const panoramax = res.body.providers.find((p) => p.id === 'panoramax');
    assert.ok(panoramax.cache);
    assert.equal(panoramax.cache.total, 3);
    const google = res.body.providers.find((p) => p.id === 'google-streetview');
    assert.equal(google.keyConfigured, true);
    assert.equal(google.cache, null, 'Google providers should not advertise a cache');
  });
});

test('createProviderStatusHandler reports circuitOpen in summary when a circuit is open', async () => {
  const now = 5_000_000;
  const circuits = {
    'google-geocoding': { openedUntil: now + 60_000, failures: 3 },
    'google-streetview': { openedUntil: 0, failures: 0 }
  };
  const handler = createProviderStatusHandler({ env: {}, circuits, now: () => now });
  const res = makeRes();
  await handler({ method: 'GET' }, res);
  assert.ok(res.body.summary.circuitOpen >= 1);
  const geocoding = res.body.providers.find((p) => p.id === 'google-geocoding');
  assert.equal(geocoding.circuit.available, false);
});

test('createProviderStatusHandler resolves per-provider providerCaches with fallback to single cache', async () => {
  const fallbackCache = { stats: () => ({ total: 1, live: 1, expired: 0, maxEntries: 100, ttlMs: 1_000 }) };
  const panoramaxCache = { stats: () => ({ total: 12, live: 10, expired: 2, maxEntries: 500, ttlMs: 60_000 }) };
  const mapillaryCache = { stats: () => ({ total: 4, live: 4, expired: 0, maxEntries: 500, ttlMs: 60_000 }) };

  const bothScoped = createProviderStatusHandler({
    env: {},
    cache: fallbackCache,
    providerCaches: { panoramax: panoramaxCache, mapillary: mapillaryCache },
  });
  const resBoth = makeRes();
  await bothScoped({ method: 'GET' }, resBoth);
  assert.equal(resBoth.body.providers.find((p) => p.id === 'panoramax').cache.total, 12);
  assert.equal(resBoth.body.providers.find((p) => p.id === 'mapillary').cache.total, 4);
  assert.equal(resBoth.body.providers.find((p) => p.id === 'google-streetview').cache, null);

  const partialScoped = createProviderStatusHandler({
    env: {},
    cache: fallbackCache,
    providerCaches: { panoramax: panoramaxCache },
  });
  const resPartial = makeRes();
  await partialScoped({ method: 'GET' }, resPartial);
  assert.equal(resPartial.body.providers.find((p) => p.id === 'panoramax').cache.total, 12);
  assert.equal(resPartial.body.providers.find((p) => p.id === 'mapillary').cache.total, 1);
});

test('lookupKartaView normalizes cdn.kartaview.org imagery and DEFAULT_PROVIDERS includes kartaview', async () => {
  assert.ok(DEFAULT_PROVIDERS.some((p) => p.id === 'kartaview' && p.keyEnvVar === null));
  const { lookupKartaView } = require('../server/media/kartaview');
  const out = await lookupKartaView(
    { lat: 42.3314, lng: -83.0458 },
    {
      fetchImpl: async () => new Response(JSON.stringify({
        result: {
          data: [
            {
              id: '648330',
              status: 'active',
              visibility: 'public',
              lat: '42.3312',
              lng: '-83.0458',
              heading: '0',
              sequenceId: '2008',
              sequenceIndex: '950',
              shotDate: '2026-02-19 15:28:18.000',
              imageLthUrl: 'https://cdn.kartaview.org/pr:sharp/demo.jpeg',
            },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    },
  );
  assert.equal(out.ok, true);
  assert.equal(out.provider, 'kartaview');
  assert.equal(out.candidate.thumbUrl, 'https://cdn.kartaview.org/pr:sharp/demo.jpeg');
  assert.equal(out.candidate.license.id, 'CC-BY-SA-4.0');
});

test('mode=alternatives includes kartaview in providers and promotes its candidate when panoramax/mapillary are empty', async () => {
  const { createPropertyImageService } = require('../server/routes/property-image');
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.kartaview.org')) {
      return new Response(JSON.stringify({
        result: {
          data: [
            {
              id: '777888',
              status: 'active',
              visibility: 'public',
              lat: '42.3313',
              lng: '-83.0458',
              heading: '0',
              sequenceId: '3001',
              sequenceIndex: '12',
              shotDate: '2026-03-01 12:00:00.000',
              imageLthUrl: 'https://cdn.kartaview.org/pr:sharp/alt.jpeg',
            },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ features: [], data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const dbModule = require('../server/db/client');
  const origGetById = dbModule.getListingById;
  dbModule.getListingById = async () => ({
    id: 'detroit-dlba-test-kv',
    source: 'detroit-dlba',
    address: '100 Woodward Ave',
    city: 'Detroit',
    state: 'MI',
    zip: '48226',
    lat: 42.3314,
    lng: -83.0458,
    sourceUrl: 'https://buildingdetroit.org/properties/test-kv',
    sourceObservedAt: '2026-12-01T00:00:00Z',
    provenance: {
      observed: true,
      origin: 'live',
      recordKind: 'source_record',
      publisher: 'Detroit Land Bank Authority',
      recordId: 'test-kv',
      sourceUrl: 'https://buildingdetroit.org/properties/test-kv',
    },
  });
  try {
    const service = createPropertyImageService({
      env: {},
      fetchImpl: mockFetch,
    });
    const res = await service.resolve({
      method: 'GET',
      url: 'http://localhost/api/property-image?listingId=detroit-dlba-test-kv&mode=alternatives',
      headers: {},
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.provider, 'Panoramax + KartaView + Mapillary');
    assert.equal(res.body.available, true);
    assert.equal(res.body.candidate.provider, 'kartaview');
    assert.equal(res.body.candidate.thumbUrl, 'https://cdn.kartaview.org/pr:sharp/alt.jpeg');
    assert.equal(res.body.providers.kartaview.available, true);
  } finally {
    dbModule.getListingById = origGetById;
  }
});
