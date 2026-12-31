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

// Is the gap between the previous close and the reference price an adjustment (split, bonus issue, rights issue …)?
// Up to 20-fold the reference price is taken at its word. A larger one is accepted only when the share count moved by
// the same multiple, so that a wrong price in the data is not taken for a split.
// Seen in the data: 삼성전자 2018-05-04, 50 for 1 (2,650,000 -> 53,000).
// Before 2018 (`old`) a reference price 20 or more times the last close is always a capital reduction, and one of 5% or
// less a large split, sometimes with a spin-off on the same day (오리온 2017-07-07): the cases of 2000–2017 were listed and read. New shares given to creditors on the same day hide the reduction in the share
// count, so that test cannot be used. Seen: KDS 2003-03-07 (145 -> 4,300), 기아특수강 2003-12-26 (635 -> 13,600).
export function isAdjustment(ratio: number, shares: () => number, old = false): boolean {
  if (!(ratio > 0) || Math.abs(ratio - 1) <= 0.015) return false;
  if (old && (ratio >= 20 || (ratio <= 0.05 && ratio > 0.005))) return true;
  if (ratio > 0.05 && ratio < 20) return true;
  return Math.abs(shares() * ratio - 1) < 0.2;
}
