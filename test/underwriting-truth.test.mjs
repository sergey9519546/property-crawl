import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeCashToClose,
  computeCreMetrics,
  computeTargetPriceScenario,
  generateInvestmentCommitteeMemo,
  generateLetterOfIntent,
  parseRentRollSchedule,
  redemptionLabel,
  computeStatutoryFeePreset,
  computeStatutoryDeadlinesAndCarry,
  computeConstitutionalSurplus,
  computeReassessmentShock,
  computeDscrCoverage,
  classifyInvestmentStrategies,
  computeLienWaterfall,
  computeMaxAllowableOffer,
  computeSafmrRentFloor,
  publishedRedemptionDays,
  computeRedemptionYield,
} from '../src/lib/underwriting.ts';

test('cash requirements stay unresolved until every cost is explicit', () => {
  const unresolved = computeCashToClose({ openingBid: 100_000, state: 'OH', source: 'sheriff' });
  assert.equal(unresolved.total, null);
  assert.equal(unresolved.buyersPremium, null);
  assert.ok(unresolved.missingInputs.includes('delinquentTaxes'));

  const complete = computeCashToClose({
    openingBid: 100_000,
    registrationFunds: 10_000,
    creditedDeposit: 10_000,
    buyersPremium: 5_000,
    sheriffPoundage: 0,
    transferTax: 400,
    delinquentTaxes: 0,
    settlementCosts: 600,
  });
  assert.equal(complete.totalAcquisitionCost, 106_000);
  assert.equal(complete.cashDueAtSettlement, 96_000);
  assert.equal(complete.registrationFunds, 10_000);
});

test('reverse scenario states the exact price or cost change needed for a target', () => {
  assert.deepEqual(computeTargetPriceScenario({
    estimatedValue: 200_000,
    targetMarginPct: 25,
    rehabBudget: 30_000,
    currentPrice: 125_000,
    otherAcquisitionCosts: 10_000,
  }), {
    maxPurchasePrice: 110_000,
    priceReductionNeeded: 15_000,
    maxOtherAcquisitionCostsAtCurrentPrice: 0,
    costReductionNeeded: 0,
    targetAchievableAtCurrentPrice: false,
    targetProfit: 50_000,
  });
  assert.equal(computeTargetPriceScenario({ estimatedValue: 200_000, targetMarginPct: 25, rehabBudget: 30_000, currentPrice: 125_000, otherAcquisitionCosts: null }), null);
});

test('unknown redemption evidence never becomes a zero-day legal conclusion', () => {
  assert.match(redemptionLabel(undefined), /^Unknown/);
  assert.match(redemptionLabel(null), /^Unknown/);
  assert.match(redemptionLabel(Number.NaN), /^Unknown/);
  assert.equal(redemptionLabel(0), '0 days reported — verify official sale terms');
});

test('CRE metrics require every operating, financing, and target-yield assumption', () => {
  assert.equal(computeCreMetrics({ sqft: 10_000, openingBid: 500_000 }), null);
  assert.equal(computeCreMetrics({
    sqft: 10_000,
    openingBid: 500_000,
    marketRentPerSqftAnnual: 15,
    expenseRatio: 0.4,
    vacancyRate: 0.05,
    annualDebtService: 50_000,
  }), null, 'missing target cap rate must disable MAO and the combined metric result');

  assert.deepEqual(computeCreMetrics({
    sqft: 10_000,
    openingBid: 500_000,
    marketRentPerSqftAnnual: 15,
    expenseRatio: 0.4,
    vacancyRate: 0.05,
    annualDebtService: 50_000,
    targetCapitalizationRate: 0.08,
  }), {
    grossPotentialRent: 150_000,
    effectiveGrossIncome: 142_500,
    operatingExpenses: 57_000,
    netOperatingIncome: 85_500,
    capitalizationRate: 17.1,
    estimatedDscr: 1.71,
    maxAllowableOffer: 1_068_750,
  });
});

test('rent-roll parsing leaves NOI unknown until an expense assumption is supplied', () => {
  const notice = `
Unit 101: Starbucks Coffee, 1,800 sqft, rent $4,500/mo, exp 2028-12-31
Unit 102: Apex Dental Care, 2,200 sf, rent $5,200/month, expires 2027-06-30
Unit 103: Vacant Retail Suite, 1,000 sqft
`;
  const evidenceOnly = parseRentRollSchedule(notice);
  assert.equal(evidenceOnly.totalSqft, 5_000);
  assert.equal(evidenceOnly.totalAnnualRent, 116_400);
  assert.equal(evidenceOnly.occupancyRate, 80);
  assert.equal(evidenceOnly.inPlaceNoi, null);
  assert.ok(evidenceOnly.evidenceGaps.some(gap => gap.includes('expense')));

  const modeled = parseRentRollSchedule(notice, { expenseRatio: 0.4 });
  assert.equal(modeled.inPlaceNoi, 69_840);
});

test('rent-roll parsing requires an explicit period and preserves annual rent', () => {
  const annual = parseRentRollSchedule('Unit 201: Tenant, 1,000 sqft, rent $24,000/year');
  assert.equal(annual.units[0].monthlyRent, 2_000);
  assert.equal(annual.units[0].annualRent, 24_000);
  const missingPeriod = parseRentRollSchedule('Unit 202: Tenant, 1,000 sqft, rent $2,000');
  assert.equal(missingPeriod.units[0].monthlyRent, null);
  assert.equal(missingPeriod.totalAnnualRent, null);
});

test('LOI draft requires buyer-supplied deal terms and makes no title conclusion', () => {
  const listing = {
    id: 'B4A-1287806',
    address: '321 West Penn Avenue',
    city: 'Robesonia',
    state: 'PA',
    zip: '19551',
    county: 'Berks',
    openingBid: 75_000,
    source: 'bid4assets',
  };
  const incomplete = generateLetterOfIntent(listing);
  assert.match(incomplete, /NOT READY FOR SUBMISSION/);
  assert.match(incomplete, /PURCHASER: \[NOT SUPPLIED/);
  assert.match(incomplete, /PROPOSED PURCHASE PRICE: Unavailable/);
  assert.match(incomplete, /TITLE \/ LEGAL STATUS: NOT DETERMINED/);
  assert.doesNotMatch(incomplete, /Institutional Acquisition Partner LLC/);
  assert.doesNotMatch(incomplete, /\$100,000/);
  assert.doesNotMatch(incomplete, /free and clear/i);

  const supplied = generateLetterOfIntent(listing, {
    buyerEntity: 'Buyer-Supplied Entity LLC',
    recipient: 'Authorized Seller Representative',
    offerPrice: 85_000,
    depositPct: 0.1,
    inspectionDays: 12,
    closingDays: 28,
    closingCosts: {
      buyersPremium: 4_250,
      sheriffPoundage: 1_700,
      transferTax: 340,
      delinquentTaxes: 0,
      deedFees: 500,
    },
  });
  assert.match(supplied, /PROPOSED PURCHASE PRICE: \$85,000 USD/);
  assert.match(supplied, /EARNEST MONEY DEPOSIT: \$8,500 USD/);
  assert.match(supplied, /Total Acquisition Cash .*: \$91,790 USD/);
  assert.match(supplied, /Remaining Cash Due at Settlement: Unavailable/);
});

test('IC memo holds unknowns open instead of inventing favorable metrics or conclusions', () => {
  const incomplete = generateInvestmentCommitteeMemo({ address: 'Subject Property' });
  assert.match(incomplete, /STATUS: EVIDENCE REVIEW DRAFT/);
  assert.match(incomplete, /Deal Score\*\*: Unavailable/);
  assert.match(incomplete, /Redemption \/ Objection Period\*\*: Unknown/);
  assert.match(incomplete, /Senior Lien Signal\*\*: Unknown/);
  assert.match(incomplete, /Net Operating Income \(NOI\)\*\*: Unavailable/);
  assert.match(incomplete, /Max Allowable Offer \(MAO\)\*\*: Unavailable/);
  assert.match(incomplete, /NO BID RECOMMENDATION/);
  assert.doesNotMatch(incomplete, /85\/100|8\.50%|1\.45x|Proceed with/i);

  const supplied = generateInvestmentCommitteeMemo({
    address: '450 Commercial Way',
    city: 'Cleveland',
    state: 'OH',
    zip: '44114',
    propType: 'Commercial',
    source: 'county notice',
    openingBid: 250_000,
    estLow: 380_000,
    estHigh: 420_000,
    dealScore: 92,
    redemptionDays: 0,
    seniorLienRisk: 'low',
    occupancy: 'Reported occupied — unverified',
  }, {
    netOperatingIncome: 34_000,
    capitalizationRate: 13.6,
    estimatedDscr: 1.85,
    maxAllowableOffer: 360_000,
  });
  assert.match(supplied, /92\/99 \(triage indicator only/);
  assert.match(supplied, /0 days recorded in this dataset/);
  assert.match(supplied, /LOW \(unverified risk signal; not a title conclusion\)/);

  const patternFlag = generateInvestmentCommitteeMemo({
    address: '84 Raven Rock Rd',
    state: 'NC',
    seniorLienRisk: 'high',
    seniorLienWarning: 'Junior lien phrase detected in the notice text.',
    provenance: {
      derivedFields: {
        seniorLienRisk: { model: 'legal-text-pattern-v1', inputs: ['plaintiff', 'raw'], note: 'Pattern flag only; not a title opinion.' },
      },
    },
  });
  assert.match(patternFlag, /HIGH is a text-pattern flag, not a title opinion/);
  assert.match(patternFlag, /current title and lien-priority evidence/);
  assert.doesNotMatch(patternFlag, /record note:/);
  assert.doesNotMatch(patternFlag, /unverified risk signal/);

  const noPhrase = generateInvestmentCommitteeMemo({
    address: '84 Raven Rock Rd',
    seniorLienRisk: 'unknown',
    provenance: { derivedFields: { seniorLienRisk: { model: 'legal-text-pattern-v1', inputs: ['raw'] } } },
  });
  assert.match(noPhrase, /No junior-lien phrase was stored, not a title opinion/);
  assert.match(noPhrase, /current title and lien-priority evidence/);
  assert.match(supplied, /13\.6% \(modeled\)/);
  assert.match(supplied, /1\.85x \(modeled\)/);
  assert.match(supplied, /\$360,000 USD \(buyer-supplied model output/);
});

test('custom valuation assumption unlocks MAO calculation when publisher estimate is absent', () => {
  const unmodeled = computeTargetPriceScenario({
    estimatedValue: null,
    targetMarginPct: 30,
    rehabBudget: 25_000,
    currentPrice: 100_000,
    otherAcquisitionCosts: 5_000,
  });
  assert.equal(unmodeled, null, 'missing valuation must fail closed');

  const modeledFromAssumption = computeTargetPriceScenario({
    estimatedValue: 185_000,
    targetMarginPct: 30,
    rehabBudget: 25_000,
    currentPrice: 100_000,
    otherAcquisitionCosts: 5_000,
  });
  assert.ok(modeledFromAssumption !== null);
  assert.equal(modeledFromAssumption.maxPurchasePrice, 99_500);
  assert.equal(modeledFromAssumption.priceReductionNeeded, 500);
  assert.equal(modeledFromAssumption.targetProfit, 55_500);
});

test('UnderwriteScenario persists custom valuation assumption across sessions', async () => {
  const { readUnderwriteScenario, writeUnderwriteScenario } = await import('../src/lib/underwrite-scenario.ts');
  const mockStorage = {};
  globalThis.sessionStorage = {
    getItem: (key) => mockStorage[key] || null,
    setItem: (key, val) => { mockStorage[key] = String(val); },
  };

  writeUnderwriteScenario('TEST-LISTING-001', {
    registrationFunds: '5000',
    creditedDeposit: '5000',
    buyersPremium: '0',
    sheriffPoundage: '0',
    transferTax: '0',
    delinquentTaxes: '0',
    settlementCosts: '0',
    rehabBudget: 25000,
    targetMargin: 30,
    customValuation: '185000',
    customOpeningBid: '95000',
  });

  const restored = readUnderwriteScenario('TEST-LISTING-001');
  assert.ok(restored !== null);
  assert.equal(restored.customValuation, '185000');
  assert.equal(restored.customOpeningBid, '95000');
  assert.equal(restored.rehabBudget, 25000);
  delete globalThis.sessionStorage;
});

test('buyer-supplied target opening bid unlocks cash-to-close when publisher opening bid is absent', () => {
  const absentPublished = computeCashToClose({
    openingBid: null,
    purchasePrice: 95_000,
    registrationFunds: 5_000,
    creditedDeposit: 5_000,
    buyersPremium: 0,
    sheriffPoundage: 0,
    transferTax: 500,
    delinquentTaxes: 0,
    settlementCosts: 500,
  });
  assert.equal(absentPublished.totalAcquisitionCost, 96_000);
  assert.equal(absentPublished.cashDueAtSettlement, 91_000);
  assert.equal(absentPublished.basis.openingBid, null);
  assert.equal(absentPublished.basis.purchasePrice, 'assumption');
});

test('computeLienWaterfall calculates debt extinguishment, surplus distribution, and surviving priority liens', () => {
  // Scenario 1: Senior 1st mortgage foreclosing with sufficient proceeds
  const seniorForeclosure = computeLienWaterfall({
    winningBid: 250_000,
    foreclosingLienType: 'first_mortgage',
    foreclosingLienAmount: 180_000,
    delinquentTaxesAmount: 10_000,
    subordinateLiens: [
      { name: 'Second Mortgage', amount: 30_000, type: 'second_mortgage' },
      { name: 'HELOC', amount: 15_000, type: 'heloc' },
    ],
  });
  assert.equal(seniorForeclosure.totalSurvivingDebtOnProperty, 0);
  assert.equal(seniorForeclosure.totalEffectiveAcquisitionCost, 250_000);
  assert.equal(seniorForeclosure.surplusProceedsToBorrower, 15_000);
  assert.equal(seniorForeclosure.criticalAlert, null);
  assert.equal(seniorForeclosure.items[0].status, 'satisfied_from_proceeds');
  assert.equal(seniorForeclosure.items[1].status, 'satisfied_from_proceeds');
  assert.equal(seniorForeclosure.items[2].status, 'satisfied_from_proceeds');
  assert.equal(seniorForeclosure.items[3].status, 'satisfied_from_proceeds');

  // Scenario 2: CRITICAL FORECLOSURE TRAP - Junior 2nd mortgage foreclosing
  // Senior 1st mortgage ($200k) SURVIVES in full against the buyer!
  const juniorForeclosure = computeLienWaterfall({
    winningBid: 50_000,
    foreclosingLienType: 'second_mortgage',
    foreclosingLienAmount: 40_000,
    seniorMortgageAmount: 200_000,
    delinquentTaxesAmount: 5_000,
  });
  assert.equal(juniorForeclosure.totalSurvivingDebtOnProperty, 200_000);
  assert.equal(juniorForeclosure.totalEffectiveAcquisitionCost, 250_000);
  assert.ok(juniorForeclosure.criticalAlert !== null);
  assert.match(juniorForeclosure.criticalAlert, /CRITICAL WARNING: Junior SECOND MORTGAGE foreclosure/);
  assert.equal(juniorForeclosure.items.find(x => x.type === 'first_mortgage').status, 'survives_against_purchaser');
  assert.equal(juniorForeclosure.surplusProceedsToBorrower, 5_000);
});

test('unknown senior debt never becomes a zero-debt acquisition conclusion', () => {
  const scenario = { winningBid: 100000, foreclosingLienType: 'second_mortgage', foreclosingLienAmount: 100000, delinquentTaxesAmount: 0 };
  for (const seniorMortgageAmount of [undefined, null, NaN, -1, Infinity]) {
    const result = computeLienWaterfall({ ...scenario, seniorMortgageAmount });
    assert.equal(result.complete, false);
    assert.equal(result.totalSurvivingDebtOnProperty, null);
    assert.equal(result.totalEffectiveAcquisitionCost, null);
    assert.equal(result.surplusProceedsToBorrower, null);
    assert.match(result.criticalAlert, /senior mortgage balance is unknown/i);
    assert.doesNotMatch(result.summary, /Zero surviving|fully extinguishes/);
  }
  const zero = computeLienWaterfall({ ...scenario, seniorMortgageAmount: 0 });
  assert.equal(zero.complete, true);
  assert.equal(zero.totalSurvivingDebtOnProperty, 0);
  assert.equal(zero.totalEffectiveAcquisitionCost, 100000);
  const known = computeLienWaterfall({ ...scenario, seniorMortgageAmount: 200000 });
  assert.equal(known.totalEffectiveAcquisitionCost, 300000);
  assert.equal(computeLienWaterfall({ ...scenario, foreclosingLienType: 'unknown', seniorMortgageAmount: 0 }).complete, false);
  assert.equal(computeLienWaterfall({ ...scenario, seniorMortgageAmount: 0, delinquentTaxesAmount: null }).complete, false);
  const unknownForeclosing = computeLienWaterfall({...scenario,foreclosingLienType:'first_mortgage',foreclosingLienAmount:null,seniorMortgageAmount:0});
  assert.equal(unknownForeclosing.surplusProceedsToBorrower,null);
  assert.equal(unknownForeclosing.distributionComplete,false);
  const firstWithZeroSurviving = computeLienWaterfall({...scenario,foreclosingLienType:'first_mortgage',foreclosingLienAmount:80000,seniorMortgageAmount:0});
  assert.equal(firstWithZeroSurviving.surplusProceedsToBorrower,20000);
});

test('computeStatutoryFeePreset models state statutory poundage, transfer tax, and deposit terms as explicit presets', () => {
  const nj = computeStatutoryFeePreset({ purchasePrice: 120_000, state: 'NJ', source: 'civilview', depositText: '20% at gavel' });
  assert.ok(nj !== null);
  assert.equal(nj.sheriffPoundage, 2900);
  assert.equal(nj.registrationFunds, 24_000);
  assert.match(nj.citations.join(' '), /N\.J\.S\.A\. 22A:4-8/);

  const fl = computeStatutoryFeePreset({ purchasePrice: 100_000, state: 'FL', source: 'sheriff', depositText: '$5,000 wire' });
  assert.ok(fl !== null);
  assert.equal(fl.sheriffPoundage, Math.round(500 * 0.03 + 99_500 * 0.015));
  assert.equal(fl.transferTax, 700);
  assert.equal(fl.registrationFunds, 5000);

  const oh = computeStatutoryFeePreset({ purchasePrice: 100_000, state: 'OH', source: 'sheriff' });
  assert.ok(oh !== null);
  assert.equal(oh.sheriffPoundage, 1500);
  assert.equal(oh.transferTax, 400);

  const ca = computeStatutoryFeePreset({ purchasePrice: 500_000, state: 'CA', source: 'trustee' });
  assert.ok(ca !== null);
  assert.equal(ca.sheriffPoundage, 1500);
  assert.equal(ca.transferTax, 550);
  assert.match(ca.citations.join(' '), /Cal\. Civ\. Code § 2924h/);

  const ga = computeStatutoryFeePreset({ purchasePrice: 200_000, state: 'GA', source: 'sheriff' });
  assert.ok(ga !== null);
  assert.equal(ga.transferTax, 200);
  assert.match(ga.citations.join(' '), /O\.C\.G\.A\. § 48-6-1/);

  const il = computeStatutoryFeePreset({ purchasePrice: 150_000, state: 'IL', source: 'sheriff' });
  assert.ok(il !== null);
  assert.equal(il.transferTax, 225);
  assert.match(il.citations.join(' '), /735 ILCS 5\/15-1507/);

  const ny = computeStatutoryFeePreset({ purchasePrice: 400_000, state: 'NY', source: 'sheriff' });
  assert.ok(ny !== null);
  assert.equal(ny.transferTax, 1600);
  assert.match(ny.citations.join(' '), /RPAPL § 1354/);
});

test('computeStatutoryDeadlinesAndCarry models post-sale statutory windows and IRS 120-day lockup carry', async () => {
  const nc = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'NC', purchasePrice: 200_000, annualCostOfCapitalPct: 12 });
  assert.equal(nc.objectionDeadline, '2026-10-11');
  assert.match(nc.objectionLabel, /N\.C\.G\.S\. § 45-21\.27/);
  assert.equal(nc.effectiveLockupDays, 10);
  assert.ok(nc.estimatedCarryCost > 0);

  const irs = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'OH', hasIrsLien: true, purchasePrice: 150_000 });
  assert.equal(irs.irsRedemptionDays, 120);
  assert.equal(irs.irsRedemptionDeadline, '2027-01-29');
  assert.equal(irs.effectiveLockupDays, 120);

  const caCarry = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'CA', purchasePrice: 400_000 });
  assert.equal(caCarry.objectionOrConfirmationDays, 45);
  assert.match(caCarry.objectionLabel, /SB 1079/);
  assert.equal(caCarry.effectiveTaxRatePct, 1.25);
  assert.equal(caCarry.insuranceBaseRatePer1000, 2.79);
  assert.ok(caCarry.estimatedPropertyTaxCarry > 0);
  assert.ok(caCarry.estimatedInsuranceCarry > 0);
  assert.ok(caCarry.totalHoldingCostCarry >= caCarry.estimatedCarryCost);
  assert.ok(caCarry.monthlyHoldingCost > 0);

  const ilCarry = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'IL', purchasePrice: 200_000 });
  assert.equal(ilCarry.objectionOrConfirmationDays, 30);
  assert.match(ilCarry.objectionLabel, /735 ILCS 5\/15-1508/);

  const titleEngine = await import('../server/intelligence/title-risk-engine.js');
  const priority = titleEngine.extractInstrumentPrioritySignals('Foreclosing Mortgage Recorded 04/12/2019 in Book 4812 Page 309, Instrument # 20190048192. Sale is subject to prior senior mortgage.');
  assert.equal(priority.instrumentNumber, '20190048192');
  assert.deepEqual(priority.bookPage, { book: '4812', page: '309' });
  assert.equal(priority.recordedDate, '04/12/2019');
  assert.equal(priority.explicitlySubjectToSeniorMortgage, true);
  delete globalThis.sessionStorage;
});


test('computeStatutoryDeadlinesAndCarry sizes property tax carry against assessed/market value when available and matches server fee schedule', async () => {
  const lowBidTaxCarry = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-10-01',
    state: 'NJ',
    purchasePrice: 10_000,
    marketValue: 300_000,
    taxAssessedValue: 280_000,
    hasIrsLien: true,
  });
  const bidOnlyTaxCarry = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-10-01',
    state: 'NJ',
    purchasePrice: 10_000,
    hasIrsLien: true,
  });
  assert.ok(lowBidTaxCarry.estimatedPropertyTaxCarry > bidOnlyTaxCarry.estimatedPropertyTaxCarry * 10);

  const { calculateCompleteCashToClose } = await import('../server/intelligence/cash-to-close.js');
  for (const state of ['NJ', 'OH', 'FL', 'PA']) {
    const ui = computeStatutoryFeePreset({ purchasePrice: 200_000, state });
    const srv = calculateCompleteCashToClose({ winningBid: 200_000, state });
    assert.equal(srv.sheriffPoundage, ui.sheriffPoundage, `${state} sheriffPoundage parity`);
    assert.equal(srv.transferTax, ui.transferTax, `${state} transferTax parity`);
  }
});

test('computeConstitutionalSurplus enforces Tyler v. Hennepin and Pung doctrine', () => {
  const incomplete = computeConstitutionalSurplus({ openingBid: 150_000 });
  assert.equal(incomplete.status, 'indeterminate_inputs');
  assert.equal(incomplete.estimatedSurplus, null);

  const underwater = computeConstitutionalSurplus({ openingBid: 80_000, judgmentDebt: 95_000 });
  assert.equal(underwater.status, 'no_surplus_underwater');
  assert.equal(underwater.estimatedSurplus, 0);
  assert.equal(underwater.effectiveSurplusRatio, 0);

  const surplus = computeConstitutionalSurplus({ openingBid: 150_000, judgmentDebt: 100_000 });
  assert.equal(surplus.status, 'surplus_likely');
  assert.equal(surplus.estimatedSurplus, 45_000);
  assert.equal(surplus.effectiveSurplusRatio, 0.3);
  assert.equal(surplus.doctrine, 'Tyler_v_Hennepin_2023_Pung_v_Isabella_2026');
  assert.match(surplus.statutoryDisclaimer, /Tyler v\. Hennepin County/);
});

test('computeReassessmentShock models state-specific property tax reset upon transfer', () => {
  const unresolved = computeReassessmentShock({ state: 'CA' });
  assert.equal(unresolved.reassessedAnnualTax, null);

  const ca = computeReassessmentShock({ purchasePrice: 1_000_000, state: 'CA', priorAnnualTax: 4_000 });
  assert.equal(ca.rule.ruleName, 'CA_PROP_13');
  assert.equal(ca.reassessedAnnualTax, 12_500);
  assert.equal(ca.annualTaxShock, 8_500);
  assert.equal(ca.monthlyTaxShock, 708);
  assert.equal(ca.supplementalBillEstimate, 4_250);
  assert.match(ca.explanation, /CA_PROP_13/);

  const tx = computeReassessmentShock({ purchasePrice: 500_000, state: 'TX', priorAnnualTax: 5_000 });
  assert.equal(tx.rule.ruleName, 'TX_MARKET_RESET');
  assert.equal(tx.reassessedAnnualTax, 8_500);
  assert.equal(tx.annualTaxShock, 3_500);
  assert.match(tx.rule.statutoryReference, /Tax Code §23\.231/);

  const fl = computeReassessmentShock({ purchasePrice: 400_000, state: 'FL', priorAnnualTax: 2_500 });
  assert.equal(fl.rule.ruleName, 'FL_PURCHASE_RESET');
  assert.equal(fl.reassessedAnnualTax, 3_560);
  assert.equal(fl.annualTaxShock, 1_060);
  assert.match(fl.rule.statutoryReference, /§193\.1554 non-homestead cap/);
});

test('computeDscrCoverage evaluates debt service coverage with reassessed tax components', () => {
  const incomplete = computeDscrCoverage({ monthlyGrossRent: 3000, monthlyPrincipalInterest: 1500 });
  assert.equal(incomplete.status, 'insufficient_inputs');
  assert.equal(incomplete.dscrRatio, null);

  const qualified = computeDscrCoverage({
    monthlyGrossRent: 3000,
    monthlyPrincipalInterest: 1400,
    monthlyReassessedTax: 400,
    monthlyInsurance: 200,
    minDscrTarget: 1.20,
  });
  assert.equal(qualified.monthlyPitia, 2000);
  assert.equal(qualified.dscrRatio, 1.5);
  assert.equal(qualified.meetsMinDscr, true);
  assert.equal(qualified.excessCashFlowMonthly, 1000);
  assert.equal(qualified.status, 'qualified');

  const stressed = computeDscrCoverage({
    monthlyGrossRent: 2200,
    monthlyPrincipalInterest: 1400,
    monthlyReassessedTax: 400,
    monthlyInsurance: 200,
    minDscrTarget: 1.20,
  });
  assert.equal(stressed.dscrRatio, 1.1);
  assert.equal(stressed.meetsMinDscr, false);
  assert.equal(stressed.status, 'stressed');

  const deficient = computeDscrCoverage({
    monthlyGrossRent: 1800,
    monthlyPrincipalInterest: 1400,
    monthlyReassessedTax: 400,
    monthlyInsurance: 200,
  });
  assert.equal(deficient.dscrRatio, 0.9);
  assert.equal(deficient.meetsMinDscr, false);
  assert.equal(deficient.status, 'deficient');
});

test('classifyInvestmentStrategies categorizes exit strategies based on conservative equity spread', () => {
  const unmodeled = classifyInvestmentStrategies({ purchasePrice: 150_000 });
  assert.deepEqual(unmodeled.strategies, []);

  const fullStrategy = classifyInvestmentStrategies({
    purchasePrice: 150_000,
    estimatedValueLow: 250_000,
    hasSaleDate: true,
    dscrRatio: 1.35,
  });
  assert.equal(fullStrategy.equitySpreadDollars, 100_000);
  assert.equal(fullStrategy.equitySpreadPct, 0.4);
  assert.ok(fullStrategy.strategies.includes('owner_occupy'));
  assert.ok(fullStrategy.strategies.includes('brrrr'));
  assert.ok(fullStrategy.strategies.includes('rental'));
  assert.ok(fullStrategy.strategies.includes('wholesale'));
  assert.ok(fullStrategy.strategies.includes('flip'));
});

test('computeMaxAllowableOffer unlocks MAO without an opening bid and fails closed on invalid inputs', () => {
  assert.equal(computeMaxAllowableOffer({
    estimatedValue: 200_000,
    targetMarginPct: 25,
    rehabBudget: 30_000,
  }), 120_000);

  assert.equal(computeMaxAllowableOffer({
    estimatedValue: 200_000,
    targetMarginPct: 25,
    rehabBudget: 30_000,
    otherAcquisitionCosts: null,
  }), 120_000);

  assert.equal(computeMaxAllowableOffer({
    estimatedValue: 200_000,
    targetMarginPct: 25,
    rehabBudget: 30_000,
    otherAcquisitionCosts: 10_000,
  }), 110_000);

  assert.equal(computeMaxAllowableOffer({
    estimatedValue: 100_000,
    targetMarginPct: 30,
    rehabBudget: 80_000,
    otherAcquisitionCosts: 5_000,
  }), 0);

  assert.equal(computeMaxAllowableOffer({ estimatedValue: null, targetMarginPct: 30, rehabBudget: 25_000 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: 0, targetMarginPct: 30, rehabBudget: 25_000 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: -50_000, targetMarginPct: 30, rehabBudget: 25_000 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: 200_000, targetMarginPct: 100, rehabBudget: 25_000 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: 200_000, targetMarginPct: -5, rehabBudget: 25_000 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: 200_000, targetMarginPct: 25, rehabBudget: -1 }), null);
  assert.equal(computeMaxAllowableOffer({ estimatedValue: 200_000, targetMarginPct: 25, rehabBudget: 25_000, otherAcquisitionCosts: -100 }), null);
});

test('computeSafmrRentFloor computes deterministic 1.20x DSCR supportable price and rejects invalid inputs', () => {
  const r = 0.0725 / 12;
  const factor = Math.pow(1 + r, 360);
  const expectedLoan = (1500 * 0.65 / 1.20) * ((factor - 1) / (r * factor));
  const expectedPrice = Math.floor(expectedLoan / 0.75);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500 }), expectedPrice);
  assert.ok(expectedPrice > 150_000 && expectedPrice < 170_000);

  assert.equal(
    computeSafmrRentFloor({ monthlyRent: 1200, targetDscr: 1.20, annualInterestRatePct: 0, ltvPct: 75, expenseRatio: 0.35, loanTermYears: 30 }),
    Math.floor(((1200 * 0.65 / 1.20) * 360) / 0.75),
  );

  assert.equal(computeSafmrRentFloor({ monthlyRent: 0 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: -1500 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: null }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, targetDscr: 0 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, ltvPct: 0 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, ltvPct: 105 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, expenseRatio: 1 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, expenseRatio: -0.1 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, annualInterestRatePct: -1 }), null);
  assert.equal(computeSafmrRentFloor({ monthlyRent: 1500, loanTermYears: 0 }), null);
});

test('federal/agency REO suppresses phantom state mortgagor redemption unless IRS lien or tax sale applies', () => {
  for (const source of ['hud', 'gsa', 'usda', 'fannie', 'freddie', 'fdic', 'va']) {
    assert.equal(
      publishedRedemptionDays({ source, redemptionDays: 365 }),
      null,
      `${source} must suppress phantom state redemptionDays`,
    );
    const carry = computeStatutoryDeadlinesAndCarry({
      saleDate: '2026-11-01',
      state: 'AL',
      source,
      redemptionDays: 365,
      purchasePrice: 120_000,
    });
    assert.equal(carry.stateRedemptionDays, 0, `${source} in AL must not surface phantom stateRedemptionDays`);
    assert.equal(carry.irsRedemptionDays, 0);
  }

  assert.equal(
    publishedRedemptionDays({
      source: 'hud',
      redemptionDays: 120,
      seniorLienWarning: 'Subject to 26 U.S.C. § 7425 federal tax lien.',
    }),
    120,
  );
  const hudWithIrsText = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-11-01',
    state: 'OH',
    source: 'hud',
    seniorLienWarning: 'Internal Revenue Service federal tax lien recorded',
    purchasePrice: 120_000,
  });
  assert.equal(hudWithIrsText.irsRedemptionDays, 120);
  assert.equal(hudWithIrsText.effectiveLockupDays, 120);

  const alSheriff = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-11-01',
    state: 'AL',
    source: 'sheriff',
    isHomestead: false,
    purchasePrice: 120_000,
  });
  assert.equal(alSheriff.stateRedemptionDays, 365);
  assert.equal(publishedRedemptionDays({ source: 'sheriff', redemptionDays: 180 }), 180);
});

test('BiddingSimulator shares AssessorReading cache, unlocks MAO without opening bid, and exposes 1-click scenario buttons', async () => {
  const fsNode = await import('node:fs');
  const pathNode = await import('node:path');
  const root = pathNode.resolve(import.meta.dirname, '..');
  const assessorSrc = fsNode.readFileSync(pathNode.join(root, 'src/components/listings/assessor-reading.tsx'), 'utf8');
  const simSrc = fsNode.readFileSync(pathNode.join(root, 'src/components/terminal/bidding-simulator.tsx'), 'utf8');

  assert.match(assessorSrc, /export function fetchAssessorReadingCached/);
  assert.match(assessorSrc, /assessorReadingCache/);
  assert.match(simSrc, /fetchAssessorReadingCached\(listing\.id\)/);
  assert.doesNotMatch(simSrc, /fetch\(`\/api\/listings\/\$\{encodeURIComponent\(listing\.id\)\}\/assessor`/);
  assert.match(simSrc, /computeMaxAllowableOffer/);
  assert.match(simSrc, /computeSafmrRentFloor/);
  assert.match(simSrc, /Walk-Away Max Bid \(MAO\)/);
  assert.match(simSrc, /Use Court Judgment \([\s\S]*?\) as Upset Estimate/);
  assert.match(simSrc, /Use 1\.20× DSCR Rent-Floor \(/);
});

test('Regression: tax-deed waterfall flags an unreconciled foreclosing balance instead of declaring complete', () => {
  const flagged = computeLienWaterfall({
    winningBid: 100000,
    foreclosingLienType: 'tax_deed',
    foreclosingLienAmount: 50000,
    delinquentTaxesAmount: 10000,
    seniorMortgageAmount: 0,
    state: 'FL',
  });
  // $50k foreclosing balance != $10k delinquent-tax figure -> cannot reconcile -> incomplete.
  assert.equal(flagged.complete, false);
  assert.equal(flagged.distributionComplete, false);
  assert.equal(flagged.surplusProceedsToBorrower, null);
  assert.ok(flagged.unknownReasons.some((r) => /foreclosing tax-deed balance/i.test(r)));

  // Matching figures represent the same debt -> no spurious incompleteness reason.
  const reconciled = computeLienWaterfall({
    winningBid: 100000,
    foreclosingLienType: 'tax_deed',
    foreclosingLienAmount: 10000,
    delinquentTaxesAmount: 10000,
    seniorMortgageAmount: 0,
    state: 'FL',
  });
  assert.equal(reconciled.unknownReasons.some((r) => /foreclosing tax-deed balance/i.test(r)), false);
});

test('Regression: unsupported states are flagged generic-baseline, modeled states are not', () => {
  const generic = computeRedemptionYield({ purchasePrice: 100000, state: 'ZZ' });
  assert.equal(generic.isGenericBaseline, true);
  const modeled = computeRedemptionYield({ purchasePrice: 100000, state: 'AL' });
  assert.equal(modeled.isGenericBaseline, false);
});

test('Regression: NC statutory minimum deposit floor ($750) applies only to small purchase prices', () => {
  const small = computeStatutoryFeePreset({ purchasePrice: 10000, state: 'NC' });
  assert.equal(small.registrationFunds, 750); // 5% of 10k = 500 -> floored to 750
  assert.equal(small.creditedDeposit, 750);
  const large = computeStatutoryFeePreset({ purchasePrice: 200000, state: 'NC' });
  assert.equal(large.registrationFunds, 10000); // 5% of 200k, floor not triggered
});

test('Regression: unmodeled redemption windows are flagged, never presented as confirmed-zero', () => {
  // MI non-tax foreclosure now models the 180-day statutory baseline (MCL § 600.3240).
  const mi = computeStatutoryDeadlinesAndCarry({ state: 'MI', purchasePrice: 100000 });
  assert.equal(mi.stateRedemptionDays, 180);
  assert.equal(mi.effectiveLockupDays, 180);
  assert.equal(mi.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(mi.redemptionWindowUnmodeled, false);
  assert.ok(mi.estimatedCarryCost !== null && mi.estimatedCarryCost > 0);
  // KY and unknown state 'ZZ' remain unmodeled and are flagged, never confirmed-zero.
  const ky = computeStatutoryDeadlinesAndCarry({ state: 'KY', purchasePrice: 100000 });
  assert.equal(ky.stateRedemptionDays, 0);
  assert.equal(ky.stateRedemptionBasis, 'unmodeled');
  assert.equal(ky.redemptionWindowUnmodeled, true);
  assert.match(ky.stateRedemptionLabel, /KRS § 426\.530/);
  const zz = computeStatutoryDeadlinesAndCarry({ state: 'ZZ', purchasePrice: 100000 });
  assert.equal(zz.redemptionWindowUnmodeled, true);
  assert.equal(zz.stateRedemptionBasis, 'unmodeled');
  // TX is explicitly modeled.
  const tx = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'TX', distressType: 'tax_sale', purchasePrice: 100000 });
  assert.equal(tx.redemptionWindowUnmodeled, false);
  // A published redemptionDays is modeled regardless of state.
  const published = computeStatutoryDeadlinesAndCarry({ state: 'MI', redemptionDays: 180, purchasePrice: 100000 });
  assert.equal(published.redemptionWindowUnmodeled, false);
});


test('AZ, CO, and OH 100% market figures are not inflated by fractional ratios in computeStatutoryDeadlinesAndCarry', () => {
  const az = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'AZ', purchasePrice: 200000, taxAssessedValue: 200000, redemptionDays: 365 });
  const explicit = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'AZ', purchasePrice: 200000, marketValue: 200000, redemptionDays: 365 });
  assert.equal(az.estimatedPropertyTaxCarry, explicit.estimatedPropertyTaxCarry);

  const co = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'CO', purchasePrice: 300000, taxAssessedValue: 300000, redemptionDays: 365 });
  const coExplicit = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'CO', purchasePrice: 300000, marketValue: 300000, redemptionDays: 365 });
  assert.equal(co.estimatedPropertyTaxCarry, coExplicit.estimatedPropertyTaxCarry);

  const ohFractional = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'OH', purchasePrice: 100000, taxAssessedValue: 35000, assessmentRatio: 0.35, redemptionDays: 365 });
  const ohMarket = computeStatutoryDeadlinesAndCarry({ saleDate: '2026-10-01', state: 'OH', purchasePrice: 100000, marketValue: 100000, redemptionDays: 365 });
  assert.equal(ohFractional.estimatedPropertyTaxCarry, ohMarket.estimatedPropertyTaxCarry);
});

test('lookupEnrolledCadastralParcel keeps unnumbered situs addresses at candidate instead of matched', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { lookupEnrolledCadastralParcel } = require('../server/public-records/index');
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    features: [{
      attributes: {
        PARCELID: 'P-999',
        SITUS: 'VACANT LAND',
        ASSESSED: 45000,
      },
      geometry: { rings: [[[ -81.7, 41.4 ], [ -81.69, 41.4 ], [ -81.69, 41.41 ], [ -81.7, 41.41 ], [ -81.7, 41.4 ]]] },
    }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    const res = await lookupEnrolledCadastralParcel({
      state: 'OH',
      county: 'Cuyahoga',
      address: 'LOT 4 OAK RD',
      lat: 41.405,
      lng: -81.695,
    });
    assert.equal(res.status, 'candidate');
    assert.equal(res.matchBasis, 'cadastral_point_in_polygon');
  } finally {
    globalThis.fetch = prevFetch;
  }
});
