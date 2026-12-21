import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { optionalFscKey, resolveDartKey, resolveKrxKey } from "@/lib/context";
import { errorResult, mdTable, textResult } from "@/lib/http";
import { mapLimit } from "@/lib/krx";
import { daySnap, sectorLabel, sectors, shiftDays, weekdays } from "@/lib/backtest/data";
import { corpCodes } from "@/lib/backtest/dart";
import type { DaySnap } from "@/lib/backtest/marcap";
import { storeFlush } from "@/lib/backtest/store";
import { KRICS_GROUPS, KRICS_START, kricsAsOf, kricsKey, kricsLabel } from "@/lib/backtest/krics";

// Same rule as the backtest's sector momentum score (fund_backtest sector_mom_test, adopted 2026-12-11):
// universe = top 200 KOSPI + top 150 KOSDAQ common stocks by market cap on the date; sector = DART industry code (KSIC 3 digits);
// sector return = market-cap-weighted return from 63 trading days ago to 5 trading days ago (sectors with at least 3 such stocks);
// top quarter of sectors +5, bottom quarter -5.
const L = 63, S = 5, T = 60;

type Px = { close: number; ret: number; cap: number };

export function registerSectorTools(server: McpServer) {
  server.registerTool(
    "sector_momentum",
    {
      title: "섹터 모멘텀 점수 (DART 업종 또는 KRICS 산업그룹, 3개월)",
      description: [
        "Sector momentum score used by the quality fund (same rule as the backtest):",
        "universe = top 200 KOSPI + top 150 KOSDAQ common stocks by market cap on the date; sector = DART industry code (KSIC 3 digits);",
        "sector return = market-cap-weighted return from 63 to 5 trading days before the date (sectors with 3+ stocks);",
        "top quarter of sectors +5 points, bottom quarter -5, others 0. Give codes to get each stock's sector and score.",
        "scheme=krics groups the same universe by the KRX industry classification (KRICS, 24 industry groups, from the KRX index site; dates from 2025-01-02) instead of KSIC, for comparison.",
        "Needs krx_key and dart_key (fsc_key recommended) in the connector URL. Takes 10-60 seconds.",
      ].join(" "),
      inputSchema: {
        date: z.string().regex(/^\d{8}$/).optional().describe("Base trading day YYYYMMDD (default: the latest day with prices)"),
        codes: z.array(z.string().regex(/^[0-9A-Z]{6}$/)).max(60).optional().describe("Stock codes to score (fund candidates and holdings)"),
        scheme: z.enum(["ksic", "krics"]).default("ksic").describe("Sector definition: ksic = DART industry code, 3 digits (the live fund's rule); krics = KRX industry group (KRICS level 2)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ date, codes, scheme }) => {
      try {
        const keys = { krx: resolveKrxKey(), fsc: optionalFscKey() };
        const dartKey = resolveDartKey();
        const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
        const end = date ?? shiftDays(today, -1);
        const days = weekdays(shiftDays(end, -115), end);
        const snaps = new Map<string, { K: DaySnap; Q: DaySnap }>();
        await mapLimit(days, 6, async (d) => {
          try {
            const [K, Q] = await Promise.all([daySnap(keys, "KOSPI", d, "auto", 0), daySnap(keys, "KOSDAQ", d, "auto", 0)]);
            if (K.code.length && Q.code.length) snaps.set(d, { K, Q });
          } catch {
            /* day without prices (holiday, not yet published, or source refused): skipped */
          }
        });
        const tdays = [...snaps.keys()].sort();
        if (tdays.length < L + 1) throw new Error(`시세가 있는 거래일이 ${tdays.length}일뿐이라 3개월 모멘텀을 계산할 수 없습니다.`);
        const j = tdays.length - 1;
        const base = tdays[j];
        if (date && base !== date) throw new Error(`${date}의 시세가 없습니다 (마지막 거래일 ${base}).`);

        // per-day prices by code
        const at: Map<string, Px>[] = tdays.map((d) => {
          const m = new Map<string, Px>();
          const { K, Q } = snaps.get(d)!;
          for (const s of [K, Q])
            for (let i = 0; i < s.code.length; i++) {
              const c = s.close[i], b = s.base[i];
              if (c > 0) m.set(s.code[i], { close: c, ret: b > 0 ? c / b - 1 : 0, cap: s.cap[i] });
            }
          return m;
        });

        // universe on the base day
        const pick = (s: DaySnap, n: number) =>
          s.code
            .map((_, i) => i)
            .filter((i) => /^[0-9A-Z]{5}0$/.test(s.code[i]) && !/스팩|리츠|인프라/.test(s.name[i]) && s.cap[i] > 0)
            .sort((a, b) => s.cap[b] - s.cap[a])
            .slice(0, n);
        const { K, Q } = snaps.get(base)!;
        const names = new Map<string, string>();
        const caps = new Map<string, number>();
        for (const [s, n] of [[K, 200], [Q, 150]] as const)
          for (const i of pick(s, n)) {
            names.set(s.code[i], s.name[i]);
            caps.set(s.code[i], s.cap[i]);
          }
        for (const s of [K, Q]) for (let i = 0; i < s.code.length; i++) if (!names.has(s.code[i])) names.set(s.code[i], s.name[i]);

        const want = [...new Set([...caps.keys(), ...(codes ?? [])])];
        let sec: Record<string, string> = {};
        let kricsDate = "";
        if (scheme === "krics") {
          if (base < KRICS_START) throw new Error(`KRICS 분류는 ${KRICS_START}부터 있습니다.`);
          const snap = await kricsAsOf(base);
          kricsDate = snap.date;
          for (const c of want) if (snap.of[c]) sec[c] = kricsKey(snap.of[c]);
        } else {
          const cc = await corpCodes(dartKey);
          const corps = want.map((c) => ({ code: c, corp: cc.get(c) ?? "" })).filter((x) => x.corp);
          sec = Object.fromEntries(Object.entries(await sectors(dartKey, corps)).map(([k, v]) => [k, v === "?" ? "?" : v.slice(0, 3)]));
        }
        const unit = scheme === "krics" ? "산업그룹" : "업종";

        // sector returns: cap-weighted chain of daily returns from j-L+1 to j-S
        const members: Record<string, string[]> = {};
        for (const c of caps.keys()) {
          const s = sec[c] ?? "?";
          if (s !== "?") (members[s] ??= []).push(c);
        }
        const mom: Record<string, { r: number; n: number; top: string }> = {};
        for (const [s, cs] of Object.entries(members)) {
          const live = cs.filter((c) => [j, j - L, j - S, j - T].every((t) => at[t]?.has(c)));
          if (live.length < 3) continue;
          let v = 0, w = 0;
          for (const c of live) {
            let g = 1;
            for (let t = j - L + 1; t <= j - S; t++) g *= 1 + (at[t].get(c)?.ret ?? 0);
            v += caps.get(c)! * g;
            w += caps.get(c)!;
          }
          const top = [...live].sort((a, b) => caps.get(b)! - caps.get(a)!)[0];
          mom[s] = { r: v / w - 1, n: live.length, top: names.get(top) ?? top };
        }
        const ranked = Object.keys(mom).sort((a, b) => mom[b].r - mom[a].r);
        const q = Math.max(1, Math.floor(ranked.length / 4));
        const score = (s: string) => (ranked.indexOf(s) < 0 ? 0 : ranked.indexOf(s) < q ? 5 : ranked.indexOf(s) >= ranked.length - q ? -5 : 0);
        const pct = (x: number) => Math.round(x * 1000) / 10;

        const out: string[] = [];
        out.push(`## 섹터 모멘텀 (기준일 ${base}, 측정 구간 ${tdays[j - L]} ~ ${tdays[j - S]}, ${ranked.length}개 ${unit}${scheme === "krics" ? `, KRICS ${kricsDate} 분류` : ""})`);
        if (codes?.length) {
          out.push(`\n### 종목별 섹터 점수`);
          out.push(
            mdTable(
              ["종목", "코드", unit, `${unit} 3개월 수익률 %`, `${unit} 순위`, "섹터 점수"],
              codes.map((c) => {
                const s = sec[c] ?? "?";
                const rk = ranked.indexOf(s);
                return [names.get(c) ?? c, c, s === "?" ? "미확인" : scheme === "krics" ? kricsLabel(s, true) : sectorLabel(s), rk < 0 ? "-" : pct(mom[s].r), rk < 0 ? "순위 밖(3종목 미만)" : `${rk + 1}/${ranked.length}`, score(s)];
              })
            )
          );
        }
        out.push(`\n### ${unit} 순위 (상위 ${q}개 +5, 하위 ${q}개 -5)`);
        out.push(
          mdTable(
            ["순위", unit, "3개월 수익률 %", "종목 수", "대표 종목", "점수"],
            ranked.map((s, i) => [i + 1, scheme === "krics" ? kricsLabel(s, true) : sectorLabel(s), pct(mom[s].r), mom[s].n, mom[s].top, score(s)])
          )
        );
        out.push(`\n규칙: 유니버스(KOSPI 시총 상위 200 + KOSDAQ 상위 150 보통주)를 ${scheme === "krics" ? "KRICS 산업그룹(KRX 증시전용 산업분류 2단계)" : "DART 업종(KSIC 3자리)"}으로 묶어, 기준일 63거래일 전부터 5거래일 전까지의 시가총액 가중 수익률로 순위를 매김(3종목 이상 업종만). 백테스트 sector_mom_test의 '3개월 · 1/4 · ±5'와 같은 규칙.`);
        out.push(`모의 운용 참고 자료이며 투자 조언이 아닙니다.`);
        await storeFlush(15000);
        return textResult(out.join("\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "krics_sectors",
    {
      title: "KRICS 산업분류 조회 (KRX 증시전용 산업분류)",
      description: [
        "KRX industry classification (KRICS) of listed stocks, read from the KRX index site (KRICS 산업분류 > 산업별 종목현황):",
        "9 sectors / 24 industry groups, every KOSPI and KOSDAQ stock, daily membership from 2025-01-02. No API key needed.",
        "Give codes to get each stock's sector and industry group; give group (e.g. 8020) to list its members by market cap; give neither for group sizes.",
        "Groups: " + Object.entries(KRICS_GROUPS).map(([k, [a, b]]) => `${k} ${a}›${b}`).join(", ") + ".",
        "Takes 5-20 seconds the first time for a date (48 requests), then cached.",
      ].join(" "),
      inputSchema: {
        codes: z.array(z.string().regex(/^[0-9A-Z]{6}$/)).max(200).optional().describe("Stock codes to classify"),
        group: z.enum(Object.keys(KRICS_GROUPS) as [string, ...string[]]).optional().describe("Industry group code to list"),
        date: z.string().regex(/^\d{8}$/).optional().describe("YYYYMMDD (default: the latest day published, on or before yesterday in Korea)"),
        limit: z.number().int().min(5).max(300).default(60).describe("Rows when listing a group"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ codes, group, date, limit }) => {
      try {
        const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
        const snap = await kricsAsOf(date ?? shiftDays(today, -1));
        const out: string[] = [`## KRICS 산업분류 (${snap.date} 기준, ${Object.keys(snap.of).length}종목)`];
        const eok = (c: string) => (snap.caps[c] ? Math.round(snap.caps[c] / 1e8).toLocaleString("ko-KR") : "-");
        if (codes?.length) {
          out.push(
            mdTable(
              ["종목", "코드", "섹터", "산업그룹", "그룹 코드", "시가총액(억)"],
              codes.map((c) => {
                const g = snap.of[c];
                return g ? [snap.names[c], c, KRICS_GROUPS[g][0], KRICS_GROUPS[g][1], g, eok(c)] : [c, c, "미확인 (그날 상장 종목 목록에 없음)", "-", "-", "-"];
              })
            )
          );
        }
        if (group) {
          const ms = Object.keys(snap.of).filter((c) => snap.of[c] === group).sort((a, b) => (snap.caps[b] ?? 0) - (snap.caps[a] ?? 0));
          out.push(`\n### ${kricsLabel(group, true)} (${group}) · ${ms.length}종목, 시가총액 큰 순`);
          out.push(mdTable(["순위", "종목", "코드", "시가총액(억)"], ms.slice(0, limit).map((c, i) => [i + 1, snap.names[c], c, eok(c)])));
        }
        if (!codes?.length && !group) {
          const n: Record<string, { k: number; cap: number }> = {};
          for (const [c, g] of Object.entries(snap.of)) {
            n[g] ??= { k: 0, cap: 0 };
            n[g].k++;
            n[g].cap += snap.caps[c] ?? 0;
          }
          out.push(mdTable(["그룹 코드", "섹터", "산업그룹", "종목 수", "시가총액(조)"], Object.keys(KRICS_GROUPS).map((g) => [g, KRICS_GROUPS[g][0], KRICS_GROUPS[g][1], n[g]?.k ?? 0, n[g] ? Math.round(n[g].cap / 1e11) / 10 : 0])));
        }
        out.push(`\n출처: 한국거래소 KRX 지수 홈페이지 (KRICS 산업분류). 분류는 매년 4월 정기 변경되고 수시 심사로 바뀔 수 있습니다.`);
        await storeFlush(10000);
        return textResult(out.join("\n"));
      } catch (e) {
        return errorResult(e);
      }
    }
  );
}
