/**
 * Parse a pricing field: a finite, non-negative rate, else 0. Typing
 * "1e999" into a number input yields Infinity, which JSON.stringify
 * turns into null and the whole settings save is rejected; clamp at
 * the input (and again at save) instead.
 */
export function parsePrice(v: string | number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
