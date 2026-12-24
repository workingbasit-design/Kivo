/**
 * Public route table for the auth proxy (src/proxy.ts).
 *
 * Pure module with no Next.js imports so it can be unit-tested under plain
 * node --test. The proxy imports isPublicPath() from here.
 *
 * A route missing from this table bounces anonymous users to /login.
 * On 2026-09-28 QA found /forgot-password missing, which made the entire
 * password-reset flow unreachable (the emailed /reset-password/[token] link
 * bounced too), and /terms + /privacy bounced even though the register page
 * links to them.
 */

export const PUBLIC_PATHS = [
  '/',
  '/start',
  '/login',
  '/register',
  '/forgot-password',
  '/terms',
  '/privacy',
  '/agents',
  '/how-it-works',
  '/faq',
  '/help',
  '/.well-known/everyjob.json',
];

// Public client-facing routes: online booking + magic-link portals (unguessable ids)
// + the EveryJob business directory (customer discovery layer).
// '/sign/' must stay public: unauthenticated clients open signing links
// with no login, and bouncing them to /login would break the feature.
// '/track/' must stay public: customers open technician tracking links
// with no account - the unguessable token is the only capability.
// '/reset-password/' must stay public: the emailed reset link is opened by
// logged-out users; bouncing them to /login would break password recovery.
// '/a/' must stay public: agent-proposal confirmation links are opened by
// the customer with no account - the unguessable token is the capability.
// '/api/agent/' must stay public: the Agent Protocol's machine-readable
// surface (search, pro profiles, proposals, status) is public by design;
// every write still needs the human's confirmation link.
export const PUBLIC_PREFIXES = [
  '/book/',
  '/q/',
  '/i/',
  '/r/',
  '/p/',
  '/portal/',
  '/sign/',
  '/track/',
  '/rev/',
  '/reset-password/',
  '/customer/reset-password/',
  '/a/',
  '/api/agent/',
  '/help/',
];

export const PUBLIC_EXACT_EXTRA = [
  '/directory',
  '/directory/request',
  '/customer/login',
  '/customer/signup',
  // Customer twin of /forgot-password (found 2026-12-24 deep test): without
  // this, logged-out customers bounce to /customer/login and the customer
  // password-reset flow is unreachable, same class as the 2026-09-28 bug.
  '/customer/forgot-password',
];

/**
 * Every top-level route segment that exists under src/app, plus the
 * children of the (app) and (auth) route groups (which add no URL
 * segment), excluding _components and api. Used by the proxy to tell
 * a real app route (anonymous → /login?next=) from an unknown URL,
 * which must render the 404 page instead of bouncing to login
 * (known since 2026-12-16). A filesystem-walk unit test asserts every
 * page.tsx top segment is listed here, so this cannot drift.
 */
export const KNOWN_ROUTE_SEGMENTS = [
  '.well-known',
  'a',
  'actions',
  'agents',
  'attention',
  'book',
  'bookkeeping',
  'copyright',
  'crews',
  'customer',
  'customers',
  'dashboard',
  'design',
  'digest',
  'directory',
  'directory-claims',
  'directory-profile',
  'directory-reports',
  'directory-requests',
  'dispatch',
  'equipment',
  'expenses',
  'exports',
  'faq',
  'forgot-password',
  'help',
  'how-it-works',
  'i',
  'imports',
  'insights',
  'inventory',
  'invoices',
  'jobs',
  'leads',
  'login',
  'marketing',
  'money',
  'my-day',
  'notifications',
  'offline',
  'onboarding',
  'owner',
  'p',
  'portal',
  'pricebook',
  'privacy',
  'projects',
  'q',
  'quotes',
  'r',
  'recurring',
  'register',
  'reminders',
  'reports',
  'reset-password',
  'rev',
  'reviews',
  'routes',
  'scenarios',
  'schedule',
  'settings',
  'sign',
  'start',
  'subcontractors',
  'terms',
  'timesheets',
  'today',
  'track',
  'tracking',
  'verify-email',
  'voice',
  'welcome',
] as const;

const KNOWN_ROUTE_SEGMENT_SET: ReadonlySet<string> = new Set(KNOWN_ROUTE_SEGMENTS);

/** Does this pathname start with a route segment that actually exists? */
export function isKnownRoutePath(pathname: string): boolean {
  if (pathname === '/') return true;
  const first = pathname.split('/').filter(Boolean)[0];
  return first !== undefined && KNOWN_ROUTE_SEGMENT_SET.has(first);
}

/** Is this pathname reachable without a session? */
export function isPublicPath(pathname: string): boolean {
  return (
    PUBLIC_PATHS.some((p) => pathname === p) ||
    PUBLIC_EXACT_EXTRA.some((p) => pathname === p) ||
    PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))
  );
}

/**
 * Static asset paths the auth proxy must never guard. Browsers fetch the PWA
 * icons, manifest, service worker, and favicon with no session; social
 * crawlers fetch og:image with no session. Guarding them breaks installs,
 * browser tabs, and link previews.
 * Regression (2026-10-05): /favicon.svg - the metadata `icon` - bounced
 * anonymous browsers to /login because it was missing from this list.
 * Regression (2026-10-06): /skills/<name>/SKILL.md - the Agent Protocol
 * skill files advertised in the public manifest - bounced anonymous agents
 * to /login for the same reason. They are static files under public/skills/.
 * Regression (2026-11-16): /images/<name>.jpg - the customer-home hero
 * photo and empty-state illustration - bounced anonymous browsers to
 * /login, so the public homepage rendered with blank image areas and the
 * /_next/image optimizer failed on the same redirect. Public imagery under
 * public/images/ must never be guarded by the auth proxy.
 */
export const PROXY_STATIC_BYPASS =
  '_next/static|_next/image|favicon.ico|favicon.svg|sitemap.xml|robots.txt|manifest.webmanifest|sw.js|og/|icons/|apple-touch-icon.png|skills/|images/';

/** Pathname the proxy matcher skips entirely (no session check). */
export function isProxyBypassed(pathname: string): boolean {
  return new RegExp(`^/(${PROXY_STATIC_BYPASS})`).test(pathname);
}

/**
 * Paths that render the live map (components/DispatcherMap.tsx): the
 * dispatcher page and the public customer tracking page. The proxy
 * scopes its CSP allowance for the Leaflet CDN to exactly these paths
 * (fix D3b, 2026-10-21) — every other page keeps the nonce-only
 * script-src. '/tracking' must NOT swallow '/tracking-anything', and
 * '/track/' is a prefix because the token is a path segment.
 */
export function isMapPath(pathname: string): boolean {
  return pathname === '/tracking' || pathname.startsWith('/track/');
}
