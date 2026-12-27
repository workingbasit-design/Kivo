'use server';

import { headers } from 'next/headers';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, AUTH_LIMIT } from '@/lib/rate-limit-durable';
import {
  newResetToken,
  hashResetToken,
  isResetTokenUsable,
  RESET_TOKEN_TTL_MS,
} from '@/lib/password-reset';
import { sendPlatformEmail } from '@/lib/messaging/platform-email';
import { getActiveMembershipForUser } from '@/lib/membership';
import { auditUserAction } from '@/lib/audit';
import { passwordResetEmail } from '@/lib/messaging/email-templates';
import { appBaseUrl } from '@/lib/app-url';
import { clientIpFromHeaders } from '@/lib/client-ip';

export type ResetResult = { error?: string; ok?: boolean };

const emailSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).email('Enter a valid email.'),
});

const confirmSchema = z.object({
  token: z.string().trim().min(1).max(128),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/\d/, 'Password must contain a number'),
});

async function clientKey(prefix: string): Promise<string> {
  const h = await headers();
  const ip = clientIpFromHeaders(h);
  return `${prefix}:${ip}`;
}

function tooMany(ret: { retryAfterMs: number }): ResetResult {
  const secs = Math.max(1, Math.ceil(ret.retryAfterMs / 1000));
  return {
    error: `Too many attempts. Please try again in ${secs} second${secs === 1 ? '' : 's'}.`,
  };
}

/**
 * Request a password-reset link. ALWAYS returns { ok: true } for a valid
 * email shape - even when no account exists - so the endpoint can never be
 * used to enumerate registered emails.
 */
export async function requestPasswordReset(
  _prev: ResetResult,
  formData: FormData
): Promise<ResetResult> {
  const rl = await rateLimitDurable(await clientKey('pw-reset'), AUTH_LIMIT);
  if (!rl.ok) return tooMany(rl);

  const parsed = emailSchema.safeParse({ email: formData.get('email') });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Enter a valid email.' };
  }
  const { email } = parsed.data;

  // Per-email bucket alongside the per-IP one: without it, an attacker
  // could flood one victim's inbox with reset emails by rotating IPs.
  const rlEmail = await rateLimitDurable(`pw-reset-email:${email}`, AUTH_LIMIT);
  if (!rlEmail.ok) return tooMany(rlEmail);

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, passwordHash: true },
  });

  // Password resets only make sense for password accounts. Google-only
  // accounts (no passwordHash) get the same silent success - no enumeration.
  if (user?.passwordHash) {
    const token = newResetToken();
    const tokenHash = hashResetToken(token);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    await prisma.$transaction([
      // One live token per user: retire any older unused ones.
      prisma.passwordResetToken.deleteMany({
        where: { userId: user.id, usedAt: null },
      }),
      prisma.passwordResetToken.create({
        data: { userId: user.id, tokenHash, expiresAt },
      }),
    ]);

    const base = await appBaseUrl();
    if (base) {
      const link = `${base}/reset-password/${token}`;
      const firstName = (user.name ?? '').trim().split(/\s+/)[0] || 'there';
      // Best-effort: a missing RESEND_API_KEY only skips the email (logged
      // server-side); the request itself still "succeeds" - no enumeration.
      const tpl = passwordResetEmail(firstName, link);
      await sendPlatformEmail(user.email, tpl.subject, tpl.text, {
        fromName: 'EveryJob',
        htmlBody: tpl.html,
      });
    }
  }

  return { ok: true };
}

/**
 * Set a new password from a reset token. Single-use: marks the token used
 * and invalidates ALL existing sessions for the user (a compromised old
 * password must not leave live sessions behind).
 */
export async function resetPassword(
  _prev: ResetResult,
  formData: FormData
): Promise<ResetResult> {
  const rl = await rateLimitDurable(await clientKey('pw-reset-confirm'), AUTH_LIMIT);
  if (!rl.ok) return tooMany(rl);

  const parsed = confirmSchema.safeParse({
    token: formData.get('token'),
    password: formData.get('password'),
  });
  if (!parsed.success) {
    return { error: 'This reset link is invalid. Please request a new one.' };
  }

  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashResetToken(parsed.data.token) },
  });
  if (!row || !isResetTokenUsable(row)) {
    return {
      error: 'This reset link is invalid or has expired. Please request a new one.',
    };
  }

  // B7.3a: reject breached passwords (fail-open on HIBP outage).
  const { isPasswordBreached } = await import('@/lib/breached-passwords');
  const breach = await isPasswordBreached(parsed.data.password);
  if (breach.breached) {
    return { error: 'This password has appeared in a data breach. Please choose a different one.' };
  }

  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  // S9 (2026-12-27 architect): claim the token conditionally inside the
  // transaction. The old check-then-unconditional usedAt let two
  // concurrent confirms both succeed, last password winning. The token
  // table has no businessId (not a tenant model), so the claim scopes
  // by id + userId + usedAt null; count 0 means another confirm won.
  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.passwordResetToken.updateMany({
      where: { id: row.id, userId: row.userId, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claim.count === 0) return false;
    await tx.user.update({
      where: { id: row.userId },
      data: { passwordHash },
    });
    // Invalidate every session: the password change must log the user out
    // everywhere, including any attacker-held session.
    await tx.session.deleteMany({ where: { userId: row.userId } });
    return true;
  });
  if (!claimed) {
    return {
      error: 'This reset link is invalid or has expired. Please request a new one.',
    };
  }

  // F1b: the reset ran against the token's userId (no session exists at
  // this point). A missing membership means there is no business to scope
  // the row to, so nothing is logged.
  try {
    const membership = await getActiveMembershipForUser(row.userId);
    if (membership) {
      await auditUserAction(
        prisma,
        { businessId: membership.businessId, user: { id: row.userId } },
        'PASSWORD_CHANGE',
        'User',
        row.userId
      );
    }
  } catch (err) {
    console.error('password-reset: audit write failed for resetPassword', { error: err });
  }

  return { ok: true };
}
