import { seoulToday } from "./ecos";

// KRX Open API (openapi.krx.co.kr). One call returns every listed issue for one
// trading day, so a single stock's history needs one call per day.
const HOSTS = ["https://data-dbg.krx.co.kr/svc/apis", "http://data-dbg.krx.co.kr/svc/apis"];

export type KrxMarket = "KOSPI" | "KOSDAQ";

const PATH: Record<KrxMarket, string> = {
  KOSPI: "/sto/stk_bydd_trd",
  KOSDAQ: "/sto/ksq_bydd_trd",
};

const SERVICE_NAME: Record<KrxMarket, string> = {
  KOSPI: "유가증권 일별매매정보",
  KOSDAQ: "코스닥 일별매매정보",
};

export interface KrxRow {
  BAS_DD: string;
  ISU_CD: string;
  ISU_NM: string;
  MKT_NM?: string;
  SECT_TP_NM?: string;
  TDD_CLSPRC: string;
  CMPPREVDD_PRC?: string;
  FLUC_RT?: string;
  TDD_OPNPRC?: string;
  TDD_HGPRC?: string;
  TDD_LWPRC?: string;
  ACC_TRDVOL?: string;
  ACC_TRDVAL?: string;
  MKTCAP?: string;
  LIST_SHRS?: string;
}

export const num = (v: string | undefined | null): number => {
  if (v === undefined || v === null) return NaN;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

// Market data is public and identical for every user, so a short per-instance
// cache (keyed by market and date, never by key) is safe.
const cache = new Map<string, { at: number; rows: KrxRow[] }>();
const CACHE_MS = 6 * 3600 * 1000;

function pickRows(json: unknown): KrxRow[] {
  const obj = (json ?? {}) as Record<string, unknown>;
  if (Array.isArray(obj.OutBlock_1)) return obj.OutBlock_1 as KrxRow[];
  for (const v of Object.values(obj)) if (Array.isArray(v)) return v as KrxRow[];
  return [];
}

export async function krxDaily(key: string, market: KrxMarket, date: string): Promise<KrxRow[]> {
  const ck = `${market}:${date}`;
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;

  let lastErr = "";
  for (const host of HOSTS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`${host}${PATH[market]}?basDd=${date}`, {
          headers: { AUTH_KEY: key },
          signal: AbortSignal.timeout(20000),
        });
        const text = await res.text();
        if (res.status === 401 || res.status === 403 || /unauthori[sz]ed/i.test(text.slice(0, 300))) {
          throw new Error(
            `KRX 인증 실패: 인증키가 틀렸거나, openapi.krx.co.kr에서 '${SERVICE_NAME[market]}' 서비스 이용신청이 아직 승인되지 않았습니다.`
          );
        }
        if (res.status === 429 || res.status >= 500) {
          lastErr = `KRX HTTP ${res.status}`;
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error(`KRX 응답을 해석할 수 없습니다 (HTTP ${res.status})`);
        }
        const rows = pickRows(json);
        // An empty answer for a weekday may be a KRX hiccup: retry once, and never cache it.
        if (!rows.length) {
          const w = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8))).getUTCDay();
          if (w !== 0 && w !== 6 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          return rows;
        }
        cache.set(ck, { at: Date.now(), rows });
        if (cache.size > 400) cache.delete(cache.keys().next().value as string);
        return rows;
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("KRX")) throw e;
        lastErr = "KRX 네트워크 오류 또는 시간 초과";
      }
    }
  }
  throw new Error(lastErr || "KRX 요청 실패");
}

// Weekdays (Korea time) going back from yesterday; data for a day is published
// on the next business day, so today is never complete.
export function recentWeekdays(count: number, includeToday = false): string[] {
  const t = seoulToday();
  const base = Date.UTC(t.y, t.m - 1, t.d);
  const out: string[] = [];
  for (let i = includeToday ? 0 : 1; out.length < count && i < count * 2 + 15; i++) {
    const d = new Date(base - i * 86400000);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`);
  }
  return out;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

// Finds the most recent trading day with data (skips holidays), up to 10 weekdays back.
export async function latestTradingDay(key: string, market: KrxMarket, date?: string): Promise<{ date: string; rows: KrxRow[] }> {
  const candidates = date ? [date] : recentWeekdays(10);
  for (const d of candidates) {
    const rows = await krxDaily(key, market, d);
    if (rows.length) return { date: d, rows };
  }
  return { date: candidates[candidates.length - 1], rows: [] };
}

export function findIssue(rows: KrxRow[], query: string): KrxRow[] {
  const q = query.trim().replace(/^A/i, "");
  const exactCode = rows.filter((r) => r.ISU_CD === q);
  if (exactCode.length) return exactCode;
  const exactName = rows.filter((r) => r.ISU_NM === query.trim());
  if (exactName.length) return exactName;
  const norm = (s: string) => s.replace(/\s/g, "").toLowerCase();
  return rows.filter((r) => norm(r.ISU_NM).includes(norm(query)));
}
