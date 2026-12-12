import { persistFormSubmission, sanitize } from "@/lib/form-submissions";
import { checkFormRateLimit } from "@/lib/form-rate-limit";
import { rateLimitKey } from "@/lib/client-ip";

import { workspaceMutationAllowed } from "@/lib/workspace-session";

const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function isSameOriginMutation(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  if (!request.headers.get("origin")) return true;
  return workspaceMutationAllowed(request);
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) {
    return Response.json({ error: "Cross-origin form submission rejected" }, { status: 403, headers: responseHeaders });
  }
  if (Number(request.headers.get("content-length")) > 4096) {
    return Response.json({ error: "Request body too large" }, { status: 413, headers: responseHeaders });
  }
  const rate = checkFormRateLimit("newsletter", { key: rateLimitKey("newsletter", request) });
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many newsletter submissions. Retry later." },
      { status: 429, headers: { ...responseHeaders, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }
  let body: { email?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: responseHeaders });
  }
  const email = sanitize(body.email, 320).toLowerCase();
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: "A valid email is required" }, { status: 400, headers: responseHeaders });
  }

  const result = await persistFormSubmission("newsletter", { email });
  if (!result.ok) {
    return Response.json({ error: "The subscription could not be stored or delivered. Please try again later." }, { status: 503, headers: responseHeaders });
  }
  return Response.json(
    {
      ok: true,
      queued: true,
      delivery: result.delivery,
      message: result.delivery === "sent" || result.delivery === "forwarded"
        ? "Subscription accepted."
        : "Subscription saved. Operator email delivery is not configured yet.",
    },
    { status: 202, headers: responseHeaders }
  );
}
