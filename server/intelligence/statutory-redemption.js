'use strict';

/**
 * Pure, zero-dependency statutory redemption and sale-type context resolver.
 * Shared across client-safe underwriting (src/lib/underwriting.ts),
 * decision packet export (server/export/decision-packet.js), and legal rules.
 */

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

function isJudicialForeclosureContext(params) {
  if (!params || typeof params !== 'object' || isTaxSaleContext(params)) return false;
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
  if (!params || typeof params !== 'object' || isTaxSaleContext(params)) return false;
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

const GROUP_A_TAX_LABELS = {
  GA: { days: 365, label: 'GA 1-year tax deed redemption (O.C.G.A. § 48-4-40)' },
  TN: { days: 365, label: 'TN 1-year delinquent tax sale redemption (T.C.A. § 67-5-2701)' },
  MD: { days: 180, label: 'MD 6-month tax sale certificate redemption (Md. Code, Tax-Prop. § 14-827)' },
  SC: { days: 365, label: 'SC 1-year delinquent tax sale redemption (S.C. Code Ann. § 12-51-90)' },
  IN: { days: 365, label: 'IN 1-year tax sale certificate redemption (Ind. Code § 6-1.1-25-4)' },
  MO: { days: 365, label: 'MO 1-year tax sale redemption (Mo. Rev. Stat. § 140.340)' },
};

const GROUP_A_NON_TAX_LABELS = {
  GA: 'GA foreclosure under power of sale (O.C.G.A. § 44-14-162; 0-day post-sale redemption)',
  TN: 'TN non-judicial deed of trust foreclosure (T.C.A. § 35-5-101; 0-day post-sale redemption)',
  MD: 'MD mortgage foreclosure (Md. Rule 14-215; 0-day post-ratification redemption)',
  SC: 'SC judicial mortgage foreclosure (S.C. Code Ann. § 15-39-720; 0-day post-sale redemption)',
  IN: 'IN mortgage foreclosure (Ind. Code § 32-29-7-3; 0-day post-sale redemption)',
  MO: 'MO non-judicial trustee foreclosure (Mo. Rev. Stat. § 443.410; 0-day redemption for 3rd-party)',
};

function resolveStateStatutoryRedemption({
  st,
  isTaxSale,
  isJudicial,
  isTrustee,
  isHomestead,
  publishedRedemption,
  suppressFederalReoStateRedemption,
}, options = {}) {
  const defaultAlabamaHomestead = Boolean(options && options.defaultAlabamaHomestead);

  if (suppressFederalReoStateRedemption) {
    return {
      stateRedemptionDays: 0,
      stateRedemptionBasis: 'confirmed_zero',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: 'Federal/agency REO disposition (no state mortgagor redemption)',
    };
  }

  if (publishedRedemption !== null && publishedRedemption !== undefined) {
    const days = Math.round(publishedRedemption);
    return {
      stateRedemptionDays: days,
      stateRedemptionBasis: 'published',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: days > 0 ? 'Published listing redemption window' : '0-day redemption published on record',
    };
  }

  // Group A: already-modeled states (TX, GA, TN, MD, SC, IN, MO, AL)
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
  if (Object.prototype.hasOwnProperty.call(GROUP_A_TAX_LABELS, st)) {
    return isTaxSale
      ? {
          stateRedemptionDays: GROUP_A_TAX_LABELS[st].days,
          stateRedemptionBasis: 'statutory_baseline',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_A_TAX_LABELS[st].label,
        }
      : {
          stateRedemptionDays: 0,
          stateRedemptionBasis: 'confirmed_zero',
          redemptionWindowUnmodeled: false,
          stateRedemptionLabel: GROUP_A_NON_TAX_LABELS[st],
        };
  }
  if (st === 'AL') {
    const alIsHomestead = isHomestead === undefined || isHomestead === null
      ? defaultAlabamaHomestead
      : Boolean(isHomestead);
    return {
      stateRedemptionDays: alIsHomestead ? 180 : 365,
      stateRedemptionBasis: 'statutory_baseline',
      redemptionWindowUnmodeled: false,
      stateRedemptionLabel: alIsHomestead
        ? 'AL 180-day residential homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)'
        : 'AL 1-year non-homestead statutory redemption (Ala. Code § 6-5-248 / § 40-10-120)',
    };
  }

  // Group B: LA, MA, MS, PA, RI, WV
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

  // Group C: MI, MN, IA, KS, VT, WY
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

  // Group D: confirmed-zero mortgage states (plus FL/CA tax deeds)
  if (GROUP_D_CONFIRMED_ZERO_STATES.has(st)) {
    if (!isTaxSale || st === 'FL' || st === 'CA') {
      let label = `${st} foreclosure sale (0-day post-sale statutory redemption)`;
      if (isTaxSale && st === 'FL') {
        label = 'FL tax deed sale (Fla. Stat. § 197.542; 0-day post-sale redemption)';
      } else if (isTaxSale && st === 'CA') {
        label = 'CA tax-defaulted auction (Cal. Rev. & Tax. Code § 3707; 0-day post-sale redemption)';
      } else if (!isTaxSale && st === 'WI') {
        label = 'WI sheriff foreclosure sale (Wis. Stat. § 846.101; pre-sale redemption expires upon confirmation -> 0-day post-sale redemption)';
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

  // Group E: Dual-track (AZ, NV, WA, ID, MT, OR, UT)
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

  // Group F: AR, KY, NM, ND, SD & unknown state codes
  return {
    stateRedemptionDays: 0,
    stateRedemptionBasis: 'unmodeled',
    redemptionWindowUnmodeled: true,
    stateRedemptionLabel: GROUP_F_UNMODELED_LABELS[st] || 'State statutory redemption window unmodeled for this jurisdiction',
  };
}

module.exports = {
  isTaxSaleContext,
  isJudicialForeclosureContext,
  isNonJudicialTrusteeContext,
  isFederalReoSource,
  hasFederalIrsLienSignal,
  resolveStateStatutoryRedemption,
};
