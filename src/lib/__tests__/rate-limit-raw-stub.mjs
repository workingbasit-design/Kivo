/**
 * Synchronous in-memory emulation of the atomic RateLimit upsert in
 * src/lib/rate-limit-durable.ts (2026-12-24 architect S4), shared by the
 * prisma stubs. The mutation happens synchronously inside the call (no
 * await before it), mirroring Postgres row-level atomicity: N concurrent
 * callers serialize, so exactly `limit` of them pass.
 *
 * Bound-parameter order in the real tagged template starts
 *   key, resetAt, now, ...
 * (INSERT values first); the stub reads those three and ignores the
 * repeated now/resetAt parameters in the DO UPDATE arms.
 */
export function rateLimitQueryRaw(store, shouldThrow) {
  return (strings, ...values) => {
    const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
    if (!sql.includes('"RateLimit"')) {
      throw new Error(`rateLimitQueryRaw stub: unexpected raw SQL: ${sql.slice(0, 80)}`);
    }
    if (shouldThrow?.()) throw new Error('stub DB down');
    const [key, resetAt, now] = values;
    let row = store.get(key);
    if (!row || row.resetAt <= now) {
      row = { key, count: 1, resetAt };
    } else {
      row = { key, count: row.count + 1, resetAt: row.resetAt };
    }
    store.set(key, row);
    return Promise.resolve([{ count: row.count, resetAt: row.resetAt }]);
  };
}
