import {
  OperationsAgent,
  EmailNoticeAgent,
  notifyOperatorFailure,
  timingSafeTokenMatch,
} from './agents.js';
import { handleMcpRequest } from './mcp.js';
import {
  validateBrowserRenderUrl,
  renderPublicPage,
  MAX_SINGLE_RENDER_MS,
} from './browser-render.js';
import { summarizeNoticeWithWorkersAi } from './workers-ai.js';
import { runEdgeCollection } from './edge-collectors.js';

export { OperationsAgent, EmailNoticeAgent };

const CACHEABLE_PATHS = new Set([
  '/api/listings',
  '/api/coverage',
  '/api/sources',
  '/api/auction-calendar',
  '/api/neighborhoods',
  '/api/property-image/providers',
  '/api/listings/map',
  '/api/parcel-boundary',
  '/api/federal-hazards',
  '/api/enrich',
  '/api/property-intelligence',
  '/api/property-signals',
  '/api/health',
]);
const LONG_TTL_CACHE_PATHS = new Set([
  '/api/parcel-boundary',
  '/api/federal-hazards',
]);
const AGGRESSIVE_CRAWLER_RE =
  /(?:Bytespider|CCBot|MJ12bot|DotBot|PetalBot|SemrushBot|AhrefsBot|BLEXBot|DataForSeoBot|Scrapy|MegaIndex)/i;
const HIGH_CARDINALITY_KV_PATHS = new Set([
  '/api/listings/map',
  '/api/parcel-boundary',
  '/api/federal-hazards',
]);

function buildKvCacheKey(url) {
  if (!url || url.search.length > 256) return null;
  if (HIGH_CARDINALITY_KV_PATHS.has(url.pathname) && url.search.length > 0) {
    return null;
  }
  const params = Array.from(url.searchParams.entries()).sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
  );
  const canonical = new URLSearchParams(params).toString();
  return `edge_api:${url.pathname}${canonical ? `?${canonical}` : ''}`;
}

function getEdgeCacheControl(pathname, isPublicAerialImage) {
  if (pathname === '/api/health') {
    return 'public, max-age=60, s-maxage=900, stale-while-revalidate=3600';
  }
  if (isPublicAerialImage || LONG_TTL_CACHE_PATHS.has(pathname)) {
    return 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400';
  }
  return 'public, max-age=300, s-maxage=3600, stale-while-revalidate=43200';
}
const NO_STORE_PREFIXES = [
  '/api/property-image',
  '/api/workspace',
  '/api/document-review',
  '/api/scrapers',
  '/api/hunts',
  '/api/watchlist',
  '/api/alerts',
  '/api/saved-searches',
  '/api/account',
];
const STANDARD_UPSTREAM_TIMEOUT_MS = 30_000;
const HEAVY_UPSTREAM_TIMEOUT_MS = 60_000;

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  return Response.json(payload, { status, headers });
}

function sanitizeKey(raw) {
  try {
    const decoded = decodeURIComponent(raw).replace(/^\/+/, '');
    if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function buildUpstreamHeaders(request, env) {
  const headers = new Headers(request.headers);
  const existingXff = (headers.get('x-forwarded-for') || '').trim();
  const cfIp = (headers.get('cf-connecting-ip') || '').trim();
  const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
  const incomingEdgeSecret = (headers.get('x-edge-secret') || '').trim();
  const trustedEdgeCaller = Boolean(edgeSecret && incomingEdgeSecret && await timingSafeTokenMatch(incomingEdgeSecret, edgeSecret));
  const trustedClientIp = trustedEdgeCaller ? (headers.get('x-pp-client-ip') || '').trim() : '';

  if (!existingXff && cfIp) headers.set('x-forwarded-for', cfIp);
  if (trustedClientIp) {
    headers.set('x-pp-client-ip', trustedClientIp);
  } else if (cfIp) {
    headers.set('x-pp-client-ip', cfIp);
  } else {
    headers.delete('x-pp-client-ip');
    const firstXff = existingXff.split(',').map((ip) => ip.trim()).find(Boolean);
    if (firstXff) headers.set('x-pp-client-ip', firstXff);
  }
  if (edgeSecret) headers.set('x-edge-secret', edgeSecret);
  headers.delete('host');
  return headers;
}

function getUpstreamTimeoutMs(pathname, method) {
  const isHeavy =
    (method === 'POST' && (pathname.startsWith('/api/scrapers') || pathname.startsWith('/api/sources/'))) ||
    pathname.startsWith('/api/neighborhoods') ||
    pathname.startsWith('/api/auction-calendar') ||
    pathname.startsWith('/api/source-network') ||
    pathname.startsWith('/api/export');
  return isHeavy ? HEAVY_UPSTREAM_TIMEOUT_MS : STANDARD_UPSTREAM_TIMEOUT_MS;
}

function safeWaitUntil(ctx, promise, event, path) {
  ctx.waitUntil(
    Promise.resolve(promise).catch((err) => {
      console.error(JSON.stringify({
        event,
        path,
        error: err instanceof Error ? err.message : String(err),
      }));
    })
  );
}

function buildProxyResponse(upstreamRes, method, headers, ctx, path) {
  const isNullBodyStatus = upstreamRes.status === 204 || upstreamRes.status === 205 || upstreamRes.status === 304;
  const dropBody = method === 'HEAD' || isNullBodyStatus;
  if (dropBody && upstreamRes.body) {
    safeWaitUntil(ctx, upstreamRes.body.cancel(), 'upstream_body_cancel_failed', path);
  }
  return new Response(dropBody ? null : upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers,
  });
}

function isTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

function etagMatchesHeader(ifNoneMatch, obj) {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const candidates = trimmed.split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  const httpEtag = (obj.httpEtag || '').replace(/^W\//, '');
  const rawEtag = obj.etag ? '"' + obj.etag + '"' : '';
  return candidates.includes(httpEtag) || (rawEtag && candidates.includes(rawEtag));
}

function extractPresentedAdminToken(request) {
  const auth = String(request.headers.get('authorization') || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return String(request.headers.get('x-scraper-admin-token') || '').trim();
}

async function authorizeEdgeOperator(request, env) {
  const expected = String(env?.SCRAPER_ADMIN_TOKEN || env?.PROPERTY_OPERATOR_SECRET || '').trim();
  if (!expected) return { authorized: false, status: 503, error: 'Operator token not configured' };
  const presented = extractPresentedAdminToken(request);
  if (!presented) return { authorized: false, status: 401, error: 'Operator authentication required' };
  const matched = await timingSafeTokenMatch(presented, expected);
  return matched ? { authorized: true } : { authorized: false, status: 401, error: 'Invalid operator credential' };
}

async function fetchUpstream(upstreamUrl, init, pathname, method) {
  const timeoutMs = getUpstreamTimeoutMs(pathname, method);
  try {
    return {
      ok: true,
      response: await fetch(upstreamUrl.toString(), {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      }),
    };
  } catch (err) {
    const timedOut = isTimeoutError(err);
    console.error(JSON.stringify({
      event: timedOut ? 'upstream_timeout' : 'upstream_fetch_failed',
      method,
      path: pathname,
      timeoutMs,
      error: err instanceof Error ? err.message : String(err),
    }));
    return {
      ok: false,
      response: jsonResponse(
        { error: timedOut ? 'Gateway timeout' : 'Bad gateway' },
        timedOut ? 504 : 502
      ),
    };
  }
}

async function fetchUpstreamWithBudget(env, ctx, pathname, upstreamUrl, init, method) {
  const opsStub = env?.OPS_AGENT && typeof env.OPS_AGENT.get === 'function' && pathname !== '/api/health'
    ? env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'))
    : null;
  if (opsStub) {
    try {
      const gateRes = await opsStub.fetch('https://internal/vercel-budget/gate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isCron: false }),
      });
      if (!gateRes.ok) {
        const gateBody = await gateRes.json().catch(() => ({ ok: false, error: 'vercel_budget_cap_reached' }));
        return {
          ok: false,
          response: jsonResponse(
            { ...gateBody, ok: false, error: 'vercel_budget_cap_reached' },
            503,
            { 'X-Vercel-Budget-Blocked': '1', 'Retry-After': '3600' },
          ),
        };
      }
    } catch (err) {
      console.error(JSON.stringify({
        event: 'edge_budget_gate_error',
        pathname,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (env?.FAIL_CLOSED_BUDGET === '1') {
        return {
          ok: false,
          response: jsonResponse(
            { ok: false, error: 'vercel_budget_gate_unavailable' },
            503,
            { 'X-Vercel-Budget-Blocked': '1', 'Retry-After': '60' },
          ),
        };
      }
    }
  }

  const startedAt = Date.now();
  const upstreamResult = await fetchUpstream(upstreamUrl, init, pathname, method);
  if (opsStub && upstreamResult.ok) {
    const wallMs = Math.max(0, Date.now() - startedAt);
    const rawHeader = upstreamResult.response?.headers?.get?.('x-vercel-cpu-ms');
    const parsedCpu = rawHeader !== null && rawHeader !== undefined && String(rawHeader).trim() !== ''
      ? Number(rawHeader)
      : NaN;
    const cpuMs = Number.isFinite(parsedCpu) && parsedCpu >= 0 ? Math.round(parsedCpu) : null;
    safeWaitUntil(
      ctx,
      opsStub.fetch('https://internal/vercel-budget/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cpuMs, wallMs, invocations: 1, isCron: false }),
      }),
      'vercel_budget_record_failed',
      pathname,
    );
  }
  return upstreamResult;
}

export default {
  async fetch(request, env, ctx) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse({ error: 'Bad request URL' }, 400);
    }

    try {
      if (url.pathname === '/health' || url.pathname === '/') {
        return jsonResponse({
          ok: true,
          service: 'property-crawl-edge',
          vaultBound: Boolean(env.VAULT),
          originConfigured: Boolean(env.ORIGIN_URL),
          opsAgentBound: Boolean(env.OPS_AGENT),
          emailAgentBound: Boolean(env.EMAIL_AGENT),
          browserRenderBound: Boolean(env.BROWSER),
          workersAiBound: Boolean(env.AI),
          kvCacheBound: Boolean(env.EDGE_CACHE),
          mcpEnabled: true,
        });
      }

      if (url.pathname === '/mcp') {
        const ua = request.headers.get('user-agent') || '';
        if (ua && AGGRESSIVE_CRAWLER_RE.test(ua)) {
          return jsonResponse(
            { ok: false, error: 'aggressive_crawler_blocked' },
            403,
            { 'X-Vercel-Budget-Blocked': '1' },
          );
        }
        return handleMcpRequest(request, env, ctx);
      }

      if (url.pathname === '/edge/collect') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        let body = {};
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
        const result = await runEdgeCollection({
          source: typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : 'all',
          env,
          maxRecords: body?.maxRecords ?? 200,
          dryRun: Boolean(body?.dryRun),
        });
        return jsonResponse(result, result.status || 200);
      }

      if (url.pathname === '/agents/operations/status' || url.pathname === '/agents/email/status') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        const isOps = url.pathname === '/agents/operations/status';
        const binding = isOps ? env.OPS_AGENT : env.EMAIL_AGENT;
        if (!binding) {
          return jsonResponse({ error: `${isOps ? 'OPS_AGENT' : 'EMAIL_AGENT'} Durable Object unavailable` }, 503);
        }
        const stub = binding.get(binding.idFromName(isOps ? 'global' : 'inbox'));
        return stub.fetch('https://internal/status');
      }

      if (url.pathname === '/edge/render/budget') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch('https://internal/browser-budget/status');
      }

      if (url.pathname === '/edge/ai/budget') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch('https://internal/workers-ai/status');
      }

      if (url.pathname === '/edge/ai/summarize') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON payload' }, 400);
        }
        const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!rawText) {
          return jsonResponse({ ok: false, error: 'Notice text is required' }, 400);
        }
        if (!env.AI || typeof env.AI.run !== 'function') {
          return jsonResponse({ ok: false, error: 'workers_ai_binding_unavailable' }, 503);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        const reserveRes = await stub.fetch('https://internal/workers-ai/reserve', { method: 'POST' });
        if (!reserveRes.ok) {
          return reserveRes;
        }
        const result = await summarizeNoticeWithWorkersAi(env, {
          text: rawText,
          listingContext: body?.listingContext,
        });
        return jsonResponse(result, result.ok ? 200 : (result.status || 502));
      }

      if (url.pathname === '/edge/vercel-budget') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch('https://internal/vercel-budget/status');
      }

      if (url.pathname === '/edge/vercel-budget/limits') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const rawBody = await request.text();
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch('https://internal/vercel-budget/limits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody || '{}',
        });
      }

      if (url.pathname === '/edge/telemetry/error') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
        }
        const edgeSecret = String(env.EDGE_SHARED_SECRET || '').trim();
        const presentedEdgeSecret = String(request.headers.get('x-edge-secret') || '').trim();
        const hasEdgeSecret = Boolean(edgeSecret && presentedEdgeSecret && (await timingSafeTokenMatch(presentedEdgeSecret, edgeSecret)));
        if (!hasEdgeSecret) {
          const auth = await authorizeEdgeOperator(request, env);
          if (!auth.authorized) {
            return jsonResponse({ error: auth.error }, auth.status);
          }
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const rawBody = await request.text();
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch('https://internal/telemetry/error', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody || '{}',
        });
      }

      if (url.pathname === '/edge/telemetry/errors') {
        if (request.method !== 'GET') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const limit = url.searchParams.get('limit') || '50';
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        return stub.fetch(`https://internal/telemetry/errors?limit=${encodeURIComponent(limit)}`);
      }

      if (url.pathname === '/edge/render') {
        if (request.method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
        }
        const auth = await authorizeEdgeOperator(request, env);
        if (!auth.authorized) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON payload' }, 400);
        }
        const validated = validateBrowserRenderUrl(body?.url);
        if (!validated.ok) {
          return jsonResponse({ ok: false, error: validated.error }, 400);
        }
        if (!env.BROWSER) {
          return jsonResponse({ ok: false, error: 'browser_binding_unavailable' }, 503);
        }
        if (!env.OPS_AGENT) {
          return jsonResponse({ error: 'OPS_AGENT Durable Object unavailable' }, 503);
        }
        const parsedTimeout = Number(body?.timeoutMs);
        const clampedTimeout = Math.min(
          MAX_SINGLE_RENDER_MS,
          Math.max(1, Number.isFinite(parsedTimeout) ? Math.trunc(parsedTimeout) : 15_000),
        );
        const stub = env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'));
        const reserveRes = await stub.fetch('https://internal/browser-budget/reserve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reserveMs: clampedTimeout }),
        });
        if (!reserveRes.ok) {
          return reserveRes;
        }
        const result = await renderPublicPage(env, {
          url: validated.url,
          timeoutMs: clampedTimeout,
          maxChars: body?.maxChars,
        });
        return jsonResponse(result, result.ok ? 200 : (result.status || 502));
      }

      if (url.pathname.startsWith('/vault/public/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD' });
        }
        if (!env.VAULT) {
          return jsonResponse({ error: 'Vault R2 binding unavailable' }, 503);
        }
        const key = sanitizeKey(url.pathname.slice('/vault/public/'.length));
        if (!key) {
          return jsonResponse({ error: 'Forbidden key' }, 403);
        }
        const vaultKey = 'public/' + key;

        if (request.method === 'HEAD') {
          const obj = await env.VAULT.head(vaultKey);
          if (!obj) {
            return jsonResponse({ error: 'Not found' }, 404);
          }
          const headers = new Headers();
          obj.writeHttpMetadata(headers);
          headers.set('etag', obj.httpEtag);
          headers.set('accept-ranges', 'bytes');
          headers.set('content-length', String(obj.size));
          headers.set('cache-control', 'public, max-age=300, s-maxage=3600');
          headers.set('x-content-type-options', 'nosniff');
          headers.set('content-security-policy', "default-src 'none'; sandbox");
          if (etagMatchesHeader(request.headers.get('if-none-match'), obj)) {
            return new Response(null, { status: 304, headers });
          }
          return new Response(null, { status: 200, headers });
        }

        const obj = await env.VAULT.get(vaultKey, {
          onlyIf: request.headers,
          range: request.headers,
        });
        if (!obj) {
          return jsonResponse({ error: 'Not found' }, 404);
        }
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set('etag', obj.httpEtag);
        headers.set('accept-ranges', 'bytes');
        headers.set('cache-control', 'public, max-age=300, s-maxage=3600');
        headers.set('x-content-type-options', 'nosniff');
        headers.set('content-security-policy', "default-src 'none'; sandbox");

        if (!('body' in obj)) {
          const isConditionalNotModified =
            (request.headers.has('if-none-match') || request.headers.has('if-modified-since')) &&
            !request.headers.has('if-match') &&
            !request.headers.has('if-unmodified-since');
          return new Response(null, { status: isConditionalNotModified ? 304 : 412, headers });
        }

        let status = 200;
        if (request.headers.has('range') && obj.range && obj.size > 0) {
          const offset = typeof obj.range.offset === 'number'
            ? obj.range.offset
            : (typeof obj.range.suffix === 'number' ? Math.max(0, obj.size - obj.range.suffix) : 0);
          const length = typeof obj.range.length === 'number'
            ? obj.range.length
            : (obj.size - offset);
          if (length > 0 && offset < obj.size) {
            const end = Math.min(obj.size - 1, offset + length - 1);
            headers.set('content-range', `bytes ${offset}-${end}/${obj.size}`);
            headers.set('content-length', String(end - offset + 1));
            status = 206;
          } else {
            headers.set('content-length', String(obj.size));
          }
        } else {
          headers.set('content-length', String(obj.size));
        }

        return new Response(obj.body, { status, headers });
      }

      if (url.pathname.startsWith('/vault/')) {
        return jsonResponse({ error: 'Private vault keys are not publicly readable' }, 403);
      }

      if (url.pathname.startsWith('/api/')) {
        const ua = request.headers.get('user-agent') || '';
        if (ua && AGGRESSIVE_CRAWLER_RE.test(ua)) {
          return jsonResponse(
            { ok: false, error: 'aggressive_crawler_blocked' },
            403,
            { 'X-Vercel-Budget-Blocked': '1' },
          );
        }
        if (!env.ORIGIN_URL) {
          return jsonResponse({ error: 'Origin backend URL not configured' }, 503);
        }

        let upstreamUrl;
        try {
          upstreamUrl = new URL(url.pathname + url.search, env.ORIGIN_URL);
        } catch (err) {
          console.error(JSON.stringify({
            event: 'invalid_origin_url',
            path: url.pathname,
            error: err instanceof Error ? err.message : String(err),
          }));
          return jsonResponse({ error: 'Origin backend URL invalid' }, 503);
        }

        const isRead = request.method === 'GET' || request.method === 'HEAD';
        const isWebSocket = (request.headers.get('upgrade') || '').toLowerCase() === 'websocket';
        const isPublicAerialImage = url.pathname === '/api/property-image'
          && ['aerial', 'composite'].includes((url.searchParams.get('mode') || '').toLowerCase());
        const isListingDetailPath = /^\/api\/listings\/[^/]+$/.test(url.pathname) && url.pathname !== '/api/listings/compare';
        const isPublicAnalyticsPath =
          /^\/api\/listings\/[^/]+\/assessor$/.test(url.pathname) ||
          /^\/api\/watchlist\/[^/]+\/comps$/.test(url.pathname) ||
          /^\/api\/enrichment(?:\/[^/]+)?$/.test(url.pathname) ||
          url.pathname.startsWith('/api/neighborhoods/');
        const isCacheablePath = CACHEABLE_PATHS.has(url.pathname) || isListingDetailPath || isPublicAnalyticsPath || isPublicAerialImage;
        const isNoStorePath = !isCacheablePath && NO_STORE_PREFIXES.some((p) => url.pathname.startsWith(p));
        const reqCacheControl = (request.headers.get('cache-control') || '').toLowerCase();
        const rawCookie = request.headers.get('cookie') || '';
        const hasAuthCookie = /(?:^|;\s*)(?:pp_watchlist|pp_member|pp_session|pp_workspace)=/.test(rawCookie);
        const isCookieVaryingPath = url.pathname === '/api/property-intelligence';
        const hasAuthHeader = request.headers.has('authorization')
          || request.headers.has('x-scraper-admin-token')
          || request.headers.has('x-scraper-token')
          || ((isCookieVaryingPath || !isCacheablePath) && hasAuthCookie);
        const isIdsBatchRequest = url.pathname === '/api/listings' && url.searchParams.has('ids');
        const bypassCache = !isRead || isWebSocket || hasAuthHeader || isNoStorePath || isIdsBatchRequest || /\bno-(?:store|cache)\b/.test(reqCacheControl);

        if (!bypassCache && isCacheablePath) {
          const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
          const cacheKey = new Request(url.toString(), { method: 'GET' });
          const cached = cache ? await cache.match(cacheKey) : null;
          if (cached) {
            const hitHeaders = new Headers(cached.headers);
            hitHeaders.delete('set-cookie');
            hitHeaders.set('X-Edge-Cache', 'HIT');
            return buildProxyResponse(cached, request.method, hitHeaders, ctx, url.pathname);
          }

          const normalizedKvKey = env.EDGE_CACHE && !isPublicAerialImage ? buildKvCacheKey(url) : null;
          const kvKey = normalizedKvKey;
          let staleKvFallback = null;
          if (kvKey && typeof env.EDGE_CACHE.get === 'function') {
            try {
              const kvHit = await env.EDGE_CACHE.get(kvKey, { type: 'json' });
              if (kvHit && typeof kvHit.body === 'string') {
                const isExpiredSoft = Number.isFinite(Number(kvHit.cachedAt))
                  && Number.isFinite(Number(kvHit.staleAfterMs))
                  && (Date.now() >= Number(kvHit.cachedAt) + Number(kvHit.staleAfterMs));
                if (!isExpiredSoft) {
                  const kvHeaders = new Headers({
                    'Content-Type': kvHit.contentType || 'application/json; charset=utf-8',
                    'Cache-Control': getEdgeCacheControl(url.pathname, false),
                    'X-Content-Type-Options': 'nosniff',
                    'X-Edge-Cache': 'KV-HIT',
                  });
                  return new Response(request.method === 'HEAD' ? null : kvHit.body, {
                    status: kvHit.status || 200,
                    headers: kvHeaders,
                  });
                }
                staleKvFallback = kvHit;
              }
            } catch {}
          }

          const buildStaleKvResponse = () => {
            if (!staleKvFallback) return null;
            const staleHeaders = new Headers({
              'Content-Type': staleKvFallback.contentType || 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=60, stale-while-revalidate=3600',
              'X-Content-Type-Options': 'nosniff',
              'X-Edge-Cache': 'STALE-KV-HIT',
              Warning: '110 - "Response is Stale"',
            });
            return new Response(request.method === 'HEAD' ? null : staleKvFallback.body, {
              status: staleKvFallback.status || 200,
              headers: staleHeaders,
            });
          };

          const upstreamResult = await fetchUpstreamWithBudget(
            env,
            ctx,
            url.pathname,
            upstreamUrl,
            {
              method: 'GET',
              headers: await buildUpstreamHeaders(request, env),
            },
            request.method
          );
          if (!upstreamResult.ok) {
            return buildStaleKvResponse() || upstreamResult.response;
          }

          const upstreamRes = upstreamResult.response;
          if (staleKvFallback && (upstreamRes.status === 402 || upstreamRes.status >= 500)) {
            if (upstreamRes.body) safeWaitUntil(ctx, upstreamRes.body.cancel(), 'upstream_stale_cancel_failed', url.pathname);
            return buildStaleKvResponse();
          }
          const vary = (upstreamRes.headers.get('vary') || '').trim();
          const upstreamCc = (upstreamRes.headers.get('cache-control') || '').toLowerCase();
          const upstreamForbidsCache = /\b(?:no-store|private)\b/.test(upstreamCc);
          const cacheEligible = upstreamRes.status === 200 && !upstreamForbidsCache && !vary.split(',').some((v) => { const token = v.trim().toLowerCase(); return token === '*' || token === 'origin'; });
          if (cacheEligible) {
            const cloned = new Response(upstreamRes.body, upstreamRes);
            cloned.headers.delete('set-cookie');
            cloned.headers.delete('pragma');
            cloned.headers.delete('expires');
            cloned.headers.set('Cache-Control', getEdgeCacheControl(url.pathname, isPublicAerialImage));
            cloned.headers.set('X-Edge-Cache', 'MISS');
            if (request.method === 'HEAD') {
              if (cache) safeWaitUntil(ctx, cache.put(cacheKey, cloned), 'edge_cache_put_failed', url.pathname);
              return new Response(null, { status: cloned.status, statusText: cloned.statusText, headers: cloned.headers });
            }
            if (cache) safeWaitUntil(ctx, cache.put(cacheKey, cloned.clone()), 'edge_cache_put_failed', url.pathname);
            const contentType = cloned.headers.get('content-type') || '';
            if (kvKey && typeof env.EDGE_CACHE?.put === 'function' && contentType.toLowerCase().includes('application/json')) {
              const kvTtl = url.pathname === '/api/health' ? 900 : 3600;
              const kvStorageTtl = url.pathname === '/api/health' ? 900 : 86_400 * 7;
              safeWaitUntil(
                ctx,
                cloned.clone().text().then((bodyText) => {
                  if (bodyText && bodyText.length <= 512_000) {
                    return env.EDGE_CACHE.put(
                      kvKey,
                      JSON.stringify({
                        status: 200,
                        contentType,
                        body: bodyText,
                        cachedAt: Date.now(),
                        staleAfterMs: kvTtl * 1000,
                      }),
                      { expirationTtl: kvStorageTtl },
                    );
                  }
                }),
                'edge_kv_put_failed',
                url.pathname,
              );
            }
            return cloned;
          }

          return buildProxyResponse(
            upstreamRes,
            request.method,
            new Headers(upstreamRes.headers),
            ctx,
            url.pathname
          );
        }

        const upstreamResult = await fetchUpstreamWithBudget(
          env,
          ctx,
          url.pathname,
          upstreamUrl,
          {
            method: request.method,
            headers: await buildUpstreamHeaders(request, env),
            body: isRead ? undefined : request.body,
          },
          request.method
        );
        if (!upstreamResult.ok) {
          return upstreamResult.response;
        }

        const upstreamRes = upstreamResult.response;
        const outHeaders = new Headers(upstreamRes.headers);
        if (!isCacheablePath && url.pathname.startsWith('/api/property-image')) {
          outHeaders.set('Cache-Control', 'no-store, max-age=0');
        }
        return buildProxyResponse(upstreamRes, request.method, outHeaders, ctx, url.pathname);
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({
        event: 'edge_unhandled_error',
        method: request.method,
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      }));
      return jsonResponse({ error: 'Internal edge error' }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    if (String(env?.CRONS_PAUSED || '').trim() === '1') {
      console.warn(JSON.stringify({ event: 'edge_cron_skipped', reason: 'crons_paused', cron: controller?.cron || null }));
      return;
    }
    const token = String(env?.SCRAPER_ADMIN_TOKEN || env?.PROPERTY_OPERATOR_SECRET || '').trim();
    if (!token) {
      console.warn(JSON.stringify({ event: 'edge_cron_skipped', reason: 'missing_scraper_admin_token', cron: controller?.cron || null }));
      return;
    }
    const apiOrigin = String(env?.API_ORIGIN || env?.ORIGIN_URL || 'https://property-crawl-api.vercel.app').replace(/\/+$/, '');
    const cron = controller?.cron;
    const shouldEdgeCollect = String(env?.EDGE_NATIVE_COLLECT || '').trim() === '1' && cron === '0 0,12 * * *';
    // Only the cron expressions actually declared in wrangler.toml are mapped
    // (0 0,12 * * * -> edge-collect + next-slice, 0 6,18 * * * -> next-slice, 45 3 * * * -> prune, 15 4 * * * -> repair-enrichment, 41 5 * * * -> second-look + dispatch-digests).
    // Any other fire falls through to the default next-slice slice.
    const actions = cron === '45 3 * * *'
      ? (String(env?.EDGE_BACKUP_PG || '').trim() === '1' ? ['prune', 'backup-pg'] : ['prune'])
      : (cron === '15 4 * * *' ? ['repair-enrichment'] : (cron === '41 5 * * *' ? ['second-look', 'dispatch-digests'] : ['next-slice']));
    const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
    const task = (async () => {
      if (shouldEdgeCollect) {
        try {
          const edgeRes = await runEdgeCollection({ source: 'all', env, maxRecords: 250 });
          console.log(JSON.stringify({ event: 'edge_native_collect_cron', cron, ok: edgeRes.ok, collected: edgeRes.collected, ingested: edgeRes.ingested }));
          if (!edgeRes?.ok) {
            await notifyOperatorFailure(env, 'edge-collect', { error: edgeRes?.error || 'all edge collectors failed', perSource: edgeRes?.perSource });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(JSON.stringify({ event: 'edge_native_collect_error', cron, error: msg }));
          await notifyOperatorFailure(env, 'edge-collect', { error: msg });
        }
      }
      const opsStub = env?.OPS_AGENT && typeof env.OPS_AGENT.get === 'function'
        ? env.OPS_AGENT.get(env.OPS_AGENT.idFromName('global'))
        : null;

      for (const action of actions) {
        const payload = action === 'ai-prewarm'
          ? { action: 'ai-prewarm', limit: 3, freeOnly: true, maxDurationMs: 38000 }
          : { action };
        if (opsStub) {
          try {
            const doRes = await opsStub.fetch('https://internal/dispatch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action, payload }),
            });
            const doText = await doRes.text().catch(() => '');
            console.log(JSON.stringify({ event: 'edge_cron_agent_dispatch', action, status: doRes.status, body: doText.slice(0, 300) }));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ event: 'edge_cron_agent_error', action, error: msg }));
            await notifyOperatorFailure(env, action, { error: msg });
          }
          continue;
        }
        try {
          const res = await fetch(`${apiOrigin}/api/scrapers/run`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              ...(edgeSecret ? { 'x-edge-secret': edgeSecret } : {}),
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(payload),
            signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(55_000) : undefined,
          });
          const text = await res.text().catch(() => '');
          console.log(JSON.stringify({ event: 'edge_cron_complete', action, status: res.status, ok: res.ok, body: text.slice(0, 300) }));
          if (!res.ok) {
            await notifyOperatorFailure(env, action, { status: res.status, body: text.slice(0, 500) });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(JSON.stringify({ event: 'edge_cron_error', action, error: msg }));
          await notifyOperatorFailure(env, action, { error: msg });
        }
      }
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task.catch(() => {}));
    } else {
      await task;
    }
  },
  async email(message, env, ctx) {
    const token = String(env?.SCRAPER_ADMIN_TOKEN || env?.PROPERTY_OPERATOR_SECRET || '').trim();
    if (!token) {
      console.warn(JSON.stringify({ event: 'edge_email_skipped', reason: 'missing_scraper_admin_token', from: message?.from || null }));
      if (typeof message?.setReject === 'function') {
        message.setReject('Email ingestion not configured');
      }
      return;
    }
    const apiOrigin = String(env?.API_ORIGIN || env?.ORIGIN_URL || 'https://property-crawl-api.vercel.app').replace(/\/+$/, '');
    const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
    let raw = '';
    if (typeof message?.raw === 'string') {
      raw = message.raw;
    } else if (message?.raw) {
      raw = await new Response(message.raw).text();
    } else if (typeof message?.text === 'string') {
      raw = message.text;
    }
    const subject = typeof message?.headers?.get === 'function' ? (message.headers.get('subject') || '') : '';
    const emailHeaders = typeof message?.headers?.entries === 'function'
      ? Object.fromEntries(message.headers.entries())
      : {};
    const emailId = `eml_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    const task = (async () => {
      let r2Key = null;
      if (env?.VAULT && typeof env.VAULT.put === 'function' && raw) {
        r2Key = `private/email-inbox/${emailId}.eml`;
        try {
          await env.VAULT.put(r2Key, raw, { httpMetadata: { contentType: 'message/rfc822' } });
        } catch (vaultErr) {
          console.error(JSON.stringify({ event: 'edge_email_vault_error', error: vaultErr instanceof Error ? vaultErr.message : String(vaultErr) }));
          r2Key = null;
        }
      }

      if (env?.EMAIL_AGENT && typeof env.EMAIL_AGENT.get === 'function') {
        const stub = env.EMAIL_AGENT.get(env.EMAIL_AGENT.idFromName('inbox'));
        const res = await stub.fetch('https://internal/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: emailId,
            r2Key,
            from: message?.from || '',
            to: message?.to || '',
            subject,
            headers: emailHeaders,
            raw,
          }),
        });
        const text = await res.text().catch(() => '');
        console.log(JSON.stringify({ event: 'edge_email_agent_enqueued', status: res.status, r2Key, body: text.slice(0, 300) }));
        return;
      }

      await fetch(`${apiOrigin}/api/scrapers/run`, {
        method: 'POST',
        headers: {
          'X-Scraper-Admin-Token': token,
          ...(edgeSecret ? { 'x-edge-secret': edgeSecret } : {}),
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          action: 'email-ingest',
          raw,
          from: message?.from || '',
          to: message?.to || '',
          subject,
        }),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(55_000) : undefined,
      })
        .then(async (res) => {
          const text = await res.text().catch(() => '');
          console.log(JSON.stringify({ event: 'edge_email_complete', status: res.status, ok: res.ok, body: text.slice(0, 300) }));
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(JSON.stringify({ event: 'edge_email_error', error: msg }));
        });
    })();

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task.catch(() => {}));
    } else {
      await task;
    }
  },
};
