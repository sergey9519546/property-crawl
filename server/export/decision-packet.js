'use strict';

const { verifiedSnapshotReceipt } = require('../scrapers/discovery-snapshots');

const crypto = require('crypto');
const { arbitrateTitleRisk } = require('../intelligence/title-risk-engine');
const { computeCashToClose } = require('../ai/legal-rules');
const { analyzeMunicipalViolations } = require('../intelligence/municipal-liens');
const { getHudSafmrBenchmark } = require('../enrichment/hud-safmr');
const { getStateHpiContext } = require('../enrichment/fhfa-state-hpi');
const { getCountyMarketTrends } = require('../enrichment/macro-valuation-data');

const CASH_FIELDS = [
  'registrationFunds',
  'creditedDeposit',
  'buyersPremium',
  'sheriffPoundage',
  'transferTax',
  'delinquentTaxes',
  'settlementCosts'
];

const EFFECTIVE_TAX_RATE_BY_STATE = Object.freeze({
  AL: 0.0041, AK: 0.0118, AZ: 0.0063, AR: 0.0064, CA: 0.0125, CO: 0.0051, CT: 0.0179, DE: 0.0058, DC: 0.0057, FL: 0.0089,
  GA: 0.0092, HI: 0.0029, ID: 0.0067, IL: 0.0200, IN: 0.0085, IA: 0.0152, KS: 0.0141, KY: 0.0086, LA: 0.0055, ME: 0.0124,
  MD: 0.0105, MA: 0.0114, MI: 0.0148, MN: 0.0112, MS: 0.0079, MO: 0.0097, MT: 0.0074, NE: 0.0163, NV: 0.0055, NH: 0.0186,
  NJ: 0.0223, NM: 0.0073, NY: 0.0140, NC: 0.0078, ND: 0.0098, OH: 0.0152, OK: 0.0090, OR: 0.0093, PA: 0.0149, RI: 0.0140,
  SC: 0.0057, SD: 0.0124, TN: 0.0066, TX: 0.0170, UT: 0.0058, VT: 0.0190, VA: 0.0082, WA: 0.0094, WV: 0.0059, WI: 0.0161, WY: 0.0061,
});

const INSURANCE_BASE_RATE_PER_1000 = Object.freeze({
  AK: 3.83, AL: 8.40, AR: 8.82, AZ: 3.43, CA: 2.79, CO: 5.78, CT: 4.68, DC: 3.66,
  DE: 3.29, FL: 10.37, GA: 6.24, HI: 2.34, IA: 8.56, ID: 2.99, IL: 8.95, IN: 7.00,
  KS: 12.73, KY: 7.15, LA: 13.53, MA: 3.85, MD: 4.07, ME: 3.72, MI: 4.82, MN: 6.89,
  MO: 9.15, MS: 10.77, MT: 3.83, NC: 4.39, ND: 8.17, NE: 10.96, NH: 2.96, NJ: 3.55,
  NM: 4.64, NV: 3.02, NY: 4.39, OH: 5.88, OK: 13.32, OR: 2.76, PA: 4.79, RI: 4.66,
  SC: 6.33, SD: 6.80, TN: 5.54, TX: 8.94, UT: 2.52, VA: 3.98, VT: 3.54, WA: 2.80,
  WI: 4.16, WV: 6.97, WY: 4.49,
});

const DEFAULT_NATIONAL_INSURANCE_RATE_PER_1000 = 5.52;
const DEFAULT_NATIONAL_TAX_RATE = 0.011;

function addDaysIso(baseDateStr, days) {
  if (!baseDateStr || days <= 0) return null;
  const time = Date.parse(String(baseDateStr).slice(0, 10));
  if (!Number.isFinite(time)) return null;
  return new Date(time + days * 86400000).toISOString().slice(0, 10);
}

function isTaxSaleContext(params = {}) {
  if (!params || typeof params !== 'object') return false;
  if (params.isTaxSale === false) return false;
  return Boolean(
    params.isTaxSale ||
    params.distressType === 'tax_sale' ||
    (typeof params.saleType === 'string' && /\btax(?:[_\s-]*(?:deed|sale|lien|foreclosure))?\b/i.test(params.saleType)) ||
    params.auctionProgram === 'tax_deed' ||
    params.auctionProgram === 'tax_sale' ||
    (typeof params.source === 'string' && params.source.toLowerCase().includes('tax')) ||
    (typeof params.program === 'string' && params.program.toLowerCase().includes('tax')) ||
    (typeof params.notes === 'string' && /\btax\s*(?:deed|sale|lien|foreclosure)\b/i.test(params.notes))
  );
}

const FEDERAL_REO_SOURCES = new Set(['hud', 'gsa', 'usda', 'fannie', 'freddie', 'fdic', 'va']);

function isFederalReoSource(source) {
  if (typeof source !== 'string') return false;
  return FEDERAL_REO_SOURCES.has(source.trim().toLowerCase());
}

function hasFederalIrsLienSignal(params) {
  if (!params || typeof params !== 'object') return false;
  if (params.hasIrsLien === true) return true;
  if (params.hasIrsLien === false) return false;
  if (typeof params.source === 'string' && params.source.trim().toLowerCase() === 'irs') return true;
  const text = `${params.seniorLienWarning || ''} ${params.redemptionWarning || ''} ${params.notes || ''}`;
  return /(?:internal\s*revenue|federal\s*tax\s*lien|26\s*u\.?s\.?c\.?\s*§?\s*7425)/i.test(text);
}

function isJudicialForeclosureContext(params) {
  if (!params || isTaxSaleContext(params)) return false;
  const text = [params.saleType, params.distressType, params.auctionProgram, params.program, params.notes]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .join(' ');
  if (/\b(?:deed\s+of\s+trust|substitute\s+trustee|non[- ]?judicial|power\s+of\s+sale)\b/i.test(text)) {
    return false;
  }
  const src = typeof params.source === 'string' ? params.source.trim().toLowerCase() : '';
  return src === 'sheriff' || src === 'civilview' || /\b(?:judicial|sheriff|chancery|special\s+master|referee|circuit\s+court)\b/i.test(text);
}

function isNonJudicialTrusteeContext(params) {
  if (!params || isTaxSaleContext(params)) return false;
  const text = [params.saleType, params.distressType, params.auctionProgram, params.program, params.notes]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .join(' ');
  const src = typeof params.source === 'string' ? params.source.trim().toLowerCase() : '';
  return src === 'trustee' || /\b(?:trustee|deed\s+of\s+trust|non[- ]?judicial|power\s+of\s+sale)\b/i.test(text);
}

const GROUP_B_TAX_REDEMPTION = {
  LA: { days: 1095, label: 'LA 3-year tax sale redemption (La. Const. art. VII, § 25)' },
  MA: { days: 365, label: 'MA 1-year municipal tax taking redemption (M.G.L. c. 60, § 62)' },
  MS: { days: 730, label: 'MS 2-year tax sale redemption (Miss. Code Ann. § 27-45-3)' },
  PA: { days: 270, label: 'PA 9-month municipal/tax claim redemption (53 P.S. § 7293; vacant property exceptions may apply)' },
  RI: { days: 365, label: 'RI 1-year tax sale redemption (R.I. Gen. Laws § 44-9-21)' },
  WV: { days: 540, label: 'WV 18-month tax lien redemption (W. Va. Code § 11A-3-23)' },
};

const GROUP_B_MORTGAGE_ZERO_LABELS = {
  LA: 'LA executory process mortgage foreclosure (La. C.C.P. art. 2631; 0-day post-sale redemption)',
  MA: 'MA power-of-sale mortgage foreclosure (M.G.L. c. 244, § 14; 0-day post-sale redemption)',
  MS: 'MS non-judicial deed of trust foreclosure (Miss. Code Ann. § 89-1-55; 0-day post-sale redemption)',
  PA: 'PA mortgage sheriff sale (Pa. R.C.P. 3135; 0-day post-sale redemption)',
  RI: 'RI power-of-sale mortgage foreclosure (R.I. Gen. Laws § 34-11-22; 0-day post-sale redemption)',
  WV: 'WV non-judicial deed of trust foreclosure (W. Va. Code § 38-1-3; 0-day post-sale redemption)',
};

const GROUP_C_MORTGAGE_REDEMPTION = {
  MI: { days: 180, label: 'MI 6-month mortgage foreclosure redemption baseline (MCL § 600.3240)' },
  MN: { days: 180, label: 'MN 6-month mortgage foreclosure redemption baseline (Minn. Stat. § 580.23)' },
  IA: { days: 365, label: 'IA 1-year judicial foreclosure redemption baseline (Iowa Code § 628.3)' },
  KS: { days: 365, label: 'KS 12-month mortgage foreclosure redemption baseline (K.S.A. § 60-2414)' },
  VT: { days: 180, label: 'VT 6-month judicial foreclosure redemption baseline (12 V.S.A. § 4941)' },
  WY: { days: 90, label: 'WY 3-month mortgage foreclosure redemption baseline (Wyo. Stat. § 1-18-103)' },
};

const GROUP_D_CONFIRMED_ZERO_STATES = new Set([
  'AK', 'CA', 'CO', 'CT', 'DC', 'DE', 'FL', 'HI', 'IL', 'ME',
  'NC', 'NE', 'NH', 'NJ', 'NY', 'OH', 'OK', 'PR', 'VA', 'WI',
]);

const GROUP_E_DUAL_TRACK_JUDICIAL = {
  ID: { days: 365, label: 'ID 1-year judicial foreclosure redemption (Idaho Code § 11-402)' },
  MT: { days: 365, label: 'MT 1-year judicial foreclosure redemption (MCA § 25-13-802)' },
  OR: { days: 180, label: 'OR 180-day judicial foreclosure redemption (ORS § 18.964)' },
  UT: { days: 180, label: 'UT 180-day judicial foreclosure redemption (Utah R. Civ. P. 69C)' },
};

const GROUP_F_UNMODELED_LABELS = {
  AR: 'AR post-sale redemption varies by tax-deed vs judicial/statutory foreclosure waiver (unmodeled)',
  KY: 'KY 6-month judicial sale redemption applies only if sale price is under 2/3 of appraised value (KRS § 426.530; unmodeled)',
  NM: 'NM judicial foreclosure redemption (1-month to 9-month unless waived in mortgage; N.M. Stat. § 39-5-18; unmodeled)',
  ND: 'ND judicial foreclosure redemption (60-day to 1-year by property/debt posture; N.D.C.C. § 28-24-02; unmodeled)',
  SD: 'SD foreclosure redemption (180-day to 1-year by short-term mortgage election; SDCL § 21-52-11; unmodeled)',
};

function resolveStateStatutoryRedemption({
  st,
  isTaxSale,
  isJudicial,
  isTrustee,
  isHomestead,
  publishedRedemption,
  suppressFederalReoStateRedemption,
}) {
  if (suppressFederalReoStateRedemption) {
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'confirmed_zero',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: 'Federal/agency REO disposition (no state mortgagor redemption)',
    };
  }

  if (publishedRedemption !== null) {
    const days = Math.round(publishedRedemption);
    return {
      stateRedemptionDays: days,
      stateRedemptionBasis: 'published',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: days > 0 ? 'Published listing redemption window' : '0-day redemption published on record',
    };
  }

  if (st === 'TX') {
    return isTaxSale
      ? {
          stateRedemptionDays: isHomestead ? 730 : 180,
          stateRedemptionBasis: 'statutory_baseline',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: isHomestead
            ? 'TX 2-year homestead tax sale redemption (Tex. Tax Code § 34.21)'
            : 'TX 180-day non-homestead tax sale redemption (Tex. Tax Code § 34.21)',
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: 'confirmed_zero',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: 'TX non-judicial deed of trust sale (Tex. Prop. Code § 51.002; 0-day post-sale redemption)',
        };
  }
  if (st === 'GA' || st === 'TN' || st === 'MD' || st === 'SC' || st === 'IN' || st === 'MO') {
    const taxLabels = {
      GA: { days: 365, label: 'GA 1-year tax deed redemption (O.C.G.A. § 48-4-40)' },
      TN: { days: 365, label: 'TN 1-year delinquent tax sale redemption (T.C.A. § 67-5-2701)' },
      MD: { days: 180, label: 'MD 6-month tax sale certificate redemption (Md. Code, Tax-Prop. § 14-827)' },
      SC: { days: 365, label: 'SC 1-year delinquent tax sale redemption (S.C. Code Ann. § 12-51-90)' },
      IN: { days: 365, label: 'IN 1-year tax sale certificate redemption (Ind. Code § 6-1.1-25-4)' },
      MO: { days: 365, label: 'MO 1-year tax sale redemption (Mo. Rev. Stat. § 140.340)' },
    };
    const nonTaxLabels = {
      GA: 'GA foreclosure under power of sale (O.C.G.A. § 44-14-162; 0-day post-sale redemption)',
      TN: 'TN non-judicial deed of trust foreclosure (T.C.A. § 35-5-101; 0-day post-sale redemption)',
      MD: 'MD mortgage foreclosure (Md. Rule 14-215; 0-day post-ratification redemption)',
      SC: 'SC judicial mortgage foreclosure (S.C. Code Ann. § 15-39-720; 0-day post-sale redemption)',
      IN: 'IN mortgage foreclosure (Ind. Code § 32-29-7-3; 0-day post-sale redemption)',
      MO: 'MO non-judicial trustee foreclosure (Mo. Rev. Stat. § 443.410; 0-day redemption for 3rd-party)',
    };
    return isTaxSale
      ? {
          stateRedemptionDays: taxLabels[st].days,
          stateRedemptionBasis: 'statutory_baseline',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: taxLabels[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: 'confirmed_zero',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: nonTaxLabels[st],
        };
  }
  if (st === 'AL') {
    const alIsNonHomestead = isHomestead === false;
    return {
      stateRedemptionDays: alIsNonHomestead ? 365 : 180,
      stateRedemptionBasis: 'statutory_baseline',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: alIsNonHomestead
        ? 'AL 1-year non-homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)'
        : 'AL 180-day residential homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)',
    };
  }

  if (Object.prototype.hasOwnProperty.call(GROUP_B_TAX_REDEMPTION, st)) {
    return isTaxSale
      ? {
          stateRedemptionDays: GROUP_B_TAX_REDEMPTION[st].days,
          stateRedemptionBasis: 'statutory_baseline',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_B_TAX_REDEMPTION[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: 'confirmed_zero',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_B_MORTGAGE_ZERO_LABELS[st],
        };
  }

  if (Object.prototype.hasOwnProperty.call(GROUP_C_MORTGAGE_REDEMPTION, st)) {
    return !isTaxSale
      ? {
          stateRedemptionDays: GROUP_C_MORTGAGE_REDEMPTION[st].days,
          stateRedemptionBasis: 'statutory_baseline',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_C_MORTGAGE_REDEMPTION[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: 'unmodeled',
          redemptionWindowUnmodeled: true,
          stateRedemptionLabel: `${st} tax sale redemption depends on county/statutory notice posture (unmodeled)`,
        };
  }

  if (GROUP_D_CONFIRMED_ZERO_STATES.has(st)) {
    if (!isTaxSale || st === 'FL' || st === 'CA') {
      let label = `${st} foreclosure sale (0-day post-sale statutory redemption)`;
      if (isTaxSale && st === 'FL') {
        label = 'FL tax deed sale (Fla. Stat. § 197.542; 0-day post-sale redemption)';
      } else if (isTaxSale && st === 'CA') {
        label = 'CA tax-defaulted auction (Cal. Rev. & Tax. Code § 3707; 0-day post-sale redemption)';
      }
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: 'confirmed_zero',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: label,
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'unmodeled',
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: `${st} tax sale redemption depends on lien/deed stage (unmodeled)`,
    };
  }

  if (st === 'AZ') {
    if (isTaxSale) {
      return {
        stateRedemptionDays: 1095,
        stateRedemptionBasis: 'statutory_baseline',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'AZ 3-year tax lien redemption (A.R.S. § 42-18153)',
      };
    }
    if (isJudicial) {
      return {
        stateRedemptionDays: 180,
        stateRedemptionBasis: 'statutory_baseline',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'AZ 6-month judicial foreclosure redemption (A.R.S. § 12-1282)',
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'confirmed_zero',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: 'AZ non-judicial trustee sale under deed of trust (A.R.S. § 33-807; 0-day post-sale redemption)',
    };
  }
  if (st === 'NV') {
    if (isJudicial) {
      return {
        stateRedemptionDays: 365,
        stateRedemptionBasis: 'statutory_baseline',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'NV 1-year judicial foreclosure redemption (NRS 21.210)',
      };
    }
    if (!isTaxSale) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: 'confirmed_zero',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'NV non-judicial deed of trust trustee sale (NRS 107.080; 0-day post-sale redemption)',
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'unmodeled',
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: 'NV tax sale redemption depends on county delinquent tax posture (unmodeled)',
    };
  }
  if (st === 'WA') {
    if (isTaxSale) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: 'confirmed_zero',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'WA tax foreclosure judgment sale (RCW 84.64.120; 0-day post-deed redemption)',
      };
    }
    if (isJudicial) {
      return {
        stateRedemptionDays: 365,
        stateRedemptionBasis: 'statutory_baseline',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: 'WA 1-year judicial foreclosure redemption (RCW 6.23.020)',
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'confirmed_zero',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: 'WA non-judicial trustee sale under deed of trust (RCW 61.24.040; 0-day post-sale redemption)',
    };
  }
  if (Object.prototype.hasOwnProperty.call(GROUP_E_DUAL_TRACK_JUDICIAL, st)) {
    if (isJudicial) {
      return {
        stateRedemptionDays: GROUP_E_DUAL_TRACK_JUDICIAL[st].days,
        stateRedemptionBasis: 'statutory_baseline',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: GROUP_E_DUAL_TRACK_JUDICIAL[st].label,
      };
    }
    if (isTrustee) {
      return {
        stateRedemptionDays: 0,
        stateRedemptionBasis: 'confirmed_zero',
        redemptionWindowUnmodeled: false,
        stateRedemptionLabel: `${st} non-judicial trust deed sale (0-day post-sale redemption)`,
      };
    }
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'unmodeled',
      redemptionWindowUnmodeled: true,
      stateRedemptionLabel: `${st} post-sale redemption depends on whether sale is judicial (statutory redemption) or non-judicial trust deed (0-day)`,
    };
  }

  return {
    stateRedemptionDays: 0,
    stateRedemptionBasis: 'unmodeled',
    redemptionWindowUnmodeled: true,
    stateRedemptionLabel: GROUP_F_UNMODELED_LABELS[st] || 'State statutory redemption window unmodeled for this jurisdiction',
  };
}

function computeStatutoryDeadlinesAndCarry(params = {}) {
  const st = (params.state || '').trim().toUpperCase();
  const saleDateIso = params.saleDate && Number.isFinite(Date.parse(String(params.saleDate).slice(0, 10)))
    ? String(params.saleDate).slice(0, 10)
    : null;

  let objectionOrConfirmationDays = 0;
  let objectionLabel = null;
  if (st === 'NC') {
    objectionOrConfirmationDays = 10;
    objectionLabel = 'NC 10-day rolling upset-bid window (N.C.G.S. § 45-21.27)';
  } else if (st === 'NJ') {
    objectionOrConfirmationDays = 10;
    objectionLabel = 'NJ 10-day sheriff deed objection / redemption window (R. 4:65-5)';
  } else if (st === 'FL') {
    objectionOrConfirmationDays = 10;
    objectionLabel = 'FL 10-day Certificate of Title objection window (Fla. Stat. § 45.031(5))';
  } else if (st === 'OH') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'OH 30-day court confirmation & deed delivery window (ORC § 2329.31)';
  } else if (st === 'CA') {
    objectionOrConfirmationDays = 45;
    objectionLabel = 'CA 45-day post-sale eligible bidder intent & upset period (Cal. Civ. Code § 2924m / SB 1079)';
  } else if (st === 'IL') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'IL 30-day court confirmation of judicial sale (735 ILCS 5/15-1508)';
  } else if (st === 'NY') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'NY 30-day referee report of sale & deed delivery (RPAPL § 1354)';
  } else if (st === 'PA') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'PA 30-day sheriff schedule of distribution (Pa. R.C.P. 3136)';
  } else if (st === 'GA') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'GA 30-day judicial confirmation of non-judicial foreclosure sale (O.C.G.A. § 44-14-161)';
  } else if (st === 'TX') {
    objectionOrConfirmationDays = 20;
    objectionLabel = 'TX 20-day post-sale recording & confirmation (Tex. Prop. Code § 51.002)';
  } else if (st === 'MI') {
    objectionOrConfirmationDays = 21;
    objectionLabel = 'MI 21-day circuit court confirmation window (MCL § 600.3240)';
  } else if (st === 'SC') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'SC 30-day upset-bidding hold (S.C. Code § 15-39-720)';
  } else if (st === 'TN') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'TN 30-day chancery court sale confirmation (T.C.A. § 67-5-2501)';
  } else if (st === 'MD') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'MD 30-day order of ratification (Md. Rule 14-215)';
  } else if (st === 'AZ') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'AZ 30-day trustee deed delivery (A.R.S. § 33-811)';
  } else if (st === 'IN') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'IN 30-day sheriff deed issuance (IC 32-29-7-10)';
  } else if (st === 'MO') {
    objectionOrConfirmationDays = 30;
    objectionLabel = 'MO 30-day judicial confirmation (RSMo § 443.355)';
  } else if (st === 'AL') {
    objectionOrConfirmationDays = 180;
    objectionLabel = 'AL 180-day residential homestead redemption (Ala. Code § 6-5-248)';
  }

  const hasIrsLien = hasFederalIrsLienSignal(params);
  const isTaxSale = isTaxSaleContext(params);
  const suppressFederalReoStateRedemption = isFederalReoSource(params.source) && !hasIrsLien && !isTaxSale;
  const isJudicial = isJudicialForeclosureContext(params);
  const isTrustee = isNonJudicialTrusteeContext(params);
  const rawRedemption = params.redemptionDays;
  const hasPublishedRedemption =
    rawRedemption !== null &&
    rawRedemption !== undefined &&
    rawRedemption !== '' &&
    typeof rawRedemption !== 'boolean' &&
    Number.isFinite(Number(rawRedemption)) &&
    Number(rawRedemption) >= 0;
  const publishedRedemption = hasPublishedRedemption ? Number(rawRedemption) : null;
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
  const rawCostOfCapital = params.annualCostOfCapitalPct;
  const hasCostOfCapital =
    rawCostOfCapital !== null &&
    rawCostOfCapital !== undefined &&
    typeof rawCostOfCapital !== 'boolean' &&
    (typeof rawCostOfCapital !== 'string' || rawCostOfCapital.trim() !== '');
  const parsedCostOfCapital = hasCostOfCapital ? Number(rawCostOfCapital) : NaN;
  const annualCostOfCapitalPct = Number.isFinite(parsedCostOfCapital) && parsedCostOfCapital >= 0
    ? parsedCostOfCapital
    : 10;
  const candidatePrice = params.purchasePrice !== undefined && params.purchasePrice !== null && params.purchasePrice !== ''
    ? params.purchasePrice
    : (params.maxAllowableOffer !== undefined && params.maxAllowableOffer !== null && params.maxAllowableOffer !== ''
        ? params.maxAllowableOffer
        : params.openingBid);
  const parsedPrice = typeof candidatePrice === 'number' ? candidatePrice : Number(candidatePrice);
  const price = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : null;
  const estimatedCarryCost = price !== null && effectiveLockupDays > 0
    ? Math.round(price * (annualCostOfCapitalPct / 100) * (effectiveLockupDays / 365))
    : null;

  const effTaxRate = params.effectiveTaxRatePct !== undefined
    ? (Number(params.effectiveTaxRatePct) || 0) / 100
    : (EFFECTIVE_TAX_RATE_BY_STATE[st] || DEFAULT_NATIONAL_TAX_RATE);
  const insRatePer1000 = params.insuranceBaseRatePer1000 !== undefined
    ? (Number(params.insuranceBaseRatePer1000) || 0)
    : (INSURANCE_BASE_RATE_PER_1000[st] || DEFAULT_NATIONAL_INSURANCE_RATE_PER_1000);

  const estimatedPropertyTaxCarry = price !== null && effectiveLockupDays > 0
    ? Math.round(price * effTaxRate * (effectiveLockupDays / 365))
    : null;
  const estimatedInsuranceCarry = price !== null && effectiveLockupDays > 0
    ? Math.round(price * (insRatePer1000 / 1000) * (effectiveLockupDays / 365))
    : null;
  const totalHoldingCostCarry = estimatedCarryCost !== null
    ? estimatedCarryCost + (estimatedPropertyTaxCarry || 0) + (estimatedInsuranceCarry || 0)
    : null;
  const monthlyHoldingCost = price !== null
    ? Math.round(price * (annualCostOfCapitalPct / 100 / 12) + price * (effTaxRate / 12) + price * (insRatePer1000 / 1000 / 12))
    : null;

  const rawHoldingMonths = params.holdingMonths;
  const hasHoldingMonths =
    rawHoldingMonths !== null &&
    rawHoldingMonths !== undefined &&
    typeof rawHoldingMonths !== 'boolean' &&
    (typeof rawHoldingMonths !== 'string' || rawHoldingMonths.trim() !== '');
  const parsedHoldingMonths = hasHoldingMonths ? Number(rawHoldingMonths) : NaN;
  const holdingMonths = Number.isFinite(parsedHoldingMonths) && parsedHoldingMonths >= 0 ? parsedHoldingMonths : null;
  const estimatedPlannedHoldingCost = monthlyHoldingCost !== null && holdingMonths !== null
    ? Math.round(monthlyHoldingCost * holdingMonths)
    : null;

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
    ...(typeof params.isHomestead === 'boolean' ? { isHomestead: params.isHomestead } : {}),
    ...(holdingMonths !== null ? { holdingMonths, estimatedPlannedHoldingCost } : {}),
    ...(params.computedAt ? { computedAt: params.computedAt } : {})
  };
}

function explicitPositive(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function publishedIdentifier(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || /^(unassigned|unknown|n\/a|none|—|-)$/i.test(text)) continue;
    return text;
  }
  return null;
}

function explicitNonNegative(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function packetCash(listing, operatorInput = {}) {
  const openingBid = explicitPositive(listing.openingBid);
  const customOpeningBid = explicitPositive(operatorInput.customOpeningBid);
  const effectiveBid = customOpeningBid ?? openingBid;
  const input = { openingBid: effectiveBid, purchasePrice: effectiveBid };
  for (const field of CASH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(operatorInput, field)) continue;
    const amount = explicitNonNegative(operatorInput[field]);
    if (amount !== null) input[field] = amount;
  }
  const cash = computeCashToClose(input);
  const cashDueReady = cash.registrationFunds !== null
    && cash.creditedDeposit !== null
    && cash.cashDueAtSettlement !== null;
  return {
    model: cash.model,
    acquisitionCostStatus: cash.acquisitionCostStatus,
    fundingTimingStatus: cash.fundingTimingStatus,
    totalAcquisitionCost: cash.totalAcquisitionCost,
    buyersPremium: cash.buyersPremium,
    sheriffPoundage: cash.sheriffPoundage,
    transferTax: cash.transferTax,
    delinquentTaxes: cash.delinquentTaxes,
    settlementCosts: cash.settlementCosts,
    registrationFunds: cash.registrationFunds,
    creditedDeposit: cash.creditedDeposit,
    cashDueAtSettlement: cashDueReady ? cash.cashDueAtSettlement : null,
    netCashDueAtSettlement: cashDueReady ? cash.cashDueAtSettlement : null,
    missingInputs: cash.missingInputs,
    assumptions: cash.assumptions
  };
}

function moneyCell(value) {
  return Number.isFinite(value) ? `$${Number(value).toLocaleString()}` : 'Not entered';
}

function publishedRedemptionDays(listing) {
  const derived = listing?.provenance?.derivedFields?.redemption;
  if (derived != null) return null;
  const raw = listing?.redemptionDays;
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function resolveCodeEnforcementContext(listing = {}, operatorInput = {}) {
  if (listing.codeEnforcement && typeof listing.codeEnforcement === 'object') return listing.codeEnforcement;
  if (listing.dossier?.codeEnforcement && typeof listing.dossier.codeEnforcement === 'object') return listing.dossier.codeEnforcement;
  if (operatorInput?.dossier?.codeEnforcement && typeof operatorInput.dossier.codeEnforcement === 'object') return operatorInput.dossier.codeEnforcement;
  return null;
}

function resolveMunicipalViolations(listing = {}, operatorInput = {}) {
  if (Array.isArray(listing.municipalViolations)) return listing.municipalViolations;
  if (Array.isArray(listing.codeViolations)) return listing.codeViolations;
  if (Array.isArray(listing.codeEnforcement?.violations)) return listing.codeEnforcement.violations;
  if (Array.isArray(listing.dossier?.codeEnforcement?.violations)) return listing.dossier.codeEnforcement.violations;
  if (Array.isArray(operatorInput?.dossier?.codeEnforcement?.violations)) return operatorInput.dossier.codeEnforcement.violations;
  return null;
}

function municipalSurvivability(listing = {}, operatorInput = {}) {
  const ce = resolveCodeEnforcementContext(listing, operatorInput);
  const violations = resolveMunicipalViolations(listing, operatorInput);

  if (!Array.isArray(violations)) {
    if (ce) {
      return {
        hasCondemnationOrder: Boolean(ce.vacantBuildingNotice),
        estimatedSurvivingLiability: null,
        activeViolationsCount: typeof ce.openViolationsCount === 'number' ? ce.openViolationsCount : 0,
        lastInspectionDate: ce.lastInspectionDate || null,
        criticalAlerts: ce.vacantBuildingNotice ? ['VACANT_BUILDING_NOTICE_ON_RECORD'] : [],
        source: ce.source || 'MUNICIPAL_OPEN_DATA'
      };
    }
    return {
      hasCondemnationOrder: null,
      estimatedSurvivingLiability: null,
      activeViolationsCount: null,
      criticalAlerts: []
    };
  }

  const municipalRisk = analyzeMunicipalViolations(listing, violations);
  const alerts = Array.isArray(municipalRisk.municipalWarnings) ? [...municipalRisk.municipalWarnings] : [];
  if (ce?.vacantBuildingNotice && !alerts.includes('VACANT_BUILDING_NOTICE_ON_RECORD')) {
    alerts.push('VACANT_BUILDING_NOTICE_ON_RECORD');
  }
  const activeCount = violations.length === 0 && typeof ce?.openViolationsCount === 'number'
    ? ce.openViolationsCount
    : municipalRisk.activeViolationCount;

  return {
    hasCondemnationOrder: Boolean(municipalRisk.isCondemnedOrDemolitionRisk || ce?.vacantBuildingNotice),
    estimatedSurvivingLiability: municipalRisk.estimatedSurvivingLienLiability,
    activeViolationsCount: activeCount,
    ...(ce?.lastInspectionDate ? { lastInspectionDate: ce.lastInspectionDate } : {}),
    ...(ce?.source ? { source: ce.source } : {}),
    criticalAlerts: alerts
  };
}

function attachedValuation(macro) {
  if (!macro || typeof macro !== 'object') return null;
  if (macro.valuationMethod === 'FHFA_HPI_TREND') return null;
  const basisType = macro.basis && macro.basis.type;
  if (basisType === 'OPENING_BID' || basisType === 'AUCTION_OPENING_BID') return null;
  if (!Number.isFinite(Number(macro.estLow)) || !Number.isFinite(Number(macro.estHigh))) return null;
  return macro;
}

/**
 * Builds an auditable, evidentiary Decision Packet for an auction listing.
 *
 * @param {Object} listing - The target property listing
 * @param {Object} [operatorInput] - Operator decisions and notes
 * @param {string} [operatorInput.disposition] - Recorded 'BID' | 'PASS' | 'UNDERWRITE'. Omitted means no decision.
 * @param {number} [operatorInput.maxAllowableOffer] - Target ceiling bid
 * @param {string} [operatorInput.operatorNotes] - Due diligence comments
 * @param {string} [operatorInput.operatorId] - Operator ID. Omitted means no sign-off.
 * @returns {Object} Structured decision packet
 */
function buildDecisionPacket(listing = {}, operatorInput = {}) {
  const address = listing.address || 'Address Unrecorded';
  const state = String(listing.state || 'US').toUpperCase();
  const county = listing.county || 'Unspecified County';
  const openingBid = explicitPositive(listing.openingBid);

  // 1. Title Risk Arbitration (forward resolved dossier/codeEnforcement violations uniformly)
  const resolvedViolations = resolveMunicipalViolations(listing, operatorInput);
  const listingForTitle = (resolvedViolations && !Array.isArray(listing.municipalViolations))
    ? { ...listing, municipalViolations: resolvedViolations }
    : listing;
  const titleRisk = arbitrateTitleRisk(listingForTitle);

  // 2. Cash requirement. State, source, and a published deposit never become fees.
  const cashToClose = packetCash(listing, operatorInput);

  // 3. Municipal liens only when the caller supplied violation records.
  // A missing list is not an empty docket, and the state code is not a violation.

  // 4. Valuation stays empty unless a caller attached a non-index, non-bid basis.
  // Observed statewide FHFA HPI appreciation context is exposed separately as
  // non-dollar area trend telemetry (never imputed into property dollar bands).
  const macroValuation = attachedValuation(listing.macroValuation);
  const hpiContext = state && state !== 'US' ? getStateHpiContext(state) : null;
  const marketTrends = state && state !== 'US' ? getCountyMarketTrends(state, county) : null;
  const hasCountyBenchmark = marketTrends?.source === 'PUBLIC_COUNTY_BENCHMARKS' && Boolean(marketTrends?.observed);
  const fhfaHpiTrend = hpiContext ? {
    valuationMethod: 'FHFA_HPI_TREND',
    isAvmAppraisal: false,
    basisType: 'AREA_HPI_TREND_ONLY',
    state: hpiContext.state,
    yoyPct: hpiContext.yoyPct,
    quarterPct: hpiContext.quarterPct,
    fiveYearPct: hpiContext.fiveYearPct,
    since1991Pct: hpiContext.since1991Pct,
    rank: hpiContext.rank,
    marketTemperature: marketTrends?.marketTemperature ?? null,
    trendLabel: marketTrends?.trendLabel ?? null,
    marketTrendsSource: marketTrends?.source ?? null,
    source: hasCountyBenchmark ? 'FHFA_STATE_HPI_SUMMARY + PUBLIC_COUNTY_BENCHMARKS' : 'FHFA_STATE_HPI_SUMMARY',
    sourceUrl: hpiContext.sourceUrl,
    retrievedAt: hpiContext.retrievedAt,
    indexType: hpiContext.indexType,
    disclaimer: hasCountyBenchmark
      ? 'Observed statewide FHFA HPI appreciation and county benchmark trend context only. Not a per-property valuation or AVM.'
      : 'Observed statewide FHFA HPI percent appreciation context only. Not a per-property valuation or AVM.'
  } : hasCountyBenchmark ? {
    valuationMethod: 'PUBLIC_COUNTY_BENCHMARKS',
    isAvmAppraisal: false,
    basisType: 'AREA_HPI_TREND_ONLY',
    state: marketTrends.state,
    county: marketTrends.county,
    yoyPct: marketTrends.yoyPriceChangePct ?? null,
    quarterPct: null,
    fiveYearPct: null,
    since1991Pct: null,
    rank: null,
    marketTemperature: marketTrends.marketTemperature ?? null,
    trendLabel: marketTrends.trendLabel ?? null,
    marketTrendsSource: 'PUBLIC_COUNTY_BENCHMARKS',
    source: 'PUBLIC_COUNTY_BENCHMARKS',
    sourceUrl: null,
    retrievedAt: marketTrends.retrievedAt ?? null,
    indexType: 'County Market Benchmark',
    disclaimer: marketTrends.disclaimer || 'Observed county market trend context only. Not a per-property valuation or AVM.'
  } : null;

  // 5. Source Provenance & Integrity Hash
  const rawProvenance = listing.provenance || {};
  const provenancePayload = {
    sourceId: listing.source || 'unknown',
    sourceUrl: listing.sourceUrl || null,
    observedAt: listing.sourceObservedAt || rawProvenance.observedAt || new Date().toISOString(),
    publisher: rawProvenance.publisher || listing.source || 'Public Docket',
    recordId: String(rawProvenance.recordId || listing.id || '')
  };

  const integrityChecksum = crypto
    .createHash('sha256')
    .update(JSON.stringify({ listingId: listing.id, provenance: provenancePayload, openingBid }))
    .digest('hex');

  const disposition = typeof operatorInput.disposition === 'string' && operatorInput.disposition.trim()
    ? operatorInput.disposition.trim().toUpperCase()
    : null;
  const maxAllowableOffer = explicitPositive(operatorInput.maxAllowableOffer);
  const customValuation = explicitPositive(operatorInput.customValuation);
  const customOpeningBid = explicitPositive(operatorInput.customOpeningBid);
  const rawHoldingMonths = operatorInput.holdingMonths;
  const hasHoldingMonths =
    rawHoldingMonths !== null &&
    rawHoldingMonths !== undefined &&
    typeof rawHoldingMonths !== 'boolean' &&
    (typeof rawHoldingMonths !== 'string' || rawHoldingMonths.trim() !== '');
  const parsedHoldingMonths = hasHoldingMonths ? Number(rawHoldingMonths) : NaN;
  const holdingMonths = Number.isFinite(parsedHoldingMonths) && parsedHoldingMonths >= 0 ? parsedHoldingMonths : null;
  const isHomestead = typeof operatorInput.isHomestead === 'boolean'
    ? operatorInput.isHomestead
    : (typeof listing.isHomestead === 'boolean' ? listing.isHomestead : null);
  const resolvedAuctionProgram = listing.auctionProgram || listing.provenance?.sourceFacts?.auctionProgram || null;
  const resolvedIsTaxSale = typeof operatorInput.isTaxSale === 'boolean'
    ? operatorInput.isTaxSale
    : isTaxSaleContext({
        isTaxSale: listing.isTaxSale,
        distressType: listing.distressType,
        auctionProgram: resolvedAuctionProgram,
        program: listing.program,
        source: listing.source,
        notes: listing.notes,
      });
  const packetTimestamp = new Date().toISOString();
  const hudSafmr = listing.hudSafmr || (listing.zip ? getHudSafmrBenchmark({ zip: listing.zip, bedrooms: listing.beds ?? 2 }) : null);

  const statutoryDeadlinesAndCarry = computeStatutoryDeadlinesAndCarry({
    saleDate: listing.saleDate || null,
    state,
    source: listing.source || null,
    saleType: listing.saleType || null,
    distressType: listing.distressType || null,
    auctionProgram: resolvedAuctionProgram,
    program: listing.program || null,
    notes: listing.notes || null,
    isTaxSale: resolvedIsTaxSale,
    purchasePrice: maxAllowableOffer || customOpeningBid || openingBid || null,
    redemptionDays: publishedRedemptionDays(listing),
    hasIrsLien: Boolean(titleRisk.irsTaxLienRedemption?.hasIrsLien || titleRisk.irsTaxLienRedemption?.hasLien),
    annualCostOfCapitalPct: operatorInput.annualCostOfCapitalPct,
    ...(isHomestead !== null ? { isHomestead } : {}),
    ...(holdingMonths !== null ? { holdingMonths } : {})
  });

  const packet = {
    packetId: `DP-${listing.id || 'ANON'}-${Date.now()}`,
    schemaVersion: 'decision-packet/v1',
    createdAt: packetTimestamp,
    integrityChecksum,
    ...(hudSafmr ? { hudSafmr } : {}),
    property: {
      id: listing.id,
      address,
      city: listing.city || '',
      state,
      source: listing.source || null,
    saleType: listing.saleType || null,
      ...(listing.distressType ? { distressType: listing.distressType } : {}),
      ...(resolvedAuctionProgram ? { auctionProgram: resolvedAuctionProgram } : {}),
      ...(resolvedIsTaxSale ? { isTaxSale: true } : {}),
      county,
      zip: listing.zip || '',
      propType: listing.propType || 'Unknown',
      caseNumber: publishedIdentifier(
        listing.caseNumber,
        listing.docketNumber,
        listing.provenance?.courtCaseNumber,
        listing.provenance?.sourceFacts?.caseNumber,
        listing.provenance?.sourceFacts?.docketNumber
      ),
      saleDate: listing.saleDate || null,
      openingBid
    },
    provenance: provenancePayload,
    underwritingAssumptions: {
      rehabBudget: explicitPositive(operatorInput.rehabBudget) || 0,
      targetMarginPct: Number(operatorInput.targetMargin) || 30,
      maxAllowableOffer: maxAllowableOffer || null,
      disposition: disposition || null,
      customValuation: customValuation || null,
      customOpeningBid: customOpeningBid || null,
      holdingMonths,
      isHomestead,
    },
    underwriting: {
      evidenceReceipt: verifiedSnapshotReceipt(listing),
      titleRisk: {
        evidenceClass: 'model_derived',
        titleVerified: false,
        seniorMortgageBalance: null,
        plaintiffType: titleRisk.plaintiffType,
        riskLevel: titleRisk.riskLevel,
        canProceedWithBid: titleRisk.canProceedWithBid,
        firstMortgageSurvives: titleRisk.firstMortgageSurvives,
        hasIrsTaxLien: Boolean(titleRisk.irsTaxLienRedemption?.hasIrsLien || titleRisk.irsTaxLienRedemption?.hasLien),
        irsRedemptionDays: titleRisk.irsTaxLienRedemption?.redemptionDays || 0,
        statutoryRedemptionDays: publishedRedemptionDays(listing),
        hoaSuperPriorityApplies: titleRisk.hoaSuperPriority?.isSuperPriorityState || false,
        instrumentPriority: titleRisk.instrumentPriority || null,
        titleWarnings: titleRisk.titleWarnings || [],
        titleActionAdvice: titleRisk.titleActionAdvice || ''
      },
      statutoryDeadlinesAndCarry,
      cashToClose,
      municipalSurvivability: municipalSurvivability(listing, operatorInput),
      fhfaHpiTrend,
      macroValuation: macroValuation ? {
        estimatedMacroValue: macroValuation.estimatedMacroValue,
        estLow: macroValuation.estLow,
        estHigh: macroValuation.estHigh,
        basis: macroValuation.basis,
        isAvmAppraisal: false,
        disclaimer: macroValuation.disclaimer
      } : null
    },
    dispositionSignOff: {
      decision: disposition,
      maxAllowableOffer,
      operatorNotes: typeof operatorInput.operatorNotes === 'string' ? operatorInput.operatorNotes : '',
      operatorId: operatorInput.operatorId || null,
      signedAt: disposition ? packetTimestamp : null
    }
  };

  return packet;
}

/**
 * Formats a Decision Packet into printable GitHub-flavored Markdown.
 */
function formatDecisionPacketMarkdown(packet) {
  const p = packet.property;
  const u = packet.underwriting;
  const c = u.cashToClose;
  const t = u.titleRisk;
  const d = packet.dispositionSignOff;
  const ua = packet.underwritingAssumptions;
  const s = u.statutoryDeadlinesAndCarry || computeStatutoryDeadlinesAndCarry({
    saleDate: p.saleDate,
    state: p.state,
    purchasePrice: d.maxAllowableOffer || p.openingBid || null,
    redemptionDays: t.statutoryRedemptionDays,
    hasIrsLien: Boolean(t.hasIrsTaxLien)
  });
  const priorityKnown = t.plaintiffType && t.plaintiffType !== 'UNKNOWN';
  const mortgageLine = !priorityKnown
    ? 'Not established from the published plaintiff text'
    : t.firstMortgageSurvives
      ? 'Published plaintiff text matches a junior lien. A senior mortgage is flagged as surviving. This is not a title opinion.'
      : 'No senior-lien survival flag from the published plaintiff text. This is not a title opinion.';
  const proceedLine = !priorityKnown
    ? 'No bid clearance. The plaintiff position was not established.'
    : t.canProceedWithBid
      ? 'No senior-lien block from the published plaintiff text'
      : 'Senior-lien block from the published plaintiff text';
  const irsLine = t.hasIrsTaxLien
    ? `IRS phrase in the supplied record (${t.irsRedemptionDays}-day redemption period)`
    : 'No IRS phrase in the supplied record. That is not a lien search.';
  const redemptionLine = Number.isFinite(t.statutoryRedemptionDays)
    ? `${t.statutoryRedemptionDays} days recorded in this dataset`
    : 'Not published';
  const warningBlock = Array.isArray(t.titleWarnings) && t.titleWarnings.length > 0
    ? `\n### Pattern flags from the published text\n${t.titleWarnings.map((w) => `- ${w}`).join('\n')}\n`
    : '';
  const inst = t.instrumentPriority;
  const instrumentParts = [
    inst?.instrumentNumber ? `Instrument #${inst.instrumentNumber}` : null,
    inst?.bookPage ? `Book ${inst.bookPage.book}, Page ${inst.bookPage.page}` : null,
    inst?.recordedDate ? `Recorded ${inst.recordedDate}` : null,
  ].filter(Boolean);
  const instrumentLine = instrumentParts.length > 0
    ? `\n- **Recorded Instrument Reference**: ${instrumentParts.join(' · ')}`
    : '';
  const openingLine = Number.isFinite(p.openingBid) ? `$${p.openingBid.toLocaleString()} (published opening amount)` : 'Not published';
  const hpiSummaryLine = u.fhfaHpiTrend
    ? `\n- **Observed ${u.fhfaHpiTrend.source === 'PUBLIC_COUNTY_BENCHMARKS' ? 'County Benchmark' : 'State FHFA HPI'} Trend (${u.fhfaHpiTrend.state})**: ${Number.isFinite(u.fhfaHpiTrend.yoyPct) ? `${u.fhfaHpiTrend.yoyPct >= 0 ? '+' : ''}${u.fhfaHpiTrend.yoyPct}% YoY` : 'YoY n/a'}${Number.isFinite(u.fhfaHpiTrend.fiveYearPct) ? ` (${u.fhfaHpiTrend.fiveYearPct >= 0 ? '+' : ''}${u.fhfaHpiTrend.fiveYearPct}% 5Y, ` : ' ('}\`${u.fhfaHpiTrend.source || u.fhfaHpiTrend.valuationMethod}\` — area trend context only, not a property appraisal)`
    : '';
  const extraAssumptionsLines = [
    Number.isFinite(ua?.customValuation) ? `- **Buyer-Supplied Valuation Assumption**: $${Number(ua.customValuation).toLocaleString()} (unverified buyer assumption)` : null,
    Number.isFinite(ua?.customOpeningBid) ? `- **Buyer-Supplied Opening Bid Assumption**: $${Number(ua.customOpeningBid).toLocaleString()}` : null,
    Number.isFinite(ua?.holdingMonths) ? `- **Planned Holding Period**: ${ua.holdingMonths} months` : null,
    typeof ua?.isHomestead === 'boolean' ? `- **Homestead Classification Assumption**: ${ua.isHomestead ? 'Homestead' : 'Non-Homestead'}` : null,
  ].filter(Boolean).join('\n');
  const extraAssumptionsBlock = extraAssumptionsLines ? `\n${extraAssumptionsLines}` : '';

  return `# FORECLOSURE DUE DILIGENCE DECISION PACKET
**Packet ID**: \`${packet.packetId}\`  
**Generated**: ${packet.createdAt}  
**Checksum (SHA-256)**: \`${packet.integrityChecksum}\`

---

## 1. Property & Auction Identification
| Attribute | Value |
|---|---|
| **Property ID** | ${p.id} |
| **Address** | ${p.address}, ${p.city}, ${p.state} ${p.zip} |
| **County / Court** | ${p.county} |
| **Case / Docket #** | ${p.caseNumber || 'Not published'} |
| **Property Type** | ${p.propType} |
| **Auction Date** | ${p.saleDate || 'Not published'} |
| **Opening Bid** | ${openingLine} |

---

## 2. Statutory Title Risk & Lien Survival Matrix
- **Foreclosing Party**: \`${t.plaintiffType}\`
- **Underwriting Risk Level**: **${t.riskLevel}** (${proceedLine})
- **1st Mortgage Status**: ${mortgageLine}
- **IRS Federal Tax Lien (26 U.S.C. § 7425)**: ${irsLine}
- **Recorded redemption period**: ${redemptionLine}
- **HOA Assessment Priority**: ${t.hoaSuperPriorityApplies ? 'A super-priority assessment statute is on file for this state. It is not a finding that an assessment exists on this property.' : 'No super-priority assessment statute is applied from this state code.'}${instrumentLine}
${warningBlock}
### Statutory Post-Sale Deadlines & Holding Cost Carry
- **Objection / Confirmation Window**: ${s.objectionLabel || `${s.objectionOrConfirmationDays} days`}${s.objectionDeadline ? ` (Deadline: ${s.objectionDeadline})` : ''}
- **IRS 120-Day Right of Redemption (26 U.S.C. § 7425)**: ${s.irsRedemptionDays > 0 ? `${s.irsRedemptionDays} days${s.irsRedemptionDeadline ? ` (Deadline: ${s.irsRedemptionDeadline})` : ''}` : 'No IRS lien recorded on file'}
- **State Statutory Redemption Period**: ${s.stateRedemptionDays > 0 ? `${s.stateRedemptionDays} days${s.stateRedemptionDeadline ? ` (Deadline: ${s.stateRedemptionDeadline})` : ''}${s.stateRedemptionLabel ? ` — ${s.stateRedemptionLabel}` : ''}` : s.redemptionWindowUnmodeled ? `Unmodeled (${s.stateRedemptionLabel || 'state statutory redemption window unmodeled'})` : (s.stateRedemptionLabel || redemptionLine)}
- **Effective Capital Lockup Window**: ${s.effectiveLockupDays} days
${s.totalHoldingCostCarry !== null ? `- **Total Estimated Holding Carry**: $${s.totalHoldingCostCarry.toLocaleString()} ($${s.monthlyHoldingCost?.toLocaleString()}/mo carry at ${s.annualCostOfCapitalPct}% cost of capital)` : '- **Holding Carry**: Buyer-supplied purchase price assumption required to calculate dollar carry.'}

---

## 3. Cash requirement
No fee is inferred from the source or the state. A blank line was not entered. Registration funds are not added to cash to close.

| Line | Amount |
|---|---|
| **Published opening amount** | ${openingLine} |
| **Buyer's premium** | ${moneyCell(c.buyersPremium)} |
| **Sheriff / trustee fee** | ${moneyCell(c.sheriffPoundage)} |
| **Transfer tax** | ${moneyCell(c.transferTax)} |
| **Taxes or debt the buyer must satisfy** | ${moneyCell(c.delinquentTaxes)} |
| **Other settlement / recording costs** | ${moneyCell(c.settlementCosts)} |
| **Acquisition cost** | ${moneyCell(c.totalAcquisitionCost)} |
| **Registration funds** | ${moneyCell(c.registrationFunds)} |
| **Deposit credited to the price** | ${moneyCell(c.creditedDeposit)} |
| **Cash to close** | ${c.cashDueAtSettlement === null ? 'Blank until registration funds and the credited deposit are both entered' : moneyCell(c.cashDueAtSettlement)} |

---

${ua ? `## 4. Underwriting Assumptions & Strategy
- **Target Purchase Ceiling (MAO)**: ${Number.isFinite(ua.maxAllowableOffer) ? `$${ua.maxAllowableOffer.toLocaleString()}` : 'Not recorded'}
- **Estimated Rehab Budget**: $${Number(ua.rehabBudget || 0).toLocaleString()}
- **Target Profit Margin**: ${ua.targetMarginPct}%
- **Disposition Recommendation**: \`${ua.disposition || 'Not recorded'}\`${extraAssumptionsBlock}

### Valuation Band
${u.macroValuation ? `- **Estimated Macro Range**: $${u.macroValuation.estLow.toLocaleString()} – $${u.macroValuation.estHigh.toLocaleString()} (Midpoint: $${u.macroValuation.estimatedMacroValue.toLocaleString()})
- **Historical Basis**: ${u.macroValuation.basis.type} ($${u.macroValuation.basis.historicalValue.toLocaleString()})
- *Honest Disclosure*: ${u.macroValuation.disclaimer}` : '- Valuation estimate band currently unavailable.'}${hpiSummaryLine}
${packet.hudSafmr ? (() => {
  const s = packet.hudSafmr;
  const rows = [
    ['0 Bedroom (Efficiency)', 0, '0br'],
    ['1 Bedroom', 1, '1br'],
    ['2 Bedroom', 2, '2br'],
    ['3 Bedroom', 3, '3br'],
    ['4 Bedroom', 4, '4br'],
  ].map(([label, idx, key]) => {
    const base = s.bedroomRents?.[idx] ?? s.bedroomRents?.[key] ?? s.rents?.[key] ?? null;
    const p90 = (s.bedrooms === idx && Number.isFinite(s.paymentStandard90Pct))
      ? s.paymentStandard90Pct
      : (s.paymentStandard90?.[key] ?? (Number.isFinite(base) ? Math.round(base * 0.90) : null));
    const p110 = (s.bedrooms === idx && Number.isFinite(s.paymentStandard110Pct))
      ? s.paymentStandard110Pct
      : (s.paymentStandard110?.[key] ?? (Number.isFinite(base) ? Math.round(base * 1.10) : null));
    return `| **${label}** | $${Number.isFinite(base) ? base.toLocaleString() : '—'} | $${Number.isFinite(p90) ? p90.toLocaleString() : '—'} | $${Number.isFinite(p110) ? p110.toLocaleString() : '—'} |`;
  }).join('\n');
  return `
### HUD Fair Market Rent (SAFMR) Benchmark
- **ZIP Code**: ${s.zip} (FY2025 Revised Section 8 FMR)
- **Voucher Payment Standard**: 90% floor to 110% ceiling (24 CFR § 888.113)

| Unit Size | Section 8 FMR Baseline | 90% Benchmark Scenario | 110% Benchmark Scenario |
|---|---|---|---|
${rows}

- *Statutory Citation*: 42 U.S.C. § 1437f(o)(1)(B); official HUD Small Area Fair Market Rent schedule.`;
})() : ''}` : `## 4. Valuation band
${u.macroValuation ? `- **Estimated Macro Range**: $${u.macroValuation.estLow.toLocaleString()} – $${u.macroValuation.estHigh.toLocaleString()} (Midpoint: $${u.macroValuation.estimatedMacroValue.toLocaleString()})
- **Historical Basis**: ${u.macroValuation.basis.type} ($${u.macroValuation.basis.historicalValue.toLocaleString()})
- *Honest Disclosure*: ${u.macroValuation.disclaimer}` : '- Valuation estimate band currently unavailable.'}${hpiSummaryLine}
${packet.hudSafmr ? (() => {
  const s = packet.hudSafmr;
  const rows = [
    ['0 Bedroom (Efficiency)', 0, '0br'],
    ['1 Bedroom', 1, '1br'],
    ['2 Bedroom', 2, '2br'],
    ['3 Bedroom', 3, '3br'],
    ['4 Bedroom', 4, '4br'],
  ].map(([label, idx, key]) => {
    const base = s.bedroomRents?.[idx] ?? s.bedroomRents?.[key] ?? s.rents?.[key] ?? null;
    const p90 = (s.bedrooms === idx && Number.isFinite(s.paymentStandard90Pct))
      ? s.paymentStandard90Pct
      : (s.paymentStandard90?.[key] ?? (Number.isFinite(base) ? Math.round(base * 0.90) : null));
    const p110 = (s.bedrooms === idx && Number.isFinite(s.paymentStandard110Pct))
      ? s.paymentStandard110Pct
      : (s.paymentStandard110?.[key] ?? (Number.isFinite(base) ? Math.round(base * 1.10) : null));
    return `| **${label}** | $${Number.isFinite(base) ? base.toLocaleString() : '—'} | $${Number.isFinite(p90) ? p90.toLocaleString() : '—'} | $${Number.isFinite(p110) ? p110.toLocaleString() : '—'} |`;
  }).join('\n');
  return `
### HUD Fair Market Rent (SAFMR) Benchmark
- **ZIP Code**: ${s.zip} (FY2025 Revised Section 8 FMR)
- **Voucher Payment Standard**: 90% floor to 110% ceiling (24 CFR § 888.113)

| Unit Size | Section 8 FMR Baseline | 90% Benchmark Scenario | 110% Benchmark Scenario |
|---|---|---|---|
${rows}

- *Statutory Citation*: 42 U.S.C. § 1437f(o)(1)(B); official HUD Small Area Fair Market Rent schedule.`;
})() : ''}`}

---

## 5. Operator Due Diligence Sign-Off
- **Disposition Decision**: ${d.decision ? `**\`${d.decision}\`**` : 'Not recorded'}
- **Max Allowable Offer (MAO)**: ${Number.isFinite(d.maxAllowableOffer) ? `$${d.maxAllowableOffer.toLocaleString()}` : 'Not recorded'}
- **Operator ID**: ${d.operatorId ? `\`${d.operatorId}\`` : 'Not recorded'}
- **Timestamp**: ${d.signedAt || 'Not recorded'}
- **Operator Notes**:
> ${d.operatorNotes || 'No operator commentary recorded.'}
`;
}

module.exports = {
  buildDecisionPacket,
  formatDecisionPacketMarkdown,
  computeStatutoryDeadlinesAndCarry,
  EFFECTIVE_TAX_RATE_BY_STATE,
  INSURANCE_BASE_RATE_PER_1000,
  DEFAULT_NATIONAL_TAX_RATE,
  DEFAULT_NATIONAL_INSURANCE_RATE_PER_1000
};
