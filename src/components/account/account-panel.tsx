"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CheckCircle2, CreditCard, KeyRound, Loader2, Lock, LogOut, Mail } from "lucide-react";
import { useWorkspaceSession } from "@/components/workspace/workspace-shell";
import { useLocale } from "@/components/i18n/locale-provider";
import type { Locale } from "@/lib/i18n/config";
import { formatLocaleDate, formatUsd } from "@/lib/i18n/translator";

type BillingTier = "pro" | "desk";
type AuthMode = "login" | "register" | "magic";

type Account = {
  email: string;
  entitled: boolean;
  subscriptionStatus: string | null;
  currentPeriodEnd: string | null;
  billingTier?: BillingTier | null;
  hasBilling: boolean;
};
type Price = { unitAmount: number | null; currency: string | null; interval: string | null } | null;

const button = "inline-flex h-11 items-center justify-center gap-2 rounded-xl px-5 text-sm font-semibold disabled:opacity-50";

async function json(response: Response) {
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

function priceLabel(price: Price, locale: Locale, intlLocale: string) {
  if (!price || price.unitAmount === null || !price.currency) return null;
  const value = price.unitAmount / 100;
  const amount =
    price.currency.toUpperCase() === "USD"
      ? formatUsd(locale, value, { maximumFractionDigits: price.unitAmount % 100 === 0 ? 0 : 2 })
      : new Intl.NumberFormat(intlLocale === "hy-AM" ? "en-US" : intlLocale, { style: "currency", currency: price.currency.toUpperCase() }).format(value);
  return price.interval ? `${amount} / ${price.interval}` : amount;
}

function sanitizeReturnTo(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || !trimmed.startsWith("/") || trimmed.startsWith("//") || /[\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function MemberSignInForm({ onSignedIn }: { onSignedIn?: () => void } = {}) {
  const { locale, messages: m } = useLocale();
  const params = useSearchParams();
  const router = useRouter();
  const session = useWorkspaceSession();
  const returnTo = sanitizeReturnTo(params.get("returnTo"));
  const tierParam = params.get("tier");
  const tier = tierParam === "pro" || tierParam === "desk" ? tierParam : undefined;
  const [authMode, setAuthMode] = React.useState<AuthMode>("login");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true); setError(""); setNotice("");
    try {
      if (authMode === "magic") {
        const response = await fetch("/api/account/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email,
            ...(returnTo ? { returnTo } : {}),
            ...(tier ? { tier } : {}),
          }),
        });
        const body = await json(response);
        if (!response.ok) throw new Error(locale === "en" && typeof body.error === "string" ? body.error : m.accountUi.couldNotSendLink);
        setNotice(locale === "en" && typeof body.message === "string" ? body.message : m.accountUi.checkInbox);
      } else {
        const response = await fetch("/api/account/password", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: authMode,
            email,
            password,
          }),
        });
        const body = await json(response);
        if (!response.ok) {
          throw new Error(typeof body.error === "string" ? body.error : "Sign-in failed");
        }
        await session.refresh();
        onSignedIn?.();
        const destination = returnTo || (tier ? `/account?tier=${tier}` : "/account");
        router.replace(destination);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : m.accountUi.couldNotSendLink);
    } finally { setPending(false); }
  }

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Sign in method" className="inline-flex rounded-control border border-line bg-paper p-1 text-xs font-semibold">
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "login"}
          onClick={() => { setAuthMode("login"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "login" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          Sign in
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "register"}
          onClick={() => { setAuthMode("register"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "register" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          Create account
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "magic"}
          onClick={() => { setAuthMode("magic"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "magic" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          Email link
        </button>
      </div>

      <form onSubmit={submit} className="space-y-3">
        <div>
          <label htmlFor="member-email" className="block text-sm font-semibold text-ink">{m.accountUi.emailLabel}</label>
          <input
            id="member-email"
            type="email"
            required
            maxLength={254}
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={pending}
            placeholder={m.accountUi.emailPlaceholder}
            className="mt-1 h-11 w-full rounded-xl border border-line-strong bg-card px-3 text-sm outline-none focus:border-ink"
          />
        </div>

        {authMode !== "magic" && (
          <div>
            <label htmlFor="member-password" className="block text-sm font-semibold text-ink">
              Password {authMode === "register" ? "(8+ characters)" : ""}
            </label>
            <input
              id="member-password"
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete={authMode === "register" ? "new-password" : "current-password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={pending}
              placeholder="Enter at least 8 characters"
              className="mt-1 h-11 w-full rounded-xl border border-line-strong bg-card px-3 text-sm outline-none focus:border-ink"
            />
          </div>
        )}

        <button type="submit" disabled={pending} className={`${button} bg-ink text-white hover:bg-ink-2`}>
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : authMode === "magic" ? <Mail className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
          {authMode === "register" ? "Create free account" : authMode === "login" ? "Sign in" : m.accountUi.emailSignInBtn}
        </button>
        {notice && <p role="status" className="rounded-xl bg-go-wash p-3 text-sm text-go">{notice}</p>}
        {error && <p role="alert" className="rounded-xl bg-catch-wash p-3 text-sm text-catch-ink">{error}</p>}
      </form>
    </div>
  );
}

export function VerifySignIn() {
  const { locale, messages: m } = useLocale();
  const params = useSearchParams();
  const router = useRouter();
  const session = useWorkspaceSession();
  const token = params.get("token") || "";
  const returnTo = sanitizeReturnTo(params.get("returnTo"));
  const tierParam = params.get("tier");
  const tier = tierParam === "pro" || tierParam === "desk" ? tierParam : null;
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");

  async function confirm() {
    setPending(true); setError("");
    try {
      const response = await fetch("/api/account/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const body = await json(response);
      if (!response.ok) throw new Error(locale === "en" && typeof body.error === "string" ? body.error : m.accountUi.invalidOrExpiredLink);
      await session.refresh();
      const destination = returnTo || (tier ? `/account?tier=${tier}` : "/account");
      router.replace(destination);
    } catch (caught) {
      setError(locale === "en" && caught instanceof Error ? caught.message : m.accountUi.invalidOrExpiredLink);
      setPending(false);
    }
  }

  if (!token) return <p className="text-sm text-ink-3">{m.accountUi.noTokenLink} <Link href="/account" className="font-semibold underline">{m.accountUi.requestNewLink}</Link>.</p>;
  return (
    <div className="space-y-3">
      <button type="button" onClick={() => void confirm()} disabled={pending} className={`${button} bg-ink text-white hover:bg-ink-2`}>
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}{m.accountUi.confirmSignInBtn}
      </button>
      {error && <p role="alert" className="rounded-xl bg-catch-wash p-3 text-sm text-catch-ink">{error} <Link href="/account" className="font-semibold underline">{m.accountUi.requestNewLink}</Link>.</p>}
    </div>
  );
}

export function AccountPanel() {
  const { locale, intlLocale, messages: m, format } = useLocale();
  const params = useSearchParams();
  const session = useWorkspaceSession();
  const checkout = params.get("checkout");
  const initialTier: "pro" | "desk" = params.get("tier") === "desk" ? "desk" : "pro";
  const [selectedTier, setSelectedTier] = React.useState<"pro" | "desk">(initialTier);
  const [account, setAccount] = React.useState<Account | null | undefined>(undefined);
  const [price, setPrice] = React.useState<Price>(null);
  const [checkoutReady, setCheckoutReady] = React.useState<boolean | null>(null);
  const [accessCode, setAccessCode] = React.useState("");
  const [redeemNotice, setRedeemNotice] = React.useState("");
  const [pending, setPending] = React.useState("");
  const [error, setError] = React.useState("");

  const load = React.useCallback(async () => {
    const body = await json(await fetch("/api/account", { cache: "no-store", credentials: "same-origin" }));
    const next = (body.account as Account | null) ?? null;
    setAccount(next);
    return next;
  }, []);

  React.useEffect(() => {
    void load().catch(() => setAccount(null));
    void fetch(`/api/checkout?tier=${encodeURIComponent(selectedTier)}`, { cache: "no-store" }).then(json).then((body) => {
      setCheckoutReady(body.configured === true);
      setPrice((body.price as Price) ?? null);
    }).catch(() => setCheckoutReady(false));
  }, [load, selectedTier]);

  React.useEffect(() => {
    if (checkout !== "success" || !account || account.entitled) return;
    let tries = 0;
    const timer = window.setInterval(async () => {
      tries += 1;
      const next = await load().catch(() => null);
      if (next?.entitled || tries >= 15) window.clearInterval(timer);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [checkout, account, load]);

  function localizeAccountError(status: number, bodyError: unknown): string {
    if (typeof bodyError === "string" && bodyError.trim()) {
      if (locale === "en") return bodyError;
      if (status === 400 || status === 404 || status === 409 || status === 410) return bodyError;
    }
    if (status === 429) return m.operatorUnlock.rateLimitGeneric;
    if (status === 409 && typeof bodyError === "string") {
      if (/active subscription/i.test(bodyError)) return m.accountUi.subscriptionActive;
      if (/no billing account/i.test(bodyError)) return m.accountUi.noSubscriptionYet;
    }
    if (status === 503 && typeof bodyError === "string" && /not configured/i.test(bodyError)) {
      return m.accountUi.checkoutNotConfigured;
    }
    if (status === 401) return m.accountUi.memberIntro;
    return m.errors.globalErrorTitle;
  }

  async function post(path: string, label: string, method = "POST", payload?: Record<string, unknown>) {
    setPending(label); setError(""); setRedeemNotice("");
    try {
      const response = await fetch(path, {
        method,
        credentials: "same-origin",
        ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}),
      });
      const body = await json(response);
      if (!response.ok) {
        setError(localizeAccountError(response.status, body.error));
        return null;
      }
      return body;
    } catch {
      setError(m.errors.globalErrorTitle);
      return null;
    } finally { setPending(""); }
  }

  async function redeemCode(event: React.FormEvent) {
    event.preventDefault();
    const body = await post("/api/account/redeem-code", "redeem", "POST", { code: accessCode });
    if (body?.redeemed) {
      setAccessCode("");
      const grantedTier = body.tier === "desk" ? "Desk" : "Pro";
      setRedeemNotice(`Founding beta ${grantedTier} access unlocked for ${String(body.durationDays || 365)} days.`);
      await Promise.all([load(), session.refresh()]);
    }
  }

  if (account === undefined) return <p className="text-sm text-ink-3">{m.accountUi.loadingAccount}</p>;
  if (!account) {
    return (
      <div className="space-y-4">
        <p className="text-sm leading-6 text-ink-3">{m.accountUi.memberIntro}</p>
        <MemberSignInForm onSignedIn={() => { void load(); }} />
      </div>
    );
  }

  const label = priceLabel(price, locale, intlLocale);
  const periodEnd = account.currentPeriodEnd ? formatLocaleDate(locale, account.currentPeriodEnd, { dateStyle: "medium", timeZone: "UTC" }) : null;
  const activeTierLabel = account.billingTier === "desk" ? "Desk" : account.billingTier === "pro" ? "Pro" : null;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-3">{m.accountUi.signedInAs} <strong className="text-ink">{account.email}</strong></p>
        <button type="button" disabled={Boolean(pending)} onClick={async () => { if (await post("/api/account", "logout", "DELETE")) { setAccount(null); await session.refresh(); } }} className={`${button} border border-line-strong text-ink-2 hover:bg-paper`}><LogOut className="h-4 w-4" />{m.accountUi.signOut}</button>
      </div>

      {redeemNotice && <p role="status" className="rounded-xl bg-go-wash p-3 text-sm text-go">{redeemNotice}</p>}

      {account.entitled ? (
        <div data-testid="subscription-active" className="rounded-2xl border border-go/30 bg-go-wash p-5 text-sm text-go">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold">{m.accountUi.subscriptionActive}{periodEnd ? ` · ${format(m.accountUi.renewsOrEnds, { date: periodEnd })}` : ""}</p>
            {activeTierLabel && (
              <span data-testid="billing-tier-badge" className="inline-flex items-center rounded-full border border-go/40 bg-card px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-go">
                {activeTierLabel}
              </span>
            )}
          </div>
          <p className="mt-1">{m.accountUi.subscriptionUnlocked}</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/hunts" className={`${button} bg-ink text-white hover:bg-ink-2`}>{m.accountUi.openHunts}</Link>
            <Link href="/portfolio" className={`${button} border border-line-strong bg-card text-ink`}>{m.accountUi.portfolioBtn}</Link>
          </div>
        </div>
      ) : (
        <div data-testid="subscription-inactive" className="space-y-4 rounded-2xl border border-line bg-card p-5 text-sm text-ink-2 shadow-sm">
          <div>
            <p className="font-semibold text-ink">{checkout === "success" ? m.accountUi.paymentActivating : account.subscriptionStatus ? `${account.subscriptionStatus.replace(/_/g, " ")}` : m.accountUi.noSubscriptionYet}</p>
            <p className="mt-1">{m.accountUi.subscriptionLockedDesc}{label ? ` ${label}.` : ""}</p>
            {checkout === "cancelled" && <p className="mt-2 text-ink-3">{m.accountUi.checkoutCancelled}</p>}
            {checkoutReady === false && <p className="mt-3 rounded-xl bg-catch-wash p-3 text-catch-ink">{m.accountUi.checkoutNotConfigured}</p>}
            {checkoutReady && (
              <div className="mt-4 space-y-3">
                <div className="inline-flex rounded-control border border-line bg-paper p-1 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => setSelectedTier("pro")}
                    className={`rounded-control px-3 py-1.5 transition ${selectedTier === "pro" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
                  >
                    Pro ({formatUsd(locale, 39)}/mo)
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedTier("desk")}
                    className={`rounded-control px-3 py-1.5 transition ${selectedTier === "desk" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
                  >
                    Desk ({formatUsd(locale, 149)}/mo)
                  </button>
                </div>
                <button type="button" disabled={Boolean(pending)} onClick={async () => { const body = await post("/api/checkout", "checkout", "POST", { tier: selectedTier }); if (typeof body?.url === "string") window.location.assign(body.url); }} className={`${button} bg-ink text-white hover:bg-ink-2`}>
                  {pending === "checkout" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />}{m.accountUi.subscribeCta}{label ? ` · ${label}` : ""}
                </button>
              </div>
            )}
          </div>

          <form onSubmit={redeemCode} className="border-t border-line pt-4">
            <label htmlFor="pro-access-code" className="block text-sm font-semibold text-ink">
              Founding Beta / Pro Access Code
            </label>
            <p className="mt-0.5 text-xs text-ink-3">Have an operator invite code? Redeem it to unlock Pro or Desk immediately.</p>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <input
                id="pro-access-code"
                type="text"
                required
                maxLength={32}
                value={accessCode}
                onChange={(event) => setAccessCode(event.target.value)}
                disabled={Boolean(pending)}
                placeholder="PP-PRO-XXXX-XXXX"
                className="h-11 min-w-0 flex-1 rounded-xl border border-line-strong bg-paper px-3 font-mono text-sm uppercase outline-none focus:border-ink"
              />
              <button type="submit" disabled={Boolean(pending)} className={`${button} border border-line-strong bg-paper text-ink hover:bg-card`}>
                {pending === "redeem" ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                Redeem code
              </button>
            </div>
          </form>
        </div>
      )}

      {account.hasBilling && (
        <button type="button" disabled={Boolean(pending)} onClick={async () => { const body = await post("/api/account/portal", "portal"); if (typeof body?.url === "string") window.location.assign(body.url); }} className={`${button} border border-line-strong text-ink-2 hover:bg-paper`}>
          <CreditCard className="h-4 w-4" />{m.accountUi.manageBilling}
        </button>
      )}
      {error && <p role="alert" className="rounded-xl bg-catch-wash p-3 text-sm text-catch-ink">{error}</p>}
    </div>
  );
}
