import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('SaveSearchButton routes buyers to /sign-in or /account?returnTo= instead of popping Operator modal', () => {
  const src = read('src/components/hunts/save-search-button.tsx');
  assert.match(src, /function redirectToBuyerAuth\(/);
  assert.match(src, /router\.push\(`\$\{target\}\?returnTo=\$\{encodeURIComponent\(currentUrl\)\}`\)/);
  const beginBlock = src.slice(src.indexOf('function begin()'), src.indexOf('async function save('));
  assert.doesNotMatch(beginBlock, /session\.requestUnlock\(/);
  assert.match(beginBlock, /redirectToBuyerAuth\(\)/);
});

test('PrivateWorkspaceGate (allowMember) gives buyers a /sign-in or /account link as primary CTA', () => {
  const src = read('src/components/workspace/workspace-shell.tsx');
  const gateBlock = src.slice(src.indexOf('export function PrivateWorkspaceGate'));
  assert.match(gateBlock, /if \(allowMember\)/);
  assert.match(gateBlock, /const ctaHref = session\.member \? "\/account" : "\/sign-in"/);
  assert.match(gateBlock, /<Link href=\{ctaHref\}/);
});

test('Magic-link auth preserves sanitized returnTo and tier across login and verify', () => {
  const panelSrc = read('src/components/account/account-panel.tsx');
  assert.match(panelSrc, /function sanitizeReturnTo\(/);
  assert.match(panelSrc, /trimmed\.startsWith\("\/\/"\)/);
  assert.match(panelSrc, /\.\.\.\(returnTo \? \{ returnTo \} : \{\}\)/);
  assert.match(panelSrc, /\.\.\.\(tier \? \{ tier \} : \{\}\)/);
  assert.match(panelSrc, /const destination = returnTo \|\| \(tier \? `\/account\?tier=\$\{tier\}` : "\/account"\)/);
  assert.match(panelSrc, /router\.replace\(destination\)/);

  const loginRouteSrc = read('src/app/api/account/login/route.ts');
  assert.match(loginRouteSrc, /rawReturnTo\.startsWith\("\/"\) && !rawReturnTo\.startsWith\("\/\/"\)/);
  assert.match(loginRouteSrc, /if \(safeReturnTo\) verifyParams\.set\("returnTo", safeReturnTo\)/);
  assert.match(loginRouteSrc, /if \(safeTier\) verifyParams\.set\("tier", safeTier\)/);
});

test('Pricing page keeps Pro at /account?tier=pro and routes Desk waitlist to /contact', () => {
  const src = read('src/app/pricing/page.tsx');
  assert.match(src, /id: "pro"[\s\S]*ctaHref: "\/account\?tier=pro"/);
  assert.match(src, /id: "desk"[\s\S]*ctaHref: "\/contact"/);
  assert.doesNotMatch(src, /ctaHref: "\/account\?tier=desk"/);
});

test('Privacy and Terms pages accurately disclose Postgres storage, Stripe billing/cancellation, and CA governing law', () => {
  const privacySrc = read('src/app/privacy/page.tsx');
  assert.doesNotMatch(privacySrc, /plain-text files on the server/i);
  assert.match(privacySrc, /access-controlled PostgreSQL database \(Supabase\)/);

  const termsSrc = read('src/app/terms/page.tsx');
  assert.match(termsSrc, /Subscriptions, Recurring Billing, Cancellation & Refunds/);
  assert.match(termsSrc, /Billing Portal/);
  assert.match(termsSrc, /State of California/);
});

test('Hero search and county CTA route buyers directly to /listings without redundant mount refetch', () => {
  const heroSrc = read('src/components/site/hero.tsx');
  assert.match(heroSrc, /window\.location\.assign\(listingsHref\)/);
  assert.match(heroSrc, /window\.location\.assign\("\/listings\?q=Cleveland&state=OH"\)/);
  assert.doesNotMatch(heroSrc, /window\.location\.hash = "live-feed"/);

  const countySrc = read('src/app/states/[state]/[county]/page.tsx');
  assert.match(countySrc, /href=\{`\/listings\?state=\$\{encodeURIComponent\(state\)\}&enrolledOnly=true`\}/);
  assert.doesNotMatch(countySrc, /href=\{`\/\?state=\$\{encodeURIComponent\(state\)\}&enrolledOnly=true`\}/);

  const workbenchSrc = read('src/components/listings/discovery-workbench.tsx');
  assert.match(workbenchSrc, /initialRequestKeyRef/);
  assert.match(workbenchSrc, /skippedInitialFetchRef/);
});

test('BidSheetView enforces zero-fabrication empty capital default and gates /api/alerts behind session', () => {
  const src = read('src/components/workspace/bid-sheet-view.tsx');
  assert.doesNotMatch(src, /useState<string>\("150000"\)/);
  assert.match(src, /const \[availableCapitalInput, setAvailableCapitalInput\] = React\.useState<string>\(""\)/);
  assert.match(src, /if \(session\.memberTools \|\| session\.authenticated\)/);
  assert.match(src, /\[session\.memberTools, session\.authenticated\]/);
});
