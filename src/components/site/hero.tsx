"use client";

import * as React from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowRight, Building2, Database, Flag, Globe2, House, Map as MapIcon, MapPin, Search, Undo2 } from "lucide-react";
import { EASE_OUT } from "./motion";
import { useLocale } from "@/components/i18n/locale-provider";
import {
  buildMarketSuggestions,
  mergeMarketListings,
  STATE_NAMES,
  type ListingMarket,
  type MarketSuggestion,
} from "@/lib/hero-market-suggestions";

// Dead static H1_WORDS removed; headline flows from i18n h.headline

/**
 * Hero — Unicorn Studio WebGL shader in a rounded panel (arcade structure).
 * Frosted glass applied ONLY to the URL input field (glass-input token).
 * Toggle and buttons use solid/opaque styling (NOT pill, NOT glass).
 */

export function Hero() {
  const { messages, format } = useLocale();
  const h = messages.home.hero;
  const h1Words = h.headline.split(/\s+/);
  const [url, setUrl] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [selectedMarket, setSelectedMarket] = React.useState<MarketSuggestion | null>(null);
  const [suggestions, setSuggestions] = React.useState<MarketSuggestion[]>([]);
  const [suggestionsOpen, setSuggestionsOpen] = React.useState(false);
  const [activeSuggestion, setActiveSuggestion] = React.useState(-1);
  const blurTimerRef = React.useRef<number | null>(null);
  const queryUrl = url.trim();
  const deferredUrl = React.useDeferredValue(queryUrl);
  const [marketListings, setMarketListings] = React.useState<ListingMarket[]>([]);

  React.useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
    };
  }, []);

  const placeholder = h.placeholder;

  React.useEffect(() => {
    if (deferredUrl.length < 2 || /^https?:\/\//i.test(deferredUrl)) {
      setSuggestions([]);
      setSuggestionsOpen(false);
      return;
    }

    if (selectedMarket?.label === deferredUrl) {
      setSuggestionsOpen(false);
      return;
    }

    const matches = buildMarketSuggestions(deferredUrl, marketListings, 8);
    setSuggestions(matches);
    setSuggestionsOpen(matches.length > 0);
    setActiveSuggestion(-1);
  }, [deferredUrl, selectedMarket, marketListings]);

  React.useEffect(() => {
    if (queryUrl.length < 2 || /^https?:\/\//i.test(queryUrl) || selectedMarket?.label === queryUrl) {
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/listings?q=${encodeURIComponent(queryUrl)}&limit=12&mode=autocomplete`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) return;
        const payload = (await response.json().catch(() => null)) as { listings?: ListingMarket[] } | null;
        const incoming = Array.isArray(payload?.listings) ? payload.listings : [];
        if (incoming.length === 0 || controller.signal.aborted) return;
        setMarketListings((prev) => mergeMarketListings(prev, incoming));
      } catch {
        // Free-text search remains available if live autocomplete fails or aborts.
      }
    }, 100);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [queryUrl, selectedMarket]);

  const selectSuggestion = (suggestion: MarketSuggestion) => {
    setUrl(suggestion.label);
    setSelectedMarket(suggestion);
    setSuggestionsOpen(false);
    setActiveSuggestion(-1);
    setStatus(`${suggestion.label} selected.`);
  };

  // A picked state/county/city market opens Discover with real filters.
  const listingsHref = (() => {
    const label = url.trim();
    if (!label) return "/listings";
    if (selectedMarket?.label === label) {
      const parts = selectedMarket.id.split(":");
      const st = parts.length >= 2 ? parts[parts.length - 1] : "";
      if (selectedMarket.kind === "state") return `/listings?state=${encodeURIComponent(selectedMarket.query)}`;
      if (selectedMarket.kind === "county") return `/listings?state=${encodeURIComponent(st)}&county=${encodeURIComponent(selectedMarket.query)}`;
      if (selectedMarket.kind === "city") {
        const params = new URLSearchParams({ q: selectedMarket.query });
        if (/^[A-Z]{2}$/i.test(st)) params.set("state", st.toUpperCase());
        return `/listings?${params.toString()}`;
      }
      if (selectedMarket.kind === "country") return "/listings";
      return `/listings?q=${encodeURIComponent(selectedMarket.query)}`;
    }
    const cityStateMatch = label.match(/^(.+?),\s*([A-Z]{2})(?:\s+\d{5})?$/i);
    if (cityStateMatch && STATE_NAMES[cityStateMatch[2].toUpperCase()]) {
      const params = new URLSearchParams({
        q: cityStateMatch[1].trim(),
        state: cityStateMatch[2].toUpperCase(),
      });
      return `/listings?${params.toString()}`;
    }
    return `/listings?q=${encodeURIComponent(label)}`;
  })();

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const label = url.trim();
    const matchedSuggestion = selectedMarket?.label === label ? selectedMarket : null;
    const query = matchedSuggestion ? matchedSuggestion.query : label;
    const state = matchedSuggestion ? matchedSuggestion.id.split(":").pop() : undefined;

    if (!label) {
      setStatus("Enter a city, county, state, ZIP, or address first.");
      return;
    }

    setSuggestionsOpen(false);
    setStatus(`Opening listings for ${label}.`);
    window.location.assign(listingsHref);
  };

  return (
    <section
      id="hero"
      className="relative isolate w-full overflow-visible bg-paper pt-24 pb-20 sm:pt-32 sm:pb-24 lg:pt-36 lg:pb-28"
    >
      {/* Subtle architectural cadastral plat grid */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-4 z-0 overflow-hidden rounded-card border border-line bg-paper"
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,var(--color-line)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-line)_1px,transparent_1px)] [background-size:48px_48px] opacity-45"
        />
      </div>

      {/* Content */}
      <motion.div
        data-testid="hero-content"
        className="hero-content relative z-10 mx-auto flex w-full max-w-4xl flex-col items-center px-5 text-center sm:px-10"
      >
        <div
          data-testid="hero-content-stack"
          className="flex w-full flex-col items-center px-4 py-6 sm:px-8 sm:py-8"
        >
        <motion.h1
          aria-label={h.headline}
          className="font-serif text-display font-normal tracking-tight text-ink"
          style={{ margin: 0, maxWidth: 680 }}
        >
          <span aria-hidden className="flex flex-wrap justify-center gap-x-[0.25em]">
            {h1Words.map((w, i) => (
              <motion.span
                key={i}
                className="inline-block"
                initial={{ opacity: 1, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.45, delay: 0.04 + i * 0.035, ease: EASE_OUT }}
              >
                {w}
              </motion.span>
            ))}
          </span>
        </motion.h1>

        <motion.p
          initial={{ opacity: 1, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, delay: 0.15, ease: EASE_OUT }}
          className="mt-4 max-w-2xl text-lead font-normal text-ink-2 sm:mt-6"
        >
          {h.subtitle}

        </motion.p>

        {/* Crisp architectural search bar */}
        <motion.form
          initial={{ opacity: 1, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, delay: 0.24, ease: EASE_OUT }}
          onSubmit={handleSubmit}
          className="hero-search-shell relative z-20 mt-8 flex w-full max-w-2xl items-center gap-2 self-center rounded-control border border-line-strong bg-card p-1.5 shadow-card sm:mt-10"
        >
          <Search className="ml-3 h-4 w-4 shrink-0 text-ink-3" aria-hidden />
          <input
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setSelectedMarket(null);
              setStatus("");
            }}
            onFocus={() => {
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
              setSuggestionsOpen(suggestions.length > 0);
            }}
            onBlur={() => {
              if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
              blurTimerRef.current = window.setTimeout(() => {
                setSuggestionsOpen(false);
                blurTimerRef.current = null;
              }, 300);
            }}
            onKeyDown={(event) => {
              const hasSearchAllRow = deferredUrl.length >= 2;
              const maxIndex = hasSearchAllRow ? suggestions.length : suggestions.length - 1;
              if (!suggestionsOpen || maxIndex < 0) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveSuggestion((current) => Math.min(current + 1, maxIndex));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveSuggestion((current) => Math.max(current - 1, 0));
              } else if (event.key === "Enter" && activeSuggestion >= 0) {
                event.preventDefault();
                if (hasSearchAllRow && activeSuggestion === suggestions.length) {
                  window.location.assign(`/listings?q=${encodeURIComponent(deferredUrl)}`);
                } else if (suggestions[activeSuggestion]) {
                  selectSuggestion(suggestions[activeSuggestion]);
                }
              } else if (event.key === "Escape") {
                setSuggestionsOpen(false);
              }
            }}
            type="text"
            role="combobox"
            aria-label={h.inputAria}
            aria-autocomplete="list"
            aria-controls="hero-address-suggestions"
            aria-expanded={suggestionsOpen}
            aria-activedescendant={
              activeSuggestion >= 0 ? `hero-address-suggestion-${activeSuggestion}` : undefined
            }
            placeholder={placeholder}
            autoComplete="off"
            className="min-w-0 flex-1 bg-transparent py-2.5 text-body leading-none text-ink placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="submit"
            aria-label={h.searchMarketAria}
            className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-control bg-ink px-4 text-meta font-semibold text-card transition-colors hover:bg-ink-2"
          >
            <span>{messages.listingsUi.searchBtn}</span>
            <ArrowRight className="h-4 w-4" aria-hidden />
          </button>

          {suggestionsOpen ? (
            <ul
              id="hero-address-suggestions"
              role="listbox"
              aria-label={h.suggestionsAria}
              className="absolute left-0 right-0 top-[calc(100%+8px)] overflow-hidden rounded-control border border-line-strong bg-card p-1.5 text-left shadow-raised"
            >
              {suggestions.map((suggestion, index) => (
                <li
                  id={`hero-address-suggestion-${index}`}
                  key={suggestion.id}
                  role="option"
                  aria-selected={activeSuggestion === index}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSuggestion(suggestion);
                  }}
                  onClick={() => selectSuggestion(suggestion)}
                  className={`flex cursor-pointer items-center gap-3 rounded-control px-3.5 py-3 text-sm font-medium text-ink transition-colors ${
                    activeSuggestion === index ? "bg-paper ring-1 ring-line-strong" : "hover:bg-paper"
                  }`}
                >
                  {suggestion.kind === "address" ? <House className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  {suggestion.kind === "city" ? <Building2 className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  {suggestion.kind === "county" ? <MapIcon className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  {suggestion.kind === "state" ? <Flag className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  {suggestion.kind === "area" ? <MapPin className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  {suggestion.kind === "country" ? <Globe2 className="h-4 w-4 shrink-0 text-ink" aria-hidden /> : null}
                  <span className="min-w-0 flex-1">{suggestion.label}</span>
                  <span className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-3">
                    {suggestion.description}
                  </span>
                </li>
              ))}
              {deferredUrl.length >= 2 ? (
                <li
                  id={`hero-address-suggestion-${suggestions.length}`}
                  key="search-database-all"
                  role="option"
                  aria-selected={activeSuggestion === suggestions.length}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    window.location.assign(`/listings?q=${encodeURIComponent(deferredUrl)}`);
                  }}
                  onClick={() => window.location.assign(`/listings?q=${encodeURIComponent(deferredUrl)}`)}
                  className={`flex cursor-pointer items-center justify-between border-t border-line bg-go/10 px-3.5 py-3 text-sm font-semibold text-ink transition-colors ${
                    activeSuggestion === suggestions.length ? "bg-go/25 ring-1 ring-line-strong" : "hover:bg-go/20"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Database className="h-4 w-4 text-go" />
                    {format(h.searchAllPrefix, { query: deferredUrl })}
                  </span>
                  <span className="flex items-center gap-1 text-xs font-bold uppercase tracking-wider text-go">
                    {h.allListings} <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                </li>
              ) : null}
            </ul>
          ) : null}
        </motion.form>

        {/* Quick actions: sample market and nationwide database */}
        <div className="relative mt-6 flex flex-wrap items-center justify-center gap-3 self-center text-meta font-medium">
          <motion.button
            type="button"
            onClick={() => {
              setUrl("Cleveland, OH");
              setStatus("Opening Cleveland, OH listings.");
              window.location.assign("/listings?q=Cleveland&state=OH");
            }}
            initial={{ opacity: 1, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: 0.36, ease: EASE_OUT }}
            className="inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-card px-3.5 py-2 text-ink transition-colors hover:bg-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
          >
            <Undo2 className="h-3.5 w-3.5 text-ink-2" aria-hidden />
            {h.tryCleveland}
          </motion.button>
          <Link
            href={listingsHref}
            prefetch={false}
            className="inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-card px-3.5 py-2 font-semibold text-ink transition-colors hover:bg-surface"
          >
            <Database className="h-3.5 w-3.5 text-ink-2" aria-hidden />
            {h.browseListings}
            <ArrowRight className="h-3.5 w-3.5 text-ink-2" aria-hidden />
          </Link>
        </div>
        <p className="sr-only" aria-live="polite">{status}</p>
        </div>
      </motion.div>
    </section>
  );
}
