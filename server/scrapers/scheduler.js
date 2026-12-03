const { recordSnapshot } = require('./discovery-snapshots');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const sheriff = require('./sheriff');
const hud = require('./hud');
const fannie = require('./fannie');
const freddie = require('./freddie');
const va = require('./va');
const marshals = require('./marshals');
const irs = require('./irs');
const treasury = require('./treasury');
const gsa = require('./gsa');
const usda = require('./usda');
const landbanksearch = require('./landbanksearch');
const civilview = require('./civilview');
const bid4assets = require('./bid4assets');
const servicelink = require('./servicelink');
const flDorCadastral = require('./fl-dor-cadastral');
const caControllerTaxSale = require('./ca-controller-tax-sale');
const courtlistener = require('./courtlistener');
const hudUspsVacancy = require('./hud-usps-vacancy');
const publicNoticesEmail = require('./email-ingest');
const governmentLand = require('./government-land');
const localSurplus = require('./local-surplus');
const trustee = require('./trustee');
const detroitDlba = require('./detroit-dlba');
const cuyahogaLandbank = require('./cuyahoga-landbank');
const mecklenburgTax = require('./mecklenburg-tax');
const db = require('../db/client');
const { telemetryInstance } = require('./telemetry');
const { validateListingForIngestion } = require('./validation');
const { evaluateRecordsForDrift } = require('./drift-alarm');
const { requireCollectionStorage, inspectCollectionStorage } = require('../discovery/storage-health');
const { sanitizeRunReport } = require('../discovery/run-report');
const { collectionScope } = require('./collection-scope');
// Listing-admission gate (server/sources/catalog.js): a DISCOVERY_ONLY
// catalog source is discovery evidence, never an actionable sale listing,
// so its collector never gets a run slot. Uncataloged keys fail closed too.
const BaseScraper = require('./base');
const { listingSourceAdmission, SOURCE_CATALOG } = require('../sources/catalog');
const { CollectorRegistry } = require('../sources/collector-registry');
const { validateScraperAdapters } = require('./scraper-interface');
const { hash: scopeHash } = require('../discovery/store');

const DEFAULT_INTERVAL_HOURS = 6;
const MIN_INTERVAL_HOURS = 0.25;
const MAX_INTERVAL_HOURS = 168;
const DEFAULT_CONCURRENCY = 3;
const MAX_CONCURRENCY = 8;
const BACKFILL_COOLDOWN_MS = 5 * 60_000;
function runBgDb(database, fn) {
  return typeof database?.runBackgroundDbTask === 'function'
    ? database.runBackgroundDbTask(fn)
    : fn();
}
function shouldRunBackfill(schedulerState, shouldBackfill, run) {
  if (!shouldBackfill) return false;
  const forceBackfill = run?.enableAssessorBackfill === true;
  const hasFreshAccepted = !run?.error && Array.isArray(run?.listings) && run.listings.length > 0;
  if (!forceBackfill && !hasFreshAccepted) return false;
  if (!forceBackfill && schedulerState && (
    schedulerState._assessorBackfillInFlight
    || (Number.isFinite(schedulerState._lastAssessorBackfillAt)
      && (Date.now() - schedulerState._lastAssessorBackfillAt) < BACKFILL_COOLDOWN_MS)
  )) {
    return false;
  }
  return true;
}
async function executeAssessorBackfillStep(state, database, fn) {
  if (state) state._assessorBackfillInFlight = true;
  try {
    return await runBgDb(database, fn);
  } finally {
    if (state) {
      state._assessorBackfillInFlight = false;
      state._lastAssessorBackfillAt = Date.now();
    }
  }
}
async function reconcileAbsenceBg(targetDb, sourceId, ids, options) {
  return runBgDb(targetDb, () => targetDb.reconcilePublisherAbsence(sourceId, ids, options));
}
const { sourcesForWave } = require('../discovery/contracts');

function normalizeConcurrency(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(parsed)));
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(items.length, normalizeConcurrency(concurrency));

  async function runWorker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      try {
        results[index] = { status: 'fulfilled', value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Registration admission gate. A scraper whose source key fails
 * servesListings() (DISCOVERY_ONLY status or not in the source catalog)
 * is dropped from the runnable set and logged; scrapeFeed must not run
 * for it at all. The full registry is kept on this.realScrapers so the
 * catalog adapter join and Source Radar adapter view stay observable;
 * the gate controls run slots, not the catalog join.
 */
function isBlockedCatalogSource(sourceKey) {
  const key = typeof sourceKey === 'string' ? sourceKey.trim().toLowerCase() : '';
  if (!key) return false;
  return SOURCE_CATALOG.some(
    (entry) => entry
      && entry.status === 'INCONCLUSIVE_BLOCKED'
      && (
        (entry.adapterKey && entry.adapterKey.toLowerCase() === key)
        || (entry.id && entry.id.toLowerCase() === key)
      )
  );
}

function admitListingsScrapers(scrapers, options = {}) {
  const gateBlocked = options.gateBlocked !== undefined ? Boolean(options.gateBlocked) : true;
  return (scrapers || []).filter((scraper) => {
    const key = (scraper && (scraper.sourceKey || scraper.name)) || '<unnamed>';
    const admission = listingSourceAdmission(scraper && scraper.sourceKey);
    if (admission.serves) {
      if (isBlockedCatalogSource(scraper && scraper.sourceKey) && (gateBlocked || scraper instanceof BaseScraper)) {
        console.log(`[Scheduler] Skipping ${key}: INCONCLUSIVE_BLOCKED, publisher gated by CAPTCHA/WAF`);
        return false;
      }
      return true;
    }
    const reason = admission.reason === 'DISCOVERY_ONLY'
      ? 'DISCOVERY_ONLY, not a listing collector'
      : 'not in source catalog';
    console.log(`[Scheduler] Skipping ${key}: ${reason}`);
    return false;
  });
}

const DEFAULT_SCRAPER_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * A stalled publisher socket must not hold a worker slot (and the cycle-wide
 * isRunning flag) forever. Rejects after timeoutMs; the abandoned promise is
 * left to settle on its own and its late result is discarded.
 */
function withScraperTimeout(scraper, timeoutMs, scrapeOptions = undefined) {
  const run = Promise.resolve().then(() => scraper.scrapeFeed(scrapeOptions));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return run;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${scraper.name || scraper.sourceKey} timed out after ${timeoutMs}ms`);
      error.code = 'SCRAPER_TIMEOUT';
      reject(error);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  run.catch(() => {});
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}

/** Declared refresh cadence (hours) for a source, from the catalog; null if unknown. */
function declaredCadenceHours(sourceKey) {
  try {
    const { SOURCE_CATALOG } = require('../sources/catalog'); const entry = (SOURCE_CATALOG || []).find((s) => (s.adapterKey || s.id) === sourceKey && Number(s.workflow?.cadenceHours) > 0); const hours = Number(entry?.workflow?.cadenceHours);
    return Number.isFinite(hours) && hours > 0 ? hours : null;
  } catch (_) {
    return null;
  }
}

function hasReportFailures(report) {
  if (!report || typeof report !== 'object') return false;
  if (report.outcome === 'partial_failure' || report.outcome === 'failed') return true;
  if (report.coverage?.outcome === 'partial_failure' || report.coverage?.outcome === 'failed') return true;
  if ((report.coverage?.jurisdictions?.failed || 0) > 0) return true;
  if (Array.isArray(report.failures) && report.failures.length > 0) return true;
  if (Array.isArray(report.statesFailed) && report.statesFailed.length > 0) return true;
  if (Array.isArray(report.failedCounties) && report.failedCounties.length > 0) return true;
  return false;
}

function isCountyFailedInReport(countyEntry, report) {
  if (!countyEntry || !report || typeof report !== 'object') return false;
  const county = String(countyEntry.county || '').trim().toLowerCase();
  const state = String(countyEntry.state || '').trim().toUpperCase();
  if (!county || !state) return false;
  const countyBare = county.replace(/\s+county$/i, '').trim();
  const unitMatches = (raw) => {
    if (!raw) return false;
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      return normalized === `${county},${state.toLowerCase()}`
        || normalized === `${countyBare},${state.toLowerCase()}`
        || normalized === `${county}, ${state.toLowerCase()}`
        || normalized === `${countyBare}, ${state.toLowerCase()}`;
    }
    if (typeof raw === 'object') {
      const c = String(raw.county || raw.unit || '').trim().toLowerCase();
      const s = String(raw.state || '').trim().toUpperCase();
      if (c && s && s === state && (c === county || c === countyBare)) return true;
      if (typeof raw.unit === 'string') return unitMatches(raw.unit);
    }
    return false;
  };
  if (Array.isArray(report.statesFailed) && report.statesFailed.some(unitMatches)) return true;
  if (Array.isArray(report.failedCounties) && report.failedCounties.some(unitMatches)) return true;
  if (Array.isArray(report.failures) && report.failures.some(unitMatches)) return true;
  return false;
}

function atomicWriteJsonSync(targetPath, payload) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpFile, targetPath);
        return;
      } catch (err) {
        const retryable = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
        if (!retryable || attempt === 5) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(150, 10 * (2 ** attempt)));
      }
    }
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
    throw err;
  }
}

function isPartialOrContinuationRun(report, run = {}) {
  const rep = report && typeof report === 'object' ? (report.report && typeof report.report === 'object' ? report.report : report) : null;
  const rReport = run && typeof run === 'object' && run.report && typeof run.report === 'object' ? run.report : null;
  const r = run && typeof run === 'object' ? run : null;
  const listings = Array.isArray(r?.listings) ? r.listings : (Array.isArray(run) ? run : null);

  return Boolean(
    rep?.partialSweep === true ||
    r?.partialSweep === true ||
    rReport?.partialSweep === true ||
    listings?.partialSweep === true ||
    rep?.truncated === true ||
    r?.truncated === true ||
    rReport?.truncated === true ||
    listings?.truncated === true ||
    rep?.resumedFromCheckpoint === true ||
    r?.resumedFromCheckpoint === true ||
    rReport?.resumedFromCheckpoint === true ||
    listings?.resumedFromCheckpoint === true ||
    Number(rep?.pagesPreviouslyCommitted || r?.pagesPreviouslyCommitted || rReport?.pagesPreviouslyCommitted || 0) > 0 ||
    Number(rep?.statesPreviouslyCompleted || r?.statesPreviouslyCompleted || rReport?.statesPreviouslyCompleted || 0) > 0 ||
    (rep?.nextCursor != null && rep.nextCursor !== '') ||
    (r?.nextCursor != null && r.nextCursor !== '') ||
    (rReport?.nextCursor != null && rReport.nextCursor !== '') ||
    (listings?.nextCursor != null && listings.nextCursor !== '') ||
    (rep?.continuationToken != null && rep.continuationToken !== '') ||
    (r?.continuationToken != null && r.continuationToken !== '') ||
    (rReport?.continuationToken != null && rReport.continuationToken !== '') ||
    (listings?.continuationToken != null && listings.continuationToken !== '') ||
    (rep?.nextContinuationToken != null && rep.nextContinuationToken !== '') ||
    (r?.nextContinuationToken != null && r.nextContinuationToken !== '') ||
    (rReport?.nextContinuationToken != null && rReport.nextContinuationToken !== '') ||
    (listings?.nextContinuationToken != null && listings.nextContinuationToken !== '')
  );
}

function parseScrapeIntervalHours(value, options = {}) {
  const fallback = Number(options.fallbackHours) || DEFAULT_INTERVAL_HOURS;
  const min = Number(options.minHours) || MIN_INTERVAL_HOURS;
  const max = Number(options.maxHours) || MAX_INTERVAL_HOURS;
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function shouldAllowRealScrapers(env = process.env) {
  if (env.RUN_REAL_SCRAPERS === '1') return true;
  if (env.RUN_REAL_SCRAPERS === '0') return false;
  if (env.NODE_ENV === 'test') return false;
  if (/^test(?::|$)/.test(env.npm_lifecycle_event || '')) return false;
  return true;
}

function backgroundCollectionReason(env = process.env) {
  if (!shouldAllowRealScrapers(env)) {
    if (env.RUN_REAL_SCRAPERS === '0') return 'run_real_scrapers_off';
    if (env.NODE_ENV === 'test') return 'node_env_test';
    if (/^test(?::|$)/.test(env.npm_lifecycle_event || '')) return 'npm_test_lifecycle';
    return 'scrapers_disallowed';
  }
  if (env.DISCOVERY_MODE === 'advanced') return 'discovery_mode_advanced';
  const flag = env.SCRAPER_BACKGROUND_ENABLED;
  if (flag == null || flag === '' || flag === '1') return 'enabled';
  return 'scraper_background_disabled';
}

function backgroundCollectionEnabled(env = process.env) {
  return backgroundCollectionReason(env) === 'enabled';
}

function collectionRuntimeStatus(target, env = process.env) {
  const report = target && target.telemetry && typeof target.telemetry.getHealthReport === 'function'
    ? target.telemetry.getHealthReport()
    : null;
  return {
    enabled: backgroundCollectionEnabled(env),
    reason: backgroundCollectionReason(env),
    running: Boolean(target && target.isRunning),
    inFlight: target && target.inFlight instanceof Map ? [...target.inFlight].map(([sourceKey, since]) => ({ sourceKey, elapsedMs: Date.now() - since })) : [],
    startedAt: (target && target.cycleStartedAt) || null,
    lastFinishedAt: (target && target.lastCycleFinishedAt) || null,
    scraperStatus: report ? report.systemStatus : 'idle',
    scrapersSeen: report ? report.totalScrapers : 0,
    scrapersInFault: report ? report.scrapersInFault : 0,
  };
}

function deriveTelemetryScopeKey(scraper, rawReport) {
  if (scraper?.lastRunReport?.scopeHash) return scraper.lastRunReport.scopeHash;
  const sourceKey = scraper?.sourceKey || 'default';
  let sliceId = null;
  if (Array.isArray(rawReport?.completedCounties) && rawReport.completedCounties.length > 0) {
    const keys = rawReport.completedCounties
      .map((c) => (typeof c === 'string' ? c : `${c?.state || ''}:${c?.county || ''}`))
      .sort();
    sliceId = `counties:${keys.join(',')}`;
  } else if (rawReport && (rawReport.pagesPreviouslyCommitted != null || rawReport.continuationToken || rawReport.nextContinuationToken)) {
    sliceId = `slice:${rawReport.pagesPreviouslyCommitted ?? 0}`;
  }
  return sliceId ? `${sourceKey}:${sliceId}` : sourceKey;
}

class IngestionScheduler {
  constructor(options = {}) {
    this.mockScrapers = [];
    this.realScrapers = options.realScrapers || [
      treasury,
      gsa,
      irs,
      usda,
      landbanksearch,
      civilview,
      bid4assets,
      servicelink,
      sheriff,
      trustee,
      detroitDlba,
      cuyahogaLandbank,
      mecklenburgTax,
      hud,
      fannie,
      freddie,
      va,
      marshals,
      flDorCadastral,
      caControllerTaxSale,
      courtlistener,
      hudUspsVacancy,
      // Email-as-API collector: only accepts evidence when IMAP/corpus is configured.
      new publicNoticesEmail.PublicNoticesEmailScraper({ env: options.env || process.env }),
      // End-coverage enrollment templates: scheduled so Source Radar always
      // shows these ends; fail closed / skip when not enrolled — never invent.
      governmentLand,
      localSurplus,
    ];
    // The nine members read below were never declared anywhere, so adapter
    // drift (a sourceKey that stopped matching the catalog, a missing publisher
    // record) failed silently. Surface it here instead. Deliberately NOT fatal:
    // one non-conforming adapter must not stop the scheduler from booting and
    // running the other twenty-three.
    const adapterContract = validateScraperAdapters(this.realScrapers);
    if (!adapterContract.ok) {
      console.warn(`[Scheduler] ${adapterContract.offenders.length} of ${this.realScrapers.length} scraper adapters violate the scraper contract:\n  ${adapterContract.errors.join('\n  ')}`);
    }
    this.database = options.database || db;
    this.discoveryStore = options.discoveryStore || null;
    this.storageProbe = options.storageProbe || inspectCollectionStorage;
    this.telemetry = options.telemetry || telemetryInstance;
    this.onSourceRun = options.onSourceRun || (async () => {});
    this.onCycleStart = options.onCycleStart || (async () => null);
    this.onCycleComplete = options.onCycleComplete || (async () => {});
    this.enableAssessorHarvest = options.enableAssessorHarvest !== undefined ? Boolean(options.enableAssessorHarvest) : true;
    this.enableAssessorBackfill = options.enableAssessorBackfill !== undefined ? Boolean(options.enableAssessorBackfill) : true;
    this.networkEnabled = options.networkEnabled ?? shouldAllowRealScrapers(options.env || process.env);
    this.concurrency = normalizeConcurrency(options.concurrency ?? (options.env || process.env).SCRAPER_CONCURRENCY);
    this.sourceCheckpoints = new Map();
    // Derive key set from actual array so the log message never drifts.
    this.realScraperKeys = new Set(this.realScrapers.map(s => s.sourceKey || s.name));
    // Registration gate: only listing-serving collectors get run slots.
    // Logged once per scheduler construction.
    this.gateBlockedSources = options.gateBlocked !== undefined ? Boolean(options.gateBlocked) : !options.realScrapers;
    this.listingServingScrapers = admitListingsScrapers(this.realScrapers, { gateBlocked: this.gateBlockedSources });
    this.collectorRegistry = options.collectorRegistry || new CollectorRegistry();
    for (const s of this.listingServingScrapers) {
      if (s?.sourceKey) {
        this.collectorRegistry.registerCollector(s.sourceKey, async (ctx) => s.scrapeFeed(ctx));
      }
    }
    this.isRunning = false; this.inFlight = new Map(); this.sourceLastRun = new Map(); this.cadenceAware = options.cadenceAware === true; this.scraperTimeoutMs = (() => { const t = Number(options.scraperTimeoutMs ?? (options.env || process.env).SCRAPER_TIMEOUT_MS); return Number.isFinite(t) && t >= 0 ? t : DEFAULT_SCRAPER_TIMEOUT_MS; })();
    this.cycleStartedAt = null;
    this.lastCycleFinishedAt = null;
  }

  /**
   * Cadence-aware selection: a source whose declared catalog cadence has not
   * elapsed since its last clean run is skipped, so low-cadence sources stop
   * consuming slots. A partial (continuation) sweep is always due again so
   * large catalogs keep advancing. Disabled unless cadenceAware is set.
   */
  dueScrapers(scrapers) {
    if (!this.cadenceAware) return scrapers;
    const now = Date.now();
    const due = scrapers.filter((scraper) => {
      const last = this.sourceLastRun.get(scraper.sourceKey);
      if (!last || last.partial || (last.failed && (last.retries || 0) < 3)) return true;
      const hours = declaredCadenceHours(scraper.sourceKey);
      return hours == null || now - last.at >= hours * 3600 * 1000;
    });
    return due;
  }

  validateRunOptions(options = {}) {
    const requested = options.wave ? sourcesForWave(options.wave) : options.sourceIds;
    if (requested && (!Array.isArray(requested) || !requested.length || requested.some((key) => !this.realScraperKeys.has(key)))) {
      throw new Error('Choose registered live source collectors');
    }
    return requested;
  }

  async runAll(options = {}) {
    const requested = this.validateRunOptions(options);
    const allowNetwork = options.allowNetwork ?? this.networkEnabled;
    if (!allowNetwork) {
      console.log('[Scheduler] Real scraper execution disabled for this environment.');
      return { totalIngested: 0, totalRejected: 0, durationMs: 0, skipped: true };
    }
    const overrideTimeout = Number(options.scraperTimeoutMs);
    const effectiveTimeoutMs = Number.isFinite(overrideTimeout) && overrideTimeout > 0
      ? overrideTimeout
      : this.scraperTimeoutMs;
    const startedMs = this.cycleStartedAt ? Date.parse(this.cycleStartedAt) : NaN;
    const staleThresholdMs = Math.max((effectiveTimeoutMs || DEFAULT_SCRAPER_TIMEOUT_MS) + 15_000, 60_000);
    const isServerlessSlice = Boolean(options.slice || process.env.VERCEL === '1' || process.env.NOW_REGION);
    const sliceBudgetMs = Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0 ? Math.min(22_000, Math.max(8_000, effectiveTimeoutMs - 5_000)) : 22_000;
    const scrapeOptions = isServerlessSlice ? { deadlineAt: Date.now() + sliceBudgetMs, slice: true } : undefined;
    if (this.isRunning && Number.isFinite(startedMs) && Date.now() - startedMs > staleThresholdMs) {
      console.warn('[Scheduler] Clearing stale in-progress lock from an earlier timed-out cycle.');
      this.isRunning = false;
      this.inFlight.clear();
      this.cycleStartedAt = null;
    }
    if (this.isRunning) {
      console.log('[Scheduler] Scrape run already in progress, skipping...');
      return { totalIngested: 0, totalRejected: 0, durationMs: 0, skipped: true };
    }
    if (this.discoveryStore) requireCollectionStorage(this.storageProbe);
    // Default cycles run only listing-serving collectors; an explicitly
    // requested key that fails the admission gate is skipped (and logged)
    // rather than run.
    const scrapers = requested
      ? admitListingsScrapers(this.realScrapers.filter((scraper) => requested.includes(scraper.sourceKey)), { gateBlocked: this.gateBlockedSources })
      : this.dueScrapers(this.listingServingScrapers);
    let ownership = options.jobId && options.owner ? { jobId: options.jobId, owner: options.owner } : {};
    let leaseGuard = options.leaseGuard || null;
    const assertLease = async (message = 'Collection job lease was lost') => {
      if (leaseGuard && !await leaseGuard()) { const error=new Error(message);error.code='DISCOVERY_JOB_LEASE_LOST';throw error; }
    };
    const completeCycle = !requested && scrapers.length === this.listingServingScrapers.length;
    this.isRunning = true;
    this.cycleStartedAt = new Date().toISOString();
    const stopCycle = () => {
      this.isRunning = false; this.inFlight.clear();
      this.cycleStartedAt = null;
      this.lastCycleFinishedAt = new Date().toISOString();
    };
    let cycleContext = null;
    try {
      cycleContext = await this.onCycleStart({
        jobId: options.jobId || null,
        trigger: options.trigger || 'scheduler',
        sourceIds: scrapers.map((scraper) => scraper.sourceKey),
        completeCycle,
      });
    } catch (error) {
      console.error('[Scheduler] Could not initialize collection job:', error.message);
      if (this.discoveryStore?.requiresJobFence || error?.code === 'DISCOVERY_JOB_LEASE_LOST') {
        stopCycle();
        throw error;
      }
    }
    if (!ownership.jobId && cycleContext?.jobId && cycleContext?.owner) ownership = { jobId: cycleContext.jobId, owner: cycleContext.owner };
    if (!leaseGuard && cycleContext?.leaseGuard) leaseGuard = cycleContext.leaseGuard;
    if (this.discoveryStore?.requiresJobFence && (!ownership.jobId || !ownership.owner || typeof leaseGuard !== 'function')) {
      const error = new Error('Durable collection requires an owned live job claim');
      error.code = 'DISCOVERY_JOB_LEASE_LOST';
      stopCycle();
      throw error;
    }
    try {
      await assertLease('Collection job lease was lost before cycle execution');
    } catch (error) {
      stopCycle();
      throw error;
    }
    console.log(`[Scheduler] Starting automated ingestion cycle with concurrency ${this.concurrency}...`);
    const startTime = Date.now();
    let totalIngested = 0;
    let totalRejected = 0;
    const sourceResults = [];

    try {
      const workerResults=await mapWithConcurrency(scrapers, this.concurrency, async (scraper) => {
        const scraperStart = Date.now();
        let rejectedForScraper = 0;
        let discoveryRun = null;
        try {
          if (this.discoveryStore) requireCollectionStorage(this.storageProbe);
          await assertLease('Collection job lease was lost before source execution');
          if (scraper.fixtureOnly === true) {
            const error = new Error(`${scraper.name} is fixture-only and cannot run in production ingestion`);
            error.code = 'FIXTURE_ONLY_SCRAPER';
            throw error;
          }
          if (scraper.historicalOnly === true) {
            const error = new Error(`${scraper.name} is historical-only and cannot run in live opportunity ingestion`);
            error.code = 'HISTORICAL_ONLY_SCRAPER';
            throw error;
          }
          if (scraper._driftSamples) scraper._driftSamples.clear();
          console.log(`[Scheduler] Running ${scraper.name}...`);
          if (this.discoveryStore) {
            const scope=collectionScope(scraper);
            if(!scope)throw new Error(`Collector ${scraper.sourceKey} does not expose a bounded collection scope`);
            const checkpoint=await this.discoveryStore.getCheckpoint(scraper.sourceKey);
            const freshCanary=options.trigger==='discovery_canary'&&checkpoint?.cursor&&typeof checkpoint.cursor==='object'&&!Array.isArray(checkpoint.cursor)&&Object.keys(checkpoint.cursor).length===0;
            // A checkpoint with no scope hash cannot be resumed or discarded safely.
            // A checkpoint whose hash belongs to a previous geography starts this
            // scope from the beginning. The old cursor is not applied, stored
            // listings stay, and this run does not promote the new scope.
            const scopeIdentityMissing=checkpoint&&(checkpoint.scopeHash==null||checkpoint.scopeHash==='');
            if(scopeIdentityMissing&&!freshCanary)throw new Error(`Checkpoint scope does not match ${scraper.sourceKey} collector configuration`);
            const scopeMoved=Boolean(checkpoint?.scopeHash&&checkpoint.scopeHash!==scopeHash(scope));
            if(scopeMoved)console.warn(`[Scheduler] ${scraper.sourceKey} checkpoint belongs to a previous scope. Starting this scope from the beginning. Stored listings stay.`);
            if(typeof scraper.setCheckpoint==='function')scraper.setCheckpoint(scopeMoved?{}:(checkpoint?.cursor||{}));
            discoveryRun=await this.discoveryStore.beginRun({sourceKey:scraper.sourceKey,trigger:options.trigger||'scheduler',scope,idempotencyKey:options.jobId?`${options.jobId}:${scraper.sourceKey}`:null,jobId:options.jobId||null},ownership);
          }
          else if (typeof scraper.setCheckpoint === 'function') {
            let saved = this.sourceCheckpoints.get(scraper.sourceKey);
            if (!saved && this.database?.isPg && this.database?.pool) {
              try {
                const pgRes = await this.database.pool.query(
                  'SELECT cursor, scope_hash FROM discovery_checkpoints WHERE source_key = $1 LIMIT 1',
                  [scraper.sourceKey]
                );
                if (pgRes?.rows?.[0]?.cursor) {
                  const rawCursor = pgRes.rows[0].cursor;
                  const token = typeof rawCursor === 'string'
                    ? rawCursor
                    : (rawCursor && typeof rawCursor === 'object'
                        ? (rawCursor.continuationToken ?? rawCursor.cursor ?? rawCursor.token ?? null)
                        : null);
                  saved = typeof rawCursor === 'object' && rawCursor !== null && !Array.isArray(rawCursor)
                    ? { ...rawCursor, continuationToken: token, cursor: token, scopeHash: pgRes.rows[0].scope_hash }
                    : { continuationToken: token, cursor: token, scopeHash: pgRes.rows[0].scope_hash };
                  this.sourceCheckpoints.set(scraper.sourceKey, saved);
                }
              } catch (_) {}
            }
            if (!saved) {
              try {
                const cacheRoot = (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.SERVERLESS) ? path.join(require('node:os').tmpdir(), 'property-crawl-cache') : path.resolve(/*turbopackIgnore: true*/ process.cwd(), '.cache'); const cacheFile = path.join(cacheRoot, `${scraper.sourceKey}-checkpoint.json`); const sweepFile = path.join(cacheRoot, 'sweep-checkpoints', `${scraper.sourceKey}.json`);
                const activeFile = fs.existsSync(cacheFile) ? cacheFile : (fs.existsSync(sweepFile) ? sweepFile : null); if (activeFile) {
                  saved = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
                  if (saved) this.sourceCheckpoints.set(scraper.sourceKey, saved);
                }
              } catch (_) {}
            }
            if (saved) scraper.setCheckpoint(saved);
          }
          if (scraper.sourceKey === 'servicelink') {
            if (this.discoveryStore) {
              scraper.checkpointPath = null;
            } else if (typeof scraper.setCheckpoint === 'function') {
              const isReadOnlyRuntime = Boolean(process.env.VERCEL || this.database?.isPg);
              const defaultCheckpointPath = isReadOnlyRuntime
                ? path.join(os.tmpdir(), 'property-crawl-cache', 'servicelink-checkpoint.json')
                : path.resolve(process.cwd(), '.cache', 'servicelink-checkpoint.json');
              const checkpointPath = servicelink.explicitCheckpointPath(
                process.env.SERVICELINK_CHECKPOINT_PATH || (isReadOnlyRuntime ? (scraper.checkpointPath || defaultCheckpointPath) : defaultCheckpointPath)
              );
              scraper.checkpointPath = checkpointPath;
              if (checkpointPath) {
                const saved = this.sourceCheckpoints.get(scraper.sourceKey) || (checkpointPath && servicelink.readCheckpointFile(checkpointPath));
                if (saved) scraper.setCheckpoint(saved);
              }
            }
          }
          if (scraper.sourceKey === 'civilview' && this.database?.isPg && this.database?.pool && scraper.observedRecordIds instanceof Set && scraper.observedRecordIds.size === 0) {
            try {
              const obsRes = await this.database.pool.query(
                `SELECT id, provenance->>'recordId' AS record_id
                   FROM listings
                  WHERE source_key = 'civilview'
                    AND COALESCE(discovery_terminal, FALSE) = FALSE
                  LIMIT 5000`
              );
              for (const row of obsRes?.rows || []) {
                if (row?.id) scraper.observedRecordIds.add(String(row.id));
                if (row?.record_id) scraper.observedRecordIds.add(String(row.record_id));
              }
            } catch (_) {}
          }
          if (scraper.circuitBreaker) {
            if (options.resetBreaker === true && typeof scraper.circuitBreaker.reset === 'function') {
              scraper.circuitBreaker.reset();
              if (typeof scraper.circuitBreaker.persistToDurableCache === 'function' && this.database?.isPg) {
                await scraper.circuitBreaker.persistToDurableCache(this.database, scraper.sourceKey).catch(() => {});
              }
            } else if (typeof scraper.circuitBreaker.hydrateFromDurableCache === 'function' && this.database?.isPg) {
              await scraper.circuitBreaker.hydrateFromDurableCache(this.database, scraper.sourceKey);
              if (scraper.circuitBreaker.isOpen()) {
                throw new Error(`${scraper.name} circuit breaker is OPEN (persisted): ${scraper.circuitBreaker.lastFailureReason || 'cooldown active'}`);
              }
            }
          }
          this.inFlight.set(scraper.sourceKey, Date.now());
          let items;
          try {
            items = await withScraperTimeout(scraper, effectiveTimeoutMs, scrapeOptions);
          } finally {
            this.inFlight.delete(scraper.sourceKey);
            if (scraper.circuitBreaker && typeof scraper.circuitBreaker.persistToDurableCache === 'function' && this.database?.isPg) {
              await scraper.circuitBreaker.persistToDurableCache(this.database, scraper.sourceKey).catch(() => {});
            }
          }
          // sourceLastRun is finalized after ingestion or in catch on error
          await assertLease('Collection job lease was lost after source execution');
          // A report-only collector ingests its own evidence and reports counts
          // rather than returning listings. public-notices-email does this: it
          // writes evidence packets to the intake store and has no listing rows
          // to hand over. Treat that shape as a legitimate outcome instead of
          // throwing, which used to make the source fail on every sweep.
          const reportOnly = !Array.isArray(items) && items && typeof items === 'object' && 'report' in items;
          const isListingEnvelope = !Array.isArray(items) && items && typeof items === 'object' && (Array.isArray(items.listings) || Array.isArray(items.items) || Array.isArray(items.data));
          if (!Array.isArray(items) && !reportOnly) if (!isListingEnvelope) {
            throw new TypeError(`${scraper.name} returned a non-array payload`);
          }
          const itemsToIngest = reportOnly ? [] : (isListingEnvelope ? (items.listings || items.items || items.data) : items);
          if (reportOnly) {
            scraper.lastRunReport = items;
            totalRejected += items.rejected || 0;
            rejectedForScraper += items.rejected || 0;
            console.log(`[Scheduler] ${scraper.name} produced an evidence report (no listing rows): ${items.report?.reason || items.report?.mode || 'recorded'}`);
          }
          if (scraper.circuitBreaker && scraper.circuitBreaker.isOpen()) {
            throw new Error(`${scraper.name} returned data after its circuit breaker opened; refusing ingestion`);
          }

          const accepted = [];
          const useBulkListings = !(this.discoveryStore && discoveryRun)
            && typeof this.database?.createListingsBulk === 'function';
          const mergePersistedFields = (listing, persistedListing) => {
            if (!persistedListing || typeof persistedListing !== 'object') return;
            for (const field of ['lat', 'lng', 'assessed', 'year', 'propType']) {
              const cur = listing[field];
              const next = persistedListing[field];
              if (next != null && next !== '' && (cur == null || cur === '' || (field === 'propType' && cur === 'Unknown' && next !== 'Unknown'))) {
                listing[field] = next;
              }
            }
            const persistedDerived = persistedListing.provenance?.derivedFields || persistedListing.derivedFields;
            if (persistedDerived && typeof persistedDerived === 'object' && !Array.isArray(persistedDerived)) {
              listing.provenance = listing.provenance || {};
              listing.provenance.derivedFields = { ...persistedDerived, ...(listing.provenance.derivedFields || {}) };
            }
          };
          const bulkPending = [];
          const flushBulkPending = async () => {
            if (bulkPending.length === 0) return;
            const chunk = bulkPending.splice(0, bulkPending.length);
            await assertLease('Collection job lease was lost; refusing further writes');
            const bulkRes = await runBgDb(this.database, () =>
              this.database.createListingsBulk(chunk, { chunkSize: 50, yieldEveryChunks: 1, returnPersisted: true })
            );
            const persistedById = bulkRes && typeof bulkRes === 'object' ? bulkRes.persistedById : null;
            for (const listing of chunk) {
              if (persistedById instanceof Map) {
                mergePersistedFields(listing, persistedById.get(listing.id));
              } else if (persistedById && typeof persistedById === 'object') {
                mergePersistedFields(listing, persistedById[listing.id]);
              }
              accepted.push(listing);
              totalIngested++;
            }
          };
          for (const item of itemsToIngest) {
            if (this.discoveryStore && accepted.length % 50 === 0) requireCollectionStorage(this.storageProbe);
            await assertLease('Collection job lease was lost; refusing further writes');
            const originalPublisherRecord = typeof scraper.getRawPublisherRecord === 'function' ? scraper.getRawPublisherRecord(item) : null;
            const validation = validateListingForIngestion(item, {
              expectedSource: scraper.sourceKey
            });
            if (!validation.isValid) {
              totalRejected++;
              rejectedForScraper++;
              console.warn(
                `[Scheduler] Rejected ${scraper.name} listing ${item && item.id ? item.id : '<missing-id>'}: ${validation.errors.join(', ')}`
              );
              continue;
            }
            // An unknown publisher payload stays null. Never label a normalized listing as captured publisher evidence.
            const confidenceScores = (validation.listing.provenance.sourceFacts?.documents || []).map(document => document?.confidenceScore ?? document?.confidence_score).filter(score => typeof score === 'number' && Number.isFinite(score));
            const snapshot = (isServerlessSlice && !(this.discoveryStore && discoveryRun)) ? null : await recordSnapshot({sourceKey:scraper.sourceKey,recordId:String(validation.listing.provenance.recordId),observedAt:validation.listing.sourceObservedAt || validation.listing.provenance.observedAt,rawPayload:originalPublisherRecord ?? null,provenance:validation.listing.provenance,metadata:{sourceUrl:validation.listing.sourceUrl,confidenceScore:confidenceScores.length ? Math.min(...confidenceScores) : null}});
            if (snapshot) validation.listing.provenance.evidenceLedger = {index:snapshot.ledgerBlock.index,entryHash:snapshot.ledgerBlock.entryHash,payloadSha256:snapshot.payloadSha256};
            let persistedListing = null;
            if(this.discoveryStore&&discoveryRun){
              // raw_payload records what the publisher actually returned. Prefer the
              // scraper's captured publisher record; otherwise use the stored raw only
              // when it parses as JSON. If neither is available the honest value is
              // null - an absent publisher payload is unknown, and it is NOT the
              // normalized listing. Storing the normalized record here would label
              // derived data as publisher-observed and quietly corrupt the evidence
              // chain while the run reported success. See migration 016.
              const rawPayload=originalPublisherRecord||(()=>{try{return JSON.parse(validation.listing.raw);}catch{return null;}})();
              const sourceFacts=validation.listing.provenance?.sourceFacts||{};
              await runBgDb(this.database, () => this.discoveryStore.ingestSnapshot({runId:discoveryRun.id,sourceKey:scraper.sourceKey,sourceRecordId:String(validation.listing.provenance.recordId),observedAt:validation.listing.sourceObservedAt||validation.listing.provenance.observedAt,rawPayload,provenance:validation.listing.provenance,observations:{auctionProgram:{value:validation.listing.auctionProgram??sourceFacts.auctionProgram??null,evidenceClass:'publisher_reported'},openingBid:{value:validation.listing.openingBid??null,evidenceClass:'publisher_reported'},saleDate:{value:validation.listing.saleDate??null,evidenceClass:'publisher_reported'},status:{value:validation.listing.status??null,evidenceClass:'publisher_reported'},sourceStatus:{value:sourceFacts.sourceStatus??validation.listing.status??null,evidenceClass:'publisher_reported'},lifecycleStatus:{value:validation.listing.lifecycleStatus??validation.listing.status??null,evidenceClass:'publisher_reported'},transactionOutcome:{value:validation.listing.transactionOutcome??null,evidenceClass:'unknown'},deposit:{value:validation.listing.deposit??null,evidenceClass:'publisher_reported'},address:{value:validation.listing.address??null,evidenceClass:'publisher_reported'},documents:{value:Array.isArray(sourceFacts.documents)?sourceFacts.documents:null,evidenceClass:'publisher_reported'}}},async(client)=>{const transactionalDb=Object.create(this.database);transactionalDb.pool=client;transactionalDb.readPool=client;transactionalDb.isPg=true;persistedListing=await transactionalDb.createListing(validation.listing);},ownership));
            }else if(useBulkListings){
              bulkPending.push(validation.listing);
              if(bulkPending.length>=50)await flushBulkPending();
              continue;
            }else persistedListing=await runBgDb(this.database, () => this.database.createListing(validation.listing));
            if(persistedListing&&typeof persistedListing==='object'){
              for(const field of ['lat','lng','assessed','year','propType']){
                const cur=validation.listing[field];
                const next=persistedListing[field];
                if(next!=null&&next!==''&&(cur==null||cur===''||(field==='propType'&&cur==='Unknown'&&next!=='Unknown'))){
                  validation.listing[field]=next;
                }
              }
              const persistedDerived=persistedListing.provenance?.derivedFields;
              if(persistedDerived&&typeof persistedDerived==='object'&&!Array.isArray(persistedDerived)){
                validation.listing.provenance=validation.listing.provenance||{};
                validation.listing.provenance.derivedFields={...persistedDerived,...(validation.listing.provenance.derivedFields||{})};
              }
            }
            accepted.push(validation.listing);
            totalIngested++;
          }
          await flushBulkPending();
          const latency = Date.now() - scraperStart;
          const coverage = sanitizeRunReport(scraper.lastRunReport, { accepted: accepted.length, ingestionRejected: rejectedForScraper });
          const rawReport = (scraper.lastRunReport && typeof scraper.lastRunReport === 'object' ? scraper.lastRunReport : null)
            || (items && typeof items === 'object' && items.report && typeof items.report === 'object' ? items.report : null)
            || (isListingEnvelope ? items : null)
            || {};
          const telemetryScopeKey = deriveTelemetryScopeKey(scraper, rawReport);
          let driftAlarm = null;
          if (accepted.length > 0) {
            driftAlarm = evaluateRecordsForDrift(scraper.sourceKey, accepted);
            if (driftAlarm.hasDrift) {
              console.warn(`[Scheduler] ${driftAlarm.warning}`);
            }
          }
          this.telemetry.recordRun(scraper.name, accepted, latency, null, {
            domHashes: scraper._driftSamples ? Object.fromEntries(scraper._driftSamples) : {},
            scopeKey: telemetryScopeKey,
            rejectedCount: rejectedForScraper,
            circuitOpen: false,
            driftAlarm: driftAlarm && driftAlarm.hasDrift ? driftAlarm : null
          });
          if (this.database?.isPg && this.database?.pool) {
            try {
              const { setDurableCache } = require('../enrichment/durable-cache');
              await setDurableCache('scraper_telemetry', scraper.sourceKey, {
                sourceKey: scraper.sourceKey,
                driftDetected: Boolean(driftAlarm && driftAlarm.hasDrift),
                driftAlarm: driftAlarm && driftAlarm.hasDrift ? driftAlarm : null,
                recordsFound: items.length,
                acceptedCount: accepted.length,
                updatedAt: new Date().toISOString(),
              }, { db: this.database, ttlMs: 7 * 24 * 3600 * 1000 });
            } catch {}
          }
          const isPartial = isPartialOrContinuationRun(rawReport, items);
          const nextCursor = rawReport.nextCursor ?? items?.nextCursor ?? null;
          const continuationToken = rawReport.continuationToken ?? rawReport.nextContinuationToken ?? items?.continuationToken ?? items?.nextContinuationToken ?? null;
          const nextContinuationToken = rawReport.nextContinuationToken ?? items?.nextContinuationToken ?? continuationToken;
          const partialSweep = Boolean(rawReport.partialSweep === true || items?.partialSweep === true);
          const hasPendingContinuation = Boolean(
            partialSweep ||
            coverage.truncated === true ||
            rawReport.truncated === true ||
            items?.truncated === true ||
            (nextCursor != null && nextCursor !== '') ||
            (continuationToken != null && continuationToken !== '') ||
            (nextContinuationToken != null && nextContinuationToken !== '')
          );
          this.sourceLastRun.set(scraper.sourceKey, { at: Date.now(), partial: hasPendingContinuation, failed: false, retries: 0 });
          const truncated = Boolean(coverage.truncated === true || rawReport.truncated === true || items?.truncated === true || hasPendingContinuation);
          const hasFailures = hasReportFailures(rawReport);
          let anomalousZeroDrop = false;
          if (!reportOnly && this.collectorRegistry?.getCircuitBreaker(scraper.sourceKey)) {
            if (accepted.length > 0 && !isPartial) {
              this.collectorRegistry.saveSnapshot(scraper.sourceKey, accepted.map((l) => ({ id: l.id })));
              this.collectorRegistry.getCircuitBreaker(scraper.sourceKey).reset();
            } else if (!isPartial && accepted.length === 0 && !hasFailures) {
              const priorSnap = this.collectorRegistry.getSnapshot(scraper.sourceKey);
              if (priorSnap.length > 0) {
                anomalousZeroDrop = true;
                this.collectorRegistry.getCircuitBreaker(scraper.sourceKey).trip(
                  `Anomalous zero-count collection (previous: ${priorSnap.length} listings)`
                );
                console.warn(`[Scheduler] ${scraper.name} returned 0 listings after ${priorSnap.length} previously verified; suppressing absence wipe`);
              }
            }
          }
          const complete = (hasPendingContinuation || hasFailures || anomalousZeroDrop) ? false : (coverage.complete === true || rawReport.complete === true);
          const fullSweepComplete = (isPartial || hasFailures || anomalousZeroDrop) ? false : (coverage.fullSweepComplete === true || rawReport.fullSweepComplete === true);
          const report = (scraper.lastRunReport && typeof scraper.lastRunReport === 'object') || isPartial || items?.report || isListingEnvelope
            ? { outcome: coverage.outcome || (hasPendingContinuation ? 'partial' : null), truncated, complete, fullSweepComplete, partialSweep, nextCursor, continuationToken, nextContinuationToken, scope: coverage.acquisitionScope || null, coverage, ...(rawReport.county ? { county: rawReport.county } : {}), ...(rawReport.state ? { state: rawReport.state } : {}), ...(Array.isArray(rawReport.completedCounties) ? { completedCounties: rawReport.completedCounties } : {}), ...(Array.isArray(rawReport.attemptedStates) ? { attemptedStates: rawReport.attemptedStates } : {}), ...(Array.isArray(rawReport.completedStates) ? { completedStates: rawReport.completedStates } : {}), ...(Array.isArray(rawReport.failures) && rawReport.failures.length ? { failures: rawReport.failures } : {}), ...(Array.isArray(rawReport.statesFailed) && rawReport.statesFailed.length ? { statesFailed: rawReport.statesFailed } : {}), ...(Array.isArray(rawReport.failedCounties) && rawReport.failedCounties.length ? { failedCounties: rawReport.failedCounties } : {}), ...(rawReport.sweepStartedAt ? { sweepStartedAt: rawReport.sweepStartedAt } : {}), ...(rawReport.pagesPreviouslyCommitted != null ? { pagesPreviouslyCommitted: rawReport.pagesPreviouslyCommitted } : {}), ...(rawReport.statesPreviouslyCompleted != null ? { statesPreviouslyCompleted: rawReport.statesPreviouslyCompleted } : {}), ...(typeof rawReport.resumedFromCheckpoint === 'boolean' ? { resumedFromCheckpoint: rawReport.resumedFromCheckpoint } : {}), ...(driftAlarm && driftAlarm.hasDrift ? { driftAlarm } : {}) }
            : (driftAlarm && driftAlarm.hasDrift ? { driftAlarm } : null);
          let observationError = null;
          try {
            // Listing writes above are awaited before the observation boundary.
            await this.onSourceRun(scraper.sourceKey, { listings: accepted, error: null, durationMs: latency, rejectedCount: rejectedForScraper, report, slice: isServerlessSlice, sliceDeadlineAt: options.sliceDeadlineAt || null, enableAssessorHarvest: options.enableAssessorHarvest, enableAssessorBackfill: options.enableAssessorBackfill });
          } catch (error) {
            observationError = error.message;
            console.error('[Scheduler] Could not persist source history:', error.message);
          }
          if (this.discoveryStore && discoveryRun) {
            await assertLease('Collection job lease was lost before source completion');
            await this.discoveryStore.finishRun(discoveryRun.id, {
              status: report?.truncated || report?.complete === false ? 'partial' : 'complete',
              discovered: coverage.counts?.publisherDiscovered ?? itemsToIngest.length,
              accepted: accepted.length,
              rejected: rejectedForScraper + (coverage.counts?.parserRejected ?? coverage.counts?.malformedRows ?? 0),
              coverage,
            },ownership);
            const cursorToken = nextContinuationToken || continuationToken || nextCursor;
            const cursor = cursorToken ? {
              continuationToken: cursorToken,
              sweepStartedAt: scraper.lastRunReport?.sweepStartedAt || items?.sweepStartedAt,
              pagesCommitted: (scraper.lastRunReport?.pagesPreviouslyCommitted || 0) + (scraper.lastRunReport?.pagesFetched || 0),
            } : {};
            await assertLease('Collection job lease was lost before checkpoint advancement');
            await this.discoveryStore.saveCheckpoint(scraper.sourceKey, cursor, collectionScope(scraper),ownership);
          } else {
            const cursorToken = nextContinuationToken || continuationToken || nextCursor;
            if (cursorToken && (report?.complete === false || report?.truncated === true || report?.partialSweep === true)) {
              const checkpointData = {
                continuationToken: cursorToken,
                cursor: cursorToken,
                sweepStartedAt: scraper.lastRunReport?.sweepStartedAt || items?.sweepStartedAt || null,
                pagesCommitted: (scraper.lastRunReport?.pagesPreviouslyCommitted || 0) + (scraper.lastRunReport?.pagesFetched || 0),
              };
              this.sourceCheckpoints.set(scraper.sourceKey, checkpointData);
              if (this.database?.isPg && this.database?.pool) {
                const scope = collectionScope(scraper);
                try { await this.database.pool.query(
                  `INSERT INTO discovery_checkpoints (source_key, cursor, scope_hash, updated_at)
                   VALUES ($1, $2::jsonb, $3, NOW())
                   ON CONFLICT (source_key) DO UPDATE
                   SET cursor = EXCLUDED.cursor, scope_hash = EXCLUDED.scope_hash, updated_at = NOW()`,
                  [scraper.sourceKey, JSON.stringify(checkpointData), scopeHash(scope)]
                ); } catch (err) { console.warn(`[Scheduler] Could not persist ${scraper.sourceKey} checkpoint to PostgreSQL:`, err?.message || err); }
              } else {
                try {
                  const cacheDir = (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.SERVERLESS) ? path.join(require('node:os').tmpdir(), 'property-crawl-cache') : path.resolve(/*turbopackIgnore: true*/ process.cwd(), '.cache');
                  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
                  atomicWriteJsonSync(path.join(cacheDir, `${scraper.sourceKey}-checkpoint.json`), checkpointData);
                } catch (_) {}
              }
            } else if ((report?.complete === true || (!cursorToken && report?.partialSweep === true)) && !hasReportFailures(rawReport) && report?.outcome !== 'failed' && report?.outcome !== 'unverified_empty') {
              this.sourceCheckpoints.delete(scraper.sourceKey);
              if (this.database?.isPg && this.database?.pool) {
                try { await this.database.pool.query('DELETE FROM discovery_checkpoints WHERE source_key = $1', [scraper.sourceKey]); } catch (_) {}
              }
              try {
                const cacheDir = (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.SERVERLESS) ? path.join(require('node:os').tmpdir(), 'property-crawl-cache') : path.resolve(/*turbopackIgnore: true*/ process.cwd(), '.cache');
                const file = path.join(cacheDir, `${scraper.sourceKey}-checkpoint.json`);
                if (fs.existsSync(file)) fs.unlinkSync(file); const sweepFile = path.join(cacheDir, 'sweep-checkpoints', `${scraper.sourceKey}.json`); if (fs.existsSync(sweepFile)) fs.unlinkSync(sweepFile);
              } catch (_) {}
            }
          }
          const sourceResult={ sourceId: scraper.sourceKey, runId: discoveryRun?.id || null, accepted: accepted.length, rejected: rejectedForScraper, error: null, observationError, report };
          Object.defineProperty(sourceResult,'acceptedListings',{value:accepted,enumerable:false});
          sourceResults.push(sourceResult);
          console.log(`[Scheduler] ${scraper.name} completed successfully (${accepted.length} accepted, ${itemsToIngest.length - accepted.length} rejected)`);
          return accepted.length;
        } catch (err) {
          if(err?.code==='DISCOVERY_JOB_LEASE_LOST')throw err;
          const latency = Date.now() - scraperStart;

          if (typeof err !== 'undefined') { const priorRetries = this.sourceLastRun.get(scraper.sourceKey)?.retries || 0; this.sourceLastRun.set(scraper.sourceKey, { at: Date.now(), partial: false, failed: true, retries: priorRetries + 1, error: err.message }); }
          const telemetryScopeKey = deriveTelemetryScopeKey(scraper, scraper.lastRunReport);
          this.telemetry.recordRun(scraper.name, [], latency, err, {
            domHashes: scraper._driftSamples ? Object.fromEntries(scraper._driftSamples) : {},
            scopeKey: telemetryScopeKey,
            rejectedCount: rejectedForScraper,
            errorCode: err.code || err.name,
            circuitOpen: Boolean(scraper.circuitBreaker && scraper.circuitBreaker.isOpen()),
            circuitReason: scraper.circuitBreaker && scraper.circuitBreaker.lastFailureReason
          });
          const errorDetails=err&&err.transportCode?{code:err.transportCode,hostname:err.hostname||null,retryable:err.retryable===true}:null;
          sourceResults.push({ sourceId: scraper.sourceKey, accepted: 0, rejected: rejectedForScraper, error: err.message, ...(errorDetails?{errorDetails}:{}) });
          if(this.discoveryStore&&discoveryRun)try{await assertLease();await this.discoveryStore.finishRun(discoveryRun.id,{status:'failed',rejected:rejectedForScraper,error:err.message},ownership);}catch(finishError){if(finishError?.code==='DISCOVERY_JOB_LEASE_LOST')throw finishError;}
          try { await this.onSourceRun(scraper.sourceKey, { listings: [], error: err.message, durationMs: latency, rejectedCount: rejectedForScraper, slice: isServerlessSlice, enableAssessorHarvest: options.enableAssessorHarvest, enableAssessorBackfill: options.enableAssessorBackfill }); }
          catch (historyError) { console.error('[Scheduler] Could not persist source history:', historyError.message); }
          console.error(`[Scheduler] ${scraper.name} encountered an error:`, err.message);
          return 0;
        }
      });
      const leaseFailure=workerResults.find(entry=>entry.status==='rejected'&&entry.reason?.code==='DISCOVERY_JOB_LEASE_LOST');
      if(leaseFailure)throw leaseFailure.reason;
      if (isServerlessSlice && typeof this.telemetry?.flush === 'function') this.telemetry.flush();

      const duration = Date.now() - startTime;
      console.log(`[Scheduler] Ingestion cycle finished. Ingested ${totalIngested} listings in ${duration}ms`);
      const result = { totalIngested, totalRejected, durationMs: duration, skipped: false, slice: isServerlessSlice, sourceResults, completeCycle, jobId: cycleContext?.jobId || options.jobId || null };
      if (!options.coordinatorManaged) {
        try { await this.onCycleComplete(result, { ...cycleContext, completeCycle, slice: isServerlessSlice, sliceDeadlineAt: options.sliceDeadlineAt || null, trigger: options.trigger || 'scheduler', ...ownership, leaseGuard }); }
        catch (error) { console.error('[Scheduler] Could not finalize collection job:', error.message); if(error?.code==='DISCOVERY_JOB_LEASE_LOST')throw error; }
      }
      return result;
    } finally {
      stopCycle();
    }
  }

  getCollectorRegistryTelemetry() {
    return this.collectorRegistry ? this.collectorRegistry.getAllTelemetry() : {};
  }
}

const scheduler = new IngestionScheduler({ cadenceAware: true,
  discoveryStore: process.env.DISCOVERY_MODE === 'advanced' && db.isPg ? require('../discovery/store').createDiscoveryStore(db) : null,
  async onSourceRun(sourceId, run) {
    const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
    const { mergeLiveRecords } = require('../db/live-record-store');
    const { recordSourceRun } = require('../db/observations-persistence');
    // Harvest enrolled-county assessor rolls before the record is cached or
    // snapshotted: the bid-to-value signal stays dark without a valuation
    // band (0 of 10,285 live records carry one), and the county roll is the
    // honest source where a statutory market conversion is enrolled.
    // Bounded per run, disk-cached, fail-open.
    const isSliceRun = Boolean(run.slice || process.env.VERCEL === '1' || process.env.NOW_REGION);
    const shouldHarvest = run.enableAssessorHarvest !== undefined
      ? Boolean(run.enableAssessorHarvest)
      : (isSliceRun ? false : (this?.enableAssessorHarvest ?? scheduler?.enableAssessorHarvest ?? true));
    if (!run.error && run.listings.length && shouldHarvest) {
      try {
        const { harvestAssessorRolls } = require('../enrichment/assessor-harvest');
        // onHarvested persists each roll the moment it attaches: the harvest
        // can run for minutes and the process can die mid-loop (host
        // spin-down, deploy) — a batch persist at the end would lose all of it.
        let persistedFromRun = 0;
        const harvest = await harvestAssessorRolls(run.listings, {
          maxDurationMs: 25_000,
          onHarvested: async (listing) => {
            if (!listing?.provenance?.derivedFields?.assessorRoll) return;
            try {
              await runBgDb(db, () => db.createListing(listing));
              persistedFromRun += 1;
            } catch (persistError) {
              console.warn('[Scheduler] Could not persist harvested assessor roll to DB (non-fatal):', persistError.message);
            }
          },
        });
        if (harvest.harvested > 0) {
          console.log(`[Scheduler] Harvested ${harvest.harvested} assessor roll(s) for ${sourceId} (persisted ${persistedFromRun})`);
        }
      } catch (error) {
        console.warn('[Scheduler] Assessor roll harvest failed (non-fatal):', error.message);
      }
    }
    // Backfill stored, roll-less listings in converted-county states: the
    // ingest-time harvest only sees the listings this run observed, so records
    // ingested before a county's enrollment stay dark until a full sweep
    // re-observes them. Bounded per run, cache-backed, fail-open.
    const shouldBackfill = run.enableAssessorBackfill !== undefined
      ? Boolean(run.enableAssessorBackfill)
      : (isSliceRun ? false : (this?.enableAssessorBackfill ?? scheduler?.enableAssessorBackfill ?? true));
    if (shouldRunBackfill((this && typeof this === 'object') ? this : scheduler, shouldBackfill, run)) {
    try {
      const { backfillAssessorRolls, resolveNjCadastralBatch } = require('../enrichment/assessor-backfill');
      const backfill = await executeAssessorBackfillStep((this && typeof this === 'object') ? this : scheduler, db, () => backfillAssessorRolls({ db, limit: 25 }));
      if (sourceId === 'civilview' && (backfill.njEnriched || 0) === 0) {
        const njBatch = await runBgDb(db, () => resolveNjCadastralBatch({ db, limit: 25 }));
        backfill.njEnriched = njBatch.njEnriched || 0;
        backfill.persisted += njBatch.persisted || 0;
        if (njBatch.njEnriched > 0) {
          console.log(`[Scheduler] Backfilled ${njBatch.persisted} NJ cadastral/geocode record(s) (enriched ${njBatch.njEnriched}, notFound ${njBatch.notFound}, failed ${njBatch.failed})`);
        }
      }
      if (backfill.harvested > 0 || (backfill.njEnriched || 0) > 0) {
        console.log(`[Scheduler] Backfilled ${backfill.persisted} stored assessor/NJ cadastral record(s) (harvested ${backfill.harvested}, njEnriched ${backfill.njEnriched || 0}, notFound ${backfill.notFound}, failed ${backfill.failed})`);
      }
    } catch (error) {
      console.warn('[Scheduler] Assessor roll backfill failed (non-fatal):', error.message);
    }
    }
    // PostgreSQL already committed listing projections and immutable evidence.
    // The bounded demo cache cannot represent a national or resumed sweep.
    const reportForAbsence = run.report && typeof run.report === 'object' ? run.report : null;
    const isPartialForDb = isPartialOrContinuationRun(reportForAbsence, run);
    const runCompletedForDb = Boolean(reportForAbsence && reportForAbsence.complete === true && !isPartialForDb && !hasReportFailures(reportForAbsence));
    if (!run.error && run.listings.length) {
      const targetDb = (this && this.database) || scheduler?.database || db;
      if (runCompletedForDb && typeof targetDb.reconcilePublisherAbsence === 'function') {
        try {
          await reconcileAbsenceBg(targetDb,
            sourceId,
            run.listings.map((listing) => listing && listing.id).filter(Boolean),
            {
              runCompleted: true,
              county: reportForAbsence?.county || run?.county || null,
              state: reportForAbsence?.state || run?.state || null,
            }
          );
        } catch (absenceError) {
          console.warn('[Scheduler] Publisher absence reconciliation failed (non-fatal):', absenceError.message);
        }
      }
    }
    if (!run.error && Array.isArray(run.report?.completedStates) && Array.isArray(run.report?.attemptedStates) && !runCompletedForDb) {
      const targetDb = (this && this.database) || scheduler?.database || db;
      if (typeof targetDb.reconcilePublisherAbsence === 'function') {
        const completedSet = new Set(run.report.completedStates.map((s) => String(s || '').toUpperCase()));
        const failedSet = new Set((run.report.failures || []).map((f) => String(f?.state || '').toUpperCase()));
        for (const rawSt of run.report.attemptedStates) {
          const st = String(rawSt || '').toUpperCase();
          if (!st || !completedSet.has(st) || failedSet.has(st)) continue;
          const stateSeenIds = run.listings.filter((l) => l && String(l.state || '').toUpperCase() === st && l.id).map((l) => l.id);
          if (stateSeenIds.length === 0) continue;
          try {
            await reconcileAbsenceBg(targetDb, sourceId, stateSeenIds, { runCompleted: true, state: st });
          } catch (absenceError) {
            console.warn(`[Scheduler] State absence reconciliation failed for ${st} (non-fatal):`, absenceError.message);
          }
        }
      }
    }
    if (!run.error && Array.isArray(run.report?.completedCounties) && !runCompletedForDb) {
      const targetDb = (this && this.database) || scheduler?.database || db;
      if (typeof targetDb.reconcilePublisherAbsence === 'function') {
        for (const countyEntry of run.report.completedCounties) {
          if (!countyEntry?.county || !countyEntry?.state || !Array.isArray(countyEntry.seenIds) || countyEntry.seenIds.length === 0 || isCountyFailedInReport(countyEntry, run.report)) continue;
          try {
            await reconcileAbsenceBg(targetDb,
              sourceId,
              countyEntry.seenIds,
              { runCompleted: true, county: countyEntry.county, state: countyEntry.state }
            );
          } catch (absenceError) {
            console.warn(`[Scheduler] County absence reconciliation failed for ${countyEntry.county}, ${countyEntry.state} (non-fatal):`, absenceError.message);
          }
        }
      }
    }
    const hasSliceTime = (reserveMs = 2500) => !Number.isFinite(run.sliceDeadlineAt) || (Date.now() + reserveMs) < run.sliceDeadlineAt;
    if (!run.error && run.listings.length && hasSliceTime(4000)) {
      const targetDb = (this && this.database) || scheduler?.database || db;
      if (typeof targetDb.reconcileDuplicateDockets === 'function') {
        try {
          const dupOut = await runBgDb(targetDb, () => targetDb.reconcileDuplicateDockets(sourceId, run.listings));
          if (dupOut?.superseded > 0) {
            console.log(`[Scheduler] Reconciled ${dupOut.superseded} duplicate docket listing(s) for ${sourceId}`);
          }
        } catch (dupError) {
          console.warn('[Scheduler] Duplicate docket reconciliation failed (non-fatal):', dupError.message);
        }
      }
    }
    if (!run.error && run.listings.length && !db.isPg) {
      // A complete, non-truncated run may annotate same-source records that
      // were absent from that index. The store keeps the record and does not
      // write sold or closed. Error, partial, truncated, or no report must
      // not annotate. run.report.complete / run.report.truncated is the gate.
      const report = run.report && typeof run.report === 'object' ? run.report : null;
      const isPartialLive = isPartialOrContinuationRun(report, run);
      const runCompleted = Boolean(report && report.complete === true && !isPartialLive && !hasReportFailures(report));
      try {
        mergeLiveRecords(
          process.env.PROPERTY_LIVE_CACHE_PATH || path.resolve(__dirname, '../../.cache/live-listings.json'),
          run.listings,
          { sourceKey: sourceId, runCompleted }
        );
      } catch (error) {
        // Advanced discovery has already committed each listing and its raw
        // publisher snapshot atomically.  The bounded JSON cache is only a
        // compatibility projection and must not invalidate durable evidence.
        if (!db.isPg) throw error;
        console.warn('[Scheduler] Live compatibility cache was not updated:', error.message);
      }
    }
    // PostgreSQL is the operational observation store (migrations 025 + 027):
    // advancing snapshots are inserted into source_observations and the run
    // metadata is upserted into source_observation_runs. Without a reachable
    // database this throws and the caller logs "Could not persist source
    // history" — there is deliberately no local file to fall back to, so a
    // dead database can never read as "no observations recorded".
    let observationResult = null;
    try {
      observationResult = await runBgDb(db, () => recordSourceRun(db.pool, sourceId, run));
    } catch (obsErr) {
      console.warn('[Scheduler] Source observation run was not recorded to PostgreSQL:', obsErr.message);
    }

    // Refresh the triage_priority cache for the listings this run advanced.
    // The route's write-through covers listings people evaluate; this fills
    // the rest the moment their evidence changes, so hunt sorting does not
    // wait on views. Best-effort and bounded per run.
    if (observationResult?.snapshots && observationResult.snapshots.length && hasSliceTime(3500)) {
      try {
        const { recomputeTriageForListings } = require('../db/observations-persistence');
        const advancedIds = new Set(observationResult.snapshots.map((snapshot) => snapshot.listingId));
        const advanced = run.listings.filter((listing) => listing && advancedIds.has(listing.id));
        const refreshed = await runBgDb(db, () => recomputeTriageForListings(db.pool, advanced, {}));
        if (refreshed.updated > 0) {
          console.log(`[Scheduler] Refreshed triage_priority for ${refreshed.updated} listing(s) from ${sourceId}`);
        }
      } catch (error) {
        console.warn('[Scheduler] triage_priority was not refreshed:', error.message);
      }
    }

    // Fire saved-search alerts for newly accepted listings (the core of the
    // "saved-search alerts" feature). This runs for the configured workspace
    // identity so that persisted alert_matches become visible via
    // /api/alerts/matches. Non-fatal: a failure here must never break ingestion.
    if (Array.isArray(run.listings) && run.listings.length > 0 && hasSliceTime(3000)) {
      try {
        const { runAlertsForUser } = require('../intelligence/alerts-runner');
        const { accountServiceFor } = require('../accounts/store');
        const wsId = process.env.PROPERTY_WORKSPACE_ID || 'operator';
        const userIds = new Set([`workspace:${wsId}`, ...(typeof db.listSavedSearchUserIds === 'function' ? await db.listSavedSearchUserIds() : [])]);
        const accounts = accountServiceFor(db);
        for (const userId of userIds) {
          if (!hasSliceTime(2000)) break;
          // Members get saved-search alerts only while their subscription is active.
          const accountId = userId.startsWith('account:') ? userId.slice(8) : (userId.startsWith('acct_') ? userId : null);
          if (accountId && !(await accounts.get(accountId))?.entitled) continue;
          if (!userId.startsWith('workspace:') && !accountId && !userId.startsWith('device:')) continue;
          const alertResult = await runBgDb(db, () => runAlertsForUser({ userId, listings: run.listings, database: db }));
          if (alertResult && alertResult.totalNewMatches > 0) {
            console.log(`[Alerts] ${alertResult.totalNewMatches} new matches across ${alertResult.searches} searches for ${userId}`);
          }
        }
      } catch (alertErr) {
        console.warn('[Alerts] Saved search alert processing failed (non-fatal):', alertErr && alertErr.message);
      }
    }

    // Snapshot the freshly-observed listings so the price-drop detector
    // has a prior-bid reference on the next ingestion cycle. Snapshots
    // are idempotent on (listing_id, source_observed_at), so re-running
    // the same scrape does not create duplicate history rows. Non-fatal
    // — a failure here must never break ingestion.
    if (Array.isArray(run.listings) && run.listings.length > 0 && hasSliceTime(2000)) {
      try {
        const recorded = await runBgDb(db, () => db.recordListingHistorySnapshots(run.listings));
        if (recorded > 0) {
          console.log(`[History] Snapshotted ${recorded} listings for price-drop tracking.`);
        }
      } catch (historyErr) {
        console.warn('[History] Listing history snapshot failed (non-fatal):', historyErr && historyErr.message);
      }
    }
  },
});

// The singleton also creates durable jobs for boot/interval/CLI cycles.  A
// route-created job supplies its id, so retrying that request never produces a
// second hunt pass for the same completed cycle.
const { createCollectionCoordinator } = require('../sources/collection-coordinator');
const collectionCoordinator = createCollectionCoordinator({ scheduler, database: db });
scheduler.collectionCoordinator = collectionCoordinator;
scheduler.onCycleStart = async ({ jobId, trigger, sourceIds }) => {
  if (jobId) return { jobId };
  const job = await collectionCoordinator.store.createOrReuse({ sourceIds, trigger });
  if(typeof collectionCoordinator.store.claim!=='function')return {jobId:job.id};
  const owner=`scheduler:${process.pid}:${crypto.randomUUID()}`;
  const claimed=await collectionCoordinator.store.claim(job.id,owner,300);
  if(!claimed){const error=new Error('Collection job is already claimed');error.code='DISCOVERY_JOB_LEASE_LOST';throw error;}
  await collectionCoordinator.store.update(job.id, { status: 'running', started: true, stage: { name: 'collection', value: { status: 'running' } } });
  return { jobId: job.id, owner, leaseGuard: async()=>collectionCoordinator.store.renewClaim(job.id,owner,300) };
};
scheduler.onCycleComplete = async (result, context = {}) => {
  const hasCycleTime = (reserveMs = 2500) => !Number.isFinite(context.sliceDeadlineAt) || (Date.now() + reserveMs) < context.sliceDeadlineAt;
  const id = context.jobId || result.jobId;
  if (id) {
    if (!hasCycleTime(3000)) {
      await collectionCoordinator.store.update(id, {
        status: 'completed',
        completed: true,
        result,
        stage: { name: 'hunts', value: { status: 'skipped', reason: 'serverless_slice_budget' } },
      }).catch(() => {});
    } else {
      await collectionCoordinator.finalize(id, result, { owner: context.owner, leaseGuard: context.leaseGuard });
    }
  }
  const ingestedCount = Number(result?.totalIngested ?? result?.accepted ?? 0);
  if (db.isPg && typeof db.reconcileCrossSourceDuplicates === 'function' && ingestedCount > 0 && hasCycleTime(3000)) {
    try {
      await runBgDb(db, () => db.reconcileCrossSourceDuplicates());
    } catch (recErr) {
      console.warn('[Scheduler] Cross-source duplicate reconciliation warning:', recErr?.message || recErr);
    }
  }
  if (db.isPg && typeof db.purgeStaleListings === 'function' && !(context.slice || result.slice || process.env.VERCEL === '1' || process.env.NOW_REGION)) {
    try {
      const purged = await runBgDb(db, () => db.purgeStaleListings());
      if (purged?.deleted > 0 || purged?.observationsDeleted > 0) {
        console.log(`[Scheduler] Auto-purged ${purged.deleted || 0} stale/archive listing(s) and ${purged.observationsDeleted || 0} stale observation(s).`);
      }
    } catch (purgeErr) {
      console.warn('[Scheduler] Automatic stale listing cleanup warning:', purgeErr?.message || purgeErr);
    }
  }
};

if (require.main === module) {
  scheduler.runAll().then(() => process.exit(0)).catch((error) => {
    console.error('[Scheduler] Fatal run error:', error);
    process.exit(1);
  });
}

module.exports = scheduler;
module.exports.IngestionScheduler = IngestionScheduler;
module.exports.DEFAULT_CONCURRENCY = DEFAULT_CONCURRENCY;
module.exports.MAX_INTERVAL_HOURS = MAX_INTERVAL_HOURS;
module.exports.MAX_CONCURRENCY = MAX_CONCURRENCY;
module.exports.MIN_INTERVAL_HOURS = MIN_INTERVAL_HOURS;
module.exports.mapWithConcurrency = mapWithConcurrency;
module.exports.normalizeConcurrency = normalizeConcurrency;
module.exports.parseScrapeIntervalHours = parseScrapeIntervalHours;
module.exports.shouldAllowRealScrapers = shouldAllowRealScrapers;
module.exports.backgroundCollectionEnabled = backgroundCollectionEnabled;
module.exports.backgroundCollectionReason = backgroundCollectionReason;
module.exports.collectionRuntimeStatus = collectionRuntimeStatus;
module.exports.sourcesForWave = sourcesForWave;
module.exports.isPartialOrContinuationRun = isPartialOrContinuationRun;
module.exports.admitListingsScrapers = admitListingsScrapers;
module.exports.isBlockedCatalogSource = isBlockedCatalogSource;
