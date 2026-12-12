/**
 * Regression tests for the 2026-12-12 ARCHITECT defect 4: the share URL
 * displayed after a page reload was the stored SHA-256 hash, a dead
 * link. Hash-at-rest stays; UI state for an existing link must never
 * carry a token value.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashShareToken,
  newShareTokenValue,
  shareLinkStateFromRecord,
} from '../share.ts';

test('existing-link state never exposes a token, even if the record carries the hash', () => {
  const raw = newShareTokenValue();
  const rec = {
    id: 'tok1',
    token: hashShareToken(raw), // what the DB column holds
    expiresAt: null,
  };
  const state = shareLinkStateFromRecord(rec);
  assert.deepEqual(state, { id: 'tok1', token: null, expiresAt: null });
  assert.notEqual(state?.token, rec.token);
  assert.notEqual(state?.token, raw);
});

test('existing-link state keeps id + expiry date; null record stays null', () => {
  assert.equal(shareLinkStateFromRecord(null), null);
  const state = shareLinkStateFromRecord({
    id: 'tok2',
    expiresAt: new Date('2027-01-15T23:59:59.000Z'),
  });
  assert.equal(state?.id, 'tok2');
  assert.equal(state?.token, null);
  assert.equal(state?.expiresAt, '2027-01-15');
});

test('hash differs from raw token (hash-at-rest is not weakened)', () => {
  const raw = newShareTokenValue();
  assert.match(raw, /^[0-9a-f]{64}$/);
  assert.notEqual(hashShareToken(raw), raw);
  assert.equal(hashShareToken(raw), hashShareToken(raw));
});
