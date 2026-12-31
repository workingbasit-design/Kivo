import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPublicPath,
  isProxyBypassed,
  isMapPath,
  isKnownRoutePath,
  KNOWN_ROUTE_SEGMENTS,
  PROXY_STATIC_BYPASS,
} from '@/lib/public-paths.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// Regression test (2026-09-28): the password-recovery and legal pages must be
// reachable without a session. QA found /forgot-password bouncing anonymous
// users to /login (missing from the proxy's public table), which made the
// entire password-reset flow unreachable - the emailed /reset-password/[token]
// link bounced too. /terms and /privacy bounced even though the register page
// links to them.

test('public paths: password recovery is reachable without a session', () => {
  assert.equal(isPublicPath('/forgot-password'), true);
  assert.equal(isPublicPath('/reset-password/abc123token'), true);
  assert.equal(isPublicPath('/reset-password/'), true);
  // Customer twin (2026-12-24 deep test): customer forgot/reset bounced
  // logged-out customers to /customer/login, loop from the login link.
  assert.equal(isPublicPath('/customer/forgot-password'), true);
  assert.equal(isPublicPath('/customer/reset-password/abc123token'), true);
  assert.equal(isPublicPath('/customer/messages'), false);
});

test('public paths: legal pages are reachable without a session', () => {
  assert.equal(isPublicPath('/terms'), true);
  assert.equal(isPublicPath('/privacy'), true);
});

test('public paths: auth pages stay public', () => {
  assert.equal(isPublicPath('/'), true);
  assert.equal(isPublicPath('/login'), true);
  assert.equal(isPublicPath('/register'), true);
});

test('public paths: customer token links stay public', () => {
  for (const p of ['/book/', '/q/', '/i/', '/r/', '/p/', '/portal/', '/sign/', '/track/', '/rev/']) {
    assert.equal(isPublicPath(`${p}tok123`), true, p);
  }
  assert.equal(isPublicPath('/directory'), true);
  assert.equal(isPublicPath('/directory/request'), true);
});

test('public paths: customer-home public pages are reachable without a session', () => {
  // Regression (2026-11-16): the exact customer-home build links How It
  // Works and the FAQ from the public header, but both routes bounced
  // anonymous users to /login because they were missing from the proxy's
  // public table. The header links were dead for every logged-out visitor.
  assert.equal(isPublicPath('/how-it-works'), true);
  assert.equal(isPublicPath('/faq'), true);
  // Exact-match traps: lookalikes stay guarded.
  assert.equal(isPublicPath('/how-it-worksx'), false);
  assert.equal(isPublicPath('/faqx'), false);
});

test('public paths: help center is reachable without a session', () => {
  // Batch C audit (2026-11-16): /help bounced anonymous visitors to
  // /login even though the help-center page itself needs no session.
  // The index and article pages (/help/[slug]) are both public.
  assert.equal(isPublicPath('/help'), true);
  assert.equal(isPublicPath('/help/getting-started'), true);
  assert.equal(isPublicPath('/helpx'), false);
});

test('public paths: app pages still require a session', () => {
  for (const p of ['/dashboard', '/jobs', '/schedule', '/customers', '/settings', '/invoices', '/quotes']) {
    assert.equal(isPublicPath(p), false, p);
  }
  // Prefix traps: /loginx is not /login; /revoke is not /rev/
  assert.equal(isPublicPath('/loginx'), false);
  assert.equal(isPublicPath('/revoke'), false);
});

test('public paths: customer auth pages are reachable without a session', () => {
  assert.equal(isPublicPath('/customer/login'), true);
  assert.equal(isPublicPath('/customer/signup'), true);
  // Customer app pages still require a session (proxy checks customer cookie)
  assert.equal(isPublicPath('/customer'), false);
  assert.equal(isPublicPath('/customer/requests'), false);
});

test('public paths: agent protocol surface is reachable without a session', () => {
  // Regression (2026-09-30): /.well-known/everyjob.json bounced anonymous
  // callers to /login, breaking machine discovery of the Agent Protocol.
  assert.equal(isPublicPath('/agents'), true);
  assert.equal(isPublicPath('/.well-known/everyjob.json'), true);
  assert.equal(isPublicPath('/a/abc123token'), true);
  assert.equal(isPublicPath('/api/agent/v1/search'), true);
  assert.equal(isPublicPath('/api/agent/v1/proposals'), true);
  // Prefix traps: /agentsx is not /agents
  assert.equal(isPublicPath('/agentsx'), false);
});

test('public paths: static PWA assets bypass the proxy without a session', () => {
  // Regression (2026-10-05): /favicon.svg - the metadata `icon` - bounced
  // anonymous browsers to /login because it was missing from the proxy's
  // static-asset bypass list.
  for (const p of [
    '/favicon.svg',
    '/favicon.ico',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/maskable-512.png',
    '/apple-touch-icon.png',
    '/manifest.webmanifest',
    '/og/og-home.png',
    '/sw.js',
    // Regression (2026-11-16): the customer-home hero photo and
    // empty-state illustration under /images/ bounced anonymous browsers
    // to /login, so the public homepage rendered with blank image areas.
    '/images/everyjob-customer-home-hero.jpg',
    '/images/everyjob-customer-home-empty-state.jpg',
  ]) {
    assert.equal(isProxyBypassed(p), true, p);
  }
  // App routes are still guarded.
  for (const p of ['/dashboard', '/jobs', '/login']) {
    assert.equal(isProxyBypassed(p), false, p);
  }
  // Lookalike: /imagesx is not /images/.
  assert.equal(isProxyBypassed('/imagesx'), false);
});

test('public paths: proxy matcher literal stays in sync with PROXY_STATIC_BYPASS', () => {
  // Next.js requires matcher entries to be static strings, so src/proxy.ts
  // carries the bypass list as a literal. This test fails the build if the
  // two drift apart.
  const proxySrc = readFileSync(join(root, 'src', 'proxy.ts'), 'utf8');
  for (const entry of PROXY_STATIC_BYPASS.split('|')) {
    assert.ok(
      proxySrc.includes(entry),
      `proxy.ts matcher literal contains bypass entry: ${entry}`
    );
  }
});

test('public paths: agent protocol SKILL.md files bypass the proxy without a session', () => {
  // Regression (2026-10-06): /skills/<name>/SKILL.md bounced anonymous
  // agents to /login, even though the Agent Protocol manifest advertises
  // these URLs publicly. Static files under public/skills/ must never be
  // guarded by the auth proxy.
  for (const p of [
    '/skills/everyjob-find-pro/SKILL.md',
    '/skills/everyjob-request-quote/SKILL.md',
    '/skills/everyjob-track-proposal/SKILL.md',
    '/skills/everyjob-connect-assistant/SKILL.md',
  ]) {
    assert.equal(isProxyBypassed(p), true, p);
  }
  // Guard still applies to lookalike app routes.
  assert.equal(isProxyBypassed('/skillsx'), false);
});

// D3b (2026-10-21): the Leaflet CSP allowance (unpkg) is scoped to the
// only two surfaces that render DispatcherMap. If this table widens,
// the nonce-only script policy weakens with it — keep it exact.
test('map paths: exactly /tracking and /track/<token> get the map CSP allowance', () => {
  assert.equal(isMapPath('/tracking'), true);
  assert.equal(isMapPath('/track/abc123token'), true);
  assert.equal(isMapPath('/track/'), true);
  // Lookalikes and the rest of the app keep the strict policy.
  for (const p of [
    '/',
    '/dashboard',
    '/jobs',
    '/jobs/cm123',
    '/track',
    '/tracking/',
    '/trackingx',
    '/track-record',
    '/api/locations/latest',
  ]) {
    assert.equal(isMapPath(p), false, p);
  }
});

// Unknown routes must 404, not bounce anonymous visitors to /login
// (known since 2026-12-16): the proxy passes paths whose first segment
// is not a real route through to Next's not-found page, while known
// app routes still redirect to /login?next=.
test('known routes: unknown paths are not known routes', () => {
  assert.equal(isKnownRoutePath('/no-such-page-qatest'), false);
  assert.equal(isKnownRoutePath('/no-such-page-qatest/deeper'), false);
  assert.equal(isKnownRoutePath('/dashboardx'), false);
});

test('known routes: real app routes are known', () => {
  for (const p of ['/', '/dashboard', '/jobs/123', '/settings', '/login', '/customer/login']) {
    assert.equal(isKnownRoutePath(p), true, p);
  }
});

test('known routes: every page.tsx top segment is in KNOWN_ROUTE_SEGMENTS', () => {
  // Filesystem walk so the table cannot drift: adding a page under a
  // new top-level segment without listing it here fails this test
  // (the new route would 404 for anonymous visitors instead of
  // redirecting to login). Route groups (app)/(auth) add no segment.
  const appDir = join(root, 'src', 'app');
  const known = new Set<string>(KNOWN_ROUTE_SEGMENTS);
  const missing: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '_components' && entry.name !== 'api') walk(full);
      } else if (entry.name === 'page.tsx') {
        const parts = relative(appDir, dir)
          .split(sep)
          .filter((p) => p && !(p.startsWith('(') && p.endsWith(')')));
        if (parts.length > 0 && !known.has(parts[0])) {
          missing.push(`${parts[0]} (${relative(root, full)})`);
        }
      }
    }
  };
  walk(appDir);
  assert.deepEqual(missing, []);
});

test('CSP nonce plumbing: CSP forwarded on request headers for Next inline scripts', () => {
  // Regression (2026-12-31 deep test P1): proxy set x-nonce on the request
  // and CSP only on the response. Next parses the nonce for its inline
  // framework/flight scripts from the CSP REQUEST header, so every inline
  // script shipped nonce-less, CSP blocked them, and hydration died
  // (blank render in Firefox QA, Do later dead). Guard both headers.
  const src = readFileSync(join(root, 'src/proxy.ts'), 'utf8');
  assert.match(src, /requestHeaders\.set\('x-nonce', nonce\)/);
  assert.match(src, /requestHeaders\.set\('Content-Security-Policy', buildCsp\(nonce, pathname\)\)/);
  // script-src stays nonce-only: never weaken to unsafe-inline.
  const scriptLine = src.split('\n').find((l) => l.includes('`script-src')) ?? '';
  assert.doesNotMatch(scriptLine, /unsafe-inline/);
});

test('subcontractor cap error names the cap in EN and FR', () => {
  // Regression (2026-12-31 deep test): huge-rate cap rejected correctly
  // but the form rendered the generic save error in both locales.
  const frag = readFileSync(join(root, 'src/lib/i18n/fragments/subcontractors.ts'), 'utf8');
  assert.match(frag, /rateTooLarge: 'That hourly rate is too large/);
  assert.match(frag, /rateTooLarge: 'Ce taux horaire est trop élevé/);
  const form = readFileSync(join(root, 'src/components/SubcontractorForm.tsx'), 'utf8');
  assert.match(form, /r\.error === 'invalidRate'/);
  assert.match(form, /L\('rateTooLarge'\)/);
});
