import { NextResponse } from 'next/server';
import { z } from 'zod';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { getSession } from '@/lib/auth';
import { getActiveMembershipForUser } from '@/lib/membership';
import { rateLimitDurable } from '@/lib/rate-limit-durable';
import { runCopilot, type JobDraft, type CustomerDraft, type QuoteDraft, type InvoiceDraft, type CopilotHistoryItem } from '@/lib/copilot/engine';
import { tryAnthropicReply } from '@/lib/copilot/anthropic';
import { buildConfirmReply } from '@/lib/copilot/confirm-reply';
import { findCustomerNameCandidates, exactNameMatch } from '@/lib/copilot/match-customer';
import { formatMoney, centsToDollars, dollarsToCents } from '@/lib/money';
import { getTaxConfig, calcTax, gatedTaxConfig } from '@/lib/tax';
import { writeInvoiceTaxLines } from '@/lib/invoice-tax-lines';
import { auditUserAction } from '@/lib/audit';
import { parseDateInputInTimezone, todayInTimezone } from '@/lib/utils';
import { derivedQuoteTax } from '@/lib/tax-select';
import { resolveTaxProvince } from '@/lib/property-tax';
import { computeQuoteTotals } from '@/lib/quote-totals';
import { nextDocumentNumber } from '@/lib/numbering';
import { checkSameOrigin, originForbidden } from '@/lib/csrf';
import { getLocale } from '@/lib/i18n/server';
import { attachAutoChecklistsBestEffort } from '@/lib/checklist-auto-attach';
import { t } from '@/lib/i18n';

export const maxDuration = 30;

/**
 * GET /api/copilot?type=customers&q=… | ?type=services
 *
 * Lookup lists for the guided copilot flows (pick a customer, pick a
 * service). Tenant-scoped, auth-checked, rate-limited. Read-only.
 */
const lookupQuerySchema = z.object({
  type: z.enum(['customers', 'services']),
  q: z.string().trim().max(80).optional(),
});

export async function GET(req: Request) {
  const originCheck = checkSameOrigin(req);
  if (!originCheck.ok) return originForbidden(originCheck.reason);

  const session = await getSession();
  const membership = session ? await getActiveMembershipForUser(session.user.id) : null;
  const businessId = membership?.businessId;
  if (!session || !businessId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rl = await rateLimitDurable(`copilot-lookup:${session.user.id}`, { limit: 60, windowMs: 60_000 });
  if (!rl.ok) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }

  const url = new URL(req.url);
  const parsed = lookupQuerySchema.safeParse({
    type: url.searchParams.get('type'),
    q: url.searchParams.get('q') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid lookup request' }, { status: 400 });
  }

  if (parsed.data.type === 'services') {
    const services = await prisma.service.findMany({
      where: { businessId, active: true },
      select: { id: true, name: true, priceCents: true },
      orderBy: { name: 'asc' },
      take: 12,
    });
    // API contract stays in dollars (the copilot widget renders s.price as
    // $X) - map the cent column at the DB boundary.
    return NextResponse.json({
      services: services.map((s) => ({
        id: s.id,
        name: s.name,
        price: centsToDollars(s.priceCents),
      })),
    });
  }

  const q = parsed.data.q;
  const customers = await prisma.customer.findMany({
    where: {
      businessId,
      ...(q ? { name: { contains: q, mode: 'insensitive' } } : {}),
    },
    select: { id: true, name: true, phone: true, address: true },
    orderBy: { updatedAt: 'desc' },
    take: 8,
  });
  return NextResponse.json({ customers });
}

/** Strict YYYY-MM-DD: rejects rolled-over dates like 2026-02-30. */
const strictDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number);
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }, 'Invalid date');

/**
 * Prices are dollars with at most 2 decimal places. The quote median
 * suggestion comes from past quote TOTALS (tax-inclusive), so it routinely
 * carries cents (e.g. $169.50) — z.number().int() rejected every such
 * confirm with a 400 (2026-11-14 deep test: the Copilot quote preview
 * showed a valid draft, the button was enabled, and confirming always
 * failed). dollarsToCents rounds to the cent downstream, so 2dp is the
 * exact bound. Applies to job confirms too: the same wall would hit any
 * cents price typed in chat.
 */
const priceDollars = z
  .number()
  .min(0)
  .max(10000000)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-9, {
    message: 'Price must have at most 2 decimal places.',
  });

const confirmSchema = z.object({
  confirm: z.literal(true),
  previewType: z.literal('job').optional(), // default for older clients
  preview: z.object({
    title: z.string().min(1).max(120),
    date: strictDate,
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
    customerName: z.string().min(1).max(80),
    phone: z.string().regex(/^[2-9]\d{9}$/).nullable().optional(), // NANP 10-digit
    address: z.string().max(200).nullable().optional(),
    price: priceDollars.nullable().optional(),
  }),
  // Client-generated idempotency key (one per booking preview). Optional -
  // when absent the server derives a deterministic key from the draft.
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

/** Confirming a previewed NEW CUSTOMER - same explicit-confirm boundary as jobs. */
const customerConfirmSchema = z.object({
  confirm: z.literal(true),
  previewType: z.literal('customer'),
  preview: z.object({
    name: z.string().min(1).max(80),
    phone: z.string().regex(/^[2-9]\d{9}$/).nullable().optional(), // NANP 10-digit
    address: z.string().max(200).nullable().optional(),
  }),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

/**
 * Confirming a previewed QUOTE draft. There was no quote-confirm path at
 * all before 2026-11-08: the widget coerced previewKind 'quote' to 'job'
 * and rendered the job card, whose confirm is permanently disabled without
 * a date - so a drafted quote could never be created (2026-11-08 deep test).
 * A quote needs an EXISTING customer (never auto-created from a draft) and
 * a price (the preview card requires one before confirming).
 */
const quoteConfirmSchema = z.object({
  confirm: z.literal(true),
  previewType: z.literal('quote'),
  preview: z.object({
    title: z.string().min(1).max(120),
    customerName: z.string().min(1).max(80),
    price: priceDollars.nullable().optional(),
  }),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

/**
 * Confirming a previewed INVOICE draft (2026-12-23 Jobber-gap build).
 * Same explicit-confirm boundary as quotes; confirmation creates a DRAFT
 * invoice only - never sent, never charged. An invoice needs an EXISTING,
 * unambiguous customer (never auto-created, never guessed between
 * duplicates) and an amount from the user's own words.
 */
const invoiceConfirmSchema = z.object({
  confirm: z.literal(true),
  previewType: z.literal('invoice'),
  preview: z.object({
    title: z.string().min(1).max(120),
    customerName: z.string().min(1).max(80),
    price: priceDollars.nullable().optional(),
  }),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

const messageSchema = z.object({
  message: z.string().min(1).max(2000),
  // Recent conversation turns for pronoun follow-ups ("move it to tomorrow").
  // Minimal context: the last few messages only.
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(2000),
      })
    )
    .max(6)
    .optional(),
});

export async function POST(req: Request) {
  // CSRF: API routes get no framework origin protection (unlike server actions).
  const originCheck = checkSameOrigin(req);
  if (!originCheck.ok) return originForbidden(originCheck.reason);

  const fr = (await getLocale()) === 'fr';

  // getSession() throws DatabaseUnavailableError during a DB outage (by
  // design, so an outage never looks like a logout) - catch it here so the
  // widget gets a structured JSON error, not an unhandled 500 HTML page.
  let session: Awaited<ReturnType<typeof getSession>>;
  let membership: Awaited<ReturnType<typeof getActiveMembershipForUser>>;
  try {
    session = await getSession();
    membership = session ? await getActiveMembershipForUser(session.user.id) : null;
  } catch (err) {
    console.error('[copilot] session lookup failed', err);
    return NextResponse.json(
      { error: t(fr ? 'fr' : 'en', 'copilot.errors.somethingWrong') },
      { status: 500 }
    );
  }
  const businessId = membership?.businessId;
  if (!session || !businessId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Rate limit: 30 copilot calls/min per user
  const rl = await rateLimitDurable(`copilot:${session.user.id}`, { limit: 30, windowMs: 60_000 });
  if (!rl.ok) {
    return NextResponse.json(
      { error: t(fr ? 'fr' : 'en', 'copilot.errors.tooManyRequests') },
      { status: 429 }
    );
  }
  // B13.5: per-business daily usage cap (200/day) - bounds LLM spend and
  // abuse even when spread across many users of one business.
  const rlDay = await rateLimitDurable(`copilot-day:${businessId}`, { limit: 200, windowMs: 24 * 60 * 60_000 });
  if (!rlDay.ok) {
    return NextResponse.json(
      { error: t(fr ? 'fr' : 'en', 'copilot.errors.copilotLimit') },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  // --- Confirm a previously previewed job or customer -----------------------
  // Customer confirm carries previewType: 'customer'; try it first.
  const asCustomerConfirm = customerConfirmSchema.safeParse(body);
  if (asCustomerConfirm.success) {
    const rlConfirm = await rateLimitDurable(`copilot-confirm:${session.user.id}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!rlConfirm.ok) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.tooManyConfirms') },
        { status: 429 }
      );
    }
    return handleCustomerConfirm(
      businessId,
      asCustomerConfirm.data.preview,
      asCustomerConfirm.data.idempotencyKey,
      fr
    );
  }

  const asConfirm = confirmSchema.safeParse(body);
  if (asConfirm.success) {
    // Job creation is higher-stakes than chat: tighter per-user budget.
    const rlConfirm = await rateLimitDurable(`copilot-confirm:${session.user.id}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!rlConfirm.ok) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.tooManyConfirms') },
        { status: 429 }
      );
    }
    return handleConfirm(
      businessId,
      asConfirm.data.preview,
      asConfirm.data.idempotencyKey,
      fr
    );
  }

  // Quote confirm carries previewType: 'quote'. The three confirm schemas
  // are disjoint by their previewType literal, so a quote payload can never
  // be mistaken for a job confirm (the job schema requires literal 'job').
  const asQuoteConfirm = quoteConfirmSchema.safeParse(body);
  if (asQuoteConfirm.success) {
    const rlConfirm = await rateLimitDurable(`copilot-confirm:${session.user.id}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!rlConfirm.ok) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.tooManyConfirms') },
        { status: 429 }
      );
    }
    return handleQuoteConfirm(
      businessId,
      asQuoteConfirm.data.preview,
      asQuoteConfirm.data.idempotencyKey,
      fr
    );
  }

  // Invoice confirm carries previewType: 'invoice' - disjoint from the
  // other confirm schemas by that literal, same as quote.
  const asInvoiceConfirm = invoiceConfirmSchema.safeParse(body);
  if (asInvoiceConfirm.success) {
    const rlConfirm = await rateLimitDurable(`copilot-confirm:${session.user.id}`, {
      limit: 10,
      windowMs: 60_000,
    });
    if (!rlConfirm.ok) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.tooManyConfirms') },
        { status: 429 }
      );
    }
    return handleInvoiceConfirm(
      businessId,
      session.user.id,
      asInvoiceConfirm.data.preview,
      asInvoiceConfirm.data.idempotencyKey,
      fr
    );
  }

  // --- Normal chat message --------------------------------------------------
  const asMessage = messageSchema.safeParse(body);
  if (!asMessage.success) {
    // Name the actual failure: a confirm payload that failed validation and
    // an over-long message used to get the "empty message" error too, which
    // sent users debugging the wrong thing (2026-10-21 QA).
    const b = body as { confirm?: unknown; message?: unknown } | null;
    if (b && b.confirm === true) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.confirmInvalid') },
        { status: 400 }
      );
    }
    if (b && typeof b.message === 'string' && b.message.length > 2000) {
      return NextResponse.json(
        { error: t(fr ? 'fr' : 'en', 'copilot.errors.messageTooLong') },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: t(fr ? 'fr' : 'en', 'copilot.errors.emptyMessage') }, { status: 400 });
  }

  // A DB/engine failure must surface as a structured JSON error, not an
  // unhandled 500 HTML page the widget cannot parse (2026-10-21 QA).
  let result: Awaited<ReturnType<typeof runCopilot>>;
  try {
    result = await runCopilot(
      businessId,
      session.user.id,
      asMessage.data.message,
      (asMessage.data.history ?? []) as CopilotHistoryItem[],
      { locale: fr ? 'fr' : 'en' }
    );
  } catch (err) {
    console.error('[copilot] runCopilot failed', err);
    return NextResponse.json(
      { error: t(fr ? 'fr' : 'en', 'copilot.errors.somethingWrong') },
      { status: 500 }
    );
  }

  // B13.6: tool-call logging - every copilot invocation is audited (intent,
  // never the raw message which may hold PII).
  try {
    const { writeAuditEvent } = await import('@/lib/audit');
    await writeAuditEvent(prisma, {
      businessId,
      actorType: 'USER',
      actorId: session.user.id,
      action: 'COPILOT_ACTION',
      entityType: 'copilot',
      entityId: result.intent,
    });
  } catch {
    // Audit failure must not break the reply.
  }

  // Optional LLM polish: grounded on the engine's real data. Falls back silently.
  let reply = result.reply;
  if (process.env.ANTHROPIC_API_KEY) {
    const llm = await tryAnthropicReply(asMessage.data.message, {
      intent: result.intent,
      dataSummary: summarizeResult(result),
      preview: result.preview,
      uiLocale: fr ? 'fr' : 'en',
    });
    if (llm) reply = llm;
  }

  return NextResponse.json({
    reply,
    intent: result.intent,
    // draft_quote / draft_invoice carry a preview too: the widget only
    // renders the preview card when needsConfirm is true, and omitting
    // draft_quote here silently dropped every quote draft (2026-11-08
    // deep test: the reply suggested a price but no card ever rendered).
    needsConfirm:
      (result.intent === 'create_job' ||
        result.intent === 'create_customer' ||
        result.intent === 'draft_quote' ||
        result.intent === 'draft_invoice') &&
      !!result.preview,
    previewKind: result.previewKind ?? (result.intent === 'create_job' ? 'job' : null),
    preview: result.preview ?? null,
  });
}

function summarizeResult(result: { intent: string; reply: string; data?: Record<string, unknown>; preview?: JobDraft | CustomerDraft | QuoteDraft | InvoiceDraft }): string {
  // The engine reply already contains only real data; pass it through as grounding.
  return result.reply;
}

// ---------------------------------------------------------------------------
// Confirm idempotency.
//
// Double-taps, retries and network replays must never create two jobs for one
// confirmed booking. Confirm-once is enforced in two layers:
//
//  1. In-memory key store (this process): the idempotency key maps to the
//     in-flight promise while creation runs, and to the settled result for
//     CONFIRM_RESULT_TTL_MS afterwards. Concurrent replays await the first
//     confirm and get the ORIGINAL job back.
//  2. Database fallback (survives restarts): before creating, look for a
//     copilot-created job with identical business/customer/title/date/time/
//     price created within the last DUPLICATE_WINDOW_MS. A replay that lands
//     after a restart still resolves to the original job.
//
// The key is client-generated (one per booking preview) when supplied,
// otherwise a deterministic sha256 of business + normalized draft details.
// ---------------------------------------------------------------------------

const CONFIRM_RESULT_TTL_MS = 30 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

type ConfirmOutcome =
  | { ok: true; jobId: string; reply: string; duplicate: boolean }
  | { ok: false; status: number; error: string };

type ConfirmEntry = {
  /** Set while creation is running; concurrent replays await this. */
  promise: Promise<ConfirmOutcome> | null;
  /** Settled outcome; replays within the TTL get the original job back. */
  outcome: ConfirmOutcome | null;
  expiresAt: number;
};

const confirmStore = new Map<string, ConfirmEntry>();

function deterministicKey(
  businessId: string,
  draft: z.infer<typeof confirmSchema>['preview']
): string {
  const canonical = [
    businessId,
    draft.title.trim().toLowerCase(),
    draft.date,
    draft.time ?? '',
    draft.customerName.trim().toLowerCase(),
    draft.phone ?? '',
    (draft.address ?? '').trim().toLowerCase(),
    String(draft.price ?? ''),
  ].join('|');
  return `det:${crypto.createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Client-supplied idempotency keys are scoped by business and confirm
 * type (2026-12-24 architect): the bare `cli:${clientKey}` let a
 * second business (or a different confirm type) replaying the same
 * key within the TTL receive the first confirm's reply, invoice
 * number and total included, while creating nothing of its own.
 */
function clientConfirmKey(
  businessId: string,
  type: 'job' | 'customer' | 'quote' | 'invoice',
  clientKey: string
): string {
  return `cli:${businessId}:${type}:${clientKey.trim()}`;
}

function getConfirmEntry(key: string): ConfirmEntry | null {
  const entry = confirmStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    confirmStore.delete(key);
    return null;
  }
  return entry;
}

function confirmResponse(outcome: ConfirmOutcome, key: string, intent: 'create_job' | 'create_quote' | 'create_invoice' = 'create_job') {
  if (!outcome.ok) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json({
    reply: outcome.reply,
    intent,
    created: true,
    jobId: outcome.jobId,
    duplicate: outcome.duplicate,
    idempotencyKey: key,
  });
}

async function handleConfirm(
  businessId: string,
  draft: z.infer<typeof confirmSchema>['preview'],
  clientKey: string | undefined,
  fr: boolean
) {
  const key = clientKey?.trim()
    ? clientConfirmKey(businessId, 'job', clientKey)
    : deterministicKey(businessId, draft);

  // Replay of an in-flight or recently completed confirm → original job.
  const existing = getConfirmEntry(key);
  if (existing?.promise) {
    return confirmResponse(await existing.promise, key);
  }
  if (existing?.outcome?.ok) {
    return confirmResponse({ ...existing.outcome, duplicate: true }, key);
  }
  if (existing?.outcome && !existing.outcome.ok) {
    // A previous attempt failed - allow a fresh try.
    confirmStore.delete(key);
  }

  // Register the in-flight promise SYNCHRONOUSLY (before any await) so that
  // concurrent confirms carrying the same key collapse onto this single run.
  let resolveOutcome!: (o: ConfirmOutcome) => void;
  const promise = new Promise<ConfirmOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  confirmStore.set(key, {
    promise,
    outcome: null,
    expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS,
  });

  const outcome = await runConfirm(businessId, draft, fr);
  if (outcome.ok) {
    confirmStore.set(key, {
      promise: null,
      outcome,
      expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS,
    });
  } else {
    // Nothing was created - drop the key so the user can retry for real.
    confirmStore.delete(key);
  }
  resolveOutcome(outcome);
  return confirmResponse(outcome, key);
}

/** Confirm a previewed new customer - same idempotency guarantees as jobs. */
async function handleCustomerConfirm(
  businessId: string,
  draft: z.infer<typeof customerConfirmSchema>['preview'],
  clientKey: string | undefined,
  fr: boolean
) {
  const canonical = [
    'cust',
    businessId,
    draft.name.trim().toLowerCase(),
    draft.phone ?? '',
  ].join('|');
  const key = clientKey?.trim()
    ? clientConfirmKey(businessId, 'customer', clientKey)
    : `det:${crypto.createHash('sha256').update(canonical).digest('hex')}`;

  const existing = getConfirmEntry(key);
  if (existing?.promise) {
    return confirmResponse(await existing.promise, key);
  }
  if (existing?.outcome?.ok) {
    return confirmResponse({ ...existing.outcome, duplicate: true }, key);
  }
  if (existing?.outcome && !existing.outcome.ok) {
    confirmStore.delete(key);
  }

  let resolveOutcome!: (o: ConfirmOutcome) => void;
  const promise = new Promise<ConfirmOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  confirmStore.set(key, {
    promise,
    outcome: null,
    expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS,
  });

  const outcome = await runCustomerConfirm(businessId, draft, fr);
  if (outcome.ok) {
    confirmStore.set(key, { promise: null, outcome, expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS });
  } else {
    confirmStore.delete(key);
  }
  resolveOutcome(outcome);
  return confirmResponse(outcome, key);
}

async function runCustomerConfirm(
  businessId: string,
  draft: z.infer<typeof customerConfirmSchema>['preview'],
  fr: boolean
): Promise<ConfirmOutcome> {
  const name = draft.name.trim();

  // Re-check duplicates at confirm time (tenant-scoped): an exact name or
  // phone match resolves to the existing customer - never a duplicate.
  if (draft.phone) {
    const byPhone = await prisma.customer.findFirst({
      where: { businessId, phone: { contains: draft.phone } },
      select: { id: true, name: true },
    });
    if (byPhone) {
      return {
        ok: true,
        jobId: byPhone.id,
        reply: t(fr ? 'fr' : 'en', 'copilot.replies.customerDuplicate').replace('{name}', byPhone.name),
        duplicate: true,
      };
    }
  }
  const candidates = await prisma.customer.findMany({
    where: { businessId, name: { contains: name } },
    select: { id: true, name: true },
    take: 5,
  });
  const exact = candidates.find((c) => c.name.trim().toLowerCase() === name.toLowerCase());
  if (exact) {
    return {
      ok: true,
      jobId: exact.id,
      reply: t(fr ? 'fr' : 'en', 'copilot.replies.customerDuplicate').replace('{name}', exact.name),
      duplicate: true,
    };
  }

  const customer = await prisma.customer.create({
    data: {
      businessId,
      name,
      phone: draft.phone ?? undefined,
      address: draft.address ?? undefined,
      notes: 'Created via EveryJob Copilot',
    },
    select: { id: true, name: true },
  });

  return {
    ok: true,
    jobId: customer.id,
    reply: t(fr ? 'fr' : 'en', 'copilot.replies.customerAdded')
      .replace('{name}', customer.name)
      .replace('{phone}', draft.phone ? ` - ${draft.phone}` : ''),
    duplicate: false,
  };
}

/** Confirm a previewed quote draft - same idempotency guarantees as jobs. */
async function handleQuoteConfirm(
  businessId: string,
  draft: z.infer<typeof quoteConfirmSchema>['preview'],
  clientKey: string | undefined,
  fr: boolean
) {
  const canonical = [
    'quote',
    businessId,
    draft.title.trim().toLowerCase(),
    draft.customerName.trim().toLowerCase(),
    String(draft.price ?? ''),
  ].join('|');
  const key = clientKey?.trim()
    ? clientConfirmKey(businessId, 'quote', clientKey)
    : `det:${crypto.createHash('sha256').update(canonical).digest('hex')}`;

  const existing = getConfirmEntry(key);
  if (existing?.promise) {
    return confirmResponse(await existing.promise, key, 'create_quote');
  }
  if (existing?.outcome?.ok) {
    return confirmResponse({ ...existing.outcome, duplicate: true }, key, 'create_quote');
  }
  if (existing?.outcome && !existing.outcome.ok) {
    confirmStore.delete(key);
  }

  let resolveOutcome!: (o: ConfirmOutcome) => void;
  const promise = new Promise<ConfirmOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  confirmStore.set(key, {
    promise,
    outcome: null,
    expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS,
  });

  const outcome = await runQuoteConfirm(businessId, draft, fr);
  if (outcome.ok) {
    confirmStore.set(key, { promise: null, outcome, expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS });
  } else {
    confirmStore.delete(key);
  }
  resolveOutcome(outcome);
  return confirmResponse(outcome, key, 'create_quote');
}

async function runQuoteConfirm(
  businessId: string,
  draft: z.infer<typeof quoteConfirmSchema>['preview'],
  fr: boolean
): Promise<ConfirmOutcome> {
  const title = draft.title.trim();
  const price = draft.price ?? null;
  if (price === null) {
    return { ok: false, status: 400, error: t(fr ? 'fr' : 'en', 'copilot.errors.quoteNeedsPrice') };
  }

  // A quote needs an EXISTING customer - never auto-create one from a draft
  // (a quote is a priced offer; inventing its recipient would be worse
  // than refusing). Exact name match only, same as job confirms.
  const candidates = await findCustomerNameCandidates(prisma, businessId, draft.customerName);
  const customer = exactNameMatch(candidates, draft.customerName);
  if (!customer) {
    return {
      ok: false,
      status: 400,
      error: t(fr ? 'fr' : 'en', 'copilot.replies.quoteCustomerMissing').replace(
        '{customer}',
        draft.customerName.trim()
      ),
    };
  }

  // Server-side money math - same tax engine as the quote form: one line
  // item at the draft price. Tax follows the place of supply (slice 2):
  // the customer's primary service property, else the customer's province,
  // else the business region — a Quebec customer must get GST + QST, not
  // the business's Ontario HST.
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { regionCode: true, taxRegion: true, gstHstRegistered: true },
  });
  const placeOfSupply = await prisma.customer.findFirst({
    where: { id: customer.id, businessId },
    select: {
      province: true,
      properties: {
        where: { isPrimary: true },
        select: { province: true },
        take: 1,
      },
    },
  });
  const taxProvince = resolveTaxProvince({
    propertyProvince: placeOfSupply?.properties[0]?.province ?? null,
    customerProvince: placeOfSupply?.province ?? null,
    businessTaxRegion: business?.taxRegion,
  });
  const taxConfig = getTaxConfig(business?.regionCode, taxProvince);
  // M2 gate (2026-12-12 architect defect 1): an unregistered business
  // quotes no tax, and the selection is persisted like createQuote so
  // the detail lines split the tax actually charged (QC GST+QST, not a
  // backed-out business-region HST).
  const { taxes: quoteTaxes, selection: taxSelection } = derivedQuoteTax(
    business?.gstHstRegistered ?? false,
    taxConfig
  );
  const totals = computeQuoteTotals(
    [{ qty: 1, unitPrice: price }],
    { type: null, value: null },
    quoteTaxes
  );

  // Idempotency DB fallback: an identical copilot quote created moments ago
  // resolves to the original - never a duplicate.
  const recent = await prisma.quote.findFirst({
    where: {
      businessId,
      customerId: customer.id,
      title,
      totalCents: dollarsToCents(totals.total) ?? BigInt(0),
      status: 'DRAFT',
      createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, number: true },
  });
  if (recent) {
    return {
      ok: true,
      jobId: recent.id,
      reply: t(fr ? 'fr' : 'en', 'copilot.replies.quoteDuplicate')
        .replace('{number}', String(recent.number))
        .replace('{title}', title)
        .replace('{customer}', customer.name)
        .replace('{total}', formatMoney(totals.total, 'CAD')),
      duplicate: true,
    };
  }

  const quote = await prisma.$transaction(async (tx) => {
    const number = await nextDocumentNumber(tx, businessId, 'QUOTE');
    const q = await tx.quote.create({
      data: {
        number,
        title,
        totalCents: dollarsToCents(totals.total) ?? BigInt(0),
        discountType: null,
        discountValue: null,
        discountValueCents: null,
        depositAmountCents: null,
        expiresAt: null,
        status: 'DRAFT',
        customerId: customer.id,
        businessId,
        taxType: taxSelection?.taxType ?? null,
        taxRate: taxSelection?.taxRate ?? null,
      },
    });
    await tx.quoteLineItem.createMany({
      data: [
        {
          quoteId: q.id,
          description: title,
          qty: 1,
          unitPriceCents: dollarsToCents(price) ?? BigInt(0),
          unitCostCents: null,
          position: 0,
        },
      ],
    });
    return q;
  });

  return {
    ok: true,
    jobId: quote.id,
    reply: t(fr ? 'fr' : 'en', 'copilot.replies.quoteCreated')
      .replace('{number}', String(quote.number))
      .replace('{title}', title)
      .replace('{customer}', customer.name)
      .replace('{total}', formatMoney(totals.total, 'CAD')),
    duplicate: false,
  };
}

/** Confirm a previewed invoice draft - same idempotency guarantees as jobs. */
async function handleInvoiceConfirm(
  businessId: string,
  userId: string,
  draft: z.infer<typeof invoiceConfirmSchema>['preview'],
  clientKey: string | undefined,
  fr: boolean
) {
  const canonical = [
    'invoice',
    businessId,
    draft.title.trim().toLowerCase(),
    draft.customerName.trim().toLowerCase(),
    String(draft.price ?? ''),
  ].join('|');
  const key = clientKey?.trim()
    ? clientConfirmKey(businessId, 'invoice', clientKey)
    : `det:${crypto.createHash('sha256').update(canonical).digest('hex')}`;

  const existing = getConfirmEntry(key);
  if (existing?.promise) {
    return confirmResponse(await existing.promise, key, 'create_invoice');
  }
  if (existing?.outcome?.ok) {
    return confirmResponse({ ...existing.outcome, duplicate: true }, key, 'create_invoice');
  }
  if (existing?.outcome && !existing.outcome.ok) {
    confirmStore.delete(key);
  }

  let resolveOutcome!: (o: ConfirmOutcome) => void;
  const promise = new Promise<ConfirmOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  confirmStore.set(key, {
    promise,
    outcome: null,
    expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS,
  });

  const outcome = await runInvoiceConfirm(businessId, userId, draft, fr);
  if (outcome.ok) {
    confirmStore.set(key, { promise: null, outcome, expiresAt: Date.now() + CONFIRM_RESULT_TTL_MS });
  } else {
    confirmStore.delete(key);
  }
  resolveOutcome(outcome);
  return confirmResponse(outcome, key, 'create_invoice');
}

async function runInvoiceConfirm(
  businessId: string,
  userId: string,
  draft: z.infer<typeof invoiceConfirmSchema>['preview'],
  fr: boolean
): Promise<ConfirmOutcome> {
  const title = draft.title.trim();
  const price = draft.price ?? null;
  if (price === null) {
    return { ok: false, status: 400, error: t(fr ? 'fr' : 'en', 'copilot.errors.invoiceNeedsPrice') };
  }

  // An invoice needs an EXISTING, unambiguous customer - never
  // auto-created from a draft, and never guessed between duplicate
  // names (duplicates are allowed in EveryJob). Exact name match only,
  // same discipline as quote confirms, plus the duplicate check.
  const candidates = await findCustomerNameCandidates(prisma, businessId, draft.customerName);
  const exactMatches = candidates.filter(
    (c) => c.name.trim().toLowerCase() === draft.customerName.trim().toLowerCase()
  );
  if (exactMatches.length > 1) {
    return {
      ok: false,
      status: 400,
      error: t(fr ? 'fr' : 'en', 'copilot.replies.invoiceCustomerAmbiguous').replace(
        '{customer}',
        draft.customerName.trim()
      ),
    };
  }
  const customer = exactMatches[0] ?? null;
  if (!customer) {
    return {
      ok: false,
      status: 400,
      error: t(fr ? 'fr' : 'en', 'copilot.replies.invoiceCustomerMissing').replace(
        '{customer}',
        draft.customerName.trim()
      ),
    };
  }

  // Server-side money math - the same shared tax engine as the invoice
  // form and scheduled draft invoices: place of supply (customer's
  // primary property, else customer province, else business region),
  // gated on GST/HST registration (M2: unregistered charges no tax),
  // one line item at the draft amount. QST 9.975% applies to the price
  // excluding GST - calcTax computes every line on the pre-tax subtotal.
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { regionCode: true, taxRegion: true, gstHstRegistered: true, timezone: true },
  });
  const placeOfSupply = await prisma.customer.findFirst({
    where: { id: customer.id, businessId },
    select: {
      province: true,
      properties: {
        where: { isPrimary: true },
        select: { province: true },
        take: 1,
      },
    },
  });
  const taxProvince = resolveTaxProvince({
    propertyProvince: placeOfSupply?.properties[0]?.province ?? null,
    customerProvince: placeOfSupply?.province ?? null,
    businessTaxRegion: business?.taxRegion,
  });
  const taxConfig = getTaxConfig(business?.regionCode, taxProvince);
  const gated = gatedTaxConfig(business?.gstHstRegistered ?? false, taxConfig);
  const totals = computeQuoteTotals(
    [{ qty: 1, unitPrice: price }],
    { type: null, value: null },
    gated.taxes
  );
  const { breakdown: taxBreakdown } = calcTax(price, { taxes: gated.taxes });

  // Idempotency DB fallback: an identical copilot draft invoice created
  // moments ago resolves to the original - never a duplicate.
  const recent = await prisma.invoice.findFirst({
    where: {
      businessId,
      customerId: customer.id,
      totalCents: dollarsToCents(totals.total) ?? BigInt(0),
      status: 'DRAFT',
      notes: 'Created via EveryJob Copilot',
      lineItems: { some: { description: title } },
      createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, number: true },
  });
  if (recent) {
    return {
      ok: true,
      jobId: recent.id,
      reply: t(fr ? 'fr' : 'en', 'copilot.replies.invoiceDuplicate')
        .replace('{number}', String(recent.number))
        .replace('{title}', title)
        .replace('{customer}', customer.name)
        .replace('{total}', formatMoney(totals.total, 'CAD')),
      duplicate: true,
    };
  }

  // Date-only value in the business timezone (invoice convention);
  // computed before the transaction (connection_limit=1 deadlock rule).
  const tz = business?.timezone || 'America/Toronto';
  const dateValue = parseDateInputInTimezone(todayInTimezone(tz), tz);

  const invoice = await prisma.$transaction(async (tx) => {
    const number = await nextDocumentNumber(tx, businessId, 'INVOICE');
    const inv = await tx.invoice.create({
      data: {
        number,
        date: dateValue,
        dueAt: null, // DRAFT: no due date until sent (M10)
        subtotalCents: dollarsToCents(price) ?? BigInt(0),
        taxRate: gated.taxRate,
        taxType: gated.taxType,
        taxAmountCents: dollarsToCents(totals.taxAmount) ?? BigInt(0),
        totalCents: dollarsToCents(totals.total) ?? BigInt(0),
        status: 'DRAFT',
        notes: 'Created via EveryJob Copilot',
        customerId: customer.id,
        businessId,
        createdBy: userId,
      },
    });
    // M3 tax snapshot, same transaction, same calcTax breakdown.
    await writeInvoiceTaxLines(tx, inv.id, taxBreakdown, price);
    await tx.invoiceLineItem.createMany({
      data: [
        {
          invoiceId: inv.id,
          description: title,
          qty: 1,
          unitPriceCents: dollarsToCents(price) ?? BigInt(0),
          unitCostCents: null,
          position: 0,
        },
      ],
    });
    // Money mutation audit inside the tx, like createInvoice.
    await auditUserAction(
      tx,
      { businessId, user: { id: userId } },
      'MONEY_CREATE',
      'Invoice',
      inv.id,
      undefined,
      { number: inv.number, totalCents: inv.totalCents.toString(), status: 'DRAFT' }
    );
    return inv;
  });

  return {
    ok: true,
    jobId: invoice.id,
    reply: t(fr ? 'fr' : 'en', 'copilot.replies.invoiceCreated')
      .replace('{number}', String(invoice.number))
      .replace('{title}', title)
      .replace('{customer}', customer.name)
      .replace('{total}', formatMoney(totals.total, 'CAD')),
    duplicate: false,
  };
}

/** The actual confirm work: validate, find/create customer, create the job. */
async function runConfirm(
  businessId: string,
  draft: z.infer<typeof confirmSchema>['preview'],
  fr: boolean
): Promise<ConfirmOutcome> {
  // Re-validate the date is a real calendar date
  const [y, m, d] = draft.date.split('-').map(Number);
  const date = new Date(y, m - 1, d, 9, 0, 0, 0);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, status: 400, error: t(fr ? 'fr' : 'en', 'copilot.errors.dateNotUnderstood') };
  }

  const currency = 'CAD';

  // Find or create the customer (tenant-scoped)
  let customer = null as null | { id: string; name: string };
  if (draft.phone) {
    customer = await prisma.customer.findFirst({
      where: { businessId, phone: { contains: draft.phone } },
      select: { id: true, name: true },
    });
  }
  if (!customer) {
    // Case-insensitive EXACT name match only: fetch candidates
    // case-insensitively, then compare in JS. Never attach a job to a
    // partial-name customer. (2026-10-10 QA: a case-only name difference
    // returned zero candidates and the confirm created a duplicate.)
    const candidates = await findCustomerNameCandidates(prisma, businessId, draft.customerName);
    customer = exactNameMatch(candidates, draft.customerName);
  }
  if (!customer) {
    customer = await prisma.customer.create({
      data: {
        businessId,
        name: draft.customerName,
        phone: draft.phone ?? undefined,
        address: draft.address ?? undefined,
        notes: 'Created via EveryJob Copilot',
      },
      select: { id: true, name: true },
    });
  }

  // Defensive: creation must have succeeded by now.
  const bookedCustomer: { id: string; name: string } | null = customer;
  if (!bookedCustomer) {
    return { ok: false, status: 500, error: t(fr ? 'fr' : 'en', 'copilot.errors.customerSaveFailed') };
  }

  // Idempotency DB fallback: an identical copilot booking created moments ago
  // (e.g. the first confirm succeeded but the response was lost, or the
  // server restarted) resolves to the original job - never a duplicate.
  const recent = await prisma.job.findFirst({
    where: {
      businessId,
      customerId: bookedCustomer.id,
      title: draft.title,
      date,
      // A missing time is stored as NULL (never the display string "TBD").
      time: draft.time ?? null,
      priceCents: dollarsToCents(draft.price) ?? BigInt(0),
      notes: 'Created via EveryJob Copilot',
      createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (recent) {
    // Idempotent replay: auto-attach is deduped by source template, so
    // re-running it heals a first attempt that saved the job but failed
    // the attach, and is a no-op otherwise.
    await attachAutoChecklistsBestEffort(prisma, businessId, recent.id, 'copilotConfirmReplay');
    return {
      ok: true,
      jobId: recent.id,
      reply: buildConfirmReply(draft, bookedCustomer.name, true, currency, fr),
      duplicate: true,
    };
  }

  const job = await prisma.job.create({
    data: {
      businessId,
      customerId: bookedCustomer.id,
      title: draft.title,
      date,
      // Store NULL when no time was parsed - "TBD" is display text, not data.
      time: draft.time ?? null,
      address: draft.address ?? undefined,
      priceCents: dollarsToCents(draft.price) ?? BigInt(0),
      status: 'SCHEDULED',
      notes: 'Created via EveryJob Copilot',
    },
  });

  await attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'copilotConfirm');

  return {
    ok: true,
    jobId: job.id,
    reply: buildConfirmReply(draft, bookedCustomer.name, false, currency, fr),
    duplicate: false,
  };
}

