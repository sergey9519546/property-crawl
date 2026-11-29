import { Container, getContainer } from '@cloudflare/containers';
import {
  CONTAINER_DEFAULTS,
  buildContainerEnvVars,
  buildForwardedRequest,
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
  async fetch(request, env) {
    const url = new URL(request.url);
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

    const container = getContainer(env.PROPERTY_CRAWL_CONTAINER, CONTAINER_DEFAULTS.instanceName);
    return container.fetch(buildForwardedRequest(request));
  },
};
