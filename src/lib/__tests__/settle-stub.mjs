/**
 * In-memory stand-in for the modules src/app/actions/invoices.ts touches,
 * for the settle-job-paid tests. Exposes a fake transaction client whose
 * calls are recorded for assertions.
 */
export const calls = {
  invoiceCreate: [],
  lineItemCreate: [],
  paymentCreate: [],
  invoiceUpdate: [],
};

export function resetSettleStub() {
  calls.invoiceCreate.length = 0;
  calls.lineItemCreate.length = 0;
  calls.paymentCreate.length = 0;
  calls.invoiceUpdate.length = 0;
  if (calls.jobUpdateMany) calls.jobUpdateMany.length = 0;
}

// Scenario data, swapped per test.
let scenario = 'no-invoice';
export function setScenario(s) {
  scenario = s;
}

const JOB = { id: 'job_1', priceCents: BigInt(29900), title: 'Test job', customerId: 'cus_1' };

export function makeTx() {
  return {
    // nextDocumentNumber() (M4) uses raw SQL inside the transaction
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ nextNumber: 1, prefix: 'INV-', padding: 4 }],
    job: {
      findFirst: async ({ where }) => {
        if (where?.id === 'job_1' && where?.businessId === 'biz_1') return { ...JOB };
        return null;
      },
      update: async (args) => {
        calls.jobUpdate = calls.jobUpdate || [];
        calls.jobUpdate.push(args);
        return { id: args.where.id };
      },
      // 2026-11-06 deep test: settleJobPaidTx marks the job invoiced via
      // updateMany so businessId can ride in the where (tenant scope by
      // convention inside $transaction, where the guard does not fire).
      updateMany: async (args) => {
        calls.jobUpdateMany = calls.jobUpdateMany || [];
        calls.jobUpdateMany.push(args);
        return { count: 1 };
      },
    },
    invoice: {
      findFirst: async () => null, // no number clash in tests
      findMany: async ({ where }) => {
        if (where?.jobId !== 'job_1' || where?.businessId !== 'biz_1') return [];
        if (scenario === 'no-invoice') return [];
        if (scenario === 'open-invoice')
          return [{ id: 'inv_1', totalCents: BigInt(29900), payments: [{ amountCents: BigInt(10000), status: 'COMPLETED' }] }];
        if (scenario === 'paid-invoice')
          return [{ id: 'inv_1', totalCents: BigInt(29900), payments: [{ amountCents: BigInt(29900), status: 'COMPLETED' }] }];
        if (scenario === 'voided-payment')
          // 2026-10-21: a voided payment is not money - settle must record
          // the genuine outstanding (the full total here), not $0.
          return [{ id: 'inv_1', totalCents: BigInt(29900), payments: [{ amountCents: BigInt(29900), status: 'VOID' }] }];
        return [];
      },
      create: async ({ data }) => {
        calls.invoiceCreate.push(data);
        return { id: 'inv_new', ...data };
      },
      update: async (args) => {
        calls.invoiceUpdate.push(args);
        return { id: args.where.id };
      },
    },
    invoiceLineItem: {
      create: async ({ data }) => {
        calls.lineItemCreate.push(data);
        return { id: 'li_1', ...data };
      },
    },
    payment: {
      create: async ({ data }) => {
        calls.paymentCreate.push(data);
        return { id: 'pay_1', ...data };
      },
    },
  };
}

export const prisma = {
  $transaction: async (fn) => fn(makeTx()),
};

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { businessId: 'biz_1', user: { id: 'user_1' } };
}

export function revalidatePath() {}
export function redirect() {}
export function headers() {
  return { get: () => null };
}
