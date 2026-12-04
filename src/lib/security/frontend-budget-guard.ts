const AGGRESSIVE_CRAWLER_RE =
  /(?:Bytespider|CCBot|MJ12bot|DotBot|PetalBot|SemrushBot|AhrefsBot|BLEXBot|DataForSeoBot|Scrapy|MegaIndex)/i;

const DYNAMIC_ROUTE_PREFIXES = ['/listings', '/listing/', '/counties/', '/states/', '/api/'];
const DEFAULT_BURST_PER_MIN = 120;
const WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 2_000;

export interface FrontendBudgetVerdict {
  allowed: boolean;
  status: number;
  reason: string | null;
  retryAfter?: number;
}

const ipHits = new Map<string, number[]>();

export function resetFrontendBudgetGuardForTests(): void {
  ipHits.clear();
}

function getPathname(request: { nextUrl?: { pathname?: string }; url?: string }): string {
  if (request?.nextUrl?.pathname) return request.nextUrl.pathname;
  try {
    return new URL(String(request?.url || '/')).pathname;
  } catch {
    return '/';
  }
}

function getClientIp(request: { headers: Headers }, env: Record<string, string | undefined> = process.env): string {
  const edgeSecret = String(env?.EDGE_SHARED_SECRET || '').trim();
  const reqEdgeSecret = (request.headers.get('x-edge-secret') || '').trim();
  const trustedEdge = Boolean(edgeSecret && reqEdgeSecret && reqEdgeSecret === edgeSecret);
  if (trustedEdge) {
    const cfIp = (request.headers.get('cf-connecting-ip') || '').trim();
    if (cfIp) return cfIp;
  }
  const xff = (request.headers.get('x-forwarded-for') || '').trim();
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      const parsedProxyCount = Number(env?.TRUSTED_PROXY_COUNT);
      const trustedCount = Number.isFinite(parsedProxyCount) && parsedProxyCount > 0 ? Math.floor(parsedProxyCount) : 1;
      const idx = Math.max(0, parts.length - trustedCount);
      if (parts[idx]) return parts[idx];
    }
  }
  const realIp = (request.headers.get('x-real-ip') || '').trim();
  if (realIp) return realIp;
  return 'unknown';
}

function isDynamicRoute(pathname: string): boolean {
  if (pathname.startsWith('/_next/')) return false;
  return DYNAMIC_ROUTE_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? pathname.startsWith(prefix) : pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function evaluateFrontendBudgetGuard(
  request: { nextUrl?: { pathname?: string }; url?: string; headers: Headers },
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): FrontendBudgetVerdict {
  const pathname = getPathname(request);

  if (String(env?.VERCEL_FRONTEND_BUDGET_LOCKED || '').trim() === '1' && pathname !== '/api/health') {
    return {
      allowed: false,
      status: 503,
      reason: 'frontend_budget_locked',
      retryAfter: 3600,
    };
  }

  if (!isDynamicRoute(pathname)) {
    return { allowed: true, status: 200, reason: null };
  }

  const ua = request.headers.get('user-agent') || '';
  if (ua && AGGRESSIVE_CRAWLER_RE.test(ua)) {
    return {
      allowed: false,
      status: 403,
      reason: 'aggressive_crawler_blocked',
    };
  }

  const rawBurst = Number(env?.VERCEL_FRONTEND_BURST_PER_MIN);
  const burstLimit = Number.isFinite(rawBurst) && rawBurst > 0 ? Math.trunc(rawBurst) : DEFAULT_BURST_PER_MIN;
  const clientIp = getClientIp(request, env);

  if (ipHits.size >= MAX_TRACKED_IPS && !ipHits.has(clientIp)) {
    const oldestKey = ipHits.keys().next().value;
    if (oldestKey !== undefined) ipHits.delete(oldestKey);
  }

  const cutoff = now - WINDOW_MS;
  const recent = (ipHits.get(clientIp) || []).filter((ts) => ts > cutoff);
  if (recent.length >= burstLimit) {
    ipHits.set(clientIp, recent);
    return {
      allowed: false,
      status: 429,
      reason: 'frontend_burst_cap',
      retryAfter: 60,
    };
  }

  recent.push(now);
  ipHits.set(clientIp, recent);
  return { allowed: true, status: 200, reason: null };
}
