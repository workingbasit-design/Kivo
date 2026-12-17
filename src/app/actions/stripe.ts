'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { requireAuth } from '@/lib/auth';
import { requireMembership } from '@/lib/membership';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { clientIpFromHeaders } from '@/lib/client-ip';
import { centsToDollars, dollarsToCents, formatCents } from '@/lib/money';
import { quoteDepositBlock, quoteDepositBlockError } from '@/lib/quote-deposit';

export type ActionResult = { error?: string; ok?: boolean };

async function clientKey(prefix: string): Promise<string> {
  const h = await headers();
  const ip = clientIpFromHeaders(h);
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

/** Stripe connection + recent online payments for Settings → Payments. */
export async function getStripeDashboard() {
  const { businessId } = await requireAuth();
  const connection = await prisma.stripeConnection.findUnique({ where: { businessId } });
  const payments = await prisma.payment.findMany({
    where: { businessId, provider: 'STRIPE' },
    orderBy: { createdAt: 'desc' },
    take: 25,
    select: {
      id: true, amountCents: true, status: true, receiptUrl: true, createdAt: true,
      invoice: { select: { number: true, customer: { select: { name: true } } } },
    },
  });
  const deposits = await prisma.quoteDeposit.findMany({
    where: { businessId, provider: 'STRIPE' },
    orderBy: { createdAt: 'desc' },
    take: 25,
    select: {
      id: true, amountCents: true, status: true, receiptUrl: true, createdAt: true,
      quote: { select: { number: true, customer: { select: { name: true } } } },
    },
  });
  return {
    connection: connection
      ? {
          stripeAccountId: connection.stripeAccountId,
          livemode: connection.livemode,
          chargesEnabled: connection.chargesEnabled,
          payoutsEnabled: connection.payoutsEnabled,
          onboardingComplete: connection.onboardingComplete,
          liveConfirmedAt: connection.liveConfirmedAt?.toISOString() ?? null,
          createdAt: connection.createdAt.toISOString(),
        }
      : null,
    stripeConfigured: !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_CLIENT_ID),
    payments: payments.map((p) => ({
      id: p.id,
      amount: centsToDollars(p.amountCents),
      status: p.status,
      receiptUrl: p.receiptUrl,
      createdAt: p.createdAt.toISOString(),
      invoiceNumber: p.invoice.number,
      customerName: p.invoice.customer.name,
    })),
    deposits: deposits.map((d) => ({
      id: d.id,
      amount: centsToDollars(d.amountCents),
      status: d.status,
      receiptUrl: d.receiptUrl,
      createdAt: d.createdAt.toISOString(),
      quoteNumber: d.quote.number,
      customerName: d.quote.customer.name,
    })),
  };
}

/**
 * Explicit owner confirmation before LIVE charges are accepted. Test-mode
 * connections never need this; the "Pay now" button stays in test mode until
 * the owner checks this box.
 */
export async function confirmLivePaymentsAction(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('stripe:live'));
  if (limited) return limited;
  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: Stripe Connect is OWNER-only. requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER');
  if (formData.get('confirm') !== 'yes') {
    return { error: 'Tick the confirmation box to enable live payments.' };
  }
  const conn = await prisma.stripeConnection.findUnique({ where: { businessId } });
  if (!conn) return { error: 'Connect Stripe first.' };
  if (!conn.livemode) {
    return { error: 'This Stripe account is in test mode. Live confirmation only applies to live accounts.' };
  }
  await prisma.stripeConnection.update({
    where: { businessId },
    data: { liveConfirmedAt: new Date() },
  });
  revalidatePath('/settings/payments');
  return { ok: true };
}

/** Disconnect Stripe (deletes the connection; recorded payments stay). */
export async function disconnectStripeAction(): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('stripe:connect'));
  if (limited) return limited;
  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }
  // B-8: Stripe Connect is OWNER-only. requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER');
  await prisma.stripeConnection.deleteMany({ where: { businessId } });
  revalidatePath('/settings/payments');
  return { ok: true };
}

/** Set (or clear) the requested deposit amount on a quote. Record-only. */
export async function setQuoteDepositAction(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:deposit'));
  if (limited) return limited;
  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }
  const quoteId = String(formData.get('quoteId') ?? '');
  const raw = String(formData.get('depositAmount') ?? '').trim();
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId },
    select: { id: true, totalCents: true, status: true, expiresAt: true },
  });
  if (!quote) return { error: 'Quote not found.' };
  if (raw !== '') {
    // D1: no deposit target on a declined/expired quote (clearing stays allowed).
    const block = quoteDepositBlock(quote);
    if (block) return { error: quoteDepositBlockError(block) };
  }
  if (raw === '') {
    await prisma.quote.update({ where: { id: quoteId, businessId }, data: { depositAmountCents: null } });
  } else {
    const amount = Math.round(Number(raw) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      return { error: 'Deposit must be a positive amount.' };
    }
    const depositCents = dollarsToCents(amount);
    if (!depositCents) {
      return { error: 'Deposit must be a positive amount.' };
    }
    if (depositCents > quote.totalCents) {
      return { error: 'Deposit cannot exceed the quote total.' };
    }
    await prisma.quote.update({ where: { id: quoteId, businessId }, data: { depositAmountCents: depositCents } });
  }
  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true };
}

/**
 * Record a MANUAL deposit on a quote (Interac e-Transfer, cash, cheque).
 * Record-only - no money moves through EveryJob.
 */
export async function recordManualQuoteDepositAction(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const limited = await checkLimit(await clientKey('quote:deposit'));
  if (limited) return limited;
  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: 'Please log in again.' };
  }
  const quoteId = String(formData.get('quoteId') ?? '');
  const amount = Math.round(Number(formData.get('amount') ?? 0) * 100) / 100;
  const provider = String(formData.get('provider') ?? '');
  const note = String(formData.get('note') ?? '').trim().slice(0, 120);
  if (!['INTERAC', 'CASH', 'CHEQUE'].includes(provider)) {
    return { error: 'Choose Interac, cash or cheque for a manual deposit.' };
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: 'Amount must be positive.' };
  }
  const depositCents = dollarsToCents(amount);
  if (!depositCents || depositCents <= BigInt(0)) {
    return { error: 'Amount must be positive.' };
  }
  const quote = await prisma.quote.findFirst({
    where: { id: quoteId, businessId },
    include: { deposits: { where: { status: 'COMPLETED' }, select: { amountCents: true } } },
  });
  if (!quote) return { error: 'Quote not found.' };
  // D1 (2026-12-17 tester): declined / expired quotes take no deposits.
  const depositBlock = quoteDepositBlock(quote);
  if (depositBlock) return { error: quoteDepositBlockError(depositBlock) };
  const alreadyPaidCents = quote.deposits.reduce((s, d) => s + d.amountCents, BigInt(0));
  const requestedCents = quote.depositAmountCents ?? quote.totalCents;
  if (alreadyPaidCents + depositCents > requestedCents) {
    return { error: `That exceeds the requested deposit of ${formatCents(requestedCents, 'CAD', 'en')}.` };
  }
  await prisma.quoteDeposit.create({
    data: { quoteId, businessId, amountCents: depositCents, provider, status: 'COMPLETED', note: note || undefined },
  });
  revalidatePath(`/quotes/${quoteId}`);
  return { ok: true };
}
