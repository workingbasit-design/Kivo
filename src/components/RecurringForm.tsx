'use client';

import React, { useActionState, useEffect, useRef, useState } from 'react';
import { AlertCircle, Save } from '@/components/icons';
import { toast } from 'sonner';
import { Button, Input, Select, Textarea } from '@/components/kit';
import { toISODateLocal } from '@/lib/utils';
import { currencySymbol, formatMoney } from '@/lib/money';
import { RECURRING_FREQUENCIES } from '@/lib/validations';
import { t, type Locale } from '@/lib/i18n';
import { useResolvedLocale } from '@/hooks/useResolvedLocale';
import type { RecurringActionResult } from '@/app/actions/recurring';

export interface RecurringFormCustomer {
  id: string;
  name: string;
}

export interface RecurringFormService {
  id: string;
  name: string;
  price: number;
}

export interface RecurringFormInitial {
  id?: string;
  title?: string;
  customerId?: string;
  frequency?: string;
  startDate?: string; // YYYY-MM-DD
  time?: string | null;
  address?: string | null;
  price?: number;
  notes?: string | null;
  invoiceSchedule?: string;
  invoiceDayOfMonth?: number | null;
}

/**
 * Shared create/edit form for a recurring job plan. Pick a customer, a
 * service from the price book (fills the price), how often it repeats,
 * and when the first run happens.
 */
export default function RecurringForm({
  customers,
  services,
  initial,
  action,
  submitLabel,
  currency,
  locale: localeProp,
}: {
  customers: RecurringFormCustomer[];
  services: RecurringFormService[];
  initial?: RecurringFormInitial;
  action: (_prev: RecurringActionResult, formData: FormData) => Promise<RecurringActionResult>;
  submitLabel: string;
  currency?: string;
  /** Optional - falls back to the resolved locale (LocaleProvider /
   *  `kivo-locale` cookie via useResolvedLocale) so pages that don't
   *  pass it still render in the user's language. */
  locale?: Locale;
}) {
  // Architect audit F7 (2026-12-21): every field below is CONTROLLED and
  // the selects carry an epoch key bumped in this wrapper on every action
  // return (success redirects, so in practice the error path). React
  // resets the form element when the action returns: uncontrolled inputs
  // wiped to blank/first-customer/MONTHLY (retyping just the title then
  // saved against the wrong customer) and the controlled schedule select
  // reverted to NONE in the DOM, so a resubmit dropped invoice
  // scheduling. Controlled state + epoch remount keeps DOM == state.
  const [selectEpoch, setSelectEpoch] = useState(0);
  const [state, formAction, isPending] = useActionState(
    async (prev: RecurringActionResult, formData: FormData) => {
      const result = await action(prev, formData);
      setSelectEpoch((n) => n + 1);
      return result;
    },
    {}
  );
  // Locale: an explicit prop wins, otherwise the resolved locale (SSR-safe
  // via useSyncExternalStore — the old lazy useState cookie read rendered
  // 'en' during SSR and 'fr' on hydration, React #418, 2026-11-05).
  const resolvedLocale = useResolvedLocale();
  const locale = localeProp ?? resolvedLocale;
  const toastedFor = useRef<RecurringActionResult | null>(null);
  const T = (k: string) => t(locale, `t10work.${k}`);
  const jobsL = (k: string) => t(locale, `jobs.${k}`);
  const [price, setPrice] = useState<string>(initial?.price != null ? String(initial.price) : '');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [customerId, setCustomerId] = useState(
    initial?.customerId ?? customers[0]?.id ?? ''
  );
  const [frequency, setFrequency] = useState(initial?.frequency ?? 'MONTHLY');
  const [startDate, setStartDate] = useState(
    initial?.startDate ?? toISODateLocal(new Date())
  );
  const [serviceId, setServiceId] = useState('');
  const [time, setTime] = useState(initial?.time ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');
  const [notes, setNotes] = useState(initial?.notes ?? '');
  // Slice 8: schedule fields are CONTROLLED (batch-2 lesson — useActionState
  // resets the form element on an action return, wiping uncontrolled inputs;
  // the day input's visibility also depends on the schedule value).
  const [schedule, setSchedule] = useState<string>(initial?.invoiceSchedule ?? 'NONE');
  const [day, setDay] = useState<string>(
    initial?.invoiceDayOfMonth != null ? String(initial.invoiceDayOfMonth) : ''
  );

  const freqLabel = (f: string) =>
    f === 'WEEKLY' ? T('freqWeekly') : f === 'BIWEEKLY' ? T('freqBiweekly') : f === 'MONTHLY' ? T('freqMonthly') : f;

  const handleServicePick = (serviceId: string) => {
    if (!serviceId) return;
    const svc = services.find((s) => s.id === serviceId);
    if (svc) setPrice(String(svc.price));
  };

  useEffect(() => {
    if (state && toastedFor.current !== state) {
      toastedFor.current = state;
      if (state.ok) toast.success(t(locale, 't10work.recurFormSaved'));
      else if (state.error) toast.error(state.error);
    }
  }, [state, locale]);

  return (
    <form action={formAction} className="space-y-5">
      {initial?.id && <input type="hidden" name="id" value={initial.id} />}

      <Input
        label={T('recurFormTitleLabel')}
        name="title"
        required
        autoFocus
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={T('recurFormTitlePlaceholder')}
        maxLength={200}
      />

      <Select
        key={`customerId-${selectEpoch}`}
        label={jobsL('customer')}
        name="customerId"
        required
        value={customerId}
        onChange={(e) => setCustomerId(e.target.value)}
        options={customers.map((c) => ({ value: c.id, label: c.name }))}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Select
          key={`frequency-${selectEpoch}`}
          label={T('recurFormFrequency')}
          hint={T('recurFormFrequencyHint')}
          name="frequency"
          required
          value={frequency}
          onChange={(e) => setFrequency(e.target.value)}
          options={RECURRING_FREQUENCIES.map((f) => ({ value: f, label: freqLabel(f) }))}
        />

        <Input
          label={initial?.id ? T('recurFormNextRun') : T('recurFormFirstRun')}
          hint={T('recurFormRunHint')}
          type="date"
          name="startDate"
          required
          value={startDate}
          onChange={(e) => setStartDate(e.target.value)}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Select
          key={`service-${selectEpoch}`}
          label={T('recurFormService')}
          hint={T('recurFormServiceHint')}
          value={serviceId}
          onChange={(e) => {
            setServiceId(e.target.value);
            handleServicePick(e.target.value);
          }}
          options={[
            { value: '', label: T('recurFormServicePick') },
            ...services.map((s) => ({
              value: s.id,
              label: `${s.name} - ${formatMoney(s.price, currency)}`,
            })),
          ]}
        />

        <Input
          label={T('recurFormPrice').replace('{symbol}', currencySymbol(currency))}
          type="text"
          inputMode="decimal"
          pattern="[0-9]*\.?[0-9]*"
          name="price"
          required
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          placeholder={T('recurFormPricePlaceholder')}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Select
          key={`invoiceSchedule-${selectEpoch}`}
          label={T('recurFormInvoiceSchedule')}
          hint={T('recurFormInvoiceScheduleHint')}
          name="invoiceSchedule"
          value={schedule}
          onChange={(e) => setSchedule(e.target.value)}
          options={[
            { value: 'NONE', label: T('recurSchedNone') },
            { value: 'PER_VISIT', label: T('recurSchedPerVisit') },
            { value: 'MONTHLY', label: T('recurSchedMonthly') },
          ]}
        />

        {schedule === 'MONTHLY' && (
          <Input
            label={T('recurFormInvoiceDay')}
            hint={T('recurFormInvoiceDayHint')}
            type="number"
            inputMode="numeric"
            min={1}
            max={28}
            name="invoiceDayOfMonth"
            required
            value={day}
            onChange={(e) => setDay(e.target.value)}
            placeholder="15"
          />
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label={jobsL('time')}
          type="text"
          name="time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          placeholder="10:00 AM"
          maxLength={30}
        />

        <Input
          label={jobsL('address')}
          type="text"
          name="address"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder={T('recurFormAddressPlaceholder')}
          maxLength={500}
        />
      </div>

      <Textarea
        label={`${jobsL('notes')} (${T('formOptional')})`}
        name="notes"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        rows={3}
        maxLength={2000}
        placeholder={T('recurFormNotesPlaceholder')}
      />

      {state.error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-4 py-3">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          {state.error}
        </div>
      )}

      <Button type="submit" variant="primary" disabled={isPending}>
        <Save size={14} />
        {isPending ? t(locale, 'common.saving') : submitLabel}
      </Button>
    </form>
  );
}
