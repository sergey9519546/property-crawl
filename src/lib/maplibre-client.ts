"use client";

let workerConfigured = false;

/**
 * Configures the self-hosted MapLibre worker script URL so Turbopack chunks
 * never fall back to fetching the document HTML as a module worker.
 */
export function configureMapLibreWorker<T>(maplibre: T): T {
  if (!workerConfigured) {
    const api = maplibre as unknown as {
      setWorkerUrl?: (url: string) => void;
      default?: { setWorkerUrl?: (url: string) => void };
    };
    if (typeof api.setWorkerUrl === "function") {
      api.setWorkerUrl("/maplibre-gl-worker.mjs");
    } else if (typeof api.default?.setWorkerUrl === "function") {
      api.default.setWorkerUrl("/maplibre-gl-worker.mjs");
    }
    workerConfigured = true;
  }
  return maplibre;
}
