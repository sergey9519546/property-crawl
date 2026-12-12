'use strict';
const db = require('../db/client');
const { evaluateOpportunitySignals } = require('../intelligence/signals');
const { loadObservationsForRecord, updateTriagePriority } = require('../db/observations-persistence');
const { isWorkspaceAuthorized } = require('../security/workspace-identity');

function createPropertySignalsHandler(dependencies = {}) {
  const database = dependencies.database || db;
  const readDbHistory = dependencies.loadObservationsForRecord || loadObservationsForRecord;
  const persistTriagePriority = dependencies.persistTriagePriority
    || ((client, listingId, priority) => updateTriagePriority(client.pool, listingId, priority));
  const isAuthorized = dependencies.isAuthorized || ((req) => isWorkspaceAuthorized(req));

  return async function handlePropertySignals(req, res) {
    res.setHeader('Cache-Control', req.method === 'GET' ? 'public, max-age=60, s-maxage=300' : 'no-store');
    if (!['GET', 'POST'].includes(req.method)) {
      return res.status(405).json({ error: 'Use GET or POST to evaluate property opportunity signals' });
    }

    const url = new URL(req.url, 'http://localhost');
    const id = req.method === 'GET' ? url.searchParams.get('listingId') : req.body?.listingId;
    if (typeof id !== 'string' || !id.trim() || id.length > 160) {
      return res.status(400).json({ error: 'A listing ID is required' });
    }

    try {
      const listing = await database.getListingById(id);
      if (!listing) return res.status(404).json({ error: 'Listing not found' });

      let observations = { records: {}, signals: [] };
      // A store that cannot be read is not the same as a store with no
      // history. Sibling routes (source-network, property-intelligence,
      // workspace) all report this; swallowing it here would let the
      // evaluation assert "no bid reduction observed" without ever looking.
      let historyUnavailable = false;
      // Postgres is the only observation history (migrations 025 + 027); the
      // retired file store has no successor fallback, so without a reachable
      // database the evaluation says historyUnavailable instead of asserting
      // a negative it never checked.
      if (database.isPg && database.pool) {
        try {
          observations = await readDbHistory(database.pool, listing);
        } catch (error) {
          console.warn('[Property Signals] PostgreSQL observation history unavailable:', error.message);
          historyUnavailable = true;
        }
      } else {
        historyUnavailable = true;
      }

      const evaluation = evaluateOpportunitySignals(listing, { observations, historyUnavailable });

      // Write-through refresh of the persisted triage_priority (migration
      // 025). The score is recomputed on every evaluation, so persisting the
      // just-computed value keeps the column current exactly when it was
      // produced. A score computed over an unreadable history is a degraded
      // view, not a fact about the listing, and is never persisted.
      // Persisting is a state mutation: only an authenticated operator request
      // may refresh the persisted triage_priority. Anonymous callers still
      // receive the full evaluation, but an unauthenticated GET/POST must not
      // be able to poison ranking. The scraper scheduler
      // (recomputeTriageForListings) refreshes the column server-side when
      // evidence changes, so this gate does not starve it.
      if (!historyUnavailable && database.isPg && database.pool && isAuthorized(req)) {
        try {
          await persistTriagePriority(database, id, evaluation.triagePriority);
        } catch (error) {
          console.warn('[Property Signals] triage_priority was not persisted:', error.message);
        }
      }

      return res.json(evaluation);
    } catch (error) {
      console.error('[Property Signals]', error.message);
      return res.status(503).json({ error: 'Opportunity signal evaluation is temporarily unavailable.' });
    }
  };
}

module.exports = createPropertySignalsHandler();
module.exports.createPropertySignalsHandler = createPropertySignalsHandler;
