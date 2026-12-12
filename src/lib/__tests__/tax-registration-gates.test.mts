/**
 * Regression tests for the 2026-12-12 ARCHITECT tax defects:
 * 1. copilot quotes taxed unregistered businesses, stored no selection
 * 2. QC quote edit while GST OFF rewrote GST+QST to Ontario HST
 * 3. quote/invoice form preview showed province tax while GST OFF
 * 6. API v1 invoice create trusted caller taxRate with no gate
 * QST is 9.975% on the price excluding GST (since 2013-01-01):
 * $150 QC = $172.46, $150 ON = $169.50. Never "fix" that.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { calcTax, gateCallerTax, getTaxConfig } from '../tax.ts';
import {
  derivedQuoteTax,
  resolveQuoteTaxSelection,
  taxSelectionForProvincePick,
} from '../tax-select.ts';
import { computeQuoteTotals } from '../quote-totals.ts';

const ON = getTaxConfig('CA', 'ON');
const QC = getTaxConfig('CA', 'QC');
const item150 = [{ qty: 1, unitPrice: 150 }];
const noDiscount = { type: null, value: null } as const;

test('defect 1: copilot derived tax is flat + null selection when unregistered (ON $150)', () => {
  const { taxes, selection } = derivedQuoteTax(false, ON);
  assert.deepEqual(taxes, []);
  assert.equal(selection, null);
  assert.equal(computeQuoteTotals(item150, noDiscount, taxes).total, 150);
});

test('defect 1: copilot derived tax persists GST+QST selection when registered (QC $150 = $172.46)', () => {
  const { taxes, selection } = derivedQuoteTax(true, QC);
  assert.deepEqual(selection, { taxType: 'GST+QST', taxRate: 14.975 });
  assert.deepEqual(taxes, [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ]);
  const totals = computeQuoteTotals(item150, noDiscount, taxes);
  assert.equal(totals.taxAmount, 22.46);
  assert.equal(totals.total, 172.46);
});

test('defect 1: registered ON copilot quote persists HST 13 ($150 = $169.50)', () => {
  const { taxes, selection } = derivedQuoteTax(true, ON);
  assert.deepEqual(selection, { taxType: 'HST', taxRate: 13 });
  assert.equal(computeQuoteTotals(item150, noDiscount, taxes).total, 169.5);
});

test('defect 2: deregistered edit with nothing posted keeps stored QC GST+QST, not region HST', () => {
  const stored = { taxType: 'GST+QST', taxRate: 14.975 };
  const { taxes, selection } = resolveQuoteTaxSelection({
    registered: false,
    posted: null,
    stored,
    taxConfig: ON, // business region is Ontario
  });
  assert.deepEqual(selection, stored);
  assert.deepEqual(taxes, [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ]);
  assert.equal(computeQuoteTotals(item150, noDiscount, taxes).total, 172.46);
});

test('defect 2: deregistered edit ignores a posted selection that differs from stored', () => {
  const stored = { taxType: 'GST+QST', taxRate: 14.975 };
  const { selection } = resolveQuoteTaxSelection({
    registered: false,
    posted: { taxType: 'HST', taxRate: 13 },
    stored,
    taxConfig: ON,
  });
  assert.deepEqual(selection, stored);
});

test('defect 2: unregistered without stored tax stays flat; stored 0% stays flat', () => {
  for (const stored of [null, { taxType: 'GST', taxRate: 0 }]) {
    const { taxes, selection } = resolveQuoteTaxSelection({
      registered: false,
      posted: { taxType: 'HST', taxRate: 13 },
      stored,
      taxConfig: ON,
    });
    assert.deepEqual(taxes, []);
    assert.equal(selection, null);
  }
});

test('defect 2: registered edit prefers posted, then stored, then region default', () => {
  const stored = { taxType: 'GST+QST', taxRate: 14.975 };
  assert.deepEqual(
    resolveQuoteTaxSelection({
      registered: true,
      posted: { taxType: 'HST', taxRate: 13 },
      stored,
      taxConfig: ON,
    }).selection,
    { taxType: 'HST', taxRate: 13 }
  );
  assert.deepEqual(
    resolveQuoteTaxSelection({
      registered: true,
      posted: null,
      stored,
      taxConfig: ON,
    }).selection,
    stored
  );
  assert.deepEqual(
    resolveQuoteTaxSelection({
      registered: true,
      posted: null,
      stored: null,
      taxConfig: QC,
    }).selection,
    { taxType: 'GST+QST', taxRate: 14.975 }
  );
});

test('defect 3: customer/property pick keeps NO_TAX while unregistered, any province', () => {
  for (const province of ['ON', 'QC', 'BC', null, undefined, 'ZZ']) {
    const sel = taxSelectionForProvincePick(false, province);
    assert.equal(sel?.id, 'NONE');
    assert.equal(sel?.taxRate, 0);
    assert.equal(
      calcTax(150, { taxes: [{ name: sel!.taxType, rate: sel!.taxRate }] })
        .taxAmount,
      0
    );
  }
});

test('defect 3: registered pick still defaults to the customer province', () => {
  assert.equal(taxSelectionForProvincePick(true, 'QC')?.taxRate, 14.975);
  assert.equal(taxSelectionForProvincePick(true, 'on')?.taxRate, 13);
  assert.equal(taxSelectionForProvincePick(true, null), null);
  assert.equal(taxSelectionForProvincePick(true, 'ZZ'), null);
});

test('defect 6: API caller tax is forced to GST 0 when unregistered', () => {
  assert.deepEqual(gateCallerTax(false, 'HST', 13), {
    taxType: 'GST',
    taxRate: 0,
  });
  assert.deepEqual(gateCallerTax(false, 'GST+QST', 14.975), {
    taxType: 'GST',
    taxRate: 0,
  });
  assert.deepEqual(gateCallerTax(true, 'HST', 13), {
    taxType: 'HST',
    taxRate: 13,
  });
});
