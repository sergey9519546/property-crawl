'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');

test('DetailSectionNav component exists as a client scroll-spy nav with IntersectionObserver and Evidence Ink tokens', () => {
  const navPath = path.join(ROOT, 'src/components/listings/detail-section-nav.tsx');
  assert.ok(fs.existsSync(navPath), 'src/components/listings/detail-section-nav.tsx must exist');
  const content = fs.readFileSync(navPath, 'utf8');

  assert.match(content, /"use client"|'use client'/);
  assert.match(content, /IntersectionObserver/);
  assert.match(content, /-15% 0px -65% 0px/);
  assert.match(content, /aria-current=\{.*?"location"/);
  assert.match(content, /border-b-2 border-ink/);
  assert.match(content, /text-ink/);
  assert.match(content, /hover:text-ink/);
  assert.match(content, /onClick=/);
});

test('Listing detail page mounts DetailSectionNav with all 6 localized section anchors', () => {
  const detailPath = path.join(ROOT, 'src/app/listings/[id]/page.tsx');
  assert.ok(fs.existsSync(detailPath), 'src/app/listings/[id]/page.tsx must exist');
  const content = fs.readFileSync(detailPath, 'utf8');

  assert.match(content, /import\s+\{\s*DetailSectionNav\s*\}\s+from\s+["']@\/components\/listings\/detail-section-nav["']/);
  assert.match(content, /<DetailSectionNav\b/);
  assert.match(content, /ariaLabel=\{dUi\.sectionNavAria\}/);

  const expectedAnchors = [
    ['property-facts', 'dUi.tabOverview'],
    ['auction-details', 'dUi.tabSaleTerms'],
    ['property-documents', 'dUi.tabDocuments'],
    ['market-evidence', 'dUi.tabMarket'],
    ['evidence-dossier', 'dUi.tabResearch'],
    ['due-diligence-binder', 'dUi.tabDueDiligence'],
  ];

  for (const [id, label] of expectedAnchors) {
    assert.ok(content.includes(`id: "${id}"`), `DetailSectionNav must include anchor id "${id}"`);
    assert.ok(content.includes(`label: ${label}`), `DetailSectionNav must include label ${label}`);
  }
});

test('DetailSectionNav sticky positioning is not defeated by root overflow-x:hidden and clears the sticky header', () => {
  const globalsCss = fs.readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8');
  const htmlBlock = globalsCss.match(/html\s*\{[^}]*\}/)?.[0] || '';
  const bodyBlock = globalsCss.match(/body\s*\{[^}]*\}/)?.[0] || '';
  assert.match(htmlBlock, /overflow-x:\s*clip;/, 'html must use overflow-x: clip so position: sticky works');
  assert.doesNotMatch(htmlBlock, /overflow-x:\s*hidden/, 'html must not use overflow-x: hidden');
  assert.match(bodyBlock, /overflow-x:\s*clip;/, 'body must use overflow-x: clip so position: sticky works');
  assert.doesNotMatch(bodyBlock, /overflow-x:\s*hidden/, 'body must not use overflow-x: hidden');

  const navContent = fs.readFileSync(path.join(ROOT, 'src/components/listings/detail-section-nav.tsx'), 'utf8');
  assert.match(navContent, /\bsticky\b/, 'DetailSectionNav must stay sticky');
  assert.match(navContent, /\btop-28\b/, 'DetailSectionNav must clear the two-row WorkspaceShell header below 2xl');
  assert.match(navContent, /\b2xl:top-16\b/, 'DetailSectionNav must sit cleanly below the single-row WorkspaceShell header at 2xl+');
});
