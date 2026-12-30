/**
 * Shared discount parsing for quote and invoice forms.
 *
 * 2026-12-14 deep test (tester): the invoice form rendered the shared
 * LineItemsEditor discount controls, but createInvoice never read them —
 * a $200 invoice with a 10% discount previewed "Discount −$20.00" yet
 * totalled $226.00 (tax on the undiscounted amount). Quotes already
 * parsed/applied discounts; this module is the one parser both use so
 * the two document types cannot drift again.
 */
import type { DiscountType } from './quote-totals.ts';
import { MAX_MONEY_AMOUNT } from './money.ts';

export interface ParsedDiscount {
  type: DiscountType;
  value: number | null;
  error?: string;
}

/** Parse an optional discount: type in PERCENT/AMOUNT/empty, value ≥ 0, PERCENT ≤ 100. */
export function parseDiscountForm(formData: {
  get(name: string): unknown;
}): ParsedDiscount {
  const rawType = String(formData.get('discountType') ?? '')
    .trim()
    .toUpperCase();
  if (!rawType) return { type: null, value: null };
  if (rawType !== 'PERCENT' && rawType !== 'AMOUNT') {
    return { type: null, value: null, error: 'Invalid discount type.' };
  }
  const value = Number(formData.get('discountValue'));
  if (!Number.isFinite(value) || value < 0) {
    return { type: null, value: null, error: 'Discount must be 0 or more.' };
  }
  // 2026-12-30 architect P2-4: an uncapped AMOUNT discount stored a raw
  // huge discountValueCents (or null at 1e308) while totals clamped.
  if (rawType === 'AMOUNT' && value > MAX_MONEY_AMOUNT) {
    return {
      type: null,
      value: null,
      error: 'Discount must be $10,000,000 or less.',
    };
  }
  if (rawType === 'PERCENT' && value > 100) {
    return {
      type: null,
      value: null,
      error: 'Percentage discounts max out at 100%.',
    };
  }
  if (value === 0) return { type: null, value: null };
  return {
    type: rawType as DiscountType,
    value: Math.round(value * 100) / 100,
  };
}
