import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { buildInput, daySnap, shiftDays } from "@/lib/backtest/data";
import { signalNeeds, studyThemes, summary, type ThemeSignal } from "@/lib/backtest/themestudy";
import { themeLabel } from "@/lib/backtest/themes";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";
import { resetMacroStoreStats } from "@/lib/backtest/macrostore";

const ymd = z.string().regex(/^\d{8}$/);
const p2 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10000) / 100) : "-");
const r2 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : "-");

export function registerThemeStudyTools(server: McpServer) {
  server.registerTool(
    "theme_study",
    {
      title: "테마 강세의 다음 달 지속성 (서버 계산)",
      description: `Do strong business themes stay strong next month? At each month-end close the themes (business_themes dictionary, from the
latest annual report filed before that day) are ranked by a signal; the strongest and weakest share are held from the next trading day's
open to the open after the next month-end. A theme's return is the plain average of its members, loss-making companies included; no stock picking, no costs.
Signals (up to 6 per call):
  - momentum: average member return over \`days\` trading days, leaving out the last \`skip\`
  - breadth: share of members closing above their own average of \`days\` days
Universe: top kospi_n + kosdaq_n common stocks by market cap at the start and on the first trading day of each later year; holding companies,
SPACs, REITs and preferred shares are left out; delisted names are kept and sold at their last price.
Returns per signal: months, top minus bottom and top minus all themes with t-values over months, rank correlation, share of top themes replaced,
and a monthly table. Months whose holding period passes the end are dropped: to include December, end on the first trading day of February or later.
Annual reports not stored yet are downloaded first; if time runs out it stops without a result, keeps what it got, and the same call continues.
Paper research only.`,
      inputSchema: {
        start: ymd,
        end: ymd,
        max_date: ymd.optional().describe("Refuse a period that reaches past this date"),
        kospi_n: z.number().int().min(0).max(300).default(200),
        kosdaq_n: z.number().int().min(0).max(300).default(150),
        signals: z.array(z.object({
          id: z.string().min(1).max(20).regex(/^[^,|:\n]+$/),
          kind: z.enum(["momentum", "breadth"]),
          days: z.number().int().min(5).max(250),
          skip: z.number().int().min(0).max(40).default(0),
        })).min(1).max(6),
        min_members: z.number().int().min(2).max(20).default(4).describe("Themes with fewer usable stocks are left out"),
        share: z.number().min(0.1).max(0.4).default(0.25).describe("Share of themes in the top and in the bottom group"),
        list_top: z.boolean().default(false).describe("Also list the top and bottom themes of every month"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        if (a.start >= a.end) return textResult("start가 end보다 앞서야 합니다.");
        if (a.max_date && a.end > a.max_date) return textResult(`요청 기간이 max_date(${a.max_date})를 넘습니다. 잠긴 기간은 계산하지 않습니다.`);
        if (+a.end.slice(0, 4) - +a.start.slice(0, 4) > 5) return textResult("한 번에 5년 이내로 나눠서 요청해 주세요 (서버 시간 제한).");
        if (a.kospi_n + a.kosdaq_n < 50) return textResult("유니버스가 너무 작습니다.");
        if (new Set(a.signals.map((v) => v.id)).size < a.signals.length) return textResult("signals의 id가 겹칩니다.");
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
        const signals: ThemeSignal[] = a.signals;
        const needs = Math.max(...signals.map(signalNeeds));
        let built: Awaited<ReturnType<typeof buildInput>>;
        try {
          built = await buildInput(keys, {
            start: uni[0], end: a.end, universeDates: uni, kospiN: a.kospi_n, kosdaqN: a.kosdaq_n,
            lookbackDays: Math.max(60, Math.ceil(needs * 1.5) + 15), dart: "none", themes: true, themeBudgetMs: 110000, dartStopMs: 200000,
          });
        } catch (e) {
          await storeFlush(20000).catch(() => undefined); // keep the reports downloaded so far
          throw e;
        }
        await storeFlush(25000).catch(() => undefined);
        const { input, report } = built;
        const left = report.themes!.reports.reduce((s, r) => s + r.left, 0);
        const reports = report.themes!.reports.map((r) => `${r.fy} 저장 ${r.stored}·새로 ${r.fetched}·남음 ${r.left}·없음 ${r.noFiling.length}·실패 ${r.failed}`).join(" / ");
        if (left) return textResult(`사업보고서를 아직 다 받지 못해 계산하지 않았습니다 (남음 ${left}건). 받은 것은 저장했으니 같은 인자로 다시 부르면 이어서 받습니다.\n${reports}`);
        const { rows, noTheme, tooLate } = studyThemes(input, signals, a.min_members, a.share);
        const table = signals.map((s) => {
          const x = summary(rows.get(s.id)!);
          return [s.id, s.kind === "momentum" ? `${s.days}일 수익률${s.skip ? ` (최근 ${s.skip}일 제외)` : ""}` : `${s.days}일 평균 위 종목 비율`, x.months, r2(x.themes),
            p2(x.topBottom), r2(x.tTopBottom), p2(x.win), p2(x.topAll), r2(x.tTopAll), r2(x.ic), r2(x.tIc), p2(x.replaced)];
        });
        const months = [...new Set([...rows.values()].flat().map((m) => m.month))].sort();
        const at = new Map(signals.map((s) => [s.id, new Map(rows.get(s.id)!.map((m) => [m.month, m]))]));
        const pct = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 1e6) / 1e4) : "");
        const csv = [["month", ...signals.flatMap((s) => [`${s.id}|top`, `${s.id}|bottom`, `${s.id}|all`, `${s.id}|ic`])].join(",")];
        for (const mo of months)
          csv.push([mo, ...signals.flatMap((s) => {
            const m = at.get(s.id)!.get(mo);
            return m ? [pct(m.topRet), pct(m.bottomRet), pct(m.allRet), Number.isFinite(m.ic) ? String(Math.round(m.ic * 1e4) / 1e4) : ""] : ["", "", "", ""];
          })].join(","));
        const list = a.list_top
          ? signals.flatMap((s) => rows.get(s.id)!.map((m) => [s.id, m.month, m.top.map((k) => themeLabel(k)).join("·"), m.bottom.map((k) => themeLabel(k)).join("·")].join(",")))
          : [];
        return textResult(
          [
            `## 테마 강세의 다음 달 지속성 ${uni[0]} ~ ${a.end}`,
            `월말 종가로 순위 · 다음 거래일 시가부터 다음 월말 다음 거래일 시가까지 · 테마 수익 = 구성 종목 단순 평균 · 상위·하위 ${Math.round(a.share * 100)}% · 종목 ${a.min_members}개 이상인 테마만 · 비용은 빼지 않음`,
            `유니버스: ${report.universes.map((u) => `${u.date}(KOSPI ${u.kospi} + KOSDAQ ${u.kosdaq}, 지주사 제외 ${u.holdco})`).join(" · ")}`,
            "",
            mdTable(["신호", "정의", "달 수", "평균 테마 수", "상위−하위 월 %", "t값", "상위가 이긴 달 %", "상위−전체 월 %", "t값", "순위상관", "t값", "상위 교체율 %"], table),
            "",
            "### 월별 수익률 (%)",
            "```csv\n" + csv.join("\n") + "\n```",
            ...(list.length ? ["", "### 월별 상위·하위 테마", "```csv\nsignal,month,top,bottom\n" + list.join("\n") + "\n```"] : []),
            "",
            `테마가 없어 빠진 종목 ${p2(noTheme)}% · 기간 끝이라 제외한 달 ${tooLate} · 사업보고서: ${reports}`,
            `자료 준비 ${report.timings.total}초`,
            "모의 연구이며 투자 조언이 아닙니다.",
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
