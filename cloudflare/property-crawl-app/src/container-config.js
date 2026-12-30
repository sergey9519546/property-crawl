// Pure, zero-dependency helpers for the Cloudflare Containers host worker.
// Kept separate from @cloudflare/containers so Node test suites can verify
// secret allowlisting, internal API port safety, and client-IP forwarding directly.

export const CONTAINER_DEFAULTS = Object.freeze({
  defaultPort: 3000,
  sleepAfter: '2m',
  enableInternet: true,
  instanceName: 'primary',
});

// Explicit allowlist of runtime variables forwarded from Worker env/secrets into
// the single-container Node + Next.js process. PROPERTY_API_URL is intentionally
// omitted so scripts/start-production.js binds 127.0.0.1:3002 automatically.
export const FORWARDED_ENV_KEYS = Object.freeze([
  'NODE_ENV',
  'HOSTNAME',
  'PORT',
  'TRUSTED_PROXY_COUNT',
  'REQUIRE_DURABLE_VAULT',
  'SCRAPER_BACKGROUND_ENABLED',
  'PUBLIC_APP_ORIGIN',
  'NEXT_PUBLIC_APP_URL',
  'PROPERTY_EDGE_URL',
  'PROPERTY_RELEASE_SHA',
  'CORS_ALLOWED_ORIGINS',
  'AI_BUDGET_LIMIT_USD',
  'AI_GATEWAY_API_KEY',
  'AI_GATEWAY_BASE_URL',
  'AI_GATEWAY_MODELS',
  'AI_GATEWAY_FREE_ONLY',
  'SCRAPER_TIMEOUT_MS',
  'EDGE_ERROR_SINK_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_API_KEY',
  'MAPILLARY_ACCESS_TOKEN',
  'PROPERTY_IMAGE_GOOGLE_KARTAVIEW_FALLBACK',
  'USCOURTS_ECF_FALLBACK',
  'DATABASE_URL',
  'DATABASE_DIRECT_URL',
  'EDGE_SHARED_SECRET',
  'SCRAPER_ADMIN_TOKEN',
  'PROPERTY_OPERATOR_SECRET',
  'WORKSPACE_SESSION_SECRET',
  'WORKSPACE_SESSION_EPOCH',
  'R2_BUCKET',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'GOOGLE_MAPS_API_KEY',
  'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY',
  'NEXT_PUBLIC_GOOGLE_MAPS_EMBED_API_KEY',
  'RESEND_API_KEY',
  'RESEND_FROM',
  'OPERATOR_EMAIL',
  'COURTLISTENER_API_KEY',
  'COURTLISTENER_VERIFY_DOCKET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_ID_PRO',
  'STRIPE_PRICE_ID_DESK',
  'SENTRY_DSN',
  'SENTRY_RELEASE',
  'NEXT_PUBLIC_SENTRY_DSN',
  'NEXT_PUBLIC_SENTRY_ENVIRONMENT',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
]);

export function buildContainerEnvVars(env = {}) {
  const out = {
    NODE_ENV: 'production',
    HOSTNAME: '0.0.0.0',
    PORT: String(CONTAINER_DEFAULTS.defaultPort),
    TRUSTED_PROXY_COUNT: '1',
    REQUIRE_DURABLE_VAULT: '1',
    SCRAPER_BACKGROUND_ENABLED: '0',
  };

  for (const key of FORWARDED_ENV_KEYS) {
    const raw = env?.[key];
    if (raw === undefined || raw === null) continue;
    const str = String(raw).trim();
    if (!str) continue;
    out[key] = str;
  }

  return out;
}

const SCANNER_PREFIXES = [
  '/.env',
  '/.git',
  '/wp-login.php',
  '/wp-admin',
  '/xmlrpc.php',
  '/phpmyadmin',
  '/cgi-bin',
];

const SCANNER_EXT_RE = /\.(?:php|asp|aspx|jsp|sql|bak)$/i;

const EDGE_CACHE_60S_PATHS = new Set([
  '/api/coverage',
  '/api/sources',
  '/api/auction-calendar',
  '/api/neighborhoods',
]);

export function shouldBlockScannerPath(pathname) {
  const normalized = String(pathname || '').trim().toLowerCase();
  if (!normalized) return false;
  if (SCANNER_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
    return true;
  }
  return SCANNER_EXT_RE.test(normalized);
}

export function getEdgeCacheTtlSeconds(pathname, method = 'GET', headers = null) {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') return 0;

  const hasAuth = headers && typeof headers.get === 'function'
    ? Boolean(headers.get('authorization') || headers.get('x-scraper-admin-token') || headers.get('x-scraper-token'))
    : Boolean(headers?.authorization || headers?.Authorization);
  if (hasAuth) return 0;

  const rawCookie = headers && typeof headers.get === 'function'
    ? String(headers.get('cookie') || '')
    : String(headers?.cookie || headers?.Cookie || '');
  if (/(?:^|;\s*)(?:pp_member|pp_session|pp_watchlist|pp_workspace)=/.test(rawCookie)) return 0;

  const cacheControl = headers && typeof headers.get === 'function'
    ? String(headers.get('cache-control') || '').toLowerCase()
    : String(headers?.['cache-control'] || headers?.['Cache-Control'] || '').toLowerCase();
  if (/\bno-(?:cache|store)\b/.test(cacheControl)) return 0;

  const path = String(pathname || '');
  if (path.startsWith('/_next/static/')) return 31536000;
  if (EDGE_CACHE_60S_PATHS.has(path)) return 60;
  return 0;
}

export function buildForwardedRequest(request, env = null) {
  const headers = new Headers(request.headers);
  const cfIp = (headers.get('cf-connecting-ip') || '').trim();
  const existingXff = (headers.get('x-forwarded-for') || '').trim();

  if (cfIp) {
    headers.set('x-pp-client-ip', cfIp);
    headers.set('x-forwarded-for', cfIp);
  } else if (existingXff) {
    const firstIp = existingXff.split(',').map((ip) => ip.trim()).find(Boolean);
    if (firstIp) headers.set('x-pp-client-ip', firstIp);
  }
  const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
  if (edgeSecret) headers.set('x-edge-secret', edgeSecret);

  try {
    const parsed = new URL(request.url);
    if (parsed.protocol === 'https:' && !headers.has('x-forwarded-proto')) {
      headers.set('x-forwarded-proto', 'https');
    }
  } catch {
    // Ignore unparseable URLs
  }

  return new Request(request, { headers });
}
