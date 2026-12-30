'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { requireAuth } from '@/lib/auth';
import { auditUserAction } from '@/lib/audit';
import { requireMembership } from '@/lib/membership';
import { invoiceSchema, paymentSchema, INVOICE_STATUSES } from '@/lib/validations';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { dollarsToCents, centsToDollars, formatCents, MAX_MONEY_AMOUNT } from '@/lib/money';
import {
  deriveInvoiceStatus,
  deriveStatusFromPayments,
  isVoidedInvoice,
  sumMoneyPayments,
} from '@/lib/invoice-status';
import { invoiceVoidCollectedBlock, isValidVoidReason } from '@/lib/voiding';
import { nextDocumentNumber } from '@/lib/numbering';
import {
  getTaxConfig,
  defaultTaxType,
  totalTaxRate,
  calcTax,
  splitStoredTax,
  type TaxConfig,
} from '@/lib/tax';
import {
  getActiveShareToken,
  shareLinkStateFromRecord,
  issueShareToken,
  revokeShareTokens,
  setShareTokenExpiry,
} from '@/lib/share';
import { sendPlatformEmail } from '@/lib/messaging/platform-email';
import { invoiceEmail } from '@/lib/messaging/email-templates';
import { appBaseUrl } from '@/lib/app-url';
import { invoicePaidUpdate, invoiceDueAt } from '@/lib/invoice-paid';
import { parseDateInputInTimezone } from '@/lib/utils';
import { parseDiscountForm } from '@/lib/discount';
import { computeQuoteTotals } from '@/lib/quote-totals';
import { writeInvoiceTaxLines } from '@/lib/invoice-tax-lines';
import {
  applyQuoteDepositsToInvoiceTx,
  releaseQuoteDepositAllocationsTx,
  QUOTE_DEPOSIT_TX_PREFIX,
} from '@/lib/quote-deposit-apply';

export type ActionResult = { error?: string; ok?: boolean; id?: string };

const lineItemSchema = z.object({
  desc: z.string().trim().min(1, 'Item description is required').max(200),
  qty: z.coerce.number().min(0.01, 'Qty must be positive').max(100000),
  rate: z.coerce.number().min(0, "Rate can't be negative").max(10_000_000),
  // Slice 3: optional unit cost. Preprocess first — bare z.coerce.number()
  // turns null into 0, which would silently convert "unknown" into "free".
  // Blank/missing → null (unknown); garbage → NaN → validation error.
  cost: z.preprocess(
    (v) => (v === '' || v == null ? null : v),
    z.coerce.number().min(0, "Cost can't be negative").max(10_000_000).nullable()
  ),
});

type LineItem = z.infer<typeof lineItemSchema>;

const TAX_TYPES = [
  'GST',
  'CGST',
  'SGST',
  'IGST',
  'HST',
  'PST',
  'QST',
  'GST+QST',
  'GST+PST',
] as const;

/** Load this business's tax config (region-aware defaults for new invoices). */
async function businessTaxConfig(businessId: string): Promise<TaxConfig> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { regionCode: true, taxRegion: true },
  });
  return getTaxConfig(business?.regionCode, business?.taxRegion);
}

/**
 * M2: is this business registered with the CRA to collect GST/HST?
 *
 * Business.gstHstRegistered existed (and its schema comment already promised
 * "invoices show tax lines only when true") but nothing ever read it, so
 * every invoice carried tax whether or not the business was allowed to
 * charge it. A small supplier under the CRA threshold must NOT charge
 * GST/HST, and billing it is a real liability.
 *
 * Enforced on the server, not just hidden in the form: the builder posts
 * taxType/taxRate, so a stale tab or a hand-crafted POST could otherwise
 * still add tax to an unregistered business's invoice.
 */
async function isGstHstRegistered(businessId: string): Promise<boolean> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { gstHstRegistered: true },
  });
  return business?.gstHstRegistered ?? false;
}

/**
 * Business timezone for date storage (mirrors jobs.ts). Invoice dates are
 * date-only values picked in the business's timezone, so they must be
 * stored as that timezone's midnight — the same convention jobs use.
 * Storing server-local midnight (UTC on Vercel) put a Monday invoice 4h
 * before the business week's Monday boundary, so tz-aware week queries
 * (dashboard week strip, collected week) silently dropped it.
 */
async function businessTimeZone(businessId: string): Promise<string> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { timezone: true },
  });
  return business?.timezone || 'America/Toronto';
}

async function clientKey(prefix: string): Promise<string> {
  const h = await headers();
  const ip =
    h.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    h.get('x-real-ip') ||
    'unknown';
  return `${prefix}:${ip}`;
}

async function checkLimit(key: string): Promise<ActionResult | null> {
  const rl = await rateLimitDurable(key, ACTION_LIMIT);
  if (!rl.ok) {
    const secs = Math.max(1, Math.ceil(rl.retryAfterMs / 1000));
    return { error: `Too many requests. Try again in ${secs}s.` };
  }
  return null;
}


function parseLineItems(raw: string | null): { items?: LineItem[]; error?: string } {
  if (!raw) return { items: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'Invalid line items.' };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { error: 'Add at least one line item.' };
  }
  if (parsed.length > 100) return { error: 'Too many line items (max 100).' };
  const items: LineItem[] = [];
  for (const row of parsed) {
    const r = lineItemSchema.safeParse(row);
    if (!r.success) return { error: r.error.issues[0]?.message ?? 'Invalid line item.' };
    items.push(r.data);
  }
  return { items };
}

async function ownedInvoice(businessId: string, id: string) {
  return prisma.invoice.findFirst({
    where: { id, businessId },
    include: { customer: true, payments: true },
  });
}

/**
 * Create an invoice. Line items come in as JSON; the server recomputes
 * subtotal, tax and total (never trusts client math). Items are stored in
 * the InvoiceLineItem table; `notes` keeps only the user's own note.
 */
export async function createInvoice(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:create'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }

  const { items, error: itemsError } = parseLineItems(
    formData.get('itemsJson') as string | null
  );
  if (itemsError || !items) return { error: itemsError ?? 'Invalid line items.' };

  // 2026-12-14 deep test: the form's discount controls were never read,
  // so a previewed discount silently vanished from the stored total.
  const discount = parseDiscountForm(formData);
  if (discount.error) return { error: discount.error };

  // Tax defaults come from the business's region settings; an explicit,
  // valid form value still wins (backwards compatible).
  const [taxConfig, registered] = await Promise.all([
    businessTaxConfig(businessId),
    isGstHstRegistered(businessId),
  ]);

  const taxTypeRaw = String(formData.get('taxType') ?? '').toUpperCase();
  const submittedTaxType = (TAX_TYPES as readonly string[]).includes(taxTypeRaw)
    ? taxTypeRaw
    : defaultTaxType(taxConfig);

  const taxRateRaw = formData.get('taxRate');
  const taxRateFromForm =
    taxRateRaw === null || String(taxRateRaw).trim() === ''
      ? null
      : Number(taxRateRaw);

  // M2: an unregistered business charges no tax, whatever the form says.
  // The rate is forced to 0 AND the type to the single 'GST' route, because
  // splitStoredTax() derives the provincial share of a composite as
  // (total - 5): 'GST+QST' at rate 0 would split into GST 5% / QST -5%.
  const taxType = registered ? submittedTaxType : 'GST';
  const taxRate = registered ? (taxRateFromForm ?? totalTaxRate(taxConfig)) : 0;

  const parsed = invoiceSchema.safeParse({
    customerId: formData.get('customerId'),
    date: formData.get('date'),
    subtotal: 0, // recomputed below
    taxRate,
    taxType,
    notes: formData.get('notes'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid invoice details.' };
  }

  const customer = await prisma.customer.findFirst({
    where: { id: parsed.data.customerId, businessId },
    select: { id: true },
  });
  if (!customer) return { error: 'Customer not found.' };

  // D4 (2026-10-21): link the invoice to its job when the form carried
  // one (opened from the job's "Create invoice" button). Tenant-scoped,
  // and the link is honoured only when the job belongs to the SAME
  // customer the invoice is for — a mismatched pair stays unlinked
  // rather than corrupting the job's invoice list.
  const rawJobId = String(formData.get('jobId') ?? '').trim();
  let linkJob: { id: string; invoicedAt: Date | null; notes: string | null } | null = null;
  if (rawJobId) {
    const job = await prisma.job.findFirst({
      where: { id: rawJobId, businessId },
      select: { id: true, customerId: true, invoicedAt: true, notes: true },
    });
    if (job && job.customerId === customer.id) {
      linkJob = { id: job.id, invoicedAt: job.invoicedAt, notes: job.notes };
    }
  }

  // Server-side money math - the single source of truth. Tax is computed
  // per line through the shared tax engine (calcTax), exactly like the
  // invoice form preview: reconstruct the lines from the stored tax type +
  // rate so a hand-edited rate still breaks down consistently, and the
  // default type/rate rebuild the business's config lines verbatim.
  // Discount applies before tax (same math as quotes): tax is charged
  // on the discounted amount, never the raw subtotal.
  const totals = computeQuoteTotals(
    items.map((i) => ({ qty: i.qty, unitPrice: i.rate })),
    discount,
    splitStoredTax(taxType, parsed.data.taxRate)
  );
  // P2-4 aggregate cap (2026-12-30): per-line caps multiply past $10M.
  if (!Number.isFinite(totals.total) || totals.total > MAX_MONEY_AMOUNT) {
    return { error: 'Invoice total must be $10,000,000 or less.' };
  }
  const subtotal = totals.taxable; // net pre-tax; gross = + discountAmount
  const taxAmount = totals.taxAmount;
  const total = totals.total;
  const { breakdown: taxBreakdown } = calcTax(subtotal, {
    taxes: splitStoredTax(taxType, parsed.data.taxRate),
  });

  const notesParts: string[] = [];
  const userNotes = parsed.data.notes?.trim();
  if (userNotes) notesParts.push(userNotes);

  // Date-only value in the business timezone (jobs convention) — see
  // businessTimeZone above for why server-local midnight is wrong.
  // Computed BEFORE the transaction: with connection_limit=1, awaiting
  // a global-client query inside the tx callback deadlocks the pool
  // (see the deadlock-safety note in lib/prisma.ts).
  const tz = await businessTimeZone(businessId);
  const dateValue = parseDateInputInTimezone(parsed.data.date, tz);

  const invoice = await prisma.$transaction(async (tx) => {
    // Number generated inside the same transaction as the insert (M4).
    const number = await nextDocumentNumber(tx, businessId, 'INVOICE');
    const inv = await tx.invoice.create({
      data: {
        number,
        date: dateValue,
        dueAt: invoiceDueAt(dateValue, tz),
        subtotalCents: dollarsToCents(subtotal) ?? BigInt(0),
        taxRate: parsed.data.taxRate,
        taxType,
        taxAmountCents: dollarsToCents(taxAmount) ?? BigInt(0),
        totalCents: dollarsToCents(total) ?? BigInt(0),
        status: 'UNPAID',
        notes: notesParts.join('\n\n') || null,
        customerId: customer.id,
        businessId,
        jobId: linkJob?.id ?? undefined,
        discountType: discount.type,
        discountValue: discount.value,
        discountValueCents:
          discount.type === 'AMOUNT'
            ? dollarsToCents(discount.value)
            : null,
        discountAmountCents:
          totals.discountAmount > 0
            ? dollarsToCents(totals.discountAmount)
            : null,
      },
    });
    // M3 tax snapshot — reports/exports read these rows (2026-12-14:
    // they were never written, so sales-tax reporting read $0).
    await writeInvoiceTaxLines(tx, inv.id, taxBreakdown, subtotal);
    await tx.invoiceLineItem.createMany({
      data: items.map((item, idx) => ({
        invoiceId: inv.id,
        description: item.desc,
        qty: item.qty,
        unitPriceCents: dollarsToCents(item.rate) ?? BigInt(0),
        unitCostCents:
          item.cost == null ? null : (dollarsToCents(item.cost) ?? BigInt(0)),
        position: idx,
      })),
    });
    if (linkJob && !linkJob.invoicedAt) {
      // A1: invoicedAt tracks when the first invoice links to the job
      // (same bookkeeping as settleJobPaidTx in @/lib/settle-job-paid).
      await tx.job.update({
        where: { id: linkJob.id, businessId },
        data: { invoicedAt: new Date() },
      });
    }
    // 2026-12-15 deep test (F-1): a deposit collected on the quote this
    // job was converted from applies to this invoice as a payment, so
    // the customer is billed only the remaining balance.
    if (linkJob) {
      await applyQuoteDepositsToInvoiceTx(tx, {
        businessId,
        jobNotes: linkJob.notes,
        invoiceId: inv.id,
        invoiceTotalCents: inv.totalCents,
        actorId,
      });
    }
    // F1a: audit inside the tx — a failed audit write rolls the create back.
    await auditUserAction(
      tx,
      { businessId, user: { id: actorId } },
      'MONEY_CREATE',
      'Invoice',
      inv.id,
      undefined,
      { number: inv.number, totalCents: inv.totalCents.toString(), status: 'UNPAID' }
    );
    return inv;
  });

  revalidatePath('/invoices');
  revalidatePath('/dashboard');
  if (linkJob) revalidatePath(`/jobs/${linkJob.id}`);
  // Outgoing webhook: invoice created. Best-effort - never fails creation.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'invoice.created', {
      invoice_id: invoice.id,
      number: invoice.number,
      total: centsToDollars(invoice.totalCents),
    });
  } catch (err) {
    logger.error('invoices: invoice.created webhook failed', { businessId, invoiceId: invoice.id, error: err });
  }
  redirect(`/invoices/${invoice.id}`);
}

/**
 * Manual status tweaks. PAID is derived from payments - it can't be set by
 * hand; record a payment instead. Can't mark UNPAID once money is recorded.
 */
export async function updateInvoiceStatus(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:status'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const status = String(formData.get('status') ?? '');
  if (!INVOICE_STATUSES.includes(status as (typeof INVOICE_STATUSES)[number])) {
    return { error: 'Invalid status.' };
  }
  if (status === 'PAID') {
    return { error: 'PAID is set automatically when payments cover the total.' };
  }

  const invoice = await ownedInvoice(businessId, id);
  if (!invoice) return { error: 'Invoice not found.' };
  if (status === 'UNPAID' && invoice.payments.length > 0) {
    return { error: 'This invoice has recorded payments and can\'t go back to UNPAID.' };
  }

  await prisma.invoice.update({ where: { id, businessId }, data: { status } });
  // F1a: non-transactional caller — the mutation already committed, so an
  // audit failure must not fail the response; log it instead.
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'MONEY_UPDATE',
      'Invoice',
      id,
      { status: invoice.status },
      { status }
    );
  } catch (err) {
    console.error('invoices: audit write failed for updateInvoiceStatus', { businessId, invoiceId: id, error: err });
  }
  // Outgoing webhook: invoice updated. Best-effort - never fails the update.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'invoice.updated', {
      invoice_id: id,
      number: invoice.number,
      status,
      total: centsToDollars(invoice.totalCents),
    });
  } catch (err) {
    logger.error('invoices: invoice.updated webhook failed', { businessId, invoiceId: id, error: err });
  }
  revalidatePath('/invoices');
  revalidatePath(`/invoices/${id}`);
  return { ok: true };
}

/** Delete an invoice and its payments (cascade). */
export async function deleteInvoice(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:delete'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: money mutation — OWNER/ADMIN only (DISPATCHER: no void;
  // TECHNICIAN: no money). requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const id = String(formData.get('id') ?? '');
  const invoice = await ownedInvoice(businessId, id);
  if (!invoice) return { error: 'Invoice not found.' };
  // A7: Only DRAFT invoices can be deleted. SENT, PARTIALLY_PAID, and PAID
  // must be voided (keeps number, audit trail, and totals exclusion).
  if (invoice.status !== 'DRAFT') {
    return { error: 'Only draft invoices can be deleted. Void it instead to keep the audit trail.' };
  }
  // Never delete an invoice with payments on file - that destroys the payment
  // record. Void it instead (keeps the audit trail).
  // Scope by TOP-LEVEL businessId: the tenant guard fails closed on any
  // tenant-model query without one, and a nested `invoice: { businessId }`
  // does not count — the old shape threw TenantScopeError here and the
  // delete 500'd (Nov 20 deep test, D-5). Payment carries businessId
  // directly (required since M9).
  const paymentCount = await prisma.payment.count({
    where: { invoiceId: id, businessId },
  });
  if (paymentCount > 0) {
    return {
      error:
        'This invoice has payments recorded and can\'t be deleted. ' +
        'Void it instead to keep the payment history.',
    };
  }
  // Same for credit notes: they are financial records against the invoice.
  // CreditNote also carries businessId directly; same top-level rule.
  const creditNoteCount = await prisma.creditNote.count({
    where: { invoiceId: id, businessId },
  });
  if (creditNoteCount > 0) {
    return {
      error:
        'This invoice has credit notes on file and can\'t be deleted. ' +
        'Void it instead to keep the audit trail.',
    };
  }

  // A DRAFT has no payments and no credit notes, but it DOES have line
  // items and immutable tax-line snapshots, both onDelete: Restrict — a
  // bare prisma.invoice.delete() throws P2003 (Nov 20 deep test, D-5:
  // the delete 500'd and the client saw React #441). Delete the draft's
  // children first, in one transaction with the invoice itself.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.invoiceLineItem.deleteMany({ where: { invoiceId: id } });
      await tx.invoiceTaxLine.deleteMany({ where: { invoiceId: id } });
      await tx.invoice.delete({ where: { id, businessId } });
    });
  } catch {
    return { error: 'Could not delete this invoice. Please try again.' };
  }
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'DELETE',
      'Invoice',
      id,
      { number: invoice.number, status: invoice.status, totalCents: invoice.totalCents.toString() }
    );
  } catch (err) {
    console.error('invoices: audit write failed for deleteInvoice', { businessId, invoiceId: id, error: err });
  }
  revalidatePath('/invoices');
  revalidatePath('/dashboard');
  // Return { ok: true } instead of redirecting: a redirect() inside an
  // action driven by useActionState 500'd with React #441 on production
  // (Nov 20 deep test, D-4/D-5: the DRAFT delete confirm closed, the page
  // crashed to "Something went wrong", and the invoice was never deleted).
  // Callers navigate themselves (detail pushes to /invoices; the list
  // hides the row and relies on the revalidation above). Same reason
  // voidPayment is called directly (InvoiceActions.tsx).
  return { ok: true };
}

/**
 * Void an invoice (A7). Requires a reason (min 10 chars).
 * Only invoices with NO collected money can be voided (D4, 2026-12-17
 * tester: voiding a PAID invoice silently removed its income). Void
 * each payment first, then the invoice. The number is kept, totals are
 * excluded from reports, and the void is auditable.
 */
export async function voidInvoice(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:void'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: money mutation — OWNER/ADMIN only (DISPATCHER: no void;
  // TECHNICIAN: no money). requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const id = String(formData.get('id') ?? '');
  const reason = String(formData.get('reason') ?? '').trim();
  if (!isValidVoidReason(reason)) {
    return { error: 'Please provide a reason (at least 10 characters) for voiding this invoice.' };
  }

  const invoice = await ownedInvoice(businessId, id);
  if (!invoice) return { error: 'Invoice not found.' };
  if (invoice.status === 'DRAFT') {
    return { error: 'Draft invoices can be deleted directly - no need to void.' };
  }
  if ((invoice as { voidedAt?: Date | null }).voidedAt || invoice.status === 'VOID') {
    return { error: 'This invoice is already voided.' };
  }
  // D4: collected money blocks the void (tenant-scoped aggregate).
  const collected = await prisma.payment.aggregate({
    where: { invoiceId: id, businessId, status: 'COMPLETED' },
    _sum: { amountCents: true },
  });
  const collectedBlock = invoiceVoidCollectedBlock(
    collected._sum?.amountCents ?? BigInt(0)
  );
  if (collectedBlock) return { error: collectedBlock };

  await prisma.$transaction(async (tx) => {
    await tx.invoice.update({
      where: { id, businessId },
      // M10: status='VOID' is the single source of truth; voidedAt/voidReason
      // stay as the audit fields.
      data: { status: 'VOID', voidedAt: new Date(), voidReason: reason },
    });
    // 2026-12-15 deep test (F-1): deposit money applied to this invoice
    // returns to unapplied so the next invoice for the job can take it;
    // the allocation payment rows void with the invoice.
    const depositPayments = await tx.payment.findMany({
      where: {
        businessId,
        invoiceId: id,
        status: 'COMPLETED',
        transactionId: { startsWith: QUOTE_DEPOSIT_TX_PREFIX },
      },
      select: { id: true, amountCents: true, transactionId: true },
    });
    if (depositPayments.length > 0) {
      await releaseQuoteDepositAllocationsTx(tx, businessId, depositPayments);
      await tx.payment.updateMany({
        where: { businessId, id: { in: depositPayments.map((p) => p.id) } },
        data: { status: 'VOID', voidedAt: new Date(), voidReason: reason },
      });
    }
  });
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'MONEY_VOID',
      'Invoice',
      id,
      { status: invoice.status },
      { status: 'VOID', voidReason: reason }
    );
  } catch (err) {
    console.error('invoices: audit write failed for voidInvoice', { businessId, invoiceId: id, error: err });
  }

  // Outgoing webhook: invoice updated (voided). Best-effort.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'invoice.updated', {
      invoice_id: id,
      number: invoice.number,
      status: 'VOID',
      total: centsToDollars(invoice.totalCents),
    });
  } catch (err) {
    logger.error('invoices: invoice.updated webhook failed', { businessId, invoiceId: id, error: err });
  }

  revalidatePath('/invoices');
  revalidatePath('/dashboard');
  return { ok: true };
}

/**
 * Void a payment (A7). Requires a reason (min 10 chars).
 * Payments are never deleted - voiding keeps the audit trail.
 */
export async function voidPayment(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('payment:void'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: money mutation — OWNER/ADMIN only (DISPATCHER: no void;
  // TECHNICIAN: no money). requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const id = String(formData.get('id') ?? '');
  const reason = String(formData.get('reason') ?? '').trim();
  if (!isValidVoidReason(reason)) {
    return { error: 'Please provide a reason (at least 10 characters) for voiding this payment.' };
  }

  // Tenant guard (src/lib/tenant-guard.ts) FAILS CLOSED: Payment queries
  // MUST carry top-level where.businessId. The original
  // `where: { id, invoice: { businessId } }` (nested-only) and
  // `where: { id }` both threw TenantScopeError (surfaced as React #441).
  const payment = await prisma.payment.findFirst({
    where: { id, businessId },
    select: { id: true, voidedAt: true, status: true, invoiceId: true, amountCents: true, transactionId: true },
  });
  if (!payment) return { error: 'Payment not found.' };
  if (payment.voidedAt || payment.status === 'VOID') return { error: 'This payment is already voided.' };

  // Void the payment AND recompute the invoice's derived status in ONE
  // transaction: invoice payment status is derived from money, never set
  // directly (src/lib/invoice-status.ts). 2026-10-21 regression
  // (void-payment-totals-not-recomputed): voiding the only payment left the
  // invoice PAID with a $0 balance because the recompute was missing here.
  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id, businessId },
      // M10: status='VOID' is the single source of truth; voidedAt/voidReason
      // stay as the audit fields.
      data: { status: 'VOID', voidedAt: new Date(), voidReason: reason },
    });
    // 2026-12-15 deep test (F-1): voiding a deposit-allocation payment
    // returns that deposit money to unapplied.
    await releaseQuoteDepositAllocationsTx(tx, businessId, [payment]);
    // F1a: audit inside the tx — a failed audit write rolls the void back.
    await auditUserAction(
      tx,
      { businessId, user: { id: actorId } },
      'PAYMENT_VOID',
      'Payment',
      id,
      { status: payment.status },
      { status: 'VOID', voidReason: reason }
    );

    const invoice = await tx.invoice.findFirst({
      where: { id: payment.invoiceId, businessId },
      select: {
        totalCents: true,
        status: true,
        voidedAt: true,
        payments: { select: { amountCents: true, status: true } },
      },
    });
    // A voided invoice keeps its VOID status - never derive it back.
    // D2 (2026-11-29 deep test): a payment recorded on a voided invoice
    // before the recordPayment guard flipped its stored status to a live
    // value while voidedAt stayed set, so voiding that payment left the
    // drifted badge in place. Voiding a payment is the moment the drift
    // is repaired: a voided invoice always shows VOID again.
    if (invoice) {
      if (isVoidedInvoice(invoice)) {
        if (invoice.status !== 'VOID') {
          await tx.invoice.update({
            where: { id: payment.invoiceId, businessId },
            data: { status: 'VOID' },
          });
        }
      } else {
        const newStatus = deriveStatusFromPayments(
          invoice.totalCents,
          invoice.payments
        );
        await tx.invoice.update({
          where: { id: payment.invoiceId, businessId },
          // invoicePaidUpdate stamps paidAt exactly when the invoice becomes
          // fully paid; paidAt is never cleared (a fully-paid invoice stays
          // fully paid) - see src/lib/invoice-paid.ts.
          data: invoicePaidUpdate(newStatus),
        });
      }
    }
  });

  revalidatePath('/invoices');
  revalidatePath('/money');
  revalidatePath('/dashboard');
  return { ok: true };
}

/**
 * Create a credit note for a sent invoice (A7).
 * Used for post-send corrections instead of editing the invoice.
 */
export async function createCreditNote(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('credit-note:create'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: money mutation — OWNER/ADMIN only (DISPATCHER: no void;
  // TECHNICIAN: no money). requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const invoiceId = String(formData.get('invoiceId') ?? '');
  const reason = String(formData.get('reason') ?? '').trim();
  const amountDollars = Number(formData.get('amount') ?? 0);
  if (!invoiceId) return { error: 'Invoice is required.' };
  if (reason.length < 10) {
    return { error: 'Please provide a reason (at least 10 characters) for this credit note.' };
  }
  if (!Number.isFinite(amountDollars) || amountDollars <= 0) {
    return { error: 'Credit amount must be greater than zero.' };
  }

  const invoice = await ownedInvoice(businessId, invoiceId);
  if (!invoice) return { error: 'Invoice not found.' };

  // M4 (2026-12-27 architect): a credit note corrects a sent invoice,
  // so a voided invoice takes none, and credits can never exceed the
  // invoice total. The cap is checked in cents after dollarsToCents
  // (M6: a huge finite amount like 1e308 converts to null here, never
  // a BigInt(Infinity) 500).
  if (invoice.status === 'VOID' || invoice.voidedAt) {
    return { error: 'A voided invoice cannot take a credit note.' };
  }
  const amountCents = dollarsToCents(amountDollars);
  if (amountCents === null || amountCents <= BigInt(0)) {
    return { error: 'Credit amount must be greater than zero.' };
  }
  if (amountCents > invoice.totalCents) {
    return { error: 'Credit amount cannot be more than the invoice total.' };
  }

  // Number generated inside the same transaction as the insert (M4).
  // The invoice row lock serializes concurrent credit notes so the
  // aggregate cap below cannot be raced past the total.
  const overCap = await prisma.$transaction(async (tx) => {
    const locked = await tx.invoice.updateMany({
      where: { id: invoiceId, businessId },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) return true;
    const fresh = await tx.invoice.findFirst({
      where: { id: invoiceId, businessId },
      select: { status: true, voidedAt: true, totalCents: true },
    });
    if (!fresh || fresh.status === 'VOID' || fresh.voidedAt) return true;
    const existing = await tx.creditNote.aggregate({
      where: { businessId, invoiceId },
      _sum: { amountCents: true },
    });
    const credited = existing._sum.amountCents ?? BigInt(0);
    if (credited + amountCents > fresh.totalCents) return true;
    const number = await nextDocumentNumber(tx, businessId, 'CREDIT_NOTE');
    const note = await tx.creditNote.create({
      data: {
        number,
        invoiceId,
        businessId,
        amountCents,
        reason,
      },
    });
    await auditUserAction(
      tx,
      { businessId, user: { id: actorId } },
      'CREDIT_NOTE_CREATE',
      'CreditNote',
      note.id,
      undefined,
      { number, amountCents: note.amountCents.toString(), invoiceId }
    );
    return false;
  });
  if (overCap) {
    return {
      error: 'Credit notes for this invoice cannot add up to more than the invoice total.',
    };
  }

  revalidatePath('/invoices');
  return { ok: true };
}

/** Invoice payment status is derived from money — see src/lib/invoice-status.ts. */
function deriveStatus(totalCents: bigint, paidCents: bigint): string {
  return deriveInvoiceStatus(totalCents, paidCents);
}

/**
 * Record a payment against an invoice. Updates the invoice status from the
 * actual money received - the single source of truth for "paid or not".
 */
export async function recordPayment(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('payment:record'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: money mutation — OWNER/ADMIN only (DISPATCHER: no void;
  // TECHNICIAN: no money). requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const parsed = paymentSchema.safeParse({
    invoiceId: formData.get('invoiceId'),
    amount: formData.get('amount'),
    provider: formData.get('provider'),
    transactionId: formData.get('transactionId'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid payment details.' };
  }

  // The balance read, the overpayment guard, the payment insert, and the
  // status update run in ONE transaction — but a plain transaction does NOT
  // serialize read-check-write under Postgres Read Committed: two concurrent
  // submissions can both read the same remaining balance, both pass the
  // overpayment guard, and double-record against the invoice (proven live
  // 2026-11-06: a double-tap recorded two $10 payments). So the transaction
  // FIRST takes a row write-lock on the invoice (updateMany on the same row
  // blocks a concurrent caller until this transaction commits — the same
  // lock-then-recheck idiom scheduled-invoices.ts uses for series rows).
  // Only after the lock is held is the balance re-read, so the guard sees
  // every payment committed before it. Note the lock alone cannot stop a
  // duplicate PARTIAL payment (two $10 payments are individually valid) —
  // the client-side submit guard in InvoiceActions covers that half.
  const recorded = await prisma.$transaction(async (tx) => {
    const locked = await tx.invoice.updateMany({
      where: { id: parsed.data.invoiceId, businessId },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) return { error: 'Invoice not found.' };

    const invoice = await tx.invoice.findFirst({
      where: { id: parsed.data.invoiceId, businessId },
      include: {
        payments: { select: { amountCents: true, status: true } },
        business: { select: { currency: true } },
      },
    });
    if (!invoice) return { error: 'Invoice not found.' };

    // D1 (2026-11-29 deep test): a voided invoice never accepts a payment.
    // Before this guard, recording a payment here flipped the stored
    // status VOID -> PARTIALLY PAID/PAID while the void flag persisted, so
    // the badge showed a live status on a voided invoice (and the money
    // counted in "Collected"). The lock above already serializes this
    // check with the balance read.
    if (isVoidedInvoice(invoice)) {
      return { error: 'This invoice is voided. Payments cannot be recorded against a voided invoice.' };
    }

    // Voided (and other non-COMPLETED) payments are not money: after a void,
    // the replacement payment must not be rejected as "already paid in full"
    // (2026-10-21).
    const alreadyPaidCents = sumMoneyPayments(invoice.payments);
    const remainingCents = invoice.totalCents - alreadyPaidCents;
    if (remainingCents <= BigInt(0)) {
      return { error: 'This invoice is already paid in full.' };
    }
    const amountCents = dollarsToCents(parsed.data.amount) ?? BigInt(0);
    if (amountCents > remainingCents) {
      return {
        error: `Amount exceeds the remaining balance of ${formatCents(remainingCents, invoice.business.currency)}.`,
      };
    }

    const payment = await tx.payment.create({
      data: {
        amountCents,
        provider: parsed.data.provider,
        transactionId: parsed.data.transactionId || null,
        status: 'COMPLETED',
        invoiceId: invoice.id,
        businessId,
      },
    });

    const newPaidCents = alreadyPaidCents + payment.amountCents;
    const newStatus = deriveStatus(invoice.totalCents, newPaidCents);
    await tx.invoice.update({
      where: { id: invoice.id, businessId },
      // invoicePaidUpdate stamps paidAt exactly when the invoice becomes
      // fully paid - required by paidAt-filtered revenue reporting.
      data: invoicePaidUpdate(newStatus),
    });
    // F1a: audit inside the tx — a failed audit write rolls the payment back.
    await auditUserAction(
      tx,
      { businessId, user: { id: actorId } },
      'PAYMENT_RECORD',
      'Payment',
      payment.id,
      undefined,
      {
        amountCents: payment.amountCents.toString(),
        provider: payment.provider,
        invoiceId: invoice.id,
        newStatus,
      }
    );

    return { payment, newStatus, invoice };
  });

  if ('error' in recorded) return { error: recorded.error };
  const { payment, newStatus, invoice } = recorded;

  // Outgoing webhooks: payment recorded (+ invoice paid when fully paid).
  // Best-effort - never fails the payment recording.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'payment.recorded', {
      payment_id: payment.id,
      invoice_id: invoice.id,
      amount: centsToDollars(payment.amountCents),
      provider: payment.provider,
    });
    if (newStatus === 'PAID') {
      await emitWebhookEvent(businessId, 'invoice.paid', {
        invoice_id: invoice.id,
        number: invoice.number,
        total: centsToDollars(invoice.totalCents),
      });
    }
    // Push notification: money in. Best-effort, bilingual copy.
    const { pushToBusiness } = await import('@/lib/webpush');
    await pushToBusiness(businessId, {
      title: 'Payment received · Paiement reçu',
      body: `${formatCents(payment.amountCents, invoice.business.currency)} - ${invoice.number}`,
      url: `/invoices/${invoice.id}`,
      tag: `payment-${payment.id}`,
    });
  } catch (err) {
    logger.error('invoices: payment webhooks failed', { businessId, invoiceId: invoice.id, error: err });
  }

  // F10: event-driven payment notification (flag + preferences checked inside).
  // Same dedupeKey as the sync builder so the periodic sync never duplicates it.
  try {
    const { notifyEvent } = await import('@/lib/f10-notify');
    const { centsToDollars } = await import('@/lib/money');
    const payer = await prisma.invoice.findFirst({
      where: { id: invoice.id, businessId },
      select: { customer: { select: { name: true } } },
    });
    await notifyEvent(businessId, {
      type: 'payment_recorded',
      dedupeKey: `payment_recorded:${payment.id}`,
      href: `/invoices/${invoice.id}`,
      data: {
        amount: String(centsToDollars(payment.amountCents)),
        number: invoice.number,
        customer: payer?.customer.name ?? '',
      },
      entityType: 'PAYMENT',
      entityId: payment.id,
    });
  } catch {
    // Best-effort: the payment itself was already recorded.
  }

  revalidatePath('/invoices');
  revalidatePath(`/invoices/${invoice.id}`);
  revalidatePath('/dashboard');
  return { ok: true, id: payment.id };
}

/* ------------------------------------------------------------------ */
/* Public share links (revocable, expirable tokens)                    */
/* ------------------------------------------------------------------ */

export type ShareLinkState = {
  id: string;
  // Always null for an existing link: only the hash is stored, so the
  // raw URL is shown once at create/regenerate time (defect 4 fix).
  token: string | null;
  expiresAt: string | null; // YYYY-MM-DD or null
} | null;

/** Parse an optional YYYY-MM-DD expiry. 'invalid' when in the past. */
function parseExpiryInput(
  raw: FormDataEntryValue | null
): Date | null | 'invalid' {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'invalid';
  const d = new Date(`${s}T23:59:59`);
  if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) return 'invalid';
  return d;
}

/** Current usable share token for an invoice, for the detail-page UI. */
export async function getInvoiceShareState(
  invoiceId: string
): Promise<ShareLinkState> {
  const { businessId } = await requireAuth();
  const rec = await getActiveShareToken(businessId, 'INVOICE', { invoiceId });
  return shareLinkStateFromRecord(rec);
}

/**
 * Create (or regenerate) the public share link for an invoice.
 * Regenerating revokes the previous token immediately.
 */
export async function regenerateInvoiceShareLink(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult & { token?: string; tokenId?: string }> {
  const limited = await checkLimit(await clientKey('invoice:share'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const invoiceId = String(formData.get('invoiceId') ?? '');
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, businessId },
    select: { id: true },
  });
  if (!invoice) return { error: 'Invoice not found.' };

  const expiresAt = parseExpiryInput(formData.get('expiresAt'));
  if (expiresAt === 'invalid') {
    return { error: 'Expiry date must be a valid future date.' };
  }

  const rec = await issueShareToken(businessId, 'INVOICE', { invoiceId }, expiresAt);
  revalidatePath(`/invoices/${invoiceId}`);
  return { ok: true, token: rec.token, tokenId: rec.id };
}

/** Revoke the invoice's share link(s). The public URL stops working at once. */
export async function revokeInvoiceShareLink(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:share'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const invoiceId = String(formData.get('invoiceId') ?? '');
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, businessId },
    select: { id: true },
  });
  if (!invoice) return { error: 'Invoice not found.' };

  await revokeShareTokens(businessId, 'INVOICE', { invoiceId });
  revalidatePath(`/invoices/${invoiceId}`);
  return { ok: true };
}

/**
 * Pro-initiated "send invoice to customer" via email.
 *
 * Ensures the invoice has a usable public payment link (/i/[token]), emails
 * it to the customer (bilingual body), and stamps sentAt - but ONLY when the
 * email actually sends. Note: invoice `status` stays payment-oriented
 * (UNPAID / PARTIALLY PAID / PAID); `sentAt` is the honest "was emailed"
 * signal, not a fake status.
 */
export async function sendInvoiceEmail(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:send-email'));
  if (limited) return limited;

  let businessId: string;
  let actorId: string;
  try {
    const auth = await requireAuth();
    businessId = auth.businessId;
    actorId = auth.user.id;
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const invoice = await ownedInvoice(businessId, id);
  if (!invoice) return { error: 'Invoice not found.' };

  const toEmail = (invoice.customer.email ?? '').trim();
  if (!toEmail) {
    return {
      error:
        'This customer has no email address. Add one to the customer record first - or use the WhatsApp / SMS buttons on this page instead.',
    };
  }

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { name: true, currency: true },
  });
  const businessName = business?.name ?? 'Your pro';
  const currency = business?.currency ?? 'CAD';

  // Ensure a usable public payment link for the email.
  // F1: Tokens are stored hashed, so we cannot reuse an existing token's
  // raw value. Issue a fresh token (revokes the old one); the email carries
  // the new link.
  const rec = await issueShareToken(businessId, 'INVOICE', { invoiceId: id }, null);
  const token = rec.token;
  const base = await appBaseUrl();
  if (!base) {
    return { error: 'Could not build the invoice link. Please try again.' };
  }
  const link = `${base}/i/${token}`;

  const total = formatCents(invoice.totalCents, currency);
  const tpl = invoiceEmail({
    customerName: invoice.customer.name,
    businessName,
    invoiceNumber: invoice.number,
    total,
    link,
  });

  const sent = await sendPlatformEmail(toEmail, tpl.subject, tpl.text, {
    fromName: `${businessName} via EveryJob`,
    htmlBody: tpl.html,
  });
  if (!sent.ok) {
    return {
      error: sent.notConfigured
        ? 'Email is not configured yet - the workspace owner needs to add RESEND_API_KEY. The WhatsApp / SMS buttons on this page still work.'
        : `Email could not be sent (${sent.error ?? 'unknown error'}). Nothing was marked as sent.`,
    };
  }

  await prisma.invoice.update({
    where: { id, businessId },
    data: {
      sentAt: new Date(),
      // M10: stamp the net-30 due date on send if it isn't set yet.
      ...(invoice.dueAt
        ? {}
        : { dueAt: invoiceDueAt(new Date(), await businessTimeZone(businessId)) }),
    },
  });
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'INVOICE_SEND',
      'Invoice',
      id,
      { sentAt: invoice.sentAt?.toISOString() ?? null },
      { sentAt: new Date().toISOString() }
    );
  } catch (err) {
    console.error('invoices: audit write failed for sendInvoiceEmail', { businessId, invoiceId: id, error: err });
  }
  revalidatePath('/invoices');
  revalidatePath(`/invoices/${id}`);
  return { ok: true };
}

/** Set or clear the expiry date of the invoice's current share token. */
export async function setInvoiceShareLinkExpiry(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('invoice:share'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const tokenId = String(formData.get('tokenId') ?? '');
  const expiresAt = parseExpiryInput(formData.get('expiresAt'));
  if (expiresAt === 'invalid') {
    return { error: 'Expiry date must be a valid future date.' };
  }

  const rec = await setShareTokenExpiry(businessId, tokenId, expiresAt);
  if (!rec) return { error: 'Share link not found.' };
  revalidatePath('/invoices');
  return { ok: true };
}
