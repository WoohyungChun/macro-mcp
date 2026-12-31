// Gathers everything the backtest engine needs, on the server, so that only a
// compact report has to travel back to the chat.
//   KRX: one call per market per trading day (every listed issue in one answer)
//   DART: corp codes, annual financials, industry codes, material-event filings
//   FRED / ECOS: weekly US rates and spreads, KOSPI index, Korean base rate
import { bizExtracts, themeOf, type CollectReport } from "./biz";
import { isTheme, themeLabel, themesWith } from "./themes";
import { assignKrics, isKrics, kricsAsOf, kricsLabel, KRICS_START, type KricsAssignReport, type KricsSnap } from "./krics";
import { macroEcosDaily, macroFredWeekly } from "./macrostore";
import { mapLimit } from "@/lib/krx";
import type { EngineInput, Financials, MacroWeek, PrelimInput, StockInfo } from "./engine";
import { corpCodes, dartCalls, dartJson, resetDartCalls, setDartStop } from "./dart";
import { storeFlush, storeGet, storeSet } from "./store";
import { corpEvents, type EventStats } from "./events";

import { MARCAP_BEFORE, marcapDay, marcapLastError, marcapOldDay, setMarcapStop, type DaySnap, type Market } from "./marcap";
import { FSC_FIRST_DATE, fscDay, pack, unpack, type Packed } from "./fsc";
import { isAdjustment, isReopening } from "./reopen";
const KRX_HOSTS = ["https://data-dbg.krx.co.kr/svc/apis", "http://data-dbg.krx.co.kr/svc/apis"];
const KRX_PATH: Record<Market, string> = { KOSPI: "/sto/stk_bydd_trd", KOSDAQ: "/sto/ksq_bydd_trd" };

// ---------- KRX (compact per-day snapshots, cached per instance)
const snapCache = new Map<string, DaySnap>();
const n = (v: unknown) => {
  const x = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(x) ? x : NaN;
};

const EMPTY: DaySnap = { code: [], name: [], close: new Float64Array(0), base: new Float64Array(0), cap: new Float64Array(0) };
const isWeekend = (d: string) => {
  const w = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay();
  return w === 0 || w === 6;
};
// KRX answers 401/403 not only for a wrong key but also for a minute or so after a burst of requests (seen 2026-12-28:
// about 150 requests in under a minute). A refusal is therefore waited out before it is taken for a key problem.
const REFUSED_WAIT_MS = [5000, 20000, 40000];
async function krxDay(key: string, market: Market, date: string, emptyRetries = 1): Promise<DaySnap> {
  const ck = `${market}:${date}`;
  const hit = snapCache.get(ck);
  if (hit) return hit;
  let lastErr = "";
  let refused = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${KRX_HOSTS[attempt % 2]}${KRX_PATH[market]}?basDd=${date}`, {
        headers: { AUTH_KEY: key },
        signal: AbortSignal.timeout(25000),
      });
      if (res.status === 401 || res.status === 403) {
        if (refused < REFUSED_WAIT_MS.length) {
          await new Promise((r) => setTimeout(r, REFUSED_WAIT_MS[refused++]));
          attempt--; // does not use up a normal attempt
          continue;
        }
        await storeFlush(8000).catch(() => undefined); // keep the days already received
        throw new Error("KRX 인증 실패 또는 일시 차단: 짧은 시간에 많이 부르면 KRX가 1분쯤 막습니다. 받은 날은 저장했으니 잠시 뒤 같은 요청을 다시 보내세요. 계속 실패하면 krx_key를 확인하세요.");
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = `KRX HTTP ${res.status}`;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      const json = JSON.parse(await res.text()) as Record<string, unknown>;
      const rows = (Array.isArray(json.OutBlock_1) ? json.OutBlock_1 : []) as Record<string, string>[];
      // KRX sometimes answers a trading day with an empty list under load. Weekends are empty for real;
      // other empty days are retried, and an empty answer is never cached.
      if (!rows.length) {
        if (attempt < emptyRetries && !isWeekend(date)) {
          lastErr = "KRX 빈 응답";
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        return EMPTY;
      }
      const snap: DaySnap = {
        code: new Array(rows.length),
        name: new Array(rows.length),
        close: new Float64Array(rows.length),
        base: new Float64Array(rows.length),
        cap: new Float64Array(rows.length),
        open: new Float64Array(rows.length),
      };
      rows.forEach((r, i) => {
        const c = n(r.TDD_CLSPRC);
        const f = n(r.FLUC_RT);
        snap.code[i] = String(r.ISU_CD ?? "");
        snap.name[i] = String(r.ISU_NM ?? "");
        snap.close[i] = c > 0 ? c : NaN;
        snap.base[i] = c > 0 && Number.isFinite(f) ? c / (1 + f / 100) : NaN;
        snap.cap[i] = n(r.MKTCAP);
        const o = n(r.TDD_OPNPRC);
        snap.open![i] = o > 0 ? o : NaN;
      });
      snapCache.set(ck, snap);
      if (snapCache.size > 900) snapCache.delete(snapCache.keys().next().value as string);
      return snap;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("KRX 인증")) throw e;
      lastErr = "KRX 네트워크 오류 또는 시간 초과";
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error(`${lastErr} (${market} ${date})`);
}

// ---------- days before 공공데이터포털 starts (2020-01-02): KRX, both markets, kept in the store
// Weekdays on which the exchange was closed, 2016-09-01 – 2020-01-01 (weekdays with no KOSPI index in ECOS 802Y001).
// KRX answers a holiday and an overloaded request alike with an empty list, so only these days are taken as closed
// without asking; an empty answer for any other day is returned but never stored.
const CLOSED = new Set(
  "20160914 20160915 20160916 20161003 20161230 20170127 20170130 20170301 20170501 20170503 20170505 20170509 20170606 20170815 20171002 20171003 20171004 20171005 20171006 20171009 20171225 20171229 20180101 20180215 20180216 20180301 20180501 20180507 20180522 20180606 20180613 20180815 20180924 20180925 20180926 20181003 20181009 20181225 20181231 20190101 20190204 20190205 20190206 20190301 20190501 20190506 20190606 20190815 20190912 20190913 20191003 20191009 20191225 20191231 20200101".split(" ")
);
type BothMarkets = Record<Market, DaySnap>;
const oldCache = new Map<string, BothMarkets>();
const oldInflight = new Map<string, Promise<BothMarkets>>();
// New old days are asked for one at a time (two requests, one per market) with a gap, to stay under the burst limit.
const OLD_GAP_MS = 700;
let oldSlot = 0;
async function paceOld() {
  const now = Date.now();
  const at = Math.max(now, oldSlot);
  oldSlot = at + OLD_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
export function krxOldDay(key: string, date: string, emptyRetries = 1): Promise<BothMarkets> {
  if (CLOSED.has(date) || isWeekend(date)) return Promise.resolve({ KOSPI: EMPTY, KOSDAQ: EMPTY });
  if (date < MARCAP_BEFORE) return marcapOldDay(date);
  const hit = oldCache.get(date);
  if (hit) return Promise.resolve(hit);
  const busy = oldInflight.get(date);
  if (busy) return busy;
  const p = (async () => {
    const bucket = `krx1/${date.slice(0, 6)}`;
    const stored = await storeGet<{ K: Packed; Q: Packed }>(bucket, date);
    let day: BothMarkets;
    if (stored) day = { KOSPI: unpack(stored.K), KOSDAQ: unpack(stored.Q) };
    else {
      await paceOld();
      const ask = (m: Market, r: number) => krxDay(key, m, date, r);
      const [k, q] = await Promise.all([ask("KOSPI", emptyRetries), ask("KOSDAQ", emptyRetries)]);
      // One market filled and the other empty is a KRX hiccup, not a holiday: ask again.
      day = { KOSPI: !k.code.length && q.code.length ? await ask("KOSPI", 3) : k, KOSDAQ: !q.code.length && k.code.length ? await ask("KOSDAQ", 3) : q };
      if (!day.KOSPI.code.length || !day.KOSDAQ.code.length) return day;
      void storeSet(bucket, date, { K: pack(day.KOSPI), Q: pack(day.KOSDAQ) });
    }
    oldCache.set(date, day);
    if (oldCache.size > 450) oldCache.delete(oldCache.keys().next().value as string);
    return day;
  })().finally(() => oldInflight.delete(date));
  oldInflight.set(date, p);
  return p;
}

// ---------- price source
//   auto   : 공공데이터포털 (fsc_key) for 2020-01-02 onward, KRX for earlier days (stored) and for recent days it has not published yet
//            and for everything when no fsc_key is given; days before 2016-11-01 come from the marcap dataset (stored)
//   fsc    : 공공데이터포털 only;  krx : KRX only;  marcap : the marcap GitHub dataset for every day
export type PriceSource = "auto" | "fsc" | "krx" | "marcap";
const srcCount = { fsc: 0, marcap: 0, krx: 0, holiday: 0 };
const daysAgo = (d: string) => (Date.now() - Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))) / 86400000;
export async function daySnap(keys: { krx: string; fsc?: string }, market: Market, date: string, src: PriceSource, emptyRetries = 1): Promise<DaySnap> {
  if ((src === "auto" || src === "fsc") && keys.fsc && date >= FSC_FIRST_DATE) {
    const f = await fscDay(keys.fsc, date);
    if (f !== "empty") {
      srcCount.fsc++;
      return f[market];
    }
    // Not published yet (it appears the next business day after 1 PM): ask KRX. Older empty days are holidays.
    if (src === "fsc" || daysAgo(date) > 6) {
      srcCount.holiday++;
      return EMPTY;
    }
  } else if (src === "auto" && date < FSC_FIRST_DATE) {
    const s = (await krxOldDay(keys.krx, date, emptyRetries))[market];
    if (!s.code.length) srcCount.holiday++;
    else if (date < MARCAP_BEFORE) srcCount.marcap++;
    else srcCount.krx++;
    return s;
  } else if (src === "fsc") {
    throw new Error(keys.fsc ? `공공데이터포털 시세는 ${FSC_FIRST_DATE}부터 있습니다.` : "price_source=fsc에는 커넥터 URL의 fsc_key가 필요합니다.");
  }
  if (src === "marcap") {
    const m = await marcapDay(market, date);
    if (m === "holiday") {
      srcCount.holiday++;
      return EMPTY;
    }
    if (m !== "missing") {
      srcCount.marcap++;
      return m;
    }
    throw new Error(`marcap 데이터를 받지 못했습니다: ${marcapLastError || date}`);
  }
  srcCount.krx++;
  return krxDay(keys.krx, market, date, emptyRetries);
}

export function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(+from.slice(0, 4), +from.slice(4, 6) - 1, +from.slice(6, 8)));
  const end = Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6, 8));
  while (d.getTime() <= end) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(ymd(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
function ymd(d: Date) {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}
export function shiftDays(s: string, days: number) {
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + days);
  return ymd(d);
}

// One periodic report for many companies. Income-statement values are year-to-date
// (cumulative) figures; balance-sheet values are at the period end.
interface RawReport {
  rev: number;
  revP: number; // same period last year (YTD)
  op: number;
  opP: number;
  ni: number;
  niP: number;
  equity: number;
  liab: number;
}
const repCache = new Map<string, RawReport | null>();
let finSkipped = 0; // companies whose report could not be fetched in this run (DART error)
async function periodicReport(
  key: string,
  corps: { code: string; corp: string }[],
  year: number,
  reprt: "11011" | "11012" | "11013" | "11014"
): Promise<Record<string, RawReport>> {
  const out: Record<string, RawReport> = {};
  // Per-company store, so a run whose universe differs from an earlier run's (other dates, a multi-year window)
  // still reuses every company already read. Kept only once the report is long past its filing deadline.
  const deadline = { "11013": `${year}0515`, "11012": `${year}0814`, "11014": `${year}1114`, "11011": `${year + 1}0331` }[reprt];
  const final = daysAgo(deadline) > 90;
  const bucketName = `dart/fincorp/${year}_${reprt}`;
  const todo: { code: string; corp: string }[] = [];
  for (const c of corps) {
    const ck = `${year}:${reprt}:${c.corp}`;
    if (repCache.has(ck)) {
      const hit = repCache.get(ck);
      if (hit) out[c.code] = hit;
      continue;
    }
    if (final) {
      const stored = await storeGet<RawReport>(bucketName, c.corp);
      if (stored) {
        repCache.set(ck, stored);
        out[c.code] = stored;
        continue;
      }
    }
    todo.push(c);
  }
  const batches: { code: string; corp: string }[][] = [];
  for (let i = 0; i < todo.length; i += 50) batches.push(todo.slice(i, i + 50));
  await mapLimit(batches, 3, async (batch) => {
    let obj: Record<string, unknown>;
    try {
      obj = await dartJson("fnlttMultiAcnt.json", { corp_code: batch.map((b) => b.corp).join(","), bsns_year: String(year), reprt_code: reprt }, key);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("DART 인증")) throw e;
      finSkipped += batch.length; // not marked as missing: the run stops and a rerun asks again
      return;
    }
    const list = (obj.list ?? []) as Record<string, string>[];
    const byCorp = new Map<string, Record<string, string>[]>();
    for (const r of list) {
      const k = r.corp_code || batch.find((b) => b.code === r.stock_code)?.corp || "";
      if (!byCorp.has(k)) byCorp.set(k, []);
      byCorp.get(k)!.push(r);
    }
    const annual = reprt === "11011";
    const firstQ = reprt === "11013";
    for (const b of batch) {
      const rows = byCorp.get(b.corp) ?? [];
      const cfs = rows.filter((r) => r.fs_div === "CFS");
      const use = cfs.length ? cfs : rows.filter((r) => r.fs_div === "OFS");
      const find = (re: RegExp) => use.find((r) => re.test(String(r.account_nm ?? "").replace(/\s/g, "")));
      // Year-to-date amount: the annual report and Q1 report amounts are already cumulative;
      // half-year and Q3 reports carry the cumulative figure in *_add_amount.
      const ytd = (r: Record<string, string> | undefined, prior: boolean): number => {
        if (!r) return NaN;
        if (annual || firstQ) return n(prior ? r.frmtrm_amount : r.thstrm_amount);
        return n(prior ? r.frmtrm_add_amount : r.thstrm_add_amount);
      };
      const rev = find(/^(매출액|수익\(매출액\)|영업수익|매출)$/);
      const op = find(/^영업이익/);
      const ni = find(/^당기순이익/);
      const eq = find(/^자본총계$/);
      const li = find(/^부채총계$/);
      const rec: RawReport = {
        rev: ytd(rev, false),
        revP: ytd(rev, true),
        op: ytd(op, false),
        opP: ytd(op, true),
        ni: ytd(ni, false),
        niP: ytd(ni, true),
        equity: n(eq?.thstrm_amount),
        liab: n(li?.thstrm_amount),
      };
      const ok = Number.isFinite(rec.rev) && Number.isFinite(rec.op) && Number.isFinite(rec.ni) && Number.isFinite(rec.equity);
      repCache.set(`${year}:${reprt}:${b.corp}`, ok ? rec : null);
      if (ok) out[b.code] = rec;
      if (ok && final) void storeSet(bucketName, b.corp, rec);
    }
  });
  return out;
}

type Rep = "11011" | "11012" | "11013" | "11014";
interface FinPeriod {
  label: string;
  from: string; // first decision date the report may be used (day after the filing deadline)
  year: number;
  rep: Rep;
}
// Filing deadlines: annual by 3/31, Q1 by 5/15, half-year by 8/14, Q3 by 11/14.
function finSchedule(start: string, end: string): FinPeriod[] {
  const out: FinPeriod[] = [];
  const y0 = +start.slice(0, 4);
  for (let y = y0 - 1; y <= +end.slice(0, 4); y++) {
    out.push({ label: `${y - 1} 연간`, from: `${y}0401`, year: y - 1, rep: "11011" });
    out.push({ label: `${y} 1분기`, from: `${y}0516`, year: y, rep: "11013" });
    out.push({ label: `${y} 반기`, from: `${y}0815`, year: y, rep: "11012" });
    out.push({ label: `${y} 3분기`, from: `${y}1115`, year: y, rep: "11014" });
  }
  // keep the last period available at the start, and every period that begins before the end
  const before = out.filter((p) => p.from <= start);
  const first = before[before.length - 1];
  return [first, ...out.filter((p) => p.from > start && p.from <= end)];
}

// Trailing-twelve-month figures from a YTD report: YTD + last annual - last year's same YTD.
function toFinancials(r: RawReport, prevAnnual: RawReport | undefined, annual: boolean): Financials | null {
  const growth = (cur: number, prev: number, isOp: boolean) =>
    prev > 0 ? (cur / prev - 1) * 100 : isOp ? (cur > 0 ? 100 : -100) : 0;
  if (annual) {
    return { rev: r.rev, revPrev: r.revP, op: r.op, opPrev: r.opP, ni: r.ni, equity: r.equity, liab: r.liab, gRev: growth(r.rev, r.revP, false), gOp: growth(r.op, r.opP, true) };
  }
  if (!prevAnnual || ![r.revP, r.opP, r.niP].every(Number.isFinite)) return null;
  const ttm = (cur: number, curP: number, ann: number) => cur + ann - curP;
  return {
    rev: ttm(r.rev, r.revP, prevAnnual.rev),
    revPrev: NaN,
    op: ttm(r.op, r.opP, prevAnnual.op),
    opPrev: NaN,
    ni: ttm(r.ni, r.niP, prevAnnual.ni),
    equity: r.equity,
    liab: r.liab,
    gRev: growth(r.rev, r.revP, false),
    gOp: growth(r.op, r.opP, true),
  };
}

const K_REP: Record<number, Rep> = { 1: "11013", 2: "11012", 3: "11014", 4: "11011" };
const REP_K: Record<Rep, number> = { "11013": 1, "11012": 2, "11014": 3, "11011": 4 };
const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
// Quarterly operating profit and growth as known once report (Y, K) is filed (K: 1 = Q1, 2 = half, 3 = Q3, 4 = annual).
// A quarter = YTD of its report minus YTD of the report before it; a year-earlier YTD can also come from the prior-year
// column of a later report, but only from reports already filed at (Y, K).
export function quarterly(reports: Map<string, Record<string, RawReport>>, code: string, Y: number, K: number) {
  const filed = (y: number, k: number) => y < Y || (y === Y && k <= K);
  const cum = (field: "rev" | "op", y: number, k: number): number => {
    if (k === 0) return 0;
    if (filed(y, k)) {
      const r = reports.get(`${y}:${K_REP[k]}`)?.[code];
      if (r && Number.isFinite(r[field])) return r[field];
    }
    if (filed(y + 1, k)) {
      const r = reports.get(`${y + 1}:${K_REP[k]}`)?.[code];
      const v = r?.[field === "rev" ? "revP" : "opP"];
      if (v !== undefined && Number.isFinite(v)) return v;
    }
    return NaN;
  };
  const q = (field: "rev" | "op", y: number, k: number) => cum(field, y, k) - cum(field, y, k - 1);
  const last4: [number, number][] = [];
  for (let i = 0, y = Y, k = K; i < 4; i++) {
    last4.push([y, k]);
    k--;
    if (k === 0) { k = 4; y--; }
  }
  const qOp = last4.map(([y, k]) => q("op", y, k));
  const qOpLY = q("op", Y - 1, K);
  const gr = (cur: number, prev: number, isOp: boolean) =>
    !Number.isFinite(cur) || !Number.isFinite(prev) ? NaN : prev > 0 ? (cur / prev - 1) * 100 : isOp ? (cur > 0 ? 100 : -100) : 0;
  const gR = last4.map(([y, k]) => gr(q("rev", y, k), q("rev", y - 1, k), false)).filter(Number.isFinite);
  const gO = last4.map(([y, k]) => gr(q("op", y, k), q("op", y - 1, k), true)).filter(Number.isFinite).map((x) => Math.max(-100, Math.min(200, x)));
  return {
    qOp,
    qOpLY,
    gRevQ: gR.length === 4 ? median(gR) : NaN,
    gOpQ: gO.length === 4 ? median(gO) : NaN,
  };
}

async function quarterlyFinancials(key: string, corps: { code: string; corp: string }[], start: string, end: string) {
  const sched = finSchedule(start, end);
  const need = new Map<string, { year: number; rep: Rep }>();
  for (const p of sched) {
    need.set(`${p.year}:${p.rep}`, { year: p.year, rep: p.rep });
    if (p.rep !== "11011") need.set(`${p.year - 1}:11011`, { year: p.year - 1, rep: "11011" });
    // quarterly figures for the earnings-quality checks: every report of this year up to this one, and all of last year
    const K = REP_K[p.rep];
    for (let k = 1; k <= 4; k++) {
      need.set(`${p.year - 1}:${K_REP[k]}`, { year: p.year - 1, rep: K_REP[k] });
      if (k <= K) need.set(`${p.year}:${K_REP[k]}`, { year: p.year, rep: K_REP[k] });
    }
  }
  const keys = [...need.keys()];
  const got = await mapLimit(keys, 2, (k) => periodicReport(key, corps, need.get(k)!.year, need.get(k)!.rep));
  const reports = new Map(keys.map((k, i) => [k, got[i]]));
  const periods: { fy: string; from: string; data: Record<string, Financials> }[] = [];
  const missing: Record<string, string[]> = {};
  const carried: Record<string, number> = {};
  let prev: Record<string, Financials> = {};
  for (const p of sched) {
    const cur = reports.get(`${p.year}:${p.rep}`) ?? {};
    const ann = reports.get(`${p.year - 1}:11011`) ?? {};
    const data: Record<string, Financials> = {};
    let c = 0;
    const miss: string[] = [];
    for (const { code } of corps) {
      const r = cur[code];
      const f = r ? toFinancials(r, ann[code], p.rep === "11011") : null;
      if (f) {
        Object.assign(f, quarterly(reports, code, p.year, REP_K[p.rep]));
        data[code] = f;
      }
      else if (prev[code]) {
        data[code] = prev[code]; // report not filed yet or incomplete: keep the last known figures
        c++;
      } else miss.push(code);
    }
    periods.push({ fy: p.label, from: periods.length ? p.from : "00000000", data });
    missing[p.label] = miss;
    carried[p.label] = c;
    prev = data;
  }
  return { periods, missing, carried };
}

const sectorCache = new Map<string, string>();
export async function sectors(key: string, corps: { code: string; corp: string }[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await mapLimit(corps, 8, async (c) => {
    let s = sectorCache.get(c.corp);
    if (!s) {
      try {
        const obj = await dartJson("company.json", { corp_code: c.corp }, key);
        const ind = String(obj.induty_code ?? "").trim();
        s = ind || "?"; // full KSIC code as DART gives it (3-5 digits); callers cut it to the level they need
      } catch {
        s = "?";
      }
      sectorCache.set(c.corp, s);
    }
    out[c.code] = s;
  });
  return out;
}

const KSIC: Record<string, string> = {
  "261": "반도체", "262": "전자부품", "263": "컴퓨터", "264": "통신·영상기기", "265": "의료·정밀기기", "266": "기록매체",
  "211": "의약원료", "212": "의약품", "213": "의료용품", "201": "기초화학", "202": "합성수지·화학", "203": "비료",
  "204": "기타화학", "205": "화학섬유", "221": "고무", "222": "플라스틱", "241": "1차 철강", "242": "비철금속",
  "281": "전동기·발전기", "282": "배터리", "283": "전선", "284": "전구·조명", "285": "가정용 기기", "289": "기타 전기장비",
  "291": "일반 기계", "292": "특수 기계", "301": "자동차", "302": "차체", "303": "자동차 부품", "311": "선박",
  "313": "항공기", "319": "기타 운송장비", "252": "무기", "582": "소프트웨어", "620": "IT 서비스", "631": "데이터·포털",
  "612": "통신", "351": "전력", "352": "가스", "411": "건물건설", "412": "토목건설", "421": "기반조성", "461": "도매",
  "464": "도매(가정용품)", "465": "도매(기계)", "466": "도매(기타)", "471": "종합소매", "501": "해운", "512": "항공운송",
  "529": "운송서비스", "591": "영상제작", "592": "음악", "701": "연구개발", "715": "지주회사", "649": "기타 금융",
  "641": "은행", "651": "보험", "661": "금융지원", "105": "유가공", "107": "기타 식품", "108": "사료", "112": "담배",
  "110": "음료", "204A": "화장품", "120": "담배", "192": "석유정제", "191": "코크스", "239": "비금속광물",
};
export const sectorLabel = (s: string) =>
  isTheme(s) ? themeLabel(s) : isKrics(s) ? kricsLabel(s) : s.startsWith("D4:") ? `${KSIC[s.slice(3, 6)] ?? "업종"} ${s.slice(3)}` : KSIC[s] ?? `업종 ${s}`;

// Holding companies are left out before scoring (POSCO홀딩스 stays, as in earlier runs).
const HOLDCO = new Set([
  "SK스퀘어", "삼성물산", "HD한국조선해양", "SK", "HD현대", "두산", "LG", "GS", "CJ", "LS", "한화", "한진칼", "코오롱",
  "효성", "한국앤컴퍼니", "한미사이언스", "대웅", "SK디스커버리", "동원산업", "삼성에피스홀딩스", "에코프로", "HL홀딩스",
]);
function holdcoReason(name: string): string | null {
  if (HOLDCO.has(name)) return "지주회사";
  if (/홀딩스|지주/.test(name) && name !== "POSCO홀딩스") return "지주회사";
  return null;
}

// Universe dates before the KRX store starts (2016-11): the names above are judged as of today, but several were
// operating companies then, and listed closed-end funds of the early 2000s sit among the common stocks.
const HOLDCO_SINCE: Record<string, string> = {
  SK: "20070701", CJ: "20070901", LS: "20080701", 두산: "20090101", 코오롱: "20100101", 한미사이언스: "20100701",
  삼성물산: "20150901", 효성: "20180601", 동원산업: "20221101",
};
const oldHoldco = (name: string, date: string) => (HOLDCO_SINCE[name] && date < HOLDCO_SINCE[name] ? null : holdcoReason(name));
const OLD_FUND = /\d\s?호$|MF$|펀드|뮤추얼|채권$|기금$|^마이다스|^코크렙|^교보메리츠$/;
const notCompany = (name: string, date: string) =>
  date < MARCAP_BEFORE ? /스팩|리츠/.test(name.replace("메리츠", "")) || name === "맥쿼리인프라" || OLD_FUND.test(name) : /스팩|리츠|인프라/.test(name);

// ---------- assemble
export interface BuildOptions {
  start: string;
  end: string;
  universeDates: string[];
  dartStopMs?: number; // stop DART requests this long after the run starts (default 165 s)
  kospiN: number;
  kosdaqN: number;
  krxParallel?: number;
  eventBudgetMs?: number;
  priceSource?: PriceSource;
  prelim?: boolean; // also read preliminary earnings filings
  krics?: boolean; // also give every stock its KRX industry group (KRICS) from the KRX index site
  themes?: boolean; // also give every stock its business theme from its annual reports (사업의 내용)
  themeBudgetMs?: number; // time allowed for downloading annual reports that are not stored yet
  themePatch?: Record<string, Record<string, number | string>>; // changes to the theme dictionary
  lookbackDays?: number; // calendar days of prices loaded before start (default 200; longer for 12-month signals)
  dart?: "full" | "sector" | "none"; // DART data to load: everything (default), industry codes only, or nothing
}
// Weeks in the backtest period whose US signals (10Y jump, HY spread, 2s10s inversion) could be judged.
// FRED publishes the ICE BofA HY spread for about the last 3 years only, so older weeks have no HY value:
// that one signal stays off there, the others (10-year, curve, base-rate hike, KOSPI -20%) are judged on their own data.
export interface MacroCoverage {
  weeks: number; // weekly observations of DGS10 inside start..end
  used: number; // of those, weeks with all three US series
  firstUsed: string | null; // first week with all three inside start..end
  hyFrom: string | null; // first HY spread value FRED returned for the request
  missing: { name: string; weeks: number }[]; // US signals with no value for some weeks inside start..end
}
export interface BuildReport {
  timings: Record<string, number>;
  universes: { date: string; kospi: number; kosdaq: number; holdco: number; added?: string[]; removed?: string[] }[];
  corporateActions: { name: string; date: string; ratio: number }[];
  reopenings: { name: string; date: string; change: number }[]; // after a long halt: a real move (%), not adjusted
  missingFinancials: Record<string, string[]>;
  carriedFinancials: Record<string, number>;
  filings: number;
  eventStats: EventStats;
  hikes: string[];
  macroCoverage: MacroCoverage;
  krics?: KricsAssignReport;
  themes?: { reports: CollectReport[]; matched: number; unmatched: number; byTheme: Record<string, number> };
}

export async function buildInput(keys: { krx: string; dart: string; ecos: string; fred: string; fsc?: string }, o: BuildOptions) {
  try {
    return await buildInputInner(keys, o);
  } finally {
    setMarcapStop(Infinity);
    setDartStop(Infinity); // other tools on this server instance (dart_events, ...) keep no limit
  }
}

async function buildInputInner(keys: { krx: string; dart: string; ecos: string; fred: string; fsc?: string }, o: BuildOptions) {
  const t0 = Date.now();
  resetDartCalls();
  finSkipped = 0;
  // The server stops a tool run at about 230 s; stop asking DART at 165 s so what was fetched can be stored.
  setDartStop(t0 + (o.dartStopMs ?? 165000));
  setMarcapStop(t0 + 110000); // the same for year files of old prices
  const src: PriceSource = o.priceSource ?? "auto";
  srcCount.fsc = srcCount.marcap = srcCount.krx = srcCount.holiday = 0;
  const timings: Record<string, number> = {};
  const lap = (k: string, since: number) => (timings[k] = Math.round((Date.now() - since) / 100) / 10);

  // 1) universes from market cap on each universe date
  const stocks: Record<string, StockInfo> = {};
  const universes: EngineInput["universes"] = [];
  const uniReport: BuildReport["universes"] = [];
  const excluded: Record<string, string> = {};
  let prev: string[] | null = null;
  for (const ud of o.universeDates) {
    const caps: Record<string, number> = {};
    const nameOn: Record<string, string> = {};
    const pick = async (m: Market, topN: number) => {
      const s = await daySnap(keys, m, ud, src, 3);
      if (!s.code.length) throw new Error(`${ud}은 ${m} 거래일이 아닙니다. 유니버스 기준일을 거래일로 지정하세요.`);
      const idx = s.code
        .map((c, i) => i)
        .filter((i) => /^[0-9A-Z]{5}0$/.test(s.code[i]) && !notCompany(s.name[i], ud) && s.cap[i] > 0)
        .sort((a, b) => s.cap[b] - s.cap[a])
        .slice(0, topN);
      for (const i of idx) stocks[s.code[i]] ??= { code: s.code[i], name: s.name[i], market: m, sector: "?" };
      for (const i of idx) {
        caps[s.code[i]] = s.cap[i];
        nameOn[s.code[i]] = s.name[i];
      }
      return idx.map((i) => s.code[i]);
    };
    const codes = [...(await pick("KOSPI", o.kospiN)), ...(await pick("KOSDAQ", o.kosdaqN))];
    let hc = 0;
    const old = ud < MARCAP_BEFORE;
    const kept: string[] = [];
    for (const c of codes) {
      const why = old ? oldHoldco(nameOn[c], ud) : holdcoReason(stocks[c].name);
      if (!why) kept.push(c);
      else {
        // before 2016-11 the exclusion holds for this universe date only (a company can become a holding company later)
        if (!old) excluded[c] = why;
        hc++;
      }
    }
    universes.push({ from: shiftDays(ud, 1), codes: old ? kept : codes, caps, date: ud });
    uniReport.push({
      date: ud,
      kospi: o.kospiN,
      kosdaq: o.kosdaqN,
      holdco: hc,
      added: prev ? codes.filter((c) => !prev!.includes(c)).map((c) => stocks[c].name) : undefined,
      removed: prev ? prev.filter((c) => !codes.includes(c)).map((c) => stocks[c].name) : undefined,
    });
    prev = codes;
  }
  universes[0].from = "00000000";
  const allCodes = Object.keys(stocks);
  lap("universe", t0);

  // 2)-4) prices, DART and macro are independent, so they run at the same time
  // ~135 trading days back: 6-month sector momentum and 120-day clusters; days before 2020-01-02 come from KRX
  const wantLook = shiftDays(o.start, -(o.lookbackDays ?? 200));
  const lookStart = src === "fsc" && wantLook < FSC_FIRST_DATE && o.start >= FSC_FIRST_DATE ? FSC_FIRST_DATE : wantLook;
  const pricesStage = async () => {
    // 2) prices for every weekday from the lookback start (holidays come back empty)
    const t1 = Date.now();
    const days = weekdays(lookStart, o.end);
    const jobs = days.flatMap((d) => (["KOSPI", "KOSDAQ"] as Market[]).map((m) => ({ d, m })));
    const snaps = await mapLimit(jobs, keys.fsc && src !== "krx" ? 6 : o.krxParallel ?? 24, (j) => daySnap(keys, j.m, j.d, src));
    // A day with one market filled and the other empty is a KRX hiccup, not a holiday: ask again.
    const filled = new Set(jobs.filter((_, i) => snaps[i].code.length).map((j) => j.d));
    const redo = jobs.map((j, i) => i).filter((i) => !snaps[i].code.length && filled.has(jobs[i].d));
    const again = await mapLimit(redo, 4, (i) => krxDay(keys.krx, jobs[i].m, jobs[i].d, 4));
    redo.forEach((i, k) => (snaps[i] = again[k]));
    const byDay = new Map<string, DaySnap[]>();
    jobs.forEach((j, i) => {
      if (!snaps[i].code.length) return;
      if (!byDay.has(j.d)) byDay.set(j.d, []);
      byDay.get(j.d)!.push(snaps[i]);
    });
    const dates = [...byDay.keys()].sort();
    const want = new Set(allCodes);
    const close: Record<string, (number | null)[]> = {};
    const base: Record<string, (number | null)[]> = {};
    const open: Record<string, (number | null)[]> = {};
    for (const c of allCodes) {
      close[c] = new Array(dates.length).fill(null);
      base[c] = new Array(dates.length).fill(null);
      open[c] = new Array(dates.length).fill(null);
    }
    dates.forEach((d, di) => {
      for (const s of byDay.get(d)!) {
        for (let i = 0; i < s.code.length; i++) {
          const c = s.code[i];
          if (!want.has(c)) continue;
          if (Number.isFinite(s.close[i])) close[c][di] = s.close[i];
          if (Number.isFinite(s.base[i])) base[c][di] = s.base[i];
          if (s.open && Number.isFinite(s.open[i]) && s.open[i] > 0) open[c][di] = s.open[i];
        }
      }
    });
    // Split / bonus-issue adjustment: on an ex-date KRX measures the day's change
    // from an adjusted reference price, so base/previous close gives the factor.
    const px: Record<string, (number | null)[]> = {};
    const po: Record<string, (number | null)[]> = {};
    const corporateActions: BuildReport["corporateActions"] = [];
    const reopenings: BuildReport["reopenings"] = [];
    const sharesOn = (c: string, i: number): number => {
      for (const s of byDay.get(dates[i])!) {
        const k = s.code.indexOf(c);
        if (k >= 0) return s.cap[k] / s.close[k];
      }
      return NaN;
    };
    // The gap at index `next` (previous price at index t) is a reopening after a long halt, not a split.
    const reopened = (c: string, t: number, next: number, ratio: number): boolean => {
      let h = t + 1;
      while (h > 0 && close[c][h - 1] !== null && open[c][h - 1] === null) h--; // first day of the halt
      const haltDays = t - h + 1;
      if (haltDays < 1) return false;
      const before = h > 0 && close[c][h - 1] !== null ? h - 1 : h;
      return isReopening({ ratio, base: base[c][next] as number, open: open[c][next], haltDays, shares: sharesOn(c, next) / sharesOn(c, before) });
    };
    for (const c of allCodes) {
      const cl = close[c];
      const adj: (number | null)[] = new Array(dates.length).fill(null);
      const adjO: (number | null)[] = new Array(dates.length).fill(null);
      let factor = 1;
      let next: number | null = null; // index of the next later trading day with a price
      for (let t = dates.length - 1; t >= 0; t--) {
        if (cl[t] === null) continue;
        if (next !== null) {
          const b = base[c][next];
          const ratio = b !== null ? b / (cl[t] as number) : 1;
          if (isAdjustment(ratio, () => sharesOn(c, next as number) / sharesOn(c, t), dates[next] < "20180101")) {
            if (reopened(c, t, next, ratio)) reopenings.push({ name: stocks[c].name, date: dates[next], change: Math.round((ratio - 1) * 1000) / 10 });
            else {
              factor *= ratio;
              if (dates[next] >= lookStart) corporateActions.push({ name: stocks[c].name, date: dates[next], ratio: Math.round(ratio * 10000) / 10000 });
            }
          }
        }
        adj[t] = (cl[t] as number) * factor;
        if (open[c][t] !== null) adjO[t] = (open[c][t] as number) * factor;
        next = t;
      }
      px[c] = adj;
      po[c] = adjO;
    }
    lap("prices", t1);
    return { dates, px, po, corporateActions, reopenings };

};
  const dartStage = async () => {
    // 3) DART: corp codes, financials, sectors, filings
    const t2 = Date.now();
    const mode = o.dart ?? "full";
    const none = { fin: { periods: [] as EngineInput["financials"], missing: {} as Record<string, string[]>, carried: {} as Record<string, number> }, events: [] as EngineInput["events"], eventStats: { listed: 0, kept: 0, holderChecked: 0, contractChecked: 0, contractUnknown: 0, contractSkipped: 0, byKey: {} } as EventStats, prelims: [] as PrelimInput[] };
    if (mode === "none") {
      lap("dart", t2);
      return { ...none, sec: {} as Record<string, string> };
    }
    const cmap = await corpCodes(keys.dart);
    const corps = allCodes.filter((c) => cmap.has(c)).map((c) => ({ code: c, corp: cmap.get(c)! }));
    if (mode === "sector") {
      const sec = await sectors(keys.dart, corps);
      lap("dart", t2);
      return { ...none, sec };
    }
    const [fin, sec, ev] = await Promise.all([
      quarterlyFinancials(keys.dart, corps, o.start, o.end),
      sectors(keys.dart, corps),
      corpEvents(keys.dart, corps, shiftDays(o.start, -200), o.end, o.eventBudgetMs ?? 100000, !!o.prelim),
    ]);
    lap("dart", t2);
    if (finSkipped > 0) {
      const n = finSkipped;
      finSkipped = 0;
      await storeFlush(25000).catch(() => undefined);
      throw new Error(
        `재무제표를 아직 다 받지 못했습니다: 회사·보고서 ${n}건 남음(DART 응답 지연). 받은 만큼은 저장소에 저장했으니 같은 설정으로 다시 실행하면 남은 것만 이어서 받습니다. 재무가 빠진 결과를 내지 않으려고 이번 계산은 멈췄습니다.`
      );
    }
    if ((ev.stats.listSkipped ?? 0) > 0) {
      // Never score with filings missing: keep what was fetched and ask for another run.
      await storeFlush(25000).catch(() => undefined);
      throw new Error(
        `공시 목록을 아직 다 받지 못했습니다: 회사·연도 ${ev.stats.listJobs ?? 0}건 중 ${ev.stats.listSkipped}건 남음(시간 제한 또는 DART 오류). 받은 만큼은 저장소에 저장했으니 같은 설정으로 다시 실행하면 남은 것만 이어서 받습니다. 공시가 빠진 결과를 내지 않으려고 이번 계산은 멈췄습니다.`
      );
    }
    return { fin, sec, events: ev.events, eventStats: ev.stats, prelims: ev.prelims };

};
  const macroStage = async () => {
    // 4) macro
    const t3 = Date.now();
    const iso = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    const fe = iso(o.end);
    const [dgs, hy, curve, kospiRows, rateRows] = await Promise.all([
      macroFredWeekly(keys.fred, "DGS10", shiftDays(o.start, -120), o.end),
      macroFredWeekly(keys.fred, "BAMLH0A0HYM2", shiftDays(o.start, -120), o.end),
      macroFredWeekly(keys.fred, "T10Y2Y", shiftDays(o.start, -120), o.end),
      macroEcosDaily(keys.ecos, "802Y001", "0001000", "KOSPI", lookStart, o.end),
      macroEcosDaily(keys.ecos, "722Y001", "0101000", "기준금리", shiftDays(o.start, -200), o.end),
    ]);
    const mapF = (a: { date: string; value: string }[]) => new Map(a.map((x) => [x.date, Number(x.value)]));
    const H = mapF(hy);
    const C = mapF(curve);
    const macro: MacroWeek[] = dgs.map((x) => ({ weekEnd: x.date, dgs10: Number(x.value), hy: H.get(x.date) ?? NaN, t10y2y: C.get(x.date) ?? NaN }));
    const inPeriod = dgs.filter((x) => x.date >= iso(o.start) && x.date <= fe);
    const usedIn = inPeriod.filter((x) => H.has(x.date) && C.has(x.date));
    const lack = (name: string, m: Map<string, number>) => ({ name, weeks: inPeriod.filter((x) => !m.has(x.date)).length });
    const missing = [lack("하이일드 스프레드", H), lack("장단기 역전", C)].filter((x) => x.weeks > 0);
    const macroCoverage: MacroCoverage = {
      weeks: inPeriod.length,
      used: usedIn.length,
      firstUsed: usedIn[0]?.date ?? null,
      hyFrom: hy.find((x) => Number.isFinite(Number(x.value)))?.date ?? null,
      missing,
    };
    const kospi: Record<string, number> = {};
    for (const r of kospiRows) if (r.TIME && r.DATA_VALUE) kospi[String(r.TIME)] = Number(r.DATA_VALUE);
    const hikes: string[] = [];
    let last = NaN;
    for (const r of rateRows) {
      const v = Number(r.DATA_VALUE);
      if (Number.isFinite(last) && v > last) hikes.push(String(r.TIME));
      if (Number.isFinite(v)) last = v;
    }
    lap("macro", t3);
    return { macro, kospi, hikes, macroCoverage };
};
  const kricsStage = async () => {
    // 5) KRICS membership: on the last day and on each universe date (earlier dates use the first published day)
    if (!o.krics) return [] as KricsSnap[];
    const t4 = Date.now();
    const want = [...new Set([o.end, ...o.universeDates].map((d) => (d < KRICS_START ? KRICS_START : d)))];
    const snaps = await Promise.all(want.map((d) => kricsAsOf(d)));
    lap("krics", t4);
    return snaps;
  };
  const [P, Dd, Mm, Ks] = await Promise.all([pricesStage(), dartStage(), macroStage(), kricsStage()]);
  const { dates, px, po, corporateActions, reopenings } = P;
  const { fin, sec, events, eventStats, prelims } = Dd;
  const { macro, kospi, hikes, macroCoverage } = Mm;
  // Every day the KOSPI index traded must have KRX prices; otherwise the run would silently skip days.
  const have = new Set(dates);
  const missingDays = Object.keys(kospi).filter((d) => d >= dates[0] && d <= o.end && !have.has(d) && !isWeekend(d)); // ECOS repeats the index on some Saturdays of 1999-2000
  if (missingDays.length)
    throw new Error(
      `KRX가 거래일 ${missingDays.length}일의 시세를 비워 보냈습니다(${missingDays.slice(0, 8).join(", ")}${missingDays.length > 8 ? " …" : ""}). KRX 쪽 일시 장애로 보입니다. 잠시 뒤 다시 실행하세요.`
    );
  for (const c of allCodes) {
    const full = sec[c] ?? "?";
    stocks[c].sector = full === "?" ? "?" : full.slice(0, 3);
    stocks[c].sector4 = full === "?" ? "?" : full.length >= 4 ? `D4:${full.slice(0, 4)}` : `D4:${full}`;
  }
  const kricsReport = o.krics ? assignKrics(stocks, Ks) : undefined;
  let themeReport: BuildReport["themes"];
  if (o.themes) {
    const t5 = Date.now();
    const cmap = await corpCodes(keys.dart);
    const thd = themesWith(o.themePatch);
    const y0 = +o.start.slice(0, 4) - (o.start.slice(4) <= "0401" ? 2 : 1), y1 = Math.min(+o.end.slice(0, 4) - 1, +new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 4) - 1);
    const deadline = Date.now() + (o.themeBudgetMs ?? 60000);
    const reports: CollectReport[] = [];
    const byTheme: Record<string, number> = {};
    let matched = 0, unmatched = 0;
    const codes = allCodes.filter((c) => cmap.has(c));
    for (let fy = y0; fy <= y1; fy++) {
      const { entries, report: rep } = await bizExtracts(keys.dart, fy, codes.map((c) => cmap.get(c)!), deadline);
      reports.push(rep);
      for (const c of codes) {
        const e = entries.get(cmap.get(c)!);
        if (!e) continue;
        const k = themeOf(e, thd);
        (stocks[c].themes ??= []).push({ from: e.d, key: k });
        if (fy === y1) {
          if (k) {
            matched++;
            byTheme[k] = (byTheme[k] ?? 0) + 1;
          } else unmatched++;
        }
      }
    }
    for (const c of codes) stocks[c].themes?.sort((a, b) => (a.from < b.from ? -1 : 1));
    themeReport = { reports, matched, unmatched, byTheme };
    lap("themes", t5);
  }
  timings.total = Math.round((Date.now() - t0) / 100) / 10;
  timings.dart_calls = dartCalls;
  timings.fsc_days = srcCount.fsc;
  timings.marcap_days = srcCount.marcap;
  timings.krx_days = srcCount.krx;
  timings.holidays = srcCount.holiday;

  const input: EngineInput = {
    dates,
    px,
    po,
    stocks,
    universes,
    financials: fin.periods,
    excluded,
    events,
    macro,
    hikes,
    kospi,
    prelims,
    start: o.start,
    end: o.end,
  };
  const report: BuildReport = {
    timings,
    universes: uniReport,
    corporateActions,
    reopenings,
    missingFinancials: Object.fromEntries(
      Object.entries(fin.missing).map(([k, v]) => [k, v.filter((c) => !excluded[c]).map((c) => stocks[c]?.name ?? c)])
    ),
    carriedFinancials: fin.carried,
    filings: events.length,
    eventStats,
    hikes,
    macroCoverage,
    ...(kricsReport ? { krics: kricsReport } : {}),
    ...(themeReport ? { themes: themeReport } : {}),
  };
  return { input, report };
}

// One line for tool output when some weeks of the period ran without the US macro signals.
export function macroCoverageNote(c: MacroCoverage): string | null {
  if (!c.weeks || c.used === c.weeks) return null;
  const what = c.missing.map((x) => `${x.name} 신호는 ${c.weeks}주 중 ${x.weeks}주`).join(", ");
  return `⚠️ 매크로 자료 누락: ${what}에 자료가 없어 판단하지 못했습니다${c.firstUsed ? ` (전부 갖춰진 첫 주 ${c.firstUsed})` : " (기간 전체)"}. 나머지 신호는 그 주에도 판단했습니다. 빠진 신호만큼 주식 비중이 실제 규칙보다 높게 잡혔을 수 있습니다.${c.hyFrom ? ` FRED가 준 하이일드 스프레드는 ${c.hyFrom}부터입니다(약 3년치만 공개).` : ""}`;
}
