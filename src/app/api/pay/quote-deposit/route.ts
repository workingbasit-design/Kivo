import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { createCheckoutSession, type CheckoutSessionResult } from '@/lib/stripe';
import { checkSameOrigin, originForbidden } from '@/lib/csrf';
import { withRetry, newIdempotencyKey } from '@/lib/retry';
import { clientIpFromHeaders } from '@/lib/client-ip';
import { resolveShareToken } from '@/lib/share';

async function rateLimited(): Promise<boolean> {
  const h = await headers();
  const ip = clientIpFromHeaders(h);
  return !(await rateLimitDurable(`pay:deposit:${ip}`, ACTION_LIMIT)).ok;
}

/**
 * Public "Pay deposit" for a quote. Scoped to a valid quote ShareToken.
 * Creates a PENDING QuoteDeposit row plus a Stripe Checkout Session on the
 * business's own Stripe account; the webhook flips the deposit to COMPLETED.
 * Record-only manual deposits (Interac/cash/cheque) remain available to the
 * owner alongside this online path.
 */
export async function POST(req: Request) {
  // F8 (security audit 2026-11-11): defense-in-depth origin check, like
  // every other mutating API route. The share token is still the
  // authorization; this only rejects cross-origin browser posts.
  const originCheck = checkSameOrigin(req);
  if (!originCheck.ok) return originForbidden(originCheck.reason);
  const limited = await rateLimited();
  if (limited) {
    return NextResponse.json({ error: 'Too many requests. Try again shortly.' }, { status: 429 });
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: 'Online payments are not configured.' }, { status: 503 });
  }
  const platformSecret = process.env.STRIPE_SECRET_KEY;

  let token = '';
  try {
    token = String((await req.json()).token ?? '');
  } catch {
    return NextResponse.json({ error: 'Bad request.' }, { status: 400 });
  }
  if (!token) return NextResponse.json({ error: 'Bad request.' }, { status: 400 });

  // Public payment entry point: the 256-bit token IS the authorization.
  // S5 (2026-12-21): resolveShareToken hashes the incoming token before
  // lookup (the DB stores SHA-256 hashes). The old raw-token lookup
  // never matched a real link - and would have accepted the stored
  // hash itself as a pay capability. The quote fetch is then scoped
  // by the resolved row's businessId.
  const resolved = await resolveShareToken(token, 'QUOTE');
  const quote =
    resolved.ok && resolved.rec.quoteId
      ? await prisma.quote.findFirst({
          where: { id: resolved.rec.quoteId, businessId: resolved.rec.businessId },
          include: {
            business: { include: { stripeConnection: true } },
            customer: { select: { email: true } },
            deposits: { where: { status: 'COMPLETED' }, select: { amountCents: true } },
          },
        })
      : null;
  if (!quote) {
    return NextResponse.json({ error: 'This payment link is invalid or expired.' }, { status: 404 });
  }

  const conn = quote.business.stripeConnection;
  if (!conn?.chargesEnabled) {
    return NextResponse.json(
      { error: 'Online card payment is not enabled for this business.' },
      { status: 409 }
    );
  }
  if (conn.livemode && !conn.liveConfirmedAt) {
    return NextResponse.json(
      { error: 'Online payments are not enabled yet. Please contact the business.' },
      { status: 409 }
    );
  }

  const requestedCents = quote.depositAmountCents ?? quote.totalCents;
  const paidCents = quote.deposits.reduce((s, d) => s + d.amountCents, BigInt(0));
  const remainingCents = requestedCents - paidCents;
  if (remainingCents <= BigInt(0)) {
    return NextResponse.json({ error: 'The deposit is already paid in full.' }, { status: 409 });
  }

  const deposit = await prisma.quoteDeposit.create({
    data: {
      quoteId: quote.id,
      businessId: quote.businessId,
      amountCents: remainingCents,
      provider: 'STRIPE',
      status: 'PENDING',
    },
  });

  const base = process.env.APP_BASE_URL ?? new URL(req.url).origin;
  // B10.3: safe retries with an idempotency key (see /api/pay/invoice).
  const idemKey = newIdempotencyKey('checkout');
  const created = (await withRetry(
    async () =>
      createCheckoutSession({
        platformSecret,
        stripeAccountId: conn.stripeAccountId,
        amountCents: Number(remainingCents),
        currency: quote.business.currency || 'CAD',
        productName: `Deposit - Quote ${quote.number} (${quote.business.name})`,
        successUrl: `${base}/q/${token}?paid=1`,
        cancelUrl: `${base}/q/${token}`,
        customerEmail: quote.customer.email ?? undefined,
        metadata: { kind: 'quote_deposit', quote_deposit_id: deposit.id, business_id: quote.businessId },
        idempotencyKey: idemKey,
      }),
    idemKey,
    { timeoutMs: 15_000 }
  )) as CheckoutSessionResult;
  if (!created.ok || !created.url) {
    await prisma.quoteDeposit.update({
      where: { id: deposit.id, businessId: quote.businessId },
      data: { status: 'FAILED' },
    });
    return NextResponse.json({ error: created.error ?? 'Could not start checkout.' }, { status: 502 });
  }
  await prisma.quoteDeposit.update({
    where: { id: deposit.id, businessId: quote.businessId },
    data: { stripeCheckoutSessionId: created.sessionId },
  });
  return NextResponse.json({ url: created.url, testMode: !conn.livemode });
}
