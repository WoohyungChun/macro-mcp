// Annual-report business descriptions (사업보고서 "II. 사업의 내용") for theme grouping.
//
// For a fiscal year FY, every listed company's annual report filed between 1 January and 30 June of FY+1 is found
// through DART's filing list (no company code: 3-month windows, KOSPI and KOSDAQ separately), the filing's
// document.xml is read, and the first EXTRACT_CHARS characters of its "사업의 내용" section are kept in the Blob
// store (bucket dart/biz/<FY>, keyed by DART corp code, with the receipt number and filing date). The earliest
// filing of the year is used, so the text is what the market could read from that date on.
import { unzipSync } from "fflate";
import { mapLimit } from "@/lib/krx";
import { DART, dartJson, dartPace } from "./dart";
import { decodeXml } from "./events";
import { storeGet, storeSet } from "./store";
import { classify, themeKey, type Theme, THEMES } from "./themes";

export const EXTRACT_CHARS = 6000;

export interface AnnualFiling {
  corp: string;
  name: string;
  stock: string;
  rcept: string;
  date: string; // filing date YYYYMMDD
}
export interface BizEntry {
  r: string; // receipt number
  d: string; // filing date
  t: string; // extract ("" when the section could not be read)
  s?: "nosec" | "fail"; // why t is empty or a fallback
  v?: number; // extraction version (entries of older versions are read again)
}
export const BIZ_VERSION = 3;

const listMem = new Map<string, Promise<Map<string, AnnualFiling>>>();
// Earliest annual report for fiscal year fy of every KOSPI / KOSDAQ company (corp code -> filing).
export function annualFilings(key: string, fy: number): Promise<Map<string, AnnualFiling>> {
  const memKey = String(fy);
  let p = listMem.get(memKey);
  if (p) return p;
  p = (async () => {
    const out = new Map<string, AnnualFiling>();
    const windows: [string, string][] = [
      [`${fy + 1}0101`, `${fy + 1}0331`],
      [`${fy + 1}0401`, `${fy + 1}0630`],
    ];
    const re = new RegExp(`사업보고서\\s*\\(\\s*${fy}\\.\\d{2}\\s*\\)`);
    for (const [bgn, end] of windows)
      for (const cls of ["Y", "K"]) {
        for (let page = 1; page <= 60; page++) {
          const obj = await dartJson(
            "list.json",
            { bgn_de: bgn, end_de: end, pblntf_detail_ty: "A001", corp_cls: cls, page_no: String(page), page_count: "100" },
            key
          );
          const rows = (obj.list as Record<string, string>[] | undefined) ?? [];
          for (const r of rows) {
            if (!re.test(String(r.report_nm ?? ""))) continue;
            const prev = out.get(r.corp_code);
            if (prev && prev.date <= r.rcept_dt) continue;
            out.set(r.corp_code, { corp: r.corp_code, name: r.corp_name, stock: String(r.stock_code ?? "").trim(), rcept: r.rcept_no, date: r.rcept_dt });
          }
          const total = Number(obj.total_page ?? 1);
          if (!rows.length || page >= total) break;
        }
      }
    return out;
  })().catch((e) => {
    listMem.delete(memKey);
    throw e;
  });
  listMem.set(memKey, p);
  return p;
}

// "II. 사업의 내용" up to "III. 재무에 관한 사항" of the main document of a filing.
export function businessSection(xmlFiles: Record<string, Uint8Array>, rcept: string): { text: string; found: boolean } {
  const names = Object.keys(xmlFiles);
  const main = names.find((n) => n.replace(/^.*\//, "") === `${rcept}.xml`);
  const order = main ? [main, ...names.filter((n) => n !== main)] : names;
  const plain = (b: Uint8Array) =>
    decodeXml(b)
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ");
  const START = /(?:II|Ⅱ)\s*\.\s*사\s*업\s*의\s*내\s*용/g;
  let fallback = "";
  for (const n of order) {
    const t = plain(xmlFiles[n]);
    // the heading itself, not a cross-reference such as "'Ⅱ.사업의 내용'을 참조": the real one is followed by "사업의 개요"
    let best = -1, loose = -1;
    for (const m of t.matchAll(START)) {
      const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 120);
      if (/^\s*['’"」』)]|^\s*(?:을|를|의|에|과|및|참조)/.test(after)) continue; // cross-reference
      const toc = t.slice(m.index! + m[0].length, m.index! + m[0].length + 500);
      if (/-{5,}|\.{5,}|…{3,}|·{5,}/.test(toc) || /(?:III|Ⅲ)\s*\.\s*재\s*무/.test(toc)) continue; // table of contents
      if (/사\s*업\s*의\s*개\s*요/.test(after)) {
        best = m.index!;
        break;
      }
      if (loose < 0) loose = m.index!;
    }
    const at = best >= 0 ? best : loose;
    if (at >= 0) return { text: t.slice(at, at + EXTRACT_CHARS).trim(), found: true };
    if (!fallback && n === main) {
      const k = t.search(/사업의\s*개요/);
      if (k >= 0) fallback = t.slice(k, k + EXTRACT_CHARS).trim();
    }
  }
  return { text: fallback, found: false };
}

async function fetchExtract(key: string, f: AnnualFiling): Promise<BizEntry> {
  try {
    await dartPace();
    const res = await fetch(`${DART}/document.xml?crtfc_key=${encodeURIComponent(key)}&rcept_no=${f.rcept}`, { signal: AbortSignal.timeout(45000) });
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
      const head = new TextDecoder().decode(buf.subarray(0, 300));
      if (/020|한도/.test(head)) throw new Error("DART 요청 한도 초과(020)");
      return { r: f.rcept, d: f.date, t: "", s: "fail", v: BIZ_VERSION };
    }
    const files = unzipSync(buf, { filter: (fl) => /\.xml$/i.test(fl.name) });
    const { text, found } = businessSection(files, f.rcept);
    return { r: f.rcept, d: f.date, t: text, v: BIZ_VERSION, ...(found ? {} : { s: "nosec" as const }) };
  } catch (e) {
    if (e instanceof Error && e.message.includes("020")) throw e;
    return { r: f.rcept, d: f.date, t: "", s: "fail", v: BIZ_VERSION };
  }
}

export interface CollectReport {
  fy: number;
  wanted: number; // companies asked for
  noFiling: string[]; // corp codes with no annual report for fy in the window
  stored: number; // already in the store
  fetched: number;
  failed: number; // download or parse failed (kept as empty, not retried until retry=true)
  noSection: number; // text found but no "사업의 내용" heading (fallback text kept)
  left: number; // not done because of the time budget
}

// Business-section extracts of fiscal year fy for the given corp codes, from the store, fetching what is missing
// until deadline (ms since epoch). Returns corp -> entry for what is available.
export async function bizExtracts(
  key: string,
  fy: number,
  corps: string[],
  deadline: number,
  retryFailed = false
): Promise<{ entries: Map<string, BizEntry>; report: CollectReport }> {
  const filings = new Map(await annualFilings(key, fy));
  // companies listed as "기타" now (delisted, merged, moved) are not in the KOSPI/KOSDAQ lists: ask DART for each of them
  const re = new RegExp(`사업보고서\\s*\\(\\s*${fy}\\.\\d{2}\\s*\\)`);
  await mapLimit(
    corps.filter((c) => !filings.has(c)),
    6,
    async (c) => {
      try {
        const obj = await dartJson("list.json", { corp_code: c, bgn_de: `${fy + 1}0101`, end_de: `${fy + 1}1231`, pblntf_ty: "A", page_count: "100" }, key);
        for (const r of (obj.list as Record<string, string>[] | undefined) ?? []) {
          if (!re.test(String(r.report_nm ?? ""))) continue;
          const prev = filings.get(c);
          if (prev && prev.date <= r.rcept_dt) continue;
          filings.set(c, { corp: c, name: r.corp_name, stock: String(r.stock_code ?? "").trim(), rcept: r.rcept_no, date: r.rcept_dt });
        }
      } catch {
        /* left without a filing */
      }
    }
  );
  const bucket = `dart/biz/${fy}`;
  const entries = new Map<string, BizEntry>();
  const report: CollectReport = { fy, wanted: corps.length, noFiling: [], stored: 0, fetched: 0, failed: 0, noSection: 0, left: 0 };
  const todo: AnnualFiling[] = [];
  for (const c of corps) {
    const f = filings.get(c);
    if (!f) {
      report.noFiling.push(c);
      continue;
    }
    const hit = await storeGet<BizEntry>(bucket, c);
    if (hit && hit.r === f.rcept && hit.v === BIZ_VERSION && !(retryFailed && hit.s === "fail")) {
      entries.set(c, hit);
      report.stored++;
      continue;
    }
    todo.push(f);
  }
  let quota = false;
  await mapLimit(todo, 6, async (f) => {
    if (quota || Date.now() > deadline) {
      report.left++;
      return;
    }
    try {
      const e = await fetchExtract(key, f);
      entries.set(f.corp, e);
      await storeSet(bucket, f.corp, e);
      report.fetched++;
    } catch {
      quota = true;
      report.left++;
    }
  });
  for (const e of entries.values()) {
    if (e.s === "fail") report.failed++;
    else if (e.s === "nosec") report.noSection++;
  }
  if (quota) throw Object.assign(new Error("DART 요청 한도 초과(020): 오늘은 더 받을 수 없습니다. 내일 이어서 실행하세요."), { report });
  return { entries, report };
}

// Theme of a company from one fiscal year's extract: "T:<id>", or null when no theme reaches the threshold.
export function themeOf(e: BizEntry | undefined, themes: Theme[] = THEMES): string | null {
  if (!e || !e.t) return null;
  const { id } = classify(e.t, themes);
  return id ? themeKey(id) : null;
}
