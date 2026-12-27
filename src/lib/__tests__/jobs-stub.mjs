import { rateLimitQueryRaw } from './rate-limit-raw-stub.mjs';
/**
 * In-memory stand-in for the modules src/app/actions/jobs.ts touches,
 * for the mark-paid wiring tests.
 */
export const calls = {
  jobUpdate: [],
  settle: [],
  transactions: 0,
};

export function resetJobsStub() {
  rateLimitRows.clear();
  calls.jobUpdate.length = 0;
  calls.settle.length = 0;
  calls.transactions = 0;
}

function makeTx() {
  return {
    job: {
      update: async (args) => {
        calls.jobUpdate.push(args);
        return { id: args.where.id };
      },
    },
  };
}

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
      if (where?.id === 'job_1' && where?.businessId === 'biz_1')
        return { id: 'job_1', status: 'COMPLETED', customerId: 'cus_1', price: 299 };
      return null;
    },
    update: async (args) => {
      calls.jobUpdate.push(args);
      return { id: args.where.id };
    },
  },
  $transaction: async (fn) => {
    calls.transactions += 1;
    return fn(makeTx());
  },
};

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1' } };
}

// B-8: jobs.ts imports requireMembership (deleteJob gate). The stub
// persona is the business owner, so the check always passes.
export async function requireMembership(businessId, ...allowedRoles) {
  return { userId: 'user_1', businessId, role: 'OWNER', membershipId: 'mem-1' };
}

export function revalidatePath() {}
export function redirect() {}

// @/lib/validations
export const jobSchema = {};
export const JOB_STATUSES = ['NEW', 'SCHEDULED', 'IN PROGRESS', 'COMPLETED', 'PAID', 'CANCELLED'];

// @/lib/job-status
export function isValidTransition() {
  return true;
}
// Added for D2 (2026-10-21): jobs.ts imports deriveJobWindow to persist
// the scheduled window on create/edit. Faithful mini-implementation of
// the real contract (stored time wins, 60-minute default duration).
export const DEFAULT_JOB_DURATION_MINUTES = 60;
export function deriveJobWindow(job) {
  if (job?.startAt && job?.endAt) return { startAt: job.startAt, endAt: job.endAt };
  const time = typeof job?.time === 'string' ? job.time.trim() : '';
  const m = time.match(/^(\d{1,2}):(\d{2})/);
  if (!job?.date || !m) return { startAt: null, endAt: null };
  const startAt = new Date(job.date);
  startAt.setHours(Number(m[1]), Number(m[2]), 0, 0);
  const duration =
    typeof job?.durationMinutes === 'number' && job.durationMinutes > 0
      ? job.durationMinutes
      : DEFAULT_JOB_DURATION_MINUTES;
  return { startAt, endAt: new Date(startAt.getTime() + duration * 60000) };
}

// @/lib/phone
export function validatePhone() {
  return { ok: true };
}
export const INVALID_PHONE_MESSAGE = 'Invalid phone';
export function invalidPhoneMessage() {
  return 'Invalid phone';
}

// @/lib/rate-limit
export function rateLimit() {
  return { ok: true };
}
export const ACTION_LIMIT = 100;

// next/headers (pulled in via jobs.ts -> custom-fields.ts, R16;
// cookies via jobs.ts -> @/lib/i18n/server getLocale, 2026-12-29)
export async function headers() {
  return new Headers();
}
export async function cookies() {
  return { get: () => undefined };
}

// @/lib/settle-job-paid (dynamic import inside jobs.ts)
export async function settleJobPaid(businessId, jobId, tx) {
  calls.settle.push({ businessId, jobId, inTransaction: !!tx });
}
