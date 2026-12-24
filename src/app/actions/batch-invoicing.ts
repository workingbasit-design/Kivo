'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';
import { requireAuth } from '@/lib/auth';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { dollarsToCents, centsToDollars } from '@/lib/money';
import { invoiceDueAt } from '@/lib/invoice-paid';
import { nextDocumentNumber } from '@/lib/numbering';
import { getLocale } from '@/lib/i18n/server';
import { t, type Locale } from '@/lib/i18n';
import { getTaxConfig, calcTax, gatedTaxConfig, type TaxConfig } from '@/lib/tax';
import { resolveTaxProvince } from '@/lib/property-tax';
import {
  todayInTimezone,
  toISODateLocal,
} from '@/lib/utils';
import { localMidnight } from '@/lib/google-calendar';
import {
  buildBatchPreview,
  jobIsUninvoiced,
  validateMilestoneInput,
  type BatchPreviewRow,
} from '@/lib/billing';
import { clientIpFromHeaders } from '@/lib/client-ip';
import { writeInvoiceTaxLines } from '@/lib/invoice-tax-lines';
import { applyQuoteDepositsToInvoiceTx } from '@/lib/quote-deposit-apply';

export type BatchPreviewResult = { error?: string; rows?: BatchPreviewRow[] };
export type ConfirmBatchResult = { error?: string; ok?: boolean; created?: number };
export type MilestoneResult = { error?: string; ok?: boolean; invoiceId?: string };

const round2 = (n: number) => Math.round(n * 100) / 100;

async function clientKey(prefix: string): Promise<string> {
  const h = await headers();
  const ip = clientIpFromHeaders(h);
  return `${prefix}:${ip}`;
}

async function checkLimit(key: string, locale: Locale): Promise<ConfirmBatchResult | null> {
  const rl = await rateLimitDurable(key, ACTION_LIMIT);
  if (!rl.ok) return { error: t(locale, 'billing.errors.tooMany') };
  return null;
}

/**
 * Slice 2 (2026-10-28): tax follows the job's service property province,
 * falling back to the customer's province (2026-11-06 deep test: without
 * this, a job with no property taxed a Quebec customer at Ontario HST),
 * then the business region when the job has no property and no customer
 * province (or their provinces are unknown). Pure — safe to call inside a
 * $transaction callback, where a global-client query would deadlock
 * (connection_limit=1).
 */
function taxConfigForJob(
  business: { regionCode?: string | null; taxRegion?: string | null } | null,
  propertyProvince: string | null | undefined,
  customerProvince?: string | null
): TaxConfig {
  return getTaxConfig(
    business?.regionCode,
    resolveTaxProvince({
      propertyProvince,
      customerProvince,
      businessTaxRegion: business?.taxRegion,
    })
  );
}

/**
 * Preview: completed jobs with NO invoice yet, tenant-scoped.
 * Pure read - nothing is created.
 */
export async function previewBatchInvoices(): Promise<BatchPreviewResult> {
  const locale = await getLocale();
  const limited = await checkLimit(await clientKey('batch:preview'), locale);
  if (limited) return { error: limited.error };

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: t(locale, 'billing.errors.loginAgain') };
  }

  const [jobs, business] = await Promise.all([
    prisma.job.findMany({
      // D2 (2026-12-17 tester): only LIVE invoices count as invoiced —
      // a job whose batch invoice was voided must reappear here, as it
      // already does on the job page. Tenant-scoped inside the relation.
      where: {
        businessId,
        status: 'COMPLETED',
        invoices: { none: { businessId, status: { not: 'VOID' } } },
      },
      include: {
        customer: { select: { name: true, province: true } },
        property: { select: { province: true } },
      },
      orderBy: { date: 'desc' },
      take: LIST_MAX_SIZE,
    }),
    prisma.business.findUnique({
      where: { id: businessId },
      select: { regionCode: true, taxRegion: true, gstHstRegistered: true },
    }),
  ]);

  // 2026-12-11: preview must show the same (zero) tax an unregistered
  // business will actually be charged — see gatedTaxConfig.
  const registered = business?.gstHstRegistered ?? false;
  return {
    rows: buildBatchPreview(
      jobs.map((j) => ({
        id: j.id,
        title: j.title,
        price: centsToDollars(j.priceCents),
        customerName: j.customer.name,
        date: toISODateLocal(j.date),
        taxes: gatedTaxConfig(registered, taxConfigForJob(business, j.property?.province, j.customer.province)).taxes,
      }))
    ),
  };
}

/**
 * Commit the batch. Preview-then-commit: EVERY jobId is re-validated
 * (belongs to this business, COMPLETED, still uninvoiced). If ANY job fails
 * validation, nothing is created.
 */
export async function confirmBatchInvoices(
  jobIds: string[]
): Promise<ConfirmBatchResult> {
  const locale = await getLocale();
  const limited = await checkLimit(await clientKey('batch:confirm'), locale);
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: t(locale, 'billing.errors.loginAgain') };
  }

  // Sorted so concurrent confirms lock job rows in the same order and
  // cannot deadlock each other (2026-12-24 architect M2).
  const ids = [...new Set((jobIds ?? []).filter((id) => typeof id === 'string' && id))].sort();
  if (ids.length === 0) return { error: t(locale, 'billing.errors.nothingSelected') };

  const jobs = await prisma.job.findMany({
    where: { id: { in: ids }, businessId },
    include: {
      customer: { select: { id: true, name: true, province: true } },
      invoices: { where: { businessId }, select: { id: true, status: true } },
      property: { select: { province: true } },
    },
  });

  const allValid =
    jobs.length === ids.length &&
    // D2: voided invoices don't block re-billing; any live one does.
    jobs.every((j) => j.status === 'COMPLETED' && jobIsUninvoiced(j.invoices));
  if (!allValid) return { error: t(locale, 'billing.errors.someInvalid') };

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { timezone: true, regionCode: true, taxRegion: true, gstHstRegistered: true },
  });
  const invoiceDate = localMidnight(
    todayInTimezone(business?.timezone, business?.regionCode)
  );
  // 2026-12-11: an unregistered business charges no tax (gatedTaxConfig).
  // Before this, every batch invoice billed 13% HST regardless of
  // registration — the same M2 hole the manual invoice path closed.
  const registered = business?.gstHstRegistered ?? false;

  const numbers: string[] = [];
  const createdIds: string[] = [];
  let createdCount = 0;

  // M2 (2026-12-24 architect): the validation above runs OUTSIDE the
  // transaction, so two tabs confirming the same batch both passed it
  // and both created a full set of UNPAID invoices (deposits applied
  // twice). Inside the transaction, first take a row write-lock on
  // every job (updateMany on the row blocks a concurrent confirm until
  // this transaction commits, the recordPayment idiom), then RE-READ
  // and re-validate COMPLETED + still-uninvoiced, and build only from
  // those fresh rows. The sentinel aborts the transaction so a stale
  // confirm creates nothing and gets the same someInvalid message.
  const batchInvalid = new Error('batch-invalid');
  try {
    await prisma.$transaction(async (tx) => {
      for (const id of ids) {
        await tx.job.updateMany({
          where: { id, businessId },
          data: { updatedAt: new Date() },
        });
      }
      const freshJobs = await tx.job.findMany({
        where: { id: { in: ids }, businessId },
        include: {
          customer: { select: { id: true, name: true, province: true } },
          invoices: { where: { businessId }, select: { id: true, status: true } },
          property: { select: { province: true } },
        },
      });
      const stillValid =
        freshJobs.length === ids.length &&
        freshJobs.every((j) => j.status === 'COMPLETED' && jobIsUninvoiced(j.invoices));
      if (!stillValid) throw batchInvalid;
      // Deterministic build order (sorted ids), from the fresh rows.
      const orderedJobs = ids
        .map((id) => freshJobs.find((j) => j.id === id))
        .filter((j): j is (typeof freshJobs)[number] => j !== undefined);
      createdCount = orderedJobs.length;

      for (const job of orderedJobs) {
        // Server-side money math - never trusts client values. Per-line tax
        // through the shared engine, identical to the batch preview.
        // job.priceCents is the pre-tax subtotal in cents; tax is computed on
        // the dollar value and stored back as cents. Slice 2: each job's tax
        // follows its own service property province (pure computation, so
        // it is safe inside this $transaction callback).
        const subtotalCents = job.priceCents;
        const subtotal = centsToDollars(subtotalCents);
        const taxConfig = taxConfigForJob(business, job.property?.province, job.customer.province);
        const gated = gatedTaxConfig(registered, taxConfig);
        const taxRate = gated.taxRate;
        const { taxAmount, breakdown: taxBreakdown } = calcTax(subtotal, {
          taxes: gated.taxes,
        });
        const total = round2(subtotal + taxAmount);
        const number = await nextDocumentNumber(tx, businessId, 'INVOICE');

        const invoice = await tx.invoice.create({
          data: {
            number,
            date: invoiceDate,
            dueAt: invoiceDueAt(invoiceDate, business?.timezone ?? 'America/Toronto'),
            subtotalCents,
            taxRate,
            // 2026-11-06 deep test: without taxType the detail page cannot
            // split the stored rate into lines and renders one bogus line
            // ("GST 14.975%") for a Quebec invoice. gatedTaxConfig derives
            // it from the same config that produced the rate.
            taxType: gated.taxType,
            taxAmountCents: dollarsToCents(taxAmount) ?? BigInt(0),
            totalCents: dollarsToCents(total) ?? BigInt(0),
            status: 'UNPAID',
            notes: `Batch invoice for job "${job.title}"`,
            customerId: job.customer.id,
            businessId,
            jobId: job.id,
            milestoneLabel: null,
          },
        });
        await writeInvoiceTaxLines(tx, invoice.id, taxBreakdown, subtotal);
        await tx.invoiceLineItem.create({
          data: {
            invoiceId: invoice.id,
            description: job.title,
            qty: 1,
            unitPriceCents: subtotalCents,
            position: 0,
          },
        });
        // 2026-12-15 deep test (F-1): apply any collected quote deposit.
        await applyQuoteDepositsToInvoiceTx(tx, {
          businessId,
          jobNotes: job.notes,
          invoiceId: invoice.id,
          invoiceTotalCents: invoice.totalCents,
        });
        numbers.push(number);
        createdIds.push(invoice.id);
      }

      await tx.automationLog.create({
        data: {
          businessId,
          kind: 'BATCH_INVOICE',
          summary: `Batch-created ${createdCount} invoice(s): ${numbers.join(', ')}`,
          metaJson: JSON.stringify({
            count: createdCount,
            invoiceIds: createdIds,
            jobIds: ids,
            invoiceNumbers: numbers,
          }),
        },
      });
    });
  } catch (err) {
    if (err === batchInvalid) {
      return { error: t(locale, 'billing.errors.someInvalid') };
    }
    throw err;
  }

  revalidatePath('/invoices');
  revalidatePath('/jobs');
  return { ok: true, created: createdCount };
}

/**
 * Create ONE milestone/progress invoice against a job. No redirect - the
 * caller routes the user afterwards.
 */
export async function createMilestoneInvoice(
  jobId: string,
  input: { label: string; amount: number | string; description?: string | null }
): Promise<MilestoneResult> {
  const locale = await getLocale();
  const limited = await checkLimit(await clientKey('milestone:create'), locale);
  if (limited) return limited;

  let businessId: string;
  try {
    ({ businessId } = await requireAuth());
  } catch {
    return { error: t(locale, 'billing.errors.loginAgain') };
  }

  const job = await prisma.job.findFirst({
    where: { id: jobId, businessId },
    include: {
      customer: { select: { id: true, province: true } },
      property: { select: { province: true } },
    },
  });
  if (!job) return { error: t(locale, 'billing.errors.jobNotFound') };
  if (job.status === 'CANCELLED')
    return { error: t(locale, 'billing.errors.jobCancelled') };

  const validated = validateMilestoneInput(input);
  if (!validated.ok) return { error: t(locale, validated.errorKey) };
  const { label, amount, description } = validated.clean;

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { timezone: true, regionCode: true, taxRegion: true, gstHstRegistered: true },
  });
  // Slice 2: a milestone invoice taxes where the job's service property is,
  // falling back to the customer's province, then the business region.
  // 2026-12-11: gated on registration, like the batch path above — an
  // unregistered business charges no tax.
  const taxConfig = taxConfigForJob(business, job.property?.province, job.customer.province);
  const gated = gatedTaxConfig(business?.gstHstRegistered ?? false, taxConfig);
  const taxRate = gated.taxRate;

  const subtotal = round2(amount);
  // Per-line tax through the shared engine (see confirmBatchInvoices).
  const { taxAmount, breakdown: taxBreakdown } = calcTax(subtotal, {
    taxes: gated.taxes,
  });
  const total = round2(subtotal + taxAmount);
  const invoiceDate = localMidnight(
    todayInTimezone(business?.timezone, business?.regionCode)
  );

  const invoice = await prisma.$transaction(async (tx) => {
    // Number generated inside the same transaction as the insert (M4).
    const number = await nextDocumentNumber(tx, businessId, 'INVOICE');
    const inv = await tx.invoice.create({
      data: {
        number,
        date: invoiceDate,
        dueAt: invoiceDueAt(invoiceDate, business?.timezone ?? 'America/Toronto'),
        subtotalCents: dollarsToCents(subtotal) ?? BigInt(0),
        taxRate,
        // 2026-11-06 deep test: store the tax type so the detail page can
        // split the rate into lines (see confirmBatchInvoices).
        taxType: gated.taxType,
        taxAmountCents: dollarsToCents(taxAmount) ?? BigInt(0),
        totalCents: dollarsToCents(total) ?? BigInt(0),
        status: 'UNPAID',
        notes: `Milestone invoice: ${label}`,
        customerId: job.customer.id,
        businessId,
        jobId: job.id,
        milestoneLabel: label,
      },
    });
    await writeInvoiceTaxLines(tx, inv.id, taxBreakdown, subtotal);
    await tx.invoiceLineItem.create({
      data: {
        invoiceId: inv.id,
        description: `${label} - ${description || job.title}`,
        qty: 1,
        unitPriceCents: dollarsToCents(subtotal) ?? BigInt(0),
        position: 0,
      },
    });
    // 2026-12-15 deep test (F-1): apply any collected quote deposit.
    await applyQuoteDepositsToInvoiceTx(tx, {
      businessId,
      jobNotes: job.notes,
      invoiceId: inv.id,
      invoiceTotalCents: inv.totalCents,
    });
    return inv;
  });

  revalidatePath('/invoices');
  revalidatePath(`/jobs/${job.id}`);
  return { ok: true, invoiceId: invoice.id };
}
