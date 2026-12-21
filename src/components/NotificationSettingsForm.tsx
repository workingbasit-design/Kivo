'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Bell } from '@/components/icons';
import { toast } from 'sonner';
import { Button, Card } from '@/components/kit';
import { t, type Locale } from '@/lib/i18n';
import {
  NOTIFICATION_TYPES,
  type NotificationSettings,
  type NotificationType,
} from '@/lib/notification-prefs';
import { saveNotificationSettingsAction } from '@/app/actions/notifications';

/**
 * Per-type notification toggles for /settings. Plain-language labels, all on
 * by default. Unchecked boxes submit nothing - the server action reads every
 * known type explicitly (missing = off), so the form can never half-save.
 */
export default function NotificationSettingsForm({
  initial,
  instantOn = true,
  locale = 'en',
  savedMessage,
  heading,
}: {
  initial: NotificationSettings;
  /** Master switch for the F10 instant (event-driven) notification stream. */
  instantOn?: boolean;
  locale?: Locale;
  savedMessage: string;
  /**
   * Section heading (icon tile + title + description, ChatGPT Settings
   * redesign). Replaces the plain h2 + hint when the page supplies it.
   */
  heading?: ReactNode;
}) {
  const [values, setValues] = useState<NotificationSettings>(initial);
  const [instant, setInstant] = useState(instantOn);
  const [saved, setSaved] = useState(false);
  // Architect audit F2 (2026-12-21, live-proven on notify_instant): React
  // resets the form element when the function action returns, flipping
  // these controlled checkboxes to unchecked in the DOM while state keeps
  // the saved values — every toggle looked OFF right after a save, and a
  // resubmit would post none of them (missing = off server-side), turning
  // every notification off. Bumping the epoch in the action wrapper (on
  // every return, success or error) remounts the checkboxes so `checked`
  // re-applies from state. Same pattern as SettingsForm (27e73d6a).
  const [checkboxEpoch, setCheckboxEpoch] = useState(0);

  const toggle = (key: NotificationType) =>
    setValues((v) => ({ ...v, [key]: !v[key] }));

  return (
    <Card className="p-5 md:p-6">
      {heading ?? (
        <>
          <h2 className="text-sm font-bold text-ink mb-1 flex items-center gap-2">
            <Bell size={14} /> {t(locale, 'notifications.settingsTitle')}
          </h2>
          <p className="text-xs text-ink-2 mb-4">{t(locale, 'notifications.settingsHint')}</p>
        </>
      )}
      <form
        action={async (formData: FormData) => {
          await saveNotificationSettingsAction(formData);
          setCheckboxEpoch((n) => n + 1);
          setSaved(true);
          toast.success(savedMessage);
        }}
        className="space-y-1"
      >
        {/* Master switch for the instant (event-driven) stream: bookings,
            leads and quote decisions as they happen. Off keeps only the
            daily-summary builders (job tomorrow, overdue, ...). */}
        <label className="flex items-start gap-3 rounded-xl px-3 py-3 min-h-[52px] cursor-pointer hover:bg-surface-2 transition-colors border-b border-line mb-1">
          <input
            type="checkbox"
            key={`notify_instant-${checkboxEpoch}`}
            name="notify_instant"
            checked={instant}
            onChange={() => setInstant((v) => !v)}
            className="mt-1 h-5 w-5 shrink-0 rounded accent-ink"
          />
          <span>
            <span className="block text-[14px] font-semibold text-ink">
              {t(locale, 'notifications.instantTitle')}
            </span>
            <span className="block text-xs text-ink-2">
              {t(locale, 'notifications.instantHint')}
            </span>
          </span>
        </label>
        {NOTIFICATION_TYPES.map((key) => (
          <label
            key={key}
            className="flex items-start gap-3 rounded-xl px-3 py-3 min-h-[52px] cursor-pointer hover:bg-surface-2 transition-colors"
          >
            <input
              type="checkbox"
              key={`notify_${key}-${checkboxEpoch}`}
              name={`notify_${key}`}
              checked={values[key]}
              onChange={() => toggle(key)}
              className="mt-1 h-5 w-5 shrink-0 rounded accent-ink"
            />
            <span>
              <span className="block text-[14px] font-semibold text-ink">
                {t(locale, `notifications.type_${key}`)}
              </span>
              <span className="block text-xs text-ink-2">
                {t(locale, `notifications.desc_${key}`)}
              </span>
            </span>
          </label>
        ))}
        <div className="pt-3 flex items-center gap-3">
          <Button variant="primary" type="submit">
            {t(locale, 'notifications.saveSettings')}
          </Button>
          {saved && (
            <p role="status" className="text-xs font-medium text-ok">
              {savedMessage}
            </p>
          )}
        </div>
      </form>
    </Card>
  );
}
