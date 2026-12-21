import { NextResponse } from 'next/server';
import { authedBusinessId } from '@/lib/membership';
import { rateLimitDurable } from '@/lib/rate-limit-durable';
import { checkSameOrigin, originForbidden } from '@/lib/csrf';
import { logPiiAccess } from '@/lib/pii-audit';
import { buildExportCsv, EXPORT_TYPES, type ExportType } from '@/lib/export';

const VALID = new Set<string>(EXPORT_TYPES.map((t) => t.value));

/**
 * GET /api/export?type=customers - downloads a tenant-scoped CSV.
 * Auth required; rate-limited; origin-checked. The origin check blocks
 * forced cross-origin downloads (e.g. an attacker framing the URL on a
 * malicious page) - a mismatched Origin/Referer is never legitimate here.
 */
export async function GET(req: Request) {
  const originCheck = checkSameOrigin(req);
  if (!originCheck.ok) return originForbidden(originCheck.reason);

  // S1: full-business CSV export is OWNER/ADMIN (settings/money data;
  // a technician/dispatcher must not bulk-download the customer list).
  const auth = await authedBusinessId(['OWNER', 'ADMIN']);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.status === 401 ? 'Unauthorized' : 'Your role does not allow this.' },
      { status: auth.status }
    );
  }
  const businessId = auth.businessId;

  const rl = await rateLimitDurable(`export:${auth.userId}`, { limit: 20, windowMs: 60_000 });
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429 });
  }

  const { searchParams } = new URL(req.url);
  const type = searchParams.get('type') ?? '';
  if (!VALID.has(type)) {
    return NextResponse.json({ error: 'Invalid export type.' }, { status: 400 });
  }

  const csvText = await buildExportCsv(businessId, type as ExportType);
  // PIPEDA accountability: log PII export (fire-and-forget).
  if (type === 'customers' || type === 'leads') {
    logPiiAccess({
      businessId,
      userId: auth.userId,
      action: 'export',
      entityType: type === 'customers' ? 'customer' : 'lead',
      metadata: { format: 'csv' },
    });
  }
  const date = new Date().toISOString().slice(0, 10);
  return new NextResponse(csvText, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="everyjob-${type}-${date}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}
