/**
 * Regression test (2026-12-08 deep test, Bug 1): the customer detail
 * page's custom-field VALUE must persist.
 *
 * The editor's value input accepted text but nothing ever reached the
 * database unless the user found the icon-only checkmark: no autosave
 * on blur / Enter existed, and the server action it calls (setFieldValue)
 * is the only write path. These tests lock that server path — upsert,
 * clear-on-empty, unknown-field rejection, and cross-tenant rejection —
 * so a future break is caught here; the blur/Enter autosave itself is
 * verified live (the editor is a client component, no DOM under
 * node --test).
 *
 * Same in-memory stub as the job test (job-custom-fields-stub.mjs),
 * registered below — only this file's subprocess is affected, no
 * database is ever contacted.
 *
 * Run: node --test --import ./src/lib/__tests__/register-loader.mjs
 *   src/lib/__tests__/customer-custom-fields-save.test.mts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./job-custom-fields-stub-loader.mjs', import.meta.url);

const { setFieldValue, listFieldDefs } = await import('../../app/actions/custom-fields.ts');
const { db } = await import('./job-custom-fields-stub.mjs');

test('setFieldValue persists a customer custom-field value', async () => {
  db.reset();
  const res = await setFieldValue('cust-1', 'field-c1', 'GATE-4821');
  assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);
  assert.equal(db.customerUpserts.length, 1, 'one customer-field write expected');
  assert.deepEqual(db.customerUpserts[0], {
    fieldId: 'field-c1',
    customerId: 'cust-1',
    value: 'GATE-4821',
  });
  // Reopen: the value reads back on the detail page.
  const reopened = await listFieldDefs('cust-1');
  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.values, [{ fieldId: 'field-c1', value: 'GATE-4821' }]);
  assert.deepEqual(reopened.defs, [{ id: 'field-c1', name: 'gate code' }]);
});

test('setFieldValue with an empty value clears the field', async () => {
  db.reset();
  db.customerFieldValues.push({ fieldId: 'field-c1', customerId: 'cust-1', value: 'OLD' });
  const res = await setFieldValue('cust-1', 'field-c1', '   ');
  assert.equal(res.ok, true);
  assert.equal(db.customerUpserts.length, 0, 'empty must not upsert');
  assert.equal(db.customerDeletes.length, 1, 'empty must delete the stored value');
  assert.deepEqual(db.customerFieldValues, [], 'the stored value must be gone');
  const reopened = await listFieldDefs('cust-1');
  assert.deepEqual(reopened.values, []);
});

test('setFieldValue rejects an unknown field without writing', async () => {
  db.reset();
  const res = await setFieldValue('cust-1', 'no_such_field', 'X');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'notFound');
  assert.equal(db.customerUpserts.length, 0);
  assert.equal(db.customerDeletes.length, 0);
});

test('setFieldValue rejects a customer from another business', async () => {
  db.reset();
  // The stub's only customer belongs to biz-1; any other id is notFound.
  const res = await setFieldValue('cust-other-business', 'field-c1', 'X');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'notFound');
  assert.equal(db.customerUpserts.length, 0);
});

test('overwriting a value updates it in place, never duplicates', async () => {
  db.reset();
  await setFieldValue('cust-1', 'field-c1', 'FIRST');
  await setFieldValue('cust-1', 'field-c1', 'SECOND');
  assert.equal(db.customerUpserts.length, 2, 'two saves, one row');
  assert.deepEqual(db.customerFieldValues, [
    { fieldId: 'field-c1', customerId: 'cust-1', value: 'SECOND' },
  ]);
  const reopened = await listFieldDefs('cust-1');
  assert.deepEqual(reopened.values, [{ fieldId: 'field-c1', value: 'SECOND' }]);
});
