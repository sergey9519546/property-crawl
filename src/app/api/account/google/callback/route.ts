import { appOrigin } from "@/lib/app-origin";
import {
  clearGoogleOAuthCookie,
  exchangeGoogleCode,
  googleOAuthConfig,
  readGoogleOAuthCookie,
  timingSafeStateMatch,
  verifyGoogleOAuthCookie,
} from "@/lib/google-oauth";
import { accountsApi, issueMemberSession, serializeMemberSession, type MemberAccount } from "@/lib/member-account";

function redirectWithClearedOAuth(destination: string, request: Request, memberCookie?: string) {
  const headers = new Headers({
    Location: destination,
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", clearGoogleOAuthCookie(request));
  if (memberCookie) {
    headers.append("Set-Cookie", memberCookie);
  }
  return new Response(null, { status: 302, headers });
}

export async function GET(request: Request) {
  const origin = appOrigin(request) || new URL(request.url).origin;
  const url = new URL(request.url);
  const errorParam = url.searchParams.get("error");
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";

  if (errorParam) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=cancelled`, request);
  }
  if (!code || !state) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=invalid_request`, request);
  }

  const config = googleOAuthConfig();
  if (!config.configured) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=unavailable`, request);
  }

  const stored = verifyGoogleOAuthCookie(readGoogleOAuthCookie(request));
  if (!stored || !timingSafeStateMatch(state, stored.state)) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=invalid_state`, request);
  }

  let profile: { subject: string; email: string; emailVerified: boolean };
  try {
    profile = await exchangeGoogleCode({
      code,
      codeVerifier: stored.verifier,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: `${origin}/api/account/google/callback`,
    });
  } catch {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=exchange_failed`, request);
  }

  const linked = await accountsApi<{ account?: MemberAccount; created?: boolean; error?: string }>(
    "/oauth-login",
    {
      method: "POST",
      body: {
        provider: "google",
        subject: profile.subject,
        email: profile.email,
        emailVerified: profile.emailVerified,
      },
    },
  );
  const account = linked.data.account;
  if (!linked.ok || !account) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=account_unavailable`, request);
  }

  const session = issueMemberSession(account.id, Date.now(), process.env, {
    sessionVersion: account.sessionVersion,
    reauthAt: Date.now(),
  });
  if (!session) {
    return redirectWithClearedOAuth(`${origin}/sign-in?oauthError=unavailable`, request);
  }

  const destination = stored.returnTo || (stored.tier ? `/account?tier=${stored.tier}` : "/account");
  return redirectWithClearedOAuth(
    `${origin}${destination}`,
    request,
    serializeMemberSession(session, request),
  );
}
