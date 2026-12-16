'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import React, { useActionState, useEffect, useRef, useState } from 'react';
import { Send, CheckCircle2, XCircle, Undo2, Trash2, Briefcase, AlertCircle, Mail } from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import {
  updateQuoteStatus,
  sendQuoteEmail,
  convertQuoteToJob,
  deleteQuote,
  type ActionResult,
} from '@/app/actions/quotes';

import ConfirmDialog from '@/components/ConfirmDialog';
import { clearLastOpenedRecord } from '@/lib/continue-candidate';
import { cn } from '@/lib/utils';
import { Button } from '@/components/kit';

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

const TRANSITIONS: Record<string, { key: string; status: string; icon: React.ReactNode; primary?: boolean }[]> = {
  DRAFT: [{ key: 'quoteMarkSent', status: 'SENT', icon: <Send size={14} />, primary: true }],
  SENT: [
    { key: 'quoteApprove', status: 'APPROVED', icon: <CheckCircle2 size={14} />, primary: true },
    { key: 'quoteDecline', status: 'DECLINED', icon: <XCircle size={14} /> },
    { key: 'quoteBackToDraft', status: 'DRAFT', icon: <Undo2 size={14} /> },
  ],
  DECLINED: [{ key: 'quoteReopen', status: 'DRAFT', icon: <Undo2 size={14} /> }],
  APPROVED: [],
};

const STATUS_TOAST_KEY: Record<string, string> = {
  SENT: 't10money.quoteSent',
  APPROVED: 't10money.quoteApproved',
  DECLINED: 't10money.quoteDeclined',
  DRAFT: 't10money.quoteDraft',
};

function StatusForm({
  id,
  target,
  locale,
}: {
  id: string;
  target: { key: string; status: string; icon: React.ReactNode; primary?: boolean };
  locale: Locale;
}) {
  const [state, action, isPending] = useActionState<ActionResult, FormData>(
    updateQuoteStatus,
    {}
  );
  useResultToast(state, {
    success: t(locale, STATUS_TOAST_KEY[target.status] ?? 't10money.invoiceUpdated'),
  });
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="status" value={target.status} />
      <Button
        type="submit"
        disabled={isPending}
        variant={target.primary ? 'primary' : 'secondary'}
      >
        {target.icon} {isPending ? t(locale, 't10money.quoteSaving') : t(locale, `t10money.${target.key}`)}
      </Button>
    </form>
  );
}

export default function QuoteActions({
  id,
  status,
  locale = 'en',
  convertedJobId = null,
}: {
  id: string;
  status: string;
  locale?: Locale;
  convertedJobId?: string | null;
}) {
  const [emailState, emailAction, emailPending] = useActionState<ActionResult, FormData>(
    sendQuoteEmail,
    {}
  );
  const [convertState, convertAction, convertPending] = useActionState<ActionResult, FormData>(
    convertQuoteToJob,
    {}
  );
  const router = useRouter();
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // sendQuoteEmail toasts honestly on both success and failure (the failure
  // message tells the pro exactly what to do: add a customer email, or that
  // RESEND_API_KEY is missing).
  useResultToast(emailState, {
    success: t(locale, 't10money.quoteEmailSent'),
  });
  // convertQuoteToJob redirects to the new job page on success, so it
  // only toasts on failure. Delete is a direct call (deleteQuote
  // returns { ok: true }; see the confirm handler below).
  useResultToast(convertState, {});

  const transitions = TRANSITIONS[status] ?? [];
  const error = emailState?.error || convertState?.error;

  return (
    <div className="space-y-3">
      {error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {transitions.map((tr) => (
          <StatusForm key={tr.status} id={id} target={tr} locale={locale} />
        ))}

        {(status === 'DRAFT' || status === 'SENT') && (
          <form action={emailAction}>
            <input type="hidden" name="id" value={id} />
            <Button
              type="submit"
              disabled={emailPending}
              variant="secondary"
              title={t(locale, 't10money.quoteEmailHint')}
            >
              <Mail size={14} />
              {emailPending
                ? t(locale, 't10money.quoteSending')
                : t(locale, 't10money.quoteEmailButton')}
            </Button>
          </form>
        )}

        {/* 2026-10-19 QA: an already-converted quote must not offer a second
            conversion — link to the existing job instead. */}
        {status === 'APPROVED' && convertedJobId && (
          <Link
            href={`/jobs/${convertedJobId}`}
            className="inline-flex items-center gap-1.5 min-h-[44px] px-4 rounded-xl bg-asphalt text-hero-ink text-xs font-bold"
          >
            <Briefcase size={14} />
            {t(locale, 't10money.quoteConvertedViewJob')}
          </Link>
        )}

        {status === 'APPROVED' && !convertedJobId && (
          <form action={convertAction}>
            <input type="hidden" name="id" value={id} />
            <Button type="submit" disabled={convertPending} variant="primary">
              <Briefcase size={14} />
              {convertPending ? t(locale, 't10money.quoteConverting') : t(locale, 't10money.quoteConvert')}
            </Button>
          </form>
        )}
      </div>

      {status !== 'APPROVED' && (
        <div>
          <button
            type="button"
            onClick={() => setConfirmingDelete(true)}
            className="min-h-[44px] text-xs font-semibold text-danger hover:text-danger inline-flex items-center gap-1.5"
          >
            <Trash2 size={13} /> {t(locale, 't10money.quoteDelete')}
          </button>
          <ConfirmDialog
            open={confirmingDelete}
            locale={locale}
            title={t(locale, 't10money.quoteDeleteTitle')}
            message={t(locale, 't10money.quoteDeleteMsg')}
            busy={deletePending}
            error={deleteError}
            onConfirm={async () => {
              if (deletePending) return;
              setDeletePending(true);
              setDeleteError(null);
              const fd = new FormData();
              fd.append('id', id);
              try {
                const result = await deleteQuote({} as ActionResult, fd);
                if (result?.error) {
                  setDeletePending(false);
                  setDeleteError(result.error);
                } else {
                  // Never leave the Continue card pointing at this
                  // deleted quote.
                  clearLastOpenedRecord(id);
                  setConfirmingDelete(false);
                  router.push('/quotes');
                }
              } catch {
                setDeletePending(false);
                setDeleteError(t(locale, 't10money.quoteDeleteFailed'));
              }
            }}
            onClose={() => {
              if (!deletePending) {
                setConfirmingDelete(false);
                setDeleteError(null);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
