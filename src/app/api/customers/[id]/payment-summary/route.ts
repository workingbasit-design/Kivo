import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authedBusinessId } from '@/lib/membership';
import { getCustomerPaymentSummary } from '@/lib/customer-payment-summary';

/**
 * Customer payment summary for the invoice form (2026-10-28): picking a
 * customer auto-fetches their payment position — outstanding balance,
 * unpaid invoices, last payment — so the pro writes the new invoice
 * with the customer's money history in view. Tenant-scoped; the
 * customer must belong to the caller's business. The numbers come from
 * the shared getCustomerPaymentSummary helper (also used by the
 * customer detail page), so both surfaces can never disagree.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // S1: outstanding balances / payment history are money data
  // (SEE_PRICES). Callers: invoice form (dispatcher creates invoices)
  // and the customer card — technicians get 403, no money.
  const auth = await authedBusinessId(['OWNER', 'ADMIN', 'DISPATCHER']);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.status === 401 ? 'Unauthorized' : 'Your role does not allow this.' },
      { status: auth.status }
    );
  }
  const businessId = auth.businessId;
  const { id: customerId } = await params;
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true, name: true },
  });
  if (!customer) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const summary = await getCustomerPaymentSummary(
    prisma,
    businessId,
    customer.id,
    customer.name,
  );

  return NextResponse.json(summary, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
