// Stateful SQLite-backed Durable Object agents for Cloudflare Workers Free tier ($0/mo).
// Zero runtime npm dependencies so worker.js remains directly testable in Node.js (`node --test`).

import { DAILY_FREE_BROWSER_BUDGET_MS, MAX_SINGLE_RENDER_MS } from './browser-render.js';
import { DAILY_WORKERS_AI_CALL_LIMIT } from './workers-ai.js';

const DEFAULT_API_ORIGIN = 'https://property-crawl-api.vercel.app';
const MAX_RUN_HISTORY = 200;

export const DEFAULT_VERCEL_DAILY_CPU_MS = 240_000;
export const DEFAULT_VERCEL_MONTHLY_CPU_MS = 5_400_000;
export const DEFAULT_VERCEL_DAILY_INVOCATIONS = 15_000;
export const DEFAULT_VERCEL_MONTHLY_INVOCATIONS = 150_000;
export const DEFAULT_VERCEL_DAILY_CRON_RUNS = 6;

export function retryDelayMs(attemptNumber) {
  const step = Math.max(1, Number(attemptNumber) || 1);
  return Math.min(30_000 * Math.pow(4, step - 1), 15 * 60_000);
}

export function emailRetryDelayMs(attemptNumber) {
  const schedule = [60_000, 180_000, 600_000, 1_800_000];
  const idx = Math.max(0, Math.min(schedule.length - 1, (Number(attemptNumber) || 1) - 1));
  return schedule[idx];
}

export function isAutoReplyHeaders(headers) {
  if (!headers) return false;
  const readHeader = (name) => {
    if (typeof headers.get === 'function') return headers.get(name) || '';
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return String(v || '');
    }
    return '';
  };

  const autoSubmitted = readHeader('auto-submitted').trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  if (readHeader('x-auto-response-suppress').trim()) return true;
  const precedence = readHeader('precedence').trim().toLowerCase();
  if (precedence === 'auto_reply' || precedence === 'bulk' || precedence === 'junk') return true;
  return false;
}

export async function timingSafeTokenMatch(presented, expected) {
  const left = String(presented || '').trim();
  const right = String(expected || '').trim();
  if (!left || !right) return false;
  const encoder = new TextEncoder();
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const [aHash, bHash] = await Promise.all([
      subtle.digest('SHA-256', encoder.encode(left)),
      subtle.digest('SHA-256', encoder.encode(right)),
    ]);
    const a = new Uint8Array(aHash);
    const b = new Uint8Array(bHash);
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
    return diff === 0;
  }
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function notifyOperatorFailure(env, action, details) {
  try {
    if (env?.ALERT_WEBHOOK_URL) {
      await fetch(env.ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'edge_cron_failure', action, ...details }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(8_000) : undefined,
      }).catch(() => {});
    } else if (env?.RESEND_API_KEY && env?.OPERATOR_EMAIL) {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.RESEND_FROM || 'alerts@perfectproperty.bid',
          to: [env.OPERATOR_EMAIL],
          subject: `[PerfectProperty Edge Alert] ${action} failed`,
          text: JSON.stringify(details, null, 2),
        }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(8_000) : undefined,
      }).catch(() => {});
    }
  } catch {
    // Notification failures must not crash agent alarms or responses.
  }
}

function isRetryableFailure(status, threw) {
  if (threw) return true;
  if (!Number.isFinite(status)) return true;
  return status >= 500 || status === 429 || status === 408;
}

function agentJson(payload, status = 200) {
  return Response.json(payload, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function parseVercelCpuHeader(headers) {
  const raw = headers?.get?.('x-vercel-cpu-ms');
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

async function callUpstreamScraperRun(env, payload, tokenHeader = 'Authorization') {
  const token = String(env?.SCRAPER_ADMIN_TOKEN || env?.PROPERTY_OPERATOR_SECRET || '').trim();
  if (!token) {
    return { ok: false, status: 503, retryable: false, error: 'missing_scraper_admin_token', body: '', cpuMs: null, wallMs: 0 };
  }
  const apiOrigin = String(env?.API_ORIGIN || env?.ORIGIN_URL || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
  const rawTimeout = Number(env?.VERCEL_CRON_TIMEOUT_MS);
  const timeoutMs = Math.min(25_000, Math.max(1_000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : 25_000));
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(edgeSecret ? { 'x-edge-secret': edgeSecret } : {}),
  };
  if (tokenHeader === 'X-Scraper-Admin-Token') {
    headers['X-Scraper-Admin-Token'] = token;
  } else {
    headers.Authorization = `Bearer ${token}`;
  }

  const startedAt = Date.now();
  try {
    const res = await fetch(`${apiOrigin}/api/scrapers/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const wallMs = Math.max(0, Date.now() - startedAt);
    const cpuMs = parseVercelCpuHeader(res.headers);
    const text = await res.text().catch(() => '');
    if (res.ok) {
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      const sourceResults = Array.isArray(parsed?.result?.sourceResults) ? parsed.result.sourceResults : [];
      const failedSources = sourceResults.filter((sr) => sr && typeof sr.error === 'string' && sr.error.trim());
      if ((parsed && typeof parsed.error === 'string' && parsed.error.trim()) || failedSources.length > 0) {
        const firstFail = failedSources[0] || null;
        const errMsg = firstFail ? `${firstFail.sourceId || 'source'}: ${firstFail.error}` : String(parsed.error);
        const nonRetryable = /captcha|challenge|cloudflare|turnstile|403|blocked/i.test(errMsg);
        return {
          ok: false,
          status: res.status,
          retryable: !nonRetryable,
          failedSourceId: firstFail?.sourceId || null,
          error: errMsg.slice(0, 300),
          body: text.slice(0, 500),
          cpuMs,
          wallMs,
        };
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      retryable: !res.ok && isRetryableFailure(res.status, false),
      error: res.ok ? null : `HTTP ${res.status}`,
      body: text.slice(0, 500),
      cpuMs,
      wallMs,
    };
  } catch (err) {
    return {
      ok: false,
      status: 504,
      retryable: true,
      error: err instanceof Error ? err.message : String(err),
      body: '',
      cpuMs: null,
      wallMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

export class OperationsAgent {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this._schemaReady = false;
  }

  get sql() {
    return this.ctx?.storage?.sql;
  }

  ensureSchema() {
    if (this._schemaReady || !this.sql) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS op_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        status INTEGER,
        ok INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        error TEXT,
        body_excerpt TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS op_retry_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS op_breaker (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status INTEGER,
        reason TEXT,
        paused_until INTEGER NOT NULL,
        alerted_at TEXT
      );
      CREATE TABLE IF NOT EXISTS browser_render_usage (
        day_utc TEXT PRIMARY KEY,
        used_ms INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workers_ai_usage (
        day_utc TEXT PRIMARY KEY,
        requests INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vercel_budget_usage (
        period_key TEXT PRIMARY KEY,
        cpu_ms INTEGER NOT NULL DEFAULT 0,
        wall_ms INTEGER NOT NULL DEFAULT 0,
        invocations INTEGER NOT NULL DEFAULT 0,
        cron_runs INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vercel_budget_limits (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        daily_cpu_ms INTEGER,
        monthly_cpu_ms INTEGER,
        daily_invocations INTEGER,
        monthly_invocations INTEGER,
        daily_cron_runs INTEGER,
        locked INTEGER NOT NULL DEFAULT 0,
        alerted_day_utc TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edge_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        error_type TEXT,
        message TEXT,
        route TEXT,
        release TEXT,
        environment TEXT,
        tags_json TEXT,
        created_at TEXT NOT NULL
      );
    `);
    this._schemaReady = true;
  }

  recordRun({ action, status, ok, attempt, error = null, body = '' }) {
    this.ensureSchema();
    const nowIso = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO op_runs (action, status, ok, attempt, error, body_excerpt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      String(action || 'unknown'),
      Number.isFinite(status) ? status : null,
      ok ? 1 : 0,
      Number(attempt) || 1,
      error ? String(error).slice(0, 300) : null,
      String(body || '').slice(0, 300),
      nowIso,
    );
    this.sql.exec(
      `DELETE FROM op_runs WHERE id NOT IN (SELECT id FROM op_runs ORDER BY id DESC LIMIT ?)`,
      MAX_RUN_HISTORY,
    );
  }

  recordEdgeError(payload = {}) {
    this.ensureSchema();
    const eventId = String(payload?.eventId || globalThis.crypto?.randomUUID?.()?.replace(/-/g, '') || `${Date.now()}`).slice(0, 64);
    const level = String(payload?.level || 'error').trim().slice(0, 24) || 'error';
    const source = String(payload?.source || 'property-crawl-api').trim().slice(0, 64) || 'property-crawl-api';
    const errorType = payload?.errorType ? String(payload.errorType).slice(0, 120) : null;
    const message = payload?.message ? String(payload.message).slice(0, 500) : null;
    const route = payload?.route ? String(payload.route).slice(0, 160) : null;
    const release = payload?.release ? String(payload.release).slice(0, 64) : null;
    const environment = payload?.environment ? String(payload.environment).slice(0, 32) : null;
    const tagsJson = payload?.tags && typeof payload.tags === 'object' ? JSON.stringify(payload.tags).slice(0, 1000) : null;
    const createdAt = new Date().toISOString();
    this.sql.exec(
      `INSERT INTO edge_errors (event_id, level, source, error_type, message, route, release, environment, tags_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      eventId,
      level,
      source,
      errorType,
      message,
      route,
      release,
      environment,
      tagsJson,
      createdAt,
    );
    this.sql.exec(
      `DELETE FROM edge_errors WHERE id NOT IN (SELECT id FROM edge_errors ORDER BY id DESC LIMIT 100)`,
    );
    return { ok: true, eventId, createdAt };
  }

  listEdgeErrors(limit = 50) {
    this.ensureSchema();
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 50)));
    const rows = this.sql.exec(
      `SELECT event_id, level, source, error_type, message, route, release, environment, tags_json, created_at
         FROM edge_errors
        ORDER BY id DESC
        LIMIT ?`,
      safeLimit,
    ).toArray();
    const errors = rows.map((row) => ({
      eventId: row.event_id,
      level: row.level,
      source: row.source,
      errorType: row.error_type || null,
      message: row.message || null,
      route: row.route || null,
      release: row.release || null,
      environment: row.environment || null,
      tags: row.tags_json ? (() => { try { return JSON.parse(row.tags_json); } catch { return null; } })() : null,
      createdAt: row.created_at,
    }));
    return {
      schema: 'property-crawl.edge-errors/v1',
      count: errors.length,
      errors,
    };
  }

  async scheduleNextAlarm() {
    if (!this.sql || typeof this.ctx?.storage?.setAlarm !== 'function') return;
    const rows = this.sql.exec(`SELECT MIN(next_run_at) AS next_at FROM op_retry_queue`).toArray();
    const nextAt = Number(rows?.[0]?.next_at);
    if (Number.isFinite(nextAt) && nextAt > 0) {
      await this.ctx.storage.setAlarm(nextAt);
    }
  }

  getCircuitBreakerState(now = Date.now()) {
    this.ensureSchema();
    const rows = this.sql.exec(
      `SELECT status, reason, paused_until, alerted_at FROM op_breaker WHERE id = 1`,
    ).toArray();
    const row = rows?.[0];
    if (!row || Number(row.paused_until) <= now) {
      return { open: false, status: null, reason: null, pausedUntil: null };
    }
    return {
      open: true,
      status: Number.isFinite(Number(row.status)) ? Number(row.status) : null,
      reason: row.reason || null,
      pausedUntil: Number(row.paused_until),
      alertedAt: row.alerted_at || null,
    };
  }

  getVercelBudgetLimits() {
    this.ensureSchema();
    const parsePosInt = (val, fallback) => {
      const n = Number(val);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
    };
    const envDefaults = {
      dailyCpuBudgetMs: parsePosInt(this.env?.VERCEL_DAILY_BUDGET_MS, DEFAULT_VERCEL_DAILY_CPU_MS),
      monthlyCpuBudgetMs: parsePosInt(this.env?.VERCEL_MONTHLY_BUDGET_MS, DEFAULT_VERCEL_MONTHLY_CPU_MS),
      dailyInvocationLimit: parsePosInt(this.env?.VERCEL_DAILY_MAX_INVOCATIONS, DEFAULT_VERCEL_DAILY_INVOCATIONS),
      monthlyInvocationLimit: parsePosInt(this.env?.VERCEL_MONTHLY_MAX_INVOCATIONS, DEFAULT_VERCEL_MONTHLY_INVOCATIONS),
      dailyCronLimit: parsePosInt(this.env?.VERCEL_DAILY_MAX_CRONS, DEFAULT_VERCEL_DAILY_CRON_RUNS),
      locked: String(this.env?.VERCEL_BUDGET_LOCKED || '').trim() === '1',
    };
    const row = this.sql.exec(
      `SELECT daily_cpu_ms, monthly_cpu_ms, daily_invocations, monthly_invocations, daily_cron_runs, locked, alerted_day_utc
       FROM vercel_budget_limits WHERE id = 1`,
    ).toArray()?.[0];
    if (!row) {
      return { ...envDefaults, source: 'defaults', alertedDayUtc: null };
    }
    return {
      dailyCpuBudgetMs: Number(row.daily_cpu_ms) > 0 ? Number(row.daily_cpu_ms) : envDefaults.dailyCpuBudgetMs,
      monthlyCpuBudgetMs: Number(row.monthly_cpu_ms) > 0 ? Number(row.monthly_cpu_ms) : envDefaults.monthlyCpuBudgetMs,
      dailyInvocationLimit: Number(row.daily_invocations) > 0 ? Number(row.daily_invocations) : envDefaults.dailyInvocationLimit,
      monthlyInvocationLimit: Number(row.monthly_invocations) > 0 ? Number(row.monthly_invocations) : envDefaults.monthlyInvocationLimit,
      dailyCronLimit: Number(row.daily_cron_runs) > 0 ? Number(row.daily_cron_runs) : envDefaults.dailyCronLimit,
      locked: Boolean(row.locked) || envDefaults.locked,
      source: 'sqlite',
      alertedDayUtc: row.alerted_day_utc || null,
    };
  }

  getVercelBudgetStatus(now = Date.now()) {
    this.ensureSchema();
    const iso = new Date(now).toISOString();
    const dayUtc = iso.slice(0, 10);
    const monthUtc = iso.slice(0, 7);
    const limits = this.getVercelBudgetLimits();

    const dayRow = this.sql.exec(
      `SELECT cpu_ms, wall_ms, invocations, cron_runs FROM vercel_budget_usage WHERE period_key = ?`,
      `day:${dayUtc}`,
    ).toArray()?.[0];
    const monthRow = this.sql.exec(
      `SELECT cpu_ms, wall_ms, invocations, cron_runs FROM vercel_budget_usage WHERE period_key = ?`,
      `month:${monthUtc}`,
    ).toArray()?.[0];

    const daily = {
      periodKey: dayUtc,
      cpuMs: Number(dayRow?.cpu_ms || 0),
      wallMs: Number(dayRow?.wall_ms || 0),
      invocations: Number(dayRow?.invocations || 0),
      cronRuns: Number(dayRow?.cron_runs || 0),
    };
    const monthly = {
      periodKey: monthUtc,
      cpuMs: Number(monthRow?.cpu_ms || 0),
      wallMs: Number(monthRow?.wall_ms || 0),
      invocations: Number(monthRow?.invocations || 0),
      cronRuns: Number(monthRow?.cron_runs || 0),
    };

    let blockedReason = null;
    if (limits.locked) blockedReason = 'locked';
    else if (daily.cpuMs >= limits.dailyCpuBudgetMs) blockedReason = 'daily_cpu_cap';
    else if (monthly.cpuMs >= limits.monthlyCpuBudgetMs) blockedReason = 'monthly_cpu_cap';
    else if (daily.invocations >= limits.dailyInvocationLimit) blockedReason = 'daily_invocations_cap';
    else if (monthly.invocations >= limits.monthlyInvocationLimit) blockedReason = 'monthly_invocations_cap';

    return {
      schema: 'property-crawl.vercel-budget/v1',
      dayUtc,
      monthUtc,
      blocked: Boolean(blockedReason),
      blockedReason,
      limits: {
        dailyCpuBudgetMs: limits.dailyCpuBudgetMs,
        monthlyCpuBudgetMs: limits.monthlyCpuBudgetMs,
        dailyInvocationLimit: limits.dailyInvocationLimit,
        monthlyInvocationLimit: limits.monthlyInvocationLimit,
        dailyCronLimit: limits.dailyCronLimit,
        locked: limits.locked,
        source: limits.source,
      },
      usage: { daily, monthly },
      remaining: {
        dailyCpuMs: Math.max(0, limits.dailyCpuBudgetMs - daily.cpuMs),
        monthlyCpuMs: Math.max(0, limits.monthlyCpuBudgetMs - monthly.cpuMs),
        dailyInvocations: Math.max(0, limits.dailyInvocationLimit - daily.invocations),
        monthlyInvocations: Math.max(0, limits.monthlyInvocationLimit - monthly.invocations),
        dailyCronRuns: Math.max(0, limits.dailyCronLimit - daily.cronRuns),
      },
      pctUsed: {
        dailyCpu: Math.min(100, Math.round((daily.cpuMs / limits.dailyCpuBudgetMs) * 1000) / 10),
        monthlyCpu: Math.min(100, Math.round((monthly.cpuMs / limits.monthlyCpuBudgetMs) * 1000) / 10),
        dailyInvocations: Math.min(100, Math.round((daily.invocations / limits.dailyInvocationLimit) * 1000) / 10),
        monthlyInvocations: Math.min(100, Math.round((monthly.invocations / limits.monthlyInvocationLimit) * 1000) / 10),
        dailyCrons: Math.min(100, Math.round((daily.cronRuns / limits.dailyCronLimit) * 1000) / 10),
      },
    };
  }

  async checkVercelBudgetGate({ isCron = false, estimatedMs = 0 } = {}) {
    const status = this.getVercelBudgetStatus();
    let blockedReason = status.blockedReason;
    if (!blockedReason && estimatedMs > 0) {
      if (status.usage.daily.cpuMs + estimatedMs > status.limits.dailyCpuBudgetMs) {
        blockedReason = 'daily_cpu_cap';
      } else if (status.usage.monthly.cpuMs + estimatedMs > status.limits.monthlyCpuBudgetMs) {
        blockedReason = 'monthly_cpu_cap';
      }
    }
    if (!blockedReason && isCron && status.usage.daily.cronRuns >= status.limits.dailyCronLimit) {
      blockedReason = 'daily_cron_cap';
    }

    if (blockedReason) {
      const limitsRow = this.sql.exec(`SELECT alerted_day_utc FROM vercel_budget_limits WHERE id = 1`).toArray()?.[0];
      if (limitsRow?.alerted_day_utc !== status.dayUtc) {
        const nowIso = new Date().toISOString();
        this.sql.exec(
          `INSERT INTO vercel_budget_limits (id, daily_cpu_ms, monthly_cpu_ms, daily_invocations, monthly_invocations, daily_cron_runs, locked, alerted_day_utc, updated_at)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET alerted_day_utc = excluded.alerted_day_utc, updated_at = excluded.updated_at`,
          status.limits.dailyCpuBudgetMs,
          status.limits.monthlyCpuBudgetMs,
          status.limits.dailyInvocationLimit,
          status.limits.monthlyInvocationLimit,
          status.limits.dailyCronLimit,
          status.limits.locked ? 1 : 0,
          status.dayUtc,
          nowIso,
        );
        await notifyOperatorFailure(this.env, 'vercel-budget-cap', {
          blockedReason,
          dayUtc: status.dayUtc,
          usage: status.usage,
          limits: status.limits,
        });
      }
      return {
        allowed: false,
        blockedReason,
        status: { ...status, blocked: true, blockedReason },
      };
    }

    return { allowed: true, blockedReason: null, status };
  }

  recordVercelBudgetUsage({ cpuMs = null, wallMs = 0, invocations = 1, isCron = false } = {}) {
    this.ensureSchema();
    const nowIso = new Date().toISOString();
    const dayUtc = nowIso.slice(0, 10);
    const monthUtc = nowIso.slice(0, 7);
    const safeWall = Math.max(0, Math.trunc(Number(wallMs) || 0));
    const hasExplicitCpu = cpuMs !== null && cpuMs !== undefined && Number.isFinite(Number(cpuMs)) && Number(cpuMs) >= 0;
    const effectiveCpu = hasExplicitCpu ? Math.max(0, Math.round(Number(cpuMs))) : safeWall;
    const safeInv = Math.max(0, Math.trunc(Number(invocations) || 0));
    const cronInc = isCron ? 1 : 0;

    for (const periodKey of [`day:${dayUtc}`, `month:${monthUtc}`]) {
      this.sql.exec(
        `INSERT INTO vercel_budget_usage (period_key, cpu_ms, wall_ms, invocations, cron_runs, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(period_key) DO UPDATE SET
           cpu_ms = cpu_ms + excluded.cpu_ms,
           wall_ms = wall_ms + excluded.wall_ms,
           invocations = invocations + excluded.invocations,
           cron_runs = cron_runs + excluded.cron_runs,
           updated_at = excluded.updated_at`,
        periodKey,
        effectiveCpu,
        safeWall,
        safeInv,
        cronInc,
        nowIso,
      );
    }
    return this.getVercelBudgetStatus();
  }

  updateVercelBudgetLimits(patch = {}) {
    this.ensureSchema();
    if (patch?.resetTodayUsage === true) {
      const nowIso = new Date().toISOString();
      const dayUtc = nowIso.slice(0, 10);
      const monthUtc = nowIso.slice(0, 7);
      const dayRow = this.sql.exec(
        `SELECT cpu_ms, wall_ms, invocations, cron_runs FROM vercel_budget_usage WHERE period_key = ?`,
        `day:${dayUtc}`,
      ).toArray()?.[0];
      if (dayRow) {
        this.sql.exec(`DELETE FROM vercel_budget_usage WHERE period_key = ?`, `day:${dayUtc}`);
        this.sql.exec(
          `UPDATE vercel_budget_usage
              SET cpu_ms = MAX(0, cpu_ms - ?),
                  wall_ms = MAX(0, wall_ms - ?),
                  invocations = MAX(0, invocations - ?),
                  cron_runs = MAX(0, cron_runs - ?),
                  updated_at = ?
            WHERE period_key = ?`,
          Number(dayRow.cpu_ms || 0),
          Number(dayRow.wall_ms || 0),
          Number(dayRow.invocations || 0),
          Number(dayRow.cron_runs || 0),
          nowIso,
          `month:${monthUtc}`,
        );
      }
      if (Object.keys(patch).length === 1) {
        return this.getVercelBudgetStatus();
      }
    }
    if (patch?.resetToDefaults === true) {
      this.sql.exec(`DELETE FROM vercel_budget_limits WHERE id = 1`);
      return this.getVercelBudgetStatus();
    }
    const current = this.getVercelBudgetLimits();
    const pickPosInt = (val, fallback) => {
      if (val === undefined || val === null) return fallback;
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Budget limits must be positive integers');
      return Math.trunc(n);
    };
    const next = {
      dailyCpuBudgetMs: pickPosInt(patch?.dailyCpuBudgetMs, current.dailyCpuBudgetMs),
      monthlyCpuBudgetMs: pickPosInt(patch?.monthlyCpuBudgetMs, current.monthlyCpuBudgetMs),
      dailyInvocationLimit: pickPosInt(patch?.dailyInvocationLimit, current.dailyInvocationLimit),
      monthlyInvocationLimit: pickPosInt(patch?.monthlyInvocationLimit, current.monthlyInvocationLimit),
      dailyCronLimit: pickPosInt(patch?.dailyCronLimit, current.dailyCronLimit),
      locked: typeof patch?.locked === 'boolean' ? patch.locked : current.locked,
    };
    this.sql.exec(
      `INSERT INTO vercel_budget_limits
         (id, daily_cpu_ms, monthly_cpu_ms, daily_invocations, monthly_invocations, daily_cron_runs, locked, alerted_day_utc, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         daily_cpu_ms = excluded.daily_cpu_ms,
         monthly_cpu_ms = excluded.monthly_cpu_ms,
         daily_invocations = excluded.daily_invocations,
         monthly_invocations = excluded.monthly_invocations,
         daily_cron_runs = excluded.daily_cron_runs,
         locked = excluded.locked,
         updated_at = excluded.updated_at`,
      next.dailyCpuBudgetMs,
      next.monthlyCpuBudgetMs,
      next.dailyInvocationLimit,
      next.monthlyInvocationLimit,
      next.dailyCronLimit,
      next.locked ? 1 : 0,
      current.alertedDayUtc || null,
      new Date().toISOString(),
    );
    return this.getVercelBudgetStatus();
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/status') {
      const recentRuns = this.sql.exec(
        `SELECT id, action, status, ok, attempt, error, body_excerpt, created_at
         FROM op_runs ORDER BY id DESC LIMIT 20`,
      ).toArray();
      const pendingRetries = this.sql.exec(
        `SELECT id, action, attempts, max_attempts, next_run_at, last_error, created_at
         FROM op_retry_queue ORDER BY next_run_at ASC LIMIT 20`,
      ).toArray();
      return agentJson({
        schema: 'property-crawl.operations-agent/v1',
        pendingCount: pendingRetries.length,
        pendingRetries,
        recentRuns,
        circuitBreaker: this.getCircuitBreakerState(),
      });
    }

    if (request.method === 'POST' && url.pathname === '/dispatch') {
      let body;
      try {
        body = await request.json();
      } catch {
        return agentJson({ ok: false, error: 'Invalid JSON payload' }, 400);
      }
      const action = String(body?.action || '').trim();
      const payload = body?.payload && typeof body.payload === 'object' ? body.payload : { action };
      if (!action) {
        return agentJson({ ok: false, error: 'Missing action' }, 400);
      }

      const breaker = this.getCircuitBreakerState();
      if (breaker.open) {
        return agentJson({
          ok: false,
          circuitBreakerOpen: true,
          action,
          status: breaker.status,
          reason: breaker.reason,
          pausedUntil: breaker.pausedUntil,
        }, 503);
      }

      const budgetGate = await this.checkVercelBudgetGate({ isCron: true, estimatedMs: 1_000 });
      if (!budgetGate.allowed) {
        return agentJson({
          ok: false,
          budgetBlocked: true,
          error: 'vercel_budget_cap_reached',
          blockedReason: budgetGate.blockedReason,
          action,
          budget: budgetGate.status,
        }, 429);
      }

      const result = await callUpstreamScraperRun(this.env, payload, 'Authorization');
      this.recordVercelBudgetUsage({
        cpuMs: result.cpuMs,
        wallMs: result.wallMs,
        invocations: 1,
        isCron: true,
      });
      this.recordRun({ action, status: result.status, ok: result.ok, attempt: 1, error: result.error, body: result.body });

      if (result.ok) {
        this.sql.exec(`DELETE FROM op_breaker WHERE id = 1`);
        if (action === 'prune' && this.env?.RESEND_API_KEY && this.env?.OPERATOR_EMAIL) {
          try {
            const apiOrigin = String(this.env?.API_ORIGIN || this.env?.ORIGIN_URL || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
            const edgeSecret = String(this.env?.EDGE_SHARED_SECRET || '').trim();
            const token = String(this.env?.SCRAPER_ADMIN_TOKEN || this.env?.PROPERTY_OPERATOR_SECRET || '').trim();
            const healthRes = await fetch(`${apiOrigin}/api/scrapers`, {
              method: 'GET',
              headers: {
                Accept: 'application/json',
                ...(edgeSecret ? { 'x-edge-secret': edgeSecret } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
              signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5_000) : undefined,
            });
            if (healthRes.ok) {
              const healthData = await healthRes.json().catch(() => null);
              const detailsObj = healthData?.details && typeof healthData.details === 'object' ? healthData.details : {};
              const drifted = Object.values(detailsObj)
                .filter((s) => s && s.listingServing && s.driftAlarm && s.driftAlarm.hasDrift)
                .map((s) => ({ sourceKey: s.sourceKey || s.key, warning: s.driftAlarm.warning || 'drift_detected' }));
              if (drifted.length > 0) {
                this.recordRun({ action: 'scraper-drift', status: 200, ok: false, attempt: 1, error: `Drift on ${drifted.map((d) => d.sourceKey).join(',')}`, body: JSON.stringify(drifted).slice(0, 300) });
                await notifyOperatorFailure(this.env, 'scraper-drift', { driftedSources: drifted });
              }
            }
          } catch {}
        }
        return agentJson({ ok: true, action, status: result.status, attempt: 1, body: result.body }, 200);
      }

      if (result.retryable) {
        if (action === 'next-slice' && result.status === 504) {
          return agentJson({ ok: false, queuedForRetry: false, action, status: 504, reason: 'vercel_timeout_no_retry_storm' }, 504);
        }
        const retryPayload = (action === 'next-slice' && result.failedSourceId)
          ? { action: 'run-source', source: result.failedSourceId, slice: true, timeoutMs: 25000 }
          : payload;
        const nextRunAt = Date.now() + retryDelayMs(1);
        this.sql.exec(
          `INSERT INTO op_retry_queue (action, payload_json, attempts, max_attempts, next_run_at, last_error, created_at)
           VALUES (?, ?, 1, 3, ?, ?, ?)`,
          action,
          JSON.stringify(retryPayload),
          nextRunAt,
          String(result.error || result.status).slice(0, 300),
          new Date().toISOString(),
        );
        await this.scheduleNextAlarm();
        return agentJson({ ok: false, queuedForRetry: true, action, status: result.status, nextRunAt }, 202);
      }

      const isBillingDisabled = result.status === 402 || /DEPLOYMENT_DISABLED/i.test(String(result.body || ''));
      if (isBillingDisabled) {
        const cooldownMs = Math.max(60_000, Number(this.env?.OPS_BREAKER_402_MS) || 6 * 60 * 60_000);
        const pausedUntil = Date.now() + cooldownMs;
        const reason = result.status === 402 ? 'upstream_402_payment_required' : 'upstream_deployment_disabled';
        this.sql.exec(
          `INSERT OR REPLACE INTO op_breaker (id, status, reason, paused_until, alerted_at)
           VALUES (1, ?, ?, ?, ?)`,
          result.status || 402,
          reason,
          pausedUntil,
          new Date().toISOString(),
        );
        await notifyOperatorFailure(this.env, action, {
          status: result.status,
          circuitBreakerTripped: true,
          pausedUntil,
          reason,
          error: result.error,
          body: result.body,
        });
        return agentJson({
          ok: false,
          queuedForRetry: false,
          circuitBreakerTripped: true,
          pausedUntil,
          action,
          status: result.status,
          error: result.error,
        }, 503);
      }

      await notifyOperatorFailure(this.env, action, { status: result.status, error: result.error, body: result.body });
      return agentJson({ ok: false, queuedForRetry: false, action, status: result.status, error: result.error }, 502);
    }

    if (request.method === 'GET' && url.pathname === '/browser-budget/status') {
      const dayUtc = new Date().toISOString().slice(0, 10);
      const row = this.sql.exec(
        `SELECT used_ms, requests FROM browser_render_usage WHERE day_utc = ?`,
        dayUtc,
      ).toArray()?.[0];
      const usedMs = Number(row?.used_ms || 0);
      const requests = Number(row?.requests || 0);
      const remainingMs = Math.max(0, DAILY_FREE_BROWSER_BUDGET_MS - usedMs);
      return agentJson({
        dayUtc,
        budgetMs: DAILY_FREE_BROWSER_BUDGET_MS,
        usedMs,
        remainingMs,
        requests,
      });
    }

    if (request.method === 'POST' && url.pathname === '/browser-budget/reserve') {
      let body;
      try {
        body = await request.json();
      } catch {
        return agentJson({ ok: false, error: 'Invalid JSON payload' }, 400);
      }
      const rawReserve = Number(body?.reserveMs);
      const reserveMs = Math.min(
        MAX_SINGLE_RENDER_MS,
        Math.max(1, Number.isFinite(rawReserve) ? Math.trunc(rawReserve) : 1),
      );
      const dayUtc = new Date().toISOString().slice(0, 10);
      const row = this.sql.exec(
        `SELECT used_ms, requests FROM browser_render_usage WHERE day_utc = ?`,
        dayUtc,
      ).toArray()?.[0];
      const currentUsedMs = Number(row?.used_ms || 0);
      if (currentUsedMs + reserveMs > DAILY_FREE_BROWSER_BUDGET_MS) {
        const remainingMs = Math.max(0, DAILY_FREE_BROWSER_BUDGET_MS - currentUsedMs);
        return agentJson({
          ok: false,
          error: 'daily_browser_budget_exceeded',
          dayUtc,
          usedMs: currentUsedMs,
          budgetMs: DAILY_FREE_BROWSER_BUDGET_MS,
          remainingMs,
        }, 429);
      }
      const nowIso = new Date().toISOString();
      this.sql.exec(
        `INSERT INTO browser_render_usage (day_utc, used_ms, requests, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(day_utc) DO UPDATE SET
           used_ms = used_ms + excluded.used_ms,
           requests = requests + 1,
           updated_at = excluded.updated_at`,
        dayUtc,
        reserveMs,
        nowIso,
      );
      const nextUsedMs = currentUsedMs + reserveMs;
      const remainingMs = Math.max(0, DAILY_FREE_BROWSER_BUDGET_MS - nextUsedMs);
      return agentJson({
        ok: true,
        dayUtc,
        usedMs: nextUsedMs,
        remainingMs,
        budgetMs: DAILY_FREE_BROWSER_BUDGET_MS,
      }, 200);
    }

    if (request.method === 'POST' && url.pathname === '/telemetry/error') {
      let body;
      try {
        body = await request.json();
      } catch {
        return agentJson({ ok: false, error: 'Invalid JSON payload' }, 400);
      }
      return agentJson(this.recordEdgeError(body), 201);
    }

    if (request.method === 'GET' && url.pathname === '/telemetry/errors') {
      return agentJson(this.listEdgeErrors(url.searchParams.get('limit')));
    }

    if (request.method === 'GET' && url.pathname === '/vercel-budget/status') {
      return agentJson(this.getVercelBudgetStatus());
    }

    if (request.method === 'POST' && url.pathname === '/vercel-budget/limits') {
      let body;
      try {
        body = await request.json();
      } catch {
        return agentJson({ ok: false, error: 'Invalid JSON payload' }, 400);
      }
      try {
        const updated = this.updateVercelBudgetLimits(body || {});
        return agentJson({ ok: true, ...updated }, 200);
      } catch (err) {
        return agentJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (request.method === 'POST' && url.pathname === '/vercel-budget/gate') {
      let body = {};
      try {
        body = await request.json();
      } catch {}
      const gate = await this.checkVercelBudgetGate({
        isCron: Boolean(body?.isCron || body?.kind === 'cron'),
        estimatedMs: Number(body?.estimatedMs) || 0,
      });
      if (!gate.allowed) {
        return agentJson({
          ok: false,
          error: 'vercel_budget_cap_reached',
          blockedReason: gate.blockedReason,
          ...gate.status,
        }, 503);
      }
      return agentJson({ ok: true, ...gate.status }, 200);
    }

    if (request.method === 'POST' && url.pathname === '/vercel-budget/record') {
      let body = {};
      try {
        body = await request.json();
      } catch {}
      const status = this.recordVercelBudgetUsage({
        cpuMs: body?.cpuMs === null || body?.cpuMs === undefined ? null : Number(body.cpuMs),
        wallMs: Number(body?.wallMs) || 0,
        invocations: Number.isFinite(Number(body?.invocations)) ? Number(body.invocations) : 1,
        isCron: Boolean(body?.isCron || body?.kind === 'cron'),
      });
      return agentJson({ ok: true, ...status }, 200);
    }

    if (request.method === 'GET' && url.pathname === '/workers-ai/status') {
      const dayUtc = new Date().toISOString().slice(0, 10);
      const row = this.sql.exec(
        `SELECT requests FROM workers_ai_usage WHERE day_utc = ?`,
        dayUtc,
      ).toArray()?.[0];
      const used = Number(row?.requests || 0);
      return agentJson({
        dayUtc,
        dailyLimit: DAILY_WORKERS_AI_CALL_LIMIT,
        used,
        remaining: Math.max(0, DAILY_WORKERS_AI_CALL_LIMIT - used),
      });
    }

    if (request.method === 'POST' && url.pathname === '/workers-ai/reserve') {
      const dayUtc = new Date().toISOString().slice(0, 10);
      const row = this.sql.exec(
        `SELECT requests FROM workers_ai_usage WHERE day_utc = ?`,
        dayUtc,
      ).toArray()?.[0];
      const current = Number(row?.requests || 0);
      if (current >= DAILY_WORKERS_AI_CALL_LIMIT) {
        return agentJson({
          ok: false,
          error: 'daily_workers_ai_budget_exceeded',
          dayUtc,
          used: current,
          dailyLimit: DAILY_WORKERS_AI_CALL_LIMIT,
          remaining: 0,
        }, 429);
      }
      const nowIso = new Date().toISOString();
      this.sql.exec(
        `INSERT INTO workers_ai_usage (day_utc, requests, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT(day_utc) DO UPDATE SET
           requests = requests + 1,
           updated_at = excluded.updated_at`,
        dayUtc,
        nowIso,
      );
      const nextUsed = current + 1;
      return agentJson({
        ok: true,
        dayUtc,
        used: nextUsed,
        dailyLimit: DAILY_WORKERS_AI_CALL_LIMIT,
        remaining: Math.max(0, DAILY_WORKERS_AI_CALL_LIMIT - nextUsed),
      }, 200);
    }

    return agentJson({ error: 'Not found' }, 404);
  }

  async alarm() {
    this.ensureSchema();
    const now = Date.now();
    const due = this.sql.exec(
      `SELECT id, action, payload_json, attempts, max_attempts
       FROM op_retry_queue
       WHERE next_run_at <= ?
       ORDER BY next_run_at ASC
       LIMIT 5`,
      now,
    ).toArray();

    const alarmDeadline = Date.now() + 20_000;
    let processed = 0;
    for (const item of due) {
      if (processed > 0 && Date.now() >= alarmDeadline) {
        await this.scheduleNextAlarm();
        break;
      }
      processed += 1;
      const budgetGate = await this.checkVercelBudgetGate({ isCron: true, estimatedMs: 1_000 });
      if (!budgetGate.allowed) {
        const retryAt = now + 30 * 60_000;
        this.sql.exec(`UPDATE op_retry_queue SET next_run_at = ? WHERE id = ?`, retryAt, item.id);
        await this.scheduleNextAlarm();
        continue;
      }
      let payload;
      try {
        payload = JSON.parse(item.payload_json);
      } catch {
        payload = { action: item.action };
      }
      const nextAttempt = Number(item.attempts || 1) + 1;
      const result = await callUpstreamScraperRun(this.env, payload, 'Authorization');
      this.recordVercelBudgetUsage({
        cpuMs: result.cpuMs,
        wallMs: result.wallMs,
        invocations: 1,
        isCron: true,
      });
      this.recordRun({
        action: item.action,
        status: result.status,
        ok: result.ok,
        attempt: nextAttempt,
        error: result.error,
        body: result.body,
      });

      if (result.ok) {
        this.sql.exec(`DELETE FROM op_retry_queue WHERE id = ?`, item.id);
        continue;
      }

      if (!result.retryable || nextAttempt >= Number(item.max_attempts || 3)) {
        this.sql.exec(`DELETE FROM op_retry_queue WHERE id = ?`, item.id);
        await notifyOperatorFailure(this.env, item.action, {
          status: result.status,
          attempt: nextAttempt,
          exhausted: true,
          error: result.error,
          body: result.body,
        });
      } else {
        const nextRunAt = Date.now() + retryDelayMs(nextAttempt);
        this.sql.exec(
          `UPDATE op_retry_queue SET attempts = ?, next_run_at = ?, last_error = ? WHERE id = ?`,
          nextAttempt,
          nextRunAt,
          String(result.error || result.status).slice(0, 300),
          item.id,
        );
      }
    }

    await this.scheduleNextAlarm();
  }
}

export class EmailNoticeAgent {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this._schemaReady = false;
  }

  get sql() {
    return this.ctx?.storage?.sql;
  }

  ensureSchema() {
    if (this._schemaReady || !this.sql) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_queue (
        id TEXT PRIMARY KEY,
        r2_key TEXT,
        from_addr TEXT,
        to_addr TEXT,
        subject TEXT,
        raw_mime TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_run_at INTEGER NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_dlq (
        id TEXT PRIMARY KEY,
        r2_key TEXT,
        from_addr TEXT,
        to_addr TEXT,
        subject TEXT,
        attempts INTEGER NOT NULL,
        last_error TEXT,
        failed_at TEXT NOT NULL
      );
    `);
    this._schemaReady = true;
  }

  async scheduleNextAlarm() {
    if (!this.sql || typeof this.ctx?.storage?.setAlarm !== 'function') return;
    const rows = this.sql.exec(`SELECT MIN(next_run_at) AS next_at FROM email_queue WHERE attempts >= 0`).toArray();
    const nextAt = Number(rows?.[0]?.next_at);
    if (Number.isFinite(nextAt) && nextAt > 0) {
      await this.ctx.storage.setAlarm(nextAt);
    }
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/status') {
      const pending = this.sql.exec(
        `SELECT id, r2_key, from_addr, to_addr, subject, attempts, max_attempts, next_run_at, last_error, created_at
         FROM email_queue ORDER BY created_at DESC LIMIT 25`,
      ).toArray();
      const dlq = this.sql.exec(
        `SELECT id, r2_key, from_addr, to_addr, subject, attempts, last_error, failed_at
         FROM email_dlq ORDER BY failed_at DESC LIMIT 25`,
      ).toArray();
      return agentJson({
        schema: 'property-crawl.email-notice-agent/v1',
        pendingCount: pending.length,
        dlqCount: dlq.length,
        pending,
        dlq,
      });
    }

    if (request.method === 'POST' && url.pathname === '/enqueue') {
      let body;
      try {
        body = await request.json();
      } catch {
        return agentJson({ ok: false, error: 'Invalid JSON payload' }, 400);
      }

      const id = String(body?.id || `eml_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
      if (isAutoReplyHeaders(body?.headers)) {
        return agentJson({ ok: true, id, skipped: 'auto_reply' }, 200);
      }

      const r2Key = body?.r2Key ? String(body.r2Key) : null;
      const from = String(body?.from || '');
      const to = String(body?.to || '');
      const subject = String(body?.subject || '');
      const raw = String(body?.raw || '');
      const nowIso = new Date().toISOString();

      // Persist before attempting upstream delivery so an upstream timeout never drops a statutory notice.
      this.sql.exec(
        `INSERT OR REPLACE INTO email_queue
          (id, r2_key, from_addr, to_addr, subject, raw_mime, attempts, max_attempts, next_run_at, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 5, ?, NULL, ?)`,
        id,
        r2Key,
        from,
        to,
        subject,
        r2Key ? '' : raw,
        Date.now() + 120_000,
        nowIso,
      );
      await this.scheduleNextAlarm();

      const opsStub = this.env?.OPS_AGENT && typeof this.env.OPS_AGENT.get === 'function'
        ? this.env.OPS_AGENT.get(this.env.OPS_AGENT.idFromName('global'))
        : null;
      if (opsStub) {
        try {
          const gateRes = await opsStub.fetch('https://internal/vercel-budget/gate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isCron: false }),
          });
          if (!gateRes.ok) {
            const nextRunAt = Date.now() + 3_600_000;
            this.sql.exec(
              `UPDATE email_queue SET next_run_at = ?, last_error = ?, raw_mime = ? WHERE id = ?`,
              nextRunAt,
              'vercel_budget_cap_reached',
              r2Key ? '' : raw,
              id,
            );
            await this.scheduleNextAlarm();
            return agentJson({
              ok: false,
              queuedForRetry: true,
              deferredByBudget: true,
              id,
              r2Key,
              status: 503,
              nextRunAt,
            }, 202);
          }
        } catch {}
      }

      const result = await callUpstreamScraperRun(
        this.env,
        { action: 'email-ingest', raw, from, to, subject },
        'X-Scraper-Admin-Token',
      );
      if (opsStub) {
        try {
          await opsStub.fetch('https://internal/vercel-budget/record', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cpuMs: result.cpuMs,
              wallMs: result.wallMs,
              invocations: 1,
              isCron: false,
            }),
          });
        } catch {}
      }

      if (result.ok) {
        this.sql.exec(`DELETE FROM email_queue WHERE id = ?`, id);
        return agentJson({ ok: true, id, r2Key, delivered: true, status: result.status }, 200);
      }

      if (result.retryable) {
        const nextRunAt = Date.now() + emailRetryDelayMs(1);
        this.sql.exec(
          `UPDATE email_queue SET attempts = 1, next_run_at = ?, last_error = ?, raw_mime = ? WHERE id = ?`,
          nextRunAt,
          String(result.error || result.status).slice(0, 300),
          r2Key ? '' : raw,
          id,
        );
        await this.scheduleNextAlarm();
        return agentJson({ ok: false, queuedForRetry: true, id, r2Key, status: result.status, nextRunAt }, 202);
      }

      this.sql.exec(
        `INSERT OR REPLACE INTO email_dlq (id, r2_key, from_addr, to_addr, subject, attempts, last_error, failed_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        id,
        r2Key,
        from,
        to,
        subject,
        String(result.error || result.status).slice(0, 300),
        nowIso,
      );
      this.sql.exec(`DELETE FROM email_queue WHERE id = ?`, id);
      await notifyOperatorFailure(this.env, 'email-ingest', { id, r2Key, status: result.status, error: result.error });
      return agentJson({ ok: false, queuedForRetry: false, dlq: true, id, r2Key, status: result.status }, 502);
    }

    return agentJson({ error: 'Not found' }, 404);
  }

  async alarm() {
    this.ensureSchema();
    const now = Date.now();
    const due = this.sql.exec(
      `SELECT id, r2_key, from_addr, to_addr, subject, raw_mime, attempts, max_attempts
       FROM email_queue
       WHERE attempts >= 0 AND next_run_at <= ?
       ORDER BY next_run_at ASC
       LIMIT 5`,
      now,
    ).toArray();

    const opsStub = this.env?.OPS_AGENT && typeof this.env.OPS_AGENT.get === 'function'
      ? this.env.OPS_AGENT.get(this.env.OPS_AGENT.idFromName('global'))
      : null;

    const alarmDeadline = Date.now() + 20_000;
    let processed = 0;
    for (const item of due) {
      if (processed > 0 && Date.now() >= alarmDeadline) {
        await this.scheduleNextAlarm();
        break;
      }
      processed += 1;
      if (opsStub) {
        try {
          const gateRes = await opsStub.fetch('https://internal/vercel-budget/gate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isCron: false }),
          });
          if (!gateRes.ok) {
            const nextRunAt = Date.now() + 3_600_000;
            this.sql.exec(
              `UPDATE email_queue SET next_run_at = ?, last_error = ? WHERE id = ?`,
              nextRunAt,
              'vercel_budget_cap_reached',
              item.id,
            );
            continue;
          }
        } catch {}
      }

      let raw = item.raw_mime || '';
      let r2ReadFailed = false;
      if (!raw && item.r2_key && this.env?.VAULT && typeof this.env.VAULT.get === 'function') {
        try {
          const obj = await this.env.VAULT.get(item.r2_key);
          if (obj && typeof obj.text === 'function') raw = await obj.text();
          if (!raw) r2ReadFailed = true;
        } catch {
          raw = '';
          r2ReadFailed = true;
        }
      }

      const nextAttempt = Number(item.attempts || 0) + 1;
      const result = r2ReadFailed
        ? { ok: false, status: 503, retryable: true, error: 'vault_read_failed', cpuMs: null, wallMs: 0 }
        : await callUpstreamScraperRun(
            this.env,
            { action: 'email-ingest', raw, from: item.from_addr || '', to: item.to_addr || '', subject: item.subject || '' },
            'X-Scraper-Admin-Token',
          );
      if (opsStub) {
        try {
          await opsStub.fetch('https://internal/vercel-budget/record', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cpuMs: result.cpuMs,
              wallMs: result.wallMs,
              invocations: 1,
              isCron: false,
            }),
          });
        } catch {}
      }

      if (result.ok) {
        this.sql.exec(`DELETE FROM email_queue WHERE id = ?`, item.id);
        continue;
      }

      if (!result.retryable || nextAttempt >= Number(item.max_attempts || 5)) {
        this.sql.exec(
          `INSERT OR REPLACE INTO email_dlq (id, r2_key, from_addr, to_addr, subject, attempts, last_error, failed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          item.id,
          item.r2_key || null,
          item.from_addr || '',
          item.to_addr || '',
          item.subject || '',
          nextAttempt,
          String(result.error || result.status).slice(0, 300),
          new Date().toISOString(),
        );
        this.sql.exec(`DELETE FROM email_queue WHERE id = ?`, item.id);
        await notifyOperatorFailure(this.env, 'email-ingest', {
          id: item.id,
          r2Key: item.r2_key || null,
          attempt: nextAttempt,
          exhausted: true,
          status: result.status,
          error: result.error,
        });
      } else {
        const nextRunAt = Date.now() + emailRetryDelayMs(nextAttempt);
        this.sql.exec(
          `UPDATE email_queue SET attempts = ?, next_run_at = ?, last_error = ? WHERE id = ?`,
          nextAttempt,
          nextRunAt,
          String(result.error || result.status).slice(0, 300),
          item.id,
        );
      }
    }

    await this.scheduleNextAlarm();
  }
}
