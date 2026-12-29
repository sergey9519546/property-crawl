'use strict';

const crypto = require('node:crypto');
const { resolveOperatorToken } = require('./operator-token');

const LEDGER_NAMESPACE = 'vercel_budget_ledger';
const DEFAULT_DAILY_CPU_MS = 240_000;
const DEFAULT_MONTHLY_CPU_MS = 5_400_000;
const DEFAULT_DAILY_INVOCATIONS = 15_000;
const DEFAULT_MONTHLY_INVOCATIONS = 150_000;
const CACHE_TTL_MS = 15_000;
const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_BATCH_REQUESTS = 10;

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function timingSafeEqualToken(presented, expected) {
  if (!presented || !expected) return false;
  const left = crypto.createHash('sha256').update(String(presented)).digest();
  const right = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(left, right);
}

function extractOperatorToken(req) {
  const headers = req?.headers || {};
  const admin = headers['x-scraper-admin-token'];
  if (typeof admin === 'string' && admin.trim()) return admin.trim();
  const direct = headers['x-scraper-token'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  return '';
}

function readJsonBody(req) {
  if (req && req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    if (!req || typeof req.on !== 'function') {
      resolve({});
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk || '');
      if (raw.length > 65_536) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (typeof res.setHeader === 'function') res.setHeader(k, v);
  }
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(statusCode).json(payload);
  }
  res.statusCode = statusCode;
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
  }
  res.end(JSON.stringify(payload));
}

function createVercelBudgetGuard({
  db = null,
  env = process.env,
  nowFn = () => Date.now(),
  cpuUsageFn = (prev) => process.cpuUsage(prev),
  enabled = undefined,
  useDb = undefined,
} = {}) {
  const isEnabled = () => {
    if (typeof enabled === 'boolean') return enabled;
    if (String(env?.VERCEL_BUDGET_GUARD_ENABLED || '').trim() === '1') return true;
    if (String(env?.VERCEL_BUDGET_GUARD_ENABLED || '').trim() === '0') return false;
    if (env?.NODE_ENV === 'test' || env?.NODE_TEST_CONTEXT) return false;
    return Boolean(env?.VERCEL || env?.AWS_LAMBDA_FUNCTION_NAME || env?.SERVERLESS);
  };

  const memoryUsage = new Map();
  let memoryLimits = null;
  let pendingDelta = { dayKey: null, monthKey: null, cpuMs: 0, wallMs: 0, invocations: 0, lastFlushAt: 0 };
  let inFlightDelta = { dayKey: null, monthKey: null, cpuMs: 0, wallMs: 0, invocations: 0 };
  let cachedDbSnapshot = null;
  let cachedDbAt = 0;

  function envDefaults() {
    return {
      dailyCpuBudgetMs: parsePositiveInt(env?.VERCEL_DAILY_BUDGET_MS, DEFAULT_DAILY_CPU_MS),
      monthlyCpuBudgetMs: parsePositiveInt(env?.VERCEL_MONTHLY_BUDGET_MS, DEFAULT_MONTHLY_CPU_MS),
      dailyInvocationLimit: parsePositiveInt(env?.VERCEL_DAILY_MAX_INVOCATIONS, DEFAULT_DAILY_INVOCATIONS),
      monthlyInvocationLimit: parsePositiveInt(env?.VERCEL_MONTHLY_MAX_INVOCATIONS, DEFAULT_MONTHLY_INVOCATIONS),
      locked: String(env?.VERCEL_BUDGET_LOCKED || '').trim() === '1',
    };
  }

  function hasPgPool() {
    const dbEnabled = typeof useDb === 'boolean'
      ? useDb
      : String(env?.VERCEL_BUDGET_GUARD_DB || '').trim() !== '0';
    return Boolean(dbEnabled && db && db.isPg && db.pool && typeof db.pool.query === 'function');
  }

  function currentPeriodKeys(now = nowFn()) {
    const iso = new Date(now).toISOString();
    const dayUtc = iso.slice(0, 10);
    const monthUtc = iso.slice(0, 7);
    return { dayUtc, monthUtc, dayKey: `day:${dayUtc}`, monthKey: `month:${monthUtc}` };
  }

  function getMemEntry(key) {
    const cur = memoryUsage.get(key);
    if (cur) return cur;
    const blank = { cpuMs: 0, wallMs: 0, invocations: 0 };
    memoryUsage.set(key, blank);
    return blank;
  }

  async function upsertPgDelta(cacheKey, delta, ttlDays) {
    if (!hasPgPool()) return null;
    const expiresAt = new Date(nowFn() + ttlDays * 86_400_000).toISOString();
    const res = await db.pool.query(
      `INSERT INTO durable_kv_cache (namespace, cache_key, payload, expires_at, updated_at)
       VALUES ($1, $2, jsonb_build_object('cpuMs', $3::double precision, 'wallMs', $4::double precision, 'invocations', $5::int), $6, NOW())
       ON CONFLICT (namespace, cache_key) DO UPDATE SET
         payload = jsonb_build_object(
           'cpuMs', COALESCE((durable_kv_cache.payload->>'cpuMs')::double precision, 0) + $3::double precision,
           'wallMs', COALESCE((durable_kv_cache.payload->>'wallMs')::double precision, 0) + $4::double precision,
           'invocations', COALESCE((durable_kv_cache.payload->>'invocations')::int, 0) + $5::int
         ),
         expires_at = GREATEST(durable_kv_cache.expires_at, $6),
         updated_at = NOW()
       RETURNING payload`,
      [LEDGER_NAMESPACE, cacheKey, delta.cpuMs, delta.wallMs, delta.invocations, expiresAt],
    );
    return res?.rows?.[0]?.payload || null;
  }

  async function flush() {
    if (pendingDelta.invocations <= 0 && pendingDelta.cpuMs <= 0 && pendingDelta.wallMs <= 0) {
      return false;
    }
    if (!hasPgPool()) return false;
    const snapshot = { ...pendingDelta };
    pendingDelta = { dayKey: snapshot.dayKey, monthKey: snapshot.monthKey, cpuMs: 0, wallMs: 0, invocations: 0, lastFlushAt: nowFn() };
    inFlightDelta = {
      dayKey: snapshot.dayKey,
      monthKey: snapshot.monthKey,
      cpuMs: inFlightDelta.cpuMs + snapshot.cpuMs,
      wallMs: inFlightDelta.wallMs + snapshot.wallMs,
      invocations: inFlightDelta.invocations + snapshot.invocations,
    };
    try {
      const [dayPayload, monthPayload] = await Promise.all([
        upsertPgDelta(snapshot.dayKey, snapshot, 3),
        upsertPgDelta(snapshot.monthKey, snapshot, 45),
      ]);
      inFlightDelta = {
        dayKey: inFlightDelta.dayKey,
        monthKey: inFlightDelta.monthKey,
        cpuMs: Math.max(0, inFlightDelta.cpuMs - snapshot.cpuMs),
        wallMs: Math.max(0, inFlightDelta.wallMs - snapshot.wallMs),
        invocations: Math.max(0, inFlightDelta.invocations - snapshot.invocations),
      };
      if (cachedDbSnapshot && dayPayload && monthPayload) {
        cachedDbSnapshot.daily = {
          cpuMs: Number(dayPayload.cpuMs || 0),
          wallMs: Number(dayPayload.wallMs || 0),
          invocations: Number(dayPayload.invocations || 0),
        };
        cachedDbSnapshot.monthly = {
          cpuMs: Number(monthPayload.cpuMs || 0),
          wallMs: Number(monthPayload.wallMs || 0),
          invocations: Number(monthPayload.invocations || 0),
        };
        cachedDbAt = nowFn();
      }
      return true;
    } catch {
      inFlightDelta = {
        dayKey: inFlightDelta.dayKey,
        monthKey: inFlightDelta.monthKey,
        cpuMs: Math.max(0, inFlightDelta.cpuMs - snapshot.cpuMs),
        wallMs: Math.max(0, inFlightDelta.wallMs - snapshot.wallMs),
        invocations: Math.max(0, inFlightDelta.invocations - snapshot.invocations),
      };
      pendingDelta.cpuMs += snapshot.cpuMs;
      pendingDelta.wallMs += snapshot.wallMs;
      pendingDelta.invocations += snapshot.invocations;
      return false;
    }
  }

  async function readStateFromDbOrMemory(forceRefresh = false) {
    const now = nowFn();
    const { dayUtc, monthUtc, dayKey, monthKey } = currentPeriodKeys(now);
    const defaults = envDefaults();

    if (hasPgPool()) {
      const cacheFresh = !forceRefresh && cachedDbSnapshot && (now - cachedDbAt) < CACHE_TTL_MS && cachedDbSnapshot.dayUtc === dayUtc;
      if (!cacheFresh) {
        try {
          const res = await db.pool.query(
            `SELECT cache_key, payload
               FROM durable_kv_cache
              WHERE namespace = $1
                AND cache_key IN ($2, $3, 'limits')
                AND expires_at > NOW()`,
            [LEDGER_NAMESPACE, dayKey, monthKey],
          );
          const rows = new Map((res?.rows || []).map((r) => [r.cache_key, r.payload || {}]));
          const d = rows.get(dayKey) || {};
          const m = rows.get(monthKey) || {};
          const l = rows.get('limits') || null;
          cachedDbSnapshot = {
            dayUtc,
            monthUtc,
            daily: {
              cpuMs: Number(d.cpuMs || 0),
              wallMs: Number(d.wallMs || 0),
              invocations: Number(d.invocations || 0),
            },
            monthly: {
              cpuMs: Number(m.cpuMs || 0),
              wallMs: Number(m.wallMs || 0),
              invocations: Number(m.invocations || 0),
            },
            limits: l ? {
              dailyCpuBudgetMs: parsePositiveInt(l.dailyCpuBudgetMs, defaults.dailyCpuBudgetMs),
              monthlyCpuBudgetMs: parsePositiveInt(l.monthlyCpuBudgetMs, defaults.monthlyCpuBudgetMs),
              dailyInvocationLimit: parsePositiveInt(l.dailyInvocationLimit, defaults.dailyInvocationLimit),
              monthlyInvocationLimit: parsePositiveInt(l.monthlyInvocationLimit, defaults.monthlyInvocationLimit),
              locked: Boolean(l.locked) || defaults.locked,
              source: 'postgres',
            } : { ...defaults, source: 'defaults' },
          };
          cachedDbAt = now;
        } catch {
          // Fall back to in-memory snapshot when DB query fails transiently.
        }
      }
      if (cachedDbSnapshot && cachedDbSnapshot.dayUtc === dayUtc) {
        const pendingDay = pendingDelta.dayKey === dayKey ? pendingDelta : { cpuMs: 0, wallMs: 0, invocations: 0 };
        const pendingMonth = pendingDelta.monthKey === monthKey ? pendingDelta : { cpuMs: 0, wallMs: 0, invocations: 0 };
        const flightDay = inFlightDelta.dayKey === dayKey ? inFlightDelta : { cpuMs: 0, wallMs: 0, invocations: 0 };
        const flightMonth = inFlightDelta.monthKey === monthKey ? inFlightDelta : { cpuMs: 0, wallMs: 0, invocations: 0 };
        return {
          dayUtc,
          monthUtc,
          daily: {
            cpuMs: cachedDbSnapshot.daily.cpuMs + pendingDay.cpuMs + flightDay.cpuMs,
            wallMs: cachedDbSnapshot.daily.wallMs + pendingDay.wallMs + flightDay.wallMs,
            invocations: cachedDbSnapshot.daily.invocations + pendingDay.invocations + flightDay.invocations,
          },
          monthly: {
            cpuMs: cachedDbSnapshot.monthly.cpuMs + pendingMonth.cpuMs + flightMonth.cpuMs,
            wallMs: cachedDbSnapshot.monthly.wallMs + pendingMonth.wallMs + flightMonth.wallMs,
            invocations: cachedDbSnapshot.monthly.invocations + pendingMonth.invocations + flightMonth.invocations,
          },
          limits: cachedDbSnapshot.limits,
        };
      }
    }

    const memDay = getMemEntry(dayKey);
    const memMonth = getMemEntry(monthKey);
    const activeLimits = memoryLimits
      ? { ...memoryLimits, locked: memoryLimits.locked || defaults.locked, source: 'memory' }
      : { ...defaults, source: 'defaults' };

    return {
      dayUtc,
      monthUtc,
      daily: { ...memDay },
      monthly: { ...memMonth },
      limits: activeLimits,
    };
  }

  function evaluateStatus(state) {
    const { limits, daily, monthly } = state;
    let blockedReason = null;
    if (limits.locked) blockedReason = 'locked';
    else if (daily.cpuMs >= limits.dailyCpuBudgetMs) blockedReason = 'daily_cpu_cap';
    else if (monthly.cpuMs >= limits.monthlyCpuBudgetMs) blockedReason = 'monthly_cpu_cap';
    else if (daily.invocations >= limits.dailyInvocationLimit) blockedReason = 'daily_invocations_cap';
    else if (monthly.invocations >= limits.monthlyInvocationLimit) blockedReason = 'monthly_invocations_cap';

    return {
      schema: 'property-crawl.vercel-origin-budget/v1',
      enabled: isEnabled(),
      dayUtc: state.dayUtc,
      monthUtc: state.monthUtc,
      blocked: Boolean(blockedReason),
      blockedReason,
      limits,
      usage: { daily, monthly },
      remaining: {
        dailyCpuMs: Math.max(0, limits.dailyCpuBudgetMs - daily.cpuMs),
        monthlyCpuMs: Math.max(0, limits.monthlyCpuBudgetMs - monthly.cpuMs),
        dailyInvocations: Math.max(0, limits.dailyInvocationLimit - daily.invocations),
        monthlyInvocations: Math.max(0, limits.monthlyInvocationLimit - monthly.invocations),
      },
    };
  }

  async function getStatus(forceRefresh = false) {
    const state = await readStateFromDbOrMemory(forceRefresh);
    return evaluateStatus(state);
  }

  async function checkAllowed(pathname = '/') {
    if (!isEnabled()) {
      return { allowed: true, blockedReason: null, status: null };
    }
    if (pathname === '/api/health' || pathname === '/api/ops/vercel-budget') {
      return { allowed: true, blockedReason: null, status: null };
    }
    const status = await getStatus(false);
    return {
      allowed: !status.blocked,
      blockedReason: status.blockedReason,
      status,
    };
  }

  async function recordRequest({ cpuMs = 0, wallMs = 0, pathname = '/' } = {}) {
    const now = nowFn();
    const { dayKey, monthKey } = currentPeriodKeys(now);
    const safeCpu = Math.max(0, Math.round(Number(cpuMs) || 0));
    const safeWall = Math.max(0, Math.round(Number(wallMs) || 0));

    const memDay = getMemEntry(dayKey);
    memDay.cpuMs += safeCpu;
    memDay.wallMs += safeWall;
    memDay.invocations += 1;

    const memMonth = getMemEntry(monthKey);
    memMonth.cpuMs += safeCpu;
    memMonth.wallMs += safeWall;
    memMonth.invocations += 1;

    if (hasPgPool()) {
      if (pendingDelta.dayKey && pendingDelta.dayKey !== dayKey) {
        await flush();
      }
      pendingDelta.dayKey = dayKey;
      pendingDelta.monthKey = monthKey;
      pendingDelta.cpuMs += safeCpu;
      pendingDelta.wallMs += safeWall;
      pendingDelta.invocations += 1;

      const shouldFlushImmediately =
        safeCpu >= 50 ||
        String(pathname || '').startsWith('/api/scrapers/run') ||
        pendingDelta.invocations >= FLUSH_BATCH_REQUESTS ||
        (now - pendingDelta.lastFlushAt) >= FLUSH_INTERVAL_MS;

      if (shouldFlushImmediately) {
        await flush();
      }
    }
  }

  async function updateLimits(patch = {}) {
    const defaults = envDefaults();
    if (patch?.resetToDefaults === true) {
      memoryLimits = null;
      cachedDbSnapshot = null;
      if (hasPgPool()) {
        await db.pool.query(
          `DELETE FROM durable_kv_cache WHERE namespace = $1 AND cache_key = 'limits'`,
          [LEDGER_NAMESPACE],
        );
      }
      return getStatus(true);
    }

    const current = (await getStatus(true)).limits;
    const pickPosInt = (val, fallback) => {
      if (val === undefined || val === null) return fallback;
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Budget limits must be positive integers');
      return Math.trunc(n);
    };

    const nextLimits = {
      dailyCpuBudgetMs: pickPosInt(patch?.dailyCpuBudgetMs, current.dailyCpuBudgetMs),
      monthlyCpuBudgetMs: pickPosInt(patch?.monthlyCpuBudgetMs, current.monthlyCpuBudgetMs),
      dailyInvocationLimit: pickPosInt(patch?.dailyInvocationLimit, current.dailyInvocationLimit),
      monthlyInvocationLimit: pickPosInt(patch?.monthlyInvocationLimit, current.monthlyInvocationLimit),
      locked: typeof patch?.locked === 'boolean' ? patch.locked : (current.locked ?? defaults.locked),
    };

    memoryLimits = nextLimits;
    if (hasPgPool()) {
      const expiresAt = new Date(nowFn() + 365 * 86_400_000).toISOString();
      await db.pool.query(
        `INSERT INTO durable_kv_cache (namespace, cache_key, payload, expires_at, updated_at)
         VALUES ($1, 'limits', $2::jsonb, $3, NOW())
         ON CONFLICT (namespace, cache_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()`,
        [LEDGER_NAMESPACE, JSON.stringify(nextLimits), expiresAt],
      );
      cachedDbSnapshot = null;
    }
    return getStatus(true);
  }

  async function handleOpsRoute(req, res) {
    const expected = resolveOperatorToken(env);
    if (!expected) {
      return sendJson(res, 503, { error: 'Operator token not configured' }, { 'Cache-Control': 'no-store' });
    }
    const presented = extractOperatorToken(req);
    if (!presented || !timingSafeEqualToken(presented, expected)) {
      return sendJson(res, 401, { error: 'Operator authentication required' }, { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'GET') {
      const status = await getStatus(true);
      return sendJson(res, 200, status, { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || 'Invalid JSON payload' }, { 'Cache-Control': 'no-store' });
      }
      try {
        const updated = await updateLimits(body || {});
        return sendJson(res, 200, { ok: true, ...updated }, { 'Cache-Control': 'no-store' });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || 'Invalid limit update' }, { 'Cache-Control': 'no-store' });
      }
    }

    return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
  }

  return {
    isEnabled,
    checkAllowed,
    recordRequest,
    flush,
    getStatus,
    updateLimits,
    handleOpsRoute,
    measureStart: () => ({ cpu: cpuUsageFn(), hrNs: process.hrtime.bigint() }),
    measureEnd: (start) => {
      const diff = cpuUsageFn(start.cpu);
      const cpuMs = Math.max(0, Math.round((Number(diff?.user || 0) + Number(diff?.system || 0)) / 1000));
      const wallMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - start.hrNs) / 1_000_000));
      return { cpuMs, wallMs };
    },
  };
}

module.exports = {
  LEDGER_NAMESPACE,
  DEFAULT_DAILY_CPU_MS,
  DEFAULT_MONTHLY_CPU_MS,
  DEFAULT_DAILY_INVOCATIONS,
  DEFAULT_MONTHLY_INVOCATIONS,
  createVercelBudgetGuard,
};
