"use client";

import * as React from "react";
import { useLocale } from "@/components/i18n/locale-provider";

export type ExperienceMode = "simple" | "advanced";

const STORAGE_KEY = "pp:experience-mode";
const CHANGE_EVENT = "pp:experience-mode-change";

function readStoredMode(): ExperienceMode {
  if (typeof window === "undefined") return "simple";
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "advanced" ? "advanced" : "simple";
  } catch {
    return "simple";
  }
}

export function useExperienceMode(): {
  mode: ExperienceMode;
  isAdvanced: boolean;
  setMode: (next: ExperienceMode) => void;
  toggleMode: () => void;
} {
  const [mode, setModeState] = React.useState<ExperienceMode>("simple");

  React.useEffect(() => {
    setModeState(readStoredMode());
    const sync = () => setModeState(readStoredMode());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STORAGE_KEY) sync();
    };
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setMode = React.useCallback((next: ExperienceMode) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* Ignore storage quota or private-mode errors */
    }
    setModeState(next);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }));
    }
  }, []);

  const toggleMode = React.useCallback(() => {
    setMode(mode === "advanced" ? "simple" : "advanced");
  }, [mode, setMode]);

  return {
    mode,
    isAdvanced: mode === "advanced",
    setMode,
    toggleMode,
  };
}

export function ExperienceModeToggle({ className = "" }: { className?: string }) {
  const { messages: m } = useLocale();
  const { mode, setMode } = useExperienceMode();

  return (
    <div
      role="group"
      aria-label={m.common.modeSwitchAria}
      data-testid="experience-mode-toggle"
      className={`inline-flex items-center rounded-control border border-line-strong bg-paper p-0.5 text-xs font-semibold ${className}`.trim()}
    >
      <button
        type="button"
        aria-pressed={mode === "simple"}
        onClick={() => setMode("simple")}
        className={`min-h-8 rounded-control px-2.5 py-1 transition ${
          mode === "simple" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"
        }`}
      >
        {m.common.simpleMode}
      </button>
      <button
        type="button"
        aria-pressed={mode === "advanced"}
        onClick={() => setMode("advanced")}
        className={`min-h-8 rounded-control px-2.5 py-1 transition ${
          mode === "advanced" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"
        }`}
      >
        {m.common.advancedMode}
      </button>
    </div>
  );
}
