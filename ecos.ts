import { fetchJson } from "./http";

const BASE = "https://ecos.bok.or.kr/api";

export type EcosCycle = "A" | "S" | "Q" | "M" | "SM" | "D";

export interface EcosRow {
  STAT_CODE?: string;
  STAT_NAME?: string;
  ITEM_CODE1?: string | null;
  ITEM_NAME1?: string | null;
  ITEM_NAME2?: string | null;
  ITEM_NAME3?: string | null;
  UNIT_NAME?: string | null;
  TIME?: string;
  DATA_VALUE?: string | null;
  [k: string]: unknown;
}

// ECOS answers errors as {"RESULT":{"CODE":"INFO-200","MESSAGE":"..."}}.
// INFO-200 means "no data" and is returned as an empty list, not an error.
function unwrap(json: unknown, service: string): Record<string, unknown>[] {
  const obj = (json ?? {}) as Record<string, unknown>;
  const result = obj.RESULT as { CODE?: string; MESSAGE?: string } | undefined;
  if (result?.CODE) {
    if (result.CODE === "INFO-200") return [];
    throw new Error(`ECOS ${result.CODE}: ${result.MESSAGE ?? "알 수 없는 오류"}`);
  }
  const body = obj[service] as { row?: Record<string, unknown>[] } | undefined;
  return body?.row ?? [];
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

export async function ecosSearch(
  key: string,
  statCode: string,
  cycle: EcosCycle,
  start: string,
  end: string,
  items: string[] = [],
  maxRows = 1000
): Promise<EcosRow[]> {
  const parts = [BASE, "StatisticSearch", enc(key), "json", "kr", "1", String(maxRows), enc(statCode), cycle, enc(start), enc(end)];
  for (const it of items.slice(0, 4)) parts.push(enc(it || "?"));
  const json = await fetchJson(parts.join("/"), "ECOS StatisticSearch");
  return unwrap(json, "StatisticSearch") as EcosRow[];
}

export async function ecosKeyStats(key: string): Promise<Record<string, unknown>[]> {
  const url = [BASE, "KeyStatisticList", enc(key), "json", "kr", "1", "200"].join("/");
  return unwrap(await fetchJson(url, "ECOS KeyStatisticList"), "KeyStatisticList");
}

export async function ecosItems(key: string, statCode: string): Promise<Record<string, unknown>[]> {
  const url = [BASE, "StatisticItemList", enc(key), "json", "kr", "1", "2000", enc(statCode)].join("/");
  return unwrap(await fetchJson(url, "ECOS StatisticItemList"), "StatisticItemList");
}

// The table catalogue (~850 rows) is public metadata, the same for every user,
// so caching it per instance is safe and saves calls against the daily limit.
let tableCache: { at: number; rows: Record<string, unknown>[] } | null = null;

export async function ecosTables(key: string): Promise<Record<string, unknown>[]> {
  if (tableCache && Date.now() - tableCache.at < 24 * 3600 * 1000) return tableCache.rows;
  const url = [BASE, "StatisticTableList", enc(key), "json", "kr", "1", "5000"].join("/");
  const rows = unwrap(await fetchJson(url, "ECOS StatisticTableList"), "StatisticTableList");
  if (rows.length) tableCache = { at: Date.now(), rows };
  return rows;
}

export async function ecosWord(key: string, word: string): Promise<Record<string, unknown>[]> {
  const url = [BASE, "StatisticWord", enc(key), "json", "kr", "1", "10", enc(word)].join("/");
  return unwrap(await fetchJson(url, "ECOS StatisticWord"), "StatisticWord");
}

// ---- dates (Korea time) ----

export function seoulToday(): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

// Builds an ECOS period string `periodsBack` periods before today (0 = today).
export function ecosPeriod(cycle: EcosCycle, periodsBack: number): string {
  const t = seoulToday();
  if (cycle === "D") {
    const dt = new Date(Date.UTC(t.y, t.m - 1, t.d) - periodsBack * 86400000);
    return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}`;
  }
  if (cycle === "M" || cycle === "SM") {
    const idx = t.y * 12 + (t.m - 1) - periodsBack;
    return `${Math.floor(idx / 12)}${pad((idx % 12) + 1)}`;
  }
  if (cycle === "Q") {
    const idx = t.y * 4 + Math.floor((t.m - 1) / 3) - periodsBack;
    return `${Math.floor(idx / 4)}Q${(idx % 4) + 1}`;
  }
  if (cycle === "S") {
    const idx = t.y * 2 + (t.m > 6 ? 1 : 0) - periodsBack;
    return `${Math.floor(idx / 2)}S${(idx % 2) + 1}`;
  }
  return String(t.y - periodsBack);
}

// Frequently used series, each checked against the live ECOS API.
export const ECOS_PRESETS: Record<string, { stat: string; item: string; cycle: EcosCycle; label: string }> = {
  base_rate: { stat: "722Y001", item: "0101000", cycle: "M", label: "한국은행 기준금리 (연%)" },
  ktb_1y: { stat: "817Y002", item: "010190000", cycle: "D", label: "국고채 1년 (연%)" },
  ktb_3y: { stat: "817Y002", item: "010200000", cycle: "D", label: "국고채 3년 (연%)" },
  ktb_5y: { stat: "817Y002", item: "010200001", cycle: "D", label: "국고채 5년 (연%)" },
  ktb_10y: { stat: "817Y002", item: "010210000", cycle: "D", label: "국고채 10년 (연%)" },
  usdkrw: { stat: "731Y001", item: "0000001", cycle: "D", label: "원/달러 환율 매매기준율 (원)" },
  cpi: { stat: "901Y009", item: "0", cycle: "M", label: "소비자물가지수 총지수 (2020=100)" },
};
