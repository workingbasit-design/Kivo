/**
 * Tester batch 2026-12-29: overflow caps (part quantity/reorder/unit
 * cost, equipment purchase cost, checklist price), FR error literals
 * (taken booking slug, invalid phone), and the quotes list agreed
 * total. Schema/action caps are source-pattern guards (the actions
 * are 'use server' modules that cannot be imported here); the pure
 * helpers are unit-tested directly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MAX_MONEY_AMOUNT } from '../money.ts';
import { parseTemplateBundleFields } from '../template-bundle.ts';
import { invalidPhoneMessage } from '../phone.ts';
import { t } from '../i18n/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

test('shared money cap matches the job/invoice $10M cap', () => {
  assert.equal(MAX_MONEY_AMOUNT, 10_000_000);
  const validations = read('lib/validations.ts');
  assert.match(validations, /\.max\(10_000_000\)/, 'job/invoice cap anchor');
});

test('inventory part schema caps quantity, reorder point and unit cost', () => {
  const src = read('app/actions/inventory.ts');
  assert.match(src, /quantity: z\.coerce[\s\S]*?\.max\(MAX_PART_QUANTITY/);
  assert.match(src, /reorderPoint: z\.coerce[\s\S]*?\.max\(MAX_PART_QUANTITY/);
  assert.match(src, /unitCost: z\.coerce[\s\S]*?\.max\(MAX_MONEY_AMOUNT/);
  // The +/- adjust path cannot push stock past the cap either.
  assert.match(src, /lte: MAX_PART_QUANTITY - delta/);
});

test('equipment purchase cost capped at the shared money cap', () => {
  const src = read('app/actions/equipment.ts');
  assert.match(src, /purchaseCost: z\.coerce[\s\S]*?\.max\(MAX_MONEY_AMOUNT/);
});

test('checklist template price capped, en/fr errors', () => {
  const huge = parseTemplateBundleFields({ price: '99999999999' });
  assert.equal(huge.ok, false);
  if (!huge.ok) {
    assert.match(huge.errorEn, /10,000,000/);
    assert.match(huge.errorFr, /10/);
  }
  const atCap = parseTemplateBundleFields({ price: '10000000' });
  assert.equal(atCap.ok, true);
  if (atCap.ok) assert.equal(atCap.data.price, 10_000_000);
});

test('invalid phone message localizes en/fr', () => {
  assert.equal(invalidPhoneMessage('en'), "That phone number doesn't look valid.");
  const fr = invalidPhoneMessage('fr');
  assert.notEqual(fr, invalidPhoneMessage('en'));
  assert.notEqual(fr, 'errors.invalidPhone', 'fr string must resolve, not echo the key');
  // Every former INVALID_PHONE_MESSAGE call site now localizes.
  for (const rel of [
    'app/actions/directory.ts',
    'app/actions/booking-slots.ts',
    'app/actions/leads.ts',
    'app/actions/customers.ts',
    'app/actions/jobs.ts',
    'app/api/offline-jobs/route.ts',
  ]) {
    const src = read(rel);
    assert.match(src, /invalidPhoneMessage\(/, rel);
    assert.doesNotMatch(src, /INVALID_PHONE_MESSAGE/, rel);
  }
});

test('taken booking slug error localizes en/fr', () => {
  const en = t('en', 'errors.bookingLinkTaken');
  const fr = t('fr', 'errors.bookingLinkTaken');
  assert.equal(en, 'This booking link is already taken. Try another one.');
  assert.notEqual(fr, en);
  assert.notEqual(fr, 'errors.bookingLinkTaken');
  const src = read('app/actions/booking.ts');
  assert.match(src, /t\(await getLocale\(\), 'errors\.bookingLinkTaken'\)/);
  assert.doesNotMatch(src, /already taken\. Try another one\.' \}/);
});

test('quotes list rows + pipeline use the agreed total for approved quotes', () => {
  const page = read('app/(app)/quotes/page.tsx');
  assert.match(page, /quoteAgreedTotal\(/);
  assert.match(page, /addons: \{ select: \{ priceCents: true, selected: true \} \}/);
  // Draft/sent/declined keep the stored base exactly.
  assert.match(page, /q\.status === 'APPROVED'/);
  assert.match(page, /total: agreedTotal\(q\)/);
  // Open pipeline is derived from the row totals, so it inherits the
  // agreed total with no second computation to drift.
  const client = read('app/(app)/quotes/QuotesClient.tsx');
  assert.match(client, /pipelineTotal[\s\S]*?\.reduce\(\(s, q\) => s \+ q\.total, 0\)/);
});
