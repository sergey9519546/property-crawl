#!/usr/bin/env node
'use strict';

/**
 * 1-Command Resend Domain + Cloudflare DNS Provisioner
 *
 * Registers `perfectproperty.bid` in Resend, upserts the exact SPF/DKIM DNS
 * records in Cloudflare DNS, and triggers Resend domain verification.
 *
 * Required env:
 *   RESEND_API_KEY
 *   CLOUDFLARE_API_TOKEN
 * Optional env:
 *   CLOUDFLARE_ZONE_ID (defaults to perfectproperty.bid zone)
 *   RESEND_DOMAIN      (defaults to perfectproperty.bid)
 */

const ZONE_ID = String(process.env.CLOUDFLARE_ZONE_ID || '3dc3386071b0e0ebfe803b9f4027e019').trim();
const DOMAIN = String(process.env.RESEND_DOMAIN || 'perfectproperty.bid').trim();
const RESEND_KEY = String(process.env.RESEND_API_KEY || '').trim();
const CF_TOKEN = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();

if (!RESEND_KEY || !CF_TOKEN) {
  console.error('Missing required env vars: RESEND_API_KEY and CLOUDFLARE_API_TOKEN');
  process.exit(1);
}

async function resendReq(method, path, body) {
  const res = await fetch(`https://api.resend.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${RESEND_KEY}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${method} ${path} HTTP ${res.status}: ${json?.message || JSON.stringify(json)}`);
  return json;
}

async function cfReq(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${CF_TOKEN}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(`Cloudflare ${method} ${path} failed: ${JSON.stringify(json?.errors || json)}`);
  }
  return json.result;
}

async function main() {
  const list = await resendReq('GET', '/domains');
  let domain = (list?.data || []).find((d) => String(d.name || '').toLowerCase() === DOMAIN.toLowerCase());
  if (!domain) {
    domain = await resendReq('POST', '/domains', { name: DOMAIN, region: 'us-east-1' });
  }
  const detail = await resendReq('GET', `/domains/${domain.id}`);
  const records = Array.isArray(detail?.records) ? detail.records : [];

  for (const rec of records) {
    const fqdn = rec.name.endsWith(DOMAIN) ? rec.name : `${rec.name}.${DOMAIN}`;
    const existing = await cfReq('GET', `/zones/${ZONE_ID}/dns_records?type=${encodeURIComponent(rec.type)}&name=${encodeURIComponent(fqdn)}`);
    const payload = {
      type: rec.type,
      name: fqdn,
      content: rec.value,
      ttl: 1,
      ...(rec.priority != null ? { priority: Number(rec.priority) } : {}),
    };
    if (Array.isArray(existing) && existing.length > 0) {
      await cfReq('PUT', `/zones/${ZONE_ID}/dns_records/${existing[0].id}`, payload);
      console.log(`updated ${rec.type} ${fqdn}`);
    } else {
      await cfReq('POST', `/zones/${ZONE_ID}/dns_records`, payload);
      console.log(`created ${rec.type} ${fqdn}`);
    }
  }

  const verified = await resendReq('POST', `/domains/${domain.id}/verify`);
  console.log(JSON.stringify({ domain: DOMAIN, id: domain.id, status: verified?.status || detail?.status }));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
