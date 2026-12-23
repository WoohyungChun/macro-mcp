// 공공데이터포털 "금융위원회_금융투자협회종합통계정보" (GetKofiaStatisticsInfoService), the same statistics as
// KOFIA FreeSIS. Uses the data.go.kr key already in the connector URL (fsc_key); the key needs its own
// 활용신청 for this API.
//  - credit: 신용공여 잔고 추이 (getGrantingOfCreditBalanceInfo) — 신용거래융자, 신용거래대주, 예탁증권 담보융자 (원)
//  - funds:  증시자금 추이 (getSecuritiesMarketTotalCapitalInfo) — 투자자예탁금 등
// Field names are passed through as the API returns them. endBasDt is exclusive ("미만").
import { getRows, type SeriesSpec } from "@/lib/backtest/macrostore";

const BASE = "https://apis.data.go.kr/1160100/service/GetKofiaStatisticsInfoService";
export const KOFIA_OPS = {
  credit: { op: "getGrantingOfCreditBalanceInfo", label: "신용공여 잔고 추이" },
  funds: { op: "getSecuritiesMarketTotalCapitalInfo", label: "증시자금 추이" },
} as const;
export type KofiaKind = keyof typeof KOFIA_OPS;
export type KofiaItem = Record<string, string>;

const nextDay = (d: string) => {
  const t = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + 86400e3;
  return new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
};

async function call(key: string, kind: KofiaKind, params: Record<string, string>): Promise<{ total: number; items: KofiaItem[] }> {
  const u = new URL(`${BASE}/${KOFIA_OPS[kind].op}`);
  u.searchParams.set("serviceKey", key);
  u.searchParams.set("resultType", "json");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    let text = "";
    try {
      const res = await fetch(u.toString(), { signal: AbortSignal.timeout(30000) });
      text = await res.text();
      if (res.status === 429 || text.includes("PER_SECOND")) {
        last = "공공데이터포털 초당 호출 제한";
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        continue;
      }
    } catch {
      last = "공공데이터포털 네트워크 오류 또는 시간 초과";
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (text.includes("SERVICE_KEY_IS_NOT_REGISTERED") || text.includes("SERVICE_ACCESS_DENIED") || text.includes("Unauthorized") || text.includes("Forbidden"))
      throw new Error("공공데이터포털 인증 실패: fsc_key(Encoding 키)로 '금융위원회_금융투자협회종합통계정보' 활용신청이 승인됐는지 확인하세요 (승인 후 반영까지 최대 1시간).");
    if (text.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) throw new Error("공공데이터포털 하루 호출 한도를 넘었습니다.");
    let j: { response?: { header?: { resultCode?: string; resultMsg?: string }; body?: { totalCount?: number | string; items?: { item?: KofiaItem[] | KofiaItem } | "" } } };
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`공공데이터포털 응답을 해석할 수 없습니다: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
    }
    const code = j.response?.header?.resultCode;
    if (code !== "00") {
      last = `공공데이터포털 오류 ${code ?? "?"} ${j.response?.header?.resultMsg ?? ""}`;
      if (code === "03") return { total: 0, items: [] }; // NODATA
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    const raw = typeof j.response?.body?.items === "object" ? j.response.body.items.item : undefined;
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
    return { total: Number(j.response?.body?.totalCount ?? items.length) || 0, items: items.map((it) => Object.fromEntries(Object.entries(it).map(([k, v]) => [k, String(v ?? "")]))) };
  }
  throw new Error(last || "공공데이터포털 요청 실패");
}

// All rows with start <= basDt <= end (inclusive), oldest first.
export async function kofiaRows(key: string, kind: KofiaKind, start: string, end: string, maxRows = 20000): Promise<{ items: KofiaItem[]; total: number }> {
  const per = 10000;
  const params = { beginBasDt: start, endBasDt: nextDay(end), numOfRows: String(per) };
  const first = await call(key, kind, { ...params, pageNo: "1" });
  const items = [...first.items];
  const pages = Math.min(Math.ceil(first.total / per), Math.ceil(maxRows / per));
  for (let p = 2; p <= pages; p++) items.push(...(await call(key, kind, { ...params, pageNo: String(p) })).items);
  items.sort((a, b) => ((a.basDt ?? "") < (b.basDt ?? "") ? -1 : (a.basDt ?? "") > (b.basDt ?? "") ? 1 : 0));
  return { items, total: first.total };
}

// Earliest year, then month, that has any row (one-row count queries).
export async function kofiaEarliest(key: string, kind: KofiaKind, fromYear = 1990): Promise<string | null> {
  const thisYear = new Date().getUTCFullYear();
  const count = async (a: string, b: string) => (await call(key, kind, { beginBasDt: a, endBasDt: b, numOfRows: "1", pageNo: "1" })).total;
  let year: number | null = null;
  for (let y = fromYear; y <= thisYear; y++) {
    if ((await count(`${y}0101`, `${y + 1}0101`)) > 0) {
      year = y;
      break;
    }
  }
  if (year === null) return null;
  for (let m = 1; m <= 12; m++) {
    const a = `${year}${String(m).padStart(2, "0")}01`;
    const b = m === 12 ? `${year + 1}0101` : `${year}${String(m + 1).padStart(2, "0")}01`;
    if ((await count(a, b)) > 0) {
      const { items } = await kofiaRows(key, kind, a, `${a.slice(0, 6)}31`, 200);
      return items[0]?.basDt ?? a;
    }
  }
  return `${year}`;
}

// Stored version: rows kept on Vercel Blob by date (macrostore), whole API item per day as JSON, topped up with
// new days. Falls back to the API alone without a store.

function kofiaSpec(key: string, kind: KofiaKind): SeriesSpec {
  return {
    id: `KOFIA-${kind}`,
    label: KOFIA_OPS[kind].label,
    key: (d) => d,
    overlapDays: 10,
    fetch: async (a, b) => {
      const { items } = await kofiaRows(key, kind, a, b, 20000);
      const byDay = new Map<string, KofiaItem[]>();
      for (const it of items) {
        const d = it.basDt ?? "";
        if (!d) continue;
        byDay.set(d, [...(byDay.get(d) ?? []), it]);
      }
      return [...byDay.entries()].map(([d, list]) => [d, JSON.stringify(list)] as [string, string]);
    },
  };
}

export async function kofiaRowsStored(key: string, kind: KofiaKind, start: string, end: string): Promise<KofiaItem[]> {
  const rows = await getRows(kofiaSpec(key, kind), start, end);
  return rows.flatMap(([, v]) => JSON.parse(v) as KofiaItem[]);
}
