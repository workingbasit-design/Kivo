/**
 * 2026-12-18 architect deep-test defects (source guards where the handler
 * is not unit-testable, behavioural where a pure helper exists).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateUploadBytes } from '../upload-validate.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const src = (rel: string) => readFileSync(join(root, rel), 'utf8');

test('P2 stripe webhook: status hoisted out of void-check block, voided never PAID', () => {
  const s = src('src/app/api/stripe/webhook/route.ts');
  // No block-scoped declaration inside the void guard (the ReferenceError).
  assert.ok(!/if \(invoice\.status !== 'VOID'[^)]*\) \{\s*const status/.test(s));
  assert.match(s, /const invoiceVoided = invoice\.status === 'VOID' \|\| Boolean\(invoice\.voidedAt\)/);
  assert.match(s, /const status = invoiceVoided\s*\n\s*\? invoice\.status/);
  // invoice.paid emit still gated on the hoisted status.
  assert.match(s, /if \(status === 'PAID'\) \{\s*\n\s*await emitWebhookEvent\(businessId, 'invoice\.paid'/);
});

test('P2 whatsapp webhook: wamid dedupe tenant-scoped before processing, stored on IN logs', () => {
  const s = src('src/app/api/whatsapp/webhook/route.ts');
  assert.match(s, /id\?: string; \/\/ Meta wamid/);
  assert.match(
    s,
    /messageLog\.findFirst\(\{\s*\n\s*where: \{ businessId: business\.id, providerMessageId: wamid, direction: 'IN' \}/
  );
  assert.match(s, /if \(duplicate\) continue;/);
  // Both IN log creates (plain reply + STOP/HELP) store the wamid.
  assert.equal((s.match(/^\s+providerMessageId: wamid,$/gm) ?? []).length, 2);
  // Dedupe check runs before the customer lookup / consent writes.
  assert.ok(s.indexOf('if (duplicate) continue;') < s.indexOf('prisma.customer.findFirst'));
});

test('P3 whatsapp GET: verify token compared with timingSafeEqual, length-checked', () => {
  const s = src('src/app/api/whatsapp/webhook/route.ts');
  assert.match(s, /tokenBuf\.length === expectedBuf\.length &&\s*\n\s*timingSafeEqual\(tokenBuf, expectedBuf\)/);
  assert.ok(!/token === process\.env\.WHATSAPP_VERIFY_TOKEN/.test(s));
});

test('P2 logo upload: bytes validated before Blob put, ext/contentType from detected mime', () => {
  const s = src('src/app/actions/settings.ts');
  const fn = s.slice(s.indexOf('export async function uploadBusinessLogo'));
  assert.match(fn, /validateUploadBytes\(bytes, file\.type\)/);
  assert.ok(fn.indexOf('validateUploadBytes') < fn.indexOf('await put('), 'validate before put');
  assert.match(fn, /detectedMime === 'image\/jpeg' \? 'jpg' : detectedMime\.split/);
  assert.match(fn, /contentType: detectedMime/);
  assert.match(fn, /verdict\.reason === 'gps'/);
  assert.match(fn, /verdict\.reason === 'svg'/);
});

test('P2 logo byte verdicts: renamed SVG/executable/mismatch rejected, real PNG accepted', () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  assert.deepEqual(validateUploadBytes(svg, 'image/png'), { ok: false, reason: 'svg' });
  const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff, 0xff]);
  assert.deepEqual(validateUploadBytes(exe, 'image/png'), { ok: false, reason: 'executable' });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
  assert.deepEqual(validateUploadBytes(png, 'image/jpeg'), { ok: false, reason: 'badMagic' });
  assert.deepEqual(validateUploadBytes(png, 'image/png'), { ok: true, detectedMime: 'image/png' });
});

test("P3 totp: no non-async re-export from 'use server' file", () => {
  const s = src('src/app/actions/totp.ts');
  assert.ok(s.startsWith("'use server';"));
  assert.ok(!s.includes('export { signTotpChallenge }'));
  assert.ok(!/^\s*signTotpChallenge,$/m.test(s), 'unused import removed too');
});

test('P3 digest: dedupe row always written, P2002 is already-sent no-op', () => {
  const s = src('src/lib/digest.ts');
  const fn = s.slice(s.indexOf('export async function sendDigestForBusiness'));
  // Create is not gated on IN_APP anymore.
  assert.ok(!/if \(channels\.includes\('IN_APP'\)\) \{\s*\n\s*await prisma\.notification\.create/.test(fn));
  assert.match(fn, /\(err as \{ code\?: string \}\)\.code === 'P2002'/);
  assert.match(fn, /const notification = channels\.includes\('IN_APP'\);/);
  // Claim written before any push send.
  assert.ok(fn.indexOf('prisma.notification.create') < fn.indexOf('pushToBusiness'));
});

test('P3 messaging cron: no take:200 fan-out cap (siblings uncapped)', () => {
  const s = src('src/app/api/cron/messaging/route.ts');
  assert.ok(!/take:\s*200/.test(s));
  for (const sib of ['digest', 'recurring', 'workflows']) {
    assert.ok(!/take:\s*\d+/.test(src(`src/app/api/cron/${sib}/route.ts`)), `${sib} sibling uncapped`);
  }
});

test('P3 root error boundary: client, bilingual, reset retry, token classes only', () => {
  const s = src('src/app/error.tsx');
  assert.ok(s.startsWith("'use client';"));
  assert.match(s, /Something went wrong/);
  assert.match(s, /Une erreur s&apos;est produite/);
  assert.match(s, /onClick=\{reset\}/);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(s), 'no hardcoded hex colours');
  assert.ok(!/\b(?:rgb|hsl)a?\(/.test(s), 'no hardcoded rgb/hsl colours');
});
