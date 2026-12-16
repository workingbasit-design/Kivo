'use client';

import React, { useState, useTransition } from 'react';
import Link from 'next/link';
import { Pause, Play, Pencil, Trash2 } from '@/components/icons';
import { toggleRecurringActive, deleteRecurring } from '@/app/actions/recurring';
import ConfirmDialog from '@/components/ConfirmDialog';
import { t, type Locale } from '@/lib/i18n';

/**
 * Pause/resume, edit and delete buttons for one recurring job plan.
 * Delete asks for confirmation first; generated jobs are kept.
 */
export default function RecurringRowActions({
  id,
  active,
  locale,
}: {
  id: string;
  active: boolean;
  locale: Locale;
}) {
  const T = (k: string) => t(locale, `t10work.${k}`);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const run = (fn: () => Promise<{ error?: string }>) => {
    setError(null);
    startTransition(async () => {
      const res = await fn();
      if (res.error) setError(res.error);
    });
  };

  const runDelete = () => {
    setConfirming(false);
    run(() => deleteRecurring(id));
  };

  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        disabled={isPending}
        onClick={() => run(() => toggleRecurringActive(id))}
        title={active ? T('recurPausePlan') : T('recurResumePlan')}
        aria-label={active ? T('recurPausePlan') : T('recurResumePlan')}
        className="p-2 rounded-lg text-ink-2 hover:bg-surface-2 hover:text-ink transition-colors disabled:opacity-50"
      >
        {active ? <Pause size={15} /> : <Play size={15} />}
      </button>
      <Link
        href={`/recurring/${id}/edit`}
        title={T('recurEditPlan')}
        aria-label={T('recurEditPlan')}
        className="p-2 rounded-lg text-ink-2 hover:bg-surface-2 hover:text-ink transition-colors"
      >
        <Pencil size={15} />
      </Link>
      <button
        type="button"
        disabled={isPending}
        onClick={() => setConfirming(true)}
        title={T('recurDeletePlan')}
        aria-label={T('recurDeletePlanAria')}
        className="p-2 rounded-lg text-ink-2 hover:bg-danger-bg hover:text-danger transition-colors disabled:opacity-50"
      >
        <Trash2 size={15} />
      </button>
      {error && <span className="text-[11px] text-danger font-medium ml-1">{error}</span>}
      <ConfirmDialog
        open={confirming}
        locale={locale}
        title={T('recurDeleteTitle')}
        message={T('recurDeleteMsg')}
        confirmLabel={T('recurDeleteConfirm')}
        cancelLabel={T('recurDeleteKeep')}
        busy={isPending}
        onConfirm={runDelete}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
