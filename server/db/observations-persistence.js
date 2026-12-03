'use strict';

// server/db/observations-persistence.js
//
// PostgreSQL is the sole operational store for source observation history
// (migration 025) and collection-run metadata (migration 027). The bounded
// JSON file store this layer once mirrored was retired after its history was
// imported by scripts/import-observation-store.js; every reader and writer
// below talks to Postgres only. Without Postgres the observation surfaces
// report unavailability — the same posture the listing API takes
// (server/db/client.js: no inventory is served from a fallback).
//
//   - recordSourceRun: the ingest write path. Validates the run's live
//     listings, snapshots the ones that advance a record, inserts them
//     idempotently into `source_observations`, and upserts the source's run
//     metadata into `source_observation_runs`.
//   - loadObservationsFromRecord / loadObservationsForRecord: evaluator-shaped
//     per-listing history, rebuilt by replaying the same compareSnapshots
//     classifier the write path uses, so no reader can classify a transition
//     differently than the ingest path did.
//   - loadObservationsFromPg: whole-store view ({runs, records, signals}) for
//     the /sources change-detection page. Change events are derived on read
//     from consecutive snapshot pairs — there is no stored event log to fall
//     behind the classifier.
//   - observationStoreStats: Postgres-backed capacity facts for /api/health.
//   - updateTriagePriority: write-through refresh for listings.triage_priority.
//   - recomputeTriageForListings: ingest-time refresh for the listings a run
//     advanced.

const crypto = require('node:crypto');
const { acceptedLiveListings, compareSnapshots, snapshot } = require('../sources/observations');

const MAX_ROWS_PER_STATEMENT = 200;
const EVENT_NEXT_STEP = 'Open the current publisher record and confirm the sale terms before acting.';

function observationRowId(sourceId, recordId, observedAt) {
  return crypto.createHash('sha256').update(`${sourceId}\n${recordId}\n${observedAt}`).digest('hex');
}

function recordKeyFor(source, recordId) {
  return crypto.createHash('sha256').update(`${source}\n${recordId}`).digest('hex');
}

function toIsoDate(value) {
  const parsed = Date.parse(String(value || '').slice(0, 10));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null;
}

function isoOrNull(value) {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function slimSnapshotForRawPayload(snapshot) {
  const { noticeExcerpt: _omit, ...rest } = snapshot || {};
  return rest;
}

function snapshotToRow(sourceId, snapshot) {
  const fields = snapshot && typeof snapshot === 'object' ? snapshot.fields || {} : {};
  const openingBid = Number(fields.openingBid);
  return [
     snapshot.id || observationRowId(sourceId, snapshot.recordId, snapshot.observedAt),
    String(snapshot.listingId || '').slice(0, 64),
    sourceId,
    String(snapshot.recordId || '').slice(0, 128),
    snapshot.observedAt,
    Number.isFinite(openingBid) && openingBid > 0 ? openingBid : null,
    toIsoDate(fields.saleDate),
    String(fields.status || '').slice(0, 64) || null,
    fields.deposit != null ? String(fields.deposit) : null,
    fields.address != null ? String(fields.address) : null,
    snapshot.noticeExcerpt != null ? String(snapshot.noticeExcerpt) : null,
    /^[a-f0-9]{64}$/i.test(String(snapshot.noticeSha256 || '')) ? snapshot.noticeSha256 : null,
    JSON.stringify(slimSnapshotForRawPayload(snapshot)),
  ];
}

async function persistSourceObservations(pool, sourceId, snapshots) {
  if (!pool || !sourceId || !Array.isArray(snapshots) || snapshots.length === 0) {
    return { persisted: 0 };
  }
  // source_observations.source_key REFERENCES sources(key). A single unknown
  // source aborts the whole INSERT batch on the foreign-key violation, losing
  // every snapshot in it. Check first and skip the mirror instead.
  if (sourceId === 'detroit-dlba') {
    await pool.query(
      'INSERT INTO sources (key, label, tier, color, note, website_url) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING',
      ['detroit-dlba', 'Detroit Land Bank', 'B', '#059669', 'Official Detroit Land Bank Authority ArcGIS Open Data (actively for-sale properties)', 'https://buildingdetroit.org']
    ).catch(() => {});
  }
  const known = await pool.query('SELECT 1 FROM sources WHERE key = $1', [sourceId]);
  if (!known.rows.length) return { persisted: 0, skipped: 'unknown_source' };
  const rows = [];
  for (const snapshot of snapshots) {
    if (!snapshot || !snapshot.recordId || !snapshot.observedAt) continue;
    rows.push(snapshotToRow(sourceId, snapshot));
  }
  if (!rows.length) return { persisted: 0 };

  let persisted = 0;
  for (let offset = 0; offset < rows.length; offset += MAX_ROWS_PER_STATEMENT) {
    const batch = rows.slice(offset, offset + MAX_ROWS_PER_STATEMENT);
    const params = [];
    const values = batch.map((row) => {
      const placeholders = row.map((value) => {
        params.push(value);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    const result = await pool.query(
      `INSERT INTO source_observations
         (id, listing_id, source_key, record_id, observed_at, opening_bid,
          sale_date, status, deposit, address, notice_excerpt, notice_sha256, raw_payload)
       VALUES ${values.join(', ')}
       ON CONFLICT (id) DO NOTHING`,
      params,
    );
    persisted += result.rowCount || 0;
  }
  return { persisted };
}

function rowToSnapshot(row) {
  return {
    ...(row.id !== undefined ? { id: row.id } : {}),
    listingId: row.listing_id,
    recordId: row.record_id,
    observedAt: row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at || ''),
    sourceUrl: row.source_url || null,
    state: row.state || null,
    county: row.county || null,
    ...(row.notice_sha256 !== undefined ? { noticeSha256: row.notice_sha256 } : {}),
    fields: {
      openingBid: row.opening_bid != null ? Number(row.opening_bid) : null,
      saleDate: row.sale_date instanceof Date ? new Date(row.sale_date).toISOString().slice(0, 10) : row.sale_date,
      status: row.status,
      deposit: row.deposit,
      address: row.address,
    },
  };
}

// Rebuilds the { records, signals } shape the evaluator consumes for one
// listing. Change events are regenerated by replaying compareSnapshots over
// the persisted snapshots in observation order — the same classifier the
// ingest path uses — so a relist or bid reduction cannot be classified one
// way at ingest and another way here.
function buildObservationsBundle(sourceKey, recordId, rows) {
  if (!Array.isArray(rows) || !rows.length) return { records: {}, signals: [] };
  const recordIdStr = String(recordId);
  const snapshots = rows.map(rowToSnapshot);
  const signals = [];
  for (let index = 1; index < snapshots.length; index++) {
    for (const change of compareSnapshots(snapshots[index - 1], snapshots[index])) {
      signals.push({
        id: `${observationRowId(sourceKey, recordIdStr, snapshots[index].observedAt)}-${change.field}`.slice(0, 24),
        kind: change.kind,
        field: change.field,
        before: change.before,
        after: change.after,
        listingId: snapshots[index].listingId,
        recordId: recordIdStr,
        observedAt: snapshots[index].observedAt,
      });
    }
  }
  return {
    records: {
      [recordKeyFor(sourceKey, recordIdStr)]: {
        firstObservedAt: snapshots[0].observedAt,
        observations: snapshots.length,
        // All persisted snapshots count as history here: the evaluator
        // compares each against the current live status, so a snapshot that
        // was inactive followed by a live record that is active is a
        // returned-to-market transition even when no newer snapshot exists.
        history: snapshots,
      },
    },
    signals,
  };
}

async function loadObservationsForRecord(pool, listing) {
  if (!pool || !listing?.source || !listing?.provenance?.recordId) {
    return { records: {}, signals: [] };
  }
  const params = [listing.source, String(listing.provenance.recordId)];
  let result;
  try {
    result = await pool.query(
      `SELECT DISTINCT ON (id)
              listing_id, record_id, observed_at, opening_bid, sale_date, status, deposit, address,
              source_url, state, county
         FROM (
           SELECT id, listing_id, record_id, observed_at, opening_bid, sale_date, status, deposit, address,
                  raw_payload->>'sourceUrl' AS source_url, raw_payload->>'state' AS state, raw_payload->>'county' AS county
             FROM source_observations
            WHERE source_key = $1 AND record_id = $2
           UNION ALL
           SELECT id, listing_id, record_id, observed_at, opening_bid, sale_date, status, deposit, NULL::text AS address,
                  NULL::text AS source_url, NULL::text AS state, NULL::text AS county
             FROM source_observations_archive
            WHERE source_key = $1 AND record_id = $2
         ) combined
        ORDER BY id, observed_at ASC
        LIMIT 200`,
      params,
    );
    if (result?.rows?.length > 1) {
      result.rows.sort((a, b) => new Date(a.observed_at).getTime() - new Date(b.observed_at).getTime());
    }
  } catch {
    result = await pool.query(
      `SELECT listing_id, record_id, observed_at, opening_bid, sale_date, status, deposit, address,
              raw_payload->>'sourceUrl' AS source_url, raw_payload->>'state' AS state, raw_payload->>'county' AS county
         FROM source_observations
        WHERE source_key = $1 AND record_id = $2
        ORDER BY observed_at ASC, id ASC
        LIMIT 200`,
      params,
    );
  }
  return buildObservationsBundle(listing.source, listing.provenance.recordId, result.rows);
}

// Reads the record's most recent observation per record and rejects snapshots
// that do not advance it — the exact gate the retired file store applied, so
// late-arriving stale captures can never rewrite a newer observation.
async function latestObservedAtByRecord(pool, sourceId, recordIds) {
  if (!recordIds.length) return new Map();
  const result = await pool.query(
    `SELECT record_id, max(observed_at) AS latest_observed_at
       FROM source_observations
      WHERE source_key = $1 AND record_id = ANY($2::text[])
      GROUP BY record_id`,
    [sourceId, recordIds],
  );
  return new Map(result.rows.map((row) => [String(row.record_id), new Date(row.latest_observed_at).getTime()]));
}

// Mirrors the retired file store's runs[sourceId] arithmetic exactly,
// including counting accepted-but-not-advancing listings as rejected. The
// prior-dependent fields (last_success_at, last_non_empty_at, runs_count) are
// computed in UPSERT_RUN_SQL so the read-modify-write is a single statement.
function runMetadataParams(sourceId, run, applied, nowIso) {
  return [
    sourceId,
    nowIso,
    applied,
    Math.max(0, Number(run.evidenceCount) || 0),
    Math.max(0, Number(run.rejectedCount) || 0) + (run.listings || []).length - applied,
    run.error ? String(run.error).slice(0, 300) : null,
    Math.max(0, Number(run.durationMs) || 0),
  ];
}

const UPSERT_RUN_SQL = `
  INSERT INTO source_observation_runs AS r
    (source_key, last_run_at, last_success_at, last_non_empty_at, accepted_count,
     evidence_count, rejected_count, error, duration_ms, runs_count, updated_at)
  VALUES ($1, $2::timestamptz,
          CASE WHEN $6::text IS NULL THEN $2::timestamptz ELSE NULL END,
          CASE WHEN $3::int > 0 THEN $2::timestamptz ELSE NULL END,
          $3::int, $4::int, $5::int, $6::text, $7::bigint, 1, NOW())
  ON CONFLICT (source_key) DO UPDATE SET
    last_run_at = EXCLUDED.last_run_at,
    last_success_at = CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.last_run_at ELSE r.last_success_at END,
    last_non_empty_at = CASE WHEN EXCLUDED.accepted_count > 0 THEN EXCLUDED.last_run_at ELSE r.last_non_empty_at END,
    accepted_count = EXCLUDED.accepted_count,
    evidence_count = EXCLUDED.evidence_count,
    rejected_count = EXCLUDED.rejected_count,
    error = EXCLUDED.error,
    duration_ms = EXCLUDED.duration_ms,
    runs_count = r.runs_count + 1,
    updated_at = NOW()`;

function isSnapshotPairUnchanged(a, b) {
  const diff = compareSnapshots(a, b);
  return Array.isArray(diff) ? diff.length === 0 : diff?.changed === false;
}

// Ingest write path. PostgreSQL only: without a pool this throws, and the
// caller reports a failed collection run — a dead database must never read as
// "no observations recorded".
async function recordSourceRun(pool, sourceId, run, options = {}) {
  if (!pool) throw new Error('Source observations require PostgreSQL (DATABASE_URL is not configured)');
  if (!/^[a-z][a-z0-9_-]{1,79}$/.test(sourceId)) throw new Error('Invalid observation source');
  const nowIso = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  // source_observation_runs.source_key REFERENCES sources(key). An unknown
  // source skips its writes instead of aborting on the foreign key.
  if (sourceId === 'detroit-dlba') {
    await pool.query(
      'INSERT INTO sources (key, label, tier, color, note, website_url) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING',
      ['detroit-dlba', 'Detroit Land Bank', 'B', '#059669', 'Official Detroit Land Bank Authority ArcGIS Open Data (actively for-sale properties)', 'https://buildingdetroit.org']
    ).catch(() => {});
  }
  const known = await pool.query('SELECT 1 FROM sources WHERE key = $1', [sourceId]);
  if (!known.rows.length) return { accepted: 0, newSignals: 0, snapshots: [], skipped: 'unknown_source' };

  const acceptedListings = acceptedLiveListings(sourceId, run, nowIso);
  const recordIds = [...new Set(acceptedListings.map((listing) => String(listing.provenance.recordId)))];
  const latestObserved = await latestObservedAtByRecord(pool, sourceId, recordIds);

  const historyByRecord = new Map();
  if (!run.error && recordIds.length > 0) {
    const histRes = await pool.query(
      `SELECT id, listing_id, source_key, record_id, observed_at,
              opening_bid, sale_date, status, deposit, address, notice_sha256,
              raw_payload->>'sourceUrl' AS source_url,
              raw_payload->>'state' AS state,
              raw_payload->>'county' AS county
         FROM source_observations
        WHERE source_key = $1 AND record_id = ANY($2::text[])
        ORDER BY record_id ASC, observed_at ASC, id ASC`,
      [sourceId, recordIds],
    );
    for (const row of (histRes?.rows || [])) {
      if (!row || !row.record_id || !row.observed_at) continue;
      const recKey = String(row.record_id);
      const snap = rowToSnapshot(row);
      if (!historyByRecord.has(recKey)) historyByRecord.set(recKey, []);
      historyByRecord.get(recKey).push(snap);
      const ts = Date.parse(snap.observedAt);
      if (Number.isFinite(ts)) {
        const prevTs = latestObserved.get(recKey);
        if (prevTs === undefined || ts > prevTs) latestObserved.set(recKey, ts);
      }
    }
  }

  // Only snapshots that actually advance the record are stored. An error run
  // stores none: a failed request is never evidence about sale terms.
  const advancing = [];
  const toInsert = [];
  const pendingRollForward = new Map();
  let persistedCount = 0;
  let rolledForward = 0;

  if (!run.error) {
    for (const listing of acceptedListings) {
      const nextObservation = snapshot(listing);
      const recKey = String(nextObservation.recordId);
      const priorMs = latestObserved.get(recKey);
      if (priorMs !== undefined && Date.parse(nextObservation.observedAt) <= priorMs) continue;
      latestObserved.set(recKey, Date.parse(nextObservation.observedAt));
      nextObservation.id = observationRowId(sourceId, nextObservation.recordId, nextObservation.observedAt);
      advancing.push(nextObservation);

      if (!historyByRecord.has(recKey)) historyByRecord.set(recKey, []);
      const historyRows = historyByRecord.get(recKey);

      if (historyRows.length >= 2) {
        const nMinus2 = historyRows[historyRows.length - 2];
        const nMinus1 = historyRows[historyRows.length - 1];
        const unchanged = isSnapshotPairUnchanged(nMinus2, nMinus1)
          && isSnapshotPairUnchanged(nMinus1, nextObservation)
          && (nMinus2.noticeSha256 || null) === (nMinus1.noticeSha256 || null)
          && (nMinus1.noticeSha256 || null) === (nextObservation.noticeSha256 || null);

        if (unchanged && nMinus1.id != null) {
          const observedAt = nextObservation.observedAt;
          pendingRollForward.set(nMinus1.id, {
            id: nMinus1.id,
            observedAt,
            rawPayload: JSON.stringify(slimSnapshotForRawPayload(nextObservation)),
          });
          nMinus1.observedAt = observedAt;
          continue;
        }
      }

      toInsert.push(nextObservation);
      historyRows.push(nextObservation);
    }
  }

  if (toInsert.length > 0) {
    const persisted = await persistSourceObservations(pool, sourceId, toInsert);
    persistedCount += persisted.persisted || 0;
  }

  if (pendingRollForward.size > 0) {
    const ROLL_FORWARD_BATCH_SIZE = 500;
    const rollForwards = [...pendingRollForward.values()];
    for (let offset = 0; offset < rollForwards.length; offset += ROLL_FORWARD_BATCH_SIZE) {
      const batch = rollForwards.slice(offset, offset + ROLL_FORWARD_BATCH_SIZE);
      const upd = await pool.query(
        `UPDATE source_observations AS o
            SET observed_at = u.observed_at,
                raw_payload = u.raw_payload::jsonb
           FROM UNNEST($1::text[], $2::timestamptz[], $3::text[]) AS u(id, observed_at, raw_payload)
          WHERE o.id = u.id`,
        [
          batch.map((entry) => entry.id),
          batch.map((entry) => entry.observedAt),
          batch.map((entry) => entry.rawPayload),
        ],
      );
      rolledForward += upd?.rowCount || batch.length;
    }
  }
  await pool.query(UPSERT_RUN_SQL, runMetadataParams(sourceId, run, advancing.length, nowIso));
  return {
    accepted: advancing.length,
    newSignals: null,
    snapshots: advancing,
    persisted: persistedCount + rolledForward,
    rolledForward,
  };
}

// Whole-store view for the /sources change-detection page: run metadata per
// source, the distinct tracked-record count, and the most recent change events
// derived by replaying compareSnapshots over the last two snapshots of the
// most recently active records. Bounded, so the page stays cheap as history
// grows without limit in Postgres.
async function loadObservationsFromPg(pool, options = {}) {
  const empty = { runs: {}, records: {}, signals: [], trackedRecords: 0 };
  if (!pool) return empty;
  const clamp = (value, min, max, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
  };
  const signalLimit = clamp(options.signalLimit, 1, 5000, 2000);
  const recordLimit = clamp(options.recordLimit, 1, 5000, 1000);

  const [runsResult, trackedResult, snapshotsResult] = await Promise.all([
    pool.query(`SELECT source_key, last_run_at, last_success_at, last_non_empty_at,
                       accepted_count, evidence_count, rejected_count, error, duration_ms, runs_count
                  FROM source_observation_runs`),
    pool.query(`SELECT count(*)::int AS tracked FROM (SELECT DISTINCT source_key, record_id FROM source_observations) t`),
    pool.query(
      `WITH recent AS (
         SELECT source_key, record_id, max(observed_at) AS last_seen
           FROM source_observations
          GROUP BY source_key, record_id
          ORDER BY last_seen DESC
          LIMIT $1
       )
       SELECT o.listing_id, o.source_key, o.record_id, o.observed_at,
              o.opening_bid, o.sale_date, o.status, o.deposit, o.address,
              o.raw_payload->>'sourceUrl' AS source_url,
              o.raw_payload->>'state' AS state,
              o.raw_payload->>'county' AS county
         FROM source_observations o
         JOIN recent ON o.source_key = recent.source_key AND o.record_id = recent.record_id
        ORDER BY o.source_key, o.record_id, o.observed_at ASC, o.id ASC`,
      [recordLimit],
    ),
  ]);

  const runs = {};
  for (const row of runsResult.rows) {
    runs[row.source_key] = {
      lastRunAt: isoOrNull(row.last_run_at),
      lastSuccessAt: isoOrNull(row.last_success_at),
      lastNonEmptyAt: isoOrNull(row.last_non_empty_at),
      acceptedCount: Number(row.accepted_count) || 0,
      evidenceCount: Number(row.evidence_count) || 0,
      rejectedCount: Number(row.rejected_count) || 0,
      error: row.error || null,
      durationMs: Number(row.duration_ms) || 0,
      runs: Number(row.runs_count) || 0,
    };
  }

  const events = [];
  let previous = null;
  let previousKey = null;
  for (const row of snapshotsResult.rows) {
    const current = rowToSnapshot(row);
    const key = `${row.source_key}\n${row.record_id}`;
    if (key !== previousKey) { previous = null; previousKey = key; }
    if (previous) {
      for (const change of compareSnapshots(previous, current)) {
        events.push({
          id: crypto.createHash('sha256')
            .update(`${recordKeyFor(row.source_key, row.record_id)}\n${current.observedAt}\n${change.field}`)
            .digest('hex').slice(0, 24),
          sourceId: row.source_key, recordId: String(row.record_id), listingId: current.listingId,
          address: current.fields.address, state: current.state, county: current.county,
          observedAt: current.observedAt,
          ...change,
          evidence: [
            { sourceUrl: previous.sourceUrl, observedAt: previous.observedAt, value: change.before },
            { sourceUrl: current.sourceUrl, observedAt: current.observedAt, value: change.after },
          ],
          nextStep: EVENT_NEXT_STEP,
        });
      }
    }
    previous = current;
  }
  events.sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)));

  return {
    runs,
    records: {},
    signals: events.slice(0, signalLimit),
    trackedRecords: Number(trackedResult.rows[0]?.tracked) || 0,
  };
}

// Postgres-backed capacity facts for /api/health. There is no ceiling to
// overflow anymore: history grows by roughly a megabyte a day in rows, which
// Postgres absorbs, so the report states the facts (rows, span, size) instead
// of a countdown to a hard failure that no longer exists.
async function queryWithStatementTimeout(pool, sql, params = [], statementTimeoutMs = 8000) {
  if (typeof pool?.connect !== 'function') {
    return pool.query(sql, params);
  }
  const client = await pool.connect();
  let txOpen = false;
  try {
    await client.query('BEGIN');
    txOpen = true;
    await client.query(`SET LOCAL statement_timeout = '${Math.max(1000, Math.trunc(Number(statementTimeoutMs) || 8000))}'`);
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    txOpen = false;
    return result;
  } catch (err) {
    if (txOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally {
    client.release();
  }
}

let cachedStats = null; let lastStatsFetch = 0; let lastStatsPool = null; const STATS_TTL_MS = 300_000;
async function observationStoreStats(pool, options = {}) {
  if (!pool) return null;
  const now = Date.now();
  if (!options.forceRefresh && cachedStats && lastStatsPool === pool && now - lastStatsFetch < (options.ttlMs || STATS_TTL_MS)) return cachedStats;
  const result = await queryWithStatementTimeout(pool, `
    SELECT count(*)::int AS rows,
           count(DISTINCT (source_key || ':' || record_id))::int AS tracked_records,
           min(observed_at) AS oldest_observed_at,
           max(observed_at) AS newest_observed_at,
           pg_total_relation_size('source_observations')::bigint AS table_bytes
      FROM source_observations`, [], 8000);
  const row = result.rows[0];
  if (!row) return null;
  cachedStats = {
    store: 'postgres',
    rows: Number(row.rows) || 0,
    trackedRecords: Number(row.tracked_records) || 0,
    oldestObservedAt: isoOrNull(row.oldest_observed_at),
    newestObservedAt: isoOrNull(row.newest_observed_at),
    tableBytes: Number(row.table_bytes) || 0,
    willExceedCeiling: false,
  };
  lastStatsFetch = now;
  lastStatsPool = pool;
  return cachedStats;
}

async function updateTriagePriority(pool, listingId, triagePriority) {
  if (!pool || !listingId || !Number.isInteger(triagePriority) || triagePriority < 0 || triagePriority > 99) {
    return { updated: false };
  }
  // Every write stamps triage_priority_refreshed_at (migration 026): the
  // score is time-dependent (a confirmed sale date passes; events
  // accumulate), so sorting consumers must treat a stale value as unknown
  // rather than as a fresh ranking.
  const result = await pool.query(
    'UPDATE listings SET triage_priority = $1, triage_priority_refreshed_at = NOW() WHERE id = $2',
    [triagePriority, listingId],
  );
  return { updated: (result.rowCount || 0) > 0 };
}

// Ingest-side refresh of the triage_priority cache. The route refreshes the
// column whenever anyone evaluates a listing; this fills the rest at the
// moment their evidence changes, so hunt sorting does not depend on every
// listing having been opened. Best-effort per listing: one bad record never
// aborts the batch.
async function recomputeTriageForListings(pool, listings, options = {}) {
  if (!pool || !Array.isArray(listings) || listings.length === 0) {
    return { evaluated: 0, updated: 0 };
  }
  const evaluate = options.evaluateOpportunitySignals
    || require('../intelligence/signals').evaluateOpportunitySignals;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 500;
  const validListings = [];
  for (const listing of listings) {
    if (validListings.length >= limit) break;
    if (!listing || typeof listing !== 'object' || !listing.id) continue;
    validListings.push(listing);
  }
  if (validListings.length === 0) return { evaluated: 0, updated: 0 };

  if (validListings.length === 1 || options.forceRowUpdates) {
    let evaluated = 0;
    let updated = 0;
    for (const listing of validListings) {
      try {
        const observations = await loadObservationsForRecord(pool, listing);
        const evaluation = evaluate(listing, { observations, ...(options.now ? { now: options.now } : {}) });
        evaluated += 1;
        const result = await updateTriagePriority(pool, listing.id, evaluation.triagePriority);
        if (result.updated) updated += 1;
      } catch (_) { /* best-effort: skip the listing */ }
    }
    return { evaluated, updated };
  }

  const pairMap = new Map();
  for (const listing of validListings) {
    if (listing.source && listing.provenance?.recordId) {
      const recId = String(listing.provenance.recordId);
      const key = `${listing.source}\0${recId}`;
      if (!pairMap.has(key)) pairMap.set(key, [listing.source, recId]);
    }
  }

  const obsByKey = new Map();
  if (pairMap.size > 0) {
    const pairSources = [];
    const pairRecordIds = [];
    for (const [s, r] of pairMap.values()) {
      pairSources.push(s);
      pairRecordIds.push(r);
    }
    try {
      const batchRes = await pool.query(
        `WITH pairs AS (
           SELECT DISTINCT t.source_key, t.record_id
             FROM unnest($1::text[], $2::text[]) AS t(source_key, record_id)
         )
         SELECT s.source_key, s.record_id, s.listing_id, s.observed_at, s.opening_bid, s.sale_date,
                s.status, s.deposit, s.address,
                s.raw_payload->>'sourceUrl' AS source_url,
                s.raw_payload->>'state' AS state,
                s.raw_payload->>'county' AS county
           FROM pairs p
           CROSS JOIN LATERAL (
             SELECT so.source_key, so.record_id, so.listing_id, so.observed_at, so.opening_bid,
                    so.sale_date, so.status, so.deposit, so.address, so.raw_payload, so.id
               FROM source_observations so
              WHERE so.source_key = p.source_key AND so.record_id = p.record_id
              ORDER BY so.observed_at ASC, so.id ASC
              LIMIT 200
           ) s
          ORDER BY s.source_key ASC, s.record_id ASC, s.observed_at ASC, s.id ASC`,
        [pairSources, pairRecordIds],
      );
      const grouped = new Map();
      for (const row of batchRes.rows || []) {
        const key = `${row.source_key}\0${row.record_id}`;
        let list = grouped.get(key);
        if (!list) {
          list = [];
          grouped.set(key, list);
        }
        list.push(row);
      }
      for (const [key, rows] of grouped.entries()) {
        const [sourceKey, recordId] = key.split('\0');
        obsByKey.set(key, buildObservationsBundle(sourceKey, recordId, rows));
      }
    } catch (_) {
      // Fall back to row-level loading when a custom pool mock rejects LATERAL/unnest
      let evaluated = 0;
      let updated = 0;
      for (const listing of validListings) {
        try {
          const observations = await loadObservationsForRecord(pool, listing);
          const evaluation = evaluate(listing, { observations, ...(options.now ? { now: options.now } : {}) });
          evaluated += 1;
          const result = await updateTriagePriority(pool, listing.id, evaluation.triagePriority);
          if (result.updated) updated += 1;
        } catch (_err) { /* best-effort */ }
      }
      return { evaluated, updated };
    }
  }

  let evaluated = 0;
  const pendingUpdates = new Map();
  for (const listing of validListings) {
    try {
      const obsKey = listing.source && listing.provenance?.recordId
        ? `${listing.source}\0${String(listing.provenance.recordId)}`
        : null;
      const observations = (obsKey && obsByKey.get(obsKey)) || { records: {}, signals: [] };
      const evaluation = evaluate(listing, { observations, ...(options.now ? { now: options.now } : {}) });
      evaluated += 1;
      const tp = evaluation?.triagePriority;
      if (Number.isInteger(tp) && tp >= 0 && tp <= 99) {
        pendingUpdates.set(listing.id, tp);
      }
    } catch (_) { /* best-effort: skip the listing */ }
  }

  if (pendingUpdates.size === 0) return { evaluated, updated: 0 };
  const ids = Array.from(pendingUpdates.keys());
  const scores = ids.map((id) => pendingUpdates.get(id));
  try {
    const updRes = await pool.query(
      `UPDATE listings AS l
          SET triage_priority = u.score,
              triage_priority_refreshed_at = NOW()
         FROM unnest($1::text[], $2::int[]) AS u(id, score)
        WHERE l.id = u.id
          AND (
            l.triage_priority IS DISTINCT FROM u.score
            OR l.triage_priority_refreshed_at IS NULL
            OR l.triage_priority_refreshed_at < NOW() - INTERVAL '6 hours'
          )`,
      [ids, scores],
    );
    return { evaluated, updated: Number(updRes?.rowCount || 0) };
  } catch (_) {
    return { evaluated, updated: 0 };
  }
}

// One-time import helper for scripts/import-observation-store.js: the legacy
// JSON store predates migration 025's mirror, so its run metadata carries the
// full pre-mirror run count. On conflict the import never clobbers newer
// Postgres truth — it takes the greater count/timestamp and keeps an existing
// error over a historical one. Like the snapshot path, an unknown source is
// skipped instead of aborting on the foreign key.
async function importObservationRun(pool, sourceId, runMeta) {
  if (!pool || !sourceId || !runMeta || typeof runMeta !== 'object') return { imported: false };
  if (sourceId === 'detroit-dlba') {
    await pool.query(
      'INSERT INTO sources (key, label, tier, color, note, website_url) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING',
      ['detroit-dlba', 'Detroit Land Bank', 'B', '#059669', 'Official Detroit Land Bank Authority ArcGIS Open Data (actively for-sale properties)', 'https://buildingdetroit.org']
    ).catch(() => {});
  }
  const known = await pool.query('SELECT 1 FROM sources WHERE key = $1', [sourceId]);
  if (!known.rows.length) return { imported: false, skipped: 'unknown_source' };
  await pool.query(
    `INSERT INTO source_observation_runs AS r
       (source_key, last_run_at, last_success_at, last_non_empty_at, accepted_count,
        evidence_count, rejected_count, error, duration_ms, runs_count, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
     ON CONFLICT (source_key) DO UPDATE SET
       last_run_at = GREATEST(r.last_run_at, EXCLUDED.last_run_at),
       last_success_at = GREATEST(COALESCE(r.last_success_at, EXCLUDED.last_success_at), COALESCE(EXCLUDED.last_success_at, r.last_success_at)),
       last_non_empty_at = GREATEST(COALESCE(r.last_non_empty_at, EXCLUDED.last_non_empty_at), COALESCE(EXCLUDED.last_non_empty_at, r.last_non_empty_at)),
       accepted_count = GREATEST(r.accepted_count, EXCLUDED.accepted_count),
       evidence_count = GREATEST(r.evidence_count, EXCLUDED.evidence_count),
       rejected_count = GREATEST(r.rejected_count, EXCLUDED.rejected_count),
       error = COALESCE(r.error, EXCLUDED.error),
       duration_ms = GREATEST(r.duration_ms, EXCLUDED.duration_ms),
       runs_count = GREATEST(r.runs_count, EXCLUDED.runs_count),
       updated_at = NOW()`,
    [
      sourceId,
      runMeta.lastRunAt || new Date().toISOString(),
      runMeta.lastSuccessAt || null,
      runMeta.lastNonEmptyAt || null,
      Math.max(0, Number(runMeta.acceptedCount) || 0),
      Math.max(0, Number(runMeta.evidenceCount) || 0),
      Math.max(0, Number(runMeta.rejectedCount) || 0),
      runMeta.error || null,
      Math.max(0, Number(runMeta.durationMs) || 0),
      Math.max(0, Number(runMeta.runs) || 0),
    ],
  );
  return { imported: true };
}

async function measureObservationTableBytes(pool) {
  try {
    const sizeRes = await pool.query("SELECT pg_total_relation_size('source_observations') AS total_bytes");
    const raw = sizeRes?.rows?.[0]?.total_bytes;
    if (raw === null || raw === undefined) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Transition-preserving compaction for PostgreSQL `source_observations`.
 *
 * Scans observation history per (source_key, record_id) in chronological order
 * and prunes only intermediate heartbeats where neither the step from the
 * preceding row nor the step to the following row produced any change in
 * `compareSnapshots` or `notice_sha256`. This guarantees:
 *   1. `firstObservedAt` (row 0) and `latest_observed_at` (row N-1) are untouched.
 *   2. Every transition event (`compareSnapshots(prev, curr)`) and its exact
 *      before/after evidence timestamps (`previous.observedAt`, `current.observedAt`)
 *      in `loadObservationsForRecord` and `loadObservationsFromPg` remain identical.
 */
async function compactPgObservations(pool, options = {}) {
  const compactedAt = new Date().toISOString();
  if (!pool) {
    return {
      scannedRecords: 0,
      originalRows: 0,
      retainedRows: 0,
      prunedRows: 0,
      deletedIds: [],
      groups: 0,
      totalBefore: 0,
      totalAfter: 0,
      pruned: 0,
      slimmedPayloads: 0,
      vacuumMode: 'none',
      bytesBefore: null,
      bytesAfter: null,
      compactedAt,
    };
  }
  const apply = options.apply === true;
  const sourceFilter = typeof options.source === 'string' && options.source.trim()
    ? options.source.trim()
    : null;

  const bytesBefore = await measureObservationTableBytes(pool);

  const res = await pool.query(
    `SELECT id, listing_id, source_key, record_id, observed_at,
            opening_bid, sale_date, status, deposit, address, notice_sha256,
            raw_payload->>'sourceUrl' AS source_url,
            raw_payload->>'state' AS state,
            raw_payload->>'county' AS county
       FROM source_observations
      WHERE ($1::text IS NULL OR source_key = $1)
      ORDER BY source_key ASC, record_id ASC, observed_at ASC, id ASC`,
    [sourceFilter]
  );

  const groups = new Map();
  for (const row of res.rows) {
    const key = `${row.source_key}\n${row.record_id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const deletedIds = [];
  let retainedRows = 0;

  for (const group of groups.values()) {
    if (group.length <= 2) {
      retainedRows += group.length;
      continue;
    }
    const snapshots = group.map(rowToSnapshot);
    retainedRows += 2; // Always keep index 0 and index group.length - 1
    for (let i = 1; i < group.length - 1; i++) {
      const prevChanges = compareSnapshots(snapshots[i - 1], snapshots[i]);
      const nextChanges = compareSnapshots(snapshots[i], snapshots[i + 1]);
      const prevHashSame = String(group[i].notice_sha256 || '') === String(group[i - 1].notice_sha256 || '');
      const nextHashSame = String(group[i].notice_sha256 || '') === String(group[i + 1].notice_sha256 || '');

      if (prevChanges.length === 0 && nextChanges.length === 0 && prevHashSame && nextHashSame) {
        deletedIds.push(group[i].id);
      } else {
        retainedRows += 1;
      }
    }
  }

  let prunedRows = 0;
  let slimmedPayloads = 0;
  let vacuumMode = 'none';
  if (apply) {
    if (deletedIds.length > 0) {
      const DELETE_BATCH = 500;
      for (let offset = 0; offset < deletedIds.length; offset += DELETE_BATCH) {
        const batch = deletedIds.slice(offset, offset + DELETE_BATCH);
        const delRes = await pool.query(
          'DELETE FROM source_observations WHERE id = ANY($1::text[])',
          [batch]
        );
        prunedRows += delRes.rowCount || 0;
      }
    }
    if (options.slimPayloads !== false) {
      const SLIM_BATCH = 2000;
      const maxSlimBatches = Number.isInteger(options.maxSlimBatches) && options.maxSlimBatches > 0
        ? options.maxSlimBatches
        : 30;
      try {
        for (let b = 0; b < maxSlimBatches; b++) {
          const slimRes = await pool.query(
            `UPDATE source_observations
                SET raw_payload = raw_payload - 'noticeExcerpt'
              WHERE id IN (
                SELECT id FROM source_observations
                 WHERE ($1::text IS NULL OR source_key = $1)
                   AND raw_payload ? 'noticeExcerpt'
                 LIMIT $2
              )`,
            [sourceFilter, SLIM_BATCH]
          );
          const count = Number(slimRes?.rowCount) || 0;
          slimmedPayloads += count;
          if (count < SLIM_BATCH) break;
        }
      } catch {
        // Guard against pools without JSONB ? operator or read-only stubs
      }
    }
    if (prunedRows > 0 || slimmedPayloads > 0 || options.vacuumFull === true) {
      if (options.vacuumFull === true) {
        try {
          await pool.query('VACUUM (FULL, ANALYZE) source_observations');
          vacuumMode = 'full';
        } catch {
          try {
            await pool.query('VACUUM (ANALYZE) source_observations');
            vacuumMode = 'analyze';
          } catch {
            // Non-fatal inside transactions or unsupported runtimes
          }
        }
      } else if (options.vacuum === true) {
        try {
          await pool.query('VACUUM (ANALYZE) source_observations');
          vacuumMode = 'analyze';
        } catch {
          // Non-fatal inside transactions or unsupported runtimes
        }
      }
    }
    if (prunedRows > 0 || slimmedPayloads > 0) {
      cachedStats = null;
      invalidateCountyStatsCache(pool);
    }
  } else {
    prunedRows = deletedIds.length;
  }

  const bytesAfter = await measureObservationTableBytes(pool);

  return {
    scannedRecords: groups.size,
    originalRows: res.rows.length,
    retainedRows,
    prunedRows,
    deletedIds,
    groups: groups.size,
    totalBefore: res.rows.length,
    totalAfter: retainedRows,
    pruned: prunedRows,
    slimmedPayloads,
    vacuumMode,
    bytesBefore,
    bytesAfter,
    compactedAt,
  };
}

const { aggregateCountyObservationStats } = require('../intelligence/auction-microstructure');

const COUNTY_STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const countyStatsPoolCache = new WeakMap();

function invalidateCountyStatsCache(pool) {
  if (pool && countyStatsPoolCache.has(pool)) {
    countyStatsPoolCache.get(pool).clear();
  }
}

async function loadCountyObservationStats(pool, { state, county, minSample = 1 } = {}) {
  if (!pool || typeof pool.query !== 'function' || !state || !county) return null;
  const targetState = String(state).trim().toUpperCase();
  const targetCounty = String(county).trim();
  const targetCountyNorm = targetCounty
    .toLowerCase()
    .replace(/\s+(?:county|parish|borough)$/i, '')
    .trim();
  if (!targetState || !targetCountyNorm) return null;

  let cacheMap = countyStatsPoolCache.get(pool);
  if (!cacheMap) {
    cacheMap = new Map();
    countyStatsPoolCache.set(pool, cacheMap);
  }
  const cacheKey = `${targetState}|${targetCountyNorm}|${minSample}`;
  const cached = cacheMap.get(cacheKey);
  if (cached && (Date.now() - cached.cachedAt) < COUNTY_STATS_CACHE_TTL_MS) {
    return cached.value;
  }

  let rows = [];
  try {
    const primaryRes = await queryWithStatementTimeout(
      pool,
      `SELECT so.source_key, so.record_id, so.listing_id, so.observed_at, so.sale_date,
              CASE
                WHEN NULLIF(TRIM(COALESCE(so.status, '')), '') IS NULL
                  OR LOWER(TRIM(so.status)) ~ '^(?:auction\\s+is\\s+)?(?:closed|ended|completed|sold|auctioned)$'
                THEN COALESCE(NULLIF(l.transaction_outcome, ''), NULLIF(l.lifecycle_status, ''), NULLIF(so.status, ''), l.status)
                ELSE so.status
              END AS status,
              so.status AS observation_status,
              l.lifecycle_status AS lifecycle_status,
              l.transaction_outcome AS transaction_outcome,
              l.status AS listing_status,
              l.state AS state,
              l.county AS county
         FROM listings l
         JOIN source_observations so ON so.listing_id = l.id
        WHERE UPPER(l.state) = $1
          AND REGEXP_REPLACE(LOWER(TRIM(COALESCE(l.county, ''))), '\\s+(county|parish|borough)$', '') = $2
        ORDER BY so.observed_at DESC, so.id DESC
        LIMIT 2500`,
      [targetState, targetCountyNorm],
      3500,
    );
    rows = Array.isArray(primaryRes?.rows) ? primaryRes.rows : [];
  } catch {
    rows = [];
  }

  if (rows.length === 0) {
    const fallbackRes = await queryWithStatementTimeout(
      pool,
      `SELECT so.source_key, so.record_id, so.listing_id, so.observed_at, so.sale_date,
              CASE
                WHEN NULLIF(TRIM(COALESCE(so.status, '')), '') IS NULL
                  OR LOWER(TRIM(so.status)) ~ '^(?:auction\\s+is\\s+)?(?:closed|ended|completed|sold|auctioned)$'
                THEN COALESCE(NULLIF(l.transaction_outcome, ''), NULLIF(l.lifecycle_status, ''), NULLIF(so.status, ''), l.status)
                ELSE so.status
              END AS status,
              so.status AS observation_status,
              l.lifecycle_status AS lifecycle_status,
              l.transaction_outcome AS transaction_outcome,
              l.status AS listing_status,
              COALESCE(NULLIF(so.raw_payload->>'state', ''), l.state) AS state,
              COALESCE(NULLIF(so.raw_payload->>'county', ''), l.county) AS county
         FROM source_observations so
         LEFT JOIN listings l ON l.id = so.listing_id
        WHERE UPPER(COALESCE(NULLIF(so.raw_payload->>'state', ''), l.state, '')) = $1
          AND REGEXP_REPLACE(LOWER(TRIM(COALESCE(NULLIF(so.raw_payload->>'county', ''), l.county, ''))), '\\s+(county|parish|borough)$', '') = $2
        ORDER BY so.observed_at ASC, so.id ASC
        LIMIT 2500`,
      [targetState, targetCountyNorm],
      3500,
    );
    rows = Array.isArray(fallbackRes?.rows) ? fallbackRes.rows : [];
  }

  if (rows.length === 0) {
    cacheMap.set(cacheKey, { value: null, cachedAt: Date.now() });
    return null;
  }
  const orderedRows = rows.length > 1 && rows[0]?.observed_at && rows[rows.length - 1]?.observed_at
    && String(rows[0].observed_at) > String(rows[rows.length - 1].observed_at)
    ? [...rows].reverse()
    : rows;
  const stats = aggregateCountyObservationStats(orderedRows, {
    state: targetState,
    county: targetCounty,
    minSample,
  });
  const value = stats.totalDockets > 0 ? stats : null;
  cacheMap.set(cacheKey, { value, cachedAt: Date.now() });
  return value;
}

module.exports = {
  compactPgObservations,
  importObservationRun,
  loadObservationsForRecord,
  loadCountyObservationStats,
  loadObservationsFromPg,
  observationStoreStats,
  persistSourceObservations,
  recordSourceRun,
  recomputeTriageForListings,
  queryWithStatementTimeout,
  slimSnapshotForRawPayload,
  updateTriagePriority,
};
