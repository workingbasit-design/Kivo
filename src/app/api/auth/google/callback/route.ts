import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';
import { createSession } from '@/lib/auth';
import { googleOAuthConfigured } from '@/lib/google-reviews';
import {
  exchangeCodeForTokens,
  verifyGoogleIdToken,
  resolveGoogleAccount,
  safeRedirectPath,
} from '@/lib/google-auth';
import { rateLimitDurable, AUTH_LIMIT } from '@/lib/rate-limit-durable';
import { clientIpFromHeaders } from '@/lib/client-ip';
import { defaultFeatureFlags } from '@/lib/feature-flags';
import {
  signTotpChallenge,
  needsTotpChallenge,
  TOTP_CHALLENGE_COOKIE,
  GOOGLE_PENDING_LINK_COOKIE,
  TOTP_CHALLENGE_TTL_SECONDS,
} from '@/lib/totp';

const STATE_COOKIE = 'google_oauth_state';

function loginRedirect(req: Request, code: string): NextResponse {
  return NextResponse.redirect(new URL(`/login?google=${code}`, req.url));
}

/**
 * Google sign-in callback.
 * 1. Verify the state matches the cookie we set (CSRF protection).
 * 2. Exchange the code, then verify the ID token signature + claims
 *    (issuer, audience, expiry, nonce, verified email).
 * 3. Resolve the account: existing googleId → log in; verified-email match
 *    → link googleId and log in (never a duplicate); otherwise create a
 *    fresh Canadian business tenant + owner, same as password signup.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const origin = url.origin;

  // Rate-limit the callback per IP - same budget as password auth.
  const ip = clientIpFromHeaders(req.headers);
  const rl = await rateLimitDurable(`google-callback:${ip}`, AUTH_LIMIT);
  if (!rl.ok) return loginRedirect(req, 'rate-limited');

  if (!googleOAuthConfigured()) return loginRedirect(req, 'not-configured');

  if (url.searchParams.get('error')) {
    return loginRedirect(req, 'denied');
  }

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const store = await cookies();
  const raw = store.get(STATE_COOKIE)?.value;
  store.delete(STATE_COOKIE);
  let saved: { state?: string; nonce?: string; returnTo?: string } = {};
  try {
    saved = raw ? JSON.parse(raw) : {};
  } catch {
    saved = {};
  }
  if (!code || !state || !saved.state || state !== saved.state || !saved.nonce) {
    return loginRedirect(req, 'session-mismatch');
  }

  const exchanged = await exchangeCodeForTokens({
    code,
    clientId: process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    redirectUri: `${origin.replace(/\/$/, '')}/api/auth/google/callback`,
  });
  if (!exchanged.ok) return loginRedirect(req, 'token-exchange');

  const verified = await verifyGoogleIdToken({
    idToken: exchanged.idToken,
    clientId: process.env.GOOGLE_CLIENT_ID!,
    expectedNonce: saved.nonce,
  });
  if (!verified.ok) {
    return loginRedirect(req, verified.error === 'email_unverified' ? 'email-unverified' : 'verify-failed');
  }
  const claims = verified.claims;

  const byGoogleId = claims.sub
    ? await prisma.user.findUnique({
        where: { googleId: claims.sub },
        select: { id: true, totpEnabled: true },
      })
    : null;
  const byEmail = await prisma.user.findUnique({
    where: { email: claims.email.toLowerCase() },
    select: { id: true, totpEnabled: true },
  });

  const resolution = resolveGoogleAccount(claims, byGoogleId, byEmail);
  const returnTo = safeRedirectPath(saved.returnTo);

  if (resolution.action === 'login' || resolution.action === 'link') {
    const target =
      byGoogleId?.id === resolution.userId
        ? byGoogleId
        : byEmail?.id === resolution.userId
          ? byEmail
          : null;
    // S2: Google sign-in must not bypass TOTP. A TOTP-enabled account
    // gets NO session here — only the same signed challenge the password
    // login issues, carried to /login/totp in an HttpOnly cookie. A
    // verified-email link is parked and attached only after the TOTP
    // step passes (verifyTotpLogin), so a Google-only attacker cannot
    // attach their identity to a TOTP-protected account either.
    if (needsTotpChallenge(target)) {
      const res = NextResponse.redirect(new URL('/login/totp', req.url));
      const cookieOpts = {
        httpOnly: true,
        sameSite: 'lax' as const,
        secure: process.env.NODE_ENV === 'production',
        path: '/login/totp',
        maxAge: TOTP_CHALLENGE_TTL_SECONDS,
      };
      res.cookies.set(TOTP_CHALLENGE_COOKIE, signTotpChallenge(resolution.userId), cookieOpts);
      if (resolution.action === 'link' && claims.sub) {
        res.cookies.set(
          GOOGLE_PENDING_LINK_COOKIE,
          `${resolution.userId}:${claims.sub}`,
          cookieOpts
        );
      }
      return res;
    }
    if (resolution.action === 'link') {
      // Verified-email link: attach this Google identity to the existing
      // account instead of creating a duplicate.
      await prisma.user.update({
        where: { id: resolution.userId },
        data: { googleId: claims.sub },
      });
    }
    await createSession(resolution.userId);
    return NextResponse.redirect(new URL(returnTo, req.url));
  }

  if (resolution.action === 'error') {
    return loginRedirect(req, 'email-unverified');
  }

  // Fresh Google user: same Canadian business-tenant setup as password signup.
  // By signing up, the user agrees to the Terms of Service (18+ requirement
  // included) and Privacy Policy linked on the register page.
  const email = claims.email.toLowerCase();
  const name = claims.name?.trim() || email.split('@')[0];
  const business = await prisma.business.create({
    data: {
      name,
      regionCode: 'CA',
      currency: 'CAD',
      timezone: 'America/Toronto',
      // Instant (event-driven) notifications ON from day one — see
      // defaultFeatureFlags(): without it the F10 event stream never fires.
      featureFlags: defaultFeatureFlags(),
      // Zero-config defaults: Mon-Fri 8am-6pm. Changeable in settings.
      workingHours: JSON.stringify({
        mon: ['08:00', '18:00'],
        tue: ['08:00', '18:00'],
        wed: ['08:00', '18:00'],
        thu: ['08:00', '18:00'],
        fri: ['08:00', '18:00'],
      }),
    },
  });

  // M9: role + business assignment live on Membership, not the User row.
  const owner = await prisma.user.create({
    data: {
      name,
      email,
      // Unusable password: this account signs in via Google only.
      // 64 random bytes through bcrypt so no password can ever match.
      passwordHash: await bcrypt.hash(
        `google-only:${crypto.randomUUID()}:${Date.now()}`,
        12
      ),
      googleId: claims.sub,
    },
  });
  await prisma.membership.create({
    data: {
      userId: owner.id,
      businessId: business.id,
      role: 'ADMIN',
      status: 'ACTIVE',
    },
  });

  await createSession(owner.id);
  // New Google users are asked for a Canadian contact number (skippable).
  return NextResponse.redirect(new URL('/welcome', req.url));
}
