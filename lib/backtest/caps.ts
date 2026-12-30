// Portfolio weights under a name cap and a sector cap, for the sector-cap comparison (cap_test). The live rule stays in
// engine.ts: 30% of the whole fund per sector, and what the caps cut off is left in cash.
export interface SectorCap {
  max: number; // largest share of one sector
  basis: "nav" | "stock"; // share of the whole fund, or of the part that is actually invested
  refill: boolean; // hand what the caps cut off to the other picks (true) or leave it in cash (false)
}
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);

// raw: relative weights (e.g. inverse volatility); exp: target share invested. With basis "stock" and fewer sectors than
// 1/max the cap cannot be met, so it is loosened to an equal split between the sectors,
// but one sector never takes more than max of the whole fund.
export function cappedWeights(raw: Record<string, number>, sector: Record<string, string>, exp: number, nameCap: number, cap: SectorCap): Record<string, number> {
  const codes = Object.keys(raw).filter((c) => raw[c] > 0);
  const out: Record<string, number> = Object.fromEntries(Object.keys(raw).map((c) => [c, 0]));
  if (!codes.length || !(exp > 0)) return out;
  const groups: Record<string, string[]> = {};
  for (const c of codes) (groups[sector[c]] ??= []).push(c);
  const secs = Object.keys(groups);
  const k = cap.basis === "stock" ? Math.max(cap.max, 1 / secs.length) : cap.max;
  const limit = (total: number) => (cap.basis === "stock" ? Math.min(k * total, cap.max) : k);

  if (!cap.refill) {
    const s = sum(codes.map((c) => raw[c]));
    for (const c of codes) out[c] = Math.min(nameCap, (exp * raw[c]) / s);
    const size: Record<string, number> = Object.fromEntries(secs.map((g) => [g, sum(groups[g].map((c) => out[c]))]));
    let total = sum(Object.values(size));
    for (let it = 0; it < 500; it++) {
      const t = sum(secs.map((g) => Math.min(size[g], limit(total))));
      if (Math.abs(t - total) < 1e-13) break;
      total = t;
    }
    for (const g of secs) {
      const f = Math.min(1, limit(total) / size[g]);
      for (const c of groups[g]) out[c] *= f;
    }
    return out;
  }

  const room = (total: number) => sum(secs.map((g) => Math.min(limit(total), nameCap * groups[g].length)));
  // the largest total that the caps let us invest, at most exp
  let total = exp;
  if (room(exp) < exp) {
    let lo = 0, hi = exp;
    for (let it = 0; it < 100; it++) {
      const m = (lo + hi) / 2;
      if (room(m) >= m - 1e-13) lo = m;
      else hi = m;
    }
    total = lo;
  }
  const lim = limit(total);
  // water filling: a weight is l × raw, stopped at the name cap; a sector stops at its own cap
  const secSize = (g: string, l: number) => sum(groups[g].map((c) => Math.min(nameCap, l * raw[c])));
  const top = nameCap / Math.min(...codes.map((c) => raw[c]));
  const solve = (f: (l: number) => number, goal: number) => {
    let lo = 0, hi = top;
    for (let it = 0; it < 200; it++) {
      const m = (lo + hi) / 2;
      if (f(m) < goal) lo = m;
      else hi = m;
    }
    return hi;
  };
  const l = solve((x) => sum(secs.map((g) => Math.min(lim, secSize(g, x)))), total);
  for (const g of secs) {
    const lg = secSize(g, l) > lim ? solve((x) => secSize(g, x), lim) : l;
    for (const c of groups[g]) out[c] = Math.min(nameCap, lg * raw[c]);
  }
  return out;
}
