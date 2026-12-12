import type { Metadata } from "next";
import Link from "next/link";
import { getRequestLocale } from "@/lib/i18n/server";
import { getMessages } from "@/lib/i18n/messages";
import { KeyRound } from "lucide-react";
import { Suspense } from "react";
import { OperatorUnlockForm } from "@/components/workspace/operator-unlock-form";
import { MemberSignInForm } from "@/components/account/account-panel";
import { SiteHeader } from "@/components/site/site-header";
import { SiteFooter } from "@/components/site/site-footer";
import { WorkspaceSessionProvider } from "@/components/workspace/workspace-shell";

export const metadata: Metadata = {
  title: "Sign In | PerfectProperty",
  description: "Sign in to your PerfectProperty member account or unlock operator workspace tools.",
  robots: { index: false },
};

/**
 * Members sign in with an emailed one-time link. The operator section below
 * keeps the shared operator credential for research and collection tools.
 */
export default async function SignInPage() {
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  return (
    <WorkspaceSessionProvider>
      <div className="min-h-screen bg-paper text-ink">
        <SiteHeader />
        <main id="main-content" tabIndex={-1} className="mx-auto flex min-h-[70vh] max-w-2xl flex-col justify-center px-6 pt-28 pb-16 sm:pt-32 outline-none">
      <p className="text-label font-bold uppercase tracking-[0.14em] text-ink-3">{m.signIn.accessEyebrow}</p>
      <h1 className="mt-2 text-3xl font-bold tracking-tight text-ink">{m.signIn.title}</h1>
      <div className="mt-6 rounded-card border border-line bg-card p-6 shadow-sm">
        <p className="mb-4 text-sm leading-6 text-ink-3">{m.signIn.memberSubtitle}</p>
        <Suspense fallback={null}><MemberSignInForm /></Suspense>
      </div>
      <details className="mt-10 rounded-card border border-line bg-card/60 p-4">
        <summary className="cursor-pointer text-sm font-semibold text-ink-2">{m.signIn.staffHeading}</summary>
        <div className="mt-4 space-y-4 text-sm leading-6 text-ink-3">
          <p>
            Internal collection, source administration, and document-review tools use a <strong className="text-ink">shared staff operator key</strong>.
          </p>
          <p className="flex items-start gap-2 rounded-control border border-line-strong bg-paper p-3 text-ink-2">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Public listing search does not require sign-in.
              Lost operator keys cannot be recovered from the client — rotate on the server and redistribute.
            </span>
          </p>
          <OperatorUnlockForm />
        </div>
      </details>
      <div className="mt-6 flex flex-wrap gap-3">
        <Link href="/listings" className="inline-flex h-12 items-center rounded-control bg-ink px-5 text-sm font-semibold text-white hover:bg-ink-2">
          {m.signIn.continueListings}
        </Link>
        <Link href="/#live-feed" className="inline-flex h-12 items-center rounded-control border border-line-strong px-5 text-sm font-semibold text-ink-2 hover:bg-paper">
          {m.signIn.backHome}
        </Link>
      </div>
    </main>
        <SiteFooter showNewsletter={false} />
      </div>
    </WorkspaceSessionProvider>
  );
}
