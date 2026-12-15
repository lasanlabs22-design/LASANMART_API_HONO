/* ---------- Field cleaners ----------
   Each returns the value to store, null to clear it, or undefined when
   the field wasn't sent (so a PATCH leaves it alone). */

export function text(raw: unknown, max: number): string | null | undefined {
  if (raw === undefined) return undefined;
  const v = raw === null ? '' : String(raw).trim();
  return v ? v.slice(0, max) : null;
}

/** False when a value was sent but doesn't make sense */
export function number(
  raw: unknown,
  min: number,
  max: number,
  integer = false
): number | null | undefined | false {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return false;
  return integer ? Math.round(n) : n;
}

/** Columns ready to store, or what to tell the person */
export type Clean = { values: Record<string, unknown>; error?: string };
