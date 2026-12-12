'use strict';

const db = require('../db/client');
const { scanAllListings } = require('../db/listings-scan');
const { presentedRunToken, tokensMatch } = require('./scrapers');
const hunts = require('../intelligence/hunts');
const discoveryQuery = require('../discovery/query');
const { notifyHuntWebhook, notifyHuntEmail } = require('../delivery/webhook-notify');
const { resolveFeedSigningSecret, signHuntFeedToken, verifyHuntFeedToken, renderHuntAtomXml } = require('../delivery/hunt-feed');
const { memberAccountId } = require('../security/workspace-identity');

const MEMBER_HUNT_LIMIT = 20;


function createHuntsHandler(dependencies = {}) {
  const database = dependencies.database || db;
  const env = dependencies.env || process.env;
  const filePath = dependencies.filePath;
  const now = () => typeof dependencies.now === 'function' ? dependencies.now() : dependencies.now;
  const discovery = dependencies.discoveryQuery || discoveryQuery;
  const explicitDurableStore = dependencies.durableStore || null;
  let lazyDurableStore = null;
  function getDurableStore() {
    if (explicitDurableStore) return explicitDurableStore;
    if (database.isPg && (database.pool?.query || typeof database.query === 'function')) {
      lazyDurableStore ||= require('../discovery/hunt-store').createPgHuntStore(database);
      return lazyDurableStore;
    }
    return null;
  }
  async function evaluateDurableInventory(durable, hunt) {
    let baseline = await durable.baseline(hunt.id);
    let evaluated = null;
    let cursor = null;
    const previousBaseline = baseline;
    const observedKeys = new Set();
    const initial = !baseline;
    const events = [];
    let topResults = [];
    const unsatisfiableByKey = new Map();
    const satisfiedKeys = new Set();
    const evaluatedAt = now() || new Date().toISOString();
    const counts = {
      inventory: 0, accepted: 0, rejected: 0, match: 0, unknown: 0, noMatch: 0,
      notObserved: 0, olderIgnored: 0, newMatch: 0, materialChange: 0, noLongerMatches: 0, evidenceUnknown: 0,
    };
    const baseQuery = discovery.queryFromUrl(new URL('http://localhost/api/listings?limit=1000'));
    do {
      const inventory = await discovery.search(database, { ...baseQuery, cursor });
      const page = inventory?.listings;
      if (!Array.isArray(page)) throw new Error('Listing inventory is unavailable');
      for (const listing of page) {
        const recordId = listing?.provenance?.recordId;
        if (listing?.source && recordId) observedKeys.add(hunts.identityKey(listing.source, String(recordId)));
      }
      evaluated = hunts.evaluateInventory(hunt, page, {
        now: evaluatedAt,
        previousBaseline: baseline,
        baselineLimit: Infinity,
        suppressEvents: initial,
      });
      baseline = evaluated.baseline;
      events.push(...evaluated.events);
      for (const [key, value] of Object.entries(evaluated.response.counts || {})) {
        if (!['notObserved', 'newMatch', 'materialChange', 'noLongerMatches', 'evidenceUnknown'].includes(key)) {
          counts[key] = (counts[key] || 0) + Number(value || 0);
        }
      }
      const pageUnsat = Array.isArray(evaluated.response.unsatisfiableCriteria)
        ? evaluated.response.unsatisfiableCriteria
        : [];
      const pageUnsatKeys = new Set();
      for (const item of pageUnsat) {
        const key = `${item.field}|${item.operator}|${hunts.canonicalJson(item.value ?? null)}`;
        pageUnsatKeys.add(key);
        if (!satisfiedKeys.has(key) && !unsatisfiableByKey.has(key)) {
          unsatisfiableByKey.set(key, item);
        }
      }
      if ((evaluated.response.counts?.accepted || 0) > 0) {
        for (const existingKey of [...unsatisfiableByKey.keys()]) {
          if (!pageUnsatKeys.has(existingKey)) {
            satisfiedKeys.add(existingKey);
            unsatisfiableByKey.delete(existingKey);
          }
        }
      }
      topResults = hunts.sortHuntResults([...topResults, ...(evaluated.response.results || [])]).slice(0, hunts.MAX_RETURNED_RESULTS);
      cursor = inventory.page?.nextCursor || null;
    } while (cursor);
    if (!evaluated) {
      evaluated = hunts.evaluateInventory(hunt, [], {
        now: evaluatedAt,
        previousBaseline: baseline,
        baselineLimit: Infinity,
        suppressEvents: initial,
      });
    }
    counts.notObserved = Object.keys(previousBaseline?.records || {}).filter((key) => !observedKeys.has(key)).length;
    counts.newMatch = events.filter((event) => event.type === 'new_match').length;
    counts.materialChange = events.filter((event) => event.type === 'material_change').length;
    counts.noLongerMatches = events.filter((event) => event.type === 'no_longer_matches').length;
    counts.evidenceUnknown = events.filter((event) => event.type === 'evaluation_unknown').length;
    const unsatisfiableCriteria = [...unsatisfiableByKey.values()];
    const unsatisfiableCriteriaNote = unsatisfiableCriteria.length
      ? 'One or more criteria could not be evaluated against any record in this inventory. A hunt with an unsatisfiable criterion cannot match, however often it runs.'
      : null;
    evaluated.events = events;
    evaluated.response = {
      ...evaluated.response,
      evaluatedAt,
      baselineCreated: initial,
      counts,
      results: topResults,
      resultsTruncated: counts.accepted + counts.rejected > topResults.length,
      unsatisfiableCriteria,
      unsatisfiableCriteriaNote,
      newEvents: events.slice(0, hunts.MAX_RETURNED_EVENTS),
      eventsTruncated: events.length > hunts.MAX_RETURNED_EVENTS,
    };
    return durable.saveEvaluation(hunt, evaluated);
  }

  return async function handleHunts(req, res, urlInput) {
    const url = urlInput instanceof URL ? urlInput : new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    const { resolveOperatorToken } = require('../security/operator-token');
    const configuredToken = resolveOperatorToken(env);
    const feedMatch = url.pathname.match(/^\/api\/hunts\/(hunt_[a-f0-9]{24})\/feed$/);
    if (feedMatch && req.method === 'GET') {
      const huntId = feedMatch[1];
      const feedSecret = resolveFeedSigningSecret(env) || configuredToken;
      const presentedFeedToken = url.searchParams.get('token') || '';
      const hasValidOperator = Boolean(configuredToken && tokensMatch(presentedRunToken(req), configuredToken));
      const hasValidFeedToken = Boolean(feedSecret && verifyHuntFeedToken(huntId, presentedFeedToken, feedSecret));
      if (!hasValidOperator && !hasValidFeedToken) {
        return res.status(401).json({ error: 'Valid feed token required' });
      }
      try {
        const durable = getDurableStore();
        const hunt = durable ? await durable.get(huntId) : hunts.getHunt(huntId, { filePath }).hunt;
        if (!hunt) return res.status(404).json({ error: 'Hunt was not found' });
        const recentEvents = durable
          ? await durable.events(huntId, 50)
          : hunts.listEvents(huntId, { limit: 50 }, { filePath });
        const xml = renderHuntAtomXml({
          hunt,
          events: recentEvents,
          origin: env.PUBLIC_APP_ORIGIN || undefined,
        });
        res.setHeader('Content-Type', 'application/atom+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'private, max-age=60');
        return res.status(200).send(xml);
      } catch (error) {
        if (error instanceof hunts.HuntError && error.code === 'HUNT_NOT_FOUND') {
          return res.status(404).json({ error: error.message, code: error.code });
        }
        console.error('[Saved Hunts Feed]', error.message);
        return res.status(503).json({ error: 'Saved hunt feed is temporarily unavailable.' });
      }
    }
    if (!configuredToken) return res.status(503).json({
      error: 'Saved hunts need SCRAPER_ADMIN_TOKEN on the API server.',
      requiredConfiguration: 'SCRAPER_ADMIN_TOKEN',
    });
    if (!tokensMatch(presentedRunToken(req), configuredToken)) {
      return res.status(401).json({ error: 'Source operator credential required' });
    }

    // A member sees and edits only their own hunts; the operator sees all.
    const owner = memberAccountId(req);
    const callerRole = String(req?.headers?.['x-pp-role'] || '').trim().toLowerCase();
    if (!owner && callerRole === 'viewer' && !['GET', 'HEAD'].includes(String(req?.method || 'GET').toUpperCase())) {
      return res.status(403).json({ error: 'Viewer role cannot modify saved hunts' });
    }
    if (req.headers['x-pp-account'] && !owner) return res.status(400).json({ error: 'Invalid member account' });
    const isAnalystScope = !owner && String(req.headers['x-pp-role'] || '').toLowerCase() === 'analyst';
    const visible = (hunt) => {
      if (owner) return Boolean(hunt && hunt.owner === owner);
      if (isAnalystScope) return !(hunt && hunt.owner);
      return true;
    };

    try {
      const durable = getDurableStore();
      const idMatch = url.pathname.match(/^\/api\/hunts\/(hunt_[a-f0-9]{24})(?:\/(events|evaluate))?$/);
      if ((owner || isAnalystScope) && idMatch) {
        const existing = durable ? await durable.get(idMatch[1]) : hunts.getHunt(idMatch[1], { filePath }).hunt;
        if (!visible(existing)) return res.status(404).json({ error: 'Hunt was not found' });
      }
      if (owner && url.pathname === '/api/hunts' && req.method === 'POST') {
        const { accountServiceFor, tierQuotas } = require('../accounts/store');
        let huntLimit = MEMBER_HUNT_LIMIT;
        try {
          const acct = await accountServiceFor(database).get(owner);
          if (acct) huntLimit = tierQuotas(acct.billingTier || 'pro').maxHunts;
        } catch (_) {}
        const mine = (durable ? await durable.list() : hunts.listHunts({ filePath })).filter(visible);
        if (mine.length >= huntLimit) return res.status(409).json({ error: `Members can keep up to ${huntLimit} hunts on this plan`, code: 'HUNT_LIMIT' });
      }
      if (durable) {
        if (url.pathname === '/api/hunts' && req.method === 'GET') return res.json({items:(await durable.list()).filter(visible)});
        if (url.pathname === '/api/hunts' && req.method === 'POST') { const v=hunts.validateHuntInput(req.body||{});if(!v.isValid)throw new hunts.HuntError('HUNT_INVALID','Hunt needs corrections',v.errors);return res.status(201).json({hunt:await durable.create({...v.value,owner})}); }
        const durableMatch=url.pathname.match(/^\/api\/hunts\/(hunt_[a-f0-9]{24})(?:\/(events|evaluate))?$/);
        if(durableMatch){const [,id,action]=durableMatch;if(action==='events'&&req.method==='GET')return res.json({items:await durable.events(id,url.searchParams.get('limit'))});if(action==='evaluate'&&req.method==='POST'){const hunt=await durable.get(id);if(!hunt)return res.status(404).json({error:'Hunt was not found'});const evaluation=await evaluateDurableInventory(durable,hunt);const webhook=await notifyHuntWebhook(hunt,evaluation,dependencies.webhookOptions||{});const email=await notifyHuntEmail(hunt,evaluation,dependencies.webhookOptions||{});return res.json({evaluation:{...evaluation,webhook,email}});}if(!action&&req.method==='GET'){const hunt=await durable.get(id);const feedSecret=resolveFeedSigningSecret(env)||configuredToken;const feedToken=feedSecret?signHuntFeedToken(id,feedSecret):'';return hunt?res.json({hunt,baseline:hunts.summarizeBaseline(await durable.baseline(id)),recentEvents:await durable.events(id,20),...(feedToken?{feedPath:`/api/hunts/${id}/feed?token=${feedToken}`}:{}) }):res.status(404).json({error:'Hunt was not found'});}if(!action&&req.method==='PATCH'){const v=hunts.validateHuntInput(req.body||{},{partial:true});if(!v.isValid)throw new hunts.HuntError('HUNT_INVALID','Hunt needs corrections',v.errors);const hunt=await durable.update(id,v.value);return hunt?res.json({hunt}):res.status(404).json({error:'Hunt was not found'});}if(!action&&req.method==='DELETE'){const deleted=await durable.delete(id);return deleted?res.json({deleted:true,id}):res.status(404).json({error:'Hunt was not found'});}}
      }
      if (url.pathname === '/api/hunts') {
        if (req.method === 'GET') return res.json({ items: hunts.listHunts({ filePath }).filter(visible) });
        if (req.method === 'POST') {
          const hunt = hunts.createHunt(req.body || {}, { filePath, now: now(), owner });
          return res.status(201).json({ hunt });
        }
        return res.status(405).json({ error: 'Use GET to list hunts or POST to create one' });
      }

      const match = url.pathname.match(/^\/api\/hunts\/(hunt_[a-f0-9]{24})(?:\/(events|evaluate))?$/);
      if (!match) return res.status(404).json({ error: 'Saved-hunt endpoint not found' });
      const [, id, action] = match;

      if (action === 'events') {
        if (req.method !== 'GET') return res.status(405).json({ error: 'Use GET to read hunt events' });
        return res.json({ items: hunts.listEvents(id, { limit: url.searchParams.get('limit') }, { filePath }) });
      }
      if (action === 'evaluate') {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST to evaluate a hunt' });
        // Read the whole store. This used to be `getListings({ limit: MAX_INVENTORY })` with
        //
        // The old ceiling was 169 listings away on the live store (9,831 with a
        // 10,000 cap), and the store grows every collection cycle -- ServiceLink
        // alone holds 7,498 and refreshes every six hours. Past it, this
        // answered 409 for every hunt on a feature that does have UI callers,
        // with nothing to say the limit was approaching.
        //
        // The 409 itself was right and stays: it means the inventory read came
        // back incomplete. It was firing on an arbitrary record cap instead,
        // which is a different claim.
        const { pool: listings, scanned, availableTotal, truncated } = await scanAllListings(database);
        if (!Array.isArray(listings) || listings.length === 0) throw new Error('Listing inventory is unavailable');
        if (truncated) {
          return res.status(409).json({
            error: 'Hunt evaluation needs a complete inventory, and the store could not be read whole',
            scanned,
            availableTotal,
          });
        }
        const evaluation = hunts.runHunt(id, listings, { filePath, now: now() });
        const stored = hunts.getHunt(id, { filePath });
        const webhook = await notifyHuntWebhook(stored.hunt, evaluation, dependencies.webhookOptions || {});
        const email = await notifyHuntEmail(stored.hunt, evaluation, dependencies.webhookOptions || {});
        return res.json({ evaluation: { ...evaluation, webhook, email } });
      }

      if (req.method === 'GET') {
        const detail = hunts.getHunt(id, { filePath });
        const feedSecret = resolveFeedSigningSecret(env) || configuredToken;
        const feedToken = feedSecret ? signHuntFeedToken(id, feedSecret) : '';
        return res.json({
          ...detail,
          ...(feedToken ? { feedPath: `/api/hunts/${id}/feed?token=${feedToken}` } : {}),
        });
      }
      if (req.method === 'PATCH') return res.json({ hunt: hunts.updateHunt(id, req.body || {}, { filePath, now: now() }) });
      if (req.method === 'DELETE') return res.json(hunts.deleteHunt(id, { filePath, now: now() }));
      return res.status(405).json({ error: 'Use GET, PATCH, or DELETE for this hunt' });
    } catch (error) {
      if (error instanceof hunts.HuntError) {
        const status = error.code === 'HUNT_NOT_FOUND' ? 404
          : error.code === 'HUNT_DISABLED' ? 409
            : error.code === 'HUNT_LIMIT' || error.code === 'HUNT_BASELINE_LIMIT' || error.code === 'HUNT_INVENTORY_LIMIT' ? 409 : 400;
        return res.status(status).json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
      }
      if (error?.status === 409) return res.status(409).json({ error: error.message, code: error.code || 'DISCOVERY_REVISION_CONFLICT' });
      console.error('[Saved Hunts]', error.message);
      return res.status(503).json({ error: 'Saved hunts are temporarily unavailable. Existing definitions and baselines were preserved.' });
    }
  };
}

module.exports = createHuntsHandler();
module.exports.createHuntsHandler = createHuntsHandler;

