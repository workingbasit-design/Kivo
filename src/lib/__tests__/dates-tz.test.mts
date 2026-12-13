/**
 * P4-U-010…013 — Date/timezone edge cases for the Late badge.
 *
 * isJobOverdue compares calendar days in the BUSINESS timezone (the old
 * server-UTC bug flipped "today" jobs to LATE after ~8pm Toronto time).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isJobOverdue,
  toISODateInTimezone,
  parseDateTimeInputInTimezone,
} from '../utils.ts';
import { isJobLate } from '../job-status.ts';

// 2026-10-14 23:30 Toronto (EDT, UTC-4) = 2026-10-15 03:30 UTC.
const TORONTO_LATE_NIGHT = new Date('2026-10-15T03:30:00Z');

test('P4-U-010: a job due "today" in Toronto is NOT late at 11:30pm local (UTC already tomorrow)', () => {
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-14', TORONTO_LATE_NIGHT, 'America/Toronto'), false);
});

test('P4-U-010: a job due yesterday IS late, in every Canadian timezone', () => {
  for (const tz of [
    'America/Toronto',
    'America/Vancouver',
    'America/Regina',
    'America/St_Johns',
    'America/Edmonton',
    'America/Winnipeg',
    'America/Halifax',
  ]) {
    // Noon UTC on Oct 15; Oct 13 is "yesterday or earlier" in all zones.
    const noon = new Date('2026-10-15T12:00:00Z');
    assert.equal(isJobOverdue('SCHEDULED', '2026-10-13', noon, tz), true, tz);
    assert.equal(isJobOverdue('NEW', '2026-10-13', noon, tz), true, tz);
  }
});

test('P4-U-011: Regina (no DST, UTC-6) and St_Johns (+0:30) calendar days', () => {
  // 2026-10-15 04:00 UTC = Oct 14 22:00 Regina, Oct 15 01:30 St_Johns.
  const m = new Date('2026-10-15T04:00:00Z');
  assert.equal(toISODateInTimezone(m, 'America/Regina'), '2026-10-14');
  assert.equal(toISODateInTimezone(m, 'America/St_Johns'), '2026-10-15');
  // A job due Oct 14 is not late in Regina yet, but IS late in St_Johns.
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-14', m, 'America/Regina'), false);
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-14', m, 'America/St_Johns'), true);
});

test('P4-U-011: Vancouver (PDT, UTC-7) evening boundary', () => {
  // 2026-10-15 06:30 UTC = Oct 14 23:30 Vancouver.
  const m = new Date('2026-10-15T06:30:00Z');
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-14', m, 'America/Vancouver'), false);
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-13', m, 'America/Vancouver'), true);
});

test('P4-U-012: isJobOverdue — NEW/SCHEDULED can be late; IN PROGRESS never; closed never', () => {
  const m = new Date('2026-10-15T12:00:00Z');
  for (const s of ['NEW', 'SCHEDULED']) {
    assert.equal(isJobOverdue(s, '2026-10-01', m, 'America/Toronto'), true, s);
  }
  assert.equal(isJobOverdue('IN PROGRESS', '2026-10-01', m, 'America/Toronto'), false, 'IN PROGRESS');
  for (const s of ['COMPLETED', 'PAID', 'CANCELLED']) {
    assert.equal(isJobOverdue(s, '2026-10-01', m, 'America/Toronto'), false, s);
  }
  assert.equal(isJobOverdue('SCHEDULED', null, m), false);
  assert.equal(isJobOverdue('SCHEDULED', undefined, m), false);
});

test('P4-U-012: isJobLate (job-status.ts) — NEW/SCHEDULED only (standing owner rule 2026-10-17)', () => {
  // 2026-10-17: the owner reversed the 2026-10-15 "Everywhere" decision.
  // Late = not started AND start time passed; an in-progress job is never
  // Late (it is "Running over" past its end time instead).
  const m = new Date('2026-10-15T12:00:00Z');
  assert.equal(isJobLate({ date: '2026-10-01', status: 'NEW' }, m, 'America/Toronto'), true);
  assert.equal(isJobLate({ date: '2026-10-01', status: 'SCHEDULED' }, m, 'America/Toronto'), true);
  assert.equal(isJobLate({ date: '2026-10-01', status: 'IN PROGRESS' }, m, 'America/Toronto'), false);
  assert.equal(isJobLate({ date: '2026-10-01', status: 'COMPLETED' }, m, 'America/Toronto'), false);
});

test('P4-U-013: DST ends Sun 2026-11-01 — Toronto 25-hour day handled', () => {
  // 2026-11-01 05:30 UTC = 01:30 EDT; 2026-11-01 06:30 UTC = 01:30 EST (repeat hour).
  const before = new Date('2026-11-01T05:30:00Z');
  const after = new Date('2026-11-01T06:30:00Z');
  assert.equal(toISODateInTimezone(before, 'America/Toronto'), '2026-11-01');
  assert.equal(toISODateInTimezone(after, 'America/Toronto'), '2026-11-01');
  assert.equal(isJobOverdue('SCHEDULED', '2026-11-01', after, 'America/Toronto'), false);
  assert.equal(isJobOverdue('SCHEDULED', '2026-10-31', after, 'America/Toronto'), true);
});

test('P4-U-013: DST starts Sun 2027-03-14 — Toronto 23-hour day handled', () => {
  // 2027-03-14 07:30 UTC = 03:30 EDT (02:xx does not exist).
  const m = new Date('2027-03-14T07:30:00Z');
  assert.equal(toISODateInTimezone(m, 'America/Toronto'), '2027-03-14');
  assert.equal(isJobOverdue('SCHEDULED', '2027-03-14', m, 'America/Toronto'), false);
});

// --- parseDateInputInTimezone -------------------------------------------------
// 2026-10-16 morning-QA regression: job date inputs parsed as midnight
// SERVER-local (UTC on Vercel) stored 2026-10-16T00:00Z, which is still
// Oct 15 in America/Toronto - so the attention engine (business-tz day keys)
// reported "Was scheduled for 2026-10-15" for a job booked Oct 16.
import { parseDateInputInTimezone, tzOffsetMs } from '../utils.ts';

test('parseDateInputInTimezone: Oct 16 in Toronto stores midnight Toronto (04:00Z)', () => {
  const d = parseDateInputInTimezone('2026-10-16', 'America/Toronto');
  assert.equal(d.toISOString(), '2026-10-16T04:00:00.000Z');
  // ...and it reads back as Oct 16 in the business timezone (attention dayKey).
  assert.equal(toISODateInTimezone(d, 'America/Toronto'), '2026-10-16');
});

test('parseDateInputInTimezone: old server-local parse would have been Oct 15 in Toronto', () => {
  const buggy = new Date(2026, 9, 16, 0, 0, 0, 0); // what the old code did on a UTC server
  const asUtcMidnight = new Date(Date.UTC(2026, 9, 16));
  assert.equal(toISODateInTimezone(asUtcMidnight, 'America/Toronto'), '2026-10-15');
  void buggy;
});

test('parseDateInputInTimezone: Vancouver (UTC-7) and default timezone', () => {
  const v = parseDateInputInTimezone('2026-10-16', 'America/Vancouver');
  assert.equal(v.toISOString(), '2026-10-16T07:00:00.000Z');
  assert.equal(toISODateInTimezone(v, 'America/Vancouver'), '2026-10-16');
  const def = parseDateInputInTimezone('2026-10-16', null);
  assert.equal(def.toISOString(), '2026-10-16T04:00:00.000Z'); // America/Toronto default
});

test('parseDateInputInTimezone: invalid input -> Invalid Date', () => {
  assert.ok(Number.isNaN(parseDateInputInTimezone('', 'America/Toronto').getTime()));
  assert.ok(Number.isNaN(parseDateInputInTimezone('not-a-date', 'America/Toronto').getTime()));
});

test('tzOffsetMs: Toronto is UTC-4 in October, UTC-5 in January', () => {
  assert.equal(tzOffsetMs('America/Toronto', Date.UTC(2026, 9, 16)), -4 * 3600_000);
  assert.equal(tzOffsetMs('America/Toronto', Date.UTC(2026, 0, 16)), -5 * 3600_000);
});

// --- formatDateLabel timeZone (2026-12-05 deep test, tester position) --------
// Timesheet entries rendered clock-in/out in the SERVER zone (UTC on
// Vercel): a 10:05 a.m. Toronto clock-in showed as "03:05 p.m.", and an
// evening entry could show the wrong day. formatDateLabel gained an
// optional timeZone param; the timesheets page now passes businessTz.
import { formatDateLabel } from '../utils.ts';

test('formatDateLabel: instant renders in the passed timezone, not the host zone', () => {
  // 2026-12-06 03:30 UTC = Dec 5, 10:30 p.m. EST Toronto.
  const lateNight = new Date('2026-12-06T03:30:00Z');
  assert.equal(formatDateLabel(lateNight, 'en-CA', 'America/Toronto'), 'Sat, Dec 5, 2026');
  assert.equal(formatDateLabel(lateNight, 'en-CA', 'UTC'), 'Sun, Dec 6, 2026');
  // 2026-12-05 15:05 UTC = 10:05 a.m. EST Toronto (the deep-test clock-in).
  const morning = new Date('2026-12-05T15:05:00Z');
  assert.equal(formatDateLabel(morning, 'en-CA', 'America/Toronto'), 'Sat, Dec 5, 2026');
  assert.equal(formatDateLabel(morning, 'en-CA', 'America/Vancouver'), 'Sat, Dec 5, 2026');
});

test('formatDateLabel: date-only strings ignore timeZone (still a local calendar day)', () => {
  // '2026-12-05' is a calendar day, not an instant: it must stay Dec 5
  // even when a timezone is passed (on a UTC host, applying the zone to
  // local-midnight would shift it to Dec 4 in Toronto).
  assert.equal(formatDateLabel('2026-12-05', 'en-CA', 'America/Toronto'), 'Sat, Dec 5, 2026');
  assert.equal(formatDateLabel('2026-12-05T00:00:00', 'en-CA', 'America/Toronto'), 'Sat, Dec 5, 2026');
  assert.equal(formatDateLabel(null, 'en-CA', 'America/Toronto'), '-');
});
// React #418 hydration error on the customer detail page: CustomerConsentCard
// rendered the consent timestamp with a bare toLocaleString(), so the server
// (UTC on Vercel) and the browser (business zone) produced different text on
// every load once a consent timestamp existed. The fix renders the timestamp
// in the explicit business timezone, so SSR and client always agree.
import { formatDateTimeInZone } from '../utils.ts';
import { execFileSync } from 'node:child_process';

test('formatDateTimeInZone: fixed instant renders in the business zone', () => {
  // 2026-11-26 14:05:13 UTC = 09:05:13 EST Toronto.
  assert.equal(
    formatDateTimeInZone('2026-11-26T14:05:13Z', 'en-CA', 'America/Toronto'),
    '2026-11-26, 9:05:13 a.m.'
  );
  assert.equal(
    formatDateTimeInZone(new Date('2026-11-26T14:05:13Z'), 'en-CA', 'UTC'),
    '2026-11-26, 2:05:13 p.m.'
  );
  const fr = formatDateTimeInZone('2026-11-26T14:05:13Z', 'fr-CA', 'America/Toronto');
  assert.ok(fr.includes('2026-11-26') && fr.includes('09'), `fr Toronto render: ${fr}`);
  assert.ok(!fr.includes('14 h'), `fr render must not show the UTC hour: ${fr}`);
  assert.equal(formatDateTimeInZone(null, 'en-CA', 'America/Toronto'), '-');
  assert.equal(formatDateTimeInZone('not-a-date', 'en-CA', 'America/Toronto'), '-');
});

test('formatDateTimeInZone: the old bare toLocaleString disagrees across host zones (the #418 mechanism)', () => {
  const script = `const d = new Date('2026-11-26T14:05:13Z');
console.log(JSON.stringify({
  bare: d.toLocaleString('en-CA'),
  zoned: d.toLocaleString('en-CA', { timeZone: 'America/Toronto' }),
}));`;
  const run = (tz: string): { bare: string; zoned: string } =>
    JSON.parse(
      execFileSync(process.execPath, ['-e', script], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      })
    );
  const utcHost = run('UTC');
  const torontoHost = run('America/Toronto');
  // The old code: host-dependent — 2:05 p.m. on the server vs 9:05 a.m. in the browser.
  assert.equal(utcHost.bare, '2026-11-26, 2:05:13 p.m.');
  assert.equal(torontoHost.bare, '2026-11-26, 9:05:13 a.m.');
  assert.notEqual(utcHost.bare, torontoHost.bare);
  // The fix: an explicit timeZone renders identically on both hosts.
  assert.equal(utcHost.zoned, torontoHost.zoned);
  assert.equal(utcHost.zoned, '2026-11-26, 9:05:13 a.m.');
});

// 2026-12-13 deep test (end-user leg C): manual timesheet entries typed
// as datetime-local were parsed as server-local (UTC on Vercel), so a
// 10:00 Toronto entry displayed back as 5:00 a.m. Wall-clock parsing in
// the business timezone must round-trip in every season.
test('parseDateTimeInputInTimezone: Toronto winter (EST, UTC-5)', () => {
  assert.equal(
    parseDateTimeInputInTimezone('2026-12-13T10:00', 'America/Toronto').toISOString(),
    '2026-12-13T15:00:00.000Z'
  );
  assert.equal(
    parseDateTimeInputInTimezone('2026-12-13T13:00:30', 'America/Toronto').toISOString(),
    '2026-12-13T18:00:30.000Z'
  );
});

test('parseDateTimeInputInTimezone: Toronto summer (EDT, UTC-4) + Vancouver', () => {
  assert.equal(
    parseDateTimeInputInTimezone('2026-07-01T10:00', 'America/Toronto').toISOString(),
    '2026-07-01T14:00:00.000Z'
  );
  // BC stays on daylight time year-round from 2026 (UTC-7 in December).
  assert.equal(
    parseDateTimeInputInTimezone('2026-12-13T10:00', 'America/Vancouver').toISOString(),
    '2026-12-13T17:00:00.000Z'
  );
  // St. John's half-hour offset (NST, UTC-3:30).
  assert.equal(
    parseDateTimeInputInTimezone('2026-12-13T10:00', 'America/St_Johns').toISOString(),
    '2026-12-13T13:30:00.000Z'
  );
});

test('parseDateTimeInputInTimezone: offset-carrying values pass through', () => {
  assert.equal(
    parseDateTimeInputInTimezone('2026-12-13T10:00:00Z', 'America/Toronto').toISOString(),
    '2026-12-13T10:00:00.000Z'
  );
  assert.ok(
    Number.isNaN(
      parseDateTimeInputInTimezone('not-a-date', 'America/Toronto').getTime()
    )
  );
});
