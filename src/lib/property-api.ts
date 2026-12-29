// Server-only transport to the canonical Node API. Never consult a second
// in-memory snapshot for mutations or listing-backed enrichment.
const MAX_BYTES = 2 * 1024 * 1024;
// Browser-facing allowlist. Every path here must correspond to a route the
// Node API actually serves; a mismatch means the feature 404s with
// "Unknown API route" while the server implementation sits unused.
//
// saved-searches accepts an optional trailing /run: server/routes/saved-searches.js
// serves POST /api/saved-searches/:id/run (it mutates alert_matches, so it is never a GET) and the alerts modal's "Run now"
// button calls it (src/lib/saved-searches.ts runSavedSearch). The optional
// segment is restricted to the literal "run" so an arbitrary sub-path still
// fails closed rather than being waved through the gate.
const API_PATH = /^\/api\/(?:listings(?:\/(?:compare|[^/]+(?:\/(?:assessor|packet|decision-packet))?))?|enrich|export|verify-docket|parcel-boundary|property-image(?:\/providers)?|property-intelligence|property-signals|federal-hazards|underwrite|check-ladder|hunts(?:\/[A-Za-z0-9_-]+(?:\/(?:evaluate|events))?)?|parse|health(?:\/ready)?|sources(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+\/collect)?|source-network(?:\/(?:intake|review|run|onboarding|unbrowse(?:\/(?:status|intake))?|jobs(?:\/job_[a-f0-9]{24})?))?|workspace(?:\/[A-Za-z0-9_-]+)*|scrapers(?:\/(?:health|run))?|alerts(?:\/[^/]+)?|alerts\/matches|saved-searches(?:\/[^/]+(?:\/run)?)?|enrichment(?:\/[A-Za-z0-9._:-]+(?:\/refresh)?)?|document-review(?:\/[^/]+)?|neighborhoods(?:\/(?!\.\.?(?:\/|$))[^/]+(?:\/(?!\.\.?(?:\/|$))[^/]+)?)?|auction-calendar|watchlist\/[^/]+\/comps|price-drops|portfolio\/dashboard|coverage)$/;

function jsonError(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

async function boundedBody(stream: ReadableStream<Uint8Array> | null, maxBytes: number) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { void reader.cancel().catch(() => {}); throw new Error("body_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

function normalizeLoopbackHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0.0.0.0" || host === "[::]") {
    return "localhost";
  }
  return host;
}

function sameBrowserOrigin(origin: string, requestUrl: string) {
  try {
    const a = new URL(origin);
    const b = new URL(requestUrl);
    if (normalizeLoopbackHost(a.hostname) !== normalizeLoopbackHost(b.hostname)) return false;
    const portA = a.port || (a.protocol === "https:" ? "443" : "80");
    const portB = b.port || (b.protocol === "https:" ? "443" : "80");
    return portA === portB && a.protocol === b.protocol;
  } catch {
    return false;
  }
}

export async function proxyPropertyApi(request: Request, dependencies: {
  fetchImpl?: typeof fetch; apiUrl?: string; operatorToken?: string; accountId?: string; role?: string;
} = {}) {
  const url = new URL(request.url);
  if (!API_PATH.test(url.pathname)) return jsonError(404, "Unknown API route");
  if (request.url.length > 8192) return jsonError(414, "Request URL too long");
  const origin = request.headers.get("origin");
  const configuredOrigins = String(process.env.CORS_ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (process.env.PUBLIC_APP_ORIGIN) configuredOrigins.push(String(process.env.PUBLIC_APP_ORIGIN).trim());
  if (origin && !sameBrowserOrigin(origin, request.url) && !configuredOrigins.includes(origin)) {
    return jsonError(403, "Cross-origin request denied");
  }
  if (request.headers.get("sec-fetch-site") === "cross-site" && !origin) return jsonError(403, "Cross-origin request denied");
  const headers = new Headers({ Accept: "application/json" });
  for (const name of ["content-type", "x-forwarded-for"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("x-forwarded-for")) {
    const realIp = request.headers.get("x-real-ip");
    if (realIp) headers.set("x-forwarded-for", realIp);
  }
  const edgeSecret = String(process.env.EDGE_SHARED_SECRET || "").trim();
  const reqEdgeSecret = (request.headers.get("x-edge-secret") || "").trim();
  const trustedEdge = Boolean(edgeSecret && reqEdgeSecret && reqEdgeSecret === edgeSecret);
  const xffParts = (request.headers.get("x-forwarded-for") || "").split(",").map((part) => part.trim()).filter(Boolean);
  const configuredProxyCount = Number(process.env.TRUSTED_PROXY_COUNT);
  const hasTrustedProxyCount = Number.isFinite(configuredProxyCount) && configuredProxyCount > 0;
  const selectedXffIp = hasTrustedProxyCount && xffParts.length > 0
    ? xffParts[Math.max(0, xffParts.length - Math.floor(configuredProxyCount))]
    : "";
  const clientIp = hasTrustedProxyCount
    ? ((trustedEdge ? request.headers.get("cf-connecting-ip")?.trim() : "") || selectedXffIp || request.headers.get("x-real-ip")?.trim() || "")
    : (request.headers.get("x-real-ip")?.trim() || (trustedEdge ? request.headers.get("cf-connecting-ip")?.trim() : "") || xffParts[0] || "");
  if (clientIp) headers.set("x-pp-client-ip", clientIp);
  const watchlistCookie = (request.headers.get("cookie") || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("pp_watchlist="));
  if (watchlistCookie) headers.set("cookie", watchlistCookie);
  // Same-origin mutation marker for API-side CSRF checks when Origin is stripped.
  headers.set("x-workspace-request", "1");
  if (dependencies.operatorToken) {
    headers.set("Authorization", `Bearer ${dependencies.operatorToken}`);
    if (dependencies.role) headers.set("x-pp-role", dependencies.role);
  }
  if (edgeSecret) headers.set("x-edge-secret", edgeSecret);
  // Member scope: set only by proxyMemberPropertyApi after it verified the session.
  if (dependencies.operatorToken && dependencies.accountId) headers.set("x-pp-account", dependencies.accountId);
  else if (!dependencies.operatorToken) {
    const authorization = request.headers.get("authorization");
    if (authorization) headers.set("Authorization", authorization);
  }
  let body: Uint8Array | undefined;
  if (url.pathname.startsWith("/api/scrapers")) {
    for (const name of ["x-scraper-admin-token", "x-scraper-token", "x-async"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  if (!["GET", "HEAD"].includes(request.method)) {
    if (Number(request.headers.get("content-length")) > MAX_BYTES) return jsonError(413, "Request body too large");
    try { body = await boundedBody(request.body, MAX_BYTES); }
    catch { return jsonError(413, "Request body too large"); }
  }
  try {
    const base = dependencies.apiUrl || process.env.PROPERTY_API_URL || "http://localhost:3000";
    // Scraper collection runs can take minutes (HUD multi-state). The default
    // 20s proxy timeout made POST /api/scrapers fail through Next while the
    // direct API path succeeded — hide that class of failure.
    const isHeavyEndpoint =
      (url.pathname.startsWith("/api/scrapers") && request.method === "POST") ||
    (url.pathname.startsWith("/api/sources/") && request.method === "POST") ||
      url.pathname.startsWith("/api/neighborhoods") ||
      url.pathname.startsWith("/api/auction-calendar") ||
      url.pathname.startsWith("/api/source-network") ||
      url.pathname.startsWith("/api/export");
    const timeoutMs = isHeavyEndpoint
      ? 180_000
      : 30_000;
    const reqCacheControl = (request.headers.get("cache-control") || "").toLowerCase();
    const bypassesCache = /\bno-(?:store|cache)\b/.test(reqCacheControl)
      || (url.pathname === "/api/listings" && url.searchParams.has("ids"));
    const isHealthCheckGet = request.method === "GET" && !bypassesCache && url.pathname === "/api/health";
    const isPublicCacheableGet = request.method === "GET"
      && !bypassesCache
      && !dependencies.operatorToken
      && !request.headers.get("authorization")
      && !request.headers.get("x-scraper-admin-token")
      && !request.headers.get("x-scraper-token")
      && !(url.pathname === "/api/property-intelligence" && /(?:^|;\s*)(?:pp_session|pp_workspace|pp_member)=/.test(request.headers.get("cookie") || ""))
      && (/^\/api\/(?:listings(?:\/(?:map|(?!compare$)[^/]+(?:\/assessor)?))?|watchlist\/[^/]+\/comps|enrichment(?:\/[^/]+)?|health$|coverage|sources|auction-calendar|neighborhoods|property-image\/providers|parcel-boundary|federal-hazards|enrich|property-intelligence|property-signals)(?:\/|$)/.test(url.pathname)
        || (url.pathname === "/api/property-image" && ["aerial", "composite"].includes(url.searchParams.get("mode")?.toLowerCase() || "")));
    const upstream = await (dependencies.fetchImpl || fetch)(`${base.replace(/\/$/, "")}${url.pathname}${url.search}`, {
      method: request.method, headers, body: body as BodyInit | undefined,
      ...(isHealthCheckGet ? { next: { revalidate: 60 } } : isPublicCacheableGet ? { next: { revalidate: 1800 } } : { cache: "no-store" }),
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    const responseHeaders = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    for (const name of ["content-type", "content-disposition", "retry-after", "allow", "x-edge-cache", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "referrer-policy", "cross-origin-resource-policy", "x-property-image-provider", "x-property-image-attribution", "x-property-image-distance-meters", "x-property-image-heading", "x-property-image-capture-date", "x-property-image-coordinate-basis", "x-property-image-coordinate-precision", "x-property-image-parcel-locked", "x-content-sha256", "set-cookie"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    if (isHealthCheckGet && upstream.status === 200) {
      responseHeaders.set("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=120");
    } else if (isPublicCacheableGet && upstream.status === 200) {
      responseHeaders.set(
        "Cache-Control",
        upstream.headers.get("cache-control") || "public, max-age=300, s-maxage=3600, stale-while-revalidate=43200"
      );
    }
    const imageProvider = upstream.headers.get("x-property-image-provider") || "";
    if (
      request.method === "GET"
      && upstream.status === 200
      && url.pathname === "/api/property-image"
      && ["aerial", "composite"].includes(url.searchParams.get("mode")?.toLowerCase() || "")
      && (imageProvider.startsWith("USGS") || imageProvider.startsWith("USDA"))
    ) {
      responseHeaders.set(
        "Cache-Control",
        upstream.headers.get("cache-control") || "public, max-age=604800, stale-while-revalidate=2592000"
      );
    }
    if (origin) { responseHeaders.set("Access-Control-Allow-Origin", origin); responseHeaders.set("Vary", "Origin"); }
    // Export responses are bounded by record count at the API and may exceed
    // normal JSON page size. Stream the download without buffering it in Next.
    if (upstream.ok && (request.method === "GET" || url.pathname === "/api/export")) {
      return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    }
    const responseBody = upstream.status === 204 ? null : await boundedBody(upstream.body, 8 * 1024 * 1024);
    return new Response(responseBody as BodyInit | null, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = /timeout|aborted/i.test(message);
    return jsonError(
      503,
      timedOut
        ? 'Property data service timed out. Collection may still be running on the API; retry health/scrapers status.'
        : 'Property data service is unavailable. No substitute records were returned.'
    );
  }
}
