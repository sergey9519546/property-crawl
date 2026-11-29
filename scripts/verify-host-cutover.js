'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CORE_HOSTING_SECRETS = Object.freeze([
  'DATABASE_URL',
  'SCRAPER_ADMIN_TOKEN',
  'EDGE_SHARED_SECRET',
  'R2_BUCKET',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
]);

const OPTIONAL_FEATURE_SECRETS = Object.freeze([
  'RESEND_API_KEY',
  'STRIPE_SECRET_KEY',
  'COURTLISTENER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_MAPS_API_KEY',
  'MAPILLARY_ACCESS_TOKEN',
  'SENTRY_DSN',
]);

function readFileIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function stripTomlComments(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
}

function parseCronFieldValues(field, min, max) {
  const values = new Set();
  const parts = String(field || '').trim().split(',');
  if (parts.length === 0 || parts.some((p) => !p)) return null;

  for (const part of parts) {
    const [rangeStr, stepStr] = part.split('/');
    if (part.split('/').length > 2) return null;

    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number.parseInt(stepStr, 10);
      if (!Number.isFinite(step) || step <= 0) return null;
    }

    let start;
    let end;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (/^\d+$/.test(rangeStr)) {
      const single = Number.parseInt(rangeStr, 10);
      if (single < min || single > max) return null;
      start = single;
      end = stepStr !== undefined ? max : single;
    } else if (/^\d+-\d+$/.test(rangeStr)) {
      const [a, b] = rangeStr.split('-').map((n) => Number.parseInt(n, 10));
      if (a < min || b > max || a > b) return null;
      start = a;
      end = b;
    } else {
      return null;
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values.size;
}

function computeCronDailyWakeups(expr) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return Number.POSITIVE_INFINITY;
  const minutesPerHour = parseCronFieldValues(fields[0], 0, 59);
  const hoursPerDay = parseCronFieldValues(fields[1], 0, 23);
  if (!Number.isFinite(minutesPerHour) || !Number.isFinite(hoursPerDay)) {
    return Number.POSITIVE_INFINITY;
  }
  return minutesPerHour * hoursPerDay;
}

function parseWranglerCrons(tomlText) {
  const cleaned = stripTomlComments(tomlText);
  const match = cleaned.match(/crons\s*=\s*\[([\s\S]*?)\]/);
  if (!match) return [];
  const items = [];
  const itemRe = /["']([^"']+)["']/g;
  let m;
  while ((m = itemRe.exec(match[1])) !== null) {
    items.push(m[1].trim());
  }
  return items;
}

function buildPresenceMap(keys, env) {
  const out = {};
  for (const key of keys) {
    const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
    out[key] = typeof raw === 'string' ? raw.trim().length > 0 : Boolean(raw);
  }
  return out;
}

function auditHostCutoverReadiness({ rootDir = path.resolve(__dirname, '..'), env = process.env } = {}) {
  const appWranglerPath = path.join(rootDir, 'cloudflare', 'property-crawl-app', 'wrangler.toml');
  const containerConfigPath = path.join(rootDir, 'cloudflare', 'property-crawl-app', 'src', 'container-config.js');
  const edgeWranglerPath = path.join(rootDir, 'cloudflare', 'property-crawl-edge', 'wrangler.toml');
  const dockerfilePath = path.join(rootDir, 'Dockerfile.production');
  const startProdPath = path.join(rootDir, 'scripts', 'start-production.js');

  const appWranglerRaw = readFileIfExists(appWranglerPath);
  const containerConfigRaw = readFileIfExists(containerConfigPath);
  const edgeWranglerRaw = readFileIfExists(edgeWranglerPath);
  const dockerfileRaw = readFileIfExists(dockerfilePath);

  const appWranglerClean = stripTomlComments(appWranglerRaw || '');
  const instanceTypeBasic = /^\s*instance_type\s*=\s*["']basic["']\s*$/m.test(appWranglerClean);
  const maxInstancesOne = /^\s*max_instances\s*=\s*1\s*$/m.test(appWranglerClean);
  const sleepAfterTwoMinutes = Boolean(
    containerConfigRaw && /sleepAfter\s*[:=]\s*['"]2m['"]/.test(containerConfigRaw)
  );

  const crons = edgeWranglerRaw ? parseWranglerCrons(edgeWranglerRaw) : [];
  const cronCountOk = Boolean(edgeWranglerRaw) && crons.length <= 5;
  const dailyCronWakeups = crons.reduce((sum, expr) => sum + computeCronDailyWakeups(expr), 0);
  const dailyWakeupsOk = Boolean(edgeWranglerRaw) && Number.isFinite(dailyCronWakeups) && dailyCronWakeups <= 16;

  const dockerUsesNode22Alpine = Boolean(dockerfileRaw && /^\s*FROM\s+node:22-alpine\b/m.test(dockerfileRaw));
  const dockerUsesUserNode = Boolean(dockerfileRaw && /^\s*USER\s+node\s*$/m.test(dockerfileRaw));
  const dockerUsesStartProdCmd = Boolean(
    dockerfileRaw && /^\s*CMD\s*\[\s*"node"\s*,\s*"scripts\/start-production\.js"\s*\]\s*$/m.test(dockerfileRaw)
  );

  let exportsResolveChildHeapLimitMb = false;
  if (fs.existsSync(startProdPath)) {
    try {
      const resolved = require.resolve(startProdPath);
      delete require.cache[resolved];
      const mod = require(resolved);
      exportsResolveChildHeapLimitMb = Boolean(mod && typeof mod.resolveChildHeapLimitMb === 'function');
    } catch {
      exportsResolveChildHeapLimitMb = false;
    }
  }

  const checks = {
    appInstanceTypeBasic: instanceTypeBasic,
    appMaxInstancesOne: maxInstancesOne,
    containerSleepAfter2m: sleepAfterTwoMinutes,
    edgeCronCountWithinLimit: cronCountOk,
    edgeDailyWakeupsWithinLimit: dailyWakeupsOk,
    dockerNode22Alpine: dockerUsesNode22Alpine,
    dockerUserNode: dockerUsesUserNode,
    dockerStartProductionCmd: dockerUsesStartProdCmd,
    startProductionExportsHeapResolver: exportsResolveChildHeapLimitMb,
  };

  const configHardened = Object.values(checks).every(Boolean);

  const secretsPresent = {
    coreHosting: buildPresenceMap(CORE_HOSTING_SECRETS, env),
    optionalFeatures: buildPresenceMap(OPTIONAL_FEATURE_SECRETS, env),
  };

  return {
    configHardened,
    checks,
    dailyCronWakeups: Number.isFinite(dailyCronWakeups) ? dailyCronWakeups : null,
    secretsPresent,
  };
}

if (require.main === module) {
  const report = auditHostCutoverReadiness();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.configHardened ? 0 : 1);
}

module.exports = {
  CORE_HOSTING_SECRETS,
  OPTIONAL_FEATURE_SECRETS,
  computeCronDailyWakeups,
  parseWranglerCrons,
  auditHostCutoverReadiness,
};
