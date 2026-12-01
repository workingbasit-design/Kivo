/**
 * Deep-test 2026-12-01 (D4): the directory opt-in toggle in Settings
 * promised findability ("Customers can find your profile...") with no
 * visible verification state, so an opted-in but unapproved business
 * looked broken - the public directory stayed empty by design (listings
 * need a human-approved claim). Settings must now show the listing
 * status next to the toggle.
 *
 * Each test fails on the pre-fix code:
 *  - directoryListingStatus did not exist (status was never derived).
 *  - SettingsForm never rendered a verification state.
 *  - settings/page.tsx never passed verification data to the form.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { directoryListingStatus } from '../directory-claim.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string) => readFileSync(`${root}${rel}`, 'utf8');
const readCode = (rel: string) =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('directoryListingStatus', () => {
  it('live when opted in and verified, whatever the claim row says', () => {
    assert.equal(directoryListingStatus(true, new Date(), 'APPROVED'), 'live');
    assert.equal(directoryListingStatus(true, '2026-11-01T00:00:00.000Z', null), 'live');
  });

  it('pending when opted in, unverified, claim pending or absent', () => {
    assert.equal(directoryListingStatus(true, null, 'PENDING'), 'pending');
    assert.equal(directoryListingStatus(true, null, null), 'pending');
    assert.equal(directoryListingStatus(true, undefined, undefined), 'pending');
  });

  it('rejected when opted in, unverified, claim rejected', () => {
    assert.equal(directoryListingStatus(true, null, 'REJECTED'), 'rejected');
  });

  it('off when not opted in, even if a stale verification timestamp exists', () => {
    assert.equal(directoryListingStatus(false, new Date(), 'APPROVED'), 'off');
    assert.equal(directoryListingStatus(false, null, null), 'off');
  });
});

describe('Settings shows the directory verification state (D4)', () => {
  it('SettingsForm derives the status and renders it with a profile link', () => {
    const form = readCode('src/components/SettingsForm.tsx');
    assert.match(form, /directoryListingStatus\(/, 'must derive the listing status');
    assert.match(form, /directoryStatusLive/, 'must render the live state');
    assert.match(form, /directoryStatusPending/, 'must render the pending state');
    assert.match(form, /directoryStatusRejected/, 'must render the rejected state');
    assert.match(form, /href="\/directory-profile"/, 'must link to the directory profile');
    assert.match(
      form,
      /directoryVerifiedAt: string \| null/,
      'must receive the verification timestamp'
    );
    assert.match(
      form,
      /directoryClaimStatus: ClaimStatus \| null/,
      'must receive the claim status'
    );
  });

  it('settings/page.tsx passes verification data into the form', () => {
    const page = readCode('src/app/(app)/settings/page.tsx');
    assert.match(page, /directoryVerifiedAt: true/, 'must select the verification timestamp');
    assert.match(
      page,
      /prisma\.directoryClaim\.findUnique\(\{\s*where: \{ businessId \}/,
      'must read the claim status for this business'
    );
    assert.match(page, /directoryVerifiedAt: business\.directoryVerifiedAt/, 'must pass it through');
    assert.match(page, /directoryClaimStatus: \(directoryClaim\?\.status/, 'must pass the claim status');
  });

  it('the status strings exist in both locales', () => {
    const i18n = read('src/lib/i18n/fragments/track10-misc.ts');
    for (const key of ['directoryStatusLive', 'directoryStatusPending', 'directoryStatusRejected', 'directoryStatusLink']) {
      const occurrences = i18n.split(key).length - 1;
      assert.ok(occurrences >= 2, `${key} must exist in EN and FR (found ${occurrences})`);
    }
  });
});
