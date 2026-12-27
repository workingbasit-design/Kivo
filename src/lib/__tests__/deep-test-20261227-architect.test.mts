/**
 * Architect batch 2026-12-27 (legA section 5A): S11 null-ref share
 * tokens, S10 portal quote enum + conditional claim, S9 reset-token
 * conditional claim, M4 credit-note cap/status, S13 WhatsApp token
 * decrypt, webhook completeness (concierge/agent lead.created,
 * archive/restore customer.updated, customer-requests name PII).
 * M6/v1/form cases live in money.test.mts, v1-read.test.mts and
 * form-architect-epoch.test.mts.
 *
 * Source-pattern guards in the repo style: each fix is pinned by the
 * exact shape that makes it safe (guard before query, conditional
 * updateMany with count check inside the transaction, emit after the
 * commit), so a refactor that drops the guard fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '..', '..', '..');
const readRel = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

/** Slice of src from the first occurrence of `start` to `end` after it. */
function sliceBetween(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a !== -1, `start needle not found: ${start}`);
  const b = src.indexOf(end, a);
  assert.ok(b !== -1, `end needle not found after ${start}: ${end}`);
  return src.slice(a, b);
}

test('S11 quote portal: null quoteId returns before any query', () => {
  const src = readRel('src/app/q/[token]/page.tsx');
  assert.doesNotMatch(src, /quoteId \?\? undefined/, 'id filter must never be droppable');
  const guardAt = src.indexOf('if (!quoteId) return <PortalNotice variant="expired" />;');
  const queryAt = src.indexOf('prisma.quote.findFirst');
  assert.ok(guardAt !== -1 && queryAt !== -1 && guardAt < queryAt, 'guard precedes findFirst');
  assert.match(src, /where: \{\s*id: quoteId,\s*businessId: resolved\.rec\.businessId,/);
});

test('S11 invoice portal: null invoiceId returns before any query', () => {
  const src = readRel('src/app/i/[token]/page.tsx');
  assert.doesNotMatch(src, /invoiceId \?\? undefined/, 'id filter must never be droppable');
  const guardAt = src.indexOf('if (!invoiceId) return <PortalNotice variant="expired" />;');
  const queryAt = src.indexOf('prisma.invoice.findFirst');
  assert.ok(guardAt !== -1 && queryAt !== -1 && guardAt < queryAt, 'guard precedes findFirst');
  assert.match(src, /where: \{\s*id: invoiceId,\s*businessId: resolved\.rec\.businessId,/);
});

test('S10 portal quote decision: runtime enum before any write', () => {
  const src = readRel('src/app/actions/quotes.ts');
  const fn = sliceBetween(src, 'export async function portalQuoteDecisionByToken', 'revalidatePath(`/q/${token}`)');
  const enumAt = fn.indexOf("decision !== 'APPROVED' && decision !== 'DECLINED'");
  assert.ok(enumAt !== -1, 'decision enum is validated at runtime');
  assert.ok(enumAt < fn.indexOf('resolveShareToken'), 'enum check runs before token lookup');
  // The old unconditional status write is gone.
  assert.doesNotMatch(fn, /prisma\.quote\.update\(/);
});

test('S10 portal quote decision: SENT claim, add-ons and signature in one tx', () => {
  const src = readRel('src/app/actions/quotes.ts');
  const fn = sliceBetween(src, 'export async function portalQuoteDecisionByToken', 'revalidatePath(`/q/${token}`)');
  const tx = sliceBetween(fn, 'prisma.$transaction(async (tx)', 'if (!claimed)');
  // Conditional claim: tenant-scoped and only while still SENT.
  assert.match(
    tx,
    /tx\.quote\.updateMany\(\{\s*where: \{ id: quoteId, businessId: resolved\.rec\.businessId, status: 'SENT' \},\s*data: \{ status: decision \},/
  );
  assert.match(tx, /if \(claim\.count === 0\) return false;/);
  // Add-on flips and the signature happen only after the claim, inside
  // the same transaction, so a race loser flips nothing.
  const claimAt = tx.indexOf('tx.quote.updateMany');
  assert.ok(tx.indexOf('tx.quoteAddon.updateMany') > claimAt, 'add-on flips after claim');
  assert.ok(tx.indexOf('tx.quoteSignature.create') > claimAt, 'signature after claim');
  assert.ok(tx.indexOf('tx.portalEvent.create') > claimAt, 'portal event after claim');
  // No add-on write outside the transaction any more.
  assert.equal(fn.match(/quoteAddon\.updateMany/g)?.length, 2);
  assert.doesNotMatch(fn, /prisma\.quoteAddon\.updateMany/);
  // Loser path reports the already-responded state.
  assert.match(fn, /This quote has already been responded to\./);
});

test('S9 business reset: conditional usedAt claim gates the password write', () => {
  const src = readRel('src/app/actions/password-reset.ts');
  const fn = sliceBetween(src, 'export async function resetPassword', 'auditUserAction');
  const tx = sliceBetween(fn, 'prisma.$transaction(async (tx)', 'if (!claimed)');
  assert.match(
    tx,
    /tx\.passwordResetToken\.updateMany\(\{\s*where: \{ id: row\.id, userId: row\.userId, usedAt: null \},/
  );
  assert.match(tx, /if \(claim\.count === 0\) return false;/);
  assert.ok(
    tx.indexOf('tx.user.update') > tx.indexOf('claim.count === 0'),
    'password write only after a won claim'
  );
  assert.ok(tx.indexOf('tx.session.deleteMany') > tx.indexOf('claim.count === 0'));
  assert.doesNotMatch(fn, /passwordResetToken\.update\(/, 'no unconditional usedAt write');
});

test('S9 customer reset: conditional usedAt claim gates the password write', () => {
  const src = readRel('src/app/actions/customer-password-reset.ts');
  const fn = src.slice(src.indexOf('export async function resetCustomerPassword'));
  const tx = sliceBetween(fn, 'prisma.$transaction(async (tx)', 'if (!claimed)');
  assert.match(
    tx,
    /tx\.customerPasswordResetToken\.updateMany\(\{\s*where: \{ id: row\.id, customerId: row\.customerId, usedAt: null \},/
  );
  assert.match(tx, /if \(claim\.count === 0\) return false;/);
  assert.ok(
    tx.indexOf('tx.customerUser.update') > tx.indexOf('claim.count === 0'),
    'password write only after a won claim'
  );
  assert.ok(tx.indexOf('tx.customerSession.deleteMany') > tx.indexOf('claim.count === 0'));
  assert.doesNotMatch(fn, /customerPasswordResetToken\.update\(/, 'no unconditional usedAt write');
});

test('M4 credit note: void rejected, amount capped at total minus credits', () => {
  const src = readRel('src/app/actions/invoices.ts');
  const fn = sliceBetween(src, 'export async function createCreditNote', 'function deriveStatus');
  // Status gate and finite conversion before the transaction.
  assert.match(fn, /invoice\.status === 'VOID' \|\| invoice\.voidedAt/);
  assert.match(fn, /const amountCents = dollarsToCents\(amountDollars\);/);
  assert.match(fn, /amountCents > invoice\.totalCents/);
  assert.doesNotMatch(fn, /BigInt\(Math\.round\(amountDollars/, 'no raw BigInt conversion');
  // Aggregate cap re-checked inside the tx under the invoice row lock,
  // tenant-scoped on both the lock and the aggregate.
  const tx = sliceBetween(fn, 'prisma.$transaction(async (tx)', 'if (overCap)');
  assert.match(tx, /tx\.invoice\.updateMany\(\{\s*where: \{ id: invoiceId, businessId \},/);
  assert.match(tx, /tx\.creditNote\.aggregate\(\{\s*where: \{ businessId, invoiceId \},/);
  assert.match(tx, /credited \+ amountCents > fresh\.totalCents/);
  assert.ok(
    tx.indexOf('credited + amountCents') < tx.indexOf('tx.creditNote.create'),
    'cap check precedes the insert'
  );
});

test('S13 WhatsApp webhook: stored token is decrypted before the reply send', () => {
  const src = readRel('src/app/api/whatsapp/webhook/route.ts');
  assert.match(src, /import \{ decryptSecret \} from '@\/lib\/messaging\/crypto';/);
  assert.match(src, /accessToken = decryptSecret\(connection\.waAccessToken\);/);
  assert.doesNotMatch(
    src,
    /accessToken: connection\.waAccessToken/,
    'encrypted token must never be sent raw'
  );
  assert.match(src, /sendWhatsAppText\(\s*\{ phoneNumberId, accessToken \},/);
});

test('webhook completeness: concierge emits lead.created post-commit per pro', () => {
  const src = readRel('src/app/actions/concierge.ts');
  assert.match(src, /emitWebhookEvent\(created\.businessId, 'lead\.created', \{/);
  assert.match(src, /lead_id: created\.leadId,/);
  assert.match(src, /source: 'Concierge',/);
  // Emit sits after the transaction resolves, and a replay (which
  // created nothing) carries an empty createdLeads list.
  const txAt = src.indexOf('prisma.$transaction');
  const emitAt = src.indexOf("emitWebhookEvent(created.businessId, 'lead.created'");
  assert.ok(txAt !== -1 && emitAt > txAt, 'emit after commit');
  assert.match(src, /createdLeads: \[\] as Array</);
});

test('webhook completeness: agent-confirm emits lead.created post-commit', () => {
  const src = readRel('src/app/actions/agent-confirm.ts');
  assert.match(src, /emitWebhookEvent\(createdLead\.businessId, 'lead\.created', \{/);
  assert.match(src, /lead_id: createdLead\.leadId,/);
  assert.match(src, /source: 'Agent',/);
  const txAt = src.indexOf('db.$transaction');
  const emitAt = src.indexOf("emitWebhookEvent(createdLead.businessId, 'lead.created'");
  assert.ok(txAt !== -1 && emitAt > txAt, 'emit after commit');
});

test('webhook completeness: archive and restore emit customer.updated', () => {
  const src = readRel('src/app/actions/customers.ts');
  const archive = sliceBetween(src, 'export async function archiveCustomer', 'export async function unarchiveCustomer');
  const restore = sliceBetween(src, 'export async function unarchiveCustomer', 'export async function deleteCustomer');
  for (const [name, fn] of [['archive', archive], ['restore', restore]] as const) {
    assert.match(fn, /emitWebhookEvent\(businessId, 'customer\.updated', \{/, `${name} emits`);
    assert.match(fn, /customer_id: id,/, `${name} payload id`);
    assert.ok(
      fn.indexOf("emitWebhookEvent(businessId, 'customer.updated'") >
        fn.indexOf('prisma.customer.update'),
      `${name} emits after the write`
    );
  }
});

test('webhook PII: customer-requests lead.created never falls back to email', () => {
  const src = readRel('src/app/actions/customer-requests.ts');
  const emit = sliceBetween(src, "emitWebhookEvent(business.id, 'lead.created'", 'redirect(');
  assert.match(emit, /name: customer\.name \?\? null,/);
  assert.doesNotMatch(emit, /customer\.email/, 'email must not ride the webhook payload name');
});
