/**
 * v1 read completion (2026-12-26 Jobber AI-connectors gap build):
 * GET /api/v1/quotes and /api/v1/leads join customers/jobs/invoices
 * so an integration or assistant can read the pipeline. Parsing is
 * unit-tested; route wiring (auth, read scope, tenant scope, status
 * validation) is pinned by source checks in the repo style.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseV1Limit, parseV1Status } from '../v1-read.ts';
import { LEAD_STATUSES as LEAD_WRITE_STATUSES, QUOTE_STATUSES } from '../validations.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const readRel = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

test('parseV1Limit defaults and clamps', () => {
  assert.equal(parseV1Limit(null), 50);
  assert.equal(parseV1Limit('garbage'), 50);
  assert.equal(parseV1Limit('0'), 1);
  assert.equal(parseV1Limit('500'), 100);
  assert.equal(parseV1Limit('25'), 25);
});

test('parseV1Status accepts known, rejects unknown, none means no filter', () => {
  const allowed = ['DRAFT', 'SENT', 'APPROVED', 'DECLINED'] as const;
  assert.equal(parseV1Status(null, allowed), undefined);
  assert.equal(parseV1Status('', allowed), undefined);
  assert.equal(parseV1Status('sent', allowed), 'SENT');
  assert.equal(parseV1Status('PAID', allowed), null);
});

for (const [name, rel, model] of [
  ['quotes', 'src/app/api/v1/quotes/route.ts', 'prisma.quote.findMany'],
  ['leads', 'src/app/api/v1/leads/route.ts', 'prisma.lead.findMany'],
] as const) {
  test(`GET /api/v1/${name} requires read scope and tenant-scopes`, () => {
    const src = readRel(rel);
    assert.match(src, /authenticateV1Request/);
    assert.match(src, /hasScope\(auth\.key, 'read'\)/);
    assert.ok(src.includes(model), `${name} route queries ${model}`);
    assert.match(src, /businessId: auth\.key\.businessId/);
    assert.match(src, /parseV1Status/);
    assert.doesNotMatch(src, /export async function POST/);
  });
}

test('quotes serialize total in dollars, not raw cents', () => {
  const src = readRel('src/app/api/v1/quotes/route.ts');
  assert.match(src, /centsToDollars\(totalCents\)/);
});

test('v1 leads status list derives from LEAD_STATUSES plus EXPIRED (DECLINED included)', () => {
  // 2026-12-27 architect: the hand-copied list omitted DECLINED, so
  // ?status=DECLINED returned 422 and declined leads were unfilterable.
  const src = readRel('src/app/api/v1/leads/route.ts');
  assert.match(src, /import \{ LEAD_STATUSES as LEAD_WRITE_STATUSES \} from '@\/lib\/validations';/);
  assert.match(src, /const LEAD_STATUSES = \[\.\.\.LEAD_WRITE_STATUSES, 'EXPIRED'\] as const;/);
  assert.doesNotMatch(src, /const LEAD_STATUSES = \['NEW'/, 'no hand-copied status list');
  // The derived list really contains DECLINED and EXPIRED.
  const derived = [...LEAD_WRITE_STATUSES, 'EXPIRED'] as const;
  assert.ok(derived.includes('DECLINED'));
  assert.equal(parseV1Status('DECLINED', derived), 'DECLINED');
  assert.equal(parseV1Status('EXPIRED', derived), 'EXPIRED');
});

test('v1 quotes status list derives from QUOTE_STATUSES', () => {
  const src = readRel('src/app/api/v1/quotes/route.ts');
  assert.match(src, /import \{ QUOTE_STATUSES \} from '@\/lib\/validations';/);
  assert.doesNotMatch(src, /const QUOTE_STATUSES = \[/, 'no hand-copied status list');
  for (const status of QUOTE_STATUSES) {
    assert.equal(parseV1Status(status, QUOTE_STATUSES), status);
  }
});
