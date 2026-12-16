'use strict';

// server/routes/watchlist-comps.js
//
// GET /api/watchlist/:listingId/comps — surface the most comparable
// active listings for a saved watchlist record. Read-only, no auth
// (comps are public analytics); calls into
// server/intelligence/watchlist-comps.js.
//
// Query params:
//   radiusKm    — proximity radius (1..50, default 8)
//   sqftBand    — ± band as fraction (0.05..1, default 0.30)
//   maxAgeDays  — ignore candidates older than N days (1..730, default 365)
//   limit       — cap on returned comps (1..50, default 8)

const db = require('../db/client');
const { scanAllListings } = require('../db/listings-scan');
const { findWatchlistComps } = require('../intelligence/watchlist-comps');

function boundedInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

function boundedFloat(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

// Comps are chosen from the pool by proximity and similarity, so a fixed-size
// slice does not merely under-report -- it changes which listings can be
// returned. A comparable property that happens to sit on row 1,400 of the
// store was previously invisible no matter how close it was.
async function loadTargetAndPool(listingId, database = db, options = {}) {
  const target = await database.getListingById(listingId);
  if (!target) return { error: { status: 404, body: { error: 'listing_not_found', listingId } } };
  if (database.isPg && typeof database.getCompsCandidatesNative === 'function') {
    const candidates = await database.getCompsCandidatesNative(target, options);
    return { target, pool: candidates.pool };
  }
  const { pool } = await scanAllListings(database, { summary: true });
  return { target, pool };
}

function createWatchlistCompsHandler(dependencies = {}) {
  const database = dependencies.database || db;
  const now = typeof dependencies.now === 'function'
    ? dependencies.now
    : (dependencies.now ? () => dependencies.now : () => Date.now());

  return async function handleWatchlistComps(req, res, urlInput) {
    if (String(req?.method || '').toUpperCase() !== 'GET') {
      res.statusCode = 405;
      res.setHeader('Allow', 'GET');
      return res.json({ error: 'method_not_allowed' });
    }

    const url = urlInput instanceof URL ? urlInput : new URL(req.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    // Path shape: /api/watchlist/:listingId/comps
    let listingId = '';
    try {
      listingId = decodeURIComponent(segments[2] || '').trim();
    } catch {
      return res.status(400).json({ error: 'invalid_listing_id' });
    }
    const action = segments[3];
    if (segments.length !== 4 || !listingId || action !== 'comps') {
      return res.status(404).json({ error: 'not_found' });
    }

    const radiusKm = boundedFloat(url.searchParams.get('radiusKm'), 8, 0.5, 50);
    const sqftBand = boundedFloat(url.searchParams.get('sqftBand'), 0.30, 0.05, 1);
    const maxAgeDays = boundedInt(url.searchParams.get('maxAgeDays'), 365, 1, 730);
    const limit = boundedInt(url.searchParams.get('limit'), 8, 1, 50);

    const loaded = await loadTargetAndPool(listingId, database, { radiusKm, maxAgeDays });
    if (loaded.error) return res.status(loaded.error.status).json(loaded.error.body);

    const result = findWatchlistComps(loaded.target, loaded.pool, {
      radiusKm,
      sqftBand,
      maxAgeDays,
      limit,
      nowMs: now()
    });

    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=43200');
    return res.json({
      schema: 'property-crawl.watchlist-comps/v1',
      targetId: listingId,
      radiusKm,
      sqftBand,
      maxAgeDays,
      limit,
      comps: result.comps.map((c) => ({
        listing: c.listing,
        distanceKm: c.distanceKm === null ? null : Number(c.distanceKm.toFixed(3)),
        score: c.score
      })),
      stats: result.stats,
      reason: result.reason || null
    });
  };
}

module.exports = {
  createWatchlistCompsHandler,
  loadTargetAndPool
};