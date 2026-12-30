'use client';

import React, { useActionState, useEffect, useState } from 'react';
import { Timer, AlertCircle } from '@/components/icons';
import { saveHourlyRate, type JobOpsActionResult } from '@/app/actions/jobops';
import { Card } from '@/components/kit';
import { jInputClass, jPrimaryBtnClass, jSecondaryBtnClass } from '@/components/jobops-classes';
import { formatMoney } from '@/lib/money';
import { formatDuration } from '@/lib/timesheets';
import { summarizeJobCost } from '@/lib/costing';
import { t, type Locale } from '@/lib/i18n';

export interface CostingEntryData {
  name: string;
  dateLabel: string;
  active: boolean;
  minutes: number;
}

export interface CostingExpenseData {
  category: string;
  amount: number;
}

/**
 * Job costing card: quoted price vs labor (hours × rate) and expenses,
 * with profit and margin. Inline hourly-rate editor saves to the business.
 */
export function JobCostingCard({
  jobId,
  price,
  laborMinutes,
  timeEntryCount,
  entries,
  hourlyRate,
  expenses,
  subcontractorCost = 0,
  locale,
  currency,
}: {
  jobId: string;
  price: number;
  laborMinutes: number;
  timeEntryCount: number;
  entries: CostingEntryData[];
  hourlyRate: number | null;
  expenses: CostingExpenseData[];
  /** Slice 7: subcontractor payouts (dollars); default 0. */
  subcontractorCost?: number;
  locale: Locale;
  currency?: string;
}) {
  const summary = summarizeJobCost({
    price,
    laborMinutes,
    hourlyRate,
    expenses,
    subcontractorCost,
  });

  const hasCostData = laborMinutes > 0 || expenses.length > 0 || subcontractorCost > 0;
  const [editingRate, setEditingRate] = useState(false);

  // Per-job rate override (job-only, not saved to the business). When set,
  // the costing math below uses the override instead of the business rate.
  const [useCustomRate, setUseCustomRate] = useState(false);
  const [customRateInput, setCustomRateInput] = useState('');
  const customRate =
    useCustomRate && customRateInput.trim() !== ''
      ? Number(customRateInput)
      : null;
  const validCustomRate =
    customRate !== null && Number.isFinite(customRate) && customRate > 0
      ? customRate
      : null;
  const effectiveRate = validCustomRate ?? hourlyRate;
  const liveSummary =
    validCustomRate !== null
      ? summarizeJobCost({ price, laborMinutes, hourlyRate: validCustomRate, expenses, subcontractorCost })
      : summary;

  // Profit-bar color: ok at healthy margins, warn when thin, danger when
  // losing money (kit tokens).
  const margin = liveSummary.marginPct;
  const barColor =
    margin === null
      ? 'bg-line'
      : margin >= 30
        ? 'bg-ok'
        : margin >= 10
          ? 'bg-warn'
          : 'bg-danger';
  const barWidth =
    margin === null ? 0 : Math.max(0, Math.min(100, margin));

  return (
    <Card className="p-5 md:p-6">
      <h2 className="text-sm font-bold text-ink mb-4 flex items-center gap-2">
        <Timer size={14} /> {t(locale, 'jobops.costing.title')}
        <span className="text-[11px] font-semibold text-graphite">
          ({timeEntryCount} {timeEntryCount === 1 ? t(locale, 'jobops.costing.entry') : t(locale, 'jobops.costing.entries')})
        </span>
      </h2>

      {/* Quoted price */}
      <dl className="space-y-2.5 text-sm">
        <CostRow
          label={t(locale, 'jobops.costing.quotedPrice')}
          value={formatMoney(summary.price, currency)}
          strong
        />

        {/* Labor */}
        <div className="pt-1">
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-graphite">{t(locale, 'jobops.costing.labor')}</dt>
            <dd className="font-bold text-ink tabular-nums text-right">
              {formatDuration(laborMinutes)}{' '}
              <span className="text-[11px] font-semibold text-graphite">
                × {effectiveRate !== null ? formatMoney(effectiveRate, currency) : '-'}/h
              </span>
            </dd>
          </div>
          {effectiveRate !== null ? (
            <div className="flex items-center justify-between gap-3 mt-1">
              <button
                type="button"
                onClick={() => setEditingRate((v) => !v)}
                className="text-[11px] font-bold text-ink hover:underline"
              >
                {formatMoney(hourlyRate ?? 0, currency)}/h · {t(locale, 'jobops.templates.edit')}
                {validCustomRate !== null && ` · ${t(locale, 'jobops.costing.useCustomRate')}`}
              </button>
              <span className="text-sm font-semibold text-ink tabular-nums">
                {formatMoney(liveSummary.laborCost, currency)}
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-graphite mt-1">
              {t(locale, 'jobops.costing.noRate')}
            </p>
          )}
          {editingRate && (
            <div className="mt-2">
              <RateForm
                jobId={jobId}
                locale={locale}
                current={hourlyRate}
                onSaved={() => setEditingRate(false)}
              />
            </div>
          )}
          {hourlyRate === null && (
            <div className="mt-2">
              <RateForm jobId={jobId} locale={locale} current={null} />
            </div>
          )}

          {/* Per-job rate override (not saved - job-only view) */}
          <div className="mt-2">
            <label className="flex items-center gap-2 text-[11px] font-semibold text-graphite cursor-pointer">
              <input
                type="checkbox"
                checked={useCustomRate}
                onChange={(e) => setUseCustomRate(e.target.checked)}
                className="w-4 h-4 rounded-md border-line-strong accent-ink"
              />
              {t(locale, 'jobops.costing.useCustomRate')}
            </label>
            {useCustomRate && (
              <div className="mt-1.5">
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9]*\.?[0-9]*"
                  value={customRateInput}
                  onChange={(e) => setCustomRateInput(e.target.value)}
                  placeholder={t(locale, 'jobops.costing.customRatePlaceholder')}
                  aria-label={t(locale, 'jobops.costing.customRatePlaceholder')}
                  className={`${jInputClass} w-full`}
                />
                <p className="text-[11px] text-graphite mt-1">
                  {t(locale, 'jobops.costing.customRateHint')}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Expenses by category */}
        {liveSummary.materialsCost > 0 && (
          <CostRow
            label={t(locale, 'jobops.costing.materials')}
            value={formatMoney(liveSummary.materialsCost, currency)}
          />
        )}
        {liveSummary.travelCost > 0 && (
          <CostRow
            label={t(locale, 'jobops.costing.travel')}
            value={formatMoney(liveSummary.travelCost, currency)}
          />
        )}
        {liveSummary.otherCost > 0 && (
          <CostRow
            label={t(locale, 'jobops.costing.other')}
            value={formatMoney(liveSummary.otherCost, currency)}
          />
        )}
        {liveSummary.subcontractorCost > 0 && (
          <CostRow
            label={t(locale, 'jobops.costing.subcontractors')}
            value={formatMoney(liveSummary.subcontractorCost, currency)}
          />
        )}

        <div className="border-t border-smoke pt-2.5" />

        <CostRow
          label={t(locale, 'jobops.costing.totalCost')}
          value={formatMoney(liveSummary.totalCost, currency)}
          strong
        />
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-graphite">{t(locale, 'jobops.costing.profit')}</dt>
          <dd
            className={`font-bold tabular-nums ${
              liveSummary.profit >= 0 ? 'text-ok' : 'text-danger'
            }`}
          >
            {formatMoney(liveSummary.profit, currency)}
            {liveSummary.marginPct !== null && (
              <span className="text-[11px] font-semibold ml-2">
                {liveSummary.marginPct.toFixed(1)}% {t(locale, 'jobops.costing.margin').toLowerCase()}
              </span>
            )}
          </dd>
        </div>

        {/* Visual profit bar - margin fill, color by health */}
        {liveSummary.marginPct !== null && (
          <div className="pt-1">
            <div
              role="img"
              aria-label={`${t(locale, 'jobops.costing.profitBarLabel')}: ${liveSummary.marginPct.toFixed(1)}%`}
              className="h-2.5 rounded-full bg-surface-2 overflow-hidden"
            >
              <div
                className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                style={{ width: `${barWidth}%` }}
              />
            </div>
          </div>
        )}
      </dl>

      {!hasCostData && (
        <div className="mt-3 rounded-2xl bg-surface-2 border border-smoke p-4 text-center">
          <p className="text-xs font-semibold text-graphite mb-1">
            {t(locale, 'jobops.costing.noCostsYet')}
          </p>
          <p className="text-[11px] text-graphite mb-3">
            {t(locale, 'jobops.costing.noData')}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <a
              href="#job-time-form"
              className={`${jSecondaryBtnClass} !min-h-[40px] !text-xs`}
            >
              {t(locale, 'jobops.costing.logTime')}
            </a>
            <a
              href="#job-expenses"
              className={`${jSecondaryBtnClass} !min-h-[40px] !text-xs`}
            >
              {t(locale, 'jobops.costing.addExpense')}
            </a>
          </div>
        </div>
      )}

      {/* Time entries */}
      {timeEntryCount === 0 ? (
        <p className="text-xs text-graphite mt-4">{t(locale, 'jobops.costing.noTime')}</p>
      ) : (
        <ul className="divide-y divide-smoke border-t border-smoke mt-4">
          {entries.map((e, i) => (
            <li key={i} className="py-2.5 flex items-center justify-between gap-3 text-sm">
              <div className="min-w-0">
                <p className="font-semibold text-ink truncate">{e.name}</p>
                <p className="text-[11px] text-graphite">
                  {e.dateLabel}
                  {e.active && ` · ${t(locale, 't10work.costingActiveNow')}`}
                </p>
              </div>
              <span className="text-sm font-bold text-ink tabular-nums shrink-0">
                {formatDuration(e.minutes)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CostRow({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-graphite">{label}</dt>
      <dd className={`tabular-nums ${strong ? 'font-bold text-ink' : 'font-semibold text-ink'}`}>
        {value}
      </dd>
    </div>
  );
}

function RateForm({
  jobId,
  locale,
  current,
  onSaved,
}: {
  jobId: string;
  locale: Locale;
  current: number | null;
  onSaved?: () => void;
}) {
  const [state, formAction, isPending] = useActionState<JobOpsActionResult, FormData>(
    saveHourlyRate,
    {}
  );
  // Controlled (P3-4): an error return resets uncontrolled inputs.
  const [rate, setRate] = useState(current !== null ? String(current) : '');

  useEffect(() => {
    if (state?.ok) onSaved?.();
  }, [state, onSaved]);

  return (
    <form action={formAction}>
      <label className="block text-[11px] font-bold text-graphite mb-1">
        {t(locale, 'jobops.costing.hourlyRate')}
      </label>
      <div className="flex gap-2">
        <input type="hidden" name="jobId" value={jobId} />
        <input
          name="rate"
          type="text"
          inputMode="decimal"
          pattern="[0-9]*\.?[0-9]*"
          placeholder={t(locale, 'jobops.costing.ratePlaceholder')}
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          className={`${jInputClass} flex-1 min-w-0`}
          aria-label={t(locale, 'jobops.costing.hourlyRate')}
        />
        <button type="submit" disabled={isPending} className={current === null ? jPrimaryBtnClass : jSecondaryBtnClass}>
          {isPending ? '…' : t(locale, 'jobops.costing.saveRate')}
        </button>
      </div>
      {state?.error && (
        <div className="mt-2 flex items-start gap-2 bg-danger-bg border border-danger/25 text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{state.error}</span>
        </div>
      )}
    </form>
  );
}
