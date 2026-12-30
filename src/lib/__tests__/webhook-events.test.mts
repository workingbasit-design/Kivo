/**
 * Outbound webhook event expansion (2026-12-25 Jobber gap build):
 * quote.created/sent/approved, lead.created, job.updated,
 * customer.updated, invoice.updated join the original six.
 *
 * Registry behaviour is imported directly; emitter wiring at the real
 * mutation points is pinned with source-pattern checks in the repo's
 * readFileSync style (server actions need a session + DB, so the emit
 * call, its tenant businessId argument, payload keys, and best-effort
 * try/catch are asserted in source). The client card's local catalog
 * copy must stay identical to the server registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WEBHOOK_EVENTS } from '@/lib/webhooks.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const readRel = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

const NEW_EVENTS = [
  'quote.created',
  'quote.sent',
  'quote.approved',
  'lead.created',
  'job.updated',
  'customer.updated',
  'invoice.updated',
] as const;

test('registry holds the original six plus the seven new events, no dupes', () => {
  assert.equal(WEBHOOK_EVENTS.length, 14);
  assert.equal(new Set(WEBHOOK_EVENTS).size, 14);
  for (const e of NEW_EVENTS) assert.ok(WEBHOOK_EVENTS.includes(e), e);
  for (const e of [
    'job.created',
    'job.completed',
    'invoice.created',
    'invoice.paid',
    'customer.created',
    'payment.recorded',
  ] as const) {
    assert.ok(WEBHOOK_EVENTS.includes(e), e);
  }
});

test('client catalog copy matches the server registry exactly', () => {
  const card = readRel('src/components/WebhooksCard.tsx');
  const block = card.slice(card.indexOf('const WEBHOOK_EVENTS'), card.indexOf('] as const;'));
  const listed = [...block.matchAll(/'([a-z]+\.[a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(listed, [...WEBHOOK_EVENTS]);
});

test('endpoint validation derives from the registry (new events subscribable)', () => {
  const route = readRel('src/app/api/integrations/webhooks/route.ts');
  assert.ok(route.includes('WEBHOOK_EVENTS'));
  assert.ok(route.includes('(WEBHOOK_EVENTS as readonly string[]).includes(e)'));
});

/** [file, emit call fragment, payload keys that must follow it] */
const EMITTERS: Array<[string, string, string[]]> = [
  ['src/app/actions/quotes.ts', "emitWebhookEvent(businessId, 'quote.created'", ['quote_id:', 'number:', 'customer_id:', 'status:', 'total:']],
  ['src/app/actions/quotes.ts', "status === 'SENT' ? 'quote.sent' : status === 'APPROVED' ? 'quote.approved' : 'quote.declined'", ['quote_id:', 'total:']],
  ['src/app/actions/quotes.ts', "emitWebhookEvent(businessId, 'quote.sent'", ['quote_id:', "status: 'SENT'"]],
  ['src/app/actions/quotes.ts', "decision === 'APPROVED' ? 'quote.approved' : 'quote.declined'", ['quote_id:', 'status: decision']],
  ['src/app/actions/leads.ts', "emitWebhookEvent(businessId, 'lead.created'", ['lead_id:', 'name', 'source:', 'status']],
  ['src/app/actions/directory.ts', "emitWebhookEvent(lead.businessId, 'lead.created'", ['lead_id:', "source: 'Directory'"]],
  ['src/app/actions/customer-requests.ts', "emitWebhookEvent(business.id, 'lead.created'", ['lead_id:', "source: 'Directory'"]],
  ['src/app/actions/customers.ts', "emitWebhookEvent(businessId, 'customer.updated'", ['customer_id:', 'name']],
  ['src/app/actions/invoices.ts', "emitWebhookEvent(businessId, 'invoice.updated'", ['invoice_id:', 'number:', 'status', 'total:']],
];

test('every new event is emitted at its real mutation point, tenant-scoped', () => {
  for (const [file, call, keys] of EMITTERS) {
    const src = readRel(file);
    const at = src.indexOf(call);
    assert.ok(at >= 0, `${file} must contain ${call}`);
    const payload = src.slice(at, at + 500);
    for (const k of keys) assert.ok(payload.includes(k), `${file} ${call} payload needs ${k}`);
  }
  // job.updated: full edit, status change, and reschedule all emit.
  const jobs = readRel('src/app/actions/jobs.ts');
  assert.equal(jobs.split("emitWebhookEvent(businessId, 'job.updated'").length - 1, 3);
  // invoice.updated: manual status change and void both emit.
  const invoices = readRel('src/app/actions/invoices.ts');
  assert.equal(invoices.split("emitWebhookEvent(businessId, 'invoice.updated'").length - 1, 2);
  assert.ok(invoices.includes("status: 'VOID'"));
});

test('emitters are best-effort: dynamic import inside try, failure logged', () => {
  for (const file of [
    'src/app/actions/quotes.ts',
    'src/app/actions/leads.ts',
    'src/app/actions/directory.ts',
    'src/app/actions/customer-requests.ts',
    'src/app/actions/jobs.ts',
    'src/app/actions/customers.ts',
    'src/app/actions/invoices.ts',
  ]) {
    const src = readRel(file);
    assert.ok(src.includes("await import('@/lib/webhooks')"), file);
    assert.ok(/webhook failed/.test(src), `${file} logs webhook failures instead of throwing`);
  }
  // emitWebhookEvent itself never throws (fan-out cannot fail the action).
  const lib = readRel('src/lib/webhooks.ts');
  assert.match(lib, /export async function emitWebhookEvent\([\s\S]*?catch \{\s*return 0;/);
});
