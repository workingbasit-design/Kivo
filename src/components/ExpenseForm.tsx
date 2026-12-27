'use client';

import React, { useActionState, useEffect, useRef, useState } from 'react';
import { Receipt, X } from '@/components/icons';
import { toast } from 'sonner';
import {
  createExpense,
  updateExpense,
  type ExpenseResult,
} from '@/app/actions/expenses';
import {
  Button,
  Card,
  Input,
  Select,
  Textarea,
} from '@/components/kit';
import { EXPENSE_CATEGORIES } from '@/lib/expenses';
import { formatDateShort, toISODateLocal } from '@/lib/utils';
import { t, type Locale } from '@/lib/i18n';

export interface ExpenseFormJob {
  id: string;
  title: string;
  date: string; // ISO
}

export interface ExpenseFormInitial {
  id: string;
  description: string;
  amount: number;
  category: string;
  spentAt: string; // YYYY-MM-DD
  jobId: string | null;
  note: string | null;
  receiptUrl: string | null;
}

/** Shared create/edit form for standalone expense tracking. */
export default function ExpenseForm({
  locale,
  jobs,
  initial,
}: {
  locale: Locale;
  jobs: ExpenseFormJob[];
  initial?: ExpenseFormInitial;
}) {
  const T = (k: string) => t(locale, `expenses.${k}` as never);
  const isEdit = !!initial;

  // Architect audit F10 (2026-12-21): category/job are controlled selects,
  // but React's post-action form reset reverts controlled select DOM to
  // its first option (MATERIALS / unlinked) while state keeps the chosen
  // value, so an error retry or a second edit-save silently changed them.
  // Epoch-key remount on every action return, same pattern as
  // SettingsForm (27e73d6a).
  const [selectEpoch, setSelectEpoch] = useState(0);
  const [receiptName, setReceiptName] = useState<string | null>(null);
  const [state, formAction, isPending] = useActionState<ExpenseResult | null, FormData>(
    async (_prev: ExpenseResult | null, fd: FormData) => {
      const result = isEdit
        ? await updateExpense(initial.id, fd)
        : await createExpense(fd);
      setSelectEpoch((n) => n + 1);
      // Architect F10 residual (2026-12-24): the post-action form reset
      // clears the receipt file input, but the displayed filename
      // state survived, so the form claimed a receipt was attached
      // while a resubmit silently sent none. Clear the displayed name
      // whenever the reset drops the file: any error return, and an
      // edit-mode success (create-mode success already clears it with
      // the rapid-entry field reset below).
      if (!result.ok || isEdit) setReceiptName(null);
      return result;
    },
    null
  );
  // Controlled fields: useActionState resets the form element when the
  // action returns an error, wiping uncontrolled (defaultValue) inputs.
  // State survives, so a fixable error never costs the user their typing.
  const [description, setDescription] = useState(initial?.description ?? '');
  const [amount, setAmount] = useState(initial ? String(initial.amount) : '');
  const [spentAt, setSpentAt] = useState(
    initial?.spentAt ?? toISODateLocal(new Date())
  );
  const [category, setCategory] = useState(initial?.category ?? 'MATERIALS');
  const [jobId, setJobId] = useState(initial?.jobId ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [removeReceipt, setRemoveReceipt] = useState(false);
  // 2026-12-21 leg B: create stays on /expenses/new with fields cleared
  // (rapid entry) and only a transient toast confirmed the save - QA
  // (and a user looking away) saw a silent blank form. Keep a
  // persistent in-form confirmation until the next submit.
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const seen = useRef<ExpenseResult | null | undefined>(undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!state || seen.current === state) return;
    seen.current = state;
    if (state.ok) {
      toast.success(T(isEdit ? 'updated' : 'created'));
      /* eslint-disable react-hooks/set-state-in-effect -- confirmation
         banner + clearing controlled fields after a successful save is
         syncing local state to the completed server action, once per
         result (guarded by `seen`). */
      setSavedNotice(T(isEdit ? 'updated' : 'created'));
      // Create mode stays on the page for rapid entry: clear the form so the
      // just-saved values cannot be re-submitted as a duplicate expense.
      if (!isEdit) {
        formRef.current?.reset();
        setDescription('');
        setAmount('');
        setSpentAt(toISODateLocal(new Date()));
        setCategory('MATERIALS');
        setJobId('');
        setNote('');
        setReceiptName(null);
      }
      /* eslint-enable react-hooks/set-state-in-effect */
    }
    // Error returns render inline below (errorMessage), not as a
    // toast: the 2026-12-27 live verify of the amount cap found the
    // rejection silent on the page - a transient toast is gone (or
    // missed) before the user reads why nothing saved, while the
    // part/equipment/checklist forms all show a persistent sentence.
  }, [state, isEdit, T]);

  // Persistent in-form error sentence for every failure shape the
  // action returns: validation carries a full i18n errorKey
  // (jobops.errors.*, en/fr), the rest map by error code.
  const errorMessage = (() => {
    if (!state || state.ok) return null;
    if (state.error === 'validation' && state.errorKey) {
      return t(locale, state.errorKey as never);
    }
    const map: Record<string, string> = {
      rateLimited: 'errors.tooManyRequests',
      notFound: 'errors.notFound',
      jobNotFound: 'errors.notFound',
      receiptBadType: 'expenses.errors.receiptBadType',
      receiptBadContent: 'expenses.errors.receiptBadContent',
      receiptTooLarge: 'expenses.errors.receiptTooLarge',
      uploadFailed: 'expenses.errors.uploadFailed',
      notConfigured: 'expenses.errors.uploadFailed',
      deleteFailed: 'errors.uploadFailed',
    };
    const key = map[state.error ?? ''] ?? 'errors.uploadFailed';
    return key.startsWith('expenses.')
      ? T(key.slice(9))
      : t(locale, key as never);
  })();


  return (
    <form
      ref={formRef}
      action={formAction}
      onSubmit={() => setSavedNotice(null)}
      className="space-y-5"
    >
      {savedNotice && (
        <div
          role="status"
          className="rounded-xl border border-ok/30 bg-ok-bg px-4 py-3 text-sm font-medium text-ok"
        >
          {savedNotice}
        </div>
      )}
      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-line bg-danger-bg px-4 py-3 text-sm font-medium text-danger"
        >
          {errorMessage}
        </div>
      )}
      <Card className="p-5 md:p-6 space-y-5">
        <Input
          label={T('description')}
          name="description"
          required
          maxLength={200}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={T('descriptionPlaceholder')}
        />

        <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
          <Input
            label={T('amount')}
            name="amount"
            type="number"
            required
            min="0.01"
            step="0.01"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00"
          />
          <Input
            label={T('date')}
            name="spentAt"
            type="date"
            required
            value={spentAt}
            onChange={(e) => setSpentAt(e.target.value)}
          />
        </div>

        <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
          <Select
            key={`category-${selectEpoch}`}
            label={T('category')}
            name="category"
            required
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            options={EXPENSE_CATEGORIES.map((c) => ({
              value: c,
              label: T(`categories.${c}`),
            }))}
          />
          <Select
            key={`jobId-${selectEpoch}`}
            label={T('job')}
            name="jobId"
            value={jobId}
            onChange={(e) => setJobId(e.target.value)}
            options={[
              { value: '', label: T('noJob') },
              ...jobs.map((j) => ({
                value: j.id,
                label: `${j.title} - ${formatDateShort(j.date, locale)}`,
              })),
            ]}
          />
        </div>

        <Textarea
          label={T('note')}
          name="note"
          rows={3}
          maxLength={1000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={T('notePlaceholder')}
        />

        <div className="field">
          <span>{T('receipt')}</span>
          {initial?.receiptUrl && !removeReceipt ? (
            <div className="flex items-center gap-3 rounded-xl border border-line bg-surface-2 p-3">
              {/* B12: receipts are private blobs - served through the
                  tenant-scoped route, never via a public Blob URL. */}
              <img
                src={`/api/expenses/receipt/${initial.id}`}
                alt={T('receipt')}
                className="h-16 w-16 rounded-lg object-cover border border-line"
              />
              <div className="flex-1 min-w-0">
                <a
                  href={`/api/expenses/receipt/${initial.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm font-semibold text-ink hover:underline"
                >
                  {T('receiptView')}
                </a>
                <p className="text-xs text-ink-2">{T('receiptHint')}</p>
              </div>
              <button
                type="button"
                onClick={() => setRemoveReceipt(true)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl text-ink-2 hover:bg-line"
                aria-label={T('receiptRemove')}
              >
                <X size={18} />
              </button>
            </div>
          ) : (
            <label className="flex items-center gap-3 rounded-xl border-2 border-dashed border-line bg-surface-2 p-4 cursor-pointer hover:border-line-strong transition-colors">
              <Receipt size={20} className="text-ink-2 shrink-0" />
              <div className="flex-1 min-w-0">
                <span className="text-sm font-semibold text-ink">
                  {receiptName ?? T('receipt')}
                </span>
                <p className="text-xs text-ink-2">{T('receiptHint')}</p>
              </div>
              <input
                ref={fileRef}
                type="file"
                name="receipt"
                accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                className="sr-only"
                onChange={(e) => setReceiptName(e.target.files?.[0]?.name ?? null)}
              />
            </label>
          )}
          {removeReceipt && <input type="hidden" name="removeReceipt" value="1" />}
        </div>
      </Card>

      <div className="flex gap-3">
        <Button
          variant="primary"
          type="submit"
          disabled={isPending}
          className="disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {T(isEdit ? 'update' : 'create')}
        </Button>
        <Button href="/expenses" variant="secondary">
          {T('back')}
        </Button>
      </div>
    </form>
  );
}
