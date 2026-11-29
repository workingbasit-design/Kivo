/**
 * Regression tests for the 2026-11-29 tester deep-test findings D1/D2:
 *
 * D1 - Recording a payment on a VOIDED invoice flipped its stored status
 *   VOID -> PARTIALLY PAID/PAID while the void flag persisted, so the badge
 *   showed a live status on a voided invoice (and the money counted in
 *   "Collected"). Repro: void INV-0003 ($67.80), record $10 -> badge
 *   Partially paid, $57.80 due; void INV-0004 ($45.20), record full
 *   $45.20 -> badge Paid + dashboard "Collected this week" $45.20.
 * D2 - Voiding that payment left the drifted badge in place: INV-0003
 *   stayed Partially paid with $67.80 due and its $10 payment Void;
 *   INV-0004 stayed Paid with $45.20 due and its payment Void.
 *
 * The fix, in three layers:
 * 1. recordPayment rejects payments against a voided invoice (server).
 * 2. The Record payment form does not render on a voided invoice (UI).
 * 3. voidPayment repairs a drifted status back to VOID when the invoice
 *   is voided; the Stripe webhook and settleJobPaid never resurrect one.
 *
 * Layers 1 and 3 are pinned here against the REAL server actions with a
 * stubbed Prisma (same pattern as invoice-job-link tests). The pure
 * predicate in src/lib/invoice-status.ts is pinned directly.
 *
 * Run: npm test -- src/lib/__tests__/qa-20261129-voided-pay.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./register-loader.mjs', import.meta.url);
register('./qa-20261129-voided-pay-stub-loader.mjs', import.meta.url);

const { isVoidedInvoice, statusAfterPaymentChange } = await import(
  '../invoice-status.ts'
);
const { recordPayment, voidPayment } = await import('@/app/actions/invoices.ts');
const stub = await import('./qa-20261129-voided-pay-stub.mjs');

function paymentForm(invoiceId, amount, provider = 'CASH') {
  const fd = new FormData();
  fd.set('invoiceId', invoiceId);
  fd.set('amount', String(amount));
  fd.set('provider', provider);
  fd.set('transactionId', '');
  return fd;
}

function voidForm(id, reason) {
  const fd = new FormData();
  fd.set('id', id);
  fd.set('reason', reason);
  return fd;
}

// --- 1. The pure predicate: status VOID *or* voidedAt set means voided ---
test('isVoidedInvoice: status VOID is voided even with voidedAt null', () => {
  assert.equal(isVoidedInvoice({ status: 'VOID', voidedAt: null }), true);
});

test('isVoidedInvoice: voidedAt set is voided even when status drifted live', () => {
  assert.equal(
    isVoidedInvoice({ status: 'PARTIALLY PAID', voidedAt: new Date() }),
    true,
  );
});

test('isVoidedInvoice: live status with no voidedAt is not voided', () => {
  assert.equal(isVoidedInvoice({ status: 'SENT', voidedAt: null }), false);
  assert.equal(isVoidedInvoice({ status: 'PAID', voidedAt: null }), false);
});

test('statusAfterPaymentChange: voided invoice stays VOID even fully paid on paper', () => {
  // The D1 regression in one line: money alone would derive PAID.
  const status = statusAfterPaymentChange(
    { status: 'VOID', voidedAt: new Date(), totalCents: BigInt(6780) },
    [{ amountCents: BigInt(6780), status: 'COMPLETED' }],
  );
  assert.equal(status, 'VOID');
});

test('statusAfterPaymentChange: drifted voided invoice repairs to VOID', () => {
  const status = statusAfterPaymentChange(
    { status: 'PARTIALLY PAID', voidedAt: new Date(), totalCents: BigInt(6780) },
    [{ amountCents: BigInt(1000), status: 'COMPLETED' }],
  );
  assert.equal(status, 'VOID');
});

test('statusAfterPaymentChange: live invoice still derives from money', () => {
  assert.equal(
    statusAfterPaymentChange(
      { status: 'SENT', voidedAt: null, totalCents: BigInt(6780) },
      [{ amountCents: BigInt(6780), status: 'COMPLETED' }],
    ),
    'PAID',
  );
  assert.equal(
    statusAfterPaymentChange(
      { status: 'SENT', voidedAt: null, totalCents: BigInt(6780) },
      [{ amountCents: BigInt(6780), status: 'VOID' }],
    ),
    'UNPAID',
  );
});

// --- 2. recordPayment rejects voided invoices (D1, server-side) ---
test('recordPayment on a voided invoice is rejected and records nothing', async () => {
  stub.resetVoidedPayStub();
  const res = await recordPayment({}, paymentForm('inv_void', 10));
  assert.match(res.error ?? '', /voided/i, JSON.stringify(res));
  assert.equal(stub.calls.paymentCreate.length, 0, 'no payment may be created');
  assert.equal(
    stub.calls.invoiceUpdate.filter((c) => c.where.id === 'inv_void').length,
    0,
    'voided invoice status must not be touched',
  );
});

test('recordPayment on a drifted voided invoice is rejected (D1+D2 state)', async () => {
  stub.resetVoidedPayStub();
  const res = await recordPayment({}, paymentForm('inv_void_drifted', 10));
  assert.match(res.error ?? '', /voided/i, JSON.stringify(res));
  assert.equal(stub.calls.paymentCreate.length, 0);
  assert.equal(stub.store.invoices.inv_void_drifted.status, 'PARTIALLY PAID');
});

test('recordPayment on a live invoice still works (happy path)', async () => {
  stub.resetVoidedPayStub();
  const res = await recordPayment({}, paymentForm('inv_live', 10));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(stub.calls.paymentCreate.length, 1);
  assert.equal(stub.calls.paymentCreate[0].amountCents, BigInt(1000));
  const update = stub.calls.invoiceUpdate.find((c) => c.where.id === 'inv_live');
  assert.ok(update, 'invoice status must be updated');
  assert.equal(update.data.status, 'PARTIALLY PAID');
});

// --- 3. voidPayment repairs a drifted voided invoice (D2) ---
test('voidPayment on a drifted voided invoice restores VOID status', async () => {
  stub.resetVoidedPayStub();
  const res = await voidPayment({}, voidForm('pay_drifted_10', 'Recorded in error, reversing'));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(stub.store.invoices.inv_void_drifted.status, 'VOID');
  const update = stub.calls.invoiceUpdate.find(
    (c) => c.where.id === 'inv_void_drifted',
  );
  assert.ok(update, 'invoice status must be repaired');
  assert.equal(update.data.status, 'VOID');
});

test('voidPayment on a live invoice recomputes from money (no regression)', async () => {
  stub.resetVoidedPayStub();
  const res = await voidPayment({}, voidForm('pay_live_10', 'Customer overpaid, reversing'));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(stub.store.invoices.inv_live_partial.status, 'UNPAID');
});

test('voidPayment with a short reason is rejected and writes nothing', async () => {
  stub.resetVoidedPayStub();
  const res = await voidPayment({}, voidForm('pay_live_10', 'too short'));
  assert.ok(res.error, JSON.stringify(res));
  assert.equal(stub.calls.paymentUpdate.length, 0);
  assert.equal(stub.calls.invoiceUpdate.length, 0);
});

test('voidPayment on an already-voided payment is rejected', async () => {
  stub.resetVoidedPayStub();
  const res = await voidPayment({}, voidForm('pay_voided_10', 'Voiding again for test'));
  assert.match(res.error ?? '', /already voided/i, JSON.stringify(res));
  assert.equal(stub.calls.paymentUpdate.length, 0);
});
