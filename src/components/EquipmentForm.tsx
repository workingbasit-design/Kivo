'use client';

import { useActionState, useState } from 'react';
import { useRouter } from 'next/navigation';
import { t, type Locale } from '@/lib/i18n';
import { centsToDollars } from '@/lib/money';
import { Button, Input, Select, Textarea } from '@/components/kit';
import { createEquipment, updateEquipment, type ActionResult } from '@/app/actions/equipment';

const initialState: ActionResult = { ok: false };

export default function EquipmentForm({
  customers,
  preselectedCustomerId,
  existing,
  locale,
  mode,
}: {
  customers: { id: string; name: string }[];
  preselectedCustomerId?: string | null;
  existing?: {
    id: string;
    name: string;
    brand: string | null;
    model: string | null;
    serial: string | null;
    installDate: string | null;
    purchaseCostCents: number | null;
    notes: string | null;
  } | null;
  locale: Locale;
  mode: 'create' | 'edit';
}) {
  const router = useRouter();
  const T = (k: string) => t(locale, `equipment.${k}`);

  const action = async (_prev: ActionResult, formData: FormData): Promise<ActionResult> => {
    const res =
      mode === 'create'
        ? await createEquipment(formData)
        : await updateEquipment(existing!.id, formData);
    if (res.ok) {
      router.push(res.id ? `/equipment/${res.id}` : '/equipment');
      router.refresh();
    }
    return res;
  };

  const [state, formAction, pending] = useActionState(action, initialState);

  // F23 (2026-12-27 live verify): uncontrolled fields wiped on a
  // cap/validation error return (React resets the form element when
  // the action returns). Controlled state survives - the kit Select
  // re-syncs its DOM value after the reset (select-sync.ts) - so
  // fixing the one bad field never costs the rest of the typing.
  const [customerId, setCustomerId] = useState(preselectedCustomerId ?? '');
  const [name, setName] = useState(existing?.name ?? '');
  const [brand, setBrand] = useState(existing?.brand ?? '');
  const [model, setModel] = useState(existing?.model ?? '');
  const [serial, setSerial] = useState(existing?.serial ?? '');
  const [installDate, setInstallDate] = useState(existing?.installDate ?? '');
  const [purchaseCost, setPurchaseCost] = useState(
    existing?.purchaseCostCents != null
      ? String(centsToDollars(existing.purchaseCostCents))
      : ''
  );
  const [notes, setNotes] = useState(existing?.notes ?? '');

  return (
    <form action={formAction} className="space-y-4">
      {mode === 'create' && (
        <Select
          label={
            <>
              {T('customer')}
              <span className="text-danger ml-1" aria-hidden="true">*</span>
            </>
          }
          name="customerId"
          required
          value={customerId}
          onChange={(e) => setCustomerId(e.target.value)}
          options={[
            { value: '', label: T('selectCustomer') },
            ...customers.map((c) => ({ value: c.id, label: c.name })),
          ]}
        />
      )}

      <Input
        label={T('name')}
        name="name"
        required
        maxLength={100}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={T('namePlaceholder')}
      />

      <div className="grid grid-cols-2 gap-4">
        <Input
          label={T('brand')}
          name="brand"
          maxLength={100}
          value={brand}
          onChange={(e) => setBrand(e.target.value)}
        />
        <Input
          label={T('model')}
          name="model"
          maxLength={100}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Input
          label={T('serial')}
          name="serial"
          maxLength={100}
          value={serial}
          onChange={(e) => setSerial(e.target.value)}
        />
        <Input
          label={T('installDate')}
          name="installDate"
          type="date"
          value={installDate}
          onChange={(e) => setInstallDate(e.target.value)}
        />
      </div>

      {/* D5: optional purchase cost — dollars in the UI, cents in the DB. */}
      <Input
        label={T('purchaseCost')}
        name="purchaseCost"
        type="text"
        inputMode="decimal"
        pattern="[0-9]*\.?[0-9]*"
        placeholder="0.00"
value={purchaseCost}
        onChange={(e) => setPurchaseCost(e.target.value)}
      />

      <Textarea
        label={T('notes')}
        name="notes"
        rows={3}
        maxLength={2000}
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      {state.error && (
        <p role="alert" className="text-sm font-medium text-danger">
          {state.error}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="w-full inline-flex items-center justify-center rounded-xl bg-asphalt px-4 py-3 text-sm font-semibold text-hero-ink hover:bg-hero-2 disabled:opacity-50 min-h-[48px]"
      >
        {pending ? '…' : mode === 'create' ? T('save') : T('update')}
      </button>
    </form>
  );
}
