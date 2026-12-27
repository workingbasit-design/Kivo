'use client';

import { useActionState, useState } from 'react';
import { useRouter } from 'next/navigation';
import { t, type Locale } from '@/lib/i18n';
import { Button, Input, Textarea } from '@/components/kit';
import { createPart, updatePart, type ActionResult } from '@/app/actions/inventory';

const initialState: ActionResult = { ok: false };

export default function PartForm({
  existing,
  locale,
  mode,
}: {
  existing?: {
    id: string;
    name: string;
    sku: string | null;
    quantity: number;
    reorderPoint: number | null;
    unitCost: number | null;
    unit: string | null;
    notes: string | null;
  } | null;
  locale: Locale;
  mode: 'create' | 'edit';
}) {
  const router = useRouter();
  const T = (k: string) => t(locale, `inventory.${k}`);

  const action = async (_prev: ActionResult, formData: FormData): Promise<ActionResult> => {
    const res =
      mode === 'create' ? await createPart(formData) : await updatePart(existing!.id, formData);
    if (res.ok) {
      router.push('/inventory');
      router.refresh();
    }
    return res;
  };

  const [state, formAction, pending] = useActionState(action, initialState);

  // F23 (2026-12-27 live verify): uncontrolled fields wiped on a
  // cap/validation error return (React resets the form element when
  // the action returns). Controlled state survives, so fixing the
  // one bad field never costs the rest of the typing.
  const [name, setName] = useState(existing?.name ?? '');
  const [sku, setSku] = useState(existing?.sku ?? '');
  const [unit, setUnit] = useState(existing?.unit ?? '');
  const [quantity, setQuantity] = useState(String(existing?.quantity ?? 0));
  const [reorderPoint, setReorderPoint] = useState(
    existing?.reorderPoint != null ? String(existing.reorderPoint) : ''
  );
  const [unitCost, setUnitCost] = useState(
    existing?.unitCost != null ? String(existing.unitCost) : ''
  );
  const [notes, setNotes] = useState(existing?.notes ?? '');

  return (
    <form action={formAction} className="space-y-4">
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
          label={T('sku')}
          name="sku"
          maxLength={50}
          value={sku}
          onChange={(e) => setSku(e.target.value)}
        />
        <Input
          label={T('unit')}
          name="unit"
          maxLength={20}
          value={unit}
          onChange={(e) => setUnit(e.target.value)}
          placeholder={T('unitPlaceholder')}
        />
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Input
          label={T('quantity')}
          name="quantity"
          type="number"
          min={0}
          step="any"
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
        />
        <Input
          label={T('reorderPoint')}
          hint={T('reorderPointHint')}
          name="reorderPoint"
          type="number"
          min={0}
          step="any"
          value={reorderPoint}
          onChange={(e) => setReorderPoint(e.target.value)}
        />
      </div>

      <Input
        label={T('unitCost')}
        name="unitCost"
        type="text"
        inputMode="decimal"
        pattern="[0-9]*\.?[0-9]*"
        value={unitCost}
        onChange={(e) => setUnitCost(e.target.value)}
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

      <Button
        variant="primary"
        type="submit"
        block
        disabled={pending}
        className="disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {pending ? '…' : mode === 'create' ? T('save') : T('update')}
      </Button>
    </form>
  );
}
