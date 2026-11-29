'use strict';

// Zero-dependency Google OAuth 2.0 + PKCE helpers for 1-click member sign-in
// and automatic account creation.

const crypto = require('node:crypto');

const GOOGLE_OAUTH_COOKIE = 'pp_google_oauth';
const GOOGLE_OAUTH_TTL_SECONDS = 600;
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';

function googleOAuthConfig(env = process.env) {
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
  };
}

function sanitizeReturnTo(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || !trimmed.startsWith('/') || trimmed.startsWith('//') || /[\r\n]/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function sanitizeTier(raw) {
  return raw === 'pro' || raw === 'desk' ? raw : '';
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  return { codeVerifier, codeChallenge, state };
}

function deriveSigningKey(secret) {
  const raw = String(secret || '').trim();
  if (!raw) return null;
  return crypto.createHash('sha256').update('perfectproperty/google-oauth/v1\0').update(raw).digest();
}

function signOAuthState(payload, secret, nowMs = Date.now()) {
  const key = deriveSigningKey(secret);
  if (!key) return null;
  const envelope = {
    state: String(payload?.state || ''),
    verifier: String(payload?.verifier || ''),
    returnTo: sanitizeReturnTo(payload?.returnTo),
    tier: sanitizeTier(payload?.tier),
    exp: Math.floor(nowMs / 1000) + GOOGLE_OAUTH_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyOAuthState(cookieValue, secret, nowMs = Date.now()) {
  const key = deriveSigningKey(secret);
  if (!key || typeof cookieValue !== 'string') return null;
  const parts = cookieValue.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expectedSig = crypto.createHmac('sha256', key).update(parts[0]).digest('base64url');
  const a = crypto.createHash('sha256').update(parts[1]).digest();
  const b = crypto.createHash('sha256').update(expectedSig).digest();
  if (!crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.state || !parsed.verifier || !Number.isFinite(Number(parsed.exp))) return null;
    if (Number(parsed.exp) * 1000 <= nowMs) return null;
    return {
      state: String(parsed.state),
      verifier: String(parsed.verifier),
      returnTo: sanitizeReturnTo(parsed.returnTo),
      tier: sanitizeTier(parsed.tier),
    };
  } catch {
    return null;
  }
}

function timingSafeStateMatch(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  const a = crypto.createHash('sha256').update(left).digest();
  const b = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(a, b);
}

function buildGoogleAuthUrl({ clientId, redirectUri, state, codeChallenge }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

async function exchangeGoogleCode({ code, codeVerifier, clientId, clientSecret, redirectUri, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(8_000)
    : undefined;

  const tokenRes = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      code: String(code || ''),
      client_id: String(clientId || ''),
      client_secret: String(clientSecret || ''),
      redirect_uri: String(redirectUri || ''),
      code_verifier: String(codeVerifier || ''),
      grant_type: 'authorization_code',
    }).toString(),
    ...(signal ? { signal } : {}),
  });
  const tokenBody = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenBody?.access_token) {
    throw new Error(tokenBody?.error_description || tokenBody?.error || 'google_token_exchange_failed');
  }

  const infoSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(8_000)
    : undefined;
  const infoRes = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
    headers: {
      Authorization: `Bearer ${tokenBody.access_token}`,
      Accept: 'application/json',
    },
    ...(infoSignal ? { signal: infoSignal } : {}),
  });
  const info = await infoRes.json().catch(() => ({}));
  if (!infoRes.ok || !info?.sub || !info?.email || info?.email_verified !== true) {
    throw new Error('google_userinfo_unverified');
  }

  return {
    subject: String(info.sub),
    email: String(info.email).trim().toLowerCase(),
    emailVerified: true,
  };
}

module.exports = {
  GOOGLE_OAUTH_COOKIE,
  GOOGLE_OAUTH_TTL_SECONDS,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  generatePkcePair,
  googleOAuthConfig,
  sanitizeReturnTo,
  sanitizeTier,
  signOAuthState,
  timingSafeStateMatch,
  verifyOAuthState,
};
