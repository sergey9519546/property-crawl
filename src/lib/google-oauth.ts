import "server-only";

import { cookieIsSecure, workspaceSessionConfiguration } from "@/lib/workspace-session";
import {
  GOOGLE_OAUTH_COOKIE,
  GOOGLE_OAUTH_TTL_SECONDS,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  generatePkcePair,
  googleOAuthConfig,
  sanitizeReturnTo,
  sanitizeTier,
  signOAuthState,
  timingSafeStateMatch,
  verifyOAuthState,
} from "@server/accounts/google-oauth";

export {
  GOOGLE_OAUTH_COOKIE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  generatePkcePair,
  googleOAuthConfig,
  sanitizeReturnTo,
  sanitizeTier,
  timingSafeStateMatch,
};

export function oauthStateSecret(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.WORKSPACE_SESSION_SECRET || "").trim();
  if (explicit) return explicit;
  return workspaceSessionConfiguration(env).credential;
}

export function signGoogleOAuthCookie(
  payload: { state: string; verifier: string; returnTo?: string; tier?: string },
  env?: NodeJS.ProcessEnv,
) {
  return signOAuthState(payload, oauthStateSecret(env));
}

export function verifyGoogleOAuthCookie(cookieValue: string | undefined, env?: NodeJS.ProcessEnv) {
  return verifyOAuthState(cookieValue, oauthStateSecret(env));
}

export function readGoogleOAuthCookie(request: Request): string {
  const header = request.headers.get("cookie") || "";
  const prefix = `${GOOGLE_OAUTH_COOKIE}=`;
  const hit = header
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}

export function serializeGoogleOAuthCookie(value: string, request: Request) {
  return `${GOOGLE_OAUTH_COOKIE}=${value}; Path=/api/account/google; HttpOnly; SameSite=Lax; Max-Age=${GOOGLE_OAUTH_TTL_SECONDS}${cookieIsSecure(request) ? "; Secure" : ""}`;
}

export function clearGoogleOAuthCookie(request: Request) {
  return `${GOOGLE_OAUTH_COOKIE}=; Path=/api/account/google; HttpOnly; SameSite=Lax; Max-Age=0${cookieIsSecure(request) ? "; Secure" : ""}`;
}
