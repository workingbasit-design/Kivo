'use server';

import { prisma } from '@/lib/prisma';
import { requireAuth } from '@/lib/auth';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { rateLimitDurable, ACTION_LIMIT } from '@/lib/rate-limit-durable';
import { dollarsToCents, MAX_MONEY_AMOUNT } from '@/lib/money';
import { getLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';

export interface ActionResult {
  ok: boolean;
  error?: string;
  id?: string;
}

async function checkLimit(userId: string): Promise<ActionResult | null> {
  const rl = await rateLimitDurable(`equipment:${userId}`, ACTION_LIMIT);
  if (!rl.ok) {
    return { ok: false, error: 'Too many requests. Please wait a moment and try again.' };
  }
  return null;
}

const equipmentSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  brand: z.string().trim().max(100).optional(),
  model: z.string().trim().max(100).optional(),
  serial: z.string().trim().max(100).optional(),
  installDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid install date').refine((v) => { const y = Number(v.slice(0,4)); return y >= 1900 && y <= 2100; }, 'Enter a valid install date').optional(),
  // D5 (2026-10-21): optional purchase cost, entered in dollars and
  // stored as integer cents — same pattern as inventory unitCost.
  purchaseCost: z.coerce
    .number()
    .min(0)
    .max(MAX_MONEY_AMOUNT, 'Purchase cost must be $10,000,000 or less')
    .optional(),
  notes: z.string().trim().max(2000).optional(),
  customerId: z.string().min(1),
});

async function toFormError(e: unknown): Promise<string> {
  if (e instanceof z.ZodError) {
    const msg = e.issues[0]?.message ?? 'Invalid input';
    if (msg === 'Purchase cost must be $10,000,000 or less') return t(await getLocale(), 'errors.purchaseCostTooLarge');
    return msg;
  }
  return 'Something went wrong';
}

async function assertCustomer(businessId: string, customerId: string) {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true },
  });
  return customer;
}

export async function createEquipment(formData: FormData): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  try {
    const parsed = equipmentSchema.parse({
      name: formData.get('name'),
      brand: formData.get('brand') || undefined,
      model: formData.get('model') || undefined,
      serial: formData.get('serial') || undefined,
      installDate: formData.get('installDate') || undefined,
      purchaseCost: formData.get('purchaseCost') || undefined,
      notes: formData.get('notes') || undefined,
      customerId: formData.get('customerId'),
    });
    if (!(await assertCustomer(businessId, parsed.customerId))) {
      return { ok: false, error: 'Customer not found' };
    }
    const eq = await prisma.equipment.create({
      data: {
        name: parsed.name,
        brand: parsed.brand || null,
        model: parsed.model || null,
        serial: parsed.serial || null,
        installDate: parsed.installDate ? new Date(parsed.installDate) : null,
        purchaseCostCents:
          parsed.purchaseCost != null ? dollarsToCents(parsed.purchaseCost) : null,
        notes: parsed.notes || null,
        customerId: parsed.customerId,
        businessId,
      },
    });
    revalidatePath('/equipment');
    revalidatePath(`/customers/${parsed.customerId}`);
    return { ok: true, id: eq.id };
  } catch (e) {
    return { ok: false, error: await toFormError(e) };
  }
}

export async function updateEquipment(id: string, formData: FormData): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  try {
    const existing = await prisma.equipment.findFirst({
      where: { id, businessId },
      select: { id: true, customerId: true },
    });
    if (!existing) return { ok: false, error: 'Equipment not found' };

    const parsed = equipmentSchema.parse({
      name: formData.get('name'),
      brand: formData.get('brand') || undefined,
      model: formData.get('model') || undefined,
      serial: formData.get('serial') || undefined,
      installDate: formData.get('installDate') || undefined,
      purchaseCost: formData.get('purchaseCost') || undefined,
      notes: formData.get('notes') || undefined,
      customerId: existing.customerId,
    });
    await prisma.equipment.update({
      where: { id, businessId },
      data: {
        name: parsed.name,
        brand: parsed.brand || null,
        model: parsed.model || null,
        serial: parsed.serial || null,
        installDate: parsed.installDate ? new Date(parsed.installDate) : null,
        purchaseCostCents:
          parsed.purchaseCost != null ? dollarsToCents(parsed.purchaseCost) : null,
        notes: parsed.notes || null,
      },
    });
    revalidatePath('/equipment');
    revalidatePath(`/customers/${existing.customerId}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: await toFormError(e) };
  }
}

export async function deleteEquipment(id: string): Promise<ActionResult> {
  const { businessId, user } = await requireAuth();
  const limited = await checkLimit(user.id);
  if (limited) return limited;
  const existing = await prisma.equipment.findFirst({
    where: { id, businessId },
    select: { id: true, customerId: true },
  });
  if (!existing) return { ok: false, error: 'Equipment not found' };
  await prisma.equipment.delete({ where: { id, businessId } });
  revalidatePath('/equipment');
  revalidatePath(`/customers/${existing.customerId}`);
  return { ok: true };
}
