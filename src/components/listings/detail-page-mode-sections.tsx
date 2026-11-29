"use client";

import type * as React from "react";
import { useExperienceMode } from "@/components/ui/experience-mode";

export function DetailInvestorActionsDrawer({
  summaryLabel,
  children,
}: {
  summaryLabel: string;
  children: React.ReactNode;
}) {
  const { isAdvanced } = useExperienceMode();

  return (
    <details open={isAdvanced || undefined} className="mt-3 border-t border-line pt-3">
      <summary className="cursor-pointer list-none py-1 text-xs font-semibold text-ink-3 hover:text-ink">
        {summaryLabel}
      </summary>
      <div className="mt-2 flex flex-col gap-1.5">{children}</div>
    </details>
  );
}

export function DetailAdvancedTitleCheck({
  summaryLabel,
  forceOpen = false,
  children,
}: {
  summaryLabel: string;
  forceOpen?: boolean;
  children: React.ReactNode;
}) {
  const { isAdvanced } = useExperienceMode();

  return (
    <details
      open={isAdvanced || forceOpen || undefined}
      className="mt-5 rounded-control border border-line bg-paper text-xs leading-relaxed text-ink-2"
    >
      <summary className="cursor-pointer list-none px-4 py-3 font-bold text-ink">
        {summaryLabel}
      </summary>
      <div className="border-t border-line px-4 pb-4 pt-2">{children}</div>
    </details>
  );
}
