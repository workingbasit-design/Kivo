'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { requireAuth } from '@/lib/auth';
import { auditUserAction } from '@/lib/audit';
import { requireMembership } from '@/lib/membership';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { customerSchema } from '@/lib/validations';
import { validatePhone, invalidPhoneMessage } from '@/lib/phone';
import { getLocale } from '@/lib/i18n/server';
import { validatePostalCode, invalidPostalMessage } from '@/lib/postal';
import { tagsToDb } from '@/lib/tags';

export type ActionResult = { error?: string; ok?: boolean };

/** Region code of the current business (drives phone validation). Always CA. */
async function businessRegion(_businessId: string): Promise<string> {
  return 'CA';
}

/** Validate an optional phone; returns the E.164 digit form or an error. */
async function checkPhone(
  phone: string,
  region: string
): Promise<{ digits: string | null } | { error: string }> {
  const result = validatePhone(phone, region);
  if (!result.ok) return { error: invalidPhoneMessage(await getLocale()) };
  return { digits: result.digits };
}

/** Validate an optional postal code; returns the canonical form or an error. */
async function checkPostalCode(
  postalCode: string,
  region: string
): Promise<{ formatted: string | null } | { error: string }> {
  const result = validatePostalCode(postalCode, region);
  if (!result.ok) {
    return { error: invalidPostalMessage(await getLocale()) };
  }
  return { formatted: result.formatted };
}

function parseCustomerForm(formData: FormData) {
  return customerSchema.safeParse({
    name: formData.get('name'),
    phone: formData.get('phone'),
    email: formData.get('email'),
    address: formData.get('address'),
    province: formData.get('province'),
    postalCode: formData.get('postalCode'),
    notes: formData.get('notes'),
    tags: formData.get('tags'),
  });
}

async function checkLimit(userId: string): Promise<ActionResult | null> {
  const rl = await rateLimitDurable(`customer:${userId}`, ACTION_LIMIT);
  if (!rl.ok) {
    return { error: 'Too many requests. Please wait a moment and try again.' };
  }
  return null;
}

function nullIfEmpty(v: string): string | null {
  const t = v.trim();
  return t === '' ? null : t;
}

/** Create a customer for the current business. */
export async function createCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;

  const parsed = parseCustomerForm(formData);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid details.' };
  }
  const { name, phone, email, address, province, postalCode, notes, tags } = parsed.data;

  const region = await businessRegion(businessId);
  const phoneCheck = await checkPhone(phone, region);
  if ('error' in phoneCheck) return { error: phoneCheck.error };
  const postalCheck = await checkPostalCode(postalCode, region);
  if ('error' in postalCheck) return { error: postalCheck.error };

  const customer = await prisma.customer.create({
    data: {
      name,
      phone: nullIfEmpty(phone),
      phoneNorm: phoneCheck.digits,
      email: nullIfEmpty(email),
      address: nullIfEmpty(address),
      province: nullIfEmpty(province)?.toUpperCase() ?? null,
      postalCode: postalCheck.formatted,
      notes: nullIfEmpty(notes),
      tags: tagsToDb(tags),
      businessId,
    },
  });

  // Outgoing webhook: customer created. Best-effort.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'customer.created', {
      customer_id: customer.id,
      name: customer.name,
    });
  } catch (err) {
    logger.error('customers: customer.created webhook failed', { businessId, customerId: customer.id, error: err });
  }

  revalidatePath('/customers');
  redirect('/customers');
}

/** Update a customer (must belong to the current business). */
export async function updateCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const id = String(formData.get('id') ?? '');

  const existing = await prisma.customer.findFirst({
    where: { id, businessId },
    select: { id: true },
  });
  if (!existing) return { error: 'Customer not found.' };

  const parsed = parseCustomerForm(formData);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid details.' };
  }
  const { name, phone, email, address, province, postalCode, notes, tags } = parsed.data;

  const region = await businessRegion(businessId);
  const phoneCheck = await checkPhone(phone, region);
  if ('error' in phoneCheck) return { error: phoneCheck.error };
  const postalCheck = await checkPostalCode(postalCode, region);
  if ('error' in postalCheck) return { error: postalCheck.error };

  await prisma.customer.update({
    where: { id, businessId },
    data: {
      name,
      phone: nullIfEmpty(phone),
      phoneNorm: phoneCheck.digits,
      email: nullIfEmpty(email),
      address: nullIfEmpty(address),
      province: nullIfEmpty(province)?.toUpperCase() ?? null,
      postalCode: postalCheck.formatted,
      notes: nullIfEmpty(notes),
      tags: tagsToDb(tags),
    },
  });

  // Outgoing webhook: customer updated. Best-effort - never fails the update.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'customer.updated', {
      customer_id: id,
      name,
    });
  } catch (err) {
    logger.error('customers: customer.updated webhook failed', { businessId, customerId: id, error: err });
  }

  revalidatePath('/customers');
  revalidatePath(`/customers/${id}`);
  return { ok: true };
}

/** Delete a customer (must belong to the current business). */
/**
 * Archive a customer (A7). Sets archivedAt - hidden from lists, restorable.
 * Archiving preserves all linked records (jobs, invoices, quotes).
 */
export async function archiveCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const id = String(formData.get('id') ?? '');

  const existing = await prisma.customer.findFirst({
    where: { id, businessId },
    select: { id: true, name: true, archivedAt: true },
  });
  if (!existing) return { error: 'Customer not found.' };
  if (existing.archivedAt) return { error: 'Customer is already archived.' };

  await prisma.customer.update({
    where: { id, businessId },
    data: { archivedAt: new Date() },
  });

  // Outgoing webhook: customer updated (2026-12-27 architect: archive
  // and restore never emitted, so subscribers kept a stale roster).
  // Best-effort, payload shape identical to the update emit.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'customer.updated', {
      customer_id: id,
      name: existing.name,
    });
  } catch (err) {
    logger.error('customers: customer.updated webhook failed', { businessId, customerId: id, error: err });
  }

  revalidatePath('/customers');
  return { ok: true };
}

/**
 * Restore an archived customer.
 */
export async function unarchiveCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const id = String(formData.get('id') ?? '');

  const existing = await prisma.customer.findFirst({
    where: { id, businessId },
    select: { id: true, name: true, archivedAt: true },
  });
  if (!existing) return { error: 'Customer not found.' };
  if (!existing.archivedAt) return { error: 'Customer is not archived.' };

  await prisma.customer.update({
    where: { id, businessId },
    data: { archivedAt: null },
  });

  // Outgoing webhook: customer updated (2026-12-27 architect, see
  // archiveCustomer). Best-effort.
  try {
    const { emitWebhookEvent } = await import('@/lib/webhooks');
    await emitWebhookEvent(businessId, 'customer.updated', {
      customer_id: id,
      name: existing.name,
    });
  } catch (err) {
    logger.error('customers: customer.updated webhook failed', { businessId, customerId: id, error: err });
  }

  revalidatePath('/customers');
  return { ok: true };
}

export async function deleteCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  // B-8: destructive — OWNER/ADMIN only. requireMembership throws on denial.
  await requireMembership(businessId, 'OWNER', 'ADMIN');
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const id = String(formData.get('id') ?? '');

  const existing = await prisma.customer.findFirst({
    where: { id, businessId },
    select: {
      id: true,
      archivedAt: true,
      jobs: { select: { id: true }, take: 1 },
      invoices: { select: { id: true }, take: 1 },
      quotes: { select: { id: true }, take: 1 },
    },
  });
  if (!existing) return { error: 'Customer not found.' };

  // A7: Only archived customers with zero linked records can be deleted.
  // Archive first, then delete. This prevents accidental destruction of
  // financial records.
  if (!existing.archivedAt) {
    return {
      error:
        'Archive this customer first. Only archived customers with no linked records can be deleted.',
    };
  }

  // CRA requires businesses to keep records for 6 years. Never cascade-delete
  // a customer with jobs, invoices, or quotes - that would destroy records
  // the business is legally required to keep.
  if (existing.jobs.length > 0 || existing.invoices.length > 0 || existing.quotes.length > 0) {
    return {
      error:
        'Cannot delete this customer: they have jobs, invoices, or quotes on file. ' +
        'Tax records must be kept for 6 years. They will stay archived.',
    };
  }

  await prisma.customer.delete({ where: { id, businessId } });
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'DELETE',
      'Customer',
      id,
      { archivedAt: existing.archivedAt?.toISOString() ?? null }
    );
  } catch (err) {
    console.error('customers: audit write failed for deleteCustomer', { businessId, error: err });
  }

  revalidatePath('/customers');
  // Return { ok: true } instead of redirecting: a redirect() inside an
  // action driven by useActionState 500'd with React #441 on production
  // (Nov 20 deep test, D-5: the customer delete confirm closed, the page
  // crashed, and the customer was never deleted). The caller navigates
  // itself. Same reason voidPayment/deleteInvoice are called directly.
  return { ok: true };
}

/**
 * Convert a lead into a customer, marking the lead CONVERTED.
 * Idempotent: an already-converted lead is not converted again.
 * De-duplicates by normalized phone: if a customer with the lead's phoneNorm
 * already exists, the lead is linked to that customer instead of creating a
 * second customer record.
 * Creates the customer, then redirects to the new customer page.
 */
export async function convertLeadToCustomer(
  _prev: ActionResult,
  formData: FormData
): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const leadId = String(formData.get('leadId') ?? '');

  const lead = await prisma.lead.findFirst({
    where: { id: leadId, businessId },
  });
  if (!lead) return { error: 'Lead not found.' };
  if (lead.status === 'CONVERTED') {
    return { error: 'This lead has already been converted.' };
  }

  const existingCustomer = lead.phoneNorm
    ? await prisma.customer.findFirst({
        where: { businessId, phoneNorm: lead.phoneNorm },
        select: { id: true },
      })
    : null;

  const customer = existingCustomer
    ? existingCustomer
    : await prisma.customer.create({
        data: {
          name: lead.name,
          phone: lead.phone,
          phoneNorm: lead.phoneNorm,
          email: lead.email,
          address: null,
          notes: lead.details ? `From lead (${lead.source ?? 'unknown source'}): ${lead.details}` : null,
          businessId,
        },
        select: { id: true },
      });

  await prisma.lead.update({
    where: { id: leadId, businessId },
    data: { status: 'CONVERTED' },
  });

  revalidatePath('/leads');
  revalidatePath('/customers');
  redirect(`/customers/${customer.id}`);
}
