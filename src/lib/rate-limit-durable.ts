/**
 * Durable DB-backed rate limiter.
 *
 * Replaces the former in-memory token bucket (deleted in P1.0 S4 P3) so
 * limits hold across Vercel serverless instances and cold starts. Uses the
 * RateLimit table with atomic increment-or-reset.
 *
 * The check is ONE atomic INSERT ... ON CONFLICT DO UPDATE statement
 * (2026-12-24 architect S4): a missing or expired bucket resets to 1,
 * a live bucket increments, and RETURNING hands back the post-write
 * count. The former updateMany-then-upsert pair raced on a fresh or
 * expired bucket: N concurrent attempts all saw "no live row", all
 * upserted count 1, and all were allowed past the auth cap.
 *
 * Raw SQL is justified here and only here: RateLimit is not a tenant
 * model (no businessId, keys are scope:identifier), every value is a
 * bound parameter, and $queryRaw bypassing the tenant guard and the
 * db-retry middleware is safe because the statement is a single
 * atomic upsert that either applies once or not at all. Column names
 * are the schema's quoted camelCase identifiers (key is the @id, so
 * ON CONFLICT ("key") needs no schema change); createdAt/updatedAt
 * are set explicitly because raw inserts get no Prisma defaults.
 *
 * Not tenant-scoped by design: keys are "scope:identifier" (IP, user,
 * business) and the table holds no PII beyond the key itself.
 */
import { prisma } from '@/lib/prisma';

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterMs: number;
}

export async function rateLimitDurable(
  key: string,
  opts: { limit: number; windowMs: number }
): Promise<RateLimitResult> {
  // E2E TEST SERVERS ONLY — same three-way gate as the in-memory limiter
  // (P1.0 S5): E2E_DISABLE_RATE_LIMIT=1 + E2E_TEST_SERVER=1 (set only by
  // the Playwright webServer env) + NODE_ENV != 'production'. The
  // Playwright suite logs in hundreds of times against a real server and
  // a real test DB — it cannot stub Prisma, so without this gate the suite
  // would collapse the moment auth swaps to the durable limiter (CI run
  // 43729091950). Vercel always runs production, so the gate is inert there.
  if (
    process.env.E2E_DISABLE_RATE_LIMIT === '1' &&
    process.env.E2E_TEST_SERVER === '1' &&
    process.env.NODE_ENV !== 'production'
  ) {
    return { ok: true, remaining: opts.limit, retryAfterMs: 0 };
  }

  try {
    return await rateLimitDurableDb(key, opts);
  } catch (err) {
    // Fail CLOSED on a DB error for auth buckets (S4): an attacker must
    // never get free attempts because the database is unreachable, and a
    // DB outage already makes login impossible (the user lookup fails),
    // so denying here costs nothing extra. Log so the outage is visible.
    console.error('[rate-limit-durable] DB check failed, denying:', err);
    return { ok: false, remaining: 0, retryAfterMs: opts.windowMs };
  }
}

async function rateLimitDurableDb(
  key: string,
  opts: { limit: number; windowMs: number }
): Promise<RateLimitResult> {
  const now = Date.now();
  const nowDate = new Date(now);
  const resetAt = new Date(now + opts.windowMs);

  // Single atomic upsert (S4): the count increments even over the
  // limit, the window resets iff resetAt <= now, and RETURNING gives
  // the exact post-write count this caller landed on, so concurrent
  // callers serialize on the row and exactly `limit` of them pass.
  const rows = await prisma.$queryRaw<Array<{ count: number; resetAt: Date }>>`
    INSERT INTO "RateLimit" ("key", "count", "resetAt", "createdAt", "updatedAt")
    VALUES (${key}, 1, ${resetAt}, ${nowDate}, ${nowDate})
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "RateLimit"."resetAt" <= ${nowDate} THEN 1 ELSE "RateLimit"."count" + 1 END,
      "resetAt" = CASE WHEN "RateLimit"."resetAt" <= ${nowDate} THEN ${resetAt} ELSE "RateLimit"."resetAt" END,
      "updatedAt" = ${nowDate}
    RETURNING "count", "resetAt"`;

  const record = rows[0];
  if (!record) {
    // The upsert always returns its row; no row means the DB check
    // did not run, so fail closed via the wrapper above.
    throw new Error('rate limit upsert returned no row');
  }

  if (record.count > opts.limit) {
    return {
      ok: false,
      remaining: 0,
      retryAfterMs: Math.max(0, record.resetAt.getTime() - now),
    };
  }

  return {
    ok: true,
    remaining: opts.limit - record.count,
    retryAfterMs: 0,
  };
}

/**
 * Delete expired buckets. Called from a cron; keeps the table small.
 * Safe to run concurrently - deleteMany is idempotent.
 */
export async function pruneRateLimits(): Promise<number> {
  const result = await prisma.rateLimit.deleteMany({
    where: { resetAt: { lt: new Date() } },
  });
  return result.count;
}

/** Presets (same values as the former in-memory limiter). */
export const AUTH_LIMIT = { limit: 8, windowMs: 10 * 60 * 1000 };
export const ACTION_LIMIT = { limit: 120, windowMs: 60 * 1000 };
export const QUOTE_REQUEST_LIMIT = { limit: 5, windowMs: 60 * 60 * 1000 };
export const REPORT_LIMIT = { limit: 5, windowMs: 60 * 60 * 1000 };
