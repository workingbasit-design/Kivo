/**
 * In-memory stand-in for the modules src/app/actions/invoices.ts touches,
 * for the 2026-11-29 voided-invoice payment tests (D1/D2).
 *
 * The store holds four invoices covering the defect states:
 * - inv_void: voided, no payments (the D1 repro invoice).
 * - inv_void_drifted: voidedAt set but stored status drifted to
 *   PARTIALLY PAID by a payment recorded before the guard (the D1+D2
 *   state the QA run left behind: $10 COMPLETED + $10 VOID payments).
 * - inv_live: live SENT invoice, no payments (happy path).
 * - inv_live_partial: live PARTIALLY PAID invoice with one COMPLETED
 *   $10 payment (voidPayment recompute sanity).
 *
 * Payment updates mutate the shared store objects in place, so a
 * voidPayment re-read of the invoice sees the voided payment - exactly
 * like the real transaction.
 */
export const calls = {
  paymentCreate: [],
  paymentUpdate: [],
  invoiceUpdate: [],
  invoiceUpdateMany: [],
  audit: [],
};

function baseInvoices() {
  const voidedAt = new Date('2026-11-29T00:00:00Z');
  const payVoided10 = {
    id: 'pay_voided_10',
    invoiceId: 'inv_void_drifted',
    businessId: 'biz_1',
    amountCents: BigInt(1000),
    status: 'VOID',
    voidedAt,
    voidReason: 'Recorded in error',
    provider: 'CASH',
  };
  const payDrifted10 = {
    id: 'pay_drifted_10',
    invoiceId: 'inv_void_drifted',
    businessId: 'biz_1',
    amountCents: BigInt(1000),
    status: 'COMPLETED',
    voidedAt: null,
    voidReason: null,
    provider: 'CASH',
  };
  const payLive10 = {
    id: 'pay_live_10',
    invoiceId: 'inv_live_partial',
    businessId: 'biz_1',
    amountCents: BigInt(1000),
    status: 'COMPLETED',
    voidedAt: null,
    voidReason: null,
    provider: 'CASH',
  };
  return {
    inv_void: {
      id: 'inv_void',
      businessId: 'biz_1',
      number: 'INV-0003',
      status: 'VOID',
      voidedAt,
      voidReason: 'Duplicate invoice, do not pay',
      totalCents: BigInt(6780),
      paidAt: null,
      payments: [],
    },
    inv_void_drifted: {
      id: 'inv_void_drifted',
      businessId: 'biz_1',
      number: 'INV-0004',
      status: 'PARTIALLY PAID',
      voidedAt,
      voidReason: 'Duplicate invoice, do not pay',
      totalCents: BigInt(6780),
      paidAt: null,
      payments: [payVoided10, payDrifted10],
    },
    inv_live: {
      id: 'inv_live',
      businessId: 'biz_1',
      number: 'INV-0001',
      status: 'SENT',
      voidedAt: null,
      voidReason: null,
      totalCents: BigInt(6780),
      paidAt: null,
      payments: [],
    },
    inv_live_partial: {
      id: 'inv_live_partial',
      businessId: 'biz_1',
      number: 'INV-0002',
      status: 'PARTIALLY PAID',
      voidedAt: null,
      voidReason: null,
      totalCents: BigInt(6780),
      paidAt: null,
      payments: [payLive10],
    },
  };
}

export const store = { invoices: baseInvoices() };

export function resetVoidedPayStub() {
  store.invoices = baseInvoices();
  calls.paymentCreate.length = 0;
  calls.paymentUpdate.length = 0;
  calls.invoiceUpdate.length = 0;
  calls.invoiceUpdateMany.length = 0;
  calls.audit.length = 0;
}

function findInvoice(where) {
  const inv = Object.values(store.invoices).find(
    (i) => i.id === where?.id && i.businessId === where?.businessId,
  );
  if (!inv) return null;
  // Fresh copies each read, but the payments array reflects the live
  // store objects so a re-read after a payment update sees the new status.
  return {
    ...inv,
    payments: inv.payments.map((p) => ({ ...p })),
    business: { currency: 'CAD' },
    customer: { name: 'QATEST Cust A' },
  };
}

function findPayment(where) {
  for (const inv of Object.values(store.invoices)) {
    const p = inv.payments.find(
      (x) => x.id === where?.id && x.businessId === where?.businessId,
    );
    if (p) return p;
  }
  return null;
}

let paymentSeq = 0;

function makeDb() {
  return {
    invoice: {
      updateMany: async ({ where, data }) => {
        calls.invoiceUpdateMany.push({ where, data });
        const inv = Object.values(store.invoices).find(
          (i) => i.id === where?.id && i.businessId === where?.businessId,
        );
        if (!inv) return { count: 0 };
        Object.assign(inv, data);
        return { count: 1 };
      },
      findFirst: async ({ where }) => findInvoice(where),
      update: async ({ where, data }) => {
        calls.invoiceUpdate.push({ where, data });
        const inv = Object.values(store.invoices).find(
          (i) => i.id === where?.id && i.businessId === where?.businessId,
        );
        if (!inv) throw new Error('invoice not found in stub');
        Object.assign(inv, data);
        return findInvoice(where);
      },
    },
    payment: {
      findFirst: async ({ where }) => {
        const p = findPayment(where);
        return p ? { ...p } : null;
      },
      create: async ({ data }) => {
        paymentSeq += 1;
        const payment = { id: `pay_new_${paymentSeq}`, voidedAt: null, voidReason: null, ...data };
        calls.paymentCreate.push({ ...payment });
        const inv = Object.values(store.invoices).find((i) => i.id === data.invoiceId);
        if (inv) inv.payments.push(payment);
        return { ...payment };
      },
      update: async ({ where, data }) => {
        calls.paymentUpdate.push({ where, data });
        const p = findPayment(where);
        if (!p) throw new Error('payment not found in stub');
        Object.assign(p, data);
        return { ...p };
      },
    },
  };
}

const db = makeDb();

export const prisma = {
  ...db,
  $transaction: async (fn) => fn(makeDb()),
};

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1' } };
}

export async function requireMembership() {
  return { userId: 'user_1', businessId: 'biz_1', role: 'OWNER', membershipId: 'mem_1' };
}

export async function rateLimitDurable() {
  return { ok: true, remaining: 120, retryAfterMs: 0 };
}
export const ACTION_LIMIT = { limit: 120, windowMs: 60 * 1000 };

export async function auditUserAction() {
  calls.audit.push({});
}

export function revalidatePath() {}
export function redirect() {}
export function headers() {
  return { get: () => null };
}
