import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { authedBusinessId } from '@/lib/membership';
import { prisma } from '@/lib/prisma';
import { encryptSecret } from '@/lib/crypto';
import {
  googleRedirectUri,
  GOOGLE_TOKEN_URL,
  fetchGoogleAccounts,
} from '@/lib/google-reviews';
import { GOOGLE_BP_STATE_COOKIE } from '../connect/route';

/**
 * Google OAuth callback. Verifies the random state against the cookie
 * (CSRF) and the session's business, exchanges the code for tokens, and
 * stores the connection. Location picking happens on the Reviews page
 * afterwards. No open redirects - we only ever redirect to /reviews.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  // S1: OWNER/ADMIN, same gate as connect (tokens are stored here).
  const auth = await authedBusinessId(['OWNER', 'ADMIN']);
  if (!auth.ok) {
    return NextResponse.redirect(
      new URL(auth.status === 401 ? '/login' : '/reviews?google=forbidden', req.url)
    );
  }
  const businessId = auth.businessId;

  const denied = (reason: string) => {
    const res = NextResponse.redirect(new URL(`/reviews?google=${reason}`, req.url));
    res.cookies.set(GOOGLE_BP_STATE_COOKIE, '', { path: '/api/google/callback', maxAge: 0 });
    return res;
  };

  const error = url.searchParams.get('error');
  if (error) {
    // User denied consent (access_denied) or Google errored - graceful.
    return denied('denied');
  }

  // Random state must match the cookie from /api/google/connect.
  const state = url.searchParams.get('state');
  const jar = await cookies();
  const cookieState = jar.get(GOOGLE_BP_STATE_COOKIE)?.value;
  if (!state || !cookieState || state !== cookieState) {
    return denied('invalid-state');
  }

  const code = url.searchParams.get('code');
  if (!code || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return denied('error');
  }

  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(url.origin),
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenRes.ok) {
      return NextResponse.redirect(new URL('/reviews?google=error', req.url));
    }
    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tokens.access_token) {
      return NextResponse.redirect(new URL('/reviews?google=error', req.url));
    }

    // Best-effort: remember the first Google account id for the reviews call.
    let googleAccountId: string | null = null;
    try {
      const accounts = await fetchGoogleAccounts(tokens.access_token, fetch);
      googleAccountId = accounts[0]?.accountId ?? null;
    } catch {
      googleAccountId = null;
    }

    // Reconnect keeps the previously picked location.
    const prev = await prisma.googleConnection.findUnique({
      where: { businessId },
      select: { locationId: true, locationName: true },
    });
    await prisma.googleConnection.upsert({
      where: { businessId },
      create: {
        businessId,
        googleAccountId,
        // B4.2: OAuth tokens encrypted at rest (AES-256-GCM).
        accessToken: encryptSecret(tokens.access_token),
        refreshToken: tokens.refresh_token ? encryptSecret(tokens.refresh_token) : null,
        expiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
        scopes: tokens.scope ?? null,
      },
      update: {
        googleAccountId,
        accessToken: encryptSecret(tokens.access_token),
        // Only overwrite the refresh token when Google actually returns one.
        ...(tokens.refresh_token ? { refreshToken: encryptSecret(tokens.refresh_token) } : {}),
        expiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
        scopes: tokens.scope ?? null,
      },
    });
    // Preserve the picked location across reconnects.
    if (prev?.locationId) {
      await prisma.googleConnection.update({
        where: { businessId },
        data: { locationId: prev.locationId, locationName: prev.locationName },
      });
    }

    const ok = NextResponse.redirect(new URL('/reviews?google=connected', req.url));
    ok.cookies.set(GOOGLE_BP_STATE_COOKIE, '', { path: '/api/google/callback', maxAge: 0 });
    return ok;
  } catch {
    return denied('error');
  }
}
