'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Search, Minus, Plus, AlertTriangle, X } from '@/components/icons';
import { t, type Locale } from '@/lib/i18n';
import { Card, StatusBadge } from '@/components/kit';
import { adjustPartQuantity } from '@/app/actions/inventory';
import { cn } from '@/lib/utils';

/** Debounce delay before a keystroke triggers a search navigation. */
const SEARCH_DEBOUNCE_MS = 400;

export interface InventoryPart {
  id: string;
  name: string;
  sku: string | null;
  quantity: number;
  reorderPoint: number | null;
  unitCost: number | null;
  unit: string | null;
  lowStock: boolean;
  outOfStock: boolean;
}

export default function InventoryClient({
  parts: initialParts,
  locale,
  initialQuery,
}: {
  parts: InventoryPart[];
  locale: Locale;
  initialQuery: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(initialQuery);
  const [pending, startTransition] = useTransition();
  const T = (k: string) => t(locale, `inventory.${k}`);

  const [parts, setParts] = useState(initialParts);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const doSearch = (v: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (v.trim()) params.set('q', v.trim());
    else params.delete('q');
    startTransition(() => router.replace(`/inventory?${params.toString()}`));
  };

  // Debounced: navigate only after the user pauses typing, not per keystroke.
  useEffect(() => {
    if (query === initialQuery) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => doSearch(query), SEARCH_DEBOUNCE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const adjust = (part: InventoryPart, delta: number) => {
    const newQty = part.quantity + delta;
    if (newQty < 0) return;
    setParts((prev) =>
      prev.map((p) =>
        p.id === part.id
          ? {
              ...p,
              quantity: newQty,
              lowStock: p.reorderPoint != null && newQty <= p.reorderPoint,
              outOfStock: newQty <= 0,
            }
          : p
      )
    );
    startTransition(async () => {
      const res = await adjustPartQuantity(part.id, delta);
      if (!res.ok) {
        // Roll back
        setParts((prev) => prev.map((p) => (p.id === part.id ? part : p)));
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="relative">
        <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-ink-2" />
        <input
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          placeholder={T('searchPlaceholder')}
          aria-label={T('searchPlaceholder')}
          className="w-full rounded-xl border border-line bg-surface pl-10 pr-11 py-3 text-sm min-h-[48px] focus:outline-none focus:ring-2 focus:ring-focus/50 focus:border-ink"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label={T('clearSearch')}
            title={T('clearSearch')}
            className="absolute right-2 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink"
          >
            <X size={16} />
          </button>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {parts.map((part) => (
          <Card key={part.id} className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <Link
                  href={`/inventory/${part.id}`}
                  className="font-semibold text-sm text-ink truncate block"
                >
                  {part.name}
                </Link>
                {part.sku && (
                  <p className="text-xs text-ink-2 font-mono mt-0.5">{part.sku}</p>
                )}
              </div>
              {part.outOfStock ? (
                <StatusBadge tone="late">{T('outOfStock')}</StatusBadge>
              ) : part.lowStock ? (
                <StatusBadge tone="warn">
                  <AlertTriangle size={11} /> {T('lowStock')}
                </StatusBadge>
              ) : (
                <StatusBadge tone="done">{T('inStock')}</StatusBadge>
              )}
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => adjust(part, -1)}
                  disabled={pending || part.quantity <= 0}
                  aria-label={`${T('adjust')} -1`}
                  className="inline-flex items-center justify-center w-9 h-9 rounded-lg border border-line text-ink hover:bg-surface-2 disabled:opacity-40"
                >
                  <Minus size={14} />
                </button>
                <span className="text-lg font-bold tabular-nums min-w-[3rem] text-center">
                  {part.quantity}
                  {part.unit && <span className="text-xs font-normal text-ink-2 ml-1">{part.unit}</span>}
                </span>
                <button
                  type="button"
                  onClick={() => adjust(part, 1)}
                  disabled={pending}
                  aria-label={`${T('adjust')} +1`}
                  className="inline-flex items-center justify-center w-9 h-9 rounded-lg border border-line text-ink hover:bg-surface-2 disabled:opacity-40"
                >
                  <Plus size={14} />
                </button>
              </div>
              {part.unitCost != null && part.unitCost > 0 && (
                <span className="text-xs text-ink-2 tabular-nums">
                  ${part.unitCost.toFixed(2)}/{part.unit ?? 'ea'}
                </span>
              )}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
