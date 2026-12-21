import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { authedBusinessId } from '@/lib/membership';
import { prisma } from '@/lib/prisma';
import { rateLimitDurable, AUTH_LIMIT } from '@/lib/rate-limit-durable';
import { exchangeCode } from '@/lib/quickbooks';
import { encryptSecret } from '@/lib/crypto';
import { QB_STATE_COOKIE, quickbooksConfigured, quickbooksRedirectUri } from '../connect/route';
import { clientIpFromHeaders } from '@/lib/client-ip';

/**
 * GET /api/integrations/quickbooks/callback - Intuit OAuth2 callback.
 * Verifies state (CSRF), exchanges the code, and stores the per-business
 * connection. The company id (realmId) arrives as its own query param.
 * No open redirects - we only ever redirect to /settings.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  // S1: OWNER/ADMIN, same gate as connect (tokens are stored here).
  const auth = await authedBusinessId(['OWNER', 'ADMIN']);
  if (!auth.ok) {
    return NextResponse.redirect(
      new URL(auth.status === 401 ? '/login' : '/settings?quickbooks=forbidden', req.url)
    );
  }
  const businessId = auth.businessId;

  const ip = clientIpFromHeaders(req.headers);
  const rl = await rateLimitDurable(`qb-callback:${ip}`, AUTH_LIMIT);
  if (!rl.ok) {
    return NextResponse.redirect(new URL('/settings?quickbooks=rate-limited', req.url));
  }

  const denied = (reason: string) => {
    const res = NextResponse.redirect(new URL(`/settings?quickbooks=${reason}`, req.url));
    res.cookies.set(QB_STATE_COOKIE, '', { path: '/api/integrations/quickbooks/callback', maxAge: 0 });
    return res;
  };

  if (!quickbooksConfigured()) return denied('not-configured');
  if (url.searchParams.get('error')) return denied('denied'); // user cancelled on Intuit

  const state = url.searchParams.get('state');
  const jar = await cookies();
  const cookieState = jar.get(QB_STATE_COOKIE)?.value;
  if (!state || !cookieState || state !== cookieState) {
    return denied('invalid-state');
  }

  const code = url.searchParams.get('code');
  const realmId = url.searchParams.get('realmId');
  if (!code || !realmId) return denied('error');

  try {
    const tokens = await exchangeCode(
      code,
      quickbooksRedirectUri(url.origin),
      process.env.QUICKBOOKS_CLIENT_ID as string,
      process.env.QUICKBOOKS_CLIENT_SECRET as string
    );
    if (!tokens.ok || !tokens.accessToken || !tokens.refreshToken) {
      return denied('error');
    }
    await prisma.quickBooksConnection.upsert({
      where: { businessId },
      create: {
        businessId,
        realmId,
        // B4.2: OAuth tokens encrypted at rest (AES-256-GCM).
        accessToken: encryptSecret(tokens.accessToken),
        refreshToken: encryptSecret(tokens.refreshToken),
        expiresAt: new Date(Date.now() + (tokens.expiresIn ?? 3600) * 1000),
      },
      update: {
        realmId,
        accessToken: encryptSecret(tokens.accessToken),
        refreshToken: encryptSecret(tokens.refreshToken),
        expiresAt: new Date(Date.now() + (tokens.expiresIn ?? 3600) * 1000),
        lastSyncAt: null, // fresh connection - nothing synced yet
      },
    });
    const ok = NextResponse.redirect(new URL('/settings?quickbooks=connected', req.url));
    ok.cookies.set(QB_STATE_COOKIE, '', { path: '/api/integrations/quickbooks/callback', maxAge: 0 });
    return ok;
  } catch {
    return denied('error');
  }
}
