import type { SectorCap } from "@/lib/backtest/caps";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { attribution, runBacktest, stats, type EngineResult } from "@/lib/backtest/engine";
import { buildInput, macroCoverageNote, sectorLabel } from "@/lib/backtest/data";
import { kricsLabel } from "@/lib/backtest/krics";
import { scorecard, SCORE_ROWS } from "@/lib/backtest/metrics";
import { runTrading } from "@/lib/backtest/trading";
import { resetStoreStats, storeBackend, storeEnabled, storeFlush, storeForget, storeStats } from "@/lib/backtest/store";
import { macroStoreNote, resetMacroStoreStats } from "@/lib/backtest/macrostore";

const ymd = z.string().regex(/^\d{8}$/);
const csv = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const won = (x: number) => Math.round(x).toLocaleString("ko-KR");

export function registerBacktestTools(server: McpServer) {
  server.registerTool(
    "fund_backtest",
    {
      title: "퀄리티 롱온리 펀드 백테스트 (서버 계산)",
      description: [
        "Runs the long-only quality fund backtest entirely on the server over a wide universe",
        "(default: top 200 KOSPI + top 150 KOSDAQ common stocks by market cap on each universe date,",
        "an approximation of KOSPI200 / KOSDAQ150). Rules: holding companies excluded; losses, debt ratio",
        ">200%, revenue <1,000억 excluded; quality score (max 60, percentile of ROE 30%, OPM 25%, low debt 15%,",
        "revenue growth 15%, operating-profit growth 15%) + trend (60-day drawdown: within -15% → 20, -30% → 10)",
        "(financials: latest periodic report after its legal filing deadline — annual 4/1, Q1 5/16, half 8/15, Q3 11/15 — trailing-12-month income, latest balance sheet, growth = year-to-date vs same period last year)",
        "+ disclosure events from every DART filing of each company (90 days: rights issue/CB/BW/EB/capital reduction -15, largest-shareholder change -10,",
        "embezzlement/breach of trust -15, business suspension -10, unfaithful-disclosure designation -10, lawsuit -5, treasury-share sale -5, merger/split -5, buyback/cancellation +5 each up to +10,",
        "5% holding report (general form) ±5 by direction, supply contract +5 (≥10% of revenue) / +10 (≥30%), contract cancelled -10);",
        "blocking disclosures (tender offer by another party, delisting/listing review, administrative issue, audit opinion, default/rehabilitation, trading halt for 5 days or until lifted; share exchanges are reference only) exclude the name and sell a holding at the next day's open;",
        "annualized 20-day volatility under 5% (price pinned) is left out; a holding whose prices end (delisted) is settled at its last price; + sector momentum score by default (DART industry, cap-weighted 3-month return from 63 to 5 trading days back, top quarter of sectors +5, bottom quarter -5); total ≥45, up to 10 names, skip correlation ≥0.85;",
        "inverse 20-day volatility weights, 20% name cap, 30% sector cap (KSIC 3-digit from DART; sector_scheme=krics uses KRX industry groups instead, krics_test compares the two);",
        "macro signals set equity exposure 90/75/55%; -15% stop, NAV -10% halves every holding (stops, disclosure exits and the NAV rule are decided at a close and sold at the next day's open);",
        "rebalance on the first trading day of each month by default (week or quarter selectable) decided on the prior close and traded at the rebalance day's opening price, 2%p band; macro weekly data used only from Tuesday after the week ends (publication lag); costs 0.1%/0.2%.",
        "Needs krx_key, dart_key, ecos_key and fred_key in the connector URL. Takes 1–4 minutes. A multi-year window (e.g. 2020-04-02 to 2024-12-30 with universe dates every January and July) runs as one continuous fund and adds a year-by-year table; filing lists are stored per company and calendar year, so the first long run may stop early and ask to be run again with the same settings until everything is stored. Paper trading only.",
      ].join(" "),
      inputSchema: {
        start: ymd.default("20260102").describe("Base date (trading day): NAV is 1억 at this close"),
        end: ymd.default("20261130").describe("Last date"),
        universe_dates: z.array(ymd).min(1).max(12).default(["20260102", "20260630"]).describe("Trading days on which the universe is re-ranked by market cap; each applies from the next day. Up to 12, so a multi-year run can re-rank every January and July (e.g. 2020-04-02 to 2024-12-30: 10 dates)"),
        kospi_n: z.number().int().min(10).max(400).default(200),
        kosdaq_n: z.number().int().min(0).max(300).default(150),
        variants: z.boolean().default(true).describe("Also rerun without stop rules / without the correlation filter"),
        krx_parallel: z.number().int().min(4).max(40).default(24).describe("Concurrent KRX requests (lower it if KRX starts refusing)"),
        price_source: z.enum(["auto", "fsc", "krx", "marcap"]).default("auto").describe("Daily prices: auto = 공공데이터포털 금융위원회_주식시세정보 (fsc_key in the connector URL; data from 2020-01-02) with KRX for earlier days and for days not yet published, or KRX only when there is no fsc_key; fsc / krx = that source only; marcap = the old GitHub dataset"),
        rebalance: z.enum(["week", "month", "quarter"]).default("month").describe("Rebalance frequency of the base run (the live fund uses month)"),
        sector_test: z.boolean().default(false).describe("Also compare sector definitions (DART industry code vs clusters of stocks that move together) and sector signals: sector 3-month relative strength score (top quarter of sectors +5, bottom quarter -5), sector below its 60-day average -10, and index-aware caps (name cap max(20%, 0.8 × its universe cap weight), sector cap max(30%, 0.8 × sector weight)), alone and combined"),
        sector_score: z.boolean().default(true).describe("Base run adds the DART-industry sector momentum score (3 months, top/bottom quarter of sectors ±5) as the live fund does from January 2027; false = the earlier rules without it"),
        valuation_test: z.boolean().default(false).describe("Also compare valuation scores on top of the base run: PER (market cap ÷ trailing net income) or PBR rank among eligible stocks or within the DART industry; cheapest share +points, most expensive share -points"),
        exec_test: z.boolean().default(false).describe("Also compare execution prices: everything at the prior close (old, not tradable), rebalance at the open but stops at the same close, everything at the open (current default), rebalance sells at the prior close and buys at the open"),
        scorecard: z.boolean().default(true).describe("Fund scorecard: return, volatility, Sharpe, Sortino, MDD, Calmar, longest underwater stretch, CVaR 5%, worst day/month, beta, Jensen alpha, tracking error, information ratio, monthly win rate, up/down capture, plus portfolio structure — for the fund, the earlier rules without the sector score, and KOSPI"),
        daily_csv: z.boolean().default(false).describe("Also output daily values (fund, earlier rules, KOSPI) as CSV, for joining several runs"),
        trend_test: z.boolean().default(false).describe("Also compare the 60-day trend score on (current rule) vs off (every name gets the same 20 points, so only ranking and selection change), with how often the two runs pick different names"),
        sector_random: z.number().int().min(0).max(500).default(0).describe("Also run the fund this many times with the sector momentum points handed to randomly relabeled sectors (seeds 1..N, KSIC base run only), to see whether the real sector score beats luck; gives the rank of the real run and one CSV row per seed"),
        earn_test: z.boolean().default(false).describe("Also compare earnings-quality rules: one quarter over 50/60% of the last 4 quarters' operating profit -5/-10, latest quarter's operating profit below both the previous quarter and the same quarter a year earlier -5/-10, growth = median of the last 4 quarters' year-on-year growth, and combinations"),
        fix_test: z.boolean().default(false).describe("Also compare: no re-entry for one rebalance after a stop or disclosure sale, the NAV -10% rule also halving the next rebalance's equity target, and both"),
        sector_scheme: z.enum(["ksic", "krics"]).default("ksic").describe("Sector definition of the base run and its variants (sector score and 30% cap): ksic = DART industry code, 3 digits (the live fund's rule); krics = KRX industry group (KRICS level 2, from the KRX index site; membership on the end date and each universe date, dates before 2025-01-02 use 2025-01-02, stocks missing from the lists get the KRICS group most of their KSIC code belongs to)"),
        theme_test: z.boolean().default(false).describe("Also compare the sector momentum score by business theme (from each company's annual report '사업의 내용', the dictionary of business_themes; companies with no theme keep their KSIC 3-digit sector) with the current KSIC 3-digit rule, with the 30% cap by KSIC or by theme. Collect the reports first with business_themes"),
        theme_patch: z.string().optional().describe("JSON changes to the theme dictionary for theme_test, as in business_themes patch"),
        cap_test: z.boolean().default(false).describe("Also compare sector caps: 30% of the whole fund with the excess left in cash (current rule) / 30% of the fund with the excess handed to the other picks / 35% of the invested part with the excess handed over / 35% of the invested part with the excess in cash; name cap 20% in all. Adds year-by-year returns, the average invested share and how large the biggest sector was within the invested part"),
        combo_test: z.boolean().default(false).describe("Also compare sector definitions used separately for the momentum score and for the 30% sector cap: KSIC 3-digit / KSIC 4-digit / KRICS group for momentum × KSIC 3-digit / KRICS group for the cap, plus how many sectors of each definition have 3+ stocks"),
        krics_test: z.boolean().default(false).describe("Also compare KSIC vs KRICS sector definitions: definition only (30% cap) and with the sector momentum score, plus how concentrated each run's picks were by its own sectors and by KRICS groups"),
        sector_mom_test: z.boolean().default(false).describe("Also test the DART-industry sector momentum score over lookback 1/3/6 months × top/bottom share 1/4 or 1/3 × points ±3/±5/±10 (the base run has no sector score)"),
        core_test: z.boolean().default(false).describe("Also compare core-satellite: a share of the fund (0/30/50/70%) held in a KOSPI index fund (proxy: KOSPI price index, no dividends, 0.05% cost on rebalanced amount), the rest in the quality fund, sleeves reset to target on the first trading day of each month"),
        prelim_test: z.boolean().default(false).describe("Also read preliminary earnings filings (영업(잠정)실적) and compare: off / faster TTM financials / operating-profit momentum score / both. Takes longer: give event_budget_sec 150-180"),
        weighting_test: z.boolean().default(false).describe("Also compare weighting (inverse volatility / equal / score) × diversification (correlation filter / max 2 names per sector / both), using the base run's rebalance and the -15% stop"),
        trading: z.boolean().default(false).describe("Also compare daily signal trading: technical only / + disclosures / + macro / + quality top 60 (stop -15%, 10 slots, equal weight)"),
        matrix: z.boolean().default(false).describe("Also run a grid: per-name stop -5/-10/-15/-20%/none × rebalance weekly/monthly/quarterly (NAV -10% rule kept), plus a no-stop-no-NAV-rule row"),
        event_budget_sec: z.number().int().min(10).max(200).default(100).describe("Seconds allowed for reading supply-contract filings; the rest stay unscored"),
        detail: z.enum(["summary", "full"]).default("full").describe("full adds daily NAV, all trades and weekly decisions as CSV"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ start, end, universe_dates, kospi_n, kosdaq_n, variants, detail, krx_parallel, event_budget_sec, matrix, rebalance, trading, price_source, weighting_test, prelim_test, core_test, sector_test, sector_mom_test, sector_score, sector_scheme, krics_test, combo_test, theme_test, theme_patch, cap_test, valuation_test, exec_test, fix_test, trend_test, sector_random, earn_test, scorecard: wantScore, daily_csv }) => {
      try {
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const keys = { krx: resolveKrxKey(), dart: resolveDartKey(), ecos: resolveEcosKey(), fred: resolveFredKey(), fsc: optionalFscKey() };
        const { input, report } = await buildInput(keys, { start, end, universeDates: universe_dates, kospiN: kospi_n, kosdaqN: kosdaq_n, krxParallel: krx_parallel, eventBudgetMs: event_budget_sec * 1000, priceSource: price_source, prelim: prelim_test, krics: sector_scheme === "krics" || krics_test || combo_test, themes: theme_test, themeBudgetMs: 40000, themePatch: theme_patch ? JSON.parse(theme_patch) : undefined });
        const t = Date.now();
        if ((report.eventStats.delistSkipped ?? 0) > 0) {
          await storeFlush(25000).catch(() => undefined);
          throw new Error(
            `상장폐지 관련 공시 원문을 시간 안에 다 읽지 못했습니다: ${report.eventStats.delistSkipped}건 남음. 읽은 것은 저장했으니 같은 설정으로 다시 실행하면 이어서 읽습니다.`
          );
        }
        if ((report.eventStats.holderSkipped ?? 0) > 0) {
          await storeFlush(25000).catch(() => undefined);
          throw new Error(
            `5% 대량보유 보고를 아직 다 읽지 못했습니다: ${report.eventStats.holderSkipped}개 회사 남음. 읽은 것은 저장했으니 같은 설정으로 다시 실행하면 이어서 읽습니다.`
          );
        }
        if ((report.eventStats.holderDocSkipped ?? 0) > 0) {
          await storeFlush(25000).catch(() => undefined);
          throw new Error(
            `5% 대량보유 보고서 원문을 시간 안에 다 읽지 못했습니다: ${report.eventStats.holderDocs ?? 0}건 읽음, ${report.eventStats.holderDocSkipped}건 남음. 읽은 것은 저장했으니 같은 설정으로 다시 실행하면 이어서 읽습니다. 점수가 빠진 결과를 내지 않으려고 이번 계산은 멈췄습니다.`
          );
        }
        if (report.eventStats.contractSkipped > 0) {
          // Unread supply contracts change the scores (a first long run spends its time on filing lists).
          // Their texts are stored as they are read, so another run with the same settings continues.
          await storeFlush(25000).catch(() => undefined);
          throw new Error(
            `공급계약 원문을 시간 안에 다 읽지 못했습니다: ${report.eventStats.contractChecked}건 읽음, ${report.eventStats.contractSkipped}건 남음. 읽은 것은 저장했으니 같은 설정으로 다시 실행하면 이어서 읽습니다. 공급계약 점수가 빠진 결과를 내지 않으려고 이번 계산은 멈췄습니다.`
          );
        }
        const SRC = sector_scheme === "krics" ? ("krics" as const) : ("dart" as const);
        const SEC = sector_score ? ({ source: SRC, mom: true } as const) : SRC === "krics" ? ({ source: "krics" } as const) : undefined;
        const base = runBacktest(input, { rebalance, sector: SEC });
        const runs: [string, EngineResult][] = [[`${sector_score ? "규칙 그대로 (섹터 모멘텀 포함)" : "규칙 그대로 (섹터 점수 없음)"}${SRC === "krics" ? " · KRICS 산업그룹" : ""}`, base]];
        if (variants) {
          runs.push(["손절·NAV규칙 끔", runBacktest(input, { rebalance, sector: SEC, noStop: true })]);
          runs.push(["상관필터 끔", runBacktest(input, { rebalance, sector: SEC, noCorr: true })]);
          runs.push(["둘 다 끔", runBacktest(input, { rebalance, sector: SEC, noStop: true, noCorr: true })]);
          runs.push(["5%·공급계약 공시 끔", runBacktest(input, { rebalance, sector: SEC, noExtra: true })]);
        }
        let grid: string[] = [];
        if (matrix) {
          const stops: [string, number | null][] = [["-5%", 0.05], ["-10%", 0.1], ["-15%", 0.15], ["-20%", 0.2], ["손절 없음", null]];
          const freqs: [string, "week" | "month" | "quarter"][] = [["1주", "week"], ["1개월", "month"], ["3개월", "quarter"]];
          const cell: Record<string, ReturnType<typeof stats> & { n: number; stops: number }> = {};
          for (const [fl, f] of freqs) {
            for (const [sl, sp] of stops) {
              const r = runBacktest(input, { stopPct: sp, rebalance: f, sector: SEC });
              cell[`${fl}|${sl}`] = { ...stats(r.nav.map((x) => x.nav)), n: r.trades.length, stops: r.trades.filter((x) => x.reason.startsWith("손절")).length };
            }
            const r = runBacktest(input, { stopPct: null, navRule: false, rebalance: f, sector: SEC });
            cell[`${fl}|손절·NAV 없음`] = { ...stats(r.nav.map((x) => x.nav)), n: r.trades.length, stops: 0 };
          }
          const cols = [...stops.map(([l]) => l), "손절·NAV 없음"];
          const tbl = (title: string, pick: (c: (typeof cell)[string]) => string | number) =>
            `\n#### ${title}\n` + mdTable(["리밸런싱 \\ 종목 손절", ...cols], freqs.map(([fl]) => [fl, ...cols.map((cl) => pick(cell[`${fl}|${cl}`]))]));
          grid = [
            `\n### 손절 × 리밸런싱 매트릭스 (NAV -10% 절반축소 규칙은 '손절·NAV 없음' 열만 끔)`,
            tbl("수익률 %", (c) => c.ret),
            tbl("최대낙폭 MDD %", (c) => c.mdd),
            tbl("샤프", (c) => c.sharpe),
            tbl("거래 건수 (손절 건수)", (c) => `${c.n} (${c.stops})`),
          ];
        }
        let ptest: string[] = [];
        if (prelim_test) {
          const rows: (string | number)[][] = [];
          for (const [label, op] of [
            ["잠정실적 안 씀 (현재)", {}],
            ["재무 반영만 앞당김", { prelimFin: true }],
            ["이익 모멘텀 점수만", { prelimScore: true }],
            ["둘 다", { prelimFin: true, prelimScore: true }],
          ] as [string, Parameters<typeof runBacktest>[1]][]) {
            const r = runBacktest(input, { rebalance, sector: SEC, ...op });
            const st = stats(r.nav.map((x) => x.nav));
            rows.push([label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length]);
          }
          const es = report.eventStats;
          ptest = [
            `\n### 잠정실적 활용 비교 (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래"], rows),
            `잠정실적 공시: 원문 확인 ${es.prelimRead ?? 0}건 · 숫자 읽음 ${es.prelimParsed ?? 0}건 · 시간 제한으로 생략 ${es.prelimSkipped ?? 0}건. 이익 모멘텀 점수(90일): 영업이익 적자전환 -10, 전년 동기 대비 -30% 이하 -5, +30% 이상 +5, 흑자전환 +5.`,
          ];
        }
        let wtest: string[] = [];
        if (weighting_test) {
          const ws: [string, "invvol" | "equal" | "score"][] = [["변동성 역가중 (현재)", "invvol"], ["동일가중", "equal"], ["점수 비례", "score"]];
          const ds: [string, "corr" | "sector2" | "both"][] = [["상관필터 (현재)", "corr"], ["업종당 2종목", "sector2"], ["둘 다", "both"]];
          const rows: (string | number)[][] = [];
          for (const [wl, w] of ws)
            for (const [dl, dv] of ds) {
              const r = runBacktest(input, { rebalance, sector: SEC, weighting: w, diversify: dv });
              const st = stats(r.nav.map((x) => x.nav));
              const avgN = r.decisions.length ? Math.round((r.decisions.reduce((a, d) => a + d.picks.length, 0) / r.decisions.length) * 10) / 10 : 0;
              rows.push([wl, dl, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, avgN]);
            }
          wtest = [
            `\n### 비중 방식 × 분산 규칙 (리밸런싱 ${rebalance}, 종목 손절 -15%, NAV 규칙 유지)`,
            mdTable(["비중", "분산", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "평균 편입 종목 수"], rows),
          ];
        }
        let xtest: string[] = [];
        if (exec_test) {
          const rows: (string | number)[][] = [];
          let fills = "";
          for (const [label, ex] of [
            ["① 모두 전일 종가 (이전 방식)", "close"],
            ["② 리밸런싱 당일 시가 · 손절 당일 종가", "open"],
            ["③ 모두 시가 (현재 기본)", "openAll"],
            ["④ 리밸런싱 매도 전일 종가 · 매수 당일 시가", "split"],
          ] as const) {
            const r = ex === "openAll" ? base : runBacktest(input, { rebalance, sector: SEC, exec: ex });
            const st = stats(r.nav.map((x) => x.nav));
            rows.push([label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length]);
            if (ex === "openAll" && r.openFills) fills = `시가 체결 ${r.openFills.used}회 · 시가 없음(전일 종가로 대신) ${r.openFills.missing}회`;
          }
          xtest = [
            `\n### 체결 가격 비교 (리밸런싱 ${rebalance}, 손절 -15%${SEC ? ", 섹터 모멘텀 포함" : ""})`,
            mdTable(["체결 방식", "수익률 %", "MDD %", "변동성 %", "샤프", "거래"], rows),
            `시가는 공공데이터포털(mkp)·KRX(TDD_OPNPRC)의 당일 시가를 분할·무상증자 조정. 손절·공시·NAV 규칙은 종가로 판단하고, '모두 시가'에서는 다음 거래일 시가에 매도. ④는 전일 종가 기준으로 비중을 정해 매도는 그 종가, 매수는 리밸런싱일 시가에 체결(손절·공시·NAV 매도는 당일 종가). ①②④는 같은 종가를 보고 그 종가에 체결하는 부분이 있어 실제로는 불가능. ${fills}`,
          ];
        }
        let ftest: string[] = [];
        if (fix_test) {
          const rows: (string | number)[][] = [];
          for (const [label, op] of [
            ["현재 규칙", {}],
            ["손절·공시 매도 후 1회 재편입 금지", { cooldown: true }],
            ["NAV 규칙 발동 시 다음 리밸런싱 목표 절반", { navHalfNext: true }],
            ["둘 다", { cooldown: true, navHalfNext: true }],
          ] as [string, Parameters<typeof runBacktest>[1]][]) {
            const r = Object.keys(op ?? {}).length ? runBacktest(input, { rebalance, sector: SEC, ...op }) : base;
            const st = stats(r.nav.map((x) => x.nav));
            const reb = r.trades.filter((x) => x.side === "매수").length;
            rows.push([label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, reb]);
          }
          ftest = [
            `\n### 규칙 보완 비교 (리밸런싱 ${rebalance}, 모두 시가 체결${SEC ? ", 섹터 모멘텀 포함" : ""})`,
            mdTable(["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "매수"], rows),
          ];
        }
        let dtest: string[] = [];
        if (trend_test) {
          const off = runBacktest(input, { rebalance, sector: SEC, trendFlat: 20 });
          const rows = ([["추세 점수 있음 (현재 규칙)", base], ["추세 점수 없음 (모두 20점)", off]] as [string, EngineResult][]).map(([label, r]) => {
            const st = stats(r.nav.map((x) => x.nav));
            const picks = r.decisions.flatMap((d) => d.picks);
            return [label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, r.trades.filter((x) => x.reason.startsWith("손절")).length, picks.length, picks.filter((x) => x.dd <= -15).length];
          });
          // Compare the names of each decision date; both runs decide on the same dates.
          const offBy = new Map(off.decisions.map((d) => [d.date, new Set(d.picks.map((x) => x.code))]));
          let onlyOn = 0, dates = 0;
          for (const d of base.decisions) {
            const o = offBy.get(d.date);
            if (!o) continue;
            dates++;
            onlyOn += d.picks.filter((x) => !o.has(x.code)).length;
          }
          dtest = [
            `\n### 추세 점수 유무 비교 (리밸런싱 ${rebalance}, 모두 시가 체결${SEC ? ", 섹터 모멘텀 포함" : ""})`,
            mdTable(["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "손절", "편입(누적)", "그중 60일 고점 대비 -15% 이하"], rows),
            `'없음'은 60일 고점 대비 낙폭과 상관없이 모든 종목에 20점을 줘서 순위와 45점 기준에 추세가 영향을 주지 않게 한 것. 나머지 규칙은 같음. 결정일 ${dates}번에서 추세 점수가 있을 때만 뽑힌 종목은 모두 ${onlyOn}개(누적).`,
          ];
        }
        let rtest: string[] = [];
        if (sector_random > 0) {
          if (!sector_score || SRC === "krics") rtest = ["\n### 섹터 점수 무작위 비교\nsector_score=true, sector_scheme=ksic일 때만 계산합니다."];
          else {
            const t0 = Date.now();
            const res: { seed: number; ret: number; mdd: number; sharpe: number }[] = [];
            for (let seed = 1; seed <= sector_random && Date.now() - t0 < 120_000; seed++) {
              const st = stats(runBacktest(input, { rebalance, sector: SEC, sectorShuffle: seed }).nav.map((x) => x.nav));
              res.push({ seed, ret: st.ret, mdd: st.mdd, sharpe: st.sharpe });
            }
            const real = stats(base.nav.map((x) => x.nav));
            const none = stats(runBacktest(input, { rebalance }).nav.map((x) => x.nav));
            const at = (k: "ret" | "mdd" | "sharpe", q: number) => {
              const v = res.map((x) => x[k]).sort((a, b) => a - b);
              return v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))];
            };
            const row = (label: string, k: "ret" | "mdd" | "sharpe") => {
              const n = res.filter((x) => x[k] >= real[k]).length; // MDD is negative, so higher is better for all three
              return [label, real[k], none[k], at(k, 0.05), at(k, 0.5), at(k, 0.95), `${n} / ${res.length}`, Math.round((1000 * (n + 1)) / (res.length + 1)) / 10];
            };
            rtest = [
              `\n### 섹터 점수 무작위 비교 (리밸런싱 ${rebalance}, 시드 1~${res.length}, ${Math.round((Date.now() - t0) / 1000)}초${res.length < sector_random ? `, 시간 제한으로 ${sector_random - res.length}개 생략` : ""})`,
              mdTable(["지표", "실제 섹터 점수", "섹터 점수 없음", "무작위 하위 5%", "무작위 중간값", "무작위 상위 5%", "실제 이상인 무작위", "상위 몇 %"], [row("수익률 %", "ret"), row("MDD %", "mdd"), row("샤프", "sharpe")]),
              "무작위: 업종끼리 이름표를 섞어 다른 업종의 모멘텀 점수를 받게 한 것(한 시드 안에서는 끝까지 같은 짝). 점수의 크기·개수·달마다 이어지는 정도는 거의 그대로이고 자기 업종의 모멘텀과의 연결만 끊음. 상위 몇 % = (실제 이상인 무작위 수 + 1) ÷ (무작위 수 + 1).",
              "\n#### 시드별 결과 (CSV)\n```csv\nseed,ret,mdd,sharpe\n" + res.map((x) => `${x.seed},${x.ret},${x.mdd},${x.sharpe}`).join("\n") + "\n```",
            ];
          }
        }
        let etest: string[] = [];
        if (earn_test) {
          const rows: (string | number)[][] = [];
          type EQ = NonNullable<NonNullable<Parameters<typeof runBacktest>[1]>["earnQ"]>;
          const sets: [string, EQ | null][] = [
            ["현재 규칙", null],
            ["A 쏠림 60% → -10", { concShare: 0.6, concPts: 10 }],
            ["A 쏠림 50% → -10", { concShare: 0.5, concPts: 10 }],
            ["A 쏠림 60% → -5", { concShare: 0.6, concPts: 5 }],
            ["B 둔화 → -5", { decelPts: 5 }],
            ["B 둔화 → -10", { decelPts: 10 }],
            ["C 성장률 = 최근 4분기 전년비 중간값", { medGrowth: true }],
            ["A(60%,-10) + B(-5)", { concShare: 0.6, concPts: 10, decelPts: 5 }],
            ["A(60%,-10) + C", { concShare: 0.6, concPts: 10, medGrowth: true }],
            ["A + B + C", { concShare: 0.6, concPts: 10, decelPts: 5, medGrowth: true }],
          ];
          for (const [label, eq] of sets) {
            const r = eq ? runBacktest(input, { rebalance, sector: SEC, earnQ: eq }) : base;
            const st = stats(r.nav.map((x) => x.nav));
            const hits = eq ? r.decisions.reduce((a, d) => a + d.picks.filter((p) => p.eq).length, 0) : 0;
            const sc = scorecard(r.nav.map((x) => x.date), r.nav.map((x) => x.nav), r.nav.map((x) => x.kospi));
            rows.push([label, st.ret, st.mdd, st.vol, st.sharpe, sc.sortino, sc.calmar, sc.underwater, sc.cvar5, sc.alpha, sc.ir, sc.winMonths, sc.upCapture, sc.downCapture, r.trades.length, hits]);
          }
          etest = [
            `\n### 이익의 질 규칙 비교 (리밸런싱 ${rebalance}, 모두 시가 체결${SEC ? ", 섹터 모멘텀 포함" : ""})`,
            mdTable(["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "소르티노", "칼마", "수중(일)", "CVaR5 %", "알파 %", "정보비율", "월승률 %", "상승포착 %", "하락포착 %", "거래", "감점 편입"], rows),
            `분기 영업이익은 정기보고서 누적값의 차이(공시 기한 다음 날부터 사용). A: 최근 4분기 영업이익 합이 양수이고 한 분기가 그 합의 기준 비율을 넘으면 감점. B: 최근 분기 영업이익이 직전 분기와 전년 같은 분기보다 모두 작으면 감점. C: 퀄리티의 매출·영업이익 성장률을 누적 대비 대신 최근 4분기 각각의 전년 같은 분기 대비 성장률 중간값으로.`,
          ];
        }
        let vtest: string[] = [];
        if (valuation_test) {
          type V = NonNullable<Parameters<typeof runBacktest>[1]>["value"];
          const vs: [string, V][] = [
            ["현재 기본 (밸류 점수 없음)", undefined],
            ["PER 전체 순위 · 싼 20% +5 / 비싼 20% -5", { metric: "per", scope: "all", frac: 0.2, pts: 5 }],
            ["PER 업종 내 순위 · 20% ±5", { metric: "per", scope: "sector", frac: 0.2, pts: 5 }],
            ["PBR 전체 순위 · 20% ±5", { metric: "pbr", scope: "all", frac: 0.2, pts: 5 }],
            ["PER 비싼 20% 감점만 -5", { metric: "per", scope: "all", frac: 0.2, pts: 5, penaltyOnly: true }],
            ["PER 전체 · 20% ±10", { metric: "per", scope: "all", frac: 0.2, pts: 10 }],
            ["PER 전체 · 1/3 ±5", { metric: "per", scope: "all", frac: 1 / 3, pts: 5 }],
          ];
          const rows: (string | number)[][] = [];
          for (const [label, v] of vs) {
            const r = v ? runBacktest(input, { rebalance, sector: SEC, value: v }) : base;
            const st = stats(r.nav.map((x) => x.nav));
            rows.push([label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length]);
          }
          vtest = [
            `\n### 밸류에이션 점수 비교 (기본 규칙${SEC ? " + 섹터 모멘텀" : ""} 위에 추가, 리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래"], rows),
            `PER = 시가총액 ÷ 최근 12개월 순이익, PBR = 시가총액 ÷ 최근 자본총계 (공시 기한이 지난 재무 기준). 시가총액은 유니버스 기준일 시총 × 이후 주가 변화로 추정. 순위는 퀄리티 적격 종목(흑자·부채비율 200% 이하·매출 1,000억 이상) 안에서 매김. 업종 내 순위는 DART 업종에 4종목 이상일 때만.`,
          ];
        }
        let mtest: string[] = [];
        if (sector_mom_test) {
          const nb = runBacktest(input, { rebalance });
          const bs = stats(nb.nav.map((x) => x.nav));
          const rows: (string | number)[][] = [["섹터 점수 없음", "-", "-", bs.ret, bs.mdd, bs.sharpe, nb.trades.length]];
          for (const [ml, md] of [["1개월", 21], ["3개월", 63], ["6개월", 126]] as const)
            for (const [fl, fr] of [["1/4", 0.25], ["1/3", 1 / 3]] as const)
              for (const pts of [3, 5, 10]) {
                const r = runBacktest(input, { rebalance, sector: { source: "dart", mom: true, momDays: md, momFrac: fr, momPts: pts } });
                const st = stats(r.nav.map((x) => x.nav));
                rows.push([ml, fl, `±${pts}`, st.ret, st.mdd, st.sharpe, r.trades.length]);
              }
          mtest = [
            `\n### DART 업종 모멘텀 민감도 (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["기간", "상위·하위", "점수", "수익률 %", "MDD %", "샤프", "거래"], rows),
            `기간 = 섹터 수익률을 재는 기간(마지막 1주 제외). 상위·하위 = 섹터 순위에서 가점/감점을 주는 비율. 섹터 지수는 유니버스 시가총액 가중, 3종목 이상 섹터만.`,
          ];
        }
        let stest: string[] = [];
        if (sector_test) {
          const rows: (string | number)[][] = [];
          type Sec = NonNullable<Parameters<typeof runBacktest>[1]>["sector"];
          const vs: [string, string, Sec][] = [["-", "현재 (섹터 신호 없음)", undefined]];
          for (const [srcLabel, source] of [["DART 업종", "dart"], ["주가 군집", "cluster"]] as const) {
            vs.push([srcLabel, "업종 정의만 교체 (30% 한도·분산에 사용)", { source }]);
            vs.push([srcLabel, "섹터 모멘텀 점수", { source, mom: true }]);
            vs.push([srcLabel, "섹터 추세 감점", { source, trend: true }]);
            vs.push([srcLabel, "지수 비중 반영 한도", { source, caps: true }]);
            vs.push([srcLabel, "모멘텀 + 한도", { source, mom: true, caps: true }]);
            vs.push([srcLabel, "셋 다", { source, mom: true, trend: true, caps: true }]);
          }
          let lastDart: EngineResult["decisions"][number]["sectors"] | undefined;
          let lastClu: EngineResult["decisions"][number]["sectors"] | undefined;
          for (const [srcLabel, label, sec] of vs) {
            const r = runBacktest(input, { rebalance, sector: sec });
            const st = stats(r.nav.map((x) => x.nav));
            const semi = r.decisions.length
              ? Math.round((r.decisions.reduce((a, d) => a + d.picks.filter((p) => p.code === "005930" || p.code === "000660").reduce((x, p) => x + (p.w ?? 0), 0), 0) / r.decisions.length) * 10) / 10
              : 0;
            rows.push([srcLabel, label, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, semi]);
            if (sec?.mom && sec?.trend) {
              const ls = r.decisions[r.decisions.length - 1]?.sectors;
              if (sec.source === "cluster") lastClu = ls;
              else lastDart = ls;
            }
          }
          const lab = (xs: string[] | undefined) => (xs?.length ? xs.map((x) => (x.startsWith("C:") ? x.slice(2) : sectorLabel(x))).join(", ") : "-");
          stest = [
            `\n### 섹터 신호 비교 (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["업종 정의", "설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "삼성전자·SK하이닉스 평균 비중 %"], rows),
            `DART 업종 = KSIC 3자리. 주가 군집 = 리밸런싱마다 직전 120거래일(초반엔 있는 만큼) 일간 수익률에서 시장(동일가중) 수익률을 뺀 값의 상관을 구해, 평균 상관 0.3 이상인 종목끼리 묶음(그 시점까지의 주가만 사용). 섹터 지수는 유니버스 시가총액 가중. 모멘텀 = 최근 3개월(마지막 1주 제외) 섹터 수익률 상위 1/4 +5, 하위 1/4 -5 (3종목 이상 섹터만). 추세 = 섹터 지수가 60일 평균 아래면 -10. 한도 = 종목 max(20%, 유니버스 시총비중×0.8), 섹터 max(30%, 섹터 시총비중×0.8).`,
            `마지막 리밸런싱 · DART 업종 — 강한: ${lab(lastDart?.top)} / 약한: ${lab(lastDart?.bottom)} / 60일 평균 아래: ${lab(lastDart?.down)}`,
            `마지막 리밸런싱 · 주가 군집 — 강한: ${lab(lastClu?.top)} / 약한: ${lab(lastClu?.bottom)} / 60일 평균 아래: ${lab(lastClu?.down)}`,
            ...(lastClu?.groups?.length ? [`\n주가 군집 (시가총액 큰 순, 3종목 이상):`, ...lastClu.groups.map((g) => `- ${g}`)] : []),
          ];
        }
        let ktest: string[] = [];
        if (krics_test) {
          // concentration of a run's picks: largest single-sector weight (by its own definition and by KRICS), averaged over rebalances
          const conc = (r: EngineResult, key: (c: string) => string) => {
            if (!r.decisions.length) return { max: 0, n: 0 };
            let mx = 0, nn = 0;
            for (const dcs of r.decisions) {
              const by: Record<string, number> = {};
              for (const p of dcs.picks) by[key(p.code)] = (by[key(p.code)] ?? 0) + (p.w ?? 0);
              mx += Math.max(0, ...Object.values(by));
              nn += Object.keys(by).length;
            }
            return { max: Math.round((mx / r.decisions.length) * 10) / 10, n: Math.round((nn / r.decisions.length) * 10) / 10 };
          };
          const ks = (c: string) => input.stocks[c]?.krics ?? "?";
          const ds = (c: string) => input.stocks[c]?.sector ?? "?";
          const rows: (string | number)[][] = [];
          let lastK: EngineResult["decisions"][number]["sectors"] | undefined;
          for (const [lab, src] of [["KSIC (DART 업종)", "dart"], ["KRICS 산업그룹", "krics"]] as const)
            for (const [setLab, mom] of [["정의만 (30% 한도)", false], ["+ 섹터 모멘텀", true]] as const) {
              const r = runBacktest(input, { rebalance, sector: { source: src, mom } });
              const st = stats(r.nav.map((x) => x.nav));
              const own = conc(r, src === "krics" ? ks : ds), kr = conc(r, ks);
              rows.push([lab, setLab, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, own.max, own.n, kr.max]);
              if (src === "krics" && mom) lastK = r.decisions[r.decisions.length - 1]?.sectors;
            }
          const kr = report.krics;
          ktest = [
            `\n### 섹터 정의 비교: KSIC vs KRICS (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["섹터 정의", "설정", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "최대 섹터 비중 % (자기 정의)", "섹터 수", "최대 KRICS 그룹 비중 %"], rows),
            `비중은 리밸런싱마다의 목표 비중(NAV 대비) 평균. KRICS 모멘텀 = 같은 규칙(3개월, 상위·하위 1/4 ±5, 3종목 이상 그룹)을 KRICS 2단계 24개 산업그룹에 적용.`,
            ...(lastK ? [`마지막 리밸런싱 · KRICS — 강한: ${lastK.top.map((x) => kricsLabel(x)).join(", ") || "-"} / 약한: ${lastK.bottom.map((x) => kricsLabel(x)).join(", ") || "-"}`] : []),
            ...(kr
              ? [
                  `KRICS 분류 기준일 ${kr.asOf.join(", ")} · 목록에서 찾은 종목 ${kr.direct} · KSIC 대응표로 정한 종목 ${kr.mapped.length} · 미분류 ${kr.unknown.length}${kr.unknown.length ? ` (${kr.unknown.slice(0, 10).join(", ")})` : ""}`,
                  `KSIC→KRICS 대응이 갈리는 업종 (일치율 낮은 순): ${kr.concordance.filter((x) => x.n >= 3).slice(0, 8).map((x) => `${sectorLabel(x.ksic)}→${kricsLabel(x.group)} ${Math.round(x.share * 100)}%(${x.n})`).join(" · ") || "-"}`,
                ]
              : []),
          ];
        }
        let combo: string[] = [];
        if (combo_test) {
          const ks = (c: string) => input.stocks[c]?.krics ?? "?";
          const keyOf = (src: "dart" | "dart4" | "krics") => (c: string) =>
            src === "krics" ? ks(c) : src === "dart4" ? input.stocks[c]?.sector4 ?? "?" : input.stocks[c]?.sector ?? "?";
          const conc = (r: EngineResult, key: (c: string) => string) => {
            if (!r.decisions.length) return 0;
            let mx = 0;
            for (const dcs of r.decisions) {
              const by: Record<string, number> = {};
              for (const p of dcs.picks) by[key(p.code)] = (by[key(p.code)] ?? 0) + (p.w ?? 0);
              mx += Math.max(0, ...Object.values(by));
            }
            return Math.round((mx / r.decisions.length) * 10) / 10;
          };
          const LAB = { dart: "KSIC 3자리", dart4: "KSIC 4자리", krics: "KRICS 24그룹" } as const;
          const combos: [string, "dart" | "dart4" | "krics", "dart" | "dart4" | "krics", boolean][] = [
            ["KSIC 3자리", "dart", "dart", true],
            ["KSIC 3자리", "dart", "krics", true],
            ["KSIC 4자리", "dart4", "dart4", true],
            ["KSIC 4자리", "dart4", "krics", true],
            ["KRICS 24그룹", "krics", "krics", true],
            ["없음", "dart", "krics", false],
          ];
          const rows: (string | number)[][] = [];
          for (const [mLab, src, cap, mom] of combos) {
            const r = runBacktest(input, { rebalance, sector: { source: src, capSource: cap, mom } });
            const st = stats(r.nav.map((x) => x.nav));
            rows.push([mLab, LAB[cap], st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, conc(r, keyOf(cap)), conc(r, keyOf("dart")), conc(r, ks)]);
          }
          // how many sectors of each definition can be scored (3+ stocks) in the first universe
          const u0 = input.universes[0].codes;
          const size = (src: "dart" | "dart4" | "krics") => {
            const m: Record<string, number> = {};
            for (const c of u0) {
              const k = keyOf(src)(c);
              if (k !== "?") m[k] = (m[k] ?? 0) + 1;
            }
            const v = Object.values(m);
            const ok = v.filter((x) => x >= 3);
            return `${LAB[src]}: ${v.length}개 중 3종목 이상 ${ok.length}개 · 점수 받는 종목 ${ok.reduce((a, b) => a + b, 0)}/${u0.length}`;
          };
          combo = [
            `\n### 모멘텀용 × 상한용 업종 분류 조합 (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["모멘텀 분류", "30% 상한 분류", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "최대 비중 % (상한 분류)", "최대 비중 % (KSIC 3자리)", "최대 비중 % (KRICS)"], rows),
            `비중은 리밸런싱마다의 목표 비중(NAV 대비) 중 가장 큰 업종의 평균. 모멘텀 규칙은 같음(3개월, 상위·하위 1/4 ±5, 3종목 이상 업종).`,
            `첫 유니버스 업종 수 — ${size("dart")} / ${size("dart4")} / ${size("krics")}`,
          ];
        }
        let ttest: string[] = [];
        if (theme_test) {
          const tk = (c: string, dec: string) => {
            let k: string | null = null;
            for (const t of input.stocks[c]?.themes ?? []) if (t.from < dec) k = t.key;
            return k ?? input.stocks[c]?.sector ?? "?";
          };
          const conc = (r: EngineResult, key: (c: string, dec: string) => string) => {
            if (!r.decisions.length) return 0;
            let mx = 0;
            for (const dcs of r.decisions) {
              const by: Record<string, number> = {};
              for (const p of dcs.picks) by[key(p.code, dcs.date)] = (by[key(p.code, dcs.date)] ?? 0) + (p.w ?? 0);
              mx += Math.max(0, ...Object.values(by));
            }
            return Math.round((mx / r.decisions.length) * 10) / 10;
          };
          const ds = (c: string) => input.stocks[c]?.sector ?? "?";
          const combos: [string, string, "dart" | "theme", "dart" | "theme", boolean][] = [
            ["KSIC 3자리", "KSIC 3자리", "dart", "dart", true],
            ["사업 테마", "KSIC 3자리", "theme", "dart", true],
            ["사업 테마", "사업 테마", "theme", "theme", true],
            ["없음", "사업 테마", "dart", "theme", false],
          ];
          const rows: (string | number)[][] = [];
          let lastT: EngineResult["decisions"][number]["sectors"] | undefined;
          for (const [mL, cL, src, cap, mom] of combos) {
            const r = runBacktest(input, { rebalance, sector: { source: src, capSource: cap, mom } });
            const st = stats(r.nav.map((x) => x.nav));
            rows.push([mL, cL, st.ret, st.mdd, st.vol, st.sharpe, r.trades.length, conc(r, (c) => ds(c)), conc(r, tk)]);
            if (src === "theme" && cap === "dart") lastT = r.decisions[r.decisions.length - 1]?.sectors;
          }
          // groups in the first universe on the start date: how many have 3+ stocks
          const u0 = input.universes[0].codes;
          const size = (f: (c: string) => string) => {
            const m: Record<string, number> = {};
            for (const c of u0) {
              const k = f(c);
              if (k !== "?") m[k] = (m[k] ?? 0) + 1;
            }
            const v = Object.values(m), ok = v.filter((x) => x >= 3);
            return `${v.length}개 중 3종목 이상 ${ok.length}개 · 점수 받는 종목 ${ok.reduce((a, b) => a + b, 0)}/${u0.length}`;
          };
          const th = report.themes;
          ttest = [
            `\n### 사업 테마 섹터 모멘텀 비교 (리밸런싱 ${rebalance}, 손절 -15%)`,
            mdTable(["모멘텀 분류", "30% 상한 분류", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "최대 비중 % (KSIC 3자리)", "최대 비중 % (테마)"], rows),
            `테마 = 그 리밸런싱 전에 제출된 가장 최근 사업보고서의 '사업의 내용'으로 정한 테마, 테마가 없는 회사는 KSIC 3자리 업종. 모멘텀 규칙은 같음(3개월, 상위·하위 1/4 ±5, 3종목 이상 그룹).`,
            `첫 유니버스 그룹 수 — KSIC 3자리: ${size(ds)} / 사업 테마: ${size((c) => tk(c, input.start))}`,
            ...(lastT ? [`마지막 리밸런싱 · 테마 — 강한: ${lastT.top.map((x) => sectorLabel(x)).join(", ") || "-"} / 약한: ${lastT.bottom.map((x) => sectorLabel(x)).join(", ") || "-"}`] : []),
            ...(th
              ? [
                  `사업보고서: ${th.reports.map((r) => `${r.fy} 저장 ${r.stored}·새로 ${r.fetched}·남음 ${r.left}·없음 ${r.noFiling.length}`).join(" / ")}`,
                  `마지막 사업연도 기준 테마 있음 ${th.matched} · 없음 ${th.unmatched}${th.reports.some((r) => r.left) ? " · ⚠ 받지 못한 보고서가 있어 그 회사들은 KSIC로 계산됨 (business_themes로 먼저 모으세요)" : ""}`,
                ]
              : []),
          ];
        }
        let captest: string[] = [];
        if (cap_test) {
          const defs: [string, SectorCap | undefined][] = [
            ["① 펀드 전체의 30%, 넘친 몫은 현금 (지금)", undefined],
            ["② 펀드 전체의 30%, 넘친 몫은 다른 종목", { max: 0.3, basis: "nav", refill: true }],
            ["③ 주식 부분의 35%, 넘친 몫은 다른 종목", { max: 0.35, basis: "stock", refill: true }],
            ["④ 주식 부분의 35%, 넘친 몫은 현금", { max: 0.35, basis: "stock", refill: false }],
          ];
          const res = defs.map(([, c]) => runBacktest(input, { rebalance, sector: SEC, sectorCap: c, trackSec: true }));
          const years = [...new Set(base.nav.map((x) => x.date.slice(0, 4)))];
          const avg = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
          const pc = (x: number) => (Number.isFinite(x) ? Math.round(x * 1000) / 10 : "-");
          const rows = res.map((r, i) => {
            const st = stats(r.nav.map((x) => x.nav));
            const held = r.nav.filter((x) => x.nav - x.cash > 0);
            const share = held.map((x) => (x.topSec ?? 0) / (x.nav - x.cash)); // largest sector within the invested part
            const turnover = r.trades.reduce((s, t) => s + t.amount, 0) / avg(r.nav.map((x) => x.nav)) / (r.nav.length / 250);
            return [defs[i][0], st.ret, st.mdd, st.vol, st.sharpe, pc(avg(r.nav.map((x) => 1 - x.cash / x.nav))), pc(avg(share)), pc(share.filter((x) => x > 0.4).length / share.length), Math.round(turnover * 100) / 100];
          });
          const yr = res.map((r, i) => [
            defs[i][0],
            ...years.map((y) => {
              const a = r.nav.findIndex((x) => x.date.startsWith(y));
              const seg = r.nav.filter((x) => x.date.startsWith(y)).map((x) => x.nav);
              const st = stats([...(a > 0 ? [r.nav[a - 1].nav] : []), ...seg]);
              return `${st.ret} / ${st.mdd} / ${st.sharpe}`;
            }),
          ]);
          captest = [
            `\n### 섹터 상한 비교 (리밸런싱 ${rebalance}, 손절 -15%, 종목 상한 20%)`,
            mdTable(["상한", "수익률 %", "MDD %", "변동성 %", "샤프", "평균 주식 비중 %", "주식 부분에서 가장 큰 섹터 평균 %", "그 비중이 40%를 넘은 날 %", "회전율 (연, 매수+매도)"], rows),
            "",
            "해마다: 수익률 % / MDD % / 샤프",
            mdTable(["상한", ...years], yr),
            "섹터 = 그 실행의 섹터 분류(기본 KSIC 3자리). 상한은 리밸런싱 때만 맞추므로 손절이나 주가 변동으로 그 사이에는 넘을 수 있음. 뽑힌 섹터가 2개 이하면 35%를 지킬 수 없어 섹터끼리 똑같이 나누되 한 섹터가 펀드 전체의 35%를 넘지는 않음.",
          ];
        }
        let ctest: string[] = [];
        if (core_test) {
          const rows: (string | number)[][] = [];
          const navs = base.nav;
          for (const cw of [0, 0.3, 0.5, 0.7, 1]) {
            const blended = blendCore(navs, cw);
            const st = stats(blended);
            // monthly hit rate vs KOSPI
            let win = 0, months = 0, prevM = "", a0 = blended[0], k0 = navs[0].kospi;
            for (let i = 1; i < navs.length; i++) {
              const m = navs[i].date.slice(0, 6);
              const endOfMonth = i === navs.length - 1 || navs[i + 1].date.slice(0, 6) !== m;
              if (endOfMonth) {
                months++;
                if (blended[i] / a0 - navs[i].kospi / k0 > 0) win++;
                a0 = blended[i]; k0 = navs[i].kospi;
              }
              prevM = m;
            }
            void prevM;
            const ex = Math.round((st.ret - stats(navs.map((x) => x.kospi)).ret) * 10) / 10;
            rows.push([cw === 0 ? "0% (현재: 퀄리티 100%)" : cw === 1 ? "100% (지수만)" : `${cw * 100}%`, st.ret, ex, st.mdd, st.vol, st.sharpe, `${win}/${months}`]);
          }
          ctest = [
            `\n### 코어-위성 비교 (코어 = KOSPI 지수 추종, 위성 = 펀드 1호 규칙 그대로, 매월 첫 거래일에 목표 비중으로 재조정)`,
            mdTable(["코어 비중", "수익률 %", "KOSPI 대비 %p", "MDD %", "변동성 %", "샤프", "KOSPI 이긴 달"], rows),
            `코어는 KOSPI 가격지수로 근사(배당 미포함이라 실제 ETF보다 연 1.5~2%p 낮게 잡힘), 재조정 금액에 0.05% 비용. 위성의 매크로 노출 조절(90/75/55%)과 손절은 위성 몫에만 적용.`,
          ];
        }
        let trade: string[] = [];
        if (trading) {
          const rows: (string | number)[][] = [];
          const add = (label: string, navs: number[], n: number, hold: string, win: string) => {
            const s = stats(navs);
            rows.push([label, s.ret, s.mdd, s.vol, s.sharpe, n, hold, win]);
          };
          const mb = runBacktest(input, { rebalance: "month", sector: SEC });
          const sells = mb.trades.filter((x) => x.side === "매도" && x.pnl !== null);
          add("월간 퀄리티 리밸런싱 (현재 기준)", mb.nav.map((x) => x.nav), mb.trades.length, "-", `${Math.round((sells.filter((x) => (x.pnl ?? 0) > 0).length / Math.max(1, sells.length)) * 1000) / 10}`);
          const tv: [string, Parameters<typeof runTrading>[1]][] = [
            ["트레이딩: 기술적 추세만", {}],
            ["트레이딩: 기술 + 공시", { events: true }],
            ["트레이딩: 기술 + 공시 + 매크로", { events: true, macro: true }],
            ["트레이딩: 기술 + 공시 + 매크로 + 퀄리티 상위 60", { events: true, macro: true, quality: true }],
          ];
          for (const [label, op] of tv) {
            const r = runTrading(input, op);
            add(label, r.nav.map((x) => x.nav), r.trades.length, String(r.avgHoldDays), String(r.winRate));
          }
          const ks2 = stats(base.nav.map((x) => x.kospi));
          rows.push(["KOSPI", ks2.ret, ks2.mdd, ks2.vol, ks2.sharpe, "-", "-", "-"]);
          trade = [
            `\n### 리밸런싱 vs 신호 트레이딩 (종목 손절 -15%, 매수 0.1%·매도 0.2%)`,
            mdTable(["전략", "수익률 %", "MDD %", "변동성 %", "샤프", "거래", "평균 보유일(거래일)", "승률 %"], rows),
            `트레이딩 규칙: 매일 종가에 판단. 진입 = 종가 > 20일선 > 60일선, 20일 수익률 > 0, RSI14 < 75, 변동성 5% 이상, 60일 수익률 순으로 최대 10종목 균등(매크로 노출 ÷ 10). 청산 = 20일선 이탈, -15% 손절, (공시 층) 제외 공시·-10점 이하 새 악재, (매크로 층) 노출 초과분 약한 종목부터. 판 종목은 10거래일 재매수 금지.`,
          ];
        }
        report.timings.engine = Math.round((Date.now() - t) / 100) / 10;
        const tf = Date.now();
        await storeFlush(25000);
        const storeLine = storeEnabled()
          ? `저장소(${storeBackend()}): 묶음 ${storeStats.bucketsRead}개 읽음${storeStats.migrated ? `(Blob에서 옮김 ${storeStats.migrated})` : ""} · 저장된 데이터 사용 ${storeStats.hits}건 · 새로 받음 ${storeStats.misses}건 · 묶음 ${storeStats.written}개 저장${storeStats.pending ? `, ${storeStats.pending}개는 다음 실행에서 저장` : ""} (${Math.round((Date.now() - tf) / 100) / 10}초)${storeStats.writeErrors ? ` · 저장 실패 ${storeStats.writeErrors}건` : ""}${storeStats.lastError ? ` · ${storeStats.lastError}` : ""}`
          : "저장소 미연결: 데이터를 매번 원본에서 받습니다 (BLOB_READ_WRITE_TOKEN 없음).";

        const nav = base.nav;
        const ks = stats(nav.map((x) => x.kospi));
        const out: string[] = [];
        const last = nav[nav.length - 1];
        out.push(`## 펀드 백테스트 ${start} ~ ${last.date} (유니버스 KOSPI 상위 ${kospi_n} + KOSDAQ 상위 ${kosdaq_n}, 시총 근사)`);
        const mnote = macroCoverageNote(report.macroCoverage);
        if (mnote) out.push(`\n${mnote}\n`);
        out.push(
          mdTable(
            ["설정", "수익률 %", "MDD %", "변동성 %", "샤프", "최종 NAV", "거래"],
            [
              ...runs.map(([k, r]) => {
                const s = stats(r.nav.map((x) => x.nav));
                return [k, s.ret, s.mdd, s.vol, s.sharpe, won(r.nav[r.nav.length - 1].nav), r.trades.length];
              }),
              ["KOSPI", ks.ret, ks.mdd, ks.vol, ks.sharpe, "-", "-"],
            ]
          )
        );
        const inv = nav.slice(1).map((x) => 1 - x.cash / x.nav);
        const sells = base.trades.filter((x) => x.side === "매도").reduce((a, x) => a + x.amount, 0);
        const buys = base.trades.filter((x) => x.side === "매수").reduce((a, x) => a + x.amount, 0);
        const avgNav = nav.reduce((a, x) => a + x.nav, 0) / nav.length;
        if (wantScore) {
          const dts = nav.map((x) => x.date);
          const ks = nav.map((x) => x.kospi);
          const old = SEC ? runBacktest(input, { rebalance }) : null;
          const cols: [string, ReturnType<typeof scorecard>][] = [["펀드 (현재 규칙)", scorecard(dts, nav.map((x) => x.nav), ks)]];
          if (old) cols.push(["이전 규칙 (섹터 점수 없음)", scorecard(old.nav.map((x) => x.date), old.nav.map((x) => x.nav), old.nav.map((x) => x.kospi))]);
          cols.push(["KOSPI", scorecard(dts, ks, ks)]);
          const fmt = (v: unknown) => (typeof v === "number" ? (Number.isFinite(v) ? v : "-") : String(v));
          const rows: (string | number)[][] = SCORE_ROWS.map(([k, label]) => [label, ...cols.map(([n, c]) => (n === "KOSPI" && ["beta", "corr", "alpha", "te", "ir", "winMonths", "upCapture", "downCapture"].includes(k) ? "-" : fmt(c[k])))]);
          // portfolio structure (from the rebalance decisions)
          const struct = (r: EngineResult) => {
            const ds = r.decisions.filter((d) => d.picks.length);
            const eff = ds.map((d) => {
              const w = d.picks.map((p) => (p.w ?? 0) / 100);
              const t = w.reduce((a, b) => a + b, 0);
              return t > 0 ? 1 / w.reduce((a, x) => a + (x / t) ** 2, 0) : 0;
            });
            const mx = ds.map((d) => Math.max(...d.picks.map((p) => p.w ?? 0)));
            const nv = r.nav.slice(1);
            const eqw = nv.map((x) => 1 - x.cash / x.nav);
            const sl = r.trades.filter((x) => x.side === "매도").reduce((a, x) => a + x.amount, 0);
            const by = r.trades.filter((x) => x.side === "매수").reduce((a, x) => a + x.amount, 0);
            const an = r.nav.reduce((a, x) => a + x.nav, 0) / r.nav.length;
            const yrs = Math.max(1 / 12, r.nav.length / 250);
            return {
              eq: Math.round((eqw.reduce((a, b) => a + b, 0) / Math.max(1, eqw.length)) * 1000) / 10,
              eff: Math.round((eff.reduce((a, b) => a + b, 0) / Math.max(1, eff.length)) * 10) / 10,
              mx: Math.round((mx.reduce((a, b) => a + b, 0) / Math.max(1, mx.length)) * 10) / 10,
              turn: Math.round((sl / an / yrs) * 10) / 10,
              cost: Math.round(((by * 0.001 + sl * 0.002) / an / yrs) * 1000) / 10,
            };
          };
          const sts = [struct(base), ...(old ? [struct(old)] : [])];
          const pad = (vals: (string | number)[]) => [...vals, ...(old ? [] : []), "-"];
          rows.push(["평균 주식 비중 %", ...pad(sts.map((x) => x.eq))]);
          rows.push(["실효 종목 수 (1÷Σ비중²)", ...pad(sts.map((x) => x.eff))]);
          rows.push(["평균 최대 종목 비중 %", ...pad(sts.map((x) => x.mx))]);
          rows.push(["연 회전율 (배)", ...pad(sts.map((x) => x.turn))]);
          rows.push(["연 매매비용 (NAV 대비 %)", ...pad(sts.map((x) => x.cost))]);
          out.push(`\n### 펀드 평가표 (${nav[0].date}~${nav[nav.length - 1].date}, 무위험수익률 0 가정)`);
          out.push(mdTable(["지표", ...cols.map(([n]) => n)], rows));
          out.push(`상승·하락 포착률: KOSPI가 오른(내린) 달들의 펀드 평균 월수익 ÷ KOSPI 평균 월수익. 하락 포착률 100% 미만이면 하락장에서 덜 빠짐. 정보비율 = 연 초과수익 ÷ 추적오차.`);
          if (daily_csv) {
            const om = old ? new Map(old.nav.map((x) => [x.date, x.nav])) : null;
            out.push(`\n\`\`\`csv\ndate,fund,${old ? "old," : ""}kospi\n${nav.map((x) => [x.date, Math.round(x.nav), ...(om ? [Math.round(om.get(x.date) ?? NaN)] : []), x.kospi].join(",")).join("\n")}\n\`\`\``);
          }
        }
        out.push(...xtest);
        out.push(...ftest);
        out.push(...dtest);
        out.push(...rtest);
        out.push(...etest);
        out.push(...vtest);
        out.push(...mtest);
        out.push(...stest);
        out.push(...ktest);
        out.push(...combo);
        out.push(...ttest);
        out.push(...captest);
        out.push(...ctest);
        out.push(...ptest);
        out.push(...wtest);
        out.push(...trade);
        out.push(...grid);
        out.push(
          `평균 투자비중 ${((inv.reduce((a, b) => a + b, 0) / inv.length) * 100).toFixed(1)}% · 손절 ${base.trades.filter((x) => x.reason.startsWith("손절")).length}건 · 상장폐지 정리 ${base.trades.filter((x) => x.reason.startsWith("상장폐지")).length}건 · 공시 제외 매도 ${base.trades.filter((x) => x.reason.startsWith("공시 제외")).length}건 · NAV 규칙 ${new Set(base.trades.filter((x) => x.reason.startsWith("NAV")).map((x) => x.date)).size}회 · 회전율 ${(sells / avgNav).toFixed(1)}배 · 비용 ${won(buys * 0.001 + sells * 0.002)}원`
        );

        {
          // Year-by-year view of one continuous run (holdings, stops and the NAV rule carry over between years).
          const yearEnd = new Map<string, (typeof nav)[number]>();
          for (const x of nav) yearEnd.set(x.date.slice(0, 4), x);
          if (yearEnd.size > 1) {
            const yrows: (string | number)[][] = [];
            let p0 = nav[0];
            for (const [y, x] of yearEnd) {
              const inYear = nav.filter((r) => r.date.slice(0, 4) === y);
              let peak = p0.nav;
              let mdd = 0;
              for (const r of inYear) {
                peak = Math.max(peak, r.nav);
                mdd = Math.min(mdd, r.nav / peak - 1);
              }
              const f = (x.nav / p0.nav - 1) * 100;
              const k = (x.kospi / p0.kospi - 1) * 100;
              yrows.push([`${y}${p0.date.slice(0, 4) === y && p0 === nav[0] ? ` (${p0.date.slice(4, 6)}/${p0.date.slice(6, 8)}~)` : ""}`, f.toFixed(1), k.toFixed(1), (f - k).toFixed(1), (mdd * 100).toFixed(1), inYear.length]);
              p0 = x;
            }
            out.push(`\n### 연도별 성과 (한 번의 연속 계산을 해마다 나눔, %)`);
            out.push(mdTable(["연도", "펀드", "KOSPI", "초과", "연중 MDD", "거래일"], yrows));
            out.push(`각 해의 수익률은 전년 마지막 거래일(첫 해는 시작일) 대비입니다. 보유 종목·손절·NAV 규칙이 해를 넘어 이어지므로, 해마다 1억으로 새로 시작한 연도별 계산과는 숫자가 다를 수 있습니다.`);
          }
        }
        out.push(`\n### 월별 수익률 (%)`);
        const monthEnd = new Map<string, (typeof nav)[number]>();
        for (const x of nav) monthEnd.set(x.date.slice(0, 6), x);
        let prev = nav[0];
        const mrows: (string | number)[][] = [];
        for (const [m, x] of monthEnd) {
          if (x === nav[0]) continue;
          mrows.push([m, ((x.nav / prev.nav - 1) * 100).toFixed(1), ((x.kospi / prev.kospi - 1) * 100).toFixed(1)]);
          prev = x;
        }
        out.push(mdTable(["월", "펀드", "KOSPI"], mrows));

        out.push(`\n### 유니버스`);
        for (const u of report.universes) {
          out.push(
            `- ${u.date}: 지주사 제외 ${u.holdco}종목${u.added ? ` · 신규 ${u.added.length} · 제외 ${u.removed!.length}` : ""}`
          );
        }
        for (const q of base.quality) out.push(`- ${q.label}: 적격 ${q.eligible} / 제외 ${q.excluded} · 퀄리티 상위: ${q.top.map((x) => `${x.name} ${x.q}`).join(", ")}`);
        out.push(
          `- 재무 반영(공시 기한 다음 날부터): ${Object.entries(report.missingFinancials)
            .map(([k, v]) => `${k} 누락 ${v.length} · 이전 보고서 유지 ${report.carriedFinancials[k] ?? 0}`)
            .join(" / ")}`
        );
        const blockedNames = new Set(base.decisions.flatMap((d) => d.blocked.map(([a]) => a)));
        out.push(`- 딜·가격고정으로 제외된 종목 ${blockedNames.size}개: ${[...blockedNames].slice(0, 30).join(", ") || "없음"}`);
        const es = report.eventStats;
        out.push(
          `- 공시: 조회 ${es.listed}건 중 반영 ${es.kept}건 (${Object.entries(es.byKey).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")}) · 5% 보고 확인 ${es.holderChecked}건(DART API에 없어 원문으로 읽음 ${es.holderDocs ?? 0}건, 읽지 못함 ${es.holderDocUnread ?? 0}건) · 공급계약 원문 확인 ${es.contractChecked}건(비율 미확인 ${es.contractUnknown}, 시간 제한으로 생략 ${es.contractSkipped}) · 상장폐지 관련 원문 확인 ${es.delistRead ?? 0}건(이전상장이라 제외하지 않음 ${es.delistMoves ?? 0}, 사유 미확인 ${es.delistUnread ?? 0})`
        );
        out.push(`- 반영 공시 ${report.filings}건 · 기준금리 인상일 ${report.hikes.join(", ") || "없음"}`);
        out.push(`- 매크로 자료: 기간 내 ${report.macroCoverage.weeks}주 중 미국 신호 3개를 모두 판단한 주 ${report.macroCoverage.used}주${report.macroCoverage.hyFrom ? ` · 하이일드 스프레드 ${report.macroCoverage.hyFrom}부터` : ""}`);
        if (report.reopenings.length)
          out.push(`- 장기 거래정지 뒤 재개(실제 손익이라 조정하지 않음) ${report.reopenings.length}건: ${report.reopenings.map((c) => `${c.name} ${c.date} ${c.change > 0 ? "+" : ""}${c.change}%`).join(", ")}`);
        if (report.corporateActions.length)
          out.push(`- 주가 조정(분할·무상증자 등) ${report.corporateActions.length}건: ${report.corporateActions.slice(0, 25).map((c) => `${c.name} ${c.date} ×${c.ratio}`).join(", ")}`);
        out.push(`- 소요 시간(초): ${Object.entries(report.timings).map(([k, v]) => `${k} ${v}`).join(", ")}`);

        const attr = attribution(base, input);
        out.push(`\n### 종목별 손익 기여 (원)\n\`\`\`csv\nname,pnl\n${attr.map((a) => `${csv(a.name)},${a.pnl}`).join("\n")}\n\`\`\``);
        out.push(
          `\n### 최종 보유\n${mdTable(["종목", "수량", "평균단가", "종가"], base.finalPositions.map((p) => [p.name, p.shares, won(p.avg), won(p.price)]))}`
        );

        if (detail === "full") {
          out.push(
            `\n### 주간 결정\n\`\`\`csv\ndate,exposure,signals,picks,corr_skip,blocked,actions\n${base.decisions
              .map((d) =>
                [
                  d.date,
                  Math.round(d.exposure * 100),
                  csv(d.signals.join(" · ") || "없음"),
                  csv(d.picks.map((p) => `${p.name} ${p.w}% (${p.total})`).join(" · ")),
                  csv(d.corrSkipped.map(([a, b]) => `${a}↔${b}`).join(" · ") || "-"),
                  csv(d.blocked.map(([a, b]) => `${a}: ${b}`).join(" · ") || "-"),
                  csv(d.actions.join(" · ") || "변경 없음"),
                ].join(",")
              )
              .join("\n")}\n\`\`\``
          );
          out.push(
            `\n### 거래\n\`\`\`csv\ndate,name,side,shares,price,amount,reason,pnl\n${base.trades
              .map((x) => [x.date, csv(x.name), x.side, x.shares, x.price, x.amount, x.reason, x.pnl ?? ""].join(","))
              .join("\n")}\n\`\`\``
          );
          out.push(`\n### 일별 NAV\n\`\`\`csv\ndate,nav,cash,n,kospi\n${nav.map((x) => [x.date, x.nav, x.cash, x.n, x.kospi].join(",")).join("\n")}\n\`\`\``);
          const secs = new Map<string, number>();
          for (const d of base.decisions) for (const p of d.picks) secs.set(input.stocks[p.code]?.sector ?? "?", 0);
          out.push(`\n업종 코드: ${[...secs.keys()].map((s) => `${s}=${sectorLabel(s)}`).join(", ")}`);
        }
        out.push(`\n${storeLine}`);
        const msNote = macroStoreNote();
        if (msNote) out.push(msNote);
        out.push(`\n모의 백테스트이며 투자 조언이 아닙니다.`);
        return textResult(out.join("\n"));
      } catch (e) {
        // keep what was fetched before the failure
        await storeFlush(15000).catch(() => undefined);
        if (e instanceof Error && e.message.startsWith("DART 네트워크") && storeEnabled())
          return errorResult(new Error(`${e.message}. 그때까지 받은 자료는 저장소에 저장했으니, 잠시 뒤 같은 설정으로 다시 실행하면 이어서 받습니다(긴 기간은 처음 몇 번 이렇게 나눠 받아야 할 수 있습니다).`));
        return errorResult(e);
      }
    }
  );
}

// Core-satellite: core follows the KOSPI index, satellite follows the fund NAV; reset to target weights on each month's first trading day.
function blendCore(navs: { date: string; nav: number; kospi: number }[], cw: number): number[] {
  let lastK = navs.find((x) => Number.isFinite(x.kospi))?.kospi ?? 1;
  const k = navs.map((x) => (Number.isFinite(x.kospi) ? (lastK = x.kospi) : lastK));
  const out: number[] = [];
  let core = navs[0].nav * cw, sat = navs[0].nav * (1 - cw);
  out.push(core + sat);
  for (let i = 1; i < navs.length; i++) {
    const kr = k[i] / k[i - 1];
    const sr = navs[i].nav / navs[i - 1].nav;
    core *= Number.isFinite(kr) ? kr : 1;
    sat *= Number.isFinite(sr) ? sr : 1;
    const total = core + sat;
    if (navs[i].date.slice(0, 6) !== navs[i - 1].date.slice(0, 6) && cw > 0 && cw < 1) {
      const target = total * cw;
      const cost = Math.abs(core - target) * 0.0005;
      core = target - cost * cw;
      sat = total - target - cost * (1 - cw);
    }
    out.push(core + sat);
  }
  return out;
}
