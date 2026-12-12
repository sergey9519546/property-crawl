'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { createR2SignedHeaders } = require('../storage/document-vault');
const { setDurableCache } = require('../enrichment/durable-cache');

const BACKUP_TABLES = Object.freeze([
  'accounts',
  'saved_searches',
  'discovery_hunts',
  'discovery_hunt_baselines',
  'discovery_hunt_events',
  'discovery_checkpoints',
  'research_cases',
  'document_reviews',
  'form_submissions',
  'newsletter_subscribers',
  'source_observation_runs',
  'durable_kv_cache',
  'listings',
]);

function resolveR2Config(env = process.env) {
  const bucket = String(env.R2_BUCKET || '').trim();
  const endpoint = String(env.R2_ENDPOINT || '').trim().replace(/\/+$/, '');
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || '').trim();
  const region = String(env.R2_REGION || 'auto').trim() || 'auto';
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 backup configuration is incomplete (R2_BUCKET, R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)');
  }
  return { bucket, endpoint, accessKeyId, secretAccessKey, region };
}

function queryForTable(table, listingsLimit) {
  if (table === 'listings') {
    return `SELECT * FROM listings ORDER BY updated_at DESC NULLS LAST LIMIT ${listingsLimit}`;
  }
  if (table === 'durable_kv_cache') {
    return 'SELECT * FROM durable_kv_cache WHERE expires_at IS NULL OR expires_at > NOW()';
  }
  return `SELECT * FROM ${table}`;
}

async function putR2Object({
  url,
  body,
  contentType,
  accessKeyId,
  secretAccessKey,
  region,
  fetchImpl,
}) {
  const payloadSha256 = crypto.createHash('sha256').update(body).digest('hex');
  const headers = createR2SignedHeaders({
    method: 'PUT',
    url,
    accessKeyId,
    secretAccessKey,
    region,
    payloadSha256,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
    },
  });
  const response = await fetchImpl(url, {
    method: 'PUT',
    headers,
    body,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(12_000) : undefined,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 PUT failed (${response.status}): ${text.slice(0, 200)}`);
  }
  return { payloadSha256 };
}

async function runPgBackupToR2({
  pool,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  listingsLimit = 25_000,
} = {}) {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('PostgreSQL pool is required for PG->R2 backup');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is required for PG->R2 backup');
  }
  const r2 = resolveR2Config(env);
  const current = now();
  const createdAt = current.toISOString();
  const dateStr = createdAt.slice(0, 10);

  const tables = {};
  const tableCounts = {};
  let totalRows = 0;

  for (const table of BACKUP_TABLES) {
    try {
      const res = await pool.query(queryForTable(table, Math.max(1, Math.min(25_000, Number(listingsLimit) || 25_000))));
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      tables[table] = rows;
      tableCounts[table] = rows.length;
      totalRows += rows.length;
    } catch (err) {
      if (err && err.code === '42P01') {
        tables[table] = [];
        tableCounts[table] = 0;
        continue;
      }
      throw err;
    }
  }

  const snapshot = {
    schema: 'property-crawl.pg-backup/v1',
    createdAt,
    tableCounts,
    totalRows,
    tables,
  };
  const gzipped = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'));
  const snapshotKey = `backups/postgres/automated/${dateStr}/snapshot.json.gz`;
  const manifestKey = `backups/postgres/automated/${dateStr}/manifest.json`;
  const baseUrl = `${r2.endpoint}/${r2.bucket}`;

  const { payloadSha256 } = await putR2Object({
    url: `${baseUrl}/${snapshotKey}`,
    body: gzipped,
    contentType: 'application/gzip',
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    region: r2.region,
    fetchImpl,
  });

  const manifest = {
    schema: 'property-crawl.pg-backup/v1',
    createdAt,
    dateStr,
    key: snapshotKey,
    sha256: payloadSha256,
    compressedBytes: gzipped.length,
    tableCounts,
    totalRows,
  };
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await putR2Object({
    url: `${baseUrl}/${manifestKey}`,
    body: manifestBuf,
    contentType: 'application/json',
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    region: r2.region,
    fetchImpl,
  });

  let prunedCount = 0;
  try {
    const pruned = await pruneOldR2Backups({ env, fetchImpl, now });
    prunedCount = pruned.deletedCount;
  } catch (_) {}

  try {
    await setDurableCache('pg_backup_status', 'latest', manifest, {
      pool,
      ttlMs: 7 * 24 * 3600 * 1000,
    });
  } catch (_) {}

  return { ...manifest, prunedCount };
}

async function listR2BackupObjects({ r2, fetchImpl }) {
  const url = `${r2.endpoint}/${r2.bucket}?list-type=2&prefix=backups%2Fpostgres%2Fautomated%2F`;
  const headers = createR2SignedHeaders({
    method: 'GET',
    url,
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    region: r2.region,
  });
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(12_000) : undefined,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 LIST failed (${response.status}): ${text.slice(0, 200)}`);
  }
  const xml = await response.text();
  const keys = [];
  for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
    const key = match[1].trim();
    if (key) keys.push(key);
  }
  return keys;
}

async function deleteR2Object({ url, r2, fetchImpl }) {
  const headers = createR2SignedHeaders({
    method: 'DELETE',
    url,
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    region: r2.region,
  });
  const response = await fetchImpl(url, {
    method: 'DELETE',
    headers,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(12_000) : undefined,
  });
  if (!response.ok && response.status !== 204 && response.status !== 404) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 DELETE failed (${response.status}): ${text.slice(0, 200)}`);
  }
}

async function pruneOldR2Backups({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  retentionDays = 30,
} = {}) {
  const r2 = resolveR2Config(env);
  const cutoffMs = now().getTime() - Math.max(1, Number(retentionDays) || 30) * 24 * 3600 * 1000;
  const keys = await listR2BackupObjects({ r2, fetchImpl });
  const deletedKeys = [];
  const baseUrl = `${r2.endpoint}/${r2.bucket}`;
  for (const key of keys) {
    const m = key.match(/^backups\/postgres\/automated\/(\d{4}-\d{2}-\d{2})\//);
    if (!m) continue;
    const keyMs = Date.parse(`${m[1]}T00:00:00.000Z`);
    if (!Number.isFinite(keyMs) || keyMs >= cutoffMs) continue;
    await deleteR2Object({ url: `${baseUrl}/${key}`, r2, fetchImpl });
    deletedKeys.push(key);
  }
  return {
    retentionDays: Math.max(1, Number(retentionDays) || 30),
    deletedCount: deletedKeys.length,
    deletedKeys,
  };
}

async function getR2ObjectBuffer({ url, r2, fetchImpl }) {
  const headers = createR2SignedHeaders({
    method: 'GET',
    url,
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    region: r2.region,
  });
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`R2 GET failed (${response.status}): ${text.slice(0, 200)}`);
  }
  const ab = await response.arrayBuffer();
  return Buffer.from(ab);
}

async function fetchAndVerifyR2Backup({
  dateStr,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanDate = String(dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new Error('dateStr must be YYYY-MM-DD');
  }
  const r2 = resolveR2Config(env);
  const baseUrl = `${r2.endpoint}/${r2.bucket}`;
  const manifestUrl = `${baseUrl}/backups/postgres/automated/${cleanDate}/manifest.json`;
  const snapshotUrl = `${baseUrl}/backups/postgres/automated/${cleanDate}/snapshot.json.gz`;

  const manifestBuf = await getR2ObjectBuffer({ url: manifestUrl, r2, fetchImpl });
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const snapshotBuf = await getR2ObjectBuffer({ url: snapshotUrl, r2, fetchImpl });
  const actualSha256 = crypto.createHash('sha256').update(snapshotBuf).digest('hex');
  if (!manifest.sha256 || actualSha256 !== manifest.sha256) {
    throw new Error(`R2 backup SHA-256 mismatch: expected ${manifest.sha256}, got ${actualSha256}`);
  }
  const snapshot = JSON.parse(zlib.gunzipSync(snapshotBuf).toString('utf8'));
  return {
    manifest,
    snapshot,
    sha256Verified: true,
  };
}

module.exports = {
  BACKUP_TABLES,
  runPgBackupToR2,
  pruneOldR2Backups,
  fetchAndVerifyR2Backup,
};
