import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import {
  verifyWebhookSignature,
  retrieveCompletedPayment,
  deriveInvoiceStatus,
} from '@/lib/stripe';
import { centsToDollars } from '@/lib/money';

interface StripeEventPayload {
  id: string;
  type: string;
  livemode?: boolean;
  account?: string; // connected account id for Connect events
  data?: { object?: Record<string, unknown> };
}

/**
 * Stripe webhook: checkout.session.completed → record the payment against the
 * invoice (or quote deposit), update statuses, notify the owner in-app.
 *
 * Security: the raw body is verified against STRIPE_WEBHOOK_SECRET before
 * anything is parsed. Idempotency: each Stripe event id is processed once
 * (WebhookEvent's unique provider+event id) and Payment.stripePaymentIntentId
 * is unique, so duplicate deliveries can never double-record money.
 */
export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const platformSecret = process.env.STRIPE_SECRET_KEY;
  if (!secret || !platformSecret) {
    // 2026-12-15 deep test (leg A LOW-4): generic error — do not leak
    // server configuration state to unauthenticated callers.
    logger.error('stripe webhook: secret not configured');
    return NextResponse.json({ error: 'Bad signature.' }, { status: 400 });
  }

  const rawBody = await req.text();
  const verified = verifyWebhookSignature(rawBody, req.headers.get('stripe-signature'), secret);
  if (!verified.ok) {
    return NextResponse.json({ error: verified.error ?? 'Bad signature.' }, { status: 400 });
  }

  let event: StripeEventPayload;
  try {
    event = JSON.parse(rawBody) as StripeEventPayload;
  } catch {
    return NextResponse.json({ error: 'Bad payload.' }, { status: 400 });
  }
  if (!event.id || !event.type) return NextResponse.json({ received: true });

  const session = (event.data?.object ?? {}) as {
    id?: string;
    metadata?: Record<string, string>;
  };
  const businessId = session.metadata?.business_id;
  if (!businessId) return NextResponse.json({ received: true });

  // Idempotency first: claim this event before doing any work. The claim is
  // released (deleted) if the handler fails, so Stripe's redelivery retries
  // the work instead of being silently swallowed. Events land in
  // WebhookEvent (M6); StripeEvent is kept read-only (deprecated).
  try {
    await prisma.webhookEvent.create({
      data: {
        provider: 'STRIPE',
        providerEventId: event.id,
        businessId,
        type: event.type,
        payloadJson: rawBody,
      },
    });
  } catch {
    // Unique violation → already seen.
    return NextResponse.json({ received: true, duplicate: true });
  }

  try {
    if (event.type === 'checkout.session.completed') {
      await handleCheckoutCompleted(event, session, platformSecret);
    } else if (event.type === 'checkout.session.expired') {
      await handleCheckoutExpired(session);
    }
    await prisma.webhookEvent.updateMany({
      where: { provider: 'STRIPE', providerEventId: event.id, businessId },
      data: { processedAt: new Date() },
    });
  } catch (err) {
    // Release the claim so the next Stripe redelivery re-processes this
    // event. Downstream idempotency keys (unique payment intent /
    // checkout-session lookups) make retries safe. Returning 500 tells
    // Stripe to retry instead of dropping the payment.
    logger.error('stripe-webhook: handler error', { eventId: event.id, error: err });
    await prisma.webhookEvent
      .deleteMany({ where: { provider: 'STRIPE', providerEventId: event.id, businessId } })
      .catch(() => undefined);
    return NextResponse.json({ error: 'Handler failed; Stripe will retry.' }, { status: 500 });
  }
  return NextResponse.json({ received: true });
}

/** The connected account on the event must match the business's connection. */
async function assertAccount(businessId: string, eventAccount: string | undefined) {
  if (!eventAccount) return true; // platform-mode events (tests) - metadata is authoritative
  const conn = await prisma.stripeConnection.findUnique({
    where: { businessId },
    select: { stripeAccountId: true },
  });
  return conn?.stripeAccountId === eventAccount;
}

async function handleCheckoutCompleted(
  event: StripeEventPayload,
  session: { id?: string; metadata?: Record<string, string> },
  platformSecret: string
) {
  const metadata = session.metadata ?? {};
  if (metadata.kind !== 'invoice' && metadata.kind !== 'quote_deposit') return;
  const businessId = metadata.business_id;
  if (!businessId) return;
  if (!(await assertAccount(businessId, event.account))) return;

  const conn = await prisma.stripeConnection.findUnique({ where: { businessId } });
  if (!conn || !session.id) return;

  const info = await retrieveCompletedPayment(
    platformSecret,
    conn.stripeAccountId,
    session.id
  );
  if (!info.ok) return;

  if (metadata.kind === 'invoice') {
    const invoiceId = metadata.invoice_id;
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, businessId },
      include: {
        payments: { where: { status: 'COMPLETED' }, select: { amountCents: true } },
        customer: { select: { name: true } },
      },
    });
    if (!invoice) return;

    // Belt-and-suspenders idempotency: the unique payment intent is the
    // primary guard; the checkout session id covers the edge case where
    // Stripe returns no payment intent id.
    if (session.id) {
      const existing = await prisma.payment.findFirst({
        where: { stripeCheckoutSessionId: session.id, invoiceId: invoice.id, businessId: invoice.businessId },
        select: { id: true },
      });
      if (existing) return;
    }

    // Unique paymentIntentId → duplicate deliveries can't double-record.
    // Stripe reports amounts in integer cents - stored directly as BigInt cents.
    const paymentCents = BigInt(info.amountCents ?? 0);
    let paymentId: string | null = null;
    try {
      const payment = await prisma.payment.create({
        data: {
          amountCents: paymentCents,
          provider: 'STRIPE',
          status: 'COMPLETED',
          stripePaymentIntentId: info.paymentIntentId ?? undefined,
          stripeCheckoutSessionId: session.id,
          receiptUrl: info.receiptUrl ?? undefined,
          invoiceId: invoice.id,
          businessId: invoice.businessId,
        },
      });
      paymentId = payment.id;
    } catch {
      return; // already recorded (unique payment intent)
    }

    const paidCents =
      invoice.payments.reduce((s, p) => s + p.amountCents, BigInt(0)) + paymentCents;
    // D1 (2026-11-29 deep test): a Stripe payment landing after the pro
    // voided the invoice must not resurrect it. The payment row above is
    // still recorded (real money moved - the audit trail keeps it), but a
    // voided invoice keeps its VOID status; the pro handles the money
    // (refund / re-invoice) instead of the webhook silently un-voiding it.
    // The receipt notice below still fires so the owner sees the money.
    // Hoisted (2026-12-18 architect): `status` was block-scoped here but
    // referenced by the invoice.paid emit below, where it resolved to the
    // DOM lib's global `status` at compile time and threw ReferenceError
    // in Node - the emit never fired. A voided invoice keeps VOID, so it
    // can never satisfy the PAID emit check.
    const invoiceVoided = invoice.status === 'VOID' || Boolean(invoice.voidedAt);
    const status = invoiceVoided
      ? invoice.status
      : deriveInvoiceStatus(centsToDollars(invoice.totalCents), centsToDollars(paidCents));
    if (!invoiceVoided) {
      await prisma.invoice.update({
        where: { id: invoice.id, businessId: invoice.businessId },
        data: {
          status,
          // paidAt marks FULL payment honestly: set only when the invoice just
          // became PAID and has no timestamp yet. Partials keep it null; an
          // already-paid invoice keeps its original timestamp.
          ...(status === 'PAID' && !invoice.paidAt ? { paidAt: new Date() } : {}),
          // First completed payment intent wins as the invoice-level
          // idempotency reference.
          ...(!invoice.stripePaymentIntentId && info.paymentIntentId
            ? { stripePaymentIntentId: info.paymentIntentId }
            : {}),
        },
      });
    }

    // In-app receipt notice to the owner.
    if (paymentId) {
      await prisma.notification
        .create({
          data: {
            businessId,
            type: 'payment_recorded',
            dedupeKey: `payment_recorded:${paymentId}`,
            href: `/invoices/${invoice.id}`,
            data: JSON.stringify({
              amount: String(centsToDollars(paymentCents)),
              number: invoice.number,
              customer: invoice.customer.name,
            }),
          },
        })
        .catch(() => undefined);
      // Outgoing webhooks for the online payment. Best-effort.
      try {
        const { emitWebhookEvent } = await import('@/lib/webhooks');
        await emitWebhookEvent(businessId, 'payment.recorded', {
          payment_id: paymentId,
          invoice_id: invoice.id,
          amount: centsToDollars(paymentCents),
          provider: 'STRIPE',
        });
        if (status === 'PAID') {
          await emitWebhookEvent(businessId, 'invoice.paid', {
            invoice_id: invoice.id,
            number: invoice.number,
            total: centsToDollars(invoice.totalCents),
          });
        }
      } catch (err) {
        logger.error('stripe-webhook: payment webhooks failed', { businessId, invoiceId: invoice.id, error: err });
      }
      // Push notification: money in. Best-effort, bilingual copy.
      try {
        const { pushToBusiness } = await import('@/lib/webpush');
        await pushToBusiness(businessId, {
          title: 'Payment received · Paiement reçu',
          body: `${centsToDollars(paymentCents).toFixed(2)} CAD - ${invoice.number}`,
          url: `/invoices/${invoice.id}`,
          tag: `payment-${paymentId}`,
        });
      } catch (err) {
        // TODO(logging): migrate to structured logger (src/lib/logger.ts)
        console.error('[stripe-webhook] payment push failed', err);
      }
    }
    return;
  }

  // Quote deposit.
  const depositId = metadata.quote_deposit_id;
  if (!depositId) return;
  if (session.id) {
    const already = await prisma.quoteDeposit.findFirst({
      where: { stripeCheckoutSessionId: session.id, businessId, status: 'COMPLETED' },
      select: { id: true },
    });
    if (already) return;
  }
  const deposit = await prisma.quoteDeposit.findFirst({
    where: { id: depositId, businessId, status: 'PENDING' },
    include: { quote: { select: { number: true, customer: { select: { name: true } } } } },
  });
  if (!deposit) return;
  try {
    await prisma.quoteDeposit.update({
      where: { id: deposit.id, businessId },
      data: {
        status: 'COMPLETED',
        stripePaymentIntentId: info.paymentIntentId ?? undefined,
        stripeCheckoutSessionId: session.id,
        receiptUrl: info.receiptUrl ?? undefined,
      },
    });
  } catch {
    return; // unique payment intent → already handled
  }
  await prisma.notification
    .create({
      data: {
        businessId,
        type: 'payment_recorded',
        dedupeKey: `quote_deposit:${deposit.id}`,
        href: `/quotes/${deposit.quoteId}`,
        data: JSON.stringify({
          amount: String(centsToDollars(deposit.amountCents)),
          number: `deposit ${deposit.quote.number}`,
          customer: deposit.quote.customer.name,
        }),
      },
    })
    .catch(() => undefined);
}

async function handleCheckoutExpired(session: {
  id?: string;
  metadata?: Record<string, string>;
}) {
  const metadata = session.metadata ?? {};
  if (metadata.kind !== 'quote_deposit' || !metadata.quote_deposit_id) return;
  await prisma.quoteDeposit.updateMany({
    // business_id was minted by us into the Stripe metadata at checkout
    // creation; the webhook signature is verified at route entry, so a
    // forged metadata value cannot reach this handler.
    where: { id: metadata.quote_deposit_id, businessId: metadata.business_id, status: 'PENDING' },
    data: { status: 'FAILED' },
  });
}
