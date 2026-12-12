'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildPropertyDossier } = require('../server/intelligence/dossier');
const { createPropertyIntelligenceHandler } = require('../server/routes/property-intelligence');
const { validateListingForIngestion } = require('../server/scrapers/validation');
const { compareSnapshots, snapshot } = require('../server/sources/observations');
const { buildPublicRecordEvidence } = require('../server/public-records');
const { mapPgListingRow } = require('../server/db/client');
const handleListings = require('../server/routes/listings');

const NOW = Date.now();
const observedAt = new Date(NOW - 3600000).toISOString();

// Test-local stand-in for the Postgres observation view
// (loadObservationsForRecord): consecutive snapshots per record with change
// signals derived by the same shared classifier, shaped exactly as the route
// feeds the dossier.
function storeHistory(listings) {
  const snapshots = listings.map((item) => snapshot(item));
  const signals = [];
  for (let index = 1; index < snapshots.length; index++) {
    const previous = snapshots[index - 1];
    const current = snapshots[index];
    for (const change of compareSnapshots(previous, current)) {
      signals.push({
        id: `${index}-${change.field}`, listingId: current.listingId, sourceId: 'civilview',
        recordId: current.recordId, observedAt: current.observedAt, ...change,
        evidence: [
          { sourceUrl: previous.sourceUrl, observedAt: previous.observedAt, value: change.before },
          { sourceUrl: current.sourceUrl, observedAt: current.observedAt, value: change.after },
        ],
      });
    }
  }
  const latest = snapshots.at(-1);
  return {
    runs: {},
    records: latest ? {
      [latest.recordId]: {
        firstObservedAt: snapshots[0].observedAt,
        observations: snapshots.length,
        latest,
        history: snapshots.slice(0, -1),
      },
    } : {},
    signals,
  };
}

// Synthetic in-memory test records shaped like the real CivilView publisher
// contract. No fixture is written to inventory or claimed as a live discovery.
function publisherFixture(overrides = {}) {
  const timestamp = overrides.sourceObservedAt || observedAt;
  return {
    id: 'CIV-NJ-7-2128964683', source: 'civilview', state: 'NJ', county: 'Bergen',
    city: 'Park Ridge', zip: '07656', address: '19 West Park Avenue, Park Ridge, NJ 07656',
    openingBid: 100000, saleDate: '2027-10-01', status: 'scheduled', deposit: null,
    propType: 'Single Family', sqft: 1200, assessed: 180000,
    raw: 'Synthetic test-only notice shaped like an official CivilView sheriff-sale record.',
    sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=2128964683',
    ...overrides, sourceObservedAt: timestamp,
    provenance: {
      origin: 'live', observed: true, recordKind: 'source_record', publisher: 'CivilView',
      recordId: '2128964683', observedAt: timestamp, ...overrides.provenance,
    },
  };
}

function response() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

async function invoke(handler, method, id = publisherFixture().id, options = {}) {
  const res = response();
  const token = Object.hasOwn(options, 'token') ? options.token : method === 'POST' ? 'operator-secret' : null;
  const snapshot = options.snapshotId ? `&snapshotId=${encodeURIComponent(options.snapshotId)}` : '';
  await handler({
    method,
    url: `/api/property-intelligence?listingId=${encodeURIComponent(id)}${snapshot}`,
    body: { listingId: id },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }, res);
  return res;
}

function handlerFor(getListing, buildEvidence = async () => ({ parcel: null, areaContext: null, issues: [], sources: [] })) {
  return createPropertyIntelligenceHandler({
    database: { getListingById: getListing }, buildPublicRecordEvidence: buildEvidence,
    env: { SCRAPER_ADMIN_TOKEN: 'operator-secret' },
  });
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('synthetic publisher fixture passes the real ingestion validator', () => {
  const validated = validateListingForIngestion(publisherFixture());
  assert.equal(validated.isValid, true, validated.errors.join(', '));
});

test('GET reads publisher evidence without invoking enrichment or outbound fetch', async (t) => {
  let enrichCalls = 0;
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected outbound request'); });
  const handler = handlerFor(async () => publisherFixture(), async () => { enrichCalls++; throw new Error('GET must not enrich'); });
  const result = await invoke(handler, 'GET');
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['Cache-Control'], 'public, max-age=60, s-maxage=300');
  assert.equal(enrichCalls, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal(result.body.source.status, 'source_observed');
  assert.equal(result.body.publicRecords, null);
  assert.equal(result.body.facts.find(fact => fact.key === 'openingBid').value, 100000);
});

test('normalized dossier reads stay public while research and raw snapshots require the operator', async () => {
  let researchCalls = 0;
  const listing = publisherFixture();
  const publicHandler = handlerFor(async () => listing, async () => { researchCalls++; return {}; });
  assert.equal((await invoke(publicHandler, 'GET')).statusCode, 200);
  assert.equal((await invoke(publicHandler, 'POST', listing.id, { token: null })).statusCode, 401);
  assert.equal(researchCalls, 0);

  const snapshotId = '11111111-1111-4111-8111-111111111111';
  let snapshotReads = 0;
  const snapshotHandler = createPropertyIntelligenceHandler({
    database: { isPg: true, pool: {}, getListingById: async () => listing },
    env: { SCRAPER_ADMIN_TOKEN: 'operator-secret' },
    durableEvidence: {
      readSnapshot: async () => { snapshotReads++; return { snapshotId, rawValues: { source: 'test-only' } }; },
    },
  });
  assert.equal((await invoke(snapshotHandler, 'GET', listing.id, { snapshotId, token: null })).statusCode, 401);
  const authorized = await invoke(snapshotHandler, 'GET', listing.id, { snapshotId, token: 'operator-secret' });
  assert.equal(authorized.statusCode, 200);
  assert.equal(authorized.body.snapshotId, snapshotId);
  assert.equal(snapshotReads, 1);
});
test('POST rejects snapshot, missing observation, future, and wrong publisher URL records before enrichment', async () => {
  const rejected = [
    publisherFixture({ provenance: { origin: 'snapshot', observed: false } }),
    publisherFixture({ provenance: { observed: false } }),
    publisherFixture({ sourceObservedAt: new Date(NOW + 86400000).toISOString() }),
    publisherFixture({ sourceUrl: 'https://example.com/property/2128964683' }),
  ];
  for (const listing of rejected) {
    let calls = 0;
    const result = await invoke(handlerFor(async () => listing, async () => { calls++; return {}; }), 'POST');
    assert.equal(result.statusCode, 422);
    assert.equal(calls, 0);
  }
});

test('concurrent valid POSTs coalesce, then POST and GET use the same cached evidence', async () => {
  let calls = 0, release;
  const pending = new Promise(resolve => { release = resolve; });
  const evidence = { parcel: null, areaContext: null, issues: ['A source is unavailable'], sources: [] };
  const handler = handlerFor(async () => publisherFixture(), async () => { calls++; return pending; });
  const first = invoke(handler, 'POST');
  const second = invoke(handler, 'POST');
  await nextTurn();
  assert.equal(calls, 1);
  release(evidence);
  const results = await Promise.all([first, second]);
  assert.equal(results[0].statusCode, 200);
  assert.deepEqual(results[0].body.publicRecords, evidence);
  assert.equal(results[0].body.enrichmentExecution.success, true);
  assert.equal(results[0].body.enrichmentExecution.dossier.codeEnforcement.openViolations, null);
  assert.deepEqual(results[1].body.publicRecords, evidence);
  const third = await invoke(handler, 'POST');
  const read = await invoke(handler, 'GET', publisherFixture().id, { token: 'operator-secret' });
  assert.equal(calls, 1);
  assert.deepEqual(third.body.publicRecords, evidence);
  // An authorized GET is served from the cache the POST populated.
  assert.deepEqual(read.body.publicRecords, evidence);
});

test('an unauthorized GET never receives cached public-record evidence', async () => {
  // The cache is keyed per listing and shared across methods, so the
  // authorization gate is the only thing standing between a warm cache
  // and a caller who has not unlocked the workspace. A GET without the
  // operator credential must be served the restricted payload with no
  // public records, even though a POST just populated the cache.
  let calls = 0;
  const evidence = { parcel: null, areaContext: null, issues: ['A source is unavailable'], sources: [] };
  const handler = handlerFor(async () => publisherFixture(), async () => { calls++; return evidence; });
  const post = await invoke(handler, 'POST');
  assert.deepEqual(post.body.publicRecords, evidence);
  assert.equal(calls, 1);
  const read = await invoke(handler, 'GET');  // no token
  assert.equal(read.body.publicRecords, null);
  assert.equal(read.body.researchRestricted, true);
  assert.equal(read.body.enrichmentExecution, undefined);
  assert.equal(calls, 1, 'the unauthorized GET must not trigger a rebuild');
});

test('a newer source observation invalidates the public-record cache', async () => {
  let listing = publisherFixture(), calls = 0;
  const handler = handlerFor(async () => listing, async () => ({ attempt: ++calls }));
  assert.equal((await invoke(handler, 'POST')).body.publicRecords.attempt, 1);
  listing = publisherFixture({ sourceObservedAt: new Date(NOW - 1000).toISOString() });
  assert.equal((await invoke(handler, 'GET')).body.publicRecords, null);
  assert.equal((await invoke(handler, 'POST')).body.publicRecords.attempt, 2);
});

test('cached research cannot bypass POST source-validation when a record becomes unverified', async () => {
  let listing = publisherFixture(), calls = 0;
  const handler = handlerFor(async () => listing, async () => ({ attempt: ++calls }));
  assert.equal((await invoke(handler, 'POST')).statusCode, 200);
  listing = publisherFixture({ provenance: { origin: 'snapshot', observed: false } });
  const rejected = await invoke(handler, 'POST');
  assert.equal(rejected.statusCode, 422);
  assert.equal(calls, 1);
  assert.equal((await invoke(handler, 'GET')).body.publicRecords, null);
});

test('publisher record identity changes invalidate cached research even if listing ID and timestamp remain', async () => {
  let listing = publisherFixture(), calls = 0;
  const handler = handlerFor(async () => listing, async current => ({ attempt: ++calls, recordId: current.provenance.recordId }));
  assert.equal((await invoke(handler, 'POST')).body.publicRecords.recordId, '2128964683');
  listing = publisherFixture({
    sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=2128964699',
    provenance: { recordId: '2128964699' },
  });
  assert.equal(validateListingForIngestion(listing).isValid, true);
  assert.equal((await invoke(handler, 'GET')).body.publicRecords, null);
  const refreshed = await invoke(handler, 'POST');
  assert.equal(refreshed.body.publicRecords.recordId, '2128964699');
  assert.equal(calls, 2);
});

test('missing debt and HPI leave equity unavailable despite known bid and assessment', async () => {
  const listing = publisherFixture({ openingBid: 50000, assessed: 900000 });
  const publicRecords = await buildPublicRecordEvidence(listing);
  const dossier = buildPropertyDossier(listing, { publicRecords, now: NOW });
  assert.equal(dossier.publicRecords.equityScenario.status, 'unavailable');
  assert.equal(dossier.publicRecords.equityScenario.estimatedEquity, null);
  assert.ok(dossier.gaps.some(gap => gap.id === 'value_and_debt'));
  assert.equal(dossier.facts.some(fact => /equity/i.test(fact.key)), false);
});

test('building-area discrepancies require a matched parcel, not a spatial candidate or area context', () => {
  const listing = publisherFixture({ sqft: 1200 });
  const parcel = { status: 'candidate', properties: { livingAreaSqft: 1800 }, source: { url: 'https://official.example/parcel/1' } };
  const candidate = buildPropertyDossier(listing, { publicRecords: { parcel }, now: NOW });
  assert.deepEqual(candidate.contradictions, []);
  const matched = buildPropertyDossier(listing, { publicRecords: { parcel: { ...parcel, status: 'matched' } }, now: NOW });
  assert.equal(matched.contradictions.length, 1);
  const finding = matched.contradictions[0];
  assert.equal(finding.id, 'building_area_discrepancy');
  assert.equal(finding.listingValue, 1200);
  assert.equal(finding.publicRecordValue, 1800);
  assert.equal(finding.unit, 'sq ft');
  assert.equal(finding.sourceUrl, parcel.source.url);
  assert.match(finding.explanation, /research lead/);
  const nearby = buildPropertyDossier(listing, { publicRecords: { parcel: { ...parcel, status: 'matched', properties: { livingAreaSqft: 1250 } } }, now: NOW });
  assert.deepEqual(nearby.contradictions, []);
  const area = buildPropertyDossier(listing, { publicRecords: { areaContext: { metrics: { medianHomeValue: 900000, vacancyRate: 0.8 } } }, now: NOW });
  assert.deepEqual(area.contradictions, []);
  assert.equal(area.facts.find(fact => fact.key === 'occupancy').evidenceClass, 'unknown');
});

test('a past sale date is an open research question and never implies sold status', () => {
  const yesterday = new Date(NOW - 86400000).toISOString().slice(0, 10);
  const dossier = buildPropertyDossier(publisherFixture({ saleDate: yesterday, status: 'scheduled', sourceObservedAt: new Date(NOW - 14 * 86400000).toISOString() }), { now: NOW });
  assert.equal(dossier.facts.find(fact => fact.key === 'status').value, 'scheduled');
  assert.ok(dossier.gaps.some(gap => gap.id === 'sale_date_passed'));
  assert.equal(dossier.source.freshness, 'stale');
  assert.ok(dossier.gaps.some(gap => gap.id === 'source_stale'));
  assert.deepEqual(dossier.signals, []);
  assert.deepEqual(dossier.contradictions, []);
});

test('observed changes preserve camelCase fields, before/after values, publisher URLs and both timestamps', () => {
  const beforeTime = new Date(NOW - 7200000).toISOString();
  const afterTime = observedAt;
  const before = publisherFixture({ sourceObservedAt: beforeTime, deposit: 5000, status: 'withdrawn', saleDate: '2027-10-01' });
  const after = publisherFixture({ sourceObservedAt: afterTime, openingBid: 90000, deposit: 10000, status: 'scheduled', saleDate: '2027-11-01' });
  const observations = storeHistory([before, after]);
  observations.signals.push({ ...observations.signals[0], id: 'unrelated', listingId: 'OTHER-LISTING' });
  const dossier = buildPropertyDossier(after, { observations, now: NOW });
  const expected = {
    openingBid: { before: 100000, after: 90000, kind: 'bid_reduced' },
    saleDate: { before: '2027-10-01', after: '2027-11-01', kind: 'sale_date_changed' },
    deposit: { before: 5000, after: 10000, kind: 'terms_changed' },
    status: { before: 'withdrawn', after: 'scheduled', kind: 'returned_to_market' },
  };
  assert.equal(dossier.signals.length, 4);
  assert.equal(dossier.summary.supportedChanges, 4);
  for (const signal of dossier.signals) {
    assert.ok(expected[signal.field], `Unexpected changed field ${signal.field}`);
    assert.equal(signal.before, expected[signal.field].before);
    assert.equal(signal.after, expected[signal.field].after);
    assert.equal(signal.kind, expected[signal.field].kind);
    assert.equal(signal.observedAt, afterTime);
    assert.deepEqual(signal.evidence, [
      { sourceUrl: before.sourceUrl, observedAt: beforeTime, value: signal.before },
      { sourceUrl: after.sourceUrl, observedAt: afterTime, value: signal.after },
    ]);
  }
  assert.equal(dossier.history.firstObservedAt, beforeTime);
  assert.equal(dossier.history.observations, 2);
  assert.deepEqual(dossier.history.snapshots.map(snapshot => snapshot.observedAt), [beforeTime, afterTime]);
});

test('unverified snapshots cannot inherit supported changes or tracked source history', () => {
  const observations = storeHistory([publisherFixture()]);
  const listing = publisherFixture({ provenance: { observed: false, origin: 'snapshot' } });
  const dossier = buildPropertyDossier(listing, { observations, now: NOW });
  assert.equal(dossier.source.status, 'unverified_snapshot');
  assert.equal(dossier.source.url, null);
  assert.equal(dossier.summary.publisherFacts, 0);
  assert.deepEqual(dossier.signals, []);
  assert.equal(dossier.history, null);
});

test('reused listing IDs cannot attach another publisher record\'s supported changes', () => {
  const observations = storeHistory([
    publisherFixture({ sourceObservedAt: new Date(NOW - 7200000).toISOString() }),
    publisherFixture({ openingBid: 90000 }),
  ]);
  const replacement = publisherFixture({ sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=2128964699', provenance: { recordId: '2128964699' } });
  assert.equal(validateListingForIngestion(replacement).isValid, true);
  const dossier = buildPropertyDossier(replacement, { observations, now: NOW });
  assert.equal(dossier.history, null);
  assert.deepEqual(dossier.signals, []);
  assert.equal(dossier.summary.supportedChanges, 0);
});

test('explicitly derived listing fields are not publisher facts or evidence of an area discrepancy', () => {
  const listing = publisherFixture({ provenance: { derivedFields: { sqft: { method: 'estimated_from_exterior' }, assessed: { method: 'regional_proxy' } } } });
  const publicRecords = { parcel: { status: 'matched', properties: { livingAreaSqft: 2000 }, source: { url: 'https://official.example/parcel/1' } } };
  const dossier = buildPropertyDossier(listing, { publicRecords, now: NOW });
  assert.notEqual(dossier.facts.find(fact => fact.key === 'sqft').evidenceClass, 'publisher_reported');
  assert.notEqual(dossier.facts.find(fact => fact.key === 'assessed').evidenceClass, 'publisher_reported');
  assert.equal(dossier.facts.find(fact => fact.key === 'address').evidenceClass, 'publisher_reported');
  assert.deepEqual(dossier.contradictions, []);
});

test('history read failure leaves stored publisher facts available with an explicit flag', async () => {
  // No Postgres pool: the route reports historyUnavailable instead of reading
  // a stale local file, while the publisher facts from the listing itself
  // stay available.
  const handler = handlerFor(async () => publisherFixture());
  const result = await invoke(handler, 'GET');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.historyUnavailable, true);
  assert.equal(result.body.source.status, 'source_observed');
  assert.equal(result.body.history, null);
});

test('buildPropertyDossier attaches possession timeline, auction deposit terms, microstructure and surplus waterfall', () => {
  const listing = publisherFixture({
    source: 'civilview',
    state: 'NJ',
    openingBid: 100000,
    judgmentAmount: 85000,
  });
  const dossier = buildPropertyDossier(listing, { now: NOW });

  // Possession Timeline
  assert.ok(dossier.possessionTimeline);
  assert.equal(dossier.possessionTimeline.state, 'NJ');
  assert.equal(dossier.possessionTimeline.writOfPossession.statutory, 'N.J. Court R. 4:59-1');
  assert.ok(dossier.possessionTimeline.carryCost.missingInputs.length > 0);
  assert.equal(dossier.possessionTimeline.carryCost.totalEstimatedCost, null);

  // Auction Deposit Terms
  assert.ok(dossier.auctionDepositTerms);
  assert.equal(dossier.auctionDepositTerms.rules.platform, 'civilview');
  assert.equal(dossier.auctionDepositTerms.requiredDeposit.requiredDeposit, 20000); // 20% in NJ CivilView
  assert.equal(dossier.auctionDepositTerms.requiredDeposit.basis, 'percentage');

  // Auction Microstructure
  assert.ok(dossier.auctionMicrostructure);
  assert.equal(dossier.auctionMicrostructure.probability, null); // Zero-Fabrication on unobserved county stats
  assert.equal(dossier.auctionMicrostructure.confidence, 'INSUFFICIENT_DOCKET_HISTORY');
  assert.equal(dossier.auctionMicrostructure.statutoryContext, null);
  assert.equal(dossier.auctionMicrostructure.notes.includes('Zero-Fabrication Invariant'), true);

  // Surplus Waterfall — Zero-Fabrication: a scheduled sale has no gavel price,
  // so the dossier must not assert surplus/deficiency from the opening bid.
  assert.equal(dossier.surplusWaterfall, null);
});

test('surplus waterfall computes only from a verified sale price and the canonical judgment field', () => {
  const sold = buildPropertyDossier(publisherFixture({
    transactionOutcome: 'sold',
    winningBid: 140000,
    judgment: 85000,
  }), { now: NOW });
  assert.ok(sold.surplusWaterfall);
  assert.equal(sold.surplusWaterfall.winningBid, 140000);
  assert.equal(sold.surplusWaterfall.totalAdjudgedDebt, 85000);
  assert.equal(sold.surplusWaterfall.grossSurplus, 55000);
  assert.equal(sold.surplusWaterfall.formerOwnerEquity, 55000);
  assert.equal(sold.surplusWaterfall.constitutionalBasis.landmarkCase, 'Tyler v. Hennepin County, 598 U.S. 631 (2023)');

  // A verified outcome without a realized sale price still refuses to impute one
  // from the opening bid, and debt is read from the canonical `judgment` column.
  const closed = buildPropertyDossier(publisherFixture({
    transactionOutcome: 'closed',
    judgment: 85000,
  }), { now: NOW });
  assert.equal(closed.surplusWaterfall, null);
});

test('unsupported method, malformed ID and absent listing return bounded client errors without enrichment', async () => {
  let calls = 0;
  const handler = handlerFor(async () => null, async () => { calls++; return {}; });
  assert.equal((await invoke(handler, 'DELETE')).statusCode, 405);
  assert.equal((await invoke(handler, 'GET', '')).statusCode, 400);
  assert.equal((await invoke(handler, 'POST', 'x'.repeat(161))).statusCode, 400);
  assert.equal((await invoke(handler, 'GET')).statusCode, 404);
  assert.equal(calls, 0);
});


test('buildPropertyDossier attaches titleRisk, federalHazards, and documentEvidence', () => {
  const listing = publisherFixture({
    plaintiff: 'Bank of America, N.A.',
    state: 'NJ',
    raw: 'First mortgage foreclosure sale pursuant to final judgment.',
    federalHazards: {
      status: 'success',
      compositeScore: 90,
      overallTier: 'minimal_hazard',
      flags: [],
      provenance: 'federal-environmental-physical-gis-v1',
    },
    provenance: {
      origin: 'live',
      observed: true,
      publisher: 'CivilView',
      recordId: '2128964683',
      sourceFacts: {
        documents: [
          { title: 'Notice of Sheriff Sale', url: 'https://salesweb.civilview.com/docs/notice.pdf', accessState: 'public' },
        ],
      },
    },
  });
  const dossier = buildPropertyDossier(listing, { now: NOW });

  // Track 7 Title Risk
  assert.ok(dossier.titleRisk);
  assert.equal(dossier.titleRisk.plaintiffType, 'FIRST_MORTGAGE');
  assert.equal(dossier.titleRisk.firstMortgageSurvives, false);
  assert.equal(typeof dossier.titleRisk.canProceedWithBid, 'boolean');

  // Track 8/9 Federal Hazards
  assert.ok(dossier.federalHazards);
  assert.equal(dossier.federalHazards.compositeScore, 90);
  assert.equal(dossier.federalHazards.overallTier, 'minimal_hazard');

  // Property-specific docket evidence
  assert.ok(dossier.documentEvidence);
  assert.equal(dossier.documentEvidence.status, 'observed');
  assert.equal(dossier.documentEvidence.count, 1);
  assert.equal(dossier.documentEvidence.items[0].label, 'Notice of Sheriff Sale');
});

test('buildPropertyDossier surfaces omittedPartyJoinderDefect into VoI gap ranking requiring court docket review', () => {
  const listing = publisherFixture({
    raw: 'Foreclosure sale notice: Defective joinder signal noted; omitted junior lienholder not joined in foreclosure decree.',
  });
  const dossier = buildPropertyDossier(listing, { now: NOW });

  assert.ok(dossier.titleRisk);
  assert.equal(dossier.titleRisk.instrumentPriority.omittedPartyJoinderDefect, true);

  const joinderGap = dossier.gaps.find((g) => g.id === 'title_docket_joinder');
  assert.ok(joinderGap, 'Expected title_docket_joinder gap in dossier');
  assert.equal(joinderGap.priorityTier, 'critical_risk');
  assert.equal(joinderGap.potentialPointsGain, 24);
  assert.match(joinderGap.title, /docket review required/i);
  assert.match(joinderGap.nextAction, /court docket/i);
});

test('buildPropertyDossier surfaces municipalLiens into VoI gap ranking requiring municipal payoff certificate', () => {
  const listing = publisherFixture({
    municipalViolations: [
      { violationType: 'Demolition and Condemnation Order', fineAmount: 25000, isDemolitionRisk: true },
    ],
  });
  const dossier = buildPropertyDossier(listing, { now: NOW });

  assert.ok(dossier.titleRisk);
  assert.equal(dossier.titleRisk.municipalLiens.isCondemnedOrDemolitionRisk, true);

  const muniGap = dossier.gaps.find((g) => g.id === 'municipal_payoff');
  assert.ok(muniGap, 'Expected municipal_payoff gap in dossier');
  assert.equal(muniGap.priorityTier, 'critical_risk');
  assert.equal(muniGap.potentialPointsGain, 21);
  assert.match(muniGap.title, /municipal payoff certificate/i);
  assert.match(muniGap.nextAction, /municipal payoff certificate/i);
});

test('buildPropertyDossier guards null/empty terrainSlopePct, maps sig.key weights, and forwards codeViolations + municipalRecords.violations', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const { normalizeCoordinates } = require('../server/enrichment/usgs-terrain');
  const { TriggerWeightManager } = require('../server/swarm/trigger-weights');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dossier-terrain-'));
  const terrainPath = path.join(tmpDir, 'terrain.json');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const coords = normalizeCoordinates(40.918, -74.028);
  const coordKey = crypto.createHash('sha256').update(`${coords.lat},${coords.lng}`).digest('hex').slice(0, 32);
  fs.writeFileSync(terrainPath, JSON.stringify({
    [coordKey]: {
      observedAt: '2026-10-01T00:00:00.000Z',
      slopeAnalysis: { slopePct: 22.5, classification: 'steep_slope', summary: 'Steep grade from cached USGS 3DEP' },
      elevationMeters: 82,
      samples: 5,
    },
  }));

  const weights = new TriggerWeightManager({ learningRate: 0.5 });
  weights.recordExecutionOutcome('code_enforcement', { success: false });

  const dossierNullSlope = buildPropertyDossier(publisherFixture({
    lat: 40.918,
    lng: -74.028,
    terrainSlopePct: null,
    codeViolations: [{ violationType: 'Unsafe Structure Order', isDemolitionRisk: true, fineAmount: 9000 }],
  }), {
    now: NOW,
    hazardCachePaths: { usgsTerrain: terrainPath },
    triggerWeights: weights,
  });

  assert.equal(dossierNullSlope.federalHazards.layers.usgsTerrain.provenance, 'usgs-3dep-elevation-query');
  assert.equal(dossierNullSlope.federalHazards.layers.usgsTerrain.slopeAnalysis.slopePct, 22.5);
  assert.equal(dossierNullSlope.titleRisk.municipalLiens.isCondemnedOrDemolitionRisk, true);

  const dossierCalibratedCe = buildPropertyDossier(publisherFixture({
    codeEnforcement: { checked: true, violations: [] },
  }), {
    now: NOW,
    triggerWeights: weights,
  });
  const codeSig = dossierCalibratedCe.opportunitySignals.find((s) => s.key === 'municipal_code_enforcement');
  assert.ok(codeSig);
  assert.equal(codeSig.status, 'supported');
  assert.equal(codeSig.calibratedConfidence, weights.applyCalibration(1.0, 'code_enforcement'));
  assert.ok(codeSig.calibratedConfidence < 1.0);

  const dossierEmptySlope = buildPropertyDossier(publisherFixture({
    terrainSlopePct: '',
  }), {
    now: NOW,
    publicRecords: {
      municipalRecords: {
        violations: [{ violationType: 'Demolition Citation', isDemolitionRisk: true, fineAmount: 15000 }],
      },
    },
  });
  assert.equal(dossierEmptySlope.federalHazards.layers.usgsTerrain.status, 'unavailable');
  assert.equal(dossierEmptySlope.titleRisk.municipalLiens.isCondemnedOrDemolitionRisk, true);
});

test('property-intelligence route passes countyParcel and observations into executeDag', async () => {
  const listing = publisherFixture({
    state: 'FL',
    county: 'Alachua',
    parcelId: '01234-005-000',
  });
  const handler = createPropertyIntelligenceHandler({
    database: { getListingById: async () => listing },
    buildPublicRecordEvidence: async () => ({
      parcel: null,
      countyParcel: {
        status: 'matched',
        lotAcres: 0.42,
        geometry: { type: 'Polygon', coordinates: [[[-82.3, 29.6], [-82.31, 29.6], [-82.31, 29.61], [-82.3, 29.6]]] },
        source: 'Alachua County Property Appraiser',
      },
      areaContext: null,
      issues: [],
      sources: [],
    }),
    env: { SCRAPER_ADMIN_TOKEN: 'operator-secret' },
  });

  const res = await invoke(handler, 'POST', listing.id);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.enrichmentExecution.success, true);
  assert.equal(res.body.enrichmentExecution.dossier.cadastral.lotAcres, 0.42);
  assert.equal(res.body.enrichmentExecution.dossier.cadastral.hasGeometry, true);
});

test('GET /api/property-intelligence hydrates persisted assessorRoll into publicBenchmarks matching /assessor without network lookup', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected outbound request'); });

  const pgRow = {
    id: 'SHERIFF-OH-CUY-1001',
    source: 'sheriff',
    state: 'OH',
    county: 'Cuyahoga',
    city: 'Cleveland',
    zip: '44113',
    address: '1420 W 28th St, Cleveland, OH 44113',
    openingBid: 100000,
    saleDate: '2027-10-01',
    status: 'scheduled',
    deposit: null,
    propType: 'Single Family',
    sqft: 1400,
    assessed: 70000,
    raw: 'Synthetic test-only notice for Cuyahoga County sheriff sale.',
    sourceUrl: 'https://cuyahoga.sheriffsale.example/sales/1001',
    sourceObservedAt: observedAt,
    fetchedAt: observedAt,
    bidSpread: null,
    provenance: {
      origin: 'live',
      observed: true,
      recordKind: 'source_record',
      publisher: 'Cuyahoga Sheriff',
      recordId: '1001',
      observedAt,
      parcelKey: '39035-10101001',
      derivedFields: {
        parcelKey: true,
        assessorRoll: {
          countyKey: 'OH-CUYAHOGA',
          apn: '10101001',
          observedAt,
          basis: 'ARCGIS_REST_PARCEL',
          taxYear: 2024,
          parcel: {
            source: 'Cuyahoga County Fiscal Office',
            countyFips: '39035',
            countyName: 'Cuyahoga',
            rawApn: '101-01-001',
            canonicalApn: '10101001',
            situsAddress: '1420 W 28TH ST',
            landUse: 'RESIDENTIAL',
            assessedValue: {
              total: 70000,
              land: null,
              improvements: 50000,
            },
          },
        },
      },
    },
  };

  const hydratedListing = mapPgListingRow(pgRow);
  assert.equal(hydratedListing.parcelKey, '39035-10101001');
  assert.equal(hydratedListing.assessorParcel?.canonicalApn, '10101001');
  assert.equal(hydratedListing.assessmentYear, 2024);

  const nullProvRow = mapPgListingRow({ ...pgRow, provenance: null });
  assert.equal(nullProvRow.parcelKey, null);
  assert.equal(nullProvRow.assessorParcel, null);
  assert.equal(nullProvRow.assessmentYear, null);

  const handler = handlerFor(
    async () => hydratedListing,
    async () => { throw new Error('GET must not invoke live publicRecords lookup'); },
  );
  const intelRes = await invoke(handler, 'GET', hydratedListing.id);
  assert.equal(intelRes.statusCode, 200);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.ok(intelRes.body.publicBenchmarks?.assessorRoll, 'expected non-null publicBenchmarks.assessorRoll from persisted roll');
  assert.ok(intelRes.body.publicBenchmarks.sourcesAvailable.includes('assessor_roll'));
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.assessedValue, 70000);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.improvementValue, 50000);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.apn, '10101001');

  const assessorRes = response();
  await handleListings(
    { method: 'GET', url: `/api/listings/${encodeURIComponent(hydratedListing.id)}/assessor`, headers: {} },
    assessorRes,
    { getListingById: async () => hydratedListing },
  );
  assert.equal(assessorRes.statusCode, 200);
  assert.equal(assessorRes.body.found, true);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.assessedValue, assessorRes.body.rawFigure);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.marketComparison, assessorRes.body.marketComparison);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.citation, assessorRes.body.citation);
  assert.equal(intelRes.body.publicBenchmarks.assessorRoll.apn, assessorRes.body.apn);

  const conflictingDossier = buildPropertyDossier(publisherFixture({
    address: '1420 W 28th St, Cleveland, OH 44113',
    state: 'OH',
    county: 'Cuyahoga',
    provenance: {
      derivedFields: {
        assessorRoll: {
          countyKey: 'OH-CUYAHOGA',
          assessmentYear: 2024,
          parcel: {
            canonicalApn: '99999999',
            situsAddress: '842 OAK STREET',
            assessedValue: { total: 250000, land: 50000, improvements: 200000 },
          },
        },
      },
    },
  }), { now: NOW });
  const noDerivedRow = mapPgListingRow({ ...pgRow, provenance: { origin: 'live' } });
  assert.equal(noDerivedRow.parcelKey, null);
  assert.equal(noDerivedRow.assessorParcel, null);
  assert.equal(noDerivedRow.assessmentYear, null);

  const explicitRow = mapPgListingRow({
    ...pgRow,
    parcelKey: '39035-99999999',
    assessorParcel: { canonicalApn: '99999999' },
    assessmentYear: 2026,
  });
  assert.equal(explicitRow.parcelKey, '39035-99999999');
  assert.equal(explicitRow.assessorParcel.canonicalApn, '99999999');
  assert.equal(explicitRow.assessmentYear, 2026);

  const unhydratedDossier = buildPropertyDossier(publisherFixture({
    address: '1420 W 28th St, Cleveland, OH 44113',
    state: 'OH',
    county: 'Cuyahoga',
    provenance: {
      derivedFields: {
        assessorRoll: {
          countyKey: 'OH-CUYAHOGA',
          assessmentYear: 2025,
          parcel: {
            canonicalApn: '10101001',
            assessedValue: { total: 70000, land: 20000, improvements: 50000 },
          },
        },
      },
    },
  }), { now: NOW });
  assert.ok(unhydratedDossier.publicBenchmarks.assessorRoll);
  assert.equal(unhydratedDossier.publicBenchmarks.assessorRoll.assessedValue, 70000);
  assert.equal(unhydratedDossier.publicBenchmarks.assessorRoll.landValue, 20000);
  assert.equal(unhydratedDossier.publicBenchmarks.assessorRoll.improvementValue, 50000);

  assert.equal(conflictingDossier.publicBenchmarks.assessorRoll, null, 'stale conflicting persisted roll must not be promoted');
});
