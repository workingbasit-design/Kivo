/**
 * Shared query parsing for v1 read endpoints (2026-12-26 Jobber
 * AI-connectors gap build: quotes + leads were not readable through
 * the API-key substrate, so an assistant/integration could see
 * customers, jobs and invoices but not the pipeline).
 */
export function parseV1Limit(raw: string | null): number {
  const parsed = parseInt(raw ?? '50', 10);
  return Math.min(Math.max(Number.isNaN(parsed) ? 50 : parsed, 1), 100);
}

/**
 * Validate an optional ?status= filter against the model's known
 * statuses. Returns undefined for no filter, null for an invalid
 * value (caller responds 422), or the status itself.
 */
export function parseV1Status<T extends string>(
  raw: string | null,
  allowed: readonly T[]
): T | undefined | null {
  if (raw === null || raw === '') return undefined;
  const upper = raw.toUpperCase() as T;
  return allowed.includes(upper) ? upper : null;
}
