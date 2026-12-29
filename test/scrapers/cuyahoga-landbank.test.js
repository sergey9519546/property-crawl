'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cuyahogaLandbank = require('../../server/scrapers/cuyahoga-landbank');
const {
  CuyahogaLandBankScraper,
  parseCuyahogaTableHtml,
  parseCuyahogaStatus,
  CUYAHOGA_COUNTY_FIPS,
} = cuyahogaLandbank;
const { servesListings } = require('../../server/sources/catalog');
const { inspectSourceRecordUrl } = require('../../server/scrapers/source-policy');

const SAMPLE_HTML = `
<div class="parcel-views">
  <table data-toggle="table" id="parcel-list-table">
    <thead>
      <tr>
        <th>Parcel number</th><th>Number</th><th>Street</th><th>City</th><th>Ward</th><th>Date Posted</th><th>Status</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><a href="/property-detail/?parcel_id=672-22-032">672-22-032</a></td>
        <td>1825</td>
        <td>Windermere St</td>
        <td>East Cleveland</td>
        <td></td>
        <td>November 9, 2026</td>
        <td><p><span>Vacant Land - Available</span></p></td>
      </tr>
      <tr>
        <td><a href="/property-detail/?parcel_id=109-11-045">109-11-045</a></td>
        <td>1240</td>
        <td>E 115th St</td>
        <td>Cleveland</td>
        <td>9</td>
        <td>October 12, 2026</td>
        <td><p><span>Renovated - For Sale ($209,900)</span></p></td>
      </tr>
      <tr>
        <td><a href="/property-detail/?parcel_id=111-22-033">111-22-033</a></td>
        <td>500</td>
        <td>Superior Ave</td>
        <td>Cleveland</td>
        <td>3</td>
        <td>October 1, 2026</td>
        <td><p><span>Renovation Underway - Available Soon</span></p></td>
      </tr>
      <tr>
        <td><a href="/property-detail/?parcel_id=999-00-001">999-00-001</a></td>
        <td>777</td>
        <td>Euclid Ave</td>
        <td>Cleveland</td>
        <td>5</td>
        <td>September 1, 2026</td>
        <td><p><span>Renovated - Pending Transfer</span></p></td>
      </tr>
    </tbody>
  </table>
</div>
`;

test('parseCuyahogaStatus separates vacant land, explicit For Sale pricing, upcoming, and pending transfer', () => {
  assert.deepEqual(parseCuyahogaStatus('Vacant Land - Available'), {
    skip: false,
    status: 'active',
    propType: 'Vacant Land',
    openingBid: null,
    statusText: 'Vacant Land - Available',
  });
  assert.deepEqual(parseCuyahogaStatus('Renovated - For Sale ($209,900)'), {
    skip: false,
    status: 'active',
    propType: 'Single Family',
    openingBid: 209900,
    statusText: 'Renovated - For Sale ($209,900)',
  });
  assert.equal(parseCuyahogaStatus('Renovation Underway - Available Soon').status, 'scheduled');
  assert.equal(parseCuyahogaStatus('Renovated - Pending Transfer').skip, true);
});

test('parseCuyahogaTableHtml extracts active/upcoming rows, skips Pending Transfer, and builds valid sourceUrls', () => {
  const listings = parseCuyahogaTableHtml(SAMPLE_HTML);
  assert.equal(listings.length, 3);

  const [vacant, renovated, underway] = listings;
  assert.equal(vacant.id, 'cuyahoga-landbank-672-22-032');
  assert.equal(vacant.address, '1825 Windermere St');
  assert.equal(vacant.city, 'East Cleveland');
  assert.equal(vacant.county, 'Cuyahoga');
  assert.equal(vacant.state, 'OH');
  assert.equal(vacant.countyFips, CUYAHOGA_COUNTY_FIPS);
  assert.equal(vacant.propType, 'Land');
  assert.equal(vacant.openingBid, null);
  assert.equal(vacant.estLow, null);
  assert.equal(vacant.estHigh, null);
  assert.equal(vacant.sourceUrl, 'https://cuyahogalandbank.org/property-detail/?parcel_id=672-22-032');
  assert.equal(inspectSourceRecordUrl('cuyahoga-landbank', vacant.sourceUrl).isValid, true);
  assert.ok(vacant.raw.includes('672-22-032'));

  assert.equal(renovated.propType, 'Single Family');
  assert.equal(renovated.openingBid, 209900);
  assert.equal(underway.status, 'scheduled');
});

test('CuyahogaLandBankScraper respects maxRecords, captures raw publisher records, and passes catalog gate', async () => {
  const scraper = new CuyahogaLandBankScraper({ maxRecords: 2, sleep: async () => {} });
  scraper.requestText = async () => SAMPLE_HTML;

  const listings = await scraper.scrapeFeed();
  assert.equal(listings.length, 2);
  assert.equal(scraper.lastRunReport.totalMatched, 3);
  assert.equal(scraper.lastRunReport.truncated, true);
  const raw0 = scraper.getRawPublisherRecord(listings[0]);
  assert.equal(raw0.parcelId, '672-22-032');
  assert.equal(cuyahogaLandbank.sourceKey, 'cuyahoga-landbank');
  assert.equal(servesListings('cuyahoga-landbank'), true);
});

test('cuyahoga-landbank persists to embedded Postgres without sources(key) FK violations', async () => {
  const { startEmbeddedPostgres } = require('../../server/db/pglite-pool');
  const { migrate } = require('../../scripts/discovery-migrate');
  const { DatabaseClient } = require('../../server/db/client');
  const { recordSourceRun } = require('../../server/db/observations-persistence');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuy-pg-fk-'));
  try {
    const started = await startEmbeddedPostgres({ dataDir, log: () => {} });
    try {
      await migrate(started.pool);
      const srcRes = await started.pool.query("SELECT key FROM sources WHERE key = 'cuyahoga-landbank'");
      assert.equal(srcRes.rows.length, 1, 'migration 048 must seed cuyahoga-landbank in sources');

      // Also verify self-healing auto-registration if a pre-048 DB lacks the row
      await started.pool.query("DELETE FROM sources WHERE key = 'cuyahoga-landbank'");

      const scraper = new CuyahogaLandBankScraper({ maxRecords: 2, sleep: async () => {} });
      scraper.requestText = async () => SAMPLE_HTML;
      const listings = await scraper.scrapeFeed();
      assert.equal(listings.length, 2);

      const db = new DatabaseClient({ pool: started.pool, isPg: true });
      const count = await db.createListingsBulk(listings);
      assert.equal(count, 2);

      const obsRes = await recordSourceRun(started.pool, 'cuyahoga-landbank', {
        listings,
        accepted: 2,
        rejected: 0,
      });
      assert.equal(obsRes.skipped, undefined);
      assert.equal(obsRes.accepted, 2);

      const saved = await started.pool.query("SELECT id, source_key FROM listings WHERE source_key = 'cuyahoga-landbank'");
      assert.equal(saved.rows.length, 2);
    } finally {
      await started.pool.end();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cuyahoga-landbank exposes bounded collectionScope and Migration 014 clean run report', async () => {
  const { collectionScope } = require('../../server/scrapers/collection-scope');
  const { sanitizeRunReport } = require('../../server/discovery/run-report');
  const scraper = new CuyahogaLandBankScraper({ sleep: async () => {} });
  const scope = collectionScope(scraper);
  assert.ok(scope && scope.endpoint.startsWith('https://'));
  assert.deepEqual(scraper.getCollectionScope(), scope);

  scraper.requestText = async () => SAMPLE_HTML;
  const listings = await scraper.scrapeFeed();
  assert.equal(listings.length, 3);
  assert.equal(scraper.lastRunReport.complete, true);
  assert.equal(scraper.lastRunReport.fullSweepComplete, true);
  assert.equal(scraper.lastRunReport.truncated, false);
  assert.equal(scraper.lastRunReport.recordsRejected, 0);
  assert.deepEqual(scraper.lastRunReport.scope, scope);
  const sanitized = sanitizeRunReport(scraper.lastRunReport, { accepted: 3, ingestionRejected: 0 });
  assert.deepEqual(sanitized.acquisitionScope, scope);
});


test('CuyahogaLandBankScraper paginates 126-row HTML across 3 slices of 60 with setCheckpoint and rotating offset cursor', async () => {
  const rows = [];
  for (let i = 1; i <= 126; i += 1) {
    const parcelId = `100-00-${String(i).padStart(3, '0')}`;
    rows.push(`
      <tr>
        <td><a href="/property-detail/?parcel_id=${parcelId}">${parcelId}</a></td>
        <td>${1000 + i}</td>
        <td>Euclid Ave</td>
        <td>Cleveland</td>
        <td>5</td>
        <td>October 12, 2026</td>
        <td><p><span>Vacant Land - Available</span></p></td>
      </tr>
    `);
  }
  const html126 = `<table id="parcel-list-table"><tbody>${rows.join('\n')}</tbody></table>`;

  const scraper = new CuyahogaLandBankScraper({ maxRecords: 60, sleep: async () => {} });
  scraper.requestText = async () => html126;

  // Slice 1: 0..60 -> token '60'
  const slice1 = await scraper.scrapeFeed();
  assert.equal(slice1.length, 60);
  assert.equal(scraper.lastRunReport.nextContinuationToken, '60');
  assert.equal(scraper.lastRunReport.continuationToken, '60');
  assert.equal(scraper.lastRunReport.nextCursor, '60');
  assert.equal(scraper.lastRunReport.truncated, true);
  assert.equal(scraper.lastRunReport.partialSweep, true);
  assert.equal(scraper.lastRunReport.complete, false);
  assert.equal(scraper.lastRunReport.fullSweepComplete, false);

  // Slice 2: 60..120 -> token '120' via setCheckpoint
  assert.equal(typeof scraper.setCheckpoint, 'function');
  scraper.setCheckpoint({ continuationToken: scraper.lastRunReport.nextContinuationToken });
  const slice2 = await scraper.scrapeFeed();
  assert.equal(slice2.length, 60);
  assert.equal(scraper.lastRunReport.nextContinuationToken, '120');
  assert.equal(scraper.lastRunReport.continuationToken, '120');
  assert.equal(scraper.lastRunReport.nextCursor, '120');
  assert.equal(scraper.lastRunReport.truncated, true);
  assert.equal(scraper.lastRunReport.partialSweep, true);
  assert.equal(scraper.lastRunReport.complete, false);
  assert.equal(scraper.lastRunReport.fullSweepComplete, false);

  // Slice 3: 120..126 -> wraps '0' via options.cursor object
  const slice3 = await scraper.scrapeFeed({ cursor: { nextCursor: scraper.lastRunReport.nextCursor } });
  assert.equal(slice3.length, 6);
  assert.equal(scraper.lastRunReport.nextContinuationToken, '0');
  assert.equal(scraper.lastRunReport.continuationToken, '0');
  assert.equal(scraper.lastRunReport.nextCursor, '0');
  assert.equal(scraper.lastRunReport.truncated, false);
  assert.equal(scraper.lastRunReport.partialSweep, true);
  assert.equal(scraper.lastRunReport.complete, false);
  assert.equal(scraper.lastRunReport.fullSweepComplete, false);

  const allIds = new Set([...slice1, ...slice2, ...slice3].map((l) => l.id));
  assert.equal(allIds.size, 126);

  // Out-of-range offset resets to 0, negative offset clamps to 0
  const wrapped = await scraper.scrapeFeed({ checkpoint: { offset: 999 } });
  assert.equal(wrapped.length, 60);
  assert.equal(wrapped[0].id, slice1[0].id);

  const clamped = await scraper.scrapeFeed({ continuationToken: '-15' });
  assert.equal(clamped.length, 60);
  assert.equal(clamped[0].id, slice1[0].id);
});
