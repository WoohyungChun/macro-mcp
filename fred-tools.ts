import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveFredKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { fredObservations, fredSearch, fredSeriesInfo } from "@/lib/fred";

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const keyArg = z.string().optional().describe("Optional: FRED API key (normally taken from the connector URL)");

export function registerFredTools(server: McpServer) {
  server.registerTool(
    "fred_search",
    {
      title: "FRED 시리즈 검색 (Search US/global series)",
      description: `Search FRED (Federal Reserve Bank of St. Louis) for series IDs, most popular first.
Use English keywords, e.g. "10-year treasury", "core PCE", "nonfarm payrolls", "high yield spread", "Korea exports".
Common IDs: DFF (fed funds), DGS2, DGS10, T10Y2Y, CPIAUCSL, PCEPILFE, UNRATE, PAYEMS, DTWEXBGS, BAMLH0A0HYM2, VIXCLS, DEXKOUS (KRW per USD).`,
      inputSchema: {
        text: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(15),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ text, limit, api_key }) => {
      try {
        const list = await fredSearch(resolveFredKey(api_key), text, limit);
        if (!list.length) return textResult(`'${text}' 검색 결과가 없습니다.`);
        const table = mdTable(
          ["series_id", "제목", "주기", "단위", "계절조정", "마지막 관측"],
          list.map((x) => [x.id, x.title, x.frequency_short, x.units_short, x.seasonal_adjustment_short, x.observation_end])
        );
        return textResult(`## FRED 검색: '${text}'\n\n${table}`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "fred_get_series",
    {
      title: "FRED 시계열 조회 (Time series)",
      description: `Get observations for a FRED series.
Args:
  - series_id: e.g. "DGS10"
  - start / end (optional): YYYY-MM-DD
  - units (optional): lin (level, default), chg (change), ch1 (change from a year ago), pch (% change), pc1 (% change from a year ago, i.e. YoY), pca (annualized % change)
  - frequency (optional): d, w, m, q, a — aggregates to a lower frequency
  - limit (optional, default 24): most recent N observations
Values are returned oldest → newest.`,
      inputSchema: {
        series_id: z.string().min(1),
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        units: z.enum(["lin", "chg", "ch1", "pch", "pc1", "pca", "cch", "cca", "log"]).optional(),
        frequency: z.enum(["d", "w", "bw", "m", "q", "sa", "a"]).optional(),
        limit: z.number().int().min(1).max(1000).default(24),
        api_key: keyArg,
      },
      annotations: RO,
    },
    async ({ series_id, start, end, units, frequency, limit, api_key }) => {
      try {
        const key = resolveFredKey(api_key);
        const id = series_id.trim().toUpperCase();
        const [info, obs] = await Promise.all([
          fredSeriesInfo(key, id),
          fredObservations(key, id, { start, end, units, frequency, limit, sort: "desc" }),
        ]);
        if (!obs.length) return textResult(`${id}: 관측값이 없습니다.`);
        const asc = [...obs].reverse();
        const head = info
          ? `## ${info.title} (${id})\n주기: ${info.frequency_short ?? "-"} · 단위: ${units && units !== "lin" ? `${info.units_short ?? ""} → ${units}` : info.units_short ?? "-"} · 최종 업데이트: ${info.last_updated ?? "-"}`
          : `## ${id}`;
        return textResult(`${head}\n\n${mdTable(["날짜", "값"], asc.map((o) => [o.date, o.value]))}\n\n출처: FRED, Federal Reserve Bank of St. Louis`);
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
