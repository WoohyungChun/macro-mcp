import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { buildInput, sectors } from "@/lib/backtest/data";
import { corpCodes } from "@/lib/backtest/dart";
import { dividendStatus, lowVolOverlap, originalReports, pullDividends, reportTiming, volatility, type DivStatus, type DivYear } from "@/lib/backtest/dividends";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";
import { resetMacroStoreStats } from "@/lib/backtest/macrostore";

const ymd = z.string().regex(/^\d{8}$/);
const r1 = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 10) / 10) : "-");
const pct = (a: number, b: number) => (b ? r1((100 * a) / b) : "-");
const LABEL: Record<DivStatus, string> = { keep: "유지", cut: "줄임", none: "거름", unclear: "확인 필요", missing: "자료 없음" };

export function registerDividendTools(server: McpServer) {
  server.registerTool(
    "dividend_check",
    {
      title: "배당 유지 회사 사전 점검 (수익률 없음)",
      description: `Pre-test check for a "dividend never cut" strategy: counts only, no returns, no prices after the check date.
For each check date the top kospi_n KOSPI common stocks by market cap that day (holding companies, SPACs, REITs and preferred shares left out)
are sorted by their cash dividend per common share over the last \`years\` fiscal years, read from the annual report (DART 배당에 관한 사항):
  keep (paid every year and never lowered year on year), cut, none (a year without a dividend), unclear (lower per share although the
  total paid did not fall, e.g. a bonus issue, or no par value to rule out a split), missing.
Splits are handled by comparing dividend / par value. Only reports filed before the check date count; a report corrected afterwards is used but counted.
Check dates must be trading days from April on, after the previous year's annual reports are due (the end of March).
Also returns how far the keep group overlaps with low volatility (rejected candidate S1): members among its 10 picks (60-day volatility, top 40),
and the overlap with the equally many least volatile names of the universe against a random pick; and the share of financial companies.
Reports not stored yet are downloaded first; if time runs out it stops without counts, keeps what it got, and the same call continues.
Paper research only.`,
      inputSchema: {
        dates: z.array(ymd).min(1).max(6).describe("Check dates (trading days, April to December), e.g. one early in April of each year"),
        max_date: ymd.optional().describe("Refuse a check date after this one"),
        kospi_n: z.number().int().min(40).max(300).default(200),
        years: z.number().int().min(2).max(5).default(3).describe("Fiscal years looked at, newest first (3 = one annual report)"),
        list: z.boolean().default(false).describe("Also list the keep and unclear companies of every date"),
        budget_sec: z.number().int().min(20).max(200).default(150).describe("Seconds allowed for downloading reports not stored yet"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        const dates = [...new Set(a.dates)].sort();
        if (a.max_date && dates.some((d) => d > a.max_date!)) return textResult(`점검일이 max_date(${a.max_date})를 넘습니다. 잠긴 기간은 보지 않습니다.`);
        if (dates.some((d) => d.slice(4) < "0401")) return textResult("점검일은 전년도 사업보고서 제출이 끝난 뒤인 4~12월로 정해 주세요.");
        const t0 = Date.now();
        const deadline = t0 + a.budget_sec * 1000;
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const keys = { krx: resolveKrxKey(), dart: resolveDartKey(), ecos: resolveEcosKey(), fred: resolveFredKey(), fsc: optionalFscKey() };
        const cmap = await corpCodes(keys.dart);

        // 1) universe and prices up to each check date (no later price is loaded)
        const days = [];
        for (const d of dates) {
          const { input } = await buildInput(keys, { start: d, end: d, universeDates: [d], kospiN: a.kospi_n, kosdaqN: 0, lookbackDays: 130, dart: "none" });
          const t = input.dates.indexOf(d);
          if (t < 0) return textResult(`${d}은 거래일이 아닙니다.`);
          const u = input.universes[0];
          const codes = u.codes.filter((c) => !input.excluded[c]);
          const vol = new Map<string, number>();
          for (const c of codes) {
            const v = volatility(input.px[c], t, 60);
            if (v !== null) vol.set(c, v);
          }
          // S1: the 10 least volatile of the 40 largest, leaving out names whose price is pinned (20-day volatility under 5%)
          const s1 = u.codes
            .slice(0, 40)
            .filter((c) => vol.has(c) && !((volatility(input.px[c], t, 20) ?? 1) < 0.05))
            .sort((x, y) => vol.get(x)! - vol.get(y)!)
            .slice(0, 10);
          days.push({ d, fy: +d.slice(0, 4) - 1, codes, vol, s1, name: (c: string) => input.stocks[c]?.name ?? c });
        }

        // 2) dividend tables: report FY covers FY..FY-2; more years need the report two years older
        const back = a.years > 3 ? [0, 2] : [0];
        const need = new Map<number, Set<string>>();
        for (const x of days)
          for (const b of back) {
            const s = need.get(x.fy - b) ?? new Set<string>();
            for (const c of x.codes) if (cmap.has(c)) s.add(cmap.get(c)!);
            need.set(x.fy - b, s);
          }
        const pulls = new Map<number, Awaited<ReturnType<typeof pullDividends>>>();
        for (const [fy, s] of [...need].sort((x, y) => x[0] - y[0])) pulls.set(fy, await pullDividends(keys.dart, fy, [...s], deadline));
        await storeFlush(25000);
        const left = [...pulls].filter(([, p]) => p.left.length);
        if (left.length)
          return textResult(
            `배당 자료를 아직 다 받지 못했습니다: ${left.map(([fy, p]) => `${fy} 사업연도 ${p.left.length}개 회사`).join(", ")} 남음 (시간 제한, DART 오류 또는 한도). 받은 것은 저장했으니 같은 설정으로 다시 부르면 이어서 받습니다. 빠진 채로 세지 않으려고 멈췄습니다.`
          );

        // 3) sort the companies and count
        const rows: string[][] = [], over: string[][] = [], lists: string[] = [], notes: string[] = [];
        for (const x of days) {
          const sec = await sectors(keys.dart, x.codes.filter((c) => cmap.has(c)).map((c) => ({ code: c, corp: cmap.get(c)! })));
          const by: Record<DivStatus, string[]> = { keep: [], cut: [], none: [], unclear: [], missing: [] };
          const why = { corrected: 0, late: 0, unknown: 0, noData: 0, noCorp: 0, value: 0 };
          const dps = new Map<string, DivYear[]>();
          for (const c of x.codes) {
            const corp = cmap.get(c);
            if (!corp) {
              why.noCorp++;
              by.missing.push(c);
              continue;
            }
            let corrected = false, bad = false;
            const y: (DivYear | undefined)[] = [];
            for (const b of back) {
              const e = pulls.get(x.fy - b)!.entries.get(corp);
              if (!e) {
                why.noData++;
                bad = true;
                break;
              }
              let tm = reportTiming(e, undefined, x.d);
              if (tm === "unknown") tm = reportTiming(e, (await originalReports(keys.dart, x.fy - b)).get(corp), x.d);
              if (tm === "late" || tm === "unknown") {
                why[tm]++;
                bad = true;
                break;
              }
              if (tm === "corrected") corrected = true;
              e.y.forEach((v, i) => (y[b + i] ??= v)); // the newer report's figure wins for a year both carry
            }
            if (bad) {
              by.missing.push(c);
              continue;
            }
            if (corrected) why.corrected++;
            const st = dividendStatus(Array.from({ length: a.years }, (_, i) => y[i]));
            if (st === "missing") why.value++;
            by[st].push(c);
            dps.set(c, y.slice(0, a.years) as DivYear[]);
          }
          const N = x.codes.length;
          const fin = by.keep.filter((c) => /^6[456]/.test(sec[c] ?? ""));
          rows.push([x.d, String(N), String(by.keep.length), pct(by.keep.length, N), String(by.unclear.length), String(by.cut.length), String(by.none.length), String(by.missing.length), pct(by.missing.length, N), String(why.corrected), pct(fin.length, by.keep.length)]);
          const lv = lowVolOverlap(x.vol, by.keep);
          const inKeep = new Set(by.keep);
          over.push([x.d, `${x.s1.filter((c) => inKeep.has(c)).length} / ${x.s1.length}`, r1(lv.share), r1(lv.chance), r1(lv.meanRank)]);
          if (by.missing.length)
            notes.push(`${x.d} 자료 없음 ${by.missing.length}개: 배당 표 없음 ${why.noData}, 점검일 전에 제출 안 됨 ${why.late}, 제출일 확인 못 함 ${why.unknown}, 값 없음 ${why.value}, DART 고유번호 없음 ${why.noCorp}`);
          if (a.list) {
            const show = (c: string) => `${x.name(c)}(${dps.get(c)!.map((v) => v.dps).join("←")})`;
            lists.push(`\n#### ${x.d}`, ...(["keep", "unclear"] as const).map((k) => `${LABEL[k]} ${by[k].length}개: ${by[k].map(show).join(", ") || "-"}`), `자료 없음: ${by.missing.map(x.name).join(", ") || "-"}`);
          }
        }
        await storeFlush(15000);
        const fetched = [...pulls.values()].reduce((s, p) => s + p.fetched, 0), stored = [...pulls.values()].reduce((s, p) => s + p.stored, 0);
        return textResult(
          [
            `## 배당 유지 회사 사전 점검 (수만 셈, 수익률은 계산하지 않음)`,
            `KOSPI 시가총액 상위 ${a.kospi_n} 보통주(지주사 등 제외) · 최근 ${a.years}개 사업연도의 보통주 주당 현금배당 · 주식 분할은 액면가로 나눠 비교`,
            "",
            mdTable(["점검일", "대상 회사", "유지", "유지 비율 %", "확인 필요", "줄임", "거름", "자료 없음", "누락률 %", "나중에 정정됨", "유지 중 금융업 %"], rows),
            "",
            "### 저변동(기각된 S1)과의 겹침",
            mdTable(["점검일", "S1식 10개 중 유지 회사", "같은 수의 저변동 종목과 겹침 %", "무작위라면 %", "유지 회사의 평균 변동성 순위 (0=가장 낮음, 50=평균)"], over),
            ...(notes.length ? ["", "### 자료 없음의 이유", ...notes.map((s) => `- ${s}`)] : []),
            ...(lists.length ? ["", "### 회사 목록 (주당 배당 원, 최근 연도←이전 연도, 분할 조정 전)", ...lists] : []),
            "",
            "- 확인 필요: 주당 배당은 줄었지만 배당 총액은 줄지 않았거나(무상증자·증자 가능), 액면가가 없어 분할인지 가를 수 없는 회사. 유지에 넣지 않음.",
            "- 나중에 정정됨: 원래 보고서는 점검일 전에 나왔지만 DART가 그 뒤의 정정본 값을 준 회사. 당시 값과 다를 수 있음.",
            "- S1식 10개: 점검일 시가총액 상위 40 중 60일 변동성이 가장 낮은 10개. S1이 실제로 담은 종목은 달마다 다름.",
            `- 배당 자료: 저장된 것 ${stored}건, 새로 받음 ${fetched}건 · ${Math.round((Date.now() - t0) / 1000)}초`,
            "모의 연구이며 투자 조언이 아닙니다. 종목 추천이 아닙니다.",
          ].join("\n")
        );
      } catch (e) {
        await storeFlush(15000).catch(() => undefined);
        return errorResult(e);
      }
    }
  );
}
