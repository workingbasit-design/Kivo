/**
 * Membership-based authorization (Prompt 3, M1).
 *
 * The Membership table is the authority for permission checks. `User.role`
 * / `User.businessId` were legacy single-business fields, dropped in M9.
 * A user can belong to several businesses with a different role in each.
 *
 * Role semantics (minimum viable):
 * - OWNER: everything, incl. team management, billing, Stripe Connect,
 *   settings, delete/void.
 * - ADMIN: everything except team role changes and Stripe Connect.
 * - DISPATCHER: jobs, schedule, customers, quotes, invoices (create/send),
 *   no money settings, no team, no void.
 * - TECHNICIAN: own assigned jobs, job notes/photos/checklist, time
 *   entries; read-only on customers/jobs otherwise; no money, no settings.
 */
import { prisma } from './prisma.ts';
import { unsafeUnscoped } from './tenant-guard.ts';
// NOTE: '@/' alias (not a relative './auth.ts') so the test stub loaders
// (which stub the '@\/lib\/auth' specifier) keep intercepting this in tests.
import { getSession, requireAuth } from '@/lib/auth';

export const MEMBERSHIP_ROLES = ['OWNER', 'ADMIN', 'DISPATCHER', 'TECHNICIAN'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const MEMBERSHIP_STATUSES = ['ACTIVE', 'INVITED', 'SUSPENDED', 'REMOVED'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export function isMembershipRole(value: unknown): value is MembershipRole {
  return (
    typeof value === 'string' &&
    (MEMBERSHIP_ROLES as readonly string[]).includes(value)
  );
}

/** Legacy User.role -> Membership role mapping (same as the M1 backfill). */
export function mapLegacyRole(role: string | null | undefined): MembershipRole {
  if (role === 'OWNER') return 'OWNER';
  if (role === 'ADMIN') return 'ADMIN';
  return 'TECHNICIAN';
}

export type MembershipRow = {
  id: string;
  userId: string;
  businessId: string;
  role: string;
  status: string;
};

/** All ACTIVE memberships for a user. */
export async function getMembershipsForUser(userId: string): Promise<MembershipRow[]> {
  // unsafeUnscoped: identity-root lookup keyed by the session's own userId
  // (same category as the User exclusion in tenant-guard.ts) — the userId
  // IS the authorization, and no tenant is known yet at this point.
  return unsafeUnscoped('membership:by-user', (db) =>
    db.membership.findMany({
      where: { userId, status: 'ACTIVE' },
      select: { id: true, userId: true, businessId: true, role: true, status: true },
    })
  );
}

/** The caller's ACTIVE membership in one business, or null. */
export async function getUserMembership(
  userId: string,
  businessId: string
): Promise<MembershipRow | null> {
  return prisma.membership.findFirst({
    where: { userId, businessId, status: 'ACTIVE' },
    select: { id: true, userId: true, businessId: true, role: true, status: true },
  });
}

/**
 * The user's current business context. Part 0 (dashboard rebuild) added an
 * explicit override: when the user has picked a business (the Settings
 * "Demo business" switch), `User.activeMembershipId` points at it and wins.
 * The override is guarded — it must reference an ACTIVE membership belonging
 * to this user, otherwise it is ignored and we fall back to the
 * earliest-created ACTIVE membership (M1 backfilled exactly one per user,
 * so the fallback is deterministic).
 * Used by requireAuth() (M9) now that User.businessId is dropped.
 */
export async function getActiveMembershipForUser(
  userId: string
): Promise<MembershipRow | null> {
  // unsafeUnscoped: identity-root lookup keyed by the session's own userId
  // (same category as the User exclusion in tenant-guard.ts) — the userId
  // IS the authorization, and no tenant is known yet at this point.
  // This is the hot path of requireAuth(): every authenticated request.
  const rowSelect = {
    id: true,
    userId: true,
    businessId: true,
    role: true,
    status: true,
  } as const;
  return unsafeUnscoped('membership:active-for-user', async (db) => {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { activeMembershipId: true },
    });
    if (user?.activeMembershipId) {
      const chosen = await db.membership.findFirst({
        where: { id: user.activeMembershipId, userId, status: 'ACTIVE' },
        select: rowSelect,
      });
      if (chosen) return chosen;
      // Stale override (membership removed or suspended): fall through.
    }
    return db.membership.findFirst({
      where: { userId, status: 'ACTIVE' },
      orderBy: { createdAt: 'asc' },
      select: rowSelect,
    });
  });
}

/**
 * Require the signed-in user to hold an ACTIVE membership in `businessId`
 * with one of `allowedRoles`. Throws (redirects to /login via requireAuth
 * when there is no session) when the caller lacks membership.
 *
 * Server actions should prefer this over bare requireAuth() when the
 * action is role-gated. requireAuth() alone only proves "logged in with
 * a business" — it does not prove a role.
 */
export async function requireMembership(
  businessId: string,
  ...allowedRoles: MembershipRole[]
): Promise<{ userId: string; businessId: string; role: MembershipRole; membershipId: string }> {
  const { user } = await requireAuth();
  const membership = await getUserMembership(user.id, businessId);
  if (!membership) {
    throw new Error('You do not have access to this business.');
  }
  if (allowedRoles.length > 0 && !allowedRoles.includes(membership.role as MembershipRole)) {
    throw new Error('Your role does not allow this action.');
  }
  return {
    userId: user.id,
    businessId,
    role: membership.role as MembershipRole,
    membershipId: membership.id,
  };
}

export type AuthedBusiness =
  | {
      ok: true;
      businessId: string;
      userId: string;
      role: MembershipRole;
      membershipId: string;
      totpEnabled: boolean;
    }
  | { ok: false; status: 401 | 403 };

/**
 * API-route authorization (S1, 2026-12-21 architect audit): resolve the
 * session's ACTIVE membership and require one of `allowedRoles`.
 *
 * Unlike requireMembership() this never redirects/throws for a missing
 * session or a wrong role — API routes turn `{ ok: false, status }` into
 * their own 401/403 JSON or redirect, preserving each route's existing
 * unauthenticated behaviour. An empty `allowedRoles` means "any ACTIVE
 * member" (still fail-closed on unknown role strings). A DB outage still
 * throws DatabaseUnavailableError out of getSession(), by design: an
 * outage must never look like a logout or a role denial.
 */
export async function authedBusinessId(
  allowedRoles: readonly MembershipRole[] = []
): Promise<AuthedBusiness> {
  const session = await getSession();
  if (!session) return { ok: false, status: 401 };
  const membership = await getActiveMembershipForUser(session.user.id);
  if (!membership) return { ok: false, status: 401 };
  if (!isMembershipRole(membership.role)) return { ok: false, status: 403 };
  if (allowedRoles.length > 0 && !allowedRoles.includes(membership.role)) {
    return { ok: false, status: 403 };
  }
  return {
    ok: true,
    businessId: membership.businessId,
    userId: session.user.id,
    role: membership.role,
    membershipId: membership.id,
    totpEnabled: Boolean(
      (session.user as { totpEnabled?: boolean }).totpEnabled
    ),
  };
}
