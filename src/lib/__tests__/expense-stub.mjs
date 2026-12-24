import { rateLimitQueryRaw } from './rate-limit-raw-stub.mjs';
/**
 * In-memory stand-in for the modules src/app/actions/expenses.ts touches.
 * The stubbed prisma.jobExpense.updateMany/deleteMany run the REAL
 * tenant-guard assertion, so a regression (write without businessId in
 * `where`) throws TenantScopeError exactly as it does on production
 * (2026-10-26 deep test: expense delete returned deleteFailed because
 * delete used `where: { id }`; same class as the 2026-10-01 /dispatch crash).
 */
import { assertTenantScope } from '../tenant-guard.ts';

export const updateCalls = [];
export const deleteCalls = [];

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
  // 2026-12-13: expense dates parse in the business timezone.
  business: {
    findUnique: async ({ where }) =>
      where?.id === 'biz_1' ? { timezone: 'America/Toronto' } : null,
  },
  jobExpense: {
    findFirst: async ({ where }) => {
      if (where?.id === 'exp_1' && where?.businessId === 'biz_1') {
        return { id: 'exp_1', receiptUrl: null, jobId: null };
      }
      return null;
    },
    updateMany: async (args) => {
      assertTenantScope({ model: 'JobExpense', action: 'updateMany', args });
      updateCalls.push(args);
      return { count: 1 };
    },
    deleteMany: async (args) => {
      assertTenantScope({ model: 'JobExpense', action: 'deleteMany', args });
      deleteCalls.push(args);
      return { count: 1 };
    },
  },
};

export function resetExpenseStub() {
  rateLimitRows.clear();
  updateCalls.length = 0;
  deleteCalls.length = 0;
}

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1', name: 'QA Agent' } };
}

export function revalidatePath() {}
