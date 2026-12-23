/**
 * Business settings form schema (pure, DB-free) — extracted from
 * src/app/actions/settings.ts so it can be unit-tested directly
 * ('use server' action files may only export async functions).
 *
 * Phone + WhatsApp are validated with the same validatePhone the
 * customer/lead fields use (2026-12-23 tester Leg A: Settings Phone
 * `abc!!!` saved and persisted, and the WhatsApp regex accepted
 * `123`). Empty stays valid — both fields are optional. Messages are
 * English literals; the settings action localizes them EN/FR via its
 * localizeSettingsIssue map.
 */
import { z } from 'zod';
import { isValidQstNumber } from './tax.ts';
import { validatePhone } from './phone.ts';

export const businessSettingsSchema = z.object({
  name: z.string().trim().min(2, 'Business name is required').max(200),
  phone: z
    .string()
    .trim()
    .max(25, 'Enter a valid phone number')
    .refine((v) => validatePhone(v).ok, 'Enter a valid phone number')
    .optional()
    .default(''),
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
    .refine((v) => validatePhone(v).ok, 'Enter a valid WhatsApp number')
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
