import React from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from '@/components/icons';
import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';
import { requireAuth } from '@/lib/auth';
import { Card } from '@/components/kit';
import RecurringForm from '@/components/RecurringForm';
import { updateRecurring } from '@/app/actions/recurring';
import { toISODateLocal } from '@/lib/utils';
import { centsToDollars } from '@/lib/money';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { PageTitle } from '../../../_components/PageTitle';

export default async function EditRecurringPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { businessId } = await requireAuth();
  const locale = await getLocale();
  const __biz = await prisma.business.findUnique({ where: { id: businessId }, select: { currency: true } });
  const currency = __biz?.currency;
  const { id } = await params;

  const [plan, customers, services] = await Promise.all([
    prisma.recurringJob.findFirst({ where: { id, businessId } }),
    prisma.customer.findMany({
      where: { businessId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: LIST_MAX_SIZE,
    }),
    prisma.service.findMany({
      where: { businessId },
      select: { id: true, name: true, priceCents: true },
      orderBy: { name: 'asc' },
      take: LIST_MAX_SIZE,
    }),
  ]);

  if (!plan) notFound();

  return (
    <div className="space-y-6 max-w-2xl">
      <Link
        href="/recurring"
        className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-2 hover:text-ink"
      >
        <ArrowLeft size={14} /> {t(locale, 'recurringPage.backLink')}
      </Link>

      <PageTitle title={t(locale, 'recurringPage.editTitle')} summary={plan.title} />

      <Card className="p-6">
        <RecurringForm
          customers={customers}
          services={services.map((s) => ({
            id: s.id,
            name: s.name,
            price: centsToDollars(s.priceCents),
          }))}
          action={updateRecurring}
          submitLabel={t(locale, 'recurringPage.saveChanges')}
          locale={locale}
          currency={currency}
          initial={{
            id: plan.id,
            title: plan.title,
            customerId: plan.customerId,
            frequency: plan.frequency,
            startDate: toISODateLocal(plan.nextRun),
            time: plan.time,
            address: plan.address,
            price: centsToDollars(plan.priceCents),
            notes: plan.notes,
            invoiceSchedule: plan.invoiceSchedule,
            invoiceDayOfMonth: plan.invoiceDayOfMonth,
          }}
        />
      </Card>
    </div>
  );
}
