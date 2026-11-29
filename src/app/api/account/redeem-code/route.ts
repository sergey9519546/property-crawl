import { checkFormRateLimit } from "@/lib/form-rate-limit";
import { accountsApi, currentMember, type MemberAccount } from "@/lib/member-account";
import { rateLimitKey } from "@/lib/client-ip";
import { workspaceMutationAllowed } from "@/lib/workspace-session";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export async function POST(request: Request) {
  if (!workspaceMutationAllowed(request)) {
    return Response.json({ error: "Same-origin request required" }, { status: 403, headers });
  }
  const member = await currentMember(request);
  if (!member) {
    return Response.json({ error: "Sign in to redeem an access code" }, { status: 401, headers });
  }

  const perMember = checkFormRateLimit("account-redeem", { key: member.id, maxPerWindow: 10 });
  const perIp = checkFormRateLimit("account-redeem", { key: rateLimitKey("account-redeem", request, "ip"), maxPerWindow: 20 });
  if (!perMember.allowed || !perIp.allowed) {
    const retry = Math.max(perMember.retryAfterSeconds, perIp.retryAfterSeconds);
    return Response.json(
      { error: "Too many redemption attempts. Retry later." },
      { status: 429, headers: { ...headers, "Retry-After": String(retry) } },
    );
  }

  let body: { code?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers });
  }
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    return Response.json({ error: "Enter a valid access code (PP-PRO-XXXX-XXXX)" }, { status: 400, headers });
  }

  const redeemed = await accountsApi<{
    account?: MemberAccount;
    tier?: string;
    durationDays?: number;
    error?: string;
  }>("/access-codes/redeem", {
    method: "POST",
    body: { accountId: member.id, code },
  });

  if (!redeemed.ok || !redeemed.data.account) {
    const status = [400, 404, 409, 410].includes(redeemed.status) ? redeemed.status : 503;
    return Response.json(
      { error: redeemed.data.error || "Could not redeem access code" },
      { status, headers },
    );
  }

  return Response.json(
    {
      redeemed: true,
      tier: redeemed.data.tier || redeemed.data.account.billingTier || "pro",
      durationDays: redeemed.data.durationDays || 365,
      account: redeemed.data.account,
    },
    { status: 200, headers },
  );
}
