/**
 * Quote money math (pure, DB-free): subtotal → discount → tax → total.
 *
 * Discount rules:
 * - PERCENT: clamped to 0-100% of the subtotal
 * - AMOUNT: clamped to 0-subtotal
 * - null type (or null value): no discount
 * Tax is applied to the discounted taxable amount, never to the raw subtotal.
 *
 * Tax is computed per line via calcTax (the same function the quote form
 * preview uses), so the stored total always equals the previewed total.
 */
import {
  calcTax,
  splitStoredTax,
  totalTaxRate,
  type TaxLine,
  type TaxBreakdownLine,
} from './tax.ts';

export type DiscountType = 'PERCENT' | 'AMOUNT' | null;

export interface QuoteTotals {
  subtotal: number;
  discountAmount: number;
  taxable: number;
  taxAmount: number;
  total: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface QuoteDisplayTax {
  /** Effective total tax rate (0 when the business is not registered). */
  rate: number;
  /** Tax portion backed out of the stored total (0 when not registered). */
  taxAmount: number;
  /** Pre-tax portion of the stored total. */
  taxable: number;
  /** Per-line breakdown; empty when the business is not registered. */
  taxLines: TaxBreakdownLine[];
}

/**
 * Tax lines for DISPLAYING a stored quote total (pro detail page, sign
 * page, public quote page). The stored total is tax-inclusive ONLY when
 * the business is GST/HST registered — createQuote applies the M2 rule
 * (an unregistered business quotes no tax, whatever the form posts).
 * An unregistered business therefore shows NO tax lines: the old code
 * backed phantom tax out of the total from region settings alone, so a
 * $150 ON quote from an unregistered business displayed a fictional
 * "HST 13% $17.26" line (2026-11-13 deep test). When registered, the
 * back-out matches the stored total exactly, with the multi-tax
 * rounding-drift fix so the lines sum to taxAmount.
 */
export function quoteDisplayTax(
  totalDollars: number,
  taxes: TaxLine[],
  registered: boolean
): QuoteDisplayTax {
  if (!registered) {
    return { rate: 0, taxAmount: 0, taxable: round2(totalDollars), taxLines: [] };
  }
  const rate = totalTaxRate({ taxes });
  const taxAmount =
    rate > 0 ? round2((totalDollars * rate) / (100 + rate)) : 0;
  const taxable = round2(totalDollars - taxAmount);
  const taxLines: TaxBreakdownLine[] = taxes.map((t) => ({
    ...t,
    amount:
      taxes.length === 1
        ? taxAmount
        : round2((taxable * t.rate) / 100),
  }));
  // Fix rounding drift on multi-tax configs so lines sum to taxAmount.
  if (taxLines.length > 1) {
    const sum = round2(taxLines.reduce((s, l) => s + l.amount, 0));
    taxLines[taxLines.length - 1].amount = round2(
      taxLines[taxLines.length - 1].amount + (taxAmount - sum)
    );
  }
  return { rate, taxAmount, taxable, taxLines };
}

/**
 * Whether a stored quote total is tax-inclusive, i.e. the detail / sign /
 * public pages must show its tax lines and an items edit must keep its tax.
 * A quote carries a stored tax selection ONLY when tax was applied at
 * creation: quoteTaxesFromForm stores null for an unregistered business
 * (M2), so a non-null stored selection with a positive rate proves this
 * quote's total includes tax even if the business has since deregistered
 * (or a settings toggle flipped GST off). Without that, a tax-inclusive
 * quote viewed while unregistered shows Subtotal $150.00 and Total
 * $169.50 with no tax line to explain the $19.50 gap (2026-12-10 morning
 * QA: approved ON quote Q-0002). Legacy quotes with no stored selection
 * still fall back to the business's current registration flag, so an
 * unregistered business never shows phantom tax backed out of the total
 * (2026-11-13 deep test). A stored NONE / 0% rate means no tax was
 * charged, so it shows no lines either.
 */
export function quoteTaxApplies(
  registered: boolean,
  taxType: string | null,
  taxRate: number | null
): boolean {
  return registered || (taxType != null && taxRate != null && taxRate > 0);
}

/**
 * Tax lines that apply to quote ADD-ONS, following the quote's own tax
 * treatment (2026-12-16 end-user deep test, Leg B). A stored selection
 * wins exactly as built — including a stored no-tax selection (GST 0%
 * from the builder's "No tax" option, so no tax on add-ons either) and
 * a tax-inclusive quote whose business has since deregistered. Legacy
 * quotes with no stored selection fall back to the business region
 * taxes only when the business is registered; an unregistered business
 * charges no tax on add-ons, matching its tax-free base total.
 */
export function quoteAddonTaxes(
  registered: boolean,
  taxType: string | null,
  taxRate: number | null,
  fallbackTaxes: TaxLine[]
): TaxLine[] {
  if (taxType != null && taxRate != null) {
    return splitStoredTax(taxType, taxRate).filter((line) => line.rate > 0);
  }
  return registered ? fallbackTaxes.filter((line) => line.rate > 0) : [];
}

/**
 * Client-approved quote total with add-ons. `baseTaxable` is the
 * PRE-TAX, post-discount base (quoteDisplayTax().taxable, or the exact
 * line-item taxable at conversion); add-on prices are also pre-tax and
 * the quote discount does NOT apply to them, matching the converted
 * job price. Tax is computed ONCE on (baseTaxable + selected add-ons)
 * via calcTax — exactly how invoicing the converted job taxes the
 * whole job price.
 *
 * Taxing the add-on separately and adding it to the tax-inclusive base
 * rounded each piece on its own and drifted 1¢ in multi-tax provinces
 * (2026-12-17 tester D3: QC $100 base + $20 add-on showed $137.98 —
 * base tax $14.98 + add-on tax $3.00, QST $2.00 on $20 — while the
 * invoice on $120 is $137.97, QST $11.97). QST stays on the price
 * excluding GST (calcTax per line).
 */
export function quoteTotalWithAddons(
  baseTaxable: number,
  addons: { price: number; selected: boolean }[],
  taxes: TaxLine[]
): number {
  return quoteBreakdownWithAddons(baseTaxable, addons, taxes).total;
}

export interface QuoteBreakdownWithAddons {
  /** Sum of the SELECTED add-on prices (pre-tax); unselected are ignored. */
  addonsTotal: number;
  /** baseTaxable + addonsTotal — the amount tax is computed on. */
  taxable: number;
  /** Tax lines recomputed on `taxable` via calcTax (empty when no tax). */
  taxLines: TaxBreakdownLine[];
  taxAmount: number;
  /** taxable + taxAmount — the agreed total the printed lines sum to. */
  total: number;
}

/**
 * Display breakdown for a quote with selected add-ons (2026-12-23 tester
 * Leg B): the pro/public pages printed the base-only lines (Subtotal
 * $100 / HST $13 / Total $113) and then "Your total $135.60", so the
 * printed lines did not sum. Tax is recomputed ONCE on
 * (baseTaxable + selected add-ons) via calcTax — the same math as
 * quoteTotalWithAddons, so subtotal + add-ons + tax lines = total
 * exactly. QST stays on the price excluding GST (calcTax per line).
 */
export function quoteBreakdownWithAddons(
  baseTaxable: number,
  addons: { price: number; selected: boolean }[],
  taxes: TaxLine[]
): QuoteBreakdownWithAddons {
  const addonsTotal = round2(
    addons.filter((a) => a.selected).reduce((sum, a) => sum + a.price, 0)
  );
  const taxable = round2(baseTaxable + addonsTotal);
  if (taxes.length === 0) {
    return { addonsTotal, taxable, taxLines: [], taxAmount: 0, total: taxable };
  }
  const { taxAmount, breakdown } = calcTax(taxable, { taxes });
  return {
    addonsTotal,
    taxable,
    taxLines: breakdown,
    taxAmount,
    total: round2(taxable + taxAmount),
  };
}

/**
 * Client-agreed total for a stored quote: the tax-inclusive stored base
 * total plus any SELECTED add-ons (pre-tax) and tax on them, computed
 * exactly as the public quote page (/q/[token]) does — back the pre-tax
 * base out of the stored total with quoteDisplayTax under the quote's
 * own tax treatment, then tax base + add-ons once via
 * quoteTotalWithAddons. Shared by the public sign page and the owner
 * signed-document print page, which previously showed the base total
 * alone (2026-12-22 leg B: approved $135.60, /sign showed $113).
 * With no selected add-ons the stored total is returned unchanged, so
 * the agreed total is always exactly the base.
 */
export function quoteAgreedTotal(
  totalDollars: number,
  taxType: string | null,
  taxRate: number | null,
  registered: boolean,
  fallbackTaxes: TaxLine[],
  addons: { price: number; selected: boolean }[]
): number {
  if (!addons.some((a) => a.selected)) return round2(totalDollars);
  const { taxable } = quoteDisplayTax(
    totalDollars,
    taxType != null && taxRate != null
      ? splitStoredTax(taxType, taxRate)
      : fallbackTaxes,
    quoteTaxApplies(registered, taxType, taxRate)
  );
  const addonTaxes = quoteAddonTaxes(registered, taxType, taxRate, fallbackTaxes);
  return quoteTotalWithAddons(taxable, addons, addonTaxes);
}

export function computeQuoteTotals(
  items: { qty: number; unitPrice: number }[],
  discount: { type: DiscountType; value: number | null },
  taxes: TaxLine[]
): QuoteTotals {
  const subtotal = round2(
    items.reduce((s, i) => s + i.qty * i.unitPrice, 0)
  );

  let discountAmount = 0;
  const rawValue = discount.value ?? 0;
  if (discount.type === 'PERCENT' && Number.isFinite(rawValue)) {
    const pct = Math.min(100, Math.max(0, rawValue));
    discountAmount = round2((subtotal * pct) / 100);
  } else if (discount.type === 'AMOUNT' && Number.isFinite(rawValue)) {
    discountAmount = round2(Math.min(subtotal, Math.max(0, rawValue)));
  }

  const taxable = round2(subtotal - discountAmount);
  // Per-line tax via the shared tax engine - identical to the form preview.
  const { taxAmount } = calcTax(taxable, { taxes });
  const total = round2(taxable + taxAmount);

  return { subtotal, discountAmount, taxable, taxAmount, total };
}
