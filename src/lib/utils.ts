import { getDictionary } from './i18n/index.ts';

/** Join class names, dropping falsy values. */
export function cn(
  ...inputs: Array<string | false | null | undefined>
): string {
  return inputs.filter(Boolean).join(" ");
}

/**
 * Whether a job's stored `time` counts as a real scheduled time.
 *
 * Jobs booked through Copilot before the TBD-sentinel fix stored the literal
 * display string "TBD" in the `time` column instead of NULL. Treat that
 * (and blanks) as "no time set" everywhere we display or edit the time,
 * so the sentinel never leaks into inputs, badges or WhatsApp messages.
 */
export function hasJobTime(time: string | null | undefined): time is string {
  if (!time) return false;
  const t = time.trim();
  return t !== "" && t.toUpperCase() !== "TBD";
}

/**
 * Normalize a user-entered time to 24-hour "HH:MM" for storage.
 *
 * Accepts "10:00 AM", "10:00AM", "2pm", "2:30 pm", "09:00", "9:00", "21:30".
 * Returns null for blank/TBD/unparseable input - never stores garbage.
 * All job writes go through this so the column holds one canonical format.
 */
export function normalizeJobTime(input: string | null | undefined): string | null {
  if (!hasJobTime(input)) return null;
  const t = input!.trim().toUpperCase().replace(/\s+/g, ' ');
  // 24h "HH:MM" or "H:MM"
  let m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t);
  if (m) {
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  // 12h with AM/PM: "10:00 AM", "2 PM", "2:30pm"
  m = /^(\d{1,2})(?::([0-5]\d))?\s*(AM|PM|A\.M\.|P\.M\.)$/.exec(t);
  if (m) {
    let h = parseInt(m[1], 10);
    if (h < 1 || h > 12) return null;
    const min = m[2] ?? '00';
    if (m[3].startsWith('P') && h !== 12) h += 12;
    if (m[3].startsWith('A') && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${min}`;
  }
  return null;
}

/**
 * Display a stored "HH:MM" time for a locale.
 * en → "10:00 AM" (12h, familiar to most Canadians); fr → "10 h 00".
 * Falls back to the raw value when it isn't in canonical form (legacy data).
 */
export function formatJobTime(
  time: string | null | undefined,
  locale: 'en' | 'fr' = 'en'
): string {
  if (!hasJobTime(time)) return '';
  const t = time!.trim();
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t);
  if (!m) return t; // legacy free text - show as-is rather than blanking
  const h24 = parseInt(m[1], 10);
  if (locale === 'fr') {
    return `${h24} h ${m[2]}`;
  }
  const suffix = h24 < 12 ? 'AM' : 'PM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

/** Human-readable job status label. Stored values are SCREAMING_CASE;
 *  users see "In progress" / "En cours". */
const JOB_STATUS_LABELS: Record<string, { en: string; fr: string }> = {
  NEW: { en: 'New', fr: 'Nouveau' },
  SCHEDULED: { en: 'Scheduled', fr: 'Planifié' },
  'IN PROGRESS': { en: 'In progress', fr: 'En cours' },
  COMPLETED: { en: 'Completed', fr: 'Terminé' },
  PAID: { en: 'Paid', fr: 'Payé' },
  CANCELLED: { en: 'Cancelled', fr: 'Annulé' },
  LATE: { en: 'Late', fr: 'En retard' },
};

export function formatStatusLabel(status: string, locale: 'en' | 'fr' = 'en'): string {
  const entry = JOB_STATUS_LABELS[status];
  if (entry) return locale === 'fr' ? entry.fr : entry.en;
  // Fallback: title-case the raw value.
  return status.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Date locale for a business region: en-CA (Canada-only). */
export function dateLocaleForRegion(_regionCode?: string | null): string {
  return 'en-CA';
}

/** Map an app locale ('en' | 'fr') to a full date locale tag. */
export function localeDateTag(locale: string): string {
  return locale === 'fr' ? 'fr-CA' : 'en-CA';
}

/** Map an app locale ('en' | 'fr') to a money-format locale tag. */
export function localeMoneyTag(locale: string): 'en' | 'fr' {
  return locale === 'fr' ? 'fr' : 'en';
}

/** Format a Date/string as "Mon, Jan 5, 2026".
 * 2026-12-05: optional `timeZone` — without it, toLocaleDateString uses
 * the server-local zone (UTC on Vercel), which renders the wrong day for
 * instants near midnight in the business zone (timesheet entries showed
 * the UTC day/time). Pass the business timezone for instant (Date) inputs;
 * date-only strings are still parsed as local dates and ignore it. */
export function formatDateLabel(
  dateInput: Date | string | null | undefined,
  locale: string = 'en-CA',
  timeZone?: string | null
): string {
  if (!dateInput) return "-";
  let d: Date;
  let dateOnly = false;
  if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}/.test(dateInput)) {
    // Date-only strings: parse as LOCAL date, not UTC midnight (avoids
    // showing the previous day in timezones behind UTC).
    const [y, m, day] = dateInput.slice(0, 10).split("-").map(Number);
    d = new Date(y, m - 1, day);
    dateOnly = true;
  } else {
    d = new Date(dateInput);
  }
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(timeZone && !dateOnly ? { timeZone } : {}),
  });
}

/**
 * Format a Date/string as "5 Jan 2026".
 * 2026-11-05: optional `timeZone` — without it, toLocaleDateString uses
 * the SERVER timezone (UTC on Vercel), so a late-evening Toronto creation
 * rendered as the next day ("Customer since Nov 5" for a Nov 4 evening
 * signup). Pass the business timezone for any instant shown to the user.
 */
export function formatDateShort(
  dateInput: Date | string | null | undefined,
  locale: string = 'en-CA',
  timeZone?: string | null
): string {
  if (!dateInput) return "-";
  let d: Date;
  if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}/.test(dateInput)) {
    // Date-only strings: a calendar day, not an instant. With a timeZone,
    // parse as midnight IN that timezone so formatting in the same zone
    // returns the same day; without one, parse as LOCAL date (avoids
    // showing the previous day in timezones behind UTC).
    const [y, m, day] = dateInput.slice(0, 10).split("-").map(Number);
    d = timeZone
      ? parseDateInputInTimezone(dateInput.slice(0, 10), timeZone)
      : new Date(y, m - 1, day);
  } else {
    d = new Date(dateInput);
  }
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(locale, {
    ...(timeZone ? { timeZone } : {}),
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/**
 * Full date+time in an explicit IANA timezone, e.g. "2026-11-26, 9:05:13 a.m."
 * (en-CA) or "2026-11-26 09 h 05 min 13 s" (fr-CA).
 *
 * The timeZone is REQUIRED, not optional: a bare toLocaleString() renders in
 * the host's default zone, so the server (UTC on Vercel) and the browser
 * (business zone) disagree and React throws hydration error #418 on every
 * load. 2026-11-26 deep test: CustomerConsentCard rendered the consent
 * timestamp un-zoned, so the customer detail page threw #418 on every load
 * once a consent timestamp existed. Always pass the business timezone.
 */
export function formatDateTimeInZone(
  dateInput: Date | string | null | undefined,
  locale: string = 'en-CA',
  timeZone: string
): string {
  if (!dateInput) return "-";
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "-";
  try {
    return d.toLocaleString(locale, { timeZone });
  } catch {
    // Stored timezone garbage must never break the page; fall back to the
    // Canada default (still explicit, so SSR and client still agree).
    return d.toLocaleString(locale, { timeZone: 'America/Toronto' });
  }
}

/**
 * Cached "YYYY-MM-DD" formatters per timezone. Constructing an
 * Intl.DateTimeFormat costs ~40us; the dashboard charts call
 * toISODateInTimezone thousands of times per render (once per payment per
 * bucket), so we reuse one formatter per timezone. Formatters are
 * immutable and safe to share.
 */
const tzDayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function tzDayFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = tzDayFormatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    tzDayFormatterCache.set(timeZone, f);
  }
  return f;
}

/** "YYYY-MM-DD" in a specific IANA timezone (e.g. "America/Toronto"). */
export function toISODateInTimezone(d: Date, timeZone: string): string {
  try {
    const parts = tzDayFormatter(timeZone).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return toISODateLocal(d);
  }
}

/** Default IANA timezone for a region (used when the business has none set). */
export function defaultTimezoneForRegion(_regionCode?: string | null): string {
  return 'America/Toronto';
}

/**
 * "YYYY-MM-DD" for "today" in the business's timezone.
 * The `now` parameter is injectable for tests (defaults to the real clock).
 */
export function todayInTimezone(
  timeZone?: string | null,
  regionCode?: string | null,
  now: Date = new Date()
): string {
  return toISODateInTimezone(now, timeZone || defaultTimezoneForRegion(regionCode));
}

/**
 * UTC offset of an IANA timezone at the given instant, in milliseconds
 * (negative west of UTC, e.g. -4h for America/Toronto in October).
 * Pure; no dependencies.
 */
export function tzOffsetMs(timeZone: string, utcMs: number): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(utcMs))
      .reduce<Record<string, string>>((acc, p) => {
        acc[p.type] = p.value;
        return acc;
      }, {});
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second)
    );
    return asUtc - utcMs;
  } catch {
    return 0;
  }
}

/**
 * Parse a 'YYYY-MM-DD' date input as midnight in the given IANA timezone,
 * returned as a UTC Date for Prisma DateTime storage.
 *
 * Why this exists: `new Date(y, m - 1, d)` is midnight SERVER-local. On
 * Vercel (UTC) that instant is still the previous calendar day in
 * America/Toronto, so the attention engine (which keys days in the business
 * timezone) reported "scheduled for 2026-10-15" for a job booked for Oct 16.
 * Parsing in the business timezone keeps the stored instant on the intended
 * calendar day everywhere it is displayed or compared.
 */
export function parseDateInputInTimezone(dateStr: string, timeZone?: string | null): Date {
  const tz = timeZone || 'America/Toronto';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return new Date(NaN);
  const utcMidnight = Date.UTC(y, m - 1, d);
  return new Date(utcMidnight - tzOffsetMs(tz, utcMidnight));
}

/**
 * Parse a `datetime-local` value ('YYYY-MM-DDTHH:MM', optional seconds)
 * as wall-clock time in the given IANA timezone, returned as a UTC Date.
 *
 * 2026-12-13 deep test (end-user): manual timesheet entries used
 * `new Date(value)`, which parses a naive datetime-local string as
 * SERVER-local — UTC on Vercel — so a typed 10:00 Toronto entry stored
 * 10:00Z and displayed back as 5:00 a.m. Durations were right, clock
 * times were 5h early. Values that already carry an offset/Z are
 * absolute instants and pass through `new Date` unchanged.
 */
export function parseDateTimeInputInTimezone(
  value: string,
  timeZone?: string | null
): Date {
  const tz = timeZone || 'America/Toronto';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value.trim()
  );
  if (!m) return new Date(value);
  const asUtc = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] ?? 0)
  );
  // Two-pass offset so DST transition days resolve with the offset in
  // effect at the resulting instant, not at the naive guess.
  let instant = asUtc - tzOffsetMs(tz, asUtc);
  instant = asUtc - tzOffsetMs(tz, instant);
  return new Date(instant);
}

/** "YYYY-MM-DD" in local time (safe for <input type="date"> and day comparisons) */
export function toISODateLocal(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Start/end of a local day as Dates (for Prisma day-range queries) */
export function dayRange(dateStr: string): { gte: Date; lte: Date } {
  const [y, m, d] = dateStr.split("-").map(Number);
  const gte = new Date(y, m - 1, d, 0, 0, 0, 0);
  const lte = new Date(y, m - 1, d, 23, 59, 59, 999);
  return { gte, lte };
}

/**
 * Start/end of a business-timezone calendar day as UTC Dates for Prisma.
 *
 * Part A (dashboard rebuild): `dayRange` builds the window with
 * `new Date(y, m - 1, d)`, which is midnight SERVER-local. On Vercel (UTC)
 * that instant is up to 5 hours off the business day, so "today's" queries
 * showed the wrong day's jobs in the evening. This version anchors both
 * ends at midnight in the business timezone, matching the attention
 * engine's day keys and `formatDisplayDate`.
 */
export function dayRangeInTimezone(
  dateStr: string,
  timeZone?: string | null
): { gte: Date; lte: Date } {
  const gte = parseDateInputInTimezone(dateStr, timeZone);
  const [y, m, d] = dateStr.split("-").map(Number);
  const nextDay = new Date(Date.UTC(y, m - 1, d + 1));
  const nextStr = `${nextDay.getUTCFullYear()}-${String(
    nextDay.getUTCMonth() + 1
  ).padStart(2, "0")}-${String(nextDay.getUTCDate()).padStart(2, "0")}`;
  const lte = new Date(parseDateInputInTimezone(nextStr, timeZone).getTime() - 1);
  return { gte, lte };
}

/** Status -> badge color classes */
export function statusClasses(status: string): string {
  switch (status) {
    case 'LATE':
      // Computed display state (see jobDisplayStatus): past-due and still
      // open. Loud red so it can't be missed on a phone screen.
      return 'bg-danger-bg text-danger border-line';
    case "IN PROGRESS":
      return "bg-warn-bg text-warn-text border-warn-line";
    case "SCHEDULED":
      return "bg-info-bg text-info border-line";
    case "COMPLETED":
    case "PAID":
    case "APPROVED":
    case "CONVERTED":
      return "bg-ok-bg text-ok border-line";
    case "UNPAID":
    case "NEW":
      return "bg-surface-2 text-ink border-line";
    case "CANCELLED":
    case "DECLINED":
      return "bg-danger-bg text-danger border-line";
    case "SENT":
    case "CONTACTED":
      return "bg-info-bg text-info border-line";
    case "PARTIALLY PAID":
    case "DRAFT":
      return "bg-warn-bg text-warn-text border-warn-line";
    default:
      return "bg-surface-2 text-ink border-line";
  }
}

/** Job statuses that count as "still open" for overdue computation. */
export const OPEN_JOB_STATUSES = ['NEW', 'SCHEDULED', 'IN PROGRESS'] as const;

/** Job statuses that count as "not started" for the Late rule: a job in
 *  progress is never Late (standing owner rule, 2026-10-17). */
export const NOT_STARTED_JOB_STATUSES = ['NEW', 'SCHEDULED'] as const;

/**
 * Localized status label (job / invoice / quote / lead badges). Falls back
 * to the raw status string for values not yet translated, so no badge ever
 * renders a raw i18n key path.
 */
export function statusLabel(status: string, locale: 'en' | 'fr' = 'en'): string {
  const dict = getDictionary(locale) as unknown as { statuses?: Record<string, string> };
  return dict.statuses?.[status] ?? status;
}

/**
 * True when a job has not started (status New or Scheduled) and its date
 * has passed. Compares calendar days in the given IANA timezone: a job due
 * today is not overdue; a job due yesterday or earlier with an unstarted
 * status is.
 *
 * Standing owner rule (2026-10-17, reversing the 2026-10-15 "Everywhere"
 * decision): a job in progress is never Late — past its end time it is
 * "Running over" instead (see isRunningOver in lib/job-status.ts).
 *
 * The timezone parameter fixes the server-UTC bug where a job dated
 * "today" would flip overdue in the evening once UTC rolled to tomorrow.
 * Defaults to America/Toronto (Canada-only app); pass the business's
 * timezone when known.
 */
export function isJobOverdue(
  status: string,
  date: Date | string | null | undefined,
  now: Date = new Date(),
  timezone: string = 'America/Toronto',
): boolean {
  if (!date) return false;
  if (!(NOT_STARTED_JOB_STATUSES as readonly string[]).includes(status)) return false;
  let day: string;
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) return false;
    day = toISODateInTimezone(date, timezone);
  } else if (/^\d{4}-\d{2}-\d{2}/.test(date)) {
    // "YYYY-MM-DD" (or ISO with time): already a calendar day - use it
    // directly so "today" isn't off by one in the evening.
    day = date.slice(0, 10);
  } else {
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return false;
    day = toISODateInTimezone(d, timezone);
  }
  const todayDay = toISODateInTimezone(now, timezone);
  return day < todayDay;
}

/**
 * Display label for a job status badge: 'LATE' when the date has passed
 * and the job is still open, otherwise the stored status. Display-only -
 * the stored status is never rewritten, so the badge auto-heals when the
 * date moves or the job is completed/cancelled. (2026-09-26: users reported
 * that past-due jobs never changed status.)
 */
export function jobDisplayStatus(
  status: string,
  date: Date | string | null | undefined,
  now?: Date,
  timezone: string = 'America/Toronto',
): string {
  return isJobOverdue(status, date, now, timezone) ? 'LATE' : status;
}
