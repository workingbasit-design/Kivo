/**
 * Regression tests for the 2026-12-03 deep-test (architect position)
 * skip-job finding:
 * - skipJob/unskipJob did a tenant-scoped read (findFirst with
 *   { id, businessId }) and then an UNSCOPED write
 *   (prisma.job.update({ where: { id } })). Job is a tenant-guarded
 *   model, so the guard fails closed: any caller would have hit
 *   TenantScopeError on every call. Both actions were also dead code
 *   (zero importers), so the breakage was latent, not live.
 * - The fix uses the standard updateMany({ where: { id, businessId } })
 *   + count-check pattern (same as expenses.ts / projects.ts).
 *
 * These tests stub prisma/auth and run the REAL guard assertion inside
 * the stubbed write - a regression throws TenantScopeError here, as in
 * prod. The stubbed `update` throws outright if ever called again.
 *
 * Run: node --test --import ./src/lib/__tests__/register-loader.mjs src/lib/__tests__/skip-job.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./register-loader.mjs', import.meta.url);
register('./skip-job-stub-loader.mjs', import.meta.url);

const { skipJob, unskipJob } = await import('@/app/actions/skip-job.ts');
const stub = await import('./skip-job-stub.mjs');

test('skipJob scopes the update by businessId (no TenantScopeError)', async () => {
  stub.resetSkipJobStub();
  const res = await skipJob('job_1');
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(stub.jobUpdateCalls.length, 1);
  assert.equal(stub.jobUpdateCalls[0].where.businessId, 'biz_1');
  assert.equal(stub.jobUpdateCalls[0].where.id, 'job_1');
  assert.ok(stub.jobUpdateCalls[0].data.skippedAt instanceof Date);
  assert.deepEqual(stub.revalidatedPaths, ['/jobs', '/schedule', '/jobs/job_1']);
});

test('skipJob on an already-skipped job returns an error without writing', async () => {
  stub.resetSkipJobStub();
  const res = await skipJob('job_2');
  assert.equal(res.error, 'Already skipped.');
  assert.equal(stub.jobUpdateCalls.length, 0);
  assert.equal(stub.revalidatedPaths.length, 0);
});

test('skipJob on an unknown job returns not-found without writing', async () => {
  stub.resetSkipJobStub();
  const res = await skipJob('job_missing');
  assert.equal(res.error, 'Job not found.');
  assert.equal(stub.jobUpdateCalls.length, 0);
});

test('skipJob when the scoped write matches 0 rows returns not-found', async () => {
  stub.resetSkipJobStub();
  const res = await skipJob('job_race');
  assert.equal(res.error, 'Job not found.');
  assert.equal(stub.jobUpdateCalls.length, 1);
  assert.equal(stub.jobUpdateCalls[0].where.businessId, 'biz_1');
});

test('unskipJob scopes the update by businessId (no TenantScopeError)', async () => {
  stub.resetSkipJobStub();
  const res = await unskipJob('job_2');
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(stub.jobUpdateCalls.length, 1);
  assert.equal(stub.jobUpdateCalls[0].where.businessId, 'biz_1');
  assert.equal(stub.jobUpdateCalls[0].where.id, 'job_2');
  assert.equal(stub.jobUpdateCalls[0].data.skippedAt, null);
  assert.deepEqual(stub.revalidatedPaths, ['/jobs', '/schedule', '/jobs/job_2']);
});

test('unskipJob on a job that was never skipped returns an error without writing', async () => {
  stub.resetSkipJobStub();
  const res = await unskipJob('job_1');
  assert.equal(res.error, 'Not skipped.');
  assert.equal(stub.jobUpdateCalls.length, 0);
});

test('unskipJob on an unknown job returns not-found without writing', async () => {
  stub.resetSkipJobStub();
  const res = await unskipJob('job_missing');
  assert.equal(res.error, 'Job not found.');
  assert.equal(stub.jobUpdateCalls.length, 0);
});
