/**
 * Unit tests for the quote-deposit allocation planner:
 * - src/lib/quote-deposit-apply.ts - planDepositAllocations
 * (2026-12-15 deep test F-1: collected deposit never applied to invoice)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { planDepositAllocations } from '../quote-deposit-apply.ts';

const dep = (
  id: string,
  amountCents: bigint,
  appliedAmountCents: bigint | null = null,
  provider = 'INTERAC',
) => ({ id, provider, amountCents, appliedAmountCents });

test('planDepositAllocations: $50 deposit against $169.50 invoice applies in full', () => {
  const out = planDepositAllocations([dep('d1', BigInt(5000))], BigInt(16950));
  assert.deepEqual(out, [
    {
      depositId: 'd1',
      provider: 'INTERAC',
      amountCents: BigInt(5000),
      newAppliedAmountCents: BigInt(5000),
    },
  ]);
});

test('planDepositAllocations: deposit larger than invoice caps at balance, remainder unapplied', () => {
  const out = planDepositAllocations([dep('d1', BigInt(20000))], BigInt(16950));
  assert.equal(out.length, 1);
  assert.equal(out[0].amountCents, BigInt(16950));
  assert.equal(out[0].newAppliedAmountCents, BigInt(16950));
});

test('planDepositAllocations: partially applied deposit only allocates the remainder', () => {
  const out = planDepositAllocations(
    [dep('d1', BigInt(20000), BigInt(16950))],
    BigInt(10000),
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].amountCents, BigInt(3050));
  assert.equal(out[0].newAppliedAmountCents, BigInt(20000));
});

test('planDepositAllocations: fully applied deposit allocates nothing', () => {
  assert.deepEqual(
    planDepositAllocations([dep('d1', BigInt(5000), BigInt(5000))], BigInt(16950)),
    [],
  );
});

test('planDepositAllocations: multiple deposits fill oldest first, stop at balance', () => {
  const out = planDepositAllocations(
    [dep('d1', BigInt(3000)), dep('d2', BigInt(4000), null, 'CASH'), dep('d3', BigInt(9000))],
    BigInt(5000),
  );
  assert.deepEqual(
    out.map((a) => [a.depositId, a.amountCents]),
    [
      ['d1', BigInt(3000)],
      ['d2', BigInt(2000)],
    ],
  );
});

test('planDepositAllocations: zero or negative balance allocates nothing', () => {
  assert.deepEqual(planDepositAllocations([dep('d1', BigInt(5000))], BigInt(0)), []);
  assert.deepEqual(planDepositAllocations([dep('d1', BigInt(5000))], BigInt(-100)), []);
});

import { jobInvoicePrimaryAction } from '../invoice-status.ts';

test('jobInvoicePrimaryAction: no invoices -> create', () => {
  assert.deepEqual(jobInvoicePrimaryAction([]), { kind: 'create' });
});

test('jobInvoicePrimaryAction: only voided invoices -> create again (re-bill)', () => {
  assert.deepEqual(
    jobInvoicePrimaryAction([{ id: 'i1', status: 'VOID' }]),
    { kind: 'create' },
  );
});

test('jobInvoicePrimaryAction: newest live invoice is the view target', () => {
  assert.deepEqual(
    jobInvoicePrimaryAction([
      { id: 'i2', status: 'UNPAID' },
      { id: 'i1', status: 'VOID' },
    ]),
    { kind: 'view', invoiceId: 'i2' },
  );
  assert.deepEqual(
    jobInvoicePrimaryAction([
      { id: 'i2', status: 'VOID' },
      { id: 'i1', status: 'PAID' },
    ]),
    { kind: 'view', invoiceId: 'i1' },
  );
});
