/**
 * Architect audit Batch 2 (2026-12-21, legA F1-F7 + F10): React resets
 * the form element when a function action returns. Controlled
 * checkbox/select/radio DOM reverts to unchecked/first-option while
 * state keeps the typed value, a re-render does not re-apply it, and a
 * resubmit sends the reset DOM value (silent wrong value). Uncontrolled
 * fields wipe/revert outright.
 *
 * Fix pattern A: epoch-key remount of the controlled checkbox/select,
 * with the epoch bumped in the action wrapper on EVERY return (success
 * and error). Pattern B: controlled fields. Pattern C: refresh the
 * state snapshot after save (messaging).
 *
 * These are source-pattern guards: each named control's own JSX block
 * must carry a key containing the form's epoch variable plus a
 * controlled value/checked + onChange (no defaultValue/defaultChecked),
 * and the wrapper must bump that epoch after awaiting the action.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/lib/__tests__ -> src/
const SRC = join(__dirname, '..', '..');

function read(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

/**
 * Extract the JSX element block containing `needle` (a name attribute):
 * from the nearest preceding component/input tag open to its `/>`.
 */
function jsxBlock(src: string, needle: string): string {
  const i = src.indexOf(needle);
  assert.ok(i !== -1, `needle not found: ${needle}`);
  const starts = ['<Select', '<Input', '<Textarea', '<input']
    .map((tag) => src.lastIndexOf(tag, i))
    .filter((n) => n !== -1);
  assert.ok(starts.length > 0, `no JSX tag before: ${needle}`);
  const start = Math.max(...starts);
  const end = src.indexOf('/>', i);
  assert.ok(end !== -1, `no self-closing end after: ${needle}`);
  return src.slice(start, end + 2);
}

/** The control's own block: epoch key + controlled + onChange, no defaults. */
function assertEpochControlled(
  src: string,
  needle: string,
  epochVar: string,
  kind: 'value' | 'checked'
) {
  const block = jsxBlock(src, needle);
  // key={...epochVar...} on this element (template-literal keys contain
  // nested braces, so check the key prop precedes the name attribute and
  // the epoch variable appears inside this element's block).
  const keyAt = block.indexOf('key={');
  assert.ok(
    keyAt !== -1 && keyAt < block.indexOf(needle) && block.includes(epochVar),
    `${needle} must carry an epoch key (${epochVar}); block:\n${block}`
  );
  assert.match(block, new RegExp(`${kind}=\\{`), `${needle} must be controlled (${kind}={...})`);
  assert.match(block, /onChange=\{/, `${needle} must have onChange`);
  assert.doesNotMatch(block, /defaultValue|defaultChecked/, `${needle} must not be uncontrolled`);
}

/** Controlled text-like field (no epoch needed): value + onChange, no default. */
function assertControlled(src: string, needle: string) {
  const block = jsxBlock(src, needle);
  assert.match(block, /value=\{/, `${needle} must be controlled (value={...})`);
  assert.match(block, /onChange=\{/, `${needle} must have onChange`);
  assert.doesNotMatch(block, /defaultValue|defaultChecked/, `${needle} must not be uncontrolled`);
}

/** The action wrapper awaits the action, then bumps the epoch (every return). */
function assertBumpAfterAwait(src: string, awaitNeedle: string, setter: string) {
  const awaitAt = src.indexOf(awaitNeedle);
  assert.ok(awaitAt !== -1, `await not found: ${awaitNeedle}`);
  const bumpAt = src.indexOf(`${setter}((n) => n + 1)`, awaitAt);
  assert.ok(
    bumpAt > awaitAt,
    `${setter} must bump the epoch after "${awaitNeedle}" returns (success and error)`
  );
}

test('F1 SettingsForm: taxRegion/timezone selects epoch-keyed like the checkboxes', () => {
  const src = read('components/SettingsForm.tsx');
  assertEpochControlled(src, 'name="taxRegion"', 'checkboxEpoch', 'value');
  assertEpochControlled(src, 'name="timezone"', 'checkboxEpoch', 'value');
  assertEpochControlled(src, 'name="gstHstRegistered"', 'checkboxEpoch', 'checked');
  assertBumpAfterAwait(src, 'await updateBusinessSettings(prev, formData)', 'setCheckboxEpoch');
});

test('F2 NotificationSettingsForm: instant + per-type checkboxes epoch-keyed', () => {
  const src = read('components/NotificationSettingsForm.tsx');
  assertEpochControlled(src, 'name="notify_instant"', 'checkboxEpoch', 'checked');
  assertEpochControlled(src, 'name={`notify_${key}`}', 'checkboxEpoch', 'checked');
  assertBumpAfterAwait(src, 'await saveNotificationSettingsAction(formData)', 'setCheckboxEpoch');
});

test('F3 MessagingSettingsClient: controlled toggles/quiet/dryRun, epoch, snapshot refresh', () => {
  const src = read('components/MessagingSettingsClient.tsx');
  assertEpochControlled(src, 'name={key}', 'settingsEpoch', 'checked');
  assertEpochControlled(src, 'name="dryRun"', 'settingsEpoch', 'checked');
  assertEpochControlled(src, 'name="quietStartHour"', 'settingsEpoch', 'value');
  assertEpochControlled(src, 'name="quietEndHour"', 'settingsEpoch', 'value');
  // No uncontrolled remnant bound to the stale dashboard snapshot.
  assert.doesNotMatch(src, /defaultChecked=\{|defaultValue=\{s\./);
  assertBumpAfterAwait(
    src,
    'await saveMessagingSettingsAction(prev, formData)',
    'setSettingsEpoch'
  );
  // Pattern C: a successful save refreshes the snapshot and re-seeds the
  // controlled form from persisted values, so DOM == persisted and a
  // resubmit cannot revert dryRun.
  assert.match(src, /if \(result\.ok\) void refreshSettings\(\);/);
  assert.match(src, /setSettingsForm\(settingsFormFrom\(fresh\.settings\)\)/);
  assert.match(src, /setDash\(fresh\)/);
});

test('F4 JobForm: noCharge checkbox + customer/property/crew selects epoch-keyed', () => {
  const src = read('components/JobForm.tsx');
  assertEpochControlled(src, 'name="noCharge"', 'controlEpoch', 'checked');
  assertEpochControlled(src, 'name="customerId"', 'controlEpoch', 'value');
  assertEpochControlled(src, 'name="propertyId"', 'controlEpoch', 'value');
  assertEpochControlled(src, 'name="crewId"', 'controlEpoch', 'value');
  assertBumpAfterAwait(src, 'await action(prev, formData)', 'setControlEpoch');
});

test('F5 CampaignForm: audience select epoch-keyed (error cannot reset to ALL_CUSTOMERS)', () => {
  const src = read('components/CampaignForm.tsx');
  assertEpochControlled(src, 'name="audience"', 'selectEpoch', 'value');
  assertBumpAfterAwait(src, 'await action(prev, formData)', 'setSelectEpoch');
});

test('F6 InvoiceActions record payment: controlled amount/provider/txn, provider epoch', () => {
  const src = read('app/(app)/invoices/[id]/InvoiceActions.tsx');
  assertControlled(src, 'name="amount"');
  assertControlled(src, 'name="transactionId"');
  assertEpochControlled(src, 'name="provider"', 'providerEpoch', 'value');
  assert.doesNotMatch(src, /defaultValue=\{remaining\}|defaultValue="CASH"/);
  assertBumpAfterAwait(src, 'await recordPayment(prev, formData)', 'setProviderEpoch');
  // After a successful partial payment the amount re-seeds to the new
  // remaining balance; an error return leaves it (and the typed amount)
  // untouched.
  assert.match(src, /if \(remaining !== prevRemaining\) \{/);
  assert.match(src, /setPayAmount\(String\(remaining\)\)/);
});

test('F7 RecurringForm: all fields controlled, selects epoch-keyed, no defaultValue', () => {
  const src = read('components/RecurringForm.tsx');
  for (const name of ['title', 'startDate', 'price', 'invoiceDayOfMonth', 'time', 'address', 'notes']) {
    assertControlled(src, `name="${name}"`);
  }
  assertEpochControlled(src, 'name="customerId"', 'selectEpoch', 'value');
  assertEpochControlled(src, 'name="frequency"', 'selectEpoch', 'value');
  assertEpochControlled(src, 'name="invoiceSchedule"', 'selectEpoch', 'value');
  assert.doesNotMatch(src, /defaultValue/);
  assertBumpAfterAwait(src, 'await action(prev, formData)', 'setSelectEpoch');
});

test('F10 ExpenseForm: category/job selects epoch-keyed', () => {
  const src = read('components/ExpenseForm.tsx');
  assertEpochControlled(src, 'name="category"', 'selectEpoch', 'value');
  assertEpochControlled(src, 'name="jobId"', 'selectEpoch', 'value');
  assertBumpAfterAwait(src, 'await updateExpense(initial.id, fd)', 'setSelectEpoch');
});
