/**
 * Persona stub for the S1 authedBusinessId matrix: everything from the
 * auth-matrix stub, plus getPrismaUnscoped() so tenant-guard's
 * unsafeUnscoped() (used by getActiveMembershipForUser) receives the
 * same stubbed client instead of a real Prisma client.
 */
import { prisma } from './auth-matrix-stub.mjs';

export * from './auth-matrix-stub.mjs';
export function getPrismaUnscoped() {
  return prisma;
}
