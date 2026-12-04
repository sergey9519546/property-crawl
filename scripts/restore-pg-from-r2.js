'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { BACKUP_TABLES, fetchAndVerifyR2Backup } = require('../server/db/r2-backup');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  let dateStr = new Date().toISOString().slice(0, 10);
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--date' && argv[i + 1]) {
      dateStr = argv[i + 1];
      i += 1;
    } else if (arg === '--apply') {
      apply = true;
    } else if (arg === '--dry-run') {
      apply = false;
    }
  }
  return { dateStr, apply };
}

async function main() {
  loadEnvFile(path.resolve(process.cwd(), '.env.local'));
  const { dateStr, apply } = parseArgs(process.argv.slice(2));
  const verified = await fetchAndVerifyR2Backup({ dateStr, env: process.env });
  const { manifest, snapshot } = verified;

  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'dry-run',
    dateStr,
    sha256Verified: verified.sha256Verified,
    sha256: manifest.sha256,
    createdAt: manifest.createdAt,
    totalRows: manifest.totalRows,
    tableCounts: manifest.tableCounts,
  }, null, 2));

  if (!apply) return;

  const databaseUrl = String(process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL or DATABASE_DIRECT_URL is required with --apply');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const restoredCounts = {};
    for (const table of BACKUP_TABLES) {
      const rows = Array.isArray(snapshot.tables?.[table]) ? snapshot.tables[table] : [];
      let inserted = 0;
      for (const row of rows) {
        const cols = Object.keys(row || {});
        if (cols.length === 0) continue;
        const colSql = cols.map((c) => `"${c.replace(/"/g, '')}"`).join(', ');
        const valPlaceholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const vals = cols.map((c) => row[c]);
        const res = await client.query(
          `INSERT INTO ${table} (${colSql}) VALUES (${valPlaceholders}) ON CONFLICT DO NOTHING`,
          vals
        );
        inserted += res.rowCount || 0;
      }
      restoredCounts[table] = inserted;
    }
    await client.query('COMMIT');
    console.log(JSON.stringify({ status: 'restored', restoredCounts }, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
