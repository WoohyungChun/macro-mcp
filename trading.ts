// Signal-driven daily trading on the same data as the rebalancing engine.
// Every trading day, at that day's close:
//   exits  – stop (-stopPct from the entry price), trend break (close below the 20-day average),
//            a blocking disclosure or a fresh negative disclosure (-10 or worse), macro de-risking
//   entries – up to `slots` names, equal weight of the macro exposure; candidates must be in an
//            uptrend (close > MA20 > MA60, 20-day return > 0, RSI14 < 75), ranked by 60-day return
//            (+ disclosure score and quality when those layers are on)
import {
  BUY,
  SELL,
  MIN_VOL,
  dayDiff,
  scoreQuality,
  stdev,
  type EngineInput,
  type FilingEvent,
  type NavPoint,
  type Trade,
} from "./engine";

export interface TradingOptions {
  events?: boolean; // disclosure filter, exits and ranking bonus
  macro?: boolean; // macro exposure 90/75/55% and no new buys when 3+ signals
  quality?: boolean; // trade only the top `qualityTop` names by quality score
  qualityTop?: number;
  stopPct?: number | null; // default 0.15
  slots?: number; // default 10
  cooldown?: number; // trading days before a sold name may be bought again (default 10)
}

export interface TradingResult {
  nav: NavPoint[];
  trades: Trade[];
  avgHoldDays: number;
  winRate: number;
}

export function runTrading(input: EngineInput, o: TradingOptions = {}): TradingResult {
  const { dates, px, stocks } = input;
  const startIdx = dates.indexOf(input.start);
  if (startIdx < 0) throw new Error(`시작일 ${input.start}이 거래일 목록에 없습니다.`);
  const endIdx = dates.lastIndexOf(dates.filter((d) => d <= input.end).slice(-1)[0]);
  const name = (c: string) => stocks[c]?.name ?? c;
  const stopPct = o.stopPct === undefined ? 0.15 : o.stopPct;
  const slots = o.slots ?? 10;
  const cooldown = o.cooldown ?? 10;
  const qTop = o.qualityTop ?? 60;

  // ---- events indexed by code
  const evBy = new Map<string, FilingEvent[]>();
  for (const e of input.events) (evBy.get(e.code) ?? evBy.set(e.code, []).get(e.code)!).push(e);
  for (const l of evBy.values()) l.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const eventScore = (code: string, dec: string) => {
    const by: Record<string, number[]> = {};
    for (const e of evBy.get(code) ?? []) {
      if (e.kind !== "score" || e.pts === undefined) continue;
      const diff = dayDiff(dec, e.date);
      if (diff > 0 && diff <= 90) (by[e.key] ??= []).push(e.pts);
    }
    let s = 0;
    for (const [k, v] of Object.entries(by)) {
      if (k === "buyback") s += Math.min(v.reduce((a, b) => a + b, 0), 10);
      else if (k === "contract") s += Math.max(...v);
      else if (k === "holder") {
        const n = v.reduce((a, b) => a + b, 0);
        s += n > 0 ? 5 : n < 0 ? -5 : 0;
      } else s += Math.min(...v);
    }
    return s;
  };
  const blockedBy = (code: string, dec: string) => {
    let hit: FilingEvent | null = null;
    for (const e of evBy.get(code) ?? []) {
      if (e.date >= dec) break;
      if (e.kind === "block" && dayDiff(dec, e.date) <= (e.days ?? 180)) hit = e;
      else if (e.kind === "release" && hit && hit.key === e.key && e.date >= hit.date) hit = null;
    }
    return hit;
  };
  // A negative score event filed since the previous trading day.
  const freshBad = (code: string, prev: string, dec: string) =>
    (evBy.get(code) ?? []).some((e) => e.kind === "score" && (e.pts ?? 0) <= -10 && e.date >= prev && e.date < dec);

  // ---- macro exposure per date
  const kd = Object.keys(input.kospi).sort();
  const macroExp = (dec: string, j: number) => {
    const iso = `${dec.slice(0, 4)}-${dec.slice(4, 6)}-${dec.slice(6, 8)}`;
    const past = input.macro.filter((m) => m.weekEnd < iso);
    let n = 0;
    if (past.length >= 5) {
      const cur = past[past.length - 1];
      const prev = past[past.length - 5];
      if (cur.dgs10 - prev.dgs10 >= 0.2) n++;
      if (cur.hy >= 4.0 || cur.hy - prev.hy >= 0.3) n++;
      if (cur.t10y2y < 0) n++;
    }
    if (input.hikes.some((h) => h < dec && dayDiff(dec, h) <= 92)) n++;
    const kk = kd.filter((d) => d <= dates[j]).slice(-60);
    if (kk.length) {
      const hi = Math.max(...kk.map((d) => input.kospi[d]));
      if (input.kospi[kk[kk.length - 1]] / hi - 1 <= -0.2) n++;
    }
    return { exp: n <= 1 ? 0.9 : n === 2 ? 0.75 : 0.55, riskOff: n >= 3 };
  };

  // ---- quality list per date
  const qCache = new Map<string, Set<string> | null>();
  const qualitySet = (dec: string): Set<string> | null => {
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    const f = [...input.financials].filter((x) => x.from <= dec).pop() ?? input.financials[0];
    const key = `${u.from}|${f.fy}`;
    if (qCache.has(key)) return qCache.get(key)!;
    const { scores } = scoreQuality(u.codes, f.data, input.excluded);
    const top = Object.entries(scores)
      .sort((a, b) => b[1].q - a[1].q)
      .slice(0, qTop)
      .map(([c]) => c);
    const s = new Set(top);
    qCache.set(key, s);
    return s;
  };
  const universeAt = (dec: string) => ([...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0]).codes;
  const qScore = (dec: string): Record<string, number> => {
    const u = [...input.universes].filter((x) => x.from <= dec).pop() ?? input.universes[0];
    const f = [...input.financials].filter((x) => x.from <= dec).pop() ?? input.financials[0];
    const { scores } = scoreQuality(u.codes, f.data, input.excluded);
    return Object.fromEntries(Object.entries(scores).map(([c, s]) => [c, s.q]));
  };
  const qsCache = new Map<string, Record<string, number>>();

  // ---- technicals
  const closes = (c: string, i: number, n: number): number[] => {
    const arr = px[c];
    if (!arr) return [];
    const out: number[] = [];
    for (let k = i; k >= 0 && out.length < n; k--) {
      const v = arr[k];
      if (v !== null && v !== undefined) out.unshift(v);
    }
    return out;
  };
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const tech = (c: string, i: number) => {
    const p = closes(c, i, 61);
    if (p.length < 61 || px[c]?.[i] === null || px[c]?.[i] === undefined) return null;
    const last = p[p.length - 1];
    const ma20 = mean(p.slice(-20));
    const ma60 = mean(p.slice(-60));
    const r20 = last / p[p.length - 21] - 1;
    const r60 = last / p[0] - 1;
    let up = 0;
    let dn = 0;
    for (let k = p.length - 14; k < p.length; k++) {
      const d = p[k] - p[k - 1];
      if (d > 0) up += d;
      else dn -= d;
    }
    const rsi = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    const rets: number[] = [];
    for (let k = p.length - 20; k < p.length; k++) rets.push(p[k] / p[k - 1] - 1);
    const vol = stdev(rets) * Math.sqrt(250);
    return { last, ma20, ma60, r20, r60, rsi, vol };
  };

  // ---- simulation
  let cash = 1e8;
  const pos = new Map<string, { shares: number; avg: number; entry: number }>();
  const lastPx: Record<string, number> = {};
  const soldAt = new Map<string, number>();
  const trades: Trade[] = [];
  const nav: NavPoint[] = [];
  const holds: number[] = [];
  let wins = 0;
  let closed = 0;
  const priceAt = (c: string, i: number) => {
    const v = px[c]?.[i];
    if (v !== null && v !== undefined) {
      lastPx[c] = v;
      return v;
    }
    return lastPx[c] ?? 0;
  };
  const navAt = (i: number) => {
    let v = cash;
    for (const [c, p] of pos) v += p.shares * priceAt(c, i);
    return v;
  };
  const sell = (c: string, sh: number, price: number, i: number, why: string) => {
    const p = pos.get(c)!;
    sh = Math.min(sh, p.shares);
    if (sh <= 0) return;
    cash += sh * price * (1 - SELL);
    const pnl = sh * (price * (1 - SELL) - p.avg * (1 + BUY));
    trades.push({ date: dates[i], code: c, name: name(c), side: "매도", shares: sh, price, amount: Math.round(sh * price), reason: why, pnl: Math.round(pnl) });
    if (sh >= p.shares) {
      pos.delete(c);
      soldAt.set(c, i);
      holds.push(i - p.entry);
      closed++;
      if (price > p.avg) wins++;
    } else pos.set(c, { ...p, shares: p.shares - sh });
  };
  const buy = (c: string, amount: number, price: number, i: number, why: string) => {
    const sh = Math.floor(Math.min(amount, cash) / (price * (1 + BUY)));
    if (sh <= 0) return;
    cash -= sh * price * (1 + BUY);
    pos.set(c, { shares: sh, avg: price, entry: i });
    trades.push({ date: dates[i], code: c, name: name(c), side: "매수", shares: sh, price, amount: Math.round(sh * price), reason: why, pnl: null });
  };

  nav.push({ date: dates[startIdx], nav: 1e8, cash, n: 0, kospi: input.kospi[dates[startIdx]] ?? NaN });
  for (let i = startIdx + 1; i <= endIdx; i++) {
    const d = dates[i];
    const prev = dates[i - 1];
    // Look-ahead guard: filings dated today are acted on tomorrow, prices are today's close.
    const m = o.macro ? macroExp(d, i) : { exp: 0.9, riskOff: false };

    // exits
    for (const [c, p] of [...pos]) {
      const v = px[c]?.[i];
      if (v === null || v === undefined) {
        // delisted: prices never return
        const arr = px[c] ?? [];
        let later = false;
        for (let k = i + 1; k < arr.length; k++) if (arr[k] !== null && arr[k] !== undefined) later = true;
        if (!later && lastPx[c]) sell(c, p.shares, lastPx[c], i, "상장폐지(시세 종료) 정리");
        continue;
      }
      if (stopPct !== null && v <= p.avg * (1 - stopPct)) {
        sell(c, p.shares, v, i, `손절 -${Math.round(stopPct * 100)}%`);
        continue;
      }
      if (o.events) {
        const b = blockedBy(c, d);
        if (b && b.key !== "halt") {
          sell(c, p.shares, v, i, `공시 제외: ${b.label}`);
          continue;
        }
        if (freshBad(c, prev, d)) {
          sell(c, p.shares, v, i, "악재 공시");
          continue;
        }
      }
      const t = tech(c, i);
      if (t && t.last < t.ma20) sell(c, p.shares, v, i, "추세 이탈(20일선 아래)");
    }

    // macro de-risking: trim the weakest names until the invested share is back within the target
    let N = navAt(i);
    if (o.macro) {
      const ranked = [...pos.keys()].sort((a, b) => (tech(a, i)?.r60 ?? 0) - (tech(b, i)?.r60 ?? 0));
      for (const c of ranked) {
        if ((N - cash) / N <= m.exp + 0.05) break;
        const v = px[c]?.[i];
        if (v === null || v === undefined) continue;
        sell(c, pos.get(c)!.shares, v, i, "매크로 비중 축소");
      }
    }

    // entries
    N = navAt(i);
    const per = (N * m.exp) / slots;
    if (pos.size < slots && !m.riskOff && (N - cash) / N < m.exp - 0.02) {
      let pool = universeAt(d).filter((c) => !input.excluded[c] && !pos.has(c));
      if (o.quality) {
        const qs = qualitySet(d);
        if (qs) pool = pool.filter((c) => qs.has(c));
      }
      let qmap: Record<string, number> | undefined;
      if (o.quality) {
        const key = `${(input.universes.filter((x) => x.from <= d).pop() ?? input.universes[0]).from}|${(input.financials.filter((x) => x.from <= d).pop() ?? input.financials[0]).fy}`;
        qmap = qsCache.get(key) ?? qsCache.set(key, qScore(d)).get(key)!;
      }
      const cand: { c: string; rank: number }[] = [];
      for (const c of pool) {
        const s = soldAt.get(c);
        if (s !== undefined && i - s < cooldown) continue;
        const t = tech(c, i);
        if (!t || t.vol < MIN_VOL) continue;
        if (!(t.last > t.ma20 && t.ma20 > t.ma60 && t.r20 > 0 && t.rsi < 75)) continue;
        let ev = 0;
        if (o.events) {
          if (blockedBy(c, d)) continue;
          ev = eventScore(c, d);
          if (ev < 0) continue;
        }
        cand.push({ c, rank: t.r60 + ev / 100 + (qmap ? (qmap[c] ?? 0) / 300 : 0) });
      }
      cand.sort((a, b) => b.rank - a.rank);
      for (const x of cand) {
        if (pos.size >= slots || (navAt(i) - cash) / N >= m.exp - 0.02) break;
        buy(x.c, Math.min(per, N * 0.2), px[x.c]![i] as number, i, "추세 진입");
      }
    }
    N = navAt(i);
    nav.push({ date: d, nav: Math.round(N), cash: Math.round(cash), n: pos.size, kospi: input.kospi[d] ?? NaN });
  }
  return {
    nav,
    trades,
    avgHoldDays: holds.length ? Math.round((holds.reduce((a, b) => a + b, 0) / holds.length) * 10) / 10 : 0,
    winRate: closed ? Math.round((wins / closed) * 1000) / 10 : 0,
  };
}
