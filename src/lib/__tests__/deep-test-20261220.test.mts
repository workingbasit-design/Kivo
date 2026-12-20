/**
 * Source guards for the 2026-12-20 tester deep-test fixes (Dec 19
 * audit defects 1, 3-expense, 8, 11, 13, 14 + inventory delete error).
 * Behavioural coverage lives in upload-validate / workflows / money
 * tests; these pin the wiring that only shows up in the browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');

test('ExpenseForm maps every receipt error code to a real i18n key', () => {
  const form = read('src/components/ExpenseForm.tsx');
  for (const code of ['receiptBadType', 'receiptBadContent', 'receiptTooLarge']) {
    assert.ok(
      form.includes(`${code}: 'expenses.errors.${code}'`),
      `${code} must map to expenses.errors.${code}`
    );
  }
});

test('ExpenseForm fields are controlled (error return cannot wipe typing)', () => {
  const form = read('src/components/ExpenseForm.tsx');
  assert.ok(!form.includes('defaultValue='), 'no uncontrolled fields left');
  assert.ok(form.includes('toISODateLocal(new Date())'), 'local date default, not UTC');
});

test('kit controls generate per-instance ids', () => {
  for (const f of ['Input', 'Select', 'Textarea']) {
    const src = read(`src/components/kit/${f}.tsx`);
    assert.ok(src.includes('autoId.replace'), `${f} id must include the unique id`);
    assert.ok(!src.includes('`${rest.name}-field` :'), `${f} must not use name-only id`);
  }
});

test('booking share card uses the saved slug and hides when disabled', () => {
  const src = read('src/components/BookingSettingsForm.tsx');
  assert.ok(src.includes('initial?.slug ?? slug'));
  assert.ok(src.includes('shareDisabled'));
  assert.ok(src.includes('shareUnsavedSlug'));
});

test('booking form same-day check uses the local calendar day', () => {
  const src = read('src/components/BookingForm.tsx');
  assert.ok(src.includes('toISODateLocal(new Date())'));
  assert.ok(!src.includes('toISOString().slice(0, 10)'));
});

test('part delete navigates client-side (no RSC stream abort)', () => {
  const src = read('src/components/DeletePartButton.tsx');
  assert.ok(src.includes("router.push('/inventory')"));
  assert.ok(!src.includes('window.location.href'));
});

test('no hardcoded English submit labels on job/recurring forms', () => {
  for (const p of [
    'src/app/(app)/jobs/new/page.tsx',
    'src/components/NewJobModal.tsx',
    'src/app/(app)/recurring/new/page.tsx',
    'src/app/(app)/recurring/[id]/edit/page.tsx',
  ]) {
    const src = read(p);
    assert.ok(!/submitLabel="(Create|Save)/.test(src), `${p} submit label must be i18n`);
  }
});

test('capped pages aggregate totals over the full set', () => {
  assert.ok(read('src/app/(app)/expenses/page.tsx').includes('jobExpense.aggregate'));
  assert.ok(read('src/app/(app)/inventory/page.tsx').includes('allParts'));
  assert.ok(read('src/app/(app)/timesheets/page.tsx').includes('allEntryTimes'));
  assert.ok(
    read('src/app/(app)/customers/[id]/page.tsx').includes("status: 'COMPLETED'")
  );
  assert.ok(read('src/app/(app)/notifications/page.tsx').includes('getUnreadCount'));
});

test('SettingsForm fields are controlled (hours error cannot wipe typing)', () => {
  const src = read('src/components/SettingsForm.tsx');
  assert.ok(!src.includes('defaultValue={business.'));
  assert.ok(!src.includes('defaultChecked={business.'));
});

test('SettingsForm checkboxes remount after action return (form reset cannot flip them)', () => {
  const src = read('src/components/SettingsForm.tsx');
  assert.ok(src.includes('setCheckboxEpoch((n) => n + 1)'), 'epoch bumps on ok/error');
  assert.equal(
    (src.match(/key=\{checkboxEpoch\}/g) || []).length,
    3,
    'all three controlled checkboxes keyed by epoch'
  );
});
