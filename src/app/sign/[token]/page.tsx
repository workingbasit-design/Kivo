import { headers } from 'next/headers';
import Logo from '@/components/Logo';
import { FileText, PenLine } from '@/components/icons';
import {
  resolveSignatureRequest,
  recordView,
  verifyDocHash,
  type SignField,
} from '@/lib/esign';
import { rateLimitDurable } from '@/lib/rate-limit-durable';
import { formatMoney } from '@/lib/money';
import { getTaxConfig } from '@/lib/tax';
import { quoteAgreedTotal } from '@/lib/quote-totals';
import { Card } from '@/components/kit';
import PortalNotice from '@/components/PortalNotice';
import { getLocale } from '@/lib/i18n/server';
import { t, type Locale } from '@/lib/i18n';
import SignClient from './SignClient';
import { clientIpFromHeaders } from '@/lib/client-ip';

/**
 * Public signing page. No authentication - the signing token in the URL
 * is the only capability, exactly like the customer portal. All data is
 * loaded strictly through the resolved token (never a quoteId from the
 * URL), so one business's quote can never leak to another token holder.
 */

const SIGN_LIMIT = { limit: 30, windowMs: 60 * 1000 };

async function clientIp(): Promise<string> {
  return clientIpFromHeaders(await headers());
}

function parseFields(fieldsJson: string): SignField[] {
  try {
    const parsed: unknown = JSON.parse(fieldsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f): f is SignField =>
        !!f &&
        typeof f === 'object' &&
        (f as { type?: unknown }).type !== undefined &&
        ['signature', 'date', 'initials'].includes((f as { type: string }).type) &&
        typeof (f as { x?: unknown }).x === 'number' &&
        typeof (f as { y?: unknown }).y === 'number'
    );
  } catch {
    return [];
  }
}

const FIELD_LABEL: Record<SignField['type'], string> = {
  signature: 'esign.fieldSignature',
  date: 'esign.fieldDate',
  initials: 'esign.fieldInitials',
};

function FieldMarker({
  field,
  locale,
}: {
  field: SignField;
  locale: Locale;
}) {
  // Field coords are fractions (0..1) from the owner prepare UI; tolerate
  // pixel values defensively by clamping into the container.
  const left = Math.min(100, Math.max(0, field.x <= 1 ? field.x * 100 : field.x));
  const top = Math.min(100, Math.max(0, field.y <= 1 ? field.y * 100 : field.y));
  return (
    <span
      className="pointer-events-none absolute z-10 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border border-asphalt/30 bg-asphalt/90 px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-hero-ink"
      style={{ left: `${left}%`, top: `${top}%` }}
    >
      <PenLine size={10} />
      {t(locale, FIELD_LABEL[field.type])}
    </span>
  );
}

export default async function SignPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const locale = await getLocale();
  const L = (path: string) => t(locale, path);

  // Token is validated (hash + expiry + revocation) inside
  // resolveSignatureRequest BEFORE anything renders.
  const rl = await rateLimitDurable(`sign:${await clientIp()}`, SIGN_LIMIT);
  if (!rl.ok) return <PortalNotice variant="rate-limited" />;

  const resolved = await resolveSignatureRequest(token);
  if (!resolved) return <PortalNotice variant="expired" />;

  // Tamper evidence: the quote changed after the link went out.
  // Surface the same generic "invalid or expired" notice.
  if (!verifyDocHash(resolved)) return <PortalNotice variant="expired" />;

  // Best-effort first-view audit event; never blocks rendering.
  try {
    await recordView(resolved.businessId, resolved.id, await clientIp());
  } catch {
    /* ignore */
  }

  const { quote, business } = resolved;
  const customerName = quote.customer?.name ?? null;
  const fields = parseFields(resolved.fieldsJson);
  // Agreed total: stored base + selected add-ons + tax on them, exactly
  // as the public quote page computes it. Showing quote.total alone
  // understated the amount being signed when add-ons were selected
  // (2026-12-22 leg B: approved $135.60, this page showed $113).
  const selectedAddons = quote.addons.filter((a) => a.selected);
  const agreedTotal = quoteAgreedTotal(
    quote.total,
    quote.taxType,
    quote.taxRate,
    business.gstHstRegistered,
    getTaxConfig(business.regionCode, business.taxRegion).taxes,
    quote.addons
  );

  return (
    <div className="min-h-screen bg-paper font-sans">
      <header className="bg-asphalt text-hero-ink">
        <div className="mx-auto max-w-lg px-4 py-8">
          <div className="mb-4">
            <Logo tone="onDark" size={28} />
          </div>
          <p className="mb-1 text-[11px] font-semibold text-hero-ink-2">
            {business.name}
          </p>
          <h1 className="text-2xl font-bold tracking-tight">{L('esign.signTitle')}</h1>
        </div>
      </header>

      <main className="mx-auto max-w-lg space-y-5 px-4 py-6 pb-12">
        {/* The quote, rendered as a self-contained document. */}
        <Card className="relative overflow-hidden p-6">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-2">
                <FileText size={12} /> {quote.number}
              </p>
              <h2 className="mt-1 text-lg font-bold text-ink">{quote.title}</h2>
              {customerName && (
                <p className="mt-1 text-sm text-ink-2">{customerName}</p>
              )}
            </div>
            <p className="shrink-0 text-xl font-bold text-ink">
              {formatMoney(agreedTotal, 'CAD', locale)}
            </p>
          </div>

          {selectedAddons.length > 0 && (
            <div className="mb-4 border-t border-line pt-4">
              <p className="mb-2 text-xs font-bold text-ink">
                {L('quotes.portal.includedAddons')}
              </p>
              <ul className="space-y-1.5">
                {selectedAddons.map((a, i) => (
                  <li
                    key={`${a.title}-${i}`}
                    className="flex items-center justify-between text-sm"
                  >
                    <span className="text-ink-2">{a.title}</span>
                    <span className="font-semibold text-ink">
                      +{formatMoney(a.price, 'CAD', locale)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex items-center justify-between border-t border-line pt-3">
                <span className="text-sm font-bold text-ink">
                  {L('quotes.portal.yourTotal')}
                </span>
                <span className="text-lg font-bold text-ink">
                  {formatMoney(agreedTotal, 'CAD', locale)}
                </span>
              </div>
            </div>
          )}

          <div className="rounded-lg bg-surface-2 px-4 py-3">
            <p className="text-xs font-semibold text-ink-2">{business.name}</p>
          </div>

          {/* Placed signing fields overlaid on the document. */}
          {fields.map((f, i) => (
            <FieldMarker key={`${f.type}-${i}`} field={f} locale={locale} />
          ))}
        </Card>

        <SignClient
          token={token}
          signerNameHint={customerName}
          strings={{
            signName: L('esign.signName'),
            signDrawHint: L('esign.signDrawHint'),
            signClear: L('esign.signClear'),
            signButton: L('esign.signButton'),
            signedTitle: L('esign.signedTitle'),
            legalLine: L('esign.legalLine'),
            errorGeneric: L('esign.linkInvalid'),
            retry: L('common.retry'),
            signing: L('common.saving'),
          }}
        />

        <p className="pt-2 text-center text-[11px] text-ink-2">
          {L('esign.poweredBy').replace('{business}', business.name)}
        </p>
      </main>
    </div>
  );
}
