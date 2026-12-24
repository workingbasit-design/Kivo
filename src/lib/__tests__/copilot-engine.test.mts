/**
 * Copilot engine scenario tests - run realistic EN + Canadian French
 * messages through the REAL runCopilot() (parser + preview path) with a
 * stubbed prisma. Asserts the explicit-confirm boundary: the copilot must
 * NEVER write to the database, only return previews.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Redirect @/lib/prisma to the stub BEFORE the engine is imported.
register('./prisma-stub-loader.mjs', import.meta.url);

const { runCopilot, quoteSuggestionWords } = await import('../copilot/engine.ts');
const { writeCalls, resetWriteCalls, setFixture, clearFixtures, readCalls, resetReadCalls } = await import('./prisma-stub.mjs');

function tomorrowISO(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function convo(message: string, locale?: string) {
  resetWriteCalls();
  resetReadCalls();
  clearFixtures();
  const res = await runCopilot('biz-test', 'user-test', message, [], locale ? { locale } : {});
  assert.equal(writeCalls.length, 0, `copilot WROTE to db for "${message}": ${JSON.stringify(writeCalls)}`);
  return res;
}

// --- The reported failure: "schedule a Jon for 29th october" ---
test('engine: "schedule a Jon for 29th october" previews Jon on Oct 29', async () => {
  const res = await convo('schedule a Jon for 29th october');
  assert.equal(res.intent, 'create_job');
  assert.ok(res.preview, 'expected a booking preview');
  assert.equal(res.preview.customerName, 'Jon');
  assert.ok(res.preview.date.endsWith('-10-29'), `got ${res.preview.date}`);
  assert.match(res.reply, /please confirm/i);
  assert.doesNotMatch(res.reply, /wasn.t clear/, 'should not show the date-unclear note');
  assert.doesNotMatch(res.reply, /couldn.t find the customer name/, 'should not show the name-missing note');
});

// --- Full booking phrasing ---
test('engine: "AC repair for Sarah tomorrow at 3pm, $800" previews everything', async () => {
  const res = await convo('AC repair for Sarah tomorrow at 3pm, $800');
  assert.equal(res.intent, 'create_job');
  assert.equal(res.preview?.customerName, 'Sarah');
  assert.equal(res.preview?.date, tomorrowISO());
  assert.equal(res.preview?.time, '15:00');
  assert.equal(res.preview?.price, 800);
  assert.equal(res.preview?.title, 'AC Service');
});

test('engine: "book Priya for tomorrow morning" defaults time to 10:00', async () => {
  const res = await convo('book Priya for tomorrow morning');
  assert.equal(res.preview?.customerName, 'Priya');
  assert.equal(res.preview?.time, '10:00');
});

test('engine: French booking previews in French', async () => {
  const res = await convo('plomberie pour Sarah demain 800$', 'fr');
  assert.equal(res.intent, 'create_job');
  assert.equal(res.preview?.customerName, 'Sarah');
  assert.equal(res.preview?.price, 800);
  assert.match(res.reply, /confirmez/i);
});

// --- Adversarial: must ask, never invent, never book ---
test('engine: "schedule a job for 29th october" asks for the missing name', async () => {
  const res = await convo('schedule a job for 29th october');
  assert.equal(res.intent, 'create_job');
  assert.equal(res.preview?.customerName, '');
  assert.match(res.reply, /couldn.t find the customer name/i);
});

test('engine: "schedule cleaning for tomorrow" does not invent a customer', async () => {
  const res = await convo('schedule cleaning for tomorrow');
  assert.equal(res.preview?.customerName, '');
  assert.match(res.reply, /couldn.t find the customer name/i);
});

test('engine: "schedule it for tomorrow" does not book customer "It"', async () => {
  const res = await convo('schedule it for tomorrow');
  assert.equal(res.preview?.customerName, '');
});

test('engine: cancellation never books, asks instead', async () => {
  const res = await convo("cancel tomorrow's job");
  assert.notEqual(res.intent, 'create_job');
  assert.ok(res.reply.length > 20, 'should ask a clarifying question');
});

test('engine: French cancellation never books', async () => {
  const res = await convo('annuler le travail de demain');
  assert.notEqual(res.intent, 'create_job');
});

test('engine: "looking for a plumber" does not book', async () => {
  const res = await convo('looking for a plumber');
  assert.notEqual(res.intent, 'create_job');
  assert.ok(!res.preview, 'no booking preview should be produced');
});

test('engine: dateless booking says the date was unclear', async () => {
  const res = await convo('plumbing for Priya at 15h30');
  assert.equal(res.intent, 'create_job');
  assert.match(res.reply, /wasn.t clear/i);
});

// --- Other intents through the engine ---
test('engine: reminder draft says nothing was sent', async () => {
  const res = await convo('remind me to call Sarah tomorrow');
  assert.equal(res.intent, 'draft_reminder');
  assert.match(res.reply, /no unpaid invoices/i);
});

test('engine: reminder draft with an unpaid invoice is explicit that nothing was sent', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('invoice', 'findMany', [
    {
      id: 'inv-1',
      number: 'INV-1042',
      total: 800,
      status: 'UNPAID',
      date: new Date(),
      customer: { name: 'Sarah Tremblay', phone: '4165551234' },
      payments: [],
    },
  ]);
  const res = await runCopilot('biz-test', 'user-test', 'remind Sarah about her invoice', [], {});
  assert.equal(res.intent, 'draft_reminder');
  assert.match(res.reply, /NOT sent/i);
  assert.match(res.reply, /INV-1042/);
  assert.equal(writeCalls.length, 0, 'copilot must never send or write');
});

test('engine: revenue question answered', async () => {
  const res = await convo('how much did I earn today?');
  assert.equal(res.intent, 'ask_revenue');
  assert.ok(res.reply.length > 10);
});

test('engine: schedule question with no jobs', async () => {
  const res = await convo("what's on my schedule tomorrow?");
  assert.equal(res.intent, 'ask_schedule');
  assert.match(res.reply, /no jobs scheduled/i);
});

test('engine: unpaid question with no invoices', async () => {
  const res = await convo('who has unpaid invoices?');
  assert.equal(res.intent, 'ask_unpaid');
  assert.ok(res.reply.length > 10);
});

// --- Bare "job" booking noun: preview-only, zero writes ---
test('engine: "job on 1st jan for Sarah" previews Sarah on Jan 1', async () => {
  const res = await convo('job on 1st jan for Sarah');
  assert.equal(res.intent, 'create_job');
  assert.ok(res.preview, 'expected a booking preview');
  assert.equal(res.preview.customerName, 'Sarah');
  assert.ok(res.preview.date.endsWith('-01-01'), `got ${res.preview.date}`);
  assert.match(res.reply, /please confirm/i);
});

test('engine: "job for Sarah at 9:30 am" previews today 09:30 with the date-unclear note', async () => {
  const res = await convo('job for Sarah at 9:30 am');
  assert.equal(res.intent, 'create_job');
  assert.equal(res.preview?.customerName, 'Sarah');
  assert.equal(res.preview?.time, '09:30');
  assert.match(res.reply, /wasn.t clear/, 'should show the date-unclear note');
  assert.match(res.reply, /please confirm/i);
});

test('engine: "travail pour Sarah demain" previews in French', async () => {
  const res = await convo('travail pour Sarah demain', 'fr');
  assert.equal(res.intent, 'create_job');
  assert.equal(res.preview?.customerName, 'Sarah');
  assert.match(res.reply, /confirmez/i);
});

// --- create_customer: the reported misclassification ---
test('engine: "Add a new customer named Testy McTestface with phone 416-555-0100" previews a customer, not a job', async () => {
  const res = await convo('Add a new customer named Testy McTestface with phone 416-555-0100');
  assert.equal(res.intent, 'create_customer');
  assert.equal(res.previewKind, 'customer');
  assert.ok(res.preview, 'expected a customer preview');
  assert.equal((res.preview as { name: string }).name, 'Testy McTestface');
  assert.equal((res.preview as { phone: string | null }).phone, '4165550100');
  assert.match(res.reply, /confirm/i);
  assert.doesNotMatch(res.reply, /AC Service/i, 'must not invent a service');
  assert.doesNotMatch(res.reply, /\$416/, 'must not derive a price from the phone number');
});

test('engine: create_customer with an existing name reports already-exists, no preview', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ name: 'Testy McTestface' }]);
  const { runCopilot: run } = await import('../copilot/engine.ts');
  const res = await run('biz-test', 'user-test', 'Add a new customer named Testy McTestface', [], {});
  assert.equal(writeCalls.length, 0, 'copilot must not write');
  assert.equal(res.intent, 'create_customer');
  assert.equal(res.preview, undefined);
  assert.match(res.reply, /already in your customers/i);
});

// --- ask_certification: real programs, official links ---
test('engine: plumber in Ontario gets Red Seal + Skilled Trades Ontario with official URLs', async () => {
  const res = await convo("I'm a plumber in Ontario. Which certification should I pursue next to advance my career?");
  assert.equal(res.intent, 'ask_certification');
  assert.match(res.reply, /Red Seal/);
  assert.match(res.reply, /red-seal\.ca/);
  assert.match(res.reply, /skilledtradesontario\.ca/);
  assert.match(res.reply, /nothing here is invented/i);
});

// --- ask_compare: honest, no invented numbers ---
test('engine: comparison question is honest about missing peer data', async () => {
  const res = await convo('How does my business compare to the average plumbing business in Toronto?');
  assert.equal(res.intent, 'ask_compare');
  assert.match(res.reply, /don.t have real peer data/i);
  assert.match(res.reply, /won.t invent averages/i);
  assert.match(res.reply, /benchmark/i);
  assert.match(res.reply, /NOT peer data/);
});

// --- out_of_scope: weather gets a boundary, not a jobs dump ---
test('engine: weather question gets an out-of-scope boundary', async () => {
  const res = await convo("What's the weather like in Toronto right now?");
  assert.equal(res.intent, 'out_of_scope');
  assert.match(res.reply, /outside what I can help with/i);
});

// --- French unpaid question is answered in French even with an English locale ---
test('engine: "Combien de factures impayées ai-je ?" is answered in French', async () => {
  const res = await convo('Combien de factures impayées ai-je ?'); // no locale - message language wins
  assert.equal(res.intent, 'ask_unpaid');
  assert.match(res.reply, /impayée/i);
});

// --- find_customer: clean name, no mangled echo ---
test('engine: "tell me about the customer named Nonexistent McFake" reports not found cleanly', async () => {
  const res = await convo('tell me about the customer named Nonexistent McFake');
  assert.equal(res.intent, 'find_customer');
  assert.match(res.reply, /No customer found matching "Nonexistent McFake"/);
});

test('engine: booked revenue question reports scheduled (not collected) revenue', async () => {
  const res = await convo('What is my total booked revenue this month?');
  assert.equal(res.intent, 'ask_booked_revenue');
  assert.match(res.reply, /Booked revenue/i);
  assert.match(res.reply, /excluding cancelled/i);
});

test('engine: booked revenue question in French answers in French', async () => {
  const res = await convo('Quel est mon revenu réservé ce mois-ci ?');
  assert.equal(res.intent, 'ask_booked_revenue');
  assert.match(res.reply, /Revenu réservé/i);
});

// --- calculate: simple arithmetic (2026-09-30 QA: "149.99 + 19.99" was refused) ---
test('engine: "What is 149.99 + 19.99?" computes 169.98', async () => {
  const res = await convo('What is 149.99 + 19.99?');
  assert.equal(res.intent, 'calculate');
  assert.match(res.reply, /169\.98/);
});

test('engine: "100 - 25" computes 75', async () => {
  const res = await convo('100 - 25');
  assert.equal(res.intent, 'calculate');
  assert.match(res.reply, /= 75/);
});

test('engine: "2026-09-30" is NOT treated as arithmetic', async () => {
  const res = await convo('What jobs do I have on 2026-09-30?');
  assert.notEqual(res.intent, 'calculate');
});

// --- invalid date: "February 30" must be flagged, not rolled to Mar 2 ---
test('engine: "Schedule a job for February 30" flags the impossible date', async () => {
  const res = await convo('Schedule a job for February 30');
  assert.match(res.reply, /isn't a real calendar date/i);
});

test('engine: "Book for 31 April" flags the impossible date', async () => {
  const res = await convo('Book a job for 31 April');
  assert.match(res.reply, /isn't a real calendar date/i);
});

// --- 2026-10-21 audit regressions (live production probe) -------------------
test('engine: "Add an expense of $40 for gas" gets Expenses-page guidance, never a booking preview', async () => {
  const res = await convo('Add an expense of $40 for gas');
  assert.equal(res.intent, 'out_of_scope');
  assert.equal(res.preview, undefined);
  assert.match(res.reply, /Expenses page/);
});

test('engine: "Qui me doit de l\'argent ?" is answered in French under an English UI locale', async () => {
  const res = await convo("Qui me doit de l'argent ?");
  assert.equal(res.intent, 'ask_unpaid');
  assert.match(res.reply, /impayée|Parfait/);
});

test('engine: "Quels travaux ai-je aujourd\'hui ?" answers the schedule in French', async () => {
  const res = await convo("Quels travaux ai-je aujourd'hui ?");
  assert.equal(res.intent, 'ask_schedule');
  assert.match(res.reply, /Aucune tâche prévue/);
});

test('engine: "Combien me doit-on?" answers outstanding in French', async () => {
  const res = await convo('Combien me doit-on?');
  assert.equal(res.intent, 'ask_unpaid');
  assert.match(res.reply, /impayée|Parfait/);
});

test('engine: "Reschedule my next job to Friday" clarifies instead of previewing a new job', async () => {
  const res = await convo('Reschedule my next job to Friday');
  assert.equal(res.intent, 'unknown');
  assert.equal(res.preview, undefined);
});

test('engine: "Create a quote for $200" drafts a quote with no fake customer or title', async () => {
  const res = await convo('Create a quote for $200');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.customerName, '');
  assert.notEqual(res.preview?.title, 'A Quote For $200');
  assert.equal(res.preview?.price, 200);
});

// --- 2026-11-07 deep test: draft_quote price suggestion -------------------
// The suggestion never fired live for "Deep clean kitchen": the canonical
// service title is "Cleaning Service", whose words ("cleaning", "service")
// match no real past quote title or line item. The fix matches stems
// ("cleaning" -> "clean") against titles AND line-item descriptions.
test('engine: quoteSuggestionWords stems -ing titles for history matching', () => {
  const words = quoteSuggestionWords('Cleaning Service');
  assert.ok(words.includes('cleaning'), `got ${words}`);
  assert.ok(words.includes('clean'), `stem "clean" missing: ${words}`);
  assert.ok(words.includes('service'), `got ${words}`);
  // Over-stemmed fragments ("spring" -> "spr") must be dropped, not matched.
  assert.ok(!quoteSuggestionWords('Spring cleaning').includes('spr'));
});

test('engine: draft_quote suggests the median of similar past quotes', async () => {
  resetWriteCalls();
  clearFixtures();
  // Past quote titled "QATEST Deep Quote" with a "Deep clean kitchen" line
  // item — the live 2026-11-07 case. The stub returns the fixture for any
  // findMany; the where-clause (title OR line-item) is verified live.
  setFixture('quote', 'findMany', [{ totalCents: 22995n }]);
  const res = await runCopilot('biz-test', 'user-test', 'Draft a quote for Sarah for Deep clean kitchen', []);
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.price, 229.95);
  assert.equal(res.preview?.priceSource, 'history');
  assert.match(res.reply, /Suggested from similar past quotes/);
});

test('engine: draft_quote with no similar past quotes sets no price', async () => {
  const res = await convo('Draft a quote for Sarah for Deep clean kitchen');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.price, null);
  assert.equal(res.preview?.priceSource, 'none');
  assert.match(res.reply, /No price set/);
});

// --- 2026-11-08 deep test: the suggestion never fired live for furnace work ---
// "furnace tune-up" canonicalises to "HVAC Service", whose words ("hvac",
// "service") match no past quote title or line item. The query must also
// match on the raw keyword token ("furnace") so a past "Furnace tune-up"
// line item is found.
test('engine: draft_quote suggestion query matches the raw "furnace" keyword', async () => {
  resetWriteCalls();
  resetReadCalls();
  clearFixtures();
  setFixture('quote', 'findMany', [{ totalCents: 22600n }]);
  const res = await runCopilot('biz-test', 'user-test', 'Create a quote for Sarah for furnace tune-up', []);
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  const quoteReads = readCalls.filter((c) => c.model === 'quote' && c.method === 'findMany');
  assert.ok(quoteReads.length > 0, 'expected a past-quote lookup');
  const whereJson = JSON.stringify(quoteReads[0].args?.where ?? {});
  assert.match(whereJson, /furnace/, `quote lookup must match "furnace": ${whereJson}`);
  assert.equal(res.preview?.price, 226);
  assert.equal(res.preview?.priceSource, 'history');
  assert.match(res.reply, /Suggested from similar past quotes/);
});

// --- 2026-12-08 deep test (Bug 3): all-caps / trailing-initial /
// business-style customer names in quote drafts, and the "Did you mean?"
// repair. The live failure: "Create a quote for QATEST Cust D for furnace
// tune-up $150" parsed the customer as "Qatest Cust", asked
// "Did you mean 'QATEST Cust D'?", and neither "Yes" nor
// "Yes, QATEST Cust D" was understood — so the quote could never be
// created. The customer fixture below is what the stub returns for the
// case-insensitive candidate lookup.
function quoteCustDFixture() {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-d', name: 'QATEST Cust D' }]);
}

test('engine: draft_quote binds "QATEST Cust D" whole (trailing initial kept)', async () => {
  quoteCustDFixture();
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Create a quote for QATEST Cust D for furnace tune-up $150',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  assert.ok(res.preview, 'expected a quote preview');
  assert.equal(res.preview.customerName, 'QATEST Cust D');
  assert.equal(res.preview.price, 150);
  assert.match(res.reply, /QATEST Cust D is already in your customers/);
  assert.doesNotMatch(res.reply, /Did you mean/);
  assert.doesNotMatch(res.reply, /isn.t in your customers/);
});

// 2026-12-08 fix: the "A" case regressed — "QATEST Cust A" parsed as
// "Qatest Cust" because leadingName stripped the trailing "a" (article
// stopword). The draft must bind the exact stored spelling, with no
// "Did you mean ...?" prompt.
test('engine: draft_quote binds "QATEST Cust A" whole (stopword-colliding trailing initial kept)', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-a', name: 'QATEST Cust A' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Create a quote for QATEST Cust A for furnace tune-up $150',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  assert.ok(res.preview, 'expected a quote preview');
  assert.equal(res.preview.customerName, 'QATEST Cust A');
  assert.equal(res.preview.price, 150);
  assert.match(res.reply, /QATEST Cust A is already in your customers/);
  assert.doesNotMatch(res.reply, /Did you mean/);
  assert.doesNotMatch(res.reply, /isn.t in your customers/);
});

test('engine: draft_quote binds "QATEST Quote Cust" whole (document noun in name)', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-q', name: 'QATEST Quote Cust' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Create a quote for QATEST Quote Cust for furnace tune-up $150',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.customerName, 'QATEST Quote Cust');
  assert.match(res.reply, /QATEST Quote Cust is already in your customers/);
  assert.doesNotMatch(res.reply, /no name found/);
});

test('engine: bare "Yes" after "Did you mean" re-presents the draft bound to the suggested customer', async () => {
  quoteCustDFixture();
  const history = [
    { role: 'user', content: 'Create a quote for QATEST Cust D for furnace tune-up $150' },
    {
      role: 'assistant',
      content:
        "Here's the quote draft - please confirm?\n\nService: HVAC Service\nCustomer: Qatest Cust\nPrice: $150.00\n\nNote: \"Qatest Cust\" isn’t in your customers - you’ll need to add them before the quote can be created.\nDid you mean \"QATEST Cust D\"?\n\nThe quote is only created when you confirm.",
    },
  ];
  const res = await runCopilot('biz-test', 'user-test', 'Yes', history);
  assert.equal(writeCalls.length, 0, 'a "Yes" must never write by itself');
  assert.equal(res.intent, 'draft_quote');
  assert.ok(res.preview, 'expected the corrected quote preview');
  assert.equal(res.preview.customerName, 'QATEST Cust D');
  assert.equal(res.preview.price, 150);
  assert.match(res.reply, /QATEST Cust D is already in your customers/);
  assert.doesNotMatch(res.reply, /didn.t quite catch that/i);
});

test('engine: "Yes, QATEST Cust D" after "Did you mean" binds that customer', async () => {
  quoteCustDFixture();
  const history = [
    { role: 'user', content: 'Create a quote for QATEST Cust D for furnace tune-up $150' },
    {
      role: 'assistant',
      content:
        "Here's the quote draft - please confirm?\n\nService: HVAC Service\nCustomer: Qatest Cust\nPrice: $150.00\n\nNote: \"Qatest Cust\" isn’t in your customers - you’ll need to add them before the quote can be created.\nDid you mean \"QATEST Cust D\"?\n\nThe quote is only created when you confirm.",
    },
  ];
  const res = await runCopilot('biz-test', 'user-test', 'Yes, QATEST Cust D', history);
  assert.equal(writeCalls.length, 0, 'a "Yes" must never write by itself');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.customerName, 'QATEST Cust D');
  assert.doesNotMatch(res.reply, /didn.t quite catch that/i);
});

test('engine: bare "Yes" with no suggestion in history still clarifies (no mis-repair)', async () => {
  const res = await convo('Yes');
  assert.doesNotMatch(res.reply, /quote draft/i);
  assert.match(res.reply, /didn.t quite catch that/i);
});

// --- 2026-12-23 Jobber-gap build: draft_invoice ---------------------------
// Copilot used to refuse invoice drafting in en/fr. Now it previews a
// draft invoice for explicit confirmation, and clarifies (creating
// nothing, no preview card) when the customer or amount is missing or
// the customer match is ambiguous. convo() asserts zero DB writes.

test('engine: draft_invoice previews for an exact customer, writes nothing', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-1', name: 'Sarah' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Draft an invoice for Sarah for $200 furnace tune-up',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write before confirmation');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.previewKind, 'invoice');
  assert.ok(res.preview, 'expected an invoice preview');
  assert.equal(res.preview.customerName, 'Sarah');
  assert.equal(res.preview.price, 200);
  assert.equal(res.preview.priceSource, 'said');
  assert.match(res.reply, /invoice draft - please confirm/i);
  assert.match(res.reply, /only created when you confirm/i);
  assert.match(res.reply, /nothing is sent/i);
  assert.doesNotMatch(res.reply, /can.t create invoices/i);
});

test('engine: draft_invoice in French previews in French', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-1', name: 'Sarah Tremblay' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Prépare une facture pour Sarah Tremblay, 250 $ pour la fournaise',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write before confirmation');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.previewKind, 'invoice');
  assert.equal(res.preview?.customerName, 'Sarah Tremblay');
  assert.equal(res.preview?.price, 250);
  assert.match(res.reply, /brouillon de facture - confirmez-vous/i);
  assert.match(res.reply, /rien n.est envoyé/i);
});

test('engine: draft_invoice with no amount clarifies, no preview', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-1', name: 'Sarah' }]);
  const res = await runCopilot('biz-test', 'user-test', 'Draft an invoice for Sarah for furnace tune-up', []);
  assert.equal(writeCalls.length, 0);
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined, 'missing amount must not produce a confirmable preview');
  assert.match(res.reply, /How much should the invoice for Sarah be/i);
  assert.match(res.reply, /Nothing has been created/i);
});

test('engine: draft_invoice with no customer clarifies, no preview', async () => {
  const res = await convo('Create an invoice for $500');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined);
  assert.match(res.reply, /who is the invoice for/i);
});

test('engine: draft_invoice for an unknown customer clarifies, never guess-creates', async () => {
  const res = await convo('Draft an invoice for Nobody Here for $200 plumbing');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined);
  assert.match(res.reply, /isn.t in your customers yet/i);
  assert.match(res.reply, /Nothing has been created/i);
});

test('engine: draft_invoice with a near match asks "Did you mean", no preview', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-d', name: 'QATEST Cust D' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Draft an invoice for QATEST Cust for $150 furnace tune-up',
    []
  );
  assert.equal(writeCalls.length, 0);
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined, 'a near match must clarify, not preview');
  assert.match(res.reply, /Did you mean "QATEST Cust D"\?/);
});

test('engine: draft_invoice with duplicate exact names clarifies, no preview', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [
    { id: 'cust-1', name: 'Sarah' },
    { id: 'cust-2', name: 'Sarah' },
  ]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Draft an invoice for Sarah for $200 furnace tune-up',
    []
  );
  assert.equal(writeCalls.length, 0);
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined, 'ambiguous customer must not preview');
  assert.match(res.reply, /2 customers named "Sarah"/i);
  assert.match(res.reply, /Nothing has been created/i);
});

// --- 2026-12-24 deep test F1: name parser dropped date/province tokens ---
// "draft an invoice for QATEST Cust QC Dec24" parsed "Qatest Cust Qc"
// and clarified instead of resolving the exact stored customer. The
// exact stored name in the message now wins over token parsing.

test('engine: draft_invoice resolves exact name with trailing date token', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-qc', name: 'QATEST Cust QC Dec24' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Draft an invoice for QATEST Cust QC Dec24 for $200 furnace tune-up',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write before confirmation');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.previewKind, 'invoice');
  assert.equal(res.preview?.customerName, 'QATEST Cust QC Dec24');
  assert.equal(res.preview?.price, 200);
  assert.doesNotMatch(res.reply, /Did you mean/);
});

test('engine: draft_quote resolves exact name with trailing date token', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-qc', name: 'QATEST Cust QC Dec24' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Create a quote for QATEST Cust QC Dec24 for furnace tune-up $150',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write');
  assert.equal(res.intent, 'draft_quote');
  assert.equal(res.preview?.customerName, 'QATEST Cust QC Dec24');
  assert.match(res.reply, /QATEST Cust QC Dec24 is already in your customers/);
  assert.doesNotMatch(res.reply, /Did you mean/);
});

test('engine: draft_invoice naming two customers clarifies, no preview', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [
    { id: 'cust-1', name: 'Sarah Tremblay' },
    { id: 'cust-2', name: 'Marie Tremblay' },
  ]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Draft an invoice for Sarah Tremblay and Marie Tremblay for $200 furnace tune-up',
    []
  );
  assert.equal(writeCalls.length, 0);
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.preview, undefined, 'ambiguous customers must not preview');
  assert.match(res.reply, /more than one customer/i);
  assert.match(res.reply, /Nothing has been created/i);
});

test('engine: draft_invoice FR resolves exact name with trailing date token', async () => {
  resetWriteCalls();
  clearFixtures();
  setFixture('customer', 'findMany', [{ id: 'cust-qc', name: 'QATEST Cust QC Dec24' }]);
  const res = await runCopilot(
    'biz-test',
    'user-test',
    'Prépare une facture pour QATEST Cust QC Dec24, 250 $ pour la fournaise',
    []
  );
  assert.equal(writeCalls.length, 0, 'copilot must never write before confirmation');
  assert.equal(res.intent, 'draft_invoice');
  assert.equal(res.previewKind, 'invoice');
  assert.equal(res.preview?.customerName, 'QATEST Cust QC Dec24');
  assert.equal(res.preview?.price, 250);
  assert.match(res.reply, /brouillon de facture - confirmez-vous/i);
});
