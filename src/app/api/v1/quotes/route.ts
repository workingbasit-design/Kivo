/**
 * GET /api/v1/quotes - list quotes (tenant-scoped, read-only).
 *
 * Auth: Authorization: Bearer <api key> with the `read` scope.
 * Optional ?status=DRAFT|SENT|APPROVED|DECLINED and ?limit=1..100.
 * Money: `total` in CAD dollars (database holds bigint cents).
 * Errors are always JSON: { error: string }.
 */
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateV1Request, hasScope } from '@/lib/apiKeys';
import { centsToDollars } from '@/lib/money';
import { parseV1Limit, parseV1Status } from '@/lib/v1-read';
import { QUOTE_STATUSES } from '@/lib/validations';
import { quoteAgreedTotal } from '@/lib/quote-totals';
import { getTaxConfig } from '@/lib/tax';

// Derived from the write schema (2026-12-27 architect audit), never a
// hand-copied list that can drift from the statuses quotes can hold.

const select = {
  id: true,
  number: true,
  title: true,
  customerId: true,
  status: true,
  totalCents: true,
  taxType: true,
  taxRate: true,
  addons: { select: { priceCents: true, selected: true } },
  business: { select: { regionCode: true, taxRegion: true, gstHstRegistered: true } },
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
  const status = parseV1Status(url.searchParams.get('status'), QUOTE_STATUSES);
  if (status === null) {
    return NextResponse.json(
      { error: `Invalid status. Use one of: ${QUOTE_STATUSES.join(', ')}.` },
      { status: 422 }
    );
  }
  const quotes = await prisma.quote.findMany({
    where: { businessId: auth.key.businessId, ...(status ? { status } : {}) },
    orderBy: { createdAt: 'desc' },
    take: parseV1Limit(url.searchParams.get('limit')),
    select,
  });
  return NextResponse.json({
    data: quotes.map(({ totalCents, taxType, taxRate, addons, business, ...rest }) => ({
      ...rest,
      // Approved quotes report the agreed total (selected add-ons + tax),
      // matching the quotes list; other statuses keep the stored base.
      total:
        rest.status === 'APPROVED'
          ? quoteAgreedTotal(
              centsToDollars(totalCents), taxType, taxRate,
              business.gstHstRegistered,
              getTaxConfig(business.regionCode, business.taxRegion).taxes,
              addons.map((a) => ({ price: Number(a.priceCents) / 100, selected: a.selected }))
            )
          : centsToDollars(totalCents),
    })),
  });
}
