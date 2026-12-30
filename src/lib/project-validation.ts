/**
 * Project input validation (2026-12-30 architect P2-2): createProject /
 * updateProject previously stored negative budgets, threw uncaught 500s
 * on huge/fractional budgetCents (Prisma Int) and garbage dates, and
 * accepted endDate before startDate and unbounded phases.
 */
export const MAX_PROJECT_BUDGET_CENTS = 1_000_000_000; // $10,000,000
export const MAX_PROJECT_PHASES = 50;

export function validProjectBudget(v: unknown): v is number | null | undefined {
  return v === undefined || v === null ||
    (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_PROJECT_BUDGET_CENTS);
}

export function validProjectDate(v: string | undefined): boolean {
  if (v === undefined || v === '') return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateProjectFields(input: {
  title?: string; description?: string; budgetCents?: number | null;
  startDate?: string; endDate?: string; phases?: string[];
}): string | null {
  if (input.title !== undefined && (!input.title.trim() || input.title.trim().length > 200)) return 'title';
  if (input.description !== undefined && input.description.trim().length > 2000) return 'description';
  if (!validProjectBudget(input.budgetCents)) return 'budget';
  if (!validProjectDate(input.startDate) || !validProjectDate(input.endDate)) return 'date';
  if (input.startDate && input.endDate && input.endDate < input.startDate) return 'dateOrder';
  if (input.phases !== undefined) {
    const names = input.phases.map((n) => n.trim()).filter(Boolean);
    if (names.length > MAX_PROJECT_PHASES || names.some((n) => n.length > 120)) return 'phases';
  }
  return null;
}
