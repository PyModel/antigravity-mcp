/**
 * An integer setting for a property test, or the default when it is unset or not valid.
 * fast-check passes without one case for 0 and never ends for NaN, so neither may reach it.
 */
export function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}
