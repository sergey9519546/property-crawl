"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowRight, Check, ExternalLink, Eye, RefreshCw } from "lucide-react";
import { classifyUnderwritingSignals, listingCatch, type ListingCatch } from "@/lib/listing-catch";
import { safeImageUrl } from "@/lib/listing-display";
import { getExactSourceListingUrl } from "@/lib/listing-links";
import { formatCountyDisplayName } from "@/lib/county-seo";
import { SOURCES } from "@/components/terminal/property-data";
import { Fact } from "@/components/evidence/fact";
import { sourceDisplayText } from "@/lib/source-display";
import { SectionHeading } from "./section-heading";
import { useLocale } from "@/components/i18n/locale-provider";
import { getPropertyPlaceholder } from "@/lib/property-placeholders";
import type { Messages } from "@/lib/i18n/messages";

type Listing = Parameters<typeof listingCatch>[0] & {
  id: string;
  address?: string | null;
  city?: string | null;
  county?: string | null;
  source?: string | null;
  sourceUrl?: string | null;
  photo?: string | null;
  propType?: string | null;
  catchSummary?: string | null;
  catchWarnings?: string[];
  titleRiskSummary?: { riskLevel?: string; actionableCount?: number } | null;
  provenance?: {
    recordId?: string | number | null;
    derivedFields?: {
      catchWarnings?: string[];
    };
  } | null;
};

const SOURCE_NAMES: Record<string, string> = {
  bid4assets: "Online tax sale",
  civilview: "Sheriff sale",
  "cuyahoga-landbank": "County land bank",
  "detroit-dlba": "City land bank",
  fannie: "Fannie Mae bank-owned",
  fdic: "FDIC bank-owned",
  freddie: "Freddie Mac bank-owned",
  gsa: "GSA federal sale",
  hud: "HUD home",
  irs: "IRS seizure",
  landbank: "Land bank",
  marshals: "US Marshals sale",
  "mecklenburg-tax": "County tax sale",
  servicelink: "Public auction",
  sheriff: "Sheriff sale",
  treasury: "Treasury seizure",
  trustee: "Trustee sale",
  usda: "USDA home",
  va: "VA home",
};

function getMitigationHeuristic(flag: string, m: Messages["home"]["catchReveal"]["mitigations"]): string | null {
  const lower = flag.toLowerCase();
  if (lower.includes("occupied") || lower.includes("eviction")) return m.occupied;
  if (lower.includes("redemption")) return m.redemption;
  if (lower.includes("senior-lien") || lower.includes("lien")) return m.lien;
  if (lower.includes("deposit") || lower.includes("certified")) return m.deposit;
  if (lower.includes("stale") || lower.includes("checked")) return m.stale;
  return null;
}

function buildCatchForReveal(listing: Listing): ListingCatch {
  const warnings = Array.isArray(listing.catchWarnings)
    ? listing.catchWarnings
    : Array.isArray(listing.provenance?.derivedFields?.catchWarnings)
    ? listing.provenance.derivedFields.catchWarnings
    : [];
  const base = listingCatch(listing, warnings);
  const persistedCatch = typeof listing.catchSummary === "string" && listing.catchSummary.trim()
    ? listing.catchSummary.trim()
    : null;
  if (!persistedCatch) return base;

  const isSevereTitleCatch = listing.titleRiskSummary?.riskLevel === "CRITICAL" || listing.titleRiskSummary?.riskLevel === "HIGH";
  const prefix = persistedCatch.slice(0, 28).toLowerCase();
  const alreadyCovered = base.flags.some((f) => f.toLowerCase().includes(prefix));
  if (base.flags.length === 0 || (warnings.length === 0 && isSevereTitleCatch && !alreadyCovered)) {
    return {
      flags: [persistedCatch, ...base.flags],
      notes: base.notes,
    };
  }
  return base;
}

/**
 * The homepage's proof moment: a real, current listing shown the way a sale
 * posts it (price first), and then the catch our rules found in it.
 * Real data only. If listings can't load, it says so and links to search.
 */
export function CatchReveal() {
  const { locale, messages, plural } = useLocale();
  const cr = messages.home.catchReveal;
  const [listings, setListings] = React.useState<Listing[]>([]);
  const [status, setStatus] = React.useState<"loading" | "ready" | "empty" | "error">("loading");
  const [index, setIndex] = React.useState(0);
  const [revealed, setRevealed] = React.useState(false);
  const [showAerial, setShowAerial] = React.useState(false);
  const [photoError, setPhotoError] = React.useState(false);
  const [aerialError, setAerialError] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    fetch("/api/listings?limit=12&maxBid=5000000", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { listings?: Listing[] }) => {
        if (cancelled) return;
        const rows = (data.listings ?? []).filter((l) => l?.id && l.address);
        setListings(rows);
        setStatus(rows.length ? "ready" : "empty");
      })
      .catch(() => !cancelled && setStatus("error"));
    return () => {
      cancelled = true;
    };
  }, []);

  const listing = listings[index] ?? null;
  React.useEffect(() => {
    setPhotoError(false);
    setAerialError(false);
  }, [listing?.id]);

  const exactSourceUrl = listing ? getExactSourceListingUrl(listing, SOURCES[String(listing.source)]?.websiteUrl) : null;
  const found = listing ? buildCatchForReveal(listing) : null;
  const warningsForSignals = listing
    ? (Array.isArray(listing.catchWarnings)
        ? listing.catchWarnings
        : Array.isArray(listing.provenance?.derivedFields?.catchWarnings)
        ? listing.provenance.derivedFields.catchWarnings
        : [])
    : [];
  const signals = listing ? classifyUnderwritingSignals(listing, warningsForSignals) : [];
  const blockerSignals = signals.filter((s) => s.tier === "blocker");
  const conditionSignals = signals.filter((s) => s.tier === "condition");
  const diligenceSignals = signals.filter((s) => s.tier === "diligence");
  const photo = listing ? safeImageUrl(listing.photo) : undefined;
  const showingPhoto = Boolean(photo && !photoError);
  const showingAerial = Boolean(!showingPhoto && showAerial && listing?.id && !aerialError);
  const place = listing ? [listing.county ? formatCountyDisplayName(String(listing.county)) : null, listing.state].filter(Boolean).join(", ") : "";

  const next = () => {
    setRevealed(false);
    setShowAerial(false);
    setPhotoError(false);
    setAerialError(false);
    setIndex((i) => (listings.length ? (i + 1) % listings.length : 0));
  };

  return (
    <section id="the-catch" className="scroll-mt-24 px-5 pt-24 pb-28 lg:px-8">
      <div className="mx-auto max-w-[1080px]">
        <SectionHeading eyebrow={cr.eyebrow} title={cr.title}>
          {cr.subtitle}
        </SectionHeading>

        <div className="relative mt-10 grid overflow-hidden rounded-card border border-line bg-card shadow-card divide-y divide-line lg:grid-cols-2 lg:divide-y-0 lg:divide-x">
          {/* Left: Architectural Filing — what the sale posts */}
          <article className="flex flex-col bg-card">
            <div className="relative h-52 w-full overflow-hidden bg-surface">
              <div aria-hidden="true" className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url("${getPropertyPlaceholder(listing?.propType, { address: listing?.address, source: listing?.source }).imageSrc}")` }} />
              {showingPhoto && photo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={photo} alt="" loading="lazy" referrerPolicy="no-referrer" className="relative h-full w-full object-cover" onError={() => setPhotoError(true)} />
              ) : showingAerial && listing?.id ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={`/api/property-image?listingId=${encodeURIComponent(listing.id)}&mode=aerial`} alt={`Aerial parcel view for ${listing.address || ""}`} loading="lazy" className="relative h-full w-full object-cover" onError={() => setAerialError(true)} />
              ) : null}
              <span className="absolute left-4 top-4 max-w-[calc(100%-2rem)] truncate rounded-tag border border-line bg-card/95 px-2.5 py-1 font-mono text-label font-medium text-ink shadow-sm">
                {showingPhoto
                  ? cr.whatPostsBadge
                  : showingAerial
                  ? `${cr.whatPostsBadge} · ${cr.aerialParcelBadge}`
                  : `${getPropertyPlaceholder(listing?.propType, { address: listing?.address, source: listing?.source }).typeLabel} · ${cr.placeholderBadge}${aerialError ? ` ${cr.aerialUnavailableSuffix}` : ""}`}
              </span>
              {!showingPhoto && !showAerial && !aerialError && listing?.id ? (
                <button
                  type="button"
                  onClick={() => setShowAerial(true)}
                  className="absolute bottom-3 right-3 rounded-control border border-line-strong bg-card/95 px-3 py-1.5 text-xs font-semibold text-ink shadow-sm hover:bg-card"
                >
                  {cr.aerialViewBtn}
                </button>
              ) : null}
            </div>
            <div className="flex flex-1 flex-col p-6 sm:p-7">
              {status === "loading" ? (
                <div aria-hidden className="space-y-3">
                  <div className="h-5 w-3/4 animate-pulse rounded bg-line" />
                  <div className="h-4 w-1/2 animate-pulse rounded bg-line" />
                  <div className="h-10 w-1/3 animate-pulse rounded bg-line" />
                </div>
              ) : listing ? (
                <>
                  <p className="text-label font-semibold uppercase tracking-wider text-ink-3">
                    {SOURCE_NAMES[String(listing.source)] ?? sourceDisplayText(String(listing.source ?? "Public sale"))}
                  </p>
                  <h3 className="mt-2 text-title font-semibold leading-snug tracking-tight text-ink">
                    <Link href={`/listings/${encodeURIComponent(listing.id)}`} prefetch={false} className="hover:underline underline-offset-4">
                      {listing.address}
                    </Link>
                  </h3>
                  {place ? <p className="mt-1 text-meta text-ink-3">{place}</p> : null}
                  <div className="mt-auto flex items-end justify-between gap-4 border-t border-line pt-5">
                    <div>
                      <p className="text-label font-semibold uppercase tracking-wider text-ink-3">{cr.openingBid}</p>
                      <p className="mt-1 text-title font-semibold tracking-tight text-ink tabular-nums"><Fact origin="printed" value={listing.openingBid} format="money" /></p>
                    </div>
                    <div className="text-right">
                      <p className="text-label font-semibold uppercase tracking-wider text-ink-3">{cr.saleDate}</p>
                      <p className="mt-1 text-meta font-semibold text-ink"><Fact origin="printed" value={listing.saleDate} format="date" /></p>
                    </div>
                  </div>
                </>
              ) : status === "empty" ? (
                <p className="text-body text-ink-2">
                  {cr.emptyListings}{" "}
                  <Link href="/listings" prefetch={false} className="font-semibold text-ink underline underline-offset-4">{cr.searchInstead}</Link>.
                </p>
              ) : (
                <p className="text-body text-ink-2">
                  {cr.loadError}{" "}
                  <Link href="/listings" prefetch={false} className="font-semibold text-ink underline underline-offset-4">{cr.searchInstead}</Link>.
                </p>
              )}
            </div>
          </article>

          {/* Right: Underwriting Brief */}
          <article
            aria-live="polite"
            className="relative flex flex-col bg-surface/40 p-6 sm:p-7"
          >
            <p className="text-label font-semibold uppercase tracking-wider text-ink-3">
              {cr.theCatchBadge}
            </p>

            {!revealed ? (
              <div className="flex flex-1 flex-col items-start justify-center py-8">
                <p className="text-title font-semibold leading-snug tracking-tight text-ink">
                  {found
                    ? signals.length > 0
                      ? plural(signals.length, cr.checksCount)
                      : messages.detailUi.catchHeadlineNone
                    : cr.defaultHeadline}
                </p>
                <p className="mt-2 max-w-[400px] text-body text-ink-2">
                  {cr.unshownSub}
                </p>
                <button
                  type="button"
                  disabled={!found}
                  onClick={() => setRevealed(true)}
                  className="mt-6 inline-flex h-11 items-center gap-2 rounded-control border border-line-strong bg-card px-5 text-meta font-semibold text-ink transition-colors hover:bg-surface disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Eye className="h-4 w-4 text-ink-2" aria-hidden /> {cr.showCatchBtn}
                </button>
              </div>
            ) : found ? (
              <div className="mt-5 flex flex-1 flex-col gap-4">
                {signals.length === 0 ? (
                  <p className="rounded-control border border-line bg-card px-3.5 py-2.5 text-body font-medium text-ink">
                    {messages.detailUi.catchHeadlineNone}
                  </p>
                ) : null}

                {blockerSignals.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-label font-semibold uppercase tracking-wider text-blocker">{messages.detailUi.tierBlockers}</p>
                    <ul className="space-y-2">
                      {blockerSignals.map((sig) => (
                        <li key={`${sig.category}-${sig.shortLabel}`} className="rounded-r-control border-l-2 border-blocker-rule bg-blocker-wash/60 px-3 py-2 text-meta text-blocker">
                          <span className="font-semibold">{sig.shortLabel}: </span>{sig.detail}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {conditionSignals.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-label font-semibold uppercase tracking-wider text-condition">{messages.detailUi.tierConditions}</p>
                    <ul className="space-y-2">
                      {conditionSignals.map((sig) => {
                        const mitigation = getMitigationHeuristic(sig.detail, cr.mitigations);
                        return (
                          <li key={`${sig.category}-${sig.shortLabel}`} className="rounded-r-control border-l-2 border-condition-rule bg-condition-wash/50 px-3 py-2 text-meta text-ink-2">
                            <p>{sig.detail}</p>
                            {mitigation ? <p className="mt-1 text-xs text-ink-3">{mitigation}</p> : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {diligenceSignals.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-label font-semibold uppercase tracking-wider text-ink-3">{messages.detailUi.tierDiligence}</p>
                    <ul className="space-y-1.5">
                      {diligenceSignals.map((sig) => (
                        <li key={`${sig.category}-${sig.shortLabel}`} className="rounded-r-control border-l-2 border-line-strong bg-card px-3 py-1.5 text-meta text-ink-2">
                          {sig.detail}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {found.notes.length > 0 ? (
                  <ul className="space-y-1.5 border-t border-line pt-3">
                    {found.notes.map((note) => (
                      <li key={note} className="flex items-start gap-2 text-meta text-ink-2">
                        <Check className="mt-1 h-3.5 w-3.5 shrink-0 text-ink-3" aria-hidden />
                        <span>{note}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <p className="mt-auto border-t border-line pt-4 text-label leading-5 text-ink-3">
                  {locale === "en"
                    ? "Built only from what the listing publishes. Title, liens and condition still need your own check."
                    : cr.disclaimer}
                </p>
              </div>
            ) : null}
          </article>
        </div>

        {listing ? (
          <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-3 text-meta font-semibold">
            <button type="button" onClick={next} className="inline-flex items-center gap-1.5 text-ink hover:underline underline-offset-4">
              <RefreshCw className="h-4 w-4" aria-hidden /> {cr.showAnother}
            </button>
            <Link href={`/listings/${encodeURIComponent(listing.id)}`} prefetch={false} className="inline-flex items-center gap-1.5 text-ink hover:underline underline-offset-4">
              {cr.openFull} <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
            {exactSourceUrl ? (
              <a href={exactSourceUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-ink-3 hover:text-ink">
                {cr.originalNotice} <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
