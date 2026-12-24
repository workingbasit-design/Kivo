/**
 * Checklist auto-attach: copy the items of every checklist template the
 * business flagged `autoAttachJobs` onto a newly created job.
 *
 * One shared helper for every job-create path (job form, copilot confirm,
 * quote conversion, recurring generation, public booking, offline sync,
 * API v1) so the behaviour cannot drift between entry points.
 *
 * Tenant safety: the template query is scoped by businessId, and the job
 * itself is re-checked against businessId before anything is written, so
 * a mismatched jobId can never receive another business's templates (or
 * land this business's items on another business's job).
 *
 * Dedupe: copied rows carry `sourceTemplateId`. A template whose items
 * are already on the job (applied manually, picked through "Use as job",
 * or attached by an earlier call) is skipped, which makes retries and
 * duplicate-confirm replays idempotent. Items the user typed by hand have
 * no source template and never block an attach.
 *
 * Ordering: templates in creation order, items in template order,
 * appended after any items the job already has.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { logger } from './logger.ts';

type AutoAttachDb =
  | Pick<PrismaClient, 'job' | 'checklistTemplate' | 'jobChecklistItem'>
  | Pick<Prisma.TransactionClient, 'job' | 'checklistTemplate' | 'jobChecklistItem'>;

export interface AutoAttachResult {
  /** Templates whose items were copied by this call. */
  templates: number;
  /** Checklist rows created by this call. */
  items: number;
}

/**
 * Attach every auto-attach template of the business to the job.
 * Throws on database errors: callers that create the job inside a
 * transaction pass the transaction client so a failure rolls the whole
 * creation back (recurring generation then retries the occurrence);
 * other callers use attachAutoChecklistsBestEffort.
 */
export async function attachAutoChecklists(
  db: AutoAttachDb,
  businessId: string,
  jobId: string
): Promise<AutoAttachResult> {
  const templates = await db.checklistTemplate.findMany({
    where: { businessId, autoAttachJobs: true },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      items: { orderBy: { sortOrder: 'asc' }, select: { label: true } },
    },
  });
  const withItems = templates.filter((tpl) => tpl.items.length > 0);
  if (withItems.length === 0) return { templates: 0, items: 0 };

  // The job must belong to this business. Create paths pass a job they
  // just created for businessId; this check keeps a wrong pairing from
  // writing anything at all.
  const job = await db.job.findFirst({
    where: { id: jobId, businessId },
    select: { id: true },
  });
  if (!job) return { templates: 0, items: 0 };

  const existing = await db.jobChecklistItem.findMany({
    where: { jobId },
    select: { sourceTemplateId: true, sortOrder: true },
  });
  const alreadyApplied = new Set(
    existing
      .map((item) => item.sourceTemplateId)
      .filter((id): id is string => id != null)
  );
  let nextSortOrder =
    existing.reduce((max, item) => Math.max(max, item.sortOrder), -1) + 1;

  const rows: Array<{
    jobId: string;
    sourceTemplateId: string;
    label: string;
    done: boolean;
    sortOrder: number;
  }> = [];
  let attachedTemplates = 0;
  for (const template of withItems) {
    if (alreadyApplied.has(template.id)) continue;
    attachedTemplates += 1;
    for (const item of template.items) {
      rows.push({
        jobId,
        sourceTemplateId: template.id,
        label: item.label,
        done: false,
        sortOrder: nextSortOrder,
      });
      nextSortOrder += 1;
    }
  }
  if (rows.length === 0) return { templates: 0, items: 0 };

  await db.jobChecklistItem.createMany({ data: rows });
  return { templates: attachedTemplates, items: rows.length };
}

/**
 * Best-effort variant for create paths that are not transactional: the
 * job already exists, so an auto-attach failure must not fail the
 * creation or report an error for a job that was saved. The failure is
 * logged with the business and job ids; the user can still apply the
 * template by hand from the job page.
 */
export async function attachAutoChecklistsBestEffort(
  db: AutoAttachDb,
  businessId: string,
  jobId: string,
  context: string
): Promise<void> {
  try {
    await attachAutoChecklists(db, businessId, jobId);
  } catch (err) {
    logger.error('checklist auto-attach failed', {
      businessId,
      jobId,
      context,
      error: err,
    });
  }
}
