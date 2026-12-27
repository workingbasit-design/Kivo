/**
 * Regression tests for the 2026-12-28 Settings > Messaging email
 * connect crash (live-proven twice on production, predates ef0dbfde).
 *
 * Submitting a fake Resend API key crashed the segment to the
 * "Something went wrong" error boundary (React #441): every field
 * vanished and no reject message showed. Root cause chain:
 *   1. Resend answers an invalid/malformed key with HTTP 400
 *      (validation_error, "API key is invalid"), but
 *      connectEmailAction only rejected 401/403, so a fake key fell
 *      through to the save as if verified.
 *   2. The save (encryptSecret + upsert) was unguarded, so the throw
 *      (server encryption key missing/malformed, or a DB failure)
 *      escaped the server action and crashed the segment.
 * WhatsApp never hit it because Meta rejects with a non-2xx that
 * connectWhatsAppAction already treated as a reject, but its save
 * had the same unguarded-throw latent crash on a valid token.
 *
 * These source-pattern guards pin the fix class: provider verify
 * rejects on ANY non-2xx, every encryptSecret/upsert in both connect
 * actions sits inside a try whose catch returns a graceful
 * { error }, and the client keeps non-secret fields controlled
 * (retained on error) while the secret stays uncontrolled (wiped).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/lib/__tests__ -> src/
const SRC = join(__dirname, '..', '..');

function read(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

/** Brace-matched body of `export async function <name>(...) { ... }`. */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  assert.ok(start !== -1, `function not found: ${name}`);
  const open = src.indexOf('{', src.indexOf(')', start));
  assert.ok(open !== -1, `no body for: ${name}`);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1);
  }
  assert.fail(`unbalanced braces in: ${name}`);
}

/**
 * Spans [start, end) of every `try { ... }` block in `body`, each
 * paired with whether its following catch returns an { error }.
 */
function trySpans(body: string): { start: number; end: number; catchReturnsError: boolean }[] {
  const spans = [];
  for (const m of body.matchAll(/\btry\s*\{/g)) {
    const open = body.indexOf('{', m.index);
    let depth = 0;
    let end = -1;
    for (let i = open; i < body.length; i++) {
      if (body[i] === '{') depth++;
      else if (body[i] === '}' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    assert.ok(end !== -1, 'unbalanced try block');
    const tail = body.slice(end, end + 400);
    spans.push({
      start: open,
      end,
      catchReturnsError: /^\s*catch\b[^{]*\{[^}]*return\s*(\{\s*error|saveConnectionError)/.test(tail),
    });
  }
  return spans;
}

const actions = read('app/actions/messaging.ts');

test('connectEmailAction rejects any non-2xx from Resend, not only 401/403', () => {
  const body = functionBody(actions, 'connectEmailAction');
  assert.match(body, /if\s*\(\s*!res\.ok\s*\)/, 'verify must branch on !res.ok');
  assert.doesNotMatch(
    body,
    /if\s*\(\s*res\.status === 401 \|\| res\.status === 403\s*\)\s*\{\s*return/,
    'the old 401/403-only reject let HTTP 400 fake keys fall through to the save'
  );
  assert.match(body, /Resend rejected this API key/);
});

test('both connect actions guard encryptSecret + upsert with a graceful catch', () => {
  for (const name of ['connectEmailAction', 'connectWhatsAppAction']) {
    const body = functionBody(actions, name);
    const spans = trySpans(body);
    const guarded = (idx: number) =>
      spans.some((s) => idx > s.start && idx < s.end && s.catchReturnsError);
    const encryptIdxs = [...body.matchAll(/encryptSecret\(/g)].map((m) => m.index);
    assert.ok(encryptIdxs.length > 0, `${name}: expected encryptSecret call`);
    for (const idx of encryptIdxs) {
      assert.ok(
        guarded(idx),
        `${name}: encryptSecret at ${idx} is not inside a try whose catch returns { error }`
      );
    }
    const upsertIdx = body.indexOf('messagingConnection.upsert');
    assert.ok(upsertIdx !== -1, `${name}: expected messagingConnection.upsert`);
    assert.ok(
      guarded(upsertIdx),
      `${name}: upsert is not inside a try whose catch returns { error }`
    );
  }
});

test('save failures explain the missing encryption key instead of crashing', () => {
  assert.match(actions, /function saveConnectionError/);
  assert.match(actions, /ENCRYPTION_KEY\|MESSAGING_ENC_KEY/);
  assert.match(actions, /Server encryption is not configured yet/);
});

test('client retains non-secret email fields and wipes the secret on error', () => {
  const client = read('components/MessagingSettingsClient.tsx');
  for (const field of ['fromName', 'fromAddress']) {
    const i = client.indexOf(`name="${field}"`);
    assert.ok(i !== -1, `field not found: ${field}`);
    const block = client.slice(client.lastIndexOf('<Input', i), client.indexOf('/>', i));
    assert.match(block, /value=\{/, `${field} must be controlled so an error return retains it`);
    assert.match(block, /onChange=\{/, `${field} must be controlled so an error return retains it`);
  }
  const keyIdx = client.indexOf('name="apiKey"');
  assert.ok(keyIdx !== -1, 'apiKey field not found');
  const keyBlock = client.slice(client.lastIndexOf('<input', keyIdx), client.indexOf('/>', keyIdx));
  assert.doesNotMatch(keyBlock, /value=\{/, 'apiKey must stay uncontrolled so the form reset wipes it');
  assert.match(client, /emState\.error/, 'email error must render inline, not crash');
});
