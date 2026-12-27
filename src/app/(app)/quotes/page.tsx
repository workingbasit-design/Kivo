import { redirect } from 'next/navigation';
import { requireAuth } from '@/lib/auth';
import { canSeePrices } from '@/lib/roles';
import { FOLLOWUP_AFTER_DAYS, DAY_MS } from '@/lib/revenue';
import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';
import { getLocale } from '@/lib/i18n/server';
import { t, type Locale } from '@/lib/i18n';
import { QUOTE_STATUSES } from '@/lib/validations';
import { centsToDollars } from '@/lib/money';
import { isQuoteExpired } from '@/lib/quote-expiry';
import { convertedQuoteNumbers } from '@/lib/quotes';
import { quoteAgreedTotal } from '@/lib/quote-totals';
import { getTaxConfig } from '@/lib/tax';
import QuotesClient, { type QuoteListItem, type StaleQuoteItem } from './QuotesClient';
import type { ExportColumn } from '@/components/ExportButtons';
import { parseListLimit, takeWithProbe, sliceListPage } from '@/lib/list-page';
import { ListMore } from '../_components/ListMore';

const FILTERS = ['ALL', ...QUOTE_STATUSES] as const;

/**
 * Follow-up threshold, evaluated fresh per request. Plain module helper
 * (not a component) so the impure Date.now() stays out of render.
 */
function followupThreshold(): Date {
  return new Date(Date.now() - FOLLOWUP_AFTER_DAYS * DAY_MS);
}

export default async function QuotesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; limit?: string }>;
}) {
  const { businessId, role } = await requireAuth();

  // SEE_PRICES gate: quote totals are money data. Viewers without the
  // capability (technicians) are bounced to their dashboard before any
  // query runs.
  if (!canSeePrices(role)) {
    redirect('/dashboard');
  }

  const { status, limit: limitParam } = await searchParams;
  const limit = parseListLimit(limitParam);
  const initialFilter = FILTERS.includes(status as (typeof FILTERS)[number])
    ? (status as (typeof FILTERS)[number])
    : 'ALL';
  const locale: Locale = await getLocale();

  // M3: the quote list is a bounded page (newest first); tab switching still
  // filters that page in memory on the client. `totalQuotes` is an exact
  // database count so the footer can say how much is not on screen.
  const [business, fetchedQuotes, totalQuotes, convertedJobs, staleRows, modalCustomers, modalTemplates] = await Promise.all([
    prisma.business.findUnique({
      where: { id: businessId },
      select: { currency: true, name: true, regionCode: true, timezone: true, taxRegion: true, gstHstRegistered: true },
    }),
    prisma.quote.findMany({
      where: { businessId },
      include: {
        customer: { select: { name: true } },
        addons: { select: { priceCents: true, selected: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: takeWithProbe(limit),
    }),
    prisma.quote.count({ where: { businessId } }),
    // P1.0-D Tier C: the converted-quote exclusion set must stay complete — capping it would wrongly count converted quotes as open pipeline.
    // 2026-11-05: jobs stamped with the conversion marker, so converted
    // quotes can be excluded from the open-pipeline total (they keep
    // APPROVED by design). Tenant-scoped like every other query here.
    prisma.job.findMany({
      where: { businessId, notes: { startsWith: 'Converted from quote ' } },
      select: { notes: true },
    }),
    // Follow-up queue: SENT quotes waiting >3 days, longest-waiting first.
    prisma.quote.findMany({
      where: {
        businessId,
        status: 'SENT',
        updatedAt: { lt: followupThreshold() },
      },
      select: {
        id: true,
        number: true,
        totalCents: true,
        taxType: true,
        taxRate: true,
        status: true,
        addons: { select: { priceCents: true, selected: true } },
        updatedAt: true,
        customer: { select: { name: true, phone: true } },
      },
      orderBy: { updatedAt: 'asc' },
      take: 5,
    }),
    // Quotes redesign: the New Quote modal wraps the real QuoteForm, so
    // the list page supplies its customers + templates like /quotes/new.
    prisma.customer.findMany({
      where: { businessId, archivedAt: null },
      // 2026-12-09 quote-tax fix: the province drives the tax default
      // when a customer is picked (mirrors the invoice form).
      select: { id: true, name: true, province: true },
      orderBy: { name: 'asc' },
      take: LIST_MAX_SIZE,
    }),
    prisma.quoteTemplate.findMany({
      where: { businessId },
      include: { items: { orderBy: { position: 'asc' } } },
      orderBy: { updatedAt: 'desc' },
      take: LIST_MAX_SIZE,
    }),
  ]);

  const quotePage = sliceListPage(fetchedQuotes, limit);
  const quoteRows = quotePage.rows;

  const convertedNumbers = convertedQuoteNumbers(convertedJobs.map((j) => j.notes));
  // List rows (and the open-pipeline total derived from them) show the
  // AGREED total for approved quotes: base + selected add-ons + tax on
  // them (2026-12-29 tester: approved QC quote listed $172.46 base
  // while the agreed total was $195.46). Draft/sent/declined rows keep
  // the stored base exactly.
  const fallbackTaxes = getTaxConfig(business?.regionCode, business?.taxRegion).taxes;
  const agreedTotal = (q: {
    status: string;
    totalCents: bigint;
    taxType: string | null;
    taxRate: number | null;
    addons: { priceCents: bigint; selected: boolean }[];
  }) =>
    q.status === 'APPROVED'
      ? quoteAgreedTotal(
          centsToDollars(q.totalCents),
          q.taxType,
          q.taxRate,
          business?.gstHstRegistered ?? false,
          fallbackTaxes,
          q.addons.map((a) => ({
            price: centsToDollars(a.priceCents),
            selected: a.selected,
          }))
        )
      : centsToDollars(q.totalCents);
  const quotes: QuoteListItem[] = quoteRows.map((q) => ({
    id: q.id,
    number: q.number,
    title: q.title,
    total: agreedTotal(q),
    status: q.status,
    createdAt: q.createdAt.toISOString(),
    customer: { name: q.customer.name },
    expiresAt: q.expiresAt ? q.expiresAt.toISOString() : null,
    expired: isQuoteExpired({ status: q.status, expiresAt: q.expiresAt }),
    converted: convertedNumbers.has(q.number),
  }));

  const staleQuotes: StaleQuoteItem[] = staleRows.map((q) => ({
    id: q.id,
    number: q.number,
    total: agreedTotal(q),
    updatedAt: q.updatedAt.toISOString(),
    customer: { name: q.customer.name, phone: q.customer.phone },
  }));

  // Follow-up links go to the detail page: only the share token's hash
  // is stored, so no usable /q/[token] URL can be reconstructed here —
  // the old code linked the hash itself, a dead "expired or invalid"
  // link (2026-12-12 architect defect 4). The detail page offers
  // Regenerate for a copyable link.
  const followupLinks: Record<string, string> = {};
  for (const q of staleRows) {
    followupLinks[q.id] = `/quotes/${q.id}`;
  }

  // Export columns are static per locale; rows are computed client-side from
  // the currently filtered list.
  const exportColumns: ExportColumn[] = [
    { key: 'number', label: t(locale, 'exports.colNumber') },
    { key: 'title', label: t(locale, 'exports.colTitle') },
    { key: 'customer', label: t(locale, 'exports.colCustomer') },
    { key: 'date', label: t(locale, 'exports.colDate') },
    { key: 'status', label: t(locale, 'exports.colStatus') },
    { key: 'total', label: t(locale, 'exports.colTotal'), kind: 'money' },
  ];
  const exportFileBase = `everyjob-quotes-${new Date().toISOString().slice(0, 10)}`;

  const filterLabels = {
    ALL: t(locale, 'quotes.list.filterAll'),
    DRAFT: t(locale, 'quotes.list.filterDraft'),
    SENT: t(locale, 'quotes.list.filterSent'),
    APPROVED: t(locale, 'quotes.list.filterApproved'),
    DECLINED: t(locale, 'quotes.list.filterDeclined'),
  } as Record<(typeof FILTERS)[number], string>;

  return (
    <>
    <QuotesClient
      quotes={quotes}
      staleQuotes={staleQuotes}
      followupLinks={followupLinks}
      business={business}
      locale={locale}
      exportColumns={exportColumns}
      exportFileBase={exportFileBase}
      filterLabels={filterLabels}
      initialFilter={initialFilter}
      customers={modalCustomers}
      taxConfig={getTaxConfig(business?.regionCode, business?.taxRegion)}
      templates={modalTemplates.map((tpl) => ({
        id: tpl.id,
        name: tpl.name,
        items: tpl.items.map((li) => ({
          desc: li.description,
          qty: String(li.qty),
          rate: String(centsToDollars(li.unitPriceCents)),
          cost:
            li.unitCostCents == null
              ? ''
              : String(centsToDollars(li.unitCostCents)),
        })),
      }))}
      gstHstRegistered={business?.gstHstRegistered ?? false}
    />
      <ListMore
        shown={quotes.length}
        total={totalQuotes}
        nextLimit={quotePage.nextLimit}
        locale={locale}
        basePath="/quotes"
        params={{ status }}
      />
    </>
  );
}
