import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { buildInput, daySnap, shiftDays } from "@/lib/backtest/data";
import { stats } from "@/lib/backtest/engine";
import { countStrategy, monthEnds, runStrategy, signalNeeds, yearlyStats, type Recipe, type Signal, type StrategyResult } from "@/lib/backtest/strategy";
import { resetStoreStats, storeFlush, storeForget, storeStats } from "@/lib/backtest/store";
import { resetMacroStoreStats } from "@/lib/backtest/macrostore";

const ymd = z.string().regex(/^\d{8}$/);
const signalArg = z.object({
  name: z.enum(["momentum", "low_vol", "reversal", "size", "quality", "disclosure", "high_prox", "ma_gap", "rsi"]),
  lookback: z.number().int().min(5).max(260).optional(),
  skip: z.number().int().min(0).max(63).optional(),
  weight: z.number().min(0.1).max(10).optional(),
  direction: z.enum(["high", "low"]).optional(),
});

type Keys = { krx: string; fsc?: string };
async function isTradingDay(keys: Keys, d: string): Promise<boolean> {
  const s = await daySnap(keys, "KOSPI", d, "auto", 1);
  return s.code.length > 0;
}
async function firstTradingDayFrom(keys: Keys, d: string, end: string): Promise<string | null> {
  let t = d;
  for (let k = 0; k < 14 && t <= end; k++) {
    const wd = new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8))).getUTCDay();
    if (wd !== 0 && wd !== 6 && (await isTradingDay(keys, t))) return t;
    t = shiftDays(t, 1);
  }
  return null;
}

const pct1 = (x: number) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : NaN);
const fmt = (x: number) => (Number.isFinite(x) ? String(x) : "-");

function describe(r: Recipe): string {
  const sig = r.signals.length
    ? r.signals
        .map((s) => `${s.name}${s.lookback ? `(${s.lookback}일${s.skip ? `, 최근 ${s.skip}일 제외` : ""})` : ""}${s.direction ? ` ${s.direction === "high" ? "높을수록" : "낮을수록"}` : ""}${s.weight && s.weight !== 1 ? ` ×${s.weight}` : ""}`)
        .join(" + ")
    : "점수 없음 (유니버스 전 종목 동일가중)";
  return [
    `점수 재료: ${sig}`,
    `종목 수 ${r.topN}${r.aboveMaDays ? ` · 자기 ${r.aboveMaDays}일 평균 위 종목만` : ""}${r.perSectorTop ? ` · 업종별 시가총액 상위 ${r.perSectorTop}개만 후보` : ""}${r.sectorMax ? ` · 한 업종 최대 ${r.sectorMax}종목` : ""}`,
    `비중 ${r.weighting === "equal" ? "동일가중" : "변동성 역가중(20일)"} · 리밸런싱 ${({ week: "매주", month: "매월", quarter: "분기" } as const)[r.rebalance]}${r.tranches > 1 ? ` · ${r.tranches}개 묶음 교대` : ""}`,
    `시장 필터 ${r.marketFilter ? `KOSPI가 ${r.marketFilter.maDays}일 평균 아래면 주식 ${Math.round(r.marketFilter.exposureBelow * 100)}%` : "없음"} · 손절 ${r.stopPct === null ? "없음" : `-${Math.round(r.stopPct * 100)}%`} · 비용 매수 ${r.costBuy * 100}% / 매도 ${r.costSell * 100}%`,
  ].join("\n");
}

function turnover(res: StrategyResult): number {
  const avg = res.nav.reduce((a, b) => a + b, 0) / res.nav.length;
  const years = Math.max(1 / 250, (res.nav.length - 1) / 250);
  return Math.round((res.traded / 2 / avg / years) * 10) / 10;
}

export function registerStrategyTools(server: McpServer) {
  server.registerTool(
    "strategy_backtest",
    {
      title: "전략 레시피 백테스트 (전략가용, 서버 계산)",
      description: `Backtests a stock-selection "recipe" over KOSPI/KOSDAQ on the server, with the same data as fund_backtest
(stored 공공데이터포털 prices, DART financials and filings used only after they were public, KOSPI from ECOS).
The live fund's rules are not used or changed. Decisions on the prior close, trades at the rebalance day's open,
fractional shares, delisted names settled at their last price, holding companies/SPACs/REITs/preferred shares left out.
Recipe:
  - universe: top kospi_n KOSPI + kosdaq_n KOSDAQ common stocks by market cap on each universe date
    (defaults: start and the first trading day of each later year)
  - signals: ranked among the candidates and averaged by weight (empty = equal-weight universe):
      momentum (lookback default 126 trading days, skip = recent days left out), low_vol (60), reversal (21),
      size (market cap on the universe date), quality (fund quality score; names failing its filters drop out),
      disclosure (90-day DART filing score),
      high_prox (close / highest close of the last 252 days, high = near the 52-week high),
      ma_gap (close vs its own 200-day average, high = further above), rsi (14-day RSI, low = oversold first).
      direction overrides which end is better.
  - above_ma_days: keep only names whose close is above their own N-day average (a trend condition before ranking)
  - top_n (with optional top_n_compare for other counts), per_sector_top, sector_max, weighting equal|invvol,
    rebalance week|month|quarter, tranches (staggered sleeves), market_filter, stop_pct, costs
  - max_date: refuse a period that reaches past this date (keeps a holdout period locked)
Prices: from 2000-01-04 (start from 2001-04, so that signals have prices before them). Days before 2016-11 come from the
public marcap dataset: KOSPI/KOSDAQ names as listed on each day, delisted ones included; the first call for a year reads and
stores it, and may ask to be called again. quality and disclosure need a start of 2016-04-01 or later (DART data).
Returns yearly statistics against KOSPI and the equal-weight universe, a holding-count comparison, month-end NAV
(1억 start) and the rebalance log. One call should stay within about 5 years; split longer periods.
Paper research only.`,
      inputSchema: {
        start: ymd.describe("Base date (a trading day): NAV is 1억 at this close"),
        end: ymd,
        max_date: ymd.optional().describe("Refuse any end or universe date after this one"),
        universe_dates: z.array(ymd).min(1).max(8).optional(),
        kospi_n: z.number().int().min(0).max(400).default(100).describe("0 = no KOSPI names (KOSDAQ only)"),
        kosdaq_n: z.number().int().min(0).max(300).default(0),
        signals: z.array(signalArg).max(4).default([]),
        top_n: z.number().int().min(3).max(60).default(20),
        top_n_compare: z.array(z.number().int().min(3).max(60)).max(5).optional(),
        per_sector_top: z.number().int().min(1).max(10).optional(),
        sector_max: z.number().int().min(1).max(20).optional(),
        weighting: z.enum(["equal", "invvol"]).default("equal"),
        rebalance: z.enum(["week", "month", "quarter"]).default("month"),
        tranches: z.number().int().min(1).max(4).default(1),
        above_ma_days: z.number().int().min(5).max(250).optional().describe("Only names closing above their own N-day average at the decision"),
        market_filter: z.object({ ma_days: z.number().int().min(20).max(250), exposure_below: z.number().min(0).max(1) }).optional(),
        stop_pct: z.number().min(0.02).max(0.5).nullable().default(null),
        cost_buy: z.number().min(0).max(0.01).default(0.001),
        cost_sell: z.number().min(0).max(0.01).default(0.002),
        bad_delist_zero: z.boolean().default(false).describe("Write a delisted holding off at 0 instead of its last price, unless a tender offer or merger filing explains the exit; applied to the equal-weight universe too. Needs a recipe with quality or disclosure (filings)"),
        count_only: z.boolean().default(false).describe("Pre-test check: only counts per rebalance (candidates left after the filters, names with a positive 90-day filing score, kinds of filing, names picked). No prices, returns or NAV are shown"),
        detail: z.enum(["summary", "full"]).default("summary"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        if (a.kospi_n + a.kosdaq_n < 10) return textResult("유니버스가 너무 작습니다. kospi_n과 kosdaq_n의 합을 10 이상으로 정해 주세요.");
        if ((a.bad_delist_zero || a.count_only) && !a.signals.some((s) => s.name === "quality" || s.name === "disclosure"))
          return textResult("bad_delist_zero와 count_only는 공시 자료가 필요합니다. signals에 quality나 disclosure가 있을 때만 쓸 수 있습니다.");
        if (a.start >= a.end) return textResult("start가 end보다 앞서야 합니다.");
        if (a.max_date && (a.end > a.max_date || (a.universe_dates ?? []).some((d) => d > a.max_date!)))
          return textResult(`요청 기간이 max_date(${a.max_date})를 넘습니다. 잠긴 기간은 계산하지 않습니다. end를 ${a.max_date} 이전으로 줄여 주세요.`);
        if (+a.end.slice(0, 4) - +a.start.slice(0, 4) > 5) return textResult("한 번에 5년 이내로 나눠서 요청해 주세요 (서버 시간 제한).");
        if (a.start < "20160401" && a.signals.some((s) => s.name === "quality" || s.name === "disclosure"))
          return textResult("quality와 disclosure는 DART 자료가 필요해 2016-04-01 이후 시작만 됩니다. 그 전은 주가만 쓰는 재료로 시험해 주세요.");
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const keys = { krx: resolveKrxKey(), dart: resolveDartKey(), ecos: resolveEcosKey(), fred: resolveFredKey(), fsc: optionalFscKey() };
        if (!(await isTradingDay(keys, a.start))) return textResult(`${a.start}은 거래일이 아닙니다. 거래일로 시작해 주세요.`);
        let uni = a.universe_dates;
        if (!uni) {
          uni = [a.start];
          for (let y = +a.start.slice(0, 4) + 1; y <= +a.end.slice(0, 4); y++) {
            const d = await firstTradingDayFrom(keys, `${y}0101`, a.end);
            if (d) uni.push(d);
          }
        }
        uni = [...new Set(uni)].sort();
        if (uni[0] > a.start) uni = [a.start, ...uni];
        const signals = a.signals as Signal[];
        const needs = Math.max(0, a.above_ma_days ?? 0, ...signals.map(signalNeeds));
        const lookbackDays = Math.max(200, Math.ceil(needs * 1.5) + 30);
        const usesFin = signals.some((s) => s.name === "quality" || s.name === "disclosure");
        const dart = usesFin ? "full" : a.per_sector_top || a.sector_max ? "sector" : "none";
        const { input, report } = await buildInput(keys, {
          start: a.start,
          end: a.end,
          universeDates: uni,
          kospiN: a.kospi_n,
          kosdaqN: a.kosdaq_n,
          lookbackDays,
          dart,
        });
        const recipe: Recipe = {
          signals,
          topN: a.top_n,
          perSectorTop: a.per_sector_top,
          sectorMax: a.sector_max,
          aboveMaDays: a.above_ma_days,
          weighting: a.weighting,
          rebalance: a.rebalance,
          tranches: a.tranches,
          marketFilter: a.market_filter ? { maDays: a.market_filter.ma_days, exposureBelow: a.market_filter.exposure_below } : undefined,
          stopPct: a.stop_pct,
          costBuy: a.cost_buy,
          costSell: a.cost_sell,
          badDelistZero: a.bad_delist_zero,
        };
        const es = report.eventStats;
        // A filing score with holes is not a result: stop, keep what was read, and let the next run continue.
        if (signals.some((x) => x.name === "disclosure") && (es.contractSkipped > 0 || (es.delistSkipped ?? 0) > 0 || (es.holderDocSkipped ?? 0) > 0 || (es.holderSkipped ?? 0) > 0)) {
          await storeFlush(25000).catch(() => undefined);
          return textResult(
            `공시 원문을 시간 안에 다 읽지 못해 계산을 멈췄습니다. 상장폐지 관련 ${es.delistSkipped ?? 0}건, 공급계약 ${es.contractSkipped}건, 5% 대량보유 보고서 ${es.holderDocSkipped ?? 0}건, 대량보유 조회 실패 ${es.holderSkipped ?? 0}개 회사 남음. 읽은 것은 저장했으니 같은 설정으로 다시 부르면 이어서 읽습니다.`
          );
        }
        const skipTxt = dart === "full" ? `공급계약 원문: ${es.contractChecked}건 읽음, 시간 제한으로 생략 ${es.contractSkipped}건 · 5% 보고 ${es.holderChecked}건 확인(DART API에 없어 원문으로 읽음 ${es.holderDocs ?? 0}건, 읽지 못함 ${es.holderDocUnread ?? 0}건, 생략 ${es.holderDocSkipped ?? 0}건)` : "";
        if (a.count_only) {
          const rows = countStrategy(input, recipe);
          await storeFlush(20000).catch(() => undefined);
          const avg = (f: (x: (typeof rows)[number]) => number) => pct1(rows.reduce((q, x) => q + f(x), 0) / Math.max(1, rows.length));
          const kinds: Record<string, number> = {};
          for (const x of rows) for (const [k, v] of Object.entries(x.kinds)) kinds[k] = (kinds[k] ?? 0) + v;
          const tot = Object.values(kinds).reduce((q, v) => q + v, 0);
          const KIND: Record<string, string> = { buyback: "자사주 취득·소각", contract: "공급계약", holder: "5% 대량보유 증가" };
          return textResult(
            [
              `## 사전 점검 (수만 셈, 수익률은 계산해 보여 주지 않음) ${a.start} ~ ${a.end}`,
              describe(recipe),
              `유니버스: ${report.universes.map((u) => `${u.date}(KOSPI ${u.kospi} + KOSDAQ ${u.kosdaq}, 지주사 제외 ${u.holdco})`).join(" · ")}`,
              "",
              mdTable(
                ["결정일 수", "후보 평균", "후보 최소", "가점 회사 평균", "가점 회사 최소", `가점 회사 ${a.top_n}개 이상인 결정일`, `${a.top_n}개를 채운 결정일`, "뽑힌 종목 중 가점 회사 평균"],
                [[String(rows.length), fmt(avg((x) => x.candidates)), String(Math.min(...rows.map((x) => x.candidates))), fmt(avg((x) => x.positive)), String(Math.min(...rows.map((x) => x.positive))), `${rows.filter((x) => x.positive >= a.top_n).length} (${pct1((100 * rows.filter((x) => x.positive >= a.top_n).length) / Math.max(1, rows.length))}%)`, String(rows.filter((x) => x.picks >= a.top_n).length), fmt(avg((x) => x.positivePicks))]]
              ),
              "",
              "### 가점의 종류 (회사·결정일마다 한 번씩 셈)",
              mdTable(["종류", "건수", "비율 %"], Object.entries(kinds).sort((x, y) => y[1] - x[1]).map(([k, v]) => [KIND[k] ?? k, String(v), fmt(pct1((100 * v) / Math.max(1, tot)))])),
              "",
              "### 결정일별",
              "```csv\ndate,candidates,positive,picks,positive_picks,buyback,contract,holder\n" + rows.map((x) => [x.date, x.candidates, x.positive, x.picks, x.positivePicks, x.kinds.buyback ?? 0, x.kinds.contract ?? 0, x.kinds.holder ?? 0].join(",")).join("\n") + "\n```",
              "",
              skipTxt,
              "모의 백테스트이며 투자 조언이 아닙니다.",
            ].join("\n")
          );
        }
        const t0 = Date.now();
        const res = runStrategy(input, recipe);
        const ew = runStrategy(input, { ...recipe, signals: [], aboveMaDays: undefined, perSectorTop: undefined, sectorMax: undefined, weighting: "equal", tranches: 1, marketFilter: undefined, stopPct: null });
        const kospiNav = res.dates.map((d) => {
          const k = Object.keys(input.kospi).filter((x) => x <= d).sort().pop();
          return k ? input.kospi[k] : NaN;
        });
        const k0 = kospiNav[0];
        const kNav = kospiNav.map((v) => (v / k0) * 1e8);

        // yearly table
        const yr = yearlyStats(res.dates, res.nav);
        const yrK = yearlyStats(res.dates, kNav);
        const yrE = yearlyStats(res.dates, ew.nav);
        const tradesIn = (from: string, to: string) => res.rebalances.filter((r) => r.date > from && r.date <= to).length;
        const yearRows = yr.map((r, i) => [
          r.year === res.dates[0].slice(0, 4) ? `${r.year} (${res.dates[0].slice(4, 6)}/${res.dates[0].slice(6)}~)` : r.year,
          fmt(r.ret), fmt(r.vol), fmt(r.sharpe), fmt(r.mdd), fmt(yrK[i]?.ret), fmt(yrE[i]?.ret), String(tradesIn(res.dates[r.from], res.dates[r.to])),
        ]);
        const all = stats(res.nav), allK = stats(kNav), allE = stats(ew.nav);
        const years = (res.nav.length - 1) / 250;
        const cagr = (n: number[]) => pct1((Math.pow(n[n.length - 1] / n[0], 1 / Math.max(years, 1 / 250)) - 1) * 100);
        const summary = mdTable(
          ["", "누적 수익률 %", "연환산 %", "변동성 %", "샤프", "MDD %", "연 회전율(배)"],
          [
            ["전략", fmt(all.ret), fmt(cagr(res.nav)), fmt(all.vol), fmt(all.sharpe), fmt(all.mdd), fmt(turnover(res))],
            ["KOSPI", fmt(allK.ret), fmt(cagr(kNav)), fmt(allK.vol), fmt(allK.sharpe), fmt(allK.mdd), "-"],
            ["유니버스 동일가중", fmt(allE.ret), fmt(cagr(ew.nav)), fmt(allE.vol), fmt(allE.sharpe), fmt(allE.mdd), fmt(turnover(ew))],
          ]
        );

        // holding-count comparison
        let countTable = "";
        const counts = [...new Set([a.top_n, ...(a.top_n_compare ?? [])])].sort((x, y) => x - y);
        if (counts.length > 1 && signals.length) {
          const rows = counts.map((n) => {
            const r = n === a.top_n ? res : runStrategy(input, { ...recipe, topN: n });
            const s = stats(r.nav);
            return [`${n}${n === a.top_n ? " (기준)" : ""}`, fmt(s.ret), fmt(cagr(r.nav)), fmt(s.vol), fmt(s.sharpe), fmt(s.mdd), fmt(turnover(r))];
          });
          countTable = `\n\n### 종목 수별 비교 (같은 레시피)\n${mdTable(["종목 수", "누적 %", "연환산 %", "변동성 %", "샤프", "MDD %", "연 회전율"], rows)}`;
        }

        // month-end NAV
        const me = monthEnds(res.dates);
        const navCsv = ["month,strategy_nav,kospi_nav,ew_nav,strategy_month_pct"];
        let prev = res.nav[0];
        for (const k of me) {
          navCsv.push([res.dates[k].slice(0, 6), Math.round(res.nav[k]), Math.round(kNav[k]), Math.round(ew.nav[k]), pct1((res.nav[k] / prev - 1) * 100)].join(","));
          prev = res.nav[k];
        }

        // rebalance log
        const rb = a.detail === "full" ? res.rebalances : res.rebalances.slice(-12);
        const rbCsv = ["date,sleeve,exposure,picks(name:weight),added,removed"];
        for (const r of rb)
          rbCsv.push([r.date, r.sleeve + 1, r.exposure, `"${r.picks.map((p) => `${p.name}:${p.w}`).join(" ")}"`, `"${r.added.join(" ")}"`, `"${r.removed.join(" ")}"`].join(","));

        await storeFlush(20000).catch(() => undefined);
        const uniTxt = report.universes.map((u) => `${u.date}(KOSPI ${u.kospi}${u.kosdaq ? ` + KOSDAQ ${u.kosdaq}` : ""}, 지주사 제외 ${u.holdco})`).join(" · ");
        const notes = [
          ...res.warnings,
          res.delisted.length ? `시세가 끊겨 ${a.bad_delist_zero ? "정리(부실·이유 불명은 0원, 나머지는 마지막 가격)" : "마지막 가격으로 정리"} ${res.delisted.length}건: ${[...new Set(res.delisted)].slice(0, 12).join(", ")}` : "",
          a.bad_delist_zero ? `유니버스 동일가중에도 같은 규칙 적용 (정리 ${ew.delisted.length}건, 그중 부실·이유 불명 ${ew.delisted.filter((x) => x.endsWith("이유 불명")).length}건)` : "",
          skipTxt,
          res.stops ? `손절 매도 ${res.stops}건` : "",
          dart === "none" ? "업종·재무·공시 자료는 쓰지 않았습니다 (레시피에 필요 없음)." : dart === "sector" ? "DART에서는 업종 코드만 썼습니다." : "",
        ].filter(Boolean);
        const text = [
          `## 전략 백테스트 ${a.start} ~ ${res.dates[res.dates.length - 1]}`,
          describe(recipe),
          `유니버스: ${uniTxt}`,
          "",
          summary,
          "",
          "### 연도별",
          mdTable(["연도", "수익률 %", "변동성 %", "샤프", "MDD %", "KOSPI %", "동일가중 %", "리밸런싱"], yearRows),
          countTable,
          "",
          "### 월말 NAV (1억 원 시작)",
          "```csv\n" + navCsv.join("\n") + "\n```",
          "",
          `### 리밸런싱 기록 (${a.detail === "full" ? "전체" : "최근 12회"}, 비중은 NAV 대비)`,
          "```csv\n" + rbCsv.join("\n") + "\n```",
          notes.length ? `\n참고: ${notes.join(" · ")}` : "",
          `\n거래 ${res.trades}건 · 계산 ${Math.round((Date.now() - t0) / 100) / 10}초 · 자료 준비 ${report.timings.total}초 (시세 저장분 ${report.timings.fsc_days}일, KRX ${report.timings.krx_days}일, DART 호출 ${report.timings.dart_calls}회) · 저장소 사용 ${storeStats.hits}건, 새로 받음 ${storeStats.misses}건`,
          "\n모의 백테스트이며 투자 조언이 아닙니다.",
        ].join("\n");
        return textResult(text);
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
