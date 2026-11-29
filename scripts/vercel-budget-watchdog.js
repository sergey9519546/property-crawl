'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TEAM_ID = 'team_5E4DGXPaJAZ1TAcTkjm6y6YE';
const DEFAULT_EDGE_BASE_URL = 'https://edge.perfectproperty.bid';
const DEFAULT_TEAM_GB_HOURS_CAP = 250;
const DEFAULT_TEAM_INVOCATIONS_CAP = 700_000;

function loadEnvLocalIfPresent(rootDir = path.resolve(__dirname, '..')) {
  const envPath = path.join(rootDir, '.env.local');
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  } catch {}
}

function summarizeTeamUsage(usagePayload = {}) {
  const rows = Array.isArray(usagePayload?.data) ? usagePayload.data : [];
  let gbHours = 0;
  let invocations = 0;
  const byProject = new Map();

  for (const row of rows) {
    const rowGb =
      Number(row?.function_execution_successful_gb_hours || 0) +
      Number(row?.function_execution_error_gb_hours || 0) +
      Number(row?.function_execution_timeout_gb_hours || 0);
    const rowInv =
      Number(row?.function_invocation_successful_count || 0) +
      Number(row?.function_invocation_error_count || 0) +
      Number(row?.function_invocation_timeout_count || 0);
    gbHours += rowGb;
    invocations += rowInv;

    const execBreakdown = row?.breakdown?.function_execution || row?.breakdown?.functionExecution || [];
    for (const item of execBreakdown) {
      const name = String(item?.name || item?.title || 'unknown');
      const pct = Number(item?.percent || 0) / 100;
      const cur = byProject.get(name) || { name, gbHours: 0, invocations: 0 };
      cur.gbHours += rowGb * pct;
      byProject.set(name, cur);
    }
    const invBreakdown = row?.breakdown?.function_invocations || row?.breakdown?.functionInvocation || [];
    for (const item of invBreakdown) {
      const name = String(item?.name || item?.title || 'unknown');
      const pct = Number(item?.percent || 0) / 100;
      const cur = byProject.get(name) || { name, gbHours: 0, invocations: 0 };
      cur.invocations += Math.round(rowInv * pct);
      byProject.set(name, cur);
    }
  }

  const topProjects = Array.from(byProject.values())
    .map((p) => ({
      name: p.name,
      gbHours: Math.round(p.gbHours * 100) / 100,
      invocations: Math.round(p.invocations),
    }))
    .sort((a, b) => b.gbHours - a.gbHours || b.invocations - a.invocations)
    .slice(0, 6);

  return {
    windowDays: rows.length,
    gbHours: Math.round(gbHours * 100) / 100,
    invocations: Math.round(invocations),
    topProjects,
  };
}

function evaluateTeamThresholds(
  summary = {},
  { gbCap = DEFAULT_TEAM_GB_HOURS_CAP, invCap = DEFAULT_TEAM_INVOCATIONS_CAP } = {},
) {
  const gbHours = Number(summary?.gbHours || 0);
  const invocations = Number(summary?.invocations || 0);
  const reasons = [];
  if (gbHours >= gbCap) reasons.push(`team_gb_hours_cap (${gbHours} >= ${gbCap})`);
  if (invocations >= invCap) reasons.push(`team_invocations_cap (${invocations} >= ${invCap})`);
  return {
    exceeded: reasons.length > 0,
    reasons,
    gbHours,
    invocations,
    gbCap,
    invCap,
  };
}

function parseFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return null;
  return argv[idx + 1];
}

function buildLimitsPatch(argv = []) {
  const patch = {};
  const parsePosNum = (flag) => {
    const raw = parseFlagValue(argv, flag);
    if (raw === null) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid positive number for ${flag}: ${raw}`);
    }
    return n;
  };

  const dailyCpuMin = parsePosNum('--daily-cpu-min');
  if (dailyCpuMin !== null) patch.dailyCpuBudgetMs = Math.round(dailyCpuMin * 60_000);

  const monthlyCpuMin = parsePosNum('--monthly-cpu-min');
  if (monthlyCpuMin !== null) patch.monthlyCpuBudgetMs = Math.round(monthlyCpuMin * 60_000);

  const dailyInv = parsePosNum('--daily-inv');
  if (dailyInv !== null) patch.dailyInvocationLimit = Math.trunc(dailyInv);

  const monthlyInv = parsePosNum('--monthly-inv');
  if (monthlyInv !== null) patch.monthlyInvocationLimit = Math.trunc(monthlyInv);

  const dailyCrons = parsePosNum('--daily-crons');
  if (dailyCrons !== null) patch.dailyCronLimit = Math.trunc(dailyCrons);

  if (argv.includes('--lock')) patch.locked = true;
  if (argv.includes('--unlock')) patch.locked = false;
  if (argv.includes('--reset')) patch.resetToDefaults = true;
  if (argv.includes('--reset-today')) patch.resetTodayUsage = true;

  return patch;
}

async function fetchVercelApi(endpointPath, env = process.env) {
  const token = String(env?.VERCEL_TOKEN || '').trim();
  if (token) {
    const res = await fetch(`https://api.vercel.com${endpointPath}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Vercel API ${endpointPath} failed: HTTP ${res.status}`);
    }
    return res.json();
  }
  const raw = process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/c', `vercel api "${endpointPath}"`], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : execFileSync('vercel', ['api', endpointPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  return JSON.parse(raw);
}

async function postLimitUpdate({ baseUrl, endpointPath, token, patch }) {
  const target = `${baseUrl.replace(/\/+$/, '')}${endpointPath}`;
  const res = await fetch(target, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(patch),
  });
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { target, ok: res.ok, status: res.status, body: body || text };
}

async function runCli(argv = process.argv.slice(2)) {
  loadEnvLocalIfPresent();
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
  const edgeBaseUrl = String(process.env.EDGE_BASE_URL || DEFAULT_EDGE_BASE_URL).trim();
  const apiBaseUrl = String(process.env.PROPERTY_API_URL || '').trim();
  const adminToken = String(process.env.SCRAPER_ADMIN_TOKEN || process.env.PROPERTY_OPERATOR_SECRET || '').trim();

  if (cmd === 'set-limits') {
    if (!adminToken) {
      throw new Error('SCRAPER_ADMIN_TOKEN (or PROPERTY_OPERATOR_SECRET) is required for set-limits');
    }
    const patch = buildLimitsPatch(argv);
    if (Object.keys(patch).length === 0) {
      throw new Error('Provide at least one limit flag (--daily-cpu-min, --monthly-cpu-min, --daily-inv, --monthly-inv, --daily-crons, --lock, --unlock, --reset, --reset-today)');
    }
    const results = [];
    results.push(await postLimitUpdate({ baseUrl: edgeBaseUrl, endpointPath: '/edge/vercel-budget/limits', token: adminToken, patch }));
    if (apiBaseUrl) {
      const originPatch = { ...patch };
      delete originPatch.dailyCronLimit;
      delete originPatch.resetTodayUsage;
      if (Object.keys(originPatch).length > 0) {
        results.push(await postLimitUpdate({ baseUrl: apiBaseUrl, endpointPath: '/api/ops/vercel-budget', token: adminToken, patch: originPatch }));
      }
    }
    console.log(JSON.stringify({ ok: results.every((r) => r.ok), patch, results }, null, 2));
    if (!results.every((r) => r.ok)) process.exitCode = 1;
    return;
  }

  const teamId = parseFlagValue(argv, '--team-id') || process.env.VERCEL_ORG_ID || DEFAULT_TEAM_ID;
  const gbCap = Number(parseFlagValue(argv, '--gb-cap')) || DEFAULT_TEAM_GB_HOURS_CAP;
  const invCap = Number(parseFlagValue(argv, '--inv-cap')) || DEFAULT_TEAM_INVOCATIONS_CAP;
  const now = new Date();
  const from = new Date(now.getTime() - 30 * 86_400_000);

  const [team, usage] = await Promise.all([
    fetchVercelApi(`/v2/teams/${encodeURIComponent(teamId)}`),
    fetchVercelApi(`/v2/usage?teamId=${encodeURIComponent(teamId)}&type=requests&from=${from.toISOString()}&to=${now.toISOString()}`),
  ]);

  const summary = summarizeTeamUsage(usage);
  const evaluation = evaluateTeamThresholds(summary, { gbCap, invCap });

  let enforcement = null;
  if (argv.includes('--enforce') && evaluation.exceeded) {
    if (!adminToken) {
      throw new Error('SCRAPER_ADMIN_TOKEN is required for --enforce');
    }
    enforcement = [];
    enforcement.push(await postLimitUpdate({ baseUrl: edgeBaseUrl, endpointPath: '/edge/vercel-budget/limits', token: adminToken, patch: { locked: true } }));
    if (apiBaseUrl) {
      enforcement.push(await postLimitUpdate({ baseUrl: apiBaseUrl, endpointPath: '/api/ops/vercel-budget', token: adminToken, patch: { locked: true } }));
    }
  }

  const report = {
    team: {
      id: team?.id || teamId,
      slug: team?.slug || null,
      plan: team?.billing?.plan || null,
      status: team?.billing?.status || null,
      softBlock: team?.softBlock || null,
      hobbyGraceModifiers: team?.billing?.hobbyBlockThresholdModifier || [],
    },
    usage30d: summary,
    thresholds: evaluation,
    enforcement,
  };

  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Vercel Team: ${report.team.slug || report.team.id} (plan=${report.team.plan}, status=${report.team.status}, softBlock=${report.team.softBlock ? 'ACTIVE' : 'none'})`);
  console.log(`30d Usage (${summary.windowDays}d): ${summary.gbHours} / ${gbCap} GB-Hrs | ${summary.invocations.toLocaleString()} / ${invCap.toLocaleString()} invocations`);
  if (summary.topProjects.length > 0) {
    console.log(`Top projects: ${summary.topProjects.map((p) => `${p.name} (${p.gbHours} GB-h, ${p.invocations.toLocaleString()} inv)`).join(', ')}`);
  }
  console.log(`Threshold status: ${evaluation.exceeded ? `EXCEEDED [${evaluation.reasons.join('; ')}]` : 'WITHIN SAFE CEILINGS'}`);
  if (enforcement) {
    console.log(`Auto-lock enforcement: ${JSON.stringify(enforcement)}`);
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('[vercel-budget-watchdog]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_TEAM_ID,
  DEFAULT_EDGE_BASE_URL,
  DEFAULT_TEAM_GB_HOURS_CAP,
  DEFAULT_TEAM_INVOCATIONS_CAP,
  summarizeTeamUsage,
  evaluateTeamThresholds,
  buildLimitsPatch,
  runCli,
};
