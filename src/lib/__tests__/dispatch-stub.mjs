import { rateLimitQueryRaw } from './rate-limit-raw-stub.mjs';
/**
 * In-memory stand-in for the modules src/app/actions/dispatch.ts touches.
 * The stubbed prisma.job.update runs the REAL tenant-guard assertion, so a
 * regression (update without businessId in `where`) throws TenantScopeError
 * exactly as it does on production (2026-10-01 /dispatch crash).
 */
import { assertTenantScope } from '../tenant-guard.ts';

export const updateCalls = [];

// In-memory RateLimit table for the durable limiter (P1.0 S4 P3):
// mirrors the auth-stub delegate; updateMany only touches unexpired rows.
const rateLimitRows = new Map();

export const prisma = {
  // Atomic RateLimit upsert (2026-12-24 S4): synchronous raw emulation.
  $queryRaw: rateLimitQueryRaw(rateLimitRows),
  rateLimit: {
    updateMany: async ({ where, data }) => {
      const row = rateLimitRows.get(where?.key);
      if (row && row.resetAt > where?.resetAt?.gt) {
        row.count += data?.count?.increment ?? 1;
        return { count: 1 };
      }
      return { count: 0 };
    },
    upsert: async ({ where, create, update }) => {
      const row = { key: where.key, count: 1, resetAt: (create ?? update).resetAt };
      rateLimitRows.set(where.key, row);
      return row;
    },
    findUnique: async ({ where }) => {
      const row = rateLimitRows.get(where?.key);
      return row ? { count: row.count, resetAt: row.resetAt } : null;
    },
  },
  job: {
    findFirst: async ({ where }) => {
      if (where?.id === 'job_1' && where?.businessId === 'biz_1') {
        return { id: 'job_1', status: 'SCHEDULED' };
      }
      return null;
    },
    update: async (args) => {
      assertTenantScope({ model: 'Job', action: 'update', args });
      updateCalls.push(args);
      return { id: args.where.id };
    },
  },
  user: {
    findFirst: async ({ where }) => {
      if (where?.id === 'user_1' && where?.businessId === 'biz_1') {
        return { id: 'user_1', name: 'QA Agent' };
      }
      return null;
    },
    // Part 0: getActiveMembershipForUser checks the override column first.
    findUnique: async () => ({ activeMembershipId: null }),
  },
  // M9: dispatch.ts checks team membership via Membership, not User.
  membership: {
    findFirst: async ({ where }) => {
      if (
        where?.userId === 'user_1' &&
        where?.businessId === 'biz_1' &&
        where?.status === 'ACTIVE'
      ) {
        return { id: 'mem_1', user: { id: 'user_1', name: 'QA Agent' } };
      }
      return null;
    },
  },
};

export function resetDispatchStub() {
  rateLimitRows.clear();
  updateCalls.length = 0;
}

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1', name: 'QA Agent' } };
}

export function revalidatePath() {}
