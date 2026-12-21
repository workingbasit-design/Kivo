/**
 * Slice 8 — invoice schedules for recurring jobs (pure helpers).
 *
 * A schedule lives ON the RecurringJob:
 * - NONE: manual invoicing, today's behaviour.
 * - PER_VISIT: a DRAFT invoice when a visit job completes.
 * - MONTHLY: one DRAFT invoice on invoiceDayOfMonth covering the
 *   PREVIOUS month's completed visits (previous month so the data is
 *   complete — visits completed after the run day still bill, next month).
 *
 * Idempotency key for a generated invoice:
 * (businessId, recurringJobId, schedulePeriod) where schedulePeriod is
 * "YYYY-MM" for monthly or the visit jobId for per-visit. Enforcement is
 * the generation transaction (row lock + marker), not a DB unique.
 */

export const INVOICE_SCHEDULES = ['NONE', 'PER_VISIT', 'MONTHLY'] as const;
export type InvoiceSchedule = (typeof INVOICE_SCHEDULES)[number];

/** Day-of-month for MONTHLY: 1–28 only, so every month has the day. */
export function isValidDayOfMonth(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= 1 &&
    v <= 28
  );
}

/** Previous month key for a "YYYY-MM" key: 2026-10 → 2026-09, 2026-01 → 2025-12. */
export function previousMonthKey(monthKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!m) return monthKey;
  let year = Number(m[1]);
  let month = Number(m[2]) - 1;
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${year}-${String(month).padStart(2, '0')}`;
}

/** Next month key: 2026-12 → 2027-01. */
export function nextMonthKey(monthKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!m) return monthKey;
  let year = Number(m[1]);
  let month = Number(m[2]) + 1;
  if (month > 12) {
    month = 1;
    year += 1;
  }
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Has the series' monthly run day arrived this month?
 *
 * C3 (2026-12-21 architect audit): this used to require an EXACT day
 * match, so one missed cron day lost that month's invoice forever.
 * Now any day on/after the run day is a generation day (catch-up).
 * invoiceDayOfMonth is validated to 1-28 (isValidDayOfMonth), so no
 * month-end clamp is needed - every month, February included, has
 * the day; a stored value outside 1-28 still never fires.
 */
export function isMonthlyGenerationDay(
  invoiceDayOfMonth: number | null | undefined,
  todayDayOfMonth: number
): boolean {
  return (
    invoiceDayOfMonth != null &&
    isValidDayOfMonth(invoiceDayOfMonth) &&
    todayDayOfMonth >= invoiceDayOfMonth
  );
}

/** Catch-up bound: never generate more than this many periods per run. */
export const MONTHLY_CATCH_UP_MAX_PERIODS = 12;

/**
 * Pure catch-up period logic (C3): every monthly period that is due
 * and not yet generated, oldest first.
 *
 * A period "YYYY-MM" falls due on invoiceDayOfMonth of the FOLLOWING
 * month. So on `todayKey` (business-local YYYY-MM-DD) the latest due
 * period is last month once the run day has arrived, otherwise the
 * month before that (earlier periods may still be missing). Periods
 * at/before `lastInvoicePeriod` (the marker) are done, and periods
 * before `earliestPeriod` (the month before the series was created)
 * never bill. The list is capped at MONTHLY_CATCH_UP_MAX_PERIODS
 * most-recent periods so a long-dormant series cannot mint unbounded
 * drafts in one run; periods older than the window are skipped
 * (manual invoicing remains available). The per-period transaction
 * re-checks the marker + existing invoice, so re-running the same
 * list never duplicates.
 */
export function missingMonthlyPeriods(args: {
  invoiceDayOfMonth: number | null | undefined;
  /** Business-local today, YYYY-MM-DD. */
  todayKey: string;
  lastInvoicePeriod: string | null | undefined;
  /** Earliest period that may bill (YYYY-MM), e.g. creation month - 1. */
  earliestPeriod?: string | null;
  maxPeriods?: number;
}): string[] {
  const { invoiceDayOfMonth, todayKey, lastInvoicePeriod, earliestPeriod } =
    args;
  const maxPeriods = args.maxPeriods ?? MONTHLY_CATCH_UP_MAX_PERIODS;
  if (invoiceDayOfMonth == null || !isValidDayOfMonth(invoiceDayOfMonth)) {
    return [];
  }
  const m = /^(\d{4}-\d{2})-(\d{2})$/.exec(todayKey);
  if (!m || maxPeriods < 1) return [];
  const todayDay = Number(m[2]);
  const latestDue =
    todayDay >= invoiceDayOfMonth
      ? previousMonthKey(m[1])
      : previousMonthKey(previousMonthKey(m[1]));
  // Walk back from the latest due period, stopping at the marker.
  const periods: string[] = [];
  let period = latestDue;
  while (periods.length < maxPeriods) {
    if (lastInvoicePeriod && period <= lastInvoicePeriod) break;
    if (earliestPeriod && period < earliestPeriod) break;
    periods.unshift(period);
    period = previousMonthKey(period);
  }
  return periods;
}

export type MonthlyVisitCandidate = {
  id: string;
  status: string;
  skippedAt: Date | null;
  /** Business-local date key (YYYY-MM-DD) of the visit. */
  dateKey: string;
};

/**
 * Pure monthly-visit filter (unit-tested): a visit bills iff it is
 * COMPLETED, not skipped, dated inside the period month, and not already
 * invoiced (a non-voided invoice links the visit — manual or scheduled).
 * The Prisma query fetches candidates; this decides inclusion.
 */
export function selectMonthlyVisits(
  visits: MonthlyVisitCandidate[],
  periodKey: string,
  invoicedJobIds: ReadonlySet<string>
): MonthlyVisitCandidate[] {
  return visits.filter(
    (v) =>
      v.status === 'COMPLETED' &&
      v.skippedAt == null &&
      v.dateKey.startsWith(`${periodKey}-`) &&
      !invoicedJobIds.has(v.id)
  );
}
