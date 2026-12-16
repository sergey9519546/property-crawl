// "Here's the catch": a plain-English risk paragraph built only from fields the
// record actually carries. Every sentence names its source field; nothing is
// imputed. ponytail: deterministic rules, swap in a cached LLM paragraph later.

// Relative path (not @server/*): this file is also exercised by raw `node --test`,
// which does not resolve Next.js/webpack aliases.
import { isNominalStartingBid } from "../../server/intelligence/nominal-bid.js";

type CatchInput = {
  source?: string | null;
  state?: string | null;
  openingBid?: unknown;
  estLow?: unknown;
  estHigh?: unknown;
  assessed?: unknown;
  dealScore?: unknown;
  occupancy?: string | null;
  deposit?: string | null;
  saleDate?: string | null;
  redemptionDays?: unknown;
  redemptionWarning?: string | null;
  seniorLienRisk?: string | null;
  sourceFreshness?: { ageHours: number | null; status: string } | null;
  judgment?: unknown;
  priorPostponements?: unknown;
  trajectory?: { priorPostponements?: unknown } | null;
  provenance?: { sourceFacts?: { priorPostponements?: unknown } | null } | null;
  titleRisk?: { firstMortgageSurvives?: boolean; warnings?: string[] | null } | null;
  dscr?: unknown;
};

export type ListingCatch = { flags: string[]; notes: string[] };

export type RiskTier = "blocker" | "condition" | "diligence";

export type UnderwritingSignal = {
  tier: RiskTier;
  category: "title" | "redemption" | "pricing" | "occupancy" | "terms" | "freshness";
  shortLabel: string;
  detail: string;
};

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() && !/^(?:—|unknown|n\/a)$/i.test(value.trim()) ? value.trim() : null;
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

const isInformationalPriorityNote = (warning: string): boolean =>
  /^(?:SENIOR FORECLOSURE|TAX SALE PRIORITY):/i.test(warning.trim());

function warningSeverity(warning: string): number {
  const upper = warning.toUpperCase();
  if (/CRITICAL TITLE DEFECT|BANKRUPTCY AUTOMATIC STAY|CONDEMN|DEMOLITION/.test(upper)) return 1;
  if (/FEDERAL TAX LIEN|\bIRS\b|26 U\.S\.C\.|DEFECTIVE JOINDER|OMITTED PARTY/.test(upper)) return 2;
  if (/PACE ASSESSMENT|MUNICIPAL|HOA SUPER-PRIORITY|CODE ENFORCEMENT/.test(upper)) return 3;
  if (/UNCONFIRMED LIEN PRIORITY|NORTH CAROLINA 10-DAY UPSET BID/.test(upper)) return 4;
  if (/STATUTORY REDEMPTION/.test(upper)) return 5;
  return 6;
}

function stripShoutLabel(warning: string): string {
  return warning.replace(/^[A-Z0-9][A-Z0-9 '’\u2013\u2014\/().§-]*:\s*/, "").trim();
}

export function listingCatch(listing: CatchInput, titleWarnings: string[] = []): ListingCatch {
  const flags: string[] = [];
  const notes: string[] = [];
  const bid = num(listing.openingBid);
  const low = num(listing.estLow);
  const high = num(listing.estHigh);
  const occupancy = text(listing.occupancy);
  const isOccupied = Boolean(
    occupancy && /occupied/i.test(occupancy) && !/\b(?:un|not|non[- ]?)occupied\b/i.test(occupancy),
  );
  const rawPostponements = num(
    listing.trajectory?.priorPostponements
    ?? listing.provenance?.sourceFacts?.priorPostponements
    ?? listing.priorPostponements,
  );
  const priorPostponements = rawPostponements !== null && rawPostponements >= 2 ? Math.floor(rawPostponements) : 0;
  const sourceKey = String(listing.source || "").trim().toLowerCase();
  const hasFederalTaxLien = /internal revenue|federal tax lien/i.test(`${listing.seniorLienRisk || ""} ${titleWarnings.join(" ")}`);
  const isFederalReo = ["hud", "gsa", "usda", "fannie", "freddie", "fdic", "va"].includes(sourceKey) && !hasFederalTaxLien;

  const hasRange = low !== null && high !== null && high >= low && low > 0;
  const mid = hasRange ? (low + high) / 2 : null;
  const assessed = num(listing.assessed);
  if (bid !== null && bid > 0 && isNominalStartingBid(bid, mid, assessed)) {
    flags.push(hasRange
      ? `Opens at a nominal ${money(bid)} starting bid (lender reserve is undisclosed), so it is not read as a discount against the published ${money(low)}–${money(high)} range.`
      : `Opens at a nominal ${money(bid)} starting bid (lender reserve is undisclosed, and no value range was published, so the listing alone can't tell you whether that is a discount).`);
  } else if (bid !== null && bid > 0 && hasRange && mid !== null) {
    notes.push(`Opens at ${money(bid)}, ${Math.round((bid / mid) * 100)}% of the stored ${money(low)}–${money(high)} value range.`);
  } else if (bid !== null && bid > 0) {
    flags.push(`Opens at ${money(bid)}, but no value range was published, so the listing alone can't tell you whether that is a discount.`);
  } else {
    const judgment = num(listing.judgment);
    if (judgment !== null && judgment > 0) {
      flags.push(`No opening bid is published prior to sale (typical for sheriff sales). Court judgment on execution is ${money(judgment)}; the upset price/reserve is announced morning of the sale.`);
    } else if (isFederalReo) {
      flags.push("No asking amount was published in the federal disposition feed — confirm current list price on the agency portal.");
    } else if (priorPostponements >= 2 && isOccupied) {
      flags.push(`No opening amount was published (${priorPostponements} prior postponements; reported ${occupancy!.toLowerCase()}), so the price is unknown until the sale.`);
    } else if (priorPostponements >= 2) {
      flags.push(`No opening amount was published (${priorPostponements} prior postponements), so the price is unknown until the sale.`);
    } else if (isOccupied) {
      flags.push(`No opening amount was published (reported ${occupancy!.toLowerCase()}), so the price is unknown until the sale.`);
    } else {
      flags.push("No opening amount was published, so the price is unknown until the sale.");
    }
  }

  if (!occupancy) flags.push("Occupancy is not published: assume no interior inspection and budget for a possible eviction.");
  else if (isOccupied) flags.push(`Reported ${occupancy.toLowerCase()}: expect no interior access and possible eviction cost.`);
  else notes.push(`Reported ${occupancy.toLowerCase()}.`);

  const redemption = num(listing.redemptionDays);
  if (!isFederalReo && redemption !== null && redemption > 0) {
    flags.push(`${listing.state || "State"} redemption rule: up to ${Math.round(redemption)} days. The former owner may be able to buy it back after you win, so confirm the period in the sale terms.`);
  } else if (!isFederalReo && text(listing.redemptionWarning)) {
    flags.push(text(listing.redemptionWarning)!);
  }

  const lien = text(listing.seniorLienRisk);
  if (lien && !/^(low|none)$/i.test(lien)) flags.push(`Senior-lien signal is ${lien.toLowerCase()}: liens ahead of this sale may survive it.`);
  // Title-engine warnings arrive as "SHOUTED LABEL: sentence". Keep informational
  // priority context out of red Catch flags, sort actionable warnings by
  // severity, and never drop a critical/high catch due to a fixed slice cap.
  const redemptionFlagged = (redemption !== null && redemption > 0) || !!text(listing.redemptionWarning);
  const informationalTitleNotes: string[] = [];
  const actionableWarnings: string[] = [];
  for (const warning of titleWarnings) {
    if (typeof warning !== "string" || !warning.trim()) continue;
    if (isInformationalPriorityNote(warning)) {
      informationalTitleNotes.push(stripShoutLabel(warning));
      continue;
    }
    if (redemptionFlagged && /^STATUTORY REDEMPTION/i.test(warning.trim())) {
      continue;
    }
    actionableWarnings.push(warning);
  }
  actionableWarnings.sort((a, b) => warningSeverity(a) - warningSeverity(b));
  for (let i = 0; i < actionableWarnings.length; i++) {
    const warning = actionableWarnings[i];
    if (warningSeverity(warning) <= 3 || i < 2) {
      flags.push(stripShoutLabel(warning));
    }
  }
  for (const infoNote of informationalTitleNotes) {
    if (infoNote) notes.push(infoNote);
  }

  const deposit = text(listing.deposit);
  if (deposit) notes.push(`Deposit: ${deposit}.`);
  else flags.push("Deposit terms are not published. Many sales require certified funds on the day of the sale.");

  if (!text(listing.saleDate)) flags.push("No sale date is published.");

  const fresh = listing.sourceFreshness;
  if (fresh && fresh.status === "stale" && fresh.ageHours !== null) {
    flags.push(`The source was last checked ${Math.round(fresh.ageHours / 24)} days ago. Confirm it is still for sale.`);
  }

  return { flags, notes };
}

const BLOCKER_WARNING_RE =
  /CRITICAL|FIRST MORTGAGE SURVIVES|SENIOR MORTGAGE SURVIVES|JUNIOR LIEN|FEDERAL TAX LIEN|\bIRS\b|26 U\.S\.C\.|BANKRUPTCY|CONDEMN|DEMOLITION|DEFECTIVE JOINDER|OMITTED PARTY/i;

export function classifyUnderwritingSignals(
  listing: CatchInput,
  titleWarnings: string[] = [],
): UnderwritingSignal[] {
  const signals: UnderwritingSignal[] = [];
  const bid = num(listing.openingBid);
  const low = num(listing.estLow);
  const high = num(listing.estHigh);
  const hasRange = low !== null && high !== null && high >= low && low > 0;
  const mid = hasRange ? (low + high) / 2 : null;
  const assessed = num(listing.assessed);
  const occupancy = text(listing.occupancy);
  const isOccupied = Boolean(
    occupancy && /occupied/i.test(occupancy) && !/\b(?:un|not|non[- ]?)occupied\b/i.test(occupancy),
  );
  const rawPostponements = num(
    listing.trajectory?.priorPostponements
      ?? listing.provenance?.sourceFacts?.priorPostponements
      ?? listing.priorPostponements,
  );
  const priorPostponements = rawPostponements !== null && rawPostponements >= 2 ? Math.floor(rawPostponements) : 0;
  const sourceKey = String(listing.source || "").trim().toLowerCase();
  const combinedWarnings = [
    ...titleWarnings,
    ...(Array.isArray(listing.titleRisk?.warnings) ? listing.titleRisk.warnings : []),
  ].filter((w): w is string => typeof w === "string" && w.trim().length > 0);
  const hasFederalTaxLien = /internal revenue|federal tax lien/i.test(
    `${listing.seniorLienRisk || ""} ${combinedWarnings.join(" ")}`,
  );
  const isFederalReo = ["hud", "gsa", "usda", "fannie", "freddie", "fdic", "va"].includes(sourceKey) && !hasFederalTaxLien;

  // Tier 2 — Blockers (oxblood ONLY)
  if (listing.titleRisk?.firstMortgageSurvives) {
    signals.push({
      tier: "blocker",
      category: "title",
      shortLabel: "Senior mortgage survives",
      detail: "Foreclosing a junior lien — the first mortgage may remain attached to title after sale.",
    });
  }

  const lien = text(listing.seniorLienRisk);
  if (lien && /^(high|critical)$/i.test(lien)) {
    signals.push({
      tier: "blocker",
      category: "title",
      shortLabel: `Senior-lien risk: ${lien.toLowerCase()}`,
      detail: `Senior-lien signal is ${lien.toLowerCase()}: liens ahead of this sale may survive it.`,
    });
  }

  const seenWarnings = new Set<string>();
  for (const warning of combinedWarnings) {
    if (isInformationalPriorityNote(warning)) continue;
    const cleaned = stripShoutLabel(warning);
    if (!cleaned || seenWarnings.has(cleaned)) continue;
    seenWarnings.add(cleaned);
    if (BLOCKER_WARNING_RE.test(warning)) {
      signals.push({
        tier: "blocker",
        category: "title",
        shortLabel: cleaned.length > 64 ? `${cleaned.slice(0, 61).trimEnd()}...` : cleaned,
        detail: cleaned,
      });
    } else if (/STATUTORY REDEMPTION/i.test(warning)) {
      // Handled in redemption condition below when structured field is absent
      if (!(num(listing.redemptionDays) && num(listing.redemptionDays)! > 0) && !text(listing.redemptionWarning)) {
        signals.push({
          tier: "condition",
          category: "redemption",
          shortLabel: "Statutory redemption",
          detail: cleaned,
        });
      }
    } else {
      signals.push({
        tier: "condition",
        category: "title",
        shortLabel: cleaned.length > 64 ? `${cleaned.slice(0, 61).trimEnd()}...` : cleaned,
        detail: cleaned,
      });
    }
  }

  // Tier 1 — Conditions (ochre)
  const redemption = num(listing.redemptionDays);
  if (!isFederalReo && redemption !== null && redemption > 0) {
    signals.push({
      tier: "condition",
      category: "redemption",
      shortLabel: `${Math.round(redemption)}-day redemption`,
      detail: `${listing.state || "State"} redemption rule: up to ${Math.round(redemption)} days. Former owner may buy back after sale.`,
    });
  } else if (!isFederalReo && text(listing.redemptionWarning)) {
    const rw = text(listing.redemptionWarning)!;
    signals.push({
      tier: "condition",
      category: "redemption",
      shortLabel: "Redemption window",
      detail: rw,
    });
  }

  if (bid !== null && bid > 0 && (bid <= 500 || isNominalStartingBid(bid, mid, assessed))) {
    signals.push({
      tier: "condition",
      category: "pricing",
      shortLabel: "Nominal / teaser bid",
      detail: `Opens at a nominal ${money(bid)} starting bid; lender reserve is undisclosed.`,
    });
  }

  if (isOccupied) {
    signals.push({
      tier: "condition",
      category: "occupancy",
      shortLabel: "Occupied / no interior access",
      detail: `Reported ${occupancy!.toLowerCase()}: expect no interior access and possible eviction cost.`,
    });
  }

  const dscr = num(listing.dscr);
  if (dscr !== null && dscr < 1) {
    signals.push({
      tier: "condition",
      category: "pricing",
      shortLabel: `Negative DSCR (${dscr.toFixed(2)}x)`,
      detail: "Estimated rent vs. SAFMR does not cover modeled carrying cost (DSCR < 1.0x).",
    });
  }

  if (priorPostponements >= 2) {
    signals.push({
      tier: "condition",
      category: "terms",
      shortLabel: `${priorPostponements} postponements`,
      detail: `Sale has ${priorPostponements} prior postponements; confirm current docket status.`,
    });
  }

  const fresh = listing.sourceFreshness;
  if (fresh && fresh.status === "stale" && fresh.ageHours !== null) {
    signals.push({
      tier: "condition",
      category: "freshness",
      shortLabel: "Stale feed",
      detail: `Source last checked ${Math.round(fresh.ageHours / 24)} days ago. Confirm active status.`,
    });
  }

  // Tier 0 — Open Diligence (neutral stone)
  if (bid === null || bid <= 0) {
    signals.push({
      tier: "diligence",
      category: "pricing",
      shortLabel: "Opening bid unreported",
      detail: isFederalReo
        ? "No asking amount published in the federal disposition feed."
        : "No opening bid published prior to sale.",
    });
  }

  if (!hasRange) {
    signals.push({
      tier: "diligence",
      category: "pricing",
      shortLabel: "No valuation range",
      detail: "No publisher value range was published; supply your own ARV.",
    });
  }

  if (!occupancy) {
    signals.push({
      tier: "diligence",
      category: "occupancy",
      shortLabel: "Occupancy unreported",
      detail: "Occupancy is not published: assume no interior inspection and budget for eviction.",
    });
  }

  if (!text(listing.deposit)) {
    signals.push({
      tier: "diligence",
      category: "terms",
      shortLabel: "Deposit terms unreported",
      detail: "Deposit terms are not published. Many sales require certified funds on sale day.",
    });
  }

  if (!text(listing.saleDate)) {
    signals.push({
      tier: "diligence",
      category: "terms",
      shortLabel: "Sale date unreported",
      detail: "No sale date is published.",
    });
  }

  const tierRank: Record<RiskTier, number> = { blocker: 0, condition: 1, diligence: 2 };
  signals.sort((a, b) => tierRank[a.tier] - tierRank[b.tier]);
  return signals;
}

export function summarizeCardUnderwriting(
  catchSummary: string | null | undefined,
  listing: CatchInput,
): { tier: RiskTier; label: string } {
  const cleanedSummary = typeof catchSummary === "string"
    ? catchSummary
        .replace(/^Opening bid \$[\d,]+(?:,\s*sale\s+\d{4}-\d{2}-\d{2})?\.\s*/i, "")
        .replace(/^Opening bid \$[\d,]+,\s*sale\s+[^.]+\.\s*/i, "")
        .trim()
    : "";

  const signals = classifyUnderwritingSignals(listing);
  const hasSummaryBlocker = BLOCKER_WARNING_RE.test(cleanedSummary) || /senior-lien signal is (?:high|critical)/i.test(cleanedSummary);
  const hasSummaryCondition = /redemption|occupied|nominal|teaser|postponement|stale|days ago/i.test(cleanedSummary);

  const topSignal = signals[0];
  let tier: RiskTier = topSignal ? topSignal.tier : "diligence";
  if (hasSummaryBlocker) {
    tier = "blocker";
  } else if (tier === "diligence" && hasSummaryCondition) {
    tier = "condition";
  }

  const label = cleanedSummary || topSignal?.detail || "";
  return { tier, label };
}
