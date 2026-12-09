// Gathers everything the backtest engine needs, on the server, so that only a
// compact report has to travel back to the chat.
//   KRX: one call per market per trading day (every listed issue in one answer)
//   DART: corp codes, annual financials, industry codes, material-event filings
//   FRED / ECOS: weekly US rates and spreads, KOSPI index, Korean base rate
import { strFromU8, unzipSync } from "fflate";
import { ecosSearch } from "@/lib/ecos";
import { fredObservations } from "@/lib/fred";
import { mapLimit } from "@/lib/krx";
import type { EngineInput, FilingEvent, Financials, MacroWeek, StockInfo } from "./engine";

type Market = "KOSPI" | "KOSDAQ";
const KRX_HOSTS = ["https://data-dbg.krx.co.kr/svc/apis", "http://data-dbg.krx.co.kr/svc/apis"];
const KRX_PATH: Record<Market, string> = { KOSPI: "/sto/stk_bydd_trd", KOSDAQ: "/sto/ksq_bydd_trd" };
const DART = "https://opendart.fss.or.kr/api";

// ---------- KRX (compact per-day snapshots, cached per instance)
interface DaySnap {
  code: string[];
  name: string[];
  close: Float64Array;
  base: Float64Array; // reference price the day's change is measured from
  cap: Float64Array;
}
const snapCache = new Map<string, DaySnap>();
const n = (v: unknown) => {
  const x = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(x) ? x : NaN;
};

async function krxDay(key: string, market: Market, date: string): Promise<DaySnap> {
  const ck = `${market}:${date}`;
  const hit = snapCache.get(ck);
  if (hit) return hit;
  let lastErr = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${KRX_HOSTS[attempt % 2]}${KRX_PATH[market]}?basDd=${date}`, {
        headers: { AUTH_KEY: key },
        signal: AbortSignal.timeout(25000),
      });
      if (res.status === 401 || res.status === 403) throw new Error("KRX 인증 실패: krx_key를 확인하세요.");
      if (res.status === 429 || res.status >= 500) {
        lastErr = `KRX HTTP ${res.status}`;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      const json = JSON.parse(await res.text()) as Record<string, unknown>;
      const rows = (Array.isArray(json.OutBlock_1) ? json.OutBlock_1 : []) as Record<string, string>[];
      const snap: DaySnap = {
        code: new Array(rows.length),
        name: new Array(rows.length),
        close: new Float64Array(rows.length),
        base: new Float64Array(rows.length),
        cap: new Float64Array(rows.length),
      };
      rows.forEach((r, i) => {
        const c = n(r.TDD_CLSPRC);
        const f = n(r.FLUC_RT);
        snap.code[i] = String(r.ISU_CD ?? "");
        snap.name[i] = String(r.ISU_NM ?? "");
        snap.close[i] = c > 0 ? c : NaN;
        snap.base[i] = c > 0 && Number.isFinite(f) ? c / (1 + f / 100) : NaN;
        snap.cap[i] = n(r.MKTCAP);
      });
      snapCache.set(ck, snap);
      if (snapCache.size > 900) snapCache.delete(snapCache.keys().next().value as string);
      return snap;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("KRX 인증")) throw e;
      lastErr = "KRX 네트워크 오류 또는 시간 초과";
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error(`${lastErr} (${market} ${date})`);
}

function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(+from.slice(0, 4), +from.slice(4, 6) - 1, +from.slice(6, 8)));
  const end = Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6, 8));
  while (d.getTime() <= end) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(ymd(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
function ymd(d: Date) {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}
function shiftDays(s: string, days: number) {
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + days);
  return ymd(d);
}

// ---------- DART
async function dartJson(path: string, params: Record<string, string>, key: string): Promise<Record<string, unknown>> {
  const u = new URL(`${DART}/${path}`);
  u.searchParams.set("crtfc_key", key);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(u.toString(), { signal: AbortSignal.timeout(25000) });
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
async function corpCodes(key: string): Promise<Map<string, string>> {
  if (corpCache && Date.now() - corpCache.at < 24 * 3600e3) return corpCache.map;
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

// One periodic report for many companies. Income-statement values are year-to-date
// (cumulative) figures; balance-sheet values are at the period end.
interface RawReport {
  rev: number;
  revP: number; // same period last year (YTD)
  op: number;
  opP: number;
  ni: number;
  niP: number;
  equity: number;
  liab: number;
}
const repCache = new Map<string, RawReport | null>();
async function periodicReport(
  key: string,
  corps: { code: string; corp: string }[],
  year: number,
  reprt: "11011" | "11012" | "11013" | "11014"
): Promise<Record<string, RawReport>> {
  const out: Record<string, RawReport> = {};
  const todo = corps.filter((c) => {
    const ck = `${year}:${reprt}:${c.corp}`;
    if (repCache.has(ck)) {
      const hit = repCache.get(ck);
      if (hit) out[c.code] = hit;
      return false;
    }
    return true;
  });
  const batches: { code: string; corp: string }[][] = [];
  for (let i = 0; i < todo.length; i += 100) batches.push(todo.slice(i, i + 100));
  await mapLimit(batches, 3, async (batch) => {
    const obj = await dartJson("fnlttMultiAcnt.json", { corp_code: batch.map((b) => b.corp).join(","), bsns_year: String(year), reprt_code: reprt }, key);
    const list = (obj.list ?? []) as Record<string, string>[];
    const byCorp = new Map<string, Record<string, string>[]>();
    for (const r of list) {
      const k = r.corp_code || batch.find((b) => b.code === r.stock_code)?.corp || "";
      if (!byCorp.has(k)) byCorp.set(k, []);
      byCorp.get(k)!.push(r);
    }
    const annual = reprt === "11011";
    const firstQ = reprt === "11013";
    for (const b of batch) {
      const rows = byCorp.get(b.corp) ?? [];
      const cfs = rows.filter((r) => r.fs_div === "CFS");
      const use = cfs.length ? cfs : rows.filter((r) => r.fs_div === "OFS");
      const find = (re: RegExp) => use.find((r) => re.test(String(r.account_nm ?? "").replace(/\s/g, "")));
      // Year-to-date amount: the annual report and Q1 report amounts are already cumulative;
      // half-year and Q3 reports carry the cumulative figure in *_add_amount.
      const ytd = (r: Record<string, string> | undefined, prior: boolean): number => {
        if (!r) return NaN;
        if (annual || firstQ) return n(prior ? r.frmtrm_amount : r.thstrm_amount);
        return n(prior ? r.frmtrm_add_amount : r.thstrm_add_amount);
      };
      const rev = find(/^(매출액|수익\(매출액\)|영업수익|매출)$/);
      const op = find(/^영업이익/);
      const ni = find(/^당기순이익/);
      const eq = find(/^자본총계$/);
      const li = find(/^부채총계$/);
      const rec: RawReport = {
        rev: ytd(rev, false),
        revP: ytd(rev, true),
        op: ytd(op, false),
        opP: ytd(op, true),
        ni: ytd(ni, false),
        niP: ytd(ni, true),
        equity: n(eq?.thstrm_amount),
        liab: n(li?.thstrm_amount),
      };
      const ok = Number.isFinite(rec.rev) && Number.isFinite(rec.op) && Number.isFinite(rec.ni) && Number.isFinite(rec.equity);
      repCache.set(`${year}:${reprt}:${b.corp}`, ok ? rec : null);
      if (ok) out[b.code] = rec;
    }
  });
  return out;
}

type Rep = "11011" | "11012" | "11013" | "11014";
interface FinPeriod {
  label: string;
  from: string; // first decision date the report may be used (day after the filing deadline)
  year: number;
  rep: Rep;
}
// Filing deadlines: annual by 3/31, Q1 by 5/15, half-year by 8/14, Q3 by 11/14.
function finSchedule(start: string, end: string): FinPeriod[] {
  const out: FinPeriod[] = [];
  const y0 = +start.slice(0, 4);
  for (let y = y0 - 1; y <= +end.slice(0, 4); y++) {
    out.push({ label: `${y - 1} 연간`, from: `${y}0401`, year: y - 1, rep: "11011" });
    out.push({ label: `${y} 1분기`, from: `${y}0516`, year: y, rep: "11013" });
    out.push({ label: `${y} 반기`, from: `${y}0815`, year: y, rep: "11012" });
    out.push({ label: `${y} 3분기`, from: `${y}1115`, year: y, rep: "11014" });
  }
  // keep the last period available at the start, and every period that begins before the end
  const before = out.filter((p) => p.from <= start);
  const first = before[before.length - 1];
  return [first, ...out.filter((p) => p.from > start && p.from <= end)];
}

// Trailing-twelve-month figures from a YTD report: YTD + last annual - last year's same YTD.
function toFinancials(r: RawReport, prevAnnual: RawReport | undefined, annual: boolean): Financials | null {
  const growth = (cur: number, prev: number, isOp: boolean) =>
    prev > 0 ? (cur / prev - 1) * 100 : isOp ? (cur > 0 ? 100 : -100) : 0;
  if (annual) {
    return { rev: r.rev, revPrev: r.revP, op: r.op, opPrev: r.opP, ni: r.ni, equity: r.equity, liab: r.liab, gRev: growth(r.rev, r.revP, false), gOp: growth(r.op, r.opP, true) };
  }
  if (!prevAnnual || ![r.revP, r.opP, r.niP].every(Number.isFinite)) return null;
  const ttm = (cur: number, curP: number, ann: number) => cur + ann - curP;
  return {
    rev: ttm(r.rev, r.revP, prevAnnual.rev),
    revPrev: NaN,
    op: ttm(r.op, r.opP, prevAnnual.op),
    opPrev: NaN,
    ni: ttm(r.ni, r.niP, prevAnnual.ni),
    equity: r.equity,
    liab: r.liab,
    gRev: growth(r.rev, r.revP, false),
    gOp: growth(r.op, r.opP, true),
  };
}

async function quarterlyFinancials(key: string, corps: { code: string; corp: string }[], start: string, end: string) {
  const sched = finSchedule(start, end);
  const need = new Map<string, { year: number; rep: Rep }>();
  for (const p of sched) {
    need.set(`${p.year}:${p.rep}`, { year: p.year, rep: p.rep });
    if (p.rep !== "11011") need.set(`${p.year - 1}:11011`, { year: p.year - 1, rep: "11011" });
  }
  const keys = [...need.keys()];
  const got = await mapLimit(keys, 2, (k) => periodicReport(key, corps, need.get(k)!.year, need.get(k)!.rep));
  const reports = new Map(keys.map((k, i) => [k, got[i]]));
  const periods: { fy: string; from: string; data: Record<string, Financials> }[] = [];
  const missing: Record<string, string[]> = {};
  const carried: Record<string, number> = {};
  let prev: Record<string, Financials> = {};
  for (const p of sched) {
    const cur = reports.get(`${p.year}:${p.rep}`) ?? {};
    const ann = reports.get(`${p.year - 1}:11011`) ?? {};
    const data: Record<string, Financials> = {};
    let c = 0;
    const miss: string[] = [];
    for (const { code } of corps) {
      const r = cur[code];
      const f = r ? toFinancials(r, ann[code], p.rep === "11011") : null;
      if (f) data[code] = f;
      else if (prev[code]) {
        data[code] = prev[code]; // report not filed yet or incomplete: keep the last known figures
        c++;
      } else miss.push(code);
    }
    periods.push({ fy: p.label, from: periods.length ? p.from : "00000000", data });
    missing[p.label] = miss;
    carried[p.label] = c;
    prev = data;
  }
  return { periods, missing, carried };
}

const sectorCache = new Map<string, string>();
async function sectors(key: string, corps: { code: string; corp: string }[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await mapLimit(corps, 8, async (c) => {
    let s = sectorCache.get(c.corp);
    if (!s) {
      try {
        const obj = await dartJson("company.json", { corp_code: c.corp }, key);
        const ind = String(obj.induty_code ?? "").trim();
        s = ind ? ind.slice(0, 3) : "?";
      } catch {
        s = "?";
      }
      sectorCache.set(c.corp, s);
    }
    out[c.code] = s;
  });
  return out;
}

const KSIC: Record<string, string> = {
  "261": "반도체", "262": "전자부품", "263": "컴퓨터", "264": "통신·영상기기", "265": "의료·정밀기기", "266": "기록매체",
  "211": "의약원료", "212": "의약품", "213": "의료용품", "201": "기초화학", "202": "합성수지·화학", "203": "비료",
  "204": "기타화학", "205": "화학섬유", "221": "고무", "222": "플라스틱", "241": "1차 철강", "242": "비철금속",
  "281": "전동기·발전기", "282": "배터리", "283": "전선", "284": "전구·조명", "285": "가정용 기기", "289": "기타 전기장비",
  "291": "일반 기계", "292": "특수 기계", "301": "자동차", "302": "차체", "303": "자동차 부품", "311": "선박",
  "313": "항공기", "319": "기타 운송장비", "252": "무기", "582": "소프트웨어", "620": "IT 서비스", "631": "데이터·포털",
  "612": "통신", "351": "전력", "352": "가스", "411": "건물건설", "412": "토목건설", "421": "기반조성", "461": "도매",
  "464": "도매(가정용품)", "465": "도매(기계)", "466": "도매(기타)", "471": "종합소매", "501": "해운", "512": "항공운송",
  "529": "운송서비스", "591": "영상제작", "592": "음악", "701": "연구개발", "715": "지주회사", "649": "기타 금융",
  "641": "은행", "651": "보험", "661": "금융지원", "105": "유가공", "107": "기타 식품", "108": "사료", "112": "담배",
  "110": "음료", "204A": "화장품", "120": "담배", "192": "석유정제", "191": "코크스", "239": "비금속광물",
};
export const sectorLabel = (s: string) => KSIC[s] ?? `업종 ${s}`;

// Holding companies are left out before scoring (POSCO홀딩스 stays, as in earlier runs).
const HOLDCO = new Set([
  "SK스퀘어", "삼성물산", "HD한국조선해양", "SK", "HD현대", "두산", "LG", "GS", "CJ", "LS", "한화", "한진칼", "코오롱",
  "효성", "한국앤컴퍼니", "한미사이언스", "대웅", "SK디스커버리", "동원산업", "삼성에피스홀딩스", "에코프로", "HL홀딩스",
]);
function holdcoReason(name: string): string | null {
  if (HOLDCO.has(name)) return "지주회사";
  if (/홀딩스|지주/.test(name) && name !== "POSCO홀딩스") return "지주회사";
  return null;
}

async function filings(key: string, corpToCode: Map<string, string>, from: string, to: string): Promise<FilingEvent[]> {
  const chunks: [string, string][] = [];
  let s = from;
  while (s <= to) {
    const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
    d.setUTCMonth(d.getUTCMonth() + 3);
    d.setUTCDate(d.getUTCDate() - 1);
    const e = ymd(d) < to ? ymd(d) : to;
    chunks.push([s, e]);
    s = shiftDays(e, 1);
  }
  const out: FilingEvent[] = [];
  for (const [b, e] of chunks) {
    const first = await dartJson("list.json", { bgn_de: b, end_de: e, pblntf_detail_ty: "B001", page_count: "100", page_no: "1" }, key);
    const pages = Number(first.total_page ?? 1) || 1;
    const lists: Record<string, string>[][] = [(first.list ?? []) as Record<string, string>[]];
    const rest = Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2);
    const more = await mapLimit(rest, 5, async (p) => {
      const o = await dartJson("list.json", { bgn_de: b, end_de: e, pblntf_detail_ty: "B001", page_count: "100", page_no: String(p) }, key);
      return (o.list ?? []) as Record<string, string>[];
    });
    lists.push(...more);
    for (const r of lists.flat()) {
      const code = corpToCode.get(r.corp_code);
      if (!code) continue;
      const t = String(r.report_nm ?? "").replace(/\s+/g, "");
      const corrected = /정정|첨부추가/.test(t);
      let type: FilingEvent["type"] | null = null;
      if (/유상증자결정|전환사채권발행결정|신주인수권부사채권발행결정|교환사채권발행결정/.test(t)) type = "capital";
      else if (/소송등의제기/.test(t)) type = "lawsuit";
      else if (/최대주주변경/.test(t)) type = "control";
      else if (/자기주식취득결정|주식소각결정/.test(t) && !/신탁|처분/.test(t) && !corrected) type = "buyback";
      if (type) out.push({ date: r.rcept_dt, code, type, title: String(r.report_nm).trim() });
    }
  }
  return out;
}

// ---------- assemble
export interface BuildOptions {
  start: string;
  end: string;
  universeDates: string[];
  kospiN: number;
  kosdaqN: number;
  krxParallel?: number;
}
export interface BuildReport {
  timings: Record<string, number>;
  universes: { date: string; kospi: number; kosdaq: number; holdco: number; added?: string[]; removed?: string[] }[];
  corporateActions: { name: string; date: string; ratio: number }[];
  missingFinancials: Record<string, string[]>;
  carriedFinancials: Record<string, number>;
  filings: number;
  hikes: string[];
}

export async function buildInput(keys: { krx: string; dart: string; ecos: string; fred: string }, o: BuildOptions) {
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const lap = (k: string, since: number) => (timings[k] = Math.round((Date.now() - since) / 100) / 10);

  // 1) universes from market cap on each universe date
  const stocks: Record<string, StockInfo> = {};
  const universes: EngineInput["universes"] = [];
  const uniReport: BuildReport["universes"] = [];
  const excluded: Record<string, string> = {};
  let prev: string[] | null = null;
  for (const ud of o.universeDates) {
    const pick = async (m: Market, topN: number) => {
      const s = await krxDay(keys.krx, m, ud);
      if (!s.code.length) throw new Error(`${ud}은 ${m} 거래일이 아닙니다. 유니버스 기준일을 거래일로 지정하세요.`);
      const idx = s.code
        .map((c, i) => i)
        .filter((i) => /^[0-9A-Z]{5}0$/.test(s.code[i]) && !/스팩|리츠|인프라/.test(s.name[i]) && s.cap[i] > 0)
        .sort((a, b) => s.cap[b] - s.cap[a])
        .slice(0, topN);
      for (const i of idx) stocks[s.code[i]] ??= { code: s.code[i], name: s.name[i], market: m, sector: "?" };
      return idx.map((i) => s.code[i]);
    };
    const codes = [...(await pick("KOSPI", o.kospiN)), ...(await pick("KOSDAQ", o.kosdaqN))];
    let hc = 0;
    for (const c of codes) {
      const why = holdcoReason(stocks[c].name);
      if (why) {
        excluded[c] = why;
        hc++;
      }
    }
    universes.push({ from: shiftDays(ud, 1), codes });
    uniReport.push({
      date: ud,
      kospi: o.kospiN,
      kosdaq: o.kosdaqN,
      holdco: hc,
      added: prev ? codes.filter((c) => !prev!.includes(c)).map((c) => stocks[c].name) : undefined,
      removed: prev ? prev.filter((c) => !codes.includes(c)).map((c) => stocks[c].name) : undefined,
    });
    prev = codes;
  }
  universes[0].from = "00000000";
  const allCodes = Object.keys(stocks);
  lap("universe", t0);

  // 2)-4) prices, DART and macro are independent, so they run at the same time
  const lookStart = shiftDays(o.start, -100);
  const pricesStage = async () => {
    // 2) prices for every weekday from the lookback start (holidays come back empty)
    const t1 = Date.now();
    const days = weekdays(lookStart, o.end);
    const jobs = days.flatMap((d) => (["KOSPI", "KOSDAQ"] as Market[]).map((m) => ({ d, m })));
    const snaps = await mapLimit(jobs, o.krxParallel ?? 24, (j) => krxDay(keys.krx, j.m, j.d));
    const byDay = new Map<string, DaySnap[]>();
    jobs.forEach((j, i) => {
      if (!snaps[i].code.length) return;
      if (!byDay.has(j.d)) byDay.set(j.d, []);
      byDay.get(j.d)!.push(snaps[i]);
    });
    const dates = [...byDay.keys()].sort();
    const want = new Set(allCodes);
    const close: Record<string, (number | null)[]> = {};
    const base: Record<string, (number | null)[]> = {};
    for (const c of allCodes) {
      close[c] = new Array(dates.length).fill(null);
      base[c] = new Array(dates.length).fill(null);
    }
    dates.forEach((d, di) => {
      for (const s of byDay.get(d)!) {
        for (let i = 0; i < s.code.length; i++) {
          const c = s.code[i];
          if (!want.has(c)) continue;
          if (Number.isFinite(s.close[i])) close[c][di] = s.close[i];
          if (Number.isFinite(s.base[i])) base[c][di] = s.base[i];
        }
      }
    });
    // Split / bonus-issue adjustment: on an ex-date KRX measures the day's change
    // from an adjusted reference price, so base/previous close gives the factor.
    const px: Record<string, (number | null)[]> = {};
    const corporateActions: BuildReport["corporateActions"] = [];
    for (const c of allCodes) {
      const cl = close[c];
      const adj: (number | null)[] = new Array(dates.length).fill(null);
      let factor = 1;
      let next: number | null = null; // index of the next later trading day with a price
      for (let t = dates.length - 1; t >= 0; t--) {
        if (cl[t] === null) continue;
        if (next !== null) {
          const b = base[c][next];
          const ratio = b !== null ? b / (cl[t] as number) : 1;
          if (Math.abs(ratio - 1) > 0.015 && ratio > 0.05 && ratio < 20) {
            factor *= ratio;
            if (dates[next] >= lookStart) corporateActions.push({ name: stocks[c].name, date: dates[next], ratio: Math.round(ratio * 1000) / 1000 });
          }
        }
        adj[t] = (cl[t] as number) * factor;
        next = t;
      }
      px[c] = adj;
    }
    lap("prices", t1);
    return { dates, px, corporateActions };

};
  const dartStage = async () => {
    // 3) DART: corp codes, financials, sectors, filings
    const t2 = Date.now();
    const cmap = await corpCodes(keys.dart);
    const corps = allCodes.filter((c) => cmap.has(c)).map((c) => ({ code: c, corp: cmap.get(c)! }));
    const corpToCode = new Map(corps.map((c) => [c.corp, c.code]));
    const [fin, sec, events] = await Promise.all([
      quarterlyFinancials(keys.dart, corps, o.start, o.end),
      sectors(keys.dart, corps),
      filings(keys.dart, corpToCode, shiftDays(o.start, -95), o.end),
    ]);
    lap("dart", t2);
    return { fin, sec, events };

};
  const macroStage = async () => {
    // 4) macro
    const t3 = Date.now();
    const iso = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    const fs = iso(shiftDays(o.start, -120));
    const fe = iso(o.end);
    const [dgs, hy, curve, kospiRows, rateRows] = await Promise.all([
      fredObservations(keys.fred, "DGS10", { start: fs, end: fe, frequency: "w", sort: "asc", limit: 1000 }),
      fredObservations(keys.fred, "BAMLH0A0HYM2", { start: fs, end: fe, frequency: "w", sort: "asc", limit: 1000 }),
      fredObservations(keys.fred, "T10Y2Y", { start: fs, end: fe, frequency: "w", sort: "asc", limit: 1000 }),
      ecosSearch(keys.ecos, "802Y001", "D", lookStart, o.end, ["0001000"], 1000),
      ecosSearch(keys.ecos, "722Y001", "D", shiftDays(o.start, -200), o.end, ["0101000"], 1000),
    ]);
    const mapF = (a: { date: string; value: string }[]) => new Map(a.map((x) => [x.date, Number(x.value)]));
    const H = mapF(hy);
    const C = mapF(curve);
    const macro: MacroWeek[] = dgs
      .filter((x) => H.has(x.date) && C.has(x.date))
      .map((x) => ({ weekEnd: x.date, dgs10: Number(x.value), hy: H.get(x.date)!, t10y2y: C.get(x.date)! }));
    const kospi: Record<string, number> = {};
    for (const r of kospiRows) if (r.TIME && r.DATA_VALUE) kospi[String(r.TIME)] = Number(r.DATA_VALUE);
    const hikes: string[] = [];
    let last = NaN;
    for (const r of rateRows) {
      const v = Number(r.DATA_VALUE);
      if (Number.isFinite(last) && v > last) hikes.push(String(r.TIME));
      if (Number.isFinite(v)) last = v;
    }
    lap("macro", t3);
    return { macro, kospi, hikes };
};
  const [P, Dd, Mm] = await Promise.all([pricesStage(), dartStage(), macroStage()]);
  const { dates, px, corporateActions } = P;
  const { fin, sec, events } = Dd;
  const { macro, kospi, hikes } = Mm;
  for (const c of allCodes) stocks[c].sector = sec[c] ?? "?";
  timings.total = Math.round((Date.now() - t0) / 100) / 10;

  const input: EngineInput = {
    dates,
    px,
    stocks,
    universes,
    financials: fin.periods,
    excluded,
    events,
    macro,
    hikes,
    kospi,
    start: o.start,
    end: o.end,
  };
  const report: BuildReport = {
    timings,
    universes: uniReport,
    corporateActions,
    missingFinancials: Object.fromEntries(
      Object.entries(fin.missing).map(([k, v]) => [k, v.filter((c) => !excluded[c]).map((c) => stocks[c]?.name ?? c)])
    ),
    carriedFinancials: fin.carried,
    filings: events.length,
    hikes,
  };
  return { input, report };
}
