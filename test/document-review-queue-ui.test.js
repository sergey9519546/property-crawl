'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { transformSync } = require('next/dist/build/swc');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

// --- Stub the workspace shell: the queue only consumes
//     `useWorkspaceSession` and `PrivateWorkspaceGate`. We replace the
//     real implementation with a deterministic stub so we can drive
//     authenticated vs. unauthenticated states from each test.
let workspaceSession = () => ({
  authenticated: true,
  configured: true,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  loading: false,
  requestUnlock() {},
  refresh: async () => true,
});

const workspaceShellStub = {
  useWorkspaceSession: () => workspaceSession(),
  PrivateWorkspaceGate: ({ title, children }) => {
    const value = workspaceSession();
    if (value.authenticated) return React.createElement(React.Fragment, null, children);
    return React.createElement('div', { 'data-testid': 'private-gate' },
      React.createElement('h2', null, title || 'Unlock your research workspace'),
    );
  },
  WorkspaceShell: ({ children }) => React.createElement(React.Fragment, null, children),
};

// --- loadTs (mirrors property-documents-ui.test.js). The hook also
//     intercepts the workspace-shell path before the real component is
//     resolved.
const loaded = new Map();
function loadTs(relative) {
  const filename = path.resolve(__dirname, '..', relative);
  if (loaded.has(filename)) return loaded.get(filename).exports;
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = instance.require.bind(instance);
  instance.require = function (name) {
    if (name === '@/components/workspace/workspace-shell' || name === '@/components/workspace/workspace-shell.tsx') {
      return workspaceShellStub;
    }
    if (name.startsWith('@/')) {
      const base = 'src/' + name.slice(2);
      const root = path.resolve(__dirname, '..');
      if (fs.existsSync(path.join(root, base + '.tsx'))) return loadTs(base + '.tsx');
      return loadTs(base + '.ts');
    }
    if (name.startsWith('.')) {
      const root = path.resolve(__dirname, '..');
      const resolved = path.resolve(path.dirname(filename), name);
      const rel = path.relative(root, resolved).replace(/\\/g, '/');
      if (fs.existsSync(resolved + '.tsx')) return loadTs(rel + '.tsx');
      if (fs.existsSync(resolved + '.ts')) return loadTs(rel + '.ts');
      if (fs.existsSync(path.join(resolved, 'index.ts'))) return loadTs(rel + '/index.ts');
    }
    return originalRequire(name);
  };
  loaded.set(filename, instance);
  instance._compile(transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, module: { type: 'commonjs' },
    jsc: { parser: { syntax: 'typescript', tsx: filename.endsWith('.tsx') }, target: 'es2022', transform: { react: { runtime: 'automatic' } } },
  }).code, filename);
  return instance.exports;
}

const { DocumentReviewQueue } = loadTs('src/components/documents/document-review-queue.tsx');
const { pageWindow } = loadTs('src/lib/pagination.ts');
const queueRender = () => renderToStaticMarkup(React.createElement(DocumentReviewQueue));

const APPROVE_BUTTON = /data-action="approve"/;
const REJECT_BUTTON = /data-action="reject"/;

test('DocumentReviewQueue renders the private gate prompt when not authenticated', () => {
  const previous = workspaceSession;
  workspaceSession = () => ({
    authenticated: false,
    configured: true,
    expiresAt: null,
    loading: false,
    requestUnlock() {},
    refresh: async () => false,
  });
  try {
    const html = queueRender();
    // Heading and the unlock gate are visible. Queue chrome is hidden.
    assert.match(html, /Document review queue/);
    assert.match(html, /Unlock the document review queue/);
    assert.doesNotMatch(html, /Reviewer identifier/);
    assert.doesNotMatch(html, APPROVE_BUTTON);
  } finally {
    workspaceSession = previous;
  }
});

test('DocumentReviewQueue renders the empty-state chrome when authenticated', () => {
  // Static markup does not run useEffect, so `data` is null and the queue
  // shows the loading-and-empty scaffolding instead of fetched reviews.
  const html = queueRender();
  assert.match(html, /Document review queue/);
  assert.match(html, /Awaiting review/);
  assert.match(html, /Approved/);
  assert.match(html, /Rejected/);
  assert.match(html, /Needs more/);
  assert.match(html, /Reviewer identifier/);
  // Approve / Reject controls only render per review row, so they must
  // NOT appear when there are no reviews.
  assert.doesNotMatch(html, APPROVE_BUTTON);
  assert.doesNotMatch(html, REJECT_BUTTON);
});

test('DocumentReviewQueue empty-state copy states durability honestly', () => {
  const html = queueRender();
  assert.match(html, /documentReviewStore/);
  assert.match(html, /volume|PostgreSQL/i);
  assert.doesNotMatch(html, /when PostgreSQL is not configured\)/);
});

test('DocumentReviewQueue page module exists and uses the queue + shell imports', () => {
  const pagePath = path.resolve(__dirname, '..', 'src/app/workspace/documents-review/page.tsx');
  assert.ok(fs.existsSync(pagePath), 'page.tsx must exist on disk');
  const pageSource = fs.readFileSync(pagePath, 'utf8');
  assert.match(pageSource, /DataModeBanner/);
  const compiled = transformSync(pageSource, {
    filename: pagePath,
    module: { type: 'commonjs' },
    jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2022', transform: { react: { runtime: 'automatic' } } },
  }).code;
  assert.match(compiled, /DocumentReviewQueue/);
  assert.match(compiled, /WorkspaceShell/);
  assert.match(compiled, /Document Review Queue \| PerfectProperty/);
});

test('workspace shell nav exposes the Reviews entry pointing at the queue', () => {
  const shellPath = path.resolve(__dirname, '..', 'src/components/workspace/workspace-shell.tsx');
  const source = fs.readFileSync(shellPath, 'utf8');
  assert.match(source, /\/workspace\/documents-review/);
  assert.match(source, /label: nav\.reviews/);
  assert.match(source, /FileWarning/);
  // The nav is a horizontally scrollable row, not a fixed six-column grid.
  // It used to be `grid-cols-6`, which got cramped at narrow widths once
  // Reviews joined the five originals. Pin the property that matters -- every
  // entry stays reachable and the links refuse to compress -- rather than the
  // Tailwind class that happens to achieve it, so the next layout change does
  // not read as a regression.
  assert.match(source, /aria-label=\{messages\.workspace\.navAria\}/);
  assert.match(source, /overflow-x-auto/, 'the nav must remain scrollable rather than clipped');
  assert.match(source, /shrink-0/, 'nav links must not compress below their content width');
});

test('pageWindow returns bounded slices and clamps invalid pages', () => {
  const items = Array.from({ length: 60 }, (_, index) => index + 1);
  const second = pageWindow(items, 2, 25);
  assert.equal(second.page, 2);
  assert.equal(second.pageCount, 3);
  assert.equal(second.start, 25);
  assert.equal(second.end, 50);
  assert.deepEqual(second.items, Array.from({ length: 25 }, (_, index) => index + 26));

  const clamped = pageWindow(items, 99, 25);
  assert.equal(clamped.page, 3);
  assert.deepEqual(clamped.items, [51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
  assert.equal(pageWindow(items, -4, 25).page, 1);
  assert.equal(pageWindow(items, Number.NaN, 25).page, 1);
});

test('pageWindow keeps an empty collection on one stable page', () => {
  const empty = pageWindow([], 8, 25);
  assert.deepEqual(empty, { items: [], page: 1, pageCount: 1, start: 0, end: 0 });
});

test('DocumentReviewQueue uses bounded pages for both card and split review modes', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src/components/documents/document-review-queue.tsx'), 'utf8');
  assert.match(source, /DOCUMENT_REVIEW_PAGE_SIZE = 25/);
  assert.match(source, /pageWindow\(data\?\.reviews \?\? \[\], page, DOCUMENT_REVIEW_PAGE_SIZE\)/);
  assert.match(source, /items=\{reviewPage\.items\.map/);
  assert.match(source, /\{reviewPage\.items\.map\(\(entry\) =>/);
  assert.match(source, /data-testid="review-pagination"/);
  assert.match(source, /changeReviewPage\(reviewPage\.page [+-] 1\)/);
  assert.match(source, /reviewToolbarRef\.current\?\.scrollIntoView/);
  assert.doesNotMatch(source, /items=\{data\.reviews\.map/);
});