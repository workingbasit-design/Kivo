'use client';

import React, { useActionState, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertCircle, Globe, Save } from '@/components/icons';
import { toast } from 'sonner';
import { updateBusinessSettings, type SettingsResult } from '@/app/actions/settings';
import { Button, Card, Input, Select, Textarea } from '@/components/kit';
import { CA_PROVINCES } from '@/lib/tax';
import { directoryListingStatus, type ClaimStatus } from '@/lib/directory-claim';
import { WEEK_DAYS, parseWorkingHours, type DayKey } from '@/lib/working-hours';
import { useResolvedT } from '@/hooks/useResolvedLocale';
import { TimeField } from '@/components/TimeField';
import type { Locale } from '@/lib/i18n';

export type BusinessFormData = {
  name: string;
  phone: string;
  address: string;
  taxId: string;
  /** m1: Revenu Québec QST number, shown on invoices when set. */
  qstNumber: string;
  interacEmail: string;
  timezone: string;
  whatsappNumber: string;
  workingHours: string; // JSON string, '' when not configured
  currency: string;
  taxRegion: string;
  directoryOptIn: boolean;
  directoryHideAddress: boolean;
  /** Deep-test 2026-12-01 (D4): verification state shown next to the opt-in,
      so the toggle never promises a public listing while approval is pending.
      ISO string (or null) so the server component can pass a Date through. */
  directoryVerifiedAt: string | null;
  directoryClaimStatus: ClaimStatus | null;
  /** M2: registered with the CRA to collect GST/HST. */
  gstHstRegistered: boolean;
};

/** Curated IANA timezones - the business's "today" for schedule + dashboard. */
const TIMEZONES = [
  { value: 'America/Toronto', label: 'Toronto (ET)' },
  { value: 'America/Halifax', label: 'Halifax (AT)' },
  { value: 'America/St_Johns', label: "St. John's (NT)" },
  { value: 'America/Winnipeg', label: 'Winnipeg (CT)' },
  { value: 'America/Regina', label: 'Regina (CT, no DST)' },
  { value: 'America/Edmonton', label: 'Edmonton (MT)' },
  { value: 'America/Vancouver', label: 'Vancouver (PT)' },
];

type DayState = { open: string; close: string } | null;

function initialDayState(raw: string): Record<DayKey, DayState> {
  const parsed = parseWorkingHours(raw);
  const out = {} as Record<DayKey, DayState>;
  for (const d of WEEK_DAYS) {
    const h = parsed?.[d.key];
    out[d.key] = h ? { open: h[0], close: h[1] } : null;
  }
  return out;
}

function WorkingHoursEditor({
  initial,
  t,
  locale,
}: {
  initial: string;
  t: (path: string) => string;
  locale: Locale;
}) {
  const [days, setDays] = useState<Record<DayKey, DayState>>(() =>
    initialDayState(initial)
  );

  const setDay = (key: DayKey, value: DayState) =>
    setDays((prev) => ({ ...prev, [key]: value }));

  return (
    <div className="space-y-2">
      {WEEK_DAYS.map((d) => {
        const state = days[d.key];
        const open = state !== null;
        const label = t(`t10misc.settings.days.${d.key}`);
        return (
          <div
            key={d.key}
            className="ej-settings-day"
          >
            <div className="ej-settings-day-top">
              <span className="text-xs font-semibold text-ink">{label}</span>
              <button
                type="button"
                onClick={() =>
                  open
                    ? setDay(d.key, null)
                    : setDay(d.key, { open: '09:00', close: '18:00' })
                }
                aria-pressed={open}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-[11px] font-semibold text-ink hover:underline px-2 py-1"
              >
                {open ? t('t10misc.settings.workingHoursSetClosed') : t('t10misc.settings.workingHoursSetHours')}
              </button>
            </div>
            {open ? (
              // flex-wrap: two TimeFields need ~212px each; a day card on a
              // phone is ~282px wide, so without wrapping the close time
              // would overflow (or, before the TimeField min-widths, clip).
              // On wider screens both stay on one line.
              <div className="flex flex-wrap items-center gap-2 mt-1.5">
                <TimeField
                  value={state.open}
                  onChange={(v) => setDay(d.key, { open: v, close: state.close })}
                  locale={locale}
                  name={`wh_${d.key}_open`}
                  ariaLabel={`${label} - ${t('t10misc.settings.workingHoursSetHours')}`}
                />
                <span className="text-xs text-ink-2" aria-hidden="true">-</span>
                <TimeField
                  value={state.close}
                  onChange={(v) => setDay(d.key, { open: state.open, close: v })}
                  locale={locale}
                  name={`wh_${d.key}_close`}
                  ariaLabel={`${label} - ${t('t10misc.settings.workingHoursSetClosed')}`}
                />
              </div>
            ) : (
              <p className="text-xs text-ink-2 italic mt-1.5">{t('t10misc.settings.closed')}</p>
            )}
          </div>
        );
      })}
      <p className="text-[11px] text-ink-2 pt-1">{t('t10misc.settings.hoursHint')}</p>
    </div>
  );
}

export default function SettingsForm({
  business,
  heading,
}: {
  business: BusinessFormData;
  /**
   * Section heading (icon tile + title + description, ChatGPT Settings
   * redesign). Rendered at the top of the card when the page supplies it;
   * the form itself stays unchanged.
   */
  heading?: ReactNode;
}) {
  const { t, locale } = useResolvedT();
  // Deep-test 2026-12-01 (D4): show the directory verification state next
  // to the opt-in toggle, so the toggle never promises a public listing
  // while approval is still pending.
  const listingStatus = directoryListingStatus(
    business.directoryOptIn,
    business.directoryVerifiedAt,
    business.directoryClaimStatus
  );
  const listingStatusKey =
    listingStatus === 'live'
      ? 't10misc.settings.directoryStatusLive'
      : listingStatus === 'rejected'
        ? 't10misc.settings.directoryStatusRejected'
        : 't10misc.settings.directoryStatusPending';
  const [checkboxEpoch, setCheckboxEpoch] = useState(0);
  const [state, formAction, isPending] = useActionState<SettingsResult, FormData>(
    async (prev, formData) => {
      const result = await updateBusinessSettings(prev, formData);
      // Morning QA 2026-12-20: React resets the form element when the
      // action returns, flipping controlled checkboxes to their default
      // (unchecked) in the DOM while state keeps the saved value — the
      // GST toggle looked OFF right after a successful save until reload,
      // and a resubmit would have sent the reset DOM value. Bumping the
      // epoch remounts just the checkboxes so `checked` re-applies from
      // state (saved values on success, typed values on error) without
      // touching the working-hours editor's own state. The taxRegion and
      // timezone selects carry the same epoch key (architect audit F1,
      // 2026-12-21), but the remount alone does NOT save a controlled
      // select: the reset runs after the remount in the same commit and
      // React never sets defaultSelected for the `value` prop, so the
      // DOM fell back to the first option (QC -> ON, live-proven after
      // 998264cb) and a second save persisted it. The kit Select's
      // per-commit re-sync (kit/select-sync.ts) is what keeps the DOM
      // value; the epoch key stays as a remount belt-and-braces.
      setCheckboxEpoch((n) => n + 1);
      return result;
    },
    {}
  );
  // Controlled fields: useActionState resets the form element when the
  // action returns an error (e.g. invalid working hours), wiping
  // uncontrolled inputs back to saved values. State survives the reset.
  const [fields, setFields] = useState({
    name: business.name,
    taxRegion: business.taxRegion || 'ON',
    taxId: business.taxId,
    qstNumber: business.qstNumber,
    gstHstRegistered: business.gstHstRegistered,
    phone: business.phone,
    whatsappNumber: business.whatsappNumber,
    address: business.address,
    directoryOptIn: business.directoryOptIn,
    directoryHideAddress: business.directoryHideAddress,
    interacEmail: business.interacEmail,
    timezone: business.timezone || 'America/Toronto',
  });
  const setField = <K extends keyof typeof fields>(
    key: K,
    value: (typeof fields)[K]
  ) => setFields((prev) => ({ ...prev, [key]: value }));

  useEffect(() => {
    if (state?.ok) toast.success(t('t10misc.settings.saved'));
    else if (state?.error) toast.error(state.error);
  }, [state, t]);

  return (
    <Card className="p-6 max-w-2xl">
      {heading}
      <form action={formAction} className="space-y-4">
        <Input
          label={t('t10misc.auth.businessName')}
          name="name"
          type="text"
          required
          value={fields.name}
          onChange={(e) => setField('name', e.target.value)}
          maxLength={200}
        />

        {/* Tax settings - Canada only */}
        <div className="rounded-xl border border-line bg-surface-2 p-4 space-y-4">
          <div className="flex items-center gap-2">
            <Globe size={14} className="text-ink-2" />
            <p className="text-sm font-bold text-ink">{t('t10misc.settings.taxTitle')}</p>
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <Select
              key={`taxRegion-${checkboxEpoch}`}
              label={t('t10misc.settings.provinceLabel')}
              hint={t('t10misc.settings.provinceHint')}
              name="taxRegion"
              value={fields.taxRegion}
              onChange={(e) => setField('taxRegion', e.target.value)}
              options={CA_PROVINCES.map((p) => ({
                value: p.code,
                label: `${p.name} (${p.code})`,
              }))}
            />
            <Input
              label={t('t10misc.settings.gstLabel')}
              hint={t('t10misc.settings.gstHint')}
              name="taxId"
              type="text"
              value={fields.taxId}
              onChange={(e) => setField('taxId', e.target.value)}
              maxLength={15}
              placeholder="123456789RT0001"
            />
            <Input
              label={t('t10misc.settings.qstLabel')}
              hint={t('t10misc.settings.qstHint')}
              name="qstNumber"
              type="text"
              value={fields.qstNumber}
              onChange={(e) => setField('qstNumber', e.target.value)}
              maxLength={16}
              placeholder="1234567890TQ0001"
            />
          </div>
          {/* M2: the switch that decides whether invoices and quotes carry
              tax lines at all. A small supplier under the CRA threshold must
              not charge GST/HST, so this defaults to off. */}
          <label className="flex items-start gap-3 cursor-pointer mt-4 min-h-[44px]">
            <input
              type="checkbox"
              key={checkboxEpoch}
              name="gstHstRegistered"
              checked={fields.gstHstRegistered}
              onChange={(e) => setField('gstHstRegistered', e.target.checked)}
              className="mt-1 w-5 h-5 rounded-md border-line-strong accent-ink shrink-0"
            />
            <span>
              <span className="block text-sm font-semibold text-ink">
                {t('t10misc.booking.gstRegisteredLabel')}
              </span>
              <span className="block text-xs text-ink-2 mt-0.5">
                {t('t10misc.booking.gstRegisteredHint')}
              </span>
            </span>
          </label>
        </div>

        <div className="grid sm:grid-cols-2 gap-4">
          <Input
            label={t('t10misc.settings.phoneLabel')}
            name="phone"
            type="tel"
            autoComplete="tel"
            value={fields.phone}
            onChange={(e) => setField('phone', e.target.value)}
            maxLength={25}
            placeholder="+1 416 555 0100"
          />
          <Input
            label={t('t10misc.settings.whatsappLabel')}
            hint={t('t10misc.settings.whatsappHint')}
            name="whatsappNumber"
            type="tel"
            autoComplete="tel"
            value={fields.whatsappNumber}
            onChange={(e) => setField('whatsappNumber', e.target.value)}
            maxLength={25}
            placeholder="+1 416 555 0100"
          />
        </div>

        {/* kit .field wrapper gives the custom editor the same label rhythm */}
        <div className="field">
          <span>{t('t10misc.settings.hoursLabel')}</span>
          <WorkingHoursEditor initial={business.workingHours} t={t} locale={locale} />
        </div>

        <Textarea
          label={t('t10misc.settings.addressLabel')}
          hint={t('t10misc.settings.addressHint')}
          name="address"
          rows={2}
          value={fields.address}
          onChange={(e) => setField('address', e.target.value)}
          maxLength={500}
          placeholder={t('t10misc.settings.addressPlaceholder')}
        />

        {/* EveryJob directory (customer discovery) */}
        <div className="rounded-xl border border-line bg-surface-2 p-4 space-y-3">
          <p className="text-sm font-bold text-ink">{t('t10misc.settings.directoryTitle')}</p>
          <p className="text-xs text-ink-2 -mt-2">{t('t10misc.settings.directoryDesc')}</p>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              key={checkboxEpoch}
              name="directoryOptIn"
              checked={fields.directoryOptIn}
              onChange={(e) => setField('directoryOptIn', e.target.checked)}
              className="mt-0.5 h-5 w-5 rounded accent-ink shrink-0"
            />
            <span className="text-xs text-ink">
              <span className="font-semibold">{t('t10misc.settings.directoryOptIn')}</span>
              <span className="block text-ink-2 mt-0.5">{t('t10misc.settings.directoryOptInHint')}</span>
              {business.directoryOptIn && listingStatus !== 'off' && (
                <span className="block mt-1.5">
                  <span className="font-semibold">{t(listingStatusKey)}</span>{' '}
                  <a href="/directory-profile" className="font-semibold underline">
                    {t('t10misc.settings.directoryStatusLink')}
                  </a>
                </span>
              )}
            </span>
          </label>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              key={checkboxEpoch}
              name="directoryHideAddress"
              checked={fields.directoryHideAddress}
              onChange={(e) => setField('directoryHideAddress', e.target.checked)}
              className="mt-0.5 h-5 w-5 rounded accent-ink shrink-0"
            />
            <span className="text-xs text-ink">
              <span className="font-semibold">{t('t10misc.settings.directoryHide')}</span>
              <span className="block text-ink-2 mt-0.5">{t('t10misc.settings.directoryHideHint')}</span>
            </span>
          </label>
        </div>

        <Input
          label={t('t10misc.settings.interacLabel')}
          hint={t('t10misc.settings.interacHint')}
          name="interacEmail"
          type="email"
          value={fields.interacEmail}
          onChange={(e) => setField('interacEmail', e.target.value)}
          maxLength={255}
          placeholder="payments@yourbusiness.ca"
          autoComplete="email"
        />

        <Select
          key={`timezone-${checkboxEpoch}`}
          label={t('t10misc.settings.timezoneLabel')}
          hint={t('t10misc.settings.timezoneHint')}
          name="timezone"
          value={fields.timezone}
          onChange={(e) => setField('timezone', e.target.value)}
          options={TIMEZONES.map((tz) => ({ value: tz.value, label: tz.label }))}
        />

        {state?.error && (
          <div role="alert" className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span>{state.error}</span>
          </div>
        )}

        <Button type="submit" variant="primary" disabled={isPending} className="w-full sm:w-auto">
          <Save size={14} />
          {isPending ? t('t10misc.settings.saving') : t('t10misc.settings.save')}
        </Button>
      </form>
    </Card>
  );
}
