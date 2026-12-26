// General strategy backtest ("recipe" engine) for the strategist's research.
// Pure computation on the same EngineInput that fund_backtest builds (prices, universes, financials, filings, KOSPI);
// the fund's own rules in engine.ts are not used or changed here.
//
// Timing (same convention as the live fund): a rebalance is decided on the previous trading day's close and
// traded at the rebalance day's opening price (close if the open is missing). Stops are checked at each close
// and sold at the next day's open. Costs: buy 0.1%, sell 0.2% unless the recipe says otherwise.
// Shares are fractional (no lot rounding), so small sleeves are not distorted by share prices.

import { scoreQuality, stats, type EngineInput, type FilingEvent } from "./engine";

export type SignalName = "momentum" | "low_vol" | "reversal" | "size" | "quality" | "disclosure" | "high_prox" | "ma_gap" | "rsi";
export interface Signal {
  name: SignalName;
  lookback?: number; // trading days (momentum default 126, low_vol 60, reversal 21, high_prox 252, ma_gap 200, rsi 14)
  skip?: number; // momentum: most recent trading days left out (default 0)
  weight?: number; // weight in the combined rank (default 1)
  direction?: "high" | "low"; // which end is better; defaults below
}
export interface Recipe {
  signals: Signal[]; // empty = every eligible name, equal weight (the universe benchmark)
  topN: number;
  perSectorTop?: number; // keep only the k largest names (market cap on the universe date) of each DART industry before ranking
  sectorMax?: number; // at most this many picks from one DART industry
  weighting: "equal" | "invvol";
  rebalance: "week" | "month" | "quarter";
  tranches: number; // 1 = one portfolio; T = T sleeves rebalancing in turn (each every T-th rebalance date)
  aboveMaDays?: number; // only names whose close is above their own N-day average at the decision
  marketFilter?: { maDays: number; exposureBelow: number }; // KOSPI below its N-day average at a decision -> equity share
  stopPct: number | null; // per-name stop below the average cost, null = none
  costBuy: number;
  costSell: number;
  badDelistZero?: boolean; // a delisted holding is written off (price 0) unless a tender offer or merger filing explains it
}

export interface CountRow {
  date: string; // decision date (close used)
  candidates: number; // names left after every filter, ranked
  positive: number; // of those, names with a 90-day filing score above 0
  picks: number;
  positivePicks: number;
  kinds: Record<string, number>; // positive names by the filing kind that gave the points (a name can count under several)
}

export interface RebalanceLog {
  date: string; // trade date
  sleeve: number;
  exposure: number;
  picks: { code: string; name: string; w: number }[];
  added: string[];
  removed: string[];
}
export interface StrategyResult {
  dates: string[]; // start .. end (trading days)
  nav: number[];
  trades: number;
  traded: number; // total traded value (buys + sells), won
  stops: number;
  delisted: string[];
  rebalances: RebalanceLog[];
  warnings: string[];
}

const DEFAULT_LOOKBACK: Record<SignalName, number> = { momentum: 126, low_vol: 60, reversal: 21, size: 0, quality: 0, disclosure: 0, high_prox: 252, ma_gap: 200, rsi: 14 };
const DEFAULT_DIR: Record<SignalName, "high" | "low"> = { momentum: "high", low_vol: "low", reversal: "low", size: "high", quality: "high", disclosure: "high", high_prox: "high", ma_gap: "high", rsi: "low" };

export function signalNeeds(sig: Signal): number {
  const L = sig.lookback ?? DEFAULT_LOOKBACK[sig.name];
  return L + (sig.skip ?? 0) + 1;
}

function dayDiff(a: string, b: string): number {
  const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  return Math.round((t(a) - t(b)) / 86400000);
}
function periodKey(d: string, f: Recipe["rebalance"]): string {
  if (f === "month") return d.slice(0, 6);
  if (f === "quarter") return `${d.slice(0, 4)}Q${Math.floor((+d.slice(4, 6) - 1) / 3)}`;
  const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)));
  const monday = new Date(t);
  monday.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

// Counts only: how many names pass the filters and have a positive filing score at each rebalance decision.
// No prices or returns come out, so it can be read before a strategy is tested.
export function countStrategy(input: EngineInput, recipe: Recipe): CountRow[] {
  const rows: CountRow[] = [];
  runStrategy(input, recipe, 1e8, rows);
  return rows;
}

export function runStrategy(input: EngineInput, recipe: Recipe, capital = 1e8, countInto?: CountRow[]): StrategyResult {
  const { dates, px, stocks } = input;
  const po = input.po ?? {};
  const startIdx = dates.indexOf(input.start);
  if (startIdx < 0) throw new Error(`시작일 ${input.start}이 거래일 목록에 없습니다.`);
  let endIdx = dates.length - 1;
  while (endIdx > startIdx && dates[endIdx] > input.end) endIdx--;
  const name = (c: string) => stocks[c]?.name ?? c;
  const warnings: string[] = [];

  // last trading index with a close, per code (to settle delisted names)
  const lastIdx: Record<string, number> = {};
  for (const c of Object.keys(px)) {
    let k = px[c].length - 1;
    while (k >= 0 && px[c][k] === null) k--;
    lastIdx[c] = k;
  }
  const closeAt = (c: string, j: number): number | null => {
    const a = px[c];
    if (!a) return null;
    for (let k = j; k >= Math.max(0, j - 10); k--) if (a[k] !== null) return a[k];
    return null;
  };
  const openAt = (c: string, j: number): number | null => po[c]?.[j] ?? px[c]?.[j] ?? null;

  // filings by code, for disclosure scores and blocks
  const evBy = new Map<string, FilingEvent[]>();
  for (const e of input.events) (evBy.get(e.code) ?? evBy.set(e.code, []).get(e.code)!).push(e);
  for (const l of evBy.values()) l.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const hasEvents = input.events.length > 0;
  function eventScore(code: string, dec: string, kinds?: Set<string>): number {
    const by: Record<string, number[]> = {};
    for (const e of evBy.get(code) ?? []) {
      if (e.kind !== "score" || e.pts === undefined) continue;
      const diff = dayDiff(dec, e.date);
      if (!(diff > 0 && diff <= 90)) continue;
      (by[e.key] ??= []).push(e.pts);
    }
    let score = 0;
    for (const [k, v] of Object.entries(by)) {
      let add: number;
      if (k === "buyback") add = Math.min(v.reduce((a, b) => a + b, 0), 10);
      else if (k === "contract") add = Math.max(...v);
      else if (k === "holder") {
        const net = v.reduce((a, b) => a + b, 0);
        add = net > 0 ? 5 : net < 0 ? -5 : 0;
      } else add = Math.min(...v);
      if (add > 0) kinds?.add(k);
      score += add;
    }
    return score;
  }
  function blocked(code: string, dec: string): boolean {
    let hit: FilingEvent | null = null;
    for (const e of evBy.get(code) ?? []) {
      if (e.date >= dec) break;
      if (e.kind === "block" && dayDiff(dec, e.date) <= (e.days ?? 180)) hit = e;
      else if (e.kind === "release" && hit && hit.key === e.key && e.date >= hit.date) hit = null;
    }
    return !!hit;
  }

  // Why a name left the market: a tender offer or merger filing in the two years before its last price, with no audit,
  // insolvency or administrative-issue filing in the last year, is a normal exit; everything else counts as a failure.
  function badDelisting(code: string): boolean {
    const end = dates[lastIdx[code]];
    let normal = false;
    for (const e of evBy.get(code) ?? []) {
      const ago = dayDiff(end, e.date);
      if (ago < -120) continue; // filings long after the last price
      if (ago <= 365 && ["audit", "insolvency", "admin"].includes(e.key) && e.kind === "block") return true;
      if (ago <= 730 && (e.key === "deal" || e.key === "restructure")) normal = true;
    }
    return !normal;
  }

  const qCache = new Map<string, ReturnType<typeof scoreQuality>>();
  const usesQuality = recipe.signals.some((s) => s.name === "quality");
  const usesDisclosure = recipe.signals.some((s) => s.name === "disclosure");
  if ((usesQuality || usesDisclosure) && !input.financials.length && usesQuality) warnings.push("재무 자료가 없어 quality 점수를 계산하지 못했습니다.");

  const kd = Object.keys(input.kospi).sort();

  // ---- selection on decision index d (close of dates[d])
  function select(d: number): { picks: { code: string; w: number }[]; exposure: number } {
    const dec = dates[d];
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    let cands = u.codes.filter((c) => !input.excluded[c] && px[c]?.[d] != null);
    if (hasEvents) cands = cands.filter((c) => !blocked(c, dec));
    // price pinned (deal pending): 20-day volatility under 5% a year
    cands = cands.filter((c) => {
      const r: number[] = [];
      for (let k = d - 19; k <= d; k++) {
        const a = px[c][k - 1], b = px[c][k];
        if (a && b) r.push(b / a - 1);
      }
      if (r.length < 15) return true;
      const m = r.reduce((x, y) => x + y, 0) / r.length;
      const sd = Math.sqrt(r.reduce((x, y) => x + (y - m) ** 2, 0) / (r.length - 1));
      return sd * Math.sqrt(250) >= 0.05;
    });
    const cap = (c: string) => u.caps?.[c] ?? 0;
    const sector = (c: string) => stocks[c]?.sector ?? "?";
    if (recipe.perSectorTop) {
      const by: Record<string, string[]> = {};
      for (const c of cands) (by[sector(c)] ??= []).push(c);
      cands = Object.entries(by).flatMap(([s, l]) => (s === "?" ? l : l.sort((a, b) => cap(b) - cap(a)).slice(0, recipe.perSectorTop)));
    }
    let quality: ReturnType<typeof scoreQuality> | undefined;
    if (usesQuality && input.financials.length) {
      const f = [...input.financials].filter((x) => x.from <= dec).pop() ?? input.financials[0];
      const key = `${u.from}|${f.fy}`;
      quality = qCache.get(key);
      if (!quality) qCache.set(key, (quality = scoreQuality(u.codes, f.data, input.excluded)));
      cands = cands.filter((c) => quality!.scores[c]);
    }
    // closes of the last n days ending at the decision, null when over a fifth of them are missing
    const window = (c: string, n: number): number[] | null => {
      if (d - n + 1 < 0) return null;
      const v = px[c].slice(d - n + 1, d + 1).filter((x): x is number => x !== null && x > 0);
      return v.length >= n * 0.8 ? v : null;
    };
    if (recipe.aboveMaDays) {
      cands = cands.filter((c) => {
        const v = window(c, recipe.aboveMaDays as number);
        return !!v && (px[c][d] as number) > v.reduce((x, y) => x + y, 0) / v.length;
      });
    }
    const raw = (s: Signal, c: string): number | null => {
      const L = s.lookback ?? DEFAULT_LOOKBACK[s.name];
      const a = px[c];
      switch (s.name) {
        case "momentum": {
          const k = s.skip ?? 0;
          const p1 = a[d - k], p0 = a[d - k - L];
          return p1 && p0 ? p1 / p0 - 1 : null;
        }
        case "reversal": {
          const p1 = a[d], p0 = a[d - L];
          return p1 && p0 ? p1 / p0 - 1 : null;
        }
        case "low_vol": {
          const r: number[] = [];
          for (let k = d - L + 1; k <= d; k++) {
            const x = a[k - 1], y = a[k];
            if (x && y) r.push(y / x - 1);
          }
          if (r.length < Math.max(10, L * 0.8)) return null;
          const m = r.reduce((x, y) => x + y, 0) / r.length;
          return Math.sqrt(r.reduce((x, y) => x + (y - m) ** 2, 0) / (r.length - 1));
        }
        case "size":
          return cap(c) > 0 ? Math.log(cap(c)) : null;
        case "quality":
          return quality?.scores[c]?.q ?? null;
        case "disclosure":
          return hasEvents ? eventScore(c, dec) : null;
        case "high_prox": {
          // close / highest close of the window (1 = at the high)
          const v = window(c, L);
          return v ? (a[d] as number) / v.reduce((x, y) => Math.max(x, y), 0) : null;
        }
        case "ma_gap": {
          const v = window(c, L);
          return v ? (a[d] as number) / (v.reduce((x, y) => x + y, 0) / v.length) - 1 : null;
        }
        case "rsi": {
          // simple-average RSI over the window's daily changes, 0..100
          const v = window(c, L + 1);
          if (!v) return null;
          let up = 0, down = 0;
          for (let k = 1; k < v.length; k++) {
            const ch = v[k] - v[k - 1];
            if (ch > 0) up += ch;
            else down -= ch;
          }
          return up + down > 0 ? (100 * up) / (up + down) : 50;
        }
      }
    };
    let ranked: { code: string; score: number }[];
    if (!recipe.signals.length) ranked = cands.map((c) => ({ code: c, score: 0 }));
    else {
      const vals = recipe.signals.map((s) => new Map(cands.map((c) => [c, raw(s, c)] as const)));
      const ok = cands.filter((c) => vals.every((m) => m.get(c) !== null && Number.isFinite(m.get(c)!)));
      const comp: Record<string, number> = Object.fromEntries(ok.map((c) => [c, 0]));
      let wsum = 0;
      recipe.signals.forEach((s, i) => {
        const w = s.weight ?? 1;
        wsum += w;
        const dir = (s.direction ?? DEFAULT_DIR[s.name]) === "high" ? 1 : -1;
        const v = ok.map((c) => dir * (vals[i].get(c) as number));
        const n = Math.max(1, ok.length - 1);
        ok.forEach((c, k) => {
          const below = v.filter((x) => x < v[k]).length;
          const ties = v.filter((x) => x === v[k]).length - 1;
          comp[c] += (w * (below + ties / 2)) / n;
        });
      });
      ranked = ok.map((c) => ({ code: c, score: comp[c] / (wsum || 1) })).sort((a, b) => b.score - a.score || cap(b.code) - cap(a.code));
    }
    const picks: string[] = [];
    const perSec: Record<string, number> = {};
    const limit = recipe.signals.length ? recipe.topN : ranked.length;
    for (const r of ranked) {
      if (picks.length >= limit) break;
      const s = sector(r.code);
      if (recipe.sectorMax && s !== "?" && (perSec[s] ?? 0) >= recipe.sectorMax) continue;
      perSec[s] = (perSec[s] ?? 0) + 1;
      picks.push(r.code);
    }
    if (countInto) {
      const kinds: Record<string, number> = {};
      const pos = new Set<string>();
      for (const x of ranked) {
        const k = new Set<string>();
        if (eventScore(x.code, dec, k) <= 0) continue;
        pos.add(x.code);
        for (const y of k) kinds[y] = (kinds[y] ?? 0) + 1;
      }
      countInto.push({ date: dec, candidates: ranked.length, positive: pos.size, picks: picks.length, positivePicks: picks.filter((c) => pos.has(c)).length, kinds });
    }
    let w: number[];
    if (recipe.weighting === "invvol" && picks.length) {
      const iv = picks.map((c) => {
        const r: number[] = [];
        for (let k = d - 19; k <= d; k++) {
          const x = px[c][k - 1], y = px[c][k];
          if (x && y) r.push(y / x - 1);
        }
        if (r.length < 10) return NaN;
        const m = r.reduce((a, b) => a + b, 0) / r.length;
        const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
        return sd > 0 ? 1 / sd : NaN;
      });
      const fallback = iv.filter(Number.isFinite);
      const med = fallback.length ? fallback.sort((a, b) => a - b)[Math.floor(fallback.length / 2)] : 1;
      const fixed = iv.map((x) => (Number.isFinite(x) ? x : med));
      const sum = fixed.reduce((a, b) => a + b, 0);
      w = fixed.map((x) => x / sum);
    } else w = picks.map(() => 1 / Math.max(1, picks.length));
    let exposure = 1;
    if (recipe.marketFilter) {
      const kk = kd.filter((x) => x <= dec).slice(-recipe.marketFilter.maDays);
      if (kk.length >= recipe.marketFilter.maDays) {
        const ma = kk.reduce((s, x) => s + input.kospi[x], 0) / kk.length;
        if (input.kospi[kk[kk.length - 1]] < ma) exposure = recipe.marketFilter.exposureBelow;
      }
    }
    return { picks: picks.map((c, i) => ({ code: c, w: w[i] })), exposure };
  }

  // ---- rebalance dates (trade days) and sleeves
  const reb: number[] = [];
  for (let j = startIdx + 1; j <= endIdx; j++) {
    if (j === startIdx + 1 || periodKey(dates[j], recipe.rebalance) !== periodKey(dates[j - 1], recipe.rebalance)) reb.push(j);
  }
  const T = Math.max(1, Math.min(recipe.tranches, 8));
  type Sleeve = { cash: number; sh: Record<string, number>; cost: Record<string, number> };
  const sleeves: Sleeve[] = Array.from({ length: T }, () => ({ cash: capital / T, sh: {}, cost: {} }));
  const rebFor = new Map<number, number[]>(); // trade index -> sleeves rebalancing
  reb.forEach((j, k) => {
    const list = k === 0 ? sleeves.map((_, s) => s) : [k % T];
    rebFor.set(j, list);
  });

  let trades = 0, traded = 0, stops = 0;
  const delisted: string[] = [];
  const rebalances: RebalanceLog[] = [];
  const pendingStop: { s: number; c: string }[] = [];
  const nav: number[] = [capital];
  const value = (sl: Sleeve, j: number, open: boolean) =>
    sl.cash + Object.entries(sl.sh).reduce((acc, [c, q]) => acc + q * ((open ? openAt(c, j) : null) ?? closeAt(c, j) ?? 0), 0);
  const sell = (sl: Sleeve, c: string, q: number, p: number) => {
    sl.cash += q * p * (1 - recipe.costSell);
    traded += q * p;
    trades++;
    sl.sh[c] -= q;
    if (sl.sh[c] <= 1e-9) {
      delete sl.sh[c];
      delete sl.cost[c];
    }
  };
  const buy = (sl: Sleeve, c: string, amount: number, p: number) => {
    if (amount <= 0 || !(p > 0)) return;
    const q = amount / (p * (1 + recipe.costBuy));
    const prevQ = sl.sh[c] ?? 0;
    sl.cost[c] = prevQ > 0 ? (sl.cost[c] * prevQ + p * q) / (prevQ + q) : p;
    sl.sh[c] = prevQ + q;
    sl.cash -= amount;
    traded += q * p;
    trades++;
  };

  for (let j = startIdx + 1; j <= endIdx; j++) {
    // 1) stops decided at yesterday's close, sold at today's open
    for (const { s, c } of pendingStop.splice(0)) {
      const sl = sleeves[s];
      const q = sl.sh[c];
      if (!q) continue;
      const p = openAt(c, j) ?? closeAt(c, j);
      if (p) {
        sell(sl, c, q, p);
        stops++;
      }
    }
    // 2) delisted names (no price ever again): settle at the last close
    for (const sl of sleeves)
      for (const c of Object.keys(sl.sh))
        if (lastIdx[c] < j) {
          const last = px[c][lastIdx[c]] as number;
          const bad = badDelisting(c);
          sell(sl, c, sl.sh[c], recipe.badDelistZero && bad ? 0 : last);
          delisted.push(`${name(c)} ${dates[lastIdx[c]]} ${hasEvents ? (bad ? "부실·이유 불명" : "공개매수·합병") : "공시 자료 없음"}`);
        }
    // 3) rebalance at today's open, decided on yesterday's close
    const due = rebFor.get(j);
    if (due) {
      const { picks, exposure } = select(j - 1);
      for (const s of due) {
        const sl = sleeves[s];
        const before = new Set(Object.keys(sl.sh));
        const V = value(sl, j, true);
        const target: Record<string, number> = Object.fromEntries(picks.map((p) => [p.code, p.w * exposure * V]));
        // sells first
        for (const c of Object.keys(sl.sh)) {
          const p = openAt(c, j) ?? closeAt(c, j);
          if (!p) continue;
          const cur = sl.sh[c] * p;
          const tgt = target[c] ?? 0;
          if (cur > tgt + 1) sell(sl, c, (cur - tgt) / p, p);
        }
        // then buys, scaled to the cash on hand
        const wants = picks
          .map((pk) => {
            const p = openAt(pk.code, j) ?? closeAt(pk.code, j);
            const cur = (sl.sh[pk.code] ?? 0) * (p ?? 0);
            return { c: pk.code, p, amt: p ? target[pk.code] - cur : 0 };
          })
          .filter((x) => x.p && x.amt > 1);
        const need = wants.reduce((a, b) => a + b.amt, 0);
        const scale = need > sl.cash ? sl.cash / need : 1;
        for (const x of wants) buy(sl, x.c, x.amt * scale, x.p as number);
        const after = new Set(Object.keys(sl.sh));
        rebalances.push({
          date: dates[j],
          sleeve: s,
          exposure,
          picks: picks.map((p) => ({ code: p.code, name: name(p.code), w: Math.round(p.w * exposure * 1000) / 1000 })),
          added: [...after].filter((c) => !before.has(c)).map(name),
          removed: [...before].filter((c) => !after.has(c)).map(name),
        });
      }
      if (!picks.length) warnings.push(`${dates[j]}: 조건에 맞는 종목이 없어 현금으로 보유 (자료 부족 가능성)`);
    }
    // 4) value at the close
    nav.push(sleeves.reduce((a, sl) => a + value(sl, j, false), 0));
    // 5) stops for tomorrow's open
    if (recipe.stopPct !== null)
      sleeves.forEach((sl, s) => {
        for (const c of Object.keys(sl.sh)) {
          const p = px[c][j];
          if (p !== null && p <= sl.cost[c] * (1 - (recipe.stopPct as number))) pendingStop.push({ s, c });
        }
      });
  }
  return { dates: dates.slice(startIdx, endIdx + 1), nav, trades, traded, stops, delisted, rebalances, warnings: [...new Set(warnings)].slice(0, 12) };
}

// Calendar-year rows (the first row starts at the base date), plus the whole period.
export function yearlyStats(dates: string[], nav: number[]) {
  const rows: { year: string; ret: number; vol: number; sharpe: number; mdd: number; from: number; to: number }[] = [];
  let i0 = 0;
  for (let k = 1; k <= dates.length; k++) {
    if (k === dates.length || dates[k].slice(0, 4) !== dates[k - 1].slice(0, 4)) {
      const to = k - 1;
      if (to > i0) rows.push({ year: dates[to].slice(0, 4), ...stats(nav.slice(i0, to + 1)), from: i0, to });
      i0 = k - 1;
    }
  }
  return rows;
}

export function monthEnds(dates: string[]): number[] {
  const out: number[] = [];
  for (let k = 0; k < dates.length; k++) if (k === dates.length - 1 || dates[k + 1].slice(0, 6) !== dates[k].slice(0, 6)) out.push(k);
  return out;
}
