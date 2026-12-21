'use client';

import React, { useActionState, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, Eye, Users } from '@/components/icons';
import {
  createCampaign,
  updateCampaign,
  previewAudience,
  type MarketingResult,
} from '@/app/actions/marketing';
import { renderTemplate, type Audience } from '@/lib/marketing';
import { t, type Locale } from '@/lib/i18n';
import { Button, Card, Input, Select, Textarea } from '@/components/kit';

const AUDIENCE_KEYS: { value: Audience; labelKey: string; hintKey: string }[] = [
  { value: 'ALL_CUSTOMERS', labelKey: 't10misc.marketing.audienceAll', hintKey: 't10misc.marketing.hintAll' },
  { value: 'WITH_UNPAID', labelKey: 't10misc.marketing.audienceUnpaid', hintKey: 't10misc.marketing.hintUnpaid' },
  { value: 'RECENT_JOBS', labelKey: 't10misc.marketing.audienceRecent', hintKey: 't10misc.marketing.hintRecent' },
];

export default function CampaignForm({
  businessName,
  locale,
  initial,
}: {
  businessName: string;
  locale: Locale;
  initial?: { id: string; name: string; subject: string; body: string; audience: Audience };
}) {
  const router = useRouter();
  const action = initial ? updateCampaign : createCampaign;
  // Architect audit F5 (2026-12-21): React resets the form element when
  // the action returns, reverting the controlled audience select to its
  // first option (ALL_CUSTOMERS) in the DOM while state/preview keep the
  // chosen subset — resubmitting after an error would send to everyone.
  // Bumping the epoch in the wrapper (every return, success or error)
  // remounts the select so `value` re-applies from state.
  const [selectEpoch, setSelectEpoch] = useState(0);
  const [state, formAction, pending] = useActionState<MarketingResult, FormData>(
    async (prev, formData) => {
      const result = await action(prev, formData);
      setSelectEpoch((n) => n + 1);
      return result;
    },
    {}
  );

  const [name, setName] = useState(initial?.name ?? '');
  const [subject, setSubject] = useState(initial?.subject ?? '');
  const [body, setBody] = useState(initial?.body ?? '');
  const [audience, setAudience] = useState<Audience>(initial?.audience ?? 'ALL_CUSTOMERS');
  const [preview, setPreview] = useState<{ count: number; sample: { name: string; phone: string | null }[] } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    if (state?.ok && state.id) {
      router.push(`/marketing/${state.id}`);
    }
  }, [state, router]);

  async function handlePreview() {
    setPreviewLoading(true);
    const res = await previewAudience(audience);
    setPreviewLoading(false);
    if ('error' in res) {
      setPreview(null);
    } else {
      setPreview(res);
    }
  }

  const audienceHint = AUDIENCE_KEYS.find((a) => a.value === audience)?.hintKey;
  const livePreview = renderTemplate(body || t(locale, 't10misc.marketing.previewFallback'), {
    name: t(locale, 't10misc.marketing.previewSampleName'),
    business: businessName,
  });
  const recipientLine = preview
    ? t(locale, 't10misc.marketing.recipients')
        .replace('{count}', String(preview.count))
        .replace('{s}', preview.count === 1 ? '' : 's')
    : '';

  return (
    <form action={formAction} className="space-y-6 max-w-3xl">
      {initial && <input type="hidden" name="id" value={initial.id} />}
      {state?.error && (
        <div className="flex items-start gap-2 bg-danger-bg border border-danger/30 text-danger text-xs font-medium rounded-xl px-3 py-2.5">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>{state.error}</span>
        </div>
      )}

      <Card className="p-6 space-y-4">
        <Input
          label={t(locale, 't10misc.marketing.campaignName')}
          name="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
          placeholder={t(locale, 't10misc.marketing.campaignNamePlaceholder')}
        />

        <div>
          <Select
            key={`audience-${selectEpoch}`}
            label={t(locale, 't10misc.marketing.audience')}
            name="audience"
            value={audience}
            onChange={(e) => setAudience(e.target.value as Audience)}
            options={AUDIENCE_KEYS.map((a) => ({
              value: a.value,
              label: t(locale, a.labelKey),
            }))}
          />
          <div className="flex items-center justify-between mt-1.5">
            <p className="text-[11px] text-ink-2">{audienceHint ? t(locale, audienceHint) : ''}</p>
            <button
              type="button"
              onClick={handlePreview}
              disabled={previewLoading}
              className="inline-flex items-center gap-1.5 min-h-[44px] text-xs font-semibold text-ink hover:text-ink-2 disabled:opacity-60"
            >
              <Users size={13} />
              {previewLoading ? t(locale, 't10misc.marketing.checking') : t(locale, 't10misc.marketing.previewAudience')}
            </button>
          </div>
          {preview && (
            <div className="mt-2 bg-surface-2 border border-line rounded-xl px-3 py-2.5">
              <p className="text-xs font-bold text-ink">{recipientLine}</p>
              {preview.sample.length > 0 && (
                <p className="text-[11px] text-ink mt-0.5">
                  {t(locale, 't10misc.marketing.samplePrefix')}{preview.sample.map((s) => s.name).join(', ')}
                  {preview.count > preview.sample.length && '…'}
                </p>
              )}
              {preview.count === 0 && (
                <p className="text-[11px] text-ink mt-0.5">
                  {t(locale, 't10misc.marketing.noMatch')}
                </p>
              )}
            </div>
          )}
        </div>

        <Input
          label={t(locale, 't10misc.marketing.subject')}
          name="subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          required
          maxLength={160}
          placeholder={t(locale, 't10misc.marketing.subjectPlaceholder')}
        />

        <Textarea
          label={t(locale, 't10misc.marketing.message')}
          hint={t(locale, 't10misc.marketing.messageHint')}
          name="body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          required
          maxLength={4000}
          rows={6}
          placeholder={t(locale, 't10misc.marketing.messagePlaceholder')}
        />
      </Card>

      <Card className="p-6">
        <h3 className="text-sm font-bold text-ink flex items-center gap-2 mb-3">
          <Eye size={14} className="text-ink-2" /> {t(locale, 't10misc.marketing.livePreview')}
        </h3>
        <div className="bg-surface-2 border border-line rounded-xl p-4">
          <p className="text-xs font-bold text-ink">{subject || t(locale, 't10misc.marketing.previewSubjectFallback')}</p>
          <p className="text-sm text-ink-2 mt-1.5 whitespace-pre-wrap">{livePreview}</p>
        </div>
        <p className="text-[11px] text-ink-2 mt-2">
          {t(locale, 't10misc.marketing.previewNote')}
        </p>
      </Card>

      <div className="flex items-center gap-2">
        <Button
          variant="primary"
          type="submit"
          disabled={pending}
          className="disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {pending ? t(locale, 't10misc.marketing.savingBtn') : initial ? t(locale, 't10misc.marketing.saveChanges') : t(locale, 't10misc.marketing.saveDraft')}
        </Button>
        <Button
          variant="secondary"
          type="button"
          onClick={() => router.back()}
        >
          {t(locale, 't10misc.marketing.cancel')}
        </Button>
      </div>

      <p className="text-[11px] text-ink-2">
        {t(locale, 't10misc.marketing.neverSends')}
      </p>
    </form>
  );
}
