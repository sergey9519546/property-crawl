# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary users are distressed-property investors, foreclosure auction buyers, legal underwriters, and real estate triage analysts seeking off-market deals through county sheriff sales, tax deed sales, trustee auctions, and federal dispositions (HUD, Fannie Mae, Freddie Mac, USDA, VA, IRS, Treasury, US Marshals, GSA).

## Product Purpose

PerfectProperty is an evidence-first distressed auction and disposition underwriting operating system. Its purpose is to separate published auction terms, public-record benchmarks (L3 statutory assessor conversions, L2 qualified deed comps, and 100%-coverage HUD SAFMR rent-floor ceilings), docket postponement trajectories, and buyer assumptions—while forensically exposing surviving liens, statutory redemption clocks, holdover possession carry, and non-negotiable cash-to-close deposits before buyers wire certified funds. Success means a buyer never bids blind to legal liabilities or docket reality.

## Positioning

Unlike retail MLS aggregators ("Zillow-style" portals) or seller-aligned auction sites that mask reserve traps behind nominal bids, PerfectProperty operates as a pre-bid fiduciary ledger and underwriting terminal: treating missing facts as explicit liabilities, surfacing the catch first, unlocking Walk-Away Max Bids (`MAO`) without fabricated ARVs, and automatically watching passed deals via Second-Look triggers.

## Operating Context

- County courthouse step auctions, online sheriff sales (e.g. CivilView, RealAuction, Bid4Assets), and federal forfeiture dockets.
- High-stakes, asymmetric financial environments where winning bids are binding and deposits are forfeited upon failure to close.
- Statutory redemption clocks (e.g., up to 180 or 365 days post-sale in states like AL, TN, NM) where former owners retain buy-back rights.
- Cashier's check and wire deposit deadlines requiring pre-auction title clearance.

## Capabilities and Constraints

- **Multi-source ingestion**: Tracks `288` catalog entries (`69` with a live adapter) across federal and county sources (`CONTEXT.md`; legacy `data.js` snapshot holds `16` v0 taxonomy entries).
- **Zero-Fabrication Underwriting**: Never imputes `estLow`, `estHigh`, or ARV from opening bid or tax assessed value; requires explicit buyer assumptions when publisher valuations are absent.
- **Legal & ToS Guardrails ($0 Liability Moat)**: Discovery and triage layer only. Zero cold homeowner outreach (avoids TCPA and statutory foreclosure consultant liabilities like CA Civil Code § 1695). Never bypasses CAPTCHAs, never violates `robots.txt`, and never bot-scrapes press portals with liquidated damages.
- **Evidence-First Token Palette**: UI strictly speaks evidence tokens (`ink`, `paper`, `catch`, `yours`, `go`, `signature`).

## Brand Commitments

- **Evidence Ink Identity**: `#181529` midnight ink, `#f5f6f7` cool paper, `#b5302e` / `#8f2323` muted crimson catch, `#ffe24a` sunlit butter signature, and `#0b7a56` celadon green (`src/app/globals.css`).
- **Color Grammar Rule**: Green is strictly prohibited from denoting "good deal" or "verified" (no distressed asset is safe by default); green is reserved exclusively for user actions and live feed indicators. Persimmon is reserved exclusively for liabilities, missing required terms, and the catch.
- **Honest Scarcity**: Gaps in source data are drawn as explicit unknown blocks rather than masked with empty dashes or omitted rows.

## Evidence on Hand

- Canonical Next.js 16 App Router UI in `src/` and Node HTTP API in `server/`.
- Seed snapshot in `data.js` (v0 / test-double memory initialization) and live production storage in Supabase PostgreSQL + PostGIS (`46` migrations `003`–`048`).
- Statutory distress catalog in `test/statutory-distress-catalog.test.js`.
- Title-risk engine and notice parser in `server/intelligence/`.
- Design token test suite in `test/design-tokens.test.mjs`.

## Product Principles

1. **A gap is drawn, not hidden**: A missing value occupies the same footprint as a published fact and is never collapsed. Empty space quietly reads as safe; a gap must look like a warning.
2. **Every value has an origin**: Values are visibly categorized as Printed (published by source), Yours (buyer-supplied estimate with pencil underline), or Unknown (persimmon hatch).
3. **Weakest-link derivation**: Any derived calculation is only as confident as its weakest input. If an estimate is typed, the output is "yours"; if an input is missing, the output is "unknown".
4. **Color is spent on evidence, not decoration**: Every color maps to evidence state, never aesthetic mood.
5. **No manufactured alpha**: Never equate "closed" with "sold", and never fabricate bidding competition countdowns.

## Accessibility & Inclusion

- WCAG 2.1 AA compliance across all buyer-facing surfaces.
- High contrast type ratio: body and placeholder text ≥ 4.5:1 (`text-ink-3` is minimum AA on `bg-paper`).
- Support for `forced-colors: active` using dashed `CanvasText` borders.
- Semantic HTML and full screen-reader label parity on interactive evidence elements.
