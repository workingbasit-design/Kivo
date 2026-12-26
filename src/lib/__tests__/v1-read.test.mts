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
