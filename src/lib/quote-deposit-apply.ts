/**
 * Apply collected quote deposits to the invoice billed for the converted
 * job (2026-12-15 deep test, architect leg B, F-1).
 *
 * Before this, a deposit collected on a quote (manual Interac/cash/cheque
 * or Stripe card) was orphaned: converting the quote to a job and
 * invoicing the job billed the FULL amount again, Money income excluded
 * the deposit, and the customer was double-charged on paper.
 *
 * Model: applying a deposit creates a COMPLETED Payment on the invoice
 * (provider carried over from the deposit, transactionId
 * `quote-deposit:<depositId>`), so balance due, Money, and Reports all
 * reconcile through the existing payment ledger. QuoteDeposit tracks
 * appliedAmountCents cumulatively, so a deposit larger than one invoice
 * applies the remainder to the next invoice for the job instead of
 * vanishing. Voiding the invoice (or the deposit payment) releases the
 * allocation back to unapplied — see releaseQuoteDepositAllocationsTx.
 *
 * The quote is found through the canonical conversion marker stamped on
 * the job's notes (`Converted from quote <number>.`, src/lib/quotes.ts);
 * quote numbers are unique per business.
 */
import { convertedQuoteNumbers } from './quotes.ts';
import { deriveInvoiceStatus } from './invoice-status.ts';
import { invoicePaidUpdate } from './invoice-paid.ts';
import type { PrismaTx } from './settle-job-paid.ts';

export const QUOTE_DEPOSIT_TX_PREFIX = 'quote-deposit:';

export interface DepositAllocation {
  depositId: string;
  provider: string;
  amountCents: bigint;
  /** Cumulative applied total for the deposit after this allocation. */
  newAppliedAmountCents: bigint;
}

/**
 * Pure allocation planner: spread unapplied completed-deposit money over
 * an invoice balance, oldest deposit first (caller orders). Never
 * allocates past the balance; any remainder stays unapplied.
 */
export function planDepositAllocations(
  deposits: {
    id: string;
    provider: string;
    amountCents: bigint;
    appliedAmountCents: bigint | null;
  }[],
  balanceCents: bigint,
): DepositAllocation[] {
  const allocations: DepositAllocation[] = [];
  let remaining = balanceCents;
  for (const d of deposits) {
    if (remaining <= BigInt(0)) break;
    const already = d.appliedAmountCents ?? BigInt(0);
    const unapplied = d.amountCents - already;
    if (unapplied <= BigInt(0)) continue;
    const amount = unapplied < remaining ? unapplied : remaining;
    allocations.push({
      depositId: d.id,
      provider: d.provider,
      amountCents: amount,
      newAppliedAmountCents: already + amount,
    });
    remaining -= amount;
  }
  return allocations;
}

/**
 * Apply unapplied completed deposits from the job's source quote to an
 * invoice, inside the caller's transaction. Returns cents applied.
 * alreadyPaidCents is money already on the invoice (0 for a fresh one).
 * Updates the invoice's stored status/paidAt from the new paid total.
 */
export async function applyQuoteDepositsToInvoiceTx(
  tx: PrismaTx,
  opts: {
    businessId: string;
    jobNotes: string | null | undefined;
    invoiceId: string;
    invoiceTotalCents: bigint;
    alreadyPaidCents?: bigint;
    actorId?: string | null;
  },
): Promise<bigint> {
  const balance =
    opts.invoiceTotalCents - (opts.alreadyPaidCents ?? BigInt(0));
  if (balance <= BigInt(0)) return BigInt(0);

  const quoteNumbers = convertedQuoteNumbers([opts.jobNotes]);
  if (quoteNumbers.size === 0) return BigInt(0);
  const quoteNumber = [...quoteNumbers][0];

  const quote = await tx.quote.findFirst({
    where: { businessId: opts.businessId, number: quoteNumber },
    select: { id: true },
  });
  if (!quote) return BigInt(0);

  const deposits = await tx.quoteDeposit.findMany({
    where: { businessId: opts.businessId, quoteId: quote.id, status: 'COMPLETED' },
    select: { id: true, provider: true, amountCents: true, appliedAmountCents: true },
    orderBy: { createdAt: 'asc' },
  });
  const allocations = planDepositAllocations(deposits, balance);
  if (allocations.length === 0) return BigInt(0);

  let applied = BigInt(0);
  for (const a of allocations) {
    await tx.payment.create({
      data: {
        amountCents: a.amountCents,
        provider: a.provider,
        status: 'COMPLETED',
        transactionId: `${QUOTE_DEPOSIT_TX_PREFIX}${a.depositId}`,
        invoiceId: opts.invoiceId,
        businessId: opts.businessId,
        createdBy: opts.actorId ?? 'system',
      },
    });
    await tx.quoteDeposit.updateMany({
      where: { id: a.depositId, businessId: opts.businessId },
      data: {
        appliedAmountCents: a.newAppliedAmountCents,
        appliedInvoiceId: opts.invoiceId,
        appliedAt: new Date(),
      },
    });
    applied += a.amountCents;
  }

  const paidTotal = (opts.alreadyPaidCents ?? BigInt(0)) + applied;
  const status = deriveInvoiceStatus(opts.invoiceTotalCents, paidTotal);
  await tx.invoice.updateMany({
    where: { id: opts.invoiceId, businessId: opts.businessId },
    data: invoicePaidUpdate(status),
  });
  return applied;
}

/**
 * Release deposit allocations carried by payments about to be voided
 * (invoice void / payment void): decrement each deposit's applied total
 * so the money becomes available to the next invoice instead of being
 * stranded on a voided record. Caller voids the payments themselves.
 */
export async function releaseQuoteDepositAllocationsTx(
  tx: PrismaTx,
  businessId: string,
  payments: { amountCents: bigint; transactionId: string | null }[],
): Promise<void> {
  for (const p of payments) {
    if (!p.transactionId?.startsWith(QUOTE_DEPOSIT_TX_PREFIX)) continue;
    const depositId = p.transactionId.slice(QUOTE_DEPOSIT_TX_PREFIX.length);
    const deposit = await tx.quoteDeposit.findFirst({
      where: { id: depositId, businessId },
      select: { appliedAmountCents: true },
    });
    if (!deposit) continue;
    const next = (deposit.appliedAmountCents ?? BigInt(0)) - p.amountCents;
    await tx.quoteDeposit.updateMany({
      where: { id: depositId, businessId },
      data: {
        appliedAmountCents: next > BigInt(0) ? next : BigInt(0),
        ...(next <= BigInt(0)
          ? { appliedInvoiceId: null, appliedAt: null }
          : {}),
      },
    });
  }
}
