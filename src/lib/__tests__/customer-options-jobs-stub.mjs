/**
 * In-memory stub for the customer-options jobs test (2026-11-08 deep test).
 *
 * Simulates the /api/customers/options backing data: two businesses, four
 * jobs. The stub's job.findMany enforces the route's where clause exactly
 * like the real query would - businessId + COMPLETED + invoices none -
 * so a job that already has a linked invoice is never offered as linkable.
 */
export const calls = { jobFindMany: [] };

let sessionBusinessId = 'biz-1';
let sessionOn = true;

export function setSessionBusinessId(id) {
  sessionBusinessId = id;
}
export function setSessionOn(on) {
  sessionOn = on;
}
export function resetStub() {
  calls.jobFindMany.length = 0;
  sessionBusinessId = 'biz-1';
  sessionOn = true;
}

const CUSTOMERS = [
  { id: 'cus-1', name: 'Cust One', businessId: 'biz-1' },
  { id: 'cus-2', name: 'Cust Two', businessId: 'biz-2' },
];

const PROPERTIES = [
  { id: 'prop-1', customerId: 'cus-1', label: 'Home', address: '1 Main St', province: 'ON', businessId: 'biz-1' },
];

// invoices models the Job.invoices relation: a job with any NON-VOID
// entry already has a live linked invoice and must NOT be offered as
// linkable; a void-only job is re-billable and MUST be offered
// (2026-12-17 D2 same-class).
const JOBS = [
  { id: 'job-1', customerId: 'cus-1', title: 'Completed, uninvoiced', date: new Date('2026-11-08T00:00:00Z'), businessId: 'biz-1', status: 'COMPLETED', invoices: [] },
  { id: 'job-2', customerId: 'cus-1', title: 'Completed, already invoiced', date: new Date('2026-11-07T00:00:00Z'), businessId: 'biz-1', status: 'COMPLETED', invoices: [{ id: 'inv-9', businessId: 'biz-1', status: 'UNPAID' }] },
  { id: 'job-3', customerId: 'cus-1', title: 'Scheduled, uninvoiced', date: new Date('2026-11-08T00:00:00Z'), businessId: 'biz-1', status: 'SCHEDULED', invoices: [] },
  { id: 'job-4', customerId: 'cus-2', title: 'Other business completed', date: new Date('2026-11-08T00:00:00Z'), businessId: 'biz-2', status: 'COMPLETED', invoices: [] },
  { id: 'job-5', customerId: 'cus-1', title: 'Completed, void-only invoice', date: new Date('2026-11-06T00:00:00Z'), businessId: 'biz-1', status: 'COMPLETED', invoices: [{ id: 'inv-v', businessId: 'biz-1', status: 'VOID' }] },
];

function applyJobWhere(where) {
  return JOBS.filter((j) => {
    if (where.businessId && j.businessId !== where.businessId) return false;
    if (where.status && j.status !== where.status) return false;
    if (where.invoices && 'none' in where.invoices) {
      const none = where.invoices.none ?? {};
      const blocked = j.invoices.some(
        (inv) =>
          (!none.businessId || inv.businessId === none.businessId) &&
          !(none.status && 'not' in none.status && inv.status === none.status.not)
      );
      if (blocked) return false;
    }
    return true;
  });
}

export const prisma = {
  customer: {
    // Mirrors the route's where: businessId + optional ?q= name filter
    // (case-insensitive contains).
    findMany: async ({ where }) =>
      CUSTOMERS.filter((c) => {
        if (where?.businessId && c.businessId !== where.businessId) return false;
        if (
          where?.name?.contains &&
          !c.name.toLowerCase().includes(String(where.name.contains).toLowerCase())
        )
          return false;
        return true;
      }),
  },
  customerProperty: {
    findMany: async ({ where }) => PROPERTIES.filter((p) => !where?.businessId || p.businessId === where.businessId),
  },
  job: {
    findMany: async (args) => {
      calls.jobFindMany.push(args?.where ?? null);
      const rows = applyJobWhere(args?.where ?? {});
      const select = args?.select ?? {};
      // Mirror the route's select: id, customerId, title, date only.
      return rows.map((j) => {
        const out = {};
        for (const k of Object.keys(select)) if (select[k]) out[k] = j[k];
        return out;
      });
    },
  },
};

export async function getSession() {
  return sessionOn ? { user: { id: 'user-1' } } : null;
}

export async function getActiveMembershipForUser() {
  return sessionOn ? { businessId: sessionBusinessId, role: 'OWNER' } : null;
}

export class NextResponse {
  static json(data, init) {
    return { status: init?.status ?? 200, data };
  }
}
