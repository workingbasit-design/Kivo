/**
 * Regression (2026-12-14 deep test, tester legs A + C):
 * 1. Invoice discount controls rendered but were never applied —
 *    $200 + 10% discount totalled $226.00 instead of $203.40.
 * 2. InvoiceTaxLine snapshots were never written on any creation path,
 *    so sales-tax reports/exports always read $0.00.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiscountForm } from '../discount.ts';
import { computeQuoteTotals } from '../quote-totals.ts';
import { calcTax } from '../tax.ts';
import { buildInvoiceTaxLines } from '../invoice-tax-lines.ts';

const form = (fields: Record<string, string>) => ({
  get: (name: string) => fields[name] ?? null,
});

test('parseDiscountForm: percent, amount, empty, invalid', () => {
  assert.deepEqual(
    parseDiscountForm(form({ discountType: 'PERCENT', discountValue: '10' })),
    { type: 'PERCENT', value: 10 }
  );
  assert.deepEqual(
    parseDiscountForm(form({ discountType: 'AMOUNT', discountValue: '25.5' })),
    { type: 'AMOUNT', value: 25.5 }
  );
  assert.deepEqual(parseDiscountForm(form({})), { type: null, value: null });
  assert.deepEqual(
    parseDiscountForm(form({ discountType: 'PERCENT', discountValue: '0' })),
    { type: null, value: null }
  );
  assert.ok(
    parseDiscountForm(form({ discountType: 'PERCENT', discountValue: '101' }))
      .error
  );
  assert.ok(
    parseDiscountForm(form({ discountType: 'BOGUS', discountValue: '5' })).error
  );
  assert.ok(
    parseDiscountForm(form({ discountType: 'AMOUNT', discountValue: '-1' }))
      .error
  );
});

test('invoice math: $200 with 10% discount, HST 13% on discounted amount', () => {
  const totals = computeQuoteTotals(
    [{ qty: 1, unitPrice: 200 }],
    { type: 'PERCENT', value: 10 },
    [{ name: 'HST', rate: 13 }]
  );
  assert.equal(totals.subtotal, 200);
  assert.equal(totals.discountAmount, 20);
  assert.equal(totals.taxable, 180);
  assert.equal(totals.taxAmount, 23.4);
  assert.equal(totals.total, 203.4);
});

test('invoice math: QC GST+QST on discounted amount (QST excl. GST)', () => {
  const totals = computeQuoteTotals(
    [{ qty: 1, unitPrice: 150 }],
    { type: 'AMOUNT', value: 50 },
    [
      { name: 'GST', rate: 5 },
      { name: 'QST', rate: 9.975 },
    ]
  );
  assert.equal(totals.taxable, 100);
  assert.equal(totals.taxAmount, 14.98); // 5.00 + 9.98 (9.975 rounds per line)
  assert.equal(totals.total, 114.98);
});

test('tax snapshot rows: HST line carries type, rateBps, base, amount', () => {
  const { breakdown } = calcTax(100, { taxes: [{ name: 'HST', rate: 13 }] });
  const rows = buildInvoiceTaxLines('inv1', breakdown, 100);
  assert.deepEqual(rows, [
    {
      invoiceId: 'inv1',
      taxType: 'HST',
      rateBps: 13000,
      baseCents: BigInt(10000),
      amountCents: BigInt(1300),
    },
  ]);
});

test('tax snapshot rows: QC splits GST 5000 / QST 9975 bps', () => {
  const { breakdown } = calcTax(150, {
    taxes: [
      { name: 'GST', rate: 5 },
      { name: 'QST', rate: 9.975 },
    ],
  });
  const rows = buildInvoiceTaxLines('inv2', breakdown, 150);
  assert.deepEqual(
    rows.map((r) => [r.taxType, r.rateBps, r.amountCents]),
    [
      ['GST', 5000, BigInt(750)],
      ['QST', 9975, BigInt(1496)],
    ]
  );
});

test('tax snapshot rows: zero-rate (unregistered) writes nothing', () => {
  const { breakdown } = calcTax(100, { taxes: [{ name: 'GST', rate: 0 }] });
  assert.deepEqual(buildInvoiceTaxLines('inv3', breakdown, 100), []);
});
