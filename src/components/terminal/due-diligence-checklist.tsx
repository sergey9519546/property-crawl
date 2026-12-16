"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { Listing } from "@/data/listings";
import { restoreChecklistStatuses } from "@/lib/evidence";
import { useWorkspaceSession } from "@/components/workspace/workspace-shell";
import { useLocale } from "@/components/i18n/locale-provider";
import { useExperienceMode } from "@/components/ui/experience-mode";
import type { Locale } from "@/lib/i18n/config";
import { localizeOccupancy } from "@/lib/i18n/domain";
import { formatUsd } from "@/lib/i18n/translator";
import { readUnderwriteScenario } from "@/lib/underwrite-scenario";
import { AdversarialTrialDocket } from "./adversarial-trial-docket";
import {
  computeStatutoryFeePreset,
  computeStatutoryDeadlinesAndCarry,
  computeLienWaterfall,
  type LienWaterfallItem,
  type LienWaterfallResult,
} from "@/lib/underwriting";
import { displayMoney, positiveNumber } from "@/lib/listing-display";
import {
  ShieldAlert,
  Printer,
  ChevronDown,
  ChevronUp,
  Landmark,
  Scale,
} from "lucide-react";

interface DueDiligenceChecklistProps {
  listing: Listing;
  className?: string;
}

type CheckStatus = "verified" | "flagged" | "pending";

interface CheckItem {
  id: string;
  category: string;
  title: string;
  statutoryRule: string;
  detectedFinding: string;
  actionRequired: string;
  defaultStatus: CheckStatus;
}

function formatMoney(value: unknown, locale: Locale, notPublishedLabel: string): string {
  if (locale === "en") return displayMoney(value);
  const numeric = typeof value === "number" ? value : Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(numeric)) {
    return notPublishedLabel;
  }
  return formatUsd(locale, numeric);
}

export function DueDiligenceChecklist({ listing, className = "" }: DueDiligenceChecklistProps) {
  const openingBid = positiveNumber(listing.openingBid) ?? 0;
  const stateCode = (listing.state || "US").toUpperCase();
  const { locale, messages: m, format } = useLocale();
  const { isAdvanced } = useExperienceMode();
  const [binderExpanded, setBinderExpanded] = useState(false);
  const showBinderBody = isAdvanced || binderExpanded;
  const dd = m.dueDiligenceChecklist;
  const session = useWorkspaceSession();
  const [linkedCaseId, setLinkedCaseId] = useState<string | null>(null);
  const [caseSyncBusy, setCaseSyncBusy] = useState(false);
  const [caseSyncNotice, setCaseSyncNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!session.memberTools || !listing.id) {
      setLinkedCaseId(null);
      return;
    }
    let cancelled = false;
    void fetch(`/api/workspace/cases?listingId=${encodeURIComponent(listing.id)}`, {
      cache: "no-store",
      credentials: "same-origin",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        const first = Array.isArray(data?.items) ? data.items[0] : null;
        setLinkedCaseId(typeof first?.id === "string" ? first.id : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.memberTools, listing.id]);

  // 1. Detect statutory presets and carry deadlines
  const feePreset = computeStatutoryFeePreset({
    purchasePrice: openingBid,
    state: stateCode,
    source: listing.source,
    depositText: typeof listing.deposit === "string" ? listing.deposit : null,
  });

  const hasIrsNoticeFlag =
    listing.source === "irs" ||
    /(?:internal\s*revenue|federal\s*tax\s*lien|26\s*u\.?s\.?c\.?\s*§?\s*7425)/i.test(
      `${listing.seniorLienWarning || ""} ${listing.redemptionWarning || ""}`
    );

  const deadlines = computeStatutoryDeadlinesAndCarry({
    saleDate: listing.saleDate,
    state: stateCode,
    purchasePrice: openingBid,
    marketValue: typeof listing.estLow === "number" && typeof listing.estHigh === "number" ? Math.round((listing.estLow + listing.estHigh) / 2) : null,
    taxAssessedValue: listing.assessed ?? null,
    redemptionDays: typeof listing.redemptionDays === "number" ? listing.redemptionDays : null,
    hasIrsLien: hasIrsNoticeFlag,
  });

  // 2. Foreclosure type detection
  // Only the detector's own verdict counts: its "nothing found" message
  // (NO_TITLE_CONCLUSION) contains the word "junior" and must not trip this.
  const isSeniorLienRisk =
    /^(?:high|critical)$/i.test(String(listing.seniorLienRisk || "").trim()) ||
    /^SENIOR_LIEN_RISK/i.test(String(listing.seniorLienWarning || "").trim());
  const detectedForeclosingType: "first_mortgage" | "second_mortgage" | "heloc" | "hoa_assessment" | "tax_deed" =
    /(?:hoa|homeowners\s*assoc)/i.test(`${listing.seniorLienWarning || ""}`)
      ? "hoa_assessment"
      : /(?:heloc|equity\s*line)/i.test(`${listing.seniorLienWarning || ""}`)
      ? "heloc"
      : /(?:second|2nd)/i.test(`${listing.seniorLienWarning || ""}`)
      ? "second_mortgage"
      : listing.source === "irs" || /(?:tax\s*collector|tax\s*deed)/i.test(`${listing.source || ""}`)
      ? "tax_deed"
      : "first_mortgage";

  // 3. Waterfall Simulation state
  const [waterfallBid, setWaterfallBid] = useState<string>(openingBid > 0 ? String(openingBid) : "");
  const [waterfallLienType, setWaterfallLienType] = useState<
    "unknown" | "first_mortgage" | "second_mortgage" | "heloc" | "hoa_assessment" | "tax_deed"
  >(detectedForeclosingType);
  const [waterfallSeniorMtg, setWaterfallSeniorMtg] = useState<string>("");
  const [waterfallTaxes, setWaterfallTaxes] = useState<string>("");
  const [showWaterfallDetails, setShowWaterfallDetails] = useState<boolean>(isSeniorLienRisk);

  const formattedCarry = formatMoney(deadlines.estimatedCarryCost, locale, m.common.notPublished);
  const formattedCreditedDeposit = feePreset
    ? formatMoney(feePreset.creditedDeposit, locale, m.common.notPublished)
    : "";
  const localizedOccupancy = listing.occupancy
    ? localizeOccupancy(listing.occupancy, m, locale) || listing.occupancy
    : null;

  // 4. Verification Checklist Items
  const initialItems: CheckItem[] = [
    {
      id: "check-1-senior-lien",
      category: dd.checks.seniorLien.category,
      title: dd.checks.seniorLien.title,
      statutoryRule: dd.checks.seniorLien.statutoryRule,
      detectedFinding: isSeniorLienRisk
        ? format(dd.checks.seniorLien.findingFlagged, {
            signal: listing.seniorLienWarning || dd.checks.seniorLien.findingFlaggedFallback,
          })
        : dd.checks.seniorLien.findingClear,
      actionRequired: dd.checks.seniorLien.action,
      defaultStatus: isSeniorLienRisk ? "flagged" : "pending",
    },
    {
      id: "check-2-ad-valorem-taxes",
      category: dd.checks.adValoremTaxes.category,
      title: dd.checks.adValoremTaxes.title,
      statutoryRule: dd.checks.adValoremTaxes.statutoryRule,
      detectedFinding: format(dd.checks.adValoremTaxes.finding, {
        county: listing.county || dd.checks.adValoremTaxes.countyFallback,
        state: stateCode,
      }),
      actionRequired: dd.checks.adValoremTaxes.action,
      defaultStatus: "pending",
    },
    {
      id: "check-3-irs-lien",
      category: dd.checks.irsLien.category,
      title: dd.checks.irsLien.title,
      statutoryRule: dd.checks.irsLien.statutoryRule,
      detectedFinding: hasIrsNoticeFlag
        ? format(dd.checks.irsLien.findingFlagged, {
            deadline: deadlines.irsRedemptionDeadline || dd.checks.irsLien.deadlineFallback,
            carry: formattedCarry,
          })
        : dd.checks.irsLien.findingClear,
      actionRequired: dd.checks.irsLien.action,
      defaultStatus: hasIrsNoticeFlag ? "flagged" : "pending",
    },
    {
      id: "check-4-statutory-redemption",
      category: dd.checks.statutoryRedemption.category,
      title: dd.checks.statutoryRedemption.title,
      statutoryRule: format(dd.checks.statutoryRedemption.statutoryRule, {
        window: deadlines.objectionLabel || dd.checks.statutoryRedemption.windowFallback,
      }),
      detectedFinding: format(dd.checks.statutoryRedemption.finding, {
        days: deadlines.effectiveLockupDays,
        carry: formattedCarry,
      }),
      actionRequired: dd.checks.statutoryRedemption.action,
      defaultStatus: deadlines.effectiveLockupDays > 0 ? "flagged" : "pending",
    },
    {
      id: "check-5-bankruptcy-stay",
      category: dd.checks.bankruptcyStay.category,
      title: dd.checks.bankruptcyStay.title,
      statutoryRule: dd.checks.bankruptcyStay.statutoryRule,
      detectedFinding: dd.checks.bankruptcyStay.finding,
      actionRequired: dd.checks.bankruptcyStay.action,
      defaultStatus: "pending",
    },
    {
      id: "check-6-cash-settlement",
      category: dd.checks.cashSettlement.category,
      title: dd.checks.cashSettlement.title,
      statutoryRule: feePreset ? feePreset.scheduleLabel : dd.checks.cashSettlement.statutoryRuleFallback,
      detectedFinding: feePreset
        ? format(dd.checks.cashSettlement.findingPreset, {
            deposit: formattedCreditedDeposit,
            citation: feePreset.citations[0] || dd.checks.cashSettlement.citationFallback,
          })
        : dd.checks.cashSettlement.findingDefault,
      actionRequired: dd.checks.cashSettlement.action,
      defaultStatus: "pending",
    },
    {
      id: "check-7-occupancy-ptfa",
      category: dd.checks.occupancyPtfa.category,
      title: dd.checks.occupancyPtfa.title,
      statutoryRule: dd.checks.occupancyPtfa.statutoryRule,
      detectedFinding: localizedOccupancy
        ? format(dd.checks.occupancyPtfa.findingObserved, { occupancy: localizedOccupancy })
        : dd.checks.occupancyPtfa.findingUnknown,
      actionRequired: dd.checks.occupancyPtfa.action,
      defaultStatus: "pending",
    },
  ];

  // Load custom checklist status from localStorage
  const storageKey = `due-diligence-${listing.id}`;
  const [itemStatuses, setItemStatuses] = useState<Record<string, CheckStatus>>(() => {
    return Object.fromEntries(initialItems.map((item) => [item.id, item.defaultStatus]));
  });

  useEffect(() => {
    const defaults = Object.fromEntries(initialItems.map((item) => [item.id, item.defaultStatus]));
    try {
      setItemStatuses(restoreChecklistStatuses(localStorage.getItem(storageKey), defaults));
    } catch {
      setItemStatuses(defaults);
    }
    setWaterfallBid(openingBid > 0 ? String(openingBid) : "");
    setWaterfallSeniorMtg("");
    setWaterfallTaxes("");
    setWaterfallLienType(detectedForeclosingType);
  }, [storageKey]);

  const setStatus = (id: string, status: CheckStatus) => {
    const next = { ...itemStatuses, [id]: status };
    setItemStatuses(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
  };

  // Compute waterfall
  // Results come only from amounts the buyer entered (or the published opening bid).
  const bidAmount = Number(waterfallBid) || 0;
  const hasBid = bidAmount > 0;
  const waterfallResult: LienWaterfallResult = computeLienWaterfall({
    winningBid: bidAmount,
    foreclosingLienType: waterfallLienType,
    foreclosingLienAmount: null,
    delinquentTaxesAmount: waterfallTaxes.trim() === "" ? null : Number(waterfallTaxes),
    seniorMortgageAmount: waterfallSeniorMtg.trim() === "" ? null : Number(waterfallSeniorMtg),
    state: stateCode,
  });

  const localizeWaterfallItemName = (item: LienWaterfallItem): string => {
    if (locale === "en") return item.name;
    if (item.id === "tax-lien-01") return dd.waterfallItemNames.taxLien;
    if (item.id === "foreclosing-nv-hoa-01") return dd.waterfallItemNames.foreclosingNvHoa;
    if (item.id === "extinguished-senior-mtg-01") {
      return waterfallLienType === "tax_deed"
        ? dd.waterfallItemNames.extinguishedSeniorTax
        : dd.waterfallItemNames.extinguishedSeniorNvHoa;
    }
    if (item.id === "foreclosing-tax-01") return dd.waterfallItemNames.foreclosingTax;
    if (item.id === "senior-mtg-01") return dd.waterfallItemNames.survivingSeniorMtg;
    if (item.id === "foreclosing-mtg-01") return dd.waterfallItemNames.foreclosingFirstMtg;
    if (item.id === "foreclosing-lien-01") {
      return format(dd.waterfallItemNames.foreclosingJuniorLien, {
        type: waterfallLienType.replace("_", " ").toUpperCase(),
      });
    }
    return item.name;
  };

  const localizedWaterfallSummary = (() => {
    if (!hasBid) return dd.waterfallEmptySummary;
    if (locale === "en") return waterfallResult.summary;
    if (!waterfallResult.complete) {
      const reasons = waterfallResult.unknownReasons
        .map((reason) => {
          if (reason.includes("priority")) return dd.waterfallUnknownPriority;
          if (reason.includes("senior mortgage")) return dd.waterfallUnknownSenior;
          if (reason.includes("taxes")) return dd.waterfallUnknownTaxes;
          return reason;
        })
        .join(" ");
      return format(dd.waterfallSummaryIncomplete, {
        reasons,
        subtotal: formatMoney(waterfallResult.knownSurvivingDebtOnProperty, locale, m.common.notPublished),
      });
    }
    if ((waterfallResult.totalSurvivingDebtOnProperty ?? 0) > 0) {
      return format(dd.waterfallSummarySurviving, {
        bid: formatMoney(bidAmount, locale, m.common.notPublished),
        debt: formatMoney(waterfallResult.totalSurvivingDebtOnProperty, locale, m.common.notPublished),
        cost: formatMoney(waterfallResult.totalEffectiveAcquisitionCost, locale, m.common.notPublished),
      });
    }
    const base = dd.waterfallSummaryClear;
    if ((waterfallResult.surplusProceedsToBorrower ?? 0) > 0) {
      return `${base}${format(dd.waterfallSummarySurplusSuffix, {
        surplus: formatMoney(waterfallResult.surplusProceedsToBorrower, locale, m.common.notPublished),
      })}`;
    }
    return base;
  })();

  const verifiedCount = Object.values(itemStatuses).filter((s) => s === "verified").length;
  const flaggedCount = Object.values(itemStatuses).filter((s) => s === "flagged").length;
  const pendingCount = Object.values(itemStatuses).filter((s) => s === "pending").length;

  const router = useRouter();
  const syncBinderToCase = async () => {
    if (!session.memberTools) {
      router.push(session.member ? "/pricing" : "/sign-in");
      return;
    }
    setCaseSyncBusy(true);
    setCaseSyncNotice(null);
    try {
      const underwriteScenario = readUnderwriteScenario(listing.id);
      const res = await fetch("/api/workspace/cases", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          listingId: listing.id,
          origin: { type: "manual" },
          underwriteScenario: underwriteScenario || undefined,
        }),
      });
      if (res.status === 401) {
        session.requestUnlock();
        throw new Error(dd.syncUnlockError);
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.case?.id) {
        throw new Error(data?.error || dd.syncFailedDefault);
      }
      const caseRecord = data.case as {
        id: string;
        revision: number;
        state: string;
        decision?: { reasonCodes?: string[]; note?: string | null } | null;
      };
      setLinkedCaseId(caseRecord.id);

      const summaryLine = `[Checklist: ${verifiedCount}/7 clear, ${flaggedCount} flagged, ${pendingCount} pending; Lien=${waterfallLienType}]`;
      if (
        (caseRecord.state === "pursue" || caseRecord.state === "pass") &&
        Number.isInteger(caseRecord.revision)
      ) {
        const existingNote = (caseRecord.decision?.note || "").trim();
        const cleanedNote = existingNote.replace(/\s*\[Checklist:[^\]]*\]/g, "").trim();
        const nextNote = [cleanedNote, summaryLine].filter(Boolean).join(" ").slice(0, 2000);
        await fetch(`/api/workspace/cases/${encodeURIComponent(caseRecord.id)}`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedRevision: caseRecord.revision,
            state: caseRecord.state,
            reasonCodes: caseRecord.decision?.reasonCodes || [],
            note: nextNote,
            underwriteScenario: underwriteScenario || undefined,
          }),
        }).catch(() => {});
      }
      setCaseSyncNotice(format(dd.syncSuccessNotice, { id: caseRecord.id }));
    } catch (err) {
      setCaseSyncNotice(err instanceof Error ? err.message : dd.syncErrorFallback);
    } finally {
      setCaseSyncBusy(false);
    }
  };

  return (
    <section
      id="due-diligence-binder"
      className={`rounded-card border border-line bg-card p-5 shadow-sm sm:p-6 print:border-none print:p-0 print:shadow-none ${className}`}
      aria-labelledby="due-diligence-heading"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-5">
        <div className="flex items-start gap-3">
          <div className="rounded-control bg-ink p-2 text-white">
            <Scale className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="rounded bg-paper px-2 py-0.5 text-label font-bold uppercase tracking-wider text-ink-2 border border-line">
                {dd.eyebrowBadge}
              </span>
              <span className="text-xs text-ink-3">·</span>
              <span className="text-xs text-ink-3 font-medium">{dd.matrixBadge}</span>
            </div>
            <h2 id="due-diligence-heading" className="mt-1 text-xl font-bold tracking-tight text-ink">
              {m.workspacePages.ddChecklistHeading}
            </h2>
            <p className="mt-0.5 text-xs text-ink-3">
              {dd.subtitle}
            </p>
          </div>
        </div>

        <div className="flex flex-col items-end gap-1.5 print:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={syncBinderToCase}
              disabled={caseSyncBusy}
              type="button"
              className="inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-paper px-3 py-2 text-xs font-semibold text-ink shadow-sm transition hover:bg-card disabled:opacity-60"
            >
              {caseSyncBusy
                ? dd.syncingBtn
                : linkedCaseId
                  ? format(dd.syncedBtn, { id: linkedCaseId })
                  : session.memberTools
                    ? dd.syncBinderBtn
                    : dd.unlockToSyncBtn}
            </button>
            <button
              onClick={() => {
                // In Simple mode the binder body is collapsed/unmounted, so expand it
                // before printing or the printout would omit the checklist + assumptions.
                setBinderExpanded(true);
                setShowWaterfallDetails(true);
                setTimeout(() => window.print(), 0);
              }}
              type="button"
              className="inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-card px-3 py-2 text-xs font-semibold text-ink-2 shadow-sm transition hover:bg-paper hover:text-ink"
            >
              <Printer className="h-3.5 w-3.5 text-ink-3" />
              {m.workspacePages.ddChecklistPrint}
            </button>
          </div>
          {caseSyncNotice && (
            <p className="text-xs text-ink-3" role="status">
              {caseSyncNotice}
            </p>
          )}
        </div>
      </div>

      {/* Adversarial Property on Trial Docket */}
      {!isAdvanced && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-control border border-line bg-paper px-4 py-3 print:hidden">
          <div className="flex flex-wrap items-center gap-3 text-xs font-semibold text-ink-2">
            <span>{format(dd.pillVerifiedCount, { count: verifiedCount })} {dd.pillVerifiedLabel}</span>
            <span className="text-ink-3">·</span>
            <span className={flaggedCount > 0 ? "text-condition" : ""}>{flaggedCount} {dd.pillFlaggedLabel}</span>
            <span className="text-ink-3">·</span>
            <span>{pendingCount} {dd.pillPendingLabel}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !binderExpanded;
              setBinderExpanded(next);
              if (next) setShowWaterfallDetails(true);
            }}
            aria-expanded={showBinderBody}
            className="inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-card px-3 py-1.5 text-xs font-semibold text-ink shadow-sm transition hover:bg-paper"
          >
            {binderExpanded ? dd.collapseControlsBtn : dd.adjustAssumptionsBtn}
            {binderExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      )}
      {showBinderBody && (
      <>
      <AdversarialTrialDocket
        listing={listing}
        className="mt-6"
        onJumpToWaterfall={() => {
          setShowWaterfallDetails(true);
          const el = document.getElementById("waterfall-simulator-section");
          el?.scrollIntoView({ behavior: "smooth" });
        }}
      />

      {/* Triage Status Pills */}
      <div className="mt-4 grid grid-cols-3 gap-2 text-center text-xs sm:gap-4">
        <div className="rounded-control border border-line-strong bg-card p-3">
          <span className="text-label font-semibold text-ink">{dd.pillVerifiedLabel}</span>
          <p className="mt-0.5 text-lg font-black text-ink">{format(dd.pillVerifiedCount, { count: verifiedCount })}</p>
        </div>
        <div className="rounded-control border border-line border-l-2 border-l-condition-rule bg-condition-wash/50 p-3">
          <span className="text-label font-semibold text-condition">{dd.pillFlaggedLabel}</span>
          <p className="mt-0.5 text-lg font-black text-ink">{flaggedCount}</p>
        </div>
        <div className="rounded-control border border-line bg-paper p-3">
          <span className="text-label font-semibold text-ink-3">{dd.pillPendingLabel}</span>
          <p className="mt-0.5 text-lg font-black text-ink">{pendingCount}</p>
        </div>
      </div>

      {/* Critical Foreclosure Trap Banner */}
      {isSeniorLienRisk && (
        <div className="mt-5 rounded-control border border-line border-l-2 border-l-blocker-rule bg-blocker-wash/60 p-4 text-ink">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-blocker" />
            <div className="space-y-1 text-xs">
              <h3 className="font-bold text-sm text-blocker">
                {dd.trapBannerHeading}
              </h3>
              <p className="leading-relaxed">
                {format(dd.trapBannerBody, {
                  signal: listing.seniorLienWarning || dd.trapBannerFallbackSignal,
                })}
              </p>
              <p className="font-semibold text-ink">
                {dd.trapBannerAction}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* 7 Deal-Killer Checklist */}
      <div className="mt-6 space-y-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-ink-3">
          {dd.checkpointsHeading}
        </h3>
        <div className="divide-y divide-line rounded-control border border-line bg-card shadow-xs">
          {initialItems.map((item) => {
            const status = itemStatuses[item.id] || item.defaultStatus;
            const statusPrintLabel = dd.statusPrintLabels[status] || status.toUpperCase();
            return (
              <div key={item.id} className="p-4 transition hover:bg-paper/50">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 flex-1 min-w-[240px]">
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-line px-1.5 py-0.5 text-label font-semibold text-ink-3">
                        {item.category}
                      </span>
                      <h4 className="text-sm font-bold text-ink">{item.title}</h4>
                    </div>
                    <p className="text-xs text-ink-3 leading-relaxed font-medium">
                      {item.detectedFinding}
                    </p>
                    <details className="mt-1.5 text-label text-ink-3">
                      <summary className="cursor-pointer font-semibold text-ink-2 hover:text-ink">{dd.detailsSummary}</summary>
                      <div className="mt-1 space-y-1">
                        <p className="leading-relaxed"><strong>{dd.statutoryBasisLabel}</strong> {item.statutoryRule}</p>
                        <p className="leading-relaxed text-ink"><strong>{dd.actionLabel}</strong> {item.actionRequired}</p>
                      </div>
                    </details>
                  </div>

                  {/* Status Toggle Buttons */}
                  <div className="flex items-center gap-1.5 self-start print:hidden">
                    <button
                      type="button"
                      onClick={() => setStatus(item.id, "verified")}
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                        status === "verified"
                          ? "bg-go text-white shadow-xs"
                          : "border border-line bg-card text-ink-3 hover:bg-go-wash hover:text-go"
                      }`}
                    >
                      {dd.statusVerifiedBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => setStatus(item.id, "flagged")}
                      className={`rounded-tag px-2.5 py-1 text-xs font-semibold transition ${
                        status === "flagged"
                          ? "border border-blocker-rule/40 bg-blocker-wash text-blocker"
                          : "border border-line bg-card text-ink-3 hover:bg-condition-wash/50 hover:text-condition"
                      }`}
                    >
                      {dd.statusFlaggedBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => setStatus(item.id, "pending")}
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                        status === "pending"
                          ? "bg-ink-2 text-white shadow-xs"
                          : "border border-line bg-card text-ink-3 hover:bg-paper"
                      }`}
                    >
                      {dd.statusPendingBtn}
                    </button>
                  </div>

                  {/* Print Status Display */}
                  <div className="hidden print:block text-xs font-bold uppercase">
                    {format(dd.printStatus, { status: statusPrintLabel })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Interactive Lien Waterfall & Surplus Simulator */}
      <div id="waterfall-simulator-section" data-testid="lien-waterfall-schedule" className="mt-8 rounded-card border border-line bg-paper p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
          <div className="flex items-center gap-2">
            <Landmark className="h-4 w-4 text-ink-2" />
            <h3 className="text-sm font-bold text-ink">
              {locale === "en" ? "Interactive Lien Waterfall & Surplus Proceeds Simulator" : dd.waterfallHeading}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setShowWaterfallDetails(!showWaterfallDetails)}
            className="flex items-center gap-1 text-xs font-semibold text-ink-3 hover:text-ink"
          >
            {showWaterfallDetails ? dd.collapseControlsBtn : dd.adjustAssumptionsBtn}
            {showWaterfallDetails ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>

        {/* Inputs */}
        {showWaterfallDetails && (
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs font-medium text-ink-2">
            <label className="space-y-1">
              <span>{dd.winningBidInputLabel}</span>
              <input
                type="number"
                min="0"
                step="1000"
                value={waterfallBid}
                onChange={(e) => setWaterfallBid(e.target.value)}
                className="w-full rounded-control border border-line-strong bg-card px-3 py-1.5 text-xs text-yours shadow-xs focus:border-yours focus:outline-hidden"
              />
            </label>
            <label className="space-y-1">
              <span>{dd.foreclosingLienTypeLabel}</span>
              <select
                aria-label={dd.foreclosingLienTypeLabel}
                value={waterfallLienType}
                onChange={(e) => setWaterfallLienType(e.target.value as any)}
                className="w-full rounded-control border border-line-strong bg-card px-3 py-1.5 text-xs text-yours shadow-xs focus:border-yours focus:outline-hidden"
              >
                <option value="unknown">{dd.lienTypeUnknown}</option>
                <option value="first_mortgage">{dd.lienTypeFirstMortgage}</option>
                <option value="second_mortgage">{dd.lienTypeSecondMortgage}</option>
                <option value="heloc">{dd.lienTypeHeloc}</option>
                <option value="hoa_assessment">{dd.lienTypeHoa}</option>
                <option value="tax_deed">{dd.lienTypeTaxDeed}</option>
              </select>
            </label>
            <label className="space-y-1">
              <span>{dd.seniorMortgageInputLabel}</span>
              <input
                type="number"
                min="0"
                step="5000"
                value={waterfallSeniorMtg}
                onChange={(e) => setWaterfallSeniorMtg(e.target.value)}
                placeholder={dd.seniorMortgagePlaceholder}
                className="w-full rounded-control border border-line-strong bg-card px-3 py-1.5 text-xs text-yours shadow-xs focus:border-yours focus:outline-hidden"
              />
            </label>
            <label className="space-y-1">
              <span>{dd.delinquentTaxesInputLabel}</span>
              <input
                type="number"
                min="0"
                step="500"
                value={waterfallTaxes}
                onChange={(e) => setWaterfallTaxes(e.target.value)}
                className="w-full rounded-control border border-line-strong bg-card px-3 py-1.5 text-xs text-yours shadow-xs focus:border-yours focus:outline-hidden"
              />
            </label>
          </div>
        )}

        {/* Waterfall Calculation Summary Cards */}
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-control border border-line bg-card p-3 shadow-xs">
            <span className="text-label font-semibold text-ink-3">{dd.summaryWinningBidLabel}</span>
            <p className="mt-0.5 text-lg font-black text-yours">
              {hasBid ? formatMoney(bidAmount, locale, m.common.notPublished) : dd.enterBidPrompt}
            </p>
            <span className="text-label text-ink-3">{dd.summaryWinningBidSub}</span>
          </div>

          <div
            className={`rounded-control border p-3 shadow-xs ${
              (waterfallResult.totalSurvivingDebtOnProperty ?? 0) > 0
                ? "border-line border-l-2 border-l-blocker-rule bg-blocker-wash/60"
                : "border-line bg-paper"
            }`}
          >
            <span
              className={`text-label font-semibold ${
                (waterfallResult.totalSurvivingDebtOnProperty ?? 0) > 0 ? "text-blocker" : "text-ink-3"
              }`}
            >
              {dd.summarySurvivingDebtLabel}
            </span>
            <p className="mt-0.5 text-lg font-black text-yours">
              {hasBid
                ? waterfallResult.complete
                  ? formatMoney(waterfallResult.totalSurvivingDebtOnProperty, locale, m.common.notPublished)
                  : dd.unknownValue
                : "—"}
            </p>
            <span
              className={`text-label ${
                (waterfallResult.totalSurvivingDebtOnProperty ?? 0) > 0 ? "text-blocker" : "text-ink-3"
              }`}
            >
              {!hasBid
                ? dd.survivingDebtEnterAmounts
                : !waterfallResult.complete
                ? dd.survivingDebtSupplyMissing
                : (waterfallResult.totalSurvivingDebtOnProperty ?? 0) > 0
                ? dd.survivingDebtBuyerMustSatisfy
                : dd.survivingDebtNone}
            </span>
          </div>

          <div className="on-ink rounded-control border border-ink bg-ink p-3 text-white shadow-xs">
            <span className="text-label font-semibold text-white/75">{dd.summaryAcquisitionCostLabel}</span>
            <p className="mt-0.5 text-lg font-black ev-yours">
              {hasBid
                ? waterfallResult.complete
                  ? formatMoney(waterfallResult.totalEffectiveAcquisitionCost, locale, m.common.notPublished)
                  : dd.incompleteValue
                : "—"}
            </p>
            <span className="text-label text-white/60">{dd.summaryAcquisitionCostSub}</span>
          </div>
        </div>

        {/* Waterfall Breakdown Table */}
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-line text-ink-3">
                <th className="py-2 pr-3 font-semibold">{dd.tablePriorityTier}</th>
                <th className="py-2 pr-3 font-semibold">{dd.tableLienholder}</th>
                <th className="py-2 pr-3 font-semibold text-right">{dd.tableLienAmount}</th>
                <th className="py-2 pr-3 font-semibold text-right">{dd.tablePaidFromBid}</th>
                <th className="py-2 font-semibold text-right">{dd.tableSurvivingDebt}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line font-medium">
              {(hasBid ? waterfallResult.items : []).map((item) => (
                <tr key={item.id} className="text-ink-2">
                  <td className="py-2 pr-3">
                    <span className="rounded bg-line px-1.5 py-0.5 text-label font-bold text-ink-2">
                      #{item.seniority}
                    </span>
                  </td>
                  <td className="py-2 pr-3 font-semibold text-ink">
                    {localizeWaterfallItemName(item)}
                    {item.isForeclosingLien && (
                      <span className="ml-1.5 rounded bg-yours-wash px-1 py-0.2 text-meta font-bold text-yours">
                        {dd.foreclosingBadge}
                      </span>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-right">{formatMoney(item.amount, locale, m.common.notPublished)}</td>
                  <td className="py-2 pr-3 text-right font-semibold text-yours">
                    {formatMoney(item.amountPaidFromProceeds, locale, m.common.notPublished)}
                  </td>
                  <td
                    className={`py-2 text-right font-bold ${
                      item.remainingBalanceAgainstProperty > 0 ? "text-blocker" : "text-ink-3"
                    }`}
                  >
                    {item.remainingBalanceAgainstProperty > 0
                      ? formatMoney(item.remainingBalanceAgainstProperty, locale, m.common.notPublished)
                      : dd.extinguishedBadge}
                  </td>
                </tr>
              ))}
              {hasBid && (waterfallResult.surplusProceedsToBorrower ?? 0) > 0 && (
                <tr className="bg-card font-semibold text-ink">
                  <td className="py-2 pr-3 text-label uppercase font-bold text-ink-2">{dd.surplusRowLabel}</td>
                  <td className="py-2 pr-3" colSpan={2}>
                    {dd.surplusRowDesc}
                  </td>
                  <td className="py-2 pr-3 text-right text-yours">
                    {formatMoney(waterfallResult.surplusProceedsToBorrower, locale, m.common.notPublished)}
                  </td>
                  <td className="py-2 text-right text-ink-3">—</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <p className="mt-3 text-label leading-relaxed text-ink-3 font-medium">
          {localizedWaterfallSummary}
        </p>
      </div>
      </>
      )}
    </section>
  );
}
