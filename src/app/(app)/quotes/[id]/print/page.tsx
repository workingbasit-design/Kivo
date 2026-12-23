import { notFound, redirect } from 'next/navigation';
import { requireAuth } from '@/lib/auth';
import { canSeePrices } from '@/lib/roles';
import { prisma } from '@/lib/prisma';
import { Card } from '@/components/kit';
import { formatMoney, centsToDollars } from '@/lib/money';
import { getTaxConfig, splitStoredTax } from '@/lib/tax';
import {
  quoteAddonTaxes,
  quoteBreakdownWithAddons,
  quoteDisplayTax,
  quoteTaxApplies,
} from '@/lib/quote-totals';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import PrintButton from '../sign/[requestId]/print/PrintButton';
import { StatusPill } from '../../../_components/status-ui';
import { PageTitle } from '../../../_components/PageTitle';

/**
 * Owner-only print view of a quote (2026-12-23 tester Leg B: quotes had
 * no print/PDF surface at all — /quotes/<id>/print was a 404 and the
 * detail page had no print control). Mirrors the signed-document print
 * page: the owner prints/saves it as PDF via the browser. Tenant-scoped
 * by businessId; SEE_PRICES gate matches the quote detail page.
 * Breakdown lines sum to the agreed total incl. selected add-ons.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

export default async function QuotePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { businessId, role } = await requireAuth();
  if (!canSeePrices(role)) {
    redirect('/dashboard');
  }
  const { id } = await params;

  const quote = await prisma.quote.findFirst({
    where: { id, businessId },
    include: {
      customer: true,
      business: {
        select: {
          name: true,
          phone: true,
          address: true,
          taxId: true,
          qstNumber: true,
          regionCode: true,
          taxRegion: true,
          timezone: true,
          gstHstRegistered: true,
        },
      },
      addons: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
      lineItems: { orderBy: { position: 'asc' } },
    },
  });
  if (!quote) notFound();

  const locale = await getLocale();
  const L = (path: string) => t(locale, path);
  const moneyLocale = locale === 'fr' ? 'fr' : 'en';
  const dateLocale = locale === 'fr' ? 'fr-CA' : 'en-CA';
  const { business } = quote;

  // Same display-tax rules as the pro detail page: stored selection
  // wins, legacy quotes fall back to the business region, and an
  // unregistered business shows no phantom tax lines.
  const taxConfig = getTaxConfig(business.regionCode, business.taxRegion);
  const totalDollars = centsToDollars(quote.totalCents);
  const displayTaxes =
    quote.taxType != null && quote.taxRate != null
      ? splitStoredTax(quote.taxType, quote.taxRate)
      : taxConfig.taxes;
  const { taxable, taxLines } = quoteDisplayTax(
    totalDollars,
    displayTaxes,
    quoteTaxApplies(business.gstHstRegistered, quote.taxType, quote.taxRate)
  );
  const hasLineItems = quote.lineItems.length > 0;
  const itemsSubtotal = round2(
    quote.lineItems.reduce(
      (s, i) => s + i.qty * centsToDollars(i.unitPriceCents),
      0
    )
  );
  const subtotal = hasLineItems ? itemsSubtotal : taxable;
  const discountAmount = hasLineItems
    ? round2(Math.max(0, itemsSubtotal - taxable))
    : 0;
  const showDiscount =
    hasLineItems && quote.discountType != null && discountAmount > 0;
  const discountLabel =
    L('quoteItems.discount') +
    (quote.discountType === 'PERCENT' && quote.discountValue != null
      ? ` (${quote.discountValue}%)`
      : '');

  const selectedAddons = quote.addons.filter((a) => a.selected);
  const breakdown =
    selectedAddons.length > 0
      ? quoteBreakdownWithAddons(
          taxable,
          selectedAddons.map((a) => ({
            price: centsToDollars(a.priceCents),
            selected: true,
          })),
          quoteAddonTaxes(
            business.gstHstRegistered,
            quote.taxType,
            quote.taxRate,
            taxConfig.taxes
          )
        )
      : null;
  const displayTaxLines = breakdown ? breakdown.taxLines : taxLines;
  const agreedTotal = breakdown ? breakdown.total : totalDollars;

  return (
    <div className="min-h-screen bg-paper font-sans">
      <main className="mx-auto max-w-2xl px-4 py-8 print:max-w-none print:px-0 print:py-0">
        <div className="no-print mb-4 flex items-center justify-between">
          <PageTitle title={L('quotes.print.title')} summary={quote.number} />
          <PrintButton label={L('quotes.print.button')} />
        </div>

        <Card className="p-8 print:border-0 print:shadow-none">
          <div className="mb-6 border-b border-line pb-6">
            <p className="text-[11px] font-semibold text-ink-2">
              {business.name}
            </p>
            {[business.address, business.phone].filter(Boolean).length >
              0 && (
              <p className="mt-0.5 text-xs text-ink-2">
                {[business.address, business.phone]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            {(business.taxId || business.qstNumber) && (
              <p className="mt-0.5 text-xs text-ink-2">
                {[
                  business.taxId
                    ? `${L('invoices.taxIdLabel')} ${business.taxId}`
                    : null,
                  business.qstNumber ? `QST ${business.qstNumber}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
            <h1 className="mt-3 text-2xl font-bold text-ink">{quote.title}</h1>
            <p className="mt-1 text-sm text-ink-2">
              {quote.number} · {quote.customer.name}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <StatusPill status={quote.status} locale={locale} />
              <span className="text-xs text-ink-2">
                {L('quotes.portal.issued')}{' '}
                {quote.createdAt.toLocaleDateString(dateLocale, {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                  timeZone: business.timezone ?? 'America/Toronto',
                })}
              </span>
              {quote.expiresAt && (
                <span className="text-xs text-ink-2">
                  · {L('quotes.expiry.validUntil')}{' '}
                  {quote.expiresAt.toLocaleDateString(dateLocale, {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    timeZone: business.timezone ?? 'America/Toronto',
                  })}
                </span>
              )}
            </div>
            <p className="mt-3 text-sm text-ink-2">
              {[quote.customer.phone, quote.customer.email, quote.customer.address]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>

          {hasLineItems && (
            <div className="mb-6">
              <h2 className="mb-2 text-sm font-bold text-ink">
                {L('quoteItems.title')}
              </h2>
              <ul className="divide-y divide-line">
                {quote.lineItems.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-3 py-2.5 text-sm"
                  >
                    <span className="text-ink">
                      {item.description}
                      <span className="block text-xs text-ink-2 tabular-nums">
                        {item.qty} ×{' '}
                        {formatMoney(
                          centsToDollars(item.unitPriceCents),
                          'CAD',
                          moneyLocale
                        )}
                      </span>
                    </span>
                    <span className="font-semibold text-ink tabular-nums">
                      {formatMoney(
                        round2(item.qty * centsToDollars(item.unitPriceCents)),
                        'CAD',
                        moneyLocale
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <dl className="space-y-1.5 border-t border-line pt-4 text-sm tabular-nums">
            <div className="flex justify-between text-ink-2">
              <dt>{L('t10money.subtotalLabel')}</dt>
              <dd className="font-semibold text-ink">
                {formatMoney(subtotal, 'CAD', moneyLocale)}
              </dd>
            </div>
            {showDiscount && (
              <div className="flex justify-between text-ok">
                <dt>{discountLabel}</dt>
                <dd className="font-semibold">
                  −{formatMoney(discountAmount, 'CAD', moneyLocale)}
                </dd>
              </div>
            )}
            {breakdown &&
              selectedAddons.map((a) => (
                <div key={a.id} className="flex justify-between text-ink-2">
                  <dt>
                    {L('quotes.portal.includedAddons')} · {a.title}
                  </dt>
                  <dd className="font-semibold text-ink">
                    +{formatMoney(centsToDollars(a.priceCents), 'CAD', moneyLocale)}
                  </dd>
                </div>
              ))}
            {displayTaxLines.map((l) => (
              <div key={l.name} className="flex justify-between text-ink-2">
                <dt>
                  {l.name} {l.rate}%
                </dt>
                <dd className="font-semibold text-ink">
                  {formatMoney(l.amount, 'CAD', moneyLocale)}
                </dd>
              </div>
            ))}
            <div className="flex items-center justify-between border-t border-line pt-3 text-base">
              <dt className="font-bold text-ink">{L('t10money.totalLabel')}</dt>
              <dd className="text-xl font-bold text-ink">
                {formatMoney(agreedTotal, 'CAD', moneyLocale)}
              </dd>
            </div>
          </dl>
        </Card>
      </main>

      <style>{`@media print { .no-print { display: none; } }`}</style>
    </div>
  );
}
