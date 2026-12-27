'use server';

import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { unsafeUnscoped } from '@/lib/tenant-guard';
import { rateLimitDurable, QUOTE_REQUEST_LIMIT, REPORT_LIMIT } from '@/lib/rate-limit-durable';
import { leadExpiryDate } from '@/lib/lead-expiry';
import { validatePhone, invalidPhoneMessage } from '@/lib/phone';
import {
  publicClientIp,
  matchesServiceKeyword,
  matchesCity,
  isDirectoryAdminEmail,
  norm,
} from '@/lib/directory';
import { interpretServiceNeed, serviceHintKeywords } from '@/lib/concierge';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { botCheckFailed } from '@/lib/bot-check';
import { getCustomerSession } from '@/lib/customer-auth';
import { logger } from '@/lib/logger';

export type DirectoryActionResult = {
  ok?: boolean;
  /** True when the request was saved but matched no providers (open demand). */
  unmatched?: boolean;
  city?: string;
  error?: string;
  businessNames?: string[];
  /** Echoed form values so the UI can preserve them after a validation error. */
  values?: {
    serviceNeed: string;
    city: string;
    area: string;
    name: string;
    phone: string;
    details: string;
  };
};

/* ------------------------------------------------------------------ */
/* Shared matching                                                     */
/* ------------------------------------------------------------------ */

export type DirectoryCandidate = {
  id: string;
  name: string;
  address: string | null;
  serviceNames: string[];
  slug: string;
};

/**
 * Find opted-in businesses matching a service keyword + city.
 * Tenant-safe: only verified directoryOptIn businesses with a booking page
 * (stable public slug) are ever returned; all other business data stays
 * private. Unverified/unclaimed listings never go public.
 */
export async function findDirectoryMatches(
  serviceNeed: string,
  city: string,
  limit = 5
): Promise<DirectoryCandidate[]> {
  const businesses = await prisma.business.findMany({
    where: { directoryOptIn: true, directoryVerifiedAt: { not: null }, bookingPage: { is: { enabled: true } } },
    select: {
      id: true,
      name: true,
      address: true,
      bookingPage: { select: { slug: true } },
      services: { select: { name: true } },
    },
    orderBy: { name: 'asc' },
    take: 200,
  });

  // Plain-language requests ("leaky faucet repair") are first interpreted
  // into a trade via the same deterministic interpreter the concierge uses.
  // A resolved trade matches any business whose name/services mention it;
  // only unrecognized input falls back to literal every-word matching.
  const interpreted = interpretServiceNeed(serviceNeed, 'en');
  const tradeKeywords =
    interpreted.key === 'general' ? null : serviceHintKeywords(interpreted.key);

  return businesses
    .filter((b) => {
      if (!matchesCity(city, b.address)) return false;
      if (tradeKeywords && tradeKeywords.length > 0) {
        const hay = norm(`${b.name} ${b.services.map((s) => s.name).join(' ')}`);
        return tradeKeywords.some((k) => hay.includes(norm(k)));
      }
      return matchesServiceKeyword(serviceNeed, b.name, b.services.map((s) => s.name));
    })
    .slice(0, limit)
    .map((b) => ({
      id: b.id,
      name: b.name,
      address: b.address,
      serviceNames: b.services.map((s) => s.name),
      slug: b.bookingPage!.slug,
    }));
}

/** Phone validation - Canada-only. The old IN fallback was pre-Canada Kivo
 *  leftover (and validatePhone parses as CA regardless), so it never did
 *  anything. Removed per the Canada-only rule. */
function validateCustomerPhone(phone: string): { ok: boolean; digits: string | null } {
  return validatePhone(phone, 'CA');
}

const quoteRequestSchema = z.object({
  serviceNeed: z.string().trim().min(3, 'Tell us what service you need.').max(200),
  city: z.string().trim().min(2, 'Enter your city or area.').max(100),
  area: z.string().trim().max(100).optional().default(''),
  name: z.string().trim().min(2, 'Please enter your name.').max(100),
  phone: z.string().trim().min(1, 'Please enter your phone number.').max(25),
  details: z.string().trim().max(1000).optional().default(''),
});

/**
 * Public quote request. Creates a LEAD draft (source "Directory", status NEW)
 * in each matching provider's inbox - the provider chooses to respond.
 * Nothing is sent anywhere automatically. Rate-limited: 5/hour/IP.
 */
export async function submitQuoteRequest(
  _prev: DirectoryActionResult,
  formData: FormData
): Promise<DirectoryActionResult> {
  // Bot check first (cheapest): honeypot + minimum fill time, enforced
  // server-side before any database work. Generic error, no `values` echo -
  // the form keeps its state so a human can retry without retyping.
  if (botCheckFailed(formData)) {
    const locale = await getLocale();
    return { error: t(locale, 't10misc.directory.qrBotRetry') };
  }

  const ip = await publicClientIp();
  const rl = await rateLimitDurable(`quote-request:${ip}`, QUOTE_REQUEST_LIMIT);
  if (!rl.ok) {
    const mins = Math.max(1, Math.ceil(rl.retryAfterMs / 60000));
    return {
      error: `You've sent a lot of requests. Please try again in about ${mins} minute${mins === 1 ? '' : 's'}.`,
    };
  }

  const parsed = quoteRequestSchema.safeParse({
    serviceNeed: formData.get('serviceNeed'),
    city: formData.get('city'),
    area: formData.get('area'),
    name: formData.get('name'),
    phone: formData.get('phone'),
    details: formData.get('details'),
  });
  // Echo the raw values so the form never clears on a validation error.
  const values = {
    serviceNeed: String(formData.get('serviceNeed') ?? ''),
    city: String(formData.get('city') ?? ''),
    area: String(formData.get('area') ?? ''),
    name: String(formData.get('name') ?? ''),
    phone: String(formData.get('phone') ?? ''),
    details: String(formData.get('details') ?? ''),
  };
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Please check the form.', values };
  }
  const { serviceNeed, city, area, name, phone, details } = parsed.data;

  const phoneCheck = validateCustomerPhone(phone);
  if (!phoneCheck.ok) return { error: invalidPhoneMessage(await getLocale()), values };

  // The public form must never crash the page: any unexpected failure
  // (database hiccup, deploy cutover) becomes a friendly retry message.
  try {
    const matches = await findDirectoryMatches(serviceNeed, city, 5);
    if (matches.length === 0) {
      // No providers matched - save the request as an OPEN lead draft instead
      // of dropping it. It becomes visible in the admin demand queue, and the
      // requester gets a clear "saved" confirmation (never an ambiguous error).
      // When the requester is a signed-in customer, link the draft to their
      // account so it also appears in /customer/requests as an open lead
      // draft (2026-11-16 deep test, Defect 1). Anonymous submissions stay
      // unlinked (customerId null) exactly as before.
      const customerSession = await getCustomerSession().catch(() => null);
      await prisma.directoryRequest.create({
        data: {
          serviceNeed,
          city,
          area: area || null,
          name,
          phone,
          phoneNorm: phoneCheck.digits,
          details: details || null,
          status: 'OPEN',
          customerId: customerSession?.customer.id ?? null,
        },
      });
      return { ok: true, unmatched: true, city };
    }

    const leadDetails = [
      `Directory quote request - ${serviceNeed}`,
      `City: ${city}${area ? ` (${area})` : ''}`,
      details ? `Details: ${details}` : '',
      'The customer asked via the EveryJob directory. Reply only if you want the work - nothing was sent automatically.',
    ]
      .filter(Boolean)
      .join('\n');

    const createdLeads = await prisma.$transaction(
      matches.map((m) =>
        prisma.lead.create({
          data: {
            name,
            phone,
            phoneNorm: phoneCheck.digits,
            details: leadDetails,
            status: 'NEW',
            source: 'Directory',
            businessId: m.id,
            expiresAt: leadExpiryDate(),
          },
          select: { id: true, businessId: true },
        })
      )
    );

    // Outgoing webhook: one lead.created per matched business.
    // Best-effort - the requester already has their confirmation.
    for (const lead of createdLeads) {
      try {
        const { emitWebhookEvent } = await import('@/lib/webhooks');
        await emitWebhookEvent(lead.businessId, 'lead.created', {
          lead_id: lead.id,
          name,
          source: 'Directory',
          status: 'NEW',
        });
      } catch (err) {
        logger.error('directory: lead.created webhook failed', { businessId: lead.businessId, leadId: lead.id, error: err });
      }
    }

    return { ok: true, businessNames: matches.map((m) => m.name) };
  } catch {
    const locale = await getLocale();
    return {
      error: t(locale, 't10misc.directory.qrSaveError'),
      values,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Business reports                                                    */
/* ------------------------------------------------------------------ */

const REPORT_REASONS = ['spam', 'fake-listing', 'wrong-info', 'rude-behaviour', 'other'] as const;

const reportSchema = z.object({
  slug: z.string().trim().min(1),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(1000).optional().default(''),
  reporterContact: z.string().trim().max(120).optional().default(''),
});

/** Public "report this business" - creates an internal flag for review. */
export async function reportBusiness(
  _prev: DirectoryActionResult,
  formData: FormData
): Promise<DirectoryActionResult> {
  const ip = await publicClientIp();
  const rl = await rateLimitDurable(`dir-report:${ip}`, REPORT_LIMIT);
  if (!rl.ok) return { error: 'Too many reports. Please try again later.' };

  const parsed = reportSchema.safeParse({
    slug: formData.get('slug'),
    reason: formData.get('reason'),
    details: formData.get('details'),
    reporterContact: formData.get('reporterContact'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Please check the form.' };
  }

  // Public report form: the slug IS the identifier and the business is
  // learned from the resolved row (the report is filed against that
  // business), so no tenant scope can exist before this lookup.
  const page = await unsafeUnscoped('directory:reportResolvePage', (db) =>
    db.bookingPage.findUnique({
      where: { slug: parsed.data.slug },
      select: { businessId: true, business: { select: { directoryOptIn: true } } },
    })
  );
  if (!page || !page.business.directoryOptIn) {
    return { error: 'Business not found.' };
  }

  try {
    await prisma.directoryReport.create({
      data: {
        businessId: page.businessId,
        reason: parsed.data.reason,
        details: parsed.data.details || null,
        reporterContact: parsed.data.reporterContact || null,
        status: 'OPEN',
      },
    });
  } catch {
    return { error: 'Report could not be saved - please try again in a minute.' };
  }

  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Admin (KIVO_ADMIN_EMAILS)                                            */
/* ------------------------------------------------------------------ */

/** Update a directory report's review status. */
export async function updateReportStatus(
  reportId: string,
  status: 'REVIEWED' | 'DISMISSED'
): Promise<DirectoryActionResult> {
  const { getSession } = await import('@/lib/auth');
  const session = await getSession();
  const email = session?.user?.email;
  if (!isDirectoryAdminEmail(email)) return { error: 'Not authorized.' };

  // Admin moderation: directory admins act across tenants by design. The
  // report's own businessId scopes the status update below.
  const report = await unsafeUnscoped('directory:adminResolveReport', (db) =>
    db.directoryReport.findUnique({
      where: { id: reportId },
      select: { id: true, businessId: true },
    })
  );
  if (!report) return { error: 'Report not found.' };

  await prisma.directoryReport.update({
    where: { id: reportId, businessId: report.businessId },
    data: { status },
  });
  const { revalidatePath } = await import('next/cache');
  revalidatePath('/directory-reports');
  return { ok: true };
}

/**
 * Admin triage for unmatched directory demand. Gated by KIVO_ADMIN_EMAILS.
 * FULFILLED = a provider picked it up; DISMISSED = spam/duplicate.
 */
export async function updateDirectoryRequestStatus(
  requestId: string,
  status: 'FULFILLED' | 'DISMISSED'
): Promise<DirectoryActionResult> {
  const { getSession } = await import('@/lib/auth');
  const session = await getSession();
  const email = session?.user?.email;
  if (!isDirectoryAdminEmail(email)) return { error: 'Not authorized.' };

  const req = await prisma.directoryRequest.findUnique({
    where: { id: requestId },
    select: { id: true },
  });
  if (!req) return { error: 'Request not found.' };

  await prisma.directoryRequest.update({ where: { id: requestId }, data: { status } });
  const { revalidatePath } = await import('next/cache');
  revalidatePath('/directory-requests');
  return { ok: true };
}
