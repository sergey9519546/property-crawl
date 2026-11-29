// Hard-budgeted Cloudflare Browser Rendering helpers for Workers Free tier.
// Zero runtime npm dependencies so worker.js remains directly testable in Node.js (`node --test`).

export const DAILY_FREE_BROWSER_BUDGET_MS = 480_000; // 8 min/day safety buffer below 10 min/day free tier
export const MAX_SINGLE_RENDER_MS = 20_000;

function isPrivateOrReservedIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved (including 255.255.255.255)
  return false;
}

function isBlockedIpLiteral(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return true;

  // IPv4 literal (URL() normalizes decimal/octal/hex IPv4 to dotted-quad)
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    return isPrivateOrReservedIpv4Octets(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  // IPv6 literal wrapped in brackets by URL()
  if (host.startsWith('[') && host.endsWith(']')) {
    const ip6 = host.slice(1, -1).split('%')[0].toLowerCase();
    if (ip6 === '::' || ip6 === '::1') return true;
    // ULA fc00::/7 (fc00..fdff)
    if (/^f[cd][0-9a-f]{2}:/i.test(ip6) || /^f[cd][0-9a-f]{2}$/i.test(ip6)) return true;
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/i.test(ip6) || /^fe[89ab][0-9a-f]$/i.test(ip6)) return true;

    // IPv4-mapped IPv6: ::ffff:a.b.c.d or ::ffff:xxxx:yyyy (URL() normalizes to hex groups)
    const mappedHex = ip6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    const mappedDot = ip6.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedDot) {
      return isPrivateOrReservedIpv4Octets(
        Number(mappedDot[1]),
        Number(mappedDot[2]),
        Number(mappedDot[3]),
        Number(mappedDot[4]),
      );
    }
  }

  return false;
}

export function validateBrowserRenderUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'URL is required' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return { ok: false, error: 'Local or internal hostnames are not allowed' };
  }

  if (isBlockedIpLiteral(hostname)) {
    return { ok: false, error: 'Private or reserved IP literals are not allowed' };
  }

  return { ok: true, url: parsed.toString() };
}

export async function renderPublicPage(env, { url, timeoutMs = 15_000, maxChars = 200_000 } = {}) {
  const validated = validateBrowserRenderUrl(url);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }
  if (!env?.BROWSER) {
    return { ok: false, status: 503, error: 'browser_binding_unavailable' };
  }

  const parsedTimeout = Number(timeoutMs);
  const clampedTimeout = Math.min(
    MAX_SINGLE_RENDER_MS,
    Math.max(1, Number.isFinite(parsedTimeout) ? parsedTimeout : 15_000),
  );
  const parsedMaxChars = Number(maxChars);
  const clampedMaxChars = Math.max(1, Number.isFinite(parsedMaxChars) ? Math.floor(parsedMaxChars) : 200_000);

  const startedAt = Date.now();
  try {
    let text = '';
    let status = 200;
    let ok = true;

    if (typeof env.BROWSER.render === 'function') {
      const rendered = await env.BROWSER.render({
        url: validated.url,
        waitUntil: 'domcontentloaded',
        timeoutMs: clampedTimeout,
      });
      if (rendered instanceof Response) {
        status = rendered.status;
        ok = rendered.ok;
        text = await rendered.text();
      } else if (typeof rendered === 'string') {
        text = rendered;
      } else if (rendered && typeof rendered === 'object') {
        status = Number.isFinite(Number(rendered.status)) ? Number(rendered.status) : 200;
        ok = typeof rendered.ok === 'boolean' ? rendered.ok : status >= 200 && status < 300;
        text = String(rendered.html ?? rendered.content ?? '');
      }
    } else if (typeof env.BROWSER.fetch === 'function') {
      const res = await env.BROWSER.fetch('https://browser.internal/content', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: validated.url, waitUntil: 'domcontentloaded' }),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(clampedTimeout) : undefined,
      });
      status = res.status;
      ok = res.ok;
      text = await res.text();
    } else {
      return { ok: false, status: 503, error: 'browser_binding_unavailable' };
    }

    return {
      ok,
      status,
      url: validated.url,
      html: text.slice(0, clampedMaxChars),
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const isTimeout = err && typeof err === 'object' && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      url: validated.url,
      html: '',
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
    };
  }
}
