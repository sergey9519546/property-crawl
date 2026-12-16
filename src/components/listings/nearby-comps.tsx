"use client";

import * as React from "react";
import Link from "next/link";
import { Building2, MapPin, ExternalLink, Loader2, Compass } from "lucide-react";
import { getWatchlistComps, type WatchlistCompsResponse, type WatchlistCompItem } from "@/lib/intelligence-client";
import { sourceDisplayText } from "@/lib/source-display";
import { bandForScore } from "@/lib/score-bands";
import { useLocale } from "@/components/i18n/locale-provider";

interface NearbyCompsProps {
  listingId: string;
  targetAddress?: string;
  targetSqft?: number | null;
  targetOpeningBid?: number | null;
}

function formatMoney(amount: number | null | undefined, notPublishedLabel: string): string {
  if (amount == null || !Number.isFinite(amount)) return notPublishedLabel;
  return `$${Math.round(amount).toLocaleString()}`;
}

export function NearbyComps({
  listingId,
  targetAddress,
  targetSqft,
  targetOpeningBid,
}: NearbyCompsProps) {
  const { locale, messages: m, plural, format } = useLocale();
  const [data, setData] = React.useState<WatchlistCompsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    getWatchlistComps(listingId, { radiusKm: 8, sqftBand: 0.3, limit: 6 })
      .then((res) => {
        if (!active) return;
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error && err.message ? err.message : "__FAILED_LOAD__");
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [listingId]);

  if (loading) {
    return (
      <div className="rounded-card border border-line bg-card p-6 shadow-sm">
        <div className="flex items-center gap-3">
          <Loader2 className="h-4 w-4 animate-spin text-ink-3" />
          <p className="text-xs font-medium text-ink-3">{m.detailUi.compsLoading}</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-card border border-line bg-card p-6 shadow-sm">
        <p className="text-xs font-medium text-catch-ink">{m.detailUi.compsFailed}: {error === "__FAILED_LOAD__" ? m.detailUi.nearbyCompsFailedLoad : error}</p>
      </div>
    );
  }

  if (!data) {
    return null;
  }

  const comps = Array.isArray(data.comps) ? data.comps : [];

  return (
    <div className="rounded-card border border-line bg-card p-6 shadow-sm sm:p-7">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-4">
        <div>
          <h2 className="text-base font-bold text-ink flex items-center gap-2">
            <Compass className="h-4 w-4 text-ink-3" />
            {m.detailUi.nearbyCompsTitle}
          </h2>
          <p className="mt-1 text-xs text-ink-3">
            {format(m.detailUi.nearbyCompsSubtitle, { target: targetAddress || m.detailUi.nearbyCompsSubjectFallback })}
          </p>
        </div>
        {comps.length > 0 && (
          <div className="flex items-center gap-2 text-xs">
            <span className="rounded-control bg-paper px-2.5 py-1 font-bold text-ink border border-line">
              {plural(comps.length, m.detailUi.compsFound)}
            </span>
            {data.stats.medianOpeningBid !== null && (
              <span className="rounded-control bg-line px-2.5 py-1 font-medium text-ink-2">
                {m.detailUi.medianLabel} {formatMoney(data.stats.medianOpeningBid, m.detailUi.nearbyCompsNotPublished)}
              </span>
            )}
          </div>
        )}
      </div>

      {comps.length === 0 ? (
        <div className="mt-4 rounded-control border border-dashed border-line bg-paper p-4 text-center">
          <p className="text-xs text-ink-3">
            {m.detailUi.nearbyCompsEmpty}
          </p>
          <p className="mt-1 text-label text-ink-3">
            {m.detailUi.nearbyCompsEmptyHint}
          </p>
        </div>
      ) : (
        <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {comps.map((comp) => {
            const id = comp.id || comp.listing?.id;
            const address = comp.address || comp.listing?.address || m.detailUi.nearbyCompsAddressNotPub;
            const city = comp.city || comp.listing?.city;
            const state = comp.state || comp.listing?.state;
            const openingBid = comp.openingBid ?? comp.listing?.openingBid;
            const dealScore = comp.dealScore ?? comp.listing?.dealScore;
            const sqft = comp.sqft ?? comp.listing?.sqft;
            const kmUnit = locale === "ru" ? "км" : locale === "hy" ? "կմ" : "km";
            const distance = typeof comp.distanceKm === "number" ? `${comp.distanceKm.toFixed(1)} ${kmUnit}` : null;

            if (!id) return null;

            return (
              <Link
                key={id}
                href={`/listings/${encodeURIComponent(id)}`}
                prefetch={false}
                className="group flex flex-col justify-between rounded-control border border-line bg-paper p-4 transition hover:border-line-strong hover:bg-card hover:shadow-md"
              >
                <div>
                  <div className="flex items-center justify-between text-xs font-semibold text-ink-3">
                    <span className="flex items-center gap-1">
                      <MapPin className="h-3 w-3 text-ink-3" />
                      {distance ? format(m.detailUi.nearbyCompsDistanceAway, { distance }) : m.detailUi.nearbyCompsNearby}
                    </span>
                    {dealScore != null && (
                      <span className="rounded-control bg-line px-1.5 py-0.5 text-label font-bold text-ink" style={{ color: bandForScore(dealScore)?.color }}>
                        {format(m.detailUi.nearbyCompsScoreLabel, { score: Math.round(dealScore) })}
                      </span>
                    )}
                  </div>
                  <h3 className="mt-2 text-xs font-bold text-ink group-hover:text-ink-2 transition-colors line-clamp-2">
                    {address}
                  </h3>
                  {city && state && (
                    <p className="text-label text-ink-3 mt-0.5">{city}, {state}</p>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-line pt-3 text-xs">
                  <div>
                    <span className="block text-meta text-ink-3 uppercase font-medium">{m.listingsUi.openingAmountLabel}</span>
                    <span className="font-bold text-ink">{formatMoney(openingBid, m.detailUi.nearbyCompsNotPublished)}</span>
                  </div>
                  {sqft != null && sqft > 0 && (
                    <div className="text-right">
                      <span className="block text-meta text-ink-3 uppercase font-medium">{m.detailUi.nearbyCompsAreaLabel}</span>
                      <span className="font-semibold text-ink-2">{sqft.toLocaleString()} {m.detailUi.nearbyCompsSqFtUnit}</span>
                    </div>
                  )}
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
