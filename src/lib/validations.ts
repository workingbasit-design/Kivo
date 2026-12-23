import { z } from "zod";
import { CA_PROVINCES } from "./tax.ts";
import { PRICEBOOK_KINDS, PRICEBOOK_TAX_CATEGORIES, PRICEBOOK_UNITS } from "./pricebook.ts";

export const JOB_STATUSES = [
  "NEW",
  "SCHEDULED",
  "IN PROGRESS",
  "COMPLETED",
  "PAID",
  "CANCELLED",
] as const;

export const INVOICE_STATUSES = ["UNPAID", "PARTIALLY PAID", "PAID"] as const;
export const QUOTE_STATUSES = ["DRAFT", "SENT", "APPROVED", "DECLINED"] as const;
export const LEAD_STATUSES = ["NEW", "CONTACTED", "CONVERTED", "DECLINED"] as const;
export const RECURRING_FREQUENCIES = ["WEEKLY", "BIWEEKLY", "MONTHLY"] as const;

export const customerSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(120, "Name is too long (max 120 characters)"),
  // Format is validated in the action via libphonenumber-js for the
  // business's region; Zod only guards shape/length here.
  phone: z.string().trim().max(25).optional().default(""),
  email: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === "" || z.string().email().safeParse(v).success, "Invalid email")
    .optional()
    .default(""),
  address: z.string().trim().max(500).optional().default(""),
  province: z.string().trim().max(40).optional().default(""),
  postalCode: z.string().trim().max(20).optional().default(""),
  notes: z.string().trim().max(2000).optional().default(""),
  // Comma-separated tags; normalized in the action (lowercase, trimmed,
  // deduped, max 10 tags, 30 chars each).
  tags: z.string().trim().max(400).optional().default(""),
});

export const jobSchema = z.object({
  title: z.string().trim().min(2, "Title is required").max(200),
  customerId: z.string().min(1, "Customer is required"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  time: z.string().trim().max(30).optional().default(""),
  address: z.string().trim().max(500).optional().default(""),
  price: z.coerce
    .number()
    .min(0, "Price can't be negative")
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  status: z.enum(JOB_STATUSES).default("SCHEDULED"),
  notes: z.string().trim().max(2000).optional().default(""),
  technician: z.string().trim().max(120, "Name is too long (max 120 characters)").optional().default(""),
  assignedToId: z.string().optional().nullable(),
});

export const serviceSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(200),
  price: z.coerce
    .number()
    .min(0, "Price can't be negative")
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  // DB-audit m2 (2026-11-11): the Service columns below existed in the
  // schema but no form ever wrote them, so the job-detail picker reads
  // (nameFr/category) always returned null. Blank text stays '' here and
  // is stored as null by the action; blank selects fall back to defaults.
  nameFr: z.string().trim().max(200).optional().default(""),
  descriptionFr: z.string().trim().max(500).optional().default(""),
  category: z.string().trim().max(100).optional().default(""),
  unit: z.preprocess(
    (v) => (String(v ?? "").trim() === "" ? undefined : v),
    z.enum(PRICEBOOK_UNITS).optional().default("each")
  ),
  kind: z.preprocess(
    (v) => (String(v ?? "").trim() === "" ? undefined : v),
    z.enum(PRICEBOOK_KINDS).optional().default("SERVICE")
  ),
  taxCategory: z.preprocess(
    (v) => (String(v ?? "").trim() === "" ? undefined : v),
    z.enum(PRICEBOOK_TAX_CATEGORIES).optional().default("TAXABLE_GST_HST")
  ),
  cost: z.preprocess(
    (v) => (String(v ?? "").trim() === "" ? undefined : v),
    z.coerce
      .number()
      .min(0, "Cost can't be negative")
      .max(10_000_000)
      .transform((n) => Number(n.toFixed(2)))
      .optional()
  ),
});

export const quoteSchema = z.object({
  title: z.string().trim().min(2, "Title is required").max(200),
  customerId: z.string().min(1, "Customer is required"),
  total: z.coerce
    .number()
    .min(0, "Total can't be negative")
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  status: z.enum(QUOTE_STATUSES).default("DRAFT"),
});

export const invoiceSchema = z.object({
  customerId: z.string().min(1, "Customer is required"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  subtotal: z.coerce
    .number()
    .min(0)
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  taxRate: z.coerce.number().min(0).max(100).default(0),
  taxType: z.string().trim().max(20).optional().default("GST"),
  notes: z.string().trim().max(2000).optional().default(""),
});

export const paymentSchema = z.object({
  invoiceId: z.string().min(1),
  amount: z.coerce
    .number()
    .positive("Amount must be positive")
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  provider: z.enum(["CASH", "INTERAC", "CHEQUE", "STRIPE", "OTHER"]).default("CASH"),
  transactionId: z.string().trim().max(200).optional().default(""),
});

export const leadSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(120, "Name is too long (max 120 characters)"),
  // Format is validated in the action via libphonenumber-js for the
  // business's region; Zod only guards shape/length here.
  phone: z.string().trim().max(25).optional().default(""),
  email: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === "" || z.string().email().safeParse(v).success, "Invalid email")
    .optional()
    .default(""),
  details: z.string().trim().max(2000).optional().default(""),
  source: z.string().trim().max(100).optional().default(""),
  status: z.enum(LEAD_STATUSES).default("NEW"),
});

export const businessSchema = z.object({
  name: z.string().trim().min(2, "Business name is required").max(200),
  regionCode: z.string().trim().max(10).optional().default("CA"),
});

export const recurringSchema = z.object({
  title: z.string().trim().min(2, "Title is required").max(200),
  customerId: z.string().min(1, "Customer is required"),
  frequency: z.enum(RECURRING_FREQUENCIES),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  time: z.string().trim().max(30).optional().default(""),
  address: z.string().trim().max(500).optional().default(""),
  price: z.coerce
    .number()
    .min(0, "Price can't be negative")
    .max(10_000_000)
    .transform((n) => Number(n.toFixed(2))),
  notes: z.string().trim().max(2000).optional().default(""),
  // Slice 8: invoice schedule for the series. Day required iff MONTHLY.
  invoiceSchedule: z.enum(["NONE", "PER_VISIT", "MONTHLY"]).optional().default("NONE"),
  invoiceDayOfMonth: z.coerce.number().int().min(1).max(28).optional(),
}).refine(
  (v) => v.invoiceSchedule !== "MONTHLY" || v.invoiceDayOfMonth != null,
  { message: "Monthly billing needs a day of the month (1–28).", path: ["invoiceDayOfMonth"] }
);

export const registerSchema = z.object({
  name: z.string().trim().min(2, "Your name is required").max(100),
  businessName: z.string().trim().min(2, "Business name is required").max(200),
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(255),
  password: z
    .string()
    .min(15, "Password must be at least 15 characters")
    .max(128)
    .regex(/[A-Za-z]/, "Password must contain a letter")
    .regex(/\d/, "Password must contain a number"),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email").max(255),
  password: z.string().min(1, "Password is required").max(128),
});

/* ------------------------------------------------------------------ */
/* E7 - first-run onboarding (trade, team size, province).             */
/* ------------------------------------------------------------------ */

export const ONBOARDING_TRADES = [
  "plumbing",
  "electrical",
  "hvac",
  "carpentry",
  "painting",
  "landscaping",
  "cleaning",
  "renovation",
  "other",
] as const;

export const ONBOARDING_TEAM_SIZES = ["1", "2-5", "6+"] as const;

/** Province codes for the E7 first-run question (single source: tax.ts). */
export const ONBOARDING_PROVINCES = CA_PROVINCES.map((p) => p.code) as [
  string,
  ...string[],
];

export const onboardingSchema = z.object({
  trade: z.enum(ONBOARDING_TRADES),
  teamSize: z.enum(ONBOARDING_TEAM_SIZES),
  province: z.enum(ONBOARDING_PROVINCES),
});
