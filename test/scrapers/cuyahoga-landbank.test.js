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
