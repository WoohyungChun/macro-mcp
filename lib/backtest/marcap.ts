// Daily prices and market caps from the public marcap dataset (github.com/FinanceData/marcap):
// one Parquet file per year (data/marcap-YYYY.parquet; older copies were gzip CSV) with every
// KOSPI / KOSDAQ / KONEX issue for every trading day since 1995.
// A whole year is one download, so a backtest needs 2–3 files instead of hundreds of KRX calls.
import { gunzipSync } from "fflate";
import { parquetReadObjects } from "hyparquet";

export type Market = "KOSPI" | "KOSDAQ";
export interface DaySnap {
  code: string[];
  name: string[];
  close: Float64Array;
  base: Float64Array; // reference price the day's change is measured from (close - change)
  cap: Float64Array;
  open?: Float64Array; // opening price (KRX TDD_OPNPRC, 공공데이터포털 mkp), when the source gives it
}
export interface MarcapYear {
  days: Map<string, DaySnap>; // key "KOSPI:20240102"
  first: string;
  last: string;
  url: string;
}

const REPO = "FinanceData/marcap";
const UA = { "User-Agent": "macro-mcp-backtest" };
let listing: Promise<Record<number, { name: string; url: string }>> | null = null;
export let marcapLastError = "";
const years = new Map<number, Promise<MarcapYear | null>>();

let listStatus = "";
async function listFiles(): Promise<Record<number, { name: string; url: string }>> {
  const out: Record<number, { name: string; url: string }> = {};
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/contents/data`, { headers: { ...UA, Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(15000) });
    listStatus = `목록 API HTTP ${res.status}`;
    if (res.ok) {
      const arr = (await res.json()) as { name: string; download_url: string | null }[];
      for (const f of arr) {
        const m = /(\d{4})/.exec(f.name);
        if (m && /\.(parquet|csv(\.gz)?)$/.test(f.name) && f.download_url && !(out[+m[1]]?.name.endsWith(".parquet")))
          out[+m[1]] = { name: f.name, url: f.download_url };
      }
    }
  } catch (e) {
    listStatus = `목록 API ${e instanceof Error ? e.message : "오류"}`;
  }
  return out;
}

async function download(year: number): Promise<{ bytes: Uint8Array; url: string } | null> {
  listing ??= listFiles();
  const files = await listing;
  const names = files[year] ? [files[year].name] : [`marcap-${year}.parquet`, `marcap-${year}.csv.gz`];
  const urls = [
    files[year]?.url,
    ...names.flatMap((name) =>
      ["master", "main"].flatMap((br) => [
        `https://github.com/${REPO}/raw/${br}/data/${name}`, // follows redirects, handles Git LFS
        `https://raw.githubusercontent.com/${REPO}/${br}/data/${name}`,
        `https://media.githubusercontent.com/media/${REPO}/${br}/data/${name}`,
      ])
    ),
  ].filter((u): u is string => !!u);
  const errs: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) });
      if (!res.ok) {
        errs.push(`${url.replace("https://", "").split("/").slice(0, 1)[0]}…/${url.split("/").slice(-3).join("/")} HTTP ${res.status}`);
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      // A Git LFS pointer is a short text file, not the data: try the next address.
      if (bytes.length < 1024 && new TextDecoder().decode(bytes).startsWith("version https://git-lfs")) continue;
      return { bytes, url };
    } catch (e) {
      errs.push(`${url.split("/").slice(-1)[0]} ${e instanceof Error ? e.message : "오류"}`);
    }
  }
  marcapLastError = `${year}년 파일을 받지 못함 (${listStatus}; ${errs.slice(0, 6).join("; ")})`;
  return null;
}

function splitCsv(line: string): string[] {
  if (!line.includes('"')) return line.split(",");
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function parse(text: string, url: string): MarcapYear {
  const lines = text.split(/\r?\n/);
  const head = splitCsv(lines[0]).map((h) => h.trim());
  const col = (n: string) => head.indexOf(n);
  const iDate = col("Date");
  const iCode = col("Code");
  const iName = col("Name");
  const iClose = col("Close");
  const iChg = col("Changes");
  const iCap = col("Marcap");
  const iMkt = col("MarketId");
  const iMktName = col("Market");
  if (iDate < 0 || iCode < 0 || iClose < 0 || iCap < 0 || (iMkt < 0 && iMktName < 0))
    throw new Error(`marcap 파일 형식을 알 수 없습니다 (열: ${head.join(",")})`);
  type Acc = { code: string[]; name: string[]; close: number[]; base: number[]; cap: number[] };
  const acc = new Map<string, Acc>();
  let first = "99999999";
  let last = "00000000";
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line) continue;
    const f = splitCsv(line);
    const mk = iMkt >= 0 ? f[iMkt] : "";
    const mn = iMktName >= 0 ? f[iMktName] : "";
    const market: Market | null = mk === "STK" || mn === "KOSPI" ? "KOSPI" : mk === "KSQ" || mn === "KOSDAQ" || mn === "KOSDAQ GLOBAL" ? "KOSDAQ" : null;
    if (!market) continue;
    const date = f[iDate].slice(0, 10).replace(/-/g, "");
    if (date.length !== 8) continue;
    if (date < first) first = date;
    if (date > last) last = date;
    const key = `${market}:${date}`;
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { code: [], name: [], close: [], base: [], cap: [] }));
    const close = Number(f[iClose]);
    const chg = iChg >= 0 ? Number(f[iChg]) : NaN;
    a.code.push(f[iCode].trim().padStart(6, "0"));
    a.name.push(iName >= 0 ? f[iName] : "");
    a.close.push(close > 0 ? close : NaN);
    a.base.push(close > 0 && Number.isFinite(chg) && close - chg > 0 ? close - chg : NaN);
    a.cap.push(Number(f[iCap]));
  }
  const days = new Map<string, DaySnap>();
  for (const [k, a] of acc)
    days.set(k, { code: a.code, name: a.name, close: Float64Array.from(a.close), base: Float64Array.from(a.base), cap: Float64Array.from(a.cap) });
  return { days, first, last, url };
}

const toYmd = (v: unknown): string => {
  if (v instanceof Date) return v.toISOString().slice(0, 10).replace(/-/g, "");
  if (typeof v === "bigint") {
    // nanoseconds or microseconds since the epoch
    const n = Number(v);
    const ms = n > 1e17 ? n / 1e6 : n > 1e14 ? n / 1e3 : n;
    return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
  }
  if (typeof v === "number") return new Date(v > 1e14 ? v / 1e3 : v).toISOString().slice(0, 10).replace(/-/g, "");
  return String(v ?? "").slice(0, 10).replace(/-/g, "");
};
const num = (v: unknown) => (typeof v === "bigint" ? Number(v) : Number(v));

async function parseParquet(buf: ArrayBuffer, url: string): Promise<MarcapYear> {
  const want = ["Date", "Code", "Name", "Close", "Changes", "Marcap", "MarketId", "Market"];
  let rows: Record<string, unknown>[];
  try {
    rows = (await parquetReadObjects({ file: buf, columns: want })) as Record<string, unknown>[];
  } catch {
    rows = (await parquetReadObjects({ file: buf })) as Record<string, unknown>[];
  }
  type Acc = { code: string[]; name: string[]; close: number[]; base: number[]; cap: number[] };
  const acc = new Map<string, Acc>();
  let first = "99999999";
  let last = "00000000";
  for (const r of rows) {
    const mk = String(r.MarketId ?? "");
    const mn = String(r.Market ?? "");
    const market: Market | null = mk === "STK" || mn === "KOSPI" ? "KOSPI" : mk === "KSQ" || mn.startsWith("KOSDAQ") ? "KOSDAQ" : null;
    if (!market) continue;
    const date = toYmd(r.Date);
    if (date.length !== 8) continue;
    if (date < first) first = date;
    if (date > last) last = date;
    const key = `${market}:${date}`;
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { code: [], name: [], close: [], base: [], cap: [] }));
    const close = num(r.Close);
    const chg = num(r.Changes);
    a.code.push(String(r.Code ?? "").trim().padStart(6, "0"));
    a.name.push(String(r.Name ?? ""));
    a.close.push(close > 0 ? close : NaN);
    a.base.push(close > 0 && Number.isFinite(chg) && close - chg > 0 ? close - chg : NaN);
    a.cap.push(num(r.Marcap));
  }
  if (!acc.size) throw new Error(`marcap 파일에서 KOSPI·KOSDAQ 행을 찾지 못했습니다 (열: ${Object.keys(rows[0] ?? {}).join(",")})`);
  const days = new Map<string, DaySnap>();
  for (const [k, a] of acc)
    days.set(k, { code: a.code, name: a.name, close: Float64Array.from(a.close), base: Float64Array.from(a.base), cap: Float64Array.from(a.cap) });
  return { days, first, last, url };
}

export function marcapYear(year: number): Promise<MarcapYear | null> {
  let p = years.get(year);
  if (!p) {
    p = (async () => {
      const got = await download(year);
      if (!got) return null;
      const b = got.bytes;
      // Parquet files start with "PAR1"
      if (b[0] === 0x50 && b[1] === 0x41 && b[2] === 0x52 && b[3] === 0x31)
        return parseParquet(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, got.url);
      const raw = b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b;
      return parse(new TextDecoder().decode(raw), got.url);
    })()
      .catch((e) => {
        marcapLastError = `${year}년 파일 해석 실패: ${e instanceof Error ? e.message : String(e)}`;
        return null;
      })
      .then((v) => {
        if (!v) years.delete(year); // let a later run try again
        return v;
      });
    years.set(year, p);
    // Keep at most four years in memory per server instance.
    if (years.size > 4) years.delete(years.keys().next().value as number);
  }
  return p;
}

// The snapshot for one market and day, "holiday" when the dataset covers the date but has no rows,
// or "missing" when the date lies after the dataset's last day (or the year could not be loaded).
export async function marcapDay(market: Market, date: string): Promise<DaySnap | "holiday" | "missing"> {
  const y = await marcapYear(+date.slice(0, 4));
  if (!y) return "missing";
  const s = y.days.get(`${market}:${date}`);
  if (s) return s;
  return date >= y.first && date <= y.last ? "holiday" : "missing";
}
