'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getCustomerSession } from '@/lib/customer-auth';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, QUOTE_REQUEST_LIMIT } from '@/lib/rate-limit-durable';
import { leadExpiryDate } from '@/lib/lead-expiry';
import { logger } from '@/lib/logger';

export async function sendQuoteRequest(_prev: unknown, formData: FormData) {
  const session = await getCustomerSession();
  if (!session) redirect('/customer/login');

  // Rate limit: quote requests are spam-prone; per logged-in customer.
  const rl = await rateLimitDurable(`customer-quote-request:${session.customer.id}`, QUOTE_REQUEST_LIMIT);
  if (!rl.ok) {
    return { error: 'You have sent several requests recently. Please wait a bit before sending more.' };
  }

  const businessId = String(formData.get('businessId') || '');
  const service = String(formData.get('service') || '').trim();
  const description = String(formData.get('description') || '').trim();

  if (!businessId) return { error: 'Business not found.' };
  if (!service) return { error: 'Please select or enter a service.' };
  if (!description) return { error: 'Please describe what you need.' };

  // Consent gate: quote requests may only target opted-in, VERIFIED
  // directory businesses. The businessId comes from the client and must
  // never be trusted on its own - without this check a tampered form could
  // file requests against businesses that never consented to the directory.
  const business = await prisma.business.findFirst({
    where: { id: businessId, directoryOptIn: true, directoryVerifiedAt: { not: null } },
    select: { id: true, name: true },
  });
  if (!business) return { error: 'Business not found.' };

  const customer = session.customer;

  // Double-submit guard: an identical request from this customer to this
  // business in the last 2 minutes resolves to the original (no duplicates
  // from double-taps, refreshes, or retried network calls).
  const recent = await prisma.quoteRequest.findFirst({
    where: {
      customerId: customer.id,
      businessId: business.id,
      service,
      description,
      createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
    },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) redirect(`/customer/requests/${recent.id}`);

  // One transaction: the customer's quote request (+ opening message) and
  // the business's lead draft are created together or not at all. A lead
  // write failure no longer fails silently while the customer sees success.
  const quoteRequest = await prisma.$transaction(async (tx) => {
    const qr = await tx.quoteRequest.create({
      data: {
        customerId: customer.id,
        businessId: business.id,
        service,
        description,
        status: 'sent',
        messages: {
          create: {
            senderType: 'customer',
            body: description,
          },
        },
      },
    });

    const lead = await tx.lead.create({
      data: {
        name: customer.name || customer.email,
        phone: customer.phone,
        email: customer.email,
        details: `[${service}] ${description}`,
        status: 'NEW',
        source: 'Directory',
        businessId: business.id,
        expiresAt: leadExpiryDate(),
      },
      select: { id: true },
    });

    return { qr, leadId: lead.id };
  });

  // Outgoing webhook: lead created for the business. Best-effort.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(business.id, 'lead.created', {
      lead_id: quoteRequest.leadId,
      // Never fall back to the email address in a third-party payload
      // (2026-12-27 architect PII): a missing name sends null.
      name: customer.name ?? null,
      source: 'Directory',
      status: 'NEW',
    });
  } catch (err) {
    logger.error('customer-requests: lead.created webhook failed', { businessId: business.id, leadId: quoteRequest.leadId, error: err });
  }

  redirect(`/customer/requests/${quoteRequest.qr.id}`);
}

/**
 * Withdraw an unmatched open-lead draft (2026-11-16 deep test, Defect 1).
 * Only the customer who filed it can withdraw it, and only while it is
 * still OPEN — the update is scoped by id + customerId + status in a
 * single updateMany, so a tampered id or another customer's draft is a
 * silent no-op (count 0), never an error that leaks existence. Withdrawing
 * sets DISMISSED, which also removes it from the admin demand queue.
 */
export async function withdrawOpenLead(formData: FormData) {
  const session = await getCustomerSession();
  if (!session) redirect('/customer/login');

  const id = String(formData.get('id') || '');
  if (!id) return { error: 'Request not found.' };

  const res = await prisma.directoryRequest.updateMany({
    where: { id, customerId: session.customer.id, status: 'OPEN' },
    data: { status: 'DISMISSED' },
  });
  if (res.count === 0) return { error: 'Request not found.' };

  revalidatePath('/customer/requests');
  return { ok: true };
}

export async function sendCustomerMessage(formData: FormData) {
  const session = await getCustomerSession();
  if (!session) redirect('/customer/login');

  const requestId = String(formData.get('requestId') || '');
  const body = String(formData.get('body') || '').trim();
  if (!requestId || !body) return;

  const req = await prisma.quoteRequest.findFirst({
    where: { id: requestId, customerId: session.customer.id },
  });
  if (!req) return;

  await prisma.quoteMessage.create({
    data: { quoteRequestId: requestId, senderType: 'customer', body },
  });

  await prisma.quoteRequest.updateMany({
    where: { id: requestId, customerId: session.customer.id },
    data: { updatedAt: new Date() },
  });

  redirect(`/customer/requests/${requestId}`);
}
