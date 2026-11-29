import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createAccountService,
  createFileBackend,
} = require('../server/accounts/store');
const { createAccountsHandler } = require('../server/routes/accounts');
const {
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  generatePkcePair,
  googleOAuthConfig,
  signOAuthState,
  timingSafeStateMatch,
  verifyOAuthState,
} = require('../server/accounts/google-oauth');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('Google OAuth auto-creates account, links immutable subject, and rejects unverified emails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-google-oauth-'));
  try {
    const filePath = path.join(dir, 'accounts.json');
    const backend = createFileBackend(filePath);
    const service = createAccountService({ backend, now: () => Date.now() });

    // Unverified Google email is rejected
    await assert.rejects(
      () => service.authenticateWithOAuth({
        provider: 'google',
        subject: 'google-sub-1',
        email: 'unverified@example.com',
        emailVerified: false,
      }),
      (err) => err.code === 'ACCOUNT_OAUTH_UNVERIFIED' && err.status === 400,
    );

    // First Google sign-in auto-creates account
    const first = await service.authenticateWithOAuth({
      provider: 'google',
      subject: 'google-sub-100',
      email: 'Investor@Example.com',
      emailVerified: true,
    });
    assert.equal(first.created, true);
    assert.equal(first.account.email, 'investor@example.com');

    // Subsequent sign-in with same immutable sub returns same account (even if email changed)
    const second = await service.authenticateWithOAuth({
      provider: 'google',
      subject: 'google-sub-100',
      email: 'new-email@example.com',
      emailVerified: true,
    });
    assert.equal(second.created, false);
    assert.equal(second.account.id, first.account.id);

    // HTTP route /api/accounts/oauth-login enforces operator token and links existing account
    const handler = createAccountsHandler({
      service,
      env: { SCRAPER_ADMIN_TOKEN: 'op-secret-token-123456' },
    });
    const unauth = mockRes();
    await handler(
      { method: 'POST', headers: {}, body: { provider: 'google', subject: 'sub-2', email: 'a@b.com', emailVerified: true } },
      unauth,
      new URL('http://localhost/api/accounts/oauth-login'),
    );
    assert.equal(unauth.statusCode, 401);

    const okRes = mockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer op-secret-token-123456' },
        body: { provider: 'google', subject: 'google-sub-200', email: 'investor@example.com', emailVerified: true },
      },
      okRes,
      new URL('http://localhost/api/accounts/oauth-login'),
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.account.id, first.account.id);
    assert.equal(okRes.body.created, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Google OAuth PKCE state signing, auth URL builder, and token/userinfo exchange', async () => {
  assert.equal(googleOAuthConfig({}).configured, false);
  assert.equal(googleOAuthConfig({ GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' }).configured, true);

  const { codeVerifier, codeChallenge, state } = generatePkcePair();
  assert.ok(codeVerifier.length >= 40);
  assert.ok(codeChallenge.length >= 40);
  assert.ok(state.length >= 24);

  const signed = signOAuthState(
    { state, verifier: codeVerifier, returnTo: '/hunts', tier: 'pro' },
    'test-signing-secret',
    1_760_000_000_000,
  );
  const verified = verifyOAuthState(signed, 'test-signing-secret', 1_760_000_005_000);
  assert.equal(verified.state, state);
  assert.equal(verified.verifier, codeVerifier);
  assert.equal(verified.returnTo, '/hunts');
  assert.equal(verified.tier, 'pro');
  assert.equal(timingSafeStateMatch(state, verified.state), true);

  // Tampered or expired cookie fails verification
  assert.equal(verifyOAuthState(`${signed}x`, 'test-signing-secret', 1_760_000_005_000), null);
  assert.equal(verifyOAuthState(signed, 'test-signing-secret', 1_760_001_000_000), null);

  const authUrl = buildGoogleAuthUrl({
    clientId: 'my-client-id',
    redirectUri: 'https://perfectproperty.bid/api/account/google/callback',
    state,
    codeChallenge,
  });
  const parsedAuth = new URL(authUrl);
  assert.equal(parsedAuth.origin, 'https://accounts.google.com');
  assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsedAuth.searchParams.get('scope'), 'openid email profile');

  const profile = await exchangeGoogleCode({
    code: 'auth-code-123',
    codeVerifier,
    clientId: 'my-client-id',
    clientSecret: 'my-client-secret',
    redirectUri: 'https://perfectproperty.bid/api/account/google/callback',
    fetchImpl: async (url) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return { ok: true, json: async () => ({ access_token: 'ya29.test' }) };
      }
      return {
        ok: true,
        json: async () => ({ sub: '10987654321', email: 'Buyer@Gmail.com', email_verified: true }),
      };
    },
  });
  assert.deepEqual(profile, {
    subject: '10987654321',
    email: 'buyer@gmail.com',
    emailVerified: true,
  });
});
