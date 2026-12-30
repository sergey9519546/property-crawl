'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveInternalApiPort } = require('../scripts/production-env');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Dockerfile.production has no duplicate ENV keys per stage and preserves container hardening', () => {
  const docker = read('Dockerfile.production');
  const stages = docker.split(/^FROM\s+/m).slice(1);
  assert.ok(stages.length >= 3, 'Dockerfile.production should have multi-stage deps, builder, and runner stages');

  for (const [idx, stage] of stages.entries()) {
    const seenEnv = new Set();
    for (const rawLine of stage.split(/\r?\n/)) {
      const m = rawLine.match(/^\s*ENV\s+([A-Z0-9_]+)\s*=/);
      if (!m) continue;
      const key = m[1];
      assert.equal(seenEnv.has(key), false, `Duplicate ENV ${key} in Dockerfile.production stage ${idx + 1}`);
      seenEnv.add(key);
    }
  }

  assert.match(docker, /FROM node:22-alpine AS runner/);
  assert.match(docker, /ENV HOSTNAME=0\.0\.0\.0/);
  assert.match(docker, /ENV PORT=3000/);
  assert.match(docker, /EXPOSE 3000/);
  assert.match(docker, /USER node/);
  assert.match(docker, /HEALTHCHECK[\s\S]+http:\/\/localhost:\$\{PORT:-3000\}\/api\/health/);
  assert.match(docker, /CMD \["node", "scripts\/start-production\.js"\]/);
  assert.doesNotMatch(docker, /COPY\s+[^\n]*\.env/);
  assert.doesNotMatch(docker, /COPY\s+[^\n]*\.secrets/);
  assert.doesNotMatch(docker, /listings\.snapshot\.json/);
  assert.doesNotMatch(docker, /Render \(Free Tier\)|Koyeb|Hugging Face|Fly\.io/i);
});

test('.dockerignore excludes secrets, local state, Vercel metadata, tests, and backup dumps', () => {
  const ignore = read('.dockerignore');
  const lines = new Set(ignore.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  for (const required of [
    'node_modules/',
    '.git/',
    '.next/',
    '.cache/',
    '.secrets/',
    '.vercel/',
    '.env',
    '.env.*',
    'test/',
    'reports/',
    'cloudflare/',
    'docs/',
    '*.dump',
  ]) {
    assert.ok(lines.has(required), `.dockerignore must exclude ${required}`);
  }
});

test('railway.toml targets Dockerfile.production with /api/health readiness and bounded restarts', () => {
  const railwayPath = path.join(ROOT, 'railway.toml');
  assert.ok(fs.existsSync(railwayPath), 'railway.toml must exist at repository root');
  const toml = read('railway.toml');
  assert.match(toml, /\[build\]/);
  assert.match(toml, /builder\s*=\s*"DOCKERFILE"/);
  assert.match(toml, /dockerfilePath\s*=\s*"Dockerfile\.production"/);
  assert.match(toml, /\[deploy\]/);
  assert.match(toml, /healthcheckPath\s*=\s*"\/api\/health"/);
  const timeoutMatch = toml.match(/healthcheckTimeout\s*=\s*(\d+)/);
  assert.ok(timeoutMatch && Number(timeoutMatch[1]) >= 60, 'railway.toml healthcheckTimeout should be >= 60s');
  assert.match(toml, /restartPolicyType\s*=\s*"ON_FAILURE"/);
});

test('deploy/cloudrun-service.yaml defines a hardened Cloud Run Knative template with zero inline secrets', () => {
  const yamlPath = path.join(ROOT, 'deploy', 'cloudrun-service.yaml');
  assert.ok(fs.existsSync(yamlPath), 'deploy/cloudrun-service.yaml must exist');
  const yaml = read('deploy/cloudrun-service.yaml');

  assert.match(yaml, /apiVersion:\s*serving\.knative\.dev\/v1/);
  assert.match(yaml, /kind:\s*Service/);
  assert.match(yaml, /containerPort:\s*8080/);
  assert.match(yaml, /timeoutSeconds:\s*300/);
  assert.match(yaml, /startupProbe:/);
  assert.match(yaml, /livenessProbe:/);
  assert.match(yaml, /path:\s*\/api\/health/);
  assert.match(yaml, /name:\s*NODE_ENV[\s\S]*?value:\s*"?production"?/);
  assert.match(yaml, /name:\s*TRUSTED_PROXY_COUNT[\s\S]*?value:\s*"1"/);
  assert.match(yaml, /name:\s*REQUIRE_DURABLE_VAULT[\s\S]*?value:\s*"1"/);

  // Zero inline live credentials in the checked-in template.
  assert.doesNotMatch(yaml, /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/);
  assert.doesNotMatch(yaml, /\bsk_live_[A-Za-z0-9]+/);
  assert.doesNotMatch(yaml, /\bre_[A-Za-z0-9]{16,}/);
  assert.doesNotMatch(yaml, /\bAIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(yaml, /\bghp_[A-Za-z0-9]{20,}/);
});

test('production-env resolves non-colliding internal API ports for Cloud Run (8080) and Railway dynamic PORTs', () => {
  assert.equal(resolveInternalApiPort(8080), 8082);
  assert.equal(resolveInternalApiPort(3000), 3002);
  assert.equal(resolveInternalApiPort(4123), 4125);
  assert.equal(resolveInternalApiPort(8080, '9090'), 9090);
});

test('Next scraper proxy routes accept and forward x-scraper-admin-token for Cloudflare EmailNoticeAgent cutover', () => {
  const rootRoute = read('src/app/api/scrapers/route.ts');
  const actionRoute = read('src/app/api/scrapers/[action]/route.ts');
  const proxyLib = read('src/lib/property-api.ts');

  assert.match(rootRoute, /x-scraper-admin-token/i, 'src/app/api/scrapers/route.ts must recognize x-scraper-admin-token');
  assert.match(actionRoute, /x-scraper-admin-token/i, 'src/app/api/scrapers/[action]/route.ts must recognize x-scraper-admin-token');
  assert.match(proxyLib, /x-scraper-admin-token/i, 'src/lib/property-api.ts must forward x-scraper-admin-token');
});

test('cloudflare/property-crawl-app defines a hardened Workers Paid Container config targeting Dockerfile.production', async () => {
  const wranglerToml = read('cloudflare/property-crawl-app/wrangler.toml');
  const pkg = JSON.parse(read('cloudflare/property-crawl-app/package.json'));
  const entry = read('cloudflare/property-crawl-app/src/index.js');

  assert.match(wranglerToml, /name\s*=\s*"property-crawl-app"/);
  assert.match(wranglerToml, /\[\[containers\]\]/);
  assert.match(wranglerToml, /class_name\s*=\s*"PropertyCrawlContainer"/);
  assert.match(wranglerToml, /image\s*=\s*"\.\.\/\.\.\/Dockerfile\.production"/);
  assert.match(wranglerToml, /instance_type\s*=\s*"basic"/);
  assert.match(wranglerToml, /max_instances\s*=\s*1/);
  assert.match(wranglerToml, /new_sqlite_classes\s*=\s*\["PropertyCrawlContainer"\]/);
  assert.doesNotMatch(wranglerToml, /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/);
  assert.doesNotMatch(wranglerToml, /\bsk_live_[A-Za-z0-9]+/);

  assert.ok(pkg.dependencies?.['@cloudflare/containers'], 'package.json must declare @cloudflare/containers');
  assert.match(entry, /extends Container/);
  assert.match(entry, /\/_cf-container\/health/);
  assert.match(entry, /getContainer\(/);

  const {
    CONTAINER_DEFAULTS,
    FORWARDED_ENV_KEYS,
    buildContainerEnvVars,
    buildForwardedRequest,
  } = await import('../cloudflare/property-crawl-app/src/container-config.js');

  assert.equal(CONTAINER_DEFAULTS.defaultPort, 3000);
  assert.equal(CONTAINER_DEFAULTS.sleepAfter, '2m');
  assert.equal(FORWARDED_ENV_KEYS.includes('PROPERTY_API_URL'), false, 'PROPERTY_API_URL must stay unset so start-production.js binds 127.0.0.1:3002');

  const envVars = buildContainerEnvVars({
    DATABASE_URL: 'postgres://user:pass@db.example:6543/postgres',
    SCRAPER_ADMIN_TOKEN: 'admin-tok',
    GOOGLE_CLIENT_ID: 'gid.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'gsec-test',
    EDGE_ERROR_SINK_URL: 'https://edge.perfectproperty.bid/edge/telemetry/error',
    SCRAPER_TIMEOUT_MS: '20000',
    MAPILLARY_ACCESS_TOKEN: 'map-tok',
    AI_GATEWAY_MODELS: 'model-a,model-b',
    AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh/v1',
    PROPERTY_API_URL: 'https://should-not-pass.example',
    UNRELATED_HOST_SECRET: 'must-be-dropped',
    EMPTY_VAR: '   ',
  });
  assert.equal(envVars.PORT, '3000');
  assert.equal(envVars.HOSTNAME, '0.0.0.0');
  assert.equal(envVars.DATABASE_URL, 'postgres://user:pass@db.example:6543/postgres');
  assert.equal(envVars.SCRAPER_ADMIN_TOKEN, 'admin-tok');
  assert.equal(envVars.GOOGLE_CLIENT_ID, 'gid.apps.googleusercontent.com');
  assert.equal(envVars.GOOGLE_CLIENT_SECRET, 'gsec-test');
  assert.equal(envVars.EDGE_ERROR_SINK_URL, 'https://edge.perfectproperty.bid/edge/telemetry/error');
  assert.equal(envVars.SCRAPER_TIMEOUT_MS, '20000');
  assert.equal(envVars.MAPILLARY_ACCESS_TOKEN, 'map-tok');
  assert.equal(envVars.AI_GATEWAY_MODELS, 'model-a,model-b');
  assert.equal(envVars.AI_GATEWAY_BASE_URL, 'https://ai-gateway.vercel.sh/v1');
  assert.equal('PROPERTY_API_URL' in envVars, false);
  assert.equal('UNRELATED_HOST_SECRET' in envVars, false);
  assert.equal('EMPTY_VAR' in envVars, false);

  const forwarded = buildForwardedRequest(new Request('https://perfectproperty.bid/listings', {
    headers: { 'cf-connecting-ip': '203.0.113.42' },
  }));
  assert.equal(forwarded.headers.get('x-pp-client-ip'), '203.0.113.42');
  assert.equal(forwarded.headers.get('x-forwarded-for'), '203.0.113.42');
  assert.equal(forwarded.headers.get('x-forwarded-proto'), 'https');
});
