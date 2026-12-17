/**
 * Quote deposit amount parsing - pure, testable.
 *
 * The deposit is optional: blank input means "no deposit requested" (stored
 * as null). When present it must be a positive CAD amount rounded to cents
 * and must not exceed the quote total (server-computed).
 */

export type QuoteDepositBlock = 'DECLINED' | 'EXPIRED';

/**
 * Whether recording a deposit must be blocked (2026-12-17 tester D1):
 * a DECLINED quote is dead, and a DRAFT/SENT quote past its valid-until
 * date must be re-dated/re-sent first. APPROVED quotes stay collectible
 * even past expiresAt (the client already agreed; expiry only gates
 * acceptance). No EXPIRED status is invented — this is a deposit guard.
 */
export function quoteDepositBlock(
  quote: { status: string; expiresAt: Date | null | undefined },
  now: Date = new Date()
): QuoteDepositBlock | null {
  if (quote.status === 'DECLINED') return 'DECLINED';
  if (
    (quote.status === 'DRAFT' || quote.status === 'SENT') &&
    quote.expiresAt != null &&
    now.getTime() > quote.expiresAt.getTime()
  ) {
    return 'EXPIRED';
  }
  return null;
}

export function quoteDepositBlockError(block: QuoteDepositBlock): string {
  return block === 'DECLINED'
    ? 'This quote was declined, so a deposit cannot be recorded on it.'
    : 'This quote has expired. Pick a new valid-until date before recording a deposit.';
}

/** Parse an optional deposit amount against the server-computed quote total. */
export function parseDepositAmount(
  raw: string | null | undefined,
  total: number
): { amount: number | null; error?: string } {
  const s = (raw ?? '').trim();
  if (!s) return { amount: null };
  const amount = Math.round(Number(s) * 100) / 100;
  // $0 is treated as "no deposit requested" (same as blank).
  if (amount === 0) return { amount: null };
  if (!Number.isFinite(amount) || amount < 0) {
    return { amount: null, error: 'Deposit must be a positive amount.' };
  }
  if (amount > total) {
    return { amount: null, error: 'Deposit cannot exceed the quote total.' };
  }
  return { amount };
}
