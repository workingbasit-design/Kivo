/** Architect deep test 2026-12-30: P2-1..P2-6 + P3 fixes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateCsvRows } from '../csv.ts';
import { parseDiscountForm } from '../discount.ts';
import { validateProjectFields } from '../project-validation.ts';
import { parseHourlyRateInput, validateExpenseInput } from '../costing.ts';
import { validateExpenseForm } from '../expenses.ts';
import { invalidPostalMessage } from '../postal.ts';
import { WEBHOOK_EVENTS } from '../webhooks.ts';
import { t } from '../i18n/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

test('P2-3 csv Infinity/huge price and huge duration are row errors', () => {
  const svc = validateCsvRows('services', [['name','price','durationMin'],['A','Infinity','60'],['B','999999999','60'],['C','10','9999999999'],['D','10','60']], false);
  assert.equal(svc.valid.length, 1);
  assert.equal(svc.errors.length, 3);
  const job = validateCsvRows('jobs', [['title','customer','date','price'],['T','C','2026-01-01','Infinity']], true);
  assert.equal(job.valid.length, 0);
  assert.match(job.errors[0].message, /10 000 000/);
});

test('P2-4 discount AMOUNT capped', () => {
  const fd = { get: (n: string) => n === 'discountType' ? 'AMOUNT' : '10000001' };
  assert.ok(parseDiscountForm(fd).error);
  const ok = { get: (n: string) => n === 'discountType' ? 'AMOUNT' : '10000000' };
  assert.equal(parseDiscountForm(ok).value, 10_000_000);
});

test('P2-2 project validation', () => {
  assert.equal(validateProjectFields({ title: 'X', budgetCents: -1 }), 'budget');
  assert.equal(validateProjectFields({ title: 'X', budgetCents: 999999999999 }), 'budget');
  assert.equal(validateProjectFields({ title: 'X', budgetCents: 1.5 }), 'budget');
  assert.equal(validateProjectFields({ title: 'X', startDate: 'garbage' }), 'date');
  assert.equal(validateProjectFields({ title: 'X', startDate: '2026-02-01', endDate: '2026-01-01' }), 'dateOrder');
  assert.equal(validateProjectFields({ title: 'x'.repeat(201) }), 'title');
  assert.equal(validateProjectFields({ title: 'X', phases: Array(51).fill('p') }), 'phases');
  assert.equal(validateProjectFields({ title: 'X', budgetCents: 100, startDate: '2026-01-01', endDate: '2026-01-02', phases: ['A'] }), null);
});

test('P3-1 hourly rate capped, P3-5 expense lengths capped', () => {
  assert.equal(parseHourlyRateInput('999999999').ok, false);
  assert.equal(parseHourlyRateInput('1e308').ok, false);
  assert.equal(parseHourlyRateInput('75').ok, true);
  assert.equal(validateExpenseInput({ description: 'x'.repeat(201), amount: 10, category: 'OTHER', spentAt: '2026-01-01' }).ok, false);
  assert.equal(validateExpenseForm({ description: 'A', amount: '10', category: 'OTHER', spentAt: '2026-01-01', note: 'x'.repeat(2001) }).ok, false);
});

test('P3-3 postal FR, P3-2 cap keys FR, P3-5 quote.declined catalog', () => {
  assert.match(invalidPostalMessage('fr'), /code postal/);
  assert.notEqual(t('fr', 'errors.quantityTooLarge'), t('en', 'errors.quantityTooLarge'));
  assert.notEqual(t('fr', 'errors.purchaseCostTooLarge'), 'errors.purchaseCostTooLarge');
  assert.ok((WEBHOOK_EVENTS as readonly string[]).includes('quote.declined'));
});

test('P2-1 subcontractor caps source guard', () => {
  const src = read('app/actions/subcontractors.ts');
  assert.match(src, /rate > MAX_MONEY_AMOUNT/);
  assert.match(src, /parseNonNegative\(input\.hours, 'invalidHours', 10_000\)/);
  assert.doesNotMatch(src, /BigInt\(Math\.round/);
});

test('P2-4/P2-5/P2-6 aggregate, claim, agreed source guards', () => {
  const q = read('app/actions/quotes.ts');
  assert.match(q, /totals\.total > MAX_MONEY_AMOUNT/);
  assert.match(q, /where: \{ id, businessId, status: quote\.status \}/);
  assert.match(q, /agreedTotalFor\(quote\)/);
  assert.match(q, /'quote\.declined'/);
  assert.match(read('app/actions/invoices.ts'), /totals\.total > MAX_MONEY_AMOUNT/);
  assert.match(read('app/api/v1/invoices/route.ts'), /subtotal > MAX_MONEY_AMOUNT/);
  assert.match(read('app/api/v1/quotes/route.ts'), /quoteAgreedTotal\(/);
  assert.doesNotMatch(read('app/actions/messaging.ts'), /set ENCRYPTION_KEY/);
});

test('P3-4 addons + rate form controlled', () => {
  const a = read('app/(app)/quotes/[id]/QuoteAddons.tsx');
  assert.match(a, /value=\{addTitle\}/);
  assert.match(a, /value=\{editPrice\}/);
  assert.doesNotMatch(a, /defaultValue=\{a\.title\}/);
  assert.match(read('components/JobCostingCard.tsx'), /value=\{rate\}/);
});
