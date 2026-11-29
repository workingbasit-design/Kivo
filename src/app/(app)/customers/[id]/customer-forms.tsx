'use client';

import React, { useActionState, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, Archive, ArchiveRestore, CheckCircle2, Pencil, Trash2, X } from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import {
  updateCustomer,
  deleteCustomer,
  archiveCustomer,
  unarchiveCustomer,
  type ActionResult,
} from '@/app/actions/customers';
import ConfirmDialog from '@/components/ConfirmDialog';
import { formatRecordCounts } from '@/lib/record-counts';
import AddressAutocomplete from '@/components/AddressAutocomplete';
import { CA_PROVINCES } from '@/lib/tax';
import { Button, Input, Select, Textarea } from '@/components/kit';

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

export type CustomerFormData = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  province: string | null;
  postalCode: string | null;
  notes: string | null;
  tags: string | null;
};

export function EditCustomerForm({
  customer,
  locale = 'en',
}: {
  customer: CustomerFormData;
  locale?: Locale;
}) {
  const [editing, setEditing] = useState(false);
  // D4 (2026-11-29 deep test): every field is CONTROLLED, same trap as
  // the new-customer form - a failed save reset the form element and the
  // user's edits reverted to the saved values. State is (re)seeded from
  // the customer prop each time editing starts, so reopening the form
  // after a save shows the fresh values, not stale state.
  const [nameValue, setNameValue] = useState(customer.name);
  const [phoneValue, setPhoneValue] = useState(customer.phone ?? '');
  const [emailValue, setEmailValue] = useState(customer.email ?? '');
  const [addressValue, setAddressValue] = useState(customer.address ?? '');
  const [provinceValue, setProvinceValue] = useState(customer.province ?? '');
  const [postalCodeValue, setPostalCodeValue] = useState(customer.postalCode ?? '');
  const [notesValue, setNotesValue] = useState(customer.notes ?? '');
  const [tagsValue, setTagsValue] = useState(customer.tags ?? '');
  const startEditing = () => {
    setNameValue(customer.name);
    setPhoneValue(customer.phone ?? '');
    setEmailValue(customer.email ?? '');
    setAddressValue(customer.address ?? '');
    setProvinceValue(customer.province ?? '');
    setPostalCodeValue(customer.postalCode ?? '');
    setNotesValue(customer.notes ?? '');
    setTagsValue(customer.tags ?? '');
    setEditing(true);
  };
  // Wrap the server action so a successful save also exits editing mode.
  // (Leaving the form open with a "saved" banner forced a manual cancel -
  // found 2026-10-06.) setState here runs in the action's async context,
  // not inside an effect, so no cascading-render lint issue.
  const [state, formAction, isPending] = useActionState(async (prev: ActionResult, formData: FormData) => {
    const result = await updateCustomer(prev, formData);
    if (result?.ok) setEditing(false);
    return result;
  }, {});

  useResultToast(state, {
    success: t(locale, 't10money.customerSaved'),
  });

  if (!editing) {
    return (
      <Button variant="secondary" sm onClick={startEditing}>
        <Pencil size={14} /> Edit
      </Button>
    );
  }

  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="id" value={customer.id} />

      <Input label="Name *" name="name" required value={nameValue} onChange={(e) => setNameValue(e.target.value)} />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Phone"
          hint="e.g. +1 416 555 0100"
          name="phone"
          type="tel"
          value={phoneValue}
          onChange={(e) => setPhoneValue(e.target.value)}
        />
        <Input
          label="Email"
          name="email"
          type="email"
          value={emailValue}
          onChange={(e) => setEmailValue(e.target.value)}
          placeholder="customer@example.com"
        />
      </div>

      <label className="field">
        <span>Address</span>
        <AddressAutocomplete
          name="address"
          rows={2}
          value={addressValue}
          onChange={setAddressValue}
          className="input"
        />
      </label>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Select
          label="Province"
          name="province"
          value={provinceValue}
          onChange={(e) => setProvinceValue(e.target.value)}
          options={[
            { value: '', label: '-' },
            ...CA_PROVINCES.map((p) => ({ value: p.code, label: p.name })),
          ]}
        />
        <Input
          label="Postal code"
          hint="e.g. M5V 2T6"
          name="postalCode"
          value={postalCodeValue}
          onChange={(e) => setPostalCodeValue(e.target.value)}
          maxLength={7}
        />
      </div>

      <Textarea label="Notes" name="notes" rows={3} value={notesValue} onChange={(e) => setNotesValue(e.target.value)} />

      <Input
        label="Tags"
        hint="Comma-separated, e.g. vip, senior"
        name="tags"
        value={tagsValue}
        onChange={(e) => setTagsValue(e.target.value)}
        maxLength={400}
      />

      {state?.error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{state.error}</span>
        </div>
      )}
      {state?.ok && (
        <div className="flex items-start gap-2 bg-ok-bg border border-line text-ok text-xs font-medium rounded-xl px-3 py-2.5">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
          <span>{t(locale, 't10money.customerSaved')}</span>
        </div>
      )}

      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={isPending}>
          {isPending ? t(locale, 't10money.custEditSaving') : t(locale, 't10money.custEditSaveChanges')}
        </Button>
        <Button type="button" variant="secondary" onClick={() => setEditing(false)}>
          <X size={14} /> {t(locale, 't10money.custEditCancel')}
        </Button>
      </div>
    </form>
  );
}

export function DeleteCustomerButton({
  customerId,
  customerName,
  archived = false,
  recordCounts,
  locale = 'en',
}: {
  customerId: string;
  customerName: string;
  archived?: boolean;
  /**
   * Real linked-record counts (Prisma _count) from the detail page.
   * 2026-11-05: the dialog copy used to key ONLY on `archived`, so every
   * archived customer got the "no jobs, invoices, or quotes on file"
   * promise — then the server refused whenever voided/converted/expired
   * records existed, and the failure looked like a broken button. The copy
   * now keys on the counts, and the confirm is disabled when the server
   * is guaranteed to refuse (the guard itself is unchanged).
   */
  recordCounts?: { jobs: number; invoices: number; quotes: number };
  locale?: Locale;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  // Delete is a DIRECT call (not useActionState): useActionState 500'd
  // with React #441 for this action on production (Nov 20 deep test, D-5:
  // the confirm closed, the page crashed, and the customer was never
  // deleted). Same pattern as voidPayment / invoice delete.
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // deleteCustomer returns { ok: true } on success (no redirect); the
  // caller navigates. The error is ALSO rendered inside the dialog
  // (morning QA 2026-10-15): it used to appear behind the open overlay,
  // making "Yes, delete" look dead.

  const totalRecords =
    (recordCounts?.jobs ?? 0) + (recordCounts?.invoices ?? 0) + (recordCounts?.quotes ?? 0);
  const blocked = archived && totalRecords > 0;
  const message = blocked
    ? t(locale, 't10money.custDeleteMsgBlocked')
        .replace('{name}', customerName)
        .replace('{counts}', formatRecordCounts(recordCounts ?? { jobs: 0, invoices: 0, quotes: 0 }, locale))
    : (archived
        ? t(locale, 't10money.custDeleteMsgArchived')
        : t(locale, 't10money.custDeleteMsg')
      ).replace('{name}', customerName);

  return (
    <>
      <Button variant="danger" sm onClick={() => setConfirming(true)}>
        <Trash2 size={14} /> {t(locale, 't10money.custDelete')}
      </Button>
      <ConfirmDialog
        open={confirming}
        locale={locale}
        title={t(locale, 't10money.custDelete')}
        message={message}
        confirmDisabled={blocked}
        busy={deletePending}
        error={deleteError}
        onConfirm={async () => {
          if (deletePending || blocked) return;
          setDeletePending(true);
          setDeleteError(null);
          const fd = new FormData();
          fd.append('id', customerId);
          try {
            const result = await deleteCustomer({} as ActionResult, fd);
            setDeletePending(false);
            if (result?.error) {
              setDeleteError(result.error);
            } else {
              setConfirming(false);
              toast.success(t(locale, 't10money.customerDeleted'));
              router.push('/customers');
            }
          } catch {
            // Network / server failure: never leave the dialog stuck on
            // "Working…"; the error stays in the dialog.
            setDeletePending(false);
            setDeleteError('Could not delete this customer. Please try again.');
          }
        }}
        onClose={() => !deletePending && setConfirming(false)}
      />
    </>
  );
}

/**
 * Archive / restore a customer (morning QA 2026-10-15). The archiveCustomer
 * server action existed with no UI, so customers could never be archived —
 * and deleteCustomer refuses non-archived customers, making delete a
 * dead end. This wires the existing actions up.
 */
export function ArchiveCustomerButton({
  customerId,
  archived,
  locale = 'en',
}: {
  customerId: string;
  archived: boolean;
  locale?: Locale;
}) {
  const [state, formAction, isPending] = useActionState(
    archived ? unarchiveCustomer : archiveCustomer,
    {}
  );

  useResultToast(state, {
    success: t(locale, archived ? 't10money.custRestored' : 't10money.custArchived'),
  });

  return (
    <form action={formAction} className="inline-flex items-center gap-2">
      <input type="hidden" name="id" value={customerId} />
      <Button type="submit" variant="secondary" sm disabled={isPending}>
        {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
        {isPending
          ? t(locale, archived ? 't10money.custRestoring' : 't10money.custArchiving')
          : t(locale, archived ? 't10money.custRestore' : 't10money.custArchive')}
      </Button>
      {state?.error && <span className="text-xs text-danger">{state.error}</span>}
    </form>
  );
}
