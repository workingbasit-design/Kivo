/**
 * Test-only in-memory stand-in for the prisma bits
 * src/lib/booking-page.ts touches: the bookingPage model only.
 * Wired up by booking-page-slug-stub-loader.mjs, which redirects
 * `@/lib/prisma` to THIS file for the booking-page-slug test process only.
 */
export const db = {
  // slug -> row
  pagesBySlug: new Map(),
  // businessId -> row
  pagesByBusiness: new Map(),
};

export function resetDb() {
  db.pagesBySlug.clear();
  db.pagesByBusiness.clear();
}

/** Seed a booking page row as if a same-name business already owned the slug. */
export function seedPage({ slug, businessId }) {
  const row = { id: `page_${slug}`, slug, businessId, enabled: true };
  db.pagesBySlug.set(slug, row);
  db.pagesByBusiness.set(businessId, row);
  return row;
}

export const prisma = {
  bookingPage: {
    async findUnique({ where }) {
      if (where?.slug) return db.pagesBySlug.get(where.slug) ?? null;
      if (where?.businessId) return db.pagesByBusiness.get(where.businessId) ?? null;
      return null;
    },
    async create({ data }) {
      const row = { id: `page_${data.slug}`, ...data };
      db.pagesBySlug.set(data.slug, row);
      db.pagesByBusiness.set(data.businessId, row);
      return row;
    },
  },
};
