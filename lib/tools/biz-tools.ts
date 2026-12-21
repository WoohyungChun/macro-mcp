import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { daySnap } from "@/lib/backtest/data";
import { corpCodes, dartCalls, resetDartCalls } from "@/lib/backtest/dart";
import { bizExtracts, type BizEntry, type CollectReport } from "@/lib/backtest/biz";
import { classify, MIN_SCORE, THEME_NAME, themesWith } from "@/lib/backtest/themes";
import { storeFlush } from "@/lib/backtest/store";

export function registerBizTools(server: McpServer) {
  server.registerTool(
    "business_themes",
    {
      title: "사업보고서 '사업의 내용'으로 테마 분류",
      description: [
        "Collects the 'II. 사업의 내용' section of each company's annual report (사업보고서) for one fiscal year and groups the companies",
        "into business themes with the keyword dictionary the backtest uses (theme_test). Companies = top 200 KOSPI + top 150 KOSDAQ common",
        "stocks on each universe date. Reports already stored are reused; missing ones are downloaded from DART until the time budget runs out",
        "(run again to continue). view=progress: collection counts; themes: members of every theme and companies with no theme;",
        "company: one company's extract and theme scores. patch tries dictionary changes without changing the server.",
        "Needs dart_key and krx_key (fsc_key recommended) in the connector URL. Paper research only.",
      ].join(" "),
      inputSchema: {
        fy: z.number().int().min(2015).max(2030).describe("Fiscal year of the annual reports (filed January–June of the next year)"),
        universe_dates: z.array(z.string().regex(/^\d{8}$/)).min(1).max(4).describe("Trading days whose top 200 KOSPI + 150 KOSDAQ stocks are covered"),
        view: z.enum(["progress", "themes", "company"]).default("progress"),
        code: z.string().regex(/^[0-9A-Z]{6}$/).optional().describe("Stock code for view=company"),
        budget_sec: z.number().int().min(10).max(270).default(230).describe("Seconds allowed for downloading reports not stored yet"),
        retry_failed: z.boolean().default(false).describe("Download again the reports that failed before"),
        patch: z.string().optional().describe('JSON: changes to the theme dictionary, {"theme_id": {"keyword": weight}} (0 removes; a new id with "_name" adds a theme)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ fy, universe_dates, view, code, budget_sec, retry_failed, patch }) => {
      try {
        const t0 = Date.now();
        resetDartCalls();
        const keys = { krx: resolveKrxKey(), fsc: optionalFscKey() };
        const dartKey = resolveDartKey();
        const thd = themesWith(patch ? (JSON.parse(patch) as Record<string, Record<string, number | string>>) : undefined);
        // companies
        const names = new Map<string, string>(), caps = new Map<string, number>();
        for (const d of universe_dates)
          for (const [m, n] of [["KOSPI", 200], ["KOSDAQ", 150]] as const) {
            const s = await daySnap(keys, m, d, "auto", 3);
            if (!s.code.length) throw new Error(`${d}은 ${m} 거래일이 아닙니다.`);
            s.code
              .map((_, i) => i)
              .filter((i) => /^[0-9A-Z]{5}0$/.test(s.code[i]) && !/스팩|리츠|인프라/.test(s.name[i]) && s.cap[i] > 0)
              .sort((a, b) => s.cap[b] - s.cap[a])
              .slice(0, n)
              .forEach((i) => {
                names.set(s.code[i], s.name[i]);
                caps.set(s.code[i], Math.max(caps.get(s.code[i]) ?? 0, s.cap[i]));
              });
          }
        const cmap = await corpCodes(dartKey);
        const codes = [...names.keys()].filter((c) => cmap.has(c));
        const deadline = t0 + budget_sec * 1000;
        let entries: Map<string, BizEntry>, rep: CollectReport;
        try {
          ({ entries, report: rep } = await bizExtracts(dartKey, fy, codes.map((c) => cmap.get(c)!), deadline, retry_failed));
        } catch (e) {
          await storeFlush(20000);
          throw e;
        }
        await storeFlush(25000);
        const nm = (c: string) => names.get(c) ?? c;
        const corpToCode = new Map(codes.map((c) => [cmap.get(c)!, c]));
        const out: string[] = [
          `## 사업보고서 테마 분류 · ${fy} 사업연도 (유니버스 ${universe_dates.join(", ")} · ${codes.length}개 회사)`,
          `저장된 것 ${rep.stored} · 새로 받음 ${rep.fetched} · 남음 ${rep.left}${rep.left ? " (다시 실행하면 이어서 받습니다)" : ""} · 해당 연도 사업보고서 없음 ${rep.noFiling.length} · 받기 실패 ${rep.failed} · '사업의 내용' 제목 못 찾음 ${rep.noSection} (앞부분으로 대신)`,
        ];
        if (rep.noFiling.length)
          out.push(`사업보고서 없음: ${rep.noFiling.slice(0, 30).map((c) => nm(corpToCode.get(c) ?? c)).join(", ")}${rep.noFiling.length > 30 ? " …" : ""}`);

        if (view === "company") {
          if (!code) throw new Error("view=company에는 code가 필요합니다.");
          const corp = cmap.get(code);
          const e = corp ? entries.get(corp) : undefined;
          if (!e) out.push(`\n${nm(code)}(${code}): 저장된 본문이 없습니다.`);
          else {
            const { id, scores } = classify(e.t, thd);
            out.push(
              `\n### ${nm(code)} (${code}) · 접수 ${e.r} · 제출 ${e.d}${e.s ? ` · ${e.s}` : ""}`,
              `테마: ${id ? THEME_NAME[id] ?? id : "없음 (KSIC 업종 유지)"} · 점수 ${scores.slice(0, 6).map((s) => `${thd.find((t) => t.id === s.id)?.name ?? s.id} ${s.score}`).join(" · ") || "-"} (기준 ${MIN_SCORE})`,
              "```",
              e.t.slice(0, 2500),
              "```"
            );
          }
        } else if (view === "themes") {
          const byTheme = new Map<string, { c: string; s: number; second?: string }[]>();
          const none: { c: string; top: string }[] = [];
          for (const c of codes) {
            const e = entries.get(cmap.get(c)!);
            if (!e) continue;
            const { id, scores } = classify(e.t, thd);
            const tn = (k?: { id: string; score: number }) => (k ? `${thd.find((t) => t.id === k.id)?.name ?? k.id} ${k.score}` : "-");
            if (id) {
              const close = scores[1] && scores[1].score >= scores[0].score * 0.8 ? tn(scores[1]) : undefined;
              (byTheme.get(id) ?? byTheme.set(id, []).get(id)!).push({ c, s: scores[0].score, second: close });
            } else none.push({ c, top: e.t ? tn(scores[0]) : `본문 없음${e.s ? `(${e.s})` : ""}` });
          }
          const rows = thd
            .filter((t) => byTheme.has(t.id))
            .map((t) => {
              const m = byTheme.get(t.id)!.sort((a, b) => (caps.get(b.c) ?? 0) - (caps.get(a.c) ?? 0));
              return [t.name, m.length, m.map((x) => `${nm(x.c)}${x.second ? `(≈${x.second})` : ""}`).join(", ")];
            })
            .sort((a, b) => Number(b[1]) - Number(a[1]));
          const small = rows.filter((r) => Number(r[1]) < 3).map((r) => r[0]);
          out.push(
            `\n테마 있음 ${codes.length - none.length - (codes.length - entries.size)} · 테마 없음(KSIC 유지) ${none.length} · 3종목 미만 테마 ${small.length}${small.length ? ` (${small.join(", ")})` : ""}`,
            `\n### 테마별 회사 (시가총액 큰 순, (≈…) = 2위 테마 점수가 80% 이상으로 가까움)`,
            mdTable(["테마", "회사 수", "회사"], rows),
            `\n### 테마 없음 (가장 높은 테마 점수)`,
            none
              .sort((a, b) => (caps.get(b.c) ?? 0) - (caps.get(a.c) ?? 0))
              .map((x) => `${nm(x.c)}: ${x.top}`)
              .join(" · ") || "-"
          );
        }
        out.push(`\nDART 호출 ${dartCalls} · ${Math.round((Date.now() - t0) / 1000)}초`);
        return textResult(out.join("\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
