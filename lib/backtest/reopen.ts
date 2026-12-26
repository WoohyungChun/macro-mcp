// Reopening after a long trading halt, told apart from a split.
// On a split / bonus issue the reference price is the previous close adjusted for the new share count, so
// base ÷ previous close is an adjustment factor. After a long halt with no such event KRX instead sets the reference
// price by an opening auction (50–200% of the last price): the gap is a real gain or loss and must not be adjusted away.
// Seen in the data: 신라젠 2022-10-13 (12,100 -> 8,380), 코오롱티슈진 2022-10-25 (8,010 -> 16,050).
export const MIN_HALT_DAYS = 10;
export interface Reopening {
  ratio: number; // reference price ÷ previous close
  base: number; // reference price of the first day of trading
  open: number | null; // opening price of that day
  haltDays: number; // trading days just before it with no opening price
  shares: number; // shares outstanding on that day ÷ before the halt (NaN = unknown)
}
export function isReopening(x: Reopening): boolean {
  if (x.haltDays < MIN_HALT_DAYS || x.open === null || !(x.base > 0)) return false;
  if (Math.abs(x.open / x.base - 1) > 0.005) return false; // not set by the opening auction
  if (x.ratio < 0.49 || x.ratio > 2.02) return false; // outside the auction range
  // Fewer shares: a spin-off or capital reduction. About twice as many or more: a split. A smaller increase is new
  // money raised during the halt, which does not change what a holder has.
  return x.shares >= 0.99 && x.shares < 1.9;
}
