// Daily prices from 공공데이터포털 '금융위원회_주식시세정보' (GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2).
// One call per day returns every listed issue (about 2,500–2,800 rows); data starts in 2020 and each
// day is published the next business day after 1 PM. Checked against a live answer on 2026-12-10:
//   {"response":{"header":{"resultCode":"00",...},"body":{"totalCount":2786,"items":{"item":[{"basDt":"20240102",
//    "srtnCd":"900110","itmsNm":"...","mrktCtg":"KOSDAQ","clpr":"123","vs":"2","fltRt":"1.65",...,"mrktTotAmt":"49437642150"}]}}}}
import type { DaySnap, Market } from "./marcap";
import { storeGet, storeSet } from "./store";

const URL_BASE = "https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2";
export const FSC_FIRST_DATE = "20200102";

type Item = Record<string, string>;
const cache = new Map<string, { KOSPI: DaySnap; KOSDAQ: DaySnap } | "empty">();

function build(items: Item[]): { KOSPI: DaySnap; KOSDAQ: DaySnap } {
  const acc: Record<Market, { code: string[]; name: string[]; close: number[]; base: number[]; cap: number[]; open: number[] }> = {
    KOSPI: { code: [], name: [], close: [], base: [], cap: [], open: [] },
    KOSDAQ: { code: [], name: [], close: [], base: [], cap: [], open: [] },
  };
  for (const it of items) {
    const m = String(it.mrktCtg ?? "");
    const market: Market | null = m === "KOSPI" ? "KOSPI" : m.startsWith("KOSDAQ") ? "KOSDAQ" : null;
    if (!market) continue;
    const close = Number(it.clpr);
    const vs = Number(it.vs);
    const a = acc[market];
    a.code.push(String(it.srtnCd ?? "").trim());
    a.name.push(String(it.itmsNm ?? ""));
    a.close.push(close > 0 ? close : NaN);
    a.base.push(close > 0 && Number.isFinite(vs) && close - vs > 0 ? close - vs : NaN);
    a.cap.push(Number(it.mrktTotAmt));
    const o = Number(it.mkp);
    a.open.push(o > 0 ? o : NaN);
  }
  const snap = (a: (typeof acc)["KOSPI"]): DaySnap => ({
    code: a.code,
    name: a.name,
    close: Float64Array.from(a.close),
    base: Float64Array.from(a.base),
    cap: Float64Array.from(a.cap),
    open: Float64Array.from(a.open),
  });
  return { KOSPI: snap(acc.KOSPI), KOSDAQ: snap(acc.KOSDAQ) };
}

// 공공데이터포털 also limits requests per second: start at most one request every FSC_GAP_MS.
const FSC_GAP_MS = 110;
let nextSlot = 0;
async function pace() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + FSC_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

const inflight = new Map<string, Promise<{ KOSPI: DaySnap; KOSDAQ: DaySnap } | "empty">>();

// Compact form for the persistent store (NaN -> null).
export type Packed = { c: string[]; n: string[]; cl: (number | null)[]; b: (number | null)[]; cp: (number | null)[]; o?: (number | null)[] };
export const pack = (d: DaySnap): Packed => {
  const a = (x: Float64Array) => Array.from(x, (v) => (Number.isFinite(v) ? v : null));
  return { c: d.code, n: d.name, cl: a(d.close), b: a(d.base), cp: a(d.cap), ...(d.open ? { o: a(d.open) } : {}) };
};
export const unpack = (p: Packed): DaySnap => {
  const a = (x: (number | null)[]) => Float64Array.from(x, (v) => (v === null ? NaN : v));
  return { code: p.c, name: p.n, close: a(p.cl), base: a(p.b), cap: a(p.cp), ...(p.o ? { open: a(p.o) } : {}) };
};

// Both markets of one day in one call. "empty" = no rows that day (holiday, or not yet published).
export function fscDay(key: string, date: string): Promise<{ KOSPI: DaySnap; KOSDAQ: DaySnap } | "empty"> {
  const hit = cache.get(date);
  if (hit) return Promise.resolve(hit);
  let p = inflight.get(date);
  if (p) return p;
  p = (async () => {
    const bucketName = `fsc2/${date.slice(0, 6)}`; // fsc2: with opening prices
    const stored = await storeGet<{ K: Packed; Q: Packed } | "empty">(bucketName, date);
    if (stored) {
      const v = stored === "empty" ? ("empty" as const) : { KOSPI: unpack(stored.K), KOSDAQ: unpack(stored.Q) };
      cache.set(date, v);
      return v;
    }
    const u = new URL(URL_BASE);
    u.searchParams.set("serviceKey", key);
    u.searchParams.set("resultType", "json");
    u.searchParams.set("numOfRows", "5000");
    u.searchParams.set("pageNo", "1");
    u.searchParams.set("basDt", date);
    let last = "";
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await pace();
        const res = await fetch(u.toString(), { signal: AbortSignal.timeout(30000) });
        const text = await res.text();
        // Too many requests in a second: wait and try again.
        if (text.includes("PER_SECOND") || res.status === 429) {
          last = `공공데이터포털 초당 호출 제한 (${date})`;
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        if (text.includes("SERVICE_KEY_IS_NOT_REGISTERED") || text.includes("SERVICE_ACCESS_DENIED"))
          throw new Error("공공데이터포털 인증 실패: fsc_key(Encoding 키)와 '금융위원회_주식시세정보' 활용신청을 확인하세요.");
        if (text.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS"))
          throw new Error(`공공데이터포털 호출 한도 초과 응답: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
        const j = JSON.parse(text) as { response?: { header?: { resultCode?: string; resultMsg?: string }; body?: { items?: { item?: Item[] | Item } | "" } } };
        const code = j.response?.header?.resultCode;
        if (code !== "00") {
          last = `공공데이터포털 오류 ${code ?? "?"} ${j.response?.header?.resultMsg ?? ""}`;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        const raw = typeof j.response?.body?.items === "object" ? j.response.body.items.item : undefined;
        const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const out = items.length ? build(items) : ("empty" as const);
        // A recent empty day may only be unpublished yet: do not remember it.
        const age = (Date.now() - Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8))) / 86400000;
        if (out !== "empty" || age > 6) {
          cache.set(date, out);
          void storeSet(bucketName, date, out === "empty" ? "empty" : { K: pack(out.KOSPI), Q: pack(out.KOSDAQ) });
        }
        if (cache.size > 800) cache.delete(cache.keys().next().value as string);
        return out;
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("공공데이터포털")) throw e;
        last = `공공데이터포털 네트워크 오류 또는 시간 초과 (${date})`;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw new Error(last);
  })().finally(() => inflight.delete(date));
  inflight.set(date, p);
  return p;
}
