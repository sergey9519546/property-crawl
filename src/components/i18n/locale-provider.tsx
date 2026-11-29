"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  LOCALE_META,
  isLocale,
  type Locale,
} from "@/lib/i18n/config";
import { enMessages, type Messages } from "@/lib/i18n/messages/en";
import { interpolate, selectPlural, type PluralForms } from "@/lib/i18n/translator";

type LocaleContextValue = {
  locale: Locale;
  intlLocale: string;
  messages: Messages;
  setLocale: (next: Locale) => void;
  format: (template: string, params?: Record<string, string | number | null | undefined>) => string;
  plural: (count: number, forms: PluralForms, params?: Record<string, string | number | null | undefined>) => string;
};

async function loadLocaleMessages(next: Locale): Promise<Messages> {
  if (next === "hy") {
    const { hyMessages } = await import("@/lib/i18n/messages/hy");
    return hyMessages;
  }
  if (next === "ru") {
    const { ruMessages } = await import("@/lib/i18n/messages/ru");
    return ruMessages;
  }
  return enMessages;
}

const defaultContext: LocaleContextValue = {
  locale: DEFAULT_LOCALE,
  intlLocale: LOCALE_META[DEFAULT_LOCALE].intlLocale,
  messages: enMessages,
  setLocale: () => {},
  format: interpolate,
  plural: (count, forms, params) => selectPlural(DEFAULT_LOCALE, count, forms, params),
};

const LocaleContext = React.createContext<LocaleContextValue>(defaultContext);

export function LocaleProvider({
  initialLocale = DEFAULT_LOCALE,
  initialMessages,
  children,
}: {
  initialLocale?: Locale;
  initialMessages?: Messages;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const resolvedInitialLocale = isLocale(initialLocale) ? initialLocale : DEFAULT_LOCALE;
  const [locale, setLocaleState] = React.useState<Locale>(resolvedInitialLocale);
  const [messagesState, setMessagesState] = React.useState<Messages>(
    initialMessages ?? enMessages,
  );
  const latestLocaleRef = React.useRef<Locale>(resolvedInitialLocale);

  React.useEffect(() => {
    if (isLocale(initialLocale) && initialLocale !== locale) {
      latestLocaleRef.current = initialLocale;
      setLocaleState(initialLocale);
    }
  }, [initialLocale, locale]);

  React.useEffect(() => {
    if (initialMessages) {
      setMessagesState(initialMessages);
    }
  }, [initialMessages]);

  React.useEffect(() => {
    if (resolvedInitialLocale !== "en" && !initialMessages) {
      let cancelled = false;
      void loadLocaleMessages(resolvedInitialLocale).then((loaded) => {
        if (!cancelled && latestLocaleRef.current === resolvedInitialLocale) {
          setMessagesState(loaded);
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [resolvedInitialLocale, initialMessages]);

  React.useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = React.useCallback(
    (next: Locale) => {
      if (!isLocale(next)) return;
      try {
        document.cookie = `${LOCALE_COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
        window.localStorage.setItem(LOCALE_COOKIE, next);
      } catch {
        // Storage unavailable
      }
      document.documentElement.lang = next;
      latestLocaleRef.current = next;
      setLocaleState(next);

      if (next === "en") {
        setMessagesState(enMessages);
      } else {
        void loadLocaleMessages(next).then((loaded) => {
          if (latestLocaleRef.current === next) {
            setMessagesState(loaded);
          }
        });
      }

      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        if (params.has("lang")) {
          params.set("lang", next);
          const query = params.toString();
          router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
        }
      }
      router.refresh();
    },
    [pathname, router],
  );

  const value = React.useMemo<LocaleContextValue>(
    () => ({
      locale,
      intlLocale: LOCALE_META[locale].intlLocale,
      messages: messagesState,
      setLocale,
      format: interpolate,
      plural: (count, forms, params) => selectPlural(locale, count, forms, params),
    }),
    [locale, messagesState, setLocale],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleContextValue {
  return React.useContext(LocaleContext);
}
