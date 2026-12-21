import { NextResponse } from 'next/server';
import { authedBusinessId } from '@/lib/membership';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { checkSameOrigin, originForbidden } from '@/lib/csrf';
import { revokeTokens } from '@/lib/quickbooks';
import { decryptSecret } from '@/lib/crypto';

/**
 * POST /api/integrations/quickbooks/disconnect - drop the business's
 * QuickBooks connection. Best-effort token revocation at Intuit, then the
 * local row is deleted regardless. The sync log is kept as the audit trail.
 */
export async function POST(req: Request) {
  // S1: OWNER/ADMIN only — disconnecting QuickBooks is an integrations/money action.
  const auth = await authedBusinessId(['OWNER', 'ADMIN']);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.status === 401 ? 'Not signed in.' : 'Your role does not allow this.' },
      { status: auth.status }
    );
  }
  const businessId = auth.businessId;
  if (!checkSameOrigin(req).ok) return originForbidden();

  const rl = await rateLimitDurable(`qb-disconnect:${businessId}`, ACTION_LIMIT);
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
  }

  const conn = await prisma.quickBooksConnection.findUnique({ where: { businessId } });
  if (conn && process.env.QUICKBOOKS_CLIENT_ID && process.env.QUICKBOOKS_CLIENT_SECRET) {
    // B4.2: stored tokens are encrypted - decrypt before sending to Intuit.
    await revokeTokens(decryptSecret(conn.refreshToken) ?? '', process.env.QUICKBOOKS_CLIENT_ID, process.env.QUICKBOOKS_CLIENT_SECRET);
  }
  await prisma.quickBooksConnection.deleteMany({ where: { businessId } });
  return NextResponse.json({ ok: true });
}
