import React from "react";
import { GrainOverlay } from "@/components/site/grain-overlay";
import { BottomBlur } from "@/components/site/bottom-blur";
import { SiteHeader } from "@/components/site/site-header";
import { Hero } from "@/components/site/hero";
import { SocialProof } from "@/components/site/social-proof";
import { CatchReveal } from "@/components/site/catch-reveal";
import { Storyteller } from "@/components/site/storyteller";
import { SectionHeading } from "@/components/site/section-heading";
import { InteractiveTerminal } from "@/components/terminal/interactive-terminal";
import { DataModeBanner } from "@/components/site/data-mode-banner";
import { SecondLookShowcase } from "@/components/site/second-look-showcase";
import { AiComparison } from "@/components/site/ai-comparison";
import { Faq } from "@/components/site/faq";
import { FinalCta } from "@/components/site/final-cta";
import { SiteFooter } from "@/components/site/site-footer";
import { WorkspaceSessionProvider } from "@/components/workspace/workspace-shell";
import { getMessages } from "@/lib/i18n/messages";
import { getRequestLocale } from "@/lib/i18n/server";

/**
 * The page reads as one story:
 *   promise (hero) -> proof it's real (sources, live counts) -> the signature
 *   (the catch, on a real listing) -> how to use it (four steps) -> try it
 *   (live search) -> why members pay (price drops, pricing) -> doubts (FAQ) -> go.
 */
export default async function PerfectPropertyPage() {
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  const live = m.home.liveSearchSection;

  return (
    <WorkspaceSessionProvider>
    <div className="relative min-h-screen max-w-full overflow-x-clip bg-paper text-ink">
      <GrainOverlay />
      <SiteHeader />
      <main id="main-content" tabIndex={-1} className="outline-none">

      <Hero />
      <SocialProof />

      <div aria-hidden className="border-t border-line" />
      <CatchReveal />

      <div aria-hidden className="border-t border-line" />
      <Storyteller />

      <div aria-hidden className="border-t border-line" />
      <section id="live-search" className="scroll-mt-24 px-5 pt-20 pb-4 lg:px-8">
        <SectionHeading eyebrow={live.eyebrow} title={live.title}>
          {live.subtitle}
        </SectionHeading>
      </section>
      <DataModeBanner />
      <InteractiveTerminal />

      <div aria-hidden className="border-t border-line" />
      <SecondLookShowcase />

      <AiComparison />

      <div aria-hidden className="border-t border-line" />
      <Faq />

      <FinalCta />
      </main>
      <SiteFooter />
      <BottomBlur />
    </div>
    </WorkspaceSessionProvider>
  );
}
