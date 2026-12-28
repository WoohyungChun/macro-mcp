import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveEcosKey, resolveFredKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { mapLimit } from "@/lib/krx";
import { runBacktest } from "@/lib/backtest/engine";
import { isAdjustment, isReopening } from "@/lib/backtest/reopen";
import { buildInput, macroCoverageNote, daySnap, sectorLabel, shiftDays, weekdays } from "@/lib/backtest/data";
import { resetStoreStats, storeFlush, storeForget } from "@/lib/backtest/store";
import { macroStoreNote, resetMacroStoreStats } from "@/lib/backtest/macrostore";
import { kricsLabel } from "@/lib/backtest/krics";

// Groups of target names whose 60-day daily returns correlate at or above `th` (linked pairs, union-find).
// Reported only: the trading rule is the 0.85 pairwise filter inside the engine.
function corrClusters(px: Record<string, (number | null)[]>, j: number, codes: string[], th = 0.6, n = 60) {
  const ret = (c: string) => {
    const a = px[c] ?? [];
    const r: (number | null)[] = [];
    for (let t = j - n + 1; t <= j; t++) {
      const p0 = a[t - 1], p1 = a[t];
      r.push(p0 && p1 ? p1 / p0 - 1 : null);
    }
    return r;
  };
  const R = Object.fromEntries(codes.map((c) => [c, ret(c)]));
  const corr = (x: (number | null)[], y: (number | null)[]) => {
    const xs: number[] = [], ys: number[] = [];
    for (let k = 0; k < x.length; k++) if (x[k] !== null && y[k] !== null) { xs.push(x[k]!); ys.push(y[k]!); }
    if (xs.length < 40) return NaN;
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let k = 0; k < xs.length; k++) { sxy += (xs[k] - mx) * (ys[k] - my); sxx += (xs[k] - mx) ** 2; syy += (ys[k] - my) ** 2; }
    return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
  };
  const parent = Object.fromEntries(codes.map((c) => [c, c]));
  const find = (c: string): string => (parent[c] === c ? c : (parent[c] = find(parent[c])));
  const pairs: [string, string, number][] = [];
  for (let a = 0; a < codes.length; a++)
    for (let b = a + 1; b < codes.length; b++) {
      const r = corr(R[codes[a]], R[codes[b]]);
      if (r >= th) { pairs.push([codes[a], codes[b], r]); parent[find(codes[a])] = find(codes[b]); }
    }
  const groups: Record<string, string[]> = {};
  for (const c of codes) (groups[find(c)] ??= []).push(c);
  return Object.values(groups).filter((g) => g.length > 1).map((g) => ({ codes: g, pairs: pairs.filter(([x, y]) => g.includes(x) && g.includes(y)) }));
}

const ymd = z.string().regex(/^\d{8}$/);
const code6 = z.string().regex(/^[0-9A-Z]{6}$/);
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
const won = (x: number) => Math.round(x).toLocaleString("ko-KR");

type Keys = { krx: string; fsc?: string };

// Latest weekday on or before `d` that has prices for both markets.
async function lastTradingDay(keys: Keys, d: string, maxBack = 12): Promise<string> {
  let t = d;
  for (let k = 0; k < maxBack; k++) {
    const day = new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8))).getUTCDay();
    if (day !== 0 && day !== 6) {
      try {
        const [K, Q] = await Promise.all([daySnap(keys, "KOSPI", t, "auto", 1), daySnap(keys, "KOSDAQ", t, "auto", 1)]);
        if (K.code.length && Q.code.length) return t;
      } catch {
        /* not published or refused: try the day before */
      }
    }
    t = shiftDays(t, -1);
  }
  throw new Error(`${d} 이전 ${maxBack}일 안에 시세가 있는 거래일을 찾지 못했습니다.`);
}

// First trading day on or after `d`.
async function firstTradingDayFrom(keys: Keys, d: string, maxFwd = 8): Promise<string | null> {
  let t = d;
  for (let k = 0; k < maxFwd; k++) {
    const day = new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8))).getUTCDay();
    if (day !== 0 && day !== 6) {
      try {
        const s = await daySnap(keys, "KOSPI", t, "auto", 1);
        if (s.code.length) return t;
      } catch {
        /* skip */
      }
    }
    t = shiftDays(t, 1);
  }
  return null;
}

export function registerFundTools(server: McpServer) {
  server.registerTool(
    "fund_picks",
    {
      title: "펀드 1호 리밸런싱 종목 선정 (백테스트와 같은 규칙)",
      description: [
        "Live rebalance decision for the quality fund with exactly the backtest engine's rules (fund_backtest base run):",
        "universe = top 200 KOSPI + top 150 KOSDAQ common stocks by market cap on the latest universe date (first trading day of January, or the last trading day on or before June 30),",
        "quality from the latest periodic report after its legal filing deadline, 60-day trend, 90-day disclosure events, blocking disclosures, price-pinned filter,",
        "DART sector momentum (3 months, top/bottom quarter ±5), total ≥45, up to 10 names, correlation ≥0.85 skipped (computed across all candidates),",
        "(sector_scheme=krics uses KRX industry groups (KRICS level 2) instead of KSIC for the sector score and the 30% sector cap — for comparison; the live fund's rule is ksic),",
        "inverse 20-day volatility weights with 20% name / 30% sector caps, macro exposure 90/75/55%.",
        "Uses the latest close published before the decision date. Returns target weights to trade at the rebalance day's open.",
        "Needs krx_key, dart_key, ecos_key and fred_key (fsc_key recommended). Takes 1-3 minutes. Paper trading only.",
      ].join(" "),
      inputSchema: {
        date: ymd.optional().describe("Rebalance (decision) date YYYYMMDD, default today in Korea. Prices up to the last trading day before it are used."),
        holdings: z.array(code6).max(30).optional().describe("Codes currently held, to show their scores and whether they stay"),
        skip: z.array(code6).max(30).optional().describe("Codes not to buy this time (sold by the stop or a blocking disclosure since the last rebalance)"),
        half_exposure: z.boolean().default(false).describe("The NAV -10% rule fired since the last rebalance: use half the equity target (only if that rule is adopted)"),
        event_budget_sec: z.number().int().min(10).max(150).default(80).describe("Seconds allowed for reading supply-contract filings"),
        sector_scheme: z.enum(["ksic", "krics"]).default("ksic").describe("Sector definition for the sector score and 30% cap: ksic = DART industry code (the live fund's rule), krics = KRX industry group"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ date, holdings, skip, half_exposure, event_budget_sec, sector_scheme }) => {
      try {
        resetStoreStats();
        storeForget();
        resetMacroStoreStats();
        const keys = { krx: resolveKrxKey(), dart: resolveDartKey(), ecos: resolveEcosKey(), fred: resolveFredKey(), fsc: optionalFscKey() };
        const dec = date ?? kstToday();
        const yesterday = shiftDays(dec, -1);
        const L = await lastTradingDay(keys, yesterday);
        // universe date: same calendar as the backtest (January's first trading day, or the end of June)
        const y = +L.slice(0, 4);
        let U: string | null = null;
        if (L.slice(4) >= "0701") U = await lastTradingDay(keys, `${y}0630`, 8);
        else {
          const jan = await firstTradingDayFrom(keys, `${y}0102`);
          U = jan && jan <= L ? jan : await lastTradingDay(keys, `${y - 1}0630`, 8);
        }
        const { input, report } = await buildInput(keys, {
          start: L,
          end: yesterday,
          universeDates: [U],
          kospiN: 200,
          kosdaqN: 150,
          eventBudgetMs: event_budget_sec * 1000,
          priceSource: "auto",
          krics: sector_scheme === "krics",
        });
        const r = runBacktest(input, {
          rebalance: "month",
          sector: { source: sector_scheme === "krics" ? "krics" : "dart", mom: true },
          decideAt: dec,
          skip: skip ?? [],
          halfExposure: half_exposure,
        });
        const live = r.live!;
        const d = live.decision;
        const j = input.dates.indexOf(live.basedOn);
        const close = (c: string) => input.px[c]?.[j] ?? null;
        const nm = (c: string) => input.stocks[c]?.name ?? c;
        const out: string[] = [];
        out.push(`## 펀드 1호 리밸런싱 선정 (결정일 ${dec}, 기준 종가 ${live.basedOn}, 유니버스 기준일 ${U}${sector_scheme === "krics" ? ", 섹터 정의 KRICS 산업그룹 — 비교용" : ""})`);
        out.push(`주식 목표 비중 ${Math.round(d.exposure * 100)}% · 매크로 신호: ${d.signals.length ? d.signals.join(", ") : "없음"} · 적격 ${d.eligible}종목 · 체결: ${dec} 시가 (2%p 미만 차이는 매매하지 않음)`);
        out.push(`\n### 목표 포트폴리오`);
        out.push(
          mdTable(
            ["종목", "코드", sector_scheme === "krics" ? "KRICS 산업그룹" : "업종", "퀄리티", "추세", "공시", "섹터", "총점", "20일 변동성 %", "목표 비중 %", `${live.basedOn} 종가`],
            d.picks.map((p) => [p.name, p.code, sectorLabel(live.sectorOf[p.code] ?? "?"), p.q, p.trend, p.event, p.sec ?? 0, p.total, live.vol20[p.code] ?? "-", p.w ?? 0, close(p.code) !== null ? won(close(p.code)!) : "-"])
          )
        );
        out.push(`\n\`\`\`csv\ncode,name,sector,weight_pct,close\n${d.picks.map((p) => [p.code, p.name, sectorLabel(live.sectorOf[p.code] ?? "?"), p.w ?? 0, close(p.code) ?? ""].join(",")).join("\n")}\n\`\`\``);
        // concentration: target weight by sector, and groups of names that move together
        const bySec: Record<string, number> = {};
        for (const p of d.picks) bySec[live.sectorOf[p.code] ?? "?"] = (bySec[live.sectorOf[p.code] ?? "?"] ?? 0) + (p.w ?? 0);
        out.push(`\n### ${sector_scheme === "krics" ? "KRICS 산업그룹" : "업종"}별 목표 비중 (한도 30%)`);
        out.push(
          mdTable(
            [sector_scheme === "krics" ? "산업그룹" : "업종", "종목", "합계 %", "주식 부분 대비 %"],
            Object.entries(bySec)
              .sort((a, b) => b[1] - a[1])
              .map(([sec, w]) => [sector_scheme === "krics" ? kricsLabel(sec, true) : sectorLabel(sec), d.picks.filter((p) => (live.sectorOf[p.code] ?? "?") === sec).map((p) => p.name).join(", "), Math.round(w * 10) / 10, d.exposure ? Math.round((w / (d.exposure * 100)) * 1000) / 10 : "-"])
          )
        );
        const cl = corrClusters(input.px, j, d.picks.map((p) => p.code));
        if (cl.length) {
          out.push(`\n### 같이 움직이는 묶음 (60일 일간수익률 상관 0.6 이상으로 이어진 종목, 참고용)`);
          out.push(
            mdTable(
              ["묶음", "합계 목표 비중 %", "상관 0.6 이상 쌍"],
              cl.map((g) => [g.codes.map(nm).join(", "), Math.round(g.codes.reduce((a, c) => a + (d.picks.find((p) => p.code === c)?.w ?? 0), 0) * 10) / 10, g.pairs.map(([a, b, r]) => `${nm(a)}–${nm(b)} ${Math.round(r * 100) / 100}`).join(" · ")])
            )
          );
        } else out.push(`\n같이 움직이는 묶음: 60일 상관 0.6 이상인 종목 쌍이 없습니다.`);
        if (report.krics) {
          const k = report.krics;
          if (k.mapped.length || k.unknown.length)
            out.push(`KRICS ${k.asOf.join("·")} 분류 · 목록에 없어 KSIC 대응표로 정한 종목 ${k.mapped.length}개${k.unknown.length ? ` · 미분류 ${k.unknown.length}개(${k.unknown.slice(0, 8).join(", ")})` : ""}`);
        }
        if (holdings?.length) {
          const picked = new Set(d.picks.map((p) => p.code));
          out.push(`\n### 현재 보유종목`);
          out.push(
            mdTable(
              ["종목", "코드", "총점", "결과", `${live.basedOn} 종가`],
              holdings.map((c) => {
                const x = live.cand.find((k) => k.code === c);
                const blk = d.blocked.find(([n]) => n === nm(c));
                const res = picked.has(c) ? `유지 (목표 ${d.picks.find((p) => p.code === c)!.w}%)` : blk ? `편출: ${blk[1]}` : x ? `편출: 순위 밖 또는 상관 제외` : "편출: 적격 아님(재무 기준 미달·지주사·유니버스 밖)";
                return [nm(c), c, x?.total ?? "-", res, close(c) !== null ? won(close(c)!) : "-"];
              })
            )
          );
        }
        if (d.nearMiss.length) out.push(`\n다음 순위: ${d.nearMiss.map((x) => `${x.name} ${x.total}`).join(" · ")}`);
        if (d.corrSkipped.length) out.push(`상관 0.85 이상으로 건너뜀: ${d.corrSkipped.map(([a, b]) => `${a}(${b})`).join(" · ")}`);
        if (d.blocked.length) out.push(`제외(공시·가격고정·재편입 금지): ${d.blocked.slice(0, 20).map(([a, b]) => `${a} — ${b}`).join(" · ")}${d.blocked.length > 20 ? ` 외 ${d.blocked.length - 20}` : ""}`);
        if (d.sectors) out.push(`섹터 모멘텀 상위: ${d.sectors.top.map((x) => sectorLabel(x)).join(", ")} · 하위: ${d.sectors.bottom.map((x) => sectorLabel(x)).join(", ")}`);
        const q = r.quality.slice(-1)[0];
        if (q) out.push(`재무: ${q.label} (적격 ${q.eligible} / 제외 ${q.excluded})`);
        const mnote = macroCoverageNote(report.macroCoverage);
        if (mnote) out.push(mnote);
        const msNote = macroStoreNote();
        if (msNote) out.push(msNote);
        const hs = report.eventStats;
        out.push(`소요 시간 ${report.timings.total}초 · 공시 ${report.filings}건 반영 · 5% 보고 ${hs.holderChecked}건 확인(DART API에 없어 원문으로 읽음 ${hs.holderDocs ?? 0}건, 읽지 못함 ${hs.holderDocUnread ?? 0}건)`);
        if ((hs.holderDocSkipped ?? 0) + (hs.holderSkipped ?? 0) + (hs.delistSkipped ?? 0) + hs.contractSkipped > 0)
          out.push(`⚠️ 공시 원문을 다 읽지 못했습니다: 5% 보고서 ${hs.holderDocSkipped ?? 0}건, 대량보유 조회 실패 ${hs.holderSkipped ?? 0}개 회사, 상장폐지 관련 ${hs.delistSkipped ?? 0}건, 공급계약 ${hs.contractSkipped}건. 읽은 것은 저장하니 같은 설정으로 한 번 더 부르세요.`);
        out.push(`\n규칙은 fund_backtest 기본 실행과 같습니다. 모의 운용 참고 자료이며 투자 조언이 아닙니다.`);
        await storeFlush(15000);
        return textResult(out.join("\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "corporate_actions",
    {
      title: "분할·무상증자 등 주가 기준가 조정 확인",
      description: [
        "Finds share splits, bonus issues, rights-issue ex-dates and other reference-price adjustments for given stocks:",
        "on an ex-date KRX measures the day's change from an adjusted reference price, so reference ÷ previous close is the factor (same rule as the backtest's adjusted prices).",
        "A gap at the reopening after a long trading halt (10+ trading days, price set by the opening auction, no split or spin-off) is a real gain or loss: it is listed separately and the ledger must not be adjusted for it.",
        "For a paper ledger: new shares = shares ÷ factor, new average cost = average cost × factor (value unchanged).",
        "Args: codes (up to 30), start/end YYYYMMDD (at most 40 weekdays).",
      ].join(" "),
      inputSchema: {
        codes: z.array(code6).min(1).max(30),
        start: ymd,
        end: ymd,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ codes, start, end }) => {
      try {
        const keys = { krx: resolveKrxKey(), fsc: optionalFscKey() };
        const from = shiftDays(start, -30); // far enough back to see a halt of MIN_HALT_DAYS trading days before start
        const days = weekdays(from, end);
        if (weekdays(start, end).length > 43) return textResult("기간이 너무 깁니다. start~end를 평일 40일 이내로 나눠 주세요.");
        const want = new Set(codes);
        const snaps = await mapLimit(days, 6, async (d) => {
          const row = new Map<string, { close: number; base: number; open: number | null; shares: number; name: string }>();
          for (const m of ["KOSPI", "KOSDAQ"] as const) {
            try {
              const s = await daySnap(keys, m, d, "auto", 0);
              for (let i = 0; i < s.code.length; i++) if (want.has(s.code[i])) {
                const o = s.open?.[i];
                row.set(s.code[i], { close: s.close[i], base: s.base[i], open: o !== undefined && o > 0 ? o : null, shares: s.cap[i] / s.close[i], name: s.name[i] });
              }
            } catch {
              /* holiday or not published */
            }
          }
          return { d, row };
        });
        const hits: (string | number)[][] = [];
        const reopened: (string | number)[][] = [];
        for (const c of codes) {
          let prev: number | null = null;
          let prevShares = NaN;
          let haltDays = 0;
          let sharesBefore = NaN; // on the last day of trading before the current halt
          for (const { d, row } of snaps) {
            const x = row.get(c);
            if (!x || !(x.close > 0)) continue;
            if (prev !== null && d >= start && x.base > 0) {
              const ratio = x.base / prev;
              const adjusted = isAdjustment(ratio, () => x.shares / prevShares);
              if (adjusted && isReopening({ ratio, base: x.base, open: x.open, haltDays, shares: x.shares / sharesBefore }))
                reopened.push([x.name, c, d, `${ratio > 1 ? "+" : ""}${Math.round((ratio - 1) * 1000) / 10}%`, won(prev), won(x.base)]);
              else if (adjusted)
                hits.push([x.name, c, d, Math.round(ratio * 10000) / 10000, Math.round((1 / ratio) * 10000) / 10000, won(prev), won(x.base)]);
            }
            prev = x.close;
            prevShares = x.shares;
            if (x.open === null) {
              if (!haltDays && !Number.isFinite(sharesBefore)) sharesBefore = x.shares;
              haltDays++;
            } else {
              haltDays = 0;
              sharesBefore = x.shares;
            }
          }
        }
        await storeFlush(10000);
        const reopenedNote = reopened.length
          ? [
              `## 장기 거래정지 뒤 재개 (조정 아님)`,
              mdTable(["종목", "코드", "재개일", "정지 전 종가 대비", "정지 전 종가", "재개 기준가"], reopened),
              `분할이 아니라 실제 손익입니다. 장부의 수량과 평균단가를 바꾸지 않습니다.`,
            ].join("\n")
          : "";
        if (!hits.length && reopenedNote) return textResult(reopenedNote);
        if (!hits.length) return textResult(`${start}~${end}: 대상 ${codes.length}종목에 기준가 조정(분할·무상증자·권리락 등)이 없습니다.`);
        return textResult(
          [
            `## 기준가 조정 (${start}~${end})`,
            mdTable(["종목", "코드", "조정일", "조정 계수", "주식 수 배수 (1÷계수)", "전일 종가", "조정 기준가"], hits),
            `장부 반영: 수량 = 수량 × (1÷계수) (정수로 반올림), 평균단가 = 평균단가 × 계수, 손절선도 같은 계수로 바뀝니다. 평가금액은 그대로입니다.`,
            ...(reopenedNote ? ["", reopenedNote] : []),
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
