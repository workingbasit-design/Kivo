/**
 * Regression guards for the 2026-12-16 end-user deep test (Leg D P1-1,
 * P1-2, P2-1): destructive actions must never report false success.
 *
 * - Job detail delete is gated to OWNER/ADMIN (the server rule) and
 *   surfaces { error } / throws instead of navigating away.
 * - Quote/invoice LIST deletes only hide the row after the server
 *   confirms, and show refusals inside the confirm dialog.
 * - Recurring row actions are localized (no hardcoded English) with
 *   aria-labels on the icon-only controls.
 *
 * These are client components (plain node --test cannot render TSX
 * without the compile harness), so the guards assert on source shape —
 * the same pattern other source-level tests in this suite use.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', '..');
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8');

test('job detail delete: gated by canDeleteJob and errors surface before navigating', () => {
  const client = read('app/(app)/jobs/[id]/JobDetailClient.tsx');
  const page = read('app/(app)/jobs/[id]/page.tsx');
  assert.match(page, /canDeleteJob: role === 'OWNER' \|\| role === 'ADMIN'/);
  assert.match(client, /\{vm\.canDeleteJob && \(/);
  const runDelete = client.slice(
    client.indexOf('const runDelete'),
    client.indexOf('/* ---- badges ---- */')
  );
  assert.match(runDelete, /try \{/);
  assert.match(runDelete, /if \(res\?\.error\)/);
  assert.match(runDelete, /toast\.error\(res\.error\)/);
  assert.match(runDelete, /catch \{/);
  assert.match(runDelete, /toast\.error\(jobsL\('deleteFailed'\)\)/);
  // Navigation happens only after the error branches return.
  assert.ok(
    runDelete.indexOf("router.push('/jobs')") >
      runDelete.indexOf("toast.error(jobsL('deleteFailed'))"),
    'router.push must come after the failure handling'
  );
});

test('quote list delete: row hidden only on server success, error in dialog', () => {
  const client = read('app/(app)/quotes/QuotesClient.tsx');
  const confirm = client.slice(
    client.indexOf('const confirmDelete'),
    client.indexOf('const openNewQuote')
  );
  assert.match(confirm, /const result = await deleteQuote\(\{\}, fd\)/);
  assert.match(confirm, /if \(result\?\.error\) \{\s*setDeleteError\(result\.error\)/);
  assert.match(confirm, /catch \{\s*setDeleteError\(t\(locale, 't10money\.quoteDeleteFailed'\)\)/);
  assert.ok(
    confirm.indexOf('setHiddenIds') > confirm.indexOf('result?.error'),
    'row must not hide before the result is checked'
  );
  assert.match(client, /error=\{deleteError\}/);
  assert.doesNotMatch(confirm, /catch \{\s*\/\//);
});

test('invoice list delete: row hidden only on server success, error in dialog', () => {
  const client = read('app/(app)/invoices/InvoicesClient.tsx');
  const confirm = client.slice(
    client.indexOf('const confirmDelete'),
    client.indexOf('const confirmVoid')
  );
  assert.match(confirm, /const result = await deleteInvoice\(\{\}, fd\)/);
  assert.match(confirm, /if \(result\?\.error\) \{\s*setDeleteError\(result\.error\)/);
  assert.match(confirm, /catch \{\s*setDeleteError\(t\(locale, 't10money\.invDeleteFailed'\)\)/);
  assert.ok(
    confirm.indexOf('setHiddenIds') > confirm.indexOf('result?.error'),
    'row must not hide before the result is checked'
  );
  assert.match(client, /error=\{deleteError\}/);
});

test('deleteQuote returns ok instead of redirecting (callers can tell refusal from success)', () => {
  const actions = read('app/actions/quotes.ts');
  const del = actions.slice(actions.indexOf('export async function deleteQuote'));
  const body = del.slice(0, del.indexOf('\n}\n'));
  assert.match(body, /return \{ ok: true \};/);
  assert.doesNotMatch(body, /redirect\('\/quotes'\)/);
});

test('recurring row actions: localized labels and aria-labels, no hardcoded English', () => {
  const client = read('app/(app)/recurring/RecurringRowActions.tsx');
  for (const literal of [
    'Pause plan',
    'Resume plan',
    'Edit plan',
    'Delete plan',
    'Delete recurring plan',
    'Delete this recurring plan?',
    'Jobs already created from it will be kept',
    'Yes, delete plan',
  ]) {
    assert.ok(!client.includes(`'${literal}'`) && !client.includes(`"${literal}"`),
      `hardcoded string remains: ${literal}`);
  }
  assert.match(client, /aria-label=\{active \? T\('recurPausePlan'\) : T\('recurResumePlan'\)\}/);
  assert.match(client, /aria-label=\{T\('recurEditPlan'\)\}/);
  assert.match(client, /aria-label=\{T\('recurDeletePlanAria'\)\}/);
  assert.match(client, /locale=\{locale\}/);
});
