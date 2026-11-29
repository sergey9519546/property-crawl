'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  checkCamoufoxReadiness,
  auditCrawlerToolchain,
} = require('../scripts/crawler-toolchain-doctor.cjs');

const {
  COUNTY_ARCGIS_REGISTRY,
  STATEWIDE_ARCGIS_REGISTRY,
} = require('../server/enrichment/arcgis-parcels');

test('checkCamoufoxReadiness completes without hanging or ETIMEDOUT', () => {
  const started = Date.now();
  const result = checkCamoufoxReadiness();
  const elapsedMs = Date.now() - started;

  assert.equal(result.name, 'camoufox');
  assert.equal(typeof result.ok, 'boolean');
  assert.ok(elapsedMs < 15000, `Expected checkCamoufoxReadiness to finish <15s, took ${elapsedMs}ms`);

  const execCheck = (result.checks || []).find(c => c.name === 'camoufox-exec');
  assert.equal(execCheck, undefined, `Unexpected camoufox-exec failure: ${execCheck && execCheck.detail}`);
});

test('auditCrawlerToolchain exposes coreReady alongside ready', () => {
  const result = auditCrawlerToolchain();
  assert.equal(typeof result.ready, 'boolean');
  assert.equal(typeof result.coreReady, 'boolean');
  assert.equal(
    result.coreReady,
    Boolean(result.tools.unbrowse.ok && result.tools.scrapling.ok)
  );
  assert.equal(
    result.ready,
    Boolean(result.tools.unbrowse.ok && result.tools.scrapling.ok && result.tools.camoufox.ok)
  );
});

test('ArcGIS county registry defines valid configs for IL-COOK, TX-HARRIS, AZ-MARICOPA, and FL-PINELLAS', () => {
  const expected = {
    'IL-COOK': { fips: '17031', apnField: 'PIN' },
    'TX-HARRIS': { fips: '48201', apnField: 'HCAD_NUM' },
    'AZ-MARICOPA': { fips: '04013', apnField: 'APN' },
    'FL-PINELLAS': { fips: '12103', apnField: 'PARCELID' },
  };

  for (const [key, meta] of Object.entries(expected)) {
    const cfg = COUNTY_ARCGIS_REGISTRY[key];
    assert.ok(cfg, `Missing COUNTY_ARCGIS_REGISTRY['${key}']`);
    assert.equal(cfg.fips, meta.fips);
    assert.equal(cfg.apnField, meta.apnField);
    assert.match(cfg.endpoint, /^https:\/\/.+\/query$/);
  }

  assert.ok(STATEWIDE_ARCGIS_REGISTRY.FL, 'Missing STATEWIDE_ARCGIS_REGISTRY.FL');
  assert.equal(STATEWIDE_ARCGIS_REGISTRY.FL.stateFips, '12');
  assert.match(STATEWIDE_ARCGIS_REGISTRY.FL.endpoint, /^https:\/\/.+\/query$/);
});
