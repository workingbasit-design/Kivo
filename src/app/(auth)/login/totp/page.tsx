import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { TOTP_CHALLENGE_COOKIE, verifyTotpChallenge } from '@/lib/totp';
import TotpChallengeForm from './TotpChallengeForm';

/**
 * S2: TOTP step after Google sign-in. The Google callback sets the signed
 * challenge in an HttpOnly cookie (no session exists yet); without a valid
 * challenge there is nothing to verify, so bounce back to /login.
 */
export default async function TotpLoginPage() {
  const jar = await cookies();
  const challenge = jar.get(TOTP_CHALLENGE_COOKIE)?.value;
  let valid = false;
  try {
    valid = Boolean(challenge && verifyTotpChallenge(challenge));
  } catch {
    valid = false; // challenge key unconfigured — nothing verifiable here
  }
  if (!challenge || !valid) {
    redirect('/login');
  }
  return <TotpChallengeForm challenge={challenge} />;
}
