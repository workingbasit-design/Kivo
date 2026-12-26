/**
 * Overlap rule for manual time entries (2026-12-26 tester deep test):
 * overlapping entries for the same person were accepted silently, so
 * 09:00-10:00 plus 09:30-10:30 totalled 2h for 1.5h of wall clock and
 * inflated payroll/labour costing. A new entry must not overlap any
 * existing entry for that user in the same business. Touching
 * endpoints (one ends exactly when the next starts) are fine. An
 * open entry (clockOut null, still clocked in) overlaps anything that
 * starts after its clock-in.
 */
export interface TimeRange {
  clockIn: Date;
  clockOut: Date | null;
}

export function rangesOverlap(a: TimeRange, b: TimeRange): boolean {
  const aEnd = a.clockOut?.getTime() ?? Number.POSITIVE_INFINITY;
  const bEnd = b.clockOut?.getTime() ?? Number.POSITIVE_INFINITY;
  return a.clockIn.getTime() < bEnd && b.clockIn.getTime() < aEnd;
}

export function findOverlappingEntry<T extends TimeRange>(
  candidate: TimeRange,
  existing: T[]
): T | null {
  return existing.find((entry) => rangesOverlap(candidate, entry)) ?? null;
}
