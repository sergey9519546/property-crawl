'use strict';

const {
  evaluateStreetCandidate,
  rankStreetCandidates,
  bearingDegrees,
} = require('./camera-geometry');

const ORIGIN = 'https://api.kartaview.org';
const CDN_HOST_RE = /^https:\/\/cdn\.kartaview\.org\//i;
const MAX_BYTES = 1_000_000;

function strictNumber(v, min, max, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new TypeError(`KartaView ${name} must be a finite number`);
  }
  return v;
}

function integer(v, d, max, name) {
  if (v == null) return d;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) {
    throw new RangeError(`KartaView ${name} must be between 1 and ${max}`);
  }
  return v;
}

function distanceMeters(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const dlat = rad(b.lat - a.lat);
  const dlng = rad(b.lng - a.lng);
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dlng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function normalizeCandidate(item, target, radius) {
  if (!item || typeof item !== 'object') return null;
  if (String(item.status || '').toLowerCase() !== 'active') return null;
  if (String(item.visibility || 'public').toLowerCase() !== 'public') return null;
  const pictureId = item.id != null ? String(item.id).trim() : '';
  const lat = Number(item.lat);
  const lng = Number(item.lng);
  if (!pictureId || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  const thumbUrl = [item.imageLthUrl, item.imageProcUrl, item.imageThUrl]
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .find((u) => CDN_HOST_RE.test(u));
  if (!thumbUrl) return null;

  const meters = distanceMeters(target, { lat, lng });
  if (meters > radius) return null;

  const rawHeading = Number(item.heading);
  const azimuth = Number.isFinite(rawHeading) && rawHeading >= 0 && rawHeading <= 360 ? rawHeading : null;
  const is360 = String(item.projection || '').toUpperCase() === 'EQUIRECTANGULAR' || Number(item.fieldOfView) === 360;
  const geomEval = evaluateStreetCandidate({ lat, lng, is360, azimuth }, target, { radiusMeters: radius });
  if (!is360 && azimuth !== null && !geomEval.ok) {
    if (geomEval.reason === 'directional_facing_away' || geomEval.reason === 'directional_too_far') {
      return null;
    }
  }
  const targetHeading = geomEval.targetHeading ?? (meters >= 0.5 ? Math.round(bearingDegrees(lat, lng, target.lat, target.lng)) : null);
  const seqId = item.sequenceId ? encodeURIComponent(String(item.sequenceId)) : null;
  const seqIdx = item.sequenceIndex != null ? encodeURIComponent(String(item.sequenceIndex)) : '0';
  const sourcePage = seqId ? `https://kartaview.org/details/${seqId}/${seqIdx}` : 'https://kartaview.org/';
  const shotDateRaw = typeof item.shotDate === 'string' ? item.shotDate.replace(' ', 'T') + 'Z' : item.dateAdded;
  const capturedAt = shotDateRaw && Number.isFinite(Date.parse(shotDateRaw))
    ? new Date(shotDateRaw).toISOString()
    : null;

  return {
    provider: 'kartaview',
    pictureId,
    collectionId: seqId || pictureId,
    location: { lat, lng },
    distanceMeters: Number(meters.toFixed(1)),
    capturedAt,
    azimuth,
    targetHeading,
    angularErrorDeg: geomEval.angularErrorDeg,
    orientationVerified: geomEval.ok,
    is360,
    mediaType: is360 ? 'panorama_360' : 'directional_sequence',
    license: {
      id: 'CC-BY-SA-4.0',
      url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      displayApproved: true,
    },
    attribution: {
      provider: 'KartaView',
      producer: 'KartaView Community',
    },
    sourcePage,
    thumbUrl,
  };
}

async function lookupKartaView(coordinates, options = {}) {
  if (!coordinates || typeof coordinates !== 'object') {
    throw new TypeError('KartaView coordinates must be an object');
  }
  const lat = strictNumber(coordinates.lat, -90, 90, 'lat');
  const lng = strictNumber(coordinates.lng, -180, 180, 'lng');
  const radiusMeters = integer(options.radiusMeters, 150, 2000, 'radiusMeters');
  const limit = integer(options.limit, 10, 50, 'limit');
  const timeoutMs = integer(options.timeoutMs, 8000, 30000, 'timeoutMs');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is required for KartaView');
  }

  const cacheKey = `kv:${lat.toFixed(5)},${lng.toFixed(5)}:${radiusMeters}`;
  if (options.cache && typeof options.cache.get === 'function') {
    const cached = options.cache.get(cacheKey);
    if (cached) return cached;
  }

  const url = new URL('/2.0/photo/', ORIGIN);
  url.searchParams.set('lat', String(lat));
  url.searchParams.set('lng', String(lng));
  url.searchParams.set('radius', String(radiusMeters));

  const response = await fetchImpl(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!response || !response.ok) {
    throw new Error(`KartaView upstream HTTP ${response?.status || 'error'}`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES * 2) {
    throw new Error('KartaView response exceeded byte limit');
  }
  const payload = JSON.parse(text);
  const rows = Array.isArray(payload?.result?.data) ? payload.result.data : [];
  const normalized = [];
  for (const row of rows.slice(0, 60)) {
    const c = normalizeCandidate(row, { lat, lng }, radiusMeters);
    if (c) normalized.push(c);
  }
  const ranked = rankStreetCandidates(
    normalized.map((c) => ({ ...c, lat: c.location.lat, lng: c.location.lng })),
    { lat, lng },
    { radiusMeters },
  ).map(({ lat: _lat, lng: _lng, ...rest }) => rest).slice(0, limit);
  const panoramicMetadata = ranked.filter((c) => c.is360);
  const directionalSequences = ranked.filter((c) => !c.is360);
  const candidate = ranked[0] || null;
  const result = {
    ok: true,
    provider: 'kartaview',
    candidate,
    panoramicMetadata,
    directionalSequences,
    reason: candidate ? 'ok' : 'no_kartaview_imagery_within_radius',
    queriedRadiusMeters: radiusMeters,
  };
  if (options.cache && typeof options.cache.set === 'function') {
    options.cache.set(cacheKey, result);
  }
  return result;
}

module.exports = {
  ORIGIN,
  lookupKartaView,
  normalizeCandidate,
};
