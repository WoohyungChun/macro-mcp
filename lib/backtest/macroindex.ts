// Macro timing on the KOSPI index: hold KOSPI at the equity share that the macro signals give, the rest in cash.
// Long history (KOSPI daily from 1995, the BOK base rate from 1999-05, FRED from the 1960s-80s), so the fund's
// macro rule can be studied over IMF 1997-98, 2008 and 2020 rather than only the years with stock data.
// Simplifications: price index (no dividends), cash earns 0%, cost on each change of the equity share.

import { macroEcosDaily, macroEcosMonthly, macroFredWeekly } from "./macrostore";
import { stats } from "./engine";

export type MacroSignalName = "us10y_jump" | "credit_spread" | "curve_inversion" | "bok_hike" | "kospi_drawdown" | "fx_jump" | "cli_down" | "export_yoy_down";
export interface MacroSignal {
  name: MacroSignalName;
  // us10y_jump: weeks (4), jump (0.2 %p) · credit_spread: source hy|baa10y, level (hy 4.0), weeks (4), jump (hy 0.3)
  // curve_inversion: below (0) · bok_hike: days (92) · kospi_drawdown: days (60), drop (0.2)
  // fx_jump: days, pct (both required) · cli_down: months (required), lag_months (2: month M usable from M+2)
  // export_yoy_down: lag_months (2). Fixed rule: exports of the last 3 usable months < the same months a year earlier
  source?: "hy" | "baa10y";
  weeks?: number;
  jump?: number;
  level?: number | null;
  below?: number;
  days?: number;
  drop?: number;
  pct?: number;
  months?: number;
  lag_months?: number;
}
export interface MacroRecipe {
  signals: MacroSignal[];
  exposure: number[]; // equity share by number of signals on: index 0, 1, 2, ... (the last applies to more)
  rebalance: "week" | "month";
  cost: number; // per unit of equity share traded
}

export const FUND_SIGNALS: MacroSignal[] = [
  { name: "us10y_jump" },
  { name: "credit_spread", source: "hy" },
  { name: "curve_inversion" },
  { name: "bok_hike" },
  { name: "kospi_drawdown" },
];
export const FUND_EXPOSURE = [0.9, 0.9, 0.75, 0.55];

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
const addDays = (s: string, n: number) => {
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};

export interface MacroData {
  kospi: { d: string; v: number }[];
  fx: { d: string; v: number }[];
  rate: { d: string; v: number }[];
  cli: { m: string; v: number }[]; // YYYYMM
  exports: { m: string; v: number }[]; // YYYYMM, export value (USD thousands)
  fred: Record<string, { d: string; v: number }[]>; // weekly, d = YYYYMMDD (week label as FRED gives it)
}

const daily = (rows: { TIME: string; DATA_VALUE: string }[]) =>
  rows.map((r) => ({ d: r.TIME, v: Number(r.DATA_VALUE) })).filter((x) => Number.isFinite(x.v)).sort((a, b) => (a.d < b.d ? -1 : 1));

export async function loadMacroData(keys: { ecos: string; fred: string }, start: string, end: string, need: Set<string>): Promise<MacroData> {
  const look = addDays(start, -420);
  // export_yoy_down needs 14 months before the last usable month, and lag_months can be up to 4
  const exportLook = addDays(start, -600);
  const fredIds = [...need].filter((x) => x.startsWith("FRED:")).map((x) => x.slice(5));
  const [kospi, fx, rate, cliRows, exportRows, ...fredRows] = await Promise.all([
    macroEcosDaily(keys.ecos, "802Y001", "0001000", "KOSPI", look < "19950103" ? "19950103" : look, end).then(daily),
    need.has("fx") ? macroEcosDaily(keys.ecos, "731Y001", "0000001", "원/달러", look, end).then(daily) : Promise.resolve([]),
    need.has("rate") ? macroEcosDaily(keys.ecos, "722Y001", "0101000", "기준금리", look < "19990506" ? "19990506" : look, end).then(daily) : Promise.resolve([]),
    need.has("cli") ? macroEcosMonthly(keys.ecos, "901Y067", "I16E", "경기선행지수", look, end) : Promise.resolve([]),
    need.has("exports") ? macroEcosMonthly(keys.ecos, "901Y118", "T002", "수출금액", exportLook, end) : Promise.resolve([]),
    ...fredIds.map((id) => macroFredWeekly(keys.fred, id, look, end)),
  ]);
  const fred: MacroData["fred"] = {};
  fredIds.forEach((id, i) => (fred[id] = (fredRows[i] as { date: string; value: string }[]).map((o) => ({ d: o.date.replace(/-/g, ""), v: Number(o.value) })).filter((o) => Number.isFinite(o.v))));
  const monthly = (rows: unknown) =>
    (rows as { TIME?: string; DATA_VALUE?: string }[]).filter((r) => r.TIME && r.DATA_VALUE).map((r) => ({ m: String(r.TIME), v: Number(r.DATA_VALUE) }));
  return { kospi, fx, rate, cli: monthly(cliRows), exports: monthly(exportRows), fred };
}

export function dataNeeds(signals: MacroSignal[]): Set<string> {
  const s = new Set<string>();
  for (const g of signals) {
    if (g.name === "us10y_jump") s.add("FRED:DGS10");
    if (g.name === "credit_spread") s.add(g.source === "baa10y" ? "FRED:BAA10Y" : "FRED:BAMLH0A0HYM2");
    if (g.name === "curve_inversion") s.add("FRED:T10Y2Y");
    if (g.name === "bok_hike") s.add("rate");
    if (g.name === "fx_jump") s.add("fx");
    if (g.name === "cli_down") s.add("cli");
    if (g.name === "export_yoy_down") s.add("exports");
  }
  return s;
}

export function checkSignal(g: MacroSignal): string | null {
  if (g.name === "fx_jump" && (!g.days || g.pct === undefined)) return "fx_jump에는 days(거래일)와 pct(상승률, 예: 0.03)를 정해 주세요.";
  if (g.name === "cli_down" && !g.months) return "cli_down에는 months(연속 하락 개월 수)를 정해 주세요.";
  if (g.name === "credit_spread" && g.source === "baa10y" && (g.level === undefined || g.jump === undefined))
    return "credit_spread(source baa10y)에는 level(수준, %)과 jump(weeks 주 동안 상승폭, %p)을 정해 주세요. level을 쓰지 않으려면 null.";
  return null;
}

export const signalLabel = (g: MacroSignal): string => {
  switch (g.name) {
    case "us10y_jump": return `미국 10년물 ${g.weeks ?? 4}주 +${g.jump ?? 0.2}%p 이상`;
    case "credit_spread": {
      const src = g.source === "baa10y" ? "BAA10Y" : "하이일드";
      const lv = g.level === null ? "" : `${g.level ?? 4.0}% 이상 또는 `;
      return `${src} 스프레드 ${lv}${g.weeks ?? 4}주 +${g.jump ?? 0.3}%p 이상`;
    }
    case "curve_inversion": return `미국 장단기 금리차 ${g.below ?? 0} 미만`;
    case "bok_hike": return `한국 기준금리 인상 후 ${g.days ?? 92}일`;
    case "kospi_drawdown": return `KOSPI ${g.days ?? 60}일 고점 대비 -${Math.round((g.drop ?? 0.2) * 100)}%`;
    case "fx_jump": return `원/달러 ${g.days}거래일 +${Math.round((g.pct ?? 0) * 1000) / 10}% 이상`;
    case "cli_down": return `경기선행지수 순환변동치 ${g.months}개월 연속 하락 (발표 ${g.lag_months ?? 2}개월 뒤 사용)`;
    case "export_yoy_down": return `한국 수출금액 3개월 합계 전년 대비 감소 (발표 ${g.lag_months ?? 2}개월 뒤 사용)`;
  }
};

// Signal state at a decision date: true (on), false (off), null (data missing, not judged).
function evalSignal(g: MacroSignal, D: MacroData, dec: string): boolean | null {
  const weekly = (id: string) => {
    const lagCut = addDays(dec, -4); // a week ending Friday is published Monday (US), known Tuesday morning in Korea
    const a = D.fred[id] ?? [];
    let k = a.length - 1;
    while (k >= 0 && a[k].d > lagCut) k--;
    return { a, k };
  };
  const recentOk = (d: string) => {
    const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    return (t(dec) - t(d)) / 86400000 <= 14;
  };
  switch (g.name) {
    case "us10y_jump": {
      const w = g.weeks ?? 4;
      const { a, k } = weekly("DGS10");
      if (k < w || !recentOk(a[k].d)) return null;
      return a[k].v - a[k - w].v >= (g.jump ?? 0.2);
    }
    case "credit_spread": {
      const id = g.source === "baa10y" ? "BAA10Y" : "BAMLH0A0HYM2";
      const w = g.weeks ?? 4;
      const { a, k } = weekly(id);
      if (k < w || !recentOk(a[k].d)) return null;
      const level = g.level === undefined ? (g.source === "baa10y" ? null : 4.0) : g.level;
      return (level !== null && a[k].v >= level) || a[k].v - a[k - w].v >= (g.jump ?? 0.3);
    }
    case "curve_inversion": {
      const { a, k } = weekly("T10Y2Y");
      if (k < 0 || !recentOk(a[k].d)) return null;
      return a[k].v < (g.below ?? 0);
    }
    case "bok_hike": {
      if (!D.rate.length || D.rate[0].d >= dec) return null;
      const from = addDays(dec, -(g.days ?? 92));
      let last = NaN;
      for (const r of D.rate) {
        if (r.d >= dec) break;
        if (Number.isFinite(last) && r.v > last && r.d > from) return true;
        last = r.v;
      }
      return false;
    }
    case "kospi_drawdown": {
      const n = g.days ?? 60;
      const past = D.kospi.filter((x) => x.d < dec).slice(-n);
      if (past.length < n) return null;
      const hi = Math.max(...past.map((x) => x.v));
      return past[past.length - 1].v / hi - 1 <= -(g.drop ?? 0.2);
    }
    case "fx_jump": {
      const n = g.days as number;
      const past = D.fx.filter((x) => x.d < dec).slice(-(n + 1));
      if (past.length < n + 1 || !recentOk(past[past.length - 1].d)) return null;
      return past[past.length - 1].v / past[0].v - 1 >= (g.pct as number);
    }
    case "cli_down": {
      const lag = g.lag_months ?? 2;
      const y = +dec.slice(0, 4), m = +dec.slice(4, 6) - 1 - lag;
      const last = new Date(Date.UTC(y, m, 1));
      const lastM = `${last.getUTCFullYear()}${String(last.getUTCMonth() + 1).padStart(2, "0")}`;
      const s = D.cli.filter((x) => x.m <= lastM);
      const n = g.months as number;
      if (s.length < n + 1 || s[s.length - 1].m !== lastM) return null;
      const t = s.slice(-(n + 1));
      for (let i = 1; i < t.length; i++) if (!(t[i].v < t[i - 1].v)) return false;
      return true;
    }
    case "export_yoy_down": {
      const lag = g.lag_months ?? 2;
      const byMonth = new Map(D.exports.map((x) => [x.m, x.v]));
      // sum of the 3 months ending `back` months before the decision month; null if any of them is missing
      const sum3 = (back: number) => {
        let total = 0;
        for (let i = 0; i < 3; i++) {
          const t = new Date(Date.UTC(+dec.slice(0, 4), +dec.slice(4, 6) - 1 - back - i, 1));
          const v = byMonth.get(`${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, "0")}`);
          if (v === undefined || !Number.isFinite(v)) return null;
          total += v;
        }
        return total;
      };
      const cur = sum3(lag), prev = sum3(lag + 12);
      return cur === null || prev === null ? null : cur < prev;
    }
  }
}

export interface MacroRun {
  dates: string[];
  nav: number[];
  exposure: number[]; // equity share in force each day
  decisions: { date: string; on: string[]; unknown: string[]; exposure: number }[];
  signalStats: { label: string; judged: number; on: number; total: number }[];
}

export function runMacroIndex(D: MacroData, recipe: MacroRecipe, start: string, end: string): MacroRun {
  const days = D.kospi.filter((x) => x.d >= start && x.d <= end);
  if (days.length < 2) throw new Error("기간 안에 KOSPI 시세가 없습니다.");
  const key = (d: string) => {
    if (recipe.rebalance === "month") return d.slice(0, 6);
    const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)));
    t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
    return ymd(t);
  };
  const st = recipe.signals.map((g) => ({ label: signalLabel(g), judged: 0, on: 0, total: 0 }));
  const decisions: MacroRun["decisions"] = [];
  const nav = [1e8];
  const expo: number[] = [];
  let cur = NaN;
  for (let i = 0; i < days.length; i++) {
    const d = days[i].d;
    // the day's return at the share held since yesterday's close
    if (i > 0) nav.push(nav[nav.length - 1] * (1 + cur * (days[i].v / days[i - 1].v - 1)));
    if (i === 0 || key(d) !== key(days[i - 1].d)) {
      // decided with information from before today, traded at today's close (first day: the base close)
      const on: string[] = [];
      const unknown: string[] = [];
      recipe.signals.forEach((g, k) => {
        const v = evalSignal(g, D, d);
        st[k].total++;
        if (v === null) unknown.push(st[k].label);
        else {
          st[k].judged++;
          if (v) {
            st[k].on++;
            on.push(st[k].label);
          }
        }
      });
      const e = recipe.exposure[Math.min(on.length, recipe.exposure.length - 1)];
      nav[nav.length - 1] *= 1 - recipe.cost * Math.abs(e - (Number.isFinite(cur) ? cur : 0));
      cur = e;
      decisions.push({ date: d, on, unknown, exposure: e });
    }
    expo.push(cur);
  }
  return { dates: days.map((x) => x.d), nav, exposure: expo, decisions, signalStats: st };
}

export function constantRun(D: MacroData, share: number, start: string, end: string): number[] {
  const days = D.kospi.filter((x) => x.d >= start && x.d <= end);
  const nav = [1e8];
  for (let i = 1; i < days.length; i++) nav.push(nav[i - 1] * (1 + share * (days[i].v / days[i - 1].v - 1)));
  return nav;
}

export { stats };
