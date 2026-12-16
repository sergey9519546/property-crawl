"use client";

import { useLocale } from "@/components/i18n/locale-provider";
import { formatUsd, formatLocaleDate, formatLocaleNumber } from "@/lib/i18n/translator";
import { localizeRedemption } from "@/lib/i18n/domain";
import { cleanCountyDisplay } from "@/lib/county-display";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  X,
  Bookmark,
  ExternalLink,
  Sparkles,
  MapPin,
  Calendar,
  Box,
  FileText,
  ShieldCheck,
  ShieldAlert,
  Calculator,
  Scale,
  DollarSign,
  Clock,
  Home,
  CheckCircle2,
  AlertTriangle,
  ArrowUpRight,
  Download,
  Activity
} from "lucide-react";
import { Listing, SOURCES } from "@/data/listings";
import { cn } from "@/lib/utils";
import { Parcel3DVisualizer } from "./parcel-3d-visualizer";
import { ListingCompare } from "@/components/listings/listing-compare";
import { BiddingSimulator } from "./bidding-simulator";
import { DocketAgent } from "./docket-agent";
import { PropertyIntelligence } from "@/components/listings/property-intelligence";
import { OpportunitySignalsCard } from "@/components/listings/opportunity-signals-card";
import { getExactSourceListingUrl, getSourceLinkPresentation } from "@/lib/listing-links";
import { getPropertyPlaceholder } from "@/lib/property-placeholders";
import { displayDate, displayMoney, displayText, knownNumber, positiveNumber, safeImageUrl } from "@/lib/listing-display";
import { sourceDisplayText } from "@/lib/source-display";
import { computeCashToClose, computeCreMetrics, generateLetterOfIntent, generateInvestmentCommitteeMemo, redemptionLabel } from "@/lib/underwriting";
import type { CashAmountField, CashInputBasis } from "@/lib/underwriting";
import { getWatchlistComps, type WatchlistCompsResponse } from "@/lib/intelligence-client";
import { readUnderwriteScenario } from "@/lib/underwrite-scenario";

export interface PropertyDrawerProps {
  listing: Listing | null;
  onClose: () => void;
  isSaved: boolean;
  onToggleSave: (id: string) => void;
}

function explicitCashScenario(listing: Listing, openingBid: number | null) {
  if (openingBid === null || !listing.cashToCloseDetails || typeof listing.cashToCloseDetails !== "object") return null;
  const details = listing.cashToCloseDetails;
  if (details.model !== "explicit-cash-requirements-v2") return null;
  const rawBasis = details.basis && typeof details.basis === "object"
    ? details.basis as Record<string, unknown>
    : {};
  const basis = Object.fromEntries(
    Object.entries(rawBasis).filter((entry): entry is [string, CashInputBasis] => entry[1] === "published" || entry[1] === "assumption"),
  ) as Partial<Record<CashAmountField, CashInputBasis>>;
  return computeCashToClose({
    openingBid,
    purchasePrice: knownNumber(details.purchasePrice),
    registrationFunds: knownNumber(details.registrationFunds),
    creditedDeposit: knownNumber(details.creditedDeposit),
    buyersPremium: knownNumber(details.buyersPremium),
    sheriffPoundage: knownNumber(details.sheriffPoundage),
    transferTax: knownNumber(details.transferTax),
    delinquentTaxes: knownNumber(details.delinquentTaxes),
    settlementCosts: knownNumber(details.settlementCosts ?? details.deedPrepAndRecording),
    basis,
  });
}

export function PropertyDrawer({ listing, onClose, isSaved, onToggleSave }: PropertyDrawerProps) {
  const { locale, messages, format } = useLocale();
  const t = messages.drawerExtra;
  const showMoney = (v: number | null | undefined) => locale === "en" ? displayMoney(v) : (v !== null && v !== undefined && Number.isFinite(v) ? formatUsd(locale, v) : t.notPublished);
  const showDate = (v: string | null | undefined) => locale === "en" ? displayDate(v) : (v ? formatLocaleDate(locale, v) : t.notPublished);
  const showRedemption = (days: number) => locale === "en" ? redemptionLabel(days) : localizeRedemption(locale, days, redemptionLabel(days));
  const panelRef = useRef<HTMLDivElement | null>(null);

  // aria-modal="true" is a promise: the content behind this drawer is inert.
  // It was not kept. Opening the drawer left focus on the trigger behind the
  // overlay, so a keyboard or screen-reader user had no indication the drawer
  // existed and could tab through the obscured page; focus also never came back
  // on close, dropping them at the top of the document.
  //
  // This mirrors AlertsModal exactly -- a document-level keydown listener
  // rather than onKeyDown on the panel, and focus moved to the first button
  // inside. The listener has to be on the document: the drawer is a sibling
  // overlay, so focus can legitimately land outside the panel and a handler
  // bound to the panel would never see the Tab.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.querySelector<HTMLButtonElement>("button")?.focus();

    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const elements: HTMLElement[] = Array.from(
        panel.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select, [tabindex="0"]'),
      );
      if (!elements.length) return;
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", keydown);
      if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
    };
  }, [listing?.id]);
  const [activeTab, setActiveTab] = useState<"underwrite" | "signals" | "3d" | "bidding">("underwrite");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiAnalysis, setAiAnalysis] = useState<string | null>(null);
  const [aiSource, setAiSource] = useState<string | null>(null);
  const [generatingAiLoi, setGeneratingAiLoi] = useState<boolean>(false);
  const [generatingAiMemo, setGeneratingAiMemo] = useState<boolean>(false);
  const [compsData, setCompsData] = useState<WatchlistCompsResponse | null>(null);
  const [compsLoading, setCompsLoading] = useState<boolean>(false);
  const [photoFailed, setPhotoFailed] = useState<boolean>(false);
  useEffect(() => { setPhotoFailed(false); }, [listing?.id, listing?.photo]);

  useEffect(() => {
    setActiveTab("underwrite");
    setAiLoading(false);
    setAiAnalysis(null);
    setAiSource(null);
    setGeneratingAiLoi(false);
    setGeneratingAiMemo(false);
    if (!listing?.id) {
      setCompsData(null);
      setCompsLoading(false);
      return;
    }
    let cancelled = false;
    setCompsLoading(true);
    getWatchlistComps(listing.id, { radiusKm: 16, limit: 4 })
      .then((res) => {
        if (!cancelled) setCompsData(res);
      })
      .catch(() => {
        if (!cancelled) setCompsData(null);
      })
      .finally(() => {
        if (!cancelled) setCompsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [listing?.id]);

  useEffect(() => {
    if (!listing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [listing, onClose]);

  if (!listing) return null;

  const source = SOURCES[listing.source] || {
    label: sourceDisplayText(listing.source),
    color: "#5f5c6e",
    tier: 'Unrated',
    note: t.sourceUnclassified,
    websiteUrl: "#"
  };
  const sourceLink = getSourceLinkPresentation(listing, source.websiteUrl, source.label);
  const exactSourceUrl = sourceLink.exactUrl ?? getExactSourceListingUrl(listing, source.websiteUrl);
  const openingBid = positiveNumber(listing.openingBid);
  const estLow = positiveNumber(listing.estLow);
  const estHigh = positiveNumber(listing.estHigh);
  const scenarioForMemo = readUnderwriteScenario(listing.id);
  const buyerMemoValuation = positiveNumber(scenarioForMemo?.customValuation);
  const hasValuationForMemo = estHigh !== null || buyerMemoValuation !== null;
  const mid = positiveNumber(listing.mid);
  const sqft = positiveNumber(listing.sqft);
  const dealScore = knownNumber(listing.dealScore);
  const bidSpread = knownNumber(listing.equity);
  const redemptionDays = knownNumber(listing.redemptionDays);
  const derivedFields = listing.provenance && typeof listing.provenance === "object" && listing.provenance.derivedFields && typeof listing.provenance.derivedFields === "object"
    ? listing.provenance.derivedFields as { redemption?: unknown }
    : null;
  const derivedRedemption = derivedFields?.redemption && typeof derivedFields.redemption === "object"
    ? derivedFields.redemption as { days?: unknown }
    : null;
  const modeledRedemptionDays = derivedRedemption
    ? knownNumber(derivedRedemption.days) ?? redemptionDays
    : null;
  const showRedemptionReview = Boolean(derivedRedemption)
    || Boolean(listing.redemptionWarning)
    || (redemptionDays !== null && redemptionDays > 0);
  const photoUrl = safeImageUrl(listing.photo);


  const cashToClose = explicitCashScenario(listing, openingBid);

  const isCommercialOrMulti = (
    (listing.propType || "").toLowerCase().includes("commercial") ||
    (listing.propType || "").toLowerCase().includes("multi")
  );

  const creMetrics = isCommercialOrMulti && openingBid !== null && sqft !== null ? computeCreMetrics({
    sqft,
    openingBid,
    estimatedValue: mid ?? undefined,
    propType: listing.propType ?? undefined
  }) : null;

  const handleRunAi = async () => {
    setAiLoading(true);
    try {
      const response = await fetch('/api/enrich', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ listingId: listing.id }),
      });
      if (!response.ok) {
        throw new Error('Network response was not ok');
      }
      const data = await response.json();
      setAiAnalysis(data.analysis);
      setAiSource('backend');
    } catch (error) {
      console.error('Error fetching AI analysis:', error);
      setAiAnalysis(t.aiFetchError);
      setAiSource('backend');
    } finally {
      setAiLoading(false);
    }
  };

  const handleDownloadLoi = () => {
    if (!listing || openingBid === null) {
      setAiAnalysis(t.loiNeedBidError);
      return;
    }
    const text = generateLetterOfIntent(listing, { offerPrice: openingBid });
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `LOI-${listing.id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleGenerateAiLoi = async () => {
    if (!listing || openingBid === null) {
      setAiAnalysis(t.loiNeedBidError);
      return;
    }
    handleDownloadLoi();
  };

  const handleDownloadIcMemo = () => {
    if (!listing || openingBid === null || !hasValuationForMemo) {
      setAiAnalysis(t.memoNeedEvidenceError);
      return;
    }
    const memoListing = estHigh !== null
      ? listing
      : { ...listing, estLow: estLow ?? buyerMemoValuation, estHigh: buyerMemoValuation };
    const memoMetrics = isCommercialOrMulti && sqft !== null ? computeCreMetrics({
      sqft,
      openingBid,
      propType: listing.propType ?? undefined,
    }) : undefined;
    const text = generateInvestmentCommitteeMemo(memoListing, memoMetrics);
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `IC-Memo-${listing.id}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleGenerateAiMemo = async () => {
    if (!listing || openingBid === null || !hasValuationForMemo) {
      setAiAnalysis(t.memoNeedEvidenceError);
      return;
    }
    handleDownloadIcMemo();
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden bg-ink/40 backdrop-blur-sm flex justify-end animate-in fade-in duration-200"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="property-drawer-title"
        className="w-full max-w-xl bg-card h-full shadow-2xl overflow-y-auto flex flex-col border-l border-line"
      >
        {/* Drawer Header */}
        <div className="sticky top-0 z-20 bg-card/95 backdrop-blur border-b border-line px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span
              className="text-label font-extrabold uppercase px-2.5 py-1 rounded-control text-white shadow-sm"
              style={{ backgroundColor: source.color }}
            >
              {source.label}
            </span>
            <span className="text-xs font-bold text-ink-3">{format(t.tierBadge, { tier: source.tier })}</span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onToggleSave(listing.id)}
              className={cn(
                "p-2 rounded-control border transition flex items-center gap-1.5 text-xs font-semibold",
                isSaved
                  ? "bg-go-wash border-go text-go"
                  : "bg-card border-line text-ink-2 hover:bg-paper"
              )}
            >
              <Bookmark className={cn("w-4 h-4", isSaved && "fill-current")} />
              <span>{isSaved ? t.watchlistSaved : t.watchlistAdd}</span>
            </button>

            <button
              onClick={onClose}
              className="p-2 rounded-control text-ink-3 hover:text-ink hover:bg-paper transition"
              aria-label={t.closeDrawerAria}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tab Navigation */}
        <div
          role="tablist"
          aria-label={t.tabsAria}
          className="bg-paper px-6 py-2 border-b border-line flex items-center gap-2 overflow-x-auto whitespace-nowrap"
          onKeyDown={(event) => {
            const order: Array<"underwrite" | "3d" | "bidding" | "signals"> = ["underwrite", "3d", "bidding", "signals"];
            const idx = order.indexOf(activeTab);
            let nextIdx = -1;
            if (event.key === "ArrowRight") nextIdx = (idx + 1) % order.length;
            else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + order.length) % order.length;
            else if (event.key === "Home") nextIdx = 0;
            else if (event.key === "End") nextIdx = order.length - 1;
            if (nextIdx >= 0) {
              event.preventDefault();
              const nextTab = order[nextIdx];
              setActiveTab(nextTab);
              document.getElementById(`tab-${nextTab}`)?.focus();
            }
          }}
        >
          <button
            id="tab-underwrite"
            role="tab"
            aria-selected={activeTab === "underwrite"}
            tabIndex={activeTab === "underwrite" ? 0 : -1}
            aria-controls="panel-underwrite"
            onClick={() => setActiveTab("underwrite")}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition",
              activeTab === "underwrite"
                ? "bg-card text-ink shadow-sm border border-line"
                : "text-ink-3 hover:text-ink"
            )}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{t.tabUnderwrite}</span>
          </button>

          <button
            id="tab-3d"
            role="tab"
            aria-selected={activeTab === "3d"}
            tabIndex={activeTab === "3d" ? 0 : -1}
            aria-controls="panel-3d"
            onClick={() => setActiveTab("3d")}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition",
              activeTab === "3d"
                ? "bg-card text-ink shadow-sm border border-line"
                : "text-ink-3 hover:text-ink"
            )}
          >
            <Box className="w-3.5 h-3.5 text-ink-3" />
            <span>{t.tab3d}</span>
          </button>

          <button
            id="tab-bidding"
            role="tab"
            aria-selected={activeTab === "bidding"}
            tabIndex={activeTab === "bidding" ? 0 : -1}
            aria-controls="panel-bidding"
            onClick={() => setActiveTab("bidding")}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition",
              activeTab === "bidding"
                ? "bg-card text-ink shadow-sm border border-line"
                : "text-ink-3 hover:text-ink"
            )}
          >
            <Sparkles className="w-3.5 h-3.5 text-ink" />
            <span>{t.tabBidding}</span>
          </button>

          <button
            id="tab-signals"
            role="tab"
            aria-selected={activeTab === "signals"}
            tabIndex={activeTab === "signals" ? 0 : -1}
            aria-controls="panel-signals"
            onClick={() => setActiveTab("signals")}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition",
              activeTab === "signals"
                ? "bg-card text-ink shadow-sm border border-line"
                : "text-ink-3 hover:text-ink"
            )}
          >
            <Activity className="w-3.5 h-3.5 text-ink-3" />
            <span>{t.tabSignals}</span>
          </button>
        </div>


        {/* Property Hero Media */}
        {activeTab === "underwrite" && (
          <div className="relative h-56 sm:h-64 w-full bg-paper bg-cover bg-center overflow-hidden" style={{ backgroundImage: `url("${getPropertyPlaceholder(listing.propType, { address: listing.address, source: listing.source }).imageSrc}")` }}>
            {photoUrl && !photoFailed ? (
              <img src={photoUrl} alt={listing.address || ""} referrerPolicy="no-referrer" onError={() => setPhotoFailed(true)} className="w-full h-full object-cover" />
            ) : (
              <>
                <img
                  src={`/api/property-image?listingId=${encodeURIComponent(listing.id)}&mode=aerial`}
                  alt={`Aerial satellite view of ${listing.address || "parcel"}`}
                  onError={(e) => { e.currentTarget.style.display = "none"; }}
                  className="w-full h-full object-cover"
                />
                <span className="absolute bottom-2 left-2 rounded bg-ink/75 px-2 py-0.5 text-label font-medium text-paper backdrop-blur-sm">
                  Esri / USGS NAIP aerial view · {getPropertyPlaceholder(listing.propType, { address: listing.address, source: listing.source }).typeLabel}
                </span>
              </>
            )}
            {dealScore !== null && (
              <div className="absolute top-4 left-4 bg-card/90 backdrop-blur-md px-3 py-1.5 rounded-control border border-card/80 shadow-md">
                <span className="text-xs text-ink-3 font-semibold uppercase">{t.modeledScorePrefix}</span>
                <span className="text-sm font-extrabold text-ink">{dealScore}/99</span>
                <span className="block text-meta text-ink-3">{t.bidToMidpointHint}</span>
              </div>
            )}
          </div>
        )}

        {/* Content Body */}
        <div className="p-6 space-y-6 flex-1">
          <div>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h2 id="property-drawer-title" className="text-2xl font-bold text-ink">
                <Link href={`/listings/${encodeURIComponent(listing.id)}`} className="hover:underline underline-offset-4">
                  {listing.address}
                </Link>
              </h2>
              <Link href={`/listings/${encodeURIComponent(listing.id)}`} className="inline-flex h-9 items-center gap-1.5 rounded-control border border-line-strong bg-paper px-3 text-xs font-bold text-ink hover:bg-card shrink-0">
                Open property page <ArrowUpRight className="w-3.5 h-3.5" />
              </Link>
            </div>
            <p className="text-sm text-ink-3 flex items-center gap-1.5 mt-1">
              <MapPin className="w-4 h-4 text-ink-3" />
              {displayText(listing.city)}, {listing.state} {displayText(listing.zip, "")} · {listing.county ? cleanCountyDisplay(listing.county) : displayText(listing.county, t.countyNotPublished)}
            </p>
          </div>

          {/* TAB 1: Underwrite & Legal */}
          {activeTab === "underwrite" && (
            <div id="panel-underwrite" role="tabpanel" aria-labelledby="tab-underwrite" className="space-y-6">
              <div className="flex items-center gap-2 pt-2 text-label font-mono font-bold tracking-wider text-ink-3">
                <span>{t.sec01}</span>
              </div>
              {/* Core Valuation Matrix */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 bg-paper rounded-control border border-line">
                <div>
                  <p className="text-label font-bold text-ink-3 uppercase">{t.openingBid}</p>
                  <p className="text-lg font-extrabold text-ink">{showMoney(openingBid)}</p>
                </div>
                <div>
                  <p className="text-label font-bold text-ink-3 uppercase">{t.estLowHigh}</p>
                  <p className="text-sm font-bold text-ink-2">
                    {estLow !== null && estHigh !== null ? `${showMoney(estLow)}–${showMoney(estHigh)}` : t.notPublished}
                  </p>
                </div>
                <div>
                  <p className="text-label font-bold text-ink-3 uppercase">{t.bidSpread}</p>
                  <p className="text-lg font-extrabold text-ink">{bidSpread === null ? t.notModeled : showMoney(bidSpread)}</p>
                  <p className="text-meta text-ink-3">{t.bidSpreadHint}</p>
                </div>
                <div>
                  <p className="text-label font-bold text-ink-3 uppercase">{t.saleDate}</p>
                  <p className="text-sm font-bold text-ink flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5" />
                    {showDate(listing.saleDate)}
                  </p>
                </div>
              </div>

              <ListingCompare listingId={listing.id} label={listing.address} />

              {/* AI Deal Intelligence */}
              <div className="p-5 rounded-card border border-ink/10 bg-paper space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-ink-3 fill-ink-3" />
                    <h3 className="text-sm font-bold text-ink uppercase tracking-wide">
                      {t.catchHeading}
                    </h3>
                  </div>
                  <div className="flex items-center gap-2">
                    {aiSource && (
                      <span className="text-label font-bold px-2 py-0.5 rounded-full bg-line text-ink-2">
                        {t.ruleEngine}
                      </span>
                    )}
                    {!aiAnalysis && !aiLoading ? (
                      <button
                        onClick={handleRunAi}
                        className="px-3 py-1 bg-ink text-white text-xs font-bold rounded-lg hover:bg-ink-2 transition shadow-sm"
                      >
                        {t.analyzeDealBtn}
                      </button>
                    ) : !aiLoading && (
                      <button
                        onClick={handleRunAi}
                        className="text-label font-semibold text-ink-3 hover:text-ink underline"
                      >
                        {t.reanalyzeBtn}
                      </button>
                    )}
                  </div>
                </div>

                {aiLoading && (
                  <p className="text-xs text-ink-3 animate-pulse">{t.reviewingEvidence}</p>
                )}

                {aiAnalysis ? (
                  <div className="text-xs text-ink-2 leading-relaxed space-y-2 pt-2 border-t border-line">
                    <p className="whitespace-pre-line">{aiAnalysis}</p>
                  </div>
                ) : (
                  !aiLoading && (
                    <p className="text-xs text-ink-3">
                      {t.analyzeHelper}
                    </p>
                  )
                )}
              </div>

              <div className="flex items-center gap-2 pt-4 border-t border-line text-label font-mono font-bold tracking-wider text-ink-3">
                <span>{t.sec04}</span>
              </div>
              {/* Fail-closed official-record evidence check. */}
              <PropertyIntelligence key={listing.id} listingId={listing.id} lat={listing.lat ?? null} lng={listing.lng ?? null} />
              <DocketAgent listing={listing} />

              {/* Cadastral Parcel Footprint & Boundary */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-ink uppercase tracking-wide flex items-center gap-1.5">
                    <Box className="w-4 h-4 text-ink" />
                    <span>{t.cadastralHeading}</span>
                  </h3>
                  <button
                    type="button"
                    onClick={() => setActiveTab("3d")}
                    className="text-xs font-semibold text-ink-3 hover:text-ink underline flex items-center gap-1"
                  >
                    <span>{t.full3dBtn}</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                <Parcel3DVisualizer listing={listing} />
              </div>

              <div className="flex items-center gap-2 pt-4 border-t border-line text-label font-mono font-bold tracking-wider text-ink-3">
                <span>{t.sec02}</span>
              </div>
              {/* Modeled title-risk signal; not a completed title search. */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-ink uppercase tracking-wide flex items-center gap-1.5">
                    <Scale className="w-4 h-4 text-ink" />
                    <span>{t.modeledTitleRisk}</span>
                  </h3>
                  <span className={cn(
                    "text-label font-semibold uppercase px-2.5 py-0.5 rounded-tag border",
                    listing.seniorLienRisk === "high"
                      ? "border-blocker-rule/40 bg-blocker-wash text-blocker"
                      : "border-condition-rule/40 bg-condition-wash/60 text-condition"
                  )}>
                    {listing.seniorLienRisk === "high" ? t.possibleSeniorRisk : t.officialReviewReq}
                  </span>
                </div>

                <div className="p-4 rounded-control border border-line bg-card space-y-3 text-xs">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className="text-ink-3 block text-label">{t.normalizedSourceCat}</span>
                      <span className="font-bold text-ink">{source.label}</span>
                    </div>
                    <div>
                      <span className="text-ink-3 block text-label">{t.lienPriorityStatus}</span>
                      <span className="font-semibold text-condition">{t.unverified}</span>
                    </div>
                  </div>
                  <div className={cn(
                    "p-2.5 rounded-control border border-line border-l-2 text-label flex items-start gap-2",
                    listing.seniorLienRisk === "high"
                      ? "border-l-blocker-rule bg-blocker-wash/60 text-blocker"
                      : "border-l-condition-rule bg-condition-wash/50 text-ink-2"
                  )}>
                    <AlertTriangle className={cn("w-4 h-4 shrink-0 mt-0.5", listing.seniorLienRisk === "high" ? "text-blocker" : "text-condition")} />
                    <p>
                      {listing.seniorLienRisk === "high"
                        ? t.juniorSignalPresent
                        : t.juniorSignalAbsent}
                    </p>
                  </div>
                </div>
              </div>

              {showRedemptionReview && (
                <div className="p-3.5 rounded-control border border-line border-l-2 border-l-condition-rule bg-condition-wash/50 text-xs text-ink-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold flex items-center gap-1.5 text-ink">
                      <Clock className="w-4 h-4 text-condition" />
                      {t.redemptionModeledHeading}
                    </span>
                    <span className="font-mono text-label font-medium uppercase px-2 py-0.5 rounded-tag border border-condition-rule/40 bg-condition-wash/60 text-condition">
                      {derivedRedemption
                        ? (modeledRedemptionDays !== null ? format(t.stateTableDays, { days: Math.round(modeledRedemptionDays) }) : t.stateTableUnset)
                        : (redemptionDays !== null ? showRedemption(redemptionDays) : t.officialTermsRequired)}
                    </span>
                  </div>
                  <p className="leading-relaxed">
                    {derivedRedemption
                      ? format(t.stateTableBaseline, { daysPart: modeledRedemptionDays !== null ? format(t.stateTableDaysPart, { days: Math.round(modeledRedemptionDays), state: listing.state || t.thisStateFallback }) : "" })
                      : (listing.redemptionWarning || (redemptionDays !== null ? format(t.redemptionModelHint, { label: showRedemption(redemptionDays).toLowerCase(), state: listing.state }) : t.redemptionUndatedHint))}
                  </p>
                  <p className="leading-relaxed font-semibold text-ink">{t.confirmOfficialPeriods}</p>
                  <div className="grid grid-cols-2 gap-1 pt-1 text-label text-ink-3 border-t border-line">
                    <div><strong>{t.feedAuctionDate}</strong> {showDate(listing.saleDate)}</div>
                    <div><strong>{t.jurisdictionPrefix}</strong> {listing.state} · {source.label}</div>
                  </div>
                </div>
              )}

              <div className="flex items-center gap-2 pt-4 border-t border-line text-label font-mono font-bold tracking-wider text-ink-3">
                <span>{t.sec03}</span>
              </div>
              {/* Evidence-backed cash requirement. */}
              {cashToClose ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-ink uppercase tracking-wide flex items-center gap-1.5">
                      <DollarSign className="w-4 h-4 text-ink" />
                      <span>{t.cashReqEvidence}</span>
                    </h3>
                    <span className="text-xs font-extrabold text-ink">{showMoney(cashToClose.totalAcquisitionCost)}</span>
                  </div>
                  <p className="text-label leading-relaxed text-ink-3">{t.cashReqHelper}</p>
                  <div className="divide-y divide-line border border-line rounded-card bg-card text-xs">
                    {([
                      [t.purchasePriceScenario, "purchasePrice", cashToClose.purchasePrice],
                      [t.regFundsSeparate, "registrationFunds", cashToClose.registrationFunds],
                      [t.depositCredited, "creditedDeposit", cashToClose.creditedDeposit],
                      [t.buyersPremiumLabel, "buyersPremium", cashToClose.buyersPremium],
                      [t.sheriffTrusteeFee, "sheriffPoundage", cashToClose.sheriffPoundage],
                      [t.transferTax, "transferTax", cashToClose.transferTax],
                      [t.taxesSurvivingDebt, "delinquentTaxes", cashToClose.delinquentTaxes],
                      [t.otherSettlementCosts, "settlementCosts", cashToClose.settlementCosts],
                    ] as const).map(([label, field, amount]) => (
                      <div key={field} className="p-3 flex items-center justify-between gap-3">
                        <span className="text-ink-3">{label}<span className="ml-1 text-meta uppercase">({cashToClose.basis[field] ?? t.basisUnresolved})</span></span>
                        <span className="font-semibold text-ink-2">{showMoney(amount)}</span>
                      </div>
                    ))}
                    <div className="p-3 flex justify-between bg-paper"><span className="font-bold text-ink">{t.totalAcquisitionCash}</span><span className="font-extrabold text-ink">{showMoney(cashToClose.totalAcquisitionCost)}</span></div>
                    <div className="p-3 flex justify-between bg-paper"><span className="font-bold text-ink">{t.cashRemainingSettlement}</span><span className="font-extrabold text-ink">{showMoney(cashToClose.cashDueAtSettlement)}</span></div>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveTab("bidding")}
                  className="w-full text-left rounded-control border border-dashed border-line-strong bg-paper p-4 text-xs text-ink-3 hover:border-ink transition"
                >
                  {t.cashUnresolvedPrompt}{" "}
                  <span className="font-bold text-ink underline">{t.switchToSimulator}</span>
                </button>
              )}

              {/* Commercial & Multi-Family CRE Underwriting */}
              {creMetrics && (
                <div className="p-4 rounded-card border border-line bg-paper space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Scale className="w-4 h-4 text-ink-2" />
                      <h3 className="text-sm font-bold text-ink uppercase tracking-wide">{t.creHeading}</h3>
                    </div>
                    <span className="text-xs font-extrabold text-ink-2">
                      {format(t.capRateLabel, { rate: creMetrics.capitalizationRate })}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="p-2.5 rounded-control bg-card border border-line">
                      <p className="text-ink-3 text-label uppercase font-bold">{t.noiLabel}</p>
                      <p className="font-extrabold text-sm text-ink">{format(t.perYearSuffix, { amount: formatUsd(locale, creMetrics.netOperatingIncome) })}</p>
                    </div>
                    <div className="p-2.5 rounded-control bg-card border border-line">
                      <p className="text-ink-3 text-label uppercase font-bold">{t.estDscrLabel}</p>
                      <p className="font-extrabold text-sm text-ink-2">{creMetrics.estimatedDscr}x</p>
                    </div>
                    <div className="p-2.5 rounded-control bg-card border border-line">
                      <p className="text-ink-3 text-label uppercase font-bold">{t.targetYieldMaoLabel}</p>
                      <p className="font-extrabold text-sm text-ink">{formatUsd(locale, creMetrics.maxAllowableOffer)}</p>
                    </div>
                  </div>
                </div>
              )}

              <button type="button" onClick={() => setActiveTab("bidding")} className="w-full rounded-control border border-ink/15 bg-paper p-4 text-left transition hover:border-ink">
                <span className="flex items-center gap-1.5 text-sm font-bold uppercase tracking-wide text-ink"><Calculator className="h-4 w-4" />{t.reverseScenarioTitle}</span>
                <span className="mt-1 block text-xs leading-relaxed text-ink-3">{t.reverseScenarioSub}</span>
              </button>

              {/* Comparable-sale evidence */}
              <div className="space-y-3" data-testid="drawer-comparable-evidence">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-ink uppercase tracking-wide flex items-center gap-1.5">
                    <Home className="w-4 h-4 text-ink" />
                    <span>{t.compEvidenceTitle}</span>
                  </h3>
                  <span className="text-xs text-ink-3">{displayText(listing.city)}, {listing.state}</span>
                </div>
                {compsLoading ? (
                  <div className="rounded-control border border-line bg-paper p-4 text-xs text-ink-3">
                    {t.compsScanning}
                  </div>
                ) : compsData && compsData.comps.length > 0 ? (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-3 gap-2 rounded-control border border-line bg-paper p-3 text-center text-xs">
                      <div>
                        <p className="text-label font-bold uppercase text-ink-3">{t.activeComps}</p>
                        <p className="mt-0.5 font-extrabold text-ink">{compsData.stats.count}</p>
                      </div>
                      <div>
                        <p className="text-label font-bold uppercase text-ink-3">{t.medianOpening}</p>
                        <p className="mt-0.5 font-extrabold text-ink">
                          {compsData.stats.medianOpeningBid !== null
                            ? showMoney(compsData.stats.medianOpeningBid)
                            : t.unpublished}
                        </p>
                      </div>
                      <div>
                        <p className="text-label font-bold uppercase text-ink-3">{t.medianScore}</p>
                        <p className="mt-0.5 font-extrabold text-ink">
                          {compsData.stats.medianDealScore !== null ? compsData.stats.medianDealScore : "—"}
                        </p>
                      </div>
                    </div>
                    <div className="divide-y divide-line rounded-control border border-line bg-card text-xs">
                      {compsData.comps.map((item, idx) => {
                        const row = item.listing || item;
                        const compId = row.id || `comp-${idx}`;
                        const compBid = positiveNumber(row.openingBid);
                        const compSqft = positiveNumber(row.sqft);
                        return (
                          <div key={compId} className="flex items-center justify-between gap-3 p-3">
                            <div className="min-w-0">
                              <a
                                href={`/listings/${encodeURIComponent(compId)}`}
                                className="block truncate font-semibold text-ink hover:underline"
                              >
                                {displayText(row.address, compId)}
                              </a>
                              <p className="mt-0.5 text-label text-ink-3">
                                {displayText(row.city, listing.city || undefined)}, {row.state || listing.state}
                                {compSqft !== null ? ` · ${formatLocaleNumber(locale, compSqft)} ${t.sqftUnit}` : ""}
                                {typeof item.distanceKm === "number" ? ` · ${item.distanceKm.toFixed(1)} ${t.kmUnit}` : ""}
                              </p>
                            </div>
                            <div className="shrink-0 text-right">
                              <p className="font-bold text-ink">
                                {compBid !== null ? showMoney(compBid) : t.bidUnpublished}
                              </p>
                              {typeof item.score === "number" && (
                                <p className="text-label font-semibold text-ink-3">
                                  {format(t.compMatchPct, { pct: Math.round(item.score * 100) })}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-control border border-dashed border-line-strong bg-card p-4 text-xs leading-relaxed text-ink-3">
                    {format(t.compsEmpty, { km: compsData?.radiusKm ?? 16 })}
                  </div>
                )}
              </div>

              {/* Court & Legal Specifics */}
              <div className="space-y-3">
                <h3 className="text-sm font-bold text-ink uppercase tracking-wide">{t.docketDepositTitle}</h3>
                <div className="divide-y divide-line border border-line rounded-card bg-card text-xs">
                  <div className="p-3.5 flex justify-between">
                    <span className="text-ink-3 font-semibold">{t.plaintiff}</span>
                    <span className="font-medium text-ink">{displayText(listing.plaintiff)}</span>
                  </div>
                  <div className="p-3.5 flex justify-between">
                    <span className="text-ink-3 font-semibold">{t.defendant}</span>
                    <span className="font-medium text-ink">{displayText(listing.defendant)}</span>
                  </div>
                  <div className="p-3.5 flex justify-between">
                    <span className="text-ink-3 font-semibold">{t.attorneyRecord}</span>
                    <span className="font-medium text-ink">{displayText(listing.attorney)}</span>
                  </div>
                  <div className="p-3.5 flex justify-between">
                    <span className="text-ink-3 font-semibold">{t.depositTerms}</span>
                    <span className="font-medium text-ink">{displayText(listing.deposit)}</span>
                  </div>
                </div>
              </div>

              {/* Institutional Deal Execution Artifacts */}
              <div className="space-y-3">
                <h3 className="text-sm font-bold text-ink uppercase tracking-wide">{t.execDocsTitle}</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    onClick={handleDownloadLoi}
                    disabled={openingBid === null}
                    className="flex items-center justify-center gap-2 h-10 px-3 rounded-control border border-ink bg-ink text-white text-xs font-bold hover:bg-ink-2 transition shadow-sm disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{t.downloadLoi}</span>
                  </button>

                  <button
                    onClick={handleDownloadIcMemo}
                    disabled={openingBid === null || !hasValuationForMemo}
                    className="flex items-center justify-center gap-2 h-10 px-3 rounded-control border border-line bg-card text-ink text-xs font-bold hover:bg-paper transition shadow-sm disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    <span>{t.exportIcMemo}</span>
                  </button>
                </div>
                {(openingBid === null || !hasValuationForMemo) && (
                  <p className="text-label leading-relaxed text-ink-3">{t.execDocsDisabledNote}</p>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: 3D Parcel & Topography */}
          {activeTab === "3d" && (
            <div id="panel-3d" role="tabpanel" aria-labelledby="tab-3d" className="space-y-4 animate-in fade-in">
              <Parcel3DVisualizer listing={listing} />
              <div className="p-4 bg-paper rounded-control border border-line text-xs text-ink-3 space-y-1.5">
                <span className="font-bold text-ink block">{t.conceptVizOnly}</span>
                <p>{t.conceptVizBody}</p>
              </div>
            </div>
          )}

          {/* TAB 3: Bidding Simulator & AI Video Pitch */}
          {activeTab === "bidding" && (
            <div id="panel-bidding" role="tabpanel" aria-labelledby="tab-bidding" className="space-y-6 animate-in fade-in">
              <BiddingSimulator listing={listing} />
            </div>
          )}

          {/* TAB 4: Opportunity Signals & Triage Priority */}
          {activeTab === "signals" && (
            <div id="panel-signals" role="tabpanel" aria-labelledby="tab-signals" className="space-y-6 animate-in fade-in">
              <OpportunitySignalsCard listingId={listing.id} />
            </div>
          )}

          {/* Source Link */}
          {sourceLink.primaryUrl ? (
            <div className="pt-2 space-y-2">
              {sourceLink.sessionGateUrl && sourceLink.sessionGateLabel ? (
                <a
                  href={sourceLink.sessionGateUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full inline-flex min-h-10 items-center justify-center rounded-control border border-line-strong bg-paper px-4 py-2 text-center text-xs font-bold text-ink hover:bg-line transition gap-2"
                >
                  <span>{sourceLink.sessionGateLabel}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : null}
              <a
                href={sourceLink.primaryUrl}
                target="_blank"
                rel="noreferrer"
                data-testid="exact-source-listing-link"
                className="w-full inline-flex h-11 items-center justify-center rounded-control bg-card border border-line text-sm font-bold text-ink hover:bg-paper transition gap-2 shadow-sm"
              >
                <span>{sourceLink.primaryLabel || format(t.openExactListing, { source: source.label })}</span>
                <ExternalLink className="w-4 h-4" />
              </a>
              {sourceLink.rawEvidenceUrl && sourceLink.rawEvidenceLabel ? (
                <a
                  href={sourceLink.rawEvidenceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full inline-flex min-h-9 items-center justify-center rounded-control border border-line px-3 py-2 text-center text-xs font-semibold text-ink-2 hover:bg-paper transition gap-1.5"
                >
                  <span>{sourceLink.rawEvidenceLabel}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : null}
              {(sourceLink.hint || sourceLink.referenceId) ? (
                <p className="rounded-control bg-paper px-3 py-2 text-xs leading-relaxed text-ink-3">
                  {sourceLink.referenceId ? <strong className="mb-0.5 block text-ink">{sourceLink.referenceId}</strong> : null}
                  {sourceLink.hint}
                </p>
              ) : null}
            </div>
          ) : (
            <p
              data-testid="exact-source-listing-unavailable"
              className="rounded-control border border-line border-l-2 border-l-condition-rule bg-surface px-4 py-3 text-xs font-medium leading-relaxed text-ink-2"
            >
              Exact upstream record unavailable. This listing will never send you to a generic portal homepage.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
