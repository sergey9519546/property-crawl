"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import { PropertyListing, SOURCES } from "./property-data";
import { displayDate, displayMoney, knownNumber, positiveNumber, safeImageUrl } from "@/lib/listing-display";
import { sourceDisplayText } from "@/lib/source-display";
import { X, Bookmark, FileText, Copy, Trash2, ImageOff } from "lucide-react";
import { ListingCompareToggle } from "@/components/listings/listing-compare";
import { bandForScore } from "@/lib/score-bands";
import { useLocale } from "@/components/i18n/locale-provider";
import { formatUsd, formatLocaleDate, formatLocaleNumber } from "@/lib/i18n/translator";

interface WatchlistProps {
  isOpen: boolean;
  onClose: () => void;
  savedListings: PropertyListing[];
  onRemove: (id: string) => void;
  onSelectListing: (listing: PropertyListing) => void;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let text = String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function supportedCashRequirement(listing: PropertyListing) {
  const details = listing.cashToCloseDetails && typeof listing.cashToCloseDetails === "object"
    ? listing.cashToCloseDetails
    : null;
  const model = typeof details?.model === "string" ? details.model : null;
  const basis = details?.basis && typeof details.basis === "object"
    ? details.basis as Record<string, unknown>
    : null;
  const supported = model === "explicit-cash-requirements-v2"
    || (model === "reported-cash-requirement-v1" && basis?.totalAcquisitionCost);
  if (!supported) return { status: "unresolved", totalAcquisitionCost: null, details: null };
  return {
    status: typeof details?.modelStatus === "string" ? details.modelStatus : "reported",
    totalAcquisitionCost: knownNumber(details?.totalAcquisitionCost ?? details?.totalCashToClose),
    details,
  };
}

function publicWatchlistListing(listing: PropertyListing) {
  const { equity, cashToClose, cashToCloseDetails, source, ...rest } = listing;
  const publicRest = {
    ...rest,
    raw: typeof rest.raw === "string" ? sourceDisplayText(rest.raw) : rest.raw,
    plaintiff: typeof rest.plaintiff === "string" ? sourceDisplayText(rest.plaintiff) : rest.plaintiff,
    defendant: typeof rest.defendant === "string" ? sourceDisplayText(rest.defendant) : rest.defendant,
    attorney: typeof rest.attorney === "string" ? sourceDisplayText(rest.attorney) : rest.attorney,
    deposit: typeof rest.deposit === "string" ? sourceDisplayText(rest.deposit) : rest.deposit,
    provenance: rest.provenance && typeof rest.provenance === "object"
      ? { ...rest.provenance, publisher: typeof rest.provenance.publisher === "string" ? sourceDisplayText(rest.provenance.publisher) : rest.provenance.publisher }
      : rest.provenance,
  };
  return {
    ...publicRest,
    source: sourceDisplayText(SOURCES[source]?.label || source),
    bidSpread: knownNumber((listing as PropertyListing & { bidSpread?: number | null }).bidSpread ?? equity),
    dealScoreMeaning: "Opening amount versus supported valuation-range midpoint; triage only, not an appraisal.",
    cashRequirement: supportedCashRequirement({ ...listing, cashToClose, cashToCloseDetails }),
  };
}

export function WatchlistModal({ isOpen, onClose, savedListings, onRemove, onSelectListing }: WatchlistProps) {
  const { locale, messages, format } = useLocale();
  const t = messages.modalsAndParser;
  const showMoney = (val: number | null | undefined, fallback = messages.drawerExtra.unpublished) =>
    locale === "en"
      ? displayMoney(val)
      : val !== null && val !== undefined && Number.isFinite(val)
        ? formatUsd(locale, val)
        : fallback;
  const showDate = (val: string | null | undefined) =>
    locale === "en"
      ? displayDate(val)
      : val
        ? formatLocaleDate(locale, val)
        : messages.drawerExtra.unpublished;

  const [portfolioRollup, setPortfolioRollup] = React.useState<{
    count: number;
    totalEstimatedValue: number | null;
    totalEstimatedEquity: number | null;
    medianDiscount: number | null;
    perState: Record<string, number>;
    perSource: Record<string, number>;
    upcomingSales: Array<{ id: string; address?: string; state?: string; saleDate?: string; openingBid?: number | null }>;
  } | null>(null);
  const [portfolioStatus, setPortfolioStatus] = React.useState<string | null>(null);
  const [portfolioLoading, setPortfolioLoading] = React.useState<boolean>(false);

  const loadPortfolioDashboard = async () => {
    setPortfolioLoading(true);
    setPortfolioStatus(null);
    try {
      const response = await fetch("/api/portfolio/dashboard?upcomingWindowDays=60&upcomingLimit=5", {
        cache: "no-store",
        credentials: "same-origin",
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setPortfolioRollup(null);
        setPortfolioStatus(body.error || t.unlockRollupMsg);
        return;
      }
      setPortfolioRollup(body);
    } catch {
      setPortfolioStatus(t.rollupServiceError);
    } finally {
      setPortfolioLoading(false);
    }
  };

  const dialogRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    dialog?.querySelector<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "Tab" && dialog) {
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const knownOpeningBids = savedListings
    .map((listing) => positiveNumber(listing.openingBid))
    .filter((value): value is number => value !== null);
  const knownBidSpreads = savedListings
    .map((listing) => knownNumber(listing.equity))
    .filter((value): value is number => value !== null);
  const knownScores = savedListings
    .map((listing) => knownNumber(listing.dealScore))
    .filter((value): value is number => value !== null);
  const totalOpeningBids = knownOpeningBids.length
    ? knownOpeningBids.reduce((sum, value) => sum + value, 0)
    : null;
  const totalBidSpread = knownBidSpreads.length
    ? knownBidSpreads.reduce((sum, value) => sum + value, 0)
    : null;
  const averageModeledScore = knownScores.length
    ? Math.round(knownScores.reduce((sum, value) => sum + value, 0) / knownScores.length)
    : null;

  const exportCsv = () => {
    if (!savedListings.length) return;
    const headers = ["ID", "Address", "City", "State", "ZIP", "Source", "Opening Bid", "Est Low", "Est High", "Bid Spread", "Deal Score (1-99, triage only)", "Cash Requirement Status", "Total Acquisition Cash", "Redemption Days", "Senior Lien Risk", "Sale Date", "Plaintiff", "Defendant"];
    const rows = savedListings.map((listing) => {
      const cash = supportedCashRequirement(listing);
      return [
      listing.id,
      listing.address,
      listing.city,
      listing.state,
      listing.zip,
      sourceDisplayText(SOURCES[listing.source]?.label || listing.source),
      listing.openingBid,
      listing.estLow,
      listing.estHigh,
      listing.equity,
      listing.dealScore,
      cash.status,
      cash.totalAcquisitionCost,
      listing.redemptionDays,
      listing.seniorLienRisk?.toLowerCase(),
      listing.saleDate,
      sourceDisplayText(listing.plaintiff || ""),
      sourceDisplayText(listing.defendant || ""),
    ].map(csvCell).join(",");
    });
    const csvContent = [headers.join(","), ...rows].join("\r\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "perfectproperty_watchlist.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const exportJson = () => {
    if (!savedListings.length) return;
    const blob = new Blob([JSON.stringify(savedListings.map(publicWatchlistListing), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "perfectproperty_watchlist.json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden flex items-center justify-center bg-black/40 backdrop-blur-sm p-4 animate-in fade-in"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="watchlist-title"
        className="w-full max-w-2xl bg-card rounded-card shadow-2xl border border-line overflow-hidden flex flex-col max-h-[85vh]"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-line flex items-center justify-between bg-card">
          <div className="flex items-center gap-2">
            <Bookmark className="w-5 h-5 text-ink fill-ink" />
            <h3 id="watchlist-title" className="text-lg font-bold text-ink">{format(t.watchlistTitle, { count: formatLocaleNumber(locale, savedListings.length) })}</h3>
          </div>
          <button onClick={onClose} aria-label={t.watchlistCloseAria} className="p-2 rounded-control text-ink-3 hover:text-ink hover:bg-paper">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Action Bar */}
        {savedListings.length > 0 && (
          <>
            <div className="px-6 py-2.5 bg-ink text-white flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-4">
                <div>
                  <span className="text-label uppercase font-bold text-white/75 block">{t.knownOpeningAmounts}</span>
                  <span className="font-extrabold text-sm text-white">
                    {showMoney(totalOpeningBids)}
                  </span>
                  <span className="block text-meta text-white/75">{format(t.watchlistPublishedRatio, { known: knownOpeningBids.length, total: savedListings.length })}</span>
                </div>
                <div>
                  <span className="text-label uppercase font-bold text-white/75 block">{t.knownBidSpread}</span>
                  <span className="font-extrabold text-sm text-white">
                    {showMoney(totalBidSpread)}
                  </span>
                  <span className="block text-meta text-white/75">{format(t.watchlistModeledRatio, { known: knownBidSpreads.length, total: savedListings.length })}</span>
                </div>
                <div>
                  <span className="text-label uppercase font-bold text-white/75 block">{t.avgModeledScore}</span>
                  <span className="font-extrabold text-sm text-white">
                    {averageModeledScore === null ? t.notModeled : `${averageModeledScore}/99`}
                  </span>
                  <span className="block text-meta text-white/75">{format(t.watchlistScoredRatio, { known: knownScores.length, total: savedListings.length })}</span>
                </div>
              </div>
              <span className="text-label font-semibold text-white/75 uppercase tracking-wider">
                {format(t.watchlistTrackedOpps, { count: formatLocaleNumber(locale, savedListings.length) })}
              </span>
            </div>

            <div className="px-6 py-3 bg-paper border-b border-line flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-ink-3 font-medium">{t.savedSourceRecords}</span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadPortfolioDashboard()}
                  disabled={portfolioLoading}
                  className="px-3 py-1.5 bg-card border border-line-strong text-xs font-bold text-ink rounded-control hover:bg-paper transition flex items-center gap-1 shadow-sm disabled:opacity-50"
                >
                  <span>{portfolioLoading ? t.loadingRollup : t.portfolioRollup}</span>
                </button>
                <button
                  onClick={exportCsv}
                  className="px-3 py-1.5 bg-card border border-line-strong text-xs font-bold text-ink rounded-control hover:bg-paper transition flex items-center gap-1 shadow-sm"
                >
                  <FileText className="w-3.5 h-3.5 text-ink" />
                  <span>{t.exportCsv}</span>
                </button>
                <button
                  onClick={exportJson}
                  className="px-3 py-1.5 bg-card border border-line-strong text-xs font-bold text-ink rounded-control hover:bg-paper transition flex items-center gap-1 shadow-sm"
                >
                  <Copy className="w-3.5 h-3.5 text-ink" />
                  <span>{t.exportJson}</span>
                </button>
              </div>
            </div>
            {portfolioStatus && (
              <div className="px-6 py-2.5 bg-paper border-b border-line-strong text-xs text-ink-2 flex items-center justify-between gap-2">
                <span>{portfolioStatus}</span>
                <a href="/account" className="font-bold underline shrink-0">{t.unlockWorkspace}</a>
              </div>
            )}
            {portfolioRollup && (
              <div className="px-6 py-3 bg-paper border-b border-line text-xs space-y-2" data-testid="portfolio-dashboard-rollup">
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-control bg-card border border-line p-2">
                    <span className="block text-label font-bold uppercase text-ink-3">{t.serverEstValue}</span>
                    <strong className="text-sm text-ink">{showMoney(portfolioRollup.totalEstimatedValue)}</strong>
                  </div>
                  <div className="rounded-control bg-card border border-line p-2">
                    <span className="block text-label font-bold uppercase text-ink-3">{t.serverEstSpread}</span>
                    <strong className="text-sm text-ink">{showMoney(portfolioRollup.totalEstimatedEquity)}</strong>
                  </div>
                  <div className="rounded-control bg-card border border-line p-2">
                    <span className="block text-label font-bold uppercase text-ink-3">{t.medianDiscount}</span>
                    <strong className="text-sm text-ink">
                      {typeof portfolioRollup.medianDiscount === "number" && Number.isFinite(portfolioRollup.medianDiscount)
                        ? `${Math.round(portfolioRollup.medianDiscount * 100)}%`
                        : t.notModeled}
                    </strong>
                  </div>
                </div>
                {Object.keys(portfolioRollup.perState || {}).length > 0 && (
                  <p className="text-label text-ink-3">
                    <strong className="text-ink">{t.statesPrefix}</strong>{" "}
                    {Object.entries(portfolioRollup.perState).map(([st, c]) => `${st} (${c})`).join(", ")}
                  </p>
                )}
              </div>
            )}
          </>
        )}

        {/* Listings List */}
        <div className="p-6 overflow-y-auto space-y-3 flex-1">
          {savedListings.length === 0 ? (
            <div className="text-center py-12 text-ink-3 space-y-2">
              <Bookmark className="w-10 h-10 mx-auto text-ink-3" />
              <p className="font-semibold text-ink">{t.noSavedTitle}</p>
              <p className="text-xs">{t.noSavedBody}</p>
            </div>
          ) : (
            savedListings.map((l) => {
              const photoUrl = safeImageUrl(l.photo);
              const score = knownNumber(l.dealScore);
              const scoreBand = bandForScore(score);
              return (
              <div
                key={l.id}
                className="flex items-center justify-between p-4 rounded-control border border-line hover:border-ink bg-card transition group"
              >
                <button
                  type="button"
                  onClick={() => { onSelectListing(l); onClose(); }}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-4 text-left"
                >
                  {photoUrl ? (
                    <img src={photoUrl} alt="" className="h-14 w-14 rounded-control object-cover" />
                  ) : (
                    <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-control bg-paper text-ink-3" aria-label={t.noPhotoAria}>
                      <ImageOff className="h-4 w-4" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="font-bold text-sm text-ink truncate">{l.address}</p>
                    <p className="text-xs text-ink-3 truncate">
                      {showMoney(l.openingBid)} · {t.watchlistSalePrefix} {showDate(l.saleDate)}
                    </p>
                  </div>
                </button>

                <div className="flex items-center gap-3">
                  <Link
                    href={`/listings/${encodeURIComponent(l.id)}`}
                    onClick={onClose}
                    className="rounded-control border border-line-strong px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-paper transition shrink-0"
                  >
                    View
                  </Link>
                  <ListingCompareToggle listingId={l.id} className="h-10 shrink-0" />
                  <span
                    className="text-xs font-extrabold px-2.5 py-1 rounded-control"
                    style={
                      scoreBand
                        ? { backgroundColor: `${scoreBand.color}${scoreBand.alpha}`, color: scoreBand.color }
                        : { backgroundColor: "var(--color-line)", color: "var(--color-ink-3)" }
                    }
                  >
                    {score === null ? t.notModeled : `${Math.round(score)}/99`}
                  </span>
                  <button
                    onClick={() => onRemove(l.id)}
                    aria-label={format(t.removeFromWatchlistAria, { address: l.address })}
                    className="p-1.5 text-ink-3 hover:text-catch-ink transition"
                    title={t.removeFromWatchlistTitle}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
