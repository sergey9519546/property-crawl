'use strict';

// Member accounts: one row per email, linked to a Stripe customer or founding-beta
// access code, with optional salted scrypt password login stored in durable_kv_cache
// (Postgres) or the locked JSON file.

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scryptAsync = promisify(crypto.scrypt);
const fs = require('node:fs');
const path = require('node:path');
const { normalizeBillingTier } = require('../billing/stripe-checkout');

const ACCOUNT_ID = /^acct_[a-f0-9]{24}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000;
const ENTITLED_STATUSES = new Set(['active', 'trialing']);
const DEFAULT_FILE = path.resolve(__dirname, '../../.cache/accounts.json');

const PASSWORD_MIN_LEN = 8;
const PASSWORD_MAX_LEN = 128;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const DUMMY_SCRYPT_SALT = '00000000000000000000000000000000';
const DUMMY_SCRYPT_HASH = crypto.scryptSync('dummy-timing-guard', DUMMY_SCRYPT_SALT, 64, SCRYPT_PARAMS).toString('hex');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ACCESS_CODE_RE = /^PP-(PRO|DESK)-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

class AccountError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL.test(email)) throw new AccountError('ACCOUNT_EMAIL_INVALID', 'A valid email is required');
  return email;
}

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const newId = () => `acct_${crypto.randomBytes(12).toString('hex')}`;

function validatePassword(raw) {
  if (typeof raw !== 'string' || raw.length < PASSWORD_MIN_LEN || raw.length > PASSWORD_MAX_LEN) {
    throw new AccountError('ACCOUNT_PASSWORD_INVALID', 'Password must be between 8 and 128 characters', 400);
  }
  return raw;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64, SCRYPT_PARAMS);
  const hash = derived.toString('hex');
  return {
    alg: 'scrypt-v1',
    salt,
    hash,
    updatedAt: new Date().toISOString(),
  };
}

async function verifyPassword(password, record) {
  const candidate = typeof password === 'string' ? password : '';
  if (!record || typeof record.salt !== 'string' || typeof record.hash !== 'string' || !candidate || candidate.length > PASSWORD_MAX_LEN) {
    // Constant-time timing guard so missing accounts/passwords take the same scrypt cost.
    const dummyDerived = await scryptAsync(candidate.slice(0, PASSWORD_MAX_LEN) || 'x', DUMMY_SCRYPT_SALT, 64, SCRYPT_PARAMS);
    const dummyExpected = Buffer.from(DUMMY_SCRYPT_HASH, 'hex');
    try { crypto.timingSafeEqual(dummyDerived, dummyExpected); } catch {}
    return false;
  }
  try {
    const derived = await scryptAsync(candidate, record.salt, 64, SCRYPT_PARAMS);
    const expected = Buffer.from(record.hash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function normalizeAccessCode(raw) {
  const cleaned = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/\s+/g, '') : '';
  if (!ACCESS_CODE_RE.test(cleaned)) {
    throw new AccountError('ACCESS_CODE_INVALID', 'Enter a valid access code (PP-PRO-XXXX-XXXX)', 400);
  }
  return cleaned;
}

function generateAccessCode(tier = 'pro') {
  const prefix = tier === 'desk' ? 'DESK' : 'PRO';
  const segment = (len) => {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i += 1) {
      out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return out;
  };
  return `PP-${prefix}-${segment(4)}-${segment(4)}`;
}

function isEntitled(account, now = Date.now()) {
  if (!account || !ENTITLED_STATUSES.has(account.subscriptionStatus)) return false;
  if (!account.currentPeriodEnd) return true;
  return Date.parse(account.currentPeriodEnd) > now;
}

function tierQuotas(tier) {
  const normalized = normalizeBillingTier(tier);
  if (normalized === 'desk') return { tier: 'desk', maxHunts: 100, maxSavedSearches: 100 };
  if (normalized === 'pro') return { tier: 'pro', maxHunts: 20, maxSavedSearches: 20 };
  return { tier: 'free', maxHunts: 0, maxSavedSearches: 5 };
}

function publicAccount(account, now = Date.now(), pwRecord = undefined) {
  if (!account) return null;
  const hasPwRecord = pwRecord !== undefined;
  return {
    id: account.id,
    email: account.email,
    stripeCustomerId: account.stripeCustomerId || null,
    subscriptionStatus: account.subscriptionStatus || null,
    currentPeriodEnd: account.currentPeriodEnd || null,
    billingTier: normalizeBillingTier(account.billingTier || account.billing_tier) || null,
    entitled: isEntitled(account, now),
    ...(hasPwRecord ? {
      hasPassword: Boolean(pwRecord?.hash),
      sessionVersion: pwRecord?.hash ? hashToken(pwRecord.hash).slice(0, 12) : 'nopw',
    } : {}),
  };
}

// ---- file backend -------------------------------------------------------

function createFileBackend(filePath = process.env.PROPERTY_ACCOUNTS_PATH || DEFAULT_FILE) {
  const resolved = path.resolve(filePath);
  const load = () => {
    if (!fs.existsSync(resolved)) return { version: 1, accounts: [], loginTokens: [], passwords: {}, accessCodes: {}, oauthLinks: {} };
    const store = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (store?.version !== 1 || !Array.isArray(store.accounts) || !Array.isArray(store.loginTokens)) {
      throw new Error('Invalid account store; existing data was preserved');
    }
    if (!Array.isArray(store.webhookEvents)) store.webhookEvents = [];
    if (!store.passwords || typeof store.passwords !== 'object') store.passwords = {};
    if (!store.accessCodes || typeof store.accessCodes !== 'object') store.accessCodes = {};
    if (!store.oauthLinks || typeof store.oauthLinks !== 'object') store.oauthLinks = {};
    return store;
  };
  // ponytail: whole-file lock, fine for a beta's account volume; Postgres when it grows.
  const mutate = (fn) => {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const lockPath = `${resolved}.lock`;
    let lock;
    const acquireLock = () => fs.openSync(lockPath, 'wx', 0o600);
    try { lock = acquireLock(); }
    catch (error) {
      if (error.code === 'EEXIST') {
        const staleLockMs = 30_000;
        let stale = false;
        try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > staleLockMs; } catch (_) {}
        if (stale) {
          try { fs.unlinkSync(lockPath); } catch (_) {}
          try { lock = acquireLock(); } catch (_) {}
        }
      }
      if (!lock) {
        if (error.code === 'EEXIST') throw new AccountError('ACCOUNT_STORE_BUSY', 'Account store is busy; retry', 503);
        throw error;
      }
    }
    const temporary = `${resolved}.${crypto.randomUUID()}.tmp`;
    try {
      const store = load();
      const value = fn(store);
      store.loginTokens = store.loginTokens.filter((t) => !t.usedAt && Date.parse(t.expiresAt) > Date.now());
      fs.writeFileSync(temporary, JSON.stringify(store), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, resolved);
      return value;
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      fs.closeSync(lock);
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    }
  };
  const now = () => new Date().toISOString();
  return {
    kind: 'file',
    async get(id) { return load().accounts.find((a) => a.id === id) || null; },
    async getByEmail(email) { return load().accounts.find((a) => a.email === email) || null; },
    async getByCustomer(customerId) { return load().accounts.find((a) => a.stripeCustomerId === customerId) || null; },
    async upsertByEmail(email) {
      return mutate((store) => {
        let account = store.accounts.find((a) => a.email === email);
        if (!account) {
          account = { id: newId(), email, stripeCustomerId: null, subscriptionId: null, subscriptionStatus: null, currentPeriodEnd: null, billingTier: null, createdAt: now(), updatedAt: now() };
          store.accounts.push(account);
        }
        return account;
      });
    },
    async update(id, fields) {
      return mutate((store) => {
        const account = store.accounts.find((a) => a.id === id);
        if (!account) return null;
        Object.assign(account, fields, { updatedAt: now() });
        return account;
      });
    },
    async getPasswordHash(accountId) {
      return load().passwords[accountId] || null;
    },
    async setPasswordHash(accountId, record) {
      return mutate((store) => {
        store.passwords[accountId] = record;
        return true;
      });
    },
    async getOAuthLink(provider, subject) {
      return load().oauthLinks[`${provider}:${subject}`] || null;
    },
    async setOAuthLink(provider, subject, record) {
      return mutate((store) => {
        store.oauthLinks[`${provider}:${subject}`] = record;
        return record;
      });
    },
    async createAccessCode(codeHash, record) {
      return mutate((store) => {
        store.accessCodes[codeHash] = record;
        return record;
      });
    },
    async claimAccessCode(codeHash, accountId, redeemedAtIso, nowMs = Date.now()) {
      return mutate((store) => {
        const entry = store.accessCodes[codeHash];
        if (!entry) return { ok: false, reason: 'invalid' };
        if (entry.redeemedAt) return { ok: false, reason: 'already_redeemed' };
        if (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) return { ok: false, reason: 'expired' };
        entry.redeemedBy = accountId;
        entry.redeemedAt = redeemedAtIso;
        return { ok: true, record: { ...entry } };
      });
    },
    async addLoginToken(tokenHash, email, expiresAt) {
      mutate((store) => { store.loginTokens.push({ tokenHash, email, expiresAt, usedAt: null }); });
    },
    async useLoginToken(tokenHash) {
      return mutate((store) => {
        const token = store.loginTokens.find((t) => t.tokenHash === tokenHash);
        if (!token || token.usedAt || Date.parse(token.expiresAt) <= Date.now()) return null;
        token.usedAt = now();
        return token.email;
      });
    },
    async hasWebhookEvent(eventId) {
      if (!eventId) return false;
      const store = load();
      return Array.isArray(store.webhookEvents) && store.webhookEvents.some((e) => e.id === eventId);
    },
    async releaseWebhookEvent(eventId) {
      if (!eventId) return { released: false };
      return mutate((store) => {
        const before = (store.webhookEvents || []).length;
        store.webhookEvents = (store.webhookEvents || []).filter((e) => e.id !== eventId);
        return { released: store.webhookEvents.length < before };
      });
    },
    async recordWebhookEvent(eventId, eventType) {
      if (!eventId) return { duplicate: false };
      return mutate((store) => {
        if (!Array.isArray(store.webhookEvents)) store.webhookEvents = [];
        const existing = store.webhookEvents.find((e) => e.id === eventId);
        if (existing) return { duplicate: true };
        store.webhookEvents.push({ id: eventId, type: eventType || 'unknown', receivedAt: now() });
        if (store.webhookEvents.length > 2000) {
          store.webhookEvents = store.webhookEvents.slice(-2000);
        }
        return { duplicate: false };
      });
    },
  };
}

// ---- postgres backend ---------------------------------------------------

const COLUMNS = `id, email, stripe_customer_id AS "stripeCustomerId", subscription_id AS "subscriptionId",
  subscription_status AS "subscriptionStatus", current_period_end AS "currentPeriodEnd", billing_tier AS "billingTier"`;

const pgBackendReadyByPool = new WeakMap();
let cachedAccountMigrationSql = null;
function loadAccountMigrationSql() {
  if (!cachedAccountMigrationSql) {
    cachedAccountMigrationSql = {
      m029: fs.readFileSync(path.resolve(__dirname, '../db/migrations/029_accounts.sql'), 'utf8'),
      m044: fs.readFileSync(path.resolve(__dirname, '../db/migrations/044_account_billing_tier.sql'), 'utf8'),
    };
  }
  return cachedAccountMigrationSql;
}

function createPgBackend(pool) {
  // Same DDL as migrations 029 + 044 + durable_kv_cache from 046, cached once per Pool
  // so every member auth check does not run ALTER TABLE accounts (ACCESS EXCLUSIVE lock).
  const ensure = () => {
    let p = pgBackendReadyByPool.get(pool);
    if (!p) {
      const { m029, m044 } = loadAccountMigrationSql();
      p = (async () => {
        await pool.query(m029);
        await pool.query(m044);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS durable_kv_cache (
            namespace VARCHAR(64) NOT NULL,
            cache_key TEXT NOT NULL,
            payload JSONB NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (namespace, cache_key)
          )
        `);
      })().catch((error) => {
        pgBackendReadyByPool.delete(pool);
        throw error;
      });
      pgBackendReadyByPool.set(pool, p);
    }
    return p;
  };
  const row = (r) => r && {
    ...r,
    currentPeriodEnd: r.currentPeriodEnd ? new Date(r.currentPeriodEnd).toISOString() : null,
    billingTier: normalizeBillingTier(r.billingTier),
  };
  const one = async (sql, params) => { await ensure(); return row((await pool.query(sql, params)).rows[0]) || null; };
  const FIELD_COLUMNS = {
    stripeCustomerId: 'stripe_customer_id',
    subscriptionId: 'subscription_id',
    subscriptionStatus: 'subscription_status',
    currentPeriodEnd: 'current_period_end',
    billingTier: 'billing_tier',
  };
  return {
    kind: 'postgres',
    get: (id) => one(`SELECT ${COLUMNS} FROM accounts WHERE id=$1`, [id]),
    getByEmail: (email) => one(`SELECT ${COLUMNS} FROM accounts WHERE email=$1`, [email]),
    getByCustomer: (customerId) => one(`SELECT ${COLUMNS} FROM accounts WHERE stripe_customer_id=$1`, [customerId]),
    upsertByEmail: (email) => one(`INSERT INTO accounts(id,email) VALUES($1,$2) ON CONFLICT(email) DO UPDATE SET email=EXCLUDED.email RETURNING ${COLUMNS}`, [newId(), email]),
    async update(id, fields) {
      const keys = Object.keys(fields).filter((k) => FIELD_COLUMNS[k]);
      if (!keys.length) return this.get(id);
      const sets = keys.map((k, i) => `${FIELD_COLUMNS[k]}=$${i + 2}`).join(',');
      return one(`UPDATE accounts SET ${sets}, updated_at=NOW() WHERE id=$1 RETURNING ${COLUMNS}`, [id, ...keys.map((k) => fields[k])]);
    },
    async getPasswordHash(accountId) {
      await ensure();
      const r = await pool.query(
        `SELECT payload FROM durable_kv_cache WHERE namespace = 'account_passwords' AND cache_key = $1 AND expires_at > NOW() LIMIT 1`,
        [accountId],
      );
      return r.rows?.[0]?.payload || null;
    },
    async setPasswordHash(accountId, record) {
      await ensure();
      await pool.query(
        `INSERT INTO durable_kv_cache (namespace, cache_key, payload, expires_at, updated_at)
         VALUES ('account_passwords', $1, $2::jsonb, NOW() + INTERVAL '100 years', NOW())
         ON CONFLICT (namespace, cache_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()`,
        [accountId, JSON.stringify(record)],
      );
      return true;
    },
    async getOAuthLink(provider, subject) {
      await ensure();
      const r = await pool.query(
        `SELECT payload FROM durable_kv_cache WHERE namespace = 'account_oauth' AND cache_key = $1 AND expires_at > NOW() LIMIT 1`,
        [`${provider}:${subject}`],
      );
      return r.rows?.[0]?.payload || null;
    },
    async setOAuthLink(provider, subject, record) {
      await ensure();
      await pool.query(
        `INSERT INTO durable_kv_cache (namespace, cache_key, payload, expires_at, updated_at)
         VALUES ('account_oauth', $1, $2::jsonb, NOW() + INTERVAL '100 years', NOW())
         ON CONFLICT (namespace, cache_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()`,
        [`${provider}:${subject}`, JSON.stringify(record)],
      );
      return record;
    },
    async createAccessCode(codeHash, record) {
      await ensure();
      await pool.query(
        `INSERT INTO durable_kv_cache (namespace, cache_key, payload, expires_at, updated_at)
         VALUES ('pro_access_codes', $1, $2::jsonb, $3::timestamptz, NOW())
         ON CONFLICT (namespace, cache_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()`,
        [codeHash, JSON.stringify(record), record.expiresAt],
      );
      return record;
    },
    async claimAccessCode(codeHash, accountId, redeemedAtIso) {
      await ensure();
      const claimed = await pool.query(
        `UPDATE durable_kv_cache
            SET payload = payload || jsonb_build_object('redeemedBy', $2::text, 'redeemedAt', $3::text),
                updated_at = NOW()
          WHERE namespace = 'pro_access_codes'
            AND cache_key = $1
            AND (payload->>'redeemedAt') IS NULL
            AND expires_at > NOW()
          RETURNING payload`,
        [codeHash, accountId, redeemedAtIso],
      );
      if (claimed.rows?.[0]?.payload) {
        return { ok: true, record: claimed.rows[0].payload };
      }
      const existing = await pool.query(
        `SELECT payload, (expires_at <= NOW()) AS expired
           FROM durable_kv_cache
          WHERE namespace = 'pro_access_codes' AND cache_key = $1
          LIMIT 1`,
        [codeHash],
      );
      const rowData = existing.rows?.[0];
      if (!rowData) return { ok: false, reason: 'invalid' };
      if (rowData.payload?.redeemedAt) return { ok: false, reason: 'already_redeemed' };
      if (rowData.expired) return { ok: false, reason: 'expired' };
      return { ok: false, reason: 'invalid' };
    },
    async addLoginToken(tokenHash, email, expiresAt) {
      await ensure();
      await pool.query('DELETE FROM account_login_tokens WHERE expires_at < NOW() OR used_at IS NOT NULL');
      await pool.query('INSERT INTO account_login_tokens(token_hash,email,expires_at) VALUES($1,$2,$3)', [tokenHash, email, expiresAt]);
    },
    async useLoginToken(tokenHash) {
      await ensure();
      const r = await pool.query('UPDATE account_login_tokens SET used_at=NOW() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > NOW() RETURNING email', [tokenHash]);
      return r.rows[0]?.email || null;
    },
    async hasWebhookEvent(eventId) {
      if (!eventId) return false;
      await ensure();
      const r = await pool.query('SELECT 1 FROM stripe_webhook_events WHERE id=$1', [eventId]);
      return (r.rowCount || 0) > 0;
    },
    async releaseWebhookEvent(eventId) {
      if (!eventId) return { released: false };
      await ensure();
      const r = await pool.query('DELETE FROM stripe_webhook_events WHERE id=$1', [eventId]);
      return { released: (r.rowCount || 0) > 0 };
    },
    async recordWebhookEvent(eventId, eventType) {
      if (!eventId) return { duplicate: false };
      await ensure();
      const r = await pool.query(
        'INSERT INTO stripe_webhook_events(id, event_type) VALUES($1, $2) ON CONFLICT(id) DO NOTHING RETURNING id',
        [eventId, eventType || 'unknown']
      );
      return { duplicate: (r.rowCount || 0) === 0 };
    },
  };
}

// ---- service --------------------------------------------------------------

function createAccountService({ backend, now = () => Date.now() } = {}) {
  return {
    backend,
    async issueLoginToken(rawEmail) {
      const email = normalizeEmail(rawEmail);
      const token = crypto.randomBytes(32).toString('base64url');
      await backend.addLoginToken(hashToken(token), email, new Date(now() + LOGIN_TOKEN_TTL_MS).toISOString());
      return { token, email };
    },
    async consumeLoginToken(token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw new AccountError('ACCOUNT_LINK_INVALID', 'This sign-in link is invalid or expired', 401);
      const email = await backend.useLoginToken(hashToken(token));
      if (!email) throw new AccountError('ACCOUNT_LINK_INVALID', 'This sign-in link is invalid or expired', 401);
      const upserted = await backend.upsertByEmail(email);
      const pwRecord = await backend.getPasswordHash(upserted.id);
      return publicAccount(upserted, now(), pwRecord);
    },
    async registerWithPassword(rawEmail, rawPassword) {
      const email = normalizeEmail(rawEmail);
      const password = validatePassword(rawPassword);
      const existing = await backend.getByEmail(email);
      if (existing) {
        throw new AccountError('ACCOUNT_ALREADY_EXISTS', 'An account with this email already exists. Sign in instead.', 409);
      }
      const account = await backend.upsertByEmail(email);
      const pwRecord = await hashPassword(password);
      await backend.setPasswordHash(account.id, pwRecord);
      return publicAccount(account, now(), pwRecord);
    },
    async setPassword(accountId, rawPassword, options = {}) {
      const id = typeof accountId === 'string' ? accountId.trim() : '';
      if (!id) throw new AccountError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      const account = await backend.get(id);
      if (!account) throw new AccountError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      if (options?.requireCurrentPassword === true && !options?.recentReauth) {
        const existingPw = await backend.getPasswordHash(account.id);
        if (existingPw?.hash && !(await verifyPassword(options.currentPassword, existingPw))) {
          throw new AccountError('ACCOUNT_CREDENTIALS_INVALID', 'Current password is required', 401);
        }
      }
      const password = validatePassword(rawPassword);
      const pwRecord = await hashPassword(password);
      await backend.setPasswordHash(account.id, pwRecord);
      return publicAccount(account, now(), pwRecord);
    },
    async authenticateWithPassword(rawEmail, rawPassword) {
      const email = normalizeEmail(rawEmail);
      const account = await backend.getByEmail(email);
      const stored = account ? await backend.getPasswordHash(account.id) : null;
      const matched = await verifyPassword(rawPassword, stored);
      if (!account || !matched) {
        throw new AccountError('ACCOUNT_CREDENTIALS_INVALID', 'Invalid email or password', 401);
      }
      return publicAccount(account, now(), stored);
    },
    async authenticateWithOAuth({ provider, subject, email: rawEmail, emailVerified }) {
      if (provider !== 'google') {
        throw new AccountError('ACCOUNT_OAUTH_PROVIDER_INVALID', 'Unsupported OAuth provider', 400);
      }
      const sub = typeof subject === 'string' ? subject.trim() : '';
      if (!sub || sub.length > 128) {
        throw new AccountError('ACCOUNT_OAUTH_INVALID', 'Invalid OAuth subject', 400);
      }
      const email = normalizeEmail(rawEmail);
      if (emailVerified !== true) {
        throw new AccountError('ACCOUNT_OAUTH_UNVERIFIED', 'Google account email must be verified', 400);
      }
      const existingLink = await backend.getOAuthLink(provider, sub);
      if (existingLink?.accountId) {
        const linked = await backend.get(existingLink.accountId);
        if (linked) {
          return { account: publicAccount(linked, now()), created: false };
        }
      }
      const prior = await backend.getByEmail(email);
      const account = prior || (await backend.upsertByEmail(email));
      await backend.setOAuthLink(provider, sub, {
        accountId: account.id,
        provider,
        subject: sub,
        email,
        linkedAt: new Date(now()).toISOString(),
      });
      return { account: publicAccount(account, now()), created: !prior };
    },
    async mintAccessCode({ tier = 'pro', durationDays = 365, expiresInDays = 90, note = '' } = {}) {
      const normalizedTier = normalizeBillingTier(tier) || 'pro';
      const parsedDuration = Number(durationDays);
      const safeDuration = Number.isFinite(parsedDuration) ? Math.min(3650, Math.max(1, Math.trunc(parsedDuration))) : 365;
      const parsedExpiry = Number(expiresInDays);
      const safeExpiryDays = Number.isFinite(parsedExpiry) ? Math.min(365, Math.max(1, Math.trunc(parsedExpiry))) : 90;
      const safeNote = String(note || '').trim().slice(0, 140);
      const code = generateAccessCode(normalizedTier);
      const codeHash = hashToken(code);
      const nowMs = now();
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + safeExpiryDays * 86_400_000).toISOString();
      await backend.createAccessCode(codeHash, {
        codePreview: `${code.slice(0, code.length - 4)}****`,
        tier: normalizedTier,
        durationDays: safeDuration,
        note: safeNote,
        createdAt,
        expiresAt,
        redeemedBy: null,
        redeemedAt: null,
      });
      return {
        code,
        tier: normalizedTier,
        durationDays: safeDuration,
        expiresAt,
        note: safeNote,
      };
    },
    async redeemAccessCode(accountId, rawCode) {
      if (!ACCOUNT_ID.test(accountId || '')) throw new AccountError('ACCOUNT_INVALID', 'Valid accountId is required', 400);
      const code = normalizeAccessCode(rawCode);
      const account = await backend.get(accountId);
      if (!account) throw new AccountError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      const nowMs = now();
      const codeHash = hashToken(code);
      const claimed = await backend.claimAccessCode(codeHash, accountId, new Date(nowMs).toISOString(), nowMs);
      if (!claimed.ok) {
        if (claimed.reason === 'already_redeemed') {
          throw new AccountError('ACCESS_CODE_ALREADY_REDEEMED', 'This access code has already been redeemed', 409);
        }
        if (claimed.reason === 'expired') {
          throw new AccountError('ACCESS_CODE_EXPIRED', 'This access code has expired', 410);
        }
        throw new AccountError('ACCESS_CODE_INVALID', 'Access code not found', 404);
      }
      const tier = normalizeBillingTier(claimed.record?.tier) || 'pro';
      const durationDays = Number(claimed.record?.durationDays) || 365;
      const periodEnd = new Date(nowMs + durationDays * 86_400_000).toISOString();
      const updated = await backend.update(accountId, {
        subscriptionStatus: 'active',
        billingTier: tier,
        subscriptionId: `beta_code_${codeHash.slice(0, 12)}`,
        currentPeriodEnd: periodEnd,
      });
      return {
        account: publicAccount(updated, nowMs),
        tier,
        durationDays,
      };
    },
    async grantEntitlementByEmail(rawEmail, { tier = 'pro', durationDays = 365 } = {}) {
      const email = normalizeEmail(rawEmail);
      const normalizedTier = normalizeBillingTier(tier) || 'pro';
      const parsedDuration = Number(durationDays);
      const safeDuration = Number.isFinite(parsedDuration) ? Math.min(3650, Math.max(1, Math.trunc(parsedDuration))) : 365;
      const nowMs = now();
      const account = await backend.upsertByEmail(email);
      const updated = await backend.update(account.id, {
        subscriptionStatus: 'active',
        billingTier: normalizedTier,
        subscriptionId: `beta_grant_${crypto.randomBytes(6).toString('hex')}`,
        currentPeriodEnd: new Date(nowMs + safeDuration * 86_400_000).toISOString(),
      });
      return publicAccount(updated, nowMs);
    },
    async get(id) {
      if (!ACCOUNT_ID.test(id || '')) return null;
      const account = await backend.get(id);
      if (!account) return null;
      const pwRecord = await backend.getPasswordHash(account.id);
      return publicAccount(account, now(), pwRecord);
    },
    async linkCustomer(id, customerId) {
      if (!ACCOUNT_ID.test(id || '') || !/^cus_[A-Za-z0-9]+$/.test(customerId || '')) throw new AccountError('ACCOUNT_INVALID', 'Invalid account or customer');
      return publicAccount(await backend.update(id, { stripeCustomerId: customerId }), now());
    },
    // Apply a Stripe subscription state. The account is found by customer id,
    // or by the checkout's client_reference_id the first time.
    async applySubscription({ accountId, customerId, subscriptionId, status, currentPeriodEnd, billingTier }) {
      if (!/^cus_[A-Za-z0-9]+$/.test(customerId || '')) throw new AccountError('ACCOUNT_INVALID', 'customerId is required');
      let account = await backend.getByCustomer(customerId);
      if (!account && ACCOUNT_ID.test(accountId || '')) account = await backend.get(accountId);
      if (!account) throw new AccountError('ACCOUNT_NOT_FOUND', 'No account for this customer', 404);
      const periodEnd = Number.isFinite(currentPeriodEnd) ? new Date(currentPeriodEnd * 1000).toISOString() : null;
      const subscriptionStatus = typeof status === 'string' ? status.slice(0, 40) : null;
      const normalizedTier = normalizeBillingTier(billingTier);
      const updates = {
        stripeCustomerId: customerId,
        ...(subscriptionId ? { subscriptionId } : {}),
        subscriptionStatus,
        currentPeriodEnd: periodEnd,
      };
      if (normalizedTier) {
        updates.billingTier = normalizedTier;
      } else if (billingTier === null && !ENTITLED_STATUSES.has(subscriptionStatus)) {
        updates.billingTier = null;
      }
      return publicAccount(await backend.update(account.id, updates), now());
    },
    async hasWebhookEvent(eventId) {
      return backend.hasWebhookEvent ? backend.hasWebhookEvent(eventId) : false;
    },
    async releaseWebhookEvent(eventId) {
      return backend.releaseWebhookEvent ? backend.releaseWebhookEvent(eventId) : { released: false };
    },
    async recordWebhookEvent(eventId, eventType) {
      return backend.recordWebhookEvent ? backend.recordWebhookEvent(eventId, eventType) : { duplicate: false };
    },
  };
}

function accountServiceFor(database, options = {}) {
  const backend = database?.isPg && database.pool ? createPgBackend(database.pool) : createFileBackend(options.filePath);
  return createAccountService({ backend, now: options.now });
}

module.exports = {
  ACCOUNT_ID,
  AccountError,
  accountServiceFor,
  createAccountService,
  createFileBackend,
  createPgBackend,
  generateAccessCode,
  hashPassword,
  isEntitled,
  normalizeAccessCode,
  normalizeEmail,
  tierQuotas,
  verifyPassword,
};
