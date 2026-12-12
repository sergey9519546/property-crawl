'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const detroitDlba = require('../../server/scrapers/detroit-dlba');
const {
  DetroitDlbaScraper,
  DLBA_FOR_SALE_STATUSES,
  parseDlbaFeature,
} = require('../../server/scrapers/detroit-dlba');
const { inspectSourceRecordUrl } = require('../../server/scrapers/source-policy');
const { servesListings } = require('../../server/sources/catalog');
const { SheriffSaleScraper, DEFAULT_FL_COUNTIES } = require('../../server/scrapers/sheriff');

function makeFeature(overrides = {}) {
  return {
    attributes: {
      ObjectId: 267,
      name: '17165 Santa Barbara',
      parcel_id: '16027929.',
      inventory_status_socrata: 'Renovation Programs Structure For Sale',
      neighborhood: 'Bagley',
      latitude: 42.418139825,
      longitude: -83.149181492,
      ...overrides,
    },
  };
}

test('parseDlbaFeature accepts all DLBA_FOR_SALE_STATUSES and maps propType/distressType/zero-fabrication', () => {
  assert.equal(DLBA_FOR_SALE_STATUSES.length, 7);

  for (const status of DLBA_FOR_SALE_STATUSES) {
    const listing = parseDlbaFeature(makeFeature({ inventory_status_socrata: status }));
    assert.ok(listing, `expected listing for status: ${status}`);
    assert.equal(listing.id, 'detroit-dlba-16027929');
    assert.equal(listing.source, 'detroit-dlba');
    assert.equal(listing.city, 'Detroit');
    assert.equal(listing.county, 'Wayne');
    assert.equal(listing.state, 'MI');
    assert.equal(listing.apn, '16027929');
    assert.equal(listing.status, 'active');
    assert.equal(listing.openingBid, null);
    assert.equal(listing.estLow, null);
    assert.equal(listing.estHigh, null);
    assert.equal(listing.auctionProgram, status);
    assert.equal(listing.sourceUrl, 'https://buildingdetroit.org/properties/16027929');

    const inspection = inspectSourceRecordUrl('detroit-dlba', listing.sourceUrl);
    assert.equal(inspection.isValid, true, `expected valid sourceUrl for ${status}: ${inspection.error}`);

    if (status === 'Create-a-Project For Sale') {
      assert.equal(listing.propType, 'Commercial');
    } else if (/lot/i.test(status)) {
      assert.equal(listing.propType, 'Land');
    } else {
      assert.equal(listing.propType, 'Single Family');
    }

    if (/auction/i.test(status)) {
      assert.equal(listing.distressType, 'foreclosure_auction');
    } else {
      assert.equal(listing.distressType, 'reo');
    }
  }
});

test('parseDlbaFeature excludes non-for-sale statuses and invalid addresses', () => {
  assert.equal(parseDlbaFeature(makeFeature({ inventory_status_socrata: 'DLBA Owned Lot' })), null);
  assert.equal(parseDlbaFeature(makeFeature({ inventory_status_socrata: 'DLBA Owned Structure' })), null);
  assert.equal(parseDlbaFeature(makeFeature({ inventory_status_socrata: 'Sold' })), null);
  assert.equal(parseDlbaFeature(makeFeature({ name: 'Vacant Lot' })), null);
  assert.equal(parseDlbaFeature(makeFeature({ name: '' })), null);
  assert.equal(parseDlbaFeature(makeFeature({ parcel_id: '' })), null);
});

test('DetroitDlbaScraper captures raw publisher record and paginates via resultOffset', async () => {
  const seenUrls = [];
  const scraper = new DetroitDlbaScraper({
    maxRecords: 3,
    sleep: async () => {},
  });
  scraper.requestText = async (url) => {
    seenUrls.push(url);
    const parsed = new URL(url);
    const offset = Number(parsed.searchParams.get('resultOffset'));
    if (offset === 0) {
      return JSON.stringify({
        exceededTransferLimit: true,
        features: [
          makeFeature({ parcel_id: '16027929.', name: '17165 Santa Barbara', inventory_status_socrata: 'Auction Structure For Sale' }),
          makeFeature({ parcel_id: '16027930.', name: '17171 Santa Barbara', inventory_status_socrata: 'DLBA Owned Lot' }),
        ],
      });
    }
    return JSON.stringify({
      exceededTransferLimit: false,
      features: [
        makeFeature({ parcel_id: '16027931.', name: '17177 Santa Barbara', inventory_status_socrata: 'Own It Now Lot For Sale' }),
      ],
    });
  };

  const listings = await scraper.scrapeFeed();
  assert.equal(seenUrls.length, 2);
  assert.equal(listings.length, 2);
  assert.equal(listings[0].id, 'detroit-dlba-16027929');
  assert.equal(listings[1].id, 'detroit-dlba-16027931');

  const raw0 = scraper.getRawPublisherRecord(listings[0]);
  assert.ok(raw0 && raw0.feature && raw0.sourceUrl);
  assert.equal(raw0.feature.parcel_id, '16027929.');
  assert.equal(raw0.sourceUrl, 'https://buildingdetroit.org/properties/16027929');
  assert.equal(detroitDlba.sourceKey, 'detroit-dlba');
});

test('catalog admits detroit-dlba for listing serving', () => {
  assert.equal(servesListings('detroit-dlba'), true);
});

test('SheriffSaleScraper defaults to all DEFAULT_FL_COUNTIES unless opted out', () => {
  const prev = process.env.SHERIFF_INCLUDE_FL;
  delete process.env.SHERIFF_INCLUDE_FL;
  try {
    const defaultScraper = new SheriffSaleScraper();
    const flCount = defaultScraper.counties.filter((c) => c.state === 'FL').length;
    assert.ok(flCount >= DEFAULT_FL_COUNTIES.length, `expected >= ${DEFAULT_FL_COUNTIES.length} FL counties, got ${flCount}`);

    const optedOut = new SheriffSaleScraper({ includeFlorida: false });
    const optedOutFl = optedOut.counties.filter((c) => c.state === 'FL' && !c.realauction).length;
    assert.equal(optedOutFl, 0);
  } finally {
    if (prev !== undefined) process.env.SHERIFF_INCLUDE_FL = prev;
  }
});

test('detroit-dlba persists to embedded Postgres without sources(key) FK violations', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { startEmbeddedPostgres } = require('../../server/db/pglite-pool');
  const { migrate } = require('../../scripts/discovery-migrate');
  const { DatabaseClient } = require('../../server/db/client');
  const { recordSourceRun } = require('../../server/db/observations-persistence');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlba-pg-fk-'));
  try {
    const started = await startEmbeddedPostgres({ dataDir, log: () => {} });
    try {
      await migrate(started.pool);
      const srcRes = await started.pool.query("SELECT key FROM sources WHERE key = 'detroit-dlba'");
      assert.equal(srcRes.rows.length, 1, 'migration 047 must seed detroit-dlba in sources');

      // Also verify self-healing auto-registration if a pre-047 DB lacks the row
      await started.pool.query("DELETE FROM sources WHERE key = 'detroit-dlba'");

      const scraper = new DetroitDlbaScraper({ maxRecords: 1, sleep: async () => {} });
      scraper.requestText = async () => JSON.stringify({
        exceededTransferLimit: false,
        features: [makeFeature({ parcel_id: '16027929.' })],
      });
      const listings = await scraper.scrapeFeed();
      assert.equal(listings.length, 1);

      const db = new DatabaseClient({ pool: started.pool, isPg: true });
      const count = await db.createListingsBulk(listings);
      assert.equal(count, 1);

      // Single-row createListing() must also succeed in PG mode without ReferenceError
      const single = await db.createListing(listings[0]);
      assert.ok(single && single.id === 'detroit-dlba-16027929');

      const obsRes = await recordSourceRun(started.pool, 'detroit-dlba', {
        listings,
        accepted: 1,
        rejected: 0,
      });
      assert.equal(obsRes.skipped, undefined);
      assert.equal(obsRes.accepted, 1);

      const saved = await started.pool.query("SELECT id, source_key FROM listings WHERE id = 'detroit-dlba-16027929'");
      assert.equal(saved.rows.length, 1);
      assert.equal(saved.rows[0].source_key, 'detroit-dlba');
    } finally {
      await started.pool.end();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('detroit-dlba exposes bounded collectionScope and Migration 014 clean run report', async () => {
  const { collectionScope } = require('../../server/scrapers/collection-scope');
  const { sanitizeRunReport } = require('../../server/discovery/run-report');
  const scraper = new DetroitDlbaScraper({ sleep: async () => {} });
  const scope = collectionScope(scraper);
  assert.ok(scope && scope.endpoint.startsWith('https://'));
  assert.deepEqual(scraper.getCollectionScope(), scope);

  scraper.requestText = async () => JSON.stringify({
    exceededTransferLimit: false,
    features: [makeFeature({ parcel_id: '16027929.' })],
  });
  const listings = await scraper.scrapeFeed();
  assert.equal(listings.length, 1);
  assert.equal(scraper.lastRunReport.complete, true);
  assert.equal(scraper.lastRunReport.fullSweepComplete, true);
  assert.equal(scraper.lastRunReport.truncated, false);
  assert.equal(scraper.lastRunReport.recordsRejected, 0);
  assert.deepEqual(scraper.lastRunReport.scope, scope);
  const sanitized = sanitizeRunReport(scraper.lastRunReport, { accepted: 1, ingestionRejected: 0 });
  assert.deepEqual(sanitized.acquisitionScope, scope);
});
