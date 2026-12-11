// Persistent cache on Vercel Blob for data that no longer changes (past daily prices, past filing lists,
// filed financial statements, filing texts). Without BLOB_READ_WRITE_TOKEN everything here is a no-op and the
// backtest fetches from the sources as before.
//
// Data is kept in "buckets": one gzipped JSON object per blob, holding many entries (for example one month of
// daily prices, or every filing list of one backtest window). A run loads each bucket it touches once, adds the
// entries it had to fetch, and writes the changed buckets back at the end (flush). Few blobs and few writes keep
// the Blob operation count low.
import { list, put } from "@vercel/blob";
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";

const PREFIX = "macro-mcp/v1/";
const token = () => process.env.BLOB_READ_WRITE_TOKEN;
export const storeEnabled = () => !!token();

type Bucket = { data: Record<string, unknown>; dirty: boolean; added: number };
const buckets = new Map<string, Promise<Bucket>>();
let urls: Promise<Map<string, string>> | null = null;
let urlsAt = 0;
export const storeStats = { bucketsRead: 0, hits: 0, misses: 0, written: 0, writeErrors: 0, lastError: "" };
export function resetStoreStats() {
  Object.assign(storeStats, { bucketsRead: 0, hits: 0, misses: 0, written: 0, writeErrors: 0, lastError: "" });
}

// pathname -> URL of every blob under PREFIX (one or a few list calls per server instance, refreshed every 10 minutes)
function blobUrls(): Promise<Map<string, string>> {
  if (urls && Date.now() - urlsAt < 600e3) return urls;
  urlsAt = Date.now();
  urls = (async () => {
    const m = new Map<string, string>();
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await list({ prefix: PREFIX, cursor, limit: 1000, token: token() });
      for (const b of r.blobs) m.set(b.pathname, b.url);
      if (!r.hasMore || !r.cursor) break;
      cursor = r.cursor;
    }
    return m;
  })().catch((e) => {
    storeStats.lastError = `목록 조회 실패: ${e instanceof Error ? e.message : String(e)}`;
    urls = null;
    return new Map<string, string>();
  });
  return urls;
}

function bucket(name: string): Promise<Bucket> {
  let b = buckets.get(name);
  if (b) return b;
  b = (async () => {
    const path = `${PREFIX}${name}.json.gz`;
    const url = (await blobUrls()).get(path);
    if (!url) return { data: {}, dirty: false, added: 0 };
    try {
      const res = await fetch(`${url}?v=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(30000) });
      if (!res.ok) return { data: {}, dirty: false, added: 0 };
      const buf = new Uint8Array(await res.arrayBuffer());
      storeStats.bucketsRead++;
      return { data: JSON.parse(strFromU8(gunzipSync(buf))) as Record<string, unknown>, dirty: false, added: 0 };
    } catch (e) {
      storeStats.lastError = `읽기 실패 ${name}: ${e instanceof Error ? e.message : String(e)}`;
      return { data: {}, dirty: false, added: 0 };
    }
  })();
  buckets.set(name, b);
  return b;
}

export async function storeGet<T>(name: string, key: string): Promise<T | undefined> {
  if (!storeEnabled()) return undefined;
  const b = await bucket(name);
  const v = b.data[key] as T | undefined;
  if (v === undefined) storeStats.misses++;
  else storeStats.hits++;
  return v;
}

export async function storeSet(name: string, key: string, value: unknown): Promise<void> {
  if (!storeEnabled()) return;
  const b = await bucket(name);
  b.data[key] = value;
  b.dirty = true;
  b.added++;
}

// Write every changed bucket. Call at the end of a tool run; gives up after maxMs (unwritten entries are fetched again next time).
export async function storeFlush(maxMs = 30000): Promise<void> {
  if (!storeEnabled()) return;
  const jobs: Promise<void>[] = [];
  for (const [name, p] of buckets) {
    jobs.push(
      (async () => {
        const b = await p;
        if (!b.dirty) return;
        try {
          const body = gzipSync(strToU8(JSON.stringify(b.data)), { level: 6 });
          await put(`${PREFIX}${name}.json.gz`, Buffer.from(body), {
            access: "public",
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: "application/gzip",
            cacheControlMaxAge: 60,
            token: token(),
          });
          b.dirty = false;
          b.added = 0;
          storeStats.written++;
        } catch (e) {
          storeStats.writeErrors++;
          storeStats.lastError = `저장 실패 ${name}: ${e instanceof Error ? e.message : String(e)}`;
        }
      })()
    );
  }
  await Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, maxMs))]);
  urls = null; // new blobs: list again next time
}

// Buckets stay in memory for the life of the server instance; drop them so a later run sees other instances' writes.
export function storeForget() {
  for (const [name, p] of buckets) void p.then((b) => !b.dirty && buckets.delete(name));
}

export const daysAgo = (yyyymmdd: string) =>
  (Date.now() - Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8))) / 86400000;
