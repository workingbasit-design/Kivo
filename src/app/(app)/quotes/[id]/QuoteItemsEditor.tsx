'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { Pencil } from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import { Card, Button } from '@/components/kit';
import LineItemsEditor from '@/components/LineItemsEditor';
import { TaxSelect, type TaxSelection } from '../../_components/TaxSelect';
import { updateQuoteItems, type ActionResult } from '@/app/actions/quotes';
import { } from '@/components/kit';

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

/**
 * Draft-only line-item editor on the quote detail page. Posts the new items
 * (and discount) to updateQuoteItems; the server recomputes the total.
 *
 * 2026-12-09 morning QA quote-tax fix (defect 2): the editor also posts
 * the tax selection. Before this it posted no tax fields at all, so saving
 * an edit recomputed the total from the BUSINESS default and silently
 * reverted a QC-taxed quote to Ontario HST — a wrong-tax quote could not
 * be corrected without recreating it. The TaxSelect starts on the quote's
 * stored selection (or the customer-province default for legacy quotes).
 */
export default function QuoteItemsEditor({
  quoteId,
  locale,
  initial,
  initialTax,
  gstHstRegistered = false,
  taxApplies = false,
}: {
  quoteId: string;
  locale: Locale;
  initial: {
    items: { desc: string; qty: string; rate: string; cost?: string }[];
    discountType: 'PERCENT' | 'AMOUNT' | null;
    discountValue: number | null;
  };
  /** The quote's stored tax selection (detail page resolves the default). */
  initialTax: TaxSelection;
  /** M2: an unregistered business charges no tax — no control to show. */
  gstHstRegistered?: boolean;
  /**
   * The quote's total already includes stored tax (quoteTaxApplies):
   * post the stored selection back even while currently unregistered,
   * so an items edit preserves it instead of reverting to the business
   * region rate (2026-12-12 architect defect 2). The TaxSelect itself
   * still only shows while registered.
   */
  taxApplies?: boolean;
}) {
  const [state, formAction, isPending] = useActionState<ActionResult, FormData>(
    updateQuoteItems,
    {}
  );
  const [open, setOpen] = useState(false);
  const [taxSel, setTaxSel] = useState<TaxSelection>(initialTax);

  useResultToast(state, {
    success: t(locale, 't10money.quoteItemsSaved'),
  });

  return (
    <Card className="p-6">
      {!open ? (
        <Button type="button" onClick={() => setOpen(true)} variant="secondary">
          <Pencil size={13} /> {t(locale, 'quoteItems.editItems')}
        </Button>
      ) : (
        <form action={formAction} className="space-y-4">
          <input type="hidden" name="id" value={quoteId} />
          {(gstHstRegistered || taxApplies) && (
            <>
              <input type="hidden" name="taxType" value={taxSel.taxType} />
              <input type="hidden" name="taxRate" value={taxSel.taxRate} />
            </>
          )}
          <h2 className="text-sm font-bold text-ink">{t(locale, 'quoteItems.editItems')}</h2>
          <LineItemsEditor
            locale={locale}
            initialItems={initial.items}
            initialDiscount={{
              type: initial.discountType,
              value: initial.discountValue != null ? String(initial.discountValue) : '',
            }}
          />
          {gstHstRegistered && (
            <div className="min-w-0">
              <TaxSelect
                locale={locale}
                label={t(locale, 't10money.taxSelectLabel')}
                value={taxSel}
                onChange={setTaxSel}
              />
            </div>
          )}
          {state?.error && (
            <p className="text-xs font-semibold text-danger">{state.error}</p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={isPending} variant="primary">
              {isPending ? t(locale, 'quoteItems.saving') : t(locale, 'quoteItems.saveItems')}
            </Button>
            <Button
              type="button"
              onClick={() => setOpen(false)}
              variant="secondary"
            >
              {t(locale, 'quoteItems.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
