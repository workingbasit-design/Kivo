'use client';

import React, { useActionState, useEffect, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { Clock, ListChecks, Pencil, Plus, Trash2, AlertCircle, Briefcase } from '@/components/icons';
import {
  createChecklistTemplate,
  updateChecklistTemplate,
  deleteChecklistTemplate,
  setChecklistTemplateAutoAttach,
  type JobOpsActionResult,
} from '@/app/actions/jobops';
import { Card } from '@/components/kit';
import { jInputClass, jPrimaryBtnClass, jSecondaryBtnClass } from '@/components/jobops-classes';
import ConfirmDialog from '@/components/ConfirmDialog';
import { formatMoney } from '@/lib/money';
import { t, type Locale } from '@/lib/i18n';

export interface TemplateData {
  id: string;
  name: string;
  items: string[];
  price: number | null;
  durationMin: number | null;
  notes: string | null;
  autoAttachJobs: boolean;
}

/** Checklist-template CRUD for /settings/checklists. */
export function ChecklistTemplatesClient({
  templates,
  locale,
}: {
  templates: TemplateData[];
  locale: Locale;
}) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const active = editing && editing !== 'new' ? templates.find((x) => x.id === editing) : null;

  return (
    <div className="space-y-4">
      {templates.length === 0 && editing !== 'new' ? (
        <Card className="p-8 text-center">
          <ListChecks size={28} className="mx-auto text-line-strong mb-3" />
          <p className="text-sm font-bold text-ink">{t(locale, 'jobops.templates.empty')}</p>
          <p className="text-xs text-ink-2 mt-1 mb-4">{t(locale, 'jobops.templates.emptyHint')}</p>
          <button type="button" onClick={() => setEditing('new')} className={jPrimaryBtnClass}>
            <Plus size={14} /> {t(locale, 'jobops.templates.new')}
          </button>
        </Card>
      ) : (
        <>
          {editing === 'new' && (
            <TemplateEditor
              key="new"
              locale={locale}
              onDone={() => setEditing(null)}
            />
          )}
          {templates.map((tpl) =>
            editing === tpl.id && active ? (
              <TemplateEditor
                key={tpl.id}
                locale={locale}
                template={tpl}
                onDone={() => setEditing(null)}
              />
            ) : (
              <TemplateRow
                key={tpl.id}
                template={tpl}
                locale={locale}
                editing={editing !== null}
                onEdit={() => setEditing(tpl.id)}
              />
            )
          )}
          {templates.length > 0 && editing !== 'new' && (
            <button type="button" onClick={() => setEditing('new')} className={`${jSecondaryBtnClass} min-h-[44px]`}>
              <Plus size={14} /> {t(locale, 'jobops.templates.new')}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function TemplateRow({
  template,
  locale,
  editing,
  onEdit,
}: {
  template: TemplateData;
  locale: Locale;
  editing: boolean;
  onEdit: () => void;
}) {
  const [isPending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Local override so the switch flips instantly; the server value from
  // props wins again once revalidation lands (override cleared on error).
  const [autoAttachOverride, setAutoAttachOverride] = useState<boolean | null>(null);
  const autoAttach = autoAttachOverride ?? template.autoAttachJobs;
  const bundle = (key: string) => t(locale, `t10misc.templates.${key}`);

  const runToggleAutoAttach = () => {
    const next = !autoAttach;
    setAutoAttachOverride(next);
    setError(null);
    startTransition(async () => {
      const res = await setChecklistTemplateAutoAttach(template.id, next);
      if (res?.error) {
        setAutoAttachOverride(null);
        setError(res.error);
      }
    });
  };

  const runDelete = () => {
    setConfirming(false);
    setError(null);
    startTransition(async () => {
      const res = await deleteChecklistTemplate(template.id);
      if (res?.error) setError(res.error);
    });
  };

  return (
    <Card className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-ink flex items-center gap-2">
            <ListChecks size={14} className="text-ink-2 shrink-0" />
            <span className="truncate">{template.name}</span>
          </h3>
          <p className="text-[11px] text-ink-2 mt-1">
            {template.items.length} {t(locale, 'jobops.templates.items')}
          </p>
          {(template.price != null || template.durationMin != null) && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {template.price != null && (
                <span className="text-[11px] font-semibold text-ink bg-surface-2 rounded-lg px-2 py-0.5">
                  {formatMoney(template.price, undefined, locale === 'fr' ? 'fr' : 'en')}
                </span>
              )}
              {template.durationMin != null && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-2 bg-surface-2 rounded-lg px-2 py-0.5">
                  <Clock size={10} /> {template.durationMin} min
                </span>
              )}
            </div>
          )}
          {template.notes && (
            <p className="text-xs text-ink-2 mt-2 line-clamp-2">{template.notes}</p>
          )}
          <ul className="mt-2 space-y-1">
            {template.items.slice(0, 5).map((label, i) => (
              <li key={i} className="text-xs text-ink-2 truncate">
                {i + 1}. {label}
              </li>
            ))}
            {template.items.length > 5 && (
              <li className="text-[11px] text-ink-2">…</li>
            )}
          </ul>
          <Link
            href={`/jobs/new?template=${template.id}`}
            className="inline-flex items-center gap-1.5 min-h-[44px] text-[11px] font-bold text-ink hover:underline mt-1"
          >
            <Briefcase size={11} /> {bundle('useAsJob')}
          </Link>
          <div className="mt-1">
            <button
              type="button"
              role="switch"
              aria-checked={autoAttach}
              aria-label={`${t(locale, 'jobops.templates.autoAttach')}: ${template.name}`}
              disabled={editing || isPending}
              onClick={runToggleAutoAttach}
              className="inline-flex items-center gap-2 min-h-[44px] rounded-full pr-2 disabled:opacity-60"
            >
              <span
                aria-hidden="true"
                className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                  autoAttach ? 'bg-ok' : 'bg-line'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-surface shadow transition-transform ${
                    autoAttach ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </span>
              <span className={`text-[11px] font-bold ${autoAttach ? 'text-ok' : 'text-ink-2'}`}>
                {t(locale, 'jobops.templates.autoAttach')}
              </span>
            </button>
          </div>
          {error && <p className="text-[11px] text-danger mt-2 font-medium">{error}</p>}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onEdit}
            disabled={editing || isPending}
            title={t(locale, 'jobops.templates.edit')}
            aria-label={`${t(locale, 'jobops.templates.edit')}: ${template.name}`}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-ink-2 hover:text-ink hover:bg-surface-2 rounded-lg transition-colors"
          >
            <Pencil size={14} />
          </button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            disabled={editing || isPending}
            title={t(locale, 'jobops.templates.delete')}
            aria-label={`${t(locale, 'jobops.templates.delete')}: ${template.name}`}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-line-strong hover:text-danger hover:bg-danger-bg rounded-lg transition-colors"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        title={t(locale, 'jobops.templates.deleteTitle')}
        message={t(locale, 'jobops.templates.deleteMessage')}
        busy={isPending}
        onConfirm={runDelete}
        onClose={() => setConfirming(false)}
      />
    </Card>
  );
}

function TemplateEditor({
  template,
  locale,
  onDone,
}: {
  template?: TemplateData;
  locale: Locale;
  onDone: () => void;
}) {
  // Controlled fields (F19, 2026-12-29 tester): a failed save (e.g. a
  // price over the $10M cap) resets the form element, which wiped
  // name/price/duration/notes/items. State survives the reset; the
  // autoAttach checkbox also carries an epoch key bumped on every
  // action return so its DOM checked state re-applies from state.
  const [name, setName] = useState(template?.name ?? '');
  const [price, setPrice] = useState(
    template?.price != null ? String(template.price) : ''
  );
  const [durationMin, setDurationMin] = useState(
    template?.durationMin != null ? String(template.durationMin) : ''
  );
  const [notes, setNotes] = useState(template?.notes ?? '');
  const [items, setItems] = useState(template?.items.join('\n') ?? '');
  const [autoAttach, setAutoAttach] = useState(template?.autoAttachJobs ?? false);
  const [checkboxEpoch, setCheckboxEpoch] = useState(0);
  const action = template ? updateChecklistTemplate : createChecklistTemplate;
  const [state, formAction, isPending] = useActionState<JobOpsActionResult, FormData>(
    async (prev, formData) => {
      const result = await action(prev, formData);
      setCheckboxEpoch((n) => n + 1);
      return result;
    },
    {}
  );
  const formRef = useRef<HTMLFormElement>(null);
  const bundle = (key: string) => t(locale, `t10misc.templates.${key}`);

  useEffect(() => {
    if (state?.ok) onDone();
  }, [state, onDone]);

  return (
    <Card className="p-5 md:p-6">
      <form ref={formRef} action={formAction} className="space-y-4">
        {template && <input type="hidden" name="id" value={template.id} />}
        <div>
          <label className="block text-[11px] font-bold text-ink-2 mb-1">
            {t(locale, 'jobops.templates.name')}
          </label>
          <input
            name="name"
            required
            minLength={2}
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t(locale, 'jobops.templates.namePlaceholder')}
            className={`${jInputClass} min-h-[44px]`}
            autoFocus
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-[11px] font-bold text-ink-2 mb-1">
              {bundle('price')}
            </label>
            <input
              name="price"
              type="number"
              min={0}
              step="0.01"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder={bundle('priceHint')}
              className={jInputClass}
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-ink-2 mb-1">
              {bundle('duration')}
            </label>
            <input
              name="durationMin"
              type="number"
              min={5}
              max={1440}
              step="1"
              value={durationMin}
              onChange={(e) => setDurationMin(e.target.value)}
              placeholder={bundle('durationHint')}
              className={jInputClass}
            />
          </div>
        </div>
        <div>
          <label className="block text-[11px] font-bold text-ink-2 mb-1">
            {bundle('notes')}
          </label>
          <textarea
            name="notes"
            rows={2}
            maxLength={2000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={bundle('notesHint')}
            className={jInputClass}
          />
        </div>
        <div>
          <label className="block text-[11px] font-bold text-ink-2 mb-1">
            {t(locale, 'jobops.templates.itemsLabel')}
          </label>
          <textarea
            name="items"
            required
            rows={6}
            value={items}
            onChange={(e) => setItems(e.target.value)}
            className={`${jInputClass} font-mono text-[13px]`}
          />
          <p className="text-[11px] text-ink-2 mt-1">{t(locale, 'jobops.templates.itemsHint')}</p>
        </div>
        <label className="flex items-start gap-3 min-h-[44px] cursor-pointer">
          <input
            key={`autoAttach-${checkboxEpoch}`}
            type="checkbox"
            name="autoAttachJobs"
            checked={autoAttach}
            onChange={(e) => setAutoAttach(e.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 accent-ink"
          />
          <span>
            <span className="block text-xs font-bold text-ink">
              {t(locale, 'jobops.templates.autoAttach')}
            </span>
            <span className="block text-[11px] text-ink-2 mt-0.5">
              {t(locale, 'jobops.templates.autoAttachHint')}
            </span>
          </span>
        </label>
        {state?.error && (
          <div className="flex items-start gap-2 bg-danger-bg border border-danger/30 text-danger text-xs font-medium rounded-xl px-3 py-2.5">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span>{state.error}</span>
          </div>
        )}
        <div className="flex gap-2">
          <button type="submit" disabled={isPending} className={`${jPrimaryBtnClass} min-h-[44px] justify-center`}>
            {isPending
              ? '…'
              : template
                ? t(locale, 'jobops.templates.save')
                : t(locale, 'jobops.templates.create')}
          </button>
          <button type="button" onClick={onDone} className={`${jSecondaryBtnClass} min-h-[44px]`}>
            {t(locale, 'jobops.templates.cancel')}
          </button>
        </div>
      </form>
    </Card>
  );
}
