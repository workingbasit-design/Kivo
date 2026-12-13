/**
 * Per-business feature flags (F1+).
 *
 * Stored as a JSON string on Business.featureFlags, e.g. '{"portalV2": true}'.
 * - Off for all existing businesses (null/{} => all flags off).
 * - New flags default to off unless explicitly enabled.
 *
 * Access: server-side only. Callers must already hold the businessId from
 * the session (requireAuth) — never trust a client-supplied businessId.
 */

export const FLAG_PORTAL_V2 = 'portalV2';
export const FLAG_PRICEBOOK_V2 = 'pricebookV2';

/** F9: six financial/operational reports behind a per-business flag. */
export const FLAG_REPORTS = 'reports';

/** F10: event-driven notifications + global record search. */
export const FLAG_NOTIFICATIONS = 'notifications';

/**
 * Flags a brand-new business gets at registration. Instant (event-driven)
 * notifications are ON from day one: the notification preferences already
 * default every type ON, so a new business expects booking/lead/quote events
 * to appear in its notification center. The flag stays toggleable in
 * Settings > Notifications, so any business can turn the event stream off
 * again. (2026-11-10 deep test: the flag defaulted off with no enablement
 * path anywhere — notifyEvent() silently dropped every event for every
 * business — so the event stream was dead on arrival.)
 */
export function defaultFeatureFlags(): string {
  return serializeFlags({ [FLAG_NOTIFICATIONS]: true, [FLAG_REPORTS]: true });
}

/** F4: team roles, dispatch, my-day, clock in/out behind a per-business flag. */
export const FLAG_TEAM_DISPATCH = 'teamDispatch';

/** F7: online booking (approval workflow, embed widget, deposits). */
export const FLAG_BOOKING_V2 = 'onlineBooking';

export type FeatureFlags = Record<string, boolean>;

export function parseFlags(raw: string | null | undefined): FeatureFlags {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: FeatureFlags = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'boolean') out[k] = v;
      }
      return out;
    }
  } catch {
    // Corrupt JSON => treat as no flags (fail-closed).
  }
  return {};
}

export function isFlagOn(flags: FeatureFlags, flag: string): boolean {
  return flags[flag] === true;
}

/**
 * Flag that is ON unless explicitly set false.
 *
 * 2026-12-13 deep test (end-user): the F9 `reports` flag defaulted off
 * and no settings toggle anywhere could turn it on, so the six F9
 * reports (revenue, AR aging, job profitability, tax, expenses, leads)
 * were unreachable for every business — same dead-on-arrival class as
 * the 2026-11-10 notifications flag. Existing businesses have no
 * `reports` key at all; only an explicit false disables it.
 */
export function isFlagOnByDefault(flags: FeatureFlags, flag: string): boolean {
  return flags[flag] !== false;
}

export function serializeFlags(flags: FeatureFlags): string {
  return JSON.stringify(flags);
}

/** Pure helper for toggling one flag; returns the new serialized value. */
export function withFlag(
  raw: string | null | undefined,
  flag: string,
  on: boolean,
): string {
  const flags = parseFlags(raw);
  if (on) {
    flags[flag] = true;
  } else {
    delete flags[flag];
  }
  return serializeFlags(flags);
}
