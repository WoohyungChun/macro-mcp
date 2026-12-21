// KRX 증시전용 산업분류 (KRICS): the exchange's own 4-level classification (9 sectors, 24 industry groups),
// published on the KRX index site from 2026-09 with daily membership back to 2025-01-02.
//
// Source: index.krx.co.kr, KRICS 산업분류 > 산업별 종목현황 (MKD03030304). The page asks for a one-time code
// (GenerateOTP.jspx) and then posts it with the group code and date to IDX99000001.jspx, which answers
// {"block1":[{isu_cd, isu_abbr, list_mktcap, ...}]} — every listed stock (KOSPI and KOSDAQ) of that group on that day.
// No login or API key is needed. One date costs 24 OTP + 24 data requests, so results are kept per instance and
// in the Blob store (past dates do not change).
//
// Sector keys used by the engine are "K:<group code>", e.g. "K:8020" = 헬스케어 › 제약 및 바이오.
import { mapLimit } from "@/lib/krx";
import { storeGet, storeSet } from "./store";

export const KRICS_START = "20250102"; // first day the KRX site answers with members

// group code -> [sector, industry group]
export const KRICS_GROUPS: Record<string, [string, string]> = {
  "1010": ["에너지화학", "에너지"],
  "1020": ["에너지화학", "기초 화학"],
  "1030": ["에너지화학", "유틸리티"],
  "2010": ["소재", "소재"],
  "3010": ["산업재", "자본재"],
  "3020": ["산업재", "배터리 및 전기 장비"],
  "3030": ["산업재", "기업 서비스"],
  "3040": ["산업재", "무역 및 물류 서비스"],
  "3050": ["산업재", "복합 기업"],
  "4010": ["모빌리티", "자동차 및 부품"],
  "4020": ["모빌리티", "모빌리티 서비스"],
  "5010": ["정보기술", "IT 소프트웨어"],
  "5020": ["정보기술", "IT 하드웨어"],
  "5030": ["정보기술", "반도체 및 디스플레이"],
  "5040": ["정보기술", "IT 서비스"],
  "6010": ["금융 및 부동산", "금융"],
  "6020": ["금융 및 부동산", "부동산"],
  "7010": ["소비재", "필수소비재"],
  "7020": ["소비재", "자유소비재"],
  "8010": ["헬스케어", "헬스케어 제품 및 서비스"],
  "8020": ["헬스케어", "제약 및 바이오"],
  "9010": ["미디어·콘텐츠", "통신 서비스"],
  "9020": ["미디어·콘텐츠", "미디어"],
  "9030": ["미디어·콘텐츠", "콘텐츠"],
};
const GROUP_CODES = Object.keys(KRICS_GROUPS);

export const isKrics = (sec: string) => sec.startsWith("K:");
export const kricsKey = (grp: string) => `K:${grp}`;
// "제약 및 바이오" for K:8020; "소재" groups keep their sector name only once
export function kricsLabel(sec: string, withSector = false): string {
  const g = KRICS_GROUPS[sec.replace(/^K:/, "")];
  if (!g) return sec;
  return withSector && g[0] !== g[1] ? `${g[0]} › ${g[1]}` : g[1];
}

export interface KricsSnap {
  date: string; // the trading day the membership is for
  of: Record<string, string>; // stock code -> group code ("8020")
  names: Record<string, string>; // stock code -> short name
  caps: Record<string, number>; // stock code -> listed market cap (won)
}

const BASE = "https://index.krx.co.kr";
const PAGE = "/contents/MKD/03/0303/03030304/MKD03030304.jsp";
const OTP_BLD = "/IDX/03/0303/03030304/mkd03030304_03";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; macro-mcp)",
  Referer: `${BASE}${PAGE}`,
  "X-Requested-With": "XMLHttpRequest",
};

async function groupMembers(grp: string, date: string): Promise<{ isu_cd: string; isu_abbr: string; list_mktcap?: string }[]> {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const otpRes = await fetch(`${BASE}/contents/COM/GenerateOTP.jspx?bld=${encodeURIComponent(OTP_BLD)}&name=form&_=${Date.now()}`, {
        headers: HEADERS,
        signal: AbortSignal.timeout(15000),
      });
      const otp = (await otpRes.text()).trim();
      if (!otpRes.ok || !otp || otp.length > 1000 || otp.startsWith("<")) throw new Error(`OTP HTTP ${otpRes.status}`);
      const body = new URLSearchParams({ code: otp, mkt_tp_cd: "ALL", krics_grp_cd: grp, date, lang: "ko", pagePath: PAGE });
      const res = await fetch(`${BASE}/contents/IDX/99/IDX99000001.jspx`, {
        method: "POST",
        headers: { ...HEADERS, "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body,
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = JSON.parse(text) as { block1?: { isu_cd: string; isu_abbr: string; list_mktcap?: string }[] };
      return Array.isArray(json.block1) ? json.block1 : [];
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error(`KRX 인덱스 사이트에서 KRICS ${grp} 그룹(${date})을 받지 못했습니다: ${last}`);
}

const mem = new Map<string, Promise<KricsSnap | null>>();

// Membership of every KRICS industry group on `date` (null when the site has no members for that day:
// a holiday, a weekend, or a date before KRICS_START).
export function kricsOn(date: string): Promise<KricsSnap | null> {
  let p = mem.get(date);
  if (p) return p;
  p = (async () => {
    const stored = await storeGet<KricsSnap | { empty: true }>("krics", date);
    if (stored) return "empty" in stored ? null : stored;
    // a cheap probe first, so a holiday costs one group instead of 24
    const probe = await groupMembers("8020", date);
    if (!probe.length) {
      if (date < todayKst()) await storeSet("krics", date, { empty: true });
      return null;
    }
    const rows = await mapLimit(GROUP_CODES, 6, async (g) => [g, g === "8020" ? probe : await groupMembers(g, date)] as const);
    const snap: KricsSnap = { date, of: {}, names: {}, caps: {} };
    for (const [g, rs] of rows)
      for (const r of rs) {
        snap.of[r.isu_cd] = g;
        snap.names[r.isu_cd] = r.isu_abbr;
        const cap = Number(String(r.list_mktcap ?? "").replace(/,/g, ""));
        if (Number.isFinite(cap) && cap > 0) snap.caps[r.isu_cd] = cap;
      }
    if (date < todayKst()) await storeSet("krics", date, snap);
    return snap;
  })().catch((e) => {
    mem.delete(date);
    throw e;
  });
  mem.set(date, p);
  return p;
}

// Latest membership on or before `date` (walks back over weekends and holidays, at most `maxBack` days).
export async function kricsAsOf(date: string, maxBack = 10): Promise<KricsSnap> {
  if (date < KRICS_START) throw new Error(`KRICS 분류는 ${KRICS_START}부터 있습니다 (${date} 요청).`);
  let d = date;
  for (let k = 0; k <= maxBack; k++) {
    const wd = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const s = await kricsOn(d);
      if (s) return s;
    }
    d = shift(d, -1);
    if (d < KRICS_START) break;
  }
  throw new Error(`${date} 이전 ${maxBack}일 안에 KRICS 분류가 있는 날을 찾지 못했습니다.`);
}

export interface KricsAssignReport {
  asOf: string[]; // snapshot dates used
  direct: number; // stocks found in a snapshot
  mapped: { name: string; ksic: string; group: string; share: number }[]; // assigned through the KSIC concordance
  unknown: string[]; // names left without a KRICS group
  concordance: { ksic: string; group: string; share: number; n: number }[]; // KSIC 3-digit -> most common KRICS group
}

// Gives every stock a KRICS group: from the newest snapshot that lists it, otherwise through the KSIC concordance
// (the KRICS group most stocks of the same KSIC code belong to, when at least half of them agree).
// `stocks` must already carry their KSIC code in `sector`.
export function assignKrics(
  stocks: Record<string, { name: string; sector: string; krics?: string }>,
  snaps: KricsSnap[]
): KricsAssignReport {
  const ordered = [...snaps].sort((a, b) => (a.date < b.date ? 1 : -1)); // newest first
  let direct = 0;
  for (const [c, s] of Object.entries(stocks)) {
    const hit = ordered.find((x) => x.of[c]);
    if (hit) {
      s.krics = kricsKey(hit.of[c]);
      direct++;
    } else delete s.krics;
  }
  // concordance from the stocks that have both codes
  const tally: Record<string, Record<string, number>> = {};
  for (const s of Object.values(stocks)) {
    if (!s.krics || !s.sector || s.sector === "?") continue;
    (tally[s.sector] ??= {})[s.krics] = (tally[s.sector][s.krics] ?? 0) + 1;
  }
  const concordance: KricsAssignReport["concordance"] = [];
  const best: Record<string, { group: string; share: number }> = {};
  for (const [ksic, t] of Object.entries(tally)) {
    const n = Object.values(t).reduce((a, b) => a + b, 0);
    const [group, k] = Object.entries(t).sort((a, b) => b[1] - a[1])[0];
    const share = Math.round((k / n) * 100) / 100;
    concordance.push({ ksic, group, share, n });
    if (share >= 0.5) best[ksic] = { group, share };
  }
  concordance.sort((a, b) => a.share - b.share || b.n - a.n);
  const mapped: KricsAssignReport["mapped"] = [];
  const unknown: string[] = [];
  for (const s of Object.values(stocks)) {
    if (s.krics) continue;
    const b = best[s.sector];
    if (b) {
      s.krics = b.group;
      mapped.push({ name: s.name, ksic: s.sector, group: b.group, share: b.share });
    } else unknown.push(s.name);
  }
  return { asOf: ordered.map((x) => x.date), direct, mapped, unknown, concordance };
}

function todayKst(): string {
  return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
}
function shift(d: string, n: number): string {
  const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + n * 86400e3);
  return t.toISOString().slice(0, 10).replace(/-/g, "");
}
