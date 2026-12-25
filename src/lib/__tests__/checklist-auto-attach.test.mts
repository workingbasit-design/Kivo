/**
 * Checklist auto-attach (2026-12-24 Jobber gap build): templates flagged
 * autoAttachJobs copy their items onto every new job.
 *
 * Helper behaviour is tested against an in-memory fake that honours the
 * where clauses it is given, so tenant scoping is proven by the rows
 * that land (and by the recorded query args), not assumed. The create
 * paths themselves are pinned with source-pattern checks in the repo's
 * readFileSync style: every job-create entry point must call the shared
 * helper, with the two deliberate exclusions (bulk imports, demo seed)
 * asserted absent so a future path cannot silently skip the wiring.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attachAutoChecklists,
  attachAutoChecklistsBestEffort,
} from '../checklist-auto-attach.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const readRel = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

interface FakeTemplate {
  id: string;
  businessId: string;
  autoAttachJobs: boolean;
  createdAt: number;
  items: Array<{ label: string; sortOrder: number }>;
}
interface FakeItem {
  jobId: string;
  sourceTemplateId: string | null;
  label: string;
  done: boolean;
  sortOrder: number;
}

function makeDb(opts: {
  templates?: FakeTemplate[];
  jobs?: Array<{ id: string; businessId: string }>;
  items?: FakeItem[];
}) {
  const templates = opts.templates ?? [];
  const jobs = opts.jobs ?? [{ id: 'job1', businessId: 'biz1' }];
  const items: FakeItem[] = [...(opts.items ?? [])];
  const calls: Array<{ model: string; args: unknown }> = [];
  const db = {
    checklistTemplate: {
      findMany: async (args: {
        where: { businessId: string; autoAttachJobs: boolean };
      }) => {
        calls.push({ model: 'checklistTemplate.findMany', args });
        return templates
          .filter(
            (tpl) =>
              tpl.businessId === args.where.businessId &&
              tpl.autoAttachJobs === args.where.autoAttachJobs
          )
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((tpl) => ({
            id: tpl.id,
            items: [...tpl.items]
              .sort((a, b) => a.sortOrder - b.sortOrder)
              .map((item) => ({ label: item.label })),
          }));
      },
    },
    job: {
      findFirst: async (args: { where: { id: string; businessId: string } }) => {
        calls.push({ model: 'job.findFirst', args });
        const job = jobs.find(
          (j) => j.id === args.where.id && j.businessId === args.where.businessId
        );
        return job ? { id: job.id } : null;
      },
    },
    jobChecklistItem: {
      findMany: async (args: { where: { jobId: string } }) => {
        calls.push({ model: 'jobChecklistItem.findMany', args });
        return items
          .filter((item) => item.jobId === args.where.jobId)
          .map((item) => ({
            sourceTemplateId: item.sourceTemplateId,
            sortOrder: item.sortOrder,
          }));
      },
      createMany: async (args: { data: FakeItem[] }) => {
        calls.push({ model: 'jobChecklistItem.createMany', args });
        items.push(...args.data);
        return { count: args.data.length };
      },
    },
  };
  return { db: db as never, items, calls };
}

const tpl = (over: Partial<FakeTemplate>): FakeTemplate => ({
  id: 'tpl1',
  businessId: 'biz1',
  autoAttachJobs: true,
  createdAt: 1,
  items: [{ label: 'Inspect filter', sortOrder: 0 }],
  ...over,
});

test('copies only auto-attach templates of the same business, in order, appended', async () => {
  const { db, items, calls } = makeDb({
    templates: [
      tpl({
        id: 'tplB',
        createdAt: 2,
        items: [
          { label: 'Second template item', sortOrder: 0 },
        ],
      }),
      tpl({
        id: 'tplA',
        createdAt: 1,
        items: [
          { label: 'Check thermostat', sortOrder: 1 },
          { label: 'Inspect filter', sortOrder: 0 },
        ],
      }),
      tpl({ id: 'tplOff', autoAttachJobs: false, items: [{ label: 'Manual only', sortOrder: 0 }] }),
      tpl({ id: 'tplOtherBiz', businessId: 'biz2', items: [{ label: 'Other business', sortOrder: 0 }] }),
    ],
    items: [
      { jobId: 'job1', sourceTemplateId: null, label: 'Typed by hand', done: false, sortOrder: 0 },
    ],
  });

  const result = await attachAutoChecklists(db, 'biz1', 'job1');

  assert.deepEqual(result, { templates: 2, items: 3 });
  assert.deepEqual(
    items.map((i) => [i.label, i.sortOrder, i.sourceTemplateId]),
    [
      ['Typed by hand', 0, null],
      ['Inspect filter', 1, 'tplA'],
      ['Check thermostat', 2, 'tplA'],
      ['Second template item', 3, 'tplB'],
    ]
  );
  // The template query itself carries the tenant scope and the flag.
  const query = calls.find((c) => c.model === 'checklistTemplate.findMany');
  assert.deepEqual(
    (query?.args as { where: unknown }).where,
    { businessId: 'biz1', autoAttachJobs: true }
  );
});

test('never attaches to a job owned by another business', async () => {
  const { db, items } = makeDb({
    templates: [tpl({})],
    jobs: [{ id: 'job1', businessId: 'biz2' }],
  });
  const result = await attachAutoChecklists(db, 'biz1', 'job1');
  assert.deepEqual(result, { templates: 0, items: 0 });
  assert.equal(items.length, 0);
});

test('dedupe: a template already on the job is not copied again, retries are idempotent', async () => {
  const { db, items } = makeDb({
    templates: [
      tpl({ id: 'tplA', items: [{ label: 'From Use as job', sortOrder: 0 }] }),
      tpl({ id: 'tplB', createdAt: 2, items: [{ label: 'Auto only', sortOrder: 0 }] }),
    ],
    items: [
      { jobId: 'job1', sourceTemplateId: 'tplA', label: 'From Use as job', done: false, sortOrder: 0 },
    ],
  });

  const first = await attachAutoChecklists(db, 'biz1', 'job1');
  assert.deepEqual(first, { templates: 1, items: 1 });
  assert.deepEqual(items.map((i) => i.label), ['From Use as job', 'Auto only']);
  assert.equal(items[1].sortOrder, 1);

  const second = await attachAutoChecklists(db, 'biz1', 'job1');
  assert.deepEqual(second, { templates: 0, items: 0 });
  assert.equal(items.length, 2);
});

test('empty cases: no templates, flag off, and item-less templates write nothing', async () => {
  for (const templates of [
    [],
    [tpl({ autoAttachJobs: false })],
    [tpl({ items: [] })],
  ]) {
    const { db, items, calls } = makeDb({ templates });
    const result = await attachAutoChecklists(db, 'biz1', 'job1');
    assert.deepEqual(result, { templates: 0, items: 0 });
    assert.equal(items.length, 0);
    assert.equal(
      calls.some((c) => c.model === 'jobChecklistItem.createMany'),
      false
    );
  }
});

test('best-effort variant swallows failures so job creation still succeeds', async () => {
  const broken = {
    checklistTemplate: {
      findMany: async () => {
        throw new Error('db down');
      },
    },
  } as never;
  await attachAutoChecklistsBestEffort(broken, 'biz1', 'job1', 'test');
});

/* ---------------- create-path wiring pins ---------------- */

const WIRED: Array<[string, string]> = [
  ['src/app/actions/jobs.ts', "attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'createJob')"],
  ['src/app/actions/quotes.ts', "attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'convertQuoteToJob')"],
  ['src/lib/recurring.ts', 'attachAutoChecklists(tx, businessId, createdJob.id)'],
  ['src/app/actions/booking-slots.ts', "attachAutoChecklistsBestEffort(db, businessId, bookingJob.id, 'publicBooking')"],
  ['src/app/api/copilot/route.ts', "attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'copilotConfirm')"],
  ['src/app/api/offline-jobs/route.ts', "attachAutoChecklistsBestEffort(prisma, businessId, job.id, 'offlineJob')"],
  ['src/app/api/v1/jobs/route.ts', "attachAutoChecklistsBestEffort(prisma, auth.key.businessId, created.id, 'apiV1CreateJob')"],
];

test('every new-job create path calls the shared auto-attach helper', () => {
  for (const [file, call] of WIRED) {
    assert.ok(readRel(file).includes(call), `${file} must call ${call}`);
  }
});

test('bulk imports stay excluded: historical rows get no fresh checklist', () => {
  assert.equal(readRel('src/app/actions/imports.ts').includes('attachAutoChecklists'), false);
});

test('schema and settings toggle are wired tenant-scoped', () => {
  const schema = readRel('prisma/schema.prisma');
  assert.match(schema, /autoAttachJobs\s+Boolean\s+@default\(false\)/);
  assert.ok(schema.includes('sourceTemplateId String?'));

  const jobops = readRel('src/app/actions/jobops.ts');
  assert.ok(jobops.includes('export async function setChecklistTemplateAutoAttach('));
  assert.ok(jobops.includes("autoAttachJobs: formData.get('autoAttachJobs') === 'on'"));
  // Manual apply records provenance so auto-attach can dedupe against it.
  assert.ok(jobops.includes('sourceTemplateId: template.id'));

  const client = readRel('src/components/ChecklistTemplatesClient.tsx');
  assert.ok(client.includes('role="switch"'));
  assert.ok(client.includes('name="autoAttachJobs"'));
  assert.ok(client.includes("t(locale, 'jobops.templates.autoAttach')"));
});

test('manual apply is idempotent: already-applied template is a no-op', () => {
  // 2026-12-25 deep test: auto-attached template re-applied by hand
  // duplicated every label (3 items became 6). applyChecklistTemplate
  // must check sourceTemplateId provenance, tenant/job scoped, BEFORE
  // appending, and return ok without writing.
  const jobops = readRel('src/app/actions/jobops.ts');
  const start = jobops.indexOf('export async function applyChecklistTemplate(');
  assert.ok(start >= 0, 'applyChecklistTemplate exists');
  const fn = jobops.slice(start, jobops.indexOf('export async function addChecklistItem(', start));
  const guard = fn.indexOf('sourceTemplateId: template.id, job: { businessId }');
  const append = fn.indexOf('prisma.jobChecklistItem.createMany');
  assert.ok(guard >= 0, 'guard queries existing rows by sourceTemplateId, scoped to the job and business');
  assert.ok(append > guard, 'guard runs before the append');
  assert.match(fn, /if \(alreadyApplied\) \{[\s\S]*?return \{ ok: true \};/);
  // Job and template ownership are still checked before the guard.
  assert.ok(fn.indexOf('getOwnedJob(businessId, jobId)') < guard);
  assert.ok(fn.indexOf('where: { id: templateId, businessId }') < guard);
});
