// Do strong business themes stay strong? Every month-end the themes of the universe are ranked by a signal read at that
// close; the strongest and weakest quarter are then held from the next trading day's open to the open after the next
// month-end. No stock picking: a theme's return is the plain average of its members, loss-making companies included.
import type { EngineInput } from "./engine";
import { tStat } from "./signals";

export interface ThemeSignal {
  id: string;
  kind: "momentum" | "breadth";
  days: number; // momentum: return over this many trading days; breadth: share of members above their average of this many days
  skip: number; // momentum: leave out this many most recent trading days
}
export interface ThemeMonth {
  month: string; // month in which the themes are held
  decided: string;
  themes: number; // themes ranked
  top: string[];
  bottom: string[];
  topRet: number;
  bottomRet: number;
  allRet: number; // average of every ranked theme
  ic: number; // rank correlation between the signal and the next month's return
  replaced: number; // share of the top themes that were not on top a month earlier (NaN for the first month)
}

// Average ranks, ties share theirs.
export function ranks(v: number[]): number[] {
  const o = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
  const r = new Array(v.length).fill(0);
  for (let i = 0; i < o.length; ) {
    let j = i;
    while (j + 1 < o.length && v[o[j + 1]] === v[o[i]]) j++;
    for (let k = i; k <= j; k++) r[o[k]] = (i + j) / 2;
    i = j + 1;
  }
  return r;
}
export function rankCorr(a: number[], b: number[]): number {
  const x = ranks(a), y = ranks(b);
  const n = x.length, mx = x.reduce((s, t) => s + t, 0) / n, my = y.reduce((s, t) => s + t, 0) / n;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < n; i++) {
    xy += (x[i] - mx) * (y[i] - my);
    xx += (x[i] - mx) ** 2;
    yy += (y[i] - my) ** 2;
  }
  return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : NaN;
}
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);

export function signalNeeds(s: ThemeSignal): number {
  return s.days + s.skip + 2;
}

export function studyThemes(input: EngineInput, signals: ThemeSignal[], minMembers: number, share: number): { rows: Map<string, ThemeMonth[]>; noTheme: number; tooLate: number } {
  const { dates, px, stocks } = input;
  const po = input.po ?? {};
  let endIdx = dates.length - 1;
  while (endIdx > 0 && dates[endIdx] > input.end) endIdx--;
  const startIdx = dates.findIndex((d) => d >= input.start);
  const lastOf: Record<string, number> = {}; // last trading day with a price, inside the period
  for (const c of Object.keys(stocks)) {
    const p = px[c];
    if (!p) continue;
    let k = Math.min(p.length - 1, endIdx);
    while (k >= 0 && p[k] === null) k--;
    lastOf[c] = k;
  }
  // last close at or before day j
  const closeAt = (c: string, j: number): number | null => {
    for (let k = j; k >= 0; k--) if (px[c][k] !== null) return px[c][k];
    return null;
  };
  const universeAt = (d: string) => {
    let u = input.universes[0];
    for (const x of input.universes) if (x.from <= d) u = x;
    return u.codes.filter((c) => !input.excluded[c] && lastOf[c] !== undefined);
  };
  const themeAt = (c: string, d: string): string | null => {
    let k: string | null = null;
    for (const t of stocks[c].themes ?? []) if (t.from < d) k = t.key;
    return k;
  };
  // month-ends: the next trading day is in another month (the last loaded day is never one: its month may go on)
  const ends: number[] = [];
  for (let t = startIdx; t < dates.length - 1; t++) if (dates[t].slice(0, 6) !== dates[t + 1].slice(0, 6)) ends.push(t);

  const rows = new Map<string, ThemeMonth[]>(signals.map((s) => [s.id, []]));
  let noTheme = 0, seen = 0, tooLate = 0;
  for (let e = 0; e < ends.length; e++) {
    const t = ends[e];
    if (t > endIdx) break;
    const out = ends[e + 1] === undefined ? -1 : ends[e + 1] + 1;
    if (out < 0 || out > endIdx) {
      tooLate++;
      continue;
    }
    const members: Record<string, string[]> = {};
    for (const c of universeAt(dates[t])) {
      if (px[c][t] === null) continue; // halted, not listed yet or already gone
      seen++;
      const k = themeAt(c, dates[t]);
      if (!k) {
        noTheme++;
        continue;
      }
      (members[k] ??= []).push(c);
    }
    const next: Record<string, number> = {};
    for (const [k, cs] of Object.entries(members)) {
      const r: number[] = [];
      for (const c of cs) {
        const o = po[c]?.[t + 1];
        if (!o) continue; // cannot be bought
        r.push((po[c]?.[out] || (closeAt(c, out) as number)) / o - 1);
      }
      if (r.length >= minMembers) next[k] = mean(r);
    }
    for (const s of signals) {
      const val: { k: string; v: number }[] = [];
      for (const [k, cs] of Object.entries(members)) {
        if (next[k] === undefined) continue;
        const v: number[] = [];
        for (const c of cs) {
          if (s.kind === "momentum") {
            const a = px[c][t - s.skip], b = px[c][t - s.skip - s.days];
            if (a && b) v.push(a / b - 1);
          } else {
            const w: number[] = [];
            for (let j = t - s.days + 1; j <= t; j++) if (px[c][j] !== null && px[c][j] !== undefined) w.push(px[c][j] as number);
            if (w.length === s.days) v.push((px[c][t] as number) > mean(w) ? 1 : 0);
          }
        }
        if (v.length >= minMembers) val.push({ k, v: mean(v) });
      }
      const q = Math.floor(val.length * share);
      if (q < 1 || val.length < 2 * q + 1) continue;
      val.sort((a, b) => b.v - a.v || (a.k < b.k ? -1 : 1));
      const top = val.slice(0, q).map((x) => x.k), bottom = val.slice(-q).map((x) => x.k);
      const list = rows.get(s.id)!;
      const before = list[list.length - 1];
      list.push({
        month: dates[t + 1].slice(0, 6), decided: dates[t], themes: val.length, top, bottom,
        topRet: mean(top.map((k) => next[k])), bottomRet: mean(bottom.map((k) => next[k])), allRet: mean(val.map((x) => next[x.k])),
        ic: rankCorr(val.map((x) => x.v), val.map((x) => next[x.k])),
        replaced: before ? top.filter((k) => !before.top.includes(k)).length / q : NaN,
      });
    }
  }
  return { rows, noTheme: seen ? noTheme / seen : NaN, tooLate };
}

export function summary(m: ThemeMonth[]) {
  const tb = m.map((x) => x.topRet - x.bottomRet), ta = m.map((x) => x.topRet - x.allRet), ic = m.map((x) => x.ic).filter(Number.isFinite);
  return {
    months: m.length, topBottom: mean(tb), tTopBottom: tStat(tb), topAll: mean(ta), tTopAll: tStat(ta), win: mean(tb.map((x) => (x > 0 ? 1 : 0))),
    ic: mean(ic), tIc: tStat(ic), replaced: mean(m.map((x) => x.replaced).filter(Number.isFinite)), themes: mean(m.map((x) => x.themes)),
  };
}
