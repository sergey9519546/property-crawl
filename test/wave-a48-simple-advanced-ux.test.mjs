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
  assert.match(src, /dd\.adjustAssumptionsBtn/);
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

test('AiBriefingCard syncs showAnalysis with isAdvanced via userToggledRef without resetting to false', () => {
  const ai = read('src/components/listings/ai-briefing-card.tsx');
  assert.match(ai, /userToggledRef\s*=\s*React\.useRef\(false\)/);
  assert.doesNotMatch(ai, /setShowAnalysis\(false\)/);
  assert.match(ai, /if\s*\(!userToggledRef\.current\)\s*\{\s*setShowAnalysis\(isAdvanced\);\s*\}/);
});

test('BiddingSimulator computes maxSafeFeePreset at rawMaxSafeBid and renders genericRedemptionYieldNotice', () => {
  const src = read('src/components/terminal/bidding-simulator.tsx');
  assert.match(src, /maxSafeFeePreset\s*=\s*rawMaxSafeBid\s*!=\s*null\s*&&\s*rawMaxSafeBid\s*>\s*0[\s\S]*?purchasePrice:\s*rawMaxSafeBid/);
  assert.match(src, /simpleMaxSafeBid\s*=\s*rawMaxSafeBid\s*!=\s*null[\s\S]*?rawMaxSafeBid\s*-\s*maxSafeEstFees/);
  assert.match(src, /data-testid="generic-redemption-yield-notice"/);
  assert.match(src, /m\.detailUi\.genericRedemptionYieldNotice/);
});

test('StatutoryDeadlinesTimeline and DecisionPacketView surface redemptionWindowUnmodeled', () => {
  const timeline = read('src/components/terminal/statutory-deadlines-timeline.tsx');
  assert.match(timeline, /redemptionWindowUnmodeled/);
  assert.match(timeline, /data-testid="redemption-unmodeled-warning"/);
  assert.match(timeline, /t\.sdtUnmodeledBadge/);
  assert.match(timeline, /t\.sdtUnmodeledTitle/);

  const packet = read('src/components/research/decision-packet-view.tsx');
  assert.match(packet, /deadlines\.redemptionWindowUnmodeled/);
  assert.match(packet, /data-testid="packet-redemption-unmodeled"/);
  assert.match(packet, /msg\.dpUnmodeledRedemption/);
});
