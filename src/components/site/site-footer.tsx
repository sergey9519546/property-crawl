"use client";

import * as React from "react";
import Link from "next/link";
import { Logo } from "./logo";
import { ArrowRight } from "lucide-react";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { useLocale } from "@/components/i18n/locale-provider";
import type { Messages } from "@/lib/i18n/messages";

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path fillRule="evenodd" clipRule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
    </svg>
  );
}

function buildColumns(m: Messages): { title: string; links: { label: string; href: string }[] }[] {
  const l = m.footer.links;
  return [
    {
      title: m.footer.colProduct,
      links: [
        { label: l.browseListings, href: "/listings" },
        { label: l.researchCases, href: "/research" },
        { label: l.theCatch, href: "/#the-catch" },
        { label: l.hunts, href: "/hunts" },
        { label: l.portfolio, href: "/portfolio" },
        { label: l.underwrite, href: "/underwrite" },
        { label: l.bidSheet, href: "/bid-sheet" },
        { label: l.activity, href: "/activity" },
        { label: l.freeVsMember, href: "/#pricing" },
      ],
    },
    {
      title: m.footer.colLearn,
      links: [
        { label: l.buyersGuide, href: "/resources#knowledge-base" },
        { label: l.questions, href: "/#faq" },
        { label: l.statesAndCounties, href: "/states" },
        { label: l.sources, href: "/sources" },
        { label: l.caseStudies, href: "/case-studies" },
        { label: l.whatsNew, href: "/resources#changelog" },
      ],
    },
    {
      title: m.footer.colAccount,
      links: [
        { label: l.memberSignIn, href: "/account" },
        { label: l.staffSignIn, href: "/sign-in" },
      ],
    },
    {
      title: m.footer.colCompany,
      links: [
        { label: l.about, href: "/about" },
        { label: l.forTeams, href: "/enterprise" },
        { label: l.security, href: "/security" },
        { label: l.contact, href: "/contact" },
        { label: l.legal, href: "/terms" },
        { label: l.privacy, href: "/privacy" },
        { label: l.unsubscribe, href: "/newsletter/unsubscribe" },
      ],
    },
  ];
}

export function SiteFooter({ showNewsletter = true }: { showNewsletter?: boolean }) {
  const { locale, messages, format } = useLocale();
  const columns = React.useMemo(() => buildColumns(messages), [messages]);
  const [email, setEmail] = React.useState("");
  const [newsletterStatus, setNewsletterStatus] = React.useState("");

  const handleNewsletterSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return;
    try {
      const response = await fetch("/api/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: normalizedEmail }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload?.error || "Subscription failed");
      setNewsletterStatus(
        payload?.delivery === "forwarded" || payload?.delivery === "sent"
          ? messages.footer.newsletterSent
          : locale === "en" ? "Saved. We can't send email yet, so you won't get a confirmation." : messages.footer.newsletterSavedNoEmail,
      );
    } catch {
      setNewsletterStatus(messages.footer.newsletterError);
    }
  };

  return (
    <footer id="resources" className="relative isolate overflow-hidden bg-paper">
      {showNewsletter ? (
      <div id="contact" className="bg-line">
        <div className="mx-auto grid max-w-[1240px] gap-8 px-6 py-14 sm:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(420px,0.8fr)] lg:items-center lg:gap-20 lg:py-16">
          <div className="max-w-[600px]">
            <p className="text-title font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-display">
              {messages.footer.newsletterTitle}
            </p>
            <p className="mt-2 max-w-[520px] text-body text-ink-3">
              {messages.footer.newsletterSubtitle}
            </p>
          </div>
          <form
            onSubmit={handleNewsletterSubmit}
            className="w-full"
          >
            <label htmlFor="footer-email" className="mb-2 block text-label font-bold uppercase tracking-wider text-ink-2">
              {messages.footer.workEmail}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="footer-email"
                type="email"
                required
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setNewsletterStatus("");
                }}
                aria-describedby="newsletter-status"
                placeholder={messages.footer.emailPlaceholder}
                className="h-12 min-w-0 flex-1 rounded-control border border-line-strong bg-card px-4 text-meta text-ink shadow-sm placeholder:text-ink-3 focus:border-ink focus:outline-none focus:ring-2 focus:ring-ink/20"
              />
              <button
                type="submit"
                className="inline-flex h-12 shrink-0 items-center justify-center rounded-control bg-ink px-5 text-meta font-semibold text-white transition-colors hover:bg-ink-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
              >
                {messages.footer.subscribeBtn}
                <ArrowRight className="ml-1.5 h-4 w-4" aria-hidden />
              </button>
            </div>
            <p
              id="newsletter-status"
              data-testid="newsletter-status"
              aria-live="polite"
              className="mt-2 min-h-5 text-label font-medium text-ink-3"
            >
              {newsletterStatus}
            </p>
          </form>
        </div>
      </div>
      ) : null}

      {/* Link columns */}
      <div className="mx-auto max-w-[1240px] px-6 pb-10 pt-16 sm:px-8 lg:pb-12 lg:pt-20">
        <div className="grid grid-cols-2 gap-x-8 gap-y-12 sm:grid-cols-4 lg:grid-cols-[1.6fr_repeat(4,1fr)] lg:gap-x-12">
          {/* Brand column */}
          <div className="col-span-2 lg:col-span-1">
            <Link href="/" className="flex items-center" aria-label={messages.common.homeAria}>
              <Logo className="text-base" />
            </Link>
            <p className="mt-4 max-w-[230px] text-meta leading-6 text-ink-2">
              {messages.footer.brandTagline}
            </p>
            <div className="mt-5 flex items-center gap-3">
              {[
                {
                  label: messages.footer.githubAria,
                  href: "https://github.com/sergey9519546/property-crawl",
                  Icon: GithubIcon,
                },
              ].map(({ Icon, href, label }) => (
                <a
                  key={href}
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="flex h-8 w-8 items-center justify-center rounded-control border border-line text-ink-2 transition-colors hover:bg-paper hover:text-ink"
                  aria-label={label}
                >
                  <Icon className="h-4 w-4" />
                </a>
              ))}
            </div>
          </div>

          {columns.map((col) => (
            <div key={col.title}>
              <p className="text-label font-bold uppercase tracking-wider text-ink-3">
                {col.title}
              </p>
              <ul className="mt-3 space-y-2.5">
                {col.links.map((l) => (
                  <li key={l.href}>
                    <Link
                      href={l.href}
                      className="text-meta font-medium text-ink-2 transition-colors hover:text-ink"
                    >
                      {l.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {/* Legal & language row */}
        <div className="mt-16 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <p className="text-meta text-ink-3" suppressHydrationWarning>
            {format(messages.footer.copyright, { year: new Date().getFullYear() })}
          </p>
          <div className="flex flex-wrap items-center gap-5">
            <LanguageSwitcher variant="inline" />
            <Link href="/terms" className="text-meta font-medium text-ink-2 hover:text-ink">
              {messages.footer.termsShort}
            </Link>
            <Link href="/privacy" className="text-meta font-medium text-ink-2 hover:text-ink">
              {messages.footer.privacyShort}
            </Link>
            <Link href="/security" className="text-meta font-medium text-ink-2 hover:text-ink">
              {messages.footer.securityShort}
            </Link>
          </div>
        </div>
      </div>
    </footer>
  );
}
