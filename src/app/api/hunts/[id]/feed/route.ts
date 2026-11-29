const HUNT_ID = /^hunt_[a-f0-9]{24}$/;
const TOKEN = /^[a-f0-9]{32,64}$/i;

function resolveApiOrigin(): string | null {
  const configured = String(process.env.PROPERTY_API_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") return null;
  return "http://127.0.0.1:3000";
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  if (!HUNT_ID.test(id || "")) {
    return Response.json({ error: "Invalid hunt id" }, { status: 400 });
  }
  const url = new URL(request.url);
  const token = String(url.searchParams.get("token") || "").trim();
  if (!TOKEN.test(token)) {
    return Response.json({ error: "Valid feed token required" }, { status: 401 });
  }

  const origin = resolveApiOrigin();
  if (!origin) {
    return Response.json({ error: "API origin unavailable" }, { status: 503 });
  }

  try {
    const upstream = await fetch(
      `${origin}/api/hunts/${encodeURIComponent(id)}/feed?token=${encodeURIComponent(token)}`,
      {
        headers: { Accept: "application/atom+xml, application/xml, text/xml" },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      },
    );
    const bodyText = await upstream.text();
    if (!upstream.ok) {
      return new Response(bodyText, {
        status: upstream.status,
        headers: {
          "Content-Type": upstream.headers.get("content-type") || "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    return new Response(bodyText, {
      status: 200,
      headers: {
        "Content-Type": "application/atom+xml; charset=utf-8",
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return Response.json({ error: "Hunt feed unavailable" }, { status: 503 });
  }
}
