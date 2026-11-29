import { googleOAuthConfig } from "@/lib/google-oauth";

export async function GET() {
  return Response.json(
    { configured: googleOAuthConfig().configured },
    { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
  );
}
