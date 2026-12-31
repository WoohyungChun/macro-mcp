import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveKrxKey } from "@/lib/context";
import { FSC_FIRST_DATE, fscDay } from "@/lib/backtest/fsc";
import { krxOldDay } from "@/lib/backtest/data";
import { MARCAP_BEFORE, type DaySnap } from "@/lib/backtest/marcap";
import { storeFlush } from "@/lib/backtest/store";
import { errorResult, mdTable, textResult } from "@/lib/http";
import {
  findIssue,
  krxDaily,
  latestTradingDay,
  mapLimit,
  num,
  recentWeekdays,
  type KrxMarket,
  type KrxRow,
} from "@/lib/krx";

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const keyArg = z.string().optional().describe("Optional: KRX API key (normally taken from the connector URL)");
const marketArg = z.enum(["KOSPI", "KOSDAQ"]);

interface Bar {
  date: string;
  close: number;
  open: number;
  high: number;
  low: number;
  value: number;
  mktcap: number;
  shares: number;
}

interface Resolved {
  market: KrxMarket;
  code: string;
  name: string;
}

const won = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString("ko-KR") : "-");
const eok = (n: number) => (Number.isFinite(n) ? `${Math.round(n / 1e8).toLocaleString("ko-KR")}억` : "-");
const jo = (n: number) => (Number.isFinite(n) ? `${(n / 1e12).toFixed(1)}조` : "-");
const pct = (n: number, d = 1) => (Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${n.toFixed(d)}%` : "-");

async function resolveIssue(key: string, query: string, market?: KrxMarket): Promise<Resolved> {
  const markets: KrxMarket[] = market ? [market] : ["KOSPI", "KOSDAQ"];
  const candidates: { m: KrxMarket; r: KrxRow }[] = [];
  for (const m of markets) {
    const { rows } = await latestTradingDay(key, m);
    for (const r of findIssue(rows, query)) candidates.push({ m, r });
    if (candidates.some((c) => c.r.ISU_CD === query.trim() || c.r.ISU_NM === query.trim())) break;
  }
  if (!candidates.length) throw new Error(`'${query}' 종목을 찾지 못했습니다. 정확한 종목명이나 6자리 종목코드를 넣어 주세요.`);
  const exact = candidates.find((c) => c.r.ISU_CD === query.trim() || c.r.ISU_NM === query.trim());
  if (!exact && candidates.length > 1) {
    const list = candidates.slice(0, 10).map((c) => `${c.r.ISU_NM}(${c.r.ISU_CD}, ${c.m})`).join(", ");
    throw new Error(`'${query}'에 해당하는 종목이 여러 개입니다: ${list}. 정확한 이름이나 코드로 다시 요청해 주세요.`);
  }
  const pick = exact ?? candidates[0];
  return { market: pick.m, code: pick.r.ISU_CD, name: pick.r.ISU_NM };
}

async function history(key: string, issue: Resolved, days: number): Promise<Bar[]> {
  // Fetch extra weekdays to cover holidays.
  const dates = recentWeekdays(Math.ceil((days + 1) * 1.12) + 3);
  const perDay = await mapLimit(dates, 8, async (d) => {
    const rows = await krxDaily(key, issue.market, d);
    const r = rows.find((x) => x.ISU_CD === issue.code);
    if (!r) return null;
    const close = num(r.TDD_CLSPRC);
    if (!Number.isFinite(close) || close <= 0) return null;
    return {
      date: d,
      close,
      open: num(r.TDD_OPNPRC),
      high: num(r.TDD_HGPRC),
      low: num(r.TDD_LWPRC),
      value: num(r.ACC_TRDVAL),
      mktcap: num(r.MKTCAP),
      shares: num(r.LIST_SHRS),
    } as Bar;
  });
  // One extra bar so an N-day return over N trading days has its starting close.
  return perDay.filter((b): b is Bar => b !== null).sort((a, b) => a.date.localeCompare(b.date)).slice(-(days + 1));
}

function returns(bars: Bar[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < bars.length; i++) out.push(Math.log(bars[i].close / bars[i - 1].close));
  return out;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return NaN;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

function metrics(bars: Bar[]) {
  const last = bars[bars.length - 1];
  const ret = (n: number) => (bars.length > n ? (last.close / bars[bars.length - 1 - n].close - 1) * 100 : NaN);
  const r = returns(bars);
  const vol = (n: number) => (r.length >= Math.min(n, 10) ? stdev(r.slice(-n)) * Math.sqrt(252) * 100 : NaN);
  let peak = -Infinity;
  let mdd = 0;
  for (const b of bars) {
    peak = Math.max(peak, b.close);
    mdd = Math.min(mdd, (b.close / peak - 1) * 100);
  }
  const high = Math.max(...bars.map((b) => b.close));
  const ranges: number[] = [];
  for (let i = Math.max(1, bars.length - 20); i < bars.length; i++) {
    const b = bars[i];
    if (Number.isFinite(b.high) && Number.isFinite(b.low)) ranges.push(((b.high - b.low) / bars[i - 1].close) * 100);
  }
  const vals = bars.slice(-20).map((b) => b.value).filter(Number.isFinite);
  return {
    last,
    r5: ret(5),
    r20: ret(20),
    r60: ret(60),
    rAll: (last.close / bars[0].close - 1) * 100,
    vol20: vol(20),
    vol60: vol(60),
    dailyVol20: stdev(r.slice(-20)) * 100,
    fromHigh: (last.close / high - 1) * 100,
    high,
    mdd,
    avgRange20: ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : NaN,
    avgValue20: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN,
    returns: r,
  };
}

function corr(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return NaN;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sx += (x[i] - mx) ** 2;
    sy += (y[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sx * sy);
}

// Align two bar series on common dates before computing correlation.
function alignedReturns(a: Bar[], b: Bar[]): [number[], number[]] {
  const bm = new Map(b.map((x) => [x.date, x.close]));
  const common = a.filter((x) => bm.has(x.date));
  const ra: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < common.length; i++) {
    ra.push(Math.log(common[i].close / common[i - 1].close));
    rb.push(Math.log((bm.get(common[i].date) as number) / (bm.get(common[i - 1].date) as number)));
  }
  return [ra, rb];
}

function weekdaysBetween(start: string, end: string): string[] {
  const toUtc = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  const out: string[] = [];
  for (let t = toUtc(start); t <= toUtc(end); t += 86400000) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`);
  }
  return out;
}

// ---------- stored daily prices (공공데이터포털, kept on Vercel Blob by the backtest)
// fund_backtest already stores every day of both markets (close, open, market cap) from 2020-01-02.
// The tools below read those days first and ask KRX only for days the store cannot give
// (recent days not yet published there, or when no fsc_key is set).
const ageDays = (d: string) => (Date.now() - Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))) / 86400000;
const oldSource = (d: string) => (d < MARCAP_BEFORE ? "marcap 공개 자료(원출처 한국거래소)" : "한국거래소 KRX Open API");
type DayFrom = { from: "fsc" | "krxold"; snap: DaySnap } | { from: "krx"; rows: KrxRow[] } | { from: "holiday" };
async function priceDay(krxKey: string, fscKey: string | undefined, market: KrxMarket, date: string, source: "auto" | "krx"): Promise<DayFrom> {
  if (source === "auto" && fscKey && date >= FSC_FIRST_DATE) {
    const f = await fscDay(fscKey, date);
    if (f !== "empty") return { from: "fsc", snap: f[market] };
    // Empty: a holiday, unless the day is so recent that 공공데이터포털 has not published it yet.
    if (ageDays(date) > 6) return { from: "holiday" };
  }
  // Before 2020-01-02: KRX, kept in the server's store after the first request.
  if (source === "auto" && date < FSC_FIRST_DATE) {
    const s = (await krxOldDay(krxKey, date))[market];
    return s.code.length ? { from: "krxold", snap: s } : { from: "holiday" };
  }
  const rows = await krxDaily(krxKey, market, date);
  return rows.length ? { from: "krx", rows } : { from: "holiday" };
}
const maxDateArg = z
  .string()
  .regex(/^\d{8}$/)
  .optional()
  .describe("Optional: refuse any date after this one (YYYYMMDD), e.g. to keep a holdout period locked");
const sourceArg = z
  .enum(["auto", "krx"])
  .default("auto")
  .describe("auto (default): stored 공공데이터포털 days first (needs fsc_key), KRX for the rest; krx: KRX only");

export function registerKrxTools(server: McpServer) {
  server.registerTool(
    "krx_daily_closes",
    {
      title: "여러 종목 일별 종가 표 (저장분 우선, 백테스트용)",
      description: `Daily closing prices for many stocks of ONE market over a date range, as a compact CSV
(one row per trading day, one column per stock code). Meant for backtests and custom analysis.
Past days come from the server's store of 공공데이터포털 daily prices (the same data fund_backtest uses) when
fsc_key is set, so repeated requests cost no calls to KRX; days not stored yet are fetched once and stored.
Days before 2020-01-02 come from KRX, those before 2016-11 (back to 2000-01-04) from the public marcap dataset, stored the same way.
Recent days that 공공데이터포털 has not published yet (it publishes the next business day after 1 PM) come from KRX.
Holidays (no data) are skipped; a blank cell means the stock had no trade or was not listed that day.
Args:
  - market: KOSPI or KOSDAQ (call once per market)
  - codes: 6-character stock codes (digits, or digits and capital letters for newer listings such as 0126Z0), up to 60
  - start, end: YYYYMMDD; at most 260 weekdays per call with stored prices, 80 when only KRX is used
  - field (optional): close (default), open (opening price) or mktcap (market cap in KRW)
  - source (optional): auto (default) or krx
  - max_date (optional): refuse a request that reaches past this date (for locked holdout periods)`,
      inputSchema: {
        market: marketArg,
        codes: z.array(z.string().regex(/^[0-9A-Z]{6}$/)).min(1).max(60),
        start: z.string().regex(/^\d{8}$/),
        end: z.string().regex(/^\d{8}$/),
        field: z.enum(["close", "open", "mktcap"]).default("close"),
        source: sourceArg,
        max_date: maxDateArg,
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ market, codes, start, end, field, source, max_date, api_key }) => {
      try {
        const key = resolveKrxKey(api_key);
        const fscKey = optionalFscKey();
        if (start > end) return textResult("start가 end보다 늦습니다.");
        if (max_date && end > max_date) {
          return textResult(`요청이 max_date(${max_date})를 넘습니다 (end ${end}). 잠긴 기간의 시세는 주지 않습니다. end를 ${max_date} 이전으로 줄여 주세요.`);
        }
        const dates = weekdaysBetween(start, end);
        const stored = source === "auto" && (!!fscKey || end < FSC_FIRST_DATE);
        const limit = stored ? 260 : 80;
        if (dates.length > limit) {
          return textResult(`요청 기간이 평일 ${dates.length}일입니다. 한 번에 ${limit}일 이내로 나눠서 요청해 주세요.`);
        }
        const perDay = await mapLimit(dates, 10, async (d) => ({ d, day: await priceDay(key, fscKey, market, d, source) }));
        await storeFlush(15000).catch(() => undefined);
        const lines = [["date", ...codes].join(",")];
        let tradingDays = 0;
        let fromFsc = 0;
        let fromKrx = 0;
        let fromOld = 0;
        const missing = new Set(codes);
        for (const { d, day } of perDay) {
          if (day.from === "holiday") continue;
          tradingDays++;
          let cells: string[];
          if (day.from !== "krx") {
            if (day.from === "fsc") fromFsc++;
            else fromOld++;
            const s = day.snap;
            const idx = new Map(s.code.map((c, i) => [c, i]));
            const arr = field === "mktcap" ? s.cap : field === "open" ? s.open : s.close;
            cells = codes.map((c) => {
              const i = idx.get(c);
              if (i === undefined) return "";
              missing.delete(c);
              const v = arr ? arr[i] : NaN;
              return Number.isFinite(v) && v > 0 ? String(Math.round(v)) : "";
            });
          } else {
            fromKrx++;
            const map = new Map(day.rows.map((r) => [r.ISU_CD, r]));
            cells = codes.map((c) => {
              const r = map.get(c);
              if (!r) return "";
              missing.delete(c);
              const v = num(field === "mktcap" ? r.MKTCAP : field === "open" ? r.TDD_OPNPRC : r.TDD_CLSPRC);
              return Number.isFinite(v) && v > 0 ? String(Math.round(v)) : "";
            });
          }
          lines.push([d, ...cells].join(","));
        }
        const note = missing.size ? `\n\n${market}에서 찾지 못한 코드: ${[...missing].join(", ")}` : "";
        const src = [
          fromFsc ? `공공데이터포털 금융위원회_주식시세정보 ${fromFsc}일 (서버 저장분 우선)` : "",
          fromOld ? `${start < MARCAP_BEFORE ? oldSource(start) + (end >= MARCAP_BEFORE ? " · " + oldSource(end) : "") : oldSource(start)} ${fromOld}일 (2020년 이전, 서버 저장분 우선)` : "",
          fromKrx ? `한국거래소 KRX Open API ${fromKrx}일` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const hint = !fscKey && source === "auto" && fromKrx ? "\n커넥터 URL에 fsc_key가 없어 KRX에서만 받았습니다. fsc_key를 넣으면 저장분을 씁니다." : "";
        return textResult(
          `## ${market} 일별 ${field === "mktcap" ? "시가총액" : field === "open" ? "시가" : "종가"} (${start}~${end}, 거래일 ${tradingDays}일)\n\n\`\`\`csv\n${lines.join("\n")}\n\`\`\`${note}\n\n출처: ${src || "-"}${hint}`
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "krx_stock_history",
    {
      title: "종목 일별 주가와 리스크 지표 (KRX)",
      description: `Daily OHLC prices for one KOSPI/KOSDAQ stock from the Korea Exchange, plus risk metrics for a risk manager:
returns (5/20/60 trading days), annualized volatility (20/60d), drawdown from the period high, max drawdown,
average daily range, average traded value, market cap.
Data is end-of-day and published on the next business day (no intraday prices).
Args:
  - query: stock name (e.g. "SK하이닉스") or 6-digit code (e.g. "000660")
  - days: trading days of history (default 60, max 250). Larger values take longer.
  - market (optional): KOSPI or KOSDAQ; searched automatically if omitted`,
      inputSchema: {
        query: z.string().min(1),
        days: z.number().int().min(5).max(250).default(60),
        market: marketArg.optional(),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ query, days, market, api_key }) => {
      try {
        const key = resolveKrxKey(api_key);
        const issue = await resolveIssue(key, query, market);
        const bars = await history(key, issue, days);
        if (bars.length < 2) return textResult(`${issue.name}: 시세 데이터를 충분히 찾지 못했습니다.`);
        const m = metrics(bars);
        const summary = mdTable(
          ["항목", "값"],
          [
            ["기준일 종가", `${won(m.last.close)}원 (${m.last.date})`],
            ["시가총액", jo(m.last.mktcap)],
            ["수익률 5일 / 20일 / 60일", `${pct(m.r5)} / ${pct(m.r20)} / ${pct(m.r60)}`],
            [`기간 수익률 (${bars.length - 1}거래일)`, pct(m.rAll)],
            ["연환산 변동성 20일 / 60일", `${m.vol20.toFixed(1)}% / ${Number.isFinite(m.vol60) ? m.vol60.toFixed(1) + "%" : "-"}`],
            ["일간 변동성(20일, 1σ)", `${m.dailyVol20.toFixed(2)}%`],
            ["기간 최고 종가 대비", `${pct(m.fromHigh)} (최고 ${won(m.high)}원)`],
            ["기간 최대낙폭(MDD)", pct(m.mdd)],
            ["평균 일중 진폭(20일)", `${m.avgRange20.toFixed(2)}%`],
            ["평균 거래대금(20일)", eok(m.avgValue20)],
          ]
        );
        const recent = bars.slice(-15).reverse();
        const table = mdTable(
          ["날짜", "시가", "종가", "등락", "고가", "저가", "거래대금"],
          recent.map((b, i) => {
            const prev = recent[i + 1] ?? bars[bars.length - 16];
            return [b.date, won(b.open), won(b.close), prev ? pct((b.close / prev.close - 1) * 100, 2) : null, won(b.high), won(b.low), eok(b.value)];
          })
        );
        return textResult(
          `## ${issue.name} (${issue.code}, ${issue.market}) 주가와 리스크 지표\n\n${summary}\n\n### 최근 15거래일\n${table}\n\n출처: 한국거래소 KRX Open API (일별 종가, 다음 영업일 공개)`
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "krx_risk_compare",
    {
      title: "여러 종목 리스크 비교와 상관관계 (KRX)",
      description: `Compare 2–6 KOSPI/KOSDAQ stocks on volatility, drawdown and returns over the same window,
and show the correlation matrix of their daily returns (for concentration / diversification checks).
Args:
  - queries: stock names or 6-digit codes
  - days: trading days (default 60, max 120)`,
      inputSchema: {
        queries: z.array(z.string().min(1)).min(2).max(6),
        days: z.number().int().min(20).max(120).default(60),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ queries, days, api_key }) => {
      try {
        const key = resolveKrxKey(api_key);
        const issues: Resolved[] = [];
        for (const q of queries) issues.push(await resolveIssue(key, q));
        const series = await Promise.all(issues.map((i) => history(key, i, days)));
        const rows = issues.map((iss, k) => {
          const bars = series[k];
          if (bars.length < 5) return [iss.name, "데이터 부족", null, null, null, null];
          const m = metrics(bars);
          return [iss.name, won(m.last.close), pct(m.rAll), `${m.vol20.toFixed(1)}%`, pct(m.fromHigh), pct(m.mdd)];
        });
        const t1 = mdTable(["종목", "종가", `수익률(${days}일)`, "변동성(20일, 연)", "고점 대비", "MDD"], rows);
        const names = issues.map((i) => i.name);
        const cm = issues.map((_, a) =>
          issues.map((_, b) => {
            if (a === b) return "1.00";
            const [ra, rb] = alignedReturns(series[a], series[b]);
            const c = corr(ra, rb);
            return Number.isFinite(c) ? c.toFixed(2) : "-";
          })
        );
        const t2 = mdTable(["", ...names], cm.map((row, i) => [names[i], ...row]));
        return textResult(
          `## 리스크 비교 (${days}거래일)\n\n${t1}\n\n### 일간 수익률 상관계수\n${t2}\n\n0.85 이상이면 사실상 같은 방향으로 움직이는 종목입니다.\n출처: 한국거래소 KRX Open API`
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "krx_market_snapshot",
    {
      title: "시장 일별 순위 (KRX)",
      description: `One trading day across KOSPI or KOSDAQ, ranked: top gainers, top losers, largest traded value, or largest market cap.
Args:
  - market: KOSPI or KOSDAQ
  - sort: up | down | value | mktcap
  - date (optional, YYYYMMDD): defaults to the latest published trading day; back to 2000-01-04 for mktcap, up and down
  - limit (default 20, up to 400)
  - source (optional): auto (default) ranks a past day (older than about a week) by market cap or change from the
    server's stored 공공데이터포털 prices when fsc_key is set (no traded value there; sort=value always uses KRX); krx = KRX only
  - max_date (optional): refuse a date after this one (for locked holdout periods)`,
      inputSchema: {
        market: marketArg,
        sort: z.enum(["up", "down", "value", "mktcap"]).default("value"),
        date: z.string().regex(/^\d{8}$/).optional(),
        limit: z.number().int().min(5).max(400).default(20),
        source: sourceArg,
        max_date: maxDateArg,
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ market, sort, date, limit, source, max_date, api_key }) => {
      try {
        const key = resolveKrxKey(api_key);
        const fscKey = optionalFscKey();
        if (max_date && date && date > max_date) {
          return textResult(`date(${date})가 max_date(${max_date})를 넘습니다. 잠긴 기간의 시세는 주지 않습니다.`);
        }
        const label = { up: "상승률 상위", down: "하락률 상위", value: "거래대금 상위", mktcap: "시가총액 상위" }[sort];
        // A past day ranked by market cap or change: the stored 공공데이터포털 day has everything needed
        // (it has no traded value, so sort=value always asks KRX).
        // Before 2020 the day comes from the same store as krx_daily_closes (KRX itself has nothing before 2010).
        if (date && sort !== "value" && source === "auto" && (date < FSC_FIRST_DATE || (fscKey && ageDays(date) > 6))) {
          const day = await priceDay(key, fscKey, market, date, source);
          await storeFlush(15000).catch(() => undefined);
          if (day.from === "holiday") return textResult(`${market} ${date}: 데이터가 없습니다 (휴장일).`);
          if (day.from !== "krx") {
            const s = day.snap;
            const chg = (i: number) => (s.base[i] > 0 ? (s.close[i] / s.base[i] - 1) * 100 : NaN);
            const k = (i: number) => (sort === "up" ? chg(i) : sort === "down" ? -chg(i) : s.cap[i]);
            const order = s.code
              .map((_, i) => i)
              .filter((i) => Number.isFinite(k(i)))
              .sort((a, b) => k(b) - k(a))
              .slice(0, limit);
            const table = mdTable(
              ["종목", "코드", "종가", "등락률", "거래대금", "시가총액"],
              order.map((i) => [s.name[i], s.code[i], won(s.close[i]), pct(chg(i), 2), "-", jo(s.cap[i])])
            );
            const from = day.from === "fsc" ? "공공데이터포털 금융위원회_주식시세정보" : oldSource(date);
            return textResult(`## ${market} ${label} (${date})\n\n${table}\n\n출처: ${from} (서버 저장분 우선, 거래대금 없음)`);
          }
        }
        const { date: d, rows } = await latestTradingDay(key, market, date);
        if (!rows.length) return textResult(`${market} ${d}: 데이터가 없습니다 (휴장일이거나 아직 공개 전).`);
        if (max_date && d > max_date) {
          return textResult(`최신 거래일(${d})이 max_date(${max_date})를 넘습니다. date를 ${max_date} 이전으로 넣어 주세요.`);
        }
        const k = (r: KrxRow) =>
          sort === "up" ? num(r.FLUC_RT) : sort === "down" ? -num(r.FLUC_RT) : sort === "value" ? num(r.ACC_TRDVAL) : num(r.MKTCAP);
        const sorted = rows.filter((r) => Number.isFinite(k(r))).sort((a, b) => k(b) - k(a)).slice(0, limit);
        const table = mdTable(
          ["종목", "코드", "종가", "등락률", "거래대금", "시가총액"],
          sorted.map((r) => [r.ISU_NM, r.ISU_CD, won(num(r.TDD_CLSPRC)), pct(num(r.FLUC_RT), 2), eok(num(r.ACC_TRDVAL)), jo(num(r.MKTCAP))])
        );
        return textResult(`## ${market} ${label} (${d})\n\n${table}\n\n출처: 한국거래소 KRX Open API`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
