// DART helpers shared by the backtest and the disclosure-event tool.
import { strFromU8, unzipSync } from "fflate";
import { daysAgo, storeGet, storeSet } from "./store";

export const DART = "https://opendart.fss.or.kr/api";

// OpenDART blocks a server that sends requests too fast, so every request goes through one pacer:
// at most one request start per DART_GAP_MS (about 12 a second, 720 a minute) per server instance.
const DART_GAP_MS = 85;
let nextSlot = 0;
export let dartCalls = 0;
export async function dartPace(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + DART_GAP_MS;
  dartCalls++;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
export function resetDartCalls() {
  dartCalls = 0;
}

// Hard stop for one tool run: past it, DART requests fail at once instead of waiting on slow answers, so the run
// can store what it has and return before the server's time limit. Infinity = no limit.
let stopAt = Infinity;
export function setDartStop(t: number) {
  stopAt = t;
}
export const dartStopAt = () => stopAt;
export const DART_STOPPED = "DART 시간 제한(이번 실행)";

// Answers that no longer change are kept in the persistent store: filing lists whose window ended before yesterday
// (filings keep their filing date, so a past day's list does not change; a day is final from 21:00 KST the next day),
// company profiles, and filed financial statements (only when DART returned data).
function storeSlot(path: string, params: Record<string, string>): { bucket: string; key: string; keepEmpty: boolean } | null {
  const key = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  if (path === "list.json" && params.end_de && daysAgo(params.end_de) > 1.5) return { bucket: `dart/list/${params.bgn_de ?? ""}_${params.end_de}`, key, keepEmpty: true };
  if (path === "company.json") return { bucket: "dart/company", key, keepEmpty: false };
  if (path === "fnlttMultiAcnt.json") return { bucket: `dart/fin/${params.bsns_year}_${params.reprt_code}`, key, keepEmpty: false };
  return null;
}

// fresh: neither read from nor written to the store (an answer that can change although its dates are past).
export async function dartJson(path: string, params: Record<string, string>, key: string, fresh = false): Promise<Record<string, unknown>> {
  const slot = fresh ? null : storeSlot(path, params);
  if (slot) {
    const hit = await storeGet<Record<string, unknown>>(slot.bucket, slot.key);
    if (hit) return hit;
  }
  const obj = await dartFetch(path, params, key);
  const st = String(obj.status ?? "");
  if (slot && (st === "000" || (st === "013" && slot.keepEmpty))) void storeSet(slot.bucket, slot.key, obj);
  return obj;
}

async function dartFetch(path: string, params: Record<string, string>, key: string): Promise<Record<string, unknown>> {
  const u = new URL(`${DART}/${path}`);
  u.searchParams.set("crtfc_key", key);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (Date.now() > stopAt) throw new Error(DART_STOPPED);
    try {
      await dartPace();
      const res = await fetch(u.toString(), { signal: AbortSignal.timeout(Math.max(2000, Math.min(25000, stopAt - Date.now()))) });
      const obj = JSON.parse(await res.text()) as Record<string, unknown>;
      const st = String(obj.status ?? "");
      if (st === "000" || st === "013") return obj; // 013 = no data
      if (st === "010" || st === "011" || st === "012" || st === "901") throw new Error(`DART 인증 오류(${st}): dart_key를 확인하세요.`);
      if (st === "020") {
        lastErr = "DART 요청 한도 초과(020)";
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      return obj;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("DART")) throw e;
      lastErr = "DART 네트워크 오류 또는 시간 초과";
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error(lastErr);
}

let corpCache: { at: number; map: Map<string, string> } | null = null;
export async function corpCodes(key: string): Promise<Map<string, string>> {
  if (corpCache && Date.now() - corpCache.at < 24 * 3600e3) return corpCache.map;
  await dartPace();
  const res = await fetch(`${DART}/corpCode.xml?crtfc_key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(40000) });
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error("DART 고유번호 파일을 받지 못했습니다. dart_key를 확인하세요.");
  const files = unzipSync(buf);
  const xml = strFromU8(Object.values(files)[0]);
  const map = new Map<string, string>();
  const re = /<list>([\s\S]*?)<\/list>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const body = m[1];
    const cc = /<corp_code>\s*([^<\s]+)\s*<\/corp_code>/.exec(body)?.[1];
    const sc = /<stock_code>\s*([^<\s]*)\s*<\/stock_code>/.exec(body)?.[1];
    if (cc && sc) map.set(sc, cc);
  }
  corpCache = { at: Date.now(), map };
  return map;
}

