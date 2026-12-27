import { rateLimitQueryRaw } from './rate-limit-raw-stub.mjs';
/**
 * In-memory stub for the job-custom-fields-save test: a fake prisma client,
 * auth, rate limit, logger, and Next.js cache/navigation/headers helpers,
 * plus a capture of every custom-field write so the test can assert on it.
 *
 * The fixture job is mutable via `db.fixture`; `db.fieldValues` is the
 * jobFieldValue table; `db.upserts` / `db.deletes` record each
 * jobFieldValue write in call order.
 */

export const db = {
  fixture: {
    id: 'job-1',
    businessId: 'biz-1',
    status: 'NEW',
    title: 'QATEST Job',
    customerId: 'cust-1',
    startAt: null,
    endAt: null,
  },
  customer: { id: 'cust-1', businessId: 'biz-1' },
  defs: [
    { id: 'field-1', name: 'code', businessId: 'biz-1', target: 'JOB' },
    // 2026-12-08 deep test (Bug 1): the CUSTOMER-target value save the
    // customer detail editor calls — setFieldValue / listFieldDefs.
    { id: 'field-c1', name: 'gate code', businessId: 'biz-1', target: 'CUSTOMER' },
  ],
  fieldValues: [],
  // CustomerFieldValue rows ({ fieldId, customerId, value }); written by
  // setFieldValue, read back by listFieldDefs.
  customerFieldValues: [],
  jobUpdates: [],
  upserts: [],
  deletes: [],
  customerUpserts: [],
  customerDeletes: [],
  reset() {
    this.fixture = {
      id: 'job-1',
      businessId: 'biz-1',
      status: 'NEW',
      title: 'QATEST Job',
      customerId: 'cust-1',
      startAt: null,
      endAt: null,
    };
    this.fieldValues = [];
    this.customerFieldValues = [];
    this.jobUpdates = [];
    this.upserts = [];
    this.deletes = [];
    this.customerUpserts = [];
    this.customerDeletes = [];
  },
};

const jobModel = {
  async findFirst({ where }) {
    if (where && where.id === db.fixture.id && where.businessId === db.fixture.businessId) {
      return { ...db.fixture };
    }
    return null;
  },
  async update({ where, data }) {
    db.jobUpdates.push({ where: { ...where }, data: { ...data } });
    Object.assign(db.fixture, data);
    return { ...db.fixture };
  },
};

const customerModel = {
  async findFirst({ where }) {
    if (where && where.id === db.customer.id && where.businessId === db.customer.businessId) {
      return { ...db.customer };
    }
    return null;
  },
};

const businessModel = {
  async findUnique() {
    return { timezone: 'America/Toronto' };
  },
};

const customFieldDefModel = {
  async findFirst({ where }) {
    // setFieldValue / setJobFieldValue pass no target (the def id is
    // already unique per business); list*FieldDefs filter by target.
    const def = db.defs.find(
      (d) =>
        d.id === where.id &&
        d.businessId === where.businessId &&
        (where.target === undefined || d.target === where.target)
    );
    return def ? { id: def.id } : null;
  },
  async findMany({ where }) {
    return db.defs
      .filter((d) => d.businessId === where.businessId && d.target === where.target)
      .map((d) => ({ id: d.id, name: d.name }));
  },
};

const jobFieldValueModel = {
  async upsert({ where, create, update }) {
    const { fieldId, jobId } = where.fieldId_jobId;
    db.upserts.push({ fieldId, jobId, value: create.value });
    const existing = db.fieldValues.find(
      (v) => v.fieldId === fieldId && v.jobId === jobId
    );
    if (existing) existing.value = update.value;
    else db.fieldValues.push({ fieldId, jobId, value: create.value });
    return { fieldId, jobId, value: create.value };
  },
  async deleteMany({ where }) {
    const before = db.fieldValues.length;
    db.fieldValues = db.fieldValues.filter(
      (v) => !(v.fieldId === where.fieldId && v.jobId === where.jobId)
    );
    db.deletes.push({ fieldId: where.fieldId, jobId: where.jobId });
    return { count: before - db.fieldValues.length };
  },
  async findMany({ where }) {
    return db.fieldValues
      .filter((v) => v.jobId === where.jobId)
      .map((v) => ({ fieldId: v.fieldId, value: v.value }));
  },
};

/** CustomerFieldValue mirror of jobFieldValue (Bug 1, 2026-12-08). */
const customerFieldValueModel = {
  async upsert({ where, create, update }) {
    const { fieldId, customerId } = where.fieldId_customerId;
    db.customerUpserts.push({ fieldId, customerId, value: create.value });
    const existing = db.customerFieldValues.find(
      (v) => v.fieldId === fieldId && v.customerId === customerId
    );
    if (existing) existing.value = update.value;
    else db.customerFieldValues.push({ fieldId, customerId, value: create.value });
    return { fieldId, customerId, value: create.value };
  },
  async deleteMany({ where }) {
    const before = db.customerFieldValues.length;
    db.customerFieldValues = db.customerFieldValues.filter(
      (v) => !(v.fieldId === where.fieldId && v.customerId === where.customerId)
    );
    db.customerDeletes.push({ fieldId: where.fieldId, customerId: where.customerId });
    return { count: before - db.customerFieldValues.length };
  },
  async findMany({ where }) {
    return db.customerFieldValues
      .filter((v) => v.customerId === where.customerId)
      .map((v) => ({ fieldId: v.fieldId, value: v.value }));
  },
};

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
  job: jobModel,
  customer: customerModel,
  business: businessModel,
  customFieldDef: customFieldDefModel,
  jobFieldValue: jobFieldValueModel,
  customerFieldValue: customerFieldValueModel,
  $transaction: async (fn) => fn(prisma),
};

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz-1', user: { id: 'user-1' } };
}

// B-8: jobs.ts imports requireMembership (deleteJob gate). The stub
// persona is the business owner, so the check always passes.
export async function requireMembership(businessId, ...allowedRoles) {
  return { userId: 'user-1', businessId, role: 'OWNER', membershipId: 'mem-1' };
}

export function rateLimit() {
  return { ok: true, remaining: 120, retryAfterMs: 0 };
}

export const ACTION_LIMIT = { limit: 120, windowMs: 60 * 1000 };

export const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export function revalidatePath() {}

export function redirect() {
  throw new Error('redirect() called in test');
}

export async function headers() {
  return new Headers();
}

// next/headers cookies (jobs.ts -> @/lib/i18n/server getLocale)
export async function cookies() {
  return { get: () => undefined };
}

export async function generatePerVisitInvoice() {}

export async function emitWebhookEvent() {}
