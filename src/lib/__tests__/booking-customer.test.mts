/**
 * Regression (2026-12-13 deep test, end-user leg B): a public booking
 * submission whose phone matched an existing customer renamed that
 * customer to whatever the unauthenticated visitor typed. The update
 * for an existing record may only fill blanks, never overwrite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bookingCustomerUpdate } from '../booking-customer.ts';

test('existing name/address are never overwritten by a public booking', () => {
  const update = bookingCustomerUpdate(
    { address: '1 Owner St, Toronto', phoneNorm: '4165550100' },
    { address: '999 Visitor Ave', phoneNorm: '4165550100' },
  );
  assert.deepEqual(update, {});
  assert.equal('name' in update, false);
});

test('blank address and missing phoneNorm are filled in', () => {
  const update = bookingCustomerUpdate(
    { address: null, phoneNorm: null },
    { address: '999 Visitor Ave', phoneNorm: '4165550100' },
  );
  assert.deepEqual(update, {
    address: '999 Visitor Ave',
    phoneNorm: '4165550100',
  });
});

test('empty submitted address fills nothing', () => {
  const update = bookingCustomerUpdate(
    { address: null, phoneNorm: '4165550100' },
    { address: '', phoneNorm: '4165550100' },
  );
  assert.deepEqual(update, {});
});
