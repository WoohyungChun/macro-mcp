// Fund scorecard: the measures fund raters and allocators use, from daily values of the fund and its benchmark.
// Risk-free rate 0 (same basis as the Sharpe ratio elsewhere in this server).

export interface Scorecard {
  cum: number; // cumulative return %
  cagr: number; // annualized return %
  vol: number; // annualized volatility %
  sharpe: number;
  sortino: number;
  mdd: number; // %
  calmar: number;
  underwater: number; // longest run of trading days below the previous peak
  recovered: boolean; // the last peak was regained by the end
  cvar5: number; // mean of the worst 5% daily returns, %
  worstDay: number; // %
  beta: number;
  corr: number;
  alpha: number; // Jensen alpha, annualized %
  te: number; // tracking error, annualized %
  ir: number; // information ratio
  winMonths: number; // % of months beating the benchmark
  posMonths: number; // % of months with a gain
  worstMonth: number; // %
  upCapture: number; // % : average fund return in benchmark-up months ÷ average benchmark return in those months
  downCapture: number; // % : same for benchmark-down months (lower is better)
  months: number;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / Math.max(1, a.length);
const sd = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1));
};

// values: daily levels (any scale); dates YYYYMMDD aligned. bench may contain NaN days (skipped in paired measures).
export function scorecard(dates: string[], values: number[], bench: number[]): Scorecard {
  const f: number[] = [];
  const b: number[] = [];
  const d: string[] = [];
  for (let k = 1; k < values.length; k++) {
    const fr = values[k] / values[k - 1] - 1;
    const br = bench[k] / bench[k - 1] - 1;
    f.push(fr);
    b.push(Number.isFinite(br) ? br : NaN);
    d.push(dates[k]);
  }
  const n = f.length;
  const growth = values[values.length - 1] / values[0];
  const cagr = growth ** (250 / Math.max(1, n)) - 1;
  const m = mean(f);
  const s = sd(f);
  const downDev = Math.sqrt(mean(f.map((x) => Math.min(x, 0) ** 2)));
  // drawdown and the longest stretch below a previous peak
  let pk = values[0], mdd = 0, run = 0, longest = 0;
  for (const v of values) {
    if (v >= pk) {
      pk = v;
      run = 0;
    } else {
      run++;
      longest = Math.max(longest, run);
    }
    mdd = Math.min(mdd, v / pk - 1);
  }
  const sorted = [...f].sort((x, y) => x - y);
  const tail = sorted.slice(0, Math.max(1, Math.floor(n * 0.05)));
  // paired with the benchmark
  const pf: number[] = [], pb: number[] = [];
  for (let k = 0; k < n; k++) if (Number.isFinite(b[k])) {
    pf.push(f[k]);
    pb.push(b[k]);
  }
  const mf = mean(pf), mb = mean(pb);
  let cov = 0, vb = 0, vf = 0;
  for (let k = 0; k < pf.length; k++) {
    cov += (pf[k] - mf) * (pb[k] - mb);
    vb += (pb[k] - mb) ** 2;
    vf += (pf[k] - mf) ** 2;
  }
  const beta = vb > 0 ? cov / vb : NaN;
  const corr = vb > 0 && vf > 0 ? cov / Math.sqrt(vb * vf) : NaN;
  const diff = pf.map((x, k) => x - pb[k]);
  const te = sd(diff) * Math.sqrt(250);
  // months
  const fm = new Map<string, number>(), bm = new Map<string, number>();
  for (let k = 0; k < n; k++) {
    const key = d[k].slice(0, 6);
    fm.set(key, (fm.get(key) ?? 1) * (1 + f[k]));
    if (Number.isFinite(b[k])) bm.set(key, (bm.get(key) ?? 1) * (1 + b[k]));
  }
  const months = [...fm.keys()];
  const M = months.map((k) => ({ f: fm.get(k)! - 1, b: (bm.get(k) ?? 1) - 1 }));
  const up = M.filter((x) => x.b > 0), dn = M.filter((x) => x.b < 0);
  return {
    cum: r1((growth - 1) * 100),
    cagr: r1(cagr * 100),
    vol: r1(s * Math.sqrt(250) * 100),
    sharpe: r2(s > 0 ? (m / s) * Math.sqrt(250) : NaN),
    sortino: r2(downDev > 0 ? (m * 250) / (downDev * Math.sqrt(250)) : NaN),
    mdd: r1(mdd * 100),
    calmar: r2(mdd < 0 ? cagr / -mdd : NaN),
    underwater: longest,
    recovered: values[values.length - 1] >= pk,
    cvar5: r2(mean(tail) * 100),
    worstDay: r2(sorted[0] * 100),
    beta: r2(beta),
    corr: r2(corr),
    alpha: r1((mf - beta * mb) * 250 * 100),
    te: r1(te * 100),
    ir: r2(te > 0 ? (mean(diff) * 250) / te : NaN),
    winMonths: r1((M.filter((x) => x.f > x.b).length / Math.max(1, M.length)) * 100),
    posMonths: r1((M.filter((x) => x.f > 0).length / Math.max(1, M.length)) * 100),
    worstMonth: r1(Math.min(...M.map((x) => x.f)) * 100),
    upCapture: r1(up.length ? (mean(up.map((x) => x.f)) / mean(up.map((x) => x.b))) * 100 : NaN),
    downCapture: r1(dn.length ? (mean(dn.map((x) => x.f)) / mean(dn.map((x) => x.b))) * 100 : NaN),
    months: M.length,
  };
}

export const SCORE_ROWS: [keyof Scorecard, string][] = [
  ["cum", "누적 수익률 %"],
  ["cagr", "연환산 수익률 %"],
  ["vol", "연환산 변동성 %"],
  ["sharpe", "샤프 비율"],
  ["sortino", "소르티노 비율"],
  ["mdd", "최대낙폭 MDD %"],
  ["calmar", "칼마 비율 (연수익 ÷ MDD)"],
  ["underwater", "최장 수중 기간 (거래일)"],
  ["cvar5", "CVaR 5% (최악 5% 날 평균) %"],
  ["worstDay", "최악의 하루 %"],
  ["worstMonth", "최악의 달 %"],
  ["posMonths", "플러스 달 비율 %"],
  ["beta", "베타 (KOSPI 대비)"],
  ["corr", "상관계수 (KOSPI)"],
  ["alpha", "젠센 알파 (연) %"],
  ["te", "추적오차 (연) %"],
  ["ir", "정보비율"],
  ["winMonths", "KOSPI 대비 월 승률 %"],
  ["upCapture", "상승 포착률 %"],
  ["downCapture", "하락 포착률 % (낮을수록 방어)"],
];
