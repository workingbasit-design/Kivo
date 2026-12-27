'use client';

import { useActionState, useEffect, useState } from 'react';
import { CalendarCheck, CheckCircle2, Clock, Phone } from '@/components/icons';
import { t, type Locale } from '@/lib/i18n';
import { getBookingSlots, submitBookingWithTime, type SlotsResult } from '@/app/actions/booking-slots';
import { HONEYPOT_FIELD, FORM_STARTED_FIELD } from '@/lib/bot-check';
import { Button, Input, Select, Textarea } from '@/components/kit';
import { formatMoney } from '@/lib/money';
import AddressAutocomplete from '@/components/AddressAutocomplete';
import { toISODateLocal } from '@/lib/utils';

const initialState = { error: undefined as string | undefined, ok: undefined as boolean | undefined };

export interface BookingSlotStrings {
  preferredTime: string;
  loadingSlots: string;
  slotsError: string;
  dayClosed: string;
  hoursNotSetNote: string;
  someUnscheduledNote: string;
  noSlotsLeft: string;
}

export default function BookingForm({
  slug,
  services,
  businessPhone,
  currency,
  hoursSummary,
  strings,
  locale = 'en',
}: {
  slug: string;
  services: { id: string; name: string; price: number }[];
  businessPhone: string | null;
  currency?: string;
  hoursSummary: string | null;
  strings: BookingSlotStrings;
  locale?: Locale;
}) {
  const [state, formAction, pending] = useActionState(submitBookingWithTime, initialState);
  // One key per form render: double-submits / retries carry the same key and
  // the server creates exactly one customer + one job for it.
  const [idempotencyKey] = useState(() => crypto.randomUUID());

  // F17 (2026-12-28): every customer-typed field is controlled. React
  // resets the form element when the action returns, so uncontrolled
  // name/phone/notes wiped on any server error (a typo'd phone lost
  // the whole request) and the service select reverted to General.
  // Date and slot were already state; address joins them so the
  // hidden field can never desync from what the customer sees.
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [notes, setNotes] = useState('');
  const [date, setDate] = useState('');
  const [selectedTime, setSelectedTime] = useState('');
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsResult, setSlotsResult] = useState<SlotsResult | null>(null);

  // Bot protection: hidden timestamp set when the form first renders; the
  // server rejects impossibly fast submissions and filled honeypots.
  // (Lazy initializer - the component already uses non-deterministic lazy
  // init for the idempotency key above.)
  const [formStartedAt] = useState(() => String(Date.now()));

  // Local calendar day, not UTC: in the evening UTC is already
  // tomorrow in Canada, which blocked same-day booking slots.
  const today = toISODateLocal(new Date());

  const L = (path: string) => t(locale, path);

  // Date -> available slots. The server re-validates the chosen slot at
  // confirm time, so a stale pick can never double-book.
  // Reset slot state during render when the date/business changes
  // (render-phase adjustment), so the effect below only fetches.
  const [prevSlotKey, setPrevSlotKey] = useState<string | null>(null);
  const slotKey = `${slug}|${date}`;
  if (prevSlotKey !== slotKey) {
    setPrevSlotKey(slotKey);
    setSelectedTime('');
    setSlotsResult(null);
    setSlotsLoading(/^\d{4}-\d{2}-\d{2}$/.test(date) && date >= today);
  }
  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) return;
    let cancelled = false;
    getBookingSlots(slug, date)
      .then((res) => {
        if (!cancelled) setSlotsResult(res);
      })
      .catch(() => {
        if (!cancelled)
          setSlotsResult({
            slots: [],
            closed: false,
            hoursNotSet: false,
            unscheduledCount: 0,
            error: strings.slotsError,
          });
      })
      .finally(() => {
        if (!cancelled) setSlotsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [date, slug, today, strings.slotsError]);

  if (state.ok) {
    return (
      <div className="bg-surface rounded-2xl border border-line shadow-sm p-8 text-center">
        <div className="w-14 h-14 rounded-2xl bg-ok-bg text-ok flex items-center justify-center mx-auto mb-4">
          <CheckCircle2 size={28} />
        </div>
        <h2 className="text-lg font-bold text-ink mb-1">{L('t10money.bookingFormReceived')}</h2>
        <p className="text-sm text-ink-2 max-w-sm mx-auto">
          {L('t10money.bookingFormThanks')}
        </p>
        {businessPhone && (
          <a
            href={`tel:${businessPhone.replace(/\s/g, '')}`}
            className="mt-5 min-h-[44px] inline-flex items-center gap-2 text-sm font-semibold text-ink"
          >
            <Phone size={15} /> {L('t10money.bookingFormCallUs').replace('{phone}', businessPhone)}
          </a>
        )}
      </div>
    );
  }

  const showSlots = !slotsLoading && slotsResult && !slotsResult.closed && !slotsResult.hoursNotSet && !slotsResult.error;
  const availableCount = showSlots ? slotsResult.slots.filter((s) => s.available).length : 0;

  return (
    <form action={formAction} className="bg-surface rounded-2xl border border-line shadow-sm p-6 space-y-4">
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <input type="hidden" name="time" value={selectedTime} />
      {/* Honeypot: invisible to humans (off-screen + aria-hidden); bots that
          fill it are rejected server-side. */}
      <div
        aria-hidden="true"
        className="absolute -left-[9999px] top-auto h-px w-px overflow-hidden"
      >
        <label htmlFor="bk-website">Website</label>
        <input
          id="bk-website"
          name={HONEYPOT_FIELD}
          type="text"
          tabIndex={-1}
          autoComplete="off"
          defaultValue=""
        />
      </div>
      <input type="hidden" name={FORM_STARTED_FIELD} value={formStartedAt} />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label={L('t10money.bookingFormYourName')}
          name="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          minLength={2}
          maxLength={100}
          placeholder={L('t10money.bookingFormNamePlaceholder')}
          autoComplete="name"
        />
        <Input
          label={L('t10money.bookingFormPhone')}
          name="phone"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          required
          maxLength={25}
          placeholder={L('t10money.bookingFormPhonePlaceholder')}
          autoComplete="tel"
          inputMode="tel"
        />
      </div>

      <div className="field">
        <span>{L('t10money.bookingFormAddress')}</span>
        <AddressAutocomplete name="address" value={address} onChange={setAddress} rows={2} maxLength={500} placeholder={L('t10money.bookingFormAddressPlaceholder')} className="input" />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label={L('t10money.bookingFormDate')}
          name="date"
          type="date"
          required
          min={today}
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <Select
          label={L('t10money.bookingFormService')}
          name="serviceId"
          value={serviceId}
          onChange={(e) => setServiceId(e.target.value)}
          options={[
            { value: '', label: L('t10money.bookingFormGeneral') },
            ...services.map((s) => ({
              value: s.id,
              label: s.price > 0 ? `${s.name} - ${formatMoney(s.price, currency)}` : s.name,
            })),
          ]}
        />
      </div>

      {/* Time slot picker (only when the business configured working hours) */}
      <div className="field">
        <span>{strings.preferredTime}</span>
        {hoursSummary && (
          <p className="text-[11px] text-ink-2 mb-2 flex items-center gap-1">
            <Clock size={11} /> {hoursSummary}
          </p>
        )}
        {slotsLoading && (
          <p className="text-xs text-ink-2 py-2">{strings.loadingSlots}</p>
        )}
        {!slotsLoading && !slotsResult && (
          <p className="text-xs text-ink-2 py-2">-</p>
        )}
        {slotsResult?.error && (
          <p className="text-xs text-warn-text bg-warn-bg border border-warn-line rounded-xl px-3 py-2">
            {slotsResult.error}
          </p>
        )}
        {slotsResult?.closed && (
          <p className="text-xs text-warn-text bg-warn-bg border border-warn-line rounded-xl px-3 py-2">
            {strings.dayClosed}
          </p>
        )}
        {slotsResult?.hoursNotSet && (
          <p className="text-xs text-ink-2 bg-surface-2 border border-line rounded-xl px-3 py-2">
            {strings.hoursNotSetNote}
          </p>
        )}
        {showSlots && availableCount === 0 && (
          <p className="text-xs text-warn-text bg-warn-bg border border-warn-line rounded-xl px-3 py-2">
            {strings.noSlotsLeft}
          </p>
        )}
        {showSlots && availableCount > 0 && (
          <>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2" role="radiogroup" aria-label={strings.preferredTime}>
              {slotsResult.slots.map((slot) => {
                const selected = selectedTime === slot.start;
                return (
                  <button
                    key={slot.start}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={!slot.available}
                    onClick={() => setSelectedTime(slot.start)}
                    className={
                      selected
                        ? 'min-h-[44px] px-2 py-2 rounded-xl text-xs font-bold bg-asphalt text-hero-ink shadow-sm'
                        : slot.available
                          ? 'min-h-[44px] px-2 py-2 rounded-xl text-xs font-semibold bg-surface-2 border border-line text-ink hover:border-asphalt hover:text-ink'
                          : 'min-h-[44px] px-2 py-2 rounded-xl text-xs font-medium bg-surface-2 border border-line text-ink-2 line-through cursor-not-allowed'
                    }
                  >
                    {slot.label}
                  </button>
                );
              })}
            </div>
            {slotsResult.unscheduledCount > 0 && (
              <p className="text-[11px] text-ink-2 mt-2">{strings.someUnscheduledNote}</p>
            )}
          </>
        )}
      </div>

      <Textarea
        label={L('t10money.bookingFormNotes')}
        name="notes"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        rows={2}
        maxLength={1000}
        placeholder={L('t10money.bookingFormNotesPlaceholder')}
      />

      {state.error && (
        <p className="text-sm font-medium text-danger bg-danger-bg border border-danger/20 rounded-xl px-4 py-2.5">
          {state.error}
        </p>
      )}

      <Button
        variant="primary"
        type="submit"
        disabled={pending}
        className="w-full justify-center min-h-[52px] !py-3 !text-sm disabled:opacity-60 disabled:cursor-not-allowed"
      >
        <CalendarCheck size={16} />
        {pending ? L('t10money.bookingFormRequesting') : L('t10money.bookingFormRequest')}
      </Button>
      <p className="text-[11px] text-ink-2 text-center">
        {L('t10money.bookingFormNoPayment')}
      </p>
    </form>
  );
}
