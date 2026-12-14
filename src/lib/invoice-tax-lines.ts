/**
 * InvoiceTaxLine snapshot rows (M3): the immutable per-invoice tax
 * breakdown that reports and accounting exports read.
 *
 * 2026-12-14 deep test (tester): NO invoice creation path ever wrote
 * these rows, so the F9 "Sales tax collected" report and the accounting
 * export's GST/HST/PST/QST columns always read $0.00 even on a paid
 * $100 + $13 HST invoice. Every creation path must write the snapshot
 * in the same transaction as the invoice, from the same calcTax
 * breakdown that produced taxAmountCents.
 */
import { dollarsToCents } from './money.ts';
import type { TaxBreakdownLine } from './tax.ts';

export interface InvoiceTaxLineRow {
  invoiceId: string;
  taxType: string;
  rateBps: number;
  baseCents: bigint;
  amountCents: bigint;
}

/**
 * Build snapshot rows from a calcTax breakdown. Zero-rate lines (an
 * unregistered business forced to GST 0%) produce no rows — reports
 * must not invent a tax type that was never charged. rateBps is
 * thousandths of a percent: 13% -> 13000, QST 9.975% -> 9975.
 */
export function buildInvoiceTaxLines(
  invoiceId: string,
  breakdown: TaxBreakdownLine[],
  taxableBaseDollars: number
): InvoiceTaxLineRow[] {
  const baseCents = dollarsToCents(taxableBaseDollars) ?? BigInt(0);
  return breakdown
    .filter((l) => l.rate > 0)
    .map((l) => ({
      invoiceId,
      taxType: l.name.toUpperCase(),
      rateBps: Math.round(l.rate * 1000),
      baseCents,
      amountCents: dollarsToCents(l.amount) ?? BigInt(0),
    }));
}

interface TaxLineWriter {
  invoiceTaxLine: {
    createMany(args: { data: InvoiceTaxLineRow[] }): Promise<unknown>;
  };
}

/** Write the snapshot inside the caller's transaction (no-op when untaxed). */
export async function writeInvoiceTaxLines(
  tx: TaxLineWriter,
  invoiceId: string,
  breakdown: TaxBreakdownLine[],
  taxableBaseDollars: number
): Promise<void> {
  const rows = buildInvoiceTaxLines(invoiceId, breakdown, taxableBaseDollars);
  if (rows.length > 0) {
    await tx.invoiceTaxLine.createMany({ data: rows });
  }
}
