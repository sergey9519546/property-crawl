'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyForeclosingParty,
  arbitrateTitleRisk,
} = require('../server/intelligence/title-risk-engine');
const {
  HOA_SUPER_PRIORITY_RULES,
  evaluateHoaSuperLien,
} = require('../server/intelligence/hoa-super-lien');
const {
  SUPER_PRIORITY_HOA_STATES,
  getRedemptionRule,
} = require('../server/ai/legal-rules');
const {
  calculateDocketClearingAnalytics,
  evaluateAuctionProceedProbability,
  aggregateCountyObservationStats,
} = require('../server/intelligence/auction-microstructure');
const { evaluateOpportunitySignals } = require('../server/intelligence/signals');
const { standardizeListingRecord } = require('../server/scrapers/normalization');

// ============================================================================
// 1. title-risk-engine.js
// ============================================================================

test('title-risk-engine: recognizes expanded institutional 1st-mortgage lenders and servicers', () => {
  const servicers = [
    'U.S. Bank, N.A.',
    'Wilmington Savings Fund Society, FSB',
    'WSFS Institutional Services',
    'NewRez LLC',
    'Shellpoint Servicing',
    'Select Portfolio Servicing, Inc.',
    'SPS Servicing',
    'PHH Servicing Corp',
    'Carrington Servicing, LLC',
    'PennyMac Loan Services, LLC',
    'Lakeview Loan Servicing, LLC',
    'MidFirst Servicing',
    'LoanCare, LLC',
    'Cenlar FSB',
    'Mr. Cooper',
    'M&T Bank',
    'Citizens Bank, N.A.',
    'Fifth Third',
    'KeyBank',
    'Huntington',
  ];

  for (const plaintiff of servicers) {
    assert.equal(
      classifyForeclosingParty(plaintiff),
      'FIRST_MORTGAGE',
      `Expected "${plaintiff}" to classify as FIRST_MORTGAGE`
    );
  }
});

test('title-risk-engine: boilerplate 1st-mortgage extinguishment prose does NOT misclassify as SECOND_MORTGAGE_HELOC', () => {
  const boilerplateNotices = [
    'Notice of Sheriff Sale by Wilmington Savings Fund Society extinguishing all subordinate liens and junior mortgages of record.',
    'First deed of trust sale by Shellpoint Servicing wiping out all junior liens and subordinate mortgages.',
    'Foreclosure by NewRez LLC cutting off all subordinate liens; property sold subject to any non-extinguished subordinate liens.',
  ];

  for (const notice of boilerplateNotices) {
    assert.equal(
      classifyForeclosingParty('', notice),
      'FIRST_MORTGAGE',
      `Boilerplate extinguishment notice should classify as FIRST_MORTGAGE: "${notice}"`
    );
  }
});

test('title-risk-engine: condemnation/demolition CRITICAL on 1st-mortgage sale gives municipal advice instead of senior-mortgage advice', () => {
  const risk = arbitrateTitleRisk({
    id: 'muni-condemn-01',
    plaintiff: 'U.S. Bank National Association',
    state: 'OH',
    municipalViolations: [
      { status: 'open', fineAmount: 5000, violationType: 'Condemnation and emergency demolition order' },
    ],
  });

  assert.equal(risk.riskLevel, 'CRITICAL');
  assert.equal(risk.firstMortgageSurvives, false);
  assert.equal(risk.canProceedWithBid, false);
  assert.doesNotMatch(risk.titleActionAdvice, /Senior mortgage survives sale/i);
  assert.match(risk.titleActionAdvice, /condemnation|demolition/i);
});

// ============================================================================
// 2. hoa-super-lien.js
// ============================================================================

test('hoa-super-lien: Florida 3rd-party auction investor is NOT capped at 1st-mortgagee 1% safe harbor', () => {
  const thirdParty = evaluateHoaSuperLien({
    state: 'FL',
    monthlyDues: 400,
    originalMortgageDebt: 200000, // 1% would be $2,000, 12 months is $4,800
    isFirstMortgagee: false,
  });

  assert.equal(thirdParty.thirdPartySafeHarborInapplicable, true);
  assert.equal(thirdParty.safeHarborApplicable, false);
  assert.equal(thirdParty.estimatedSuperLienAmount, 4800);

  const thirdPartyWithArrears = evaluateHoaSuperLien({
    state: 'FL',
    monthlyDues: 400,
    originalMortgageDebt: 200000,
    totalUnpaidAssessments: 18500,
    isFirstMortgagee: false,
  });
  assert.equal(thirdPartyWithArrears.thirdPartySafeHarborInapplicable, true);
  assert.equal(thirdPartyWithArrears.estimatedSuperLienAmount, 18500);

  // Positive control: explicit 1st mortgagee still receives statutory safe harbor cap
  const firstMortgagee = evaluateHoaSuperLien({
    state: 'FL',
    monthlyDues: 400,
    originalMortgageDebt: 200000,
    isFirstMortgagee: true,
  });
  assert.equal(firstMortgagee.thirdPartySafeHarborInapplicable, false);
  assert.equal(firstMortgagee.safeHarborApplicable, true);
  assert.equal(firstMortgagee.estimatedSuperLienAmount, 2000);
});

test('hoa-super-lien: Nevada HOA results include Federal Foreclosure Bar (12 U.S.C. § 4617(j)(3)) and 60-day NRS 116.31166 redemption caveats', () => {
  const nvEval = evaluateHoaSuperLien({
    state: 'NV',
    isHoaForeclosing: true,
    monthlyDues: 350,
  });

  assert.equal(nvEval.redemptionDays, 60);
  assert.match(nvEval.federalForeclosureBarCaveat, /12 U\.S\.C\. § 4617\(j\)\(3\)/);
  assert.match(nvEval.federalForeclosureBarCaveat, /Fannie|Freddie|FHA/i);
  assert.ok(nvEval.warningDetails.some((w) => /12 U\.S\.C\. § 4617\(j\)\(3\)/.test(w)));
  assert.ok(nvEval.warningDetails.some((w) => /NRS 116\.31166/.test(w) && /60-day/i.test(w)));
});

// ============================================================================
// 3. legal-rules.js
// ============================================================================

test('legal-rules: SUPER_PRIORITY_HOA_STATES is unified with hoa-super-lien.js (excludes NY, includes WV)', () => {
  assert.equal(SUPER_PRIORITY_HOA_STATES.has('NY'), false);
  assert.equal(SUPER_PRIORITY_HOA_STATES.has('WV'), true);
  assert.deepEqual(
    [...SUPER_PRIORITY_HOA_STATES].sort(),
    Object.keys(HOA_SUPER_PRIORITY_RULES).sort()
  );
});

test('legal-rules: getRedemptionRule returns 0-day post-sale redemption for non-judicial mortgage/trustee sales in GA, PA, NV, WA, AZ, OR, UT, MS, TN, WI', () => {
  const nonJudicialStates = ['GA', 'PA', 'NV', 'WA', 'AZ', 'OR', 'UT', 'MS', 'TN', 'WI'];

  for (const st of nonJudicialStates) {
    const trusteeRule = getRedemptionRule(st, { saleType: 'trustee' });
    assert.equal(trusteeRule.days, 0, `${st} non-judicial trustee sale must have 0-day post-sale redemption`);

    const sourceRule = getRedemptionRule(st, { source: 'trustee' });
    assert.equal(sourceRule.days, 0, `${st} trustee source must have 0-day post-sale redemption`);

    // Default / tax-sale baseline still preserved when no non-judicial saleType/source is passed
    const defaultRule = getRedemptionRule(st);
    assert.ok(defaultRule.days > 0, `${st} default baseline should remain positive (${defaultRule.days})`);
  }

  // Federal tax lien 120-day overlay still wins over 0-day non-judicial mortgage sale
  const gaWithIrs = getRedemptionRule('GA', { saleType: 'trustee', hasFederalTaxLien: true });
  assert.equal(gaWithIrs.days, 120);
});

// ============================================================================
// 4. auction-microstructure.js
// ============================================================================

test('auction-microstructure: active federal bankruptcy stay forces proceedProbability = 0 (never ~73%)', () => {
  const countyStats = {
    totalDockets: 60,
    saleRate: 0.90,
    clearingRate: 0.80,
    postponementRate: 0.05,
    stayRate: 0.02,
    sampleSufficient: true,
    outcomeCounts: { sold_plaintiff: 10, sold_third_party: 44 },
  };

  const withActiveStay = evaluateAuctionProceedProbability({
    state: 'NJ',
    source: 'civilview',
    priorPostponements: 2,
    activeBankruptcyStay: true,
  }, countyStats);

  assert.equal(withActiveStay.probability, 0);
  assert.ok(withActiveStay.factors.some((f) => f.factor === 'ACTIVE_BANKRUPTCY_STAY'));

  const withLegacyFlag = evaluateAuctionProceedProbability({
    state: 'NJ',
    source: 'civilview',
    priorPostponements: 2,
    bankruptcyStayActive: true,
  }, countyStats);

  assert.equal(withLegacyFlag.probability, 0);
});

test('auction-microstructure: default minSample is 5 (fewer than 5 dockets is sampleSufficient: false)', () => {
  const fourEvents = [
    { outcome: 'sold_third_party' },
    { outcome: 'sold_third_party' },
    { outcome: 'sold_plaintiff' },
    { outcome: 'postponed' },
  ];
  const fourStats = calculateDocketClearingAnalytics(fourEvents);
  assert.equal(fourStats.totalDockets, 4);
  assert.equal(fourStats.sampleSufficient, false);

  const fiveStats = calculateDocketClearingAnalytics([...fourEvents, { outcome: 'sold_third_party' }]);
  assert.equal(fiveStats.totalDockets, 5);
  assert.equal(fiveStats.sampleSufficient, true);

  const obsRows = [1, 2, 3, 4].map((i) => ({
    source_key: 'sheriff',
    record_id: `rec-${i}`,
    observed_at: '2026-10-01T12:00:00Z',
    status: 'Sold to 3rd Party',
    state: 'NJ',
    county: 'Camden',
  }));
  const aggFour = aggregateCountyObservationStats(obsRows, { state: 'NJ', county: 'Camden' });
  assert.equal(aggFour.sampleSufficient, false);
});

// ============================================================================
// 5. signals.js
// ============================================================================

test('signals: HUD SAFMR 2BR rent-floor fallback is skipped for non-residential property types', () => {
  const nonResidentialTypes = [
    'Commercial',
    'Industrial',
    'Warehouse',
    'Office',
    'Vacant Land',
    'Land',
    'Agricultural',
    'Special Purpose',
  ];

  for (const propType of nonResidentialTypes) {
    const res = evaluateOpportunitySignals({
      id: `NONRES-${propType}`,
      source: 'hud',
      state: 'TX',
      county: 'Harris',
      propType,
      openingBid: 85000,
      estLow: null,
      estHigh: null,
      mid: null,
      hudSafmr: { zip: '77002', bedrooms: 2, fairMarketRent: 1650, source: 'HUD FY2025 SAFMR' },
      provenance: { origin: 'live', observed: true, publisher: 'HUD Home Store', recordId: '1' },
    });
    const ratioSig = res.signals.find((s) => s.key === 'bid_to_value_ratio');
    assert.equal(
      ratioSig.status,
      'unknown',
      `HUD SAFMR 2BR rent floor must NOT be applied to ${propType}`
    );
    assert.notEqual(ratioSig.valuationProvenance, 'hud_safmr_rent_floor');
  }
});

test('signals: priorPostponements uses Math.max(docketPriorPostponements, historyPostponements) without double-counting', () => {
  const crypto = require('node:crypto');
  const recordKey = crypto.createHash('sha256').update('civilview\n77777').digest('hex');
  const observations = {
    records: {
      [recordKey]: {
        history: [
          { observedAt: '2026-08-01T12:00:00.000Z', fields: { status: 'Postponed - Debtor Adj 1', openingBid: 200000 } },
          { observedAt: '2026-08-15T12:00:00.000Z', fields: { status: 'Postponed - Debtor Adj 2', openingBid: 190000 } },
        ],
      },
    },
    signals: [],
  };

  const res = evaluateOpportunitySignals({
    id: 'DOUBLE-COUNT-1',
    source: 'civilview',
    state: 'NJ',
    status: 'Scheduled',
    openingBid: 180000,
    provenance: {
      origin: 'live',
      observed: true,
      publisher: 'CivilView',
      recordId: '77777',
      sourceFacts: { priorPostponements: 2 },
    },
  }, { observations });

  assert.equal(res.trajectory.priorPostponements, 2);
});

// ============================================================================
// 6. normalization.js
// ============================================================================

test('normalization: dealScore is null for nominal placeholder bids (shared isNominalStartingBid rule)', () => {
  const nominal100 = standardizeListingRecord({
    id: 'NOMINAL-100',
    source: 'sheriff',
    state: 'NJ',
    address: '100 Nominal Way',
    openingBid: 100,
    estLow: 250000,
    estHigh: 350000,
    sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=100',
    provenance: { origin: 'live', observed: true, publisher: 'CivilView', recordId: '100' },
  });
  assert.equal(nominal100.dealScore, null);

  const nominal1000 = standardizeListingRecord({
    id: 'NOMINAL-1000',
    source: 'sheriff',
    state: 'NJ',
    address: '1000 Nominal Way',
    openingBid: 1000,
    estLow: 250000,
    estHigh: 350000,
    sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=1000',
    provenance: { origin: 'live', observed: true, publisher: 'CivilView', recordId: '1000' },
  });
  assert.equal(nominal1000.dealScore, null);

  // Positive control: a real bid above the nominal ceiling still computes dealScore
  const realBid = standardizeListingRecord({
    id: 'REAL-BID-1',
    source: 'sheriff',
    state: 'NJ',
    address: '150 Real Way',
    openingBid: 150000,
    estLow: 250000,
    estHigh: 350000,
    sourceUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=150',
    provenance: { origin: 'live', observed: true, publisher: 'CivilView', recordId: '150' },
  });
  assert.equal(realBid.dealScore, 65);
});
