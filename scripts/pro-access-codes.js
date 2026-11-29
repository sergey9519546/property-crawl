#!/usr/bin/env node
'use strict';

// Operator CLI to mint single-use Founding Beta Pro/Desk access codes or grant
// direct entitlements by email against the live API without Stripe/Resend.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_API = 'https://property-crawl-api.vercel.app';

function loadEnvLocalToken() {
  const envPath = path.join(ROOT, '.env.local');
  if (!fs.existsSync(envPath)) return '';
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:SCRAPER_ADMIN_TOKEN|PROPERTY_OPERATOR_SECRET)\s*=\s*(.+)$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

function parseArgs(argv) {
  const opts = { action: '', email: '', kind: '', limit: 25, tier: 'pro', days: 365, expiresDays: 90, note: '', api: process.env.PROPERTY_API_URL || DEFAULT_API };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mint') opts.action = 'mint';
    else if (arg === '--grant') { opts.action = 'grant'; opts.email = argv[++i] || ''; }
    else if (arg === '--submissions') opts.action = 'submissions';
    else if (arg === '--kind') opts.kind = argv[++i] || '';
    else if (arg === '--limit') opts.limit = Number(argv[++i] || 25);
    else if (arg === '--tier') opts.tier = argv[++i] || 'pro';
    else if (arg === '--days') opts.days = Number(argv[++i] || 365);
    else if (arg === '--expires-days') opts.expiresDays = Number(argv[++i] || 90);
    else if (arg === '--note') opts.note = argv[++i] || '';
    else if (arg === '--api') opts.api = argv[++i] || DEFAULT_API;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.action) {
    console.error('Usage: node scripts/pro-access-codes.js --mint [--tier pro|desk] [--days 365] [--note "..."] | --grant <email> [--tier pro|desk] [--days 365] | --submissions [--kind contact|newsletter] [--limit 25]');
    process.exitCode = 1;
    return;
  }

  const token = String(process.env.SCRAPER_ADMIN_TOKEN || process.env.PROPERTY_OPERATOR_SECRET || loadEnvLocalToken()).trim();
  if (!token) {
    console.error('SCRAPER_ADMIN_TOKEN or PROPERTY_OPERATOR_SECRET is required (env or .env.local).');
    process.exitCode = 1;
    return;
  }

  const base = opts.api.replace(/\/+$/, '');
  const isSubmissions = opts.action === 'submissions';
  const query = new URLSearchParams();
  if (opts.kind) query.set('kind', opts.kind);
  if (opts.limit) query.set('limit', String(opts.limit));
  const endpoint = isSubmissions
    ? `/api/accounts/form-submissions${query.toString() ? `?${query.toString()}` : ''}`
    : opts.action === 'mint'
      ? '/api/accounts/access-codes/mint'
      : '/api/accounts/grant';
  const payload = opts.action === 'mint'
    ? { tier: opts.tier, durationDays: opts.days, expiresInDays: opts.expiresDays, note: opts.note }
    : { email: opts.email, tier: opts.tier, durationDays: opts.days };

  const res = await fetch(`${base}${endpoint}`, {
    method: isSubmissions ? 'GET' : 'POST',
    headers: {
      ...(isSubmissions ? {} : { 'Content-Type': 'application/json' }),
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(isSubmissions ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(15_000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(JSON.stringify({ ok: false, status: res.status, error: data.error || 'Request failed' }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ ok: true, ...data }, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exitCode = 1;
});
