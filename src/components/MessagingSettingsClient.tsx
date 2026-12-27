'use client';

import { useActionState, useEffect, useState, useTransition } from 'react';
import {
  MessageCircle,
  Mail,
  Play,
  Eye,
  EyeOff,
  Unplug,
  ShieldCheck,
  Clock,
} from '@/components/icons';
import { toast } from 'sonner';
import { t, type Locale } from '@/lib/i18n';
import { Button, Card, Input } from '@/components/kit';
import ConfirmDialog from '@/components/ConfirmDialog';
import {
  getMessagingDashboard,
  saveMessagingSettingsAction,
  connectWhatsAppAction,
  connectEmailAction,
  disconnectChannelAction,
  previewMessagingAction,
  runMessagingNowAction,
} from '@/app/actions/messaging';

type Dashboard = Awaited<ReturnType<typeof getMessagingDashboard>>;

const TOGGLES = [
  'reminder24h',
  'reminderDayOf',
  'invoiceDue',
  'invoiceOverdue',
  'quoteFollowup',
  'reviewRequest',
] as const;

/** Editable automations-form state, seeded from a dashboard snapshot. */
function settingsFormFrom(s: Dashboard['settings']) {
  return {
    reminder24h: s.reminder24h,
    reminderDayOf: s.reminderDayOf,
    invoiceDue: s.invoiceDue,
    invoiceOverdue: s.invoiceOverdue,
    quoteFollowup: s.quoteFollowup,
    reviewRequest: s.reviewRequest,
    quietStartHour: String(s.quietStartHour),
    quietEndHour: String(s.quietEndHour),
    dryRun: s.dryRun,
  };
}

function QuotaBar({ used, limit, label }: { used: number; limit: number; label: string }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const exhausted = used >= limit;
  return (
    <div>
      <div className="flex justify-between text-xs mb-1">
        <span className="font-semibold text-ink">{label}</span>
        <span className={exhausted ? 'font-bold text-danger' : 'text-ink-2'}>
          {used} / {limit}
        </span>
      </div>
      <div className="h-2 rounded-full bg-surface-2 overflow-hidden">
        <div
          className={`h-full rounded-full ${exhausted ? 'bg-danger' : pct > 80 ? 'bg-warn' : 'bg-ok'}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export default function MessagingSettingsClient({
  initial,
  locale,
}: {
  initial: Dashboard;
  locale: Locale;
}) {
  const [dash, setDash] = useState(initial);
  const [waState, waAction] = useActionState(connectWhatsAppAction, {});
  const [emState, emAction] = useActionState(connectEmailAction, {});
  // Architect audit F3 (2026-12-21, live-proven on all 7 toggles): the
  // automations form was uncontrolled (defaultChecked/defaultValue bound
  // to the never-refreshed `dash` snapshot), so the post-action form
  // reset reverted every toggle/quiet-hour/dryRun in the DOM to its
  // pre-save value while the persisted value was correct — and a
  // resubmit silently reverted the save, including dryRun. The fields
  // are now controlled from `settingsForm`, the checkboxes/quiet-hour
  // inputs carry an epoch key bumped in the wrapper on every return
  // (controlled checkbox DOM still reverts on the reset), and a
  // successful save refreshes the dashboard snapshot and re-seeds
  // `settingsForm` from the persisted values, so DOM == persisted and
  // the mode banner / run confirmation read the new dryRun too.
  const [settingsForm, setSettingsForm] = useState(() =>
    settingsFormFrom(initial.settings)
  );
  const [settingsEpoch, setSettingsEpoch] = useState(0);
  const [saveState, saveAction] = useActionState(
    async (
      prev: { error?: string; ok?: boolean },
      formData: FormData
    ) => {
      const result = await saveMessagingSettingsAction(prev, formData);
      setSettingsEpoch((n) => n + 1);
      if (result.ok) void refreshSettings();
      return result;
    },
    {}
  );
  const [running, startRun] = useTransition();
  const [report, setReport] = useState<Awaited<ReturnType<typeof previewMessagingAction>>['report'] | null>(null);
  const [reportKind, setReportKind] = useState<'preview' | 'run' | null>(null);
  // F14 (2026-12-28): non-secret connect fields controlled, so a
  // provider reject (Meta/Resend) cannot wipe them via the form
  // reset. The secrets (accessToken, apiKey) stay uncontrolled on
  // purpose: an error return must keep clearing them.
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [displayNumber, setDisplayNumber] = useState('');
  const [businessAccountId, setBusinessAccountId] = useState('');
  const [fromName, setFromName] = useState('');
  const [fromAddress, setFromAddress] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [confirming, setConfirming] = useState<
    null | { kind: 'disconnect'; channel: 'WHATSAPP' | 'EMAIL' } | { kind: 'run' }
  >(null);

  const s = dash.settings;

  useEffect(() => {
    if (saveState.error) toast.error(saveState.error);
    else if (saveState.ok) toast.success(t(locale, 'messaging.settingsSaved'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveState.ok, saveState.error]);
  useEffect(() => {
    if (waState.error) toast.error(waState.error);
    else if ((waState as { ok?: boolean }).ok) {
      toast.success(t(locale, 'messaging.connectSaved'));
      void refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waState]);
  useEffect(() => {
    if (emState.error) toast.error(emState.error);
    else if ((emState as { ok?: boolean }).ok) {
      toast.success(t(locale, 'messaging.connectSaved'));
      void refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emState]);

  async function refresh() {
    setDash(await getMessagingDashboard());
  }

  // After a successful settings save: pull the persisted snapshot back in
  // and re-seed the controlled form from it (F3). The epoch bump remounts
  // the checkboxes/quiet-hour inputs so the re-seeded values land in the
  // DOM even where they match the typed values. If the refresh fails the
  // typed state (already remounted by the wrapper's epoch bump) stands —
  // it equals what was just saved.
  async function refreshSettings() {
    try {
      const fresh = await getMessagingDashboard();
      setDash(fresh);
      setSettingsForm(settingsFormFrom(fresh.settings));
      setSettingsEpoch((n) => n + 1);
    } catch {
      // Keep the typed values; see above.
    }
  }

  async function doDisconnect(channel: 'WHATSAPP' | 'EMAIL') {
    try {
      await disconnectChannelAction(channel);
      toast.success(t(locale, 'messaging.disconnected'));
    } catch {
      toast.error(t(locale, 't10misc.misc.draftError'));
    }
    setConfirming(null);
    await refresh();
  }

  function doPreview() {
    startRun(async () => {
      const res = await previewMessagingAction();
      if (res.ok) {
        setReport(res.report ?? null);
        setReportKind('preview');
        await refresh();
      }
    });
  }

  function doRun() {
    if (!s.dryRun) {
      setConfirming({ kind: 'run' });
      return;
    }
    executeRun();
  }

  function executeRun() {
    startRun(async () => {
      const res = await runMessagingNowAction();
      if (res.ok) {
        setReport(res.report ?? null);
        setReportKind('run');
        await refresh();
      }
      setConfirming(null);
    });
  }

  const statusLabel = (status: string) => {
    const key = `messaging.st_${status}` as Parameters<typeof t>[1];
    try {
      const v = t(locale, key);
      return v === key ? status : v;
    } catch {
      return status;
    }
  };

  return (
    <div className="space-y-6">
      {/* Mode banner */}
      <div
        className={`rounded-xl border px-4 py-3 text-sm font-semibold flex items-center gap-2 ${
          s.dryRun
            ? 'bg-warn-bg border-warn-line text-warn-text'
            : 'bg-ok-bg border-ok/25 text-ok'
        }`}
      >
        {s.dryRun ? <Eye size={16} /> : <Play size={16} />}
        {s.dryRun ? t(locale, 'messaging.previewBadge') : t(locale, 'messaging.liveBadge')}
      </div>

      {/* WhatsApp connection */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1 flex items-center gap-2">
          <MessageCircle size={15} className="text-ok" />
          {t(locale, 'messaging.whatsappTitle')}
        </h2>
        <p className="text-xs text-ink-2 mb-2">{t(locale, 'messaging.whatsappDesc')}</p>
        <p className="text-xs text-ink-2 mb-4 rounded-lg bg-surface-2 border border-line px-3 py-2">
          {t(locale, 'messaging.whatsappFreeNote')}
        </p>
        {dash.whatsapp.connected ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-ok bg-ok-bg border border-ok/25 rounded-full px-3 py-1">
              <ShieldCheck size={13} /> {t(locale, 'messaging.connected')}
              {dash.whatsapp.displayNumber ? ` · ${dash.whatsapp.displayNumber}` : ''}
            </span>
            {dash.whatsapp.tokenMasked && (
              <span className="text-xs text-ink-2">Token {dash.whatsapp.tokenMasked}</span>
            )}
            <Button variant="secondary" onClick={() => setConfirming({ kind: 'disconnect', channel: 'WHATSAPP' })}>
              <Unplug size={13} /> {t(locale, 'messaging.disconnect')}
            </Button>
          </div>
        ) : (
          <form action={waAction} className="space-y-3 max-w-lg">
            <p className="text-xs text-ink-2">{t(locale, 'messaging.whatsappSetupHint')}</p>
            <Input
              label={t(locale, 'messaging.phoneNumberId')}
              name="phoneNumberId"
              value={phoneNumberId}
              onChange={(e) => setPhoneNumberId(e.target.value)}
              required
              placeholder="123456789012345"
            />
            <div>
              <label htmlFor="wa-access-token" className="block text-xs font-semibold text-ink mb-1.5">
                {t(locale, 'messaging.accessToken')}
              </label>
              <div className="relative">
                <input
                  id="wa-access-token"
                  name="accessToken"
                  required
                  type={showToken ? 'text' : 'password'}
                  className="input pr-12"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label={showToken ? t(locale, 't10misc.settings.hideValue') : t(locale, 't10misc.settings.showValue')}
                  aria-pressed={showToken}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-ink-2 hover:text-ink"
                >
                  {showToken ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Input
                label={t(locale, 'messaging.displayNumber')}
                name="displayNumber"
                value={displayNumber}
                onChange={(e) => setDisplayNumber(e.target.value)}
                placeholder="+1 416-555-0123"
              />
              <Input
                label={t(locale, 'messaging.businessAccountId')}
                name="businessAccountId"
                value={businessAccountId}
                onChange={(e) => setBusinessAccountId(e.target.value)}
              />
            </div>
            {waState.error && <p className="text-xs font-semibold text-danger">{waState.error}</p>}
            <Button variant="primary" type="submit">
              {t(locale, 'messaging.connect')} WhatsApp
            </Button>
            <p className="text-[11px] text-ink-2">{t(locale, 'messaging.tokenSaved')}</p>
          </form>
        )}
      </Card>

      {/* Email connection */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1 flex items-center gap-2">
          <Mail size={15} className="text-info" />
          {t(locale, 'messaging.emailTitle')}
        </h2>
        <p className="text-xs text-ink-2 mb-4">{t(locale, 'messaging.emailDesc')}</p>
        {dash.email.connected ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-ok bg-ok-bg border border-ok/25 rounded-full px-3 py-1">
              <ShieldCheck size={13} /> {t(locale, 'messaging.connected')}
              {dash.email.fromAddress ? ` · ${dash.email.fromAddress}` : ''}
            </span>
            {dash.email.keyMasked && (
              <span className="text-xs text-ink-2">Key {dash.email.keyMasked}</span>
            )}
            <Button variant="secondary" onClick={() => setConfirming({ kind: 'disconnect', channel: 'EMAIL' })}>
              <Unplug size={13} /> {t(locale, 'messaging.disconnect')}
            </Button>
          </div>
        ) : (
          <form action={emAction} className="space-y-3 max-w-lg">
            <p className="text-xs text-ink-2">{t(locale, 'messaging.emailSetupHint')}</p>
            <div className="grid grid-cols-2 gap-3">
              <Input
                label={t(locale, 'messaging.fromName')}
                name="fromName"
                value={fromName}
                onChange={(e) => setFromName(e.target.value)}
                placeholder="Acme Plumbing"
              />
              <Input
                label={t(locale, 'messaging.fromAddress')}
                name="fromAddress"
                value={fromAddress}
                onChange={(e) => setFromAddress(e.target.value)}
                required
                type="email"
                placeholder="hello@acme.ca"
              />
            </div>
            <div>
              <label htmlFor="email-api-key" className="block text-xs font-semibold text-ink mb-1.5">
                {t(locale, 'messaging.apiKey')}
              </label>
              <div className="relative">
                <input
                  id="email-api-key"
                  name="apiKey"
                  required
                  type={showKey ? 'text' : 'password'}
                  className="input pr-12"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? t(locale, 't10misc.settings.hideValue') : t(locale, 't10misc.settings.showValue')}
                  aria-pressed={showKey}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-ink-2 hover:text-ink"
                >
                  {showKey ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>
            {emState.error && <p className="text-xs font-semibold text-danger">{emState.error}</p>}
            <Button variant="primary" type="submit">
              {t(locale, 'messaging.connect')} Email
            </Button>
            <p className="text-[11px] text-ink-2">{t(locale, 'messaging.tokenSaved')}</p>
          </form>
        )}
      </Card>

      {/* Automations */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1">{t(locale, 'messaging.automationsTitle')}</h2>
        <p className="text-xs text-ink-2 mb-4">{t(locale, 'messaging.automationsDesc')}</p>
        <form action={saveAction} className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            {TOGGLES.map((key) => (
              <label
                key={key}
                className="flex items-start gap-3 rounded-xl border border-line bg-surface px-3 py-2.5 cursor-pointer hover:border-line-strong"
              >
                <input
                  type="checkbox"
                  key={`${key}-${settingsEpoch}`}
                  name={key}
                  checked={settingsForm[key]}
                  onChange={(e) =>
                    setSettingsForm((f) => ({ ...f, [key]: e.target.checked }))
                  }
                  className="mt-1 h-4 w-4 rounded-md border-line-strong accent-ok"
                />
                <span>
                  <span className="block text-xs font-bold text-ink">
                    {t(locale, `messaging.t_${key}` as Parameters<typeof t>[1])}
                  </span>
                  <span className="block text-[11px] text-ink-2">
                    {t(locale, `messaging.d_${key}` as Parameters<typeof t>[1])}
                  </span>
                </span>
              </label>
            ))}
          </div>

          <div className="grid gap-4 md:grid-cols-2 pt-2">
            <div className="rounded-xl border border-line px-3 py-2.5">
              <p className="text-xs font-bold text-ink flex items-center gap-1.5 mb-1">
                <Clock size={13} className="text-ink-2" /> {t(locale, 'messaging.quietTitle')}
              </p>
              <p className="text-[11px] text-ink-2 mb-2">{t(locale, 'messaging.quietDesc')}</p>
              <div className="flex items-center gap-2">
                <label className="text-xs text-ink-2">
                  {t(locale, 'messaging.quietStart')}{' '}
                  <input
                    key={`quietStartHour-${settingsEpoch}`}
                    name="quietStartHour"
                    type="number"
                    min={0}
                    max={23}
                    value={settingsForm.quietStartHour}
                    onChange={(e) =>
                      setSettingsForm((f) => ({ ...f, quietStartHour: e.target.value }))
                    }
                    className="input w-20"
                  />
                </label>
                <label className="text-xs text-ink-2">
                  {t(locale, 'messaging.quietEnd')}{' '}
                  <input
                    key={`quietEndHour-${settingsEpoch}`}
                    name="quietEndHour"
                    type="number"
                    min={0}
                    max={23}
                    value={settingsForm.quietEndHour}
                    onChange={(e) =>
                      setSettingsForm((f) => ({ ...f, quietEndHour: e.target.value }))
                    }
                    className="input w-20"
                  />
                </label>
              </div>
            </div>
            <label className="flex items-start gap-3 rounded-xl border border-warn-line bg-warn-bg/60 px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                key={`dryRun-${settingsEpoch}`}
                name="dryRun"
                checked={settingsForm.dryRun}
                onChange={(e) =>
                  setSettingsForm((f) => ({ ...f, dryRun: e.target.checked }))
                }
                className="mt-1 h-4 w-4 rounded-md border-line-strong accent-warn"
              />
              <span>
                <span className="block text-xs font-bold text-ink">
                  {t(locale, 'messaging.dryRunTitle')}
                </span>
                <span className="block text-[11px] text-ink-2">
                  {t(locale, 'messaging.dryRunDesc')}
                </span>
              </span>
            </label>
          </div>

          {saveState.error && <p className="text-xs font-semibold text-danger">{saveState.error}</p>}
          {saveState.ok && <p className="text-xs font-semibold text-ok">{t(locale, 'messaging.settingsSaved')}</p>}
          <Button variant="primary" type="submit">
            {t(locale, 'messaging.saveSettings')}
          </Button>
        </form>
      </Card>

      {/* Quota */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1">{t(locale, 'messaging.quotaTitle')}</h2>
        <p className="text-xs text-ink-2 mb-4">{t(locale, 'messaging.quotaDesc')}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <QuotaBar used={dash.quota.whatsappUsed} limit={dash.quota.whatsappLimit} label={t(locale, 'messaging.whatsappUsage') + t(locale, 'messaging.perMonth')} />
          <QuotaBar used={dash.quota.emailUsed} limit={dash.quota.emailLimit} label={t(locale, 'messaging.emailUsage') + t(locale, 'messaging.perMonth')} />
        </div>
        <div className="mt-4 max-w-md">
          <QuotaBar used={dash.quota.emailDayUsed} limit={dash.quota.emailDayLimit} label={t(locale, 'messaging.emailDayUsage') + t(locale, 'messaging.perDay')} />
        </div>
        {dash.quota.blockedCount > 0 && (
          <p className="text-xs text-warn-text font-semibold mt-3">
            {t(locale, 'messaging.blockedCount')}: {dash.quota.blockedCount}
          </p>
        )}
        <p className="text-[11px] text-ink-2 mt-3">{t(locale, 'messaging.smsNote')}</p>
      </Card>

      {/* Preview & run */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1">{t(locale, 'messaging.previewTitle')}</h2>
        <p className="text-xs text-ink-2 mb-4">{t(locale, 'messaging.previewDesc')}</p>
        <div className="flex flex-wrap gap-2 mb-2">
          <Button variant="secondary" onClick={doPreview} disabled={running} className="disabled:opacity-60 disabled:cursor-not-allowed">
            <Eye size={13} /> {t(locale, 'messaging.previewButton')}
          </Button>
          <Button variant="primary" onClick={doRun} disabled={running} className="disabled:opacity-60 disabled:cursor-not-allowed">
            <Play size={13} /> {t(locale, 'messaging.runNowButton')}
          </Button>
        </div>
        <p className="text-[11px] text-ink-2 mb-3">{t(locale, 'messaging.runNowNote')}</p>
        {running && <p className="text-xs text-ink-2">…</p>}
        {report && reportKind && (
          <div className="rounded-xl border border-line bg-surface-2/60 p-3 text-xs">
            <p className="font-bold text-ink mb-2">
              {reportKind === 'preview' ? t(locale, 'messaging.previewButton') : t(locale, 'messaging.runNowButton')}:
              {' '}{report.evaluated} · {report.sent} {t(locale, 'messaging.reportSent')} · {report.failed} {t(locale, 'messaging.reportFailed')} ·{' '}
              {report.blockedQuota + report.blockedConsent + report.blockedNoContact} {t(locale, 'messaging.reportBlocked')} ·{' '}
              {report.deferredQuietHours} {t(locale, 'messaging.reportDeferred')}
              {report.dryRun && <> · {report.dryRunLogged} {t(locale, 'messaging.reportPreviewed')}</>}
            </p>
            {report.items.length > 0 ? (
              <ul className="space-y-1.5 max-h-64 overflow-auto">
                {report.items.map((it, i) => (
                  <li key={i} className="flex flex-wrap gap-x-2 text-ink-2">
                    <span className="font-semibold text-ink">{it.customerName}</span>
                    <span>{t(locale, `messaging.tpl_${it.template}` as Parameters<typeof t>[1])}</span>
                    <span className="text-ink-2">{it.channel}</span>
                    <span className="font-semibold">{statusLabel(it.status)}</span>
                    {it.detail && <span className="text-ink-2 w-full">{it.detail}</span>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-ink-2">{t(locale, 'messaging.logEmpty')}</p>
            )}
          </div>
        )}
      </Card>

      {/* Audit log */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-ink mb-1">{t(locale, 'messaging.logTitle')}</h2>
        <p className="text-xs text-ink-2 mb-4">{t(locale, 'messaging.inboundNote')}</p>
        {dash.log.length === 0 ? (
          <p className="text-xs text-ink-2">{t(locale, 'messaging.logEmpty')}</p>
        ) : (
          <>
            {/* Desktop table */}
            <div className="overflow-x-auto hidden md:block">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-ink-2 border-b border-line">
                    <th className="py-1.5 pr-2 font-semibold">{t(locale, 'messaging.colWhen')}</th>
                    <th className="py-1.5 pr-2 font-semibold">{t(locale, 'messaging.colChannel')}</th>
                    <th className="py-1.5 pr-2 font-semibold">{t(locale, 'messaging.colTo')}</th>
                    <th className="py-1.5 pr-2 font-semibold">{t(locale, 'messaging.colTemplate')}</th>
                    <th className="py-1.5 font-semibold">{t(locale, 'messaging.colStatus')}</th>
                  </tr>
                </thead>
                <tbody>
                  {dash.log.map((row) => (
                    <tr key={row.id} className="border-b border-line">
                      <td className="py-1.5 pr-2 text-ink-2 whitespace-nowrap">
                        {new Date(row.createdAt).toLocaleString(locale === 'fr' ? 'fr-CA' : 'en-CA')}
                      </td>
                      <td className="py-1.5 pr-2">{row.direction === 'IN' ? '←' : '→'} {row.type}</td>
                      <td className="py-1.5 pr-2">{row.customerName ?? row.recipient}</td>
                      <td className="py-1.5 pr-2">
                        {row.template ? t(locale, `messaging.tpl_${row.template}` as Parameters<typeof t>[1]) : '-'}
                      </td>
                      <td className="py-1.5 font-semibold">{statusLabel(row.status)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {/* Mobile cards */}
            <ul className="space-y-2.5 md:hidden">
              {dash.log.map((row) => (
                <li
                  key={row.id}
                  className="rounded-xl border border-line bg-surface p-3.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="font-bold text-ink truncate">
                      {row.customerName ?? row.recipient}
                    </p>
                    <span className="font-semibold text-ink-2 shrink-0">{statusLabel(row.status)}</span>
                  </div>
                  <p className="text-ink-2 mt-1">
                    {row.direction === 'IN' ? '←' : '→'} {row.type}
                    {row.template && (
                      <> · {t(locale, `messaging.tpl_${row.template}` as Parameters<typeof t>[1])}</>
                    )}
                  </p>
                  <p className="text-ink-2 mt-1">
                    {new Date(row.createdAt).toLocaleString(locale === 'fr' ? 'fr-CA' : 'en-CA')}
                  </p>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
      <ConfirmDialog
        open={confirming !== null}
        locale={locale}
        title={
          confirming?.kind === 'run'
            ? t(locale, 't10misc.confirm.sendTitle')
            : t(locale, 't10misc.confirm.disconnectChannelTitle')
        }
        message={
          confirming?.kind === 'run'
            ? t(locale, 'messaging.confirmRun')
            : t(locale, 't10misc.confirm.disconnectChannelMsg')
        }
        confirmLabel={
          confirming?.kind === 'run'
            ? t(locale, 't10misc.confirm.yesSend')
            : t(locale, 't10misc.confirm.yesDisconnect')
        }
        onConfirm={() => {
          if (confirming?.kind === 'run') executeRun();
          else if (confirming?.kind === 'disconnect') void doDisconnect(confirming.channel);
        }}
        onClose={() => setConfirming(null)}
      />
    </div>
  );
}
