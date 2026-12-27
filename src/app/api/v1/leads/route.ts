/**
 * GET /api/v1/leads - list leads (tenant-scoped, read-only).
 *
 * Auth: Authorization: Bearer <api key> with the `read` scope.
 * Optional ?status=NEW|CONTACTED|CONVERTED|DECLINED|EXPIRED and
 * ?limit=1..100. Errors are always JSON: { error: string }.
 */
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateV1Request, hasScope } from '@/lib/apiKeys';
import { parseV1Limit, parseV1Status } from '@/lib/v1-read';
import { LEAD_STATUSES as LEAD_WRITE_STATUSES } from '@/lib/validations';

// Derived, never hand-copied (2026-12-27 architect): the hand list
// omitted DECLINED, so declined leads were unfilterable. EXPIRED is
// set by the lead-expiry sweep, not the write schema, so it is added.
const LEAD_STATUSES = [...LEAD_WRITE_STATUSES, 'EXPIRED'] as const;

const select = {
  id: true,
  name: true,
  phone: true,
  email: true,
  details: true,
  status: true,
  source: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export async function GET(req: Request) {
  const auth = await authenticateV1Request(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!hasScope(auth.key, 'read')) {
    return NextResponse.json({ error: 'This API key lacks the read scope.' }, { status: 403 });
  }
  const url = new URL(req.url);
  const status = parseV1Status(url.searchParams.get('status'), LEAD_STATUSES);
  if (status === null) {
    return NextResponse.json(
      { error: `Invalid status. Use one of: ${LEAD_STATUSES.join(', ')}.` },
      { status: 422 }
    );
  }
  const leads = await prisma.lead.findMany({
    where: { businessId: auth.key.businessId, ...(status ? { status } : {}) },
    orderBy: { createdAt: 'desc' },
    take: parseV1Limit(url.searchParams.get('limit')),
    select,
  });
  return NextResponse.json({ data: leads });
}
