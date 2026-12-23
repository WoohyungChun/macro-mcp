// Macro series (FRED weekly, ECOS daily/monthly) kept on Vercel Blob and topped up with new observations.
//
// Why: the backtests used to fetch every macro series from FRED/ECOS from scratch on each call. Storing them
//  - keeps history that the source drops (FRED shows BAMLH0A0HYM2 only for a rolling ~3 years),
//  - keeps dated snapshots of the leading-index cycle (901Y067/I16E), which ECOS revises after release,
//  - lets a backtest run on stored data when FRED or ECOS is down.
//
// One bucket per series ("macro/<series>"), key "v1": { rows: [date, value][], from, checkedTo, fetchedAt }.
// Dates and values are stored exactly as the source returned them, so the backtests see the same rows as before.
//  - A request older than `from` fetches only the missing older part.
//  - A request past `checkedTo`, or touching the last `overlapDays` when the series was last refreshed more than
//    12 hours ago, refetches from `checkedTo - overlapDays` and replaces those rows (recent values get revised).
//  - Stored rows are never deleted, so values the source no longer serves stay. Writes are merged with the copy
//    another server instance may have saved meanwhile (store.ts storeSetMerged).
//  - "full" series (the leading index, which ECOS can rebase) are refetched whole when stale, never pieced together,
//    and each changed full download is also kept as a dated snapshot in "macro/<series>-vintages".
// Without BLOB_READ_WRITE_TOKEN this falls back to fetching from the source, as before.
import { ecosSearch } from "@/lib/ecos";
import { fredObservations } from "@/lib/fred";
import { storeEnabled, storeGet, storeSet, storeSetMerged } from "./store";

export type Row = [string, string];
export interface StoredSeries {
  rows: Row[];
  from: string; // YYYYMMDD: requests from this date on are covered
  checkedTo: string; // YYYYMMDD: last end date fetched from the source
  fetchedAt: number; // ms of the last fetch that reached the source's latest data
}
export interface SeriesSpec {
  id: string; // bucket name part, e.g. "FRED-DGS10"
  label: string; // for tool output
  key: (d: string) => string; // a row date -> YYYYMMDD for comparisons
  overlapDays: number;
  full?: boolean;
  fetch: (start: string, end: string) => Promise<Row[]>; // YYYYMMDD bounds, inclusive
}
export interface SyncResult {
  stored: StoredSeries;
  changed: boolean;
  fromStore: number; // rows returned that came from the store unchanged
  fetched: number; // rows downloaded this call
  error?: string; // the source failed and stored rows were used instead
}

const STALE_MS = 12 * 3600e3;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
export function shift(d: string, days: number): string {
  return ymd(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + days * 86400e3);
}
export const kstToday = (now = Date.now()) => ymd(now + 9 * 3600e3);

// Fresh rows replace stored rows of the same date; stored rows the source no longer returns are kept (never deleted).
function merge(spec: SeriesSpec, old: Row[], fresh: Row[]): Row[] {
  const m = new Map<string, Row>();
  for (const r of old) m.set(r[0], r);
  for (const r of fresh) m.set(r[0], r);
  return [...m.values()].sort((x, y) => (spec.key(x[0]) < spec.key(y[0]) ? -1 : spec.key(x[0]) > spec.key(y[0]) ? 1 : 0));
}

// Pure part: bring `stored` up to date for [start, end] using `spec.fetch`. Exported for tests.
export async function syncSeries(spec: SeriesSpec, stored: StoredSeries | undefined, start: string, end: string, now = Date.now()): Promise<SyncResult> {
  const endEff = end > kstToday(now) ? kstToday(now) : end;
  let fetched = 0;
  if (!stored) {
    const rows = await spec.fetch(start, endEff);
    return { stored: { rows, from: start, checkedTo: endEff, fetchedAt: now }, changed: true, fromStore: 0, fetched: rows.length };
  }
  let s: StoredSeries = { ...stored, rows: stored.rows };
  let changed = false;
  const stale = now - s.fetchedAt > STALE_MS;
  const needOlder = start < s.from;
  const needTail = endEff > s.checkedTo || (stale && endEff >= shift(s.checkedTo, -spec.overlapDays));
  try {
    if (spec.full && (needOlder || needTail)) {
      const a = needOlder ? start : s.from;
      const rows = await spec.fetch(a, endEff > s.checkedTo ? endEff : s.checkedTo);
      fetched += rows.length;
      s = { rows: merge(spec, s.rows, rows), from: a, checkedTo: endEff > s.checkedTo ? endEff : s.checkedTo, fetchedAt: now };
      changed = true;
    } else {
      if (needOlder) {
        const b = shift(s.from, -1);
        const rows = await spec.fetch(start, b);
        fetched += rows.length;
        s = { ...s, rows: merge(spec, s.rows, rows), from: start };
        changed = true;
      }
      if (needTail) {
        const a = shift(s.checkedTo, -spec.overlapDays);
        const b = endEff > s.checkedTo ? endEff : s.checkedTo;
        const rows = await spec.fetch(a, b);
        fetched += rows.length;
        s = { ...s, rows: merge(spec, s.rows, rows), checkedTo: b, fetchedAt: now };
        changed = true;
      }
    }
  } catch (e) {
    // the source failed: answer from what is stored (only if it covers the request), keep the store unchanged
    if (needOlder || endEff > stored.checkedTo) throw e;
    return { stored, changed: false, fromStore: stored.rows.length, fetched: 0, error: e instanceof Error ? e.message : String(e) };
  }
  const inRange = s.rows.filter((r) => spec.key(r[0]) >= start && spec.key(r[0]) <= end).length;
  return { stored: s, changed, fromStore: Math.max(0, inRange - fetched), fetched };
}

// Two copies of one series (another server instance may have written meanwhile): keep every row of both, the more
// recently fetched copy wins on dates both have, and the covered range is the union.
export function mergeStored(spec: { key: (d: string) => string }, remote: StoredSeries, local: StoredSeries): StoredSeries {
  const [older, newer] = remote.fetchedAt > local.fetchedAt ? [local, remote] : [remote, local];
  const m = new Map<string, Row>();
  for (const r of older.rows) m.set(r[0], r);
  for (const r of newer.rows) m.set(r[0], r);
  const rows = [...m.values()].sort((x, y) => (spec.key(x[0]) < spec.key(y[0]) ? -1 : spec.key(x[0]) > spec.key(y[0]) ? 1 : 0));
  // the covered range is claimed as one stretch only if the two ranges overlap or touch; otherwise the newer copy's range
  const joined = !(remote.checkedTo < shift(local.from, -1) || local.checkedTo < shift(remote.from, -1));
  return {
    rows,
    from: joined ? (remote.from < local.from ? remote.from : local.from) : newer.from,
    checkedTo: joined ? (remote.checkedTo > local.checkedTo ? remote.checkedTo : local.checkedTo) : newer.checkedTo,
    fetchedAt: Math.max(remote.fetchedAt, local.fetchedAt),
  };
}

// ---------- per-run statistics for tool output
export const macroStoreStats = { series: new Map<string, { label: string; fromStore: number; fetched: number; error?: string }>(), vintages: 0 };
export function resetMacroStoreStats() {
  macroStoreStats.series.clear();
  macroStoreStats.vintages = 0;
}
export function macroStoreNote(): string | null {
  if (!macroStoreStats.series.size) return null;
  if (!storeEnabled()) return "매크로 자료: 저장소 없이 원천(FRED·ECOS)에서 받음";
  const parts = [...macroStoreStats.series.values()].map((x) => `${x.label} 저장분 ${x.fromStore}·새로 ${x.fetched}${x.error ? "(원천 오류, 저장분 사용)" : ""}`);
  return `매크로 자료(저장소): ${parts.join(" · ")}${macroStoreStats.vintages ? ` · 경기선행지수 시점별 사본 ${macroStoreStats.vintages}건 추가` : ""}`;
}

// Syncs of one series run one after another within an instance, so parallel callers never overwrite each other's rows.
const locks = new Map<string, Promise<unknown>>();

export async function getRows(spec: SeriesSpec, start: string, end: string): Promise<Row[]> {
  const pick = (rows: Row[]) => rows.filter((r) => spec.key(r[0]) >= start && spec.key(r[0]) <= end);
  if (!storeEnabled()) {
    const rows = await spec.fetch(start, end > kstToday() ? kstToday() : end);
    const st = macroStoreStats.series.get(spec.id) ?? { label: spec.label, fromStore: 0, fetched: 0 };
    st.fetched += rows.length;
    macroStoreStats.series.set(spec.id, st);
    return pick(rows);
  }
  const bucketName = `macro/${spec.id}`;
  const prevLock = locks.get(spec.id) ?? Promise.resolve();
  const p = prevLock.catch(() => undefined).then(async () => {
    const prev = await storeGet<StoredSeries>(bucketName, "v1");
    const r = await syncSeries(spec, prev, start, end);
    if (r.changed) {
      await storeSetMerged(bucketName, "v1", r.stored, (remote, local) => mergeStored(spec, remote as StoredSeries, local as StoredSeries));
      if (spec.full) await keepVintage(spec, r.stored.rows);
    }
    const st = macroStoreStats.series.get(spec.id) ?? { label: spec.label, fromStore: 0, fetched: 0 };
    st.fromStore += r.fromStore;
    st.fetched += r.fetched;
    if (r.error) st.error = r.error;
    macroStoreStats.series.set(spec.id, st);
    return r.stored;
  });
  locks.set(spec.id, p);
  return pick((await p).rows);
}

// Dated copies of a revised series: added only when the download differs from the latest copy.
async function keepVintage(spec: SeriesSpec, rows: Row[]) {
  const name = `macro/${spec.id}-vintages`;
  const idx = (await storeGet<string[]>(name, "index")) ?? [];
  const last = idx.length ? await storeGet<Row[]>(name, idx[idx.length - 1]) : undefined;
  if (last && JSON.stringify(last) === JSON.stringify(rows)) return;
  const key = kstToday();
  await storeSet(name, key, rows);
  if (!idx.includes(key))
    await storeSetMerged(name, "index", [...idx, key], (remote, local) => [...new Set([...(remote as string[]), ...(local as string[])])].sort());
  macroStoreStats.vintages++;
}

// ---------- the series the backtests use
const isoDate = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

function fredWeeklySpec(key: string, id: string): SeriesSpec {
  return {
    id: `FRED-${id}`,
    label: id,
    key: (d) => d.replace(/-/g, ""),
    overlapDays: 35,
    fetch: async (a, b) =>
      (await fredObservations(key, id, { start: isoDate(a), end: isoDate(b), frequency: "w", sort: "asc", limit: 100000 })).map((o) => [o.date, o.value] as Row),
  };
}

function ecosDailySpec(key: string, stat: string, item: string, label: string): SeriesSpec {
  return {
    id: `ECOS-${stat}-${item}`,
    label,
    key: (d) => d,
    overlapDays: 10,
    fetch: async (a, b) => {
      const chunks: [string, string][] = [];
      for (let y = +a.slice(0, 4); y <= +b.slice(0, 4); y += 3) {
        const s = y === +a.slice(0, 4) ? a : `${y}0101`;
        const e = `${Math.min(y + 2, +b.slice(0, 4))}1231`;
        chunks.push([s, e > b ? b : e]);
      }
      const parts = await Promise.all(chunks.map(([s, e]) => ecosSearch(key, stat, "D", s, e, [item], 1200)));
      return parts.flat().filter((r) => r.TIME && r.DATA_VALUE).map((r) => [String(r.TIME), String(r.DATA_VALUE)] as Row);
    },
  };
}

function ecosMonthlySpec(key: string, stat: string, item: string, label: string): SeriesSpec {
  return {
    id: `ECOS-${stat}-${item}`,
    label,
    key: (d) => `${d}01`,
    overlapDays: 400,
    full: true,
    fetch: async (a, b) =>
      (await ecosSearch(key, stat, "M", a.slice(0, 6), b.slice(0, 6), [item], 2000))
        .filter((r) => r.TIME && r.DATA_VALUE)
        .map((r) => [String(r.TIME), String(r.DATA_VALUE)] as Row),
  };
}

// FRED weekly observations, same shape as fredObservations(..., frequency "w", sort "asc"). Dates YYYYMMDD.
export async function macroFredWeekly(key: string, id: string, start: string, end: string) {
  return (await getRows(fredWeeklySpec(key, id), start, end)).map(([date, value]) => ({ date, value }));
}
// ECOS daily rows, same shape as ecosSearch (TIME, DATA_VALUE). Dates YYYYMMDD.
export async function macroEcosDaily(key: string, stat: string, item: string, label: string, start: string, end: string) {
  return (await getRows(ecosDailySpec(key, stat, item, label), start, end)).map(([TIME, DATA_VALUE]) => ({ TIME, DATA_VALUE }));
}
// ECOS monthly rows for the months of [start, end] (YYYYMMDD bounds).
export async function macroEcosMonthly(key: string, stat: string, item: string, label: string, start: string, end: string) {
  const s = `${start.slice(0, 6)}01`;
  const e = `${end.slice(0, 6)}31`;
  return (await getRows(ecosMonthlySpec(key, stat, item, label), s, e)).map(([TIME, DATA_VALUE]) => ({ TIME, DATA_VALUE }));
}
