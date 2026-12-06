/**
 * Tests for findAvailableSlug / ensureBookingPage (src/lib/booking-page.ts).
 *
 * Regression: 2026-12-06 morning QA — the old clash loop capped numeric
 * suffixes at -20 WITHOUT checking the last candidate it assigned, so the
 * 21st business named "QATEST Morning" (20 booking pages already owned
 * qatest-morning .. qatest-morning-20) got slug qatest-morning-20 from
 * the loop and Prisma threw P2002 on create. The save surfaced as an
 * error boundary on /directory-profile, and the business could not save
 * its profile or turn its booking page off at all.
 *
 * Run: node --test --import ./src/lib/__tests__/register-loader.mjs src/lib/__tests__/booking-page-slug.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./register-loader.mjs', import.meta.url);
register('./booking-page-slug-stub-loader.mjs', import.meta.url);

const { findAvailableSlug, ensureBookingPage } = await import('@/lib/booking-page.ts');

// unsafeUnscoped() needs an injected client in tests (no real DB).
const { setUnscopedClient } = await import('@/lib/tenant-guard.ts');
const stub = await import('./booking-page-slug-stub.mjs');
setUnscopedClient(stub.prisma);

const { db, resetDb, seedPage } = stub;

test('findAvailableSlug: free base slug is returned as-is', async () => {
  resetDb();
  assert.equal(await findAvailableSlug('QATEST Fresh2'), 'qatest-fresh2');
});

test('findAvailableSlug: first clash skips to -2', async () => {
  resetDb();
  seedPage({ slug: 'acme-plumbing', businessId: 'biz_1' });
  assert.equal(await findAvailableSlug('Acme Plumbing'), 'acme-plumbing-2');
});

test('findAvailableSlug: 20 slugs taken returns -21 (2026-12-06 regression)', async () => {
  resetDb();
  seedPage({ slug: 'qatest-morning', businessId: 'biz_0' });
  for (let i = 2; i <= 20; i++) {
    seedPage({ slug: `qatest-morning-${i}`, businessId: `biz_${i}` });
  }
  // The old loop returned the taken qatest-morning-20 here and create
  // threw P2002. The fixed scan must verify every candidate it returns.
  assert.equal(await findAvailableSlug('QATEST Morning'), 'qatest-morning-21');
});

test('findAvailableSlug: numeric namespace exhausted falls back to a free random suffix', async () => {
  resetDb();
  seedPage({ slug: 'qatest-morning', businessId: 'biz_0' });
  for (let i = 2; i <= 100; i++) {
    seedPage({ slug: `qatest-morning-${i}`, businessId: `biz_${i}` });
  }
  const slug = await findAvailableSlug('QATEST Morning');
  assert.match(slug, /^qatest-morning-[a-z0-9]{6}$/);
  assert.equal(db.pagesBySlug.has(slug), false);
});

test('ensureBookingPage: creates the -21 page when 20 same-name pages exist', async () => {
  resetDb();
  seedPage({ slug: 'qatest-morning', businessId: 'biz_0' });
  for (let i = 2; i <= 20; i++) {
    seedPage({ slug: `qatest-morning-${i}`, businessId: `biz_${i}` });
  }
  await ensureBookingPage('biz_new', 'QATEST Morning');
  const row = db.pagesByBusiness.get('biz_new');
  assert.equal(row?.slug, 'qatest-morning-21');
  assert.equal(row?.enabled, true);
});

test('ensureBookingPage: no-op when the business already has a page', async () => {
  resetDb();
  seedPage({ slug: 'qatest-morning-7', businessId: 'biz_mine' });
  await ensureBookingPage('biz_mine', 'QATEST Morning');
  assert.equal(db.pagesBySlug.size, 1);
  assert.equal(db.pagesByBusiness.get('biz_mine').slug, 'qatest-morning-7');
});
