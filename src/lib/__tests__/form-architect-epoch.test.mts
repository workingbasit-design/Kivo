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
import { syncControlledSelectValue } from '../../components/kit/select-sync.ts';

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
  const starts = ['<Select', '<Input', '<Textarea', '<input', '<DateField', '<AddressAutocomplete']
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

/**
 * F1 residual (live-proven 2026-12-21 after 998264cb): the epoch remount
 * does NOT save a controlled SELECT. React queues the form reset in the
 * same transition as the action result; commit mutations (the remount)
 * run first, then recursivelyResetForms calls form.reset(). Checkboxes
 * survive because React mirrors `checked` into defaultChecked at mount;
 * for a controlled select React sets defaultSelected=false for the
 * `value` prop, so the reset falls back to the first option (taxRegion
 * QC -> ON in the DOM; a second untouched save persisted ON). The fix
 * lives in the kit Select: a per-commit ref callback re-syncs the DOM
 * value and mirrors it into defaultSelected (kit/select-sync.ts), which
 * covers every epoch-keyed select below — all are kit Selects — plus
 * any non-epoch controlled kit select in an action form.
 */

// Minimal browser-semantics fake: node.value reflects the selected
// option; form.reset() selects the defaultSelected option, else first.
function fakeSelect(values: string[], selected: string) {
  const options = values.map((value) => ({
    value,
    defaultSelected: false,
    selected: value === selected,
  }));
  return {
    options,
    get value() {
      return options.find((o) => o.selected)?.value ?? '';
    },
    set value(v: string) {
      for (const o of options) o.selected = o.value === v;
    },
    reset() {
      const target = options.find((o) => o.defaultSelected) ?? options[0];
      for (const o of options) o.selected = o === target;
    },
  };
}

test('F1 residual: sync + form reset keeps QC (success and second save)', () => {
  // User picked QC (state + DOM), save succeeds, epoch remounts the
  // select with value=QC, then the same-commit form reset runs, then
  // the kit ref callback re-syncs. DOM must read QC, and a second
  // untouched save must submit QC.
  const node = fakeSelect(['ON', 'QC', 'BC'], 'QC');
  node.reset(); // reset lands before the ref callback, no defaultSelected yet
  assert.equal(node.value, 'ON', 'precondition: bare reset reverts to first option');
  syncControlledSelectValue(node, 'QC');
  assert.equal(node.value, 'QC', 'ref re-sync re-applies the controlled value');
  node.reset(); // any later reset now restores via defaultSelected
  assert.equal(node.value, 'QC', 'defaultSelected mirror survives later resets');
});

test('F1 residual: error return keeps typed QC, not the saved ON', () => {
  // Saved value ON, user typed QC, action returns an error: state keeps
  // QC, so the sync target is QC even though nothing persisted.
  const node = fakeSelect(['ON', 'QC', 'BC'], 'QC');
  node.reset();
  syncControlledSelectValue(node, 'QC');
  assert.equal(node.value, 'QC');
});

test('F1 residual: sync moves defaultSelected when the value changes', () => {
  const node = fakeSelect(['ON', 'QC', 'BC'], 'ON');
  syncControlledSelectValue(node, 'BC');
  assert.equal(node.value, 'BC');
  assert.deepEqual(
    node.options.map((o) => o.defaultSelected),
    [false, false, true]
  );
  node.reset();
  assert.equal(node.value, 'BC');
});

test('F1 residual: uncontrolled and unmatched values are left alone', () => {
  const uncontrolled = fakeSelect(['ON', 'QC'], 'QC');
  uncontrolled.options[1].defaultSelected = true; // React defaultValue path
  syncControlledSelectValue(uncontrolled, undefined);
  assert.equal(uncontrolled.value, 'QC');
  assert.equal(uncontrolled.options[1].defaultSelected, true);

  // Stale id with no matching option: do not blank the control.
  const stale = fakeSelect(['', 'cust-1'], '');
  syncControlledSelectValue(stale, 'cust-gone');
  assert.equal(stale.value, '');
  assert.deepEqual(
    stale.options.map((o) => o.defaultSelected),
    [false, false]
  );
});

test('F1 residual: kit Select wires the per-commit ref re-sync', () => {
  const src = read('components/kit/Select.tsx');
  assert.match(src, /syncControlledSelectValue\(node, rest\.value\)/);
  // Ref must come after {...rest} so nothing overrides it, and be a fresh
  // inline callback so React re-attaches it after every commit (a stable
  // ref would not re-run after the reset commit when value is unchanged).
  const spreadAt = src.indexOf('{...rest}');
  const refAt = src.indexOf('ref={(node) => {');
  assert.ok(spreadAt !== -1 && refAt > spreadAt, 'ref callback after {...rest}');
});

test('F1 residual: every epoch-keyed select is a kit Select (class-wide fix)', () => {
  // SettingsForm taxRegion/timezone, JobForm customer/property/crew,
  // CampaignForm audience, ExpenseForm category/job, InvoiceActions
  // provider, RecurringForm customer/frequency/service/invoiceSchedule:
  // same controlled-value mechanism, all rendered through the kit
  // Select, so the kit-level re-sync fixes the whole class. Messaging /
  // notification epoch controls are checkboxes and number inputs, which
  // survive via defaultChecked/defaultValue mirroring (live-proven).
  for (const rel of [
    'components/SettingsForm.tsx',
    'components/JobForm.tsx',
    'components/CampaignForm.tsx',
    'components/ExpenseForm.tsx',
    'app/(app)/invoices/[id]/InvoiceActions.tsx',
    'components/RecurringForm.tsx',
  ]) {
    const src = read(rel);
    assert.match(src, /Select[^;]*from '@\/components\/kit'/, `${rel} imports kit Select`);
    assert.doesNotMatch(src, /^\s*<select[\s>]/m, `${rel} has no raw <select> bypassing the kit`);
  }
});

/**
 * Architect batch 2026-12-24 (legA section 4B smalls): F13 consent
 * locale silently cleared on second save, F16 team invite role
 * silently downgraded on error resubmit, F10 residual receipt filename
 * outliving the cleared file input, F26 residual forgot-password
 * email wiped on error. Same patterns as F1-F10 above.
 */

test('F13 CustomerConsentCard: consent checkbox epoch-keyed, locale select controlled', () => {
  const src = read('components/CustomerConsentCard.tsx');
  assertEpochControlled(src, 'name="consent"', 'consentEpoch', 'checked');
  assertControlled(src, 'name="preferredLocale"');
  assertBumpAfterAwait(
    src,
    'await setCustomerConsentAction(prev, formData)',
    'setConsentEpoch'
  );
});

test('F16 TeamClient invite: name/email controlled, role controlled kit Select, password wipes', () => {
  const src = read('components/TeamClient.tsx');
  assertControlled(src, 'name="name"');
  assertControlled(src, 'name="email"');
  assertControlled(src, 'name="role"');
  assert.doesNotMatch(src, /defaultValue="TECHNICIAN"/);
  // Password stays uncontrolled so an error return still clears it.
  const password = jsxBlock(src, 'name="password"');
  assert.doesNotMatch(password, /value=\{|defaultValue/);
});

test('F10 residual ExpenseForm: receipt name cleared when the reset drops the file', () => {
  const src = read('components/ExpenseForm.tsx');
  // In the action wrapper, after the action returns: any non-ok return
  // and any edit-mode return clear the displayed receipt filename, so
  // it can never claim an attachment the cleared file input will not
  // send. Create-mode success clears it with the rapid-entry reset.
  assert.match(src, /if \(!result\.ok \|\| isEdit\) setReceiptName\(null\);/);
  const wrapperAt = src.indexOf('await createExpense(fd)');
  const clearAt = src.indexOf('if (!result.ok || isEdit) setReceiptName(null);');
  assert.ok(wrapperAt !== -1 && clearAt > wrapperAt, 'clear runs after the action returns');
});

test('F26 residual business forgot-password: email controlled', () => {
  const src = read('app/(auth)/forgot-password/page.tsx');
  assertControlled(src, 'name="email"');
});

test('F26 residual customer forgot-password: email controlled', () => {
  const src = read('app/customer/forgot-password/form.tsx');
  assertControlled(src, 'name="email"');
});

/**
 * Architect batch 2026-12-27 (legA 5C, legB live repro): F15 lead
 * create wiped name/phone/email on an invalid-phone error; F22
 * register wiped name/business/email on a short-password error.
 * Same controlled-field pattern as F13/F16; passwords keep wiping.
 */

test('F15 LeadForm: every field controlled incl source kit Select, clear on success', () => {
  const src = read('app/(app)/leads/leads-client.tsx');
  for (const name of ['name', 'phone', 'email', 'source', 'details']) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /defaultValue=""/, 'source select must not be uncontrolled');
  // The form stays mounted after a save, so the wrapper clears the
  // controlled fields on success (the old reset did this) and leaves
  // them untouched on error.
  const wrapperAt = src.indexOf('await createLead(prev, formData)');
  assert.ok(wrapperAt !== -1, 'createLead wrapper present');
  const clearAt = src.indexOf("setLeadName('')", wrapperAt);
  assert.ok(clearAt > wrapperAt, 'fields clear after the action returns ok');
  assert.match(src, /if \(result\?\.ok\) \{/);
});

test('F22 register: name/business/email controlled, password wipes', () => {
  const src = read('app/(auth)/register/page.tsx');
  for (const name of ['name', 'businessName', 'email']) {
    assertControlled(src, `name="${name}"`);
  }
  const password = jsxBlock(src, 'name="password"');
  assert.doesNotMatch(password, /value=\{|defaultValue/, 'password stays uncontrolled');
});

test('F22 customer signup: name/email/phone/city controlled, password wipes', () => {
  const src = read('app/customer/signup/form.tsx');
  for (const name of ['name', 'email', 'phone', 'city']) {
    assertControlled(src, `name="${name}"`);
  }
  const password = jsxBlock(src, 'name="password"');
  assert.doesNotMatch(password, /value=\{|defaultValue/, 'password stays uncontrolled');
});

/**
 * End-user batch 2026-12-28 (legB forms probes): F17 public booking
 * wiped name/phone/notes on a bad phone, F11 booking settings wiped
 * headline/intro and reverted enabled on a taken slug, F20 job
 * expenses wiped and reverted category (plus a raw i18n key), F18
 * deposit forms wiped amounts/note and reverted provider, F14
 * messaging wiped non-secret connect fields on a provider reject,
 * F9 residual invoice date/notes. Same controlled pattern; secrets
 * keep wiping.
 */

test('F17 BookingForm: name/phone/address/service/notes controlled', () => {
  const src = read('components/BookingForm.tsx');
  for (const name of ['name', 'phone', 'address', 'serviceId', 'notes']) {
    assertControlled(src, `name="${name}"`);
  }
});

test('F11 BookingSettingsForm: headline/intro controlled, enabled/services epoch checkboxes', () => {
  const src = read('components/BookingSettingsForm.tsx');
  assertControlled(src, 'name="headline"');
  assertControlled(src, 'name="intro"');
  assertEpochControlled(src, 'name="enabled"', 'checkboxEpoch', 'checked');
  assertEpochControlled(src, 'name="bookableServiceIds"', 'checkboxEpoch', 'checked');
  assert.doesNotMatch(src, /defaultChecked|defaultValue=\{initial/);
  assertBumpAfterAwait(
    src,
    'await saveBookingSettings(prev, formData)',
    'setCheckboxEpoch'
  );
});

test('F20 JobExpenses: fields controlled, category is the kit Select', () => {
  const src = read('components/JobExpenses.tsx');
  for (const name of ['description', 'amount', 'category', 'spentAt']) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /<select[\s>]/, 'raw category select reverted silently');
  assert.doesNotMatch(src, /defaultValue/);
  // Success clears the controlled fields; an error return leaves them.
  assert.match(src, /setDescription\(''\)/);
  assert.match(src, /setCategory\('MATERIALS'\)/);
});

test('F18 QuoteForm deposit amount controlled', () => {
  const src = read('app/(app)/quotes/new/QuoteForm.tsx');
  assertControlled(src, 'name="depositAmount"');
});

test('F18 QuoteDepositCard: target and record amount/provider/note controlled', () => {
  const src = read('components/QuoteDepositCard.tsx');
  for (const name of ['depositAmount', 'amount', 'provider', 'note']) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /defaultValue/);
});

test('F18 RecordDepositForm: amount/provider/note controlled, clear on success', () => {
  const src = read('components/RecordDepositForm.tsx');
  for (const name of ['amount', 'provider', 'note']) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /defaultValue/);
  const wrapperAt = src.indexOf('await recordQuoteDeposit(prev, formData)');
  assert.ok(wrapperAt !== -1, 'recordQuoteDeposit wrapper present');
  assert.ok(src.indexOf("setAmount('')", wrapperAt) > wrapperAt);
});

test('F14 MessagingSettingsClient: non-secrets controlled, secrets keep wiping', () => {
  const src = read('components/MessagingSettingsClient.tsx');
  for (const name of [
    'phoneNumberId',
    'displayNumber',
    'businessAccountId',
    'fromName',
    'fromAddress',
  ]) {
    assertControlled(src, `name="${name}"`);
  }
  for (const secret of ['accessToken', 'apiKey']) {
    const block = jsxBlock(src, `name="${secret}"`);
    assert.doesNotMatch(block, /value=\{|defaultValue/, `${secret} stays uncontrolled`);
  }
});

test('F9 residual InvoiceForm: date and notes controlled', () => {
  const src = read('app/(app)/invoices/new/InvoiceForm.tsx');
  assertControlled(src, 'name="date"');
  assertControlled(src, 'name="notes"');
});

/**
 * Tester batch 2026-12-29 (legB forms): F25 profile name/phone wiped
 * on an invalid-phone error, F19 checklist template fields wiped on a
 * server error (huge price), F12 directory profile same uncontrolled
 * pattern bundled opportunistically. Same controlled pattern; the
 * checkboxes carry an epoch key bumped on every action return.
 */

test('F25 ProfileForm: name and phone controlled', () => {
  const src = read('components/ProfileForm.tsx');
  assertControlled(src, 'name="name"');
  assertControlled(src, 'name="phone"');
  assert.doesNotMatch(src, /defaultValue=\{initial/);
});

test('F19 ChecklistTemplatesClient: fields controlled, autoAttach epoch checkbox', () => {
  const src = read('components/ChecklistTemplatesClient.tsx');
  for (const name of ['name', 'price', 'durationMin', 'notes', 'items']) {
    assertControlled(src, `name="${name}"`);
  }
  assertEpochControlled(src, 'name="autoAttachJobs"', 'checkboxEpoch', 'checked');
  assert.doesNotMatch(src, /defaultValue=\{template/);
  assertBumpAfterAwait(src, 'await action(prev, formData)', 'setCheckboxEpoch');
});

test('F12 DirectoryProfileForm: fields controlled, checkboxes epoch-keyed', () => {
  const src = read('app/(app)/directory-profile/profile-form.tsx');
  for (const name of [
    'headline',
    'headlineFr',
    'intro',
    'introFr',
    'description',
    'descriptionFr',
    'serviceAreas',
  ]) {
    assertControlled(src, `name="${name}"`);
  }
  assertEpochControlled(src, 'name="showPhone"', 'checkboxEpoch', 'checked');
  assertEpochControlled(src, 'name="enabled"', 'checkboxEpoch', 'checked');
  assert.doesNotMatch(src, /defaultValue=\{initial|defaultChecked/);
  assertBumpAfterAwait(
    src,
    'await updateDirectoryProfile(prev, formData)',
    'setCheckboxEpoch'
  );
});

/**
 * Fix-verify 2026-12-27 (a202ba2b live): standalone expense cap
 * rejection was silent - ExpenseForm surfaced every error only as a
 * transient toast, no persistent sentence on the page. F23 bundled
 * observations: PartForm/EquipmentForm fields wiped on their cap
 * errors (uncontrolled defaultValue + post-action form reset).
 */

test('ExpenseForm: every error renders as a persistent inline alert, not a toast', () => {
  const src = read('components/ExpenseForm.tsx');
  // Validation errors (incl. the amount cap) carry a full i18n
  // errorKey resolved through t() for en/fr.
  assert.match(src, /state\.error === 'validation' && state\.errorKey/);
  assert.match(src, /return t\(locale, state\.errorKey as never\);/);
  // Non-validation codes map to sentences too - no silent shape.
  for (const code of [
    'rateLimited',
    'notFound',
    'jobNotFound',
    'receiptBadType',
    'receiptBadContent',
    'receiptTooLarge',
    'uploadFailed',
    'notConfigured',
  ]) {
    assert.match(src, new RegExp(`${code}:`), `${code} must map to an error sentence`);
  }
  // Rendered in the form with role=alert; the toast-only path is gone.
  assert.match(src, /\{errorMessage && \(/);
  assert.match(src, /role="alert"/);
  assert.doesNotMatch(src, /toast\.error/);
});

test('F23 PartForm: every field controlled, error is an alert', () => {
  const src = read('components/PartForm.tsx');
  for (const name of [
    'name',
    'sku',
    'unit',
    'quantity',
    'reorderPoint',
    'unitCost',
    'notes',
  ]) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /defaultValue/);
  assert.match(src, /<p role="alert" className="text-sm font-medium text-danger">/);
});

test('F23 EquipmentForm: every field controlled incl customer select, error is an alert', () => {
  const src = read('components/EquipmentForm.tsx');
  for (const name of [
    'customerId',
    'name',
    'brand',
    'model',
    'serial',
    'installDate',
    'purchaseCost',
    'notes',
  ]) {
    assertControlled(src, `name="${name}"`);
  }
  assert.doesNotMatch(src, /defaultValue/);
  assert.match(src, /<p role="alert" className="text-sm font-medium text-danger">/);
});
