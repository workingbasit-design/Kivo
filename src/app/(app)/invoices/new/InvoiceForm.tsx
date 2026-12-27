'use client';

import React, { useActionState, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, Receipt } from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import { createInvoice, type ActionResult } from '@/app/actions/invoices';
import LineItemsEditor from '@/components/LineItemsEditor';
import CustomerPaymentSummary from '@/components/CustomerPaymentSummary';
import {
  Button,
  Card,
  DateField,
  Select,
  Textarea,
} from '@/components/kit';
import { TaxSelect, defaultTaxSelection, type TaxSelection } from '../../_components/TaxSelect';
import { taxSelectionForProvincePick } from '@/lib/tax-select';
import { toISODateLocal } from '@/lib/utils';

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
import { formatMoney } from '@/lib/money';
import { calcTax, splitStoredTax, type TaxConfig } from '@/lib/tax';

const round2 = (n: number) => Math.round(n * 100) / 100;

export default function InvoiceForm({
  customers,
  taxConfig,
  locale = 'en',
  jobContext = null,
  gstHstRegistered = false,
  onCancel,
}: {
  customers: { id: string; name: string; province: string | null }[];
  taxConfig: TaxConfig;
  locale?: Locale;
  /** M2: when false the business may not charge GST/HST, so the builder
   *  shows no tax control and posts a zero rate. The server enforces it
   *  again regardless of what this form submits. */
  gstHstRegistered?: boolean;
  /** D4: set when the form was opened from a job's "Create invoice"
   *  button — prefills the customer + first line item and links the
   *  created invoice back to the job (hidden jobId field). */
  jobContext?: {
    jobId: string;
    jobTitle: string;
    customerId: string;
    price: number;
    /** Slice 2: the job's service property, when linked. */
    property: { id: string; label: string; province: string | null } | null;
  } | null;
  /** Invoices redesign: when the form runs inside the New Invoice modal,
   *  Cancel closes the modal instead of navigating to /invoices. */
  onCancel?: () => void;
}) {
  const [state, formAction, isPending] = useActionState<ActionResult, FormData>(
    createInvoice,
    {}
  );

  // createInvoice redirects to the new invoice on success; toast on failure only.
  useResultToast(state, {});
  const [subtotal, setSubtotal] = useState(0);
  // 2026-12-14 deep test: discount controls existed but the summary (and
  // server) ignored them. Track the discount so preview == stored total.
  const [discount, setDiscount] = useState<{
    type: 'PERCENT' | 'AMOUNT' | null;
    value: number;
  }>({ type: null, value: 0 });
  // Selected customer drives the auto-fetched payment summary below the
  // select (2026-10-28): balance due, unpaid invoices, last payment.
  const [customerId, setCustomerId] = useState<string>(jobContext?.customerId ?? '');
  // F9 residual (2026-12-28): date and notes controlled, so a server
  // error cannot reset the date to today or wipe the notes.
  const [invoiceDate, setInvoiceDate] = useState(() => toISODateLocal(new Date()));
  const [notes, setNotes] = useState('');
  // 2026-11-05: submitting with no customer used to fail SILENTLY — the
  // Select was `required`, so native constraint validation blocked the
  // submit before the action ever ran (no toast, no inline error, and in
  // automation not even a native bubble). The guard below surfaces an
  // in-app error on the picker instead; the server still rejects an
  // empty customer ("Customer is required") as backstop.
  const [customerError, setCustomerError] = useState<string | null>(null);
  // M2: an unregistered business starts (and stays) on the no-tax selection.
  const NO_TAX: TaxSelection = {
    id: 'NONE',
    taxType: 'GST',
    taxRate: 0,
    label: t(locale, 't10money.taxNoTax'),
  };
  const [taxSel, setTaxSel] = useState<TaxSelection>(() =>
    gstHstRegistered ? defaultTaxSelection(taxConfig) : NO_TAX
  );

  // Slice 2: the manual form gains the job form's optional property picker
  // (same tenant-scoped /api/customers/options source). Picking a property
  // sets the tax DEFAULT to that property's province — it never locks the
  // TaxSelect, which stays freely overridable. The picker submits nothing:
  // Invoice has no property link; the chosen taxType/taxRate carry the
  // effect, and the issued invoice keeps its tax snapshot afterwards.
  // 2026-11-22 deep test: picking a CUSTOMER also sets the default, from
  // the customer's own province (the slice-2 fallback when no property is
  // picked) — an ON business invoicing a Quebec customer no longer
  // defaults to Ontario HST. A later property pick overrides it, and a
  // manual TaxSelect change clears the basis either way.
  type FormProperty = { id: string; customerId: string; label: string; address: string; province: string | null };
  const [liveProperties, setLiveProperties] = useState<FormProperty[]>([]);
  // 2026-11-08 deep test: linkable jobs for the "Link to job" picker
  // (same /api/customers/options source as the properties above).
  type FormJob = { id: string; customerId: string; title: string; date: string };
  const [liveJobs, setLiveJobs] = useState<FormJob[]>([]);
  const [jobLinkValue, setJobLinkValue] = useState<string>('');
  const [propertyValue, setPropertyValue] = useState<string>(jobContext?.property?.id ?? '');
  // What drove the current tax selection — a property pick, a customer
  // pick, or nothing (business default / manual change). The hint below
  // only claims a basis while one holds.
  type TaxBasis = { kind: 'property' | 'customer'; province: string } | null;
  const [taxBasis, setTaxBasis] = useState<TaxBasis>(
    gstHstRegistered && jobContext?.property?.province
      ? { kind: 'property', province: jobContext.property.province }
      : null
  );
  useEffect(() => {
    let cancelled = false;
    fetch('/api/customers/options', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && Array.isArray(data?.properties)) {
          setLiveProperties(data.properties);
        }
        if (!cancelled && Array.isArray(data?.jobs)) {
          setLiveJobs(data.jobs);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  // Switching customers resets the property link (a property belongs to
  // exactly one customer) — except when switching back to the arriving
  // job's customer, which restores the job's property and its tax default
  // (the same default the form opened with).
  const onCustomerChange = (value: string) => {
    setCustomerId(value);
    if (value !== '') setCustomerError(null);
    // The job link belongs to exactly one customer too.
    setJobLinkValue('');
    if (value === jobContext?.customerId && jobContext?.property) {
      setPropertyValue(jobContext.property.id);
      const province = jobContext.property.province;
      // Unregistered stays NO_TAX on every pick (2026-12-12 defect 3).
      const sel = taxSelectionForProvincePick(gstHstRegistered, province, locale);
      if (sel) setTaxSel(sel);
      setTaxBasis(
        gstHstRegistered && province && sel && sel.id !== 'NONE'
          ? { kind: 'property', province }
          : null
      );
    } else {
      setPropertyValue('');
      // No property picked yet: the customer's own province is the place
      // of supply (slice-2 fallback). A later property pick overrides it;
      // a customer with no province leaves the selection untouched.
      const custProvince =
        customers.find((c) => c.id === value)?.province ?? null;
      const sel = taxSelectionForProvincePick(
        gstHstRegistered,
        custProvince,
        locale
      );
      if (sel) setTaxSel(sel);
      setTaxBasis(
        gstHstRegistered && custProvince && sel && sel.id !== 'NONE'
          ? { kind: 'customer', province: custProvince }
          : null
      );
    }
  };
  const effectiveProperties = liveProperties.filter((p) => p.customerId === customerId);
  // Completed jobs of the selected customer with no linked invoice yet —
  // the "Link to job" options. A job picked here is submitted as jobId
  // and linked by createInvoice (same-customer + tenant checks server-side).
  const effectiveJobs = liveJobs.filter((j) => j.customerId === customerId);
  const onPropertyChange = (value: string) => {
    setPropertyValue(value);
    if (!value) {
      setTaxBasis(null);
      return;
    }
    const prop = effectiveProperties.find((p) => p.id === value);
    if (prop?.province) {
      const sel = taxSelectionForProvincePick(
        gstHstRegistered,
        prop.province,
        locale
      );
      if (sel) setTaxSel(sel);
      setTaxBasis(
        gstHstRegistered && sel && sel.id !== 'NONE'
          ? { kind: 'property', province: prop.province }
          : null
      );
    }
  };
  // The province driving the hint: the live pick when available, else the
  // arriving job's property before the options refresh lands.
  const selectedProperty =
    effectiveProperties.find((p) => p.id === propertyValue) ??
    (jobContext?.property?.id === propertyValue ? jobContext.property : undefined);
  const hintProvince =
    taxBasis?.kind === 'property'
      ? (selectedProperty?.province ?? taxBasis.province)
      : (taxBasis?.province ?? null);

  // Breakdown preview through the shared tax engine - createInvoice
  // recomputes with the exact same call (splitStoredTax on the submitted
  // taxType + taxRate), so the previewed total is always the stored total.
  // (Quebec QST is 9.975% on the price before GST - Revenu Québec changed
  // this from GST-inclusive on 2013-01-01.)
  const discountAmount =
    discount.type === 'PERCENT'
      ? round2((subtotal * Math.min(100, discount.value)) / 100)
      : discount.type === 'AMOUNT'
        ? round2(Math.min(subtotal, discount.value))
        : 0;
  const taxable = round2(subtotal - discountAmount);
  const { taxAmount, breakdown: lines } = calcTax(taxable, {
    taxes: splitStoredTax(taxSel.taxType, taxSel.taxRate),
  });
  const total = round2(taxable + taxAmount);

  return (
    <form
      action={formAction}
      className="space-y-6 max-w-2xl"
      onSubmit={(e) => {
        if (customerId === '') {
          e.preventDefault();
          setCustomerError(t(locale, 't10money.invCustomerRequired'));
          toast.error(t(locale, 't10money.invCustomerRequired'));
        }
      }}
    >
      <input type="hidden" name="taxType" value={taxSel.taxType} />
      <input type="hidden" name="taxRate" value={taxSel.taxRate} />
      {jobContext && (
        <input type="hidden" name="jobId" value={jobContext.jobId} />
      )}

      {jobContext && (
        <p className="text-sm text-ink-2 bg-surface-2 border border-line rounded-xl px-4 py-3">
          {t(locale, 'invoices.forJobNote').replace('{title}', jobContext.jobTitle)}
        </p>
      )}

      <Card className="p-6 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="min-w-0">
            <Select
              label={t(locale, 'invoices.customerLabel')}
              name="customerId"
              value={customerId}
              onChange={(e) => onCustomerChange(e.target.value)}
              options={[
                { value: '', label: t(locale, 'invoices.selectCustomer'), disabled: true },
                ...customers.map((c) => ({ value: c.id, label: c.name })),
              ]}
              hint={
                customers.length === 0 ? (
                  <span>
                    {t(locale, 'invoices.noCustomersYet')} -{' '}
                    <Link
                      href="/customers/new"
                      className="text-ink font-semibold hover:underline"
                    >
                      {t(locale, 'invoices.addOneFirst')}
                    </Link>
                    .
                  </span>
                ) : undefined
              }
            />
            {customerError && (
              <p role="alert" className="mt-2 text-sm font-medium text-danger">
                {customerError}
              </p>
            )}
            <CustomerPaymentSummary customerId={customerId} locale={locale} />
            {customerId !== '' && !jobContext && effectiveJobs.length > 0 && (
              <div className="mt-4">
                <Select
                  label={t(locale, 'billing.linkJobLabel')}
                  name="jobId"
                  value={jobLinkValue}
                  onChange={(e) => setJobLinkValue(e.target.value)}
                  options={[
                    { value: '', label: t(locale, 'billing.linkJobNone') },
                    ...effectiveJobs.map((j) => ({
                      value: j.id,
                      label: `${j.title} — ${new Date(j.date).toLocaleDateString(locale === 'fr' ? 'fr-CA' : 'en-CA')}`,
                    })),
                  ]}
                  hint={t(locale, 'billing.linkJobHint')}
                />
              </div>
            )}
            {customerId !== '' && effectiveProperties.length > 0 && (
              <div className="mt-4">
                <Select
                  label={t(locale, 'jobs.serviceProperty')}
                  value={propertyValue}
                  onChange={(e) => onPropertyChange(e.target.value)}
                  options={[
                    { value: '', label: t(locale, 'jobs.noSpecificProperty') },
                    ...effectiveProperties.map((p) => ({
                      value: p.id,
                      label: `${p.label} — ${p.address}${p.province ? ` (${p.province})` : ''}`,
                    })),
                  ]}
                  hint={t(locale, 'billing.taxPropertyPickerHint')}
                />
              </div>
            )}
          </div>
          <div className="min-w-0">
            <DateField
              label={t(locale, 'invoices.dateLabel')}
              name="date"
              value={invoiceDate}
              onChange={(e) => setInvoiceDate(e.target.value)}
              required
            />
          </div>
        </div>
        <Textarea
          label={t(locale, 'invoices.notesOptional')}
          hint={t(locale, 'invoices.notesHint')}
          name="notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          maxLength={2000}
          placeholder={t(locale, 'invoices.notesPlaceholder')}
        />
      </Card>

      <Card className="p-6">
        <h2 className="text-sm font-bold text-ink mb-3">{t(locale, 'invoices.lineItems')}</h2>
        <LineItemsEditor
          onSubtotal={setSubtotal}
          onDiscount={setDiscount}
          currency={taxConfig.currency}
          locale={locale}
          initialItems={
            jobContext
              ? [
                  {
                    desc: jobContext.jobTitle,
                    qty: '1',
                    rate: String(jobContext.price),
                  },
                ]
              : undefined
          }
        />
      </Card>

      <Card className="p-6 space-y-4">
        <h2 className="text-sm font-bold text-ink">
          {t(locale, 't10money.taxSelectLabel')}
        </h2>
        <div className="min-w-0">
          {gstHstRegistered ? (
            <>
              <TaxSelect
                locale={locale}
                label={t(locale, 't10money.taxSelectLabel')}
                value={taxSel}
                onChange={(sel) => {
                  setTaxSel(sel);
                  setTaxBasis(null);
                }}
              />
              {hintProvince && (
                <p className="text-xs text-ink-2">
                  {t(
                    locale,
                    taxBasis?.kind === 'customer'
                      ? 'billing.taxCustomerHint'
                      : 'billing.taxPropertyHint'
                  ).replace('{province}', hintProvince)}
                </p>
              )}
            </>
          ) : (
            /* M2: not registered to collect GST/HST, so there is no rate to
               pick. Say why rather than showing a dead control. */
            <p className="text-xs text-ink-2">
              {t(locale, 't10misc.booking.gstNotRegisteredNote')}
            </p>
          )}
        </div>

        <dl className="border-t border-line pt-4 space-y-1.5 text-sm">
          <div className="flex justify-between text-ink-2">
            <dt>{t(locale, 't10money.subtotalLabel')}</dt>
            <dd className="font-semibold">{formatMoney(subtotal, taxConfig.currency)}</dd>
          </div>
          {discountAmount > 0 && (
            <div className="flex justify-between text-ink-2">
              <dt>{t(locale, 't10money.discountLabel')}</dt>
              <dd className="font-semibold">-{formatMoney(discountAmount, taxConfig.currency)}</dd>
            </div>
          )}
          {/* No tax lines at all when no tax is charged (M2: an unregistered
              business must not see a "GST 0% — $0.00" line). */}
          {taxAmount > 0 && lines.map((l) => (
            <div key={l.name} className="flex justify-between text-ink-2">
              <dt>
                {l.name} {l.rate}%
              </dt>
              <dd className="font-semibold">{formatMoney(l.amount, taxConfig.currency)}</dd>
            </div>
          ))}
          <div className="flex justify-between text-base pt-1">
            <dt className="font-bold text-ink">{t(locale, 't10money.totalLabel')}</dt>
            <dd className="font-bold text-ink">{formatMoney(total, taxConfig.currency)}</dd>
          </div>
        </dl>
      </Card>

      {state?.error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{state.error}</span>
        </div>
      )}

      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={isPending}>
          <Receipt size={14} />
          {isPending ? t(locale, 't10money.invCreating') : t(locale, 't10money.invCreate')}
        </Button>
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel}>
            {t(locale, 't10money.formCancel')}
          </Button>
        ) : (
          <Button variant="secondary" href="/invoices">
            {t(locale, 't10money.formCancel')}
          </Button>
        )}
      </div>
    </form>
  );
}
