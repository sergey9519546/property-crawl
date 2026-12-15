"use client";

import Link from "next/link";
import * as React from "react";
import { configureMapLibreWorker } from "@/lib/maplibre-client";
import "maplibre-gl/dist/maplibre-gl.css";
import { AERIAL_IMAGERY_STYLE, OPENFREEMAP_POSITRON_STYLE, RASTER_STREET_STYLE } from "@/lib/map-style";
import { attachBasemapFallback, isBasemapErrorEvent, switchBasemapStyle } from "@/lib/map-controller";
import { fetchParcelBoundaryCached } from "@/lib/parcel-boundary-cache";
import { ArrowRight, LocateFixed, MapPin, Minus, Plus, X } from "lucide-react";
import type { LngLatBoundsLike, Map as MapLibreMap, Marker as MapLibreMarker } from "maplibre-gl";
import type { Feature as GeoJsonFeature } from "geojson";
import { displayMoney, displayText, knownNumber } from "@/lib/listing-display";
import { inspectMapLocation, groupMapLocations, inspectParcelBoundaryInputs } from "@/lib/listing-map-policy";
import { sourceDisplayText } from "@/lib/source-display";
import { cleanCountyDisplay } from "@/lib/county-display";
import { ListingCompareToggle } from "@/components/listings/listing-compare";
import { useLocale } from "@/components/i18n/locale-provider";
import { formatLocaleNumber, formatUsd, interpolate } from "@/lib/i18n/translator";
import { PropertyListing, SOURCES } from "./property-data";

type MarketMapProps = {
  listings: PropertyListing[];
  onUnderwrite: (listing: PropertyListing) => void;
  returnTo?: string;
};

type MarkerEntry = { ids: string[]; element: HTMLButtonElement; marker: MapLibreMarker };
type MapView = { center: string; zoom: string };
type GeocodedListing = PropertyListing & { lat: number; lng: number };

const DEFAULT_VIEW: MapView = { center: "-98.5795,39.8283", zoom: "3.25" };

function isGeocoded(listing: PropertyListing): listing is GeocodedListing {
  return inspectMapLocation(listing).accepted;
}

function usePrefersReducedMotion() {
  const [reduced, setReduced] = React.useState(false);
  React.useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return reduced;
}

export function MarketMap({ listings, onUnderwrite, returnTo }: MarketMapProps) {
  const { locale, messages } = useLocale();
  const t = messages.mapsUi;
  const fmtCount = React.useCallback(
    (value: number) => (locale === "en" ? String(value) : formatLocaleNumber(locale, value)),
    [locale],
  );
  const money = React.useCallback(
    (value: unknown, fallback = "—") => {
      if (locale === "en") return displayMoney(value, fallback);
      const n = knownNumber(value);
      return n !== null ? formatUsd(locale, n) : fallback;
    },
    [locale],
  );

  const mapContainerRef = React.useRef<HTMLDivElement>(null);
  const mapRef = React.useRef<MapLibreMap | null>(null);
  const maplibreRef = React.useRef<typeof import("maplibre-gl") | null>(null);
  const markersRef = React.useRef<MarkerEntry[]>([]);
  const listingsRef = React.useRef<GeocodedListing[]>([]);
  const reducedMotionRef = React.useRef(false);
  const fitListingsRef = React.useRef<() => void>(() => undefined);
  const homeViewRef = React.useRef<MapView>(DEFAULT_VIEW);

  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [mapReady, setMapReady] = React.useState(false);
  const [mapCreated, setMapCreated] = React.useState(false);
  const [mapUnavailable, setMapUnavailable] = React.useState(false);
  const [mapLayer, setMapLayer] = React.useState<"street" | "aerial">("street");
  const [mapView, setMapView] = React.useState<MapView>(DEFAULT_VIEW);
  const [announcement, setAnnouncement] = React.useState("");
  const [parcelBoundary, setParcelBoundary] = React.useState<any>(null);
  const parcelBoundaryRef = React.useRef<any>(null);
  const fallbackUsedRef = React.useRef(false);
  const initializedLayerRef = React.useRef<"street" | "aerial" | null>(null);
  const shouldReduceMotion = usePrefersReducedMotion();
  parcelBoundaryRef.current = parcelBoundary;

  const mappable = React.useMemo(() => listings.filter(isGeocoded), [listings]);
  const locationGroups: GeocodedListing[][] = React.useMemo(() => groupMapLocations(mappable), [mappable]);
  const selected = mappable.find((listing) => listing.id === selectedId) ?? null;
  const related = selected ? locationGroups.find((group) => group.some((listing) => listing.id === selected.id)) ?? [] : [];

  listingsRef.current = mappable;
  reducedMotionRef.current = shouldReduceMotion;

  const syncView = React.useCallback((map: MapLibreMap) => {
    const center = map.getCenter();
    setMapView({ center: `${center.lng.toFixed(4)},${center.lat.toFixed(4)}`, zoom: map.getZoom().toFixed(2) });
  }, []);

  const selectListing = React.useCallback((listing: GeocodedListing, focus = true) => {
    setSelectedId(listing.id);
    const score = knownNumber(listing.dealScore);
    setAnnouncement(
      score !== null
        ? interpolate(t.mmSelectedWithScore, { address: listing.address, score })
        : interpolate(t.mmSelectedNoScore, { address: listing.address }),
    );
    if (!focus || !mapRef.current) return;
    const map = mapRef.current;
    map.stop();
    const camera = {
      center: [listing.lng, listing.lat] as [number, number],
      zoom: Math.max(map.getZoom(), 10.5),
      offset: typeof window !== "undefined" && window.innerWidth >= 900 ? ([-150, 0] as [number, number]) : ([0, -90] as [number, number]),
    };
    if (reducedMotionRef.current) map.jumpTo(camera);
    else map.easeTo({ ...camera, duration: 500 });
  }, [t]);

  React.useEffect(() => {
    markersRef.current.forEach(({ ids, element }) => {
      const active = selectedId !== null && ids.includes(selectedId);
      element.dataset.active = active ? "true" : "false";
      element.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }, [selectedId, selected, mappable]);

  const applyParcelLayers = React.useCallback((map: MapLibreMap, data: any) => {
    if (!data || data.__error || !map.isStyleLoaded()) return;
    try {
      const parcelSource = map.getSource("selected-parcel-source") as any;
      if (parcelSource) {
        parcelSource.setData(data);
      } else {
        map.addSource("selected-parcel-source", { type: "geojson", data });
        map.addLayer({
          id: "selected-parcel-fill",
          type: "fill",
          source: "selected-parcel-source",
          paint: {
            "fill-color": "#181529",
            "fill-opacity": 0.22,
          },
        });
        map.addLayer({
          id: "selected-parcel-line",
          type: "line",
          source: "selected-parcel-source",
          paint: {
            "line-color": "#181529",
            "line-width": 2.5,
          },
        });
      }

      if (data.properties?.setbackGeometry) {
        const setbackFeature: GeoJsonFeature = {
          type: "Feature",
          geometry: data.properties.setbackGeometry,
          properties: {},
        };
        const setbackSource = map.getSource("selected-setback-source") as any;
        if (setbackSource) {
          setbackSource.setData(setbackFeature);
        } else {
          map.addSource("selected-setback-source", { type: "geojson", data: setbackFeature });
          map.addLayer({
            id: "selected-setback-line",
            type: "line",
            source: "selected-setback-source",
            paint: {
              "line-color": "#3d3a4f",
              "line-width": 1.5,
              "line-dasharray": [2, 2],
            },
          });
        }
      }
    } catch (_) {
      // Gracefully continue if layer creation encounters style race condition.
    }
  }, []);

  React.useEffect(() => {
    const parcelPreflight = selected ? inspectParcelBoundaryInputs(selected) : null;
    if (!selectedId || !parcelPreflight?.eligible) {
      setParcelBoundary(null);
      const map = mapRef.current;
      if (map && map.isStyleLoaded()) {
        const pSrc = map.getSource("selected-parcel-source") as any;
        if (pSrc) pSrc.setData({ type: "FeatureCollection", features: [] });
        const sSrc = map.getSource("selected-setback-source") as any;
        if (sSrc) sSrc.setData({ type: "FeatureCollection", features: [] });
      }
      return;
    }

    let active = true;
    const query = new URLSearchParams();
    if (selectedId) query.set("listingId", selectedId);
    if (parcelPreflight.apn) query.set("apn", parcelPreflight.apn);
    if (parcelPreflight.state) query.set("state", parcelPreflight.state);
    if (parcelPreflight.county) query.set("county", parcelPreflight.county);
    if (parcelPreflight.lat !== null) query.set("lat", String(parcelPreflight.lat));
    if (parcelPreflight.lng !== null) query.set("lng", String(parcelPreflight.lng));

    void fetchParcelBoundaryCached(`/api/parcel-boundary?${query.toString()}`, selectedId)
      .then((data) => {
        if (!active || !data || (data as { __error?: string }).__error) return;
        setParcelBoundary(data);
        const map = mapRef.current;
        if (map) applyParcelLayers(map, data);
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [applyParcelLayers, selectedId, selected, mappable]);

  React.useEffect(() => {
    const container = mapContainerRef.current;
    if (!container) return;
    let disposed = false;
    let loadTimeout: number | null = null;
    let detachFallback: (() => void) | null = null;

    void import("maplibre-gl")
      .then(configureMapLibreWorker)
      .then((maplibre) => {
        if (disposed || !mapContainerRef.current) return;
        const map = new maplibre.Map({
          container: mapContainerRef.current,
          style: OPENFREEMAP_POSITRON_STYLE,
          center: [-98.5795, 39.8283],
          zoom: 3.25,
          minZoom: 2,
          maxZoom: 18,
          attributionControl: false,
        });
        initializedLayerRef.current = "street";
        fallbackUsedRef.current = false;
        maplibreRef.current = maplibre;
        mapRef.current = map;
        setMapCreated(true);
        map.addControl(
          new maplibre.AttributionControl({
            compact: true,
            customAttribution: "OpenFreeMap · OpenStreetMap · U.S. Geological Survey",
          }),
          "bottom-left",
        );

        let fallbackApplied = false;
        let tileErrorAfterFallback = false;
        const rehydrateSelectedParcel = () => {
          if (!disposed && parcelBoundaryRef.current) {
            applyParcelLayers(map, parcelBoundaryRef.current);
          }
        };
        const switchToRasterFallback = () => {
          if (disposed || fallbackApplied) return false;
          fallbackApplied = true;
          fallbackUsedRef.current = true;
          try {
            switchBasemapStyle(map, RASTER_STREET_STYLE, rehydrateSelectedParcel);
            return true;
          } catch {
            return false;
          }
        };
        detachFallback = attachBasemapFallback(map, RASTER_STREET_STYLE, {
          shouldFallback: () => initializedLayerRef.current !== "aerial",
          onFallback: () => {
            fallbackApplied = true;
            fallbackUsedRef.current = true;
          },
          onRehydrate: rehydrateSelectedParcel,
        });
        const updateView = () => syncView(map);
        const markReady = () => {
          if (disposed || tileErrorAfterFallback) return;
          setMapReady(true);
          setMapUnavailable(false);
          syncView(map);
          rehydrateSelectedParcel();
        };
        map.on("moveend", updateView);
        map.on("zoomend", updateView);
        let fallbackTimeoutId: number | null = null;
        const checkReady = () => {
          if (disposed) return;
          if (!tileErrorAfterFallback && (map.loaded() || (!fallbackApplied && map.isStyleLoaded()))) {
            markReady();
            map.off("styledata", checkReady);
            map.off("idle", checkReady);
          }
        };
        map.on("styledata", checkReady);
        map.on("idle", checkReady);
        map.once("load", markReady);
        map.on("error", (event: unknown) => {
          if (disposed || map.loaded()) return;
          if (!isBasemapErrorEvent(event, map)) return;
          if (fallbackApplied && !map.isStyleLoaded() && initializedLayerRef.current !== "aerial") {
            tileErrorAfterFallback = true;
            setMapUnavailable(true);
          }
        });
        loadTimeout = window.setTimeout(() => {
          if (disposed || map.loaded() || map.isStyleLoaded()) return;
          if (!switchToRasterFallback()) {
            tileErrorAfterFallback = true;
            setMapUnavailable(true);
          } else {
            fallbackTimeoutId = window.setTimeout(() => {
              if (!map.loaded() && !map.isStyleLoaded() && !disposed) setMapUnavailable(true);
            }, 5_000);
          }
        }, 3_500);
        const origRemove = map.remove.bind(map);
        map.remove = () => {
          detachFallback?.();
          if (fallbackTimeoutId !== null) window.clearTimeout(fallbackTimeoutId);
          map.off("styledata", checkReady);
          map.off("idle", checkReady);
          return origRemove();
        };
      })
      .catch(() => {
        if (!disposed) setMapUnavailable(true);
      });

    return () => {
      disposed = true;
      detachFallback?.();
      if (loadTimeout !== null) window.clearTimeout(loadTimeout);
      markersRef.current.forEach(({ marker }) => marker.remove());
      markersRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
      maplibreRef.current = null;
      initializedLayerRef.current = null;
    };
  }, [applyParcelLayers, syncView]);

  React.useEffect(() => {
    const map = mapRef.current;
    if (!map || initializedLayerRef.current === mapLayer) return;
    initializedLayerRef.current = mapLayer;
    const nextStyle = mapLayer === "aerial"
      ? AERIAL_IMAGERY_STYLE
      : (fallbackUsedRef.current ? RASTER_STREET_STYLE : OPENFREEMAP_POSITRON_STYLE);
    switchBasemapStyle(map, nextStyle, () => {
      if (parcelBoundaryRef.current) applyParcelLayers(map, parcelBoundaryRef.current);
    });
  }, [applyParcelLayers, mapLayer]);

  React.useEffect(() => {
    const map = mapRef.current;
    const maplibre = maplibreRef.current;
    if (!mapCreated || !map || !maplibre) return;
    markersRef.current.forEach(({ marker }) => marker.remove());
    markersRef.current = [];

    locationGroups.forEach((group) => {
      const listing = group[0];
      const source = SOURCES[listing.source] ?? SOURCES.sheriff;
      const element = document.createElement("button");
      element.type = "button";
      element.className = "live-market-marker";
      element.dataset.testid = "map-marker";
      element.dataset.recordCount = String(group.length);
      element.dataset.active = listing.id === selectedId ? "true" : "false";
      element.setAttribute(
        "aria-label",
        group.length > 1
          ? interpolate(t.mmAriaMulti, { count: fmtCount(group.length), address: listing.address })
          : interpolate(t.mmAriaSingle, { address: listing.address }),
      );
      element.setAttribute("aria-controls", "live-market-map-preview");
      element.setAttribute("aria-pressed", listing.id === selectedId ? "true" : "false");
      element.style.setProperty("--marker-color", source.color);
      for (const [className, value] of [
        ["live-market-marker__halo", ""],
        ["live-market-marker__pin", group.length > 1 ? String(group.length) : "•"],
        ["live-market-marker__label", group.length > 1 ? interpolate(t.mmMultiLabel, { count: fmtCount(group.length) }) : `${displayText(listing.city, listing.county || listing.state)}, ${listing.state}`],
      ]) {
        const span = document.createElement("span");
        span.className = className;
        span.setAttribute("aria-hidden", "true");
        span.textContent = value;
        element.appendChild(span);
      }
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        selectListing(listing);
      });
      const marker = new maplibre.Marker({ element, anchor: "center" }).setLngLat([listing.lng, listing.lat]).addTo(map);
      markersRef.current.push({ ids: group.map((record) => record.id), element, marker });
    });

    const fitListings = () => {
      const current = listingsRef.current;
      if (current.length === 0) {
        const camera = { center: [-98.5795, 39.8283] as [number, number], zoom: 3.25 };
        homeViewRef.current = DEFAULT_VIEW;
        setMapView(DEFAULT_VIEW);
        if (reducedMotionRef.current || !map.isStyleLoaded()) map.jumpTo(camera);
        else map.easeTo({ ...camera, duration: 450 });
        return;
      }
      if (current.length === 1) {
        const listing = current[0];
        const camera = { center: [listing.lng, listing.lat] as [number, number], zoom: 10.75 };
        const home = { center: `${listing.lng.toFixed(4)},${listing.lat.toFixed(4)}`, zoom: "10.75" };
        homeViewRef.current = home;
        setMapView(home);
        if (reducedMotionRef.current || !map.isStyleLoaded()) map.jumpTo(camera);
        else map.easeTo({ ...camera, duration: 450 });
        return;
      }
      const bounds = new MapLibreBounds();
      current.forEach((listing) => bounds.extend([listing.lng, listing.lat]));
      const boundsArray = bounds.toArray() as LngLatBoundsLike;
      const padding = { top: 72, right: window.innerWidth >= 900 ? 400 : 54, bottom: 72, left: 54 };
      const homeCamera = map.cameraForBounds(boundsArray, { padding, maxZoom: 11.5 });
      if (homeCamera?.center) {
        const center = homeCamera.center;
        const [homeLng, homeLat] = Array.isArray(center)
          ? center
          : "lng" in center
            ? [center.lng, center.lat]
            : [center.lon, center.lat];
        const home = {
          center: `${homeLng.toFixed(4)},${homeLat.toFixed(4)}`,
          zoom: (homeCamera.zoom ?? map.getZoom()).toFixed(2),
        };
        homeViewRef.current = home;
        setMapView(home);
      }
      map.fitBounds(boundsArray, {
        padding,
        maxZoom: 11.5,
        duration: reducedMotionRef.current || !map.isStyleLoaded() ? 0 : 500,
      });
    };
    fitListingsRef.current = fitListings;
    fitListings();

    return () => {
      markersRef.current.forEach(({ marker }) => marker.remove());
      markersRef.current = [];
    };
  }, [mapCreated, locationGroups, selectListing, t, fmtCount]);

  const changeZoom = (delta: number) => {
    const map = mapRef.current;
    if (!map) return;
    map.stop();
    const nextZoom = Math.max(2, Math.min(18, map.getZoom() + delta));
    const center = map.getCenter();
    setMapView({
      center: `${center.lng.toFixed(4)},${center.lat.toFixed(4)}`,
      zoom: nextZoom.toFixed(2),
    });
    if (reducedMotionRef.current || !map.isStyleLoaded()) map.jumpTo({ zoom: nextZoom });
    else map.easeTo({ zoom: nextZoom, duration: 300 });
  };

  const resetView = () => {
    setSelectedId(null);
    setMapView(homeViewRef.current);
    fitListingsRef.current();
  };

  return (
    <section
      data-testid="market-map"
      data-map-engine="maplibre"
      data-map-ready={mapReady ? "true" : "false"}
      data-map-unavailable={mapUnavailable ? "true" : "false"}
      data-map-center={mapView.center}
      data-map-zoom={mapView.zoom}
      data-map-motion={shouldReduceMotion ? "reduced" : "full"}
      aria-label={t.mmRegionAria}
      className="overflow-hidden rounded-card border border-line bg-card shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <h3 className="mt-1 font-bold text-ink">{t.mmHeading}</h3>
          <p className="text-xs text-ink-3">
            {interpolate(t.mmCountSummary, { records: fmtCount(mappable.length), locations: fmtCount(locationGroups.length) })}
          </p>
          {listings.length > mappable.length && (
            <p className="mt-1 text-xs text-ink-3">
              {interpolate(t.mmNeedCoords, { count: fmtCount(listings.length - mappable.length) })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label={t.mmLayerGroupAria} className="inline-flex rounded-control border border-line bg-card p-1 shadow-sm">
            <button
              type="button"
              aria-pressed={mapLayer === "street"}
              onClick={() => setMapLayer("street")}
              className={`min-h-9 rounded-control px-2.5 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink ${
                mapLayer === "street" ? "bg-ink text-white" : "text-ink-2 hover:bg-paper hover:text-ink"
              }`}
            >
              {t.mmLayerStreet}
            </button>
            <button
              type="button"
              aria-pressed={mapLayer === "aerial"}
              onClick={() => setMapLayer("aerial")}
              className={`min-h-9 rounded-control px-2.5 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink ${
                mapLayer === "aerial" ? "bg-ink text-white" : "text-ink-2 hover:bg-paper hover:text-ink"
              }`}
            >
              {t.mmLayerAerial}
            </button>
          </div>
          <div className="flex items-center gap-1 rounded-control border border-line bg-card p-1 shadow-sm">
            <MapControl label={t.mmZoomOutAria} onClick={() => changeZoom(-1)}><Minus className="h-4 w-4" aria-hidden /></MapControl>
            <MapControl label={t.mmResetAria} onClick={resetView}><LocateFixed className="h-4 w-4" aria-hidden /></MapControl>
            <MapControl label={t.mmZoomInAria} onClick={() => changeZoom(1)}><Plus className="h-4 w-4" aria-hidden /></MapControl>
          </div>
        </div>
      </div>

      <div className="relative h-[520px] overflow-hidden bg-line sm:h-[600px] lg:h-[660px]" data-map-center={mapView.center} data-map-zoom={mapView.zoom} data-map-motion={shouldReduceMotion ? "reduced" : "full"}>
        <div className="absolute inset-0 z-0 grid place-items-center bg-[radial-gradient(circle_at_50%_45%,#f5f6f7,#e5e7eb)] text-center"><div className="max-w-sm px-6 text-ink-3"><MapPin className="mx-auto h-7 w-7" aria-hidden /><p className="mt-2 text-xs font-semibold">{t.mmLoadingLayer}</p></div></div>
        <div ref={mapContainerRef} data-testid="live-market-maplibre" aria-label={t.mmCanvasAria} className="live-market-maplibre absolute inset-0 z-[1]" />

        {mapUnavailable ? (
          <div className="absolute inset-0 z-20 overflow-auto bg-paper/95 p-5 backdrop-blur-sm">
            <div role="status" className="mx-auto max-w-3xl rounded-card border border-line bg-card p-4 shadow-sm"><p className="font-bold text-ink">{t.mmTilesDownTitle}</p><p className="mt-1 text-xs leading-5 text-ink-3">{t.mmTilesDownBody}</p></div>
            <div data-testid="map-fallback-list" className="mx-auto mt-3 grid max-w-3xl gap-2 sm:grid-cols-2">
              {mappable.map((listing) => (
                <button key={listing.id} type="button" onClick={() => selectListing(listing, false)} className="flex min-h-16 items-center justify-between gap-3 rounded-card border border-line bg-card px-4 py-3 text-left shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink" aria-label={interpolate(t.mmInspectNoTilesAria, { address: listing.address })}>
                  <span className="min-w-0"><span className="block truncate text-sm font-bold text-ink">{listing.address}</span><span className="block text-xs text-ink-3">{[displayText(listing.city, listing.state), listing.state].filter(Boolean).join(", ")}{listing.county ? ` · ${interpolate(t.mmCountySuffix, { county: cleanCountyDisplay(listing.county) })}` : ""}</span></span>
                  <span className="shrink-0 rounded-control bg-paper px-2 py-1 text-xs font-extrabold text-ink-2">{knownNumber(listing.dealScore) ?? "—"}</span>
                </button>
              ))}
            </div>
            <p className="mx-auto mt-4 max-w-3xl text-meta font-semibold text-ink-3">{t.mmOsmAttribution}</p>
          </div>
        ) : null}

        {selected ? <MapPreview listing={selected} relatedListings={related} onSelect={(listing) => selectListing(listing, false)} onClose={() => setSelectedId(null)} onUnderwrite={onUnderwrite} parcelBoundary={parcelBoundary} returnTo={returnTo} money={money} /> : null}

        {mappable.length === 0 ? <div className="absolute inset-0 z-20 grid place-items-center bg-paper px-6 text-center"><div className="max-w-md"><MapPin className="mx-auto h-8 w-8 text-ink-3" aria-hidden /><p className="mt-3 font-bold text-ink-2">{t.mmEmptyTitle}</p><p className="mt-2 text-sm leading-relaxed text-ink-3">{t.mmEmptyBody}</p></div></div> : null}
      </div>
      <p className="sr-only" aria-live="polite">{announcement}</p>
    </section>
  );
}

function MapControl({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-label={label} onClick={onClick} className="grid h-11 w-11 place-items-center rounded-control text-ink-2 transition-colors hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink">{children}</button>;
}

function MapPreview({
  listing,
  onClose,
  onUnderwrite,
  parcelBoundary,
  relatedListings,
  onSelect,
  returnTo,
  money,
}: {
  listing: PropertyListing;
  onClose: () => void;
  onUnderwrite: (listing: PropertyListing) => void;
  parcelBoundary?: any;
  relatedListings: GeocodedListing[];
  onSelect: (listing: GeocodedListing) => void;
  returnTo?: string;
  money: (value: unknown, fallback?: string) => string;
}) {
  const { locale, messages } = useLocale();
  const t = messages.mapsUi;
  const pProps = parcelBoundary?.properties;
  const parcelSqft = knownNumber(pProps?.lotSqft);
  const parcelAcres = knownNumber(pProps?.lotAcres);
  const parcelFrontage = knownNumber(pProps?.frontageFt);
  const parcelDepth = knownNumber(pProps?.depthFt);
  const parcelArea = parcelSqft !== null
    ? interpolate(t.mmParcelSqft, { sqft: formatLocaleNumber(locale, parcelSqft) })
    : parcelAcres !== null
      ? interpolate(t.mmParcelAc, { acres: formatLocaleNumber(locale, parcelAcres) })
      : t.mmAreaNotReported;
  const parcelDimensions = parcelFrontage !== null && parcelDepth !== null
    ? ` · ${formatLocaleNumber(locale, parcelFrontage)}′ × ${formatLocaleNumber(locale, parcelDepth)}′`
    : t.mmDimsNotReported;
  const score = knownNumber(listing.dealScore);
  const detailHref = returnTo
    ? `/listings/${encodeURIComponent(listing.id)}?returnTo=${encodeURIComponent(returnTo)}`
    : `/listings/${encodeURIComponent(listing.id)}`;

  return (
    <article id="live-market-map-preview" data-testid="map-listing-preview" aria-label={interpolate(t.mmSelectedListingAria, { address: listing.address })} className="absolute bottom-4 left-4 right-4 z-30 rounded-card border border-line bg-card/95 p-4 shadow-overlay backdrop-blur-xl sm:left-auto sm:w-[390px]">
      <button type="button" onClick={onClose} aria-label={t.mmClosePreviewAria} className="absolute right-3 top-3 grid h-10 w-10 place-items-center rounded-control text-ink-3 hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink"><X className="h-4 w-4" aria-hidden /></button>
      <div className="pr-11">
        <p className="text-label font-extrabold uppercase tracking-[0.12em] text-ink-3">
          {sourceDisplayText(SOURCES[listing.source]?.label ?? listing.source)} · {score !== null ? interpolate(t.mmModeledScore, { score }) : t.mmUnscored}
        </p>
        <h4 className="mt-1 text-lg font-bold tracking-[-0.02em] text-ink">
          <Link href={detailHref} className="hover:underline underline-offset-4">
            {listing.address}
          </Link>
        </h4>
        <p className="mt-1 flex items-center gap-1 text-xs text-ink-3">
          <MapPin className="h-3.5 w-3.5" aria-hidden /> {displayText(listing.city, listing.state)}, {listing.state}{listing.county ? ` · ${interpolate(t.mmCountySuffix, { county: cleanCountyDisplay(listing.county) })}` : ""}
        </p>
      </div>
      {relatedListings.length > 1 && (
        <div className="mt-3 border-t border-line pt-3">
          <p className="text-xs font-semibold text-ink-3">{interpolate(t.mmRecordsAtLocation, { count: relatedListings.length })}</p>
          <div className="mt-2 flex max-h-24 flex-wrap gap-2 overflow-auto">
            {relatedListings.map((record) => (
              <button key={record.id} type="button" aria-pressed={record.id === listing.id} onClick={() => onSelect(record)} className={`rounded-control border px-2 py-1 text-xs ${record.id === listing.id ? "border-ink bg-ink text-white" : "border-line-strong text-ink-2"}`}>
                {sourceDisplayText(record.id)}
              </button>
            ))}
          </div>
        </div>
      )}
      {pProps ? (
        <div className="mt-2.5 flex items-center justify-between gap-3 rounded-control border border-line bg-paper px-2.5 py-1.5 text-label font-mono">
          <span className="flex items-center gap-1.5 font-bold text-ink-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-ink-3" aria-hidden="true" />
            {t.mmParcelPrefix} {parcelArea}{parcelDimensions}
          </span>
          <span className="shrink-0 rounded-control bg-catch-wash px-1.5 py-0.5 text-meta font-extrabold uppercase text-catch-ink">
            {t.mmNotASurvey}
          </span>
        </div>
      ) : null}
      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <MapStat label={t.mmReportedLabel} value={money(listing.openingBid)} />
        <MapStat label={t.mmModeledValueLabel} value={money(listing.mid, t.mmNotModeled)} />
        <MapStat label={t.mmBidSpreadLabel} value={money(listing.equity, t.mmNotModeled)} green />
      </div>
      <div className="mt-3">
        <ListingCompareToggle listingId={listing.id} className="h-11 w-full" />
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <button type="button" onClick={() => onUnderwrite(listing)} className="inline-flex h-11 items-center justify-center gap-1 rounded-control bg-ink px-3 text-xs font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2">{t.mmUnderwriteBtn} <ArrowRight className="h-3.5 w-3.5" aria-hidden /></button>
        <Link href={detailHref} className="inline-flex h-11 items-center justify-center gap-1 rounded-control border border-line-strong px-3 text-xs font-bold text-ink hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink">{t.mmListingPageLink} <ArrowRight className="h-3.5 w-3.5" aria-hidden /></Link>
      </div>
    </article>
  );
}

function MapStat({ label, value, green = false }: { label: string; value: string; green?: boolean }) {
  return <div className="rounded-control bg-paper px-2 py-2.5"><p className="text-meta font-bold uppercase tracking-[0.08em] text-ink-3">{label}</p><p className={`mt-0.5 text-sm font-extrabold tabular-nums ${green ? "text-ink-2" : "text-ink"}`}>{value}</p></div>;
}

class MapLibreBounds {
  private west = Number.POSITIVE_INFINITY;
  private south = Number.POSITIVE_INFINITY;
  private east = Number.NEGATIVE_INFINITY;
  private north = Number.NEGATIVE_INFINITY;
  extend([lng, lat]: [number, number]) {
    this.west = Math.min(this.west, lng); this.south = Math.min(this.south, lat); this.east = Math.max(this.east, lng); this.north = Math.max(this.north, lat); return this;
  }
  toArray(): [[number, number], [number, number]] { return [[this.west, this.south], [this.east, this.north]]; }
}
