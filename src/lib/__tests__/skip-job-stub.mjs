/**
 * In-memory stand-in for the modules src/app/actions/skip-job.ts touches.
 * The stubbed updateMany runs the REAL tenant-guard assertion, so a
 * regression (write without businessId in `where`) throws TenantScopeError
 * exactly as it does on production. The stubbed `update` throws outright:
 * skipJob/unskipJob must never use the unscoped single-row update on the
 * guarded Job model (2026-12-03 deep test, architect position: both
 * actions called prisma.job.update({ where: { id } }) after a scoped
 * read, so any future caller would have hit the guard on every call).
 */
import { assertTenantScope } from '../tenant-guard.ts';

export const jobUpdateCalls = [];
export const revalidatedPaths = [];

// In-memory jobs visible to the stubbed findFirst (all in biz_1).
const JOBS = new Map([
  ['job_1', { id: 'job_1', skippedAt: null }],
  ['job_2', { id: 'job_2', skippedAt: new Date('2026-12-01T10:00:00.000Z') }],
  // Exists at read time, gone at write time: exercises the count check.
  ['job_race', { id: 'job_race', skippedAt: null }],
]);

export const prisma = {
  job: {
    findFirst: async ({ where }) => {
      if (where?.businessId !== 'biz_1') return null;
      return JOBS.get(where?.id) ?? null;
    },
    update: async () => {
      throw new Error('unscoped prisma.job.update must not be used (use updateMany with businessId)');
    },
    updateMany: async (args) => {
      assertTenantScope({ model: 'Job', action: 'updateMany', args });
      jobUpdateCalls.push(args);
      if (args.where?.id === 'job_race') return { count: 0 };
      return { count: 1 };
    },
  },
};

export function resetSkipJobStub() {
  jobUpdateCalls.length = 0;
  revalidatedPaths.length = 0;
}

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1', name: 'QA Agent' } };
}

export function revalidatePath(path) {
  revalidatedPaths.push(path);
}
