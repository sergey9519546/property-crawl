"use client";
import React, { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { PropertyListing, SOURCES } from "./property-data";
import { PropertyDrawer } from "./property-drawer";
import { NoticeParser } from "./notice-parser";
import { WatchlistModal } from "./watchlist-modal";
import { AlertsModal } from "./alerts-modal";

/**
 * The market map is MapLibre GL. It is mounted only once the operator has
 * driven the terminal to the map stage, so it is not first-paint content and
 * must not be in the initial bundle. It shares the ~1 MB engine chunk with the
 * storyteller's atlas, which is why deferring that one matters even though this
 * map was already correctly gated.
 *
 * The placeholder matches the map's responsive height so the swap cannot shift
 * the layout.
 */
const MarketMap = dynamic(
  () => import("./market-map").then((m) => m.MarketMap),
  {
    ssr: false,
    loading: () => (
      <div
        aria-hidden
        className="relative h-[520px] overflow-hidden bg-line sm:h-[600px] lg:h-[660px]"
      />
    ),
  },
);
import { ListingThumbnail } from "@/components/listings/listing-thumbnail";
import { CompareTray, useCompareSelection } from "@/components/listings/listing-compare";
import { useExperienceMode } from "@/components/ui/experience-mode";
import {
  Search,
  Bookmark,
  Bell,
  Calendar,
  Sparkles,
  LayoutGrid,
  ArrowRight,
  Map as MapIcon,
  SlidersHorizontal,
  Loader2,
  RotateCcw,
  X as CloseIcon,
  TrendingUp,
  ShieldCheck,
  ShieldAlert,
  ChevronDown,
  Building2,
  Filter,
  Scale,
  Crosshair,
  Radio
} from "lucide-react";
import { cn } from "@/lib/utils";
import { displayDate, displayMoney, displayText, knownNumber } from "@/lib/listing-display";
import { getExactSourceListingUrl } from "@/lib/listing-links";
import { loadListingSummary, loadServerListingPage } from "@/lib/listing-inventory";
import { sourceRecordCountsAtAddress } from "@/lib/listing-record-groups";
import { inspectPublisherPhoto } from "@server/scrapers/media-policy";
import { inspectSecondaryMedia } from "@server/scrapers/secondary-property-media";
import { sourceDisplayText } from "@/lib/source-display";
import type { SavedSearch } from "@/lib/saved-searches";
import { getUnreadAlertCount } from "@/lib/saved-searches";
import { useResolvedWorkspaceSession } from "@/components/workspace/workspace-shell";
import { CaseAction } from "@/components/research/case-action";
import {
  countActiveFilters,
  DEFAULT_TERMINAL_FILTERS,
  selectFilteredListings,
  terminalFilterReducer,
  terminalQuery,
  type TerminalSort,
  type TerminalView,
} from "@/lib/terminal-filter-store";
import { DEAL_SCORE_MEANING, SCORE_BANDS, bandForScore } from "@/lib/score-bands";
import { terminalFiltersToDiscovery } from "@/lib/discovery-query";
import { useLocale } from "@/components/i18n/locale-provider";
import { localizeDisplayDate } from "@/lib/i18n/domain";
import { formatLocaleNumber } from "@/lib/i18n/translator";
import { STATE_NAMES } from "@/lib/hero-market-suggestions";

function isObservedSourceRecord(listing: PropertyListing) {
  const provenance = listing.provenance;
  if (!provenance || typeof provenance !== "object") return false;
  const observedAt = listing.sourceObservedAt ?? provenance.observedAt;
  const publisher = typeof provenance.publisher === "string" ? provenance.publisher.trim() : "";
  const recordId = typeof provenance.recordId === "string" || typeof provenance.recordId === "number"
    ? String(provenance.recordId).trim()
    : "";
  return (provenance.origin === "live" || provenance.origin === "email_notice")
    && provenance.observed === true
    && provenance.recordKind === "source_record"
    && publisher.length > 0
    && recordId.length > 0
    && typeof observedAt === "string"
    && Number.isFinite(Date.parse(observedAt))
    && getExactSourceListingUrl(listing, SOURCES[listing.source]?.websiteUrl) !== null;
}

const STATE_LABELS: Record<string, string> = {
  AZ: "Arizona",
  FL: "Florida",
  GA: "Georgia",
  IL: "Illinois",
  NJ: "New Jersey",
  NV: "Nevada",
  OH: "Ohio",
  PA: "Pennsylvania",
  TX: "Texas",
};

export function InteractiveTerminal() {
  const { locale, messages: m, format } = useLocale();
  const tUi = m.terminalUi;
  const lUi = m.listingsUi;
  // Start empty, never seeded with the fixture records in property-data.ts. Those
  // are demo listings with invented addresses, opening bids and valuation bands;
  // seeding the feed with them meant a visitor whose inventory request failed saw
  // fabricated deals presented as real ones, under a notice claiming "last loaded
  // records remain available" when nothing had ever loaded. An empty feed that
  // says why is the honest state, and the API replaces this within a tick.
  const [listings, setListings] = useState<PropertyListing[]>([]);
  const hasLoadedInventory = React.useRef(false);
  const fullInventorySettled = React.useRef(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(new Set());
  const [watchlistHydrated, setWatchlistHydrated] = useState(false);
  const [selectedListing, setSelectedListing] = useState<PropertyListing | null>(null);
  const [isWatchlistOpen, setIsWatchlistOpen] = useState(false);
  const [isAlertsOpen, setIsAlertsOpen] = useState(false);

  // Shared filter/view store — one source of truth for grid, map, and URL.
  const [filters, dispatchFilters] = useReducer(terminalFilterReducer, DEFAULT_TERMINAL_FILTERS);
  const {
    searchQuery,
    selectedState,
    selectedSource,
    observedOnly,
    sortBy,
    minDealScore,
    minEquity,
    maxOpeningBid,
    propertyType,
    occupancy,
    seniorLienFilter,
    redemptionFilter,
    activeView,
  } = filters;
  const [isAdvancedOpen, setIsAdvancedOpen] = useState<boolean>(false);
  const [syncStatus, setSyncStatus] = useState<"loading" | "ready" | "refreshing" | "error">("loading");
  const [syncCount, setSyncCount] = useState(0);
  const [syncTotal, setSyncTotal] = useState(0);
  const [serverQueryTotal, setServerQueryTotal] = useState(0);
  const [summaryFacets, setSummaryFacets] = useState<Record<string, Record<string, number>>>({});
  const summaryFacetsRef = React.useRef<Record<string, Record<string, number>>>({});
  const summaryFreshnessRef = React.useRef<Record<string, number>>({});
  const syncTotalRef = React.useRef(0);
  const lastFetchedKeyRef = React.useRef<string>('');
  const [observedCount, setObservedCount] = useState(0);
  const [inventoryNotice, setInventoryNotice] = useState("");
  const [workspaceRecords, setWorkspaceRecords] = useState<PropertyListing[]>([]);
  const workspaceRecordsRef = React.useRef<PropertyListing[]>([]);
  const refreshGeneration = React.useRef(0);
  const [urlReady, setUrlReady] = useState(false);
  const [unreadAlertCount, setUnreadAlertCount] = useState(0);

  const refreshUnreadAlerts = React.useCallback(async () => {
    try {
      const n = await getUnreadAlertCount();
      setUnreadAlertCount(Number.isFinite(n) ? n : 0);
    } catch {
      // 401/503 or network: leave previous value; badge will be 0 or stale until unlock.
    }
  }, []);

  // /api/alerts/matches is behind the workspace session, so an anonymous
  // visitor's request is a guaranteed 401. This used to fire on mount anyway,
  // twice -- once from the effect below and once from the "modal closed"
  // effect, which also runs on mount because the modal starts closed. Every
  // anonymous page load therefore produced two console errors and fetched a
  // badge nobody could see.
  //
  // The session is a cookie the client cannot read, and the home page has no
  // WorkspaceShell to provide it, so `authenticated` is null until the hook has
  // actually asked. Null means "not known yet" and must not be treated as
  // either answer.
  const session = useResolvedWorkspaceSession();
  const { isAdvanced } = useExperienceMode();
  const alertsAuthorized = Boolean(session?.authenticated || session?.memberTools);

  useEffect(() => {
    if (!alertsAuthorized) return;
    void refreshUnreadAlerts();
  }, [alertsAuthorized, refreshUnreadAlerts]);

  // Refresh the badge when the alerts modal closes (a run may have created
  // matches). Skips the first render so closing nothing is not a refresh --
  // the effect above already covered the initial load.
  const alertsWasOpen = React.useRef(false);
  useEffect(() => {
    if (alertsAuthorized && alertsWasOpen.current && !isAlertsOpen) void refreshUnreadAlerts();
    alertsWasOpen.current = isAlertsOpen;
  }, [alertsAuthorized, isAlertsOpen, refreshUnreadAlerts]);

  useEffect(() => {
    dispatchFilters({ type: "hydrateFromSearch", search: window.location.search });
    setUrlReady(true);
  }, []);

  const currentRequestKey = useMemo(() => JSON.stringify({
    searchQuery,
    selectedState,
    selectedSource,
    observedOnly,
    propertyType,
    occupancy,
    maxOpeningBid,
    minDealScore,
    minEquity,
    sortBy,
    activeView,
  }), [searchQuery, selectedState, selectedSource, observedOnly, propertyType, occupancy, maxOpeningBid, minDealScore, minEquity, sortBy, activeView]);

  const loadListings = useCallback(async (refresh = false, targetOffset = 0, append = false) => {
    const generation = ++refreshGeneration.current;
    lastFetchedKeyRef.current = currentRequestKey;
    setSyncStatus(refresh ? "refreshing" : "loading");
    try {
      const qs = new URLSearchParams();
      if (searchQuery.trim()) qs.set("q", searchQuery.trim());
      if (selectedState !== "all") qs.set("state", selectedState);
      if (selectedSource !== "all") qs.set("source", selectedSource);
      if (observedOnly) qs.set("freshness", "observed");
      if (propertyType !== "all") qs.set("type", propertyType);
      if (occupancy !== "all") qs.set("occupancy", occupancy);
      if (maxOpeningBid !== null) qs.set("maxBid", String(maxOpeningBid));
      if (minDealScore > 0) qs.set("minScore", String(minDealScore));
      if (minEquity > 0) qs.set("minEquity", String(minEquity));
      if (sortBy === "date") qs.set("sort", "date");
      else if (sortBy === "bid") qs.set("sort", "bid-asc");
      else if (sortBy === "score") qs.set("sort", "score");
      else if (sortBy === "equity") qs.set("sort", "equity");
      else if (sortBy === "images") qs.set("sort", "images");

      const hasServerFilters = Boolean(
        searchQuery.trim()
        || selectedState !== "all"
        || selectedSource !== "all"
        || observedOnly
        || propertyType !== "all"
        || occupancy !== "all"
        || maxOpeningBid !== null
        || minDealScore > 0
        || minEquity > 0
      );
      const needsSummary = refresh || (!append && Object.keys(summaryFacetsRef.current).length === 0);
      const pageLimit = activeView === "map" ? 200 : 12;
      const [page, summary] = await Promise.all([
        loadServerListingPage<PropertyListing>(fetch, { limit: pageLimit, offset: targetOffset, queryParams: qs, forceRefresh: refresh }),
        needsSummary ? loadListingSummary(fetch).catch(() => null) : Promise.resolve(null),
      ]);
      if (generation !== refreshGeneration.current) return;

      let computedListings: PropertyListing[] = [];
      setListings((prev) => {
        if (!append) {
          computedListings = page.listings;
          return page.listings;
        }
        const seen = new Set(prev.map((l) => l.id));
        computedListings = [...prev, ...page.listings.filter((l) => !seen.has(l.id))];
        return computedListings;
      });
      setServerQueryTotal(page.total);
      if (summary?.facets) {
        summaryFacetsRef.current = summary.facets;
        if (summary.facets.freshness && typeof summary.facets.freshness === "object") {
          summaryFreshnessRef.current = summary.facets.freshness;
        }
        setSummaryFacets(summary.facets);
      } else if (page.facets && Object.keys(summaryFacetsRef.current).length === 0) {
        summaryFacetsRef.current = page.facets;
        if (page.facets.freshness && typeof page.facets.freshness === "object") {
          summaryFreshnessRef.current = page.facets.freshness;
        }
        setSummaryFacets(page.facets);
      }

      const overallTotal = summary?.total && summary.total > 0
        ? summary.total
        : (syncTotalRef.current > 0 && hasServerFilters ? syncTotalRef.current : page.total);
      syncTotalRef.current = overallTotal;
      try {
        window.sessionStorage.setItem(
          "perfectproperty:inventory-cache",
          JSON.stringify({
            listings: computedListings.slice(0, 48),
            total: overallTotal,
            truncated: false,
          }),
        );
      } catch {}
      const freshness = summaryFreshnessRef.current;
      const obsRaw = freshness?.observed;
      const unvRaw = freshness?.unverified;
      const obsTotal = Number.isFinite(obsRaw) ? obsRaw : 0;
      const unvTotal = Number.isFinite(unvRaw) ? unvRaw : 0;
      const hasValidSummaryFreshness = !hasServerFilters
        && overallTotal > 0
        && (obsRaw !== undefined || unvRaw !== undefined)
        && obsTotal + unvTotal === overallTotal;
      setSyncCount(hasValidSummaryFreshness ? overallTotal : computedListings.length);
      setSyncTotal(overallTotal);
      setObservedCount(hasValidSummaryFreshness ? obsTotal : computedListings.filter(isObservedSourceRecord).length);
      setInventoryNotice("");
      hasLoadedInventory.current = true;
      fullInventorySettled.current = true;
      setSyncStatus("ready");
    } catch {
      if (generation !== refreshGeneration.current) return;
      setSyncStatus("error");
      setInventoryNotice(hasLoadedInventory.current
        ? "Refresh failed. Last loaded records remain available; source freshness has not been confirmed."
        : "Inventory could not be loaded, so no records are shown. Unverified records are never substituted for missing ones.");
    }
  }, [searchQuery, selectedState, selectedSource, observedOnly, propertyType, occupancy, maxOpeningBid, minDealScore, minEquity, sortBy, activeView, currentRequestKey]);

  useEffect(() => {
    if (!urlReady || !hasLoadedInventory.current || !fullInventorySettled.current) return;
    if (lastFetchedKeyRef.current === currentRequestKey) return;
    void loadListings(false, 0, false);
  }, [urlReady, currentRequestKey, loadListings]);

  useEffect(() => {
    let cancelled = false;
    let idleId: number | null = null;
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let started = false;
    const startLoad = () => {
      if (cancelled || started) return;
      started = true;
      void loadListings();
    };
    const onProgress = (event: Event) => {
      if (cancelled || fullInventorySettled.current) return;
      const detail = (event as CustomEvent<{ listings?: PropertyListing[]; total?: number }>).detail;
      if (!detail || !Array.isArray(detail.listings) || detail.listings.length === 0) return;
      setListings(detail.listings);
      setSyncCount(detail.listings.length);
      setSyncTotal(Number.isSafeInteger(detail.total) && (detail.total as number) >= detail.listings.length ? (detail.total as number) : detail.listings.length);
      setObservedCount(detail.listings.filter(isObservedSourceRecord).length);
    };
    window.addEventListener("perfectproperty:inventory-progress", onProgress);
    const hash = typeof window !== "undefined" ? window.location.hash : "";
    if (hash === "#live-feed" || hash === "#live-search") {
      startLoad();
      return () => { cancelled = true; window.removeEventListener("perfectproperty:inventory-progress", onProgress); };
    }
    const onEarlyDemand = () => startLoad();
    /* progress listener registered before #live-feed early return */
    const feedEl = typeof document !== "undefined" ? document.getElementById("live-feed") : null;
    const observer = typeof IntersectionObserver !== "undefined" && feedEl
      ? new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            startLoad();
            observer?.disconnect();
          }
        }, { rootMargin: "300px 0px" })
      : null;
    if (observer && feedEl) {
      observer.observe(feedEl);
    } else if (typeof IntersectionObserver === "undefined") {
      startLoad();
    }
    window.addEventListener("perfectproperty:search", onEarlyDemand, { once: true });
    window.addEventListener("pointerdown", onEarlyDemand, { once: true, passive: true });
    window.addEventListener("keydown", onEarlyDemand, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener("perfectproperty:search", onEarlyDemand);
      window.removeEventListener("pointerdown", onEarlyDemand);
      window.removeEventListener("keydown", onEarlyDemand);
      window.removeEventListener("perfectproperty:inventory-progress", onProgress);
      observer?.disconnect();
      if (idleId !== null && typeof w.cancelIdleCallback === "function") w.cancelIdleCallback(idleId);
    };
  }, [loadListings]);

  useEffect(() => {
    try {
      const cached = window.sessionStorage.getItem("perfectproperty:inventory-cache");
      if (cached) {
        const parsed = JSON.parse(cached);
        const cachedListings = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray(parsed.listings)
            ? parsed.listings
            : null;
        if (cachedListings && cachedListings.length > 0) {
          setListings(cachedListings);
          setSyncCount(cachedListings.length);
          const cachedTotal =
            !Array.isArray(parsed) && Number.isSafeInteger(parsed?.total) && parsed.total >= cachedListings.length
              ? parsed.total
              : cachedListings.length;
          setSyncTotal(cachedTotal);
          if (!Array.isArray(parsed) && parsed?.truncated) {
            setInventoryNotice(`Showing ${cachedListings.length} of ${cachedTotal} records. The local inventory safety limit was reached.`);
          }
          setObservedCount(cachedListings.filter(isObservedSourceRecord).length);
          // Genuinely-loaded records, so a later failed refresh may honestly
          // tell the user their existing records remain.
          hasLoadedInventory.current = true;
        }
      }
    } catch {}
    try {
      const stored = window.localStorage.getItem("perfectproperty:saved-listings");
      const ids = stored ? JSON.parse(stored) : [];
      if (Array.isArray(ids)) {
        setSavedIds(new Set(ids.filter((id): id is string => typeof id === "string")));
      }
      const rawRecords = window.localStorage.getItem("perfectproperty:research-records:v1");
      const records = rawRecords && rawRecords.length < 2_000_000 ? JSON.parse(rawRecords) : [];
      if (Array.isArray(records)) {
        const valid = records.filter((item) => item && typeof item.id === "string" && typeof item.address === "string" && typeof item.source === "string" && typeof item.state === "string").slice(0, 100);
        workspaceRecordsRef.current = valid;
        setWorkspaceRecords(valid);
      }
    } catch {
      setSavedIds(new Set());
    } finally {
      setWatchlistHydrated(true);
    }
  }, []);

  useEffect(() => {
    if (!watchlistHydrated) return;
    try { window.localStorage.setItem(
      "perfectproperty:saved-listings",
      JSON.stringify(Array.from(savedIds)),
    ); } catch { setInventoryNotice("Browser storage is unavailable. Watchlist changes will last only for this session."); }
  }, [savedIds, watchlistHydrated]);

  useEffect(() => {
    const handleHeroSearch = (event: Event) => {
      const detail = (event as CustomEvent<{ query?: string; scope?: string; state?: string }>).detail;
      if (typeof detail?.query !== "string") return;
      const query = detail.query.trim();
      const stateCode = typeof detail.state === "string" && /^[A-Z]{2}$/i.test(detail.state.trim())
        ? detail.state.trim().toUpperCase()
        : undefined;

      if (detail?.scope === "state" && query.length === 2) {
        dispatchFilters({ type: "patch", patch: { selectedState: query.toUpperCase(), searchQuery: "", activeView: "grid" } });
      } else if ((detail?.scope === "county" || detail?.scope === "city") && stateCode) {
        const cleaned = detail.scope === "county"
          ? query.replace(/\s+(?:County|Parish|Borough)$/i, "").trim()
          : query;
        dispatchFilters({ type: "patch", patch: { selectedState: stateCode, searchQuery: cleaned, activeView: "grid" } });
      } else {
        dispatchFilters({ type: "setSearch", query, view: "grid" });
      }
    };

    window.addEventListener("perfectproperty:search", handleHeroSearch);
    return () => window.removeEventListener("perfectproperty:search", handleHeroSearch);
  }, []);

  const toggleSave = (id: string) => {
    setSavedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleAddParsedListing = (newListing: PropertyListing) => {
    const next = [newListing, ...workspaceRecordsRef.current.filter((item) => item.id !== newListing.id)].slice(0, 100);
    workspaceRecordsRef.current = next;
    setWorkspaceRecords(next);
    try { window.localStorage.setItem("perfectproperty:research-records:v1", JSON.stringify(next)); }
    catch { setInventoryNotice("This research record could not be saved to browser storage. Export it before closing this session."); }
    setSavedIds((prev) => new Set([...prev, newListing.id]));
    dispatchFilters({ type: "setView", view: "grid" });
    setSelectedListing(newListing);
  };

  const handleDeepCheckAddress = (addressQuery: string) => {
    const parts = addressQuery.split(",").map((p) => p.trim());
    const address = parts[0] || addressQuery;
    const city = parts[1] || null;
    const stateZip = parts[2]?.trim().split(/\s+/) || [];
    const state = stateZip[0] || "";
    const zip = stateZip[1] || null;

    const customListing: PropertyListing = {
      id: `custom-${Date.now()}`,
      address,
      city,
      county: null,
      state: state.toUpperCase(),
      zip,
      lat: null,
      lng: null,
      beds: null,
      baths: null,
      sqft: null,
      year: null,
      openingBid: null,
      estLow: null,
      estHigh: null,
      assessed: null,
      mid: null,
      ratio: null,
      equity: null,
      dealScore: null,
      saleDate: null,
      source: "manual",
      propType: null,
      occupancy: null,
      deposit: null,
      photo: null,
      images: [],
      plaintiff: null,
      defendant: null,
      judgment: null,
      attorney: null,
      redemptionDays: null,
      seniorLienRisk: undefined,
      cashToClose: null,
      status: "research",
      provenance: { recordKind: "user-entered research query" },
    };

    setSelectedListing(customListing);
  };

  const resetFilters = () => {
    dispatchFilters({ type: "resetFilters" });
  };

  const serializedFilters = terminalQuery(filters);
  const currentPath = typeof window !== "undefined" ? window.location.pathname : "/";
  const currentHash = typeof window !== "undefined" ? window.location.hash : "";
  const returnContext = `${currentPath}${serializedFilters ? `?${serializedFilters}` : ""}${currentHash}`;

  useEffect(() => {
    if (!urlReady) return;
    if (typeof window !== "undefined" && window.location.pathname === "/") {
      if (window.location.hash) {
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.hash}`);
      }
      return;
    }
    window.history.replaceState(window.history.state, "", returnContext);
  }, [urlReady, returnContext]);

  const activeFiltersCount = countActiveFilters(filters);

  const inventory = useMemo(
    () => [...workspaceRecords.filter((record) => !listings.some((item) => item.id === record.id)), ...listings],
    [workspaceRecords, listings],
  );
  const observedRecordCountsAtAddress = useMemo(() => sourceRecordCountsAtAddress(inventory, isObservedSourceRecord), [inventory]);
  const filtered = useMemo(
    () => selectFilteredListings(inventory, filters, { isObserved: isObservedSourceRecord }),
    [inventory, filters],
  );
  const compare = useCompareSelection();
  const compareLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const listing of inventory) labels[listing.id] = listing.address;
    return labels;
  }, [inventory]);

  // The grid below used to render the entire `filtered` array at once.
  // Measured on the landing page that produced 6,605 result cards in the DOM:
  // 409,430 elements and 43 MB of server-rendered HTML, 99.8% of it inside this
  // one section, because every card carries inline SVG icons. The page's LCP
  // looked fine at 392 ms on localhost, which is exactly what made this easy to
  // miss -- the cost is paid in parse, layout and interaction, not first paint,
  // and it is paid on whatever device actually loads the page.
  //
  // So the grid is bounded and grows on request. The count is deliberately the
  // same 48 the /listings workbench uses, so the two surfaces agree.
  const PAGE_SIZE = 12;
  const [visibleCount, setVisibleCount] = React.useState(PAGE_SIZE);
  // A new filter result set should start from the top again rather than inherit
  // however far the previous one had been scrolled through.
  React.useEffect(() => { setVisibleCount(PAGE_SIZE); }, [filters]);
  const hasClientOnlyFilter = Boolean(seniorLienFilter !== "all" || redemptionFilter !== "all");
  const displayCount = hasClientOnlyFilter
    ? filtered.length
    : (filtered.length < listings.length ? filtered.length : Math.max(filtered.length, serverQueryTotal));
  const visible = React.useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount],
  );
  const remaining = Math.max(0, displayCount - visible.length);

  React.useEffect(() => {
    if (!hasLoadedInventory.current) return;
    if (visibleCount > listings.length && listings.length < serverQueryTotal && syncStatus === "ready") {
      void loadListings(false, listings.length, true);
    }
  }, [visibleCount, listings.length, serverQueryTotal, syncStatus, loadListings]);

  const { knownBids, medianBid, knownEquity, avgEquity, knownScores } = useMemo(() => {
    const kb = filtered.map((listing) => knownNumber(listing.openingBid)).filter((value): value is number => value !== null).sort((a, b) => a - b);
    const ke = filtered.map((listing) => knownNumber(listing.equity)).filter((value): value is number => value !== null);
    const ks = filtered.map((listing) => knownNumber(listing.dealScore)).filter((value): value is number => value !== null);
    return {
      knownBids: kb,
      medianBid: kb.length > 0 ? kb[Math.floor(kb.length / 2)] : null,
      knownEquity: ke,
      avgEquity: ke.length > 0 ? Math.round(ke.reduce((sum, value) => sum + value, 0) / ke.length) : null,
      knownScores: ks,
    };
  }, [filtered]);
  // A sort by deal score or equity ranks nothing when no record carries one,
  // and the grid cannot tell the user that from the unchanged order it shows.
  const unrankedSortReason =
    sortBy === "score" && knownScores.length === 0
      ? "No record in this view carries a modeled triage score, so this ranking is not applied and the default order is shown."
      : sortBy === "equity" && knownEquity.length === 0
        ? "No record in this view carries a bid spread, so this ranking is not applied and the default order is shown."
        : null;
  // A minimum-score or minimum-spread filter excludes every record that lacks
  // the value, so with none carrying it the filter matches nothing at all. The
  // empty state used to tell the user to "adjust your modeled score, bid
  // spread, or opening amount range" - naming two fields no record has, and
  // sending them to tune criteria that were never the problem.
  const unvaluedFilterReason =
    minDealScore > 0 && knownScores.length === 0
      ? "No record in this view carries a modeled triage score, so a minimum-score filter excludes every property here. No record has been assigned one."
      : minEquity > 0 && knownEquity.length === 0
        ? "No record in this view carries a bid spread, so a minimum-spread filter excludes every property here. No record has one."
        : null;
  const scoreBandCounts = SCORE_BANDS.map((band) => ({
    band,
    count: knownScores.filter((score) => score >= band.min && score <= band.max).length,
  }));

  const savedListings = inventory.filter((l) => savedIds.has(l.id));
  const availableStates = Array.from(
    new Set([...Object.keys(summaryFacets.state || {}), ...listings.map((listing) => listing.state).filter(Boolean)]),
  ).sort((a, b) => (STATE_LABELS[a] ?? a).localeCompare(STATE_LABELS[b] ?? b));

  const collectFilterOptions = (baseline: string[], values: Array<string | null | undefined>) => {
    const seen = new Map<string, string>();
    for (const raw of [...baseline, ...values]) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (!value) continue;
      const key = value.toLowerCase();
      if (!seen.has(key)) seen.set(key, value);
    }
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
  };
  const availablePropertyTypes = collectFilterOptions(
    ["Single Family", "Multi-Family", "Condo", "Land"],
    [...Object.keys(summaryFacets.type || {}), ...listings.map((l) => l.propType)],
  );
  const availableOccupancies = collectFilterOptions(
    ["Vacant", "Occupied", "Unknown"],
    [...Object.keys(summaryFacets.occupancy || {}), ...listings.map((l) => l.occupancy)],
  );
  const availableSources = Array.from(
    new Set([...Object.keys(SOURCES), ...Object.keys(summaryFacets.source || {}), ...listings.map((l) => l.source).filter(Boolean)]),
  );

  return (
    <section id="live-feed" className="py-20 bg-paper border-t border-line" aria-label="Live property feed">
      <div className="mx-auto max-w-[1200px] px-4">
        {/* Terminal Header */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 mb-8">
          <div>
            <span className="text-label font-extrabold uppercase tracking-wider text-go">
              {isAdvanced ? tUi.liveTriageEyebrow : "Live listings"}
            </span>
            <h2 className="text-3xl font-bold text-ink">{isAdvanced ? tUi.engineHeading : "Search upcoming sales"}</h2>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* View switcher segmented control (<=3 choices per Cowan working memory rule) */}
            <div className="inline-flex max-w-full flex-wrap p-1 bg-paper border border-line rounded-control shadow-xs" role="group" aria-label="Terminal views">
              <button
                type="button"
                aria-pressed={activeView === "grid"}
                onClick={() => dispatchFilters({ type: "setView", view: "grid" })}
                aria-label={locale === "en" ? `Deal Grid (${formatLocaleNumber(locale, displayCount)} records)` : format(tUi.dealGridCount, { count: formatLocaleNumber(locale, displayCount) })}
                className={cn(
                  "px-3.5 py-1.5 rounded-control text-xs font-bold transition flex items-center gap-1.5",
                  activeView === "grid"
                    ? "bg-ink text-white shadow-xs"
                    : "text-ink-2 hover:text-ink"
                )}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>{locale === "en" ? `Deal Grid (${formatLocaleNumber(locale, displayCount)} records)` : format(tUi.dealGridCount, { count: formatLocaleNumber(locale, displayCount) })}</span>
              </button>

              <button
                type="button"
                aria-pressed={activeView === "map"}
                onClick={() => dispatchFilters({ type: "setView", view: "map" })}
                aria-label={locale === "en" ? `Map (${formatLocaleNumber(locale, displayCount)} records)` : format(tUi.mapCount, { count: formatLocaleNumber(locale, displayCount) })}
                className={cn(
                  "px-3.5 py-1.5 rounded-control text-xs font-bold transition flex items-center gap-1.5",
                  activeView === "map"
                    ? "bg-ink text-white shadow-xs"
                    : "text-ink-2 hover:text-ink"
                )}
              >
                <MapIcon className="w-3.5 h-3.5" />
                <span>{locale === "en" ? `Map (${formatLocaleNumber(locale, displayCount)} records)` : format(tUi.mapCount, { count: formatLocaleNumber(locale, displayCount) })}</span>
              </button>

              {(isAdvanced || session?.authenticated === true) && (
                <button
                  type="button"
                  aria-pressed={activeView === "parser"}
                  onClick={() => dispatchFilters({ type: "setView", view: "parser" })}
                  className={cn(
                    "px-3.5 py-1.5 rounded-control text-xs font-bold transition flex items-center gap-1.5",
                    activeView === "parser"
                      ? "bg-ink text-white shadow-xs"
                      : "text-ink-2 hover:text-ink"
                  )}
                >
                  <Sparkles className="w-3.5 h-3.5 fill-current" />
                  <span>{tUi.noticeParserBtn}</span>
                </button>
              )}
            </div>

            {/* Operator tools suite */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => setIsWatchlistOpen(true)}
                className="px-3 py-1.5 bg-card border border-line hover:border-ink text-ink text-xs font-bold rounded-control transition flex items-center gap-1.5 shadow-xs"
              >
                <Bookmark className="w-3.5 h-3.5 text-ink fill-ink" />
                <span>{format(tUi.watchlistCount, { count: savedIds.size })}</span>
              </button>

              <button
                onClick={() => setIsAlertsOpen(true)}
                className="px-3 py-1.5 bg-card border border-line hover:border-ink text-ink text-xs font-bold rounded-control transition flex items-center gap-1.5 shadow-xs"
                aria-label="Open Saved Searches Manager"
              >
                <Bell className="w-3.5 h-3.5 text-ink-2 fill-ink/10" />
                <span>{tUi.savedSearchesBtn}</span>
                {unreadAlertCount > 0 && (
                  <span className="ml-1 inline-flex min-w-[16px] items-center justify-center rounded-full bg-ink px-1 text-label font-bold text-white" aria-label={`${unreadAlertCount} unread alerts`}>
                    {unreadAlertCount > 9 ? "9+" : unreadAlertCount}
                  </span>
                )}
              </button>

              <Link
                href="/hunts"
                className="px-3 py-1.5 bg-card border border-line hover:border-ink text-ink text-xs font-bold rounded-control transition flex items-center gap-1.5 shadow-xs"
                title="Durable saved hunts criteria engine"
              >
                <Crosshair className="w-3.5 h-3.5 text-ink-2" />
                <span>{m.workspace.nav.hunts}</span>
              </Link>

              {(isAdvanced || session?.authenticated === true) && (
                <Link
                  href="/sources"
                  className="px-3 py-1.5 bg-card border border-line hover:border-ink text-ink text-xs font-bold rounded-control transition flex items-center gap-1.5 shadow-xs"
                  title="Source network intake and collector radar"
                >
                  <Radio className="w-3.5 h-3.5 text-ink-2" />
                  <span>Radar</span>
                </Link>
              )}
            </div>
          </div>
        </div>

        {activeView === "parser" ? (
          <NoticeParser onSaveToWatchlist={handleAddParsedListing} />
        ) : (
          <>
            {/* Live Scraper Ingestion Banner */}
            <div className="mb-4 px-4 py-2.5 bg-card rounded-control border border-line text-ink flex flex-wrap items-center justify-between gap-3 text-meta shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("w-2 h-2 rounded-full", syncStatus === "ready" && observedCount > 0 ? "bg-go-fill" : "bg-catch")} />
                <span className={cn("font-bold", syncStatus === "ready" && observedCount > 0 ? "text-ink" : "text-ink-3")}>
                  {syncStatus === "error"
                    ? (syncCount > 0 ? "Refresh failed — showing previously loaded records" : "Data API unavailable — no unverified records substituted")
                    : observedCount === 0 && syncCount > 0
                      ? "Unverified or demo feed — no source-observed records"
                      : observedCount === syncCount && syncCount > 0
                        ? "Connected to source-observed property feed"
                        : "Mixed evidence feed — verify each record"}
                </span>
                <span className="text-ink-3 hidden sm:inline">· confirm title, liens, and sale terms with the source</span>
              </div>
              <div className="flex items-center gap-3 font-mono text-label text-ink-3">
                {syncStatus === "ready" && <span className={cn("font-bold", observedCount > 0 ? "text-ink" : "text-ink-3")}>{formatLocaleNumber(locale, observedCount)} observed · {formatLocaleNumber(locale, syncCount - observedCount)} demo/unverified</span>}
                {syncStatus === "loading" && <span>Connecting to property API…</span>}
                {syncStatus === "error" && <span>{syncCount > 0 ? "Last loaded inventory retained" : "No inventory loaded"}</span>}
                <button
                  disabled={syncStatus === "loading" || syncStatus === "refreshing"}
                  onClick={() => void loadListings(true)}
                  className="bg-paper hover:bg-card border border-line disabled:opacity-60 text-ink font-bold px-3 py-1 rounded-control text-label uppercase transition tracking-wider flex items-center gap-1"
                >
                  {syncStatus === "refreshing" ? (
                    <><span className="w-2.5 h-2.5 border-2 border-ink/40 border-t-ink rounded-full animate-spin inline-block" />Refreshing…</>
                  ) : "Refresh inventory"}
                </button>
              </div>
            </div>

            {inventoryNotice && <p role="status" className="mb-4 rounded-control border border-line-strong bg-paper p-3 text-sm text-ink-2">{inventoryNotice}</p>}
            {/* Filter Bar */}
            <div className="p-4 bg-card rounded-card border border-line shadow-card mb-4 space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                {/* Search */}
                <div className="relative flex-1 min-w-[240px]">
                  <Search className="w-4 h-4 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => dispatchFilters({ type: "set", key: "searchQuery", value: e.target.value })}
                    aria-label="Search listings"
                    placeholder={tUi.searchPlaceholder}
                    className="w-full pl-9 pr-4 py-2 text-xs rounded-control border border-line-strong bg-card focus:outline-none focus:border-ink"
                  />
                </div>

                {/* State Filter */}
                <select
                  value={selectedState}
                  onChange={(e) => dispatchFilters({ type: "set", key: "selectedState", value: e.target.value })}
                  aria-label="State filter"
                  className="px-3 py-2 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2 outline-none focus:outline-none focus:ring-2 focus:ring-ink/20"
                >
                  <option value="all">{lUi.allStates}</option>
                  {selectedState !== "all" && !availableStates.includes(selectedState) && (
                    <option value={selectedState}>{selectedState.split(",").join(" / ")}</option>
                  )}
                  {availableStates.map((state) => (
                    <option key={state} value={state}>
                      {STATE_NAMES[state] ? `${STATE_NAMES[state]} (${state})` : (STATE_LABELS[state] ? `${STATE_LABELS[state]} (${state})` : state)}
                    </option>
                  ))}
                </select>

                {/* Source Filter */}
                <select
                  value={selectedSource}
                  onChange={(e) => dispatchFilters({ type: "set", key: "selectedSource", value: e.target.value })}
                  aria-label="Source filter"
                  className="px-3 py-2 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2 outline-none focus:outline-none focus:ring-2 focus:ring-ink/20"
                >
                  <option value="all">{lUi.allSources}</option>
                  {availableSources.map((key) => {
                    const s = SOURCES[key];
                    return (
                      <option key={key} value={key}>
                        {s ? s.label : key}
                      </option>
                    );
                  })}
                </select>

                {/* Sort By */}
                {(isAdvanced || session?.authenticated === true) && (
                  <button
                    type="button"
                    aria-pressed={observedOnly}
                    onClick={() => dispatchFilters({ type: "toggleObservedOnly" })}
                    className={cn("rounded-control border px-3 py-2 text-xs font-semibold transition", observedOnly ? "border-ink bg-ink text-white" : "border-line-strong bg-card text-ink-2")}
                  >Source-observed only</button>
                )}
                <select
                  value={sortBy}
                  onChange={(e) => dispatchFilters({ type: "set", key: "sortBy", value: e.target.value as TerminalSort })}
                  aria-label="Sort listings"
                  className="px-3 py-2 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2 outline-none focus:outline-none focus:ring-2 focus:ring-ink/20"
                >
                  <option value="date">Published Deadline (Soonest)</option>
                  <option value="equity">Bid Spread (Highest)</option>
                  <option value="bid">Opening Bid (Lowest)</option>
                  <option value="score">Modeled Triage Score (Highest)</option>
                  <option value="images">Most Photos</option>
                </select>

                {/* A sort that ranks by a field no record carries is not a
                    ranking. compareKnown returns 0 for every pair when the
                    value is null on both sides, so the grid silently keeps its
                    default order while the control claims "Highest". Say so. */}
                {unrankedSortReason ? (
                  <p role="status" data-testid="sort-unranked-notice" className="text-label font-medium text-ink-3">
                    {unrankedSortReason}
                  </p>
                ) : null}

                {/* Advanced Underwriting Box Trigger */}
                <button
                  type="button"
                  onClick={() => setIsAdvancedOpen(!isAdvancedOpen)}
                  className={cn(
                    "px-3 py-2 text-xs font-semibold rounded-control border transition flex items-center gap-1.5 shadow-sm",
                    isAdvancedOpen || activeFiltersCount > 0
                      ? "bg-ink text-white border-ink"
                      : "bg-card border-line-strong text-ink-2 hover:bg-paper"
                  )}
                  aria-expanded={isAdvancedOpen}
                  aria-label="Toggle institutional filters"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>{tUi.filtersBtn} {activeFiltersCount > 0 ? `(${activeFiltersCount})` : ""}</span>
                  <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", isAdvancedOpen && "rotate-180")} />
                </button>

                {/* Reset All Filters */}
                {activeFiltersCount > 0 && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="px-3 py-2 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2 hover:bg-paper transition flex items-center gap-1"
                    aria-label="Reset all filters"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>{tUi.resetBtn} ({activeFiltersCount})</span>
                  </button>
                )}
              </div>

              {/* Advanced Underwriting Drawer Tray */}
              {isAdvancedOpen && (
                <div className="pt-3 border-t border-line grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 animate-in fade-in duration-150">
                  {/* Min Deal Score */}
                  <div>
                    <label htmlFor="terminal-min-deal-score" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Min Deal Score
                    </label>
                    <select
                      id="terminal-min-deal-score"
                      value={minDealScore}
                      onChange={(e) => dispatchFilters({ type: "set", key: "minDealScore", value: Number(e.target.value) })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value={0}>Any Score</option>
                      <option value={70}>70+ (Elite Only)</option>
                      <option value={55}>55+ (Strong & Above)</option>
                      <option value={35}>35+ (Fair & Above)</option>
                    </select>
                  </div>

                  {/* Minimum modeled bid spread */}
                  <div>
                    <label htmlFor="terminal-min-bid-spread" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Min Bid Spread
                    </label>
                    <select
                      id="terminal-min-bid-spread"
                      value={minEquity}
                      onChange={(e) => dispatchFilters({ type: "set", key: "minEquity", value: Number(e.target.value) })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value={0}>Any Bid Spread</option>
                      <option value={25000}>$25,000+</option>
                      <option value={50000}>$50,000+</option>
                      <option value={75000}>$75,000+</option>
                      <option value={100000}>$100,000+</option>
                    </select>
                  </div>

                  {/* Max Opening Bid */}
                  <div>
                    <label htmlFor="terminal-max-opening-bid" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Max Opening Bid
                    </label>
                    <select
                      id="terminal-max-opening-bid"
                      value={maxOpeningBid === null ? "all" : maxOpeningBid}
                      onChange={(e) => dispatchFilters({ type: "set", key: "maxOpeningBid", value: e.target.value === "all" ? null : Number(e.target.value) })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value="all">Any Opening Bid</option>
                      <option value={50000}>Under $50k</option>
                      <option value={100000}>Under $100k</option>
                      <option value={150000}>Under $150k</option>
                      <option value={250000}>Under $250k</option>
                    </select>
                  </div>

                  {/* Property Type */}
                  <div>
                    <label htmlFor="terminal-property-type" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Property Type
                    </label>
                    <select
                      id="terminal-property-type"
                      value={propertyType}
                      onChange={(e) => dispatchFilters({ type: "set", key: "propertyType", value: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value="all">All Types</option>
                      {availablePropertyTypes.map((typeOption) => (
                        <option key={typeOption} value={typeOption}>
                          {typeOption}
                        </option>
                      ))}




                    </select>
                  </div>

                  {/* Senior Lien / Title Risk */}
                  <div>
                    <label htmlFor="terminal-senior-lien-risk" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Senior Title Risk
                    </label>
                    <select
                      id="terminal-senior-lien-risk"
                      value={seniorLienFilter}
                      onChange={(e) => dispatchFilters({ type: "set", key: "seniorLienFilter", value: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value="all">All lien flags</option>
                      <option value="clean">Low lien flag</option>
                      <option value="risk">High junior-lien flag</option>
                    </select>
                  </div>

                  {/* Occupancy */}
                  <div>
                    <label htmlFor="terminal-occupancy-filter" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Occupancy
                    </label>
                    <select
                      id="terminal-occupancy-filter"
                      aria-label="Occupancy filter"
                      value={occupancy}
                      onChange={(e) => dispatchFilters({ type: "set", key: "occupancy", value: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value="all">All Occupancy</option>
                      {availableOccupancies.map((occupancyOption) => (
                        <option key={occupancyOption} value={occupancyOption}>
                          {occupancyOption}
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* Statutory Redemption */}
                  <div>
                    <label htmlFor="terminal-redemption-status" className="block text-label font-bold uppercase tracking-wider text-ink-3 mb-1">
                      Redemption Status
                    </label>
                    <select
                      id="terminal-redemption-status"
                      value={redemptionFilter}
                      onChange={(e) => dispatchFilters({ type: "set", key: "redemptionFilter", value: e.target.value })}
                      className="w-full px-2.5 py-1.5 text-xs font-semibold rounded-control border border-line-strong bg-card text-ink-2"
                    >
                      <option value="all">All Jurisdictions</option>
                      <option value="immediate">Published 0-day term</option>
                      <option value="redemption_active">Published redemption window</option>
                    </select>
                  </div>
                </div>
              )}

              {/* Active Filter Chips */}
              {activeFiltersCount > 0 && (
                <div className="pt-2 border-t border-line flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-label font-bold text-ink-3 mr-1">Active:</span>
                  {observedOnly && <span className="inline-flex items-center gap-1 rounded-full bg-ink px-2.5 py-0.5 text-label font-semibold text-white">Source-observed<button type="button" onClick={() => dispatchFilters({ type: "set", key: "observedOnly", value: false })} aria-label="Remove observed-only filter"><CloseIcon className="h-3 w-3" /></button></span>}
                  {selectedState !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      State: {selectedState}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "selectedState", value: "all" })} aria-label="Remove state filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {selectedSource !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Source: {sourceDisplayText(SOURCES[selectedSource]?.label || selectedSource)}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "selectedSource", value: "all" })} aria-label="Remove source filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {minDealScore > 0 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Score: ≥{minDealScore}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "minDealScore", value: 0 })} aria-label="Remove score filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {minEquity > 0 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Bid spread: ≥${(minEquity / 1000).toFixed(0)}k
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "minEquity", value: 0 })} aria-label="Remove bid spread filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {maxOpeningBid !== null && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Bid: ≤${(maxOpeningBid / 1000).toFixed(0)}k
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "maxOpeningBid", value: null })} aria-label="Remove max bid filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {propertyType !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Type: {propertyType}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "propertyType", value: "all" })} aria-label="Remove property type filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {occupancy !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Occupancy: {occupancy}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "occupancy", value: "all" })} aria-label="Remove occupancy filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {seniorLienFilter !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Title: {seniorLienFilter === "clean" ? "Low lien flag" : "High junior-lien flag"}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "seniorLienFilter", value: "all" })} aria-label="Remove title risk filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                  {redemptionFilter !== "all" && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink text-white text-label font-semibold">
                      Redemption: {redemptionFilter === "immediate" ? "Published 0-day term" : "Published window"}
                      <button type="button" onClick={() => dispatchFilters({ type: "set", key: "redemptionFilter", value: "all" })} aria-label="Remove redemption filter">
                        <CloseIcon className="w-3 h-3 hover:text-white/60" />
                      </button>
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Triage Analytics Summary Bar */}
            <div className="mb-6 p-4 bg-card rounded-card border border-line shadow-card grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-control bg-ink/5 flex items-center justify-center text-ink shrink-0">
                  <LayoutGrid className="w-4 h-4" />
                </div>
                <div>
                  <p className="text-ink-3 text-label font-bold uppercase tracking-wider">Filtered Pipeline</p>
                  <p className="text-base font-extrabold text-ink">{formatLocaleNumber(locale, displayCount)} Records</p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-control bg-ink/5 flex items-center justify-center text-ink shrink-0">
                  <Calendar className="w-4 h-4" />
                </div>
                <div>
                  <p className="text-ink-3 text-label font-bold uppercase tracking-wider">Median Opening Bid</p>
                  <p className="text-base font-extrabold text-ink">{displayMoney(medianBid)}</p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-control bg-ink/5 flex items-center justify-center text-ink shrink-0">
                  <TrendingUp className="w-4 h-4" />
                </div>
                <div>
                  <p className="text-ink-3 text-label font-bold uppercase tracking-wider">Avg Bid Spread</p>
                  <p className="text-base font-extrabold text-ink">{avgEquity === null ? tUi.notModeled : `+${formatLocaleNumber(locale, avgEquity)}`}</p>
                </div>
              </div>

              {/* Interactive Deal Score Band Spectrum */}
              <div className="col-span-2 flex flex-col justify-center md:col-span-1">
                <p className="text-ink-3 text-label font-bold uppercase tracking-wider mb-1.5">Score Distribution</p>
                <div className="flex flex-wrap items-center gap-1">
                  {scoreBandCounts.map(({ band, count }) => (
                    <button
                      key={band.key}
                      type="button"
                      onClick={() => dispatchFilters({ type: "toggleMinDealScore", score: band.min })}
                      title={`${band.label} (${band.min}–${band.max}): ${count} deals. ${band.desc}`}
                      // The visible text is "{label}: {count}" - so the count is
                      // visible to everyone and was missing from the accessible
                      // name, meaning a screen-reader user could filter to a
                      // band but never learn how many deals it holds. Keep the
                      // action wording, include the visible text verbatim.
                      aria-label={`Filter Deal Score band ${band.label}: ${count} deals`}
                      className={cn(
                        "px-2 py-0.5 rounded text-label font-extrabold transition",
                        minDealScore === band.min
                          ? "text-white ring-2 ring-ink"
                          : "text-ink-2 hover:opacity-90",
                      )}
                      style={{
                        backgroundColor:
                          minDealScore === band.min
                            ? band.color
                            : `${band.color}${band.alpha}`,
                        color: minDealScore === band.min ? "#fff" : undefined,
                      }}
                    >
                      {band.label}: {count}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-label leading-4 text-ink-3" title={DEAL_SCORE_MEANING}>
                  {DEAL_SCORE_MEANING}
                </p>
              </div>
            </div>

            <CompareTray ids={compare.ids} labels={compareLabels} onRemove={compare.remove} onMakeTarget={compare.makeTarget} onClear={compare.clear} />

            {activeView === "map" ? (
              <MarketMap listings={filtered} onUnderwrite={setSelectedListing} />
            ) : (
            /* Listings Grid */
            filtered.length === 0 ? (
              <div className="p-12 text-center bg-card rounded-card border border-line shadow-card space-y-4">
                {!(syncStatus === "loading" || (!hasLoadedInventory.current && syncStatus !== "ready" && syncStatus !== "error")) && (
                  <SlidersHorizontal className="w-10 h-10 mx-auto text-ink-3" />
                )}
                {/* An empty list because the load FAILED is not an empty list
                    because the filters are narrow. Telling the user to adjust
                    their criteria here contradicted the error banner above and
                    sent them to tune filters that were never the problem. */}
                {syncStatus === "error" ? (
                  <>
                    <h3 className="text-lg font-bold text-ink">{locale === "en" ? "Inventory could not be loaded" : tUi.inventoryLoadError}</h3>
                    <p className="text-xs text-ink-3 max-w-md mx-auto">
                      The listing feed did not load, so no properties were available to compare against
                      your criteria. This is a connection or data-mode problem, not a filter problem.
                    </p>
                  </>
                ) : syncStatus === "loading" || (!hasLoadedInventory.current && syncStatus !== "ready") ? (
                  <>
                    <Loader2 className="w-8 h-8 mx-auto animate-spin text-ink-3" />
                    <h3 className="text-lg font-bold text-ink">Loading verified property records…</h3>
                    <p className="text-xs text-ink-3 max-w-md mx-auto">
                      Fetching live auction, sheriff, and government disposition inventory.
                    </p>
                  </>
                ) : (
                  <>
                    <h3 className="text-lg font-bold text-ink">{locale === "en" ? "No properties match these underwriting criteria" : tUi.noCriteriaMatch}</h3>
                    <p className="text-xs text-ink-3 max-w-md mx-auto">
                      {unvaluedFilterReason
                        ?? "Try adjusting your modeled score, bid spread, or opening amount range to capture more published records."}
                    </p>
                  </>
                )}

                {searchQuery.trim() && (
                  <div className="pt-2 max-w-md mx-auto p-4 rounded-control bg-ink text-white space-y-2 border border-white/10 shadow-md text-left">
                    <div className="flex items-center gap-2 text-white text-xs font-bold uppercase tracking-wider">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Address research workspace</span>
                    </div>
                    <p className="text-xs text-white/75">
                      Looking for <strong>&quot;{searchQuery}&quot;</strong>? Open an evidence checklist for this address. Legal and title status remains unverified until official records are attached.
                    </p>
                    <button
                      type="button"
                      onClick={() => handleDeepCheckAddress(searchQuery)}
                      className="w-full mt-2 py-2 px-4 rounded-control bg-ink-2 hover:bg-ink-3 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition border border-white/20"
                    >
                      <Scale className="w-3.5 h-3.5" />
                      <span>Open evidence checklist for &quot;{searchQuery}&quot;</span>
                    </button>
                  </div>
                )}

                <div className="pt-2">
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-line hover:bg-line-strong text-ink text-xs font-bold rounded-control transition shadow-sm"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset All Filters</span>
                  </button>
                </div>
              </div>
            ) : (
            <>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {visible.map((listing) => {
                const src = SOURCES[listing.source] || SOURCES.sheriff;
                const isSaved = savedIds.has(listing.id);
                const isObserved = isObservedSourceRecord(listing);
                const sourceRecordCountAtAddress = observedRecordCountsAtAddress.get(listing.id);
                const publisherMedia = inspectPublisherPhoto(listing);
                const secondaryMedia = publisherMedia.accepted ? null : inspectSecondaryMedia(listing);
                const cardPhoto = publisherMedia.accepted ? publisherMedia.url : secondaryMedia?.url;

                return (
                  <div
                    key={listing.id}
                    data-listing-id={listing.id}
                    className="relative bg-card rounded-card border border-line overflow-hidden shadow-card hover:shadow-raised transition duration-200 flex flex-col justify-between group"
                  >
                    <div>
                      {/* Photo + Tags */}
                      <div className="relative z-20 h-56 w-full bg-paper overflow-hidden">
                        <ListingThumbnail listingId={listing.id} address={listing.address} propType={listing.propType} source={listing.source} photo={cardPhoto} observed={isObserved} photoProvider={secondaryMedia?.accepted ? secondaryMedia.provider : undefined} photoSourceUrl={secondaryMedia?.accepted ? secondaryMedia.sourceRecordUrl : undefined} />
                        <div className="absolute top-3 left-3 z-20 flex max-w-[calc(100%-4.75rem)] flex-wrap items-center gap-1.5">
                          <span
                            className="text-label font-extrabold uppercase px-2 py-0.5 rounded-md text-white shadow-sm"
                            style={{ backgroundColor: src.color }}
                          >
                            {src.label}
                          </span>
                          <span className={cn(
                            "rounded-tag border border-line px-2 py-0.5 text-label font-semibold uppercase shadow-sm",
                            isObserved ? "bg-paper text-ink-2" : "bg-surface/95 text-ink-2",
                          )}>
                            {isObserved ? "Observed" : "Demo / unverified"}
                          </span>
                        </div>
                        <button
                          onClick={(e) => { e.stopPropagation(); toggleSave(listing.id); }}
                          aria-label={isSaved ? `Remove ${listing.address} from watchlist` : `Add ${listing.address} to watchlist`}
                          aria-pressed={isSaved}
                          className="absolute top-3 right-3 z-20 grid min-h-11 min-w-11 place-items-center rounded-full bg-card/90 backdrop-blur-md text-ink-2 hover:text-ink shadow"
                        >
                          <Bookmark className={cn("w-4 h-4", isSaved && "fill-ink text-ink")} />
                        </button>
                      </div>

                      {/* Card Content */}
                      <div className="p-5 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h3 className="font-bold text-base text-ink line-clamp-1">
                              <Link href={`/listings/${encodeURIComponent(listing.id)}?returnTo=${encodeURIComponent("/#live-feed")}`} prefetch={false} className="hover:underline underline-offset-2 after:absolute after:inset-0 after:z-10 after:content-['']">
                                {listing.address}
                              </Link>
                            </h3>
                            <p className="text-xs text-ink-3">{displayText(listing.city)}, {listing.state} · {displayText(listing.county, "County not published")}</p>
                            {sourceRecordCountAtAddress && (
                              <p className="mt-1 text-xs font-semibold text-ink">
                                {sourceRecordCountAtAddress} source records at this address
                              </p>
                            )}
                          </div>
                          <span
                            title={DEAL_SCORE_MEANING}
                            data-testid="listing-deal-score"
                            className="text-xs font-extrabold px-2.5 py-1 rounded-md shrink-0"
                            style={{
                              color: bandForScore(listing.dealScore)?.color ?? "#3d3a4f",
                              backgroundColor: `${bandForScore(listing.dealScore)?.color ?? "#5f5c6e"}18`,
                            }}
                          >
                            {knownNumber(listing.dealScore) === null
                              ? tUi.notModeled
                              : `${listing.dealScore}/99 ${bandForScore(listing.dealScore)?.label ?? ""}`.trim()}
                          </span>
                        </div>

                        {/* Metric Row */}
                        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-line text-xs">
                          <div>
                            <span className="text-ink-3 block">{lUi.openingAmountLabel}:</span>
                            <span data-testid="listing-opening-bid" className="font-bold text-ink text-sm">{displayMoney(listing.openingBid)}</span>
                          </div>
                          <div>
                            <span className="text-ink-3 font-semibold block">Modeled Bid Spread:</span>
                            <span className="font-bold text-ink text-sm">{knownNumber(listing.equity) === null ? tUi.notModeled : `+${formatLocaleNumber(locale, listing.equity!)}`}</span>
                          </div>
                        </div>

                        <p className="text-xs text-ink-3 flex items-center gap-1 pt-1">
                          <Calendar className="w-3.5 h-3.5 text-ink-3" />
                          {lUi.saleDateLabel}: <span className="font-semibold text-ink">{locale === "en" ? displayDate(listing.saleDate) : localizeDisplayDate(listing.saleDate, locale, m.common.notPublished)}</span>
                        </p>
                      </div>
                    </div>

                    <div className="relative z-20 px-5 pb-2">
                      <button
                        type="button"
                        aria-pressed={compare.ids.includes(listing.id)}
                        aria-label={`${compare.ids.includes(listing.id) ? "Remove from" : "Add to"} compare: ${listing.address}`}
                        disabled={compare.full && !compare.ids.includes(listing.id)}
                        onClick={() => compare.toggle(listing.id)}
                        className="inline-flex min-h-11 w-full items-center justify-center rounded-control border border-line-strong bg-card px-3 text-xs font-bold text-ink hover:bg-paper disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {compare.ids.includes(listing.id) ? lUi.inCompareBtn : compare.full ? lUi.compareFullBtn : lUi.compareBtn}
                      </button>
                    </div>
                    {/* Card Action */}
                    <div className="relative z-20 grid grid-cols-1 sm:grid-cols-2 gap-2 px-5 pb-5 pt-1">
                      <button
                        onClick={() => setSelectedListing(listing)}
                        className="sm:col-span-2 w-full inline-flex h-10 items-center justify-center whitespace-nowrap rounded-control bg-ink px-3 text-white text-xs font-bold hover:bg-ink-2 transition gap-1.5 shadow-sm"
                      >
                        <span>{isAdvanced ? tUi.underwriteDealBtn : "Estimate costs"}</span>
                        <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                      </button>
                      <Link
                        href={`/listings/${encodeURIComponent(listing.id)}?returnTo=${encodeURIComponent("/#live-feed")}`}
                        prefetch={false}
                        data-testid="listing-detail-link"
                        aria-label={`Open listing page for ${listing.address}`}
                        className="w-full inline-flex h-10 items-center justify-center whitespace-nowrap rounded-control border border-line-strong bg-card px-3 text-ink text-xs font-bold hover:bg-paper transition gap-1 shadow-sm"
                      >
                        <span>{lUi.viewPropertyBtn}</span>
                        <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                      </Link>
                      <CaseAction listingId={listing.id} />
                    </div>
                  </div>
                );
              })}
            </div>
            {/* Bounded render, stated plainly. Silently truncating the grid
                would make listings unreachable; this keeps every result one
                click away while keeping the initial DOM at 48 cards. */}
            
            {/* Conversion Funnel Gateway to /listings Workbench */}
            <div className="mt-10 rounded-card border border-line bg-card p-6 sm:p-8 text-center shadow-card flex flex-col items-center gap-4">
              <div className="max-w-xl space-y-1.5">
                <span className="text-label font-mono font-bold tracking-wider text-ink-2 uppercase">
                  {isAdvanced ? `INSTITUTIONAL WORKBENCH // ${syncTotal > 0 || syncCount > 0 || listings.length > 0 ? `${formatLocaleNumber(locale, syncTotal || syncCount || listings.length)}+ DISPOSITIONS` : "LIVE DISPOSITION DESK"}` : "FULL SEARCH"}
                </span>
                <h3 className="text-2xl font-bold text-ink">{isAdvanced ? "Need the full institutional triage desk?" : "Want to search every county and filter?"}</h3>
                <p className="text-xs text-ink-3">
                  {isAdvanced
                    ? `Filter across ${Object.keys(SOURCES).length} federal & county source types, calculate statutory cash-to-close carry, and inspect title priority signals nationwide.`
                    : "Search across every active county, state, price range, and sale type in one place."}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <Link
                  href={terminalFiltersToDiscovery(filters)}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-control bg-ink px-6 text-xs font-bold text-white shadow-sm hover:bg-ink-2 transition"
                >
                  <span>{isAdvanced ? "Launch Discovery Workbench" : "Browse all listings"}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </Link>
                <Link
                  href={terminalFiltersToDiscovery(filters, { view: "map" })}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-control border border-line bg-paper px-4 text-xs font-bold text-ink hover:bg-card transition"
                >
                  <MapIcon className="w-3.5 h-3.5 text-ink-2" />
                  <span>Map View</span>
                </Link>
                <Link
                  href="/hunts"
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-control border border-line bg-paper px-4 text-xs font-bold text-ink hover:bg-card transition"
                >
                  <Crosshair className="w-3.5 h-3.5 text-ink-2" />
                  <span>Automated Hunts</span>
                </Link>
              </div>
            </div>

            {visible.length < displayCount && remaining > 0 ? (
              <div className="mt-8 flex flex-col items-center gap-3">
                <button
                  type="button"
                  onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}
                  className="px-6 py-3 rounded-control bg-ink text-white text-sm font-bold transition hover:bg-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
                >
                  {format(tUi.showMoreBtn, { count: formatLocaleNumber(locale, Math.min(remaining, PAGE_SIZE)) })}
                </button>
                {/* ink-3 is the lightest text the palette allows, not a
                    guess: it measures 5.9:1 on the paper page background, and
                    WCAG AA wants 4.5:1. Anything lighter than ink-3 would fail
                    here, so this stays ink-3 rather than a paler token for
                    the sake of hierarchy. */}
                <p className="text-xs text-ink-3">
                  {format(tUi.showingMatchingOf, {
                    shown: formatLocaleNumber(locale, visible.length),
                    total: formatLocaleNumber(locale, displayCount),
                  })}
                </p>
              </div>
            ) : null}
            </>
            ))}
          </>
        )}
      </div>

      {/* Slide-over Detail Drawer */}
      <PropertyDrawer
        listing={selectedListing}
        onClose={() => setSelectedListing(null)}
        isSaved={selectedListing ? savedIds.has(selectedListing.id) : false}
        onToggleSave={toggleSave}
      />

      {/* Watchlist Modal */}
      <WatchlistModal
        isOpen={isWatchlistOpen}
        onClose={() => setIsWatchlistOpen(false)}
        savedListings={savedListings}
        onRemove={toggleSave}
        onSelectListing={setSelectedListing}
      />

      {/* Automated Alerts Modal */}
      <AlertsModal
        isOpen={isAlertsOpen}
        onClose={() => setIsAlertsOpen(false)}
        availableStates={availableStates}
        listings={inventory}
        onApply={(search: SavedSearch) => {
          dispatchFilters({
            type: "applySavedSearch",
            patch: {
              searchQuery: "",
              selectedState: search.state === "All" ? "all" : search.state,
              selectedSource: "all",
              observedOnly: false,
              minDealScore: search.minScore,
              minEquity: 0,
              maxOpeningBid: search.maxBid > 0 ? search.maxBid : null,
              propertyType: "all",
              occupancy: "all",
              seniorLienFilter: "all",
              redemptionFilter: "all",
              sortBy: "date",
              activeView: "grid",
            },
          });
          setIsAlertsOpen(false);
        }}
      />
    </section>
  );
}
