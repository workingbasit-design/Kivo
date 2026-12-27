/**
 * Unit tests for general expense tracking: pure helpers in
 * src/lib/expenses.ts plus en/fr parity of the expenses i18n fragment.
 * No HTTP, no DB - pure logic only.
 * Run: node --test --import ./src/lib/__tests__/register-loader.mjs src/lib/__tests__/expenses.test.mts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPENSE_CATEGORIES,
  isExpenseCategory,
  validateExpenseForm,
  buildExpenseReceiptPathname,
  isReceiptMime,
  parseExpenseFilters,
} from '@/lib/expenses.ts';
import fragment from '../i18n/fragments/expenses.ts';
import {
  validateExpenseInput,
  parseHourlyRateInput,
  validateChecklistLabel,
} from '../costing.ts';
import { t, getDictionary, lookupDict } from '../i18n/index.ts';

test('category allowlist accepts MATERIALS/TRAVEL/OTHER, rejects everything else', () => {
  for (const ok of EXPENSE_CATEGORIES) assert.equal(isExpenseCategory(ok), true, ok);
  for (const bad of ['', 'LABOR', 'materials', 'FOOD', 'MATERIALS ']) {
    assert.equal(isExpenseCategory(bad), false, JSON.stringify(bad));
  }
});

test('validateExpenseForm accepts a complete valid form', () => {
  const res = validateExpenseForm({
    description: 'Copper pipe',
    amount: '42.50',
    category: 'materials',
    spentAt: '2026-10-12',
    jobId: '',
    note: 'extra note',
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.data.description, 'Copper pipe');
    assert.equal(res.data.amount, 42.5);
    assert.equal(res.data.category, 'MATERIALS');
    assert.equal(res.data.spentAt, '2026-10-12');
  }
});

test('validateExpenseForm rejects bad input with i18n error keys', () => {
  assert.deepEqual(validateExpenseForm({ description: '', amount: '5', category: 'MATERIALS', spentAt: '2026-10-12' }), {
    ok: false,
    error: 'jobops.errors.expenseDescriptionRequired',
  });
  const zero = validateExpenseForm({ description: 'x', amount: '0', category: 'MATERIALS', spentAt: '2026-10-12' });
  assert.equal(zero.ok, false);
  if (!zero.ok) assert.equal(zero.error, 'jobops.errors.expenseAmountInvalid');
  const badCat = validateExpenseForm({ description: 'x', amount: '5', category: 'FOOD', spentAt: '2026-10-12' });
  assert.equal(badCat.ok, false);
  if (!badCat.ok) assert.equal(badCat.error, 'jobops.errors.expenseCategoryInvalid');
  const badDate = validateExpenseForm({ description: 'x', amount: '5', category: 'OTHER', spentAt: '2026-13-99' });
  assert.equal(badDate.ok, false);
  if (!badDate.ok) assert.equal(badDate.error, 'jobops.errors.expenseDateInvalid');
});

test('buildExpenseReceiptPathname sanitizes hostile input', () => {
  const p = buildExpenseReceiptPathname({
    businessId: 'biz_123',
    uid: 'abc123',
    fileName: '../../etc/passwd.png',
  });
  assert.ok(p.startsWith('attachments/biz123/expense/abc123-'), p);
  assert.ok(!p.includes('..'));
  assert.ok(p.endsWith('.png'));
});

test('isReceiptMime accepts photos only', () => {
  for (const ok of ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']) {
    assert.equal(isReceiptMime(ok), true, ok);
  }
  for (const bad of ['application/pdf', 'text/csv', 'image/gif', '']) {
    assert.equal(isReceiptMime(bad), false, JSON.stringify(bad));
  }
});

test('parseExpenseFilters normalizes query params', () => {
  assert.deepEqual(parseExpenseFilters({}), {
    category: 'ALL',
    jobId: 'ALL',
    from: '',
    to: '',
    q: '',
  });
  const f = parseExpenseFilters({
    category: 'travel',
    jobId: 'job_1',
    from: '2026-01-01',
    to: 'not-a-date',
    q: '  pipe  ',
  });
  assert.equal(f.category, 'TRAVEL');
  assert.equal(f.jobId, 'job_1');
  assert.equal(f.from, '2026-01-01');
  assert.equal(f.to, '');
  assert.equal(f.q, 'pipe');
});

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') out.push(...collectKeys(v as Record<string, unknown>, path));
    else out.push(path);
  }
  return out.sort();
}

test('expenses fragment has en/fr parity', () => {
  const enKeys = collectKeys((fragment as { en: Record<string, unknown> }).en);
  const frKeys = collectKeys((fragment as { fr: Record<string, unknown> }).fr);
  assert.deepEqual(frKeys, enKeys);
  assert.ok(enKeys.length > 30, `expected many keys, got ${enKeys.length}`);
});

test('expense error keys resolve in en and fr, no double errors segment (F20)', () => {
  // validateExpenseForm keys go straight to t() in the client, so they
  // must be full paths. The costing validators return bare names that
  // the jobops action prefixes with jobops.errors. Both conventions
  // must land on a real string in each locale, never the raw key
  // (jobops.errors.errors.expenseAmountInvalid rendered literally).
  const fullKeys = [
    validateExpenseForm({ description: '', amount: '5', category: 'OTHER', spentAt: '2026-10-12' }),
    validateExpenseForm({ description: 'x', amount: '0', category: 'OTHER', spentAt: '2026-10-12' }),
    validateExpenseForm({ description: 'x', amount: '5', category: 'FOOD', spentAt: '2026-10-12' }),
    validateExpenseForm({ description: 'x', amount: '5', category: 'OTHER', spentAt: 'bad' }),
  ].map((r) => {
    assert.equal(r.ok, false);
    return r.ok ? '' : r.error;
  });
  const bareKeys = [
    validateExpenseInput({ description: '', amount: 5, category: 'OTHER', spentAt: '2026-10-12' }),
    validateExpenseInput({ description: 'x', amount: 0, category: 'OTHER', spentAt: '2026-10-12' }),
    validateExpenseInput({ description: 'x', amount: 5, category: 'FOOD', spentAt: '2026-10-12' }),
    validateExpenseInput({ description: 'x', amount: 5, category: 'OTHER', spentAt: 'bad' }),
    parseHourlyRateInput('-1'),
    validateChecklistLabel(''),
    validateChecklistLabel('x'.repeat(201)),
  ].map((r) => {
    assert.equal(r.ok, false);
    return r.ok ? '' : `jobops.errors.${r.error}`;
  });
  for (const key of [...fullKeys, ...bareKeys]) {
    assert.ok(!key.includes('errors.errors'), `double errors segment: ${key}`);
    for (const locale of ['en', 'fr'] as const) {
      const hit = lookupDict(getDictionary(locale), key);
      assert.ok(hit && hit !== key, `${locale} missing string for ${key}`);
      assert.equal(t(locale, key), hit);
    }
  }
});

test('expense amount cap: $10M shared money cap, en/fr error keys resolve', () => {
  // 2026-12-29 tester: a $999,999,999 standalone expense was accepted.
  const huge = validateExpenseForm({
    description: 'x',
    amount: '999999999',
    category: 'OTHER',
    spentAt: '2026-10-12',
  });
  assert.deepEqual(huge, {
    ok: false,
    error: 'jobops.errors.expenseAmountTooLarge',
  });
  const atCap = validateExpenseForm({
    description: 'x',
    amount: '10000000',
    category: 'OTHER',
    spentAt: '2026-10-12',
  });
  assert.equal(atCap.ok, true, 'exactly at the cap still passes');
  const jobHuge = validateExpenseInput({
    description: 'x',
    amount: '99999999999',
    category: 'OTHER',
    spentAt: '2026-10-12',
  });
  assert.equal(jobHuge.ok, false);
  if (!jobHuge.ok) assert.equal(jobHuge.error, 'expenseAmountTooLarge');
  for (const locale of ['en', 'fr'] as const) {
    const hit = t(locale, 'jobops.errors.expenseAmountTooLarge');
    assert.ok(hit && hit !== 'jobops.errors.expenseAmountTooLarge', locale);
  }
});
