import { checkFormRateLimit } from "@/lib/form-rate-limit";
import { accountsApi, currentMember, issueMemberSession, readMemberSessionPayload, serializeMemberSession, type MemberAccount } from "@/lib/member-account";
import { rateLimitKey } from "@/lib/client-ip";
import { workspaceMutationAllowed } from "@/lib/workspace-session";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export async function POST(request: Request) {
  if (!workspaceMutationAllowed(request)) {
    return Response.json({ error: "Same-origin request required" }, { status: 403, headers });
  }
  let body: { mode?: unknown; email?: unknown; password?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers });
  }
  const mode = body.mode === "register" ? "register" : "login";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: "A valid email is required" }, { status: 400, headers });
  }
  if (mode === "register" && (password.length < 8 || password.length > 128)) {
    return Response.json({ error: "Password must be between 8 and 128 characters" }, { status: 400, headers });
  }
  if (mode === "login" && (!password || password.length > 128)) {
    return Response.json({ error: "Invalid email or password" }, { status: 400, headers });
  }

  const perEmail = checkFormRateLimit("account-password", { key: email, maxPerWindow: 10 });
  const perIp = checkFormRateLimit("account-password", { key: rateLimitKey("account-password", request, "ip"), maxPerWindow: 30 });
  const global = checkFormRateLimit("account-password", { maxPerWindow: 300 });
  if (!perEmail.allowed || !perIp.allowed || !global.allowed) {
    const retry = Math.max(perEmail.retryAfterSeconds, perIp.retryAfterSeconds, global.retryAfterSeconds);
    return Response.json(
      { error: "Too many sign-in attempts. Retry later." },
      { status: 429, headers: { ...headers, "Retry-After": String(retry) } },
    );
  }

  const upstream = await accountsApi<{ account?: MemberAccount; error?: string }>(
    mode === "register" ? "/password-register" : "/password-login",
    { method: "POST", body: { email, password } },
  );
  const account = upstream.data.account;
  if (!upstream.ok || !account) {
    const status = [400, 401, 409].includes(upstream.status) ? upstream.status : 503;
    return Response.json(
      { error: upstream.data.error || "Sign-in is unavailable right now" },
      { status, headers },
    );
  }

  const session = issueMemberSession(account.id, Date.now(), process.env, { sessionVersion: account.sessionVersion, reauthAt: Date.now() });
  if (!session) {
    return Response.json({ error: "Sign-in is not configured" }, { status: 503, headers });
  }

  return Response.json(
    {
      signedIn: true,
      entitled: account.entitled,
      account: {
        email: account.email,
        billingTier: account.billingTier ?? null,
      },
    },
    {
      status: mode === "register" ? 201 : 200,
      headers: { ...headers, "Set-Cookie": serializeMemberSession(session, request) },
    },
  );
}

export async function PUT(request: Request) {
  if (!workspaceMutationAllowed(request)) {
    return Response.json({ error: "Same-origin request required" }, { status: 403, headers });
  }
  const member = await currentMember(request);
  if (!member) {
    return Response.json({ error: "Sign in to set or change your password" }, { status: 401, headers });
  }
  let body: { password?: unknown; currentPassword?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers });
  }
  const password = typeof body.password === "string" ? body.password : "";
  const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
  if (password.length < 8 || password.length > 128) {
    return Response.json({ error: "Password must be between 8 and 128 characters" }, { status: 400, headers });
  }
  const perAccount = checkFormRateLimit("account-password", { key: `set:${member.id}`, maxPerWindow: 10 });
  const perIp = checkFormRateLimit("account-password", { key: `set:${rateLimitKey("account-password", request, "ip")}`, maxPerWindow: 30 });
  if (!perAccount.allowed || !perIp.allowed) {
    const retry = Math.max(perAccount.retryAfterSeconds, perIp.retryAfterSeconds);
    return Response.json(
      { error: "Too many password updates. Retry later." },
      { status: 429, headers: { ...headers, "Retry-After": String(retry) } },
    );
  }
  const sessionPayload = readMemberSessionPayload(request);
  const recentReauth = Boolean(sessionPayload?.reauthAt && (Date.now() - sessionPayload.reauthAt) <= 15 * 60 * 1000);
  const upstream = await accountsApi<{ account?: MemberAccount; error?: string }>("/password-set", {
    method: "POST",
    body: { accountId: member.id, password, currentPassword, recentReauth, requireCurrentPassword: true },
  });
  if (!upstream.ok || !upstream.data.account) {
    const status = [400, 401, 404].includes(upstream.status) ? upstream.status : 503;
    return Response.json({ error: upstream.data.error || "Password update unavailable right now" }, { status, headers });
  }
  const rotatedSession = issueMemberSession(upstream.data.account.id, Date.now(), process.env, {
    sessionVersion: upstream.data.account.sessionVersion,
    reauthAt: Date.now(),
  });
  return Response.json(
    { updated: true },
    { status: 200, headers: rotatedSession ? { ...headers, "Set-Cookie": serializeMemberSession(rotatedSession, request) } : headers },
  );
}
