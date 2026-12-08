import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveEcosKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import {
  ECOS_PRESETS,
  ecosItems,
  ecosKeyStats,
  ecosPeriod,
  ecosSearch,
  ecosTables,
  ecosWord,
  type EcosCycle,
} from "@/lib/ecos";

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const cycleEnum = z.enum(["A", "S", "Q", "M", "SM", "D"]);
const keyArg = z.string().optional().describe("Optional: ECOS API key (normally taken from the connector URL)");

function s(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

export function registerEcosTools(server: McpServer) {
  server.registerTool(
    "ecos_key_statistics",
    {
      title: "한국은행 100대 통계지표 (ECOS Key Statistics)",
      description: `Latest values of the Bank of Korea's ~100 key statistics (rates, FX, prices, money supply, GDP, trade, sentiment...).
Fast way to get a current snapshot of the Korean economy in one call.
Args:
  - keyword (optional): filter by class or indicator name, e.g. "금리", "환율", "물가", "GDP"`,
      inputSchema: {
        keyword: z.string().optional().describe("Filter text, e.g. 금리 / 환율 / 물가"),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ keyword, api_key }) => {
      try {
        const rows = await ecosKeyStats(resolveEcosKey(api_key));
        const kw = (keyword ?? "").trim();
        const hit = kw
          ? rows.filter((r) => s(r.CLASS_NAME).includes(kw) || s(r.KEYSTAT_NAME).includes(kw))
          : rows;
        if (!hit.length) return textResult(`'${kw}'에 해당하는 지표가 없습니다. keyword 없이 다시 조회해 보세요.`);
        const table = mdTable(
          ["분류", "지표", "값", "단위", "기준시점"],
          hit.map((r) => [s(r.CLASS_NAME), s(r.KEYSTAT_NAME), s(r.DATA_VALUE), s(r.UNIT_NAME), s(r.CYCLE)])
        );
        return textResult(`## 한국은행 100대 통계지표${kw ? ` ('${kw}')` : ""}\n\n${table}\n\n출처: 한국은행 ECOS`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "ecos_search_tables",
    {
      title: "ECOS 통계표 검색 (Find stat_code)",
      description: `Search ECOS statistical tables by Korean keyword to find the stat_code needed by ecos_get_series.
Returns stat_code, table name and available cycle (A=annual, S=semiannual, Q=quarterly, M=monthly, SM=semimonthly, D=daily).
Next step: ecos_list_items(stat_code) to get item codes.
Examples: "기준금리", "시장금리", "환율", "소비자물가", "경상수지", "GDP", "수출", "가계부채", "주택가격"`,
      inputSchema: {
        keyword: z.string().min(1).describe("Korean keyword in the table name"),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ keyword, api_key }) => {
      try {
        const rows = await ecosTables(resolveEcosKey(api_key));
        const kw = keyword.trim();
        const hit = rows.filter((r) => s(r.SRCH_YN) === "Y" && s(r.STAT_NAME).includes(kw)).slice(0, 40);
        if (!hit.length) return textResult(`'${kw}'가 이름에 들어간 통계표가 없습니다. 더 짧은 단어로 다시 검색하세요 (예: '금리', '물가').`);
        const table = mdTable(
          ["stat_code", "통계표", "주기"],
          hit.map((r) => [s(r.STAT_CODE), s(r.STAT_NAME), s(r.CYCLE)])
        );
        return textResult(`## ECOS 통계표 검색: '${kw}' (${hit.length}건)\n\n${table}`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "ecos_list_items",
    {
      title: "ECOS 통계 항목 코드 (Item codes)",
      description: `List item codes inside an ECOS table (e.g. which item is "국고채(10년)" inside 817Y002).
Args:
  - stat_code: from ecos_search_tables
  - keyword (optional): filter item names`,
      inputSchema: {
        stat_code: z.string().min(3).describe("ECOS stat_code, e.g. 817Y002"),
        keyword: z.string().optional().describe("Filter item names"),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ stat_code, keyword, api_key }) => {
      try {
        const rows = await ecosItems(resolveEcosKey(api_key), stat_code);
        const kw = (keyword ?? "").trim();
        const hit = (kw ? rows.filter((r) => s(r.ITEM_NAME).includes(kw) || s(r.GRP_NAME).includes(kw)) : rows).slice(0, 120);
        if (!hit.length) return textResult(`${stat_code}에서 항목을 찾지 못했습니다.`);
        const table = mdTable(
          ["항목그룹", "item_code", "항목명", "주기", "시작", "끝", "단위"],
          hit.map((r) => [s(r.GRP_NAME), s(r.ITEM_CODE), s(r.ITEM_NAME), s(r.CYCLE), s(r.START_TIME), s(r.END_TIME), s(r.UNIT_NAME)])
        );
        return textResult(`## ${s(rows[0]?.STAT_NAME) || stat_code} 항목 (${hit.length}건)\n\n${table}\n\n여러 주기가 있으면 ecos_get_series의 cycle로 고르세요.`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "ecos_get_series",
    {
      title: "ECOS 시계열 조회 (Time series)",
      description: `Get time-series values from ECOS.
Args:
  - stat_code: e.g. "817Y002" (market rates, daily), "722Y001" (base rate), "731Y001" (FX, daily), "901Y009" (CPI, monthly)
  - cycle: A | S | Q | M | SM | D
  - item_codes: up to 4 item codes in order (item_code1..4). e.g. ["010200000"] = 국고채 3년
  - start / end (optional): A=YYYY, S=YYYYS1, Q=YYYYQ1, M=YYYYMM, D=YYYYMMDD. If omitted, the last \`periods\` periods up to today (Korea time).
  - periods (optional, default 24): used when start is omitted
Values are returned oldest → newest.`,
      inputSchema: {
        stat_code: z.string().min(3),
        cycle: cycleEnum,
        item_codes: z.array(z.string()).max(4).optional().describe("item_code1..4"),
        start: z.string().optional(),
        end: z.string().optional(),
        periods: z.number().int().min(1).max(1000).default(24),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ stat_code, cycle, item_codes, start, end, periods, api_key }) => {
      try {
        const c = cycle as EcosCycle;
        const from = start || ecosPeriod(c, c === "D" ? Math.ceil(periods * 1.5) : periods - 1);
        const to = end || ecosPeriod(c, 0);
        const rows = await ecosSearch(resolveEcosKey(api_key), stat_code, c, from, to, item_codes ?? []);
        if (!rows.length) return textResult(`데이터가 없습니다 (${stat_code}, ${c}, ${from}~${to}). 주기(cycle)나 item_codes를 ecos_list_items로 확인하세요.`);
        const shown = rows.slice(-Math.max(periods, 1) * Math.max(1, new Set(rows.map((r) => s(r.ITEM_CODE1))).size));
        const name = (r: (typeof rows)[number]) => [r.ITEM_NAME1, r.ITEM_NAME2, r.ITEM_NAME3].filter(Boolean).join(" / ");
        const table = mdTable(["시점", "항목", "값"], shown.map((r) => [s(r.TIME), name(r), s(r.DATA_VALUE)]));
        return textResult(
          `## ${s(rows[0].STAT_NAME)}\n단위: ${s(rows[0].UNIT_NAME)} · 기간: ${from}~${to} · ${shown.length}건\n\n${table}\n\n출처: 한국은행 ECOS (${stat_code})`
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "ecos_preset",
    {
      title: "자주 쓰는 한국 지표 (Presets)",
      description: `Shortcut for common Korean series without looking up codes.
presets: base_rate(기준금리), ktb_1y, ktb_3y, ktb_5y, ktb_10y(국고채), usdkrw(원/달러), cpi(소비자물가지수; also returns YoY %)
periods: number of most recent observations (default 12).`,
      inputSchema: {
        preset: z.enum(["base_rate", "ktb_1y", "ktb_3y", "ktb_5y", "ktb_10y", "usdkrw", "cpi"]),
        periods: z.number().int().min(1).max(500).default(12),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ preset, periods, api_key }) => {
      try {
        const p = ECOS_PRESETS[preset];
        const extra = preset === "cpi" ? 12 : 0;
        const back = p.cycle === "D" ? Math.ceil(periods * 1.6) + 7 : periods + extra;
        const rows = await ecosSearch(resolveEcosKey(api_key), p.stat, p.cycle, ecosPeriod(p.cycle, back), ecosPeriod(p.cycle, 0), [p.item]);
        if (!rows.length) return textResult(`${p.label}: 데이터가 없습니다.`);
        const vals = rows
          .filter((r) => r.DATA_VALUE !== null && r.DATA_VALUE !== undefined && r.DATA_VALUE !== "")
          .map((r) => ({ t: s(r.TIME), v: Number(r.DATA_VALUE) }))
          .filter((o) => Number.isFinite(o.v));
        const recent = vals.slice(-periods);
        const body =
          preset === "cpi"
            ? mdTable(
                ["시점", "지수", "전년비(%)"],
                recent.map((o) => {
                  const prev = vals.find((x) => x.t === String(Number(o.t.slice(0, 4)) - 1) + o.t.slice(4));
                  return [o.t, o.v, prev ? (((o.v / prev.v) - 1) * 100).toFixed(1) : null];
                })
              )
            : mdTable(["시점", "값"], recent.map((o) => [o.t, o.v]));
        return textResult(`## ${p.label}\n\n${body}\n\n출처: 한국은행 ECOS (${p.stat} / ${p.item})`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "ecos_word",
    {
      title: "경제용어 설명 (ECOS Glossary)",
      description: "Explain an economic/statistical term from the Bank of Korea glossary, e.g. '기준금리', '경상수지', 'M2'.",
      inputSchema: { word: z.string().min(1), api_key: keyArg },
      annotations: RO,
    },
    async ({ word, api_key }) => {
      try {
        const rows = await ecosWord(resolveEcosKey(api_key), word);
        if (!rows.length) return textResult(`'${word}' 용어를 찾지 못했습니다.`);
        return textResult(rows.map((r) => `### ${s(r.WORD)}\n${s(r.CONTENT)}`).join("\n\n") + "\n\n출처: 한국은행 경제용어");
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
