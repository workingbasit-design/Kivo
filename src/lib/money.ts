/**
 * CAD money formatting. Display only - EveryJob never processes
 * payments, so this is purely presentational.
 *
 * Accepts dollars (number) for backward compatibility.
 * For cents (BigInt), use formatCents().
 *
 * formatMoney(149, 'en') -> "$149.00"
 * formatMoney(149, 'fr') -> "149,00 $" (fr-CA style)
 */

export type CurrencyCode = 'CAD';

/**
 * Largest single money amount (dollars) any form may store. Matches the
 * long-standing $10,000,000 cap on job price / quote total / invoice
 * subtotal / payment amount in validations.ts; expense, part unit cost,
 * equipment purchase cost and checklist-template price now share it
 * (2026-12-29 tester: a $999,999,999 expense was accepted).
 */
export const MAX_MONEY_AMOUNT = 10_000_000;

/** Canada-only: always CAD. Kept for call-site compatibility. */
export function normalizeCurrency(_currency: string | null | undefined): CurrencyCode {
  return 'CAD';
}

export function currencySymbol(_currency: string | null | undefined): string {
  return '$';
}

export function currencyLabel(_currency: string | null | undefined): string {
  return 'Canadian Dollar (CAD)';
}

/**
 * Parse a user-typed decimal, accepting the fr-CA comma decimal
 * separator ("12,50" -> 12.5, "1 234,56" -> 1234.56). Returns NaN for
 * anything that is not a plain decimal. Number("12,50") is NaN, which
 * silently dropped French users' line items before this existed.
 */
export function parseDecimal(raw: string | null | undefined): number {
  if (raw == null) return NaN;
  const s = String(raw).trim().replace(/[\s\u00a0\u202f]/g, '');
  if (s === '') return NaN;
  const normalized = s.includes(',') && !s.includes('.')
    ? s.replace(',', '.')
    : s;
  if (!/^-?\d*(\.\d*)?$/.test(normalized) || normalized === '-' || normalized === '.') {
    return NaN;
  }
  return Number(normalized);
}

/** Convert dollars (float) to cents (BigInt). Use for all money writes. */
export function dollarsToCents(dollars: number | null | undefined): bigint | null {
  // M6 (2026-12-27 architect): Infinity slipped past the old NaN-only
  // guard and BigInt(Infinity) threw a 500 on credit/deposit/discount
  // writes. A finite-but-huge input (1e308) overflows when scaled to
  // cents, so the scaled value is checked too. Null matches the
  // existing NaN behaviour at every call site.
  if (dollars === null || dollars === undefined || !Number.isFinite(dollars)) return null;
  const cents = Math.round(dollars * 100);
  if (!Number.isFinite(cents)) return null;
  return BigInt(cents);
}

/** Convert cents (BigInt) to dollars (number). Use for calculations needing float. */
export function centsToDollars(cents: bigint | number | null | undefined): number {
  if (cents === null || undefined === cents) return 0;
  return Number(cents) / 100;
}

export function formatMoney(
  amount: number | null | undefined,
  _currency: string | null | undefined,
  locale: 'en' | 'fr' = 'en'
): string {
  const n =
    amount === null || amount === undefined || Number.isNaN(Number(amount))
      ? 0
      : Number(amount);
  // fr-CA: "1 234,56 $" (narrow no-break space, comma decimals) - the
  // standard Quebec price format.
  if (locale === 'fr') {
    return new Intl.NumberFormat('fr-CA', {
      style: 'currency',
      currency: 'CAD',
    }).format(n);
  }
  return (
    '$' +
    n.toLocaleString('en-CA', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

/**
 * Format integer cents (BigInt) as CAD.
 * formatCents(14900n, 'en') -> "$149.00"
 */
export function formatCents(
  cents: bigint | number | null | undefined,
  _currency: string | null | undefined,
  locale: 'en' | 'fr' = 'en'
): string {
  const dollars = cents === null || cents === undefined ? 0 : Number(cents) / 100;
  return formatMoney(dollars, _currency, locale);
}

/**
 * Format money from cents (BigInt) with Float dollar fallback.
 * Use during migration: prefers priceCents, falls back to price.
 * formatMoneySmart(job.priceCents, job.price, currency, locale)
 */
export function formatMoneySmart(
  cents: bigint | number | null | undefined,
  dollarsFallback: number | null | undefined,
  _currency: string | null | undefined,
  locale: 'en' | 'fr' = 'en'
): string {
  if (cents !== null && cents !== undefined) {
    return formatCents(cents, _currency, locale);
  }
  return formatMoney(dollarsFallback, _currency, locale);
}
