'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  MIN_QUALIFIED_COMPS,
  extractCandidateDeedRecords,
  computeQualifiedDeedComps,
  loadPeerListingsForDeedComps,
} = require('../server/enrichment/deed-comps');

const AS_OF = '2026-11-24T00:00:00Z';

describe('Wave A38: L2 Arms-Length Deed Comps via durable_kv_cache', () => {
  test('durable_kv_cache parcel records supply arms-length L2 comps when listings alone has < 3', async () => {
    const queries = [];
    const mockPool = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('FROM listings')) {
          return {
            rows: [
              {
                id: 'listing-peer-1',
                state: 'NJ',
                county: 'Monmouth',
                city: 'Freehold',
                zip: '07728',
                address: '101 Oak St',
                sqft: 1800,
                assessor_parcel: {
                  apn: '16-001-01',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '101 Oak St',
                  sqft: 1800,
                  lastSalePrice: 360000,
                  lastSaleDate: '2026-07-15',
                  nuCode: '00',
                },
              },
            ],
          };
        }
        if (sql.includes('FROM durable_kv_cache')) {
          return {
            rows: [
              {
                cache_key: 'nj:monmouth:16-002-02',
                payload: {
                  apn: '16-002-02',
                  state: 'NJ',
                  county: 'Monmouth',
                  city: 'Freehold',
                  zip: '07728',
                  address: '202 Maple Ave',
                  sqft: 2000,
                  lastSalePrice: 440000,
                  lastSaleDate: '2026-08-20',
                  nuCode: '00',
                },
              },
              {
                cache_key: 'nj:monmouth:16-003-03',
                payload: {
                  parcelId: '16-003-03',
                  state: 'NJ',
                  countyName: 'Monmouth County',
                  city: 'Freehold',
                  zip: '07728',
                  situsAddress: '303 Pine Rd',
                  livingAreaSqft: 2200,
                  salePrice: 550000,
                  saleDate: '2026-09-10',
                  nuCode: '',
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const subjectListing = {
      id: 'subject-1',
      state: 'NJ',
      county: 'Monmouth',
      zip: '07728',
      address: '10 Main St',
      apn: '16-000-01',
    };

    const peers = await loadPeerListingsForDeedComps(mockPool, subjectListing, { limit: 50 });
    assert.equal(peers.length, 3);
    assert.equal(queries.length, 2);

    const kvQuery = queries[1];
    assert.match(kvQuery.sql, /namespace IN \('arcgis_parcel', 'florida_parcel'\)/);
    assert.match(kvQuery.sql, /\(expires_at IS NULL OR expires_at > NOW\(\)\)/);
    assert.match(kvQuery.sql, /UPPER\(COALESCE\(/);
    assert.match(kvQuery.sql, /LIMIT \$4/);
    assert.deepEqual(kvQuery.params, ['NJ', '07728', 'monmouth', 50]);

    const records = extractCandidateDeedRecords(subjectListing, { peerListings: peers });
    const result = computeQualifiedDeedComps(records, {
      zip: '07728',
      asOf: AS_OF,
    });

    assert.equal(result.available, true);
    assert.equal(result.sampleSize, 3);
    assert.equal(result.sqftSampleSize, 3);
    assert.equal(result.medianSalePrice, 440000);
    // $/sqft: 360000/1800=200, 440000/2000=220, 550000/2200=250 -> median 220
    assert.equal(result.medianPricePerSqft, 220);
  });

  test('deduplicates subject parcel and duplicate addresses or APNs across listings and durable_kv_cache', async () => {
    const mockPool = {
      async query(sql) {
        if (sql.includes('FROM listings')) {
          return {
            rows: [
              {
                id: 'peer-1',
                state: 'NJ',
                county: 'Monmouth',
                zip: '07728',
                address: '101 Oak St',
                sqft: 1800,
                assessor_parcel: {
                  apn: '16-001-01',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '101 Oak St',
                  sqft: 1800,
                  lastSalePrice: 360000,
                  lastSaleDate: '2026-07-15',
                  nuCode: '00',
                },
              },
            ],
          };
        }
        if (sql.includes('FROM durable_kv_cache')) {
          return {
            rows: [
              // Matches subject by APN
              {
                cache_key: 'kv-subject-apn',
                payload: {
                  apn: '16-000-01',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '999 Different Label St',
                  sqft: 1500,
                  lastSalePrice: 300000,
                  lastSaleDate: '2026-08-01',
                  nuCode: '00',
                },
              },
              // Matches subject by normalized address
              {
                cache_key: 'kv-subject-addr',
                payload: {
                  apn: '16-999-99',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '10 Main St.',
                  sqft: 1500,
                  lastSalePrice: 300000,
                  lastSaleDate: '2026-08-01',
                  nuCode: '00',
                },
              },
              // Matches listings peer-1 by normalized address
              {
                cache_key: 'kv-dup-peer-addr',
                payload: {
                  apn: '16-001-99',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '101 OAK ST',
                  sqft: 1800,
                  lastSalePrice: 360000,
                  lastSaleDate: '2026-07-15',
                  nuCode: '00',
                },
              },
              // Matches listings peer-1 by APN
              {
                cache_key: 'kv-dup-peer-apn',
                payload: {
                  apn: '1600101',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '101 Oak Street',
                  sqft: 1800,
                  lastSalePrice: 360000,
                  lastSaleDate: '2026-07-15',
                  nuCode: '00',
                },
              },
              // Truly distinct peer
              {
                cache_key: 'kv-unique-1',
                payload: {
                  apn: '16-002-02',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '202 Maple Ave',
                  sqft: 2000,
                  lastSalePrice: 440000,
                  lastSaleDate: '2026-08-20',
                  nuCode: '00',
                },
              },
              // Duplicate of kv-unique-1 inside durable_kv_cache
              {
                cache_key: 'kv-unique-1-geo',
                payload: {
                  apn: '16-002-02',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '202 Maple Ave',
                  sqft: 2000,
                  lastSalePrice: 440000,
                  lastSaleDate: '2026-08-20',
                  nuCode: '00',
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const subjectListing = {
      id: 'subject-1',
      state: 'NJ',
      county: 'Monmouth',
      zip: '07728',
      address: '10 Main St',
      apn: '16-000-01',
    };

    const peers = await loadPeerListingsForDeedComps(mockPool, subjectListing);
    assert.equal(peers.length, 2);
    assert.deepEqual(
      peers.map((p) => p.id),
      ['peer-1', 'kv-unique-1'],
    );
  });

  test('excludes distressed, nominal, NJ non-usable, and FL unqualified sales from durable_kv_cache', async () => {
    const mockPool = {
      async query(sql) {
        if (sql.includes('FROM listings')) {
          return { rows: [] };
        }
        if (sql.includes('FROM durable_kv_cache')) {
          return {
            rows: [
              // Excluded: NJ non-usable NU code '01'
              {
                cache_key: 'kv-nj-nu',
                payload: {
                  apn: 'FL-1',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  address: '10 Bay St',
                  sqft: 1500,
                  lastSalePrice: 280000,
                  lastSaleDate: '2026-08-01',
                  nuCode: '01',
                },
              },
              // Excluded: FL unqualified QUAL_CD1 '12'
              {
                cache_key: 'kv-fl-unqual',
                payload: {
                  rawParcelId: 'FL-2',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  properties: {
                    state: 'FL',
                    county: 'Duval',
                    zip: '32202',
                    address: '20 Bay St',
                    SALE_PRC1: 310000,
                    SALE_YR1: 2026,
                    SALE_MO1: 8,
                    QUAL_CD1: '12',
                    TOT_LVG_AR: 1600,
                  },
                },
              },
              // Excluded: nominal price ($100 <= 1000)
              {
                cache_key: 'kv-nominal',
                payload: {
                  apn: 'FL-3',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  address: '30 Bay St',
                  sqft: 1600,
                  lastSalePrice: 100,
                  lastSaleDate: '2026-09-01',
                  QUAL_CD1: '01',
                },
              },
              // Excluded: distressed Sheriff Deed
              {
                cache_key: 'kv-distressed',
                payload: {
                  apn: 'FL-4',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  address: '40 Bay St',
                  sqft: 1700,
                  lastSalePrice: 320000,
                  lastSaleDate: '2026-09-05',
                  deedType: 'Sheriff Deed',
                },
              },
              // Valid qualified FL sale #1
              {
                cache_key: 'kv-fl-valid-1',
                payload: {
                  apn: 'FL-5',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  address: '50 Bay St',
                  properties: {
                    state: 'FL',
                    county: 'Duval',
                    zip: '32202',
                    address: '50 Bay St',
                    SALE_PRC1: 350000,
                    SALE_YR1: 2026,
                    SALE_MO1: 9,
                    QUAL_CD1: '01',
                    TOT_LVG_AR: 1750,
                  },
                },
              },
              // Valid qualified FL sale #2
              {
                cache_key: 'kv-fl-valid-2',
                payload: {
                  apn: 'FL-6',
                  state: 'FL',
                  county: 'Duval',
                  zip: '32202',
                  address: '60 Bay St',
                  sqft: 1800,
                  lastSalePrice: 390000,
                  lastSaleDate: '2026-10-01',
                  QUAL_CD1: '02',
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const subjectListing = {
      id: 'subject-fl',
      state: 'FL',
      county: 'Duval',
      zip: '32202',
      address: '1 Riverfront Pl',
      apn: 'FL-0',
    };

    const peers = await loadPeerListingsForDeedComps(mockPool, subjectListing);
    assert.equal(peers.length, 6);

    const records = extractCandidateDeedRecords(subjectListing, { peerListings: peers });
    const result = computeQualifiedDeedComps(records, {
      zip: '32202',
      asOf: AS_OF,
    });

    // Only 2 qualified comps remain (< MIN_QUALIFIED_COMPS = 3), so medianSalePrice must be withheld
    assert.equal(MIN_QUALIFIED_COMPS, 3);
    assert.equal(result.available, false);
    assert.equal(result.reason, 'insufficient_qualified_comps');
    assert.equal(result.sampleSize, 2);
    assert.equal(result.excludedCount, 4);
    assert.equal(result.medianSalePrice, null);
    assert.equal(result.medianPricePerSqft, null);
  });

  test('fails soft without throwing when durable_kv_cache table is missing', async () => {
    const mockPool = {
      async query(sql) {
        if (sql.includes('FROM listings')) {
          return {
            rows: [
              {
                id: 'listing-peer-1',
                state: 'NJ',
                county: 'Monmouth',
                city: 'Freehold',
                zip: '07728',
                address: '101 Oak St',
                sqft: 1800,
                assessor_parcel: {
                  apn: '16-001-01',
                  state: 'NJ',
                  county: 'Monmouth',
                  zip: '07728',
                  address: '101 Oak St',
                  sqft: 1800,
                  lastSalePrice: 360000,
                  lastSaleDate: '2026-07-15',
                  nuCode: '00',
                },
              },
            ],
          };
        }
        if (sql.includes('FROM durable_kv_cache')) {
          const err = new Error('relation "durable_kv_cache" does not exist');
          err.code = '42P01';
          throw err;
        }
        return { rows: [] };
      },
    };

    const subjectListing = {
      id: 'subject-1',
      state: 'NJ',
      county: 'Monmouth',
      zip: '07728',
      address: '10 Main St',
      apn: '16-000-01',
    };

    const peers = await loadPeerListingsForDeedComps(mockPool, subjectListing);
    assert.equal(peers.length, 1);
    assert.equal(peers[0].id, 'listing-peer-1');
  });
});
