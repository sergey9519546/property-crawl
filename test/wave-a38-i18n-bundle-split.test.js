'use strict';

// test/wave-a38-i18n-bundle-split.test.js
//
// Guards #A38 per-locale client i18n bundle splitting:
//   - locale-provider.tsx must NOT statically import @/lib/i18n/messages or hy/ru
//   - locale-provider.tsx must statically import only @/lib/i18n/messages/en
//   - locale-provider.tsx must dynamically import hy and ru via import(...)
//   - locale-provider.tsx accepts optional initialMessages and preserves LocaleContextValue keys
//   - src/app/layout.tsx passes initialMessages into <LocaleProvider>

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PROVIDER_PATH = path.join(ROOT, 'src', 'components', 'i18n', 'locale-provider.tsx');
const LAYOUT_PATH = path.join(ROOT, 'src', 'app', 'layout.tsx');

test('locale-provider.tsx does not statically import @/lib/i18n/messages or hy/ru', () => {
  const src = fs.readFileSync(PROVIDER_PATH, 'utf8');

  const staticImports = [...src.matchAll(/^import\s+[\s\S]*?\s+from\s+["']([^"']+)["'];/gm)].map(
    (m) => m[1],
  );

  assert.equal(
    staticImports.includes('@/lib/i18n/messages'),
    false,
    'locale-provider.tsx must not statically import @/lib/i18n/messages',
  );
  assert.equal(
    staticImports.includes('@/lib/i18n/messages/hy'),
    false,
    'locale-provider.tsx must not statically import @/lib/i18n/messages/hy',
  );
  assert.equal(
    staticImports.includes('@/lib/i18n/messages/ru'),
    false,
    'locale-provider.tsx must not statically import @/lib/i18n/messages/ru',
  );
  assert.equal(
    staticImports.includes('@/lib/i18n/messages/en'),
    true,
    'locale-provider.tsx must statically import @/lib/i18n/messages/en',
  );
});

test('locale-provider.tsx dynamically imports hy and ru locales and supports initialMessages', () => {
  const src = fs.readFileSync(PROVIDER_PATH, 'utf8');

  assert.match(
    src,
    /import\(\s*["']@\/lib\/i18n\/messages\/hy["']\s*\)/,
    'locale-provider.tsx must dynamically import @/lib/i18n/messages/hy',
  );
  assert.match(
    src,
    /import\(\s*["']@\/lib\/i18n\/messages\/ru["']\s*\)/,
    'locale-provider.tsx must dynamically import @/lib/i18n/messages/ru',
  );
  assert.match(
    src,
    /initialMessages\?:\s*Messages/,
    'LocaleProvider must accept optional initialMessages?: Messages',
  );
  assert.match(
    src,
    /initialMessages\s*\?\?\s*enMessages/,
    'LocaleProvider must fall back to enMessages when initialMessages is omitted',
  );

  for (const key of ['locale', 'intlLocale', 'messages', 'setLocale', 'format', 'plural']) {
    assert.match(
      src,
      new RegExp(`\\b${key}\\b`),
      `LocaleContextValue must preserve ${key}`,
    );
  }
});

test('src/app/layout.tsx passes initialMessages into <LocaleProvider>', () => {
  const src = fs.readFileSync(LAYOUT_PATH, 'utf8');
  assert.match(
    src,
    /<LocaleProvider\b[^>]*\binitialLocale=\{locale\}[^>]*\binitialMessages=\{m\}/,
    'RootLayout must pass initialLocale={locale} and initialMessages={m} to <LocaleProvider>',
  );
});
