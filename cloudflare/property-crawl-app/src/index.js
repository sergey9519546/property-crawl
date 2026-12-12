import { Container, getContainer } from '@cloudflare/containers';
import {
  CONTAINER_DEFAULTS,
  buildContainerEnvVars,
  buildForwardedRequest,
  getEdgeCacheTtlSeconds,
  shouldBlockScannerPath,
} from './container-config.js';

export class PropertyCrawlContainer extends Container {
  defaultPort = CONTAINER_DEFAULTS.defaultPort;
  sleepAfter = CONTAINER_DEFAULTS.sleepAfter;
  enableInternet = CONTAINER_DEFAULTS.enableInternet;

  constructor(ctx, env) {
    super(ctx, env);
    this.envVars = buildContainerEnvVars(env);
  }

  onStart() {
    console.log('[CF-Container] PropertyCrawlContainer started on port', this.defaultPort);
  }

  onStop(params) {
    console.log('[CF-Container] PropertyCrawlContainer stopped:', params?.exitCode ?? 'idle');
  }

  onError(error) {
    console.error('[CF-Container] PropertyCrawlContainer error:', error instanceof Error ? error.message : String(error));
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (shouldBlockScannerPath(url.pathname)) {
      return Response.json(
        { error: 'Not found' },
        { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
      );
    }

    if (url.pathname === '/_cf-container/health') {
      return Response.json(
        {
          ok: true,
          service: 'property-crawl-app',
          defaultPort: CONTAINER_DEFAULTS.defaultPort,
          sleepAfter: CONTAINER_DEFAULTS.sleepAfter,
          databaseConfigured: Boolean(env?.DATABASE_URL),
          vaultConfigured: Boolean(env?.R2_BUCKET && env?.R2_ENDPOINT),
          containerBindingReady: Boolean(env?.PROPERTY_CRAWL_CONTAINER),
        },
        {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        },
      );
    }

    if (!env?.PROPERTY_CRAWL_CONTAINER) {
      return Response.json(
        { error: 'Cloudflare Container binding PROPERTY_CRAWL_CONTAINER is not configured' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const cacheTtl = getEdgeCacheTtlSeconds(url.pathname, request.method, request.headers);
    const cache = cacheTtl > 0 && typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const cacheKey = cache ? new Request(url.toString(), { method: 'GET' }) : null;
    if (cache && cacheKey) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const hitHeaders = new Headers(hit.headers);
        hitHeaders.delete('set-cookie');
        hitHeaders.set('X-App-Edge-Cache', 'HIT');
        return new Response(request.method === 'HEAD' ? null : hit.body, {
          status: hit.status,
          statusText: hit.statusText,
          headers: hitHeaders,
        });
      }
    }

    const container = getContainer(env.PROPERTY_CRAWL_CONTAINER, CONTAINER_DEFAULTS.instanceName);
    const response = await container.fetch(buildForwardedRequest(request, env));
    const vary = (response.headers.get('vary') || '').trim();
    const varyBlocksCache = vary.split(',').some((v) => { const t = v.trim().toLowerCase(); return t === '*' || t === 'origin'; });
    if (cache && cacheKey && request.method === 'GET' && response.status === 200 && !varyBlocksCache) {
      const outHeaders = new Headers(response.headers);
      outHeaders.delete('set-cookie');
      if (!url.pathname.startsWith('/_next/static/')) {
        outHeaders.set('Cache-Control', `public, s-maxage=${cacheTtl}`);
      }
      outHeaders.set('X-App-Edge-Cache', 'MISS');
      const toCache = new Response(response.clone().body, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      });
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(cache.put(cacheKey, toCache).catch(() => {}));
      } else {
        await cache.put(cacheKey, toCache);
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      });
    }
    return response;
  },
};
