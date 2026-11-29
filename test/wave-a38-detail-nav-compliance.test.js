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
