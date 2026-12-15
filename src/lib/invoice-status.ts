/**
 * Canonical invoice status derivation.
 *
 * Invoice payment status is DERIVED from money, never set directly: the
 * single source of truth is "how many COMPLETED cents have been paid against
 * the total". `recordPayment` and `voidPayment` use deriveStatusFromPayments
 * after every payment/void; all read paths sum via sumMoneyPayments so a
 * voided payment never counts as received money.
 */
export type InvoicePaymentStatus = 'UNPAID' | 'PARTIALLY PAID' | 'PAID';

/** Derive invoice payment status from total vs paid (both in cents). */
export function deriveInvoiceStatus(
  totalCents: bigint,
  paidCents: bigint,
): InvoicePaymentStatus {
  if (paidCents >= totalCents) return 'PAID';
  if (paidCents > BigInt(0)) return 'PARTIALLY PAID';
  return 'UNPAID';
}

/**
 * Money truth for invoice payments (2026-10-21):
 * only COMPLETED payments count as received money. VOID (and FAILED /
 * PENDING) payments keep their audit row but must never count toward paid,
 * balance due, collected, or outstanding - the void-payment dialog promises
 * "Totals and reports will exclude it".
 *
 * Matches the existing convention in src/lib/attention.ts,
 * src/lib/health-score.ts, src/lib/job-queries.ts, src/lib/dashboard.ts and
 * the pay/Stripe API routes (payments: { where: { status: 'COMPLETED' } }).
 */
export function countsAsMoney(paymentStatus: string): boolean {
  return paymentStatus === 'COMPLETED';
}

/** Sum of the money-counting payments in a payment list (cents). */
export function sumMoneyPayments(
  payments: { amountCents: bigint; status: string }[],
): bigint {
  let total = BigInt(0);
  for (const p of payments) {
    if (countsAsMoney(p.status)) total += p.amountCents;
  }
  return total;
}

/**
 * Derived invoice payment status from a full payment list (void-aware).
 * `recordPayment` and `voidPayment` both use this after any payment change
 * so the invoice's stored status always reflects real money.
 */
export function deriveStatusFromPayments(
  totalCents: bigint,
  payments: { amountCents: bigint; status: string }[],
): InvoicePaymentStatus {
  return deriveInvoiceStatus(totalCents, sumMoneyPayments(payments));
}

/**
 * A voided invoice never accepts money and never shows a live status.
 *
 * D1/D2 (2026-11-29 deep test): recording a payment on a voided invoice
 * flipped its stored status VOID -> PARTIALLY PAID/PAID while the void
 * flag persisted, so re-void errored "already voided" while the badge
 * showed a live status - and voiding that payment left the drifted badge
 * in place. Both guards below key on the same predicate: status VOID
 * OR voidedAt set (either one alone means voided; the drift proved the
 * two can disagree).
 */
export function isVoidedInvoice(invoice: {
  status: string;
  voidedAt?: Date | null;
}): boolean {
  return invoice.status === 'VOID' || invoice.voidedAt != null;
}

/**
 * Status an invoice must show after a payment change. A voided invoice
 * always shows VOID, even if money moved against it before the
 * recordPayment guard existed - the money row stays for the audit trail,
 * the displayed status never resurrects.
 */
export function statusAfterPaymentChange(
  invoice: {
    status: string;
    voidedAt?: Date | null;
    totalCents: bigint;
  },
  payments: { amountCents: bigint; status: string }[],
): InvoicePaymentStatus | 'VOID' {
  if (isVoidedInvoice(invoice)) return 'VOID';
  return deriveStatusFromPayments(invoice.totalCents, payments);
}

/**
 * Primary invoice action for a completed job (2026-12-15 deep test,
 * fix-verify): a job whose only invoices are VOID must offer "Create
 * invoice" again — before this, the job page offered only "View
 * invoice" (the voided one), so a voided invoice could never be
 * re-billed from the job and a released quote deposit had nowhere to
 * re-apply. Invoices arrive newest-first; the view target is the
 * newest LIVE invoice.
 */
export function jobInvoicePrimaryAction(
  invoices: { id: string; status: string }[],
): { kind: 'create' } | { kind: 'view'; invoiceId: string } {
  const live = invoices.find((inv) => inv.status !== 'VOID');
  return live ? { kind: 'view', invoiceId: live.id } : { kind: 'create' };
}
