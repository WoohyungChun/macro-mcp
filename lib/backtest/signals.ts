// Event study of chart entry signals: do stocks with a signal beat the other stocks of the same universe afterwards?
// A signal is judged at a close and bought at the next trading day's open; the result is the open-to-open return
// `hold` trading days later minus the average of the same return over the whole universe (same market, same days).
// Same definitions as the technical-analysis sheet (sig.py), with the numbers as parameters.
import type { EngineInput } from "./engine";

export interface Variant {
  id: string;
  kind: "breakout" | "pullback";
  highDays: number; // breakout: highest close of this many trading days, today included
  quietDays: number; // breakout: no such high in this many trading days before
  rsiDays: number;
  rsiLevel: number; // pullback: RSI was below this at the previous close and is at or above it now
  trendDays: number; // uptrend = close above this average, and the short average above it too
  shortDays: number;
  marketMaDays: number; // 0 = no market condition; otherwise KOSPI must close above its own average of this many days
}
export interface SignalEvent {
  date: string;
  code: string;
  market: "KOSPI" | "KOSDAQ";
  ret: number;
  excess: number;
}
export interface StudyRow {
  id: string;
  market: "KOSPI" | "KOSDAQ";
  events: SignalEvent[];
  noEntry: number; // signals with no opening price on the next day (halted)
  tooLate: number; // signals whose holding period runs past the end of the data
}

const prefix = (a: number[]) => {
  const s = new Float64Array(a.length + 1);
  for (let i = 0; i < a.length; i++) s[i + 1] = s[i] + a[i];
  return s;
};

export function variantNeeds(v: Variant): number {
  return Math.max(v.trendDays, v.kind === "breakout" ? v.highDays + v.quietDays : v.rsiDays + 1, v.marketMaDays) + 2;
}

// Days (indices into the filled series) on which the variant fires. `a` has no gaps; first index = first price.
export function fires(a: number[], v: Variant): boolean[] {
  const n = a.length;
  const s = prefix(a);
  const ma = (j: number, d: number) => (j + 1 >= d ? (s[j + 1] - s[j + 1 - d]) / d : NaN);
  const out: boolean[] = new Array(n).fill(false);
  const up = (j: number) => a[j] > ma(j, v.trendDays) && ma(j, v.shortDays) > ma(j, v.trendDays);
  if (v.kind === "breakout") {
    let last = -1e9; // last day with a high
    const q: number[] = []; // indices of candidates for the maximum, prices descending
    let h = 0;
    for (let j = 0; j < n; j++) {
      while (q.length > h && a[q[q.length - 1]] < a[j]) q.pop();
      q.push(j);
      while (q[h] <= j - v.highDays) h++;
      const full = j + 1 >= v.highDays;
      const high = a[j] >= a[q[h]];
      if (full && high) {
        if (j - last > v.quietDays && j + 1 >= v.highDays + v.quietDays && up(j)) out[j] = true;
      }
      if (high) last = j;
    }
    return out;
  }
  const g = new Array(n).fill(0), l = new Array(n).fill(0);
  for (let j = 1; j < n; j++) {
    const c = a[j] - a[j - 1];
    if (c > 0) g[j] = c;
    else l[j] = -c;
  }
  const G = prefix(g), L = prefix(l);
  const rsi = (j: number) => {
    if (j < v.rsiDays) return NaN;
    const u = G[j + 1] - G[j + 1 - v.rsiDays], d = L[j + 1] - L[j + 1 - v.rsiDays];
    return u + d > 1e-9 ? (100 * u) / (u + d) : 50;
  };
  for (let j = 1; j < n; j++) if (rsi(j - 1) < v.rsiLevel && rsi(j) >= v.rsiLevel && up(j)) out[j] = true;
  return out;
}

export function studySignals(input: EngineInput, variants: Variant[], hold: number): { rows: StudyRow[]; days: number } {
  const { dates, px, stocks } = input;
  const po = input.po ?? {};
  let endIdx = dates.length - 1;
  while (endIdx > 0 && dates[endIdx] > input.end) endIdx--;
  const startIdx = dates.findIndex((d) => d >= input.start);
  const markets = ["KOSPI", "KOSDAQ"] as const;

  // gap-free closes per code, from its first price to its last one
  const filled: Record<string, { from: number; to: number; a: number[] }> = {};
  for (const c of Object.keys(stocks)) {
    const p = px[c];
    if (!p) continue;
    let from = 0;
    while (from < p.length && p[from] === null) from++;
    if (from >= p.length) continue;
    let to = p.length - 1;
    while (p[to] === null) to--;
    const a: number[] = [];
    let last = p[from] as number;
    for (let j = from; j <= to; j++) {
      if (p[j] !== null) last = p[j] as number;
      a.push(last);
    }
    filled[c] = { from, to, a };
  }
  // price to sell at on day j: that day's open, or the last close when there is none (halted or delisted)
  const exitAt = (c: string, j: number): number => {
    const f = filled[c];
    const o = po[c]?.[j];
    if (o) return o;
    return f.a[Math.min(j, f.to) - f.from];
  };
  const heldReturn = (c: string, t: number): number | null => {
    const o = po[c]?.[t + 1];
    return o ? exitAt(c, t + 1 + hold) / o - 1 : null;
  };
  const universeAt = (d: string) => {
    let u = input.universes[0];
    for (const x of input.universes) if (x.from <= d) u = x;
    return u.codes.filter((c) => !input.excluded[c] && filled[c]);
  };
  // KOSPI above its own average, by day
  const kd = Object.keys(input.kospi).sort();
  const ks = prefix(kd.map((d) => input.kospi[d]));
  const kAt = new Map(kd.map((d, i) => [d, i]));
  const marketUp = (d: string, days: number): boolean => {
    const i = kAt.get(d);
    if (i === undefined || i + 1 < days) return false;
    return input.kospi[d] > (ks[i + 1] - ks[i + 1 - days]) / days;
  };

  const rows: StudyRow[] = [];
  const by = new Map<string, StudyRow>();
  for (const v of variants)
    for (const m of markets) {
      const r: StudyRow = { id: v.id, market: m, events: [], noEntry: 0, tooLate: 0 };
      rows.push(r);
      by.set(v.id + m, r);
    }
  const fired = variants.map((v) => {
    const o: Record<string, boolean[]> = {};
    for (const c of Object.keys(filled)) o[c] = fires(filled[c].a, v);
    return o;
  });
  for (let t = startIdx; t <= endIdx; t++) {
    const codes = universeAt(dates[t]);
    const late = t + 1 + hold > endIdx;
    const avg: Record<string, number> = {};
    if (!late)
      for (const m of markets) {
        let q = 0, n = 0;
        for (const c of codes) {
          if (stocks[c].market !== m) continue;
          const r = heldReturn(c, t);
          if (r === null) continue;
          q += r;
          n++;
        }
        avg[m] = q / n;
      }
    variants.forEach((v, i) => {
      if (v.marketMaDays && !marketUp(dates[t], v.marketMaDays)) return;
      for (const c of codes) {
        const f = filled[c];
        if (px[c][t] === null || !fired[i][c][t - f.from]) continue;
        const m = stocks[c].market as "KOSPI" | "KOSDAQ";
        const row = by.get(v.id + m)!;
        if (late) {
          row.tooLate++;
          continue;
        }
        const r = heldReturn(c, t);
        if (r === null) row.noEntry++;
        else row.events.push({ date: dates[t], code: c, market: m, ret: r, excess: r - avg[m] });
      }
    });
  }
  return { rows, days: endIdx - startIdx + 1 };
}

// Signals cluster in time, so significance is taken over months: one value per month with a signal.
export function byMonth(events: SignalEvent[]): { month: string; n: number; excess: number }[] {
  const m = new Map<string, number[]>();
  for (const e of events) (m.get(e.date.slice(0, 6)) ?? m.set(e.date.slice(0, 6), []).get(e.date.slice(0, 6))!).push(e.excess);
  return [...m.entries()].sort().map(([month, v]) => ({ month, n: v.length, excess: v.reduce((a, b) => a + b, 0) / v.length }));
}
export function tStat(v: number[]): number {
  if (v.length < 3) return NaN;
  const a = v.reduce((x, y) => x + y, 0) / v.length;
  const s = Math.sqrt(v.reduce((x, y) => x + (y - a) ** 2, 0) / (v.length - 1));
  return a / (s / Math.sqrt(v.length));
}
