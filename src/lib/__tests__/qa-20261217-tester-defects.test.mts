/**
 * 2026-12-17 tester defects D1 + D4 (pure guards; D2 in billing.test,
 * D3 in quote-totals.test). Server actions call these exact helpers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteDepositBlock,
  quoteDepositBlockError,
} from '../quote-deposit.ts';
import { invoiceVoidCollectedBlock } from '../voiding.ts';

const now = new Date('2026-12-17T15:00:00Z');
const past = new Date('2026-12-01T23:59:59Z');
const future = new Date('2026-12-31T23:59:59Z');

test('D1: declined quote takes no deposit', () => {
  assert.equal(quoteDepositBlock({ status: 'DECLINED', expiresAt: null }, now), 'DECLINED');
  assert.equal(quoteDepositBlock({ status: 'DECLINED', expiresAt: future }, now), 'DECLINED');
  assert.match(quoteDepositBlockError('DECLINED'), /declined/);
});

test('D1: expired draft/sent quote takes no deposit until re-dated', () => {
  assert.equal(quoteDepositBlock({ status: 'DRAFT', expiresAt: past }, now), 'EXPIRED');
  assert.equal(quoteDepositBlock({ status: 'SENT', expiresAt: past }, now), 'EXPIRED');
  assert.match(quoteDepositBlockError('EXPIRED'), /expired/);
});

test('D1: draft/sent/approved in validity stay collectible', () => {
  assert.equal(quoteDepositBlock({ status: 'DRAFT', expiresAt: future }, now), null);
  assert.equal(quoteDepositBlock({ status: 'SENT', expiresAt: null }, now), null);
  assert.equal(quoteDepositBlock({ status: 'APPROVED', expiresAt: future }, now), null);
  // Approved past expiry: client already agreed, deposit still collectible.
  assert.equal(quoteDepositBlock({ status: 'APPROVED', expiresAt: past }, now), null);
});

test('D4: any collected money blocks invoice void', () => {
  assert.match(invoiceVoidCollectedBlock(BigInt(11300)) ?? '', /Void each recorded payment first/);
  assert.match(invoiceVoidCollectedBlock(BigInt(1300)) ?? '', /cannot be voided yet/);
  assert.match(invoiceVoidCollectedBlock(BigInt(1)) ?? '', /payments collected/);
});

test('D4: zero collected (unpaid, or payments voided first) allows void', () => {
  assert.equal(invoiceVoidCollectedBlock(BigInt(0)), null);
});
