/**
 * EveryJob copilot - rule-based engine (offline fallback).
 *
 * Deterministic, no-network intent detection + multilingual entity extraction
 * (see ./parse.ts - DB-free and unit-testable) + real business-data fetchers
 * (always scoped by businessId).
 *
 * NEVER invents numbers: every figure comes from a Prisma query.
 * NEVER sends messages: reminders are returned as draft text only.
 * NEVER creates jobs: create_job intent always returns a preview for
 * explicit user confirmation (handled in the API route).
 *
 * Replies are bilingual (English / Canadian French), chosen from the
 * business's UI locale. English replies are written in plain professional
 * Canadian English.
 */

import { prisma } from '@/lib/prisma';
import { LIST_MAX_SIZE } from '@/lib/list-page';
import { formatDateShort, toISODateLocal, dayRange } from '@/lib/utils';
import { formatMoney, centsToDollars } from '@/lib/money';
import { getCertificationRoadmap, type TradeKey } from '@/lib/certifications';
import { t } from '@/lib/i18n';
import {
  detectIntent,
  detectMessageLang,
  detectProvince,
  detectTrade,
  extractAddress,
  extractArithmetic,
  computeArithmetic,
  extractCustomerName,
  extractDate,
  extractInvalidDate,
  extractMoney,
  extractPhone,
  extractServiceKeywordTokens,
  extractServiceTitle,
  extractTime,
  hasAny,
  norm,
  resolveFollowUpName,
  resolveSuggestionRepair,
  type CopilotHistoryItem,
  type CopilotIntent,
  type CopilotResult,
  type CustomerDraft,
  type QuoteDraft,
  type InvoiceDraft,
  type JobDraft,
} from './parse';
import {
  findCustomerNameCandidates,
  findExactSubstringCustomerMatches,
  exactNameMatch,
  bestSimilarCandidate,
} from './match-customer';

// Re-export the pure parsing API (and shared types) for route handlers,
// widgets and tests.
export {
  detectIntent,
  detectMessageLang,
  detectProvince,
  detectTrade,
  extractAddress,
  extractArithmetic,
  computeArithmetic,
  extractCustomerName,
  extractDate,
  extractInvalidDate,
  extractMoney,
  extractPhone,
  extractServiceKeywordTokens,
  extractServiceTitle,
  extractTime,
  resolveFollowUpName,
  resolveSuggestionRepair,
  type CopilotHistoryItem,
  type CopilotIntent,
  type CopilotResult,
  type CustomerDraft,
  type QuoteDraft,
  type InvoiceDraft,
  type JobDraft,
};

export type CopilotLang = 'en' | 'fr';

export interface RunCopilotOptions {
  /** UI locale of the business ('en' | 'fr'); defaults to 'en'. */
  locale?: string;
  /**
   * Customer name confirmed via a "Did you mean ...?" repair ("Yes" /
   * "Yes, <name>"): overrides whatever the (re-run) prompt parses, so
   * the draft binds the confirmed customer. Internal only.
   */
  customerNameOverride?: string;
  /** Internal: skip the suggestion-repair check on the re-run. */
  skipSuggestionRepair?: boolean;
}

/**
 * Words used to find similar past quotes for a draft_quote price suggestion.
 * Includes -ing stems so a canonical service title still matches real past
 * work: "Cleaning Service" -> "clean" finds a past quote titled (or with a
 * line item) "Deep clean kitchen". 2026-11-07 deep test: without the stems
 * and the line-item match, the suggestion never fired for natural phrasing.
 */
export function quoteSuggestionWords(serviceTitle: string): string[] {
  const words = serviceTitle
    .toLowerCase()
    .split(/[^a-zàâäéèêëîïôöùûüç0-9]+/i)
    .filter((w) => w.length > 3);
  return [...new Set(words.flatMap((w) => [w, w.replace(/ing$/, '')]))].filter(
    (w) => w.length > 3
  );
}

function langOf(locale?: string): CopilotLang {
  return locale === 'fr' ? 'fr' : 'en';
}

/** Pick the reply-language string. */
function pick(lang: CopilotLang, en: string, fr: string): string {
  return lang === 'fr' ? fr : en;
}

// ---------------------------------------------------------------------------
// Data fetchers (always businessId-scoped)
// ---------------------------------------------------------------------------
// Minimal row shapes are declared explicitly so this module typechecks even
// if the generated Prisma client types are stale; real query results
// structurally satisfy these interfaces.

export interface JobWithCustomer {
  title: string;
  time: string | null;
  status: string;
  customer: { name: string } | null;
}

export interface UnpaidInvoiceRow {
  id: string;
  number: string;
  total: number;
  status: string;
  date: Date;
  customer: { name: string; phone: string | null };
  payments: Array<{ amount: number }>;
}

/** Remaining balance after completed payments (never negative). */
export function invoiceBalance(inv: { total: number; payments: Array<{ amount: number }> }): number {
  const paid = inv.payments.reduce((s, p) => s + p.amount, 0);
  return Math.max(0, Math.round((inv.total - paid) * 100) / 100);
}

export interface CustomerSearchRow {
  id: string;
  name: string;
  phone: string | null;
  _count: { jobs: number };
}

async function jobsOn(businessId: string, dateStr: string): Promise<JobWithCustomer[]> {
  const { gte, lte } = dayRange(dateStr);
  return prisma.job.findMany({
    where: { businessId, date: { gte, lte } },
    include: { customer: { select: { name: true } } },
    orderBy: { time: 'asc' },
    take: LIST_MAX_SIZE,
  });
}

async function revenueBetween(businessId: string, start: Date, end: Date): Promise<number> {
  const agg = await prisma.payment.aggregate({
    where: {
      status: 'COMPLETED',
      createdAt: { gte: start, lte: end },
      businessId,
    },
    _sum: { amountCents: true },
  });
  return centsToDollars(agg._sum?.amountCents);
}

/** All-time completed payment total for "total revenue" questions. */
async function totalRevenue(businessId: string): Promise<number> {
  const agg = await prisma.payment.aggregate({
    where: { status: 'COMPLETED', businessId },
    _sum: { amountCents: true },
  });
  return centsToDollars(agg._sum?.amountCents);
}

/**
 * Booked revenue: the scheduled value of jobs in a period, excluding
 * cancelled jobs. Mirrors the dashboard's "booked" definition (price sum,
 * cancelled never counts). Distinct from collections (cash received).
 */
async function bookedRevenueBetween(businessId: string, start: Date, end: Date): Promise<number> {
  const agg = await prisma.job.aggregate({
    where: {
      businessId,
      date: { gte: start, lte: end },
      status: { not: 'CANCELLED' },
    },
    _sum: { priceCents: true },
  });
  return centsToDollars(agg._sum?.priceCents);
}

/** Calendar-month range (local time) containing `now`. */
function monthRange(now: Date): { gte: Date; lte: Date } {
  const gte = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const lte = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
  return { gte, lte };
}

async function unpaidInvoices(businessId: string, limit = 20): Promise<UnpaidInvoiceRow[]> {
  const rows = await prisma.invoice.findMany({
    where: { businessId, status: { in: ['UNPAID', 'PARTIALLY PAID'] } },
    include: {
      customer: { select: { name: true, phone: true } },
      payments: { where: { status: 'COMPLETED' }, select: { amountCents: true } },
    },
    orderBy: { date: 'desc' },
    take: limit,
  });
  // UnpaidInvoiceRow stays in dollars (invoiceBalance and reply formatters
  // are pure dollar math) - map the cent columns at the DB boundary.
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    total: centsToDollars(r.totalCents),
    status: r.status,
    date: r.date,
    customer: r.customer,
    payments: r.payments.map((p) => ({ amount: centsToDollars(p.amountCents) })),
  }));
}

async function findCustomers(businessId: string, query: string, limit = 5): Promise<CustomerSearchRow[]> {
  const digits = query.replace(/\D/g, '');
  return prisma.customer.findMany({
    where: {
      businessId,
      OR: [
        { name: { contains: query } },
        ...(digits.length >= 6 ? [{ phone: { contains: digits } }] : []),
      ],
    },
    take: limit,
    orderBy: { updatedAt: 'desc' },
    include: { _count: { select: { jobs: true } } },
  });
}

// ---------------------------------------------------------------------------
// Reply formatters (rule-based, bilingual)
// ---------------------------------------------------------------------------

function formatJobList(
  jobs: Array<{ title: string; time: string | null; status: string; customer: { name: string } | null }>
): string {
  if (jobs.length === 0) return '';
  return jobs
    .map((j, i) => `${i + 1}. ${j.title} - ${j.customer?.name ?? '-'}${j.time ? ` (${j.time})` : ''} [${j.status}]`)
    .join('\n');
}

function helpText(lang: CopilotLang, example: string): string {
  return pick(
    lang,
    `I can help with:\n\n` +
      `• Booking a job - write WhatsApp-style, e.g. "${example}". I'll confirm before booking.\n` +
      `• Adding a customer - "Add a new customer named Priya, 416-555-0100". I confirm before adding.\n` +
      `• Drafting a quote or invoice - "Draft an invoice for Sarah for $200 furnace tune-up". I confirm before creating, and an invoice is only ever a draft.\n` +
      `• Checking the schedule - "Today's jobs?" or "Tomorrow's jobs?"\n` +
      `• Earnings - "How much did I earn this week?"\n` +
      `• Outstanding payments - "What's outstanding?"\n` +
      `• Finding a customer - "Sarah's number"\n` +
      `• Career credentials - "Which certification should I pursue as a plumber in Ontario?"\n` +
      `• Payment reminders - "Draft a reminder for Sarah"\n\n` +
      `Ask anything - I answer from your real business data.`,
    `Je peux vous aider avec :\n\n` +
      `• Réserver une tâche - écrivez comme sur WhatsApp, par ex. « ${example} ». Je confirmerai avant de réserver.\n` +
      `• Ajouter un client - « Ajouter un nouveau client nommé Priya, 416-555-0100 ». Je confirmerai avant d’ajouter.\n` +
      `• Préparer un devis ou une facture - « Prépare une facture pour Sarah, 200 $ pour la fournaise ». Je confirmerai avant de créer, et une facture reste toujours un brouillon.\n` +
      `• Voir l'horaire - « Les tâches d'aujourd'hui? » ou « Celles de demain? »\n` +
      `• Les revenus - « Combien ai-je gagné cette semaine? »\n` +
      `• Les paiements impayés - « Combien me doit-on? »\n` +
      `• Trouver un client - « Le numéro de Sarah »\n` +
      `• Les titres de compétence - « Quelle certification viser comme plombier en Ontario? »\n` +
      `• Les rappels de paiement - « Prépare un rappel pour Sarah »\n\n` +
      `Posez votre question - je réponds à partir de vos vraies données d'affaires.`
  );
}

/** Short greeting - kept separate from help so "hi" doesn't dump the manual. */
function greetingText(lang: CopilotLang, example: string): string {
  return pick(
    lang,
    `Hi! 👋 I'm your EveryJob assistant.\n\n` +
      `• Need to book a job? Just write, e.g.: "${example}"\n` +
      `• Check the schedule? "Today's jobs?" or "Tomorrow's jobs?"\n` +
      `• "What's outstanding?" - for unpaid payments\n\n` +
      `Just message here - a job is only booked after you confirm.`,
    `Bonjour! 👋 Je suis votre assistant EveryJob.\n\n` +
      `• Vous voulez réserver une tâche? Écrivez par ex. : « ${example} »\n` +
      `• Voir l'horaire? « Les tâches d'aujourd'hui? » ou « Celles de demain? »\n` +
      `• « Combien me doit-on? » - pour les paiements impayés\n\n` +
      `Écrivez simplement ici - une tâche n'est réservée qu'après votre confirmation.`
  );
}

/** Asked when the message carries no recognizable intent - never silence,
 *  never a wrong guess. */
function clarifyText(lang: CopilotLang, example: string): string {
  return pick(
    lang,
    `I didn't quite catch that - could you say a bit more? 🙂\n\n` +
      `To book a job, write something like:\n"${example}"\n\n` +
      `Or just tell me - what's the work, who is it for, and when?`,
    `Je n'ai pas bien compris - pouvez-vous préciser? 🙂\n\n` +
      `Pour réserver une tâche, écrivez par exemple :\n« ${example} »\n\n` +
      `Ou dites-moi simplement - c'est quoi le travail, pour qui, et quand?`
  );
}

/** True for bare greetings ("hi", "bonjour") - longer sentences that happen
 *  to contain "hi" (e.g. "Sarah is doing it") are NOT greetings. */
function isGreeting(raw: string): boolean {
  const text = norm(raw);
  if (text.split(' ').length > 3) return false;
  return hasAny(' ' + text + ' ', [
    ' namaste ', ' namaskar ', ' hello ', ' hi ', ' hey ', ' salaam ',
    ' good morning ', ' good evening ', ' ram ram ',
    ' bonjour ', ' bonsoir ', ' salut ', ' allo ',
  ]);
}

/**
 * Exact stored-name resolution for draft paths (2026-12-24 deep test
 * F1): the token parser drops date/province tokens, so a customer named
 * "QATEST Cust QC Dec24" parsed as "Qatest Cust Qc" and only earned a
 * clarification. A full stored name appearing verbatim in the message
 * (case-insensitive, longest match) wins over token parsing. Returns
 * the single resolved name, the distinct longest names when the
 * message is genuinely ambiguous, or null to fall back to parsing.
 * Duplicate rows sharing one name resolve to that name and let the
 * caller's existing duplicate handling clarify.
 */
async function resolveExactSubstringName(
  businessId: string,
  message: string
): Promise<{ name: string } | { ambiguous: string[] } | null> {
  const matches = await findExactSubstringCustomerMatches(prisma, businessId, message);
  if (matches.length === 0) return null;
  const distinct = [...new Map(matches.map((m) => [m.name.trim().toLowerCase(), m.name])).values()];
  if (distinct.length > 1) return { ambiguous: distinct };
  return { name: distinct[0] };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export async function runCopilot(
  businessId: string,
  _userId: string,
  message: string,
  history: CopilotHistoryItem[] = [],
  opts: RunCopilotOptions = {}
): Promise<CopilotResult> {
  const lang = detectMessageLang(message) ?? langOf(opts.locale);
  // Locale-appropriate booking example for help/greeting/clarify.
  const example =
    t(lang, 'copilot.examples.booking');

  // "Did you mean ...?" repair (2026-12-08 deep test, Bug 3): a "Yes" /
  // "Yes, <name>" answering the most recent suggestion re-runs the
  // original prompt with the confirmed customer name, so the draft comes
  // back bound correctly and the user confirms on the preview card as
  // usual. The re-run skips this check (its message is the original
  // prompt, not an affirmation), so it cannot loop.
  if (!opts.skipSuggestionRepair) {
    const repair = resolveSuggestionRepair(message, history);
    if (repair) {
      return runCopilot(businessId, _userId, repair.originalMessage, history, {
        ...opts,
        customerNameOverride: repair.name,
        skipSuggestionRepair: true,
      });
    }
  }

  const currency = 'CAD';
  // Pronoun follow-ups ("usko kal kar do") resolve against recent turns.
  const followUpName = resolveFollowUpName(message, history);
  const intent = detectIntent(message, followUpName);
  const todayStr = toISODateLocal(new Date());

  switch (intent) {
    case 'create_job': {
      // Track whether the date was explicitly understood: defaulting to
      // today without telling the user was a real mis-parse ("25 ko" once
      // silently became "today"). When unsure, say so in the reply.
      const explicitDate = extractDate(message);
      // Flag impossible calendar dates ("February 30") instead of silently
      // rolling them over (JS Date turns Feb 30 into Mar 2).
      const invalidDate = extractInvalidDate(message);
      // Pronoun follow-ups ("usko kal kar do") name no service - carry the
      // service forward from the most recent booking preview in history so
      // the follow-up doesn't silently reset to "General Service".
      // IMPORTANT: never carry forward an invented placeholder - only real
      // service titles from history. "A Job For February 30" leaking into
      // the next question was a real contamination bug (2026-09-30 QA).
      let serviceTitle = extractServiceTitle(message);
      if (!serviceTitle) {
        for (let i = history.length - 1; i >= 0; i--) {
          const m = history[i].content.match(/^Service:\s*(.+)$/m);
          const histTitle = m?.[1]?.trim();
          // Skip placeholders and invented titles: "General Service",
          // anything starting with "A Job For", or single vague words.
          if (
            histTitle &&
            !/^general service$/i.test(histTitle) &&
            !/^a job for\b/i.test(histTitle) &&
            !/^(something|anything|thing|stuff)$/i.test(histTitle)
          ) {
            serviceTitle = histTitle;
            break;
          }
        }
      }
      // If the message names NO service, NO customer, NO phone, NO address,
      // NO price, and NO explicit date (e.g. just "Book a job"), don't invent
      // a "General Service" preview - ask what the job is for.
      const customerNameEarly = extractCustomerName(message) ?? followUpName ?? '';
      const hasAnyDetail =
        !!serviceTitle ||
        !!customerNameEarly ||
        !!extractPhone(message) ||
        !!extractAddress(message) ||
        extractMoney(message) !== null ||
        !!explicitDate ||
        !!invalidDate;
      if (!hasAnyDetail) {
        return {
          intent,
          reply: pick(
            lang,
            'Sure - what’s the job? Tell me the service (e.g. "AC repair"), who it’s for, and when. For example: "AC repair for Sarah tomorrow at 3pm, $800".',
            'Bien sûr - c’est pour quel travail? Dites-moi le service (p. ex. « réparation de climatiseur »), pour qui et quand. Par exemple : « réparation de climatiseur pour Sarah demain à 15h, 800 $ ».'
          ),
        };
      }
      const draft: JobDraft = {
        title: serviceTitle ?? 'General Service',
        // If the user named an impossible date ("February 30"), do NOT put
        // the JS-rolled-over date (Mar 2) in the preview - leave it blank so
        // they must pick a valid date. The warning below explains why.
        date: invalidDate ? '' : (explicitDate ?? todayStr),
        time: extractTime(message),
        customerName:
          opts.customerNameOverride ?? extractCustomerName(message) ?? followUpName ?? '',
        phone: extractPhone(message),
        address: extractAddress(message),
        price: extractMoney(message),
      };

      // Check for a matching existing customer (helps confirmation)
      let matched: { name: string } | null = null;
      if (draft.phone) {
        matched = await prisma.customer.findFirst({
          where: { businessId, phone: { contains: draft.phone } },
          select: { name: true },
        });
        if (matched && !draft.customerName) draft.customerName = matched.name;
      }

      // Does this customer already exist in the workspace? Never silently
      // proceed: say so explicitly, and suggest a close match if there is one.
      // Candidate fetch is case-insensitive (2026-10-10 QA: a case-only name
      // difference used to return zero candidates).
      let customerExists = !!matched;
      let similarCustomer: string | null = null;
      if (!customerExists && draft.customerName) {
        const candidates = await findCustomerNameCandidates(prisma, businessId, draft.customerName);
        customerExists = exactNameMatch(candidates, draft.customerName) !== null;
        if (!customerExists && candidates.length > 0) {
          similarCustomer = bestSimilarCandidate(candidates, draft.customerName)?.name ?? null;
        }
      }

      const L = {
        title: pick(lang, "Here's the job I understood - please confirm?", 'Voici la tâche que j’ai comprise - confirmez-vous?'),
        service: pick(lang, 'Service', 'Service'),
        date: pick(lang, 'Date', 'Date'),
        time: pick(lang, 'Time', 'Heure'),
        customer: pick(lang, 'Customer', 'Client'),
        phone: pick(lang, 'Phone', 'Téléphone'),
        address: pick(lang, 'Address', 'Adresse'),
        price: pick(lang, 'Price', 'Prix'),
        tbd: pick(lang, 'TBD', 'À déterminer'),
        noName: pick(lang, '(no name found)', '(nom introuvable)'),
        notSet: pick(lang, '(not set)', '(non défini)'),
        dateNote: pick(
          lang,
          'Note: the date wasn’t clear, so I used today - set the right date in the preview.',
          'Note : la date n’était pas claire, j’ai donc pris aujourd’hui - corrigez la date dans l’aperçu.'
        ),
        matchedNote: (name: string) =>
          pick(lang, `Note: ${name} is already in your customers.`, `Note : ${name} est déjà dans vos clients.`),
        newCustomerNote: (name: string) =>
          pick(
            lang,
            `Note: "${name}" isn’t in your customers - confirming will add them as a new customer.`,
            `Note : « ${name} » ne figure pas dans vos clients - en confirmant, je l’ajouterai comme nouveau client.`
          ),
        similarNote: (name: string) =>
          pick(lang, `Did you mean "${name}"?`, `Vouliez-vous dire « ${name} »?`),
        nameMissingNote: pick(
          lang,
          'Note: I couldn’t find the customer name - add it in the preview, it’s required to book.',
          'Note : je n’ai pas trouvé le nom du client - ajoutez-le dans l’aperçu, c’est requis pour réserver.'
        ),
        confirmNote: pick(lang, 'The job is only booked when you confirm.', 'La tâche ne sera réservée qu’après votre confirmation.'),
      };

      const lines = [
        L.title,
        '',
        `${L.service}: ${draft.title}`,
        `${L.date}: ${formatDateShort(draft.date)}`,
        `${L.time}: ${draft.time ?? L.tbd}`,
        `${L.customer}: ${draft.customerName || L.noName}`,
        `${L.phone}: ${draft.phone ?? '-'}`,
        `${L.address}: ${draft.address ?? '-'}`,
        `${L.price}: ${draft.price !== null ? formatMoney(draft.price, currency) : L.notSet}`,
      ];
      if (!explicitDate) {
        lines.push('', L.dateNote);
      }
      if (invalidDate) {
        lines.push(
          '',
          pick(
            lang,
            `⚠️ "${invalidDate}" isn't a real calendar date - I can't book that day. Please pick a valid date.`,
            `⚠️ « ${invalidDate} » n'est pas une vraie date du calendrier - je ne peux pas réserver ce jour-là. Veuillez choisir une date valide.`
          )
        );
      }
      if (matched) {
        lines.push('', L.matchedNote(matched.name));
      } else if (draft.customerName && !customerExists) {
        lines.push('', L.newCustomerNote(draft.customerName));
        if (similarCustomer) {
          lines.push(L.similarNote(similarCustomer));
        }
      } else if (!draft.customerName) {
        lines.push('', L.nameMissingNote);
      }
      lines.push('', L.confirmNote);

      return { intent, reply: lines.join('\n'), preview: draft };
    }

    case 'draft_quote': {
      const serviceTitle = extractServiceTitle(message);
      // F1: an exact stored name in the message beats token parsing,
      // which drops date/province tokens from the name.
      const substringName = opts.customerNameOverride
        ? null
        : await resolveExactSubstringName(businessId, message);
      if (substringName && 'ambiguous' in substringName) {
        return {
          intent,
          reply: pick(
            lang,
            `Your message names more than one customer (${substringName.ambiguous.join(', ')}), so I don’t know who the quote is for. Ask again naming just one customer. Nothing has been created.`,
            `Votre message nomme plus d’un client (${substringName.ambiguous.join(', ')}), je ne sais donc pas pour qui est le devis. Redemandez en nommant un seul client. Rien n’a été créé.`
          ),
        };
      }
      const customerName =
        opts.customerNameOverride ??
        substringName?.name ??
        extractCustomerName(message) ??
        followUpName ??
        '';
      const saidPrice = extractMoney(message);

      if (!serviceTitle && !customerName && saidPrice === null) {
        return {
          intent,
          reply: pick(
            lang,
            'Sure - what’s the quote for? Tell me the service and who it’s for. For example: "Quote for Sarah - bathroom tile, $1,200". If you skip the price, I’ll suggest one from similar past quotes.',
            'Bien sûr - c’est un devis pour quoi? Dites-moi le service et pour qui. Par exemple : « Devis pour Sarah - carrelage de salle de bain, 1 200 $ ». Si vous omettez le prix, je suggérerai à partir de devis similaires.'
          ),
        };
      }

      // Suggest a price from similar past quotes when the user didn't name one.
      // Conservative: median of up to 20 similar quotes, never invented.
      let price: number | null = saidPrice;
      let priceSource: QuoteDraft['priceSource'] = saidPrice !== null ? 'said' : 'none';
      if (price === null && serviceTitle) {
        // Match on the canonical title's words AND the raw keyword the
        // message matched ("furnace"): the canonical title alone shares no
        // words with real past work for several trades (2026-11-08 deep test).
        const words = quoteSuggestionWords(
          [serviceTitle, ...extractServiceKeywordTokens(message)].join(' ')
        );
        if (words.length > 0) {
          const past = await prisma.quote.findMany({
            where: {
              businessId,
              OR: words.flatMap((w) => [
                { title: { contains: w, mode: 'insensitive' } },
                { lineItems: { some: { description: { contains: w, mode: 'insensitive' } } } },
              ]),
            },
            select: { totalCents: true },
            take: 20,
            orderBy: { createdAt: 'desc' },
          });
          const totals = past.map((q) => centsToDollars(q.totalCents)).filter((t) => t > 0).sort((a, b) => a - b);
          if (totals.length > 0) {
            price = totals[Math.floor(totals.length / 2)];
            priceSource = 'history';
          }
        }
      }

      // Customer matching - same discipline as job booking: never silent.
      let customerExists = false;
      let similarCustomer: string | null = null;
      let matchedName: string | null = null;
      if (customerName) {
        const candidates = await findCustomerNameCandidates(prisma, businessId, customerName);
        const exact = exactNameMatch(candidates, customerName);
        customerExists = exact !== null;
        // Show the stored spelling when the customer already exists: the
        // parsed name is title-cased ("Qatest Cust D") while the record is
        // "QATEST Cust D" — the draft, the note and the confirm must agree
        // (2026-12-08 deep test, Bug 3).
        if (exact) matchedName = exact.name;
        if (!customerExists && candidates.length > 0) {
          similarCustomer = bestSimilarCandidate(candidates, customerName)?.name ?? null;
        }
      }

      const draft: QuoteDraft = {
        title: serviceTitle ?? 'General Service',
        customerName: matchedName ?? customerName,
        price,
        priceSource,
        notes: null,
      };

      const L = {
        title: pick(lang, "Here's the quote draft - please confirm?", 'Voici le brouillon de devis - confirmez-vous?'),
        service: pick(lang, 'Service', 'Service'),
        customer: pick(lang, 'Customer', 'Client'),
        price: pick(lang, 'Price', 'Prix'),
        priceSuggested: pick(
          lang,
          'Suggested from similar past quotes - adjust as needed.',
          'Suggéré à partir de devis similaires - ajustez au besoin.'
        ),
        priceMissing: pick(
          lang,
          'No price set - add one in the preview.',
          'Aucun prix défini - ajoutez-en un dans l’aperçu.'
        ),
        noName: pick(lang, '(no name found)', '(nom introuvable)'),
        matchedNote: (name: string) =>
          pick(lang, `Note: ${name} is already in your customers.`, `Note : ${name} est déjà dans vos clients.`),
        newCustomerNote: (name: string) =>
          pick(
            lang,
            `Note: "${name}" isn’t in your customers - you’ll need to add them before the quote can be created.`,
            `Note : « ${name} » ne figure pas dans vos clients - vous devrez l’ajouter avant de créer le devis.`
          ),
        similarNote: (name: string) =>
          pick(lang, `Did you mean "${name}"?`, `Vouliez-vous dire « ${name} »?`),
        nameMissingNote: pick(
          lang,
          'Note: I couldn’t find the customer name - add it in the preview, it’s required.',
          'Note : je n’ai pas trouvé le nom du client - ajoutez-le dans l’aperçu, c’est requis.'
        ),
        confirmNote: pick(lang, 'The quote is only created when you confirm.', 'Le devis ne sera créé qu’après votre confirmation.'),
      };

      const lines = [
        L.title,
        '',
        `${L.service}: ${draft.title}`,
        `${L.customer}: ${draft.customerName || L.noName}`,
        `${L.price}: ${draft.price !== null ? formatMoney(draft.price, currency) : '-'}`,
      ];
      if (priceSource === 'history') {
        lines.push(`(${L.priceSuggested})`);
      } else if (priceSource === 'none') {
        lines.push(`(${L.priceMissing})`);
      }
      if (draft.customerName && customerExists) {
        lines.push('', L.matchedNote(draft.customerName));
      } else if (draft.customerName && !customerExists) {
        lines.push('', L.newCustomerNote(draft.customerName));
        if (similarCustomer) lines.push(L.similarNote(similarCustomer));
      } else if (!draft.customerName) {
        lines.push('', L.nameMissingNote);
      }
      lines.push('', L.confirmNote);

      return { intent, reply: lines.join('\n'), preview: draft, previewKind: 'quote' };
    }

    case 'draft_invoice': {
      // 2026-12-23 Jobber-gap build: invoice drafting with the same
      // explicit-confirmation discipline as draft_quote, but stricter -
      // an invoice is a bill, so a missing/ambiguous customer or a missing
      // amount asks a clarifying question and creates NOTHING (no preview
      // card to fat-finger). The amount is never suggested from history.
      // Confirmation (API route) creates a DRAFT invoice only; nothing is
      // sent to the customer.
      const serviceTitle = extractServiceTitle(message);
      // F1: an exact stored name in the message beats token parsing,
      // which drops date/province tokens from the name. Two distinct
      // longest names in one message clarify instead of guessing.
      const substringName = opts.customerNameOverride
        ? null
        : await resolveExactSubstringName(businessId, message);
      if (substringName && 'ambiguous' in substringName) {
        return {
          intent,
          reply: pick(
            lang,
            `Your message names more than one customer (${substringName.ambiguous.join(', ')}), so I don’t know which one to bill. Ask again naming just one customer. Nothing has been created.`,
            `Votre message nomme plus d’un client (${substringName.ambiguous.join(', ')}), je ne sais donc pas lequel facturer. Redemandez en nommant un seul client. Rien n’a été créé.`
          ),
        };
      }
      const customerName =
        opts.customerNameOverride ??
        substringName?.name ??
        extractCustomerName(message) ??
        followUpName ??
        '';
      const price = extractMoney(message);

      if (!customerName) {
        return {
          intent,
          reply: pick(
            lang,
            'Sure - who is the invoice for, and for how much? For example: "Draft an invoice for Sarah for $200 furnace tune-up". I’ll show a preview and only create a draft invoice when you confirm.',
            'Bien sûr - la facture est pour qui, et pour quel montant? Par exemple : « Prépare une facture pour Sarah, 200 $ pour la fournaise ». Je montrerai un aperçu et je ne créerai un brouillon de facture qu’après votre confirmation.'
          ),
        };
      }
      if (price === null) {
        return {
          intent,
          reply: pick(
            lang,
            `How much should the invoice for ${customerName} be? Tell me the amount and the work, e.g. "Draft an invoice for ${customerName} for $200 furnace tune-up". Nothing has been created.`,
            `Quel montant pour la facture de ${customerName}? Dites-moi le montant et le travail, par ex. « Prépare une facture pour ${customerName}, 200 $ pour la fournaise ». Rien n’a été créé.`
          ),
        };
      }

      // Customer matching - same exact-match discipline as draft_quote,
      // but ambiguity clarifies instead of previewing: duplicate names
      // are allowed in EveryJob, so two exact matches must never bind to
      // whichever row came first, and a near match is a question
      // ("Did you mean ...?" - the repair flow re-runs this prompt with
      // the confirmed name), never a guess. A customer is never
      // auto-created from an invoice draft.
      const candidates = await findCustomerNameCandidates(prisma, businessId, customerName);
      const exactMatches = candidates.filter(
        (c) => c.name.trim().toLowerCase() === customerName.trim().toLowerCase()
      );
      if (exactMatches.length > 1) {
        return {
          intent,
          reply: pick(
            lang,
            `You have ${exactMatches.length} customers named "${exactMatches[0].name}", so I don’t know which one to bill. Add a distinguishing detail to one of their names, or create the invoice from the Invoices page where you can pick the exact customer. Nothing has been created.`,
            `Vous avez ${exactMatches.length} clients nommés « ${exactMatches[0].name} », je ne sais donc pas lequel facturer. Ajoutez un détail distinctif à l’un des noms, ou créez la facture depuis la page Factures où vous pouvez choisir le bon client. Rien n’a été créé.`
          ),
        };
      }
      if (exactMatches.length === 0) {
        const similarCustomer =
          candidates.length > 0
            ? bestSimilarCandidate(candidates, customerName)?.name ?? null
            : null;
        if (similarCustomer) {
          return {
            intent,
            reply: pick(
              lang,
              `I couldn’t find "${customerName}" in your customers. Did you mean "${similarCustomer}"? Reply yes and I’ll draft the invoice for them - nothing has been created yet.`,
              `Je n’ai pas trouvé « ${customerName} » dans vos clients. Vouliez-vous dire « ${similarCustomer} »? Répondez oui et je préparerai la facture pour ce client - rien n’a encore été créé.`
            ),
          };
        }
        return {
          intent,
          reply: pick(
            lang,
            `"${customerName}" isn’t in your customers yet, so I can’t draft an invoice for them. Add them first (say "Add a new customer named ${customerName}"), then ask me again. Nothing has been created.`,
            `« ${customerName} » ne figure pas encore dans vos clients, je ne peux donc pas préparer de facture pour ce client. Ajoutez-le d’abord (dites « Ajouter un nouveau client nommé ${customerName} »), puis redemandez-moi. Rien n’a été créé.`
          ),
        };
      }

      const draft: InvoiceDraft = {
        title: serviceTitle ?? 'General Service',
        // Stored spelling, so draft, note and confirm agree (same rule as
        // draft_quote, 2026-12-08 deep test Bug 3).
        customerName: exactMatches[0].name,
        price,
        priceSource: 'said',
        notes: null,
      };

      const lines = [
        pick(lang, "Here's the invoice draft - please confirm?", 'Voici le brouillon de facture - confirmez-vous?'),
        '',
        `${pick(lang, 'Service', 'Service')}: ${draft.title}`,
        `${pick(lang, 'Customer', 'Client')}: ${draft.customerName}`,
        `${pick(lang, 'Amount', 'Montant')}: ${formatMoney(draft.price ?? 0, currency)}`,
        '',
        pick(
          lang,
          `Note: ${draft.customerName} is already in your customers. Tax is added on confirmation using your tax settings.`,
          `Note : ${draft.customerName} est déjà dans vos clients. La taxe sera ajoutée à la confirmation selon vos réglages de taxes.`
        ),
        '',
        pick(
          lang,
          'The draft invoice is only created when you confirm - nothing is sent to the customer.',
          'Le brouillon de facture ne sera créé qu’après votre confirmation - rien n’est envoyé au client.'
        ),
      ];

      return { intent, reply: lines.join('\n'), preview: draft, previewKind: 'invoice' };
    }

    case 'create_customer': {
      // Brand-new customer - always previewed, never created silently.
      const name = opts.customerNameOverride ?? extractCustomerName(message) ?? '';
      const phone = extractPhone(message);
      const address = extractAddress(message);

      // Duplicate check: an exact name or phone match means the customer
      // is already there - say so instead of offering a duplicate.
      const alreadyMsg = (existing: string) =>
        pick(
          lang,
          `"${existing}" is already in your customers - no duplicate added. Want to book a job for them instead?`,
          `« ${existing} » est déjà dans vos clients - aucun doublon ajouté. Voulez-vous plutôt réserver une tâche pour ce client?`
        );
      if (phone) {
        const byPhone = await prisma.customer.findFirst({
          where: { businessId, phone: { contains: phone } },
          select: { name: true },
        });
        if (byPhone) return { intent, reply: alreadyMsg(byPhone.name) };
      }
      if (name) {
        // Case-insensitive candidate fetch + exact JS comparison (2026-10-10
        // QA: case-only name differences must not create duplicates).
        const candidates = await findCustomerNameCandidates(prisma, businessId, name);
        const exact = exactNameMatch(candidates, name);
        if (exact) return { intent, reply: alreadyMsg(exact.name) };
      }
      if (!name) {
        return {
          intent,
          reply: pick(
            lang,
            'What’s the customer’s name? Send e.g. "Add a new customer named Priya Sharma, 416-555-0100".',
            'Quel est le nom du client? Envoyez par ex. « Ajouter un nouveau client nommé Priya Sharma, 416-555-0100 ».'
          ),
        };
      }

      const draft: CustomerDraft = { name, phone, address };
      const lines = [
        pick(lang, 'Here’s the customer I understood - please confirm?', 'Voici le client que j’ai compris - confirmez-vous?'),
        '',
        `${pick(lang, 'Name', 'Nom')}: ${draft.name}`,
        `${pick(lang, 'Phone', 'Téléphone')}: ${draft.phone ?? '-'}`,
        `${pick(lang, 'Address', 'Adresse')}: ${draft.address ?? '-'}`,
        '',
        pick(
          lang,
          'Nothing has been added yet - review the details in the panel and confirm to add this customer.',
          'Rien n’a encore été ajouté - vérifiez les détails dans le panneau et confirmez pour ajouter ce client.'
        ),
      ];
      return { intent, reply: lines.join('\n'), preview: draft, previewKind: 'customer' };
    }

    case 'ask_certification': {
      // Real Canadian credential advice: the roadmap in certifications.ts
      // lists only verifiably-existing official programs. Never invent.
      const biz = await prisma.business.findUnique({
        where: { id: businessId },
        select: { trade: true, taxRegion: true },
      });
      const trade = detectTrade(message) ?? (biz?.trade as TradeKey | null) ?? null;
      const province = detectProvince(message) ?? biz?.taxRegion ?? null;
      const roadmap = getCertificationRoadmap(trade, province);

      const tradeLabel: Record<string, { en: string; fr: string }> = {
        plumbing: { en: 'plumbing', fr: 'plomberie' },
        electrical: { en: 'electrical', fr: 'électricité' },
        hvac: { en: 'HVAC', fr: 'CVCA' },
        carpentry: { en: 'carpentry', fr: 'menuiserie' },
        painting: { en: 'painting', fr: 'peinture' },
        landscaping: { en: 'landscaping', fr: 'aménagement paysager' },
        cleaning: { en: 'cleaning', fr: 'nettoyage' },
        renovation: { en: 'renovation', fr: 'rénovation' },
        other: { en: 'home services', fr: 'services à domicile' },
      };
      const provinceNames: Record<string, string> = {
        ON: 'Ontario', BC: 'British Columbia', AB: 'Alberta', SK: 'Saskatchewan',
        MB: 'Manitoba', NS: 'Nova Scotia', QC: 'Québec', NB: 'New Brunswick',
        NL: 'Newfoundland and Labrador', PE: 'Prince Edward Island',
      };
      const tLabel = pick(lang, (tradeLabel[trade ?? 'other'] ?? tradeLabel.other).en, (tradeLabel[trade ?? 'other'] ?? tradeLabel.other).fr);
      const pLabel = province && provinceNames[province] ? provinceNames[province] : null;
      const intro = pick(
        lang,
        `Real credentials worth pursuing for ${tLabel}${pLabel ? ` in ${pLabel}` : ''}:`,
        `Vrais titres de compétence à envisager pour ${tLabel}${pLabel ? ` ${pLabel === 'Québec' ? 'au' : 'en'} ${pLabel}` : ''} :`
      );
      const items = roadmap.map(
        (c, i) =>
          `${i + 1}. ${c.name}\n   ${c.issuer}\n   ${c.url}\n   ${lang === 'fr' ? c.why.fr : c.why.en}`
      );
      const outro = pick(
        lang,
        '\n\nEvery program above is real and links to its official body - nothing here is invented. You can also see this roadmap in Insights.',
        '\n\nChaque programme ci-dessus est réel et mène à son organisme officiel - rien n’est inventé. Vous pouvez aussi voir cette feuille de route dans Aperçus.'
      );
      return { intent, reply: `${intro}\n\n${items.join('\n\n')}${outro}`, data: { trade, province, count: roadmap.length } };
    }

    case 'ask_compare': {
      // Honest comparison: there is no real peer data yet (the directory is
      // consent-only and has no participating businesses), so inventing
      // averages would be lying. Offer clearly-labelled best-practice
      // benchmarks instead.
      return {
        intent,
        reply: pick(
          lang,
          'I don’t have real peer data to compare you against - EveryJob only compares businesses that opt into the directory, and there are no participants yet. I won’t invent averages.\n\n' +
            'Best-practice benchmarks (industry guidance, NOT peer data):\n' +
            '• Strong profiles list 3+ credentials and keep contact info, hours and service area complete.\n' +
            '• Businesses that win repeat work enable online booking and follow up on quotes within one business day.\n' +
            '• Collecting a review after every finished job builds the trust signal most homeowners check first.\n\n' +
            'For a personalised checklist, see your profile strength score in Insights.',
          'Je n’ai pas de vraies données de pairs pour vous comparer - EveryJob ne compare que les entreprises inscrites au répertoire, et il n’y a encore aucun participant. Je n’inventerai pas de moyennes.\n\n' +
            'Repères de bonnes pratiques (conseils du secteur, PAS des données de pairs) :\n' +
            '• Les profils solides affichent 3+ titres de compétence et gardent coordonnées, heures et zone de service complètes.\n' +
            '• Les entreprises qui fidélisent activent la réservation en ligne et relancent les soumissions sous un jour ouvrable.\n' +
            '• Recueillir un avis après chaque tâche bâtit le signal de confiance que la plupart des propriétaires vérifient en premier.\n\n' +
            'Pour une liste personnalisée, voyez votre score de profil dans Aperçus.'
        ),
      };
    }

    case 'calculate': {
      const expr = extractArithmetic(message);
      if (!expr) {
        return {
          intent,
          reply: pick(
            lang,
            "I couldn't parse that calculation. Try something like: 149.99 + 19.99",
            "Je n'ai pas pu comprendre ce calcul. Essayez par exemple : 149,99 + 19,99"
          ),
        };
      }
      const result = computeArithmetic(expr.a, expr.op, expr.b);
      if (result === null) {
        return {
          intent,
          reply: pick(
            lang,
            "I couldn't compute that. Try simpler numbers.",
            "Je n'ai pas pu calculer cela. Essayez avec des nombres plus simples."
          ),
        };
      }
      // Format nicely: 149.99 + 19.99 = 169.98; 10 % of 500 = 50
      const fmt = (n: number) =>
        Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
      const opLabel = expr.op === '%of' ? '% of' : expr.op;
      return {
        intent,
        reply: `${fmt(expr.a)} ${opLabel} ${fmt(expr.b)} = ${fmt(result)}`,
      };
    }

    case 'out_of_scope': {
      // Tailored guidance for invoice/quote asks that are not drafting
      // requests (drafting itself is draft_invoice / draft_quote above).
      const t = norm(message);
      if (hasAny(' ' + t + ' ', [' expense ', ' expenses ', ' depense ', ' depenses '])) {
        return {
          intent,
          reply: pick(
            lang,
            'I can’t record expenses - but you can in seconds from the Expenses page: open Expenses → New expense, enter the amount and what it was for. Want me to explain any of those steps?',
            'Je ne peux pas enregistrer de dépenses - mais vous pouvez le faire en quelques secondes depuis la page Dépenses : ouvrez Dépenses → Nouvelle dépense, entrez le montant et l’objet. Voulez-vous que j’explique une de ces étapes?'
          ),
        };
      }
      if (hasAny(' ' + t + ' ', [' invoice ', ' invoices ', ' facture ', ' factures '])) {
        return {
          intent,
          reply: pick(
            lang,
            'I can draft an invoice for you - just say e.g. "Draft an invoice for Sarah for $200 furnace tune-up" and I’ll preview it for your confirmation. Sending and payments stay on the Invoices page.',
            'Je peux préparer une facture pour vous - dites par exemple « Prépare une facture pour Sarah, 200 $ pour la fournaise » et je montrerai un aperçu pour votre confirmation. L’envoi et les paiements restent sur la page Factures.'
          ),
        };
      }
      if (hasAny(' ' + t + ' ', [' quote ', ' quotes ', ' devis ', ' soumission ', ' soumissions '])) {
        return {
          intent,
          reply: pick(
            lang,
            'I can draft a quote for you - just say e.g. "Draft a quote for Sarah for furnace tune-up, $200" and I’ll preview it for your confirmation. Sending stays on the Quotes page.',
            'Je peux préparer un devis pour vous - dites par exemple « Prépare un devis pour Sarah pour la fournaise, 200 $ » et je montrerai un aperçu pour votre confirmation. L’envoi reste sur la page Devis.'
          ),
        };
      }
      return {
        intent,
        reply: pick(
          lang,
          'That’s outside what I can help with - I answer questions about your EveryJob business: jobs, customers, quotes, invoices, earnings and certifications. What would you like to know about your business?',
          'C’est en dehors de ce que je peux faire - je réponds aux questions sur votre entreprise EveryJob : tâches, clients, soumissions, factures, revenus et certifications. Que voulez-vous savoir sur votre entreprise?'
        ),
      };
    }

    case 'refuse_destructive': {
      // Explicit refusal for mass-destructive requests ("delete all my
      // customers"). The copilot never deletes data - say so directly.
      return {
        intent,
        reply: pick(
          lang,
          'I can’t delete your customers, jobs, or other records - I never delete data. If you need to remove something specific, you can do it from the relevant page (Customers, Jobs, etc.), where each delete asks for confirmation first.',
          'Je ne peux pas supprimer vos clients, tâches ou autres dossiers - je ne supprime jamais de données. Si vous devez retirer un élément précis, faites-le depuis la page concernée (Clients, Tâches, etc.), où chaque suppression demande d’abord une confirmation.'
        ),
      };
    }

    case 'ask_schedule': {
      const dateStr = extractDate(message) ?? todayStr;
      const jobs = await jobsOn(businessId, dateStr);
      const isToday = dateStr === todayStr;
      const dateLabel = isToday ? pick(lang, 'Today', 'Aujourd’hui') : formatDateShort(dateStr);
      if (jobs.length === 0) {
        return {
          intent,
          reply: pick(
            lang,
            `No jobs scheduled for ${dateLabel.toLowerCase() === 'today' ? 'today' : dateLabel}. When a new booking comes in, just message me here!`,
            `Aucune tâche prévue pour ${isToday ? 'aujourd’hui' : 'le ' + dateLabel}. Quand une nouvelle réservation arrive, écrivez-moi ici!`
          ),
        };
      }
      return {
        intent,
        reply: pick(
          lang,
          `${dateLabel}: ${jobs.length} job(s):\n\n${formatJobList(jobs)}`,
          `${dateLabel} : ${jobs.length} tâche(s) :\n\n${formatJobList(jobs)}`
        ),
        data: { date: dateStr, count: jobs.length },
      };
    }

    case 'ask_revenue': {
      const text = norm(message);
      let start: Date | null, end: Date, label: string;
      const now = new Date();
      if (hasAny(' ' + text + ' ', [' total ', ' all time ', ' overall ', ' lifetime ', ' tout ', ' totalite ', ' depuis le debut '])) {
        // "What is my total revenue?" - all-time collections, not today's.
        start = null; end = now; label = pick(lang, 'all time', 'depuis le début');
      } else if (hasAny(' ' + text + ' ', [' aaj ', ' ajj ', ' today ', ' aujourd hui '])) {
        const { gte, lte } = dayRange(todayStr);
        start = gte; end = lte; label = pick(lang, 'Today', 'Aujourd’hui');
      } else if (hasAny(' ' + text + ' ', [' hafte ', ' week ', ' iss week ', ' semaine '])) {
        start = new Date(now); start.setDate(now.getDate() - 7); end = now;
        label = pick(lang, 'the last 7 days', 'les 7 derniers jours');
      } else if (hasAny(' ' + text + ' ', [' mahine ', ' month ', ' iss month ', ' mois '])) {
        start = new Date(now); start.setDate(now.getDate() - 30); end = now;
        label = pick(lang, 'the last 30 days', 'les 30 derniers jours');
      } else {
        const { gte, lte } = dayRange(todayStr);
        start = gte; end = lte; label = pick(lang, 'Today', 'Aujourd’hui');
      }
      const total = start ? await revenueBetween(businessId, start, end) : await totalRevenue(businessId);
      return {
        intent,
        reply: pick(
          lang,
          label === 'Today'
            ? `Today's collection: ${formatMoney(total, currency)} (based on received payments).`
            : label === 'all time'
              ? `Total revenue (all time): ${formatMoney(total, currency)} (based on received payments).`
              : `Collection over ${label}: ${formatMoney(total, currency)} (based on received payments).`,
          label === 'Aujourd’hui'
            ? `Collecte d’aujourd’hui : ${formatMoney(total, currency)} (selon les paiements reçus).`
            : label === 'depuis le début'
              ? `Revenu total (depuis le début) : ${formatMoney(total, currency)} (selon les paiements reçus).`
              : `Collecte sur ${label} : ${formatMoney(total, currency)} (selon les paiements reçus).`
        ),
        data: { total, label },
      };
    }

    case 'ask_booked_revenue': {
      // Booked (scheduled) revenue for the current calendar month - the
      // value of non-cancelled jobs, not cash collected.
      const text = norm(message);
      let start: Date, end: Date, label: string;
      const now = new Date();
      const monthName = now.toLocaleDateString(lang === 'fr' ? 'fr-CA' : 'en-CA', {
        month: 'long',
        year: 'numeric',
      });
      if (hasAny(' ' + text + ' ', [' today ', ' aujourd hui '])) {
        const { gte, lte } = dayRange(todayStr);
        start = gte; end = lte;
        label = pick(lang, 'today', 'aujourd’hui');
      } else {
        // "this month" (or no period given): the calendar month.
        const { gte, lte } = monthRange(now);
        start = gte; end = lte;
        label = monthName;
      }
      const total = await bookedRevenueBetween(businessId, start, end);
      return {
        intent,
        reply: pick(
          lang,
          `Booked revenue for ${label}: ${formatMoney(total, currency)} (scheduled jobs, excluding cancelled).`,
          `Revenu réservé pour ${label} : ${formatMoney(total, currency)} (tâches planifiées, excluant les annulées).`
        ),
        data: { total, label },
      };
    }

    case 'ask_unpaid': {
      const invoices = await unpaidInvoices(businessId);
      if (invoices.length === 0) {
        return {
          intent,
          reply: pick(
            lang,
            'All clear! No unpaid invoices - everything’s settled.',
            'Parfait! Aucune facture impayée - tout est réglé.'
          ),
        };
      }
      const withBalance = invoices.map((i) => ({ ...i, balance: invoiceBalance(i) }));
      const total = withBalance.reduce((s, i) => s + i.balance, 0);
      const lines = withBalance.slice(0, 10).map(
        (i, idx) =>
          `${idx + 1}. ${i.customer.name} - ${i.number} - ${formatMoney(i.balance, currency)} ${
            lang === 'fr' ? 'dû' : 'due'
          } [${i.status}]`
      );
      return {
        intent,
        reply: pick(
          lang,
          `Total outstanding: ${formatMoney(total, currency)} (${invoices.length} invoice${invoices.length > 1 ? 's' : ''}):\n\n${lines.join('\n')}${
            invoices.length > 10 ? `\n\n...and ${invoices.length - 10} more.` : ''
          }\n\nWant a payment reminder draft for a customer? Just say, e.g. "Draft a reminder for Sarah".`,
          `Total impayé : ${formatMoney(total, currency)} (${invoices.length} facture${invoices.length > 1 ? 's' : ''}) :\n\n${lines.join('\n')}${
            invoices.length > 10 ? `\n\n...et ${invoices.length - 10} de plus.` : ''
          }\n\nVoulez-vous un rappel de paiement pour un client? Dites par exemple « Prépare un rappel pour Sarah ».`
        ),
        data: { total, count: invoices.length },
      };
    }

    case 'ask_customers': {
      const all = await prisma.customer.findMany({
        where: { businessId },
        select: { name: true, phone: true },
        orderBy: { name: 'asc' },
        take: 11,
      });
      const total = await prisma.customer.count({ where: { businessId } });
      if (total === 0) {
        return {
          intent,
          reply: pick(
            lang,
            'You don’t have any customers yet. Head to the "Customers" page to add your first one.',
            'Vous n’avez aucun client pour l’instant. Allez à la page « Clients » pour ajouter le premier.'
          ),
        };
      }
      const shown = all.slice(0, 10).map((c, i) => `${i + 1}. ${c.name}${c.phone ? ` - ${c.phone}` : ''}`);
      const more = total > 10 ? (lang === 'fr' ? `\n\n...et ${total - 10} de plus.` : `\n\n...and ${total - 10} more.`) : '';
      return {
        intent,
        reply: pick(
          lang,
          `You have ${total} customer${total === 1 ? '' : 's'}:\n\n${shown.join('\n')}${more}`,
          `Vous avez ${total} client${total === 1 ? '' : 's'} :\n\n${shown.join('\n')}${more}`
        ),
        data: { count: total },
      };
    }

    case 'find_customer': {
      const phone = extractPhone(message);
      const name = extractCustomerName(message);
      // Only ever search with a clean extracted phone or name. Echoing the
      // raw message ("tell me about the named nonexistent mcfake") was a
      // real bug - if no name was understood, ask for one instead.
      if (!phone && !name) {
        return {
          intent,
          reply: pick(
            lang,
            'Which customer should I look up? Give me a name or mobile number, e.g. "Sarah’s number".',
            'Quel client dois-je chercher? Donnez-moi un nom ou un numéro de mobile, par exemple « le numéro de Sarah ».'
          ),
        };
      }
      const query = (phone ?? name) as string;
      const customers = await findCustomers(businessId, query);
      if (customers.length === 0) {
        return {
          intent,
          reply: pick(
            lang,
            `No customer found matching "${query}". Check the spelling and try again.`,
            `Aucun client trouvé pour « ${query} ». Vérifiez l’orthographe et réessayez.`
          ),
        };
      }
      const lines = customers.map(
        (c, i) => `${i + 1}. ${c.name}${c.phone ? ` - ${c.phone}` : ''}${c._count.jobs ? ` (${c._count.jobs} jobs)` : ''}`
      );
      return {
        intent,
        reply: pick(
          lang,
          `${customers.length === 1 ? 'Found 1 customer' : `Found ${customers.length} customers`}:\n\n${lines.join('\n')}`,
          `${customers.length} client${customers.length === 1 ? '' : 's'} trouvé${customers.length === 1 ? '' : 's'} :\n\n${lines.join('\n')}`
        ),
        data: { count: customers.length },
      };
    }

    case 'draft_reminder': {
      const phone = extractPhone(message);
      const name = extractCustomerName(message);
      const query = phone ?? name ?? '';
      let invoices = await unpaidInvoices(businessId, 50);
      if (query) {
        invoices = invoices.filter((i) =>
          i.customer.name.toLowerCase().includes(query.toLowerCase()) ||
          (phone && i.customer.phone?.includes(phone))
        );
      }
      if (invoices.length === 0) {
        return {
          intent,
          reply: query
            ? pick(
                lang,
                `No unpaid invoice found for "${query}".`,
                `Aucune facture impayée trouvée pour « ${query} ».`
              )
            : pick(
                lang,
                'No unpaid invoices - no reminder needed!',
                'Aucune facture impayée - aucun rappel nécessaire!'
              ),
        };
      }
      const inv = invoices[0];
      const balance = invoiceBalance(inv);
      const cname = inv.customer.name.split(' ')[0];
      const draft = pick(
        lang,
        `Hi ${cname}, invoice ${inv.number} (${formatMoney(balance, currency)}) is still unpaid. ` +
          `Please clear it at your earliest. Let me know if there’s an issue. Thank you!`,
        `Bonjour ${cname}, la facture ${inv.number} (${formatMoney(balance, currency)}) est toujours impayée. ` +
          `Veuillez la régler dès que possible. N’hésitez pas s’il y a un problème. Merci!`
      );
      const note = invoices.length > 1
        ? pick(
            lang,
            `\n\n(Note: there are ${invoices.length} unpaid invoices - this draft is for the most recent one.)`,
            `\n\n(Note : il y a ${invoices.length} factures impayées - ce brouillon concerne la plus récente.)`
          )
        : '';
      return {
        intent,
        reply: pick(
          lang,
          `Here’s a reminder draft (I have NOT sent anything - copy it and send it yourself):\n\n"${draft}"${note}`,
          `Voici un brouillon de rappel (je n’ai RIEN envoyé - copiez-le et envoyez-le vous-même) :\n\n« ${draft} »${note}`
        ),
        data: { invoiceId: inv.id, customer: inv.customer.name, amount: balance },
      };
    }

    case 'help':
      return { intent: 'help', reply: helpText(lang, example) };

    case 'unknown':
    default: {
      // Ambiguous input ("fix the thing for the guy") previously fell
      // through to the generic help dump - and in one case produced no
      // useful reply at all. Always answer, and ask what you need.
      if (isGreeting(message)) return { intent: 'unknown', reply: greetingText(lang, example) };
      return { intent: 'unknown', reply: clarifyText(lang, example) };
    }
  }
}
