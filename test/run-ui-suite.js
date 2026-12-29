#!/usr/bin/env node
// test/run-ui-suite.js
//
// Self-contained runner for the canonical Playwright UI suite.
//
// Design decisions:
// - The Next UI under test is a PRODUCTION server (`next start`), never a
//   dev server. A `next dev` instance recompiles routes while the suite
//   runs — and every edit to src/ during a run turns /api/listings into a
//   transient 503, which then fails dozens of tests with "must be connected
//   to its listings API". Production builds are immutable and deterministic.
// - The UI always runs on its own port (default 3100) so an existing dev
//   server on 3001 is left untouched.
// - A fresh Node listing API runs on :3102, never a potentially stale dev API.
// - Verification uses .next-verify, leaving the active .next dev output alone.

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const API_PORT = process.env.UI_SUITE_API_PORT ? Number(process.env.UI_SUITE_API_PORT) : 3102;
const UI_PORT = process.env.UI_SUITE_PORT ? Number(process.env.UI_SUITE_PORT) : 3100;
process.env.NEXT_VERIFY_BUILD = '1';

const BUILD_ID_PATH = path.join(ROOT, '.next-verify', 'BUILD_ID');

// Newest mtime under src/, or 0 when there is no src to compare.
function newestSourceMtime(dir) {
  let newest = 0;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const { mtimeMs } = fs.statSync(full);
        if (mtimeMs > newest) newest = mtimeMs;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return newest;
}

// Is the bundle on disk older than the source it was built from?
//
// The suite used to rebuild ONLY when .next-verify/BUILD_ID was missing, so a
// bundle left over from an earlier run was reused forever and every UI change
// after that first build was invisible. The tests then exercised the old
// bundle and reported it faithfully -- the worst shape of failure, a correct
// suite describing code that no longer exists.
//
// This cost a full debugging cycle: a property-drawer focus fix was written,
// typechecked, and "failed" twice because the bundle predated it by ninety
// minutes. Both attempts were reverted as wrong before this was found.
//
// Comparing mtimes costs one directory walk and turns a silent wrong answer
// into an ordinary rebuild.
function bundleIsStale() {
  if (!fs.existsSync(BUILD_ID_PATH)) return true;
  const builtAt = fs.statSync(BUILD_ID_PATH).mtimeMs;
  return newestSourceMtime(path.join(ROOT, 'src')) > builtAt;
}

function probe(port, route = '/') {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: route, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function waitFor(child, port, route, label, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      const logs = child.logs ? child.logs.join('') : '';
      throw new Error(`[ui-suite] ${label} exited prematurely with code ${child.exitCode}:\n${logs}`);
    }
    if (await probe(port, route)) {
      console.log(`[ui-suite] ${label} ready on :${port}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const logs = child && child.logs ? child.logs.join('') : '';
  throw new Error(`[ui-suite] ${label} failed to start on :${port} within ${timeoutMs / 1000}s.\n${logs}`);
}

function startCmd(command, args, extraEnv = {}) {
  const isExe = command.toLowerCase().endsWith('.exe') || command === process.execPath;
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32' && !isExe,
    windowsHide: true,
  });
  child.logs = [];
  if (child.stdout) child.stdout.on('data', (d) => child.logs.push(d.toString()));
  if (child.stderr) child.stderr.on('data', (d) => child.logs.push(d.toString()));
  return child;
}

function snapshotNextEnv() {
  try {
    return fs.readFileSync(path.join(ROOT, 'next-env.d.ts'));
  } catch {
    return null;
  }
}

function restoreNextEnv(snapshot) {
  if (!snapshot) return;
  const file = path.join(ROOT, 'next-env.d.ts');
  let current = null;
  try {
    current = fs.readFileSync(file);
  } catch {
    current = null;
  }
  if (current && current.equals(snapshot)) return;
  fs.writeFileSync(file, snapshot);
}

function resolvePython() {
  if (process.platform === 'win32') {
    const venvPython = path.join(ROOT, '.cache', 'crawler-tools', 'venv', 'Scripts', 'python.exe');
    if (
      fs.existsSync(venvPython)
      && spawnSync(venvPython, ['-c', 'import playwright'], { stdio: 'ignore' }).status === 0
    ) {
      return venvPython;
    }
    return 'python';
  }
  return spawnSync('python3', ['--version']).status === 0 ? 'python3' : 'python';
}

async function main() {
  const owned = [];
  const nextEnvSnapshot = snapshotNextEnv();

  try {
    let inUse = await probe(API_PORT, '/api/health');
    if (inUse) {
      for (let retries = 0; retries < 6; retries++) {
        await new Promise((r) => setTimeout(r, 500));
        inUse = await probe(API_PORT, '/api/health');
        if (!inUse) break;
      }
    }
    if (inUse) {
      throw new Error(`[ui-suite] API test port :${API_PORT} is already in use; choose UI_SUITE_API_PORT.`);
    } else {
      // This suite proves the UI, not the database - production-e2e does that
      // against a real isolated PostgreSQL. So it declares the in-memory
      // provider explicitly rather than leaving the API to discover a
      // backend. It used to get this implicitly, because an unreachable or
      // cleared DATABASE_URL fell back to the seed; with that fallback gone it
      // would serve nothing and all 45 journeys would fail on an empty feed.
      console.log(`[ui-suite] booting isolated Node API on :${API_PORT}...`);
      const api = startCmd(process.execPath, ['server/server.js'], {
        PORT: String(API_PORT),
        NODE_ENV: 'test',
        RUN_REAL_SCRAPERS: '0',
        // Forty-five journeys share one proxy socket. Test the default budget
        // separately; keep this isolated load run below its explicit ceiling.
        PROPERTY_API_RATE_LIMIT: '1000',
        DATABASE_URL: '',
        PROPERTY_INVENTORY_BACKEND: 'memory'
      });
      owned.push(api);
      await waitFor(api, API_PORT, '/api/health', 'Node API');
    }

if (bundleIsStale()) {
        console.log(
          fs.existsSync(BUILD_ID_PATH)
            ? '[ui-suite] src/ is newer than .next-verify - rebuilding so the suite runs current code...'
            : '[ui-suite] no production build found - running next build...',
        );
        const build = spawnSync('npx', ['next', 'build'], {
          cwd: ROOT,
          stdio: 'inherit',
          shell: process.platform === 'win32',
        });
        if (build.status !== 0) throw new Error('[ui-suite] next build failed');
        restoreNextEnv(nextEnvSnapshot);
      }

    const nextBin = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
    console.log(`[ui-suite] booting Next production server on :${UI_PORT}...`);
    const ui = startCmd(process.execPath, [nextBin, 'start', '-p', String(UI_PORT)], {
      PROPERTY_API_URL: `http://localhost:${API_PORT}`,
      GOOGLE_MAPS_API_KEY: '',
      GOOGLE_GEOCODING_API_KEY: '',
      // The Next server reads the database server-side too, in its own
      // process. Declaring the backend on the API alone is not enough: without
      // this, every server component read found no database, the feed rendered
      // empty, and the 32 inventory journeys timed out waiting for cards that
      // were never going to arrive.
      PROPERTY_INVENTORY_BACKEND: 'memory',
    });
    owned.push(ui);
    await waitFor(ui, UI_PORT, '/', 'Next production server', 60_000);

    const py = resolvePython();


    process.exitCode = 0;
    for (const suite of ['next_ui_e2e_test.py', 'detail_media_recovery_e2e_test.py', 'discovery_ui_regression_test.py']) {
      const result = spawnSync(py, [path.join('test', suite)], {
        cwd: ROOT,
        stdio: 'inherit',
        env: { ...process.env, NEXT_UI_URL: `http://localhost:${UI_PORT}` },
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        for (const child of owned) console.error(child.logs.join('').slice(-12000));
        process.exitCode = 1;
      }
    }
  } finally {
    for (const child of owned) {
      if (process.platform === 'win32') {
        // Spawned through cmd.exe — kill the whole process tree.
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    }
    restoreNextEnv(nextEnvSnapshot);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
