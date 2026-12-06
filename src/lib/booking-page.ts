import { prisma } from '@/lib/prisma';
import { slugify } from '@/lib/slug';
import { unsafeUnscoped } from '@/lib/tenant-guard';

/**
 * Find a free public booking slug for a business name.
 *
 * Tries the bare slug, then `-2` .. `-100`. The old loop stopped at `-20`
 * WITHOUT checking the last candidate it assigned, so once 20 same-name
 * businesses existed the caller created a taken slug and Prisma threw
 * P2002 (unique violation) — surfacing as an error boundary on
 * /directory-profile Save for the 21st same-name business (2026-12-06
 * morning QA: 20 "QATEST Morning" booking pages existed, the 21st
 * business could not save its profile at all). The numeric scan now
 * verifies every candidate it returns, and falls back to a random
 * suffix when the numeric namespace is exhausted, so creation can no
 * longer throw on a taken slug.
 */
export async function findAvailableSlug(base: string): Promise<string> {
  const clean = slugify(base);
  for (let i = 1; i <= 100; i++) {
    const candidate = i === 1 ? clean : `${clean}-${i}`;
    const clash = await unsafeUnscoped('booking-page:slugClashCheck', (db) =>
      db.bookingPage.findUnique({ where: { slug: candidate }, select: { id: true } })
    );
    if (!clash) return candidate;
  }
  // Numeric namespace exhausted: random suffix, verified free before return.
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `${clean}-${Math.random().toString(36).slice(2, 8)}`;
    const clash = await unsafeUnscoped('booking-page:slugClashCheck', (db) =>
      db.bookingPage.findUnique({ where: { slug: candidate }, select: { id: true } })
    );
    if (!clash) return candidate;
  }
  // Practically unreachable (5 consecutive random collisions); fail loudly
  // instead of creating a taken slug and throwing P2002 downstream.
  throw new Error('Could not allocate a unique booking slug');
}

/**
 * Create the business's public booking page (slug from the business name,
 * enabled) if it does not exist yet.
 *
 * Registration is the first place this must happen: without a record,
 * /book/<slug> 404s even though the booking settings form defaults the
 * toggle ON and the settings page auto-creates the record on a name change
 * (2026-11-08 deep test: a fresh business's booking link was dead until
 * the owner opened Settings > Booking and pressed Save).
 *
 * Best-effort at signup: a failure here must never fail registration.
 * Callers that need the page to exist (registration) wrap this in try/catch.
 */
export async function ensureBookingPage(businessId: string, businessName: string): Promise<void> {
  const existing = await prisma.bookingPage.findUnique({
    where: { businessId },
    select: { id: true },
  });
  if (existing) return;

  const slug = await findAvailableSlug(businessName);

  await prisma.bookingPage.create({
    data: { businessId, slug, enabled: true },
  });
}
