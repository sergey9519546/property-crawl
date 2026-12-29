'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Layout CLS: Listing media and thumbnail containers enforce explicit aspect ratios', () => {
  const thumbSrc = read('src/components/listings/listing-thumbnail.tsx');
  assert.match(
    thumbSrc,
    /aspect-\[4\/3\]|aspect-video|aspect-square/,
    'ListingThumbnail must declare explicit aspect ratio to prevent CLS'
  );

  const propImgSrc = read('src/components/listings/property-image.tsx');
  assert.match(
    propImgSrc,
    /aspect-\[4\/3\]|aspect-video|aspect-square/,
    'PropertyImage must declare explicit aspect ratio to prevent CLS'
  );
});

test('Layout CLS: Discovery map container enforces explicit height reservation', () => {
  const mapSrc = read('src/components/listings/discovery-map.tsx');
  assert.match(
    mapSrc,
    /min-h-|h-\[|h-full/,
    'DiscoveryMap must declare height reservation to prevent layout shift upon maplibre initialization'
  );
});

test('Accessibility (a11y): Split-Pane review interface includes keyboard listener and ARIA controls', () => {
  const splitPaneSrc = read('src/components/workspace/review-split-pane.tsx');

  // Verify keyboard navigation listener
  assert.match(splitPaneSrc, /addEventListener\(['"]keydown['"]/);
  assert.match(splitPaneSrc, /removeEventListener\(['"]keydown['"]/);

  // Verify accessible button names
  assert.match(splitPaneSrc, /aria-label="Previous Notice"/);
  assert.match(splitPaneSrc, /aria-label="Next Notice"/);
  assert.match(splitPaneSrc, /case\s+['"]escape['"]:/);
  assert.match(splitPaneSrc, /htmlFor="split-edit-case-number"/);
  assert.match(splitPaneSrc, /id="split-edit-case-number"/);
});

test('Accessibility (a11y): Root layout declares skip-to-content bypass link', () => {
  const layoutSrc = read('src/app/layout.tsx');
  assert.match(layoutSrc, /href="#main-content"/, 'Layout must author skip link targeting #main-content for WCAG 2.4.1 bypass');
  assert.match(layoutSrc, /Skip to main content/, 'Skip link must display accessible prompt');

  const landingSrc = read('src/app/page.tsx');
  assert.match(landingSrc, /id="main-content"/, 'Landing page must carry target #main-content landmark');

  const listingsSrc = read('src/app/listings/page.tsx');
  assert.match(listingsSrc, /id="main-content"/, 'Listings page must carry target #main-content landmark');
});

test('Accessibility (a11y): Triage chips enforce accessible list semantics and hidden icons', () => {
  const triageChipsSrc = read('src/components/listings/triage-chips.tsx');
  assert.ok(triageChipsSrc.length > 0);

  // The chip container must have an accessible name
  assert.match(triageChipsSrc, /aria-label="Listing triage flags"/);
  // Decorative icons must be hidden from screen readers
  assert.match(triageChipsSrc, /aria-hidden/);
  // Text label must be visible
  assert.match(triageChipsSrc, /<span>\{chip\.label\}<\/span>/);
});

test('Due Diligence Binder: component is mounted on listing detail page with accessible landmarks', () => {
  const listingPageSrc = read('src/app/listings/[id]/page.tsx');
  assert.match(listingPageSrc, /<DueDiligenceChecklist\s+listing=\{listing\}/, 'DueDiligenceChecklist must be mounted on listing detail page');

  const checklistSrc = read('src/components/terminal/due-diligence-checklist.tsx');
  assert.match(checklistSrc, /aria-labelledby="due-diligence-heading"/, 'Checklist section must declare accessible heading landmark');
  assert.match(checklistSrc, /window\.print\(\)/, 'Checklist must support one-click bidding binder print');
  assert.match(checklistSrc, /Interactive Lien Waterfall & Surplus Proceeds Simulator/, 'Checklist must embed interactive debt waterfall simulator');
});

test('Listing page logic: no invented lien amounts, no false junior-lien alarm', () => {
  const src = read('src/components/terminal/due-diligence-checklist.tsx');
  assert.doesNotMatch(src, /150_000|3_500|100_000/, 'waterfall inputs must not be prefilled with invented amounts');
  assert.match(src, /\^\(\?:high\|critical\)\$/, 'lien warning must be gated on detector risk high/critical');
  assert.match(src, /\^SENIOR_LIEN_RISK/, 'lien warning must honor the SENIOR_LIEN_RISK detector warning');
  assert.doesNotMatch(src, /\(\?:junior\|second/, 'free-text junior/second regex must not drive the warning');
  // No signal is not a check: only the buyer marks an item verified.
  assert.doesNotMatch(src, /\? "flagged" : "verified"/, 'absence of a risk signal must default to pending, never verified');
});

test('Listing page logic: watchlist toggle saves to device storage for signed-out visitors', () => {
  const src = read('src/components/listings/listing-watchlist-toggle.tsx');
  assert.match(src, /perfectproperty:saved-listings/, 'must share the /listings grid device key');
  const toggleBody = src.slice(src.indexOf('async function toggle'));
  const beforeAuthed = toggleBody.slice(0, toggleBody.indexOf('if (busy)'));
  assert.doesNotMatch(beforeAuthed, /requestUnlock/, 'signed-out branch must not call requestUnlock');
});

test('Research case prioritizes decisions on mobile and provides anchored section navigation', () => {
  const src = read('src/components/research/research-case.tsx');
  assert.match(src, /aria-label=\{messages\.detailUi\.sectionNavAria\}/);
  assert.match(src, /xl:hidden/);
  assert.match(src, /href=\{`#\$\{id\}`\}/);
  assert.match(src, /<div className="order-2 space-y-6 xl:order-1">/);
  assert.match(src, /<aside id="research-decision" className="order-1/);
  assert.match(src, /xl:order-2 xl:sticky xl:top-24/);
  for (const id of ['research-title-risk', 'research-evidence', 'research-history']) {
    assert.match(src, new RegExp(`id="${id}"`));
  }
});

test('State directory uses a responsive multi-column collection with readable targets', () => {
  const src = read('src/app/states/page.tsx');
  assert.match(src, /sm:grid-cols-2 lg:grid-cols-3/);
  assert.match(src, /min-h-14/);
  assert.match(src, /max-w-6xl/);
});

test('Portfolio hides zero-valued KPI cards until saved positions exist', () => {
  const src = read('src/components/portfolio/portfolio-view.tsx');
  assert.match(src, /\{deals\.length > 0 && \(\s*<div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">/);
  assert.match(src, /pipelineEmptyHeading/);
  assert.match(src, /watchlistEmptyHeading/);
});

test('Underwriting 3-tier rails use localized headings and consistent non-mono typography', () => {
  for (const rel of ['src/components/site/catch-reveal.tsx', 'src/app/listings/[id]/page.tsx']) {
    const src = read(rel);
    assert.match(src, /tierBlockers/);
    assert.match(src, /tierConditions/);
    assert.match(src, /tierDiligence/);
    assert.doesNotMatch(src, /Title &amp; Legal Blockers|Sale Conditions|Open Diligence/);
  }
});
