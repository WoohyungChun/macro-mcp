import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveEcosKey, resolveFredKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import {
  checkSignal,
  constantRun,
  dataNeeds,
  FUND_EXPOSURE,
  FUND_SIGNALS,
  loadMacroData,
  runMacroIndex,
  signalLabel,
  stats,
  type MacroRecipe,
  type MacroSignal,
} from "@/lib/backtest/macroindex";
import { yearlyStats } from "@/lib/backtest/strategy";
import { macroStoreNote, resetMacroStoreStats } from "@/lib/backtest/macrostore";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";

const ymd = z.string().regex(/^\d{8}$/);
const signalArg = z.object({
  name: z.enum(["us10y_jump", "credit_spread", "curve_inversion", "bok_hike", "kospi_drawdown", "fx_jump", "cli_down", "export_yoy_down"]),
  source: z.enum(["hy", "baa10y"]).optional(),
  weeks: z.number().int().min(1).max(26).optional(),
  jump: z.number().min(0).max(5).optional(),
  level: z.number().min(0).max(30).nullable().optional(),
  below: z.number().min(-3).max(3).optional(),
  days: z.number().int().min(1).max(500).optional(),
  drop: z.number().min(0.01).max(0.9).optional(),
  pct: z.number().min(0.001).max(0.5).optional(),
  months: z.number().int().min(1).max(12).optional(),
  lag_months: z.number().int().min(1).max(4).optional(),
});
const f1 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10) / 10) : "-");
const f2 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : "-");

export function registerMacroIndexTools(server: McpServer) {
  server.registerTool(
    "macro_index_backtest",
    {
      title: "매크로 신호 지수 백테스트 (KOSPI × 주식 비중, 장기)",
      description: `Tests macro timing on the KOSPI index over a long history: each rebalance, count the macro signals that are on
(using only data published before that day) and hold KOSPI at the matching equity share, the rest in cash.
Default signals and shares are the live fund's rule (US 10Y +0.2%p in 4 weeks, HY spread ≥4.0% or +0.3%p in 4 weeks,
10Y-2Y < 0, BOK base-rate hike within 92 days, KOSPI -20% from its 60-day high; 0-1 on → 90%, 2 → 75%, 3+ → 55%).
Extra signals: fx_jump (USD/KRW, days + pct required), cli_down (Korea leading index cycle, months required, used
lag_months after the month), export_yoy_down (Korea export value, last 3 months summed below the same months a year
earlier; lag_months after the month, default 2), credit_spread with source baa10y (Moody's BAA-10Y, from 1986; level + jump required).
Data: KOSPI daily from 1995-01-03, base rate from 1999-05-06, USD/KRW from 1967, leading index from 1970,
exports from 2000-01 (first judged in 2001),
DGS10 from 1962, T10Y2Y from 1976, BAA10Y from 1986, ICE BofA HY spread only about the last 3 years on FRED.
A signal whose data is missing that day is not judged (counted as off) and is reported per signal.
Simplifications: price index without dividends, cash 0%, cost on each change of the equity share.
compare_drop_one reruns the rule without each signal in turn. The fund's own backtest is not changed. Paper research only.`,
      inputSchema: {
        start: ymd.describe("First day (KOSPI daily data starts 19950103; the base-rate signal needs 19990506 or later)"),
        end: ymd,
        max_date: ymd.optional().describe("Refuse a period that reaches past this date"),
        signals: z.array(signalArg).min(0).max(8).optional().describe("Default: the live fund's five signals"),
        exposure: z.array(z.number().min(0).max(1)).min(1).max(9).optional().describe("Equity share by signals on: [0 on, 1 on, 2 on, …]; default [0.9, 0.9, 0.75, 0.55]"),
        rebalance: z.enum(["week", "month"]).default("month"),
        cost: z.number().min(0).max(0.01).default(0.0005),
        compare_drop_one: z.boolean().default(true),
        detail: z.enum(["summary", "full"]).default("summary"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        if (a.start >= a.end) return textResult("start가 end보다 앞서야 합니다.");
        if (a.max_date && a.end > a.max_date) return textResult(`요청 기간이 max_date(${a.max_date})를 넘습니다. 잠긴 기간은 계산하지 않습니다.`);
        if (a.start < "19950103") return textResult("KOSPI 일별 자료는 1995-01-03부터입니다. start를 그 이후로 해 주세요.");
        const signals = (a.signals ?? FUND_SIGNALS) as MacroSignal[];
        for (const g of signals) {
          const why = checkSignal(g);
          if (why) return textResult(why);
        }
        const recipe: MacroRecipe = { signals, exposure: a.exposure ?? FUND_EXPOSURE, rebalance: a.rebalance, cost: a.cost };
        const keys = { ecos: resolveEcosKey(), fred: resolveFredKey() };
        const t0 = Date.now();
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const D = await loadMacroData(keys, a.start, a.end, dataNeeds(signals));
        await storeFlush(15000).catch(() => undefined);
        const loadSec = Math.round((Date.now() - t0) / 100) / 10;
        const storeNote = macroStoreNote();

        const base = runMacroIndex(D, recipe, a.start, a.end);
        const avgExp = base.exposure.reduce((s, x) => s + x, 0) / base.exposure.length;
        const full = constantRun(D, 1, a.start, a.end);
        const flat = constantRun(D, avgExp, a.start, a.end);
        const years = (base.nav.length - 1) / 250;
        const cagr = (n: number[]) => (Math.pow(n[n.length - 1] / n[0], 1 / Math.max(years, 1 / 250)) - 1) * 100;
        const row = (label: string, n: number[], exp: string) => {
          const s = stats(n);
          return [label, f1(s.ret), f1(cagr(n)), f1(s.vol), f2(s.sharpe), f1(s.mdd), exp];
        };
        const rows = [
          row("매크로 규칙", base.nav, f1(avgExp * 100)),
          row("KOSPI 100% 보유", full, "100"),
          row(`같은 평균 비중 고정 (${f1(avgExp * 100)}%)`, flat, f1(avgExp * 100)),
        ];
        if (a.compare_drop_one && signals.length > 1)
          signals.forEach((g, k) => {
            const r = runMacroIndex(D, { ...recipe, signals: signals.filter((_, i) => i !== k) }, a.start, a.end);
            rows.push(row(`  └ ${signalLabel(g)} 빼기`, r.nav, f1((r.exposure.reduce((s, x) => s + x, 0) / r.exposure.length) * 100)));
          });

        const yr = yearlyStats(base.dates, base.nav);
        const yk = yearlyStats(base.dates, full);
        const yf = yearlyStats(base.dates, flat);
        const expByYear = (from: number, to: number) => f1((base.exposure.slice(from, to + 1).reduce((s, x) => s + x, 0) / (to - from + 1)) * 100);
        const yearRows = yr.map((r, i) => [r.year, f1(r.ret), f1(r.mdd), f1(yk[i]?.ret), f1(yk[i]?.mdd), f1(yf[i]?.ret), expByYear(r.from, r.to)]);

        const sigRows = base.signalStats.map((s) => [s.label, `${s.judged}/${s.total}`, s.judged ? f1((s.on / s.judged) * 100) : "-"]);
        const expCount: Record<string, number> = {};
        for (const d of base.decisions) expCount[String(d.exposure)] = (expCount[String(d.exposure)] ?? 0) + 1;
        const expRows = Object.entries(expCount)
          .sort((x, y) => +y[0] - +x[0])
          .map(([e, n]) => [`${Math.round(+e * 100)}%`, n, f1((n / base.decisions.length) * 100)]);

        const decs = a.detail === "full" ? base.decisions : base.decisions.filter((d, i, arr) => i === 0 || d.exposure !== arr[i - 1].exposure);
        const csv = ["date,exposure,on,unknown", ...decs.map((d) => `${d.date},${d.exposure},"${d.on.join(" / ")}","${d.unknown.join(" / ")}"`)];
        const firstOf = (arr: { d: string }[]) => (arr.length ? arr[0].d : "-");
        const dataLine = [
          `KOSPI ${firstOf(D.kospi)}~`,
          D.rate.length ? `기준금리 ${firstOf(D.rate)}~` : "",
          D.fx.length ? `원/달러 ${firstOf(D.fx)}~` : "",
          D.cli.length ? `경기선행지수 ${D.cli[0].m}~${D.cli[D.cli.length - 1].m}` : "",
          D.exports.length ? `수출금액 ${D.exports[0].m}~${D.exports[D.exports.length - 1].m}` : "",
          ...Object.entries(D.fred).map(([k, v]) => `${k} ${firstOf(v)}~`),
        ].filter(Boolean).join(" · ");

        const text = [
          `## 매크로 신호 지수 백테스트 ${base.dates[0]} ~ ${base.dates[base.dates.length - 1]} (KOSPI 가격지수, 리밸런싱 ${a.rebalance === "month" ? "매월" : "매주"})`,
          `신호: ${signals.map(signalLabel).join(" · ") || "없음"}`,
          `주식 비중: ${recipe.exposure.map((e, i) => `${i}개${i === recipe.exposure.length - 1 ? " 이상" : ""} ${Math.round(e * 100)}%`).join(", ")} · 비중 변경 비용 ${a.cost * 100}%`,
          "",
          mdTable(["", "누적 %", "연환산 %", "변동성 %", "샤프", "MDD %", "평균 주식비중 %"], rows),
          "",
          "'같은 평균 비중 고정'과 비교하면 신호의 타이밍 효과만 볼 수 있습니다(비중을 낮춰서 생긴 위험 감소를 뺀 값).",
          "",
          "### 연도별",
          mdTable(["연도", "규칙 %", "규칙 MDD %", "KOSPI %", "KOSPI MDD %", "평균비중 고정 %", "평균 주식비중 %"], yearRows),
          "",
          "### 신호별 작동",
          mdTable(["신호", "판단한 리밸런싱 / 전체", "켜진 비율 %"], sigRows),
          "자료가 없어 판단하지 못한 리밸런싱은 꺼진 것으로 계산했습니다.",
          "",
          "### 주식 비중 분포",
          mdTable(["주식 비중", "리밸런싱 수", "비율 %"], expRows),
          "",
          `### 비중 변경 기록 (${a.detail === "full" ? "전체" : "바뀐 때만"})`,
          "```csv\n" + csv.join("\n") + "\n```",
          "",
          `자료 시작: ${dataLine} · 자료 준비 ${loadSec}초`,
          ...(storeNote ? [storeNote] : []),
          "배당 없는 가격지수, 현금 수익 0%로 단순화했습니다. 모의 연구이며 투자 조언이 아닙니다.",
        ].join("\n");
        return textResult(text);
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
