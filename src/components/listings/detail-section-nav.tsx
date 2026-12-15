"use client";

import { useEffect, useState } from "react";

export interface DetailSectionNavItem {
  id: string;
  label: string;
}

export interface DetailSectionNavProps {
  ariaLabel: string;
  items: DetailSectionNavItem[];
}

export function DetailSectionNav({ ariaLabel, items }: DetailSectionNavProps) {
  const [activeId, setActiveId] = useState<string>(items[0]?.id ?? "");

  useEffect(() => {
    if (items.length === 0 || typeof IntersectionObserver === "undefined") {
      return;
    }

    const elements = items
      .map((item) => document.getElementById(item.id))
      .filter((el): el is HTMLElement => el !== null);

    if (elements.length === 0) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible?.target?.id) {
          setActiveId(visible.target.id);
        }
      },
      { rootMargin: "-15% 0px -65% 0px" }
    );

    for (const el of elements) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
    };
  }, [items]);

  return (
    <nav
      aria-label={ariaLabel}
      className="sticky top-28 z-10 -mx-1 mt-6 flex max-w-full gap-6 overflow-x-auto border-b border-line bg-paper/95 px-1 pt-2 text-sm font-semibold text-ink-3 backdrop-blur-sm 2xl:top-16"
    >
      {items.map((item) => {
        const isActive = activeId === item.id;
        return (
          <a
            key={item.id}
            href={`#${item.id}`}
            aria-current={isActive ? "location" : undefined}
            onClick={() => setActiveId(item.id)}
            className={
              isActive
                ? "whitespace-nowrap border-b-2 border-ink px-1 pb-3 text-ink"
                : "whitespace-nowrap px-1 pb-3 hover:text-ink"
            }
          >
            {item.label}
          </a>
        );
      })}
    </nav>
  );
}
