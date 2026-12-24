/**
 * Case-insensitive exact customer-name matching for the Copilot flows.
 *
 * Root cause (2026-10-10 QA): Postgres `contains` is case-SENSITIVE, so the
 * candidate fetch `name: { contains: draft.customerName }` returned zero rows
 * when the draft name differed in case from the stored one (e.g. draft
 * "Qatest Copilot Customer" vs stored "QATEST Copilot Customer"). The
 * follow-up JS exact-match comparison (already case-insensitive) never got a
 * chance to run, and the confirm path created a duplicate customer.
 *
 * The fix is two-layered, in this file:
 *  1. the candidate fetch uses `mode: 'insensitive'` (ILIKE), so case-only
 *     differences are still found;
 *  2. the exact-match comparison stays in JS on trimmed/lowercased names, so
 *     a job is never attached to a merely partial-name customer.
 */
import type { PrismaClient } from '@prisma/client';

export type NameMatchCandidate = { id: string; name: string };

/**
 * Fetch name candidates case-insensitively, tenant-scoped. The caller keeps
 * the usual `businessId` scoping contract.
 */
export async function findCustomerNameCandidates(
  prisma: PrismaClient,
  businessId: string,
  name: string
): Promise<NameMatchCandidate[]> {
  return prisma.customer.findMany({
    where: { businessId, name: { contains: name, mode: 'insensitive' } },
    select: { id: true, name: true },
    take: 5,
  });
}

/**
 * Exact full-name substring matches inside a raw message, longest name
 * first (2026-12-24 deep test F1). The token parser drops date and
 * province tokens, so "draft an invoice for QATEST Cust QC Dec24"
 * parsed as "Qatest Cust Qc" and the exact stored customer
 * "QATEST Cust QC Dec24" only earned a "Did you mean" clarification.
 * Checking the message against existing customer names BEFORE token
 * parsing resolves the name the user actually typed, whole.
 *
 * A match must sit on word boundaries (a customer named "Al" must not
 * match inside "also"), and only the longest matching names are
 * returned: "QATEST Cust" and "QATEST Cust QC Dec24" both appearing
 * in the message resolves to the longer, more specific one. Two
 * customers sharing that longest name both come back, so callers keep
 * their duplicate-name clarification instead of guessing.
 */
export function exactSubstringMatches(
  candidates: NameMatchCandidate[],
  message: string
): NameMatchCandidate[] {
  const haystack = ` ${message.toLowerCase()} `;
  const matches = candidates.filter((c) => {
    const name = c.name.trim().toLowerCase();
    if (name.length < 2) return false;
    let from = 0;
    for (;;) {
      const at = haystack.indexOf(name, from);
      if (at === -1) return false;
      const before = haystack[at - 1] ?? ' ';
      const after = haystack[at + name.length] ?? ' ';
      if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) {
        return true;
      }
      from = at + 1;
    }
  });
  if (matches.length === 0) return [];
  const longest = Math.max(...matches.map((c) => c.name.trim().length));
  return matches.filter((c) => c.name.trim().length === longest);
}

/**
 * Fetch the tenant's customers whose full stored name appears verbatim
 * (case-insensitive) in the message, longest first. Prisma cannot
 * express the reverse contains (name inside message), so this is raw
 * SQL with bound parameters and a manual businessId scope, the same
 * justification as the rate limiter; $queryRaw bypasses the tenant
 * guard, so the scope here is the guard. The JS boundary and
 * longest-match filter above makes the final call.
 */
export async function findExactSubstringCustomerMatches(
  prisma: PrismaClient,
  businessId: string,
  message: string
): Promise<NameMatchCandidate[]> {
  const rows = await prisma.$queryRaw<NameMatchCandidate[]>`
    SELECT "id", "name" FROM "Customer"
    WHERE "businessId" = ${businessId}
      AND length(trim("name")) >= 2
      AND position(lower(trim("name")) in lower(${message})) > 0
    ORDER BY length(trim("name")) DESC
    LIMIT 25`;
  return exactSubstringMatches(rows, message);
}

/** Exact match on trimmed + lowercased names; null when there is none. */
export function exactNameMatch(
  candidates: NameMatchCandidate[],
  name: string
): NameMatchCandidate | null {
  const wanted = name.trim().toLowerCase();
  return candidates.find((c) => c.name.trim().toLowerCase() === wanted) ?? null;
}

/**
 * Best "did you mean …?" candidate: the one sharing the longest run of
 * leading name tokens with the draft name. `contains` candidate order is
 * database-arbitrary - with draft "Qatest Inl3", the raw first row pointed
 * at the WRONG customer ("QATEST Cust 194234" instead of "QATEST Inl3
 * 355707", 2026-10-21 QA). Ties keep the original order. Null when no
 * candidate shares even the first token.
 */
export function bestSimilarCandidate(
  candidates: NameMatchCandidate[],
  name: string
): NameMatchCandidate | null {
  const wanted = name.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (wanted.length === 0) return null;
  let best: NameMatchCandidate | null = null;
  let bestScore = 0;
  for (const c of candidates) {
    const toks = c.name.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let score = 0;
    while (score < wanted.length && score < toks.length && toks[score] === wanted[score]) {
      score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return bestScore > 0 ? best : null;
}
