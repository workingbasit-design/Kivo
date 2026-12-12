import React from 'react';
import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';
import { requireAuth } from '@/lib/auth';
import { Card, EmptyState, Button } from '@/components/kit';
import { PageTitle } from '../_components/PageTitle';
import { dayRangeInTimezone, todayInTimezone, formatDateShort } from '@/lib/utils';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { CalendarDays } from '@/components/icons';
import DispatchBoardClient from '@/components/DispatchBoardClient';
import DispatchDatePicker from '@/components/DispatchDatePicker';
import RouteOrderSection from './RouteOrderSection';
import { centsToDollars } from '@/lib/money';

export const dynamic = 'force-dynamic';

/**
 * Dispatch board - kanban-style daily dispatch view.
 * Shows today's jobs grouped by status (Scheduled / In Progress / Completed)
 * so dispatchers can see the whole day at a glance. Status changes happen
 * inline via the client component; full job details are one tap away.
 */
export default async function DispatchPage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string }>;
}) {
  const { businessId } = await requireAuth();
  const locale = await getLocale();
  const T = (k: string) => t(locale, `dispatch.${k}`);

  const { date } = await searchParams;

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { currency: true, timezone: true, address: true },
  });

  // 2026-11-05: "today" must mean the BUSINESS's today. toISODateLocal used
  // server-local getters (UTC on Vercel), so after 19:00 EST the board
  // defaulted to tomorrow. Job dates are stored as business-tz midnights,
  // so the query window is anchored in the business timezone too.
  const tz = business?.timezone ?? 'America/Toronto';
  const dateStr =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayInTimezone(tz);
  const { gte, lte } = dayRangeInTimezone(dateStr, tz);

  const jobs = await prisma.job.findMany({
    where: {
      businessId,
      date: { gte, lt: lte },
      status: { not: 'CANCELLED' },
    },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      assignedTo: { select: { id: true, name: true } },
      crew: { select: { id: true, name: true, businessId: true } },
    },
    orderBy: [{ time: 'asc' }, { createdAt: 'asc' }],
    take: LIST_MAX_SIZE,
  });

  const team = (
    await prisma.membership.findMany({
      where: { businessId, status: 'ACTIVE' },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { user: { name: 'asc' } },
      take: LIST_MAX_SIZE,
    })
  ).map((m) => m.user);

  const serialized = jobs.map((j) => ({
    id: j.id,
    title: j.title,
    time: j.time,
    status: j.status,
    price: centsToDollars(j.priceCents),
    address: j.address,
    technician: j.technician,
    assignedToId: j.assignedToId,
    assignedToName: j.assignedTo?.name ?? null,
    crewName:
      j.crew && j.crew.businessId === businessId ? j.crew.name : null,
    customerName: j.customer.name,
    customerPhone: j.customer.phone,
    customerId: j.customer.id,
  }));

  return (
    <div className="space-y-5">
      <PageTitle
        title={T('title')}
        summary={formatDateShort(new Date(dateStr + 'T12:00:00'))}
      />
      <div className="flex flex-wrap gap-2">
        <DispatchDatePicker currentDate={dateStr} label={T('selectDate')} />
      </div>
      {jobs.length === 0 ? (
        <Card>
          <EmptyState
            icon={<CalendarDays />}
            title={T('emptyTitle')}
            text={T('emptyDesc')}
          />
          <div className="flex justify-center pb-10 -mt-6">
            <Button href="/jobs/new" variant="primary" sm>
              {T('newJob')}
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <RouteOrderSection
            jobs={serialized.map((j) => ({
              id: j.id,
              title: j.title,
              time: j.time,
              address: j.address,
              customerName: j.customerName,
            }))}
            businessAddress={business?.address ?? null}
            locale={locale}
          />
          <DispatchBoardClient
            jobs={serialized}
            team={team}
            currency={business?.currency}
            locale={locale}
          />
        </>
      )}
    </div>
  );
}
