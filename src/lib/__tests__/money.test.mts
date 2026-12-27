/**
 * Unit tests for CAD money formatting incl. fr-CA (src/lib/money.ts).
 * Run: node --test src/lib/__tests__/money.test.mts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney, normalizeCurrency, currencySymbol, currencyLabel, parseDecimal, dollarsToCents } from '../money.ts';

test('CAD en formatting', () => {
  assert.equal(formatMoney(149, 'CAD', 'en'), '$149.00');
  assert.equal(formatMoney(1234.5, 'CAD', 'en'), '$1,234.50');
  assert.equal(formatMoney(null, 'CAD', 'en'), '$0.00');
});

test('CAD fr-CA formatting uses comma decimals and trailing $', () => {
  const s = formatMoney(1234.5, 'CAD', 'fr');
  assert.ok(s.includes(','), `expected comma decimals, got: ${s}`);
  assert.ok(s.trimEnd().endsWith('$'), `expected trailing $, got: ${s}`);
  assert.notEqual(s, formatMoney(1234.5, 'CAD', 'en'));
});

test('currency helpers are always CAD', () => {
  assert.equal(normalizeCurrency('cad'), 'CAD');
  assert.equal(normalizeCurrency('xyz'), 'CAD');
  assert.equal(normalizeCurrency(null), 'CAD');
  assert.equal(currencySymbol('CAD'), '$');
  assert.equal(currencyLabel('CAD'), 'Canadian Dollar (CAD)');
});

test('parseDecimal accepts fr-CA comma decimals, rejects junk', () => {
  assert.equal(parseDecimal('12,50'), 12.5);
  assert.equal(parseDecimal('1,5'), 1.5);
  assert.equal(parseDecimal('1 234,56'), 1234.56);
  assert.equal(parseDecimal('12.50'), 12.5);
  assert.equal(parseDecimal(' 7 '), 7);
  assert.equal(parseDecimal('0'), 0);
  assert.ok(Number.isNaN(parseDecimal('')));
  assert.ok(Number.isNaN(parseDecimal('abc')));
  assert.ok(Number.isNaN(parseDecimal('1,2,3')));
  assert.ok(Number.isNaN(parseDecimal(null)));
});

test('M6 dollarsToCents: Infinity, NaN and overflow return null, never throw', () => {
  // 2026-12-27 architect: Infinity slipped past the NaN-only guard and
  // BigInt(Infinity) 500ed credit/deposit/discount writes. A finite
  // 1e308 overflows when scaled to cents and must also return null.
  assert.equal(dollarsToCents(Infinity), null);
  assert.equal(dollarsToCents(-Infinity), null);
  assert.equal(dollarsToCents(NaN), null);
  assert.equal(dollarsToCents(1e308), null);
  assert.equal(dollarsToCents(null), null);
  assert.equal(dollarsToCents(undefined), null);
  assert.equal(dollarsToCents(12.5), 1250n);
  assert.equal(dollarsToCents(0), 0n);
  assert.equal(dollarsToCents(-3.456), -346n);
});
