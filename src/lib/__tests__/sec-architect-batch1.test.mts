/**
 * Batch 1 security fixes (2026-12-21 architect audit S1/S2/S3):
 *  - S1: API-route role gates via authedBusinessId() (dynamic persona
 *    matrix through the auth-matrix stub + source-pattern route table).
 *  - S2: Google sign-in TOTP decision + challenge round-trip + callback
 *    source pattern (challenge issued, no session, link parked).
 *  - S3: SSRF literal table (bracketed IPv6, mapped, NAT64, CGNAT, …),
 *    DNS all-records-must-be-public, httpsOnly, push-subscribe guard.
 */
import { describe, it, test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'node:module';
import {
  assertPublicUrl,
  isBlockedIp,
  SsrfError,
  ssrfHooks,
} from '../ssrf.ts';
import {
  needsTotpChallenge,
  signTotpChallenge,
  verifyTotpChallenge,
  TOTP_CHALLENGE_COOKIE,
  GOOGLE_PENDING_LINK_COOKIE,
} from '../totp.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

/* ------------------------------------------------------------------ S3 */

describe('S3 isBlockedIp literal table', () => {
  const blocked = [
    // IPv4 private / special
    '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '127.0.0.1', '127.53.0.1', '169.254.169.254', '0.0.0.0', '0.1.2.3',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '198.18.0.1',
    // CGNAT 100.64/10 (S3)
    '100.64.0.1', '100.100.0.1', '100.127.255.255',
    // IPv6, incl. bracketed as new URL().hostname returns them (S3 core)
    '::1', '[::1]', '::', '[::]', '0:0:0:0:0:0:0:1',
    'fe80::1', '[fe80::1]', 'fe90::1', 'febf::ffff', // fe80::/10, not just fe80:
    'fc00::1', 'fd12:3456::1', // fc00::/7 ULA
    'ff02::1', // multicast
    '::ffff:127.0.0.1', '[::ffff:7f00:1]', '::ffff:7f00:0001', // mapped hex
    '::ffff:10.0.0.5', '::ffff:a9fe:a9fe', // mapped 169.254.169.254
    '64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', // NAT64
    '64:ff9b:1::1', // local-use NAT64
    '100::1', '2001:db8::1', '2001::1', '2001:20::1', '2002:7f00:1::1', // 6to4 loopback
    'fe80::1%en0', // zone id
    'not-an-ip', '999.1.1.1', '::fffff', '12345::', // fail closed
  ];
  for (const ip of blocked) {
    it(`blocks ${ip}`, () => assert.equal(isBlockedIp(ip), true));
  }

  const allowed = [
    '8.8.8.8', '1.1.1.1', '142.250.72.14',
    '100.63.255.255', '100.128.0.1', // just outside CGNAT /10
    '172.15.0.1', '172.32.0.1', // just outside 172.16/12
    '2606:4700:4700::1111', '[2606:4700:4700::1111]',
    '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808',
    'fec0::1', // deprecated site-local: outside fe80::/10, not blocked
  ];
  for (const ip of allowed) {
    it(`allows public ${ip}`, () => assert.equal(isBlockedIp(ip), false));
  }
});

describe('S3 assertPublicUrl', () => {
  afterEach(() => {
    ssrfHooks.allowLoopback = false;
  });

  it('rejects bracketed IPv6 literals (the S3 bypass)', async () => {
    for (const url of [
      'https://[::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'http://[64:ff9b::a9fe:a9fe]/latest/meta-data/',
      'https://100.64.0.1/hook',
    ]) {
      await assert.rejects(assertPublicUrl(url), SsrfError, url);
    }
  });

  it('allows public IPv6 / IPv4 literals', async () => {
    assert.ok((await assertPublicUrl('https://[2606:4700:4700::1111]/hook')).startsWith('https://'));
    assert.ok((await assertPublicUrl('https://8.8.8.8/hook')).startsWith('https://'));
  });

  it('rejects localhost names without relying on DNS', async () => {
    ssrfHooks.lookup = async () => [{ address: '8.8.8.8' }]; // even if DNS lies
    await assert.rejects(assertPublicUrl('http://localhost:3000/hook'), SsrfError);
    await assert.rejects(assertPublicUrl('https://foo.localhost/hook'), SsrfError);
  });

  it('requires ALL DNS records public (multi-record smuggling)', async () => {
    ssrfHooks.lookup = async () => [{ address: '8.8.8.8' }, { address: '10.0.0.1' }];
    await assert.rejects(assertPublicUrl('https://mixed.example/hook'), SsrfError);
    ssrfHooks.lookup = async () => [{ address: '2606:4700:4700::1111' }, { address: '::1' }];
    await assert.rejects(assertPublicUrl('https://mixed.example/hook'), SsrfError);
    ssrfHooks.lookup = async () => [{ address: '8.8.8.8' }, { address: '1.1.1.1' }];
    assert.ok(await assertPublicUrl('https://mixed.example/hook'));
    ssrfHooks.lookup = async () => [];
    await assert.rejects(assertPublicUrl('https://empty.example/hook'), SsrfError);
  });

  it('still accepts a legacy single-{address} lookup stub', async () => {
    ssrfHooks.lookup = async () => ({ address: '8.8.8.8' });
    assert.ok(await assertPublicUrl('https://one.example/hook'));
    ssrfHooks.lookup = async () => ({ address: '192.168.0.1' });
    await assert.rejects(assertPublicUrl('https://one.example/hook'), SsrfError);
  });

  it('httpsOnly rejects http (push endpoints)', async () => {
    ssrfHooks.lookup = async () => [{ address: '8.8.8.8' }];
    await assert.rejects(
      assertPublicUrl('http://push.example/sub', { httpsOnly: true }),
      SsrfError
    );
    assert.ok(await assertPublicUrl('https://push.example/sub', { httpsOnly: true }));
    await assert.rejects(
      assertPublicUrl('https://[::1]/sub', { httpsOnly: true }),
      SsrfError
    );
  });

  it('push subscribe route enforces https-only + assertPublicUrl (source)', () => {
    const src = read('app/api/push/subscribe/route.ts');
    assert.match(src, /assertPublicUrl\(endpoint, \{ httpsOnly: true \}\)/);
    const sender = read('lib/webpush.ts');
    assert.match(sender, /assertPublicUrl\(sub\.endpoint, \{ httpsOnly: true \}\)/);
  });
});

/* ------------------------------------------------------------------ S2 */

describe('S2 Google sign-in TOTP gate', () => {
  before(() => {
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  it('needsTotpChallenge only for totpEnabled accounts', () => {
    assert.equal(needsTotpChallenge({ totpEnabled: true }), true);
    assert.equal(needsTotpChallenge({ totpEnabled: false }), false);
    assert.equal(needsTotpChallenge({}), false);
    assert.equal(needsTotpChallenge(null), false);
    assert.equal(needsTotpChallenge(undefined), false);
  });

  it('challenge issued for Google round-trips to the userId, expires', () => {
    const now = 1_700_000_000_000;
    const challenge = signTotpChallenge('user-123', now);
    assert.equal(verifyTotpChallenge(challenge, now + 60_000), 'user-123');
    assert.equal(verifyTotpChallenge(challenge, now + 6 * 60_000), null);
    assert.equal(verifyTotpChallenge(`${challenge}x`, now), null);
  });

  it('google callback: TOTP branch issues challenge, no session, link parked (source)', () => {
    const src = read('app/api/auth/google/callback/route.ts');
    // totpEnabled is actually selected for both lookup paths.
    assert.equal(src.match(/totpEnabled: true/g)?.length, 2);
    const totpBranch = src.indexOf('if (needsTotpChallenge(target))');
    assert.ok(totpBranch > 0, 'TOTP branch present');
    const branchEnd = src.indexOf("if (resolution.action === 'link')", totpBranch);
    const branch = src.slice(totpBranch, branchEnd);
    assert.match(branch, /signTotpChallenge\(resolution\.userId\)/);
    assert.match(branch, /TOTP_CHALLENGE_COOKIE/);
    assert.match(branch, /GOOGLE_PENDING_LINK_COOKIE/);
    assert.match(branch, /\/login\/totp/);
    assert.doesNotMatch(branch, /createSession/, 'no session before TOTP');
    assert.doesNotMatch(branch, /prisma\.user\.update/, 'link not attached before TOTP');
    // Non-TOTP path unchanged: link + session + returnTo still present after.
    const after = src.slice(branchEnd);
    assert.match(after, /createSession\(resolution\.userId\)/);
    assert.match(after, /returnTo/);
  });

  it('pending link is consumed only inside verifyTotpLogin success paths (source)', () => {
    const src = read('app/actions/totp.ts');
    assert.match(src, /consumeGooglePendingLink\(user\.id\)/);
    assert.equal(src.match(/await consumeGooglePendingLink\(user\.id\)/g)?.length, 2);
    // Cookie names are the shared constants, not string copies.
    assert.ok(TOTP_CHALLENGE_COOKIE.length > 0 && GOOGLE_PENDING_LINK_COOKIE.length > 0);
    const page = read('app/(auth)/login/totp/page.tsx');
    assert.match(page, /verifyTotpChallenge/);
    assert.match(page, /redirect\('\/login'\)/);
  });
});

/* ------------------------------------------------------------------ S1 */

describe('S1 route role table (source pattern)', () => {
  // route file -> exact allowed roles passed to authedBusinessId()
  const table: Record<string, string> = {
    'app/api/stripe/connect/route.ts': "['OWNER']",
    'app/api/stripe/callback/route.ts': "['OWNER']",
    'app/api/integrations/api-keys/route.ts': "['OWNER', 'ADMIN']",
    'app/api/integrations/webhooks/route.ts': "['OWNER', 'ADMIN']",
    'app/api/export/route.ts': "['OWNER', 'ADMIN']",
    'app/api/integrations/quickbooks/connect/route.ts': "['OWNER', 'ADMIN']",
    'app/api/integrations/quickbooks/callback/route.ts': "['OWNER', 'ADMIN']",
    'app/api/integrations/quickbooks/disconnect/route.ts': "['OWNER', 'ADMIN']",
    'app/api/integrations/quickbooks/sync/route.ts': "['OWNER', 'ADMIN']",
    'app/api/google/connect/route.ts': "['OWNER', 'ADMIN']",
    'app/api/google/callback/route.ts': "['OWNER', 'ADMIN']",
    'app/api/reports/run/route.ts': "['OWNER', 'ADMIN', 'DISPATCHER']",
    'app/api/locations/latest/route.ts': "['OWNER', 'ADMIN', 'DISPATCHER']",
    'app/api/customers/[id]/payment-summary/route.ts': "['OWNER', 'ADMIN', 'DISPATCHER']",
  };
  for (const [file, roles] of Object.entries(table)) {
    it(`${file} gates ${roles}`, () => {
      const src = read(file);
      assert.ok(
        src.includes(`authedBusinessId(${roles})`),
        `${file} must call authedBusinessId(${roles})`
      );
      // No leftover session-only authorization in gated routes.
      assert.doesNotMatch(src, /getActiveMembershipForUser/);
    });
  }

  it('receipt download: technician restricted to own uploads', () => {
    const src = read('app/api/expenses/receipt/[id]/route.ts');
    assert.match(src, /authedBusinessId\(\)/);
    assert.match(src, /auth\.role === 'TECHNICIAN' && expense\.createdBy !== auth\.userId/);
  });

  it('stripe connect keeps the owner TOTP requirement', () => {
    const src = read('app/api/stripe/connect/route.ts');
    assert.match(src, /if \(!auth\.totpEnabled\)/);
    assert.match(src, /\/settings\/security\?totp=required/);
  });

  it('stripe callback clears liveConfirmedAt on account change only', () => {
    const src = read('app/api/stripe/callback/route.ts');
    assert.match(src, /existing\.stripeAccountId !== exchanged\.stripeUserId/);
    assert.match(src, /accountChanged \? \{ liveConfirmedAt: null \}/);
  });
});

describe('S1 authedBusinessId persona matrix (dynamic)', () => {
  register('./register-loader.mjs', import.meta.url);
  register('./sec-architect-stub-loader.mjs', import.meta.url);

  let membership: typeof import('../membership.ts');
  let stub: { setPersona(p: string): void };
  before(async () => {
    membership = await import('../membership.ts');
    stub = await import('./auth-matrix-stub.mjs');
  });

  const personas = ['ownerA', 'adminA', 'dispatcherA', 'technicianA'] as const;
  const gates: Array<{ name: string; roles: Array<'OWNER' | 'ADMIN' | 'DISPATCHER' | 'TECHNICIAN'>; allowed: string[] }> = [
    { name: 'stripe OWNER', roles: ['OWNER'], allowed: ['ownerA'] },
    { name: 'integrations/export OWNER+ADMIN', roles: ['OWNER', 'ADMIN'], allowed: ['ownerA', 'adminA'] },
    {
      name: 'money/dispatch OWNER+ADMIN+DISPATCHER',
      roles: ['OWNER', 'ADMIN', 'DISPATCHER'],
      allowed: ['ownerA', 'adminA', 'dispatcherA'],
    },
    { name: 'any member', roles: [], allowed: [...personas] },
  ];
  for (const gate of gates) {
    for (const persona of personas) {
      test(`${gate.name}: ${persona} ${gate.allowed.includes(persona) ? 'allowed' : '403'}`, async () => {
        stub.setPersona(persona);
        const auth = await membership.authedBusinessId(gate.roles);
        if (gate.allowed.includes(persona)) {
          assert.equal(auth.ok, true);
          if (auth.ok) assert.equal(auth.businessId, 'biz-a');
        } else {
          assert.deepEqual(auth, { ok: false, status: 403 });
        }
      });
    }
  }

  test('anonymous -> 401, never a redirect/throw', async () => {
    stub.setPersona('anonymous');
    assert.deepEqual(await membership.authedBusinessId(['OWNER']), {
      ok: false,
      status: 401,
    });
  });
});
