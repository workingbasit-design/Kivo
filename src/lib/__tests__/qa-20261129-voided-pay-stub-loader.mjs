/**
 * Resolve hook for the 2026-11-29 voided-invoice payment tests: redirects
 * @/lib/prisma, @/lib/auth, @/lib/membership, @/lib/rate-limit-durable,
 * @/lib/audit, next/cache, next/navigation and next/headers to the
 * in-memory stub (same pattern as invoice-job-link-stub-loader.mjs).
 * Pure modules (validations, money, invoice-status, voiding, tax,
 * invoice-paid, utils, i18n) resolve normally.
 */
const stubUrl = new URL('./qa-20261129-voided-pay-stub.mjs', import.meta.url).href;

const STUBBED = new Set([
  '@/lib/prisma',
  '@/lib/auth',
  '@/lib/membership',
  '@/lib/rate-limit-durable',
  '@/lib/audit',
  'next/cache',
  'next/navigation',
  'next/headers',
]);

export async function resolve(specifier, context, nextResolve) {
  if (
    STUBBED.has(specifier) ||
    specifier.endsWith('/lib/prisma.ts') ||
    specifier.endsWith('/lib/auth.ts') ||
    specifier.endsWith('/lib/membership.ts') ||
    specifier.endsWith('/lib/rate-limit-durable.ts') ||
    specifier.endsWith('/lib/audit.ts')
  ) {
    return { url: stubUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
