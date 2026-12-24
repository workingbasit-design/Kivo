/**
 * 2026-12-24 architect M2: confirmBatchInvoices validated COMPLETED +
 * uninvoiced OUTSIDE the transaction, so two tabs confirming the same
 * batch both created duplicate UNPAID invoice sets (deposits applied
 * twice). The fix locks every job row inside the transaction (sorted
 * ids, tenant-scoped updateMany, the recordPayment idiom), re-reads
 * and re-validates, and only then creates, from the fresh rows.
 *
 * Source-pattern guard: lock precedes re-read precedes create, ids are
 * sorted before locking, and the sentinel path creates nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(
  fileURLToPath(new URL('../../app/actions/batch-invoicing.ts', import.meta.url)),
  'utf8'
);

function confirmBody(): string {
  const start = src.indexOf('export async function confirmBatchInvoices');
  assert.ok(start !== -1, 'confirmBatchInvoices not found');
  const end = src.indexOf('export async function createMilestoneInvoice', start);
  assert.ok(end !== -1, 'createMilestoneInvoice not found');
  return src.slice(start, end);
}

test('M2: ids are deduplicated and sorted before locking', () => {
  assert.match(confirmBody(), /new Set\([\s\S]*?\)\]\.sort\(\)/);
});

test('M2: tenant-scoped job lock inside tx, before re-read, before create', () => {
  const body = confirmBody();
  const txAt = body.indexOf('prisma.$transaction');
  const lockAt = body.indexOf('tx.job.updateMany');
  const rereadAt = body.indexOf('tx.job.findMany');
  const createAt = body.indexOf('tx.invoice.create');
  assert.ok(txAt !== -1 && lockAt > txAt, 'lock must be inside the transaction');
  assert.ok(rereadAt > lockAt, 're-read must come after the lock');
  assert.ok(createAt > rereadAt, 'invoice create must come after the re-read');

  const lockBlock = body.slice(txAt, rereadAt);
  assert.match(lockBlock, /where: \{ id, businessId \}/, 'lock is tenant-scoped');
  assert.match(lockBlock, /data: \{ updatedAt: new Date\(\) \}/, 'lock touches updatedAt only');
  assert.match(lockBlock, /for \(const id of ids\)/, 'every selected job is locked');
});

test('M2: fresh rows are re-validated and built from; sentinel creates nothing', () => {
  const body = confirmBody();
  const rereadAt = body.indexOf('tx.job.findMany');
  const createAt = body.indexOf('tx.invoice.create');
  const between = body.slice(rereadAt, createAt);
  assert.match(between, /where: \{ id: \{ in: ids \}, businessId \}/, 're-read is tenant-scoped');
  assert.match(between, /j\.status === 'COMPLETED' && jobIsUninvoiced\(j\.invoices\)/);
  assert.match(between, /if \(!stillValid\) throw batchInvalid;/);
  assert.match(body, /for \(const job of orderedJobs\)/, 'builds from fresh ordered rows');
  assert.match(
    body,
    /if \(err === batchInvalid\) \{\s*return \{ error: t\(locale, 'billing\.errors\.someInvalid'\) \};/,
    'sentinel returns the existing someInvalid message'
  );
});
