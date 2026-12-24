/**
 * In-memory stand-in for @/lib/prisma for the durable rate-limiter tests.
 * Map-backed RateLimit table. Since the 2026-12-24 S4 fix the limiter
 * runs ONE atomic INSERT ... ON CONFLICT DO UPDATE via $queryRaw, so
 * the stub emulates that statement synchronously (see
 * rate-limit-raw-stub.mjs): concurrent callers serialize exactly like
 * Postgres row locking. The rateLimit delegate stays for
 * pruneRateLimits. Exposes the store so tests can prove the count
 * lives in the "DB", not in the limiter module.
 */
import { rateLimitQueryRaw } from './rate-limit-raw-stub.mjs';

export const rateLimitStore = new Map();

let shouldThrow = false;
export function setRateLimitShouldThrow(v) {
  shouldThrow = v;
}

export const prisma = {
  $queryRaw: rateLimitQueryRaw(rateLimitStore, () => shouldThrow),
  rateLimit: {
    deleteMany: async ({ where }) => {
      if (shouldThrow) throw new Error('stub DB down');
      let count = 0;
      for (const [key, row] of rateLimitStore) {
        if (row.resetAt < where?.resetAt?.lt) {
          rateLimitStore.delete(key);
          count++;
        }
      }
      return { count };
    },
  },
};
