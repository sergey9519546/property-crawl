import { appOrigin } from "@/lib/app-origin";
import {
  buildGoogleAuthUrl,
  generatePkcePair,
  googleOAuthConfig,
  sanitizeReturnTo,
  sanitizeTier,
  serializeGoogleOAuthCookie,
  signGoogleOAuthCookie,
} from "@/lib/google-oauth";

export async function GET(request: Request) {
  const origin = appOrigin(request);
  const config = googleOAuthConfig();
  if (!origin || !config.configured) {
    return Response.redirect(new URL("/sign-in?oauthError=unavailable", request.url), 302);
  }

  const url = new URL(request.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"));
  const tier = sanitizeTier(url.searchParams.get("tier"));
  const { codeVerifier, codeChallenge, state } = generatePkcePair();
  const signedCookie = signGoogleOAuthCookie({
    state,
    verifier: codeVerifier,
    returnTo,
    tier,
  });
  if (!signedCookie) {
    return Response.redirect(new URL("/sign-in?oauthError=unavailable", origin), 302);
  }

  const redirectUri = `${origin}/api/account/google/callback`;
  const authUrl = buildGoogleAuthUrl({
    clientId: config.clientId,
    redirectUri,
    state,
    codeChallenge,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl,
      "Cache-Control": "no-store",
      "Set-Cookie": serializeGoogleOAuthCookie(signedCookie, request),
    },
  });
}
