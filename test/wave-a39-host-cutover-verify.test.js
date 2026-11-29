'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CORE_HOSTING_SECRETS,
  OPTIONAL_FEATURE_SECRETS,
  auditHostCutoverReadiness,
} = require('../scripts/verify-host-cutover');

const REPO_ROOT = path.resolve(__dirname, '..');

function createHardenedFixtureRoot(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-a39-cutover-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmpDir, 'cloudflare', 'property-crawl-app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'cloudflare', 'property-crawl-edge'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, 'cloudflare', 'property-crawl-app', 'wrangler.toml'),
    [
      'name = "property-crawl-app"',
      '[[containers]]',
      'instance_type = "basic"',
      'max_instances = 1',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'cloudflare', 'property-crawl-app', 'src', 'container-config.js'),
    "export const CONTAINER_DEFAULTS = { sleepAfter: '2m' };\n",
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'cloudflare', 'property-crawl-edge', 'wrangler.toml'),
    [
      'name = "property-crawl-edge"',
      '[triggers]',
      'crons = ["0 */4 * * *", "15 */6 * * *"]',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'Dockerfile.production'),
    [
      'FROM node:22-alpine AS runner',
      'USER node',
      'CMD ["node", "scripts/start-production.js"]',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpDir, 'scripts', 'start-production.js'),
    'module.exports = { resolveChildHeapLimitMb: () => 512 };\n',
    'utf8'
  );

  return tmpDir;
}

test('auditHostCutoverReadiness passes against the real repo', () => {
  const report = auditHostCutoverReadiness({ rootDir: REPO_ROOT, env: {} });

  assert.equal(report.configHardened, true);
  for (const [key, passed] of Object.entries(report.checks)) {
    assert.equal(passed, true, `Expected check ${key} to pass on real repo`);
  }
  assert.equal(typeof report.dailyCronWakeups, 'number');
  assert.ok(report.dailyCronWakeups <= 16, `Expected <= 16 daily wakeups, got ${report.dailyCronWakeups}`);
});

test('auditHostCutoverReadiness fails on temp fixture with standard-1 instance_type', (t) => {
  const fixtureDir = createHardenedFixtureRoot(t);
  fs.writeFileSync(
    path.join(fixtureDir, 'cloudflare', 'property-crawl-app', 'wrangler.toml'),
    [
      'name = "property-crawl-app"',
      '[[containers]]',
      'instance_type = "standard-1"',
      'max_instances = 1',
    ].join('\n'),
    'utf8'
  );

  const report = auditHostCutoverReadiness({ rootDir: fixtureDir, env: {} });
  assert.equal(report.configHardened, false);
  assert.equal(report.checks.appInstanceTypeBasic, false);
});

test('auditHostCutoverReadiness fails on temp fixture with */5 * * * * cron', (t) => {
  const fixtureDir = createHardenedFixtureRoot(t);
  fs.writeFileSync(
    path.join(fixtureDir, 'cloudflare', 'property-crawl-edge', 'wrangler.toml'),
    [
      'name = "property-crawl-edge"',
      '[triggers]',
      'crons = ["*/5 * * * *"]',
    ].join('\n'),
    'utf8'
  );

  const report = auditHostCutoverReadiness({ rootDir: fixtureDir, env: {} });
  assert.equal(report.configHardened, false);
  assert.equal(report.checks.edgeDailyWakeupsWithinLimit, false);
  assert.equal(report.dailyCronWakeups, 288);
});

test('auditHostCutoverReadiness never leaks secret values in its returned report', () => {
  const sentinelEnv = {
    DATABASE_URL: 'postgres://user:SUPER_SECRET_PASSWORD_123@db.example.com:5432/prod',
    SCRAPER_ADMIN_TOKEN: 'TOKEN_DO_NOT_LEAK_XYZ',
    EDGE_SHARED_SECRET: 'EDGE_SECRET_DO_NOT_LEAK_ABC',
    STRIPE_SECRET_KEY: 'sk_live_DO_NOT_LEAK_999',
    GEMINI_API_KEY: 'AIza_DO_NOT_LEAK_888',
  };

  const report = auditHostCutoverReadiness({ rootDir: REPO_ROOT, env: sentinelEnv });
  const serialized = JSON.stringify(report);

  for (const secretVal of Object.values(sentinelEnv)) {
    assert.equal(serialized.includes(secretVal), false, 'Report must not leak secret values');
  }

  for (const key of CORE_HOSTING_SECRETS) {
    assert.equal(typeof report.secretsPresent.coreHosting[key], 'boolean');
  }
  for (const key of OPTIONAL_FEATURE_SECRETS) {
    assert.equal(typeof report.secretsPresent.optionalFeatures[key], 'boolean');
  }

  assert.equal(report.secretsPresent.coreHosting.DATABASE_URL, true);
  assert.equal(report.secretsPresent.coreHosting.R2_BUCKET, false);
  assert.equal(report.secretsPresent.optionalFeatures.STRIPE_SECRET_KEY, true);
  assert.equal(report.secretsPresent.optionalFeatures.RESEND_API_KEY, false);
});
