'use strict';

/**
 * server/intelligence/title-risk-engine.js
 *
 * Deterministic Statutory Title Risk & Lien Survival Arbitration Engine.
 *
 * Implements rigorous foreclosure underwriting logic:
 * 1. Senior vs Junior Lien Survival: When 2nd mortgage/HELOC/HOA forecloses,
 *    senior 1st mortgage survives the sale in full.
 * 2. Federal Tax Liens: 26 U.S.C. § 7425 25-day notice rule and 120-day IRS redemption right.
 * 3. 22-State HOA Super-Priority assessment rules (UCIOA & state statutes), including
 *    Nevada (NRS 116.3116) senior mortgage extinguishment under SFR Investments Pool 1.
 * 4. Bankruptcy Automatic Stay Analyzer under 11 U.S.C. § 362 (serial-filer 30-day expiration,
 *    zero automatic stay for 2+ prior dismissals, and 2-year in rem relief).
 * 5. 50-State Statutory Redemption & Upset Bid periods (AL, MI, NJ, NC, etc.).
 */

const {
  isTaxSaleContext,
  isJudicialForeclosureContext,
  isNonJudicialTrusteeContext,
  resolveStateStatutoryRedemption,
} = require('./statutory-redemption');
const { analyzeMunicipalViolations } = require('./municipal-liens');
const {
  HOA_SUPER_PRIORITY_RULES,
  HOA_SUPER_PRIORITY_STATES,
  evaluateHoaSuperLien,
} = require('./hoa-super-lien');
const { analyzeBankruptcyStay } = require('./bankruptcy-stay');
const { evaluateIrsNoticeRule } = require('./irs-notice');

/**
 * Classifies the foreclosing plaintiff party type
 */
function classifyPartyText(text, options = {}) {
  const allowMunicipalNameMatch = options.isPlaintiffSpan !== false;
  const combined = String(text || '').toLowerCase();
  if (!combined.trim()) return 'UNKNOWN';

  // 1a. Federal IRS Tax Lien (governed by 26 U.S.C. § 6323; does not prime prior recorded private mortgages)
  if (/(?:internal\s*revenue|\birs\b)/i.test(combined)) {
    return 'IRS_TAX_LIEN';
  }

  // 1b. Municipal or property tax authority
  const taxAuthorityPattern = allowMunicipalNameMatch
    ? /(?:county\s*treasurer|tax\s*collector|city\s*of|county\s*of|dept\s*of\s*revenue|tax\s*lien|delinquent\s*tax)/i
    : /(?:county\s*treasurer|tax\s*collector|dept\s*of\s*revenue|delinquent\s*tax\s*(?:foreclosure|sale|lien))/i;
  if (taxAuthorityPattern.test(combined)) {
    return 'TAX_AUTHORITY';
  }

  // 2. PACE Loan / Clean Energy Assessment
  if (/(?:pace\s*(?:loan|assessment|financing|lien)|clean\s*energy\s*(?:lien|assessment)|hero\s*program|ygrene|property\s*assessed\s*clean\s*energy)/i.test(combined)) {
    return 'PACE_LIEN';
  }

  // 3. Mechanic's Lien / Construction Lien / Materialman's Lien
  if (/(?:mechanic'?s?\s*lien|materialm[ae]n'?s?\s*lien|construction\s*lien|contractor'?s?\s*lien|labor\s*(?:and|&)\s*materials?|claim\s*of\s*lien)/i.test(combined)) {
    return 'MECHANICS_LIEN';
  }

  // 4. HOA / Condo Association
  if (/(?:homeowners?\s*association|condominium\s*association|\bhoa\b|condo\s*owners|master\s*association|community\s*association|property\s*owners\s*association)/i.test(combined)) {
    return 'HOA_ASSESSMENT';
  }

  // 5. Junior Mortgage / HELOC / Second Trust Deed
  const foreclosingContext = combined
    .replace(/(?:omitted|unjoined)\s+(?:junior|subordinate)\s+(?:mortgagee?|deed|lien(?:holder)?|defendant|party)/gi, '')
    .replace(/(?:extinguish(?:ing|es|ed)?|wip(?:ing|es|ed)\s+out|cut(?:ting|s)?\s+off|foreclos(?:ing|es|ed)\s+out|subject\s+to\s+(?:any\s+)?(?:non-extinguished\s+)?)\s*(?:all\s+)?(?:junior|subordinate)\s+(?:liens?|mortgages?)(?:\s+and\s+(?:junior|subordinate)\s+(?:liens?|mortgages?))?/gi, '');
  if (/(?:second\s*(?:mortgage|(?:trust\s*)?deed)|2nd\s*(?:mortgage|(?:trust\s*)?deed)|junior\s*(?:mortgage|deed|lien)|\bheloc\b|(?:home\s+)?equity\s*line|subordinate\s*(?:deed|mortgage|lien))/i.test(foreclosingContext)) {
    return 'SECOND_MORTGAGE_HELOC';
  }

  // 6. Conventional First Mortgage / Institutional Lender
  if (/(?:mortgage|bank|fannie|freddie|wells\s*fargo|jpmorgan|chase|citibank|truist|pnc|u\.?\s*s\.?\s*bank|wilmington\s+savings|wsfs|newrez|shellpoint|select\s+portfolio|\bsps\b|\bphh\b|carrington|pennymac|lakeview\s+loan|midfirst|loancare|cenlar|loan\s*service|trustee|nationstar|mr\.?\s*cooper|freedom\s+mortgage|rocket|caliber|quicken|m\s*&\s*t\s*bank|citizens\s+bank|fifth\s+third|keybank|huntington)/i.test(combined)) {
    return 'FIRST_MORTGAGE';
  }

  return 'UNKNOWN';
}

function classifyForeclosingParty(plaintiff = '', noticeText = '') {
  const fromPlaintiff = classifyPartyText(plaintiff, { isPlaintiffSpan: true });
  if (fromPlaintiff !== 'UNKNOWN') return fromPlaintiff;
  return classifyPartyText(noticeText, { isPlaintiffSpan: false });
}

/**
 * Detects presence of recorded federal tax liens under 26 U.S.C. § 7425
 */
function detectIrsFederalTaxLien(noticeText = '', options = {}) {
  const result = evaluateIrsNoticeRule({ noticeText, ...options });
  return {
    hasIrsLien: result.hasFederalTaxLien,
    hasLien: result.hasFederalTaxLien,
    redemptionDays: result.redemptionDays,
    statute: result.statutoryCitation,
    warning: result.warning,
    lienSurvivesForeclosure: result.lienSurvivesForeclosure,
    noticeTimely: result.noticeTimely,
    taxLienDischarged: result.taxLienDischarged,
  };
}

function extractInstrumentPrioritySignals(listing = '', extraNoticeText = '') {
  const isListingObject = listing && typeof listing === 'object';
  const sourceFacts = isListingObject ? (listing.provenance?.sourceFacts || {}) : {};
  const text = isListingObject
    ? [
        extraNoticeText,
        listing.raw,
        listing.rawNotice,
        listing.description,
        listing.remarks,
        listing.notes,
        sourceFacts.plaintiff,
        sourceFacts.instrumentType,
        sourceFacts.instrument,
        sourceFacts.lienType,
        sourceFacts.caseNumber,
        sourceFacts.docketNumber,
        sourceFacts.remarks,
        sourceFacts.notes,
      ].filter(Boolean).join(' ')
    : `${String(listing || '')} ${String(extraNoticeText || '')}`.trim();
  const instrumentMatch = text.match(/(?:instrument\s*(?:no\.?|#)|doc(?:ument)?\s*(?:no\.?|#))\s*([A-Za-z0-9-]{4,24})/i);
  const bookPageMatch = text.match(/(?:book|liber|volume)\s*([0-9A-Za-z]+)\s*,?\s*(?:page|folio)\s*([0-9A-Za-z]+)/i);
  const recordedDateMatch = text.match(/(?:recorded|filed)\s+(?:on\s+)?([A-Za-z]+\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/i);
  const seniorSubjectToMatch = /(?:subject\s+to\s+(?:a\s+|any\s+)?(?:(?:prior|senior|first)\s+)+(?:mortgage|deed\s+of\s+trust|lien)|senior\s+lien\s+remains)/i.test(text);
  const omittedPartyJoinderDefect = /(?:omitted\s+(?:junior\s+)?(?:lienholder|mortgagee|defendant|party)|not\s+joined\s+(?:in\s+foreclosure|as\s+a\s+party|defendant)|unjoined\s+(?:junior\s+)?(?:lienholder|mortgagee|defendant)|defective\s+joinder|failure\s+to\s+join\s+(?:junior|necessary))/i.test(text);
  const municipalSuperLienNotice = /(?:municipal\s+(?:water|sewer|utility|code|demolition|abatement)\s+(?:lien|assessment|charge)s?|water\s+(?:and|\/|&)\s*sewer\s+lien|(?:demolition|condemnation)\s+(?:lien|order|assessment)|code\s+enforcement\s+lien)/i.test(text);

  return {
    instrumentNumber: instrumentMatch ? instrumentMatch[1] : (typeof sourceFacts.instrument === 'string' && /^[A-Za-z0-9-]{4,24}$/.test(sourceFacts.instrument.trim()) ? sourceFacts.instrument.trim() : null),
    bookPage: bookPageMatch ? { book: bookPageMatch[1], page: bookPageMatch[2] } : null,
    recordedDate: recordedDateMatch ? recordedDateMatch[1] : null,
    explicitlySubjectToSeniorMortgage: seniorSubjectToMatch,
    omittedPartyJoinderDefect,
    municipalSuperLienNotice,
  };
}

/**
 * Arbitrate complete title risk profile for a foreclosure listing
 */
function arbitrateTitleRisk(listing = {}, rawNoticeText = '') {
  const sourceFacts = listing.provenance?.sourceFacts || {};
  const plaintiff = String(listing.plaintiff || listing.plaintiff_or_seller || sourceFacts.plaintiff || '');
  const state = listing.state ? String(listing.state).trim().toUpperCase() : null;
  const sourceFactsText = [
    sourceFacts.plaintiff,
    sourceFacts.instrumentType,
    sourceFacts.instrument,
    sourceFacts.lienType,
    sourceFacts.caseNumber,
    sourceFacts.docketNumber,
    sourceFacts.remarks,
    sourceFacts.notes,
  ].filter(Boolean).join(' ');
  const notice = `${rawNoticeText} ${listing.raw || ''} ${listing.rawNotice || ''} ${listing.description || ''} ${listing.remarks || ''} ${listing.notes || ''} ${sourceFactsText}`;

  const partyType = classifyForeclosingParty(plaintiff, notice);
  const instrumentSignals = extractInstrumentPrioritySignals(listing, notice);
  const irsNoticeEval = evaluateIrsNoticeRule({
    hasFederalTaxLien: listing.hasIrsLien ?? listing.hasFederalTaxLien ?? (partyType === 'IRS_TAX_LIEN' || /(?:internal\s*revenue|\birs\b|federal\s*tax\s*lien)/i.test(notice)),
    saleDate: listing.saleDate,
    irsNoticeDate: listing.irsNoticeDate,
    noticeProvided: listing.irsNoticeProvided ?? listing.irsNoticeGiven,
    noticeMethod: listing.irsNoticeMethod,
    noticeText: notice,
  });
  const reoDispositionSources = new Set(['hud', 'fannie', 'freddie', 'va', 'fdic', 'treasury', 'irs', 'gsa', 'landbank', 'usda']);
  const sourceKey = String(listing.source || '').trim().toLowerCase();
  const programKey = String(listing.auctionProgram || '').trim().toLowerCase();
  const isPostForeclosureReo = listing.distressStage === 'reo'
    || (reoDispositionSources.has(sourceKey) && sourceKey !== 'irs')
    || (sourceKey === 'servicelink' && ['traditional', 'reo', 'hud reo', 'bank owned'].includes(programKey));
  const redemptionResolved = isPostForeclosureReo && !irsNoticeEval.hasFederalTaxLien
    ? {
        stateRedemptionDays: 0,
        stateRedemptionBasis: 'confirmed_zero',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'Post-foreclosure REO / direct disposition (former-owner foreclosure redemption extinguished)',
      }
    : resolveStateStatutoryRedemption({
        st: state,
        isTaxSale: isTaxSaleContext(listing),
        isJudicial: isJudicialForeclosureContext(listing),
        isTrustee: isNonJudicialTrusteeContext(listing),
        isHomestead: listing.isHomestead,
        publishedRedemption: listing.redemptionDays,
        suppressFederalReoStateRedemption: isPostForeclosureReo && !irsNoticeEval.hasFederalTaxLien,
      }, { defaultAlabamaHomestead: true });
  const OBJECTION_OR_UPSET_WINDOWS = {
    NJ: { days: 10, label: 'NJ 10-day sheriff sale objection period (N.J. Ct. R. 4:65-5)' },
    NC: { days: 10, label: 'NC 10-day upset bid window (N.C.G.S. § 45-21.27)' },
  };
  const lockupFallback = (!isPostForeclosureReo && !isTaxSaleContext(listing) && redemptionResolved.stateRedemptionDays === 0)
    ? OBJECTION_OR_UPSET_WINDOWS[state] || null
    : null;
  const redemptionRule = {
    days: lockupFallback ? lockupFallback.days : redemptionResolved.stateRedemptionDays,
    label: lockupFallback ? lockupFallback.label : redemptionResolved.stateRedemptionLabel,
    basis: lockupFallback ? 'objection_or_upset_window' : redemptionResolved.stateRedemptionBasis,
    unmodeled: lockupFallback ? false : Boolean(redemptionResolved.redemptionWindowUnmodeled),
  };

  // 1. Evaluate 50-State HOA Super-Lien Priority (3rd-party auction investor, not 1st mortgagee)
  const hoaEval = evaluateHoaSuperLien({
    state,
    monthlyDues: listing.monthlyHoa ?? listing.hoaDues ?? listing.monthlyDues ?? null,
    originalMortgageDebt: listing.originalMortgageDebt ?? listing.mortgageDebt ?? null,
    isHoaForeclosing: partyType === 'HOA_ASSESSMENT',
    isFirstMortgagee: false,
    foreclosingPartyType: partyType,
    noticeText: notice,
  });

  // 2. Evaluate IRS Federal Tax Lien 25-Day Notice Rule (26 U.S.C. § 7425)
  const irsLien = {
    hasIrsLien: irsNoticeEval.hasFederalTaxLien,
    hasLien: irsNoticeEval.hasFederalTaxLien,
    redemptionDays: irsNoticeEval.redemptionDays,
    statute: irsNoticeEval.statutoryCitation,
    warning: irsNoticeEval.warning,
    lienSurvivesForeclosure: irsNoticeEval.lienSurvivesForeclosure,
    noticeTimely: irsNoticeEval.noticeTimely,
    taxLienDischarged: irsNoticeEval.taxLienDischarged,
  };

  // 3. Evaluate Bankruptcy Automatic Stay (11 U.S.C. § 362)
  const rawDocketHits = Array.isArray(listing.courtlistenerDockets)
    ? listing.courtlistenerDockets
    : Array.isArray(listing.bankruptcyDockets)
      ? listing.bankruptcyDockets
      : Array.isArray(listing.docketSummary?.dockets)
        ? listing.docketSummary.dockets
        : Array.isArray(listing.docketVerification?.dockets)
          ? listing.docketVerification.dockets
          : Array.isArray(sourceFacts.courtlistenerDockets)
            ? sourceFacts.courtlistenerDockets
            : [];
  const normalizedDocketHits = rawDocketHits
    .filter((hit) => hit && typeof hit === 'object')
    .map((hit) => {
      const courtId = hit.courtId ? String(hit.courtId).toLowerCase() : null;
      const isBk = typeof hit.isBankruptcy === 'boolean'
        ? hit.isBankruptcy
        : Boolean((courtId && /^[a-z]{2,4}b$/i.test(courtId)) || hit.chapter);
      const isActive = typeof hit.isActive === 'boolean' ? hit.isActive : !hit.dateTerminated;
      return {
        docketId: hit.docketId ?? null,
        caseNumber: hit.caseNumber || hit.docketNumber || null,
        courtId,
        dateFiled: hit.dateFiled || null,
        dateTerminated: hit.dateTerminated || null,
        isBankruptcy: isBk,
        chapter: hit.chapter || null,
        isActive,
        sourceUrl: hit.sourceUrl || null,
      };
    });
  const bankruptcyDocketHits = normalizedDocketHits.filter((hit) => hit.isBankruptcy);
  const activeBankruptcyHits = bankruptcyDocketHits.filter((hit) => hit.isActive);
  const primaryBkHit = activeBankruptcyHits[0] || bankruptcyDocketHits[0] || null;
  const docketHasActiveBk = activeBankruptcyHits.length > 0;
  const courtlistenerDocketSummary = {
    hitCount: normalizedDocketHits.length,
    bankruptcyHitCount: bankruptcyDocketHits.length,
    activeBankruptcyCount: activeBankruptcyHits.length,
    terminatedBankruptcyCount: bankruptcyDocketHits.length - activeBankruptcyHits.length,
    hasBankruptcyHit: bankruptcyDocketHits.length > 0,
    activeBankruptcyStaySignal: docketHasActiveBk,
    status: activeBankruptcyHits.length > 0
      ? 'active_bankruptcy_docket'
      : bankruptcyDocketHits.length > 0
        ? 'terminated_bankruptcy_docket'
        : normalizedDocketHits.length > 0
          ? 'civil_docket_match'
          : (listing.docketSummary?.status || 'not_checked'),
  };

  const bankruptcyStay = analyzeBankruptcyStay({
    hasBankruptcyFiling: listing.bankruptcy?.active ?? listing.hasBankruptcyFiling ?? (docketHasActiveBk ? true : undefined),
    petitionDate: listing.bankruptcy?.petitionDate ?? listing.petitionDate ?? primaryBkHit?.dateFiled,
    caseNumber: listing.bankruptcy?.caseNumber ?? listing.bankruptcyCaseNumber ?? primaryBkHit?.caseNumber ?? null,
    priorDismissalsWithin1Year: listing.bankruptcy?.priorDismissalsWithin1Year ?? listing.priorDismissalsWithin1Year,
    hasCourtExtension: listing.bankruptcy?.hasCourtExtension ?? listing.hasCourtExtension,
    hasInRemReliefOrder: listing.bankruptcy?.hasInRemReliefOrder ?? listing.hasInRemReliefOrder,
    inRemOrderDate: listing.bankruptcy?.inRemOrderDate ?? listing.inRemOrderDate,
    hasReliefFromStay: listing.bankruptcy?.hasReliefFromStay ?? listing.hasReliefFromStay,
    saleDate: listing.saleDate,
    noticeText: notice,
  });

  const warnings = [];
  let riskLevel = 'LOW';
  let firstMortgageSurvives = false;
  let canProceedWithBid = true;

  // I. Junior Lien Foreclosure / Priority Analysis
  if (partyType === 'SECOND_MORTGAGE_HELOC' || instrumentSignals.explicitlySubjectToSeniorMortgage) {
    firstMortgageSurvives = true;
    riskLevel = 'CRITICAL';
    canProceedWithBid = false;
    warnings.push('CRITICAL TITLE DEFECT: Foreclosing party is a junior lienholder (2nd Mortgage/HELOC). Senior 1st mortgage survives sale in full!');
  } else if (partyType === 'HOA_ASSESSMENT') {
    if (state === 'NV') {
      // Nevada: True super-priority primes first deed of trust and extinguishes senior mortgage (SFR Investments Pool 1)
      firstMortgageSurvives = false;
      riskLevel = 'HIGH';
      canProceedWithBid = true;
      warnings.push(...(Array.isArray(hoaEval.warningDetails) ? hoaEval.warningDetails : []));
    } else if (hoaEval.isSuperPriorityState) {
      firstMortgageSurvives = true;
      riskLevel = 'HIGH';
      canProceedWithBid = false;
      warnings.push(...hoaEval.warningDetails);
      warnings.push(`HOA SUPER-PRIORITY: Under ${hoaEval.statute}, common assessment super-priority protects up to ${hoaEval.statutoryCapMonths} months of delinquent assessments but does NOT extinguish prior recorded 1st mortgage/deed of trust. Senior mortgage survives sale in full.`);
    } else {
      firstMortgageSurvives = true;
      riskLevel = 'CRITICAL';
      canProceedWithBid = false;
      warnings.push('CRITICAL TITLE DEFECT: HOA foreclosing in a non-super-priority state. 1st mortgage recorded prior survives the auction in full!');
    }
  } else if (partyType === 'PACE_LIEN') {
    riskLevel = 'HIGH';
    warnings.push('PACE ASSESSMENT SUPER-PRIORITY: PACE clean energy financing is collected as a senior municipal tax assessment under state statutes, surviving private mortgage foreclosures.');
  } else if (partyType === 'MECHANICS_LIEN') {
    firstMortgageSurvives = true;
    riskLevel = 'CRITICAL';
    canProceedWithBid = false;
    warnings.push("CRITICAL TITLE DEFECT: Mechanic's/Construction lien foreclosure. Senior mortgages recorded prior to commencement of work survive sale in full; verify contractor commencement affidavit.");
  } else if (partyType === 'IRS_TAX_LIEN') {
    firstMortgageSurvives = true;
    riskLevel = 'HIGH';
    canProceedWithBid = false;
    warnings.push('FEDERAL TAX LIEN FORECLOSURE: Under 26 U.S.C. § 6323, federal tax liens do not prime prior recorded private mortgages. Senior recorded mortgages and encumbrances survive the sale in full.');
  } else if (partyType === 'TAX_AUTHORITY') {
    riskLevel = 'LOW';
    warnings.push('TAX SALE PRIORITY: Property tax foreclosures generally prime all private mortgages and deeds of trust.');
  } else if (partyType === 'FIRST_MORTGAGE') {
    warnings.push('SENIOR FORECLOSURE: 1st mortgage foreclosing wipes out junior deeds and subordinate judgment liens (subject to unjoined parties).');
    if (hoaEval.isSuperPriorityState) {
      warnings.push(`HOA SUPER-PRIORITY PAYOFF (${hoaEval.statute}): Senior mortgage foreclosure does NOT extinguish up to ${hoaEval.statutoryCapMonths} months of delinquent HOA assessments. Buyer/lender must satisfy super-priority lien.`);
    }
  } else {
    riskLevel = 'MODERATE';
    firstMortgageSurvives = null;
    canProceedWithBid = false;
    warnings.push('UNCONFIRMED LIEN PRIORITY: Plaintiff lien position could not be deterministically established from publisher record. Title search required.');
  }

  // II. Federal Tax Lien 25-Day Rule Analysis
  if (irsNoticeEval.hasFederalTaxLien) {
    if (irsNoticeEval.lienSurvivesForeclosure === true) {
      riskLevel = 'CRITICAL';
      canProceedWithBid = false;
      warnings.push(irsNoticeEval.warning);
    } else if (irsNoticeEval.lienSurvivesForeclosure === null) {
      if (riskLevel !== 'CRITICAL') riskLevel = 'HIGH';
      canProceedWithBid = false;
      warnings.push(irsNoticeEval.warning);
    } else {
      if (riskLevel !== 'CRITICAL') riskLevel = 'HIGH';
      warnings.push(irsNoticeEval.warning);
    }
  }

  // III. Bankruptcy Automatic Stay Analysis
  if (bankruptcyStay.hasBankruptcyFiling || bankruptcyStay.inRemReliefActive) {
    if (bankruptcyStay.stayEffective) {
      riskLevel = 'CRITICAL';
      canProceedWithBid = false;
      warnings.push(`BANKRUPTCY AUTOMATIC STAY ACTIVE (${bankruptcyStay.statutoryRuleCited}): Foreclosure auction stayed by operation of law. Any sale conducted during stay is void ab initio.`);
    } else if (bankruptcyStay.serialFilerFlag === 'TWO_OR_MORE_PRIOR_DISMISSALS_ZERO_STAY') {
      warnings.push(`BANKRUPTCY SERIAL FILER (11 U.S.C. § 362(c)(4)): Debtor had 2+ prior dismissals within 1 year; ZERO automatic stay took effect upon filing. Foreclosure sale may proceed.`);
    } else if (bankruptcyStay.serialFilerFlag === 'IN_REM_RELIEF_RECORDED_2_YEAR_BAR') {
      warnings.push(`IN REM BANKRUPTCY RELIEF (11 U.S.C. § 362(d)(4)): Binding 2-year in rem order bars automatic stay on this property. Foreclosure sale may proceed.`);
    } else if (bankruptcyStay.serialFilerFlag === 'SINGLE_PRIOR_DISMISSAL_30_DAY_EXPIRATION') {
      warnings.push(`BANKRUPTCY STAY TERMINATED (11 U.S.C. § 362(c)(3)): Single prior dismissal within 1 year; automatic stay expired after 30 days without court extension. Foreclosure sale may proceed.`);
    } else if (bankruptcyStay.serialFilerFlag === 'RELIEF_FROM_STAY_GRANTED') {
      warnings.push(`RELIEF FROM STAY GRANTED (11 U.S.C. § 362(d)): Bankruptcy court granted relief from automatic stay. Foreclosure sale may proceed.`);
    }
  }

  // IV. State Statutory Redemption Warning
  if (redemptionRule.days > 0) {
    warnings.push(`STATUTORY REDEMPTION ACTIVE: ${redemptionRule.label}`);
    if (redemptionRule.days >= 180 && riskLevel === 'LOW') {
      riskLevel = 'MODERATE';
    }
  }

  // V. North Carolina Upset Bid Window
  if (state === 'NC' && !isPostForeclosureReo) {
    warnings.push('NORTH CAROLINA 10-DAY UPSET BID: Sale remains open for upset bids (5% or $750 minimum increase) under N.C.G.S. § 45-21.27.');
  }

  // Vb. Defective Joinder / Omitted Junior Lienholder Signal
  if (instrumentSignals.omittedPartyJoinderDefect) {
    if (riskLevel !== 'CRITICAL') riskLevel = 'HIGH';
    warnings.push('DEFECTIVE JOINDER / OMITTED PARTY SIGNAL: Notice or docket indicates an omitted or unjoined junior lienholder/defendant. Under judicial foreclosure law, an omitted junior lienholder is not extinguished by the decree and retains their lien or equity of redemption.');
  }

  // Vc. Municipal Utility & Code Enforcement Super-Lien Analysis
  const rawViolations = Array.isArray(listing.municipalViolations)
    ? listing.municipalViolations
    : (Array.isArray(listing.codeViolations) ? listing.codeViolations : []);
  const municipalLiens = analyzeMunicipalViolations(listing, rawViolations);
  if (municipalLiens.hasMunicipalViolations) {
    warnings.push(...(municipalLiens.municipalWarnings || []));
    if (municipalLiens.isCondemnedOrDemolitionRisk) {
      riskLevel = 'CRITICAL';
      canProceedWithBid = false;
    } else if (riskLevel === 'LOW' || riskLevel === 'MODERATE') {
      riskLevel = 'HIGH';
    }
  } else if (instrumentSignals.municipalSuperLienNotice) {
    if (riskLevel === 'LOW') riskLevel = 'MODERATE';
    warnings.push('MUNICIPAL SUPER-LIEN SIGNAL: Notice references municipal utility (water/sewer), code enforcement, or abatement liens, which often run with the land as statutory super-liens surviving mortgage foreclosure.');
  }

  // VI. Action Advice Synthesis
  let titleActionAdvice = 'No senior-lien flag from the published plaintiff. This is not a title opinion or a bid instruction.';
  if (riskLevel === 'CRITICAL') {
    if (bankruptcyStay.stayEffective) {
      titleActionAdvice = 'DO NOT BID. Sale stayed by federal bankruptcy court (11 U.S.C. § 362). Foreclosure sale would be void ab initio.';
    } else if (irsNoticeEval.lienSurvivesForeclosure) {
      titleActionAdvice = 'DO NOT BID. Federal tax lien survives sale due to 26 U.S.C. § 7425 25-day notice failure.';
    } else if (municipalLiens.isCondemnedOrDemolitionRisk && !firstMortgageSurvives) {
      titleActionAdvice = 'DO NOT BID without municipal clearance. Active condemnation or demolition order detected; buyer takes property subject to municipal abatement and demolition liability.';
    } else {
      titleActionAdvice = 'DO NOT BID. Senior mortgage survives sale; winning bidder takes property encumbered by underlying debt.';
    }
  } else if (riskLevel === 'HIGH') {
    if (irsNoticeEval.hasFederalTaxLien && irsNoticeEval.lienSurvivesForeclosure === null) {
      titleActionAdvice = 'VERIFY BEFORE BIDDING. IRS tax lien detected without verified 25-day notice (26 U.S.C. § 7425(b)(1)). Confirm certified-mail proof before bidding; federal tax lien survives if notice was omitted or untimely.';
    } else {
      titleActionAdvice = 'ESCROW ESCALATION. Order full 40-year title search to confirm federal tax lien and HOA payoff balances.';
    }
  } else if (riskLevel === 'MODERATE') {
    titleActionAdvice = 'PROCEED WITH CAUTION. Verify county docket for unjoined junior lienholders or extended statutory redemption.';
  }

  return {
    riskLevel,
    plaintiffType: partyType,
    firstMortgageSurvives,
    irsTaxLienRedemption: irsLien,
    irsNoticeEvaluation: irsNoticeEval,
    hoaSuperPriority: {
      isSuperPriorityState: hoaEval.isSuperPriorityState,
      monthsProtected: hoaEval.statutoryCapMonths,
      statutoryCapMonths: hoaEval.statutoryCapMonths,
      statute: hoaEval.statute,
      safeHarborApplicable: hoaEval.safeHarborApplicable,
      thirdPartySafeHarborInapplicable: Boolean(hoaEval.thirdPartySafeHarborInapplicable),
      safeHarborScope: hoaEval.safeHarborScope || null,
      statutoryDollarCap: hoaEval.statutoryDollarCap,
      seniorMortgageExtinguished: hoaEval.seniorMortgageExtinguished,
      riskRating: hoaEval.riskRating,
      estimatedSuperLienAmount: hoaEval.estimatedSuperLienAmount,
      warningDetails: hoaEval.warningDetails,
    },
    bankruptcyStay,
    courtlistenerDocketSummary,
    statutoryRedemption: {
      state,
      days: redemptionRule.days,
      label: redemptionRule.label,
    },
    instrumentPriority: instrumentSignals,
    municipalLiens,
    titleWarnings: warnings,
    titleActionAdvice,
    canProceedWithBid,
  };
}

module.exports = {
  HOA_SUPER_PRIORITY_STATES,
  HOA_SUPER_PRIORITY_RULES,
  classifyForeclosingParty,
  detectIrsFederalTaxLien,
  extractInstrumentPrioritySignals,
  arbitrateTitleRisk,
  evaluateHoaSuperLien,
  analyzeBankruptcyStay,
  evaluateIrsNoticeRule,
};
