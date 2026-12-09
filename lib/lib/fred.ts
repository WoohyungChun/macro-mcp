import { fetchJson } from "./http";

const BASE = "https://api.stlouisfed.org/fred";

export interface FredObservation {
  date: string;
  value: string;
}

export interface FredSeries {
  id: string;
  title: string;
  frequency_short?: string;
  units_short?: string;
  seasonal_adjustment_short?: string;
  observation_start?: string;
  observation_end?: string;
  last_updated?: string;
  popularity?: number;
}

function check(json: unknown, label: string): Record<string, unknown> {
  const obj = (json ?? {}) as Record<string, unknown>;
  if (obj.error_code || obj.error_message) {
    throw new Error(`FRED ${label}: ${String(obj.error_message ?? obj.error_code)}`);
  }
  return obj;
}

function url(path: string, key: string, params: Record<string, string | undefined>): string {
  const u = new URL(`${BASE}/${path}`);
  u.searchParams.set("api_key", key);
  u.searchParams.set("file_type", "json");
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

export async function fredObservations(
  key: string,
  seriesId: string,
  opts: {
    start?: string;
    end?: string;
    units?: string;
    frequency?: string;
    limit?: number;
    sort?: "asc" | "desc";
  } = {}
): Promise<FredObservation[]> {
  const json = await fetchJson(
    url("series/observations", key, {
      series_id: seriesId,
      observation_start: opts.start,
      observation_end: opts.end,
      units: opts.units,
      frequency: opts.frequency,
      limit: opts.limit ? String(opts.limit) : undefined,
      sort_order: opts.sort ?? "desc",
    }),
    "FRED observations"
  );
  const obj = check(json, "observations");
  const obs = (obj.observations as FredObservation[] | undefined) ?? [];
  return obs.filter((o) => o.value !== ".");
}

export async function fredSeriesInfo(key: string, seriesId: string): Promise<FredSeries | null> {
  const obj = check(await fetchJson(url("series", key, { series_id: seriesId }), "FRED series"), "series");
  const list = (obj.seriess as FredSeries[] | undefined) ?? [];
  return list[0] ?? null;
}

export async function fredSearch(key: string, text: string, limit = 15): Promise<FredSeries[]> {
  const obj = check(
    await fetchJson(
      url("series/search", key, {
        search_text: text,
        limit: String(limit),
        order_by: "popularity",
        sort_order: "desc",
      }),
      "FRED search"
    ),
    "search"
  );
  return (obj.seriess as FredSeries[] | undefined) ?? [];
}

// Core US macro series for the dashboard.
export const FRED_CORE: { id: string; label: string; units?: string }[] = [
  { id: "DFF", label: "미국 연방기금 실효금리 (%)" },
  { id: "DGS2", label: "미국 국채 2년 (%)" },
  { id: "DGS10", label: "미국 국채 10년 (%)" },
  { id: "T10Y2Y", label: "미국 장단기 금리차 10년-2년 (%p)" },
  { id: "CPIAUCSL", label: "미국 CPI 전년비 (%)", units: "pc1" },
  { id: "PCEPILFE", label: "미국 근원 PCE 전년비 (%)", units: "pc1" },
  { id: "UNRATE", label: "미국 실업률 (%)" },
  { id: "DTWEXBGS", label: "달러 지수 (광의, 2006=100)" },
  { id: "BAMLH0A0HYM2", label: "미국 하이일드 스프레드 (%p)" },
];
