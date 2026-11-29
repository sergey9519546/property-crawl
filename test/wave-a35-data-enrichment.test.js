'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { SheriffSaleScraper } = require('../server/scrapers/sheriff');
const { IngestionScheduler } = require('../server/scrapers/scheduler');
const { CONVERTED_STATES, countyEnrolled } = require('../server/enrichment/assessor-backfill');
const { COUNTY_ARCGIS_REGISTRY, normalizeArcgisAttributes } = require('../server/enrichment/arcgis-parcels');
const { repairLiveEnrichment } = require('../server/enrichment/repair-live-enrichment');
const { computePublicBenchmarkConsensus } = require('../server/enrichment/public-benchmark-consensus');

// ---------------------------------------------------------------------------
// 1. server/scrapers/sheriff.js — fetchAjax must pass { status, body, headers }
//    to countyBreaker.validateResponse and NOT trip OPEN on valid 200 HTML.
// ---------------------------------------------------------------------------
test('sheriff fetchAjax validates response object with body and does not trip countyBreaker on 200 HTML', async () => {
  const validHtml = `
    <html><body>
      <div class="AUCTION_ITEM">
        <div class="AD_LBL">Auction Status</div><div class="AD_DTA">Active</div>
        <div class="AD_LBL">Case #</div><div class="AD_DTA">2026-CV-001234</div>
        <div class="AD_LBL">Property Address</div><div class="AD_DTA">123 MAIN ST</div>
        <div class="AD_LBL">City/State/Zip</div><div class="AD_DTA">COLUMBUS, OH-43215</div>
        <div class="AD_LBL">Opening Bid</div><div class="AD_DTA">$125,000.00</div>
      </div>
    </body></html>
  `;
  const county = { name: 'Franklin', state: 'OH', domain: 'franklin.sheriffsaleauction.com' };
  const scraper = new SheriffSaleScraper({
    counties: [county],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html', 'set-cookie': 'CFID=123; path=/' }),
      text: async () => validHtml,
    }),
  });

  const breaker = scraper.getCountyCircuitBreaker(county);
  assert.equal(breaker.isOpen(), false, 'breaker starts closed');

  await scraper.fetchCountyRealauction(county);

  assert.equal(
    breaker.isOpen(),
    false,
    'valid 200 HTML must NOT trip countyBreaker to OPEN (was passing positional args with empty body)'
  );
  assert.equal(breaker.consecutiveFailures, 0, 'valid 200 HTML must record zero circuit-breaker failures');
});

// ---------------------------------------------------------------------------
// 2. server/scrapers/scheduler.js — servicelink checkpointPath must not be
//    overwritten to read-only process.cwd()/.cache on Vercel or PG runtimes.
// ---------------------------------------------------------------------------
test('scheduler keeps servicelink checkpointPath writable in os.tmpdir() on Vercel / PG instead of process.cwd()/.cache', async () => {
  const prevVercel = process.env.VERCEL;
  const prevSlPath = process.env.SERVICELINK_CHECKPOINT_PATH;
  delete process.env.SERVICELINK_CHECKPOINT_PATH;
  process.env.VERCEL = '1';

  try {
    let observedCheckpointPath = null;
    const fakeScraper = {
      sourceKey: 'servicelink',
      name: 'ServiceLink Auction',
      checkpointPath: path.join(os.tmpdir(), 'property-crawl-cache', 'servicelink-checkpoint.json'),
      setCheckpoint() {},
      getCheckpoint() { return null; },
      async scrapeFeed() {
        observedCheckpointPath = this.checkpointPath;
        return [];
      },
    };
    const scheduler = new IngestionScheduler({
      database: { isPg: true, getListings: async () => ({ listings: [] }), saveObservationRun: async () => {} },
    });
    scheduler.realScrapers = [fakeScraper];
    await scheduler.runAll({ sourceIds: ['servicelink'], force: true, allowNetwork: true });

    assert.ok(observedCheckpointPath, 'checkpointPath should be set');
    const resolvedTmp = path.resolve(os.tmpdir());
    const resolvedObs = path.resolve(observedCheckpointPath);
    assert.ok(
      resolvedObs.startsWith(resolvedTmp),
      `expected checkpointPath under os.tmpdir() (${resolvedTmp}), got ${resolvedObs}`
    );
    assert.equal(
      resolvedObs.startsWith(path.resolve(process.cwd(), '.cache')),
      false,
      'must not overwrite servicelink checkpointPath to read-only process.cwd()/.cache on Vercel/PG'
    );
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevSlPath === undefined) delete process.env.SERVICELINK_CHECKPOINT_PATH;
    else process.env.SERVICELINK_CHECKPOINT_PATH = prevSlPath;
  }
});

// ---------------------------------------------------------------------------
// 3. server/enrichment/assessor-backfill.js — CONVERTED_STATES includes
//    statewide GIS states (CO, NC, NY, WI, AR, CT) + MN, UT (and still excludes NJ).
// ---------------------------------------------------------------------------
test('CONVERTED_STATES includes statewide GIS states (CO, NC, NY, WI, AR, CT) and MN, UT while excluding NJ', () => {
  for (const state of ['CO', 'NC', 'NY', 'WI', 'AR', 'CT', 'MN', 'UT']) {
    assert.ok(
      CONVERTED_STATES.includes(state),
      `CONVERTED_STATES must include ${state} (got: ${CONVERTED_STATES.join(', ')})`
    );
  }
  assert.equal(CONVERTED_STATES.includes('NJ'), false, 'NJ must remain excluded from CONVERTED_STATES');
  assert.equal(countyEnrolled('CO', 'Denver'), true);
  assert.equal(countyEnrolled('MN', 'Hennepin'), true);
  assert.equal(countyEnrolled('UT', 'Salt Lake'), true);
});

// ---------------------------------------------------------------------------
// 4. server/enrichment/arcgis-parcels.js — FL-PINELLAS uses JUST_LAND +
//    JUST_BUILDING via sumLandAndImprvForTotal instead of CNTY_TAXABLE_VALUE.
// ---------------------------------------------------------------------------
test('FL-PINELLAS sums JUST_LAND + JUST_BUILDING instead of mislabeling post-homestead CNTY_TAXABLE_VALUE as FMV', () => {
  const cfg = COUNTY_ARCGIS_REGISTRY['FL-PINELLAS'];
  assert.ok(cfg, 'FL-PINELLAS config must exist');
  assert.equal(cfg.assessedTotalField, null, 'assessedTotalField must be null so post-homestead CNTY_TAXABLE_VALUE is not used');
  assert.equal(cfg.assessedLandField, 'JUST_LAND');
  assert.equal(cfg.assessedImprvField, 'JUST_BUILDING');
  assert.equal(cfg.sumLandAndImprvForTotal, true, 'sumLandAndImprvForTotal must be true');

  const normalized = normalizeArcgisAttributes(
    {
      PARCELID: '12-34-56-00000-000-0100',
      CNTY_TAXABLE_VALUE: 185000,
      JUST_LAND: 95000,
      JUST_BUILDING: 245000,
      PROPERTY_USE: '0110',
      SITE_ADDRESS: '500 CENTRAL AVE',
    },
    cfg
  );

  assert.equal(normalized.assessedValue.land, 95000);
  assert.equal(normalized.assessedValue.improvements, 245000);
  assert.equal(
    normalized.assessedValue.total,
    340000,
    'total must equal JUST_LAND + JUST_BUILDING (340000), not CNTY_TAXABLE_VALUE (185000)'
  );
});

// ---------------------------------------------------------------------------
// 5. server/enrichment/repair-live-enrichment.js — Pass 1 & Pass 2 have
//    bounded LIMIT + targeted WHERE, and Pass 5 parenthesizes source_key IN
//    inside the 12-hour staleness check.
// ---------------------------------------------------------------------------
test('repairLiveEnrichment bounds Pass 1 & Pass 2 with LIMIT + targeted WHERE and parenthesizes Pass 5 source_key inside 12-hour staleness', async () => {
  const executedSql = [];
  const capturePool = {
    async query(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      executedSql.push(normalized);
      return { rows: [] };
    },
  };

  await repairLiveEnrichment({
    pool: capturePool,
    dryRun: false,
    now: Date.parse('2026-11-29T00:00:00.000Z'),
  });

  const pass1Sql = executedSql.find((s) => s.startsWith('SELECT') && s.includes("state = 'NJ'") && s.includes('assessorRoll'));
  assert.ok(pass1Sql, 'Pass 1 SQL should be executed');
  assert.match(pass1Sql, /\bLIMIT\s+\d+\b/i, `Pass 1 must include bounded LIMIT, got: ${pass1Sql}`);

  const pass2Sql = executedSql.find((s) => s.startsWith('SELECT') && s.includes("WHERE source_key = 'civilview'"));
  assert.ok(pass2Sql, 'Pass 2 SQL should be executed');
  assert.match(pass2Sql, /\bLIMIT\s+\d+\b/i, `Pass 2 must include bounded LIMIT, got: ${pass2Sql}`);
  assert.match(pass2Sql, /judgment_amount\s+IS\s+NULL/i, `Pass 2 must filter to rows needing judgment/upset parse, got: ${pass2Sql}`);

  const pass5Sql = executedSql.find((s) => s.startsWith('SELECT') && s.includes('triage_priority IS NULL'));
  assert.ok(pass5Sql, 'Pass 5 SQL should be executed');
  assert.equal(
    /INTERVAL\s+'12 hours'\s+OR\s+source_key\s+IN/i.test(pass5Sql),
    false,
    `Pass 5 must NOT have unconditional OR source_key IN (...) outside the 12-hour staleness guard: ${pass5Sql}`
  );
  assert.match(
    pass5Sql,
    /triage_priority_refreshed_at\s*<\s*NOW\(\)\s*-\s*INTERVAL\s*'12 hours'\s+AND\s*\(/i,
    `Pass 5 must gate source_key IN (...) inside the 12-hour staleness check: ${pass5Sql}`
  );
});

// ---------------------------------------------------------------------------
// 6. server/enrichment/public-benchmark-consensus.js — HPI-indexed value
//    prefers assessorRoll.marketComparison over raw fractional assessedValue.
// ---------------------------------------------------------------------------
test('computePublicBenchmarkConsensus indexes HPI from assessorRoll.marketComparison for fractional-assessment counties (OH 35%, MI 50%, CT 70%)', () => {
  const hpiSeries = {
    version: 1,
    sourceUrl: 'https://www.fhfa.gov/data/hpi',
    retrievedAt: '2026-11-01T00:00:00Z',
    datasetSha256: 'c'.repeat(64),
    values: {
      OH: { '2020Q2': 200, '2026Q1': 300 }, // exact 1.5x multiplier
      MI: { '2020Q2': 200, '2026Q1': 300 },
      CT: { '2020Q2': 200, '2026Q1': 300 },
    },
  };

  // OH Cuyahoga: 35% statutory assessment ratio -> raw 35,000 => marketComparison 100,000 => 1.5x HPI = 150,000
  const ohRes = computePublicBenchmarkConsensus({
    state: 'OH',
    county: 'Cuyahoga',
    zip: '44114',
    assessmentYear: 2020,
    assessmentPeriod: '2020Q2',
    parcel: {
      countyKey: 'OH-CUYAHOGA',
      canonicalApn: '101-01-001',
      assessedValue: { total: 35000 },
    },
  }, { hpiSeries });

  assert.equal(ohRes.assessorRoll.assessedValue, 35000);
  assert.equal(ohRes.assessorRoll.marketComparison, 100000);
  assert.equal(
    ohRes.assessedTrajectory.hpiAdjustedAssessedValue,
    150000,
    'OH 35% fractional roll must be HPI-indexed from marketComparison (100k * 1.5 = 150k), not raw 35k (52.5k)'
  );

  // MI Wayne: 50% statutory assessment ratio -> raw 50,000 => marketComparison 100,000 => 1.5x HPI = 150,000
  const miRes = computePublicBenchmarkConsensus({
    state: 'MI',
    county: 'Wayne',
    zip: '48226',
    assessmentYear: 2020,
    assessmentPeriod: '2020Q2',
    parcel: {
      countyKey: 'MI-WAYNE',
      canonicalApn: '010001',
      assessedValue: { total: 50000 },
    },
  }, { hpiSeries });

  assert.equal(miRes.assessorRoll.marketComparison, 100000);
  assert.equal(miRes.assessedTrajectory.hpiAdjustedAssessedValue, 150000);

  // CT Hartford: 70% statutory assessment ratio -> raw 140,000 => marketComparison 200,000 => 1.5x HPI = 300,000
  const ctRes = computePublicBenchmarkConsensus({
    state: 'CT',
    county: 'Hartford',
    zip: '06103',
    assessmentYear: 2020,
    assessmentPeriod: '2020Q2',
    parcel: {
      countyKey: 'CT-HARTFORD',
      canonicalApn: '100-200',
      assessedValue: { total: 140000 },
    },
  }, { hpiSeries });

  assert.equal(ctRes.assessorRoll.marketComparison, 200000);
  assert.equal(ctRes.assessedTrajectory.hpiAdjustedAssessedValue, 300000);
});
