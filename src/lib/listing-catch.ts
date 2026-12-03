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
};

export type ListingCatch = { flags: string[]; notes: string[] };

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
