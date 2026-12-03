'use strict';

/**
 * Single source of truth for "nominal starting bid" (teaser bid) detection.
 *
 * Auction platforms publish a token opening amount (e.g. $1 / $100 / $1,001) as
 * a placeholder when the lender reserve / upset price is undisclosed. Treating
 * such an amount as a real bid produces a nonsense ~99% discount, so every layer
 * (ingest scoring, signals, catch text, and the UI banners/simulator) must agree
 * on one rule. This module is pure and dependency-free so both `server/` (CJS)
 * and `src/` (via the `@server/*` alias) can import it.
 *
 * Rule: a positive bid at or below NOMINAL_BID_MAX is nominal when every known
 * value reference (publisher valuation midpoint, assessed value) is at or above
 * NOMINAL_VALUATION_FLOOR. On a cheap property (< floor) a small bid can be a
 * real opening price, so it is NOT treated as a placeholder.
 */

const NOMINAL_BID_MAX = 5000;
const NOMINAL_VALUATION_FLOOR = 15000;

function finitePositive(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {unknown} bid - published opening bid
 * @param {unknown} [valuation] - publisher valuation (mid / estHigh / estLow / assessor market comparison)
 * @param {unknown} [assessed] - assessed value
 * @returns {boolean}
 */
function isNominalStartingBid(bid, valuation = null, assessed = null) {
  const b = finitePositive(bid);
  if (b === null || b > NOMINAL_BID_MAX) return false;
  const v = finitePositive(valuation);
  if (v !== null && v < NOMINAL_VALUATION_FLOOR) return false;
  const a = finitePositive(assessed);
  if (a !== null && a < NOMINAL_VALUATION_FLOOR) return false;
  return true;
}

/**
 * Publisher-supported valuation for a listing-like record: stored mid, else the
 * estLow/estHigh midpoint, else estHigh, else estLow. Never imputed.
 * @param {{ mid?: unknown, estLow?: unknown, estHigh?: unknown }} listing
 * @returns {number|null}
 */
function publisherValuationOf(listing) {
  const rec = listing && typeof listing === 'object' ? listing : {};
  const low = finitePositive(rec.estLow);
  const high = finitePositive(rec.estHigh);
  const midpoint = low !== null && high !== null && high >= low ? (low + high) / 2 : null;
  return finitePositive(rec.mid) ?? midpoint ?? high ?? low;
}

/**
 * SQL predicate that is TRUE when a bid is NOT a nominal placeholder — the
 * exact SQL mirror of isNominalStartingBid(), generated from the same constants
 * so the Postgres persistence/sort paths can never drift from the JS rule.
 * @param {{ bid: string, valuation?: string, assessed?: string }} exprs - SQL expressions
 * @returns {string} SQL boolean expression
 */
function notNominalBidSql({ bid, valuation = null, assessed = null }) {
  const parts = [`(${bid}) > ${NOMINAL_BID_MAX}`];
  if (valuation) parts.push(`((${valuation}) IS NOT NULL AND (${valuation}) < ${NOMINAL_VALUATION_FLOOR})`);
  if (assessed) parts.push(`((${assessed}) IS NOT NULL AND (${assessed}) > 0 AND (${assessed}) < ${NOMINAL_VALUATION_FLOOR})`);
  return `(${parts.join(' OR ')})`;
}

module.exports = {
  NOMINAL_BID_MAX,
  NOMINAL_VALUATION_FLOOR,
  isNominalStartingBid,
  publisherValuationOf,
  notNominalBidSql,
};
