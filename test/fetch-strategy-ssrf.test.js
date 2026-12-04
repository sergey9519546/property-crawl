'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scraplingHttpGet, waterfallFetch } = require('../server/scrapers/fetch-strategy');

test('scraplingHttpGet rejects private, loopback, metadata, and credential URLs', async () => {
  for (const url of [
    'http://example.com/x',
    'https://127.0.0.1/admin',
    'https://localhost/x',
    'https://10.0.0.5/x',
    'https://192.168.1.1/x',
    'https://172.16.0.1/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://user:pass@example.com/x',
    'https://[::1]/x',
  ]) {
    const result = await scraplingHttpGet(url);
    assert.equal(result.ok, false, url);
    assert.equal(result.error, 'SCRAPLING_INVALID_URL', url);
    assert.equal(result.tier, 'scrapling-http');
  }
});

test('waterfallFetch treats empty native body as failure and keeps Scrapling SSRF fail-closed', async () => {
  const result = await waterfallFetch({
    url: 'https://169.254.169.254/latest/meta-data/',
    sourceKey: 'gsa',
    nativeFetch: async () => null,
    env: { SCRAPLING_SOURCES: 'gsa', SCRAPLING_PYTHON: process.execPath },
  });
  assert.equal(result.ok, false);
  assert.equal(result.tier, 'fail-closed');
  assert.ok(result.attempts.some((a) => a.tier === 'native' && a.error === 'empty_body'));
  const scraplingAttempt = result.attempts.find((a) => a.tier === 'scrapling-http');
  if (scraplingAttempt) {
    assert.equal(scraplingAttempt.ok, false);
  }
});

test('waterfallFetch still succeeds when native returns non-empty HTML', async () => {
  const result = await waterfallFetch({
    url: 'https://example.com/listing',
    sourceKey: 'gsa',
    nativeFetch: async () => '<html>ok</html>',
  });
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'native');
  assert.match(result.html, /ok/);
});

test('native fetch tier refuses private, loopback, metadata, and credential URLs before any request', async () => {
  const { fetchTextWithPolicy, assertFetchableUrl } = require('../server/scrapers/http');
  for (const [url, reason] of [
    ['http://169.254.169.254/latest/meta-data/', 'SSRF_BLOCKED_HOST'],
    ['https://127.0.0.1/admin', 'SSRF_BLOCKED_HOST'],
    ['https://10.0.0.5/x', 'SSRF_BLOCKED_HOST'],
    ['https://user:pass@example.com/x', 'SSRF_CREDENTIALS_IN_URL'],
    ['file:///etc/passwd', 'SSRF_UNSUPPORTED_PROTOCOL'],
  ]) {
    assert.equal(assertFetchableUrl(url).reason, reason, url);
  }
  let fetchCalls = 0;
  await assert.rejects(
    fetchTextWithPolicy('http://169.254.169.254/latest/meta-data/', {
      fetchImpl: async () => { fetchCalls++; return { text: async () => 'secret' }; },
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_BLOCKED_HOST'
  );
  assert.equal(fetchCalls, 0, 'a blocked host must be refused before the transport is used');
});

test('native fetch tier re-validates the final URL after redirects and never reads a private body', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  let bodyReads = 0;
  await assert.rejects(
    fetchTextWithPolicy('https://publisher.example/start', {
      fetchImpl: async () => ({
      url: 'http://169.254.169.254/latest/meta-data/',
      status: 200,
      headers: { get: () => null },
      text: async () => { bodyReads++; return 'secret'; },
      }),
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_BLOCKED_HOST'
  );
  assert.equal(bodyReads, 0, 'a redirect onto a private host must not leak the internal response body');
});

test('native fetch tier still succeeds for a public publisher URL', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  const body = await fetchTextWithPolicy('https://salesweb.civilview.com/Sales/SaleDetails', {
    fetchImpl: async () => ({ url: 'https://salesweb.civilview.com/Sales/SaleDetails', status: 200, headers: { get: () => null }, text: async () => '<html>public</html>' }),
    autoThrottle: false,
  });
  assert.match(body, /public/);
});

test('native fetch tier refuses a public hostname whose DNS resolves to a private address (DNS rebinding)', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  let fetchCalls = 0;
  await assert.rejects(
    fetchTextWithPolicy('https://attacker.example/auction', {
      fetchImpl: async () => { fetchCalls++; return { url: 'https://attacker.example/auction', status: 200, headers: { get: () => null }, text: async () => 'secret' }; },
      // Public hostname, but DNS rebinding resolves it to loopback.
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_BLOCKED_HOST'
  );
  assert.equal(fetchCalls, 0, 'a hostname resolving to a private IP must be refused before connecting');
});

test('native fetch tier refuses to follow a redirect onto a private host', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  const fetched = [];
  await assert.rejects(
    fetchTextWithPolicy('https://publisher.example/start', {
      fetchImpl: async (u) => {
        fetched.push(u);
        return {
          url: u,
          status: 302,
          headers: { get: (h) => (h === 'location' ? 'http://169.254.169.254/latest/meta-data/' : null) },
          text: async () => 'redirect',
          body: { cancel: async () => {} },
        };
      },
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_BLOCKED_HOST'
  );
  assert.deepEqual(fetched, ['https://publisher.example/start'], 'the private redirect target must never be fetched');
});

test('native fetch tier fails closed when DNS resolution fails', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  let fetchCalls = 0;
  await assert.rejects(
    fetchTextWithPolicy('https://unresolvable.example/auction', {
      fetchImpl: async () => { fetchCalls++; return { url: 'https://unresolvable.example/auction', status: 200, headers: { get: () => null }, text: async () => 'x' }; },
      lookup: async () => { throw new Error('ENOTFOUND'); },
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_DNS_FAILED'
  );
  assert.equal(fetchCalls, 0, 'an unresolvable host must fail closed before connecting');
});

test('native fetch tier pins resolved IP on real socket so DNS-rebinding TOCTOU cannot hit 127.0.0.1', async () => {
  const http = require('node:http');
  const { fetchTextWithPolicy } = require('../server/scrapers/http');

  let localServerHits = 0;
  const server = http.createServer((req, res) => {
    localServerHits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('INTERNAL_SECRET');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    let lookupCalls = 0;
    const lookup = async () => {
      lookupCalls++;
      if (lookupCalls === 1) return [{ address: '93.184.216.34', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const controller = new AbortController();
    // Abort quickly in case TCP connect to TEST-NET-2 (198.51.100.1) hangs rather than failing fast
    const abortTimer = setTimeout(() => controller.abort(), 350);
    try {
      await assert.rejects(
        fetchTextWithPolicy(`http://rebind.example:${port}/secret`, {
          lookup,
          signal: controller.signal,
          timeoutMs: 350,
          autoThrottle: false,
        }),
        (err) => err && err.code !== 'SSRF_BLOCKED_HOST'
      );
    } finally {
      clearTimeout(abortTimer);
    }
    assert.equal(lookupCalls, 1, 'DNS lookup must be called at most once per hop (pinned on socket)');
    assert.equal(localServerHits, 0, 'local 127.0.0.1 server must NEVER receive a connection via DNS rebinding');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pinnedNativeFetch decompresses gzip responses cleanly', async () => {
  const http = require('node:http');
  const zlib = require('node:zlib');
  const { pinnedNativeFetch } = require('../server/scrapers/http');

  const payload = '<html><body>Gzipped Public Auction</body></html>';
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-encoding': 'gzip',
    });
    res.end(zlib.gzipSync(Buffer.from(payload, 'utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await pinnedNativeFetch(
      `http://public.example:${port}/auction`,
      [{ address: '127.0.0.1', family: 4 }],
      { method: 'GET', headers: { 'x-test': '1' } }
    );
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    const text = await res.text();
    assert.equal(text, payload);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pinnedNativeFetch body.cancel() and already-aborted text() do not throw ReferenceError on signal', async () => {
  const http = require('node:http');
  const { pinnedNativeFetch } = require('../server/scrapers/http');

  const server = http.createServer((req, res) => {
    res.writeHead(302, { location: '/next', 'content-type': 'text/plain' });
    res.end('redirecting');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const ctrl1 = new AbortController();
    const res1 = await pinnedNativeFetch(
      `http://public.example:${port}/start`,
      [{ address: '127.0.0.1', family: 4 }],
      { method: 'GET', signal: ctrl1.signal }
    );
    assert.equal(res1.status, 302);
    await res1.body.cancel('redirect');

    const ctrl2 = new AbortController();
    const res2 = await pinnedNativeFetch(
      `http://public.example:${port}/start`,
      [{ address: '127.0.0.1', family: 4 }],
      { method: 'GET', signal: ctrl2.signal }
    );
    ctrl2.abort();
    await assert.rejects(res2.text(), { name: 'AbortError' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('native fetch tier rejects malformed redirect Location with SSRF_INVALID_URL', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  await assert.rejects(
    fetchTextWithPolicy('https://publisher.example/start', {
      fetchImpl: async (u) => ({
        url: u,
        status: 302,
        headers: new Headers({ location: 'http://[::1' }),
        text: async () => 'redirect',
        body: { cancel: async () => {} },
      }),
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      autoThrottle: false,
    }),
    (error) => error.code === 'SSRF_INVALID_URL'
  );
});

test('native fetch tier strips Authorization, Cookie, and Proxy-Authorization on cross-origin redirects', async () => {
  const { fetchTextWithPolicy } = require('../server/scrapers/http');
  const seenHeaders = [];
  const body = await fetchTextWithPolicy('https://origin-a.example/start', {
    headers: {
      Authorization: 'Bearer secret-token',
      Cookie: 'session=abc',
      'Proxy-Authorization': 'Basic xyz',
      'X-Custom-Header': 'keep-me',
    },
    fetchImpl: async (u, init) => {
      seenHeaders.push({ url: u, headers: new Headers(init.headers) });
      if (u === 'https://origin-a.example/start') {
        return {
          url: u,
          status: 302,
          headers: new Headers({ location: 'https://origin-b.example/dest' }),
          text: async () => '',
          body: { cancel: async () => {} },
        };
      }
      return {
        url: u,
        status: 200,
        headers: new Headers(),
        text: async () => 'ok',
        body: { cancel: async () => {} },
      };
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    autoThrottle: false,
  });
  assert.equal(body, 'ok');
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0].headers.get('authorization'), 'Bearer secret-token');
  assert.equal(seenHeaders[0].headers.get('cookie'), 'session=abc');
  assert.equal(seenHeaders[0].headers.get('proxy-authorization'), 'Basic xyz');
  assert.equal(seenHeaders[1].headers.get('authorization'), null);
  assert.equal(seenHeaders[1].headers.get('cookie'), null);
  assert.equal(seenHeaders[1].headers.get('proxy-authorization'), null);
  assert.equal(seenHeaders[1].headers.get('x-custom-header'), 'keep-me');
});
