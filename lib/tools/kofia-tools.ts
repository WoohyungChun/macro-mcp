import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey } from "@/lib/context";
import { errorResult, textResult } from "@/lib/http";
import { KOFIA_OPS, kofiaEarliest, kofiaRowsStored, type KofiaKind } from "@/lib/kofia";
import { macroStoreNote, resetMacroStoreStats } from "@/lib/backtest/macrostore";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";

const ymd = z.string().regex(/^\d{8}$/);

export function registerKofiaTools(server: McpServer) {
  server.registerTool(
    "kofia_market_funds",
    {
      title: "신용공여 잔고·증시자금 추이 (금융투자협회)",
      description: `Daily Korean market leverage and cash statistics from KOFIA (금융투자협회) via data.go.kr
"금융위원회_금융투자협회종합통계정보" (the data.go.kr key in the connector URL, fsc_key, must have its own 활용신청 for it).
  - kind "credit": 신용공여 잔고 추이 — 신용거래융자 (margin loans), 신용거래대주, 예탁증권 담보융자, in KRW (원)
  - kind "funds": 증시자금 추이 — 투자자예탁금 (investor deposits) and related cash
Returns every field as the API gives it (field names unchanged), oldest first, as CSV. Days are kept on the\nserver's store (Vercel Blob) and only new days are fetched again.
earliest=true instead finds the first date with data. Published the next business day after 13:00 KST.`,
      inputSchema: {
        kind: z.enum(["credit", "funds"]),
        start: ymd.optional().describe("First date (default: 60 days before end)"),
        end: ymd.optional().describe("Last date, inclusive (default: today KST)"),
        earliest: z.boolean().default(false).describe("Only find the first date that has data"),
        max_rows: z.number().int().min(1).max(20000).default(3000),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ kind, start, end, earliest, max_rows }) => {
      try {
        const key = optionalFscKey();
        if (!key) return textResult("공공데이터포털 키가 없습니다. 커넥터 URL에 fsc_key=... 를 넣어 주세요.");
        const k = kind as KofiaKind;
        const label = KOFIA_OPS[k].label;
        if (earliest) {
          const d = await kofiaEarliest(key, k);
          return textResult(d ? `${label}: 가장 이른 자료 ${d}` : `${label}: 자료를 찾지 못했습니다.`);
        }
        const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
        const e = end ?? today;
        const s = start ?? new Date(Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8)) - 60 * 86400e3).toISOString().slice(0, 10).replace(/-/g, "");
        if (s > e) return textResult("start가 end보다 늦습니다.");
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const items = await kofiaRowsStored(key, k, s, e);
        await storeFlush(15000).catch(() => undefined);
        const total = items.length;
        const storeNote = macroStoreNote();
        if (!items.length) return textResult(`${label} ${s}~${e}: 자료가 없습니다.`);
        const cols: string[] = [];
        for (const it of items) for (const c of Object.keys(it)) if (!cols.includes(c)) cols.push(c);
        const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        const shown = items.slice(0, max_rows);
        const csv = [cols.join(","), ...shown.map((it) => cols.map((c) => esc(it[c] ?? "")).join(","))].join("\n");
        const dates = [...new Set(items.map((x) => x.basDt))];
        return textResult(
          [
            `## ${label} ${s}~${e} (금융투자협회 · 공공데이터포털)`,
            `행 ${items.length}개 (전체 ${total}) · 날짜 ${dates.length}일 · ${dates[0]} ~ ${dates[dates.length - 1]}${items.length > shown.length ? ` · 앞 ${shown.length}행만 표시` : ""}`,
            "금액 단위는 API 원값(신용공여는 원). 필드 이름은 API 그대로입니다.",
            "```csv\n" + csv + "\n```",
            ...(storeNote ? [storeNote.replace("매크로 자료", "자료")] : []),
          ].join("\n")
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
