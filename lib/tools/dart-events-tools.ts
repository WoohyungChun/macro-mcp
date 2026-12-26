import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveKrxKey } from "@/lib/context";
import { daySnap, shiftDays } from "@/lib/backtest/data";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { docText, marketEvents, parsePrelim } from "@/lib/backtest/events";
import { storeFlush } from "@/lib/backtest/store";

const ymd = z.string().regex(/^\d{8}$/);
// Codes in the KOSPI and KOSDAQ prices of a day, or of the last trading day in the week before it. null = no prices.
async function listedOn(date: string): Promise<Set<string> | null> {
  for (let k = 0; k <= 7; k++) {
    const d = shiftDays(date, -k);
    if ([0, 6].includes(new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay())) continue;
    try {
      const keys = { krx: resolveKrxKey(), fsc: optionalFscKey() }; // no price key: null
      const [p, q] = await Promise.all([daySnap(keys, "KOSPI", d, "auto", 0), daySnap(keys, "KOSDAQ", d, "auto", 0)]);
      if (p.code.length && q.code.length) return new Set([...p.code, ...q.code]);
    } catch {
      return null;
    }
  }
  return null;
}
const ORDER = { block: 0, release: 1, score: 2, ref: 3 } as const;
const KIND = { block: "⛔ 제외", release: "✅ 해제", score: "점수", ref: "참고" } as const;

export function registerDartEventTools(server: McpServer) {
  server.registerTool(
    "dart_events",
    {
      title: "공시 이벤트 분류 (DART disclosure events)",
      description: [
        "Collects every KOSPI and KOSDAQ filing on DART for a date range (all disclosure types, market-wide, a few calls per day)",
        "and classifies each with the same rules the fund_backtest engine uses:",
        "BLOCK (exclude; sell a holding at the next close): tender offer by another party, delisting or listing-eligibility review,",
        "administrative issue designation, non-clean audit opinion, default/rehabilitation/bankruptcy,",
        "trading halt (5 days or until lifted); RELEASE: halt lifted, administrative issue lifted, review found not applicable;",
        "SCORE (90 days): rights issue/CB/BW/EB/capital reduction -15, embezzlement -15, business suspension -10, self tender offer +5, largest-shareholder change -10, unfaithful-disclosure designation -10,",
        "lawsuit -5, treasury-share sale -5, merger/split -5, buyback/cancellation +5 (max +10), 5% holding report in the general form ±5",
        "by the change in stake (from DART's major-holding data), supply contract +5 at ≥10% of revenue / +10 at ≥30% (read from the filing), contract cancelled -10;",
        "REF: share exchange/transfer, filings about customers, affiliates or invested companies, a move from KOSDAQ to KOSPI (the reason is read from the filing), warrant expiry, overseas listings, preliminary earnings, insider trades, investment caution, everything else.",
        "Companies listed on the filing day but delisted since are included (their periodic reports and securities registrations are not). Give codes (6-digit stock codes) to keep only your universe or holdings. Needs dart_key in the connector URL.",
      ].join(" "),
      inputSchema: {
        start: ymd.describe("First filing date YYYYMMDD"),
        end: ymd.describe("Last filing date YYYYMMDD (at most 31 days after start)"),
        codes: z.array(z.string().regex(/^[0-9A-Z]{6}$/)).max(600).optional().describe("Stock codes to keep; omit for every listed company"),
        include_reference: z.boolean().default(false).describe("Also list reference-only filings"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ start, end, codes, include_reference }) => {
      try {
        const d = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
        if (end < start) throw new Error("end가 start보다 앞섭니다.");
        if ((d(end) - d(start)) / 86400000 > 31) throw new Error("기간은 31일 이내로 지정하세요.");
        const { rows, stats } = await marketEvents(resolveDartKey(), start, end, codes?.length ? new Set(codes) : null, include_reference, listedOn);
        await storeFlush(15000).catch(() => undefined);
        rows.sort(
          (a, b) =>
            ORDER[a.rule.kind] - ORDER[b.rule.kind] ||
            (a.pts ?? a.rule.pts ?? 0) - (b.pts ?? b.rule.pts ?? 0) ||
            (a.rcept_dt < b.rcept_dt ? -1 : 1)
        );
        const out: string[] = [];
        out.push(`## DART 공시 이벤트 ${start} ~ ${end}${codes?.length ? ` (지정 ${codes.length}종목)` : " (KOSPI·KOSDAQ 전체)"}`);
        out.push(
          `조회 ${stats.listed}건 → 표시 ${stats.kept}건 · 5% 보고 확인 ${stats.holderChecked}건 · 공급계약 원문 확인 ${stats.contractChecked}건(비율 미확인 ${stats.contractUnknown}) · 그 뒤 상장폐지된 회사의 공시 ${stats.delisted ?? 0}건 포함${stats.delistedUnchecked ? ` (상장 여부를 확인하지 못해 뺀 공시 ${stats.delistedUnchecked}건)` : ""}`
        );
        if (!rows.length) out.push("\n해당 공시가 없습니다.");
        else
          out.push(
            "\n" +
              mdTable(
                ["구분", "점수", "날짜", "종목", "코드", "분류", "공시", "세부", "원문"],
                rows.map((r) => [
                  KIND[r.rule.kind],
                  r.rule.kind === "score" ? (r.pts ?? r.rule.pts ?? "") : r.rule.kind === "block" ? `${r.rule.days}일` : "",
                  r.rcept_dt,
                  r.corp_name,
                  r.stock_code,
                  r.rule.label,
                  r.report_nm.replace(/\s+/g, " ").trim(),
                  r.note ?? "",
                  `[보기](https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${r.rcept_no})`,
                ])
              )
          );
        out.push("\n점수는 공시일 다음 날부터 90일간, 제외는 표시된 기간 동안(해제 공시가 나오면 그때까지) 적용합니다. 공시 데이터 정리이며 투자 조언이 아닙니다.");
        return textResult(out.join("\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "dart_document",
    {
      title: "공시 원문 텍스트 (DART filing text)",
      description:
        "Plain text of one DART filing by receipt number (rcept_no, 14 digits), for checking how a filing is laid out. Also shows how the backtest reads it as preliminary earnings (영업(잠정)실적: this quarter / same quarter last year for revenue, operating profit, net income).",
      inputSchema: {
        rcept_no: z.string().regex(/^\d{14}$/),
        max_chars: z.number().int().min(200).max(20000).default(4000),
        from_text: z.string().optional().describe("Start the excerpt at the first occurrence of this text (e.g. 단위)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ rcept_no, max_chars, from_text }) => {
      try {
        const t = await docText(resolveDartKey(), rcept_no);
        if (!t) return textResult(`원문을 받지 못했습니다 (${rcept_no}).`);
        const at = from_text ? Math.max(0, t.indexOf(from_text)) : 0;
        const p = parsePrelim(t);
        return textResult(
          [
            `## 공시 원문 ${rcept_no} (전체 ${t.length}자, ${at}번째 글자부터)`,
            "```",
            t.slice(at, at + max_chars),
            "```",
            `잠정실적으로 읽은 값: ${p ? JSON.stringify(p) : "읽지 못함"}`,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
