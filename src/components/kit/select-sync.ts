/**
 * Keep a CONTROLLED <select>'s DOM value equal to its React state across
 * React's post-action form reset (architect audit F1, live-proven
 * 2026-12-21 after commit 998264cb).
 *
 * Why epoch-key remounts alone cannot fix selects: React queues the form
 * reset in the same transition as the action result, and commit runs the
 * mutation phase (including the epoch remount) BEFORE
 * `recursivelyResetForms` calls `form.reset()`. For controlled text
 * inputs and checkboxes the reset is harmless because React mirrors the
 * controlled value into `defaultValue`/`defaultChecked` at mount, so the
 * reset restores the state value. For a controlled select React calls
 * `updateOptions(..., setDefaultSelected=false)` for the `value` prop
 * (only `defaultValue` sets it), so no option carries `defaultSelected`
 * and `form.reset()` falls back to the first option — taxRegion QC
 * reverted to ON in the DOM after a successful save, and a second
 * untouched save silently persisted ON.
 *
 * The kit Select therefore re-syncs on every commit (ref callback, which
 * runs in the layout phase — after the mutation-phase reset, before
 * paint): mirror the controlled value into the matching option's
 * `defaultSelected` (so any later reset restores it) and re-apply
 * `node.value` if the reset already moved it. Uncontrolled selects
 * (`value` undefined) are left alone: React already sets
 * `defaultSelected` from `defaultValue`.
 */

export interface SelectSyncOption {
  value: string;
  defaultSelected: boolean;
}

export interface SelectSyncNode {
  value: string;
  options: ArrayLike<SelectSyncOption>;
}

export function syncControlledSelectValue(
  node: SelectSyncNode,
  value: string | number | readonly string[] | undefined
): void {
  if (value === undefined) return;
  const wanted = new Set(
    (Array.isArray(value) ? value : [value]).map((v) => String(v))
  );
  let matched = false;
  for (let i = 0; i < node.options.length; i += 1) {
    const option = node.options[i];
    const isWanted = wanted.has(option.value);
    option.defaultSelected = isWanted;
    if (isWanted) matched = true;
  }
  // Re-apply after a reset that already ran in this commit. Only when a
  // matching option exists: with no match React itself falls back to the
  // first non-disabled option, and forcing node.value would blank the
  // control (selectedIndex -1). Array values are multiple-selects, where
  // defaultSelected above is the whole sync.
  if (matched && !Array.isArray(value) && node.value !== String(value)) {
    node.value = String(value);
  }
}
