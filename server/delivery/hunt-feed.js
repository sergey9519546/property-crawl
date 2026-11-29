'use strict';

// Signed Atom 1.0 feed generator for saved hunts so investors can subscribe
// via any RSS/Atom reader, Slack RSS, or IFTTT without needing outbound email.

const crypto = require('node:crypto');
const { getCanonicalOrigin } = require('../app-origin');

function resolveFeedSigningSecret(env = process.env) {
  return String(
    env.HUNT_FEED_SECRET
    || env.WORKSPACE_SESSION_SECRET
    || env.SCRAPER_ADMIN_TOKEN
    || env.PROPERTY_OPERATOR_SECRET
    || '',
  ).trim();
}

function signHuntFeedToken(huntId, secret) {
  const key = String(secret || '').trim();
  if (!key || !huntId) return '';
  return crypto
    .createHmac('sha256', key)
    .update(`feed:${String(huntId)}`)
    .digest('hex')
    .slice(0, 32);
}

function verifyHuntFeedToken(huntId, token, secret) {
  const presented = typeof token === 'string' ? token.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{32,64}$/.test(presented)) return false;
  const expected = signHuntFeedToken(huntId, secret);
  if (!expected) return false;
  const a = Buffer.from(presented.slice(0, expected.length), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || presented.length !== expected.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function escapeXml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderHuntAtomXml({ hunt, events = [], origin, feedUrl } = {}) {
  const appOrigin = getCanonicalOrigin(origin);
  const huntId = String(hunt?.id || 'hunt');
  const huntName = String(hunt?.name || hunt?.label || 'Saved Hunt');
  const updatedIso = events?.[0]?.observedAt
    || hunt?.updatedAt
    || hunt?.createdAt
    || new Date().toISOString();
  const selfHref = feedUrl || `${appOrigin}/api/hunts/${encodeURIComponent(huntId)}/feed`;

  const entries = (Array.isArray(events) ? events.slice(0, 50) : []).map((ev) => {
    const listingId = ev?.listingId ? String(ev.listingId) : '';
    const link = listingId
      ? `${appOrigin}/listings/${encodeURIComponent(listingId)}`
      : (ev?.sourceUrl || `${appOrigin}/hunts`);
    const titlePrefix = ev?.type === 'material_change' ? 'Changed' : ev?.type === 'no_longer_matches' ? 'Exited' : 'New match';
    const title = `${titlePrefix}: ${ev?.address || listingId || 'Listing'}`;
    const published = ev?.observedAt || updatedIso;
    const summary = ev?.message || `${titlePrefix} observed on ${ev?.sourceId || 'source'}.`;
    const entryId = `urn:perfectproperty:hunt:${huntId}:event:${ev?.id || `${listingId}:${published}`}`;

    return [
      '  <entry>',
      `    <id>${escapeXml(entryId)}</id>`,
      `    <title>${escapeXml(title)}</title>`,
      `    <link rel="alternate" href="${escapeXml(link)}" />`,
      `    <updated>${escapeXml(published)}</updated>`,
      `    <summary>${escapeXml(summary)}</summary>`,
      '  </entry>',
    ].join('\n');
  });

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>urn:perfectproperty:hunt:${escapeXml(huntId)}</id>`,
    `  <title>${escapeXml(`PerfectProperty Hunt — ${huntName}`)}</title>`,
    `  <updated>${escapeXml(updatedIso)}</updated>`,
    `  <link rel="self" href="${escapeXml(selfHref)}" />`,
    `  <link rel="alternate" href="${escapeXml(`${appOrigin}/hunts`)}" />`,
    ...entries,
    '</feed>',
  ].join('\n');
}

module.exports = {
  escapeXml,
  renderHuntAtomXml,
  resolveFeedSigningSecret,
  signHuntFeedToken,
  verifyHuntFeedToken,
};
