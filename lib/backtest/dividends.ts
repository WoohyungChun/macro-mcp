// Cash dividends per share from annual reports (DART alotMatter.json, 사업보고서 "배당에 관한 사항").
//
// One annual report carries three fiscal years (this year, last year, the year before), each with the par value and the
// total cash dividend of that year. A split changes the par value and the dividend per share by the same factor, so
// years are compared as dividend per share / par value. A bonus issue leaves the par value alone and lowers the dividend
// per share although the company pays out as much as before: such a drop is reported as "unclear", never as a cut.
//
// DART answers with the newest version of a report. When that version was filed after the day of the decision, the
// original filing is looked up: filed before the day = usable but flagged "corrected later", otherwise not public yet.
import { mapLimit } from "@/lib/krx";
import { annualFilings, type AnnualFiling } from "./biz";
import { DART_STOPPED, dartJson } from "./dart";
import { daysAgo, storeGet, storeSet } from "./store";

export interface DivYear {
  dps: number | null; // cash dividend per common share, won (0 = none paid, null = not given)
  par: number | null; // par value, won (null = no par value or not given)
  total: number | null; // total cash dividend, million won
}
export interface DivEntry {
  r: string; // receipt number of the report version DART returned
  y: DivYear[]; // fiscal years FY, FY-1, FY-2
}
export type DivStatus = "keep" | "cut" | "none" | "unclear" | "missing";

type Row = Record<string, string>;
// "-" in a row that exists means nothing was paid; an empty cell or text that is not a number is unknown.
function num(v: unknown): number | null {
  const s = String(v ?? "").replace(/[,\s]/g, "");
  if (s === "") return null;
  if (s === "-") return 0;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
}

export function parseDividends(rows: Row[]): DivEntry | null {
  if (!rows.length) return null;
  const name = (r: Row) => String(r.se ?? "").replace(/\s/g, "");
  const kind = (r: Row) => String(r.stock_knd ?? "").replace(/\s/g, "");
  const dpsRows = rows.filter((r) => /^주당현금배당금/.test(name(r)));
  // the common-share row; when the kinds are not labelled, DART lists common shares first
  const dps = dpsRows.find((r) => /보통/.test(kind(r))) ?? dpsRows.find((r) => !/우선|종류/.test(kind(r)));
  if (!dps) return null;
  const par = rows.find((r) => /^주당액면가액/.test(name(r)));
  const total = rows.find((r) => /^현금배당금총액/.test(name(r)));
  const at = (["thstrm", "frmtrm", "lwfr"] as const).map((k) => {
    const p = par ? num(par[k]) : null;
    return { dps: num(dps[k]), par: p && p > 0 ? p : null, total: total ? num(total[k]) : null };
  });
  return { r: String(dps.rcept_no ?? ""), y: at };
}

// Years newest first. keep = paid in every year and never lowered from one year to the next.
export function dividendStatus(y: (DivYear | undefined)[]): DivStatus {
  if (!y.length || y.some((v) => !v || v.dps === null)) return "missing";
  const v = y as DivYear[];
  if (v.some((d) => d.dps === 0)) return "none";
  let unclear = false;
  for (let i = 0; i + 1 < v.length; i++) {
    const now = v[i], before = v[i + 1];
    const byPar = now.par !== null && before.par !== null;
    const a = (now.dps as number) / (byPar ? (now.par as number) : 1);
    const b = (before.dps as number) / (byPar ? (before.par as number) : 1);
    if (a >= b * 0.995) continue; // 0.5%: rounding after a split
    // A smaller amount per share while the company paid out at least as much: more shares, not a cut decision.
    // The same when a par value is missing, because a split cannot be ruled out then.
    if (!byPar || (now.total !== null && before.total !== null && before.total > 0 && now.total >= before.total * 0.995)) unclear = true;
    else return "cut";
  }
  return unclear ? "unclear" : "keep";
}

export interface DivPull {
  entries: Map<string, DivEntry>; // corp code -> report values
  noData: string[]; // DART has no dividend table for this report
  left: string[]; // not read: time budget or DART error
  stored: number;
  fetched: number;
}
// Dividend tables of fiscal year fy, from the store, fetching what is missing until the deadline (ms since epoch).
export async function pullDividends(key: string, fy: number, corps: string[], deadline: number): Promise<DivPull> {
  const bucket = `dart/div/${fy}`;
  const settled = daysAgo(`${fy + 1}0331`) > 90; // before that a report may still be missing or corrected
  const emptySettled = daysAgo(`${fy + 1}0331`) > 365;
  const out: DivPull = { entries: new Map(), noData: [], left: [], stored: 0, fetched: 0 };
  let quota: Error | null = null;
  await mapLimit(corps, 6, async (c) => {
    if (settled) {
      const hit = await storeGet<DivEntry | "none">(bucket, c);
      if (hit) {
        out.stored++;
        if (hit === "none") out.noData.push(c);
        else out.entries.set(c, hit);
        return;
      }
    }
    if (quota || Date.now() > deadline) {
      out.left.push(c);
      return;
    }
    try {
      const obj = await dartJson("alotMatter.json", { corp_code: c, bsns_year: String(fy), reprt_code: "11011" }, key);
      const st = String(obj.status ?? "");
      if (st !== "000" && st !== "013") throw new Error(`DART 응답 ${st}`);
      const e = parseDividends((obj.list as Row[] | undefined) ?? []);
      out.fetched++;
      if (e) {
        out.entries.set(c, e);
        if (settled) await storeSet(bucket, c, e);
      } else {
        out.noData.push(c);
        if (emptySettled) await storeSet(bucket, c, "none");
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      if (/인증 오류/.test(m)) throw e;
      if (/020/.test(m) || m === DART_STOPPED) quota = e as Error;
      out.left.push(c);
    }
  });
  return out;
}

export type Timing = "public" | "corrected" | "late" | "unknown";
// Was the report public before day d (YYYYMMDD)? A decision on the close of d uses filings dated before d.
export function reportTiming(e: DivEntry, original: AnnualFiling | undefined, d: string): Timing {
  const filed = e.r.slice(0, 8);
  if (/^\d{8}$/.test(filed) && filed < d) return "public";
  if (!original) return "unknown";
  return original.date < d ? "corrected" : "late";
}
export const originalReports = (key: string, fy: number) => annualFilings(key, fy);

// Annualized volatility of the last n daily changes ending at index t; null when over a fifth are missing.
export function volatility(px: (number | null)[], t: number, n: number): number | null {
  const r: number[] = [];
  for (let k = Math.max(1, t - n + 1); k <= t; k++) {
    const a = px[k - 1], b = px[k];
    if (a && b) r.push(b / a - 1);
  }
  if (r.length < Math.max(10, n * 0.8)) return null;
  const m = r.reduce((x, y) => x + y, 0) / r.length;
  return Math.sqrt(r.reduce((x, y) => x + (y - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(250);
}

// How close a group is to "the least volatile names": of the group's n members (with a volatility), how many are among
// the n least volatile of the whole universe, against the share n/N expected from a random pick.
export function lowVolOverlap(vol: Map<string, number>, group: string[]) {
  const all = [...vol.keys()].sort((a, b) => vol.get(a)! - vol.get(b)! || (a < b ? -1 : 1));
  const g = group.filter((c) => vol.has(c));
  const low = new Set(all.slice(0, g.length));
  const rank = new Map(all.map((c, i) => [c, all.length > 1 ? (100 * i) / (all.length - 1) : 50]));
  return {
    n: g.length,
    share: g.length ? (100 * g.filter((c) => low.has(c)).length) / g.length : NaN,
    chance: all.length ? (100 * g.length) / all.length : NaN,
    meanRank: g.length ? g.reduce((s, c) => s + rank.get(c)!, 0) / g.length : NaN, // 0 = calmest, 50 = average
  };
}
