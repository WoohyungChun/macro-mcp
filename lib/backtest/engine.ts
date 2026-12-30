// Pure backtest engine for the long-only quality fund. No I/O here: data.ts
// gathers prices, financials, filings and macro series, and this file only
// applies the fund's rules to them.

import { cappedWeights, type SectorCap } from "./caps";

export interface StockInfo {
  code: string;
  name: string;
  market: "KOSPI" | "KOSDAQ";
  sector: string; // KSIC 3-digit from DART
  sector4?: string; // KSIC 4-digit from DART, "D4:<code>" (3-digit code when DART gives only 3)
  krics?: string; // KRX industry group, "K:<code>" (only when the input was built with krics)
  themes?: { from: string; key: string | null }[]; // business theme "T:<id>" from each annual report, usable after its filing date `from` (sorted); null = no theme matched
}

export interface Financials {
  rev: number; // won
  revPrev: number;
  op: number;
  opPrev: number;
  ni: number;
  equity: number;
  liab: number;
  gRev?: number; // revenue growth %, when given directly (quarterly data: YTD vs same period last year)
  gOp?: number; // operating-profit growth %, same basis
  qOp?: number[]; // operating profit of the last 4 quarters, newest first (from the reports in force)
  qOpLY?: number; // operating profit of the same quarter a year earlier as qOp[0]
  gRevQ?: number; // median of the last 4 quarters' revenue growth vs the same quarter a year earlier, %
  gOpQ?: number; // same for operating profit
}

export interface FilingEvent {
  date: string; // YYYYMMDD (filing date; acted on from the next trading day)
  code: string;
  kind: "score" | "block" | "release";
  key: string; // e.g. capital, control, buyback, holder, contract / deal, halt, delist, audit ...
  label: string;
  pts?: number; // score events
  days?: number; // block events: how long the block lasts unless released
  extra?: boolean; // 5% holdings / supply contracts (switchable in a variant)
  title: string;
}

export interface PrelimLineInput {
  cur: number;
  yoy: number | null;
  yoyPct: number | null;
}
export interface PrelimInput {
  code: string;
  date: string;
  quarter: number; // year*4 + q-1
  rev?: PrelimLineInput;
  op?: PrelimLineInput;
  ni?: PrelimLineInput;
}

export interface MacroWeek {
  weekEnd: string; // YYYY-MM-DD
  dgs10: number; // NaN = the source has no value for that week
  hy: number;
  t10y2y: number;
}

// The three US signals known from `past` (weeks in date order, all published by the decision date). Each is judged on its
// own series, so a missing one (FRED serves the HY spread for about 3 years only) does not switch the others off.
// A series is read at its latest week with a value, at most two weeks behind the newest week.
export function usSignals(past: MacroWeek[]): string[] {
  const n = past.length;
  if (n < 5) return [];
  const at = (k: "dgs10" | "hy" | "t10y2y") => {
    for (let i = n - 1; i >= n - 3; i--) if (Number.isFinite(past[i][k])) return { cur: past[i][k], prev: i >= 4 ? past[i - 4][k] : NaN };
    return { cur: NaN, prev: NaN };
  };
  const y = at("dgs10");
  const h = at("hy");
  const c = at("t10y2y");
  const sig: string[] = []; // comparisons with NaN are false: no value, no signal
  if (y.cur - y.prev >= 0.2) sig.push("美10Y 급등");
  if (h.cur >= 4.0 || h.cur - h.prev >= 0.3) sig.push("HY 스프레드");
  if (c.cur < 0) sig.push("장단기 역전");
  return sig;
}

export interface EngineInput {
  dates: string[]; // trading days, ascending, including the lookback window
  px: Record<string, (number | null)[]>; // adjusted closes aligned with dates
  po?: Record<string, (number | null)[]>; // adjusted opening prices, same alignment (when the source gives them)
  stocks: Record<string, StockInfo>;
  universes: { from: string; codes: string[]; caps?: Record<string, number>; date?: string }[]; // decision date >= from uses this list; caps = market cap on the universe date
  financials: { fy: string; from: string; data: Record<string, Financials> }[];
  excluded: Record<string, string>; // code -> reason (holding company etc.), applied before scoring
  events: FilingEvent[];
  macro: MacroWeek[];
  hikes: string[]; // YYYYMMDD dates the Korean base rate went up
  kospi: Record<string, number>; // YYYYMMDD -> index close
  prelims?: PrelimInput[]; // preliminary earnings filings (영업(잠정)실적), when collected
  start: string; // base date: NAV is 1e8 at this close, first rebalance on the next trading day
  end: string;
}

export interface EngineOptions {
  noStop?: boolean;
  noCorr?: boolean;
  noExtra?: boolean; // ignore 5% holding and supply-contract events
  stopPct?: number | null; // per-name stop below the average cost (default 0.15); null = no per-name stop
  navRule?: boolean; // NAV -10% from the peak halves every holding (default true)
  rebalance?: "week" | "month" | "quarter"; // how often the portfolio is rebuilt (default week)
  sectorCap?: SectorCap; // replaces the live 30%-of-fund sector cap (comparison runs only)
  trackSec?: boolean; // record the largest sector held on every day
  weighting?: "invvol" | "equal" | "score"; // inverse 20-day volatility (default), equal, or by total score
  diversify?: "corr" | "sector2" | "both";
  prelimFin?: boolean; // apply preliminary earnings to trailing-12-month income before the periodic report
  prelimScore?: boolean; // score operating-profit momentum from preliminary earnings // correlation ≥0.85 filter (default), at most 2 names per sector, or both
  sector?: { mom?: boolean; trend?: boolean; caps?: boolean; source?: "dart" | "dart4" | "cluster" | "krics" | "theme"; capSource?: "dart" | "dart4" | "krics" | "theme"; momDays?: number; momFrac?: number; momPts?: number }; // source: DART industry code (default) or groups of stocks that move together (120-day residual-return correlation, rebuilt at every rebalance); also used for the 30% sector cap // sector signals: 3-month relative strength score, 60-day sector trend penalty, index-aware name/sector caps
  value?: { metric: "per" | "pbr"; scope: "all" | "sector"; frac: number; pts: number; penaltyOnly?: boolean }; // valuation score: cheapest share +pts, most expensive share -pts (market cap now ÷ trailing net income or equity)
  exec?: "close" | "open" | "openAll" | "split"; // split: rebalance sells at the prior close, buys at the rebalance day's open; // close (default): rebalance at the prior close; open: rebalance at the rebalance day's open; openAll: also stops, disclosure exits and the NAV rule sell at the next day's open
  capital?: number;
  cooldown?: boolean; // a name sold by the stop or a blocking disclosure is not bought again at the next rebalance
  navHalfNext?: boolean; // after the NAV -10% rule fires, the next rebalance uses half the equity target
  decideAt?: string; // live mode: score and pick on the last trading day for a decision dated decideAt (no simulation)
  skip?: string[]; // live mode: codes left out (cooldown)
  halfExposure?: boolean; // live mode: NAV rule fired since the last rebalance
  sectorShuffle?: number; // test only: seed of a fixed random relabeling of the sectors. Each sector gets the momentum score of another sector, so the size, number and month-to-month persistence of the points stay but the link to the sector's own momentum is cut
  trendFlat?: number; // test only: every name gets this trend score, so the 60-day drawdown no longer affects ranking or the 45-point cut
  earnQ?: { concShare?: number; concPts?: number; decelPts?: number; medGrowth?: boolean }; // earnings quality: one quarter over concShare of the last 4 quarters' operating profit → -concPts; latest quarter below both the previous quarter and the same quarter a year earlier → -decelPts; growth = median of the last 4 quarters' year-on-year growth
}

export interface Trade {
  date: string;
  code: string;
  name: string;
  side: "매수" | "매도";
  shares: number;
  price: number;
  amount: number;
  reason: string;
  pnl: number | null;
}

export interface Pick {
  code: string;
  name: string;
  q: number;
  trend: number;
  dd: number;
  event: number;
  eq?: number; // earnings-quality points
  sec?: number;
  val?: number;
  total: number;
  w?: number;
}

export interface Decision {
  date: string;
  basedOn: string;
  exposure: number;
  signals: string[];
  picks: Pick[];
  nearMiss: { name: string; total: number }[];
  corrSkipped: [string, string][];
  blocked: [string, string][]; // [name, reason] left out before ranking (deal pending, price pinned)
  actions: string[];
  eligible: number;
  sectors?: { top: string[]; bottom: string[]; down: string[]; groups?: string[] };
}

export interface NavPoint {
  date: string;
  nav: number;
  cash: number;
  topSec?: number; // value held in the largest sector (cap definition), only with trackSec
  n: number;
  kospi: number;
}

export interface EngineResult {
  nav: NavPoint[];
  trades: Trade[];
  decisions: Decision[];
  finalPositions: { code: string; name: string; shares: number; avg: number; price: number }[];
  quality: { label: string; eligible: number; excluded: number; top: { name: string; q: number }[] }[];
  openFills?: { used: number; missing: number };
  live?: { decision: Decision; weights: Record<string, number>; cand: Pick[]; basedOn: string; sectorOf: Record<string, string>; vol20: Record<string, number> };
}

export const BUY = 0.001;
export const SELL = 0.002;
export const MIN_VOL = 0.05; // annualized 20-day volatility below this = price pinned

function toDate(s: string): Date {
  return new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
}
function isoWeek(s: string): string {
  const d = toDate(s);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((d.getTime() - firstThu.getTime()) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-${wk}`;
}
export const dayDiff = (a: string, b: string) => Math.round((toDate(a).getTime() - toDate(b).getTime()) / 86400000);
const r1 = (x: number) => Math.round(x * 10) / 10;

export function stdev(x: number[]): number {
  const m = x.reduce((a, b) => a + b, 0) / x.length;
  return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1));
}

function corr(a: (number | null)[], b: (number | null)[]): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let k = 0; k < Math.min(a.length, b.length); k++) {
    const x = a[k];
    const y = b[k];
    if (x !== null && y !== null) {
      xs.push(x);
      ys.push(y);
    }
  }
  if (xs.length < 10) return 0;
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let k = 0; k < xs.length; k++) {
    sxy += (xs[k] - mx) * (ys[k] - my);
    sxx += (xs[k] - mx) ** 2;
    syy += (ys[k] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

interface Quality {
  q: number;
}

// Percentile-rank quality score (max 60), computed among the names in one
// universe that pass the exclusion rules, with one fiscal year's numbers.
export function scoreQuality(
  codes: string[],
  fin: Record<string, Financials>,
  excluded: Record<string, string>,
  medGrowth = false
): { scores: Record<string, Quality>; excluded: Record<string, string> } {
  type M = { code: string; roe: number; opm: number; debt: number; g: number; og: number };
  const ok: M[] = [];
  const ex: Record<string, string> = {};
  for (const c of codes) {
    if (excluded[c]) {
      ex[c] = excluded[c];
      continue;
    }
    const f = fin[c];
    if (!f || !Number.isFinite(f.rev) || !Number.isFinite(f.equity) || f.equity <= 0) {
      ex[c] = "재무 없음";
      continue;
    }
    const why: string[] = [];
    if (!(f.op > 0) || !(f.ni > 0)) why.push("적자");
    const debt = (f.liab / f.equity) * 100;
    if (debt > 200) why.push("부채비율>200%");
    if (f.rev < 1e11) why.push("매출<1,000억");
    if (why.length) {
      ex[c] = why.join(", ");
      continue;
    }
    const g = medGrowth && Number.isFinite(f.gRevQ) ? f.gRevQ! : f.gRev ?? (f.revPrev > 0 ? (f.rev / f.revPrev - 1) * 100 : 0);
    let og = medGrowth && Number.isFinite(f.gOpQ) ? f.gOpQ! : f.gOp ?? (f.opPrev > 0 ? (f.op / f.opPrev - 1) * 100 : f.op > 0 ? 100 : -100);
    og = Math.max(-100, Math.min(200, og));
    ok.push({ code: c, roe: (f.ni / f.equity) * 100, opm: (f.op / f.rev) * 100, debt, g, og });
  }
  const pct = (vals: number[], v: number) => vals.filter((x) => x < v).length / Math.max(1, vals.length - 1);
  const keys: [keyof M, number, number][] = [
    ["roe", 1, 0.3],
    ["opm", 1, 0.25],
    ["debt", -1, 0.15],
    ["g", 1, 0.15],
    ["og", 1, 0.15],
  ];
  const scores: Record<string, Quality> = {};
  const p: Record<string, number> = {};
  for (const m of ok) p[m.code] = 0;
  for (const [k, sign, w] of keys) {
    const vals = ok.map((m) => (m[k] as number) * sign);
    for (const m of ok) p[m.code] += w * pct(vals, (m[k] as number) * sign);
  }
  for (const m of ok) scores[m.code] = { q: r1(60 * p[m.code]) };
  return { scores, excluded: ex };
}

export function runBacktest(input: EngineInput, opts: EngineOptions = {}): EngineResult {
  const { dates, px, stocks } = input;
  const capital = opts.capital ?? 1e8;
  const kd = Object.keys(input.kospi).sort();
  const startIdx = dates.indexOf(input.start);
  if (startIdx < 0) throw new Error(`시작일 ${input.start}이 거래일 목록에 없습니다.`);
  const endIdx = dates.lastIndexOf(dates.filter((d) => d <= input.end).slice(-1)[0]);
  const name = (c: string) => stocks[c]?.name ?? c;

  // Quality cache per (universe, fiscal year)
  const qCache = new Map<string, ReturnType<typeof scoreQuality>>();
  const qualityReport: EngineResult["quality"] = [];
  const fyQuarter = (fy: string): number => {
    const m = /(\d{4})\s*(1분기|반기|3분기|연간)/.exec(fy);
    if (!m) return -1;
    return +m[1] * 4 + ({ "1분기": 0, 반기: 1, "3분기": 2, 연간: 3 } as Record<string, number>)[m[2]];
  };
  const prelimBy = new Map<string, PrelimInput[]>();
  for (const p of input.prelims ?? []) (prelimBy.get(p.code) ?? prelimBy.set(p.code, []).get(p.code)!).push(p);
  // Financial data as of a decision date: the periodic report in force, plus the next quarter's preliminary
  // earnings filed before that date (TTM + this quarter - same quarter last year).
  function finAt(f: EngineInput["financials"][number], dec: string): { data: Record<string, Financials>; n: number } {
    if (!opts.prelimFin || !input.prelims?.length) return { data: f.data, n: 0 };
    const fq = fyQuarter(f.fy);
    let n = 0;
    const data: Record<string, Financials> = { ...f.data };
    for (const [c, list] of prelimBy) {
      const base = f.data[c];
      if (!base) continue;
      const p = list.filter((x) => x.quarter === fq + 1 && x.date < dec).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
      if (!p) continue;
      const adj = { ...base };
      if (p.rev && p.rev.yoy !== null) adj.rev = base.rev + p.rev.cur - p.rev.yoy;
      if (p.op && p.op.yoy !== null) adj.op = base.op + p.op.cur - p.op.yoy;
      if (p.ni && p.ni.yoy !== null) adj.ni = base.ni + p.ni.cur - p.ni.yoy;
      if (p.rev?.yoyPct !== null && p.rev?.yoyPct !== undefined) adj.gRev = p.rev.yoyPct;
      if (p.op?.yoyPct !== null && p.op?.yoyPct !== undefined) adj.gOp = p.op.yoyPct;
      data[c] = adj;
      n++;
    }
    return { data, n };
  }

  function qualityFor(dec: string) {
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    const f = [...input.financials].filter((x) => x.from <= dec).pop() ?? input.financials[0];
    const fin = finAt(f, dec);
    const key = fin.n ? `${u.from}|${f.fy}|${dec}` : `${u.from}|${f.fy}`;
    let hit = qCache.get(key);
    if (!hit) {
      hit = scoreQuality(u.codes, fin.data, input.excluded, !!opts.earnQ?.medGrowth);
      qCache.set(key, hit);
      const top = Object.entries(hit.scores)
        .sort((a, b) => b[1].q - a[1].q)
        .slice(0, 15)
        .map(([c, s]) => ({ name: name(c), q: s.q }));
      if (!fin.n || !qualityReport.some((x) => x.label.startsWith(`유니버스 ${u.from} · 재무 ${f.fy}`))) qualityReport.push({
        label: `유니버스 ${u.from} · 재무 ${f.fy}${fin.n ? ` (+잠정실적 ${fin.n}곳)` : ""}`,
        eligible: Object.keys(hit.scores).length,
        excluded: Object.keys(hit.excluded).length,
        top,
      });
    }
    return { ...hit, fin: fin.data };
  }

  // earnings-quality points (0 or negative)
  function earnPts(f: Financials | undefined): number {
    const o = opts.earnQ;
    if (!o || !f?.qOp || f.qOp.length < 4 || !f.qOp.every(Number.isFinite)) return 0;
    let pts = 0;
    if (o.concShare && o.concPts) {
      const sum = f.qOp.reduce((a, b) => a + b, 0);
      if (sum > 0 && Math.max(...f.qOp) / sum > o.concShare) pts -= o.concPts;
    }
    if (o.decelPts && Number.isFinite(f.qOpLY) && f.qOp[0] < f.qOp[1] && f.qOp[0] < f.qOpLY!) pts -= o.decelPts;
    return pts;
  }

  const closesUpTo = (c: string, i: number, n: number): number[] => {
    const arr = px[c];
    if (!arr) return [];
    const out: number[] = [];
    for (let k = Math.max(0, i - n + 1); k <= i; k++) {
      const v = arr[k];
      if (v !== null && v !== undefined) out.push(v);
    }
    return out;
  };
  // Returns aligned to dates (null where either day is missing) for correlation.
  const alignedRets = (c: string, i: number, n: number): (number | null)[] => {
    const arr = px[c] ?? [];
    const out: (number | null)[] = [];
    for (let k = i - n + 1; k <= i; k++) {
      const a = arr[k - 1];
      const b = arr[k];
      out.push(a !== null && a !== undefined && b !== null && b !== undefined && a > 0 ? b / a - 1 : null);
    }
    return out;
  };
  const plainRets = (c: string, i: number, n: number): number[] => {
    const p = closesUpTo(c, i, n + 1);
    const out: number[] = [];
    for (let k = 0; k + 1 < p.length; k++) out.push(p[k + 1] / p[k] - 1);
    return out;
  };

  const evBy = new Map<string, FilingEvent[]>();
  for (const e of input.events) {
    if (opts.noExtra && e.extra) continue;
    const l = evBy.get(e.code);
    if (l) l.push(e);
    else evBy.set(e.code, [e]);
  }
  if (opts.prelimScore) {
    for (const p of input.prelims ?? []) {
      const o = p.op;
      if (!o) continue;
      let pts = 0;
      let label = "";
      if (o.yoy !== null && o.yoy > 0 && o.cur < 0) [pts, label] = [-10, "잠정실적 적자전환"];
      else if (o.yoy !== null && o.yoy < 0 && o.cur > 0) [pts, label] = [5, "잠정실적 흑자전환"];
      else if (o.yoyPct !== null && o.yoyPct >= 30 && o.cur > 0) [pts, label] = [5, "잠정실적 영업이익 +30%↑"];
      else if (o.yoyPct !== null && o.yoyPct <= -30) [pts, label] = [-5, "잠정실적 영업이익 -30%↓"];
      if (!pts) continue;
      const e: FilingEvent = { date: p.date, code: p.code, kind: "score", key: "prelim", label, pts, title: label };
      (evBy.get(p.code) ?? evBy.set(p.code, []).get(p.code)!).push(e);
    }
  }
  for (const l of evBy.values()) l.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  // Score events of the last 90 days. Most keys count once (their worst value); buybacks add up to +10,
  // supply contracts count their best value, 5% holding reports their net direction.
  function eventScore(code: string, dec: string): { score: number; why: string[] } {
    const by: Record<string, number[]> = {};
    const why: string[] = [];
    for (const e of evBy.get(code) ?? []) {
      if (e.kind !== "score" || e.pts === undefined) continue;
      const diff = dayDiff(dec, e.date);
      if (!(diff > 0 && diff <= 90)) continue;
      (by[e.key] ??= []).push(e.pts);
      why.push(`${e.label} ${e.date}`);
    }
    let score = 0;
    for (const [k, v] of Object.entries(by)) {
      if (k === "buyback") score += Math.min(v.reduce((a, b) => a + b, 0), 10);
      else if (k === "contract") score += Math.max(...v);
      else if (k === "holder") {
        const net = v.reduce((a, b) => a + b, 0);
        score += net > 0 ? 5 : net < 0 ? -5 : 0;
      } else score += Math.min(...v);
    }
    return { score, why };
  }

  // An active block (deal, halt, delisting review, audit, fraud, insolvency ...) as of a decision date.
  function blockedBy(code: string, dec: string): FilingEvent | null {
    const l = evBy.get(code);
    if (!l) return null;
    let hit: FilingEvent | null = null;
    for (const e of l) {
      if (e.date >= dec) break;
      if (e.kind === "block" && dayDiff(dec, e.date) <= (e.days ?? 180)) hit = e;
      else if (e.kind === "release" && hit && hit.key === e.key && e.date >= hit.date) hit = null;
    }
    return hit;
  }

  function macro(dec: string, j: number) {
    const decIso = `${dec.slice(0, 4)}-${dec.slice(4, 6)}-${dec.slice(6, 8)}`;
    const lagIso = (() => { const t = toDate(dec); t.setUTCDate(t.getUTCDate() - 4); return t.toISOString().slice(0, 10); })();
    const past = input.macro.filter((m) => m.weekEnd <= lagIso); // a week ending Friday is published the next Monday (US), so it is known from Tuesday morning in Korea
    const sig = usSignals(past);
    if (input.hikes.some((h) => h < dec && dayDiff(dec, h) <= 92)) sig.push("기준금리 인상");
    const kk = kd.filter((d) => d <= dates[j]).slice(-60);
    if (kk.length) {
      const hi = Math.max(...kk.map((d) => input.kospi[d]));
      if (input.kospi[kk[kk.length - 1]] / hi - 1 <= -0.2) sig.push("KOSPI -20%");
    }
    const n = sig.length;
    return { exp: n <= 1 ? 0.9 : n === 2 ? 0.75 : 0.55, sig };
  }

  // ---- sectors: DART industry code, or clusters of stocks that move together
  const useCluster = opts.sector?.source === "cluster";
  const useKrics = opts.sector?.source === "krics";
  if (useKrics && !Object.values(stocks).some((s) => s.krics)) throw new Error("KRICS 업종 정의를 쓰려면 입력을 KRICS 분류와 함께 만들어야 합니다 (buildInput krics: true).");
  const clusterAt = (j: number, dec: string) => clusterSectors(input, j, dec);
  // business theme known on the decision date (latest annual report filed before it); no theme -> KSIC 3-digit
  const themeAt = (c: string, dec: string) => {
    const th = stocks[c]?.themes;
    let k: string | null = null;
    if (th) for (const t of th) if (t.from < dec) k = t.key;
    return k ?? stocks[c]?.sector ?? "?";
  };
  const keyBy = (src: string | undefined, c: string, j: number, dec: string) =>
    src === "cluster" ? clusterAt(j, dec).of[c] ?? `C:${name(c)}` : src === "krics" ? stocks[c]?.krics ?? "?" : src === "theme" ? themeAt(c, dec) : src === "dart4" ? stocks[c]?.sector4 ?? stocks[c]?.sector ?? "?" : stocks[c]?.sector ?? "?";
  // sector for the momentum score (and the 2-per-sector rule)
  const secOf = (c: string, j: number, dec: string) => keyBy(opts.sector?.source, c, j, dec);
  // sector for the 30% cap: same as secOf unless capSource is given
  const capSrc = opts.sector?.capSource ?? opts.sector?.source;
  if (capSrc === "krics" && !Object.values(stocks).some((s) => s.krics)) throw new Error("KRICS 상한을 쓰려면 입력을 KRICS 분류와 함께 만들어야 합니다 (buildInput krics: true).");
  const capOf = (c: string, j: number, dec: string) => keyBy(capSrc, c, j, dec);

  // ---- sector signals, built from the universe's own prices (cap-weighted by market cap on the universe date)
  const secCache = new Map<number, { score: Record<string, number>; nameCap: Record<string, number>; secCap: Record<string, number>; top: string[]; bottom: string[]; down: string[] }>();
  let relabel: Record<string, string> | null = null;
  function shuffledSectors(): Record<string, string> {
    if (relabel) return relabel;
    // Every sector that has 3+ stocks in some universe can score; permute those among themselves (mulberry32 + Fisher-Yates).
    const can = new Set<string>();
    for (const u of input.universes) {
      const n: Record<string, number> = {};
      for (const c of u.codes) if (u.caps?.[c]) n[stocks[c]?.sector ?? "?"] = (n[stocks[c]?.sector ?? "?"] ?? 0) + 1;
      for (const [k, v] of Object.entries(n)) if (k !== "?" && v >= 3) can.add(k);
    }
    const from = [...can].sort();
    const to = [...from];
    let a = Math.imul(opts.sectorShuffle ?? 0, 0x9e3779b1) >>> 0;
    const rnd = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = to.length - 1; i > 0; i--) {
      const k = Math.floor(rnd() * (i + 1));
      [to[i], to[k]] = [to[k], to[i]];
    }
    relabel = Object.fromEntries(from.map((x, i) => [x, to[i]]));
    return relabel;
  }
  function sectorInfo(j: number, dec: string) {
    let hit = secCache.get(j);
    if (hit) return hit;
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    const caps = u.caps ?? {};
    const L = opts.sector?.momDays ?? 63, S = 5, T = 60;
    const members: Record<string, string[]> = {};
    let capTot = 0;
    for (const c of u.codes) {
      const cp = caps[c];
      if (!cp) continue;
      capTot += cp;
      const sec = secOf(c, j, dec);
      if (sec === "?") continue;
      (members[sec] ??= []).push(c);
    }
    const ok = (c: string, i: number) => i >= 0 && px[c]?.[i] !== null && px[c]?.[i] !== undefined;
    const mom: Record<string, number> = {};
    const down: string[] = [];
    const secW: Record<string, number> = {};
    for (const [sec, cs] of Object.entries(members)) {
      secW[sec] = cs.reduce((a, c) => a + caps[c], 0) / (capTot || 1);
      const live = cs.filter((c) => ok(c, j) && ok(c, j - L) && ok(c, j - S) && ok(c, j - T));
      if (j - L < 0) continue;
      if (live.length < 3) continue;
      const cw = live.reduce((a, c) => a + caps[c], 0);
      mom[sec] = live.reduce((a, c) => a + caps[c] * (px[c]![j - S]! / px[c]![j - L]!), 0) / cw - 1;
      // sector index over the last 60 days (buy-and-hold, cap-weighted), compared with its own 60-day average
      let sum = 0, n = 0, last = 0;
      for (let t = j - T + 1; t <= j; t++) {
        let v = 0, ww = 0;
        for (const c of live) {
          const pt = px[c]?.[t];
          if (pt === null || pt === undefined) continue;
          v += caps[c] * (pt / px[c]![j - T]!);
          ww += caps[c];
        }
        if (!ww) continue;
        last = v / ww;
        sum += last;
        n++;
      }
      if (n && last < sum / n) down.push(sec);
    }
    const ranked = Object.keys(mom).sort((a, b) => mom[b] - mom[a]);
    const q = Math.max(1, Math.floor(ranked.length * (opts.sector?.momFrac ?? 0.25)));
    const mp = opts.sector?.momPts ?? 5;
    const top = ranked.slice(0, q), bottom = ranked.slice(-q);
    const score: Record<string, number> = {};
    for (const sec of Object.keys(members)) {
      let v = 0;
      const as = opts.sectorShuffle === undefined ? sec : shuffledSectors()[sec] ?? "";
      if (opts.sector?.mom) v += top.includes(as) ? mp : bottom.includes(as) ? -mp : 0;
      if (opts.sector?.trend && down.includes(sec)) v -= 10;
      score[sec] = v;
    }
    const nameCap: Record<string, number> = {};
    for (const c of u.codes) if (caps[c]) nameCap[c] = Math.max(0.2, 0.8 * (caps[c] / (capTot || 1)));
    const capW: Record<string, number> = {};
    for (const c of u.codes) {
      if (!caps[c]) continue;
      const k = capOf(c, j, dec);
      if (k !== "?") capW[k] = (capW[k] ?? 0) + caps[c] / (capTot || 1);
    }
    const secCap: Record<string, number> = {};
    for (const sec of Object.keys(capW)) secCap[sec] = Math.max(0.3, 0.8 * capW[sec]);
    hit = { score, nameCap, secCap, top, bottom, down };
    secCache.set(j, hit);
    return hit;
  }

  // ---- valuation score (market cap estimated from the universe-date cap × price change)
  const valCache = new Map<number, Record<string, number>>();
  function valueScores(j: number, dec: string, codes: string[]): Record<string, number> {
    let hit = valCache.get(j);
    if (hit) return hit;
    const vo = opts.value!;
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    const f = [...input.financials].filter((x) => x.from <= dec).pop() ?? input.financials[0];
    const fin = finAt(f, dec).data;
    let ui = -1;
    if (u.date) for (let i = 0; i < dates.length && dates[i] <= u.date; i++) ui = i;
    const val: Record<string, number> = {};
    for (const c of codes) {
      const cap0 = u.caps?.[c], p0 = ui >= 0 ? px[c]?.[ui] : null, p1 = px[c]?.[j], fc = fin[c];
      if (!cap0 || !p0 || !p1 || !fc) continue;
      const cap = (cap0 * p1) / p0;
      const den = vo.metric === "per" ? fc.ni : fc.equity;
      if (den > 0) val[c] = cap / den;
    }
    const groups: Record<string, string[]> = {};
    for (const c of Object.keys(val)) (groups[vo.scope === "sector" ? stocks[c]?.sector ?? "?" : "all"] ??= []).push(c);
    hit = {};
    for (const [g, cs] of Object.entries(groups)) {
      if (g === "?" || cs.length < 4) continue;
      cs.sort((a, b) => val[a] - val[b]);
      const k = Math.max(1, Math.floor(cs.length * vo.frac));
      if (!vo.penaltyOnly) for (const c of cs.slice(0, k)) hit[c] = vo.pts;
      for (const c of cs.slice(-k)) hit[c] = -vo.pts;
    }
    valCache.set(j, hit);
    return hit;
  }

  function select(j: number, dec: string, noCorr: boolean, skip?: Set<string>) {
    const { scores, fin: finNow } = qualityFor(dec);
    const vs = opts.value ? valueScores(j, dec, Object.keys(scores)) : {};
    const cand: Pick[] = [];
    const blocked: [string, string][] = [];
    for (const [c, s] of Object.entries(scores)) {
      const p = closesUpTo(c, j, 60);
      if (p.length < 21 || px[c]?.[j] === null || px[c]?.[j] === undefined) continue;
      // Deal pending, trading halt, delisting review, audit opinion, fraud, insolvency ...
      const blk = blockedBy(c, dec);
      if (blk) {
        blocked.push([name(c), `${blk.label} ${blk.date}`]);
        continue;
      }
      if (skip?.has(c)) {
        blocked.push([name(c), "손절·공시 매도 후 재편입 금지(1회)"]);
        continue;
      }
      // A price that barely moves (annualized 20-day volatility under 5%) is pinned, halted or about to be delisted.
      const rr = plainRets(c, j, 20);
      if (rr.length >= 10) {
        const m = rr.reduce((a, b) => a + b, 0) / rr.length;
        const sd = Math.sqrt(rr.reduce((a, b) => a + (b - m) ** 2, 0) / (rr.length - 1));
        if (sd * Math.sqrt(250) < MIN_VOL) {
          blocked.push([name(c), `변동성 ${r1(sd * Math.sqrt(250) * 100)}% (가격 고정)`]);
          continue;
        }
      }
      const dd = p[p.length - 1] / Math.max(...p) - 1;
      const tr = opts.trendFlat ?? (dd > -0.15 ? 20 : dd > -0.3 ? 10 : 0);
      const ev = eventScore(c, dec).score;
      const sc = opts.sector?.mom || opts.sector?.trend ? sectorInfo(j, dec).score[secOf(c, j, dec)] ?? 0 : 0;
      const vv = vs[c] ?? 0;
      const eq = earnPts(finNow[c]);
      cand.push({ code: c, name: name(c), q: s.q, trend: tr, dd: r1(dd * 100), event: ev, ...(eq ? { eq } : {}), ...(sc ? { sec: sc } : {}), ...(vv ? { val: vv } : {}), total: r1(s.q + tr + ev + eq + sc + vv) });
    }
    cand.sort((a, b) => b.total - a.total || b.q - a.q || (a.code < b.code ? -1 : 1));
    const pick: Pick[] = [];
    const skipped: [string, string][] = [];
    for (const x of cand) {
      if (x.total < 45 || pick.length >= 10) break;
      const div = opts.diversify ?? "corr";
      if (div !== "corr") {
        const sec = secOf(x.code, j, dec);
        const same = pick.filter((p) => secOf(p.code, j, dec) === sec);
        if (same.length >= 2) {
          skipped.push([x.name, `${same.map((p) => p.name).join("·")} (같은 업종 2종목)`]);
          continue;
        }
      }
      if (!noCorr && div !== "sector2") {
        const r = alignedRets(x.code, j, 60);
        const bad = pick.find((p) => corr(r, alignedRets(p.code, j, 60)) >= 0.85);
        if (bad) {
          skipped.push([x.name, bad.name]);
          continue;
        }
      }
      pick.push(x);
    }
    return { pick, cand, skipped, blocked, eligible: Object.keys(scores).length };
  }

  function weights(pick: Pick[], j: number, exp: number): Record<string, number> {
    if (!pick.length) return {};
    const si = opts.sector?.caps ? sectorInfo(j, dates[j]) : null;
    const nCap = (c: string) => (si ? si.nameCap[c] ?? 0.2 : 0.2);
    const sCap = (sec: string) => (si ? si.secCap[sec] ?? 0.3 : 0.3);
    const inv: Record<string, number> = {};
    const scheme = opts.weighting ?? "invvol";
    for (const p of pick) {
      if (scheme === "equal") inv[p.code] = 1;
      else if (scheme === "score") inv[p.code] = Math.max(p.total, 0);
      else {
        const r = plainRets(p.code, j, 20);
        const sd = r.length >= 5 ? stdev(r) : NaN;
        inv[p.code] = Number.isFinite(sd) && sd > 0 ? 1 / sd : 0;
      }
    }
    if (opts.sectorCap) return cappedWeights(inv, Object.fromEntries(Object.keys(inv).map((c) => [c, capOf(c, j, dates[j])])), exp, 0.2, opts.sectorCap);
    const s = Object.values(inv).reduce((a, b) => a + b, 0);
    const w: Record<string, number> = {};
    for (const c of Object.keys(inv)) w[c] = s > 0 ? (exp * inv[c]) / s : 0;
    for (let it = 0; it < 50; it++) {
      let changed = false;
      for (const c of Object.keys(w)) {
        if (w[c] > nCap(c) + 1e-12) {
          w[c] = nCap(c);
          changed = true;
        }
      }
      const secs: Record<string, string[]> = {};
      for (const c of Object.keys(w)) (secs[capOf(c, j, dates[j])] ??= []).push(c);
      for (const [sec, cs] of Object.entries(secs)) {
        const t = cs.reduce((a, c) => a + w[c], 0);
        if (t > sCap(sec) + 1e-12) {
          for (const c of cs) w[c] *= sCap(sec) / t;
          changed = true;
        }
      }
      if (!changed) break;
    }
    return w;
  }

  // ---- rule settings
  const stopPct = opts.noStop ? null : opts.stopPct === undefined ? 0.15 : opts.stopPct;
  const navRule = opts.noStop ? false : opts.navRule ?? true;
  const freq = opts.rebalance ?? "week";
  const periodKey = (d: string) =>
    freq === "week" ? isoWeek(d) : freq === "month" ? d.slice(0, 6) : `${d.slice(0, 4)}Q${Math.floor((+d.slice(4, 6) - 1) / 3)}`;

  // ---- live mode: one decision from the last trading day's close, for a rebalance dated decideAt
  if (opts.decideAt) {
    const j = endIdx;
    const dec = opts.decideAt;
    const { exp: exp0, sig } = macro(dec, j);
    const exp = opts.halfExposure ? exp0 / 2 : exp0;
    const { pick, cand, skipped, blocked, eligible } = select(j, dec, !!opts.noCorr, new Set(opts.skip ?? []));
    const w = weights(pick, j, exp);
    const sectorOf: Record<string, string> = {};
    const vol20: Record<string, number> = {};
    for (const x of cand) {
      sectorOf[x.code] = secOf(x.code, j, dec);
      const r = plainRets(x.code, j, 20);
      if (r.length >= 5) vol20[x.code] = r1(stdev(r) * Math.sqrt(250) * 100);
    }
    const decision: Decision = {
      date: dec,
      basedOn: dates[j],
      exposure: exp,
      signals: opts.halfExposure ? [...sig, "NAV -10% 규칙 발동(목표 절반)"] : sig,
      picks: pick.map((p) => ({ ...p, w: r1((w[p.code] ?? 0) * 100) })),
      nearMiss: cand.filter((x) => !pick.includes(x)).slice(0, 5).map((x) => ({ name: x.name, total: x.total })),
      corrSkipped: skipped,
      blocked,
      actions: [],
      eligible,
      ...(opts.sector ? { sectors: (({ top, bottom, down }) => ({ top, bottom, down }))(sectorInfo(j, dec)) } : {}),
    };
    return { nav: [], trades: [], decisions: [decision], finalPositions: [], quality: qualityReport, live: { decision, weights: w, cand, basedOn: dates[j], sectorOf, vol20 } };
  }

  // ---- simulation
  let cash = capital;
  const pos = new Map<string, { shares: number; avg: number }>();
  const lastPx: Record<string, number> = {};
  const navHist: NavPoint[] = [];
  const trades: Trade[] = [];
  const decisions: Decision[] = [];
  let peak = capital;

  const priceAt = (c: string, i: number): number => {
    const v = px[c]?.[i];
    if (v !== null && v !== undefined) {
      lastPx[c] = v;
      return v;
    }
    return lastPx[c] ?? 0;
  };
  const execMode = opts.exec ?? "openAll";
  let openUsed = 0, openMissing = 0;
  const openAt = (c: string, i: number): number => {
    const v = input.po?.[c]?.[i];
    if (v !== null && v !== undefined && v > 0) {
      openUsed++;
      return v;
    }
    openMissing++;
    return priceAt(c, i - 1); // no opening price: the prior close
  };
  type Pending = { c: string; half: boolean; why: string };
  let pending: Pending[] = [];
  const cool = new Set<string>(); // sold by the stop or a blocking disclosure since the last rebalance
  let navFired = false; // NAV rule fired since the last rebalance
  let resetPeakAfterPending = false;
  const navAt = (i: number) => {
    let v = cash;
    for (const [c, p] of pos) v += p.shares * priceAt(c, i);
    return v;
  };
  function trade(c: string, sh: number, price: number, d: string, why: string) {
    if (!sh) return;
    if (sh > 0) {
      cash -= sh * price * (1 + BUY);
      const cur = pos.get(c) ?? { shares: 0, avg: 0 };
      const tot = cur.shares + sh;
      pos.set(c, { shares: tot, avg: (cur.shares * cur.avg + sh * price) / tot });
      trades.push({ date: d, code: c, name: name(c), side: "매수", shares: sh, price, amount: Math.round(sh * price), reason: why, pnl: null });
    } else {
      const cur = pos.get(c)!;
      const q = -sh;
      cash += q * price * (1 - SELL);
      const pnl = q * (price * (1 - SELL) - cur.avg * (1 + BUY));
      if (q >= cur.shares) pos.delete(c);
      else pos.set(c, { shares: cur.shares - q, avg: cur.avg });
      trades.push({ date: d, code: c, name: name(c), side: "매도", shares: q, price, amount: Math.round(q * price), reason: why, pnl: Math.round(pnl) });
    }
  }

  for (let i = startIdx; i <= endIdx; i++) {
    const d = dates[i];
    const isRebal = (i > startIdx && periodKey(dates[i - 1]) !== periodKey(d)) || i === startIdx + 1;
    // Sells decided at yesterday's close (openAll): done at today's open, before anything else.
    if (pending.length) {
      for (const pd of pending) {
        const p = pos.get(pd.c);
        if (!p) continue;
        const q = pd.half ? Math.floor(p.shares / 2) : p.shares;
        if (q) trade(pd.c, -q, openAt(pd.c, i), d, pd.why);
      }
      pending = [];
      if (resetPeakAfterPending) {
        let v = cash;
        for (const [c, p] of pos) v += p.shares * openAt(c, i);
        peak = v;
        resetPeakAfterPending = false;
      }
    }
    if (isRebal) {
      const j = i - 1;
      const pd = dates[j];
      const m0 = macro(d, j);
      const half = !!opts.navHalfNext && navFired;
      const exp = half ? m0.exp / 2 : m0.exp;
      const sig = half ? [...m0.sig, "NAV -10% 규칙 발동(목표 절반)"] : m0.sig;
      const { pick, cand, skipped, blocked, eligible } = select(j, d, !!opts.noCorr, opts.cooldown ? cool : undefined);
      cool.clear();
      navFired = false;
      const w = weights(pick, j, exp);
      const atOpen = execMode === "open" || execMode === "openAll";
      const split = execMode === "split";
      // split: weights and NAV from the prior close (decision time); sells fill there, buys at today's open
      const px0 = (c: string) => (atOpen ? openAt(c, i) : priceAt(c, j));
      let NAV = cash;
      for (const [c, p] of pos) NAV += p.shares * px0(c);
      const cur: Record<string, number> = {};
      for (const [c, p] of pos) cur[c] = (p.shares * px0(c)) / NAV;
      const all = [...new Set([...Object.keys(cur), ...Object.keys(w)])].sort(
        (a, b) => (w[a] ?? 0) - (cur[a] ?? 0) - ((w[b] ?? 0) - (cur[b] ?? 0))
      );
      const acts: string[] = [];
      for (const c of all) {
        const tw = w[c] ?? 0;
        const cw = cur[c] ?? 0;
        if (Math.abs(tw - cw) < 0.02 && !(tw === 0 && cw > 0)) continue;
        const buying = tw > cw && tw > 0;
        const p = split && buying ? openAt(c, i) : px0(c);
        if (!(p > 0)) continue;
        let sh: number;
        let why: string;
        if (tw === 0) {
          sh = -(pos.get(c)?.shares ?? 0);
          why = "편출";
        } else {
          sh = Math.round(((tw - cw) * NAV) / p);
          if (sh > 0) sh = Math.min(sh, Math.floor(cash / (p * (1 + BUY))));
          why = cw === 0 ? "신규편입" : sh > 0 ? "비중확대" : "비중축소";
        }
        if (sh) {
          trade(c, sh, p, atOpen || (split && sh > 0) ? d : pd, why);
          acts.push(`${name(c)} ${why}`);
        }
      }
      decisions.push({
        date: d,
        basedOn: pd,
        exposure: exp,
        signals: sig,
        picks: pick.map((p) => ({ ...p, w: r1((w[p.code] ?? 0) * 100) })),
        nearMiss: cand.filter((x) => !pick.includes(x)).slice(0, 5).map((x) => ({ name: x.name, total: x.total })),
        corrSkipped: skipped,
        blocked,
        actions: acts,
        eligible,
        ...(opts.sector ? { sectors: { ...(({ top, bottom, down }) => ({ top, bottom, down }))(sectorInfo(j, d)), ...(useCluster ? { groups: clusterAt(j, d).groups } : {}) } } : {}),
      });
    }
    // Delisted while held: its prices end for good. Settle at the last traded price.
    for (const [c, p] of [...pos]) {
      if (px[c]?.[i] !== null && px[c]?.[i] !== undefined) continue;
      const arr = px[c] ?? [];
      let later = false;
      for (let k = i + 1; k < arr.length; k++) if (arr[k] !== null && arr[k] !== undefined) { later = true; break; }
      if (!later && (lastPx[c] ?? 0) > 0) trade(c, -p.shares, lastPx[c], d, "상장폐지(시세 종료) 정리");
    }
    // A holding hit by a blocking disclosure (filed before today) is sold at today's close.
    // A plain trading halt only stops new buying.
    for (const [c, p] of [...pos]) {
      const v = px[c]?.[i];
      if (v === null || v === undefined) continue;
      const blk = blockedBy(c, d);
      if (blk && blk.key !== "halt") {
        cool.add(c);
        if (execMode === "openAll") pending.push({ c, half: false, why: `공시 제외: ${blk.label} (다음날 시가)` });
        else trade(c, -p.shares, v, d, `공시 제외: ${blk.label}`);
      }
    }
    if (stopPct !== null) {
      for (const [c, p] of [...pos]) {
        const v = px[c]?.[i];
        if (v !== null && v !== undefined && v <= p.avg * (1 - stopPct)) {
          cool.add(c);
          if (execMode === "openAll") {
            if (!pending.some((x) => x.c === c)) pending.push({ c, half: false, why: `손절 -${Math.round(stopPct * 100)}% (다음날 시가)` });
          } else trade(c, -p.shares, v, d, `손절 -${Math.round(stopPct * 100)}%`);
        }
      }
    }
    let N = navAt(i);
    peak = Math.max(peak, N);
    if (navRule && N <= 0.9 * peak && pos.size && execMode === "openAll" && !resetPeakAfterPending) {
      for (const [c] of [...pos]) if (!pending.some((x) => x.c === c)) pending.push({ c, half: true, why: "NAV -10% 절반축소 (다음날 시가)" });
      resetPeakAfterPending = true;
      navFired = true;
    } else if (navRule && N <= 0.9 * peak && pos.size && execMode !== "openAll") {
      for (const [c, p] of [...pos]) {
        const h = Math.floor(p.shares / 2);
        if (h) trade(c, -h, priceAt(c, i), d, "NAV -10% 절반축소");
      }
      N = navAt(i);
      peak = N;
      navFired = true;
    }
    const bySec: Record<string, number> = {};
    if (opts.trackSec) for (const [c, p] of pos) {
      const k = capOf(c, i, d);
      bySec[k] = (bySec[k] ?? 0) + p.shares * priceAt(c, i);
    }
    navHist.push({ date: d, nav: Math.round(N), cash: Math.round(cash), n: pos.size, kospi: input.kospi[d] ?? NaN, ...(opts.trackSec ? { topSec: Math.max(0, ...Object.values(bySec)) } : {}) });
  }
  const last = endIdx;
  return {
    nav: navHist,
    trades,
    decisions,
    finalPositions: [...pos].map(([c, p]) => ({ code: c, name: name(c), shares: p.shares, avg: Math.round(p.avg), price: priceAt(c, last) })),
    quality: qualityReport,
    openFills: { used: openUsed, missing: openMissing },
  };
}

// ---- summary statistics shared by the tool's report
export function stats(series: number[]) {
  const r: number[] = [];
  for (let k = 0; k + 1 < series.length; k++) r.push(series[k + 1] / series[k] - 1);
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  let pk = series[0];
  let mdd = 0;
  for (const v of series) {
    pk = Math.max(pk, v);
    mdd = Math.min(mdd, v / pk - 1);
  }
  return {
    ret: r1((series[series.length - 1] / series[0] - 1) * 100),
    vol: r1(sd * Math.sqrt(250) * 100),
    sharpe: Math.round((m / sd) * Math.sqrt(250) * 100) / 100,
    mdd: r1(mdd * 100),
  };
}

export function attribution(res: EngineResult, input: EngineInput): { name: string; pnl: number }[] {
  const flow: Record<string, number> = {};
  const hold: Record<string, number> = {};
  for (const t of res.trades) {
    const a = t.shares * t.price;
    flow[t.code] = (flow[t.code] ?? 0) + (t.side === "매수" ? -a * (1 + BUY) : a * (1 - SELL));
    hold[t.code] = (hold[t.code] ?? 0) + (t.side === "매수" ? t.shares : -t.shares);
  }
  const endIdx = input.dates.lastIndexOf(res.nav[res.nav.length - 1].date);
  const lastPrice = (c: string) => {
    const arr = input.px[c] ?? [];
    for (let k = endIdx; k >= 0; k--) if (arr[k] !== null && arr[k] !== undefined) return arr[k] as number;
    return 0;
  };
  return Object.keys(flow)
    .map((c) => ({ name: input.stocks[c]?.name ?? c, pnl: Math.round(flow[c] + hold[c] * lastPrice(c)) }))
    .sort((a, b) => b.pnl - a.pnl);
}

// Groups of stocks that move together: daily returns over 120 days minus the universe's equal-weighted return,
// correlated pairwise, then merged by average linkage while the average correlation between two groups is at least 0.3.
// Uses only prices up to day j. Cached per input so every variant of one run shares the work.
const clusterCache = new WeakMap<EngineInput, Map<number, { of: Record<string, string>; groups: string[] }>>();
export function clusterSectors(input: EngineInput, j: number, dec: string): { of: Record<string, string>; groups: string[] } {
  let m = clusterCache.get(input);
  if (!m) clusterCache.set(input, (m = new Map()));
  const hit = m.get(j);
  if (hit) return hit;
  const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
  const caps = u.caps ?? {};
  const W = 120, MIN = 100, TH = 0.3;
  const t0 = Math.max(1, j - W + 1);
  const codes: string[] = [];
  const R: number[][] = [];
  for (const c of u.codes) {
    const p = input.px[c];
    if (!p) continue;
    const r: number[] = [];
    let n = 0;
    for (let t = t0; t <= j; t++) {
      const a = p[t - 1], b = p[t];
      if (a && b) {
        r.push(b / a - 1);
        n++;
      } else r.push(NaN);
    }
    if (n >= Math.min(MIN, (j - t0 + 1) * 0.8)) {
      codes.push(c);
      R.push(r);
    }
  }
  const T = j - t0 + 1;
  // market = equal-weighted mean return of the stocks above
  const mkt: number[] = [];
  for (let t = 0; t < T; t++) {
    let v = 0, w = 0;
    for (let i = 0; i < codes.length; i++) {
      const x = R[i][t];
      if (!Number.isFinite(x)) continue;
      v += x; // equal weight: a cap-weighted market would be mostly two semiconductor names
      w += 1;
    }
    mkt.push(w ? v / w : 0);
  }
  // standardized residuals (missing days = 0 after standardizing)
  const Z = R.map((r) => {
    const e = r.map((x, t) => (Number.isFinite(x) ? x - mkt[t] : NaN));
    const ok = e.filter(Number.isFinite);
    const mu = ok.reduce((a, b) => a + b, 0) / (ok.length || 1);
    const sd = Math.sqrt(ok.reduce((a, b) => a + (b - mu) ** 2, 0) / Math.max(1, ok.length - 1)) || 1;
    return e.map((x) => (Number.isFinite(x) ? (x - mu) / sd : 0));
  });
  const n = codes.length;
  const C: Float64Array[] = Array.from({ length: n }, () => new Float64Array(n));
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++) {
      let s = 0;
      const za = Z[a], zb = Z[b];
      for (let t = 0; t < T; t++) s += za[t] * zb[t];
      C[a][b] = C[b][a] = s / Math.max(1, T - 1);
    }
  // average linkage on a similarity matrix (Lance-Williams update)
  const size = new Array(n).fill(1);
  const alive = new Array(n).fill(true);
  const member: number[][] = codes.map((_, i) => [i]);
  for (;;) {
    let best = TH, ba = -1, bb = -1;
    for (let a = 0; a < n; a++) {
      if (!alive[a]) continue;
      const row = C[a];
      for (let b = a + 1; b < n; b++) if (alive[b] && row[b] > best) {
        best = row[b];
        ba = a;
        bb = b;
      }
    }
    if (ba < 0) break;
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === ba || k === bb) continue;
      const v = (C[ba][k] * size[ba] + C[bb][k] * size[bb]) / (size[ba] + size[bb]);
      C[ba][k] = C[k][ba] = v;
    }
    size[ba] += size[bb];
    member[ba].push(...member[bb]);
    alive[bb] = false;
  }
  const nm = (c: string) => input.stocks[c]?.name ?? c;
  const of: Record<string, string> = {};
  const groups: { label: string; cap: number; names: string[] }[] = [];
  for (let a = 0; a < n; a++) {
    if (!alive[a]) continue;
    const cs = member[a].map((i) => codes[i]).sort((x, y) => (caps[y] ?? 0) - (caps[x] ?? 0));
    const label = `C:${nm(cs[0])}${cs.length > 1 ? " 군" : ""}`;
    for (const c of cs) of[c] = label;
    if (cs.length >= 3) groups.push({ label, cap: cs.reduce((x, c) => x + (caps[c] ?? 0), 0), names: cs.map(nm) });
  }
  groups.sort((a, b) => b.cap - a.cap);
  const res = {
    of,
    groups: groups.slice(0, 12).map((g) => `${g.label.slice(2)}(${g.names.length}): ${g.names.slice(0, 8).join("·")}${g.names.length > 8 ? " …" : ""}`),
  };
  m.set(j, res);
  return res;
}
