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
  if (Number(request.headers.get("content-length")) > 8192) {
    return Response.json({ error: "Request body too large" }, { status: 413, headers: responseHeaders });
  }
  const rate = checkFormRateLimit("contact", { key: rateLimitKey("contact", request) });
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many contact submissions. Retry later." },
      { status: 429, headers: { ...responseHeaders, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }
  let body: { name?: unknown; email?: unknown; company?: unknown; message?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: responseHeaders });
  }
  const name = sanitize(body.name, 200);
  const email = sanitize(body.email, 320);
  const company = sanitize(body.company, 200);
  const message = sanitize(body.message, 5000);
  if (!name || name.length > 200) {
    return Response.json({ error: "Name is required (max 200 characters)" }, { status: 400, headers: responseHeaders });
  }
  if (!email || email.length > 320 || !email.includes("@")) {
    return Response.json({ error: "A valid email is required" }, { status: 400, headers: responseHeaders });
  }
  if (!message || message.length > 5000) {
    return Response.json({ error: "Message is required (max 5000 characters)" }, { status: 400, headers: responseHeaders });
  }

  const result = await persistFormSubmission("contact", { name, email, company, message });
  if (!result.ok) {
    return Response.json({ error: "The message could not be stored or delivered. Please try again later." }, { status: 503, headers: responseHeaders });
  }
  return Response.json(
    {
      ok: true,
      queued: true,
      delivery: result.delivery,
      message: result.delivery === "sent" || result.delivery === "forwarded"
        ? "Message accepted."
        : "Thanks, your message is saved. We can't send an email confirmation right now, so a reply may take a while.",
    },
    { status: 202, headers: responseHeaders }
  );
}
