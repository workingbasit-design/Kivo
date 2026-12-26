/**
 * Regression (2026-12-26 tester deep test): overlapping manual
 * timesheet entries were accepted silently (09:00-10:00 + 09:30-10:30
 * totalled 2h). The overlap rule must reject true overlaps, allow
 * touching endpoints, and treat a still-open entry as overlapping.
 * The action wiring is pinned by source check: createManualEntry must
 * query same-user, same-business entries and reject on overlap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findOverlappingEntry, rangesOverlap } from '../timesheet-overlap.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const at = (h: number, m = 0) => new Date(2026, 11, 26, h, m);

test('true overlap is detected both ways', () => {
  const a = { clockIn: at(9), clockOut: at(10) };
  const b = { clockIn: at(9, 30), clockOut: at(10, 30) };
  assert.equal(rangesOverlap(a, b), true);
  assert.equal(rangesOverlap(b, a), true);
  assert.equal(findOverlappingEntry(b, [a]), a);
});

test('touching endpoints do not overlap', () => {
  const a = { clockIn: at(9), clockOut: at(10) };
  const b = { clockIn: at(10), clockOut: at(11) };
  assert.equal(rangesOverlap(a, b), false);
  assert.equal(findOverlappingEntry(b, [a]), null);
});

test('contained and containing ranges overlap', () => {
  const outer = { clockIn: at(8), clockOut: at(12) };
  const inner = { clockIn: at(9), clockOut: at(10) };
  assert.equal(rangesOverlap(outer, inner), true);
  assert.equal(rangesOverlap(inner, outer), true);
});

test('open entry (still clocked in) overlaps a later manual entry', () => {
  const open = { clockIn: at(9), clockOut: null };
  const later = { clockIn: at(10), clockOut: at(11) };
  const before = { clockIn: at(7), clockOut: at(8) };
  assert.equal(rangesOverlap(open, later), true);
  assert.equal(rangesOverlap(open, before), false);
});

test('createManualEntry rejects overlap tenant-scoped by user and business', () => {
  const src = readFileSync(
    join(REPO, 'src/app/actions/timesheets.ts'),
    'utf8'
  );
  assert.match(src, /findOverlappingEntry/);
  assert.match(src, /userId: member\.userId,\s*\n\s*businessId,/);
  assert.match(src, /overlaps an existing time entry/);
});
