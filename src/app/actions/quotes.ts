'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { auditUserAction } from '@/lib/audit';
import { requireMembership } from '@/lib/membership';
import { quoteSchema, QUOTE_STATUSES } from '@/lib/validations';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { dollarsToCents, centsToDollars, formatCents, MAX_MONEY_AMOUNT } from '@/lib/money';
import { nextDocumentNumber } from '@/lib/numbering';
import { getTaxConfig, type TaxConfig, type TaxLine } from '@/lib/tax';
import {
  parseStoredTaxSelection,
  resolveQuoteTaxSelection,
} from '@/lib/tax-select';
import { QUOTE_TRANSITIONS } from '@/lib/quote-status';
import { expiryEndOfDay, isQuoteExpired, isValidDateKey } from '@/lib/quote-expiry';
import {
  computeQuoteTotals,
  quoteAddonTaxes,
  quoteAgreedTotal,
  quoteDisplayTax,
  quoteTotalWithAddons,
  type DiscountType,
} from '@/lib/quote-totals';
import { parseDiscountForm } from '@/lib/discount';
import { parseDepositAmount, quoteDepositBlock, quoteDepositBlockError } from '@/lib/quote-deposit';
import {
  getActiveShareToken,
  shareLinkStateFromRecord,
  issueShareToken,
  revokeShareTokens,
  setShareTokenExpiry,
  resolveShareToken,
} from '@/lib/share';
import { convertedJobDetails, convertedJobNotesPrefix } from '@/lib/quotes';
import { attachAutoChecklistsBestEffort } from '@/lib/checklist-auto-attach';
import { sendPlatformEmail } from '@/lib/messaging/platform-email';
import { quoteEmail } from '@/lib/messaging/email-templates';
import { appBaseUrl } from '@/lib/app-url';
import { logger } from '@/lib/logger';

export type ActionResult = { error?: string; ok?: boolean; id?: string };

/**
 * Resolve the tax lines for a quote from the builder's single tax Select,
 * plus the selection to persist on the quote (m37: the detail/portal pages
 * display the stored selection instead of backing the business region's
 * rate out of the total). A valid submitted taxType + taxRate wins
 * (rebuilt through splitStoredTax so multi-tax provinces break down
 * exactly like the form preview); anything missing or invalid falls back
 * to the business's region settings, and an unregistered business quotes
 * no tax at all. The server recomputes all money through calcTax either
 * way - client math is never trusted for the stored total.
 */
function quoteTaxesFromForm(
  formData: FormData,
  taxConfig: TaxConfig,
  registered: boolean,
  stored: { taxType: string; taxRate: number } | null = null
): { taxes: TaxLine[]; selection: { taxType: string; taxRate: number } | null } {
  // M2 + stored-tax preservation live in resolveQuoteTaxSelection: an
  // unregistered business quotes no tax whatever the form posts, EXCEPT
  // a quote that already carries stored tax (created while registered)
  // keeps that exact selection on an items edit — the editor posts no
  // tax fields while unregistered, and falling back to the business
  // region rewrote QC GST+QST quotes to Ontario HST (2026-12-12
  // architect defect 2).
  return resolveQuoteTaxSelection({
    registered,
    posted: parseStoredTaxSelection(formData.get('taxType'), formData.get('taxRate')),
    stored,
    taxConfig,
  });
}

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

/** Agreed total (base + selected add-ons + tax) for an owned quote row. */
function agreedTotalFor(quote: {
  totalCents: bigint; taxType: string | null; taxRate: number | null;
  business: { regionCode: string | null; taxRegion: string | null; gstHstRegistered: boolean };
  addons: { priceCents: bigint; selected: boolean }[];
}): number {
  return quoteAgreedTotal(
    centsToDollars(quote.totalCents), quote.taxType, quote.taxRate,
    quote.business.gstHstRegistered,
    getTaxConfig(quote.business.regionCode, quote.business.taxRegion).taxes,
    quote.addons.map((a) => ({ price: centsToDollars(a.priceCents), selected: a.selected }))
  );
}

async function ownedQuote(businessId: string, id: string) {
  return prisma.quote.findFirst({
    where: { id, businessId },
    include: {
      customer: true,
      addons: { select: { priceCents: true, selected: true } },
      business: {
        select: { regionCode: true, taxRegion: true, gstHstRegistered: true },
      },
    },
  });
}

/** Business timezone, defaulting to Toronto (mirrors invoices.ts). */
async function businessTimeZone(businessId: string): Promise<string> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { timezone: true },
  });
  return business?.timezone || 'America/Toronto';
}

/**
 * Create a quote. Line items come in as JSON; the server recomputes the
 * subtotal and adds tax from the business's region settings (never trusts
 * client math), so the stored total is tax-inclusive.
 */
export async function createQuote(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:create'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const { items, error: itemsError } = parseLineItems(
    formData.get('itemsJson') as string | null
  );
  if (itemsError || !items) return { error: itemsError ?? 'Invalid line items.' };

  // Discount comes from the form; anything invalid is a hard error.
  const discount = parseDiscountForm(formData);
  if (discount.error) return { error: discount.error };
  // Server-side money math - the single source of truth. Discount applies
  // before tax (tax comes from the business's region settings), so the
  // stored total is tax-inclusive on the discounted amount.
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { regionCode: true, taxRegion: true, timezone: true, gstHstRegistered: true },
  });
  const taxConfig = getTaxConfig(business?.regionCode, business?.taxRegion);
  // m37: persist the selection the quote was built with, so the detail /
  // portal pages display the tax actually charged.
  const { taxes: quoteTaxes, selection: taxSelection } = quoteTaxesFromForm(
    formData,
    taxConfig,
    business?.gstHstRegistered ?? false
  );
  const totals = computeQuoteTotals(
    items.map((i) => ({ qty: i.qty, unitPrice: i.rate })),
    discount,
    quoteTaxes
  );
  const total = totals.total;

  // Slice 5: optional validity date. Blank = no expiry. Stored as
  // end-of-day in the business timezone ("valid until Nov 15" means
  // THROUGH Nov 15).
  let expiresAt: Date | null = null;
  const validUntilRaw = String(formData.get('validUntil') ?? '').trim();
  if (validUntilRaw) {
    if (!isValidDateKey(validUntilRaw)) {
      return { error: 'Invalid expiry date.' };
    }
    expiresAt = expiryEndOfDay(validUntilRaw, business?.timezone);
  }

  // Optional deposit request - validated against the server-computed total.
  // Blank means no deposit (stored as null).
  const deposit = parseDepositAmount(formData.get('depositAmount') as string | null, total);
  if (deposit.error) return { error: deposit.error };

  const parsed = quoteSchema.safeParse({
    title: formData.get('title'),
    customerId: formData.get('customerId'),
    total,
    status: 'DRAFT',
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid quote details.' };
  }

  // Verify the customer belongs to this business.
  const customer = await prisma.customer.findFirst({
    where: { id: parsed.data.customerId, businessId },
    select: { id: true },
  });
  if (!customer) return { error: 'Customer not found.' };

  // The quote and its line items are created atomically; `position` is the
  // display order on the detail page.
  const quote = await prisma.$transaction(async (tx) => {
    // Number generated inside the same transaction as the insert (M4).
    const number = await nextDocumentNumber(tx, businessId, 'QUOTE');
    const q = await tx.quote.create({
      data: {
        number,
        title: parsed.data.title,
        totalCents: dollarsToCents(total) ?? BigInt(0),
        discountType: discount.type,
        discountValue: discount.value,
        discountValueCents:
          discount.type === 'AMOUNT' ? dollarsToCents(discount.value) : null,
        depositAmountCents: dollarsToCents(deposit.amount),
        expiresAt,
        status: 'DRAFT',
        customerId: customer.id,
        businessId,
        taxType: taxSelection?.taxType ?? null,
        taxRate: taxSelection?.taxRate ?? null,
      },
    });
    await tx.quoteLineItem.createMany({
      data: items.map((item, index) => ({
        quoteId: q.id,
        description: item.desc,
        qty: item.qty,
        unitPriceCents: dollarsToCents(item.rate) ?? BigInt(0),
        unitCostCents:
          item.cost == null ? null : (dollarsToCents(item.cost) ?? BigInt(0)),
        position: index,
      })),
    });
    return q;
  });

  revalidatePath('/quotes');
  // Outgoing webhook: quote created. Best-effort - never fails creation.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'quote.created', {
      quote_id: quote.id,
      number: quote.number,
      title: quote.title,
      customer_id: quote.customerId,
      status: quote.status,
      total: centsToDollars(quote.totalCents),
    });
  } catch (err) {
    logger.error('quotes: quote.created webhook failed', { businessId, quoteId: quote.id, error: err });
  }
  redirect(`/quotes/${quote.id}`);
}

/**
 * Replace a DRAFT quote's line items and discount. Only drafts are editable -
 * once a quote moves (SENT/APPROVED/…), its items are a record of what was
 * quoted. The total is recomputed server-side from the new items.
 */
export async function updateQuoteItems(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:items'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const quote = await ownedQuote(businessId, id);
  if (!quote) return { error: 'Quote not found.' };
  if (quote.status !== 'DRAFT') {
    return { error: 'Only draft quotes can be edited.' };
  }

  const { items, error: itemsError } = parseLineItems(
    formData.get('itemsJson') as string | null
  );
  if (itemsError || !items) return { error: itemsError ?? 'Invalid line items.' };

  const discount = parseDiscountForm(formData);
  if (discount.error) return { error: discount.error };

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { regionCode: true, taxRegion: true, gstHstRegistered: true },
  });
  const taxConfig = getTaxConfig(business?.regionCode, business?.taxRegion);
  // m37: the editor posts the tax selection with the items, so saving an
  // edit no longer silently recomputes from the business default and
  // reverts a QC-taxed quote to Ontario HST. Persist it with the new total.
  // A draft that already carries stored tax keeps it even if the business
  // has since deregistered (quoteTaxApplies): the total was built
  // tax-inclusive, so an items edit while GST is off must not silently
  // strip the tax and rewrite the agreed price (2026-12-10 morning QA).
  const { taxes: quoteTaxes, selection: taxSelection } = quoteTaxesFromForm(
    formData,
    taxConfig,
    business?.gstHstRegistered ?? false,
    parseStoredTaxSelection(quote.taxType, quote.taxRate)
  );
  const totals = computeQuoteTotals(
    items.map((i) => ({ qty: i.qty, unitPrice: i.rate })),
    discount,
    quoteTaxes
  );
  // P2-4 aggregate cap: per-line caps multiply past $10M on edit.
  if (!Number.isFinite(totals.total) || totals.total > MAX_MONEY_AMOUNT) {
    return { error: 'Quote total must be $10,000,000 or less.' };
  }

  await prisma.$transaction([
    prisma.quoteLineItem.deleteMany({ where: { quoteId: id } }),
    prisma.quoteLineItem.createMany({
      data: items.map((item, index) => ({
        quoteId: id,
        description: item.desc,
        qty: item.qty,
        unitPriceCents: dollarsToCents(item.rate) ?? BigInt(0),
        unitCostCents:
          item.cost == null ? null : (dollarsToCents(item.cost) ?? BigInt(0)),
        position: index,
      })),
    }),
    prisma.quote.update({
      where: { id, businessId },
      data: {
        discountType: discount.type,
        discountValue: discount.value,
        discountValueCents:
          discount.type === 'AMOUNT' ? dollarsToCents(discount.value) : null,
        totalCents: dollarsToCents(totals.total) ?? BigInt(0),
        taxType: taxSelection?.taxType ?? null,
        taxRate: taxSelection?.taxRate ?? null,
      },
    }),
  ]);

  revalidatePath(`/quotes/${id}`);
  return { ok: true };
}

/**
 * Slice 4: quote templates. A template is a reusable line package owned by
 * one business. Applying one COPIES its lines into a new quote — a template
 * edit never rewrites quotes already built from it.
 */
const templateSchema = z.object({
  name: z.string().trim().min(1, 'Template name is required').max(100),
});

async function ownedTemplate(businessId: string, id: string) {
  return prisma.quoteTemplate.findFirst({
    where: { id, businessId },
    include: { items: { orderBy: { position: 'asc' } } },
  });
}

export async function createQuoteTemplate(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote-template:create'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const parsed = templateSchema.safeParse({ name: formData.get('name') });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid template name.' };
  }
  const { items, error: itemsError } = parseLineItems(
    formData.get('itemsJson') as string | null
  );
  if (itemsError || !items) return { error: itemsError ?? 'Invalid line items.' };

  await prisma.quoteTemplate.create({
    data: {
      name: parsed.data.name,
      businessId,
      items: {
        create: items.map((item, index) => ({
          description: item.desc,
          qty: item.qty,
          unitPriceCents: dollarsToCents(item.rate) ?? BigInt(0),
          unitCostCents:
            item.cost == null ? null : (dollarsToCents(item.cost) ?? BigInt(0)),
          position: index,
        })),
      },
    },
  });

  revalidatePath('/quotes/templates');
  revalidatePath('/quotes/new');
  redirect('/quotes/templates');
}

export async function updateQuoteTemplate(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote-template:update'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const template = await ownedTemplate(businessId, id);
  if (!template) return { error: 'Template not found.' };

  const parsed = templateSchema.safeParse({ name: formData.get('name') });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid template name.' };
  }
  const { items, error: itemsError } = parseLineItems(
    formData.get('itemsJson') as string | null
  );
  if (itemsError || !items) return { error: itemsError ?? 'Invalid line items.' };

  await prisma.$transaction([
    prisma.quoteTemplateItem.deleteMany({ where: { templateId: id } }),
    prisma.quoteTemplateItem.createMany({
      data: items.map((item, index) => ({
        templateId: id,
        description: item.desc,
        qty: item.qty,
        unitPriceCents: dollarsToCents(item.rate) ?? BigInt(0),
        unitCostCents:
          item.cost == null ? null : (dollarsToCents(item.cost) ?? BigInt(0)),
        position: index,
      })),
    }),
    prisma.quoteTemplate.update({
      where: { id, businessId },
      data: { name: parsed.data.name },
    }),
  ]);

  revalidatePath('/quotes/templates');
  revalidatePath('/quotes/new');
  redirect('/quotes/templates');
}

export async function deleteQuoteTemplate(id: string): Promise<ActionResult> {
  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const template = await ownedTemplate(businessId, id);
  if (!template) return { error: 'Template not found.' };

  await prisma.quoteTemplate.delete({ where: { id, businessId } });
  revalidatePath('/quotes/templates');
  revalidatePath('/quotes/new');
  return { ok: true };
}

const MANUAL_DEPOSIT_PROVIDERS = ['INTERAC', 'CASH', 'CHEQUE'] as const;

/**
 * Record a deposit the owner collected outside EveryJob (Interac e-Transfer,
 * cash, cheque). This is record-keeping only - no money moves through
 * EveryJob. STRIPE can never be used here; Stripe card collection lives in
 * Track 9's flow and records COMPLETED rows via its own action.
 */
export async function recordQuoteDeposit(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:deposit-record'));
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
  // B-8: money mutation — OWNER/ADMIN only. requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const quoteId = String(formData.get('quoteId') ?? '');
  const quote = await ownedQuote(businessId, quoteId);
  if (!quote) return { error: 'Quote not found.' };
  // D1 (2026-12-17 tester): declined / expired quotes take no deposits.
  const depositBlock = quoteDepositBlock(quote);
  if (depositBlock) return { error: quoteDepositBlockError(depositBlock) };

  const amount = Math.round(Number(formData.get('amount')) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: 'Enter an amount greater than 0.' };
  }
  // Cap cumulative deposits at the AGREED total (base + selected
  // add-ons + tax, 2026-12-23 tester Leg B) - a single-deposit check
  // alone would let two 60% deposits over-collect on the same quote,
  // and the base-only cap rejected deposits the client actually owes.
  const agreedTotalCents =
    dollarsToCents(
      quoteAgreedTotal(
        centsToDollars(quote.totalCents),
        quote.taxType,
        quote.taxRate,
        quote.business.gstHstRegistered,
        getTaxConfig(quote.business.regionCode, quote.business.taxRegion).taxes,
        quote.addons.map((a) => ({
          price: centsToDollars(a.priceCents),
          selected: a.selected,
        }))
      )
    ) ?? quote.totalCents;
  const existing = await prisma.quoteDeposit.aggregate({
    where: { quoteId, businessId, status: 'COMPLETED' },
    _sum: { amountCents: true },
  });
  const alreadyPaidCents = existing._sum?.amountCents ?? BigInt(0);
  const amountCents = dollarsToCents(amount) ?? BigInt(0);
  if (alreadyPaidCents + amountCents > agreedTotalCents) {
    const remainingCents = agreedTotalCents - alreadyPaidCents;
    return {
      error:
        remainingCents > BigInt(0)
          ? `Only ${formatCents(remainingCents, null)} remains on this quote.`
          : 'This quote is already fully paid by deposits.',
    };
  }

  const provider = String(formData.get('provider') ?? '').trim().toUpperCase();
  if (!(MANUAL_DEPOSIT_PROVIDERS as readonly string[]).includes(provider)) {
    return { error: 'Choose a valid payment method.' };
  }

  const noteRaw = String(formData.get('note') ?? '').trim();
  if (noteRaw.length > 500) {
    return { error: 'Notes are too long (max 500 characters).' };
  }

  const deposit = await prisma.quoteDeposit.create({
    data: {
      quoteId,
      businessId,
      amountCents,
      provider,
      status: 'COMPLETED',
      note: noteRaw ? noteRaw : null,
    },
  });
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'PAYMENT_RECORD',
      'QuoteDeposit',
      deposit.id,
      undefined,
      { amountCents: deposit.amountCents.toString(), provider, quoteId }
    );
  } catch (err) {
    console.error('quotes: audit write failed for recordQuoteDeposit', { businessId, error: err });
  }

  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true };
}

/** Move a quote through DRAFT → SENT → APPROVED / DECLINED. */
export async function updateQuoteStatus(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:status'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const status = String(formData.get('status') ?? '');
  if (!QUOTE_STATUSES.includes(status as (typeof QUOTE_STATUSES)[number])) {
    return { error: 'Invalid status.' };
  }

  const quote = await ownedQuote(businessId, id);
  if (!quote) return { error: 'Quote not found.' };

  const allowed = QUOTE_TRANSITIONS[quote.status] ?? [];
  if (!allowed.includes(status)) {
    return { error: `Can't move quote from ${quote.status} to ${status}.` };
  }

  // Slice 5: sending an already-expired quote is blocked — the pro picks
  // a new valid-until date first. Other transitions don't care.
  if (
    status === 'SENT' &&
    quote.expiresAt &&
    quote.expiresAt.getTime() < Date.now()
  ) {
    return {
      error:
        'This quote has already expired. Pick a new valid-until date before sending.',
    };
  }

  // P2-5 claim: conditional on the status we read, so a concurrent
  // APPROVED + DECLINED race has exactly one winner and only the
  // winner notifies/emits (mirrors the portal decision claim).
  const claim = await prisma.quote.updateMany({
    where: { id, businessId, status: quote.status },
    data: { status },
  });
  if (claim.count === 0) {
    return { error: 'This quote was just updated. Refresh and try again.' };
  }
  const agreedTotal = status === 'APPROVED' ? agreedTotalFor(quote) : centsToDollars(quote.totalCents);

  // F10: event-driven quote decision notification (flag + preferences checked inside).
  if (status === 'APPROVED' || status === 'DECLINED') {
    try {
      const { notifyEvent } = await import('@/lib/f10-notify');
      await notifyEvent(businessId, {
        type: status === 'APPROVED' ? 'quote_accepted' : 'quote_declined',
        dedupeKey: `quote_decision:${id}:${status}`,
        href: `/quotes/${id}`,
        data: {
          number: quote.number,
          customer: quote.customer.name,
          amount: String(agreedTotal),
        },
        entityType: 'QUOTE',
        entityId: id,
      });
    } catch {
      // Best-effort: the status change already succeeded.
    }
  }

  // Outgoing webhooks: quote sent / approved. Best-effort - the status
  // change already succeeded.
  if (status === 'SENT' || status === 'APPROVED' || status === 'DECLINED') {
    try {
      const { emitWebhookEvent } = await import('@/lib/webhooks');
      await emitWebhookEvent(businessId, status === 'SENT' ? 'quote.sent' : status === 'APPROVED' ? 'quote.approved' : 'quote.declined', {
        quote_id: id,
        number: quote.number,
        title: quote.title,
        customer_id: quote.customerId,
        status,
        total: agreedTotal,
      });
    } catch (err) {
      logger.error('quotes: quote status webhook failed', { businessId, quoteId: id, error: err });
    }
  }

  revalidatePath('/quotes');
  revalidatePath(`/quotes/${id}`);
  return { ok: true };
}

export async function updateQuoteExpiry(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:expiry'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const quote = await ownedQuote(businessId, id);
  if (!quote) return { error: 'Quote not found.' };
  if (quote.status !== 'DRAFT' && quote.status !== 'SENT') {
    return { error: 'Only draft or sent quotes can change expiry.' };
  }

  // Blank clears the expiry (no expiry). A past date is allowed — that
  // is how the pro retracts a sent quote's validity.
  const raw = String(formData.get('validUntil') ?? '').trim();
  let expiresAt: Date | null = null;
  if (raw) {
    if (!isValidDateKey(raw)) {
      return { error: 'Invalid expiry date.' };
    }
    expiresAt = expiryEndOfDay(raw, await businessTimeZone(businessId));
  }

  await prisma.quote.update({ where: { id, businessId }, data: { expiresAt } });
  revalidatePath(`/quotes/${id}`);
  revalidatePath('/quotes');
  return { ok: true };
}

/**
 * Pro-initiated "send quote to customer" via email.
 *
 * Ensures the quote has a usable public portal link (/q/[token]), emails it
 * to the customer (bilingual body), and marks the quote SENT - but ONLY when
 * the email actually sends. A missing RESEND_API_KEY or a failed send
 * returns an honest error and the quote stays DRAFT.
 */
export async function sendQuoteEmail(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:send-email'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const quote = await ownedQuote(businessId, id);
  if (!quote) return { error: 'Quote not found.' };
  if (quote.status !== 'DRAFT' && quote.status !== 'SENT') {
    return { error: 'Only draft or sent quotes can be emailed.' };
  }

  // Slice 5: emailing a DRAFT marks it SENT, so the send gate applies
  // here too — an expired draft must not go out.
  if (
    quote.status === 'DRAFT' &&
    quote.expiresAt &&
    quote.expiresAt.getTime() < Date.now()
  ) {
    return {
      error:
        'This quote has already expired. Pick a new valid-until date before sending.',
    };
  }

  const toEmail = (quote.customer.email ?? '').trim();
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

  // Ensure a usable public portal link for the email.
  // F1: Tokens are stored hashed, so we cannot reuse an existing token's
  // raw value. Issue a fresh token (revokes the old one); the email carries
  // the new link.
  const rec = await issueShareToken(businessId, 'QUOTE', { quoteId: id }, null);
  const token = rec.token;
  const base = await appBaseUrl();
  if (!base) {
    return { error: 'Could not build the quote link. Please try again.' };
  }
  const link = `${base}/q/${token}`;

  const total = formatCents(quote.totalCents, currency);
  const tpl = quoteEmail({
    customerName: quote.customer.name,
    businessName,
    quoteNumber: quote.number,
    quoteTitle: quote.title,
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
        : `Email could not be sent (${sent.error ?? 'unknown error'}). The quote is still a draft.`,
    };
  }

  if (quote.status === 'DRAFT') {
    const claim = await prisma.quote.updateMany({
      where: { id, businessId, status: 'DRAFT' },
      data: { status: 'SENT' },
    });
    if (claim.count === 0) {
      revalidatePath('/quotes');
      revalidatePath(`/quotes/${id}`);
      return { ok: true };
    }
    // Outgoing webhook: quote sent (first send only - re-sending an
    // already-SENT quote does not re-emit). Best-effort.
    try {
      const { emitWebhookEvent } = await import('@/lib/webhooks');
      await emitWebhookEvent(businessId, 'quote.sent', {
        quote_id: id,
        number: quote.number,
        title: quote.title,
        customer_id: quote.customerId,
        status: 'SENT',
        total: centsToDollars(quote.totalCents),
      });
    } catch (err) {
      logger.error('quotes: quote.sent webhook failed', { businessId, quoteId: id, error: err });
    }
  }
  revalidatePath('/quotes');
  revalidatePath(`/quotes/${id}`);
  return { ok: true };
}

/** Convert an APPROVED quote into a scheduled job. */
export async function convertQuoteToJob(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:convert'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const quote = await prisma.quote.findFirst({
    where: { id, businessId },
    include: {
      customer: true,
      business: {
        select: { gstHstRegistered: true, regionCode: true, taxRegion: true },
      },
      lineItems: { select: { qty: true, unitPriceCents: true } },
      addons: { select: { title: true, priceCents: true, selected: true } },
    },
  });
  if (!quote) return { error: 'Quote not found.' };
  if (quote.status !== 'APPROVED') {
    return { error: 'Only approved quotes can be converted to jobs.' };
  }

  // Duplicate-conversion guard (2026-10-19 morning QA): a converted quote
  // keeps its APPROVED status, so "Convert to job" stays mounted and a
  // second click silently created a duplicate job (Q-0001 -> 2 jobs).
  // The job carries the canonical notes marker from convertedJobDetails,
  // and quote numbers are unique per business, so a marker hit means this
  // quote was already converted. Returning the existing job id lets the
  // caller link to it instead of erroring blindly.
  const existingJob = await prisma.job.findFirst({
    where: {
      businessId,
      notes: { startsWith: convertedJobNotesPrefix(quote.number) },
    },
    select: { id: true },
  });
  if (existingJob) {
    return {
      error: 'This quote has already been converted to a job.',
      id: existingJob.id,
    };
  }

  // The job price must be PRE-TAX and POST-DISCOUNT: every downstream
  // invoicing path (batch invoices, milestone invoices) treats job.price as
  // the subtotal and adds the business tax on top. Passing the tax-inclusive
  // quote total here used to double-tax the client (2026-09-28 QA:
  // $111.87 → $126.41). `.taxable` is subtotal minus discount (pre-tax);
  // `.subtotal` is pre-discount and would silently drop the discount.
  // The client-approved tax-inclusive total is preserved in the job notes.
  const preTax = computeQuoteTotals(
    quote.lineItems.map((i) => ({ qty: i.qty, unitPrice: centsToDollars(i.unitPriceCents) })),
    { type: quote.discountType as DiscountType, value: quote.discountValue },
    []
  ).taxable;
  // The agreed total preserved in the notes is what the client approved
  // on the portal: tax-inclusive base + selected add-ons + tax on those
  // add-ons at the quote's tax treatment (add-on prices are pre-tax,
  // and invoicing taxes the whole converted job price).
  const addonInputs = quote.addons.map((a) => ({
    title: a.title,
    price: centsToDollars(a.priceCents),
    selected: a.selected,
  }));
  // Tax once on (pre-tax base + selected add-ons) so the agreed total
  // in the job notes equals the eventual invoice to the cent (QC
  // $137.97, not $137.98 — 2026-12-17 tester D3). Legacy quotes with
  // no line items have no exact preTax; fall back to the stored total
  // when nothing is selected, else the backed-out taxable.
  const agreedTotal = addonInputs.some((a) => a.selected)
    ? quoteTotalWithAddons(
        quote.lineItems.length > 0
          ? preTax
          : quoteDisplayTax(
              centsToDollars(quote.totalCents),
              quoteAddonTaxes(
                quote.business.gstHstRegistered,
                quote.taxType,
                quote.taxRate,
                getTaxConfig(quote.business.regionCode, quote.business.taxRegion).taxes
              ),
              true
            ).taxable,
        addonInputs,
        quoteAddonTaxes(
          quote.business.gstHstRegistered,
          quote.taxType,
          quote.taxRate,
          getTaxConfig(quote.business.regionCode, quote.business.taxRegion).taxes
        )
      )
    : centsToDollars(quote.totalCents);
  const { price: jobPrice, notes: jobNotes } = convertedJobDetails(
    quote.number,
    preTax,
    addonInputs,
    agreedTotal
  );

  const job = await prisma.job.create({
    data: {
      title: quote.title,
      date: new Date(),
      priceCents: dollarsToCents(jobPrice) ?? BigInt(0),
      status: 'SCHEDULED',
      notes: jobNotes,
      customerId: quote.customerId,
      businessId,
    },
  });

  // Auto-attach checklists flagged "add to every new job" (best-effort:
  // the converted job is already saved).
  await attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'convertQuoteToJob');

  revalidatePath('/jobs');
  revalidatePath('/schedule');
  redirect(`/jobs/${job.id}`);
}

/** Delete a quote (drafts/sent/declined only - approved quotes stay as records). */
export async function deleteQuote(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:delete'));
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
  // B-8: money mutation — OWNER/ADMIN only. requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');

  const id = String(formData.get('id') ?? '');
  const quote = await ownedQuote(businessId, id);
  if (!quote) return { error: 'Quote not found.' };
  if (quote.status === 'APPROVED') {
    return { error: 'Approved quotes are kept as records and can\'t be deleted.' };
  }

  await prisma.quote.delete({ where: { id, businessId } });
  try {
    await auditUserAction(
      prisma,
      { businessId, user: { id: actorId } },
      'DELETE',
      'Quote',
      id,
      { number: quote.number, status: quote.status, totalCents: quote.totalCents.toString() }
    );
  } catch (err) {
    console.error('quotes: audit write failed for deleteQuote', { businessId, error: err });
  }
  revalidatePath('/quotes');
  // Return { ok: true } instead of redirecting (same pattern as
  // deleteInvoice): callers navigate themselves, and the list page can
  // tell a refused delete ({ error } / permission throw) from success
  // instead of hiding the row behind an optimistic delete that failed
  // silently (2026-12-16 end-user deep test, Leg D P1-2).
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Quote add-ons (optional extras the client can toggle on the portal) */
/* ------------------------------------------------------------------ */

const addonSchema = z.object({
  title: z.string().trim().min(1, 'Add-on name is required').max(200),
  price: z.coerce.number().min(0, "Price can't be negative").max(10_000_000),
});

/** The quote plus an editability check for add-ons. Approved quotes are records. */
async function editableQuote(businessId: string, quoteId: string) {
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId },
    select: { id: true, status: true },
  });
  if (!quote) return { error: 'Quote not found.' } as const;
  if (quote.status === 'APPROVED') {
    return { error: "Add-ons can't be changed after a quote is approved." } as const;
  }
  return { quote } as const;
}

async function ownedAddon(businessId: string, id: string) {
  return prisma.quoteAddon.findFirst({
    where: { id, quote: { businessId } },
    include: { quote: { select: { id: true, status: true } } },
  });
}

/** Add an optional extra (title + price ≥ 0) to a quote. Draft/sent/declined only. */
export async function createQuoteAddon(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:addon'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const quoteId = String(formData.get('quoteId') ?? '');
  const parsed = addonSchema.safeParse({
    title: formData.get('title'),
    price: formData.get('price'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid add-on.' };
  }

  const editable = await editableQuote(businessId, quoteId);
  if ('error' in editable) return { error: editable.error };

  const sortOrder = await prisma.quoteAddon.count({ where: { quoteId } });
  await prisma.quoteAddon.create({
    data: {
      quoteId,
      title: parsed.data.title,
      priceCents: dollarsToCents(parsed.data.price) ?? BigInt(0),
      selected: false,
      sortOrder,
    },
  });

  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true };
}

/** Edit an add-on's title/price. Draft/sent/declined quotes only. */
export async function updateQuoteAddon(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:addon'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const parsed = addonSchema.safeParse({
    title: formData.get('title'),
    price: formData.get('price'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid add-on.' };
  }

  const addon = await ownedAddon(businessId, id);
  if (!addon) return { error: 'Add-on not found.' };
  if (addon.quote.status === 'APPROVED') {
    return { error: "Add-ons can't be changed after a quote is approved." };
  }

  await prisma.quoteAddon.update({
    where: { id },
    data: {
      title: parsed.data.title,
      priceCents: dollarsToCents(parsed.data.price) ?? BigInt(0),
    },
  });

  revalidatePath(`/quotes/${addon.quote.id}`);
  return { ok: true };
}

/** Delete an add-on. Draft/sent/declined quotes only. */
export async function deleteQuoteAddon(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:addon'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const id = String(formData.get('id') ?? '');
  const addon = await ownedAddon(businessId, id);
  if (!addon) return { error: 'Add-on not found.' };
  if (addon.quote.status === 'APPROVED') {
    return { error: "Add-ons can't be changed after a quote is approved." };
  }

  await prisma.quoteAddon.delete({ where: { id } });
  revalidatePath(`/quotes/${addon.quote.id}`);
  return { ok: true };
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

/** Current usable share token for a quote, for the detail-page UI. */
export async function getQuoteShareState(
  quoteId: string
): Promise<ShareLinkState> {
  const { businessId } = await requireAuth();
  const rec = await getActiveShareToken(businessId, 'QUOTE', { quoteId });
  return shareLinkStateFromRecord(rec);
}

/**
 * Create (or regenerate) the public share link for a quote.
 * Regenerating revokes the previous token immediately.
 */
export async function regenerateQuoteShareLink(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult & { token?: string; tokenId?: string }> {
  const limited = await checkLimit(await clientKey('quote:share'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const quoteId = String(formData.get('quoteId') ?? '');
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId },
    select: { id: true },
  });
  if (!quote) return { error: 'Quote not found.' };

  const expiresAt = parseExpiryInput(formData.get('expiresAt'));
  if (expiresAt === 'invalid') {
    return { error: 'Expiry date must be a valid future date.' };
  }

  const rec = await issueShareToken(businessId, 'QUOTE', { quoteId }, expiresAt);
  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true, token: rec.token, tokenId: rec.id };
}

/** Revoke the quote's share link(s). The public URL stops working at once. */
export async function revokeQuoteShareLink(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:share'));
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }

  const quoteId = String(formData.get('quoteId') ?? '');
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId },
    select: { id: true },
  });
  if (!quote) return { error: 'Quote not found.' };

  await revokeShareTokens(businessId, 'QUOTE', { quoteId });
  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true };
}

/** Set or clear the expiry date of the quote's current share token. */
export async function setQuoteShareLinkExpiry(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:share'));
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
  revalidatePath('/quotes');
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Public portal decision via token (no auth; token is the capability) */
/* ------------------------------------------------------------------ */

export type PortalDecisionResult = {
  error?: string;
  ok?: boolean;
  status?: string;
};

const PORTAL_LIMIT = { limit: 30, windowMs: 60 * 1000 };

async function checkPortalLimit(key: string): Promise<PortalDecisionResult | null> {
  const rl = await rateLimitDurable(key, PORTAL_LIMIT);
  if (!rl.ok) {
    const secs = Math.max(1, Math.ceil(rl.retryAfterMs / 1000));
    return { error: `Too many requests. Try again in ${secs}s.` };
  }
  return null;
}

/**
 * Approve/decline a quote from the public portal using its share token.
 * Same transition rules as the in-app action; the token stands in for auth.
 *
 * On APPROVED, the client's add-on choices are persisted (chosen add-ons
 * become selected, everything else is deselected) so the stored quote
 * records exactly what the client agreed to. Status flow is unchanged.
 */
export async function portalQuoteDecisionByToken(
  token: string,
  decision: 'APPROVED' | 'DECLINED',
  addonIds: string[] = [],
  signerName?: string,
  consent?: boolean
): Promise<PortalDecisionResult> {
  // S10 (2026-12-27 architect): the TypeScript union is not a runtime
  // guard. A crafted POST could pass any string and it was written
  // straight into quote.status. Validate the enum before anything else.
  if (decision !== 'APPROVED' && decision !== 'DECLINED') {
    return { error: 'This link is invalid or has expired.' };
  }

  const hit = await checkPortalLimit(await clientKey('portal-quote-token'));
  if (hit) return hit;

  const resolved = await resolveShareToken(token, 'QUOTE');
  if (!resolved.ok) {
    return { error: 'This link is invalid or has expired.' };
  }
  const quoteId = resolved.rec.quoteId;
  if (!quoteId) return { error: 'This link is invalid or has expired.' };

  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId: resolved.rec.businessId },
    select: { id: true, status: true, expiresAt: true },
  });
  if (!quote) return { error: 'This link is invalid or has expired.' };
  if (quote.status === 'APPROVED' || quote.status === 'DECLINED') {
    return { error: 'This quote has already been responded to.', status: quote.status };
  }
  if (quote.status !== 'SENT') {
    return { error: 'This quote is not ready for approval yet.' };
  }
  // Slice 5: server gate — an expired quote cannot be accepted or
  // declined, even via a crafted request. The portal UI hides the
  // buttons too, but this is the enforcement.
  if (isQuoteExpired(quote)) {
    return { error: 'This quote has expired. Ask your pro for an updated quote.' };
  }

  // F1: E-signature required for approval — typed name + consent checkbox.
  if (decision === 'APPROVED') {
    const name = (signerName ?? '').trim();
    if (name.length < 2 || name.length > 100) {
      return { error: 'Please type your full name to sign.' };
    }
    if (!consent) {
      return { error: 'Please check the consent box to sign.' };
    }
  }

  // Scope the choice to this quote's own add-ons only; the token already
  // proves the caller may act on this quote.
  const chosen =
    decision === 'APPROVED'
      ? [
          ...new Set(
            (Array.isArray(addonIds) ? addonIds : []).filter(
              (id) => typeof id === 'string' && id.length > 0 && id.length <= 64
            )
          ),
        ]
      : [];

  const h = await headers();
  const rawIp =
    h.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    h.get('x-real-ip') ||
    'unknown';
  const userAgent = h.get('user-agent')?.slice(0, 500) ?? null;
  // F1: Store hashed IP with daily salt (privacy), not raw IP.
  const { createHash } = await import('crypto');
  const salt = new Date().toISOString().slice(0, 10);
  const ipHash = createHash('sha256').update(`${salt}:${rawIp}`).digest('hex');

  // S10: claim the transition atomically. The conditional updateMany
  // only fires while the quote is still SENT, so an approve/decline
  // race (or a double tap) has exactly one winner. Add-on flips, the
  // e-signature and the portal event commit in the same transaction,
  // and only for the winner: a loser flips nothing.
  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.quote.updateMany({
      where: { id: quoteId, businessId: resolved.rec.businessId, status: 'SENT' },
      data: { status: decision },
    });
    if (claim.count === 0) return false;

    if (decision === 'APPROVED') {
      await tx.quoteAddon.updateMany({
        where: { quoteId, id: { in: chosen } },
        data: { selected: true },
      });
      await tx.quoteAddon.updateMany({
        where: { quoteId, id: { notIn: chosen } },
        data: { selected: false },
      });
      // F1: Record e-signature.
      await tx.quoteSignature.create({
        data: {
          quoteId,
          businessId: resolved.rec.businessId,
          signerName: (signerName ?? '').trim(),
          signerIpHash: ipHash,
          userAgent,
          consentedAt: new Date(),
        },
      });
    }
    await tx.portalEvent.create({
      data: {
        businessId: resolved.rec.businessId,
        shareTokenId: resolved.rec.id,
        kind: decision === 'APPROVED' ? 'ACCEPT' : 'DECLINE',
        meta: JSON.stringify({ ipHash, userAgent: userAgent?.slice(0, 200) }),
      },
    });
    return true;
  });

  if (!claimed) {
    const current = await prisma.quote.findFirst({
      where: { id: quoteId, businessId: resolved.rec.businessId },
      select: { status: true },
    });
    if (current?.status === 'APPROVED' || current?.status === 'DECLINED') {
      return { error: 'This quote has already been responded to.', status: current.status };
    }
    return { error: 'This quote is not ready for approval yet.' };
  }

  // F10: event-driven quote decision notification (flag + preferences checked inside).
  try {
    const { notifyEvent } = await import('@/lib/f10-notify');
    const { centsToDollars } = await import('@/lib/money');
    const full = await prisma.quote.findFirst({
      where: { id: quoteId, businessId: resolved.rec.businessId },
      select: {
        number: true,
        totalCents: true,
        taxType: true,
        taxRate: true,
        customer: { select: { name: true } },
        addons: { select: { priceCents: true, selected: true } },
        business: { select: { regionCode: true, taxRegion: true, gstHstRegistered: true } },
      },
    });
    if (full) {
      await notifyEvent(resolved.rec.businessId, {
        type: decision === 'APPROVED' ? 'quote_accepted' : 'quote_declined',
        dedupeKey: `quote_decision:${quoteId}:${decision}`,
        href: `/quotes/${quoteId}`,
        data: {
          number: full.number,
          customer: full.customer.name,
          amount: String(decision === 'APPROVED' ? agreedTotalFor(full) : centsToDollars(full.totalCents)),
        },
        entityType: 'QUOTE',
        entityId: quoteId,
      });
    }
  } catch {
    // Best-effort: the portal decision already succeeded.
  }

  // Outgoing webhook: quote approved by the customer in the portal.
  // Best-effort - the decision already succeeded.
  {
    try {
      const full = await prisma.quote.findFirst({
        where: { id: quoteId, businessId: resolved.rec.businessId },
        select: {
          number: true, title: true, customerId: true, totalCents: true,
          taxType: true, taxRate: true,
          addons: { select: { priceCents: true, selected: true } },
          business: { select: { regionCode: true, taxRegion: true, gstHstRegistered: true } },
        },
      });
      const { emitWebhookEvent } = await import('@/lib/webhooks');
      await emitWebhookEvent(resolved.rec.businessId, decision === 'APPROVED' ? 'quote.approved' : 'quote.declined', {
        quote_id: quoteId,
        number: full?.number ?? null,
        title: full?.title ?? null,
        customer_id: full?.customerId ?? null,
        status: decision,
        total: full ? (decision === 'APPROVED' ? agreedTotalFor(full) : centsToDollars(full.totalCents)) : null,
      });
    } catch (err) {
      logger.error('quotes: quote.approved webhook failed', { businessId: resolved.rec.businessId, quoteId, error: err });
    }
  }

  revalidatePath(`/q/${token}`);
  return { ok: true, status: decision };
}
