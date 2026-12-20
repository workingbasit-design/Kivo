'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';
import { unsafeUnscoped } from '@/lib/tenant-guard';
import { requireAuth } from '@/lib/auth';
import { auditUserAction } from '@/lib/audit';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { CA_PROVINCES, DEFAULT_CA_PROVINCE, isValidQstNumber } from '@/lib/tax';
import {
  INVITABLE_ROLES,
  DEFAULT_INVITE_ROLE,
  inviteMemberToBusiness,
  isInvitableRole,
} from '@/lib/team-invite';
import {
  WEEK_DAYS,
  isValidTime,
  serializeWorkingHours,
  type WorkingHours,
} from '@/lib/working-hours';
import { getLocale } from '@/lib/i18n/server';
import { t, type Locale } from '@/lib/i18n';

export type SettingsResult = { error?: string; ok?: boolean };

const businessSettingsSchema = z.object({
  name: z.string().trim().min(2, 'Business name is required').max(200),
  phone: z.string().trim().max(25).optional().default(''),
  address: z.string().trim().max(500).optional().default(''),
  taxId: z
    .string()
    .trim()
    .max(15, 'GST/HST number is 15 characters (e.g. 123456789RT0001)')
    .refine((v) => v === '' || /^[0-9]{9}RT[0-9]{4}$/i.test(v), 'Enter a valid GST/HST number (e.g. 123456789RT0001)')
    .optional()
    .default(''),
  // m1 (2026-11-11 DB audit): the QST number column existed and invoices
  // already display it, but no UI ever wrote it. Revenu Québec format:
  // 10 digits + TQ + 4 digits (e.g. 1234567890TQ0001).
  qstNumber: z
    .string()
    .trim()
    .max(16, 'QST number is 16 characters (e.g. 1234567890TQ0001)')
    .refine((v) => v === '' || isValidQstNumber(v), 'Enter a valid QST number (e.g. 1234567890TQ0001)')
    .optional()
    .default(''),
  interacEmail: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === '' || z.string().email().safeParse(v).success, 'Enter a valid email')
    .optional()
    .default(''),
  timezone: z.string().trim().max(60).optional().default(''),
  whatsappNumber: z
    .string()
    .trim()
    .max(25, 'WhatsApp number is too long')
    .refine(
      (v) => v === '' || /^[+\d][\d\s\-()]*$/.test(v),
      'Enter a valid WhatsApp number'
    )
    .optional()
    .default(''),
  directoryOptIn: z.coerce.boolean().default(true),
  directoryHideAddress: z.coerce.boolean().default(true),
  // M2: whether the CRA has registered this business to collect GST/HST.
  // Invoices and quotes add tax lines only when this is true.
  gstHstRegistered: z.coerce.boolean().default(false),
  // taxRegion stores the Canadian province code ("ON").
  // Stored in the existing taxRegion column - no schema change needed.
  taxRegion: z.string().trim().max(10).optional().default(''),
});

const inviteMemberSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(100),
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/\d/, 'Password must contain a number'),
  // D1 fix (2026-10-21): the form used to submit 'MEMBER', which the
  // Membership_role_check DB constraint rejects (OWNER/ADMIN/DISPATCHER/
  // TECHNICIAN only) — and the un-transacted insert orphaned the account.
  // Invitable roles now live in @/lib/team-invite and are validated
  // before any row is written.
  role: z.enum(INVITABLE_ROLES).default(DEFAULT_INVITE_ROLE),
});

async function limited(key: string): Promise<SettingsResult | null> {
  const rl = await rateLimitDurable(key, ACTION_LIMIT);
  if (!rl.ok) {
    const locale = await getLocale();
    return { error: t(locale, 'errors.tooManyRequests') };
  }
  return null;
}

async function requireAdminRole(role: string): Promise<SettingsResult | null> {
  if (role !== 'ADMIN') {
    const locale = await getLocale();
    return { error: t(locale, 't10misc.settings.errorAdminOnly') };
  }
  return null;
}

/** Zod schema messages are English literals; map the known ones to i18n. */
function localizeSettingsIssue(locale: Locale, message: string | undefined): string {
  const map: Record<string, string> = {
    'Business name is required': 't10misc.settings.errorBusinessName',
    'GST/HST number is 15 characters (e.g. 123456789RT0001)':
      't10misc.settings.errorGstNumber',
    'Enter a valid GST/HST number (e.g. 123456789RT0001)':
      't10misc.settings.errorGstNumber',
    'QST number is 16 characters (e.g. 1234567890TQ0001)':
      't10misc.settings.errorQstNumber',
    'Enter a valid QST number (e.g. 1234567890TQ0001)':
      't10misc.settings.errorQstNumber',
    'Enter a valid email': 't10misc.settings.errorEmail',
    'WhatsApp number is too long': 't10misc.settings.errorWhatsapp',
    'Enter a valid WhatsApp number': 't10misc.settings.errorWhatsapp',
  };
  const key = message ? map[message] : undefined;
  return key
    ? t(locale, key)
    : t(locale, 't10misc.settings.errorInvalidDetails');
}

/**
 * Parse the per-day working-hours inputs (wh_<day>_open / wh_<day>_close).
 * Returns the JSON string for storage, null when no day has hours, or
 * 'invalid' when any day is half-filled or has bad times.
 */
function parseWorkingHoursForm(formData: FormData): string | null | 'invalid' {
  const hours: WorkingHours = {};
  let any = false;
  for (const d of WEEK_DAYS) {
    const open = String(formData.get(`wh_${d.key}_open`) ?? '').trim();
    const close = String(formData.get(`wh_${d.key}_close`) ?? '').trim();
    if (!open && !close) continue;
    if (!isValidTime(open) || !isValidTime(close) || !(open < close)) {
      return 'invalid';
    }
    hours[d.key] = [open, close];
    any = true;
  }
  return any ? serializeWorkingHours(hours) : null;
}

/** Update business profile: name, phone, address, GST/HST + QST numbers, Interac email, timezone, region + tax settings. */
export async function updateBusinessSettings(
  _prev: SettingsResult,
  formData: FormData
): Promise<SettingsResult> {
  const { businessId, role: callerRole, user } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`settings:${businessId}`);
  if (hit) return hit;

  const parsed = businessSettingsSchema.safeParse({
    name: formData.get('name'),
    phone: formData.get('phone'),
    address: formData.get('address'),
    taxId: formData.get('taxId'),
    qstNumber: formData.get('qstNumber'),
    gstHstRegistered: formData.get('gstHstRegistered') === 'on',
    interacEmail: formData.get('interacEmail'),
    timezone: formData.get('timezone'),
    whatsappNumber: formData.get('whatsappNumber'),
    taxRegion: formData.get('taxRegion'),
    // Checkbox semantics: checked -> 'on' -> true; unchecked -> absent (null) -> false.
    // New businesses default to opted-in via the DB column default.
    directoryOptIn: formData.get('directoryOptIn'),
    directoryHideAddress: formData.get('directoryHideAddress'),
  });
  if (!parsed.success) {
    const locale = await getLocale();
    return { error: localizeSettingsIssue(locale, parsed.error.issues[0]?.message) };
  }
  const { name, phone, address, taxId, qstNumber, interacEmail, timezone, whatsappNumber, directoryOptIn, directoryHideAddress, gstHstRegistered } = parsed.data;

  // Per-day working hours from the wh_<day>_open / wh_<day>_close inputs.
  // A day with both fields empty is closed; any half-filled or invalid day
  // is a hard error so we never persist nonsense hours.
  const hours = parseWorkingHoursForm(formData);
  if (hours === 'invalid') {
    const locale = await getLocale();
    return { error: t(locale, 't10misc.settings.errorWorkingHours') };
  }

  // Canada-only: province code for GST/HST/PST/QST; invalid values fall
  // back to Ontario instead of erroring.
  const province = parsed.data.taxRegion.toUpperCase();
  const taxRegion = CA_PROVINCES.some((p) => p.code === province)
    ? province
    : DEFAULT_CA_PROVINCE;
  const currency = 'CAD';

  await prisma.business.update({
    where: { id: businessId },
    data: {
      name,
      phone: phone || null,
      address: address || null,
      taxId: taxId ? taxId.toUpperCase() : null,
      qstNumber: qstNumber ? qstNumber.toUpperCase() : null,
      gstHstRegistered,
      interacEmail: interacEmail ? interacEmail.toLowerCase() : null,
      timezone: timezone || 'America/Toronto', // NOT NULL since M9; empty input falls back to the Canada default
      whatsappNumber: whatsappNumber || null,
      workingHours: hours,
      currency,
      taxRegion,
      directoryOptIn,
      directoryHideAddress,
    },
  });

  // Claim verification: opting into the directory without a verified claim
  // creates a PENDING claim - the listing stays unpublished until an admin
  // explicitly approves. Never auto-approved. A previously APPROVED business
  // that opted out and back in is re-verified (it was already vetted).
  if (directoryOptIn) {
    const [biz, claim] = await Promise.all([
      prisma.business.findUnique({ where: { id: businessId }, select: { directoryVerifiedAt: true } }),
      prisma.directoryClaim.findUnique({ where: { businessId }, select: { id: true, status: true } }),
    ]);
    if (!biz?.directoryVerifiedAt) {
      if (claim?.status === 'APPROVED') {
        await prisma.business.update({
          where: { id: businessId },
          data: { directoryVerifiedAt: new Date() },
        });
      } else if (!claim || claim.status === 'REJECTED') {
        await prisma.directoryClaim.upsert({
          where: { businessId },
          create: { businessId, status: 'PENDING' },
          update: { status: 'PENDING', decidedBy: null, decidedAt: null },
        });
      }
    }
  } else {
    // Opting out unpublishes immediately.
    await prisma.business.update({
      where: { id: businessId },
      data: { directoryVerifiedAt: null },
    });
  }
  if (directoryOptIn) {
    const existing = await prisma.bookingPage.findUnique({
      where: { businessId },
      select: { id: true },
    });
    if (!existing) {
      const { findAvailableSlug } = await import('@/lib/booking-page');
      const slug = await findAvailableSlug(name);
      await prisma.bookingPage.create({
        data: { businessId, slug, enabled: true },
      });
    }
  }

  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'SETTINGS_CHANGE',
      'Business',
      businessId,
      undefined,
      { name, directoryOptIn: directoryOptIn ?? null }
    );
  } catch (err) {
    console.error('settings: audit write failed for updateBusinessSettings', { businessId, error: err });
  }
  revalidatePath('/settings');
  revalidatePath('/directory');
  return { ok: true };
}

/** Invite a team member (admin only). Creates a User under this business. */
export async function inviteTeamMember(
  _prev: SettingsResult,
  formData: FormData
): Promise<SettingsResult> {
  const { businessId, role: callerRole, user } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`team:${businessId}`);
  if (hit) return hit;

  const parsed = inviteMemberSchema.safeParse({
    name: formData.get('name'),
    email: formData.get('email'),
    password: formData.get('password'),
    role: formData.get('role'),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid member details.' };
  }
  const { name, email, password, role } = parsed.data;

  // B7.3a: reject breached passwords (fail-open on HIBP outage).
  const { isPasswordBreached } = await import('@/lib/breached-passwords');
  const breach = await isPasswordBreached(password);
  if (breach.breached) {
    return { error: 'This password has appeared in a data breach. Please choose a different one.' };
  }

  const passwordHash = await bcrypt.hash(password, 12);
  // M9: role + business assignment live on Membership, not the User row.
  // D1 fix (2026-10-21): user + membership are created in ONE transaction
  // by @/lib/team-invite, and an email orphaned by a previously failed
  // invite (user row, zero memberships) is recovered instead of refused.
  const invited = await inviteMemberToBusiness({
    businessId,
    name,
    email,
    passwordHash,
    role,
  });
  if (!invited.ok) return { error: invited.error };
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'TEAM_INVITE',
      'Membership',
      invited.userId,
      undefined,
      { email, role }
    );
  } catch (err) {
    console.error('settings: audit write failed for inviteTeamMember', { businessId, error: err });
  }
  revalidatePath('/settings/team');
  return { ok: true };
}

/** Remove a team member (admin only). Cannot remove self or the last admin. */
export async function removeTeamMember(id: string): Promise<SettingsResult> {
  const { user, businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`team:${businessId}`);
  if (hit) return hit;

  if (id === user.id) {
    return { error: 'You cannot remove yourself.' };
  }

  // M9: team membership lives on Membership, not the User row.
  const target = await prisma.membership.findFirst({
    where: { userId: id, businessId, status: 'ACTIVE' },
  });
  if (!target) return { error: 'Team member not found.' };

  if (target.role === 'ADMIN') {
    const adminCount = await prisma.membership.count({
      where: { businessId, role: 'ADMIN', status: 'ACTIVE' },
    });
    if (adminCount <= 1) {
      return { error: 'Cannot remove the last admin.' };
    }
  }

  // 2026-11-06 deep test (architect audit): Membership is a guarded tenant
  // model, so delete({ where: { id } }) threw TenantScopeError and removing
  // a team member was broken. deleteMany lets businessId ride in the where
  // (the designations/expenses pattern); the count check proves it landed.
  const deleted = await prisma.membership.deleteMany({
    where: { id: target.id, businessId },
  });
  if (deleted.count === 0) {
    return { error: 'Team member not found.' };
  }
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'TEAM_REMOVE',
      'Membership',
      target.id,
      { role: target.role, status: 'ACTIVE' }
    );
  } catch (err) {
    console.error('settings: audit write failed for removeTeamMember', { businessId, error: err });
  }
  // B7.5: removing a team member ends their sessions immediately - a
  // removed member must not keep using an existing session.
  const { invalidateUserSessions } = await import('@/lib/auth');
  await invalidateUserSessions(id);
  // Mirror the old full-removal semantics: if the user has no remaining
  // memberships anywhere, delete the identity row too. This count is
  // cross-business BY DESIGN — scoping it to this business would delete
  // identities that still belong to other businesses — so it runs through
  // the audited escape hatch; the result never leaves the server (it only
  // gates the User delete, and User is the identity root, excluded from
  // the guard by design).
  const remaining = await unsafeUnscoped(
    'settings:removeTeamMember:remainingMemberships',
    (db) => db.membership.count({ where: { userId: id } })
  );
  if (remaining === 0) {
    await prisma.user.delete({ where: { id } }).catch(() => {});
  }
  revalidatePath('/settings/team');
  return { ok: true };
}

/** Suspend a team member (admin only). The member loses access immediately:
 * their sessions are ended and requireAuth() (ACTIVE-only) locks them out
 * of this business until unsuspended. Cannot suspend self or the last admin.
 * Unlike removal, the identity and membership rows survive — suspension is
 * the reversible revoke (P1.0 B-6). */
export async function suspendTeamMember(id: string): Promise<SettingsResult> {
  const { user, businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`team:${businessId}`);
  if (hit) return hit;

  if (id === user.id) {
    return { error: 'You cannot suspend yourself.' };
  }

  const target = await prisma.membership.findFirst({
    where: { userId: id, businessId, status: 'ACTIVE' },
  });
  if (!target) return { error: 'Team member not found.' };

  if (target.role === 'ADMIN') {
    const adminCount = await prisma.membership.count({
      where: { businessId, role: 'ADMIN', status: 'ACTIVE' },
    });
    if (adminCount <= 1) {
      return { error: 'Cannot suspend the last admin.' };
    }
  }

  // updateMany (not update): lets businessId ride in the where clause for
  // the tenant guard; the count check proves it landed.
  const updated = await prisma.membership.updateMany({
    where: { id: target.id, businessId, status: 'ACTIVE' },
    data: { status: 'SUSPENDED' },
  });
  if (updated.count === 0) {
    return { error: 'Team member not found.' };
  }
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'ARCHIVE',
      'Membership',
      target.id,
      { role: target.role, status: 'ACTIVE' },
      { status: 'SUSPENDED' }
    );
  } catch (err) {
    console.error('settings: audit write failed for suspendTeamMember', { businessId, error: err });
  }
  // B7.5: suspending ends their sessions immediately, like removal.
  const { invalidateUserSessions } = await import('@/lib/auth');
  await invalidateUserSessions(id);
  revalidatePath('/settings/team');
  return { ok: true };
}

/** Unsuspend a team member (admin only). Restores ACTIVE so they can sign
 * in to this business again. Their old sessions were ended at suspend time,
 * so they sign in fresh. */
export async function unsuspendTeamMember(id: string): Promise<SettingsResult> {
  const { businessId, role: callerRole, user } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`team:${businessId}`);
  if (hit) return hit;

  const target = await prisma.membership.findFirst({
    where: { userId: id, businessId, status: 'SUSPENDED' },
  });
  if (!target) return { error: 'Team member not found.' };
  const updated = await prisma.membership.updateMany({
    where: { userId: id, businessId, status: 'SUSPENDED' },
    data: { status: 'ACTIVE' },
  });
  if (updated.count === 0) {
    return { error: 'Team member not found.' };
  }
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'RESTORE',
      'Membership',
      target.id,
      { status: 'SUSPENDED' },
      { status: 'ACTIVE' }
    );
  } catch (err) {
    console.error('settings: audit write failed for unsuspendTeamMember', { businessId, error: err });
  }
  revalidatePath('/settings/team');
  return { ok: true };
}

/** Change a team member's role (admin only). OWNER is never assignable
 * (see INVITABLE_ROLES). Cannot change your own role or demote the last
 * admin. Sessions are ended so the new role applies on the next sign-in
 * (P1.0 B-6; auth.ts documents the same intent). */
export async function changeTeamMemberRole(
  id: string,
  role: string,
): Promise<SettingsResult> {
  const { user, businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`team:${businessId}`);
  if (hit) return hit;

  if (!isInvitableRole(role)) {
    return { error: 'Choose a valid role for the team member.' };
  }
  if (id === user.id) {
    return { error: 'You cannot change your own role.' };
  }

  const target = await prisma.membership.findFirst({
    where: { userId: id, businessId, status: 'ACTIVE' },
  });
  if (!target) return { error: 'Team member not found.' };
  if (target.role === role) return { ok: true };

  if (target.role === 'ADMIN' && role !== 'ADMIN') {
    const adminCount = await prisma.membership.count({
      where: { businessId, role: 'ADMIN', status: 'ACTIVE' },
    });
    if (adminCount <= 1) {
      return { error: 'Cannot demote the last admin.' };
    }
  }

  const updated = await prisma.membership.updateMany({
    where: { id: target.id, businessId, status: 'ACTIVE' },
    data: { role },
  });
  if (updated.count === 0) {
    return { error: 'Team member not found.' };
  }
  try {
    await auditUserAction(
      prisma,
      { businessId, user },
      'ROLE_CHANGE',
      'Membership',
      target.id,
      { role: target.role },
      { role }
    );
  } catch (err) {
    console.error('settings: audit write failed for changeTeamMemberRole', { businessId, error: err });
  }
  // B7.5: a role change ends their sessions so the new role applies on the
  // next sign-in (the role is otherwise resolved fresh per requireAuth).
  const { invalidateUserSessions } = await import('@/lib/auth');
  await invalidateUserSessions(id);
  revalidatePath('/settings/team');
  return { ok: true };
}

/**
 * Finish the onboarding "finish setup" checklist. Persists the WhatsApp
 * number and working hours on the business (previously a no-op).
 */
export async function completeBusinessSetup(opts: {
  whatsappNumber?: string;
  workingHoursJson?: string;
}): Promise<SettingsResult> {
  const { businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const hit = await limited(`settings:${businessId}`);
  if (hit) return hit;

  const whatsappNumber = (opts.whatsappNumber ?? '').trim();
  if (
    whatsappNumber !== '' &&
    (whatsappNumber.length > 25 || !/^[+\d][\d\s\-()]*$/.test(whatsappNumber))
  ) {
    return { error: 'Enter a valid WhatsApp number.' };
  }

  // Validate the hours JSON before persisting so a bad modal value can't
  // corrupt the stored format.
  let workingHours: string | null = null;
  const rawHours = (opts.workingHoursJson ?? '').trim();
  if (rawHours) {
    try {
      const parsed = JSON.parse(rawHours) as Record<string, unknown>;
      const cleaned: Record<string, [string, string]> = {};
      for (const d of WEEK_DAYS) {
        const v = parsed[d.key];
        if (
          Array.isArray(v) &&
          v.length === 2 &&
          typeof v[0] === 'string' &&
          typeof v[1] === 'string' &&
          isValidTime(v[0]) &&
          isValidTime(v[1]) &&
          v[0] < v[1]
        ) {
          cleaned[d.key] = [v[0], v[1]];
        }
      }
      if (Object.keys(cleaned).length > 0) workingHours = JSON.stringify(cleaned);
    } catch {
      return { error: 'Invalid working hours.' };
    }
  }

  await prisma.business.update({
    where: { id: businessId },
    data: {
      whatsappNumber: whatsappNumber || null,
      workingHours,
    },
  });

  revalidatePath('/dashboard');
  revalidatePath('/settings');
  return { ok: true };
}

/** Allowed logo types - raster images only (no SVG: inline scripts). */
const LOGO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB

export type LogoResult = { error?: string; ok?: boolean; logoUrl?: string };

/**
 * Upload the business logo. Stores the file in Vercel Blob (public, so it
 * can appear on quotes/invoices/directory) and saves the URL on the
 * business. Replaces any existing logo (old blob is deleted).
 */
export async function uploadBusinessLogo(formData: FormData): Promise<LogoResult> {
  const { businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const rl = await rateLimitDurable(`logo:${businessId}`, ACTION_LIMIT);
  if (!rl.ok) return { error: 'Too many requests. Please slow down.' };

  const file = formData.get('logo');
  if (!(file instanceof File) || file.size === 0) {
    return { error: 'Choose an image file first.' };
  }
  if (!LOGO_MIME_TYPES.includes(file.type)) {
    return { error: 'Logo must be a JPG, PNG, WebP, or GIF image.' };
  }
  if (file.size > MAX_LOGO_BYTES) {
    return { error: 'Logo must be smaller than 2 MB.' };
  }

  // Magic-byte validation (2026-12-18 architect, same B12 rule as
  // attachments): never trust the client MIME - a renamed executable/SVG
  // or GPS-tagged photo must not reach the public logo blob.
  const { validateUploadBytes } = await import('@/lib/upload-validate');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const verdict = validateUploadBytes(bytes, file.type);
  if (!verdict.ok) {
    return {
      error:
        verdict.reason === 'gps'
          ? 'That photo contains location data. Please remove it or choose another image.'
          : verdict.reason === 'svg'
            ? 'SVG logos are not supported. Please use a JPG, PNG, WebP, or GIF image.'
            : 'That file is not a valid JPG, PNG, WebP, or GIF image.',
    };
  }
  // Declared type already passed the logo whitelist and validateUploadBytes
  // requires detected === declared, so this is one of the image types;
  // the explicit check narrows the nullable DetectedMime for TS.
  const detectedMime = verdict.detectedMime;
  if (!detectedMime || !LOGO_MIME_TYPES.includes(detectedMime)) {
    return { error: 'That file is not a valid JPG, PNG, WebP, or GIF image.' };
  }

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return { error: 'File uploads are not configured yet.' };

  try {
    const { put, del } = await import('@vercel/blob');
    const ext = detectedMime === 'image/jpeg' ? 'jpg' : detectedMime.split('/')[1] ?? 'png';
    const uid = Math.random().toString(36).slice(2, 10);
    const pathname = `logos/${businessId}/${uid}.${ext}`;
    const blob = await put(pathname, file, { access: 'public', token, contentType: detectedMime });

    // Delete the previous logo blob so orphaned files don't accumulate.
    const prev = await prisma.business.findUnique({
      where: { id: businessId },
      select: { logoUrl: true },
    });
    await prisma.business.update({
      where: { id: businessId },
      data: { logoUrl: blob.url },
    });
    if (prev?.logoUrl) {
      await del(prev.logoUrl, { token }).catch(() => {});
    }

    revalidatePath('/settings');
    revalidatePath('/dashboard');
    return { ok: true, logoUrl: blob.url };
  } catch (e) {
    // TODO(logging): migrate to structured logger (src/lib/logger.ts)
    console.error('[settings] logo upload failed', e);
    return { error: 'Upload failed. Please try again.' };
  }
}

/** Remove the business logo (deletes the blob and clears the URL). */
export async function removeBusinessLogo(): Promise<LogoResult> {
  const { businessId, role: callerRole } = await requireAuth();
  const notAdmin = await requireAdminRole(callerRole);
  if (notAdmin) return notAdmin;
  const rl = await rateLimitDurable(`logo:${businessId}`, ACTION_LIMIT);
  if (!rl.ok) return { error: 'Too many requests. Please slow down.' };

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  const prev = await prisma.business.findUnique({
    where: { id: businessId },
    select: { logoUrl: true },
  });
  await prisma.business.update({
    where: { id: businessId },
    data: { logoUrl: null },
  });
  if (token && prev?.logoUrl) {
    try {
      const { del } = await import('@vercel/blob');
      await del(prev.logoUrl, { token });
    } catch {
      // Best-effort cleanup; the URL is already cleared.
    }
  }
  revalidatePath('/settings');
  revalidatePath('/dashboard');
  return { ok: true };
}
