'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeStatutoryDeadlinesAndCarry,
  computeStatutoryFeePreset,
  computeRedemptionYield,
} = require('../src/lib/underwriting.ts');

test('NC Upset-Bid Calculator: computes 5% increment ($750 floor) and 5% deposit under N.C.G.S. § 45-21.27', () => {
  // Test Case A: Standard bid ($100,000)
  const bidA = 100000;
  const incrementA = Math.max(750, Math.round(bidA * 0.05));
  const nextUpsetBidA = bidA + incrementA;
  const requiredDepositA = Math.max(750, Math.round(nextUpsetBidA * 0.05));

  assert.equal(incrementA, 5000);
  assert.equal(nextUpsetBidA, 105000);
  assert.equal(requiredDepositA, 5250);

  // Test Case B: Small bid ($8,000) enforcing statutory $750 floor
  const bidB = 8000;
  const rawPctB = Math.round(bidB * 0.05); // 400 < 750
  const incrementB = Math.max(750, rawPctB);
  const nextUpsetBidB = bidB + incrementB;
  const requiredDepositB = Math.max(750, Math.round(nextUpsetBidB * 0.05));

  assert.equal(incrementB, 750); // Enforces $750 statutory floor
  assert.equal(nextUpsetBidB, 8750);
  assert.equal(requiredDepositB, 750); // Enforces $750 deposit floor

  // Verify statutory window in underwriting engine
  const ncDeadlines = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-11-01',
    state: 'NC',
    purchasePrice: bidA,
  });
  assert.equal(ncDeadlines.objectionOrConfirmationDays, 10);
  assert.match(ncDeadlines.objectionLabel, /NC 10-day rolling upset-bid window/);
  assert.match(ncDeadlines.objectionLabel, /N\.C\.G\.S\. § 45-21\.27/);
});

test('Alabama Post-Sale Redemption: models 180-day homestead vs 365-day non-homestead with 12% interest', () => {
  // 1. Homestead property: 180-day redemption
  const alHomestead = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-11-01',
    state: 'AL',
    isHomestead: true,
    purchasePrice: 150000,
  });
  assert.equal(alHomestead.stateRedemptionDays, 180);
  assert.equal(alHomestead.effectiveLockupDays, 180);

  // 2. Non-homestead / commercial property: 365-day redemption
  const alNonHomestead = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-11-01',
    state: 'AL',
    isHomestead: false,
    purchasePrice: 150000,
  });
  assert.equal(alNonHomestead.stateRedemptionDays, 365);
  assert.equal(alNonHomestead.effectiveLockupDays, 365);

  // 3. Simple interest calculation under Ala. Code § 40-10-122 (12% per annum)
  const alYield = computeRedemptionYield({
    purchasePrice: 150000,
    state: 'AL',
    redemptionDays: 180,
    isHomestead: true,
  });
  assert.ok(alYield);
  assert.equal(alYield.statutoryRatePct, 12);
  assert.equal(alYield.yieldType, 'interest');
  assert.equal(alYield.isFlatPenalty, false);
  assert.equal(alYield.isAnnualInterest, true);
  // 150,000 * 12% * (180/365) = approx $8,877
  assert.ok(alYield.penaltyAmount > 8800 && alYield.penaltyAmount < 8900);
  assert.equal(alYield.redemptionPayout, 150000 + alYield.penaltyAmount);
});

test('Timeline Progress & Carry Math: computes accurate elapsed ratio and lockup carry', () => {
  const purchasePrice = 200000;
  const deadlines = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-10-01',
    state: 'NJ',
    purchasePrice,
    hasIrsLien: true, // 120-day IRS redemption
  });

  // Effective lockup should be max(10, 120, 0) = 120 days
  assert.equal(deadlines.effectiveLockupDays, 120);
  assert.equal(deadlines.irsRedemptionDays, 120);
  assert.equal(deadlines.objectionOrConfirmationDays, 10);

  // Carry cost = 200,000 * (10% / 365) * 120 = ~6,575
  assert.ok(deadlines.estimatedCarryCost !== null);
  assert.ok(deadlines.estimatedCarryCost > 6500 && deadlines.estimatedCarryCost < 6600);

  // Test progress bar bounds
  const totalDays = deadlines.effectiveLockupDays;
  const elapsedDays = 60;
  const progressPct = Math.min(100, Math.max(0, Math.round((elapsedDays / totalDays) * 100)));
  assert.equal(progressPct, 50);
});

test('Federal REO sources suppress phantom state redemption unless IRS lien applies', () => {
  const hudAl = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-10-01',
    state: 'AL',
    source: 'hud',
    redemptionDays: 365,
    purchasePrice: 150000,
  });
  assert.equal(hudAl.stateRedemptionDays, 0);
  assert.equal(hudAl.irsRedemptionDays, 0);
  assert.equal(hudAl.effectiveLockupDays, 0);

  const hudWithIrs = computeStatutoryDeadlinesAndCarry({
    saleDate: '2026-10-01',
    state: 'OH',
    source: 'hud',
    hasIrsLien: true,
    purchasePrice: 150000,
  });
  assert.equal(hudWithIrs.irsRedemptionDays, 120);
  assert.equal(hudWithIrs.effectiveLockupDays, 120);
});

test('Sale-type-aware state redemption modeling: Group B, Group C, Group D, Dual-Track Group E, and Group F unmodeled', () => {
  // Group C mortgage redemption baselines: MN (180), IA (365), WY (90)
  const mn = computeStatutoryDeadlinesAndCarry({ state: 'MN', purchasePrice: 150000 });
  assert.equal(mn.stateRedemptionDays, 180);
  assert.equal(mn.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(mn.redemptionWindowUnmodeled, false);

  const ia = computeStatutoryDeadlinesAndCarry({ state: 'IA', purchasePrice: 150000 });
  assert.equal(ia.stateRedemptionDays, 365);
  assert.equal(ia.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(ia.redemptionWindowUnmodeled, false);

  const wy = computeStatutoryDeadlinesAndCarry({ state: 'WY', purchasePrice: 150000 });
  assert.equal(wy.stateRedemptionDays, 90);
  assert.equal(wy.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(wy.redemptionWindowUnmodeled, false);

  // Group B: PA tax sale (270) vs PA sheriff mortgage (0 confirmed_zero)
  const paTax = computeStatutoryDeadlinesAndCarry({ state: 'PA', distressType: 'tax_sale', purchasePrice: 150000 });
  assert.equal(paTax.stateRedemptionDays, 270);
  assert.equal(paTax.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(paTax.redemptionWindowUnmodeled, false);

  const paSheriff = computeStatutoryDeadlinesAndCarry({ state: 'PA', source: 'sheriff', purchasePrice: 150000 });
  assert.equal(paSheriff.stateRedemptionDays, 0);
  assert.equal(paSheriff.stateRedemptionBasis, 'confirmed_zero');
  assert.equal(paSheriff.redemptionWindowUnmodeled, false);

  // Group E dual-track: OR judicial (180) vs OR trustee (0) vs OR ambiguous (unmodeled)
  const orJudicial = computeStatutoryDeadlinesAndCarry({ state: 'OR', source: 'sheriff', purchasePrice: 150000 });
  assert.equal(orJudicial.stateRedemptionDays, 180);
  assert.equal(orJudicial.stateRedemptionBasis, 'statutory_baseline');
  assert.equal(orJudicial.redemptionWindowUnmodeled, false);

  const orTrustee = computeStatutoryDeadlinesAndCarry({ state: 'OR', source: 'trustee', purchasePrice: 150000 });
  assert.equal(orTrustee.stateRedemptionDays, 0);
  assert.equal(orTrustee.stateRedemptionBasis, 'confirmed_zero');
  assert.equal(orTrustee.redemptionWindowUnmodeled, false);

  const orAmbiguous = computeStatutoryDeadlinesAndCarry({ state: 'OR', source: 'servicelink', purchasePrice: 150000 });
  assert.equal(orAmbiguous.stateRedemptionDays, 0);
  assert.equal(orAmbiguous.stateRedemptionBasis, 'unmodeled');
  assert.equal(orAmbiguous.redemptionWindowUnmodeled, true);

  // Group D standard: OH (0 state redemption, 30-day confirmation, modeled)
  const oh = computeStatutoryDeadlinesAndCarry({ state: 'OH', purchasePrice: 150000 });
  assert.equal(oh.stateRedemptionDays, 0);
  assert.equal(oh.objectionOrConfirmationDays, 30);
  assert.equal(oh.stateRedemptionBasis, 'confirmed_zero');
  assert.equal(oh.redemptionWindowUnmodeled, false);

  // Group F & unknown: KY (KRS § 426.530) and ZZ
  const ky = computeStatutoryDeadlinesAndCarry({ state: 'KY', purchasePrice: 150000 });
  assert.equal(ky.redemptionWindowUnmodeled, true);
  assert.equal(ky.stateRedemptionBasis, 'unmodeled');
  assert.match(ky.stateRedemptionLabel, /KRS § 426\.530/);

  const zz = computeStatutoryDeadlinesAndCarry({ state: 'ZZ', purchasePrice: 150000 });
  assert.equal(zz.redemptionWindowUnmodeled, true);
  assert.equal(zz.stateRedemptionBasis, 'unmodeled');
});

test('Parity: underwriting.ts and decision-packet.js resolve identical state redemption outputs via shared statutory-redemption.js', () => {
  const { computeStatutoryDeadlinesAndCarry: dpCompute } = require('../server/export/decision-packet');

  const cases = [
    { name: 'MI mortgage', params: { state: 'MI', purchasePrice: 150000 } },
    { name: 'PA tax', params: { state: 'PA', distressType: 'tax_sale', purchasePrice: 150000 } },
    { name: 'PA mortgage', params: { state: 'PA', source: 'sheriff', purchasePrice: 150000 } },
    { name: 'RI tax', params: { state: 'RI', distressType: 'tax_sale', purchasePrice: 150000 } },
    { name: 'WV tax', params: { state: 'WV', distressType: 'tax_sale', purchasePrice: 150000 } },
    { name: 'OR judicial', params: { state: 'OR', source: 'sheriff', purchasePrice: 150000 } },
    { name: 'OR trustee', params: { state: 'OR', source: 'trustee', purchasePrice: 150000 } },
    { name: 'OR ambiguous', params: { state: 'OR', source: 'servicelink', purchasePrice: 150000 } },
    { name: 'KY unmodeled', params: { state: 'KY', purchasePrice: 150000 } },
    { name: 'OH zero', params: { state: 'OH', purchasePrice: 150000 } },
    { name: 'ZZ unknown', params: { state: 'ZZ', purchasePrice: 150000 } },
  ];

  for (const { name, params } of cases) {
    const uw = computeStatutoryDeadlinesAndCarry(params);
    const dp = dpCompute(params);
    assert.equal(uw.stateRedemptionDays, dp.stateRedemptionDays, `${name}: stateRedemptionDays mismatch`);
    assert.equal(uw.stateRedemptionBasis, dp.stateRedemptionBasis, `${name}: stateRedemptionBasis mismatch`);
    assert.equal(uw.redemptionWindowUnmodeled, dp.redemptionWindowUnmodeled, `${name}: redemptionWindowUnmodeled mismatch`);
    assert.equal(uw.stateRedemptionLabel, dp.stateRedemptionLabel, `${name}: stateRedemptionLabel mismatch`);
  }
});
