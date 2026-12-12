'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const mecklenburgTax = require('../../server/scrapers/mecklenburg-tax');
const {
  MecklenburgTaxScraper,
  parseMecklenburgFeature,
  MECKLENBURG_COUNTY_FIPS,
} = mecklenburgTax;
const { servesListings } = require('../../server/sources/catalog');
const { inspectSourceRecordUrl } = require('../../server/scrapers/source-policy');

function makeFeature(overrides = {}) {
  return {
    attributes: {
      objectid: 101,
      parcel_id: '00747106',
      situs: '16024  DAVIDSON-CONCORD RD',
      po_name: 'HUNTERSVILLE',
      zip: '28078',
      due_amount: 9187.33,
      amt_totalvalue: 470400,
      num_bedrooms: 3,
      cnt_fullbaths: 2,
      bill_count: 4,
      attorney: 'INREM',
      proplabel: 'Single Family Residence',
      proptype: 'Residential',
      latitude: '35.41234',
      longitude: '-80.82345',
      doc_path: 'https://gis.mecklenburgcountync.gov/BPO_Input/PDF/00747106/16024  Davidson-Concord Rd.pdf',
      ...overrides,
    },
  };
}

test('parseMecklenburgFeature enforces semantic truth (openingBid=null, assessedValue set, non-empty raw)', () => {
  const listing = parseMecklenburgFeature(makeFeature());
  assert.ok(listing);
  assert.equal(listing.id, 'mecklenburg-tax-00747106');
  assert.equal(listing.source, 'mecklenburg-tax');
  assert.equal(listing.address, '16024 DAVIDSON-CONCORD RD');
  assert.equal(listing.city, 'Huntersville');
  assert.equal(listing.county, 'Mecklenburg');
  assert.equal(listing.state, 'NC');
  assert.equal(listing.zip, '28078');
  assert.equal(listing.countyFips, MECKLENBURG_COUNTY_FIPS);
  assert.equal(listing.apn, '00747106');
  assert.equal(listing.distressType, 'tax_sale');
  assert.equal(listing.propType, 'Single Family');
  assert.equal(listing.openingBid, null, 'delinquent tax due_amount must never be fabricated as openingBid');
  assert.equal(listing.estLow, null);
  assert.equal(listing.estHigh, null);
  assert.equal(listing.assessed, 470400);
  assert.equal(listing.assessedValue, 470400);
  assert.equal(listing.triage?.distressStage, 'tax_sale');
  assert.equal(listing.beds, 3);
  assert.equal(listing.baths, 2);
  assert.equal(listing.sourceUrl, 'https://meckags.mecklenburgcountync.gov/server/rest/services/TaxForeclosures/MapServer/0/101');
  assert.equal(inspectSourceRecordUrl('mecklenburg-tax', listing.sourceUrl).isValid, true);
  assert.ok(listing.raw.includes('00747106') && listing.raw.includes('$9,187.33'));
  assert.equal(
    listing.provenance.documentUrl,
    'https://gis.mecklenburgcountync.gov/BPO_Input/PDF/00747106/16024%20%20Davidson-Concord%20Rd.pdf'
  );
});

test('parseMecklenburgFeature maps Land Only to Land and skips invalid situs', () => {
  const land = parseMecklenburgFeature(makeFeature({ proplabel: 'Land Only', num_bedrooms: null, cnt_fullbaths: null }));
  assert.equal(land.propType, 'Land');
  assert.equal(parseMecklenburgFeature(makeFeature({ situs: 'PO BOX 123' })), null);
  assert.equal(parseMecklenburgFeature(makeFeature({ parcel_id: '' })), null);
});

test('MecklenburgTaxScraper paginates, captures raw publisher records, and honors catalog admission', async () => {
  const scraper = new MecklenburgTaxScraper({ maxRecords: 2, sleep: async () => {} });
  let calls = 0;
  scraper.requestText = async () => {
    calls += 1;
    if (calls === 1) {
      return JSON.stringify({
        exceededTransferLimit: true,
        features: [makeFeature({ objectid: 1, parcel_id: '00721101' })],
      });
    }
    return JSON.stringify({
      exceededTransferLimit: false,
      features: [makeFeature({ objectid: 2, parcel_id: '00721102', situs: '15040 JUNE WASHAM RD' })],
    });
  };

  const listings = await scraper.scrapeFeed();
  assert.equal(listings.length, 2);
  assert.equal(calls, 2);
  const raw0 = scraper.getRawPublisherRecord(listings[0]);
  assert.equal(raw0.feature.parcel_id, '00721101');
  assert.equal(mecklenburgTax.sourceKey, 'mecklenburg-tax');
  assert.equal(servesListings('mecklenburg-tax'), true);
});

test('mecklenburg-tax persists to embedded Postgres without sources(key) FK violations', async () => {
  const { startEmbeddedPostgres } = require('../../server/db/pglite-pool');
  const { migrate } = require('../../scripts/discovery-migrate');
  const { DatabaseClient } = require('../../server/db/client');
  const { recordSourceRun } = require('../../server/db/observations-persistence');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meck-pg-fk-'));
  try {
    const started = await startEmbeddedPostgres({ dataDir, log: () => {} });
    try {
      await migrate(started.pool);
      const srcRes = await started.pool.query("SELECT key FROM sources WHERE key = 'mecklenburg-tax'");
      assert.equal(srcRes.rows.length, 1, 'migration 048 must seed mecklenburg-tax in sources');

      // Also verify self-healing auto-registration if a pre-048 DB lacks the row
      await started.pool.query("DELETE FROM sources WHERE key = 'mecklenburg-tax'");

      const scraper = new MecklenburgTaxScraper({ maxRecords: 1, sleep: async () => {} });
      scraper.requestText = async () => JSON.stringify({
        exceededTransferLimit: false,
        features: [makeFeature()],
      });
      const listings = await scraper.scrapeFeed();
      assert.equal(listings.length, 1);

      const db = new DatabaseClient({ pool: started.pool, isPg: true });
      const count = await db.createListingsBulk(listings);
      assert.equal(count, 1);

      const obsRes = await recordSourceRun(started.pool, 'mecklenburg-tax', {
        listings,
        accepted: 1,
        rejected: 0,
      });
      assert.equal(obsRes.skipped, undefined);
      assert.equal(obsRes.accepted, 1);

      const saved = await started.pool.query("SELECT id, source_key, assessed_value FROM listings WHERE id = 'mecklenburg-tax-00747106'");
      assert.equal(saved.rows.length, 1);
      assert.equal(saved.rows[0].source_key, 'mecklenburg-tax');
      assert.equal(Number(saved.rows[0].assessed_value), 470400);
    } finally {
      await started.pool.end();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mecklenburg-tax exposes bounded collectionScope and Migration 014 clean run report', async () => {
  const { collectionScope } = require('../../server/scrapers/collection-scope');
  const { sanitizeRunReport } = require('../../server/discovery/run-report');
  const scraper = new MecklenburgTaxScraper({ sleep: async () => {} });
  const scope = collectionScope(scraper);
  assert.ok(scope && scope.endpoint.startsWith('https://'));
  assert.deepEqual(scraper.getCollectionScope(), scope);

  scraper.requestText = async () => JSON.stringify({
    exceededTransferLimit: false,
    features: [makeFeature(), makeFeature({ objectid: 102, parcel_id: '00747107', situs: 'PO BOX 1' })],
  });
  const listings = await scraper.scrapeFeed();
  assert.equal(listings.length, 1);
  assert.equal(scraper.lastRunReport.complete, true);
  assert.equal(scraper.lastRunReport.fullSweepComplete, true);
  assert.equal(scraper.lastRunReport.truncated, false);
  assert.equal(scraper.lastRunReport.recordsRejected, 0);
  assert.equal(scraper.lastRunReport.recordsSkipped, 1);
  assert.deepEqual(scraper.lastRunReport.scope, scope);
  const sanitized = sanitizeRunReport(scraper.lastRunReport, { accepted: 1, ingestionRejected: 0 });
  assert.deepEqual(sanitized.acquisitionScope, scope);
});
