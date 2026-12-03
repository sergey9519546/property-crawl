import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('experience-mode defaults safely to simple on SSR and syncs via localStorage', () => {
  const src = read('src/components/ui/experience-mode.tsx');
  assert.match(src, /useState<ExperienceMode>\("simple"\)/);
  assert.match(src, /pp:experience-mode/);
  assert.match(src, /pp:experience-mode-change/);
  assert.match(src, /data-testid="experience-mode-toggle"/);
});

test('teaser bids route through the shared isNominalStartingBid rule (single source of truth)', () => {
  const src = read('src/components/terminal/bidding-simulator.tsx');
  assert.match(src, /isNominalStartingBidShared\(rawPublishedOpeningBid, publisherValuation, assessedVal\)/);
  const shared = read('server/intelligence/nominal-bid.js');
  assert.match(shared, /NOMINAL_BID_MAX = 5000/);
  assert.match(shared, /NOMINAL_VALUATION_FLOOR = 15000/);
  assert.match(src, /data-testid="simple-cost-estimator"/);
  assert.match(src, /data-testid="advanced-simulator-drawer"/);
});

test('DueDiligenceChecklist collapses the binder by default in simple mode and localizes the adjust-lien toggle', () => {
  const src = read('src/components/terminal/due-diligence-checklist.tsx');
  assert.match(src, /const \[binderExpanded, setBinderExpanded\] = useState\(false\)/);
  assert.match(src, /const showBinderBody = isAdvanced \|\| binderExpanded/);
  assert.match(src, /dd\.adjustLienAssumptions/);
});

test('DiscoveryWorkbench fixes mobile header stacking and promotes consumer budget/sale-type filters', () => {
  const src = read('src/components/listings/discovery-workbench.tsx');
  assert.match(src, /flex-col gap-3 sm:flex-row sm:items-end sm:justify-between/);
  assert.match(src, /filters\.maxBid/);
  assert.match(src, /filters\.distressStage/);
  assert.match(src, /useExperienceMode/);
});

test('DiscoveryCard, AiBriefingCard, PropertyIntelligence, and listing detail page wire Simple/Advanced disclosures', () => {
  const card = read('src/components/listings/discovery-card.tsx');
  assert.match(card, /programPlainLabels/);
  assert.match(card, /teaserStartingBidNote/);

  const ai = read('src/components/listings/ai-briefing-card.tsx');
  assert.match(ai, /plainSummaryTitle/);
  assert.match(ai, /useExperienceMode/);

  const intel = read('src/components/listings/property-intelligence.tsx');
  assert.match(intel, /data-testid="value-safety-snapshot"/);
  assert.match(intel, /data-testid="advanced-intelligence-drawer"/);

  const detail = read('src/app/listings/[id]/page.tsx');
  assert.match(detail, /DetailInvestorActionsDrawer/);
  assert.match(detail, /DetailAdvancedTitleCheck/);
  assert.match(detail, /nonAuctionReoNotice/);
  assert.match(detail, /teaserBidBannerTitle/);
});
