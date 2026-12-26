/**
 * GET /api/v1/leads - list leads (tenant-scoped, read-only).
 *
 * Auth: Authorization: Bearer <api key> with the `read` scope.
 * Optional ?status=NEW|CONTACTED|CONVERTED|EXPIRED and ?limit=1..100.
 * Errors are always JSON: { error: string }.
 */
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateV1Request, hasScope } from '@/lib/apiKeys';
import { parseV1Limit, parseV1Status } from '@/lib/v1-read';

const LEAD_STATUSES = ['NEW', 'CONTACTED', 'CONVERTED', 'EXPIRED'] as const;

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
