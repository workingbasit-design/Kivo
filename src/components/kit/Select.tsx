'use client';

import { useId } from 'react';
import type { ReactNode, SelectHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';
import { syncControlledSelectValue } from './select-sync';

export interface SelectOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'id'> {
  /** Field label (localised by the caller). */
  label: ReactNode;
  options: SelectOption[];
  /** Validation message; sets aria-invalid + aria-describedby. */
  error?: ReactNode;
  /** Helper text under the field. */
  hint?: ReactNode;
  className?: string;
}

/**
 * The one select (kit CSS `.field` + `.select`): label, native select
 * with the kit chevron, optional hint and error. Colours from kit tokens only.
 *
 * Controlled selects re-sync their DOM value on every commit via the ref
 * callback below (new identity each render, so React re-attaches it after
 * every commit of this component, in the layout phase — after React's
 * post-action form reset, before paint). Without it the reset reverts a
 * controlled select to its first option while state keeps the chosen
 * value; see select-sync.ts (F1, 2026-12-21). This covers every form
 * using the kit Select, epoch-keyed or not.
 */
export function Select({
  label,
  options,
  error,
  hint,
  className,
  children,
  ...rest
}: SelectProps) {
  const autoId = useId();
  // Unique per instance: the same field name can repeat on a page
  // (settings + profile, line-item rows), and duplicate ids break
  // label association. Name stays on the control for form data.
  const id = rest.name
    ? `${rest.name}-field-${autoId.replace(/[^a-zA-Z0-9_-]/g, '')}`
    : autoId;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy =
    [error ? errorId : null, hint ? hintId : null]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <label data-kit="select" className={cn('field', className)} htmlFor={id}>
      <span>{label}</span>
      <span className="select">
        <select
          id={id}
          aria-invalid={error != null || undefined}
          aria-describedby={describedBy}
          {...rest}
          ref={(node) => {
            if (node) syncControlledSelectValue(node, rest.value);
          }}
        >
          {options.map((option) => (
            <option
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </option>
          ))}
          {children}
        </select>
      </span>
      {error != null ? (
        <span id={errorId} className="err" role="alert">
          {error}
        </span>
      ) : null}
      {hint != null ? <small id={hintId}>{hint}</small> : null}
    </label>
  );
}

export default Select;
