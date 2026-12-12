'use strict';

// Account API for the Next app only: every call needs the operator token, and
// a member-scoped request (x-pp-account) is refused here.

const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/client');
const { presentedRunToken, tokensMatch } = require('./scrapers');
const { AccountError, accountServiceFor, normalizeEmail } = require('../accounts/store');

const FORM_KINDS = new Set(['contact', 'newsletter']);
let formTablesEnsuredPool = null;

async function ensureFormSubmissionTables(pool) {
  if (!pool || typeof pool.query !== 'function') return;
  if (formTablesEnsuredPool === pool) return;
  const ddl = fs.readFileSync(path.resolve(__dirname, '../db/migrations/041_form_submissions_and_newsletter.sql'), 'utf8');
  await pool.query(ddl);
  formTablesEnsuredPool = pool;
}

function sanitizeFormField(value, max) {
  return String(value ?? '').replace(/\r/g, '').trim().slice(0, max);
}

function createAccountsHandler(dependencies = {}) {
  const env = dependencies.env || process.env;
  const database = dependencies.database || db;
  const service = () => dependencies.service || accountServiceFor(database);

  return async function handleAccounts(req, res, urlInput) {
    const url = urlInput instanceof URL ? urlInput : new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    const { resolveOperatorToken } = require('../security/operator-token');
    const token = resolveOperatorToken(env);
    if (!token) return res.status(503).json({ error: 'Accounts need SCRAPER_ADMIN_TOKEN on the API server.' });
    if (!tokensMatch(presentedRunToken(req), token) || req.headers['x-pp-account']) {
      return res.status(401).json({ error: 'Operator credential required' });
    }
    const body = req.body || {};
    try {
      const accounts = service();
      if (req.method === 'POST' && url.pathname === '/api/accounts/login-token') {
        return res.status(201).json(await accounts.issueLoginToken(body.email));
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/consume') {
        return res.json({ account: await accounts.consumeLoginToken(body.token) });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/password-register') {
        return res.status(201).json({ account: await accounts.registerWithPassword(body.email, body.password) });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/password-login') {
        return res.json({ account: await accounts.authenticateWithPassword(body.email, body.password) });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/password-set') {
        return res.json({
          account: await accounts.setPassword(body.accountId, body.password, {
            currentPassword: body.currentPassword,
            recentReauth: Boolean(body.recentReauth),
            requireCurrentPassword: body.requireCurrentPassword === true,
          }),
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/oauth-login') {
        return res.json(await accounts.authenticateWithOAuth({
          provider: body.provider,
          subject: body.subject,
          email: body.email,
          emailVerified: body.emailVerified,
        }));
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/access-codes/mint') {
        return res.status(201).json(await accounts.mintAccessCode(body));
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/access-codes/redeem') {
        return res.json(await accounts.redeemAccessCode(body.accountId, body.code));
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/grant') {
        return res.json({ account: await accounts.grantEntitlementByEmail(body.email, body) });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/form-submission') {
        const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
        if (!FORM_KINDS.has(kind)) {
          return res.status(400).json({ error: 'Valid submission kind (contact or newsletter) is required' });
        }
        if (!database?.isPg || !database?.pool) {
          return res.status(503).json({ error: 'Form submission store unavailable' });
        }
        const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
        const email = normalizeEmail(fields.email);
        const name = fields.name != null ? sanitizeFormField(fields.name, 200) : null;
        const company = fields.company != null ? sanitizeFormField(fields.company, 200) : null;
        const message = fields.message != null ? sanitizeFormField(fields.message, 5000) : null;
        const receivedAt = typeof body.receivedAt === 'string' && Number.isFinite(Date.parse(body.receivedAt))
          ? new Date(body.receivedAt).toISOString()
          : new Date().toISOString();
        await ensureFormSubmissionTables(database.pool);
        await database.pool.query(
          `INSERT INTO form_submissions (kind, name, email, company, message, payload, received_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)`,
          [kind, name, email, company, message, JSON.stringify({ kind, receivedAt, ...fields, email }), receivedAt],
        );
        if (kind === 'newsletter') {
          await database.pool.query(
            `INSERT INTO newsletter_subscribers (email, subscribed_at, updated_at)
             VALUES ($1, $2::timestamptz, $2::timestamptz)
             ON CONFLICT (email) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
            [email, receivedAt],
          );
        }
        return res.status(201).json({ ok: true, storedPg: true, receivedAt });
      }
      if (req.method === 'GET' && url.pathname === '/api/accounts/form-submissions') {
        if (!database?.isPg || !database?.pool) {
          return res.status(503).json({ error: 'Form submission store unavailable' });
        }
        const kindParam = String(url.searchParams.get('kind') || '').trim().toLowerCase();
        const limitRaw = Number(url.searchParams.get('limit') || 50);
        const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.trunc(limitRaw))) : 50;
        await ensureFormSubmissionTables(database.pool);
        const result = FORM_KINDS.has(kindParam)
          ? await database.pool.query(
              `SELECT id, kind, name, email, company, message, received_at AS "receivedAt"
                 FROM form_submissions
                WHERE kind = $1
                ORDER BY received_at DESC
                LIMIT $2`,
              [kindParam, limit],
            )
          : await database.pool.query(
              `SELECT id, kind, name, email, company, message, received_at AS "receivedAt"
                 FROM form_submissions
                ORDER BY received_at DESC
                LIMIT $1`,
              [limit],
            );
        return res.json({ ok: true, count: result.rows.length, items: result.rows });
      }
      if (req.method === 'DELETE' && url.pathname === '/api/accounts/newsletter') {
        if (!database?.isPg || !database?.pool) {
          return res.status(503).json({ error: 'Newsletter store unavailable' });
        }
        const email = normalizeEmail(body.email);
        await ensureFormSubmissionTables(database.pool);
        const del = await database.pool.query('DELETE FROM newsletter_subscribers WHERE email = $1', [email]);
        return res.json({ ok: true, removed: del.rowCount || 0 });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/subscription') {
        const billingTier = body.billingTier !== undefined ? body.billingTier : body.tier;
        return res.json({
          account: await accounts.applySubscription({
            ...body,
            ...(billingTier !== undefined ? { billingTier } : {}),
          }),
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/accounts/webhook-event') {
        return res.json(await accounts.recordWebhookEvent(body.id, body.type));
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/accounts/webhook-event/')) {
        let eventId;
        try { eventId = decodeURIComponent(url.pathname.slice('/api/accounts/webhook-event/'.length)); } catch (_) { return res.status(400).json({ error: 'Invalid webhook event ID' }); }
        return res.json(await accounts.releaseWebhookEvent(eventId));
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/accounts/webhook-event/')) {
        let eventId;
        try { eventId = decodeURIComponent(url.pathname.slice('/api/accounts/webhook-event/'.length)); } catch (_) { return res.status(400).json({ error: 'Invalid webhook event ID' }); }
        return res.json({ recorded: await accounts.hasWebhookEvent(eventId) });
      }
      const match = url.pathname.match(/^\/api\/accounts\/(acct_[a-f0-9]{24})(\/customer)?$/);
      if (match && req.method === 'GET' && !match[2]) {
        const account = await accounts.get(match[1]);
        return account ? res.json({ account }) : res.status(404).json({ error: 'Account not found' });
      }
      if (match && req.method === 'POST' && match[2]) {
        const account = await accounts.linkCustomer(match[1], body.customerId);
        return account ? res.json({ account }) : res.status(404).json({ error: 'Account not found' });
      }
      return res.status(404).json({ error: 'Account endpoint not found' });
    } catch (error) {
      if (error instanceof AccountError) return res.status(error.status).json({ error: error.message, code: error.code });
      console.error('[Accounts] request failed:', error.message);
      return res.status(503).json({ error: 'Account store unavailable' });
    }
  };
}

const handleAccounts = createAccountsHandler();
handleAccounts.createAccountsHandler = createAccountsHandler;
module.exports = handleAccounts;
