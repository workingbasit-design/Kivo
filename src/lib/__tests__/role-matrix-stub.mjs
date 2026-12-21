/**
 * Stub for the B1.2 role matrix test. Shares mutable state with the test
 * via the exported `state` object.
 */
export const state = { role: 'OWNER', hasMembership: true };

export async function getSession() {
  try { return await requireAuth(); } catch { return null; }
}
export async function requireAuth() {
  return { user: { id: 'user-1' } };
}

export const prisma = {
  // Part 0: getActiveMembershipForUser checks User.activeMembershipId first.
  user: {
    findUnique: async () => ({ activeMembershipId: null }),
  },
  membership: {
    findFirst: async ({ where }) => {
      if (!state.hasMembership) return null;
      return { id: 'mem-1', userId: 'user-1', businessId: where.businessId, role: state.role, status: 'ACTIVE' };
    },
  },
};
