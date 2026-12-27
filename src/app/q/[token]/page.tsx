import { headers } from 'next/headers';
import { CheckCircle2, Clock, FileText, MessageCircle, Phone, XCircle } from '@/components/icons';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable } from '@/lib/rate-limit-durable';
import { isLegacyCuid, resolveShareToken } from '@/lib/share';
import { waLink } from '@/lib/whatsapp';
import { Card } from '@/components/kit';
import { StatusPill } from '@/app/(app)/_components/status-ui';
import { formatCents, centsToDollars } from '@/lib/money';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { getTaxConfig, splitStoredTax } from '@/lib/tax';
import {
  quoteAddonTaxes,
  quoteBreakdownWithAddons,
  quoteDisplayTax,
  quoteTaxApplies,
  quoteTotalWithAddons,
} from '@/lib/quote-totals';
import QuotePortalActions from '@/components/QuotePortalActions';
import { isQuoteExpired } from '@/lib/quote-expiry';
import PortalNotice from '@/components/PortalNotice';
import PayDepositButton from '@/components/PayDepositButton';
import { clientIpFromHeaders } from '@/lib/client-ip';
import { LanguageToggle } from '@/components/LanguageToggle';

/**
 * Public client portal for a quote. No authentication - the share token in
 * the URL is the only capability. The page loads exactly one quote and its
 * own business/customer, nothing else.
 */

const PORTAL_LIMIT = { limit: 30, windowMs: 60 * 1000 };

async function clientIp(): Promise<string> {
  return clientIpFromHeaders(await headers());
}

export default async function QuotePortalPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ paid?: string }>;
}) {
  const { token } = await params;
  const { paid } = await searchParams;

  const rl = await rateLimitDurable(`portal:quote:${await clientIp()}`, PORTAL_LIMIT);
  if (!rl.ok) return <PortalNotice variant="rate-limited" />;

  // Old cuid-based links are retired - friendly message, no data lookup.
  if (isLegacyCuid(token)) return <PortalNotice variant="legacy" />;

  const resolved = await resolveShareToken(token, 'QUOTE');
  if (!resolved.ok) return <PortalNotice variant="expired" />;

  // S11 (2026-12-27 architect): a token row with a null quoteId must
  // never reach the query. Passing `id: undefined` drops the id filter
  // and findFirst would return the first quote of the business.
  const quoteId = resolved.rec.quoteId;
  if (!quoteId) return <PortalNotice variant="expired" />;

  const quote = await prisma.quote.findFirst({
    where: {
      id: quoteId,
      businessId: resolved.rec.businessId,
    },
    select: {
      id: true,
      number: true,
      title: true,
      totalCents: true,
      taxType: true,
      taxRate: true,
      status: true,
      expiresAt: true,
      depositAmountCents: true,
      createdAt: true,
      customer: { select: { name: true } },
      addons: {
        select: { id: true, title: true, priceCents: true, selected: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      },
      deposits: {
        where: { status: 'COMPLETED' },
        select: { amountCents: true },
      },
      business: {
        select: {
          name: true,
          logoUrl: true,
          phone: true,
          whatsappNumber: true,
          address: true,
          regionCode: true,
          taxRegion: true,
          timezone: true,
          currency: true,
          gstHstRegistered: true,
          stripeConnection: {
            select: { chargesEnabled: true, livemode: true, liveConfirmedAt: true },
          },
        },
      },
    },
  });

  if (!quote) return <PortalNotice variant="expired" />;

  const locale = await getLocale();
  const L = (path: string) => t(locale, path);
  const moneyLocale = locale === 'fr' ? 'fr' : 'en';
  const dateLocale = locale === 'fr' ? 'fr-CA' : 'en-CA';

  // E8: Tax breakdown — same display rule as the owner-side quote page.
  // The stored total is tax-inclusive only when the business is GST/HST
  // registered (M2); an unregistered business shows no tax lines, so the
  // customer never sees phantom tax backed out of the total (2026-11-13
  // deep test: $150 ON quote showed a fictional "HST 13% $17.26").
  const taxConfig = getTaxConfig(quote.business.regionCode, quote.business.taxRegion);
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

  const selectedAddons = quote.addons.filter((a) => a.selected);
  // Add-on prices are pre-tax: the agreed total is the tax-inclusive
  // base + selected add-ons + tax on those add-ons at the quote's tax
  // treatment, matching what invoicing the converted job bills
  // (2026-12-16 Leg B: $113 base + $20 add-on showed $133, billed
  // $135.60). Unselected add-ons never affect the total.
  const addonTaxes = quoteAddonTaxes(
    quote.business.gstHstRegistered,
    quote.taxType,
    quote.taxRate,
    taxConfig.taxes
  );
  const approvedTotalCents = BigInt(
    Math.round(
      quoteTotalWithAddons(
        subtotal,
        selectedAddons.map((a) => ({
          price: centsToDollars(a.priceCents),
          selected: true,
        })),
        addonTaxes
      ) * 100
    )
  );
  // Breakdown with selected add-ons (2026-12-23 tester Leg B): tax
  // recomputed on base + add-ons so the printed lines sum to the
  // agreed total, instead of base-only lines + a higher "your total".
  const breakdown =
    selectedAddons.length > 0
      ? quoteBreakdownWithAddons(
          subtotal,
          selectedAddons.map((a) => ({
            price: centsToDollars(a.priceCents),
            selected: true,
          })),
          addonTaxes
        )
      : null;
  const displayTaxLines = breakdown ? breakdown.taxLines : taxLines;

  // Deposit state: owner-set deposit amount minus completed/recorded deposits.
  const depositTarget = quote.depositAmountCents ?? BigInt(0);
  const depositPaid = quote.deposits.reduce((s, d) => s + d.amountCents, BigInt(0));
  const depositRemaining = depositTarget > depositPaid ? depositTarget - depositPaid : BigInt(0);
  const stripeConn = quote.business.stripeConnection;
  const stripeLive = stripeConn?.livemode === true;
  const canPayDepositOnline =
    stripeConn?.chargesEnabled === true && (!stripeLive || !!stripeConn?.liveConfirmedAt);
  const showDeposit =
    quote.status === 'APPROVED' && depositTarget > BigInt(0) && depositRemaining > BigInt(0) && canPayDepositOnline;

  const whatsappHref = waLink(
    quote.business.whatsappNumber || quote.business.phone,
    L('quotes.portal.whatsappPrefill')
      .replace('{business}', quote.business.name)
      .replace('{number}', quote.number),
    quote.business.regionCode
  );

  return (
    <div className="min-h-screen bg-paper font-sans">
      <main className="max-w-lg mx-auto px-4 py-8 space-y-5">
        <div className="text-center">
          {quote.business.logoUrl ? (
            <img
              src={quote.business.logoUrl}
              alt={`${quote.business.name} logo`}
              className="w-16 h-16 rounded-2xl object-contain mx-auto mb-3 border border-line bg-surface"
            />
          ) : (
            <div className="w-11 h-11 rounded-xl bg-asphalt flex items-center justify-center mx-auto mb-3">
              <FileText className="w-6 h-6 text-hero-ink" />
            </div>
          )}
          <h1 className="text-xl font-bold text-ink tracking-tight">{quote.business.name}</h1>
          <p className="text-sm text-ink-2 mt-0.5">{L('quotes.portal.quoteFor')} {quote.customer.name}</p>
        </div>

        {paid === '1' && (
          <div className="rounded-2xl border border-line bg-ok-bg px-4 py-3 text-sm font-semibold text-ok text-center">
            {L('payments.depositPaidThanks')}
          </div>
        )}

        <Card className="p-6">
          <div className="flex items-start justify-between gap-3 mb-4">
            <div>
              <p className="text-xs font-semibold text-ink-2">{quote.number}</p>
              <h2 className="text-lg font-bold text-ink mt-0.5">{quote.title}</h2>
              <p className="text-xs text-ink-2 mt-1">
                {L('quotes.portal.issued')} {quote.createdAt.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short', year: 'numeric' })}
              </p>
              {/* Slice 5: validity, rendered in the BUSINESS timezone —
                  expiresAt is end-of-day there, so a viewer-side format
                  could shift the date. */}
              {quote.expiresAt && (
                <p className="text-xs text-ink-2 mt-1">
                  {L('quotes.expiry.validUntil')}{' '}
                  {quote.expiresAt.toLocaleDateString(dateLocale, {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    timeZone: quote.business.timezone ?? 'America/Toronto',
                  })}
                </p>
              )}
            </div>
            <StatusPill status={quote.status} locale={locale} />
          </div>

          <div className="border-t border-line pt-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm text-ink-2">{L('quotes.portal.subtotal')}</span>
              <span className="text-sm font-semibold text-ink">${subtotal.toFixed(2)}</span>
            </div>
            {breakdown &&
              selectedAddons.map((a) => (
                <div key={a.id} className="flex items-center justify-between">
                  <span className="text-sm text-ink-2">
                    {L('quotes.portal.includedAddons')} · {a.title}
                  </span>
                  <span className="text-sm font-semibold text-ink">
                    +{formatCents(a.priceCents, quote.business.currency, moneyLocale)}
                  </span>
                </div>
              ))}
            {displayTaxLines.map((tx) => (
              <div key={tx.name} className="flex items-center justify-between">
                <span className="text-sm text-ink-2">{tx.name} ({tx.rate}%)</span>
                <span className="text-sm font-semibold text-ink">${tx.amount.toFixed(2)}</span>
              </div>
            ))}
            <div className="flex items-center justify-between border-t border-line pt-2">
              <span className="text-sm text-ink-2">{L('quotes.portal.total')}</span>
              <span className="text-2xl font-bold text-ink tracking-tight">{formatCents(breakdown ? approvedTotalCents : quote.totalCents, quote.business.currency, moneyLocale)}</span>
            </div>
          </div>
        </Card>

        {/* Slice 5: an expired SENT quote shows the expired notice
            instead of the accept/decline actions (the server decision
            action enforces the same gate). */}
        {quote.status === 'SENT' && isQuoteExpired(quote) ? (
          <Card className="p-6 text-center">
            <XCircle size={32} className="mx-auto text-danger mb-2" />
            <p className="text-sm font-semibold text-ink">{L('quotes.expiry.expired')}</p>
            <p className="text-sm text-ink-2 mt-1">{L('quotes.expiry.expiredNote')}</p>
          </Card>
        ) : quote.status === 'SENT' ? (
          <Card className="p-6">
            <QuotePortalActions
              token={token}
              addons={quote.addons.map((a) => ({
                id: a.id,
                title: a.title,
                price: centsToDollars(a.priceCents),
                selected: a.selected,
              }))}
              baseTotal={centsToDollars(quote.totalCents)}
              baseTaxable={subtotal}
              addonTaxes={addonTaxes}
              currency={quote.business.currency}
              strings={{
                addonsTitle: L('quotes.portal.addonsTitle'),
                addonsHint: L('quotes.portal.addonsHint'),
                baseTotal: L('quotes.portal.baseTotal'),
                yourTotal: L('quotes.portal.yourTotal'),
                waitLabel: L('quotes.portal.waitLabel'),
                approveLabel: L('quotes.portal.approveLabel'),
                declineLabel: L('quotes.portal.declineLabel'),
                responseNote: L('quotes.portal.responseNote'),
                errorLabel: L('quotes.portal.errorLabel'),
                signerNameLabel: L('quotes.portal.signerNameLabel'),
                signerNamePlaceholder: L('quotes.portal.signerNamePlaceholder'),
                consentLabel: L('quotes.portal.consentLabel'),
                locale,
              }}
            />
          </Card>
        ) : (
          <Card className="p-6 text-center">
            {quote.status === 'APPROVED' ? (
              <>
                <CheckCircle2 size={32} className="mx-auto text-ok mb-2" />
                <p className="text-sm font-semibold text-ink">{L('quotes.portal.approved')}</p>
                <p className="text-xs text-ink-2 mt-3">{L('quotes.portal.approvedNote')}</p>
              </>
            ) : quote.status === 'DECLINED' ? (
              <>
                <XCircle size={32} className="mx-auto text-ink-2 mb-2" />
                <p className="text-sm font-semibold text-ink">{L('quotes.portal.declined')}</p>
                <p className="text-xs text-ink-2 mt-1">{L('quotes.portal.declinedNote')}</p>
              </>
            ) : (
              <>
                <Clock size={32} className="mx-auto text-ink-2 mb-2" />
                <p className="text-sm font-semibold text-ink">{L('quotes.portal.notReady')}</p>
                <p className="text-xs text-ink-2 mt-1">{L('quotes.portal.notReadyNote')}</p>
              </>
            )}
          </Card>
        )}

        {showDeposit && (
          <Card className="p-6">
            <h2 className="text-sm font-bold text-ink mb-1">{L('payments.depositTitle')}</h2>
            <p className="text-xs text-ink-2 mb-3">
              {depositPaid > BigInt(0)
                ? `${L('payments.depositRemaining')} ${formatCents(depositRemaining, quote.business.currency, moneyLocale)}`
                : L('payments.depositDesc')}
            </p>
            <PayDepositButton
              token={token}
              amount={centsToDollars(depositRemaining)}
              testMode={!stripeLive}
              locale={moneyLocale}
            />
          </Card>
        )}

        {whatsappHref && (
          <a
            href={whatsappHref}
            target="_blank"
            rel="noreferrer"
            className="min-h-[44px] flex items-center justify-center gap-2 w-full bg-wa hover:bg-wa-dark text-hero-ink font-bold text-sm py-3 rounded-2xl transition-colors"
          >
            <MessageCircle size={16} /> {L('quotes.portal.whatsappCta')}
          </a>
        )}

        {quote.business.phone && (
          <p className="text-center">
            <a
              href={`tel:${quote.business.phone.replace(/\s/g, '')}`}
              className="min-h-[44px] inline-flex items-center gap-1.5 text-sm font-semibold text-ink"
            >
              <Phone size={15} /> {quote.business.phone}
            </a>
          </p>
        )}

        {/* E8: Language toggle — customer can switch EN/FR */}
        <div className="flex justify-center pt-2">
          <LanguageToggle current={locale} />
        </div>
      </main>
    </div>
  );
}
