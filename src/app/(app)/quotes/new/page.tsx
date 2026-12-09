import { redirect } from 'next/navigation';
import { requireAuth } from '@/lib/auth';
import { canSeePrices } from '@/lib/roles';
import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';

import { getTaxConfig } from '@/lib/tax';
import { centsToDollars } from '@/lib/money';
import QuoteForm from './QuoteForm';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { PageTitle } from '../../_components/PageTitle';

export default async function NewQuotePage({
  searchParams,
}: {
  // 2026-11-22 deep test: the template detail page links here with
  // ?template=<id> so a quote starts pre-filled from the template.
  searchParams: Promise<{ template?: string }>;
}) {
  const { businessId, role } = await requireAuth();

  // Slice 4 consistency fix: quotes/new never had the SEE_PRICES gate
  // that the list, detail, and invoices/new pages all carry. Creating a
  // quote means working with prices — technicians bounce to dashboard.
  if (!canSeePrices(role)) {
    redirect('/dashboard');
  }

  const locale = await getLocale();
  const { template: templateId } = await searchParams;

  const [customers, business, templates] = await Promise.all([
    prisma.customer.findMany({
      where: { businessId, archivedAt: null },
      // 2026-12-09 quote-tax fix: the province drives the tax default
      // when a customer is picked (mirrors the invoice form).
      select: { id: true, name: true, province: true },
      orderBy: { name: 'asc' },
      take: LIST_MAX_SIZE,
    }),
    prisma.business.findUnique({
      where: { id: businessId },
      select: { regionCode: true, taxRegion: true, gstHstRegistered: true },
    }),
    // Slice 4: templates for the "start from template" picker.
    prisma.quoteTemplate.findMany({
      where: { businessId },
      include: { items: { orderBy: { position: 'asc' } } },
      orderBy: { updatedAt: 'desc' },
      take: LIST_MAX_SIZE,
    }),
  ]);

  const taxConfig = getTaxConfig(business?.regionCode, business?.taxRegion);

  return (
    <div className="space-y-6">
      <PageTitle
        title={t(locale, 'quotes.new.title')}
        summary={
          business?.gstHstRegistered
            ? t(locale, 'quotes.new.subtitle')
                .replace('{taxLabel}', taxConfig.label)
                .replace('{province}', taxConfig.taxRegion ?? '')
            : t(locale, 'quotes.new.subtitleNoTax')
        }
      />
      <QuoteForm
        customers={customers}
        taxConfig={taxConfig}
        initialTemplateId={templateId ?? ''}
        templates={templates.map((tpl) => ({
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
        locale={locale}
        gstHstRegistered={business?.gstHstRegistered ?? false}
      />
    </div>
  );
}
