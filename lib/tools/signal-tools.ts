import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { buildInput, daySnap, shiftDays } from "@/lib/backtest/data";
import { byMonth, studySignals, tStat, variantNeeds, type Variant } from "@/lib/backtest/signals";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";
import { resetMacroStoreStats } from "@/lib/backtest/macrostore";

const ymd = z.string().regex(/^\d{8}$/);
const variantArg = z.object({
  id: z.string().min(1).max(20),
  kind: z.enum(["breakout", "pullback"]),
  high_days: z.number().int().min(20).max(252).default(252),
  quiet_days: z.number().int().min(1).max(60).default(20),
  rsi_days: z.number().int().min(5).max(30).default(14),
  rsi_level: z.number().min(10).max(70).default(40),
  trend_days: z.number().int().min(40).max(250).default(200),
  short_days: z.number().int().min(5).max(120).default(60),
  market_ma_days: z.number().int().min(0).max(250).default(0),
});
const p2 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10000) / 100) : "-");
const r2 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : "-");
const avg = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);

export function registerSignalTools(server: McpServer) {
  server.registerTool(
    "signal_study",
    {
      title: "차트 매수 신호 사후 성적 (서버 계산)",
      description: `Event study of chart entry signals over KOSPI/KOSDAQ universes, with the same adjusted prices as strategy_backtest.
A signal is judged at a day's close, bought at the next trading day's open and measured open to open after hold_days trading days,
minus the average of the same return over every stock of the same universe and market on the same days (excess).
Up to 12 variants per call:
  - breakout: the close is the highest of high_days closes, with no such high in the quiet_days before
  - pullback: rsi_days RSI crosses up through rsi_level
  both need an uptrend: close above its trend_days average and the short_days average above it too;
  market_ma_days > 0 also needs KOSPI above its own average of that many days.
Universe: top kospi_n + kosdaq_n common stocks by market cap at the start and on the first trading day of each later year;
holding companies, SPACs, REITs and preferred shares are left out; delisted names are kept and sold at their last price.
Returns per variant and market: signals, average return and excess, share beating the average, and a t-value over months
(signals cluster in time), plus a monthly table. Signals whose holding period passes the end are dropped, so nothing after end is used.
At most about 5 years per call. Paper research only.`,
      inputSchema: {
        start: ymd,
        end: ymd,
        max_date: ymd.optional().describe("Refuse a period that reaches past this date"),
        kospi_n: z.number().int().min(0).max(300).default(200),
        kosdaq_n: z.number().int().min(0).max(300).default(200),
        hold_days: z.number().int().min(5).max(120).default(20),
        variants: z.array(variantArg).min(1).max(12),
        list_signals: z.boolean().default(false).describe("Also list the signals (at most 200), to check them against another calculation"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        if (a.start >= a.end) return textResult("start가 end보다 앞서야 합니다.");
        if (a.max_date && a.end > a.max_date) return textResult(`요청 기간이 max_date(${a.max_date})를 넘습니다. 잠긴 기간은 계산하지 않습니다.`);
        if (+a.end.slice(0, 4) - +a.start.slice(0, 4) > 5) return textResult("한 번에 5년 이내로 나눠서 요청해 주세요 (서버 시간 제한).");
        if (a.kospi_n + a.kosdaq_n < 20) return textResult("유니버스가 너무 작습니다.");
        if (new Set(a.variants.map((v) => v.id)).size < a.variants.length) return textResult("variants의 id가 겹칩니다.");
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const keys = { krx: resolveKrxKey(), dart: resolveDartKey(), ecos: resolveEcosKey(), fred: resolveFredKey(), fsc: optionalFscKey() };
        const uni: string[] = [];
        for (let y = +a.start.slice(0, 4); y <= +a.end.slice(0, 4); y++) {
          let d = y === +a.start.slice(0, 4) ? a.start : `${y}0101`;
          for (let k = 0; k < 14 && d <= a.end; k++, d = shiftDays(d, 1)) {
            const wd = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay();
            if (wd !== 0 && wd !== 6 && (await daySnap(keys, "KOSPI", d, "auto", 1)).code.length) {
              uni.push(d);
              break;
            }
          }
        }
        if (!uni.length) return textResult("기간 안에 거래일이 없습니다.");
        const variants: Variant[] = a.variants.map((v) => ({
          id: v.id, kind: v.kind, highDays: v.high_days, quietDays: v.quiet_days, rsiDays: v.rsi_days, rsiLevel: v.rsi_level,
          trendDays: v.trend_days, shortDays: v.short_days, marketMaDays: v.market_ma_days,
        }));
        const needs = Math.max(...variants.map(variantNeeds));
        const { input, report } = await buildInput(keys, {
          start: uni[0], end: a.end, universeDates: uni, kospiN: a.kospi_n, kosdaqN: a.kosdaq_n,
          lookbackDays: Math.max(200, Math.ceil(needs * 1.5) + 10), dart: "none",
        });
        const t0 = Date.now();
        const { rows, days } = studySignals(input, variants, a.hold_days);
        await storeFlush(20000).catch(() => undefined);
        const shown = rows.filter((r) => (r.market === "KOSPI" ? a.kospi_n : a.kosdaq_n) > 0);
        const months = shown.map((r) => byMonth(r.events));
        const table = shown.map((r, i) => {
          const m = months[i];
          return [r.id, r.market, String(r.events.length), String(m.length), p2(avg(r.events.map((e) => e.ret))), p2(avg(r.events.map((e) => e.excess))),
            r.events.length ? p2(r.events.filter((e) => e.excess > 0).length / r.events.length) : "-", p2(avg(m.map((x) => x.excess))), r2(tStat(m.map((x) => x.excess))), String(r.noEntry), String(r.tooLate)];
        });
        const all = [...new Set(months.flat().map((x) => x.month))].sort();
        const maps = months.map((m) => new Map(m.map((x) => [x.month, x])));
        const csv = [["month", ...shown.map((r) => `${r.id}|${r.market === "KOSPI" ? "K" : "Q"}`)].join(",")];
        for (const mo of all) csv.push([mo, ...maps.map((m) => (m.has(mo) ? `${m.get(mo)!.n}:${Math.round(m.get(mo)!.excess * 1e6) / 1e4}` : ""))].join(","));
        const list = a.list_signals
          ? shown.flatMap((r) => r.events.map((e) => [r.id, r.market, e.date, e.code, input.stocks[e.code].name, p2(e.ret), p2(e.excess)].join(","))).slice(0, 200)
          : [];
        return textResult(
          [
            `## 매수 신호 사후 성적 ${uni[0]} ~ ${a.end} (거래일 ${days}일)`,
            `신호일 종가로 판단 · 다음 거래일 시가 매수 · ${a.hold_days}거래일 뒤 시가 매도 · 초과 = 같은 날 같은 시장 유니버스 평균과의 차이 · 비용은 빼지 않음`,
            `유니버스: ${report.universes.map((u) => `${u.date}(KOSPI ${u.kospi} + KOSDAQ ${u.kosdaq}, 지주사 제외 ${u.holdco})`).join(" · ")}`,
            "",
            mdTable(["조합", "시장", "신호 수", "신호 있는 달", "평균 수익 %", "평균 초과 %", "평균보다 나은 비율 %", "월평균 초과 %", "월 t값", "시가 없음", "기간 끝이라 제외"], table),
            "",
            "### 월별 (신호 수:평균 초과 %)",
            "```csv\n" + csv.join("\n") + "\n```",
            ...(list.length ? ["", "### 신호 목록", "```csv\nid,market,date,code,name,ret,excess\n" + list.join("\n") + "\n```"] : []),
            "",
            `계산 ${Math.round((Date.now() - t0) / 100) / 10}초 · 자료 준비 ${report.timings.total}초`,
            "모의 연구이며 투자 조언이 아닙니다.",
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
