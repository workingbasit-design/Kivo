"use client";

import React from 'react';
import { useActionState } from 'react';
import { LogIn, AlertCircle } from '@/components/icons';
import { verifyTotpLogin } from '@/app/actions/totp';
import { useT } from '@/components/LanguageToggle';
import { Button, Card, Input } from '@/components/kit';

/**
 * S2: second-factor form for Google sign-in (the password login renders
 * the same step inline on /login from action state; a Google redirect
 * cannot, so the challenge arrives via an HttpOnly cookie read by the
 * server page and passed here). Submits to the existing verifyTotpLogin
 * action — same challenge, rate limit, and backup-code handling.
 */
export default function TotpChallengeForm({ challenge }: { challenge: string }) {
  const { t } = useT();
  const verifyAction = async (_prev: unknown, formData: FormData) =>
    verifyTotpLogin(challenge, String(formData.get('code') ?? ''));
  const [state, formAction, isPending] = useActionState(
    verifyAction,
    null as unknown as { error?: string } | null
  );

  return (
    <Card className="p-6 sm:p-8">
      <h1 className="text-2xl font-bold tracking-tight text-ink">
        {t('t10misc.auth.totpTitle') ?? 'Check your authenticator app'}
      </h1>
      <p className="text-sm text-ink-2 mt-1 mb-6">
        {t('t10misc.auth.totpSubtitle') ?? 'Enter the 6-digit code from your authenticator app.'}
      </p>
      <form action={formAction} className="space-y-4">
        <Input
          label={t('t10misc.auth.totpLabel') ?? 'Verification code'}
          name="code"
          type="text"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          maxLength={9}
        />
        {state?.error && (
          <div
            role="alert"
            className="flex items-start gap-2 bg-danger-bg border border-line text-danger text-xs font-medium rounded-xl px-3 py-2.5"
          >
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span>{state.error}</span>
          </div>
        )}
        <Button type="submit" disabled={isPending} block>
          <LogIn size={16} />
          {isPending
            ? (t('t10misc.auth.verifying') ?? 'Verifying…')
            : (t('t10misc.auth.verifyButton') ?? 'Verify')}
        </Button>
      </form>
    </Card>
  );
}
