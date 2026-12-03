// Client-safe underwriting helpers (pure functions, no CJS imports).
//
// These helpers deliberately distinguish source evidence from buyer-supplied
// scenarios. A missing fact is never converted into an actionable deal term or
// a favorable legal conclusion.

import statutoryFees from "../../server/intelligence/statutory-fees.js";

function sourceDisplayText(value: string): string {
  return value.replace(/servicelink(?:\s+auction)?/gi, "Public Auction Network");
}

export interface CashToClose {
  openingBid: number | null;
  purchasePrice: number | null;
  registrationFunds: number | null;
  creditedDeposit: number | null;
  buyersPremium: number | null;
  sheriffPoundage: number | null;
  transferTax: number | null;
  delinquentTaxes: number | null;
  settlementCosts: number | null;
  /** Compatibility alias; it never introduces a default recording fee. */
  deedFees: number | null;
  totalAcquisitionCost: number | null;
  totalCashToClose: number | null;
  total: number | null;
  cashDueAtSettlement: number | null;
  modelStatus: "complete_scenario" | "insufficient_inputs";
  acquisitionCostStatus: "complete" | "unresolved";
  fundingTimingStatus: "complete" | "unresolved";
  model: "explicit-cash-requirements-v2";
  verified: boolean;
  isModeled: boolean;
  basis: Record<CashAmountField, CashInputBasis | null>;
  assumptions: string[];
  missingInputs: string[];
  missingAcquisitionInputs: string[];
}

export type CashInputBasis = "published" | "assumption";
export type CashAmountField =
  | "openingBid"
  | "purchasePrice"
  | "registrationFunds"
  | "creditedDeposit"
  | "buyersPremium"
  | "sheriffPoundage"
  | "transferTax"
  | "delinquentTaxes"
  | "settlementCosts";

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(/[$,%x,]/gi, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegativeNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function positiveNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function formatMoney(value: number | null): string {
  return value === null
    ? "Unavailable — supporting evidence or an explicit buyer assumption is required"
    : `$${Math.round(value).toLocaleString()} USD`;
}

function cleanLabel(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export interface CashToCloseInput {
  openingBid?: number | string | null;
  purchasePrice?: number | string | null;
  registrationFunds?: number | string | null;
  creditedDeposit?: number | string | null;
  buyersPremium?: number | string | null;
  sheriffPoundage?: number | string | null;
  transferTax?: number | string | null;
  delinquentTaxes?: number | string | null;
  settlementCosts?: number | string | null;
  /** Deprecated compatibility input, interpreted as explicit settlement costs. */
  deedFees?: number | string | null;
  basis?: Partial<Record<CashAmountField, CashInputBasis>>;
  // Retained only so older callers compile. These fields never select fees.
  state?: string;
  source?: string;
}

const acquisitionCostFields = [
  "buyersPremium",
  "sheriffPoundage",
  "transferTax",
  "delinquentTaxes",
  "settlementCosts",
] as const;

export function computeCashToClose(params: CashToCloseInput = {}): CashToClose {
  const openingBid = positiveNumber(params.openingBid);
  const suppliedPurchasePrice = positiveNumber(params.purchasePrice);
  const purchasePrice = suppliedPurchasePrice ?? openingBid;
  const registrationFunds = nonNegativeNumber(params.registrationFunds);
  const creditedDeposit = nonNegativeNumber(params.creditedDeposit);
  const buyersPremium = nonNegativeNumber(params.buyersPremium);
  const sheriffPoundage = nonNegativeNumber(params.sheriffPoundage);
  const transferTax = nonNegativeNumber(params.transferTax);
  const delinquentTaxes = nonNegativeNumber(params.delinquentTaxes);
  const settlementCosts = nonNegativeNumber(params.settlementCosts ?? params.deedFees);
  const values = { buyersPremium, sheriffPoundage, transferTax, delinquentTaxes, settlementCosts };
  const missingAcquisitionInputs = [
    purchasePrice === null ? "purchasePrice" : null,
    ...acquisitionCostFields.filter((field) => values[field] === null),
  ].filter((field): field is string => field !== null);
  const missingInputs = [
    ...missingAcquisitionInputs,
    creditedDeposit === null ? "creditedDeposit" : null,
    registrationFunds === null ? "registrationFunds" : null,
  ].filter((field): field is string => field !== null);
  const hasCompleteAcquisitionCost = missingAcquisitionInputs.length === 0;
  const totalAcquisitionCost = hasCompleteAcquisitionCost
    ? purchasePrice! + buyersPremium! + sheriffPoundage! + transferTax! + delinquentTaxes! + settlementCosts!
    : null;
  const cashDueAtSettlement = totalAcquisitionCost !== null && creditedDeposit !== null
    ? Math.max(0, totalAcquisitionCost - creditedDeposit)
    : null;
  const basis: Record<CashAmountField, CashInputBasis | null> = {
    openingBid: openingBid === null ? null : (params.basis?.openingBid ?? "published"),
    purchasePrice: purchasePrice === null ? null : (params.basis?.purchasePrice ?? "assumption"),
    registrationFunds: registrationFunds === null ? null : (params.basis?.registrationFunds ?? "assumption"),
    creditedDeposit: creditedDeposit === null ? null : (params.basis?.creditedDeposit ?? "assumption"),
    buyersPremium: buyersPremium === null ? null : (params.basis?.buyersPremium ?? "assumption"),
    sheriffPoundage: sheriffPoundage === null ? null : (params.basis?.sheriffPoundage ?? "assumption"),
    transferTax: transferTax === null ? null : (params.basis?.transferTax ?? "assumption"),
    delinquentTaxes: delinquentTaxes === null ? null : (params.basis?.delinquentTaxes ?? "assumption"),
    settlementCosts: settlementCosts === null ? null : (params.basis?.settlementCosts ?? "assumption"),
  };
  const suppliedBasis = Object.values(basis).filter((value): value is CashInputBasis => value !== null);
  const verified = hasCompleteAcquisitionCost
    && creditedDeposit !== null
    && registrationFunds !== null
    && suppliedBasis.every((value) => value === "published");
  const assumptions = Object.entries(basis)
    .filter(([, value]) => value === "assumption")
    .map(([field]) => `${field} is an explicit scenario assumption.`);

  return {
    openingBid,
    purchasePrice,
    registrationFunds,
    creditedDeposit,
    buyersPremium,
    sheriffPoundage,
    transferTax,
    delinquentTaxes,
    settlementCosts,
    deedFees: settlementCosts,
    totalAcquisitionCost,
    totalCashToClose: totalAcquisitionCost,
    total: totalAcquisitionCost,
    cashDueAtSettlement,
    modelStatus: missingInputs.length === 0 ? "complete_scenario" : "insufficient_inputs",
    acquisitionCostStatus: hasCompleteAcquisitionCost ? "complete" : "unresolved",
    fundingTimingStatus: creditedDeposit !== null && registrationFunds !== null ? "complete" : "unresolved",
    model: "explicit-cash-requirements-v2",
    verified,
    isModeled: assumptions.length > 0,
    basis,
    assumptions,
    missingInputs,
    missingAcquisitionInputs,
  };
}

export interface TargetPriceScenario {
  maxPurchasePrice: number;
  priceReductionNeeded: number;
  maxOtherAcquisitionCostsAtCurrentPrice: number;
  costReductionNeeded: number;
  targetAchievableAtCurrentPrice: boolean;
  targetProfit: number;
}

/** Answers the reverse question: which price or cost change satisfies a target. */
export function computeTargetPriceScenario(params: {
  estimatedValue: number | string | null;
  targetMarginPct: number | string | null;
  rehabBudget: number | string | null;
  currentPrice: number | string | null;
  otherAcquisitionCosts: number | string | null;
}): TargetPriceScenario | null {
  const estimatedValue = positiveNumber(params.estimatedValue);
  const targetMarginPct = nonNegativeNumber(params.targetMarginPct);
  const rehabBudget = nonNegativeNumber(params.rehabBudget);
  const currentPrice = positiveNumber(params.currentPrice);
  const otherAcquisitionCosts = nonNegativeNumber(params.otherAcquisitionCosts);
  if (
    estimatedValue === null
    || targetMarginPct === null
    || targetMarginPct >= 100
    || rehabBudget === null
    || currentPrice === null
    || otherAcquisitionCosts === null
  ) return null;

  const targetProfit = Math.round(estimatedValue * (targetMarginPct / 100));
  const availableAcquisitionBudget = Math.max(0, estimatedValue - targetProfit - rehabBudget);
  const maxPurchasePrice = Math.max(0, Math.floor(availableAcquisitionBudget - otherAcquisitionCosts));
  const maxOtherAcquisitionCostsAtCurrentPrice = Math.max(0, Math.floor(availableAcquisitionBudget - currentPrice));
  return {
    maxPurchasePrice,
    priceReductionNeeded: Math.max(0, currentPrice - maxPurchasePrice),
    maxOtherAcquisitionCostsAtCurrentPrice,
    costReductionNeeded: currentPrice <= availableAcquisitionBudget
      ? Math.max(0, otherAcquisitionCosts - maxOtherAcquisitionCostsAtCurrentPrice)
      : 0,
    targetAchievableAtCurrentPrice: currentPrice <= availableAcquisitionBudget,
    targetProfit,
  };
}

/** Computes Walk-Away Max Bid (MAO) from valuation, margin, rehab, and optional costs even when openingBid is null. */
export function computeMaxAllowableOffer(params: {
  estimatedValue: number | string | null | undefined;
  targetMarginPct: number | string | null | undefined;
  rehabBudget: number | string | null | undefined;
  otherAcquisitionCosts?: number | string | null;
}): number | null {
  const estimatedValue = positiveNumber(params.estimatedValue);
  const targetMarginPct = nonNegativeNumber(params.targetMarginPct);
  const rehabBudget = nonNegativeNumber(params.rehabBudget);
  const otherCosts = params.otherAcquisitionCosts === undefined || params.otherAcquisitionCosts === null
    ? 0
    : nonNegativeNumber(params.otherAcquisitionCosts);
  if (
    estimatedValue === null
    || targetMarginPct === null
    || targetMarginPct >= 100
    || rehabBudget === null
    || otherCosts === null
  ) {
    return null;
  }
  const targetProfit = Math.round(estimatedValue * (targetMarginPct / 100));
  return Math.max(0, Math.floor(estimatedValue - targetProfit - rehabBudget - otherCosts));
}

/** Computes max supportable price at target DSCR from HUD SAFMR monthly rent. */
export function computeSafmrRentFloor(params: {
  monthlyRent: number | string | null | undefined;
  targetDscr?: number;
  annualInterestRatePct?: number;
  ltvPct?: number;
  expenseRatio?: number;
  loanTermYears?: number;
}): number | null {
  const monthlyRent = positiveNumber(params.monthlyRent);
  const targetDscr = positiveNumber(params.targetDscr ?? 1.20);
  const annualInterestRatePct = nonNegativeNumber(params.annualInterestRatePct ?? 7.25);
  const ltvPct = positiveNumber(params.ltvPct ?? 75);
  const expenseRatio = nonNegativeNumber(params.expenseRatio ?? 0.35);
  const loanTermYears = positiveNumber(params.loanTermYears ?? 30);

  if (
    monthlyRent === null
    || targetDscr === null
    || annualInterestRatePct === null
    || ltvPct === null
    || ltvPct > 100
    || expenseRatio === null
    || expenseRatio >= 1
    || loanTermYears === null
  ) {
    return null;
  }

  const totalMonths = Math.round(loanTermYears * 12);
  if (totalMonths <= 0) return null;

  const noiMonthly = monthlyRent * (1 - expenseRatio);
  const maxMonthlyDebt = noiMonthly / targetDscr;
  const monthlyRate = (annualInterestRatePct / 100) / 12;

  let maxLoan: number;
  if (monthlyRate === 0) {
    maxLoan = maxMonthlyDebt * totalMonths;
  } else {
    const factor = Math.pow(1 + monthlyRate, totalMonths);
    if (!Number.isFinite(factor) || factor <= 1) return null;
    maxLoan = maxMonthlyDebt * ((factor - 1) / (monthlyRate * factor));
  }

  if (!Number.isFinite(maxLoan) || maxLoan < 0) return null;
  return Math.max(0, Math.floor(maxLoan / (ltvPct / 100)));
}

export function redemptionLabel(days: number | null | undefined): string {
  const parsed = nonNegativeNumber(days);
  if (parsed === null) return "Unknown — official sale terms required";
  const d = Math.round(parsed);
  if (d === 0) return "0 days reported — verify official sale terms";
  if (d === 365) return "1 Year";
  if (d === 730) return "2 Years";
  if (d === 180) return "6 Months";
  return `${d} Days`;
}

export interface CreUnderwritingMetrics {
  grossPotentialRent: number;
  effectiveGrossIncome: number;
  operatingExpenses: number;
  netOperatingIncome: number;
  capitalizationRate: number;
  estimatedDscr: number;
  maxAllowableOffer: number;
}

export interface CreUnderwritingAssumptions {
  sqft?: number;
  openingBid: number;
  estimatedValue?: number;
  propType?: string;
  /** Annual market rent in dollars per square foot. */
  marketRentPerSqftAnnual?: number;
  /** Operating expenses as a decimal ratio, e.g. 0.4 for 40%. */
  expenseRatio?: number;
  /** Economic vacancy/credit loss as a decimal ratio, e.g. 0.05 for 5%. */
  vacancyRate?: number;
  /** Retained for source compatibility; DSCR still requires annualDebtService. */
  ltv?: number;
  /** Explicit annual debt service from a buyer-supplied financing scenario. */
  annualDebtService?: number;
  /** Buyer's target cap rate as a decimal, e.g. 0.08 for 8%. */
  targetCapitalizationRate?: number;
}

export function computeCreMetrics(params: CreUnderwritingAssumptions): CreUnderwritingMetrics | null {
  const sqft = positiveNumber(params.sqft);
  const bid = positiveNumber(params.openingBid);
  const rentPerSqft = positiveNumber(params.marketRentPerSqftAnnual);
  const expenseRatio = nonNegativeNumber(params.expenseRatio);
  const vacancyRate = nonNegativeNumber(params.vacancyRate);
  const annualDebtService = positiveNumber(params.annualDebtService);
  const targetCapitalizationRate = positiveNumber(params.targetCapitalizationRate);

  // Property type, an opening bid, or square footage does not establish rent,
  // expenses, financing, or a target yield. Do not manufacture those inputs.
  if (
    sqft === null ||
    bid === null ||
    rentPerSqft === null ||
    expenseRatio === null || expenseRatio >= 1 ||
    vacancyRate === null || vacancyRate >= 1 ||
    annualDebtService === null ||
    targetCapitalizationRate === null || targetCapitalizationRate >= 1
  ) {
    return null;
  }

  const grossPotentialRent = Math.round(sqft * rentPerSqft);
  const effectiveGrossIncome = Math.round(grossPotentialRent * (1 - vacancyRate));
  const operatingExpenses = Math.round(effectiveGrossIncome * expenseRatio);
  const netOperatingIncome = Math.max(0, effectiveGrossIncome - operatingExpenses);

  const capitalizationRate = Number(((netOperatingIncome / bid) * 100).toFixed(2));
  const estimatedDscr = Number((netOperatingIncome / annualDebtService).toFixed(2));
  const maxAllowableOffer = Math.max(0, Math.round(netOperatingIncome / targetCapitalizationRate));

  return {
    grossPotentialRent,
    effectiveGrossIncome,
    operatingExpenses,
    netOperatingIncome,
    capitalizationRate,
    estimatedDscr,
    maxAllowableOffer
  };
}

export interface RentRollUnit {
  unit: string;
  tenant: string | null;
  status: 'Occupied' | 'Vacant' | 'Unknown';
  sqft: number | null;
  monthlyRent: number | null;
  annualRent: number | null;
  leaseEnd: string | null;
}

export interface RentRollSchedule {
  unitCount: number;
  units: RentRollUnit[];
  totalSqft: number | null;
  totalAnnualRent: number | null;
  occupancyRate: number | null;
  inPlaceNoi: number | null;
  evidenceGaps: string[];
}

export function parseRentRollSchedule(
  rawNotice = '',
  assumptions: { expenseRatio?: number } = {},
): RentRollSchedule {
  const text = String(rawNotice || '');
  const units: RentRollUnit[] = [];
  const lines = text.split(/[\r\n]+/);

  for (const line of lines) {
    const unitMatch = line.match(/(?:unit|suite|apt|space)\s*([A-Za-z0-9\-]+)[:\-\s]+(.*)/i);
    if (!unitMatch) continue;

    const unit = unitMatch[1].trim();
    const rest = unitMatch[2].trim();

    let tenant: string | null = null;
    const firstSegment = rest.split(/,|\s-\s/)[0].trim();
    if (firstSegment && !/^(?:vacant|empty|unoccupied)$/i.test(firstSegment)) tenant = firstSegment;

    const isVacant = /\b(?:vacant|empty|unoccupied)\b/i.test(rest);

    const sqftMatch = rest.match(/(\d[\d,]*)\s*(?:sqft|sf|sq\s*ft)/i);
    const sqft = sqftMatch ? parseInt(sqftMatch[1].replace(/,/g, ''), 10) : null;

    const rentMatch = rest.match(/(?:rent\s*[:=]?\s*)?\$\s*(\d[\d,]*(?:\.\d+)?)\s*(\/\s*(?:mo(?:nth)?|yr|year|annual)|(?:per\s+)?(?:mo(?:nth)?|yr|year|annual))?/i)
      || rest.match(/rent\s*[:=]?\s*(\d[\d,]*(?:\.\d+)?)\s*(\/\s*(?:mo(?:nth)?|yr|year|annual)|(?:per\s+)?(?:mo(?:nth)?|yr|year|annual))/i);
    const rentAmount = rentMatch ? Number(rentMatch[1].replace(/,/g, '')) : null;
    const rentPeriod = rentMatch?.[2]?.toLowerCase().replace(/\s+/g, '') || null;
    const rent = rentAmount !== null && Number.isFinite(rentAmount) && rentPeriod
      ? rentAmount
      : (isVacant ? 0 : null);
    const isAnnualRent = /yr|year|annual/.test(rentPeriod || '');
    const monthlyRent = rent === null ? null : isAnnualRent ? rent / 12 : rent;
    const annualRent = rent === null ? null : isAnnualRent ? rent : rent * 12;

    const leaseMatch = rest.match(/(?:exp|expires|lease\s*end)\s*[:\s]?\s*([0-9\/\-]+)/i);
    const leaseEnd = leaseMatch ? leaseMatch[1].trim() : null;

    const status: RentRollUnit['status'] = isVacant
      ? 'Vacant'
      : monthlyRent !== null && monthlyRent > 0
        ? 'Occupied'
        : 'Unknown';
    units.push({
      unit,
      tenant,
      status,
      sqft,
      monthlyRent,
      annualRent,
      leaseEnd
    });
  }

  const hasCompleteSqft = units.length > 0 && units.every(unit => unit.sqft !== null);
  const hasCompleteRent = units.length > 0 && units.every(unit => unit.annualRent !== null);
  const hasCompleteOccupancy = hasCompleteSqft && units.every(unit => unit.status !== 'Unknown');
  const totalSqft = hasCompleteSqft
    ? units.reduce((sum, unit) => sum + (unit.sqft ?? 0), 0)
    : null;
  const totalAnnualRent = hasCompleteRent
    ? units.reduce((sum, unit) => sum + (unit.annualRent ?? 0), 0)
    : null;
  const occupiedSqft = hasCompleteOccupancy
    ? units.filter(unit => unit.status === 'Occupied').reduce((sum, unit) => sum + (unit.sqft ?? 0), 0)
    : null;
  const occupancyRate = totalSqft !== null && totalSqft > 0 && occupiedSqft !== null
    ? Number(((occupiedSqft / totalSqft) * 100).toFixed(1))
    : null;
  const expenseRatio = nonNegativeNumber(assumptions.expenseRatio);
  const inPlaceNoi = totalAnnualRent !== null && expenseRatio !== null && expenseRatio < 1
    ? Math.round(totalAnnualRent * (1 - expenseRatio))
    : null;
  const evidenceGaps: string[] = [];
  if (!hasCompleteSqft) evidenceGaps.push('Complete unit square footage is required for occupancy by area.');
  if (!hasCompleteRent) evidenceGaps.push('A complete reported rent schedule is required for annual rent.');
  if (expenseRatio === null || expenseRatio >= 1) evidenceGaps.push('A buyer-supplied operating-expense ratio is required for NOI.');

  return {
    unitCount: units.length,
    units,
    totalSqft,
    totalAnnualRent,
    occupancyRate,
    inPlaceNoi,
    evidenceGaps,
  };
}

export interface LetterOfIntentOptions {
  buyerEntity?: string | null;
  recipient?: string | null;
  offerPrice?: number | null;
  depositAmount?: number | null;
  depositPct?: number | null;
  inspectionDays?: number | null;
  closingDays?: number | null;
  closingCosts?: {
    registrationFunds?: number | null;
    creditedDeposit?: number | null;
    buyersPremium?: number | null;
    sheriffPoundage?: number | null;
    transferTax?: number | null;
    delinquentTaxes?: number | null;
    settlementCosts?: number | null;
    /** Deprecated alias for settlementCosts. */
    deedFees?: number | null;
  } | null;
}

export function generateLetterOfIntent(listing: {
  id?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  county?: string | null;
  openingBid?: number | null;
  source?: string | null;
  raw?: string | null;
  [key: string]: any;
}, options: LetterOfIntentOptions = {}): string {
  const buyer = cleanLabel(options.buyerEntity);
  const recipient = cleanLabel(options.recipient);
  const price = positiveNumber(options.offerPrice);
  const suppliedDeposit = nonNegativeNumber(options.depositAmount);
  const depositPct = nonNegativeNumber(options.depositPct);
  const validDepositPct = depositPct !== null && depositPct <= 1 ? depositPct : null;
  const deposit = suppliedDeposit ?? (
    price !== null && validDepositPct !== null
      ? Math.round(price * validDepositPct)
      : null
  );
  const inspectionDays = nonNegativeNumber(options.inspectionDays);
  const closingDays = nonNegativeNumber(options.closingDays);
  const address = cleanLabel(listing.address);
  const city = cleanLabel(listing.city);
  const state = cleanLabel(listing.state)?.toUpperCase() ?? null;
  const zip = cleanLabel(listing.zip);
  const county = cleanLabel(listing.county);
  const source = cleanLabel(listing.source);
  const reference = cleanLabel(listing.id);
  const location = [address, city, state, zip].filter(Boolean).join(', ');
  const costs = options.closingCosts ?? null;
  const registrationFunds = nonNegativeNumber(costs?.registrationFunds);
  const creditedDeposit = nonNegativeNumber(costs?.creditedDeposit);
  const buyersPremium = nonNegativeNumber(costs?.buyersPremium);
  const sheriffPoundage = nonNegativeNumber(costs?.sheriffPoundage);
  const transferTax = nonNegativeNumber(costs?.transferTax);
  const delinquentTaxes = nonNegativeNumber(costs?.delinquentTaxes);
  const settlementCosts = nonNegativeNumber(costs?.settlementCosts ?? costs?.deedFees);
  const hasCompleteCostScenario = price !== null && [
    buyersPremium,
    sheriffPoundage,
    transferTax,
    delinquentTaxes,
    settlementCosts,
  ].every(value => value !== null);
  const modeledCashRequired = hasCompleteCostScenario
    ? price + buyersPremium! + sheriffPoundage! + transferTax! + delinquentTaxes! + settlementCosts!
    : null;
  const cashDueAtSettlement = modeledCashRequired !== null && creditedDeposit !== null
    ? Math.max(0, modeledCashRequired - creditedDeposit)
    : null;
  const depositBasis = suppliedDeposit !== null
    ? 'buyer-supplied amount'
    : validDepositPct !== null
      ? `buyer-supplied ${(validDepositPct * 100).toFixed(2).replace(/\.00$/, '')}% assumption`
      : 'not supplied';

  return `DRAFT — NON-BINDING LETTER OF INTENT SCENARIO
NOT READY FOR SUBMISSION — MISSING TERMS REQUIRE BUYER AND COUNSEL REVIEW

DATE: ${new Date().toISOString().split('T')[0]}
TO: ${recipient ?? '[RECIPIENT NOT SUPPLIED — CONFIRM AUTHORIZED COUNTERPARTY]'}
REGARDING: ${location || '[PROPERTY ADDRESS NOT AVAILABLE IN SOURCE RECORD]'}
LISTING / DOCKET REFERENCE: ${reference ?? '[NOT AVAILABLE IN SOURCE RECORD]'}
SOURCE CHANNEL: ${source ? sourceDisplayText(source.toUpperCase()) : '[SOURCE NOT AVAILABLE]'}

1. PURCHASER: ${buyer ?? '[NOT SUPPLIED — BUYER INPUT REQUIRED]'}.
2. PROPERTY: ${location || '[ADDRESS EVIDENCE REQUIRED]'}${county ? `; reported county: ${county}` : '; county not reported'}.
3. PROPOSED PURCHASE PRICE: ${formatMoney(price)}${price !== null ? ' (buyer-supplied scenario; not inferred from the opening bid)' : ''}.
4. EARNEST MONEY DEPOSIT: ${formatMoney(deposit)} (${depositBasis}). Deposit timing and refundability are not supplied and must be confirmed from the official sale terms.
5. DUE DILIGENCE PERIOD: ${inspectionDays === null ? '[NOT SUPPLIED — BUYER INPUT REQUIRED]' : `${Math.round(inspectionDays)} calendar days (buyer-supplied scenario)`}. Any applicable auction restrictions must be confirmed.
6. CLOSING-COST SCENARIO (ONLY EXPLICITLY SUPPLIED INPUTS ARE SHOWN):
   - Registration Funds (separate liquidity requirement): ${formatMoney(registrationFunds)}
   - Deposit Credited Toward Purchase Price: ${formatMoney(creditedDeposit)}
   - Proposed Purchase Price: ${formatMoney(price)}
   - Buyer's Premium: ${formatMoney(buyersPremium)}
   - Sheriff / Trustee Fee or Poundage: ${formatMoney(sheriffPoundage)}
   - Transfer Tax: ${formatMoney(transferTax)}
   - Delinquent Taxes Assumed by Buyer: ${formatMoney(delinquentTaxes)}
   - Other Settlement / Recording Costs: ${formatMoney(settlementCosts)}
   - Total Acquisition Cash (credited deposit is included once): ${formatMoney(modeledCashRequired)}
   - Remaining Cash Due at Settlement: ${formatMoney(cashDueAtSettlement)}
7. CLOSING TIMELINE: ${closingDays === null ? '[NOT SUPPLIED — BUYER INPUT REQUIRED]' : `${Math.round(closingDays)} calendar days (buyer-supplied scenario)`}. The triggering event, confirmation process, and any objection or redemption rights require official verification.
8. TITLE / LEGAL STATUS: NOT DETERMINED. Obtain a current title search or commitment, foreclosure docket, lien-priority analysis, and the controlling sale terms. This draft makes no representation about surviving liens, insurability, redemption, possession, or seller authority.

DRAFT FOR REVIEW — NOT AGREED OR SUBMITTED
By: ___________________________
Authorized Representative, ${buyer ?? '[BUYER ENTITY REQUIRED]'}`;
}

export function generateInvestmentCommitteeMemo(listing: {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  propType?: string | null;
  source?: string | null;
  dealScore?: number | null;
  openingBid?: number | null;
  estLow?: number | null;
  estHigh?: number | null;
  redemptionDays?: number | null;
  redemptionWarning?: string | null;
  seniorLienRisk?: string | null;
  seniorLienWarning?: string | null;
  occupancy?: string | null;
  [key: string]: any;
}, creMetrics?: Partial<CreUnderwritingMetrics> | null): string {
  const bid = positiveNumber(listing.openingBid);
  const estLow = positiveNumber(listing.estLow);
  const estHigh = positiveNumber(listing.estHigh);
  const hasValuationRange = estLow !== null && estHigh !== null && estHigh >= estLow;
  const estMid = hasValuationRange ? (estLow + estHigh) / 2 : null;
  const spread = bid !== null && estMid !== null ? estMid - bid : null;
  const discountPct = spread !== null && estMid !== null && estMid > 0
    ? Number(((spread / estMid) * 100).toFixed(1))
    : null;
  const dealScoreValue = finiteNumber(listing.dealScore);
  const dealScore = dealScoreValue !== null && dealScoreValue >= 1 && dealScoreValue <= 99
    ? Math.round(dealScoreValue)
    : null;
  const derivedRedemption = listing?.provenance?.derivedFields?.redemption;
  const redemptionDays = derivedRedemption ? null : nonNegativeNumber(listing.redemptionDays);
  const baselineRedemptionDays = derivedRedemption
    ? nonNegativeNumber(derivedRedemption.days ?? listing.redemptionDays)
    : null;
  const derivedSeniorLien = listing?.provenance?.derivedFields?.seniorLienRisk;
  const seniorLienRisk = derivedSeniorLien ? null : cleanLabel(listing.seniorLienRisk);
  const patternSeniorLien = derivedSeniorLien ? cleanLabel(listing.seniorLienRisk) : null;
  const seniorLienSentence = derivedSeniorLien
    ? (patternSeniorLien && patternSeniorLien.toLowerCase() !== "unknown"
      ? `${patternSeniorLien.toUpperCase()} is a text-pattern flag, not a title opinion`
      : "No junior-lien phrase was stored, not a title opinion")
    : (seniorLienRisk === null
      ? "Unknown — current title and docket evidence required"
      : `${seniorLienRisk.toUpperCase()} (unverified risk signal; not a title conclusion)`);
  const occupancy = cleanLabel(listing.occupancy);
  const netOperatingIncome = nonNegativeNumber(creMetrics?.netOperatingIncome);
  const capitalizationRate = nonNegativeNumber(creMetrics?.capitalizationRate);
  const estimatedDscr = nonNegativeNumber(creMetrics?.estimatedDscr);
  const maxAllowableOffer = nonNegativeNumber(creMetrics?.maxAllowableOffer);
  const asset = [cleanLabel(listing.address), cleanLabel(listing.city), cleanLabel(listing.state)?.toUpperCase(), cleanLabel(listing.zip)]
    .filter(Boolean)
    .join(', ');
  const evidenceGaps: string[] = [];
  if (bid === null) evidenceGaps.push('published opening amount');
  if (estMid === null) evidenceGaps.push('supported valuation range');
  if (dealScore === null) evidenceGaps.push('computed triage score inputs');
  if (redemptionDays === null) evidenceGaps.push('official redemption or objection terms');
  if (seniorLienRisk === null) evidenceGaps.push('current title and lien-priority evidence');
  if (occupancy === null) evidenceGaps.push('verified occupancy evidence');
  if ([netOperatingIncome, capitalizationRate, estimatedDscr, maxAllowableOffer].some(value => value === null)) {
    evidenceGaps.push('complete buyer-supplied operating and financing assumptions');
  }
  const gapSummary = evidenceGaps.length > 0
    ? evidenceGaps.map(gap => `- ${gap}`).join('\n')
    : '- Official sale terms, title, lien priority, property condition, and authority to bid still require verification.';

  return `# INVESTMENT COMMITTEE (IC) ACQUISITION MEMORANDUM

**STATUS: EVIDENCE REVIEW DRAFT — NOT BID AUTHORITY**

## EXECUTIVE SUMMARY
- **Asset**: ${asset || 'Unavailable — property identity evidence required'}
- **Asset Class**: ${cleanLabel(listing.propType) ?? 'Unknown — source evidence required'}
- **Source Channel**: ${sourceDisplayText(cleanLabel(listing.source)?.toUpperCase() ?? 'Unknown — source evidence required')}
- **Deal Score**: ${dealScore === null ? 'Unavailable — published bid and supported valuation inputs are required' : `${dealScore}/99 (triage indicator only; not an appraisal)`}
- **Published Opening Amount**: ${formatMoney(bid)}
- **Supported Valuation-Range Midpoint**: ${formatMoney(estMid)}
- **Bid Spread (valuation midpoint minus opening amount)**: ${spread === null || discountPct === null ? 'Unavailable — opening amount and both valuation bounds are required' : `${formatMoney(spread)} (${discountPct}% modeled spread; not equity and not an appraisal)`}

## TITLE / SALE-TERMS EVIDENCE
- **Redemption / Objection Period**: ${derivedRedemption ? `${baselineRedemptionDays === null ? 'No day count was selected from the state table' : `${Math.round(baselineRedemptionDays)} days is a state-table baseline`}, not a term recorded on this sale` : redemptionDays === null ? 'Unknown — official sale terms and current law review required' : `${Math.round(redemptionDays)} days recorded in this dataset; verify the triggering event, exceptions, and current official terms`}${!derivedRedemption && cleanLabel(listing.redemptionWarning) ? ` (unverified record note: ${cleanLabel(listing.redemptionWarning)})` : ''}
- **Senior Lien Signal**: ${seniorLienSentence}${!derivedSeniorLien && cleanLabel(listing.seniorLienWarning) ? ` (record note: ${cleanLabel(listing.seniorLienWarning)})` : ''}
- **Occupancy Status**: ${occupancy ?? 'Unknown — inspection or other authorized evidence required'}

## FINANCIAL & RETURN METRICS
- **Net Operating Income (NOI)**: ${netOperatingIncome === null ? 'Unavailable — verified rent roll and explicit expense assumptions required' : `${formatMoney(netOperatingIncome)} / year (modeled)`}
- **Capitalization Rate**: ${capitalizationRate === null ? 'Unavailable — NOI and acquisition-cost basis required' : `${capitalizationRate}% (modeled)`}
- **Debt Service Coverage Ratio (DSCR)**: ${estimatedDscr === null ? 'Unavailable — NOI and explicit annual debt service required' : `${estimatedDscr}x (modeled)`}
- **Max Allowable Offer (MAO)**: ${maxAllowableOffer === null ? 'Unavailable — explicit target-yield assumptions required' : `${formatMoney(maxAllowableOffer)} (buyer-supplied model output; not a bid recommendation)`}

## EVIDENCE REQUIRED BEFORE A BID DECISION
${gapSummary}

## UNDERWRITING RECOMMENDATION
NO BID RECOMMENDATION. Do not place a deposit or authorize a bid from this draft. Confirm the exact source listing, current sale status and terms, title and lien priority, redemption or objection rights, occupancy, property condition, and every buyer-supplied financial assumption with qualified professionals.`;
}

export interface StatutoryFeePreset {
  state: string;
  scheduleLabel: string;
  buyersPremium: number;
  sheriffPoundage: number;
  transferTax: number;
  creditedDeposit: number;
  registrationFunds: number;
  citations: string[];
  supported?: boolean;
  notice?: string | null;
}

function parsePublishedDepositAmount(depositText: string | null | undefined, price: number): number | null {
  if (!depositText || typeof depositText !== "string") return null;
  const dollarMatch = depositText.match(/\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/);
  if (dollarMatch) {
    const val = Number(dollarMatch[1].replace(/,/g, ""));
    if (Number.isFinite(val) && val >= 0) return Math.round(val);
  }
  const pctMatch = depositText.match(/([0-9]{1,2}(?:\.[0-9]{1,2})?)\s*%/);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct) && pct > 0 && pct <= 100) return Math.round(price * (pct / 100));
  }
  return null;
}

export function computeStatutoryFeePreset(params: {
  purchasePrice: number | string | null;
  state?: string | null;
  source?: string | null;
  saleType?: string | null;
  distressType?: string | null;
  isTaxSale?: boolean | null;
  depositText?: string | null;
}): StatutoryFeePreset | null {
  const price = positiveNumber(params.purchasePrice);
  if (price === null) return null;
  const shared = (statutoryFees.computeStatutoryStateFees as (args: {
    purchasePrice: number;
    state?: string | null;
    source?: string | null;
    saleType?: string | null;
  distressType?: string | null;
    isTaxSale?: boolean | null;
  }) => {
    state: string;
    scheduleLabel: string;
    buyersPremium: number;
    sheriffPoundage: number;
    transferTax: number;
    defaultDepositPct: number;
    minDeposit?: number | null;
    citations: string[];
    supported: boolean;
    notice: string | null;
  })({
    purchasePrice: price,
    state: params.state,
    source: params.source,
    distressType: params.distressType,
    isTaxSale: params.isTaxSale,
  });
  const citations = [...shared.citations];
  const parsedDeposit = parsePublishedDepositAmount(params.depositText, price);
  const computedDeposit = parsedDeposit !== null ? parsedDeposit : Math.round(price * shared.defaultDepositPct);
  // Honor a schedule's statutory minimum deposit floor (e.g. NC $750) so a small
  // purchase price cannot yield a deposit below the legal minimum.
  const creditedDeposit = parsedDeposit === null && typeof shared.minDeposit === "number"
    ? Math.max(computedDeposit, shared.minDeposit)
    : computedDeposit;
  if (parsedDeposit === null && typeof shared.minDeposit === "number" && creditedDeposit > computedDeposit) {
    citations.push(`Statutory minimum deposit floor of $${shared.minDeposit.toLocaleString()} applied (${shared.state}).`);
  }
  if (parsedDeposit !== null) {
    citations.push(`Credited deposit parsed from published deposit terms (${params.depositText}).`);
  }
  return {
    state: shared.state,
    scheduleLabel: shared.scheduleLabel,
    buyersPremium: shared.buyersPremium,
    sheriffPoundage: shared.sheriffPoundage,
    transferTax: shared.transferTax,
    creditedDeposit,
    registrationFunds: creditedDeposit,
    citations,
    supported: shared.supported,
    notice: shared.notice,
  };
}

export interface StatutoryDeadlinesAndCarry {
  saleDateIso: string | null;
  objectionOrConfirmationDays: number;
  objectionLabel: string | null;
  objectionDeadline: string | null;
  irsRedemptionDays: number;
  irsRedemptionDeadline: string | null;
  stateRedemptionDays: number;
  stateRedemptionDeadline: string | null;
  effectiveLockupDays: number;
  estimatedCarryCost: number | null;
  annualCostOfCapitalPct: number;
  effectiveTaxRatePct?: number;
  insuranceBaseRatePer1000?: number;
  estimatedPropertyTaxCarry?: number | null;
  estimatedInsuranceCarry?: number | null;
  totalHoldingCostCarry?: number | null;
  monthlyHoldingCost?: number | null;
  computedAt?: string;
  /** True when no published redemptionDays AND the state is not covered by the
   *  sale-type-aware statutory overrides. The 0-day stateRedemptionDays here means
   *  "unmodeled", NOT "confirmed zero" — consumers must not read it as no-redemption. */
  redemptionWindowUnmodeled?: boolean;
  stateRedemptionLabel?: string | null;
  stateRedemptionBasis?: "published" | "statutory_baseline" | "confirmed_zero" | "unmodeled";
}

function addDaysIso(baseDateStr: string | null | undefined, days: number): string | null {
  if (!baseDateStr || days <= 0) return null;
  const time = Date.parse(String(baseDateStr).slice(0, 10));
  if (!Number.isFinite(time)) return null;
  return new Date(time + days * 86_400_000).toISOString().slice(0, 10);
}

export const EFFECTIVE_TAX_RATE_BY_STATE: Readonly<Record<string, number>> = {
  AL: 0.0041, AK: 0.0118, AZ: 0.0063, AR: 0.0064, CA: 0.0125, CO: 0.0051, CT: 0.0179, DE: 0.0058, DC: 0.0057, FL: 0.0089,
  GA: 0.0092, HI: 0.0029, ID: 0.0067, IL: 0.0200, IN: 0.0085, IA: 0.0152, KS: 0.0141, KY: 0.0086, LA: 0.0055, ME: 0.0124,
  MD: 0.0105, MA: 0.0114, MI: 0.0148, MN: 0.0112, MS: 0.0079, MO: 0.0097, MT: 0.0074, NE: 0.0163, NV: 0.0055, NH: 0.0186,
  NJ: 0.0223, NM: 0.0073, NY: 0.0140, NC: 0.0078, ND: 0.0098, OH: 0.0152, OK: 0.0090, OR: 0.0093, PA: 0.0149, RI: 0.0140,
  SC: 0.0057, SD: 0.0124, TN: 0.0066, TX: 0.0170, UT: 0.0058, VT: 0.0190, VA: 0.0082, WA: 0.0094, WV: 0.0059, WI: 0.0161, WY: 0.0061,
};

export const INSURANCE_BASE_RATE_PER_1000: Readonly<Record<string, number>> = {
  AK: 3.83, AL: 8.40, AR: 8.82, AZ: 3.43, CA: 2.79, CO: 5.78, CT: 4.68, DC: 3.66,
  DE: 3.29, FL: 10.37, GA: 6.24, HI: 2.34, IA: 8.56, ID: 2.99, IL: 8.95, IN: 7.00,
  KS: 12.73, KY: 7.15, LA: 13.53, MA: 3.85, MD: 4.07, ME: 3.72, MI: 4.82, MN: 6.89,
  MO: 9.15, MS: 10.77, MT: 3.83, NC: 4.39, ND: 8.17, NE: 10.96, NH: 2.96, NJ: 3.55,
  NM: 4.64, NV: 3.02, NY: 4.39, OH: 5.88, OK: 13.32, OR: 2.76, PA: 4.79, RI: 4.66,
  SC: 6.33, SD: 6.80, TN: 5.54, TX: 8.94, UT: 2.52, VA: 3.98, VT: 3.54, WA: 2.80,
  WI: 4.16, WV: 6.97, WY: 4.49,
};

export const DEFAULT_NATIONAL_INSURANCE_RATE_PER_1000 = 5.52;
export const DEFAULT_NATIONAL_TAX_RATE = 0.011;

const FEDERAL_REO_SOURCES = new Set(["hud", "gsa", "usda", "fannie", "freddie", "fdic", "va"]);

function isFederalReoSource(source: string | null | undefined): boolean {
  if (typeof source !== "string") return false;
  return FEDERAL_REO_SOURCES.has(source.trim().toLowerCase());
}

function hasFederalIrsLienSignal(params: {
  hasIrsLien?: boolean | null;
  source?: string | null;
  seniorLienWarning?: string | null;
  redemptionWarning?: string | null;
  notes?: string | null;
} | null | undefined): boolean {
  if (!params) return false;
  if (params.hasIrsLien === true) return true;
  if (params.hasIrsLien === false) return false;
  if (typeof params.source === "string" && params.source.trim().toLowerCase() === "irs") return true;
  const text = `${params.seniorLienWarning || ""} ${params.redemptionWarning || ""} ${params.notes || ""}`;
  return /(?:internal\s*revenue|federal\s*tax\s*lien|26\s*u\.?s\.?c\.?\s*§?\s*7425)/i.test(text);
}

export function publishedRedemptionDays(listing: {
  redemptionDays?: number | string | null;
  source?: string | null;
  hasIrsLien?: boolean | null;
  seniorLienWarning?: string | null;
  redemptionWarning?: string | null;
  notes?: string | null;
  isTaxSale?: boolean | null;
  saleType?: string | null;
  distressType?: string | null;
  auctionProgram?: string | null;
  program?: string | null;
  provenance?: { derivedFields?: { redemption?: unknown } } | null;
} | null | undefined): number | null {
  if (listing?.provenance?.derivedFields?.redemption != null) return null;
  if (
    isFederalReoSource(listing?.source)
    && !hasFederalIrsLienSignal(listing)
    && !isTaxSaleContext(listing)
  ) {
    return null;
  }
  const raw = listing?.redemptionDays;
  if (raw === null || raw === undefined || raw === "") return null;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

export function isTaxSaleContext(params: {
  isTaxSale?: boolean | null;
  saleType?: string | null;
  distressType?: string | null;
  auctionProgram?: string | null;
  program?: string | null;
  source?: string | null;
  notes?: string | null;
} | null | undefined): boolean {
  if (!params) return false;
  if (params.isTaxSale === false) return false;
  return Boolean(
    params.isTaxSale ||
    params.distressType === "tax_sale" ||
    (typeof params.saleType === "string" && /\btax(?:[_\s-]*(?:deed|sale|lien|foreclosure))?\b/i.test(params.saleType)) ||
    params.auctionProgram === "tax_deed" ||
    params.auctionProgram === "tax_sale" ||
    (typeof params.source === "string" && params.source.toLowerCase().includes("tax")) ||
    (typeof params.program === "string" && params.program.toLowerCase().includes("tax")) ||
    (typeof params.notes === "string" && /\btax\s*(?:deed|sale|lien|foreclosure)\b/i.test(params.notes))
  );
}

export function isJudicialForeclosureContext(params: {
  isTaxSale?: boolean | null;
  saleType?: string | null;
  distressType?: string | null;
  auctionProgram?: string | null;
  program?: string | null;
  source?: string | null;
  notes?: string | null;
} | null | undefined): boolean {
  if (!params || isTaxSaleContext(params)) return false;
  const text = [params.saleType, params.distressType, params.auctionProgram, params.program, params.notes]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .join(" ");
  if (/\b(?:deed\s+of\s+trust|substitute\s+trustee|non[- ]?judicial|power\s+of\s+sale)\b/i.test(text)) {
    return false;
  }
  const src = typeof params.source === "string" ? params.source.trim().toLowerCase() : "";
  return src === "sheriff" || src === "civilview" || /\b(?:judicial|sheriff|chancery|special\s+master|referee|circuit\s+court)\b/i.test(text);
}

export function isNonJudicialTrusteeContext(params: {
  isTaxSale?: boolean | null;
  saleType?: string | null;
  distressType?: string | null;
  auctionProgram?: string | null;
  program?: string | null;
  source?: string | null;
  notes?: string | null;
} | null | undefined): boolean {
  if (!params || isTaxSaleContext(params)) return false;
  const text = [params.saleType, params.distressType, params.auctionProgram, params.program, params.notes]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .join(" ");
  const src = typeof params.source === "string" ? params.source.trim().toLowerCase() : "";
  return src === "trustee" || /\b(?:trustee|deed\s+of\s+trust|non[- ]?judicial|power\s+of\s+sale)\b/i.test(text);
}

type RedemptionBasis = "published" | "statutory_baseline" | "confirmed_zero" | "unmodeled";

interface StateRedemptionResolution {
  stateRedemptionDays: number;
  stateRedemptionBasis: RedemptionBasis;
  redemptionWindowUnmodeled: boolean;
  stateRedemptionLabel: string;
}

const GROUP_B_TAX_REDEMPTION: Readonly<Record<string, { days: number; label: string }>> = {
  LA: { days: 1095, label: "LA 3-year tax sale redemption (La. Const. art. VII, § 25)" },
  MA: { days: 365, label: "MA 1-year municipal tax taking redemption (M.G.L. c. 60, § 62)" },
  MS: { days: 730, label: "MS 2-year tax sale redemption (Miss. Code Ann. § 27-45-3)" },
  PA: { days: 270, label: "PA 9-month municipal/tax claim redemption (53 P.S. § 7293; vacant property exceptions may apply)" },
  RI: { days: 365, label: "RI 1-year tax sale redemption (R.I. Gen. Laws § 44-9-21)" },
  WV: { days: 540, label: "WV 18-month tax lien redemption (W. Va. Code § 11A-3-23)" },
};

const GROUP_B_MORTGAGE_ZERO_LABELS: Readonly<Record<string, string>> = {
  LA: "LA executory process mortgage foreclosure (La. C.C.P. art. 2631; 0-day post-sale redemption)",
  MA: "MA power-of-sale mortgage foreclosure (M.G.L. c. 244, § 14; 0-day post-sale redemption)",
  MS: "MS non-judicial deed of trust foreclosure (Miss. Code Ann. § 89-1-55; 0-day post-sale redemption)",
  PA: "PA mortgage sheriff sale (Pa. R.C.P. 3135; 0-day post-sale redemption)",
  RI: "RI power-of-sale mortgage foreclosure (R.I. Gen. Laws § 34-11-22; 0-day post-sale redemption)",
  WV: "WV non-judicial deed of trust foreclosure (W. Va. Code § 38-1-3; 0-day post-sale redemption)",
};

const GROUP_C_MORTGAGE_REDEMPTION: Readonly<Record<string, { days: number; label: string }>> = {
  MI: { days: 180, label: "MI 6-month mortgage foreclosure redemption baseline (MCL § 600.3240)" },
  MN: { days: 180, label: "MN 6-month mortgage foreclosure redemption baseline (Minn. Stat. § 580.23)" },
  IA: { days: 365, label: "IA 1-year judicial foreclosure redemption baseline (Iowa Code § 628.3)" },
  KS: { days: 365, label: "KS 12-month mortgage foreclosure redemption baseline (K.S.A. § 60-2414)" },
  VT: { days: 180, label: "VT 6-month judicial foreclosure redemption baseline (12 V.S.A. § 4941)" },
  WY: { days: 90, label: "WY 3-month mortgage foreclosure redemption baseline (Wyo. Stat. § 1-18-103)" },
};

const GROUP_D_CONFIRMED_ZERO_STATES = new Set([
  "AK", "CA", "CO", "CT", "DC", "DE", "FL", "HI", "IL", "ME",
  "NC", "NE", "NH", "NJ", "NY", "OH", "OK", "PR", "VA", "WI",
]);

const GROUP_E_DUAL_TRACK_JUDICIAL: Readonly<Record<string, { days: number; label: string }>> = {
  ID: { days: 365, label: "ID 1-year judicial foreclosure redemption (Idaho Code § 11-402)" },
  MT: { days: 365, label: "MT 1-year judicial foreclosure redemption (MCA § 25-13-802)" },
  OR: { days: 180, label: "OR 180-day judicial foreclosure redemption (ORS § 18.964)" },
  UT: { days: 180, label: "UT 180-day judicial foreclosure redemption (Utah R. Civ. P. 69C)" },
};

const GROUP_F_UNMODELED_LABELS: Readonly<Record<string, string>> = {
  AR: "AR post-sale redemption varies by tax-deed vs judicial/statutory foreclosure waiver (unmodeled)",
  KY: "KY 6-month judicial sale redemption applies only if sale price is under 2/3 of appraised value (KRS § 426.530; unmodeled)",
  NM: "NM judicial foreclosure redemption (1-month to 9-month unless waived in mortgage; N.M. Stat. § 39-5-18; unmodeled)",
  ND: "ND judicial foreclosure redemption (60-day to 1-year by property/debt posture; N.D.C.C. § 28-24-02; unmodeled)",
  SD: "SD foreclosure redemption (180-day to 1-year by short-term mortgage election; SDCL § 21-52-11; unmodeled)",
};

function resolveStateStatutoryRedemption(params: {
  st: string;
  isTaxSale: boolean;
  isJudicial: boolean;
  isTrustee: boolean;
  isHomestead?: boolean;
  publishedRedemption: number | null;
  suppressFederalReoStateRedemption: boolean;
}): StateRedemptionResolution {
  const { st, isTaxSale, isJudicial, isTrustee, isHomestead, publishedRedemption, suppressFederalReoStateRedemption } = params;

  if (suppressFederalReoStateRedemption) {
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "confirmed_zero",
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: "Federal/agency REO disposition (no state mortgagor redemption)",
    };
  }

  if (publishedRedemption !== null) {
    const days = Math.round(publishedRedemption);
    return {
      stateRedemptionDays: days,
      stateRedemptionBasis: "published",
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: days > 0 ? "Published listing redemption window" : "0-day redemption published on record",
    };
  }

  // Group A: already-modeled states (TX, GA, TN, MD, SC, IN, MO, AL)
  if (st === "TX") {
    return isTaxSale
      ? {
          stateRedemptionDays: isHomestead ? 730 : 180,
          stateRedemptionBasis: "statutory_baseline",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: isHomestead
            ? "TX 2-year homestead tax sale redemption (Tex. Tax Code § 34.21)"
            : "TX 180-day non-homestead tax sale redemption (Tex. Tax Code § 34.21)",
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: "confirmed_zero",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: "TX non-judicial deed of trust sale (Tex. Prop. Code § 51.002; 0-day post-sale redemption)",
        };
  }
  if (st === "GA" || st === "TN" || st === "MD" || st === "SC" || st === "IN" || st === "MO") {
    const taxLabels: Record<string, { days: number; label: string }> = {
      GA: { days: 365, label: "GA 1-year tax deed redemption (O.C.G.A. § 48-4-40)" },
      TN: { days: 365, label: "TN 1-year delinquent tax sale redemption (T.C.A. § 67-5-2701)" },
      MD: { days: 180, label: "MD 6-month tax sale certificate redemption (Md. Code, Tax-Prop. § 14-827)" },
      SC: { days: 365, label: "SC 1-year delinquent tax sale redemption (S.C. Code Ann. § 12-51-90)" },
      IN: { days: 365, label: "IN 1-year tax sale certificate redemption (Ind. Code § 6-1.1-25-4)" },
      MO: { days: 365, label: "MO 1-year tax sale redemption (Mo. Rev. Stat. § 140.340)" },
    };
    const nonTaxLabels: Record<string, string> = {
      GA: "GA foreclosure under power of sale (O.C.G.A. § 44-14-162; 0-day post-sale redemption)",
      TN: "TN non-judicial deed of trust foreclosure (T.C.A. § 35-5-101; 0-day post-sale redemption)",
      MD: "MD mortgage foreclosure (Md. Rule 14-215; 0-day post-ratification redemption)",
      SC: "SC judicial mortgage foreclosure (S.C. Code Ann. § 15-39-720; 0-day post-sale redemption)",
      IN: "IN mortgage foreclosure (Ind. Code § 32-29-7-3; 0-day post-sale redemption)",
      MO: "MO non-judicial trustee foreclosure (Mo. Rev. Stat. § 443.410; 0-day redemption for 3rd-party)",
    };
    return isTaxSale
      ? {
          stateRedemptionDays: taxLabels[st].days,
          stateRedemptionBasis: "statutory_baseline",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: taxLabels[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: "confirmed_zero",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: nonTaxLabels[st],
        };
  }
  if (st === "AL") {
    return {
      stateRedemptionDays: isHomestead ? 180 : 365,
      stateRedemptionBasis: "statutory_baseline",
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: isHomestead
        ? "AL 180-day residential homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)"
        : "AL 1-year non-homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)",
    };
  }

  // Group B: LA, MA, MS, PA, RI, WV
  if (st in GROUP_B_TAX_REDEMPTION) {
    return isTaxSale
      ? {
          stateRedemptionDays: GROUP_B_TAX_REDEMPTION[st].days,
          stateRedemptionBasis: "statutory_baseline",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_B_TAX_REDEMPTION[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: "confirmed_zero",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_B_MORTGAGE_ZERO_LABELS[st],
        };
  }

  // Group C: MI, MN, IA, KS, VT, WY
  if (st in GROUP_C_MORTGAGE_REDEMPTION) {
    return !isTaxSale
      ? {
          stateRedemptionDays: GROUP_C_MORTGAGE_REDEMPTION[st].days,
          stateRedemptionBasis: "statutory_baseline",
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_C_MORTGAGE_REDEMPTION[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: "unmodeled",
          redemptionWindowUnmodeled: true,
          stateRedemptionLabel: `${st} tax sale redemption depends on county/statutory notice posture (unmodeled)`,
        };
  }

  // Group D: confirmed-zero mortgage states (plus FL/CA tax deeds)
  if (GROUP_D_CONFIRMED_ZERO_STATES.has(st)) {
    if (!isTaxSale || st === "FL" || st === "CA") {
      let label = `${st} foreclosure sale (0-day post-sale statutory redemption)`;
      if (isTaxSale && st === "FL") {
        label = "FL tax deed sale (Fla. Stat. § 197.542; 0-day post-sale redemption)";
      } else if (isTaxSale && st === "CA") {
        label = "CA tax-defaulted auction (Cal. Rev. & Tax. Code § 3707; 0-day post-sale redemption)";
      }
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: "confirmed_zero",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: label,
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "unmodeled",
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: `${st} tax sale redemption depends on lien/deed stage (unmodeled)`,
    };
  }

  // Group E: Dual-track (AZ, NV, WA, ID, MT, OR, UT)
  if (st === "AZ") {
    if (isTaxSale) {
      return {
        stateRedemptionDays: 1095,
        stateRedemptionBasis: "statutory_baseline",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "AZ 3-year tax lien redemption (A.R.S. § 42-18153)",
      };
    }
    if (isJudicial) {
      return {
        stateRedemptionDays: 180,
        stateRedemptionBasis: "statutory_baseline",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "AZ 6-month judicial foreclosure redemption (A.R.S. § 12-1282)",
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "confirmed_zero",
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: "AZ non-judicial trustee sale under deed of trust (A.R.S. § 33-807; 0-day post-sale redemption)",
    };
  }
  if (st === "NV") {
    if (isJudicial) {
      return {
        stateRedemptionDays: 365,
        stateRedemptionBasis: "statutory_baseline",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "NV 1-year judicial foreclosure redemption (NRS 21.210)",
      };
    }
    if (!isTaxSale) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: "confirmed_zero",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "NV non-judicial deed of trust trustee sale (NRS 107.080; 0-day post-sale redemption)",
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "unmodeled",
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: "NV tax sale redemption depends on county delinquent tax posture (unmodeled)",
    };
  }
  if (st === "WA") {
    if (isTaxSale) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: "confirmed_zero",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "WA tax foreclosure judgment sale (RCW 84.64.120; 0-day post-deed redemption)",
      };
    }
    if (isJudicial) {
      return {
        stateRedemptionDays: 365,
        stateRedemptionBasis: "statutory_baseline",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: "WA 1-year judicial foreclosure redemption (RCW 6.23.020)",
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "confirmed_zero",
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: "WA non-judicial trustee sale under deed of trust (RCW 61.24.040; 0-day post-sale redemption)",
    };
  }
  if (st in GROUP_E_DUAL_TRACK_JUDICIAL) {
    if (isJudicial) {
      return {
        stateRedemptionDays: GROUP_E_DUAL_TRACK_JUDICIAL[st].days,
        stateRedemptionBasis: "statutory_baseline",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: GROUP_E_DUAL_TRACK_JUDICIAL[st].label,
      };
    }
    if (isTrustee) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: "confirmed_zero",
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: `${st} non-judicial trust deed sale (0-day post-sale redemption)`,
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: "unmodeled",
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: `${st} post-sale redemption depends on whether sale is judicial (statutory redemption) or non-judicial trust deed (0-day)`,
    };
  }

  // Group F: AR, KY, NM, ND, SD & unknown state codes
  return {
    stateRedemptionDays: 0,
    stateRedemptionBasis: "unmodeled",
    redemptionWindowUnmodeled: true,
    stateRedemptionLabel: GROUP_F_UNMODELED_LABELS[st] || "State statutory redemption window unmodeled for this jurisdiction",
  };
}

export function computeStatutoryDeadlinesAndCarry(params: {
  saleDate?: string | null;
  state?: string | null;
  source?: string | null;
  saleType?: string | null;
  distressType?: string | null;
  auctionProgram?: string | null;
  program?: string | null;
  notes?: string | null;
  isTaxSale?: boolean | null;
  isHomestead?: boolean;
  purchasePrice?: number | string | null;
  redemptionDays?: number | null;
  hasIrsLien?: boolean;
  seniorLienWarning?: string | null;
  redemptionWarning?: string | null;
  marketValue?: number | string | null;
  taxAssessedValue?: number | string | null;
  annualCostOfCapitalPct?: number;
  effectiveTaxRatePct?: number;
  insuranceBaseRatePer1000?: number;
  estimatedPropertyTaxCarry?: number | null;
  estimatedInsuranceCarry?: number | null;
  totalHoldingCostCarry?: number | null;
  monthlyHoldingCost?: number | null;
  computedAt?: string;
}): StatutoryDeadlinesAndCarry {
  const st = (params.state || "").trim().toUpperCase();
  const saleDateIso = params.saleDate && Number.isFinite(Date.parse(String(params.saleDate).slice(0, 10)))
    ? String(params.saleDate).slice(0, 10)
    : null;

  let objectionOrConfirmationDays = 0;
  let objectionLabel: string | null = null;
  if (st === "NC") {
    objectionOrConfirmationDays = 10;
    objectionLabel = "NC 10-day rolling upset-bid window (N.C.G.S. § 45-21.27)";
  } else if (st === "NJ") {
    objectionOrConfirmationDays = 10;
    objectionLabel = "NJ 10-day sheriff deed objection / redemption window (R. 4:65-5)";
  } else if (st === "FL") {
    objectionOrConfirmationDays = 10;
    objectionLabel = "FL 10-day Certificate of Title objection window (Fla. Stat. § 45.031(5))";
  } else if (st === "OH") {
    objectionOrConfirmationDays = 30;
    objectionLabel = "OH 30-day court confirmation & deed delivery window (ORC § 2329.31)";
  } else if (st === "CA") {
    objectionOrConfirmationDays = 45;
    objectionLabel = "CA 45-day post-sale eligible bidder intent & upset period (Cal. Civ. Code § 2924m / SB 1079)";
  } else if (st === "IL") {
    objectionOrConfirmationDays = 30;
    objectionLabel = "IL 30-day court confirmation of judicial sale (735 ILCS 5/15-1508)";
  } else if (st === "NY") {
    objectionOrConfirmationDays = 30;
    objectionLabel = "NY 30-day referee report of sale & deed delivery (RPAPL § 1354)";
  } else if (st === "MI") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "MI non-judicial foreclosure by advertisement (MCL § 600.3201; post-sale redemption governs lockup)";
  } else if (st === "NV") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "NV non-judicial deed of trust trustee sale (NRS 107.080; 0-day post-sale redemption)";
  } else if (st === "TX") {
    const isTax = isTaxSaleContext(params);
    if (isTax) {
      objectionOrConfirmationDays = 20;
      objectionLabel = "TX 20-day constable deed processing & confirmation period (Tex. Tax Code § 34.01)";
    } else {
      objectionOrConfirmationDays = 0;
      objectionLabel = "TX non-judicial deed of trust sale (Tex. Prop. Code § 51.002; title passes upon deed delivery)";
    }
  } else if (st === "GA") {
    const isTax = isTaxSaleContext(params);
    if (isTax) {
      objectionOrConfirmationDays = 30;
      objectionLabel = "GA 30-day tax deed execution & recording window (O.C.G.A. § 48-4-40 1-yr redemption applies)";
    } else {
      objectionOrConfirmationDays = 0;
      objectionLabel = "GA non-judicial foreclosure under power of sale (O.C.G.A. § 44-14-162; 0-day post-sale redemption)";
    }
  } else if (st === "TN") {
    const isTax = isTaxSaleContext(params);
    if (isTax) {
      objectionOrConfirmationDays = 30;
      objectionLabel = "TN 30-day chancery court decree of confirmation window (T.C.A. § 67-5-2701 1-yr redemption applies)";
    } else {
      objectionOrConfirmationDays = 0;
      objectionLabel = "TN non-judicial deed of trust foreclosure under power of sale (T.C.A. § 35-5-101; 0-day redemption)";
    }
  } else if (st === "WA") {
    const isTax = isTaxSaleContext(params);
    if (isTax) {
      objectionOrConfirmationDays = 30;
      objectionLabel = "WA 30-day tax foreclosure judgment appeal window (RCW 84.64.120; 0-day post-deed redemption)";
    } else {
      objectionOrConfirmationDays = 0;
      objectionLabel = "WA non-judicial trustee sale under deed of trust (RCW 61.24.040; 0-day post-sale redemption)";
    }
  } else if (st === "MD") {
    const isTax = isTaxSaleContext(params);
    if (isTax) {
      objectionOrConfirmationDays = 30;
      objectionLabel = "MD 30-day tax certificate issuance window (Md. Code Tax-Prop. § 14-827 6-month redemption applies)";
    } else {
      objectionOrConfirmationDays = 30;
      objectionLabel = "MD 30-day circuit court order of ratification window (Md. Rule 14-215)";
    }
  } else if (st === "SC") {
    objectionOrConfirmationDays = 30;
    objectionLabel = "SC 30-day court confirmation & upset-bid window (S.C. Code Ann. § 15-39-720)";
  } else if (st === "VA") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "VA non-judicial deed of trust foreclosure (Va. Code Ann. § 55.1-320; 0-day post-sale redemption)";
  } else if (st === "IN") {
    objectionOrConfirmationDays = 30;
    objectionLabel = "IN 30-day sheriff deed execution & recording window (Ind. Code § 32-29-7-3)";
  } else if (st === "MO") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "MO non-judicial trustee foreclosure (Mo. Rev. Stat. § 443.410; 0-day redemption for 3rd-party)";
  } else if (st === "AZ") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "AZ non-judicial trustee sale under deed of trust (A.R.S. § 33-807; 0-day post-sale redemption)";
  } else if (st === "AL") {
    objectionOrConfirmationDays = 0;
    objectionLabel = "AL non-judicial mortgage foreclosure (Ala. Code § 35-10-1; statutory redemption governs post-sale)";
  }

  const hasIrsLien = hasFederalIrsLienSignal(params);
  const isTaxSale = isTaxSaleContext(params);
  const suppressFederalReoStateRedemption = isFederalReoSource(params.source) && !hasIrsLien && !isTaxSale;
  const isJudicial = isJudicialForeclosureContext(params);
  const isTrustee = isNonJudicialTrusteeContext(params);
  const publishedRedemption = nonNegativeNumber(params.redemptionDays);
  const irsRedemptionDays = hasIrsLien ? 120 : 0;
  const {
    stateRedemptionDays,
    stateRedemptionBasis,
    redemptionWindowUnmodeled,
    stateRedemptionLabel,
  } = resolveStateStatutoryRedemption({
    st,
    isTaxSale,
    isJudicial,
    isTrustee,
    isHomestead: params.isHomestead,
    publishedRedemption,
    suppressFederalReoStateRedemption,
  });
  const effectiveLockupDays = Math.max(objectionOrConfirmationDays, irsRedemptionDays, stateRedemptionDays);
  const annualCostOfCapitalPct = nonNegativeNumber(params.annualCostOfCapitalPct) ?? 10;
  const price = positiveNumber(params.purchasePrice);
  const estimatedCarryCost = price !== null && effectiveLockupDays > 0
    ? Math.round(price * (annualCostOfCapitalPct / 100) * (effectiveLockupDays / 365))
    : null;

  const effTaxRate = params.effectiveTaxRatePct !== undefined
    ? (nonNegativeNumber(params.effectiveTaxRatePct) ?? 0) / 100
    : (EFFECTIVE_TAX_RATE_BY_STATE[st] ?? DEFAULT_NATIONAL_TAX_RATE);
  const insRatePer1000 = params.insuranceBaseRatePer1000 !== undefined
    ? (nonNegativeNumber(params.insuranceBaseRatePer1000) ?? 0)
    : (INSURANCE_BASE_RATE_PER_1000[st] ?? DEFAULT_NATIONAL_INSURANCE_RATE_PER_1000);

  const taxBasis = positiveNumber(params.taxAssessedValue) ?? positiveNumber(params.marketValue) ?? price;
  const estimatedPropertyTaxCarry = taxBasis !== null && effectiveLockupDays > 0
    ? Math.round(taxBasis * effTaxRate * (effectiveLockupDays / 365))
    : null;
  const estimatedInsuranceCarry = price !== null && effectiveLockupDays > 0
    ? Math.round(price * (insRatePer1000 / 1000) * (effectiveLockupDays / 365))
    : null;
  const totalHoldingCostCarry = estimatedCarryCost !== null
    ? estimatedCarryCost + (estimatedPropertyTaxCarry ?? 0) + (estimatedInsuranceCarry ?? 0)
    : null;
  const monthlyHoldingCost = price !== null ? Math.round(price * (annualCostOfCapitalPct / 100 / 12) + ((taxBasis ?? price) * (effTaxRate / 12)) + price * (insRatePer1000 / 1000 / 12)) : null;


  return {
    saleDateIso,
    objectionOrConfirmationDays,
    objectionLabel,
    objectionDeadline: addDaysIso(saleDateIso, objectionOrConfirmationDays),
    irsRedemptionDays,
    irsRedemptionDeadline: addDaysIso(saleDateIso, irsRedemptionDays),
    stateRedemptionDays,
    stateRedemptionDeadline: addDaysIso(saleDateIso, stateRedemptionDays),
    effectiveLockupDays,
    estimatedCarryCost,
    effectiveTaxRatePct: Number((effTaxRate * 100).toFixed(2)),
    insuranceBaseRatePer1000: insRatePer1000,
    estimatedPropertyTaxCarry,
    estimatedInsuranceCarry,
    totalHoldingCostCarry,
    monthlyHoldingCost,
    annualCostOfCapitalPct,
    redemptionWindowUnmodeled,
    stateRedemptionBasis,
    stateRedemptionLabel,
    ...(params.computedAt ? { computedAt: params.computedAt } : {}),
  };
}

export interface LienWaterfallItem {
  id: string;
  name: string;
  type: "super_priority_tax" | "first_mortgage" | "second_mortgage" | "heloc" | "hoa_assessment" | "mechanic_lien" | "judgment_creditor" | "tax_deed" | "other";
  amount: number;
  seniority: number;
  isForeclosingLien: boolean;
  status: "survives_against_purchaser" | "satisfied_from_proceeds" | "partially_satisfied_from_proceeds" | "extinguished_unpaid";
  amountPaidFromProceeds: number;
  remainingBalanceAgainstProperty: number;
}

export interface LienWaterfallResult {
  winningBidAmount: number;
  totalSurvivingDebtOnProperty: number | null;
  totalEffectiveAcquisitionCost: number | null;
  surplusProceedsToBorrower: number | null;
  knownSurvivingDebtOnProperty: number;
  unknownReasons: string[];
  complete: boolean;
  distributionComplete: boolean;
  items: LienWaterfallItem[];
  criticalAlert: string | null;
  summary: string;
}

export function computeLienWaterfall(params: {
  winningBid: number;
  foreclosingLienType: "unknown" | "first_mortgage" | "second_mortgage" | "heloc" | "hoa_assessment" | "tax_deed" | "mechanic_lien";
  foreclosingLienAmount?: number | null;
  delinquentTaxesAmount?: number | null;
  seniorMortgageAmount?: number | null;
  subordinateLiens?: Array<{ name: string; amount: number; type?: string }>;
  state?: string;
  hoaSuperPriorityForeclosure?: boolean;
}): LienWaterfallResult {
  const winningBid = Math.max(0, Number(params.winningBid) || 0);
  const balance = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const foreclosingBalance = balance(params.foreclosingLienAmount);
  const foreclosingAmount = foreclosingBalance ?? 0;
  const taxBalance = balance(params.delinquentTaxesAmount);
  const seniorBalance = balance(params.seniorMortgageAmount);
  const delinquentTaxes = taxBalance ?? 0; // Internal subtotal only; unknown totals are withheld below.
  const stateCode = String(params.state || "").trim().toUpperCase();
  const isNvHoaSuperPriority =
    params.foreclosingLienType === "hoa_assessment" &&
    stateCode === "NV" &&
    params.hoaSuperPriorityForeclosure !== false;
  const seniorMortgage = params.foreclosingLienType === "first_mortgage" ? foreclosingAmount : seniorBalance ?? 0;
  const isTaxDeedForeclosure = params.foreclosingLienType === "tax_deed";
  const isJuniorForeclosure = params.foreclosingLienType === "second_mortgage" ||
    params.foreclosingLienType === "heloc" ||
    (params.foreclosingLienType === "hoa_assessment" && !isNvHoaSuperPriority) ||
    params.foreclosingLienType === "mechanic_lien";

  const items: LienWaterfallItem[] = [];
  let availableProceeds = winningBid;
  let totalSurvivingDebt = 0;
  const unknownReasons: string[] = [];
  if (params.foreclosingLienType === "unknown") unknownReasons.push("Foreclosing lien priority has not been established.");
  if (isJuniorForeclosure && seniorBalance === null) unknownReasons.push("The surviving senior mortgage balance is unknown.");
  if (taxBalance === null) unknownReasons.push("Delinquent property taxes have not been supplied.");
  // A supplied foreclosing tax-deed balance that does not match the delinquent-tax
  // figure is dropped by the waterfall below (the `delinquentTaxes === 0` guard).
  // Silently discarding it while declaring the distribution complete is dishonest:
  // the two inputs may be the same debt, but if they differ we cannot reconcile them.
  if (isTaxDeedForeclosure && foreclosingAmount > 0 && delinquentTaxes > 0 && foreclosingAmount !== delinquentTaxes) {
    unknownReasons.push("The foreclosing tax-deed balance does not match the supplied delinquent-tax figure; the two cannot be reconciled, so the distribution is incomplete.");
  }
  let criticalAlert: string | null = unknownReasons.length ? unknownReasons.join(" ") : null;

  if (delinquentTaxes > 0) {
    const paidTaxes = Math.min(availableProceeds, delinquentTaxes);
    availableProceeds -= paidTaxes;
    const remainingTaxes = delinquentTaxes - paidTaxes;
    if (remainingTaxes > 0) {
      totalSurvivingDebt += remainingTaxes;
    }
    items.push({
      id: "tax-lien-01",
      name: "Ad Valorem County/Municipal Real Property Taxes",
      type: "super_priority_tax",
      amount: delinquentTaxes,
      seniority: 1,
      isForeclosingLien: params.foreclosingLienType === "tax_deed",
      status: remainingTaxes > 0 ? "survives_against_purchaser" : "satisfied_from_proceeds",
      amountPaidFromProceeds: paidTaxes,
      remainingBalanceAgainstProperty: remainingTaxes,
    });
  }

  if (isNvHoaSuperPriority) {
    if (foreclosingAmount > 0) {
      const paidHoa = Math.min(availableProceeds, foreclosingAmount);
      availableProceeds -= paidHoa;
      const unpaidHoa = foreclosingAmount - paidHoa;
      items.push({
        id: "foreclosing-nv-hoa-01",
        name: "Foreclosing HOA Super-Priority Lien (NV NRS 116.3116)",
        type: "hoa_assessment",
        amount: foreclosingAmount,
        seniority: 2,
        isForeclosingLien: true,
        status: unpaidHoa === 0 ? "satisfied_from_proceeds" : "partially_satisfied_from_proceeds",
        amountPaidFromProceeds: paidHoa,
        remainingBalanceAgainstProperty: 0,
      });
    }
    if (seniorMortgage > 0) {
      const paidSenior = Math.min(availableProceeds, seniorMortgage);
      availableProceeds -= paidSenior;
      const unpaidSenior = seniorMortgage - paidSenior;
      items.push({
        id: "extinguished-senior-mtg-01",
        name: "Prior First Mortgage (Extinguished by NV NRS 116.3116)",
        type: "first_mortgage",
        amount: seniorMortgage,
        seniority: 3,
        isForeclosingLien: false,
        status: unpaidSenior === 0 ? "satisfied_from_proceeds" : (paidSenior > 0 ? "partially_satisfied_from_proceeds" : "extinguished_unpaid"),
        amountPaidFromProceeds: paidSenior,
        remainingBalanceAgainstProperty: 0,
      });
    }
  } else if (isTaxDeedForeclosure) {
    if (foreclosingAmount > 0 && delinquentTaxes === 0) {
      const paidTaxDeed = Math.min(availableProceeds, foreclosingAmount);
      availableProceeds -= paidTaxDeed;
      const unpaidTaxDeed = foreclosingAmount - paidTaxDeed;
      items.push({
        id: "foreclosing-tax-01",
        name: "Foreclosing Delinquent Property Tax Lien",
        type: "super_priority_tax",
        amount: foreclosingAmount,
        seniority: 1,
        isForeclosingLien: true,
        status: unpaidTaxDeed === 0 ? "satisfied_from_proceeds" : "partially_satisfied_from_proceeds",
        amountPaidFromProceeds: paidTaxDeed,
        remainingBalanceAgainstProperty: 0,
      });
    }
    if (seniorMortgage > 0) {
      const paidSenior = Math.min(availableProceeds, seniorMortgage);
      availableProceeds -= paidSenior;
      const unpaidSenior = seniorMortgage - paidSenior;
      items.push({
        id: "extinguished-senior-mtg-01",
        name: "Prior First Mortgage (Subordinate to Property Tax Lien)",
        type: "first_mortgage",
        amount: seniorMortgage,
        seniority: 2,
        isForeclosingLien: false,
        status: unpaidSenior === 0 ? "satisfied_from_proceeds" : (paidSenior > 0 ? "partially_satisfied_from_proceeds" : "extinguished_unpaid"),
        amountPaidFromProceeds: paidSenior,
        remainingBalanceAgainstProperty: 0,
      });
    }
  } else if (seniorMortgage > 0) {
    if (isJuniorForeclosure) {
      totalSurvivingDebt += seniorMortgage;
      criticalAlert = `CRITICAL WARNING: Junior ${params.foreclosingLienType.replace("_", " ").toUpperCase()} foreclosure. The senior 1st mortgage ($${seniorMortgage.toLocaleString()}) SURVIVES against the purchaser! Your true effective acquisition cost is your bid plus this surviving senior mortgage.`;
      items.push({
        id: "senior-mtg-01",
        name: "Senior First Mortgage / Deed of Trust",
        type: "first_mortgage",
        amount: seniorMortgage,
        seniority: 2,
        isForeclosingLien: false,
        status: "survives_against_purchaser",
        amountPaidFromProceeds: 0,
        remainingBalanceAgainstProperty: seniorMortgage,
      });
    } else {
      const paidSenior = Math.min(availableProceeds, seniorMortgage);
      availableProceeds -= paidSenior;
      const unpaidSenior = seniorMortgage - paidSenior;
      items.push({
        id: "foreclosing-mtg-01",
        name: "Foreclosing First Mortgage (Senior Deed of Trust)",
        type: "first_mortgage",
        amount: seniorMortgage,
        seniority: 2,
        isForeclosingLien: true,
        status: unpaidSenior === 0 ? "satisfied_from_proceeds" : "partially_satisfied_from_proceeds",
        amountPaidFromProceeds: paidSenior,
        remainingBalanceAgainstProperty: 0,
      });
    }
  }

  if (isJuniorForeclosure && foreclosingAmount > 0) {
    const paidForeclosing = Math.min(availableProceeds, foreclosingAmount);
    availableProceeds -= paidForeclosing;
    const unpaidForeclosing = foreclosingAmount - paidForeclosing;
    items.push({
      id: "foreclosing-lien-01",
      name: `Foreclosing Lien (${params.foreclosingLienType.replace("_", " ").toUpperCase()})`,
      type: params.foreclosingLienType === "unknown" ? "other" : params.foreclosingLienType,
      amount: foreclosingAmount,
      seniority: 3,
      isForeclosingLien: true,
      status: unpaidForeclosing === 0 ? "satisfied_from_proceeds" : "partially_satisfied_from_proceeds",
      amountPaidFromProceeds: paidForeclosing,
      remainingBalanceAgainstProperty: 0,
    });
  }

  if (Array.isArray(params.subordinateLiens) && params.subordinateLiens.length > 0) {
    params.subordinateLiens.forEach((sub, idx) => {
      const subAmount = Math.max(0, Number(sub.amount) || 0);
      const paidSub = Math.min(availableProceeds, subAmount);
      availableProceeds -= paidSub;
      const unpaidSub = subAmount - paidSub;
      items.push({
        id: `subordinate-lien-${idx + 1}`,
        name: sub.name || `Subordinate Lien #${idx + 1}`,
        type: (sub.type as LienWaterfallItem["type"]) || "second_mortgage",
        amount: subAmount,
        seniority: 4 + idx,
        isForeclosingLien: false,
        status: unpaidSub === 0 ? "satisfied_from_proceeds" : (paidSub > 0 ? "partially_satisfied_from_proceeds" : "extinguished_unpaid"),
        amountPaidFromProceeds: paidSub,
        remainingBalanceAgainstProperty: 0,
      });
    });
  }

  const complete = unknownReasons.length === 0;
  const distributionComplete = complete && foreclosingBalance !== null && (!isNvHoaSuperPriority || availableProceeds === 0 || seniorBalance !== null);
  const surplusProceedsToBorrower = distributionComplete ? availableProceeds : null;
  const totalEffectiveAcquisitionCost = complete ? winningBid + totalSurvivingDebt : null;

  const summary = !complete
    ? `Incomplete scenario: ${unknownReasons.join(" ")} A complete acquisition cost and surplus cannot be calculated. Known surviving debt subtotal: $${totalSurvivingDebt.toLocaleString()}.`
    : totalSurvivingDebt > 0
    ? `Winning bid of $${winningBid.toLocaleString()} leaves $${totalSurvivingDebt.toLocaleString()} in surviving priority debt on the property. Scenario acquisition cost: $${totalEffectiveAcquisitionCost!.toLocaleString()}.`
    : `No surviving debt in the supplied scenario balances. This calculation does not establish clear title or verify that all liens have been identified.${(surplusProceedsToBorrower ?? 0) > 0 ? ` Modeled surplus proceeds: $${surplusProceedsToBorrower!.toLocaleString()}.` : ""}`;

  return {
    winningBidAmount: winningBid,
    totalSurvivingDebtOnProperty: complete ? totalSurvivingDebt : null,
    knownSurvivingDebtOnProperty: totalSurvivingDebt,
    unknownReasons,
    complete,
    distributionComplete,
    totalEffectiveAcquisitionCost,
    surplusProceedsToBorrower,
    items,
    criticalAlert,
    summary,
  };
}


// ============================================================================
// CONSTITUTIONAL SURPLUS ENGINE (Tyler v. Hennepin / Pung v. Isabella)
// ============================================================================

export interface ConstitutionalSurplusResult {
  bidAmount: number | null;
  taxDebtAmount: number | null;
  estimatedSurplus: number | null;
  effectiveSurplusRatio: number | null;
  doctrine: "Tyler_v_Hennepin_2023_Pung_v_Isabella_2026";
  status: "surplus_likely" | "no_surplus_underwater" | "indeterminate_inputs";
  statutoryDisclaimer: string;
  explanation: string;
}

export function computeConstitutionalSurplus(params: {
  openingBid?: number | string | null;
  judgmentDebt?: number | string | null;
  adminFeeRatePct?: number | string | null;
  state?: string | null;
} = {}): ConstitutionalSurplusResult {
  const bidAmount = positiveNumber(params.openingBid);
  const taxDebtAmount = positiveNumber(params.judgmentDebt);
  const adminFeeRate = nonNegativeNumber(params.adminFeeRatePct) ?? 10;

  const statutoryDisclaimer =
    "Per Tyler v. Hennepin County (2023) and Pung v. Isabella County (2026), excess auction proceeds above delinquent tax debt, interest, and statutory administrative costs belong to the prior owner. Taxing jurisdictions cannot retain surplus equity. Claim procedures and response windows vary by state.";

  if (bidAmount === null || taxDebtAmount === null) {
    return {
      bidAmount,
      taxDebtAmount,
      estimatedSurplus: null,
      effectiveSurplusRatio: null,
      doctrine: "Tyler_v_Hennepin_2023_Pung_v_Isabella_2026",
      status: "indeterminate_inputs",
      statutoryDisclaimer,
      explanation: "Surplus proceeds cannot be determined without both a verified bid/sale price and the explicit delinquent debt amount.",
    };
  }

  if (bidAmount <= taxDebtAmount) {
    return {
      bidAmount,
      taxDebtAmount,
      estimatedSurplus: 0,
      effectiveSurplusRatio: 0,
      doctrine: "Tyler_v_Hennepin_2023_Pung_v_Isabella_2026",
      status: "no_surplus_underwater",
      statutoryDisclaimer,
      explanation: `Bid ($${bidAmount.toLocaleString()}) does not exceed delinquent tax debt ($${taxDebtAmount.toLocaleString()}). No surplus proceeds are generated.`,
    };
  }

  const rawDifference = bidAmount - taxDebtAmount;
  const allowableFee = Math.round((rawDifference * adminFeeRate) / 100);
  const estimatedSurplus = Math.max(0, rawDifference - allowableFee);
  const effectiveSurplusRatio = Number((estimatedSurplus / bidAmount).toFixed(4));

  return {
    bidAmount,
    taxDebtAmount,
    estimatedSurplus,
    effectiveSurplusRatio,
    doctrine: "Tyler_v_Hennepin_2023_Pung_v_Isabella_2026",
    status: "surplus_likely",
    statutoryDisclaimer,
    explanation: `Estimated constitutional surplus of $${estimatedSurplus.toLocaleString()} (after ${adminFeeRate}% administrative cost allowance of $${allowableFee.toLocaleString()}) payable to former owner.`,
  };
}

// ============================================================================
// STATE-SPECIFIC PROPERTY TAX REASSESSMENT SHOCK ENGINE
// ============================================================================

export interface StateReassessmentRule {
  state: string;
  ruleName: string;
  effectiveTaxRatePct: number;
  annualCapPct: number | null;
  resetsOnSale: boolean;
  supplementalBillExpected: boolean;
  statutoryReference: string;
  assessmentRatioPct?: number | null;
  investorEffectiveTaxRatePct?: number | null;
  investorAssessmentRatioPct?: number | null;
}

export const STATE_REASSESSMENT_RULES: Record<string, StateReassessmentRule> = Object.freeze({
  CA: {
    state: "CA",
    ruleName: "CA_PROP_13",
    effectiveTaxRatePct: 1.25,
    annualCapPct: 2,
    resetsOnSale: true,
    supplementalBillExpected: true,
    statutoryReference: "CA BOE Prop 13 (Article XIIIA); calstatepayer 2026",
  },
  TX: {
    state: "TX",
    ruleName: "TX_MARKET_RESET",
    effectiveTaxRatePct: 1.70,
    annualCapPct: 20,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "TX Comptroller Property Tax Assistance; Tax Code §23.231",
  },
  FL: {
    state: "FL",
    ruleName: "FL_PURCHASE_RESET",
    effectiveTaxRatePct: 0.89,
    annualCapPct: 10,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "FL Dept. of Revenue; §193.1554 non-homestead cap",
  },
  NJ: {
    state: "NJ",
    ruleName: "NJ_RESET",
    effectiveTaxRatePct: 2.23,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: true,
    statutoryReference: "NJ Treasury Division of Taxation; municipal revaluation cycles",
  },
  NY: {
    state: "NY",
    ruleName: "NY_RESET",
    effectiveTaxRatePct: 1.40,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "NY ORPTS; STAR exemption owner-occupied only",
  },
  IL: {
    state: "IL",
    ruleName: "IL_RESET",
    effectiveTaxRatePct: 2.10,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "IL Dept. of Revenue; fair market value reassessment on sale",
  },
  OH: {
    state: "OH",
    ruleName: "OH_TRIENNIAL_UPDATE",
    effectiveTaxRatePct: 1.52,
    assessmentRatioPct: 35,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "Ohio Rev. Code § 5713.03: County Auditor establishes taxable value at 35% of true value in money; triennial update",
  },
  PA: {
    state: "PA",
    ruleName: "PA_COMMON_LEVEL_RATIO",
    effectiveTaxRatePct: 1.49,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "72 P.S. § 5452.1a & STEB annual county CLR: Common Level Ratio (CLR) applies",
  },
  GA: {
    state: "GA",
    ruleName: "GA_TRANSFER_REASSESSMENT",
    effectiveTaxRatePct: 0.92,
    assessmentRatioPct: 40,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "O.C.G.A. § 48-5-7 (40% statutory assessment ratio); reassessment upon arm's-length transfer under O.C.G.A. § 48-5-2",
  },
  MI: {
    state: "MI",
    ruleName: "MI_PROPOSAL_A_UNCAPPING",
    effectiveTaxRatePct: 1.48,
    assessmentRatioPct: 50,
    annualCapPct: 5,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "MCL § 211.27a: Headlee Amendment & Proposal A uncapping (Taxable value uncaps to State Equalized Value (50% true cash value) in year following transfer)",
  },
  WA: {
    state: "WA",
    ruleName: "WA_ANNUAL_REVALUATION",
    effectiveTaxRatePct: 0.94,
    assessmentRatioPct: 100,
    annualCapPct: 1,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "RCW 84.41.030: Physical inspection cycle and annual market adjustments (annual revaluation cycle)",
  },
  TN: {
    state: "TN",
    ruleName: "TN_PERIODIC_REAPPRAISAL",
    effectiveTaxRatePct: 0.66,
    assessmentRatioPct: 25,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "T.C.A. § 67-5-801 (25% statutory assessment ratio for residential real property; 4-to-6 year reappraisal cycles under § 67-5-1601)",
  },
  MD: {
    state: "MD",
    ruleName: "MD_TRIENNIAL_CYCLE",
    effectiveTaxRatePct: 1.05,
    assessmentRatioPct: 100,
    annualCapPct: 10,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "Md. Code Tax-Prop. § 8-103 (triennial reassessment cycle; Homestead Tax Credit cap resets upon transfer)",
  },
  AZ: {
    state: "AZ",
    ruleName: "AZ_CLASS_3_RESIDENTIAL",
    effectiveTaxRatePct: 0.63,
    assessmentRatioPct: 10,
    annualCapPct: 5,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "A.R.S. § 42-12003 Class 3 residential (10% statutory assessment ratio; 5% LPV growth cap under A.R.S. § 42-13301)",
  },
  NC: {
    state: "NC",
    ruleName: "NC_OCTENNIAL_REVALUATION",
    effectiveTaxRatePct: 0.78,
    assessmentRatioPct: 100,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "N.C.G.S. § 105-286 (octennial revaluation schedule)",
  },
  SC: {
    state: "SC",
    ruleName: "SC_DUAL_RATIO_TRANSFER",
    effectiveTaxRatePct: 0.57,
    investorEffectiveTaxRatePct: 0.85,
    assessmentRatioPct: 4,
    investorAssessmentRatioPct: 6,
    annualCapPct: 15,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "S.C. Code Ann. § 12-43-220: 4% legal residence vs 6% investor assessment ratio (Investor purchase from homeowner triggers 50% assessment ratio surge from 4% to 6%)",
  },
  CO: {
    state: "CO",
    ruleName: "CO_BIENNIAL_REASSESSMENT",
    effectiveTaxRatePct: 0.51,
    assessmentRatioPct: 6.7,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "Colo. Rev. Stat. § 39-1-104.2 (6.7% residential assessment rate)",
  },
  VA: {
    state: "VA",
    ruleName: "VA_FAIR_MARKET_VALUE",
    effectiveTaxRatePct: 0.82,
    assessmentRatioPct: 100,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "Va. Code § 58.1-3201: 100% fair market value assessment (annual or biennial reassessment)",
  },
  DEFAULT: {
    state: "US",
    ruleName: "NATIONAL_MEDIAN_TRANSFER",
    effectiveTaxRatePct: 1.15,
    annualCapPct: null,
    resetsOnSale: true,
    supplementalBillExpected: false,
    statutoryReference: "U.S. Census Bureau ACS 5-Year National Median Real Estate Tax Rate",
  },
});

export interface ReassessmentShockResult {
  purchasePrice: number | null;
  state: string;
  priorAnnualTax: number | null;
  reassessedAnnualTax: number | null;
  annualTaxShock: number | null;
  monthlyTaxShock: number | null;
  supplementalBillEstimate: number | null;
  rule: StateReassessmentRule;
  explanation: string;
  effectiveRatePct?: number;
  isInvestor?: boolean;
}

export function computeReassessmentShock(params: {
  purchasePrice?: number | string | null;
  state?: string | null;
  priorAnnualTax?: number | string | null;
  overrideTaxRatePct?: number | string | null;
  isInvestor?: boolean | null;
} = {}): ReassessmentShockResult {
  const purchasePrice = positiveNumber(params.purchasePrice);
  const stateCode = (params.state || "").trim().toUpperCase();
  const rule = STATE_REASSESSMENT_RULES[stateCode] || STATE_REASSESSMENT_RULES.DEFAULT;
  const priorAnnualTax = nonNegativeNumber(params.priorAnnualTax);
  const isInvestor = Boolean(params.isInvestor);

  let baselineRate = rule.effectiveTaxRatePct;
  if (stateCode === "SC" && isInvestor) {
    baselineRate = rule.investorEffectiveTaxRatePct ?? 0.85;
  }
  const effectiveRate = positiveNumber(params.overrideTaxRatePct) ?? baselineRate;

  if (purchasePrice === null) {
    return {
      purchasePrice: null,
      state: stateCode || "US",
      priorAnnualTax,
      reassessedAnnualTax: null,
      annualTaxShock: null,
      monthlyTaxShock: null,
      supplementalBillEstimate: null,
      rule,
      explanation: "Reassessment tax shock requires an explicit purchase price or winning bid assumption.",
      effectiveRatePct: effectiveRate,
      isInvestor,
    };
  }

  const reassessedAnnualTax = Math.round((purchasePrice * effectiveRate) / 100);
  const annualTaxShock = priorAnnualTax !== null ? reassessedAnnualTax - priorAnnualTax : null;
  const monthlyTaxShock = annualTaxShock !== null ? Math.round(annualTaxShock / 12) : null;
  const supplementalBillEstimate = rule.supplementalBillExpected && annualTaxShock !== null && annualTaxShock > 0
    ? Math.round((annualTaxShock / 12) * 6)
    : null;

  let explanation = `${rule.ruleName}: Purchase price ($${purchasePrice.toLocaleString()}) establishes new tax basis at ~${effectiveRate}% effective rate ($${reassessedAnnualTax.toLocaleString()}/year).`;

  if (stateCode === "MI") {
    explanation += " Proposal A uncapping to 50% SEV: Taxable value uncaps to State Equalized Value (50% true cash value) in the year following transfer under MCL § 211.27a.";
  } else if (stateCode === "SC") {
    if (isInvestor) {
      explanation += " S.C. Code Ann. § 12-43-220: 4% to 6% investor ratio adjustment applied (non-homestead investor assessment ratio of 6% vs 4% legal residence triggers 50% ratio surge).";
    } else {
      explanation += " S.C. Code Ann. § 12-43-220: 4% legal residence assessment ratio applies (investor purchases trigger 4% to 6% investor ratio adjustment).";
    }
  }

  if (priorAnnualTax !== null) {
    if (annualTaxShock! > 0) {
      explanation += ` Tax shock increase of +$${annualTaxShock!.toLocaleString()}/year (+$${monthlyTaxShock!.toLocaleString()}/mo) over prior owner bill ($${priorAnnualTax.toLocaleString()}/yr).`;
      if (supplementalBillEstimate !== null) {
        explanation += ` Estimated supplemental bill of ~$${supplementalBillEstimate.toLocaleString()} expected 3-9 months post-closing.`;
      }
    } else {
      explanation += ` Reassessed bill ($${reassessedAnnualTax.toLocaleString()}/yr) is at or below prior bill ($${priorAnnualTax.toLocaleString()}/yr).`;
    }
  }

  return {
    purchasePrice,
    state: stateCode || "US",
    priorAnnualTax,
    reassessedAnnualTax,
    annualTaxShock,
    monthlyTaxShock,
    supplementalBillEstimate,
    rule,
    explanation,
    effectiveRatePct: effectiveRate,
    isInvestor,
  };
}

// ============================================================================
// DSCR FINANCING & DEBT SERVICE COVERAGE ENGINE
// ============================================================================


export interface DscrCoverageResult {
  monthlyGrossRent: number | null;
  monthlyPitia: number | null;
  dscrRatio: number | null;
  minDscrTarget: number;
  meetsMinDscr: boolean;
  excessCashFlowMonthly: number | null;
  maxPitiaAllowedAtTarget: number | null;
  status: "qualified" | "stressed" | "deficient" | "insufficient_inputs";
  explanation: string;
}

export function computeDscrCoverage(params: {
  monthlyGrossRent?: number | string | null;
  monthlyPrincipalInterest?: number | string | null;
  monthlyReassessedTax?: number | string | null;
  monthlyInsurance?: number | string | null;
  monthlyHoa?: number | string | null;
  minDscrTarget?: number | string | null;
} = {}): DscrCoverageResult {
  const rent = positiveNumber(params.monthlyGrossRent);
  const pi = nonNegativeNumber(params.monthlyPrincipalInterest);
  const tax = nonNegativeNumber(params.monthlyReassessedTax);
  const ins = nonNegativeNumber(params.monthlyInsurance);
  const hoa = nonNegativeNumber(params.monthlyHoa) ?? 0;
  const minTarget = positiveNumber(params.minDscrTarget) ?? 1.20;

  if (rent === null || pi === null || tax === null || ins === null) {
    return {
      monthlyGrossRent: rent,
      monthlyPitia: null,
      dscrRatio: null,
      minDscrTarget: minTarget,
      meetsMinDscr: false,
      excessCashFlowMonthly: null,
      maxPitiaAllowedAtTarget: null,
      status: "insufficient_inputs",
      explanation: "DSCR calculation requires explicit qualifying rent, debt service (P&I), reassessed tax, and insurance.",
    };
  }

  const monthlyPitia = Math.round(pi + tax + ins + hoa);
  if (monthlyPitia <= 0) {
    return {
      monthlyGrossRent: rent,
      monthlyPitia: 0,
      dscrRatio: null,
      minDscrTarget: minTarget,
      meetsMinDscr: false,
      excessCashFlowMonthly: rent,
      maxPitiaAllowedAtTarget: Math.round(rent / minTarget),
      status: "insufficient_inputs",
      explanation: "PITIA must be greater than zero to compute DSCR.",
    };
  }

  const dscrRatio = Number((rent / monthlyPitia).toFixed(3));
  const meetsMinDscr = dscrRatio >= minTarget;
  const excessCashFlowMonthly = Math.round(rent - monthlyPitia);
  const maxPitiaAllowedAtTarget = Math.round(rent / minTarget);

  let status: DscrCoverageResult["status"];
  let explanation: string;

  if (dscrRatio >= minTarget) {
    status = "qualified";
    explanation = `DSCR of ${dscrRatio.toFixed(2)}x exceeds the ${minTarget.toFixed(2)}x requirement with positive monthly cash flow of $${excessCashFlowMonthly.toLocaleString()}/mo.`;
  } else if (dscrRatio >= 1.0) {
    status = "stressed";
    explanation = `DSCR of ${dscrRatio.toFixed(2)}x covers debt service but falls short of the ${minTarget.toFixed(2)}x investor guideline. Maximum permitted PITIA is $${maxPitiaAllowedAtTarget.toLocaleString()}/mo.`;
  } else {
    status = "deficient";
    explanation = `DSCR of ${dscrRatio.toFixed(2)}x is underwater (negative cash flow of $${Math.abs(excessCashFlowMonthly).toLocaleString()}/mo). PITIA exceeds gross rent.`;
  }

  return {
    monthlyGrossRent: rent,
    monthlyPitia,
    dscrRatio,
    minDscrTarget: minTarget,
    meetsMinDscr,
    excessCashFlowMonthly,
    maxPitiaAllowedAtTarget,
    status,
    explanation,
  };
}

// ============================================================================
// STRATEGY CLASSIFICATION ENGINE
// ============================================================================

export type StrategyTag = "wholesale" | "owner_occupy" | "brrrr" | "rental" | "flip";

export interface StrategyClassificationResult {
  strategies: StrategyTag[];
  equitySpreadDollars: number | null;
  equitySpreadPct: number | null;
  criteriaNotes: string[];
}

export function classifyInvestmentStrategies(params: {
  purchasePrice?: number | string | null;
  estimatedValueLow?: number | string | null;
  hasSaleDate?: boolean;
  dscrRatio?: number | null;
} = {}): StrategyClassificationResult {
  const price = positiveNumber(params.purchasePrice);
  const valLow = positiveNumber(params.estimatedValueLow);
  const hasSaleDate = Boolean(params.hasSaleDate);
  const dscr = finiteNumber(params.dscrRatio);

  if (price === null || valLow === null || valLow <= 0) {
    return {
      strategies: [],
      equitySpreadDollars: null,
      equitySpreadPct: null,
      criteriaNotes: ["Requires both purchase price and conservative valuation estimate to classify investment exit strategies."],
    };
  }

  const spreadDollars = Math.max(0, valLow - price);
  const spreadPct = Number((spreadDollars / valLow).toFixed(4));
  const strategies: StrategyTag[] = [];
  const notes: string[] = [];

  if (price <= 400000 && spreadPct >= 0.10) {
    strategies.push("owner_occupy");
    notes.push(`Owner-occupy viable: price $${price.toLocaleString()} is within affordable loan bounds with ${(spreadPct * 100).toFixed(1)}% equity spread.`);
  }

  if (spreadPct >= 0.30) {
    strategies.push("brrrr");
    notes.push(`BRRRR candidate: ${(spreadPct * 100).toFixed(1)}% discount provides substantial margin for rehab and cash-out refinancing.`);
  }

  if ((dscr !== null && dscr >= 1.20) || spreadPct >= 0.20) {
    strategies.push("rental");
    notes.push(`Rental cash-flow candidate: ${(spreadPct * 100).toFixed(1)}% equity spread${dscr ? ` and ${dscr}x DSCR` : ""}.`);
  }

  if (spreadPct >= 0.20) {
    strategies.push("wholesale");
    notes.push(`Wholesale viable: $${spreadDollars.toLocaleString()} gross spread gives ample room for assignment fee.`);
  }

  if (spreadPct >= 0.25 && hasSaleDate) {
    strategies.push("flip");
    notes.push(`Fix-and-flip viable: ${(spreadPct * 100).toFixed(1)}% equity spread with fixed auction sale date for timeline planning.`);
  }

  return {
    strategies,
    equitySpreadDollars: spreadDollars,
    equitySpreadPct: spreadPct,
    criteriaNotes: notes,
  };
}


export type RedemptionRegime =
  | "redeemable_deed_flat_penalty"
  | "redeemable_deed_or_lien_interest"
  | "post_redemption_deed";

export function getTaxInstrumentBadge(state?: string | null, regime?: RedemptionRegime | null): string {
  const st = (state || "").trim().toUpperCase();
  if (["GA", "TX", "TN"].includes(st)) return "Redeemable Tax Deed";
  if (["AZ", "MD", "SC", "IN"].includes(st)) return "Tax Lien Certificate";
  if (["FL", "MI", "WA"].includes(st)) return "Post-Redemption Fee-Simple Deed";
  if (regime === "post_redemption_deed") return "Post-Redemption Fee-Simple Deed";
  if (regime === "redeemable_deed_flat_penalty") return "Redeemable Tax Deed";
  return "Tax Lien Certificate";
}

export interface StatutoryRedemptionYield {
  purchasePrice: number;
  state: string;
  redemptionDays: number;
  statutoryRatePct: number;
  penaltyRatePct: number;
  regime: RedemptionRegime;
  legalRegime: string;
  yieldType: "penalty" | "interest";
  isFlatPenalty: boolean;
  isAnnualInterest: boolean;
  effectiveYieldPct: number;
  grossProceeds: number;
  redemptionPayout: number;
  netReturn: number;
  penaltyAmount: number;
  netStatutoryReturn: number;
  annualizedIrrPct: number;
  annualizedYieldPct: number;
  statutoryCitation: string;
  statute: string;
  redemptionPeriodLabel: string;
  instrumentBadge: string;
  /** True when the state is not specifically modeled and the generic 8%/365-day
   *  baseline was used; present as a buyer-side assumption, never a statutory fact. */
  isGenericBaseline: boolean;
}

/**
 * Calculates statutory tax sale redemption yield for investors holding tax deeds/certificates
 * during the statutory redemption period.
 *
 * Classifies statutory redemption into three distinct statutory regimes:
 *  A. redeemable_deed_flat_penalty (GA, TX, SC)
 *  B. redeemable_deed_or_lien_interest (TN, AZ, MD, IN)
 *  C. post_redemption_deed (FL, MI, WA - 0 post-sale redemption days)
 */
export function computeRedemptionYield(params: {
  purchasePrice: number | string | null;
  state?: string | null;
  redemptionDays?: number | null;
  isTaxSale?: boolean | null;
  isHomestead?: boolean | null;
}): StatutoryRedemptionYield | null {
  const price = positiveNumber(params.purchasePrice);
  if (price === null) return null;
  const st = (params.state || "").trim().toUpperCase();

  const callerPassedDays = params.redemptionDays !== undefined && params.redemptionDays !== null;
  const passedDays = callerPassedDays ? Math.max(0, Math.round(nonNegativeNumber(params.redemptionDays) ?? 0)) : null;

  let days = 365;
  let statutoryRatePct = 0;
  let regime: RedemptionRegime = "redeemable_deed_or_lien_interest";
  let yieldType: "penalty" | "interest" = "interest";
  let isFlatPenalty = false;
  let isAnnualInterest = false;
  let statutoryCitation = "Generic statutory interest baseline";
  let effectiveYieldPct = 0;

  if (st === "GA") {
    regime = "redeemable_deed_flat_penalty";
    yieldType = "penalty";
    isFlatPenalty = true;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 365;
    statutoryRatePct = days > 365 ? 40 : 20;
    effectiveYieldPct = statutoryRatePct;
    statutoryCitation = "O.C.G.A. § 48-4-42: " + (days > 365 ? "40% statutory penalty in year two" : "20% statutory penalty in year one") + " on tax deed redemption.";
  } else if (st === "TX") {
    regime = "redeemable_deed_flat_penalty";
    yieldType = "penalty";
    isFlatPenalty = true;
    isAnnualInterest = false;
    const isHomestead = Boolean(params.isHomestead || (passedDays !== null && passedDays > 365));
    if (passedDays !== null) {
      days = passedDays;
    } else if (isHomestead) {
      days = 730;
    } else {
      days = 180;
    }
    if (isHomestead) {
      statutoryRatePct = days > 365 ? 50 : 25;
      statutoryCitation = "Tex. Tax Code § 34.21(a): " + (days > 365 ? "50% statutory penalty in year two (days 366-730)" : "25% statutory penalty in year one") + " on residence homestead / agricultural land tax deed redemption.";
    } else {
      statutoryRatePct = 25;
      statutoryCitation = "Tex. Tax Code § 34.21(e): 25% flat statutory redemption penalty (180-day redemption period) on non-homestead tax deed redemption.";
    }
    effectiveYieldPct = statutoryRatePct;
  } else if (st === "SC") {
    regime = "redeemable_deed_flat_penalty";
    yieldType = "penalty";
    isFlatPenalty = true;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 365;
    if (days <= 90) {
      statutoryRatePct = 3;
    } else if (days <= 180) {
      statutoryRatePct = 6;
    } else if (days <= 270) {
      statutoryRatePct = 9;
    } else {
      statutoryRatePct = 12;
    }
    effectiveYieldPct = statutoryRatePct;
    const tierLabel = days <= 90 ? "3% Q1" : days <= 180 ? "6% Q2" : days <= 270 ? "9% Q3" : "12% Q4";
    statutoryCitation = "S.C. Code Ann. § 12-51-90: " + statutoryRatePct + "% tiered statutory penalty (" + tierLabel + ") on tax sale redemption, capped at bid amount.";
  } else if (st === "TN") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 365;
    statutoryRatePct = 12;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "T.C.A. § 67-5-2701: 12% per annum simple interest on tax sale redemption (accrues pro-rata).";
  } else if (st === "AZ") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 1095;
    statutoryRatePct = 16;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "A.R.S. § 42-18153: Up to 16% per annum simple interest bid-down rate on tax certificate redemption.";
  } else if (st === "MD") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 180;
    statutoryRatePct = 12;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "Md. Code Tax-Prop. § 14-820: 12%–20% county certificate rate on tax certificate redemption (12% baseline).";
  } else if (st === "IN") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 365;
    statutoryRatePct = days <= 180 ? 10 : 15;
    effectiveYieldPct = statutoryRatePct;
    statutoryCitation = "IC 6-1.1-25-2: 10% within 6 months, 15% thereafter on minimum bid plus 5% per annum on surplus.";
  } else if (st === "FL") {
    regime = "post_redemption_deed";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 0;
    statutoryRatePct = 0;
    effectiveYieldPct = 0;
    statutoryCitation = "Fla. Stat. § 197.542: Tax deed auction redemption expires upon clerk receiving deed payment (0-day post-sale redemption, immediate fee-simple title; 18% statutory cap under § 197.432 applies to certificate holders only).";
  } else if (st === "MI") {
    regime = "post_redemption_deed";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 0;
    statutoryRatePct = 0;
    effectiveYieldPct = 0;
    statutoryCitation = "MCL § 211.78m: County treasurer tax foreclosure auctions (redemption expires March 31 prior to auction; 0-day post-sale redemption, immediate deed).";
  } else if (st === "WA") {
    regime = "post_redemption_deed";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 0;
    statutoryRatePct = 0;
    effectiveYieldPct = 0;
    statutoryCitation = "RCW 84.64.080: County tax foreclosure deed sale (0-day post-sale redemption; immediate deed execution, 30-day appeal window under RCW 84.64.120).";
  } else if (st === "IL") {
    regime = "redeemable_deed_flat_penalty";
    yieldType = "penalty";
    isFlatPenalty = true;
    isAnnualInterest = false;
    days = passedDays !== null ? passedDays : 180;
    statutoryRatePct = 18;
    effectiveYieldPct = 18;
    statutoryCitation = "35 ILCS 200/21-355: 18% statutory penalty per 6-month period on scavenger/tax sales.";
  } else if (st === "MO") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 365;
    statutoryRatePct = 10;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "Mo. Rev. Stat. § 140.340: 10% per annum statutory interest on tax sale redemption.";
  } else if (st === "AL") {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : (params.isHomestead ? 180 : 365);
    statutoryRatePct = 12;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "Ala. Code § 40-10-122 & § 6-5-248: 12% per annum simple interest on tax/foreclosure redemption (" + (params.isHomestead ? "180-day homestead" : "1-year standard") + " window).";
  } else {
    regime = "redeemable_deed_or_lien_interest";
    yieldType = "interest";
    isFlatPenalty = false;
    isAnnualInterest = true;
    days = passedDays !== null ? passedDays : 365;
    statutoryRatePct = 8;
    effectiveYieldPct = Number(((statutoryRatePct * days) / 365).toFixed(2));
    statutoryCitation = "Generic 8% statutory interest rate baseline.";
  }

  let grossProceeds = price;
  let netReturn = 0;
  let annualizedIrrPct = 0;

  if (regime === "post_redemption_deed") {
    grossProceeds = price;
    netReturn = 0;
    annualizedIrrPct = 0;
  } else if (isFlatPenalty) {
    grossProceeds = Math.round(price * (1 + statutoryRatePct / 100));
    netReturn = grossProceeds - price;
    annualizedIrrPct = days > 0 ? Math.round(((netReturn / price) * (365 / days)) * 1000) / 10 : 0;
  } else if (st === "IN") {
    grossProceeds = Math.round(price * (1 + statutoryRatePct / 100));
    netReturn = grossProceeds - price;
    annualizedIrrPct = days > 0 ? Math.round(((netReturn / price) * (365 / days)) * 1000) / 10 : 0;
  } else {
    const grossMultiplier = 1 + (statutoryRatePct / 100) * (days / 365);
    grossProceeds = Math.round(price * grossMultiplier);
    netReturn = grossProceeds - price;
    annualizedIrrPct = days > 0 ? Math.round(((netReturn / price) * (365 / days)) * 1000) / 10 : 0;
  }

  const netStatutoryReturn = netReturn;
  const instrumentBadge = getTaxInstrumentBadge(st, regime);
  const legalRegime = regime === "redeemable_deed_flat_penalty" ? "Flat Statutory Penalty" : regime === "post_redemption_deed" ? "Immediate Deed" : "Statutory Interest";
  const redemptionPeriodLabel = regime === "post_redemption_deed" || days === 0 ? "0 Days (Immediate Deed)" : `${Math.round(days / 30)} Month${Math.round(days / 30) === 1 ? "" : "s"} (${days} Days)`;

  return {
    purchasePrice: price,
    state: st,
    redemptionDays: days,
    statutoryRatePct,
    penaltyRatePct: statutoryRatePct,
    regime,
    legalRegime,
    yieldType,
    isFlatPenalty,
    isAnnualInterest,
    effectiveYieldPct,
    grossProceeds,
    redemptionPayout: grossProceeds,
    netReturn,
    penaltyAmount: netReturn,
    netStatutoryReturn,
    annualizedIrrPct,
    annualizedYieldPct: annualizedIrrPct,
    statutoryCitation,
    statute: statutoryCitation,
    redemptionPeriodLabel,
    instrumentBadge,
    // True when the state is not specifically modeled and the generic 8% / 365-day
    // baseline was used. Callers must present this as a buyer-side assumption, never
    // as the state's actual statutory yield (zero-fabrication).
    isGenericBaseline: statutoryCitation === "Generic 8% statutory interest rate baseline.",
  };
}

