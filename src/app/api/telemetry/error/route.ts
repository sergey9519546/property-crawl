import { checkFormRateLimit } from "@/lib/form-rate-limit";
import { rateLimitKey } from "@/lib/client-ip";
import { scrubSensitiveData } from "@/lib/telemetry/sentry";
import { workspaceMutationAllowed } from "@/lib/workspace-session";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MAX_TELEMETRY_BYTES = 16_384;

function resolveSinkUrl(): string {
  const direct = String(process.env.EDGE_ERROR_SINK_URL || "").trim();
  if (direct) return direct;
  const edgeBase = String(process.env.PROPERTY_EDGE_URL || "").trim().replace(/\/+$/, "");
  return edgeBase ? `${edgeBase}/edge/telemetry/error` : "";
}

export async function POST(request: Request) {
  if (!workspaceMutationAllowed(request)) {
    return Response.json({ error: "Same-origin request required" }, { status: 403, headers });
  }
  const perIp = checkFormRateLimit("telemetry-error", {
    key: rateLimitKey("telemetry-error", request, "ip"),
    maxPerWindow: 30,
  });
  if (!perIp.allowed) {
    return Response.json(
      { error: "Too many error reports. Retry later." },
      { status: 429, headers: { ...headers, "Retry-After": String(perIp.retryAfterSeconds) } },
    );
  }
  const raw = await request.text().catch(() => "");
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_TELEMETRY_BYTES) {
    return Response.json({ error: "Telemetry payload too large or empty" }, { status: raw ? 413 : 400, headers });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers });
  }
  const scrubbed = scrubSensitiveData(body);
  const sinkUrl = resolveSinkUrl();
  const edgeSecret = String(process.env.EDGE_SHARED_SECRET || "").trim();
  const adminToken = String(process.env.SCRAPER_ADMIN_TOKEN || process.env.PROPERTY_OPERATOR_SECRET || "").trim();
  if (!sinkUrl || (!edgeSecret && !adminToken)) {
    return Response.json({ accepted: false, reason: "sink_unconfigured" }, { status: 202, headers });
  }
  try {
    const res = await fetch(sinkUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(edgeSecret ? { "x-edge-secret": edgeSecret } : {}),
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(scrubbed),
      signal: AbortSignal.timeout(3_000),
    });
    return Response.json({ accepted: res.ok, status: res.status }, { status: res.ok ? 200 : 202, headers });
  } catch {
    return Response.json({ accepted: false, reason: "network_error" }, { status: 202, headers });
  }
}
