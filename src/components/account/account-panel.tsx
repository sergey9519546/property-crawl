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
  hasPassword?: boolean;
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

export function MemberSignInForm({ onSignedIn, defaultMode = "login" }: { onSignedIn?: () => void; defaultMode?: AuthMode } = {}) {
  const { locale, messages: m } = useLocale();
  const params = useSearchParams();
  const router = useRouter();
  const session = useWorkspaceSession();
  const returnTo = sanitizeReturnTo(params.get("returnTo"));
  const tierParam = params.get("tier");
  const tier = tierParam === "pro" || tierParam === "desk" ? tierParam : undefined;
  const [authMode, setAuthMode] = React.useState<AuthMode>(defaultMode);
  const [googleReady, setGoogleReady] = React.useState(false);
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const oauthError = params.get("oauthError");

  React.useEffect(() => {
    let active = true;
    void fetch("/api/account/google/status", { cache: "no-store" })
      .then(json)
      .then((body) => { if (active) setGoogleReady(body.configured === true); })
      .catch(() => { if (active) setGoogleReady(false); });
    return () => { active = false; };
  }, []);

  React.useEffect(() => {
    if (!oauthError) return;
    if (oauthError === "cancelled") setError("Google sign-in was cancelled.");
    else if (oauthError === "unavailable") setError("Google sign-in is not configured yet.");
    else setError("Google sign-in could not be completed. Please try again.");
  }, [oauthError]);

  const googleParams = new URLSearchParams();
  if (returnTo) googleParams.set("returnTo", returnTo);
  if (tier) googleParams.set("tier", tier);
  const googleStartHref = `/api/account/google/start${googleParams.toString() ? `?${googleParams.toString()}` : ""}`;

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
      {googleReady && (
        <div className="space-y-3">
          <a
            href={googleStartHref}
            className="inline-flex h-11 w-full items-center justify-center gap-2.5 rounded-xl border border-line-strong bg-card px-5 text-sm font-semibold text-ink transition hover:bg-paper"
          >
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="currentColor" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.5a4.7 4.7 0 0 1-2 3.1v2.6h3.2c1.9-1.7 3.1-4.3 3.1-7.5Z" />
              <path fill="currentColor" d="M12 22c2.7 0 5-.9 6.7-2.4l-3.2-2.6c-.9.6-2.1 1-3.5 1-2.7 0-5-1.8-5.8-4.3H2.9v2.7A10 10 0 0 0 12 22Z" />
              <path fill="currentColor" d="M6.2 13.7a6 6 0 0 1 0-3.4V7.6H2.9a10 10 0 0 0 0 8.8l3.3-2.7Z" />
              <path fill="currentColor" d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 2.9 7.6l3.3 2.7C7 7.8 9.3 6 12 6Z" />
            </svg>
            Continue with Google
          </a>
          <div className="flex items-center gap-3 text-xs text-ink-3">
            <span className="h-px flex-1 bg-line" />
            <span>or continue with email</span>
            <span className="h-px flex-1 bg-line" />
          </div>
        </div>
      )}
      <div role="tablist" aria-label="Sign in method" className="inline-flex rounded-control border border-line bg-paper p-1 text-xs font-semibold">
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "login"}
          onClick={() => { setAuthMode("login"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "login" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          {m.accountUi.tabSignIn}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "register"}
          onClick={() => { setAuthMode("register"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "register" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          {m.accountUi.tabCreateAccount}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={authMode === "magic"}
          onClick={() => { setAuthMode("magic"); setError(""); setNotice(""); }}
          className={`rounded-control px-3 py-1.5 transition ${authMode === "magic" ? "bg-ink text-white" : "text-ink-2 hover:text-ink"}`}
        >
          {m.accountUi.tabEmailLink}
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
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="member-password" className="block text-sm font-semibold text-ink">
                {m.accountUi.passwordLabel} {authMode === "register" ? m.accountUi.passwordMinNote : ""}
              </label>
              {authMode === "login" && (
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode("magic");
                    setError("");
                    setNotice(m.accountUi.magicRecoveryNote);
                  }}
                  className="text-xs font-semibold text-ink-2 underline underline-offset-2 hover:text-ink"
                >
                  {m.accountUi.forgotPassword}
                </button>
              )}
            </div>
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
  const [currentPassword, setCurrentPassword] = React.useState("");
  const [newPassword, setNewPassword] = React.useState("");
  const [passwordNotice, setPasswordNotice] = React.useState("");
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
      await load();
      await session.refresh();
    }
  }

  async function savePassword(event: React.FormEvent) {
    event.preventDefault();
    setPasswordNotice("");
    const body = await post("/api/account/password", "password", "PUT", {
      password: newPassword,
      ...(currentPassword ? { currentPassword } : {}),
    });
    if (body?.updated) {
      setCurrentPassword("");
      setNewPassword("");
      setPasswordNotice(m.accountUi.passwordUpdatedNotice);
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
              {checkoutReady === false && <p className="rounded-xl bg-catch-wash p-3 text-catch-ink">{m.accountUi.checkoutNotConfigured}</p>}
              {checkoutReady && (
                <button type="button" disabled={Boolean(pending)} onClick={async () => { const body = await post("/api/checkout", "checkout", "POST", { tier: selectedTier }); if (typeof body?.url === "string") window.location.assign(body.url); }} className={`${button} bg-ink text-white hover:bg-ink-2`}>
                  {pending === "checkout" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />}{m.accountUi.subscribeCta}{label ? ` · ${label}` : ""}
                </button>
              )}
            </div>
          </div>

          <form onSubmit={redeemCode} className="border-t border-line pt-4">
            <label htmlFor="pro-access-code" className="block text-sm font-semibold text-ink">
              {m.accountUi.accessCodeTitle}
            </label>
            <p className="mt-0.5 text-xs text-ink-3">{m.accountUi.accessCodeDesc}</p>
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
                {m.accountUi.redeemCodeCta}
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
      <details className="rounded-2xl border border-line bg-card p-4 text-sm text-ink-2">
        <summary className="cursor-pointer font-semibold text-ink">{m.accountUi.setOrChangePassword}</summary>
        <form onSubmit={savePassword} className="mt-3 space-y-2.5">
          {account.hasPassword && (
            <input
              type="password"
              maxLength={128}
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={Boolean(pending)}
              placeholder={m.accountUi.currentPasswordPlaceholder}
              className="h-10 w-full rounded-xl border border-line-strong bg-paper px-3 text-sm outline-none focus:border-ink"
            />
          )}
          <input
            type="password"
            required
            minLength={8}
            maxLength={128}
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            disabled={Boolean(pending)}
            placeholder={m.accountUi.newPasswordPlaceholder}
            className="h-10 w-full rounded-xl border border-line-strong bg-paper px-3 text-sm outline-none focus:border-ink"
          />
          <button type="submit" disabled={Boolean(pending)} className={`${button} border border-line-strong bg-paper text-ink hover:bg-card`}>
            {pending === "password" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
            {m.accountUi.updatePasswordCta}
          </button>
          {passwordNotice && <p role="status" className="rounded-xl bg-go-wash p-2.5 text-xs text-go">{passwordNotice}</p>}
        </form>
      </details>
      {error && <p role="alert" className="rounded-xl bg-catch-wash p-3 text-sm text-catch-ink">{error}</p>}
    </div>
  );
}
