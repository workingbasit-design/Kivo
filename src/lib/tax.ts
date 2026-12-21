/**
 * EveryJob tax engine - Canadian sales tax configuration and math.
 *
 * Canada-only: province-based rules (GST / HST / PST / QST combos).
 * The Business `taxRegion` field carries the province code (e.g. "ON").
 */

import { t } from '@/lib/i18n';

export type RegionCode = 'CA';

export interface TaxLine {
  /** e.g. "GST", "HST", "PST", "QST" */
  name: string;
  /** Percent, e.g. 13 or 9.975 */
  rate: number;
}

export interface TaxConfig {
  regionCode: RegionCode;
  /** Province code, e.g. "ON" */
  taxRegion: string | null;
  currency: 'CAD';
  symbol: string;
  taxes: TaxLine[];
  /** Human label, e.g. "HST 13%" or "GST 5% + QST 9.975%" */
  label: string;
}

export interface TaxBreakdownLine extends TaxLine {
  amount: number;
}

export const CA_PROVINCES: { code: string; name: string }[] = [
  { code: 'ON', name: 'Ontario' },
  { code: 'QC', name: 'Quebec' },
  { code: 'BC', name: 'British Columbia' },
  { code: 'AB', name: 'Alberta' },
  { code: 'SK', name: 'Saskatchewan' },
  { code: 'MB', name: 'Manitoba' },
  { code: 'NB', name: 'New Brunswick' },
  { code: 'NL', name: 'Newfoundland and Labrador' },
  { code: 'NS', name: 'Nova Scotia' },
  { code: 'PE', name: 'Prince Edward Island' },
  { code: 'NT', name: 'Northwest Territories' },
  { code: 'NU', name: 'Nunavut' },
  { code: 'YT', name: 'Yukon' },
];

export const DEFAULT_CA_PROVINCE = 'ON';

/** Canonical Canadian provincial tax rules. */
const CA_TAXES: Record<string, TaxLine[]> = {
  // HST provinces
  ON: [{ name: 'HST', rate: 13 }],
  NB: [{ name: 'HST', rate: 15 }],
  NL: [{ name: 'HST', rate: 15 }],
  NS: [{ name: 'HST', rate: 14 }], // 15% until 2025-03-31, 14% from 2025-04-01 (M3 fix)
  PE: [{ name: 'HST', rate: 15 }],
  // GST + provincial tax
  QC: [
    { name: 'GST', rate: 5 },
    { name: 'QST', rate: 9.975 },
  ],
  BC: [
    { name: 'GST', rate: 5 },
    { name: 'PST', rate: 7 },
  ],
  SK: [
    { name: 'GST', rate: 5 },
    { name: 'PST', rate: 6 },
  ],
  MB: [
    { name: 'GST', rate: 5 },
    { name: 'PST', rate: 7 },
  ],
  // GST only
  AB: [{ name: 'GST', rate: 5 }],
  NT: [{ name: 'GST', rate: 5 }],
  NU: [{ name: 'GST', rate: 5 }],
  YT: [{ name: 'GST', rate: 5 }],
};

/** 3-decimal rounding - preserves QST's 9.975% through rate sums. */
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Sum of the config's tax rates, e.g. 14.975 for Quebec. */
export function totalTaxRate(config: Pick<TaxConfig, 'taxes'>): number {
  return round3(config.taxes.reduce((s, t) => s + t.rate, 0));
}

/**
 * Build the tax configuration for a business from its province setting.
 * Unknown provinces fall back to Ontario (HST 13%).
 */
export function getTaxConfig(
  _regionCode: string | null | undefined,
  taxRegion: string | null | undefined
): TaxConfig {
  const province = (taxRegion || DEFAULT_CA_PROVINCE).toUpperCase();
  const taxes = CA_TAXES[province] ?? CA_TAXES[DEFAULT_CA_PROVINCE];
  return {
    regionCode: 'CA',
    taxRegion: CA_TAXES[province] ? province : DEFAULT_CA_PROVINCE,
    currency: 'CAD',
    symbol: '$',
    taxes,
    label: taxes.map((t) => `${t.name} ${t.rate}%`).join(' + '),
  };
}

/** Convenience: build a TaxConfig straight from a Business row. */
export function taxConfigFromBusiness(b: {
  regionCode: string | null | undefined;
  taxRegion: string | null | undefined;
}): TaxConfig {
  return getTaxConfig(b.regionCode, b.taxRegion);
}

/**
 * Compute tax on a subtotal. Each tax line is applied to the subtotal and
 * rounded to the cent, then summed - the standard way multi-tax
 * provinces (QC/BC/SK/MB) are quoted on a simple invoice.
 *
 * M1 (2026-12-21 architect audit): delegates to the integer-cents
 * calcTaxCents so preview and stored amounts can never diverge by 1c.
 * The float version under-rounded exact half-cents (ON $18.50: HST
 * $2.40 stored vs $2.41 preview). The subtotal is rounded to whole
 * cents first (same as dollarsToCents at write time), each component
 * is rounded independently in cents, and taxAmount is the sum of the
 * rounded components - breakdown amounts always add up to taxAmount.
 * Rates convert percent -> thousandths of a percent (9.975 -> 9975),
 * preserving QST 9.975% on the price excluding GST.
 */
export function calcTax(
  subtotal: number,
  config: Pick<TaxConfig, 'taxes'>
): { taxAmount: number; totalRate: number; breakdown: TaxBreakdownLine[] } {
  const subtotalCents = Math.round(subtotal * 100);
  const { taxCents, breakdown: centsBreakdown } = calcTaxCents(
    subtotalCents,
    config.taxes.map((t) => ({
      taxType: t.name,
      rateBps: Math.round(t.rate * 1000),
    }))
  );
  const breakdown: TaxBreakdownLine[] = config.taxes.map((t, i) => ({
    ...t,
    amount: centsBreakdown[i].amountCents / 100,
  }));
  return { taxAmount: taxCents / 100, totalRate: totalTaxRate(config), breakdown };
}

/**
 * Allowed tax types (matches the TaxRate / InvoiceTaxLine CHECK constraints).
 */
export const TAX_ROUTES = ['GST', 'HST', 'PST', 'RST', 'QST'] as const;
export type TaxRoute = (typeof TAX_ROUTES)[number];

/** A rate row as read from the TaxRate table. */
export interface TaxRateRow {
  taxType: string;
  /** Thousandths of a percent: 5000 = 5%, 9975 = 9.975% */
  rateBps: number;
}

export interface TaxCentsBreakdownLine {
  taxType: string;
  rateBps: number;
  amountCents: number;
}

/**
 * Integer-cents tax calculation from TaxRate rows (M3).
 *
 * Each tax line is computed on the pre-tax subtotal and rounded to the
 * cent with Math.round — no floating point anywhere. Note the Quebec
 * rule: QST is computed on the selling price EXCLUDING GST (in force
 * since 2013-01-01); because every line here is computed on the same
 * pre-tax subtotal, QST-on-pre-GST-base falls out naturally.
 */
export function calcTaxCents(
  subtotalCents: number,
  rates: TaxRateRow[]
): { taxCents: number; breakdown: TaxCentsBreakdownLine[] } {
  const breakdown: TaxCentsBreakdownLine[] = rates.map((r) => ({
    taxType: r.taxType,
    rateBps: r.rateBps,
    amountCents: Math.round((subtotalCents * r.rateBps) / 100000),
  }));
  const taxCents = breakdown.reduce((s, b) => s + b.amountCents, 0);
  return { taxCents, breakdown };
}

/**
 * Tax ID label for documents: "GST/HST number" ("N° TPS/TVQ" in French).
 */
export function taxIdLabelForRegion(
  _regionCode: string | null | undefined,
  locale: 'en' | 'fr' = 'en'
): string {
  return t(locale, 'invoices.taxIdLabel');
}

/**
 * m1 (2026-11-11 DB audit): Revenu Québec QST registration number —
 * 10 digits + "TQ" + 4 digits (e.g. 1234567890TQ0001). The column existed
 * and invoices already display it, but no UI ever wrote it. Validated
 * here (pure, unit-tested) so Settings can accept it next to the GST/HST
 * number.
 */
export const QST_NUMBER_RE = /^[0-9]{10}TQ[0-9]{4}$/i;
export function isValidQstNumber(v: string): boolean {
  return QST_NUMBER_RE.test(v.trim());
}

/**
 * Default `taxType` value to store on a new invoice for this config.
 * Single-tax regions use the tax name ("HST", "GST"); dual-tax provinces
 * use the composite ("GST+QST", "GST+PST").
 */
export function defaultTaxType(config: Pick<TaxConfig, 'taxes'>): string {
  if (config.taxes.length === 1) return config.taxes[0].name;
  return `${config.taxes[0].name}+${config.taxes[1].name}`;
}

/**
 * M2 follow-up (2026-12-11): automatically-derived tax must respect GST/HST
 * registration. The manual invoice path enforces this in invoices.ts, but
 * batch, milestone and scheduled invoices (and job totals) derived tax from
 * the province config alone, so an unregistered business was billed 13%
 * HST on every batch invoice. When unregistered: rate 0, stored type 'GST'
 * (so splitStoredTax never derives a bogus provincial split — the same
 * convention invoices.ts uses), and no tax lines.
 */
export function gatedTaxConfig(
  registered: boolean,
  config: Pick<TaxConfig, 'taxes'>
): { taxRate: number; taxType: string; taxes: TaxLine[] } {
  if (!registered) return { taxRate: 0, taxType: 'GST', taxes: [] };
  return {
    taxRate: totalTaxRate(config),
    taxType: defaultTaxType(config),
    taxes: config.taxes,
  };
}

/**
 * M2 gate for caller-supplied tax (API v1 invoice create): an
 * unregistered business charges no tax whatever rate/type the caller
 * posts — forced to GST 0%, the same convention createInvoice uses
 * (actions/invoices.ts). Registered businesses keep the caller's pair.
 */
export function gateCallerTax(
  registered: boolean,
  taxType: string,
  taxRate: number
): { taxType: string; taxRate: number } {
  if (!registered) return { taxType: 'GST', taxRate: 0 };
  return { taxType, taxRate };
}

/**
 * Split a stored invoice tax (taxType + total rate) back into its
 * component lines for display.
 *
 * For the Canadian composites the federal GST portion is always 5%, so the
 * provincial portion is derived as (total - 5) - this stays correct even if
 * the rate was hand-edited on the invoice.
 */
export function splitStoredTax(taxType: string, taxRate: number): TaxLine[] {
  const r = round3(taxRate);
  switch (taxType) {
    case 'HST':
      return [{ name: 'HST', rate: r }];
    case 'PST':
      return [{ name: 'PST', rate: r }];
    case 'QST':
      return [{ name: 'QST', rate: r }];
    case 'GST+QST':
      return [
        { name: 'GST', rate: 5 },
        { name: 'QST', rate: round3(r - 5) },
      ];
    case 'GST+PST':
      return [
        { name: 'GST', rate: 5 },
        { name: 'PST', rate: round3(r - 5) },
      ];
    default:
      return [{ name: 'GST', rate: r }];
  }
}
