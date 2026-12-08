import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { keyStatus, resolveEcosKey, resolveFredKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { ECOS_PRESETS, ecosPeriod, ecosSearch } from "@/lib/ecos";
import { FRED_CORE, fredObservations } from "@/lib/fred";

interface Pt {
  t: Date;
  label: string;
  v: number;
}

interface Line {
  name: string;
  latest?: Pt;
  m1?: Pt;
  y1?: Pt;
  error?: string;
}

const DAY = 86400000;

function ecosTime(t: string): Date {
  if (t.length === 8) return new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8)));
  return new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, 1));
}

function atOrBefore(pts: Pt[], when: number): Pt | undefined {
  let hit: Pt | undefined;
  for (const p of pts) if (p.t.getTime() <= when) hit = p;
  return hit;
}

function summarize(name: string, pts: Pt[]): Line {
  if (!pts.length) return { name, error: "데이터 없음" };
  const latest = pts[pts.length - 1];
  return {
    name,
    latest,
    m1: atOrBefore(pts, latest.t.getTime() - 28 * DAY),
    y1: atOrBefore(pts, latest.t.getTime() - 360 * DAY),
  };
}

const fmt = (n?: number) => (n === undefined ? null : Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2));

async function ecosPoints(key: string, preset: keyof typeof ECOS_PRESETS): Promise<Pt[]> {
  const p = ECOS_PRESETS[preset];
  const back = p.cycle === "D" ? 400 : 26;
  const rows = await ecosSearch(key, p.stat, p.cycle, ecosPeriod(p.cycle, back), ecosPeriod(p.cycle, 0), [p.item]);
  return rows
    .filter((r) => r.DATA_VALUE !== null && r.DATA_VALUE !== undefined && r.DATA_VALUE !== "")
    .map((r) => ({ t: ecosTime(String(r.TIME)), label: String(r.TIME), v: Number(r.DATA_VALUE) }))
    .filter((x) => Number.isFinite(x.v));
}

function yoy(pts: Pt[]): Pt[] {
  const byLabel = new Map(pts.map((p) => [p.label, p.v]));
  const out: Pt[] = [];
  for (const p of pts) {
    const prev = byLabel.get(String(Number(p.label.slice(0, 4)) - 1) + p.label.slice(4));
    if (prev) out.push({ ...p, v: (p.v / prev - 1) * 100 });
  }
  return out;
}

async function fredPoints(key: string, id: string, units?: string): Promise<Pt[]> {
  const start = new Date(Date.now() - 420 * DAY).toISOString().slice(0, 10);
  const obs = await fredObservations(key, id, { start, units, sort: "asc" });
  return obs
    .map((o) => ({ t: new Date(o.date + "T00:00:00Z"), label: o.date, v: Number(o.value) }))
    .filter((x) => Number.isFinite(x.v));
}

export function registerDashboardTools(server: McpServer) {
  server.registerTool(
    "macro_dashboard",
    {
      title: "한미 매크로 대시보드 (KR + US snapshot)",
      description: `One-call macro snapshot for a Korean equity investor: latest value, 1 month ago, 1 year ago.
Korea (ECOS): base rate, KTB 3y/10y, USD/KRW, CPI YoY.
US (FRED): fed funds, UST 2y/10y, 10y-2y spread, CPI YoY, core PCE YoY, unemployment, broad dollar index, high-yield spread.
Also computes the Korea–US policy rate gap and 10y yield gap.
Use this first for a weekly macro briefing; drill down with ecos_get_series / fred_get_series.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const status = keyStatus();
        if (!status.ecos && !status.fred) {
          return textResult("ECOS와 FRED 키가 모두 없습니다. 커넥터 URL에 ?ecos_key=...&fred_key=... 를 붙여 주세요.");
        }
        const notes: string[] = [];

        const krJobs: [string, () => Promise<Pt[]>][] = status.ecos
          ? [
              ["한국 기준금리 (%)", () => ecosPoints(resolveEcosKey(), "base_rate")],
              ["국고채 3년 (%)", () => ecosPoints(resolveEcosKey(), "ktb_3y")],
              ["국고채 10년 (%)", () => ecosPoints(resolveEcosKey(), "ktb_10y")],
              ["원/달러 환율 (원)", () => ecosPoints(resolveEcosKey(), "usdkrw")],
              ["한국 CPI 전년비 (%)", async () => yoy(await ecosPoints(resolveEcosKey(), "cpi"))],
            ]
          : [];
        if (!status.ecos) notes.push("ECOS 키가 없어 한국 지표를 건너뛰었습니다 (&ecos_key=).");

        const usJobs: [string, () => Promise<Pt[]>][] = status.fred
          ? FRED_CORE.map((c) => [c.label, () => fredPoints(resolveFredKey(), c.id, c.units)] as [string, () => Promise<Pt[]>])
          : [];
        if (!status.fred) notes.push("FRED 키가 없어 미국 지표를 건너뛰었습니다 (&fred_key=).");

        const run = async (jobs: [string, () => Promise<Pt[]>][]) =>
          Promise.all(
            jobs.map(async ([name, fn]) => {
              try {
                return { line: summarize(name, await fn()) };
              } catch (e) {
                return { line: { name, error: e instanceof Error ? e.message : String(e) } as Line };
              }
            })
          );

        const [kr, us] = await Promise.all([run(krJobs), run(usJobs)]);
        const rowsOf = (lines: { line: Line }[]) =>
          lines.map(({ line: l }) =>
            l.error
              ? [l.name, `오류: ${l.error}`, null, null, null, null]
              : [
                  l.name,
                  fmt(l.latest?.v),
                  l.latest?.label,
                  fmt(l.m1?.v),
                  fmt(l.y1?.v),
                  l.latest && l.m1 ? (l.latest.v - l.m1.v >= 0 ? "+" : "") + fmt(l.latest.v - l.m1.v) : null,
                ]
          );
        const headers = ["지표", "최신", "기준일", "1개월 전", "1년 전", "1개월 변화"];

        const parts = ["## 한미 매크로 대시보드"];
        if (kr.length) parts.push("### 한국 (한국은행 ECOS)", mdTable(headers, rowsOf(kr)));
        if (us.length) parts.push("### 미국 (FRED)", mdTable(headers, rowsOf(us)));

        const get = (lines: { line: Line }[], prefix: string) => lines.find((x) => x.line.name.startsWith(prefix))?.line.latest?.v;
        const krBase = get(kr, "한국 기준금리");
        const usFf = get(us, "미국 연방기금");
        const kr10 = get(kr, "국고채 10년");
        const us10 = get(us, "미국 국채 10년");
        const gaps: string[] = [];
        if (krBase !== undefined && usFf !== undefined) gaps.push(`- 한미 정책금리 차(한국-미국): ${fmt(krBase - usFf)}%p`);
        if (kr10 !== undefined && us10 !== undefined) gaps.push(`- 한미 10년물 금리 차(한국-미국): ${fmt(kr10 - us10)}%p`);
        if (gaps.length) parts.push("### 금리 차", gaps.join("\n"));
        if (notes.length) parts.push(notes.map((n) => `> ${n}`).join("\n"));
        parts.push("출처: 한국은행 ECOS, FRED (Federal Reserve Bank of St. Louis). 일별 지표의 '1개월 전'은 28일 이전 가장 가까운 관측값입니다.");
        return textResult(parts.join("\n\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
