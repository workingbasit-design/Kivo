/**
 * Batch 3 (2026-12-21 architect audit) regression tests:
 * - M1: calcTax (dollars) must equal calcTaxCents (integer cents) for
 *   every subtotal, so preview and stored tax can never diverge by 1c.
 * - C3: monthly scheduled invoices catch up missed periods.
 * - S5: the stored share-token hash must never work as a token, and no
 *   URL may be built from the stored hash.
 * Run: node --test --import ./src/lib/__tests__/register-loader.mjs \
 *   src/lib/__tests__/money-architect-batch3.test.mts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calcTax, calcTaxCents, getTaxConfig } from '../tax.ts';
import {
  isMonthlyGenerationDay,
  missingMonthlyPeriods,
} from '../invoice-schedules.ts';
import { hashShareToken, newShareTokenValue } from '../share.ts';

const src = (rel: string) =>
  readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

// ---- M1 ----

test('M1 property: calcTax dollars == calcTaxCents/100 for 1..200000 cents (ON/QC/BC)', () => {
  for (const province of ['ON', 'QC', 'BC']) {
    const config = getTaxConfig('CA', province);
    const rates = config.taxes.map((t) => ({
      taxType: t.name,
      rateBps: Math.round(t.rate * 1000),
    }));
    for (let cents = 1; cents <= 200_000; cents++) {
      const dollars = calcTax(cents / 100, config);
      const integer = calcTaxCents(cents, rates);
      assert.equal(
        Math.round(dollars.taxAmount * 100),
        integer.taxCents,
        `${province} subtotal ${cents}c tax`
      );
      assert.equal(dollars.breakdown.length, integer.breakdown.length);
      let componentSum = 0;
      for (let i = 0; i < dollars.breakdown.length; i++) {
        assert.equal(dollars.breakdown[i].name, integer.breakdown[i].taxType);
        assert.equal(
          Math.round(dollars.breakdown[i].amount * 100),
          integer.breakdown[i].amountCents,
          `${province} subtotal ${cents}c ${dollars.breakdown[i].name}`
        );
        componentSum += integer.breakdown[i].amountCents;
      }
      // Components always add up to the total (no total-only rounding).
      assert.equal(componentSum, integer.taxCents);
    }
  }
});

test('M1 spot checks: exact half-cents round up; QST is on price excl. GST', () => {
  // The audit example: ON $18.50 HST is $2.41, not the float $2.40.
  assert.equal(calcTax(18.5, getTaxConfig('CA', 'ON')).taxAmount, 2.41);
  // QC $150: GST $7.50 + QST 9.975% of $150 (excl. GST) = $14.96.
  const qc = calcTax(150, getTaxConfig('CA', 'QC'));
  assert.deepEqual(
    qc.breakdown.map((b) => [b.name, b.amount]),
    [
      ['GST', 7.5],
      ['QST', 14.96],
    ]
  );
  assert.equal(qc.taxAmount, 22.46);
  assert.equal(qc.totalRate, 14.975);
  // Zero / no taxes stay zero.
  assert.equal(calcTax(0, getTaxConfig('CA', 'ON')).taxAmount, 0);
  assert.equal(calcTax(100, { taxes: [] }).taxAmount, 0);
});

// ---- C3 ----

test('C3: generation day is on/after the run day, not exact-day only', () => {
  assert.equal(isMonthlyGenerationDay(15, 14), false);
  assert.equal(isMonthlyGenerationDay(15, 15), true);
  assert.equal(isMonthlyGenerationDay(15, 16), true); // missed day catches up
  assert.equal(isMonthlyGenerationDay(28, 28), true); // Feb-safe max
  assert.equal(isMonthlyGenerationDay(29, 29), false); // invalid: 1-28 only
  assert.equal(isMonthlyGenerationDay(null, 15), false);
});

test('C3: missingMonthlyPeriods catches up missed months, oldest first', () => {
  const base = { invoiceDayOfMonth: 5, earliestPeriod: null };
  // On the run day: previous month due.
  assert.deepEqual(
    missingMonthlyPeriods({ ...base, todayKey: '2026-10-05', lastInvoicePeriod: '2026-08' }),
    ['2026-09']
  );
  // Cron missed the run day entirely: still due the next day/month.
  assert.deepEqual(
    missingMonthlyPeriods({ ...base, todayKey: '2026-10-20', lastInvoicePeriod: '2026-08' }),
    ['2026-09']
  );
  // Multi-month outage: every missing period, oldest first.
  assert.deepEqual(
    missingMonthlyPeriods({ ...base, todayKey: '2026-10-20', lastInvoicePeriod: '2026-06' }),
    ['2026-07', '2026-08', '2026-09']
  );
  // Before this month's run day, last month is not due yet, but an
  // older missed period still catches up.
  assert.deepEqual(
    missingMonthlyPeriods({
      invoiceDayOfMonth: 15,
      todayKey: '2026-10-10',
      lastInvoicePeriod: '2026-07',
    }),
    ['2026-08']
  );
  // Up to date: nothing.
  assert.deepEqual(
    missingMonthlyPeriods({ ...base, todayKey: '2026-10-20', lastInvoicePeriod: '2026-09' }),
    []
  );
  // Year boundary.
  assert.deepEqual(
    missingMonthlyPeriods({
      invoiceDayOfMonth: 1,
      todayKey: '2027-01-01',
      lastInvoicePeriod: '2026-10',
    }),
    ['2026-11', '2026-12']
  );
  // February with day 28 (the max valid day): Jan bills on Feb 28,
  // and still catches up on Mar 1 if Feb 28 was missed.
  assert.deepEqual(
    missingMonthlyPeriods({
      invoiceDayOfMonth: 28,
      todayKey: '2026-02-28',
      lastInvoicePeriod: '2025-12',
    }),
    ['2026-01']
  );
  assert.deepEqual(
    missingMonthlyPeriods({
      invoiceDayOfMonth: 28,
      todayKey: '2026-03-01',
      lastInvoicePeriod: '2025-12',
    }),
    ['2026-01']
  );
});

test('C3: missingMonthlyPeriods bounds (earliest, cap, invalid day)', () => {
  // No marker: earliestPeriod (series creation) bounds the lookback.
  assert.deepEqual(
    missingMonthlyPeriods({
      invoiceDayOfMonth: 5,
      todayKey: '2026-10-20',
      lastInvoicePeriod: null,
      earliestPeriod: '2026-09',
    }),
    ['2026-09']
  );
  // Catch-up is capped at the 12 most recent periods.
  const capped = missingMonthlyPeriods({
    invoiceDayOfMonth: 5,
    todayKey: '2026-10-20',
    lastInvoicePeriod: '2024-01',
  });
  assert.equal(capped.length, 12);
  assert.equal(capped[0], '2025-10');
  assert.equal(capped[capped.length - 1], '2026-09');
  // Invalid/absent run day never generates.
  for (const day of [null, undefined, 0, 29, 31]) {
    assert.deepEqual(
      missingMonthlyPeriods({
        invoiceDayOfMonth: day,
        todayKey: '2026-10-20',
        lastInvoicePeriod: '2026-06',
      }),
      []
    );
  }
});

// ---- S5 ----

test('S5: stored hash presented as a token does not resolve', () => {
  const raw = newShareTokenValue();
  const storedHash = hashShareToken(raw);
  // resolveShareToken hashes whatever is presented before lookup, so
  // presenting the stored hash looks up hash(hash) - never the row.
  assert.notEqual(hashShareToken(storedHash), storedHash);
  assert.equal(hashShareToken(raw), storedHash);
});

test('S5: pay routes resolve by hash; no URL is built from the stored hash', () => {
  const payInvoice = src('app/api/pay/invoice/route.ts');
  const payDeposit = src('app/api/pay/quote-deposit/route.ts');
  for (const [name, code] of [
    ['pay/invoice', payInvoice],
    ['pay/quote-deposit', payDeposit],
  ] as const) {
    assert.match(code, /resolveShareToken\(token,/, name);
    // The old raw-token lookup shape must be gone.
    assert.doesNotMatch(code, /where:\s*\{\s*token,/, name);
  }
  const checkout = src('app/api/stripe/invoice-checkout/route.ts');
  const engine = src('lib/messaging/engine.ts');
  for (const [name, code] of [
    ['stripe/invoice-checkout', checkout],
    ['messaging/engine', engine],
  ] as const) {
    assert.doesNotMatch(code, /\/i\/\$\{/, `${name} builds a /i/ URL`);
    assert.doesNotMatch(code, /select:\s*\{[^}]*token:\s*true/, `${name} selects token`);
  }
});
