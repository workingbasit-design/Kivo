'use client';

import React, { useActionState, useEffect, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, AlertCircle, Check } from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import {
  createQuoteAddon,
  updateQuoteAddon,
  deleteQuoteAddon,
  type ActionResult,
} from '@/app/actions/quotes';
import { formatMoney } from '@/lib/money';

/**
 * Fires a toast exactly once per server-action result. Minimal inline
 * replacement for the removed useActionToast helper.
 */
function useResultToast<T extends { ok?: boolean; error?: string }>(
  state: T | undefined,
  messages: { success?: string; error?: string }
) {
  const seen = useRef<T | undefined>(undefined);
  useEffect(() => {
    if (!state || seen.current === state) return;
    seen.current = state;
    if (state.ok && messages.success) {
      toast.success(messages.success);
    } else if (state.error) {
      toast.error(messages.error ?? state.error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
}

export interface AddonRow {
  id: string;
  title: string;
  price: number;
  selected: boolean;
}

export interface QuoteAddonsStrings {
  title: string;
  hint: string;
  add: string;
  nameLabel: string;
  priceLabel: string;
  edit: string;
  save: string;
  cancel: string;
  delete: string;
  deleteConfirm: string;
  empty: string;
  locked: string;
  errorInvalid: string;
}

/**
 * Owner UI for quote add-ons: add / edit / delete optional extras the
 * client can toggle on the public quote page. Locked once the quote is
 * approved (approved quotes are records).
 */
export default function QuoteAddons({
  quoteId,
  status,
  addons,
  currency,
  strings: s,
  locale = 'en',
}: {
  quoteId: string;
  status: string;
  addons: AddonRow[];
  currency: string;
  strings: QuoteAddonsStrings;
  locale?: Locale;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  // Controlled fields (P3-4): useActionState resets uncontrolled inputs
  // on an error return, wiping the typed title/price.
  const [addTitle, setAddTitle] = useState('');
  const [addPrice, setAddPrice] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editPrice, setEditPrice] = useState('');
  // Wrap the server actions so editors close on success right in the
  // submission handler (user-initiated) instead of syncing via effects.
  const [createState, createAction, createPending] = useActionState<ActionResult, FormData>(
    async (prev, formData) => {
      const result = await createQuoteAddon(prev, formData);
      if (result?.ok) { setShowAdd(false); setAddTitle(''); setAddPrice(''); }
      return result;
    },
    {}
  );
  const [updateState, updateAction, updatePending] = useActionState<ActionResult, FormData>(
    async (prev, formData) => {
      const result = await updateQuoteAddon(prev, formData);
      if (result?.ok) setEditingId(null);
      return result;
    },
    {}
  );
  const [deleteState, deleteAction, deletePending] = useActionState<ActionResult, FormData>(
    async (prev, formData) => {
      const result = await deleteQuoteAddon(prev, formData);
      if (result?.ok) setConfirmingDeleteId(null);
      return result;
    },
    {}
  );
  // (Editor tidy-up now happens in the action wrappers above.)

  useResultToast(createState, {
    success: t(locale, 't10money.addonSaved'),
  });
  useResultToast(updateState, {
    success: t(locale, 't10money.addonSaved'),
  });
  useResultToast(deleteState, {
    success: t(locale, 't10money.addonDeleted'),
  });

  // (Editor tidy-up now happens in the action wrappers above.)

  const locked = status === 'APPROVED';
  const error = createState?.error || updateState?.error || deleteState?.error;

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-bold text-ink">{s.title}</h3>
        <p className="text-xs text-graphite mt-0.5">{s.hint}</p>
      </div>

      {error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {locked && (
        <p className="text-xs text-graphite bg-surface-2 border border-smoke rounded-xl px-3 py-2.5">
          {s.locked}
        </p>
      )}

      {addons.length === 0 ? (
        <p className="text-xs text-graphite">{s.empty}</p>
      ) : (
        <ul className="space-y-2">
          {addons.map((a) => (
            <li
              key={a.id}
              className="flex items-center justify-between gap-3 border border-smoke rounded-xl px-3 py-2.5"
            >
              {editingId === a.id && !locked ? (
                <form action={updateAction} className="flex-1 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="id" value={a.id} />
                  <label className="flex-1 min-w-[140px]">
                    <span className="text-[11px] font-semibold text-graphite">{s.nameLabel}</span>
                    <input
                      name="title"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      required
                      maxLength={200}
                      className="mt-1 w-full rounded-lg border border-smoke px-3 py-2.5 min-h-[44px] text-sm focus:border-asphalt focus:outline-none"
                    />
                  </label>
                  <label className="w-28">
                    <span className="text-[11px] font-semibold text-graphite">{s.priceLabel}</span>
                    <input
                      name="price"
                      type="text"
                      inputMode="decimal"
                      pattern="[0-9]*\.?[0-9]*"
                      value={editPrice}
                      onChange={(e) => setEditPrice(e.target.value)}
                      required
                      className="mt-1 w-full rounded-lg border border-smoke px-3 py-2.5 min-h-[44px] text-sm focus:border-asphalt focus:outline-none"
                    />
                  </label>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="submit"
                      disabled={updatePending}
                      className="min-h-[44px] inline-flex items-center gap-1 text-xs font-bold text-ok hover:text-ok px-2"
                    >
                      <Check size={13} /> {s.save}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="min-h-[44px] text-xs font-semibold text-graphite hover:text-ink px-2"
                    >
                      {s.cancel}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-semibold text-ink truncate">{a.title}</span>
                    {a.selected && (
                      <span className="shrink-0 text-[10px] font-bold text-ok bg-ok-bg border border-line rounded-full px-2 py-0.5">
                        ✓
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="text-sm font-bold text-ink mr-1">
                      +{formatMoney(a.price, currency)}
                    </span>
                    {!locked && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(a.id);
                            setEditTitle(a.title);
                            setEditPrice(String(a.price));
                            setConfirmingDeleteId(null);
                          }}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-graphite hover:bg-smoke hover:text-ink"
                          aria-label={`${s.edit} ${a.title}`}
                        >
                          <Pencil size={13} />
                        </button>
                        {confirmingDeleteId === a.id ? (
                          <span className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span className="font-medium text-ink-2">{s.deleteConfirm}</span>
                            <form action={deleteAction} className="inline">
                              <input type="hidden" name="id" value={a.id} />
                              <button
                                type="submit"
                                disabled={deletePending}
                                className="min-h-[44px] font-bold text-hero-ink bg-danger hover:bg-danger disabled:opacity-60 px-3 rounded-lg"
                              >
                                {s.delete}
                              </button>
                            </form>
                            <button
                              type="button"
                              onClick={() => setConfirmingDeleteId(null)}
                              className="min-h-[44px] font-semibold text-graphite hover:text-ink px-2"
                            >
                              {s.cancel}
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmingDeleteId(a.id);
                              setEditingId(null);
                            }}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-graphite hover:bg-danger-bg hover:text-danger"
                            aria-label={`${s.delete} ${a.title}`}
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {!locked && (
        <div>
          {!showAdd ? (
            <button
              type="button"
              onClick={() => setShowAdd(true)}
              className="min-h-[44px] inline-flex items-center gap-1.5 text-xs font-bold text-ink hover:underline"
            >
              <Plus size={14} /> {s.add}
            </button>
          ) : (
            <form
              action={createAction}
              className="border border-smoke rounded-xl p-3.5 space-y-3 bg-paper"
            >
              <input type="hidden" name="quoteId" value={quoteId} />
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-3">
                <label>
                  <span className="text-[11px] font-semibold text-graphite">{s.nameLabel}</span>
                  <input
                    name="title"
                    value={addTitle}
                    onChange={(e) => setAddTitle(e.target.value)}
                    required
                    maxLength={200}
                    placeholder={s.nameLabel}
                    className="mt-1 w-full rounded-lg border border-smoke bg-surface px-3 py-2.5 min-h-[44px] text-sm focus:border-asphalt focus:outline-none"
                  />
                </label>
                <label>
                  <span className="text-[11px] font-semibold text-graphite">{s.priceLabel}</span>
                  <input
                    name="price"
                    type="text"
                    inputMode="decimal"
                    pattern="[0-9]*\.?[0-9]*"
                    value={addPrice}
                    onChange={(e) => setAddPrice(e.target.value)}
                    required
                    placeholder="0.00"
                    className="mt-1 w-full rounded-lg border border-smoke bg-surface px-3 py-2.5 min-h-[44px] text-sm focus:border-asphalt focus:outline-none"
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={createPending}
                  className="min-h-[44px] inline-flex items-center gap-1.5 bg-asphalt hover:bg-hero-2 disabled:opacity-60 text-hero-ink px-4 rounded-xl font-semibold text-xs transition-colors"
                >
                  <Plus size={13} /> {createPending ? '…' : s.add}
                </button>
                <button
                  type="button"
                  onClick={() => setShowAdd(false)}
                  className="min-h-[44px] text-xs font-semibold text-graphite hover:text-ink px-3"
                >
                  {s.cancel}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
