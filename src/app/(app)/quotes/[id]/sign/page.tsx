import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from '@/components/icons';
import { requireAuth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { getTaxConfig, splitStoredTax } from '@/lib/tax';
import { quoteAgreedTotal, quoteDisplayTax, quoteTaxApplies } from '@/lib/quote-totals';
import { formatMoney, centsToDollars } from '@/lib/money';
import { formatDateShort } from '@/lib/utils';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import SignPrepareClient from './SignPrepareClient';
import { PageTitle } from '../../../_components/PageTitle';

/** Owner-side: place signature/date/initials fields on the quote document. */
export default async function SignPreparePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { businessId } = await requireAuth();
  const { id } = await params;

  const locale = await getLocale();
  const L = (path: string) => t(locale, path);

  const quote = await prisma.quote.findFirst({
    where: { id, businessId },
    include: {
      customer: { select: { name: true, phone: true } },
      business: {
        select: { name: true, regionCode: true, taxRegion: true, gstHstRegistered: true },
      },
      addons: {
        select: { id: true, title: true, priceCents: true, selected: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      },
    },
  });
  if (!quote) notFound();

  // Same display-tax rule as the quote detail page: the stored total is
  // tax-inclusive only when the business is GST/HST registered (M2), so
  // an unregistered business shows no tax lines (2026-11-13 deep test).
  const taxConfig = getTaxConfig(
    quote.business.regionCode,
    quote.business.taxRegion
  );
  const totalDollars = centsToDollars(quote.totalCents);
  // m37: display the tax the quote was built with (legacy null falls back
  // to the business region, as before).
  const { taxable: subtotal, taxLines } = quoteDisplayTax(
    totalDollars,
    quote.taxType != null && quote.taxRate != null
      ? splitStoredTax(quote.taxType, quote.taxRate)
      : taxConfig.taxes,
    quoteTaxApplies(
      quote.business.gstHstRegistered,
      quote.taxType,
      quote.taxRate
    )
  );
  // Selected add-ons are part of the signed bundle: the document total
  // must be the agreed total incl. add-ons + their tax, matching the
  // public /sign page (2026-12-22 deep test: prepare showed $113 base
  // for a $135.60 approved quote).
  const selectedAddons = quote.addons.filter((a) => a.selected);
  const agreedTotal = quoteAgreedTotal(
    totalDollars,
    quote.taxType,
    quote.taxRate,
    quote.business.gstHstRegistered,
    taxConfig.taxes,
    quote.addons.map((a) => ({
      price: centsToDollars(a.priceCents),
      selected: a.selected,
    }))
  );

  return (
    <div className="space-y-6 max-w-3xl">
      <Link
        href={`/quotes/${quote.id}`}
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-2 hover:text-ink"
      >
        <ArrowLeft size={14} /> {L('common.back')}
      </Link>

      <PageTitle
        title={L('esign.prepareTitle')}
        summary={L('esign.prepareHint')}
      />

      <SignPrepareClient
        quoteId={quote.id}
        quoteNumber={quote.number}
        quoteTitle={quote.title}
        customerName={quote.customer.name}
        customerPhone={quote.customer.phone}
        regionCode={quote.business.regionCode}
        strings={{
          fieldSignature: L('esign.fieldSignature'),
          fieldDate: L('esign.fieldDate'),
          fieldInitials: L('esign.fieldInitials'),
          sendLink: L('esign.sendLink'),
          phone: L('customers.phone'),
          remove: L('common.delete'),
          shareTitle: L('esign.shareTitle'),
          shareHint: L('esign.shareHint'),
          copyLink: L('esign.copyLink'),
          copied: L('esign.copied'),
          legalLine: L('esign.legalLine'),
        }}
      >
        {/* The quote as a signable document. Tap it to place the selected field. */}
        <div className="rounded-xl border border-line bg-surface p-6 md:p-8">
          <div className="border-b border-line pb-5 mb-5">
            <p className="text-[11px] font-bold text-ink-2">
              {quote.business.name}
            </p>
            <h2 className="text-xl font-bold text-ink mt-1">
              {quote.number} · {quote.title}
            </h2>
            <p className="text-xs text-ink-2 mt-1">
              {t(locale, 'quotes.sign.preparedFor')
                .replace('{date}', formatDateShort(quote.createdAt))
                .replace('{name}', quote.customer.name)}
            </p>
          </div>

          <dl className="space-y-1.5 text-sm">
            <div className="flex justify-between text-ink-2">
              <dt>Subtotal</dt>
              <dd className="font-semibold">
                {formatMoney(subtotal, 'CAD')}
              </dd>
            </div>
            {taxLines.map((l) => (
              <div key={l.name} className="flex justify-between text-ink-2">
                <dt>
                  {l.name} {l.rate}%
                </dt>
                <dd className="font-semibold">{formatMoney(l.amount, 'CAD')}</dd>
              </div>
            ))}
            {selectedAddons.length > 0 && (
              <>
                <div className="flex justify-between text-ink-2">
                  <dt>{L('quotes.portal.includedAddons')}</dt>
                  <dd />
                </div>
                {selectedAddons.map((a) => (
                  <div key={a.id} className="flex justify-between text-ink-2">
                    <dt>{a.title}</dt>
                    <dd className="font-semibold">
                      +{formatMoney(centsToDollars(a.priceCents), 'CAD')}
                    </dd>
                  </div>
                ))}
              </>
            )}
            <div className="flex justify-between text-base pt-1">
              <dt className="font-bold text-ink">
                {selectedAddons.length > 0 ? L('quotes.portal.yourTotal') : 'Total'}
              </dt>
              <dd className="font-bold text-ink">
                {formatMoney(agreedTotal, 'CAD')}
              </dd>
            </div>
          </dl>
        </div>
      </SignPrepareClient>
    </div>
  );
}
