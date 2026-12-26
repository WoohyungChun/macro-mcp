// Disclosure events: one classifier shared by the backtest and the live dart_events tool.
//   block   – the stock is left out (and a holding is sold) while the event is active
//   release – ends an active block with the same key (trading halt lifted, etc.)
//   score   – adds or subtracts points for 90 days
//   ref     – recorded for reference only
import { strFromU8, unzipSync } from "fflate";
import { mapLimit } from "@/lib/krx";
import { corpCodes, DART, dartJson, dartPace, dartStopAt } from "./dart";
import { storeGet, storeSet, storeSetMerged } from "./store";
import type { FilingEvent } from "./engine";

export interface Rule {
  kind: "block" | "release" | "score" | "ref";
  key: string;
  label: string;
  pts?: number;
  days?: number;
  extra?: boolean; // 5% holdings and supply contracts: can be switched off in a backtest variant
  detail?: "holder" | "contract" | "delist" | "notice"; // the title is not enough: the filing itself is read
}

const PREFIX = /^\[[^\]]*\]/;

export function classify(rawTitle: string, filer?: string, corp?: string): Rule {
  const full = rawTitle.replace(/\s+/g, "");
  const prefix = PREFIX.exec(full)?.[0] ?? "";
  const corr = /정정|첨부추가/.test(prefix);
  const t = full.replace(PREFIX, "");
  const ref = (key: string, label: string): Rule => ({ kind: "ref", key, label });

  if (/종속회사의주요경영사항|자회사의주요경영사항/.test(t)) return ref("subsidiary", "자회사 공시");
  // About someone else (a customer, subsidiary, affiliate) or about an overseas listing / a move between markets.
  if (/거래처|매출처|채무자|종속회사|자회사|관계회사|계열회사|출자법인/.test(t)) return ref("other_party", "거래처·계열사 관련");
  if (/피보증|보증법인|담보법인/.test(t)) return ref("other_party", "거래처·계열사 관련");
  if (/해외증권시장|해외상장|이전상장|상장폐지승인을위한/.test(t)) return ref("listing_move", "해외상장·이전상장·자진상폐 안건");

  // releases
  if (/매매거래정지해제/.test(t)) return { kind: "release", key: "halt", label: "거래정지 해제" };
  if (/관리종목(지정)?해제/.test(t)) return { kind: "release", key: "admin", label: "관리종목 해제" };
  if (/상장적격성|실질심사|상장폐지/.test(t) && /대상제외|제외결정|미해당|해당되지|해당없음|비해당|상장유지|사유해소/.test(t))
    return { kind: "release", key: "delist", label: "실질심사 해당 없음·상장유지" };
  // "기타시장안내(기업심사위원회 심의결과 및 상장유지 결정 안내)": the review ended and the listing stays.
  if (/기업심사위원회|시장위원회/.test(t) && /상장유지결정/.test(t)) return { kind: "release", key: "delist", label: "실질심사 해당 없음·상장유지" };
  // A notice with no subject in its title: the subject is inside the filing (see noticeRelease).
  if (t === "기타시장안내") return { ...ref("notice", "기타"), detail: "notice" };

  // blocks
  // Share exchange: the filing cannot tell the parent from the company being absorbed, so it is reference only;
  // a pinned price (volatility filter) and the delisting rule cover the absorbed side.
  if (/주식교환|주식이전|포괄적교환/.test(t)) return ref("exchange", "주식교환·이전(참고)");
  if (/공개매수신고서/.test(t) && !corr) {
    const self = !!filer && !!corp && filer.replace(/\s|\(주\)|주식회사/g, "") === corp.replace(/\s|\(주\)|주식회사/g, "");
    return self ? { kind: "score", key: "buyback", label: "자기주식 공개매수", pts: 5 } : { kind: "block", key: "deal", label: "공개매수", days: 180 };
  }
  if (/상장폐지|상장적격성|실질심사|개선기간/.test(t) && /우려/.test(t)) return ref("delist_warn", "상장폐지 우려 안내");
  // Expiry of a warrant (e.g. "두산중공업 2WR의 신주인수권 행사기간 만료 및 상장폐지 예고"): the shares stay listed.
  if (/상장폐지/.test(t) && /신주인수권|[0-9]WR/.test(t) && !/상장적격성|실질심사|개선기간|형식적/.test(t)) return ref("warrant_expiry", "신주인수권 상장폐지");
  // The company's own decision to delist: also filed when it only moves from KOSDAQ to KOSPI (see isMarketMove).
  if (t === "상장폐지결정") return { kind: "block", key: "delist", label: "상장폐지·실질심사", days: 365, detail: "delist" };
  if (/상장폐지|상장적격성|실질심사|개선기간/.test(t) && !/취소|사유해소|미해당|해당되지|해당없음|비해당|대상제외|제외결정/.test(t))
    return { kind: "block", key: "delist", label: "상장폐지·실질심사", days: 365 };
  if (/관리종목지정/.test(t) && !/우려|해제/.test(t)) return { kind: "block", key: "admin", label: "관리종목 지정", days: 365 };
  if (/감사의견(거절|부적정|한정)|의견거절|부적정의견|한정의견|감사범위제한/.test(t))
    return { kind: "block", key: "audit", label: "감사의견 비적정", days: 365 };
  if (/부도발생|회생절차|파산신청|해산사유|관리절차개시/.test(t))
    return { kind: "block", key: "insolvency", label: "부도·회생·파산", days: 365 };
  // Short halts (overheating, pending disclosure) end without a "lifted" filing, so a halt blocks only briefly;
  // long halts come with a delisting-review filing, which blocks on its own.
  if (/매매거래정지/.test(t) && !/해제/.test(t)) return { kind: "block", key: "halt", label: "매매거래정지", days: 5 };
  if (/횡령|배임/.test(t) && !/해소|종결|무혐의/.test(t)) return { kind: "score", key: "fraud", label: "횡령·배임", pts: -15 };
  if (/영업정지/.test(t)) return { kind: "score", key: "suspension", label: "영업정지", pts: -10 };

  // scores
  if (/불성실공시법인지정/.test(t) && !/예고|취소/.test(t)) return { kind: "score", key: "unfaithful", label: "불성실공시법인", pts: -10 };
  if (/유상증자결정|전환사채권발행결정|신주인수권부사채권발행결정|교환사채권발행결정|감자결정/.test(t))
    return { kind: "score", key: "capital", label: "증자·사채·감자", pts: -15 };
  if (/최대주주변경/.test(t) && /담보/.test(t)) return ref("pledge", "최대주주 주식담보 계약");
  if (/최대주주변경/.test(t)) return { kind: "score", key: "control", label: "최대주주 변경", pts: -10 };
  if (/소송등의제기/.test(t)) return { kind: "score", key: "lawsuit", label: "소송 제기", pts: -5 };
  if (/자기주식취득결정|주식소각결정/.test(t) && !/신탁|처분/.test(t))
    return corr ? ref("buyback_corr", "자사주 정정") : { kind: "score", key: "buyback", label: "자사주 취득·소각", pts: 5 };
  if (/자기주식처분결정/.test(t)) return corr ? ref("dispose_corr", "자사주 처분 정정") : { kind: "score", key: "dispose", label: "자사주 처분", pts: -5 };
  if (/회사분할결정|회사분할합병결정|회사합병결정/.test(t)) return { kind: "score", key: "restructure", label: "합병·분할", pts: -5 };
  if (/공급계약해지/.test(t)) return { kind: "score", key: "cancel", label: "공급계약 해지", pts: -10, extra: true };
  if (/공급계약체결/.test(t))
    return corr ? ref("contract_corr", "공급계약 정정") : { kind: "score", key: "contract", label: "공급계약", extra: true, detail: "contract" };
  if (/주식등의대량보유상황보고서/.test(t))
    return /약식/.test(t) ? ref("holder_passive", "5% 보유(약식)") : { kind: "score", key: "holder", label: "5% 대량보유(일반)", extra: true, detail: "holder" };

  // reference
  if (/잠정\)?실적/.test(t)) return ref("prelim", "잠정실적");
  if (/임원ㆍ주요주주|임원·주요주주/.test(t)) return ref("insider", "임원·주요주주 매매");
  if (/투자주의|투자경고|투자위험/.test(t)) return ref("caution", "투자주의·경고");
  return ref("other", "기타");
}

// ---------- details
const holderCache = new Map<string, Map<string, { tp: string; who: string; irds: number; rate: number }>>();
async function holderRows(key: string, corp: string) {
  const hit = holderCache.get(corp);
  if (hit) return hit;
  const o = await dartJson("majorstock.json", { corp_code: corp }, key);
  const m = new Map<string, { tp: string; who: string; irds: number; rate: number }>();
  for (const r of (o.list ?? []) as Record<string, string>[]) {
    m.set(String(r.rcept_no), {
      tp: String(r.report_tp ?? ""),
      who: String(r.repror ?? ""),
      irds: Number(String(r.stkrt_irds ?? "").replace(/,/g, "")),
      rate: Number(String(r.stkrt ?? "").replace(/,/g, "")),
    });
  }
  holderCache.set(corp, m);
  return m;
}

// Older filings are EUC-KR: read the XML declaration, and fall back to EUC-KR when the bytes are not valid UTF-8.
export function decodeXml(b: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(b.subarray(0, 200));
  const enc = /encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1]?.toLowerCase();
  if (enc && enc !== "utf-8" && enc !== "utf8") {
    try {
      return new TextDecoder(enc === "ks_c_5601-1987" ? "euc-kr" : enc).decode(b);
    } catch {
      /* unknown label: try below */
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    try {
      return new TextDecoder("euc-kr").decode(b);
    } catch {
      return strFromU8(b);
    }
  }
}

// null = not fetched. onMissing is called when DART itself says the filing has no file (status 014), which is final.
async function fetchDocText(key: string, rcept: string, onMissing?: () => void): Promise<string | null> {
  try {
    await dartPace();
    const res = await fetch(`${DART}/document.xml?crtfc_key=${encodeURIComponent(key)}&rcept_no=${rcept}`, { signal: AbortSignal.timeout(Math.max(2000, Math.min(20000, dartStopAt() - Date.now()))) });
    const buf = new Uint8Array(await res.arrayBuffer());
    if (!(buf[0] === 0x50 && buf[1] === 0x4b)) {
      if (/<status>\s*014\s*<\/status>/.test(new TextDecoder().decode(buf.subarray(0, 2000)))) onMissing?.();
      return null;
    }
    return Object.values(unzipSync(buf))
      .map(decodeXml)
      .join(" ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
  } catch {
    return null;
  }
}

// Plain text of a filing (document.xml is a zip of the filing's XML parts).
const textCache = new Map<string, string | null>();
export async function docText(key: string, rcept: string): Promise<string | null> {
  if (textCache.has(rcept)) return textCache.get(rcept)!;
  const bucketName = `dart/doc/${rcept.slice(0, 6)}`;
  const stored = await storeGet<string>(bucketName, rcept);
  if (stored !== undefined) {
    textCache.set(rcept, stored);
    return stored;
  }
  let t = await fetchDocText(key, rcept);
  if (t !== null) {
    t = t.slice(0, 60000);
    void storeSet(bucketName, rcept, t);
  }
  textCache.set(rcept, t);
  if (textCache.size > 4000) textCache.delete(textCache.keys().next().value as string);
  return t;
}

const docCache = new Map<string, number | null>();
// Share of revenue (%) in a single sales / supply contract filing, read from the filing itself.
export async function contractRatio(key: string, rcept: string): Promise<number | null> {
  if (docCache.has(rcept)) return docCache.get(rcept)!;
  let v: number | null = null;
  const text = await docText(key, rcept);
  if (text) {
    const m = /매출액\s*대비\s*\(?\s*%\s*\)?\s*([0-9][0-9.,]*)/.exec(text);
    if (m) {
      const n = Number(m[1].replace(/,/g, ""));
      if (Number.isFinite(n)) v = n;
    }
  }
  docCache.set(rcept, v);
  return v;
}

// ---------- delisting filings whose title is not enough
// "상장폐지결정": 2. 상장폐지신청 사유 "한국거래소 유가증권시장 이전상장에 따른 코스닥시장 상장폐지" is a move between markets.
// null = the reason was not found (the block stays).
export function isMarketMove(text: string): boolean | null {
  const why = /상장폐지\s*신청\s*사유\s*(.{1,300}?)\s*3\.\s*투자자/.exec(text)?.[1];
  return why ? /이전\s*상장/.test(why) : null;
}
// "기타시장안내" with no subject in the title: only its subject line is read ("제목 ... 안내"), because the body also says
// what would happen "if" the review does not apply. True when the subject says the review ended with the listing kept.
export function noticeRelease(text: string): boolean {
  const subject = /제목\s*:?\s*(.{1,150}?안내)/.exec(text)?.[1];
  if (!subject) return false;
  const r = classify(`기타시장안내(${subject})`);
  return r.kind === "release" && r.key === "delist";
}

// ---------- 5% holding reports read from the filing itself
// DART's majorstock API only goes back about two years (and misses a few recent filings), so older reports are read from
// the summary at the top of the filing: "보유주식등의 수 및 보유비율 ... 직전 보고서 <shares> <ratio> 이번 보고서 <shares> <ratio>".
// A new report has "-" for the previous one, which the API counts as a change from 0.
export function parseHolderChange(text: string): { prev: number; cur: number } | null {
  const V = "([0-9][0-9,]*(?:\\.[0-9]+)?|\\.[0-9]+|-)\\s*%?";
  const m = new RegExp(`보유주식등의\\s*수\\s*및\\s*보유비율\\s+보유주식등의\\s*수\\s+보유비율\\s+직전\\s*보고서\\s+${V}\\s+${V}\\s+이번\\s*보고서\\s+${V}\\s+${V}(?=\\s)`).exec(text.replace(/&cr;/g, " "));
  if (!m) return null;
  const [prevN, prevR, curN, curR] = m.slice(1, 5).map((x) => (x === "-" ? null : Number(x.replace(/,/g, ""))));
  if (curN === null || curR === null) return null; // the reported holding itself is missing
  if ((prevN === null) !== (prevR === null)) return null;
  const prev = prevR ?? 0;
  if (!Number.isFinite(prev) || !Number.isFinite(curR) || prev > 100 || curR > 100) return null;
  return { prev, cur: curR };
}

// Only the two ratios are stored (one small object per year of filings), not the text.
type HolderChange = { prev: number; cur: number };
async function holderChange(key: string, rcept: string): Promise<HolderChange | "unreadable" | null> {
  const bucketName = `dart/holder/${rcept.slice(0, 4)}`;
  const hit = await storeGet<[number, number] | "x">(bucketName, rcept);
  if (hit !== undefined) return hit === "x" ? "unreadable" : { prev: hit[0], cur: hit[1] };
  let missing = false;
  const text = await fetchDocText(key, rcept, () => (missing = true));
  if (text === null && !missing) return null; // not fetched: try again in another run
  const v = text === null ? null : parseHolderChange(text);
  await storeSetMerged(bucketName, rcept, v ? [v.prev, v.cur] : "x", (_remote, local) => local);
  return v ?? "unreadable";
}

// ---------- preliminary earnings (영업(잠정)실적(공정공시))
export interface PrelimLine {
  cur: number; // this quarter, won
  yoy: number | null; // same quarter last year, won
  yoyPct: number | null;
}
export interface Prelim {
  code: string;
  date: string; // filing date
  quarter: number; // year*4 + q-1 of the reported quarter
  unit: string;
  rev?: PrelimLine;
  op?: PrelimLine;
  ni?: PrelimLine;
  title: string;
}
const UNIT: Record<string, number> = { 조원: 1e12, 십억원: 1e9, 억원: 1e8, 백만원: 1e6, 천원: 1e3, 원: 1 };
const TOK = "(△?-?[0-9][0-9,]*(?:\\.[0-9]+)?|-(?![0-9]))";
const tokNum = (t: string): number | null => {
  if (t === "-" || t === "") return null;
  const neg = t.startsWith("△") || t.startsWith("-");
  const n = Number(t.replace(/[△,-]/g, ""));
  return Number.isFinite(n) ? (neg ? -n : n) : null;
};
// Reads the "당해실적" row of 매출액 / 영업이익 / 당기순이익: this quarter, previous quarter, change %, same quarter last year, change %.
export function parsePrelim(text: string): { unit: string; rev?: PrelimLine; op?: PrelimLine; ni?: PrelimLine } | null {
  const um = /단위\s*[:：]?\s*(조원|십억원|억원|백만원|천원|원)/.exec(text);
  if (!um) return null;
  const mult = UNIT[um[1]];
  const row = (label: string): PrelimLine | undefined => {
    const re = new RegExp(`${label}\\s*(?:\\([^)]*\\)\\s*)?당해실적\\s*${TOK}\\s+${TOK}\\s+${TOK}\\s+${TOK}\\s+${TOK}`);
    const m = re.exec(text.slice(um.index));
    if (!m) return undefined;
    const cur = tokNum(m[1]);
    if (cur === null) return undefined;
    const yoy = tokNum(m[4]);
    return { cur: cur * mult, yoy: yoy === null ? null : yoy * mult, yoyPct: tokNum(m[5]) };
  };
  const out = { unit: um[1], rev: row("매출액"), op: row("영업이익"), ni: row("당기순이익") };
  return out.rev || out.op || out.ni ? out : null;
}
const quarterOfFiling = (d: string) => {
  const y = +d.slice(0, 4);
  const m = +d.slice(4, 6);
  return m <= 3 ? (y - 1) * 4 + 3 : y * 4 + Math.floor((m - 4) / 3);
};

export interface RawFiling {
  rcept_no: string;
  rcept_dt: string;
  corp_code: string;
  corp_name: string;
  stock_code: string;
  report_nm: string;
  flr_nm?: string;
}
export interface Classified extends RawFiling {
  rule: Rule;
  pts?: number;
  note?: string;
}

export interface EventStats {
  listed: number;
  kept: number;
  holderChecked: number;
  contractChecked: number;
  contractUnknown: number;
  contractSkipped: number;
  byKey: Record<string, number>;
  prelimRead?: number;
  prelimParsed?: number;
  prelimSkipped?: number;
  listJobs?: number; // company-year filing searches asked for
  listSkipped?: number; // of those, not fetched (time limit or DART error): the run is incomplete
  holderSkipped?: number; // companies whose 5% holding reports could not be read
  holderDocs?: number; // 5% reports the API did not have, read from the filing itself
  holderDocUnread?: number; // of those looked at, the summary could not be read (no score)
  holderDocSkipped?: number; // not read before the time limit or a DART error: the run is incomplete
  delisted?: number; // filings of companies listed on the filing day and delisted since (marketEvents)
  delistedUnchecked?: number; // of the "E" filings, those whose day had no prices to check the listing with (left out)
  delistRead?: number; // 상장폐지결정 / untitled market notices read from the filing
  delistMoves?: number; // of those, moves between markets (no block)
  delistUnread?: number; // the reason could not be read: a 상장폐지결정 stays a block
  delistSkipped?: number; // not read before the time limit: the run is incomplete
}

// Fills pts for holder / contract filings. Contracts stop being read after the deadline.
async function resolveDetails(key: string, rows: Classified[], deadline: number, st: EventStats) {
  // A few filings per run, read first: they decide whether a company is left out for a year.
  await mapLimit(rows.filter((r) => r.rule.detail === "delist" || r.rule.detail === "notice"), 8, async (r) => {
    const late = () => Date.now() > dartStopAt() - 5000;
    const text = late() ? null : await docText(key, r.rcept_no);
    if (text === null) {
      if (late()) {
        textCache.delete(r.rcept_no);
        st.delistSkipped = (st.delistSkipped ?? 0) + 1;
      } else st.delistUnread = (st.delistUnread ?? 0) + 1;
      r.note = "원문 미확인";
      return;
    }
    st.delistRead = (st.delistRead ?? 0) + 1;
    if (r.rule.detail === "notice") {
      if (noticeRelease(text)) {
        r.rule = { kind: "release", key: "delist", label: "실질심사 해당 없음·상장유지" };
        r.note = "원문 제목에서 확인";
      }
      return;
    }
    const move = isMarketMove(text);
    if (move === null) {
      st.delistUnread = (st.delistUnread ?? 0) + 1;
      r.note = "사유 미확인";
    } else if (move) {
      st.delistMoves = (st.delistMoves ?? 0) + 1;
      r.rule = { kind: "ref", key: "listing_move", label: "해외상장·이전상장·자진상폐 안건" };
      r.note = "이전상장(원문)";
    }
  });
  const holders = rows.filter((r) => r.rule.detail === "holder");
  const corps = [...new Set(holders.map((r) => r.corp_code))];
  const loaded = new Set<string>();
  await mapLimit(corps, 8, async (corp) => {
    try {
      await holderRows(key, corp);
      loaded.add(corp);
    } catch {
      st.holderSkipped = (st.holderSkipped ?? 0) + 1; // left unresolved
    }
  });
  const fromDoc: Classified[] = [];
  for (const r of holders) {
    const h = holderCache.get(r.corp_code)?.get(r.rcept_no);
    st.holderChecked++;
    if (loaded.has(r.corp_code) && (!h || (h.tp !== "약식" && !Number.isFinite(h.irds)))) {
      fromDoc.push(r);
      continue;
    }
    if (!h || h.tp === "약식" || !Number.isFinite(h.irds)) {
      r.rule = { kind: "ref", key: "holder_ref", label: "5% 보유(변동 미미)" };
      continue;
    }
    r.note = `${h.who} ${h.rate}% (${h.irds >= 0 ? "+" : ""}${h.irds}%p)`;
    if (h.irds >= 1) r.pts = 5;
    else if (h.irds <= -1) r.pts = -5;
    else r.rule = { ...r.rule, kind: "ref" };
  }
  const contracts = rows.filter((r) => r.rule.detail === "contract");
  const stop = Math.min(deadline, dartStopAt() - 5000);
  await mapLimit(contracts, 8, async (r) => {
    if (Date.now() > stop) {
      st.contractSkipped++;
      r.rule = { ...r.rule, kind: "ref" };
      r.note = "비율 미확인(시간 제한)";
      return;
    }
    const v = await contractRatio(key, r.rcept_no);
    if (v === null && Date.now() > stop) {
      // cut off by the run's time limit, not an unreadable filing: count as skipped so the run asks for another
      docCache.delete(r.rcept_no);
      textCache.delete(r.rcept_no);
      st.contractSkipped++;
      r.rule = { ...r.rule, kind: "ref" };
      r.note = "비율 미확인(시간 제한)";
      return;
    }
    st.contractChecked++;
    if (v === null) {
      st.contractUnknown++;
      r.rule = { ...r.rule, kind: "ref" };
      r.note = "비율 미확인";
      return;
    }
    r.note = `매출액 대비 ${v}%`;
    if (v >= 30) r.pts = 10;
    else if (v >= 10) r.pts = 5;
    else r.rule = { ...r.rule, kind: "ref" };
  });
  // 5% reports the API does not have: read the filings, after the contracts, with the time that is left.
  const holderStop = Math.min(deadline + 40000, dartStopAt() - 8000);
  await mapLimit(fromDoc, 8, async (r) => {
    const v = Date.now() > holderStop ? null : await holderChange(key, r.rcept_no);
    if (v === null) {
      st.holderDocSkipped = (st.holderDocSkipped ?? 0) + 1;
      r.rule = { kind: "ref", key: "holder_ref", label: "5% 보유(원문 미확인)" };
      return;
    }
    st.holderDocs = (st.holderDocs ?? 0) + 1;
    if (v === "unreadable") {
      st.holderDocUnread = (st.holderDocUnread ?? 0) + 1;
      r.rule = { kind: "ref", key: "holder_ref", label: "5% 보유(변동 미확인)" };
      return;
    }
    const d = Math.round((v.cur - v.prev) * 100) / 100;
    r.note = `${v.cur}% (${d >= 0 ? "+" : ""}${d}%p, 원문)`;
    if (d >= 1) r.pts = 5;
    else if (d <= -1) r.pts = -5;
    else r.rule = { ...r.rule, kind: "ref" };
  });
}

function toEvent(r: Classified, code: string): FilingEvent | null {
  const k = r.rule.kind;
  if (k === "ref") return null;
  return {
    date: r.rcept_dt,
    code,
    kind: k,
    key: r.rule.key,
    label: r.rule.label,
    pts: r.pts ?? r.rule.pts,
    days: r.rule.days,
    extra: r.rule.extra,
    title: r.report_nm.replace(/\s+/g, " ").trim(),
  };
}

async function listPages(key: string, params: Record<string, string>, parallel = 4, fresh = false): Promise<RawFiling[]> {
  const first = await dartJson("list.json", { ...params, page_count: "100", page_no: "1" }, key, fresh);
  const pages = Number(first.total_page ?? 1) || 1;
  const rest = Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2);
  const more = await mapLimit(rest, parallel, async (p) => {
    const o = await dartJson("list.json", { ...params, page_count: "100", page_no: String(p) }, key, fresh);
    return (o.list ?? []) as RawFiling[];
  });
  return [((first.list ?? []) as RawFiling[]), ...more].flat();
}

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
const kstToday = () => ymd(new Date(Date.now() + 9 * 3600e3));
const addDays = (s: string, n: number) => ymd(new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8) + n)));

// Every KOSPI and KOSDAQ filing of each day from..to, one market-wide search per day and market. Each past day is
// stored once it is final, so a later call only asks DART for the last day or two.
export async function dailyMarketLists(key: string, from: string, to: string): Promise<RawFiling[]> {
  const days: string[] = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  const parts = await mapLimit(
    days.flatMap((d) => (["Y", "K"] as const).map((cls) => ({ d, cls }))),
    4,
    ({ d, cls }) => listPages(key, { bgn_de: d, end_de: d, corp_cls: cls }, 3)
  );
  return parts.flat();
}

// DART files every company under its status today, so a company delisted since then is in neither the KOSPI nor the KOSDAQ
// list of a past day but under "E" (other), together with unlisted companies and funds. Only the types that hold scored
// or blocking filings are asked for (B major reports, D holdings and tender offers, E other, I exchange filings), and
// only companies in that day's KOSPI / KOSDAQ prices are kept. Not stored: a company moves to "E" when it is delisted.
export type ListedOn = (date: string) => Promise<Set<string> | null>; // codes traded on that day (or the last trading day before it)
export async function delistedFilings(key: string, from: string, to: string, listedOn: ListedOn): Promise<{ rows: RawFiling[]; unchecked: number }> {
  const got = (await mapLimit(["B", "D", "E", "I"], 2, (ty) => listPages(key, { bgn_de: from, end_de: to, corp_cls: "E", pblntf_ty: ty }, 2, true))).flat();
  const code = new Map([...(await corpCodes(key))].map(([stock, corp]) => [corp, stock]));
  const rows = got
    .map((r) => ({ ...r, stock_code: String(r.stock_code ?? "").trim() || code.get(r.corp_code) || "" }))
    .filter((r) => r.stock_code);
  const days = [...new Set(rows.map((r) => r.rcept_dt))];
  const sets = new Map<string, Set<string> | null>();
  await mapLimit(days, 4, async (d) => void sets.set(d, await listedOn(d)));
  return { rows: rows.filter((r) => sets.get(r.rcept_dt)?.has(r.stock_code)), unchecked: rows.filter((r) => !sets.get(r.rcept_dt)).length };
}

// Backtest and live picks: every filing of each universe company over the period. Long past windows: one search per
// company. Windows that reach into the last month or so: one search per company for whole past months (bounds fixed
// for a month, so they are stored and reused) and day-by-day market-wide lists for the recent days.

export async function corpEvents(
  key: string,
  corps: { code: string; corp: string }[],
  from: string,
  to: string,
  budgetMs = 100000,
  withPrelim = false
): Promise<{ events: FilingEvent[]; stats: EventStats; prelims: Prelim[] }> {
  const t0 = Date.now();
  const st: EventStats = { listed: 0, kept: 0, holderChecked: 0, contractChecked: 0, contractUnknown: 0, contractSkipped: 0, byKey: {}, prelimRead: 0, prelimParsed: 0, prelimSkipped: 0 };
  const t = kstToday();
  const cutMonth = ymd(new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 2, 1))); // first day of last month
  // Past windows are asked per company and per calendar year (whole years, so the bounds are the same in every run
  // and each company-year is stored once and reused by any later window: one year, several years, other universes).
  // The year that reaches into the last month or so ends the day before cutMonth.
  const listDeadline = Math.min(t0 + Math.min(budgetMs + 20000, 130000), dartStopAt() - 15000);
  const perCorp = async (bgn: string, end: string) => {
    const chunks: [string, string][] = [];
    for (let y = +bgn.slice(0, 4); y <= +end.slice(0, 4); y++) {
      const ce = `${y}1231` < cutMonth ? `${y}1231` : end;
      chunks.push([`${y}0101`, ce]);
    }
    const jobs = corps.flatMap((c) => chunks.map(([b, e]) => ({ c, b, e })));
    const got = await mapLimit(jobs, 8, async ({ c, b, e }) => {
      if (Date.now() > listDeadline) {
        st.listSkipped = (st.listSkipped ?? 0) + 1;
        return [] as RawFiling[];
      }
      try {
        return await listPages(key, { corp_code: c.corp, bgn_de: b, end_de: e }, 2);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("DART 인증")) throw err;
        st.listSkipped = (st.listSkipped ?? 0) + 1;
        return [] as RawFiling[];
      }
    });
    st.listJobs = (st.listJobs ?? 0) + jobs.length;
    return got.map((l) => l.filter((r) => r.rcept_dt >= bgn && r.rcept_dt <= end));
  };
  let lists: RawFiling[][];
  if (to < cutMonth) lists = await perCorp(from, to);
  else {
    const corpSet = new Set(corps.map((c) => c.corp));
    const recent = (await dailyMarketLists(key, from > cutMonth ? from : cutMonth, to)).filter((r) => corpSet.has(r.corp_code));
    const older = from < cutMonth ? await perCorp(from, addDays(cutMonth, -1)) : [];
    lists = [...older, recent];
  }
  const codeOf = new Map(corps.map((c) => [c.corp, c.code]));
  const rows: Classified[] = [];
  const prelimRows: RawFiling[] = [];
  const notices: Classified[] = [];
  for (const r of lists.flat()) {
    st.listed++;
    const rule = classify(String(r.report_nm ?? ""), r.flr_nm, r.corp_name);
    if (rule.kind === "ref") {
      if (withPrelim && rule.key === "prelim" && !/^\[/.test(String(r.report_nm ?? "").trim())) prelimRows.push(r);
      if (rule.detail === "notice") notices.push({ ...r, rule });
      continue;
    }
    rows.push({ ...r, rule });
  }
  // An untitled notice matters only when it can end a delisting block that came before it.
  const blockFrom = new Map<string, string>();
  for (const r of rows)
    if (r.rule.kind === "block" && r.rule.key === "delist" && !(blockFrom.get(r.corp_code)! <= r.rcept_dt)) blockFrom.set(r.corp_code, r.rcept_dt);
  rows.push(...notices.filter((r) => blockFrom.get(r.corp_code)! <= r.rcept_dt));
  // Preliminary earnings first (one per company and quarter, the consolidated filing when there are both).
  const prelims: Prelim[] = [];
  if (withPrelim) {
    const pick = new Map<string, RawFiling>();
    for (const r of prelimRows) {
      const k = `${r.corp_code}|${quarterOfFiling(r.rcept_dt)}`;
      const cur = pick.get(k);
      const isCons = /연결/.test(r.report_nm);
      if (!cur || (isCons && !/연결/.test(cur.report_nm)) || (isCons === /연결/.test(cur.report_nm) && r.rcept_dt < cur.rcept_dt)) pick.set(k, r);
    }
    const deadline = t0 + budgetMs;
    await mapLimit([...pick.values()], 8, async (r) => {
      const code = codeOf.get(r.corp_code);
      if (!code) return;
      if (Date.now() > deadline) {
        st.prelimSkipped = (st.prelimSkipped ?? 0) + 1;
        return;
      }
      const t = await docText(key, r.rcept_no);
      st.prelimRead = (st.prelimRead ?? 0) + 1;
      const p = t ? parsePrelim(t) : null;
      if (!p) return;
      st.prelimParsed = (st.prelimParsed ?? 0) + 1;
      prelims.push({ code, date: r.rcept_dt, quarter: quarterOfFiling(r.rcept_dt), title: r.report_nm.replace(/\s+/g, " ").trim(), ...p });
    });
  }
  await resolveDetails(key, rows, t0 + budgetMs, st);
  const events: FilingEvent[] = [];
  for (const r of rows) {
    const code = codeOf.get(r.corp_code);
    if (!code) continue;
    const e = toEvent(r, code);
    if (!e) continue;
    events.push(e);
    st.byKey[e.label] = (st.byKey[e.label] ?? 0) + 1;
  }
  st.kept = events.length;
  return { events, stats: st, prelims };
}

// Live: every KOSPI and KOSDAQ filing in a short date range (market-wide, a few calls per day).
export async function marketEvents(
  key: string,
  from: string,
  to: string,
  codes: Set<string> | null,
  withRef: boolean,
  listedOn?: ListedOn
): Promise<{ rows: Classified[]; stats: EventStats }> {
  const st: EventStats = { listed: 0, kept: 0, holderChecked: 0, contractChecked: 0, contractUnknown: 0, contractSkipped: 0, byKey: {} };
  const all = await dailyMarketLists(key, from, to);
  if (listedOn) {
    const seen = new Set(all.map((r) => r.rcept_no));
    const del = await delistedFilings(key, from, to, listedOn);
    const extra = del.rows.filter((r) => !seen.has(r.rcept_no));
    st.delisted = extra.length;
    st.delistedUnchecked = del.unchecked;
    all.push(...extra);
  }
  const rows: Classified[] = [];
  for (const r of all) {
    st.listed++;
    const code = String(r.stock_code ?? "").trim();
    if (codes && !codes.has(code)) continue;
    // Same as the fund universe: common stocks only, no SPACs, REITs or infrastructure funds.
    if (!codes && (!/^[0-9A-Z]{5}0$/.test(code) || /스팩|리츠|인프라/.test(String(r.corp_name ?? "")))) continue;
    rows.push({ ...r, stock_code: code, rule: classify(String(r.report_nm ?? ""), r.flr_nm, r.corp_name) });
  }
  await resolveDetails(key, rows, Date.now() + 120000, st);
  const out = withRef ? rows : rows.filter((r) => r.rule.kind !== "ref");
  for (const r of out) st.byKey[r.rule.label] = (st.byKey[r.rule.label] ?? 0) + 1;
  st.kept = out.length;
  return { rows: out, stats: st };
}
