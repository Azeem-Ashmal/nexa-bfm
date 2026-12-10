/**
 * The long run, month by month (up to five years): cash, margins and how well debt is covered, each as a
 * cautious-to-strong range. This is the horizon a lender cares about: the whole term of a loan.
 */
import { type MonthKey } from './dates.js';
import type { Model } from './model.js';
import { simulateMonthly, type MonthlySim, type SimOptions } from './simulate.js';
import { quantile, round } from './stats.js';
import { ruinOf, type Ruin } from './forecast.js';

export interface MonthBand {
  month: MonthKey;
  p10: number;
  p50: number;
  p90: number;
  /** Cautious lowest day in the month. */
  lowP10: number;
  moneyInP50: number;
  /** What is left of each riyal of sales after every cost and debt payment, before owner drawings. */
  netMarginP50: number;
  /** Cash from trading over debt payments, 12 months rolling (from the twelfth month). Null when there is no debt. */
  debtCoverP50: number | null;
  debtCoverP10: number | null;
  /** Chance the balance has gone past the overdraft limit at some point up to this month. */
  probTroubleSoFar: number;
}

export interface LongRun {
  months: MonthBand[];
  probBelowZero: number;
  probBeyondLimit: number;
  /** First month where the chance of going past the limit passes 1 in 10, if any. */
  firstRiskMonth: MonthKey | null;
  end: { p10: number; p50: number; p90: number };
  yearlyMoneyIn: { year: number; p10: number; p50: number; p90: number }[];
  netMarginP50: number;
  lowestDebtCoverP50: number | null;
  lowestDebtCoverP10: number | null;
  /** Total cash generated over the horizon (end cash less start cash), expected. */
  cashGeneratedP50: number;
  /** Ruin measures on each month's lowest point (survival by month, cash-at-risk, expected shortfall). */
  ruin: Ruin;
  /**
   * Cash that would need adding today to stay inside the limit for 12 months in all but 1 future in 200
   * (the Solvency II standard) and in all but 1 in 20. Zero when none is needed.
   */
  solvencyBuffer: { oneIn200: number; oneIn20: number };
}

export function summariseMonthly(sim: MonthlySim): LongRun {
  const m = sim.model;
  const P = sim.paths, K = sim.months.length;
  const col = new Float64Array(P);
  const q = (arr: Float64Array, k: number, qq: number) => {
    for (let p = 0; p < P; p++) col[p] = arr[p * K + k]!;
    return quantile(col, qq);
  };
  const troubled = new Uint8Array(P), below = new Uint8Array(P);
  const months: MonthBand[] = [];
  let firstRisk: MonthKey | null = null;
  const cover = new Float64Array(P);
  for (let k = 0; k < K; k++) {
    let n = 0;
    let covers = 0;
    for (let p = 0; p < P; p++) {
      const i = p * K + k;
      if (sim.low[i]! < -m.overdraftLimit) troubled[p] = 1;
      if (sim.low[i]! < 0) below[p] = 1;
      n += troubled[p]!;
      // lenders judge cover over a full year: 12 months rolling. A shorter window would catch a yearly
      // payment (rent, zakat) without the year of trading that pays for it.
      if (k >= 11) {
        let s = 0, d = 0;
        for (let j = Math.max(0, k - 11); j <= k; j++) { s += sim.surplusBeforeDebt[p * K + j]!; d += sim.debt[p * K + j]!; }
        if (d > 0) cover[covers++] = s / d;
      }
    }
    const prob = n / P;
    if (firstRisk === null && prob > 0.1) firstRisk = sim.months[k]!;
    let net = 0;
    for (let p = 0; p < P; p++) {
      const i = p * K + k;
      const inf = sim.inflow[i]!;
      col[p] = inf > 0 ? (sim.surplusBeforeDebt[i]! - sim.debt[i]!) / inf : 0;
    }
    net = quantile(col, 0.5);
    const covArr = cover.subarray(0, covers);
    months.push({
      month: sim.months[k]!,
      p10: round(q(sim.cash, k, 0.1)), p50: round(q(sim.cash, k, 0.5)), p90: round(q(sim.cash, k, 0.9)),
      lowP10: round(q(sim.low, k, 0.1)),
      moneyInP50: round(q(sim.inflow, k, 0.5)),
      netMarginP50: round(net, 4),
      debtCoverP50: covers > P / 2 ? round(quantile(covArr, 0.5), 2) : null,
      debtCoverP10: covers > P / 2 ? round(quantile(covArr, 0.1), 2) : null,
      probTroubleSoFar: round(prob, 3),
    });
  }

  // money in by year of the horizon
  const yearly: LongRun['yearlyMoneyIn'] = [];
  for (let y = 0; y * 12 < K; y++) {
    const ys = new Float64Array(P);
    for (let p = 0; p < P; p++) for (let k = y * 12; k < Math.min(K, y * 12 + 12); k++) ys[p]! += sim.inflow[p * K + k]!;
    yearly.push({ year: y + 1, p10: round(quantile(ys, 0.1)), p50: round(quantile(ys, 0.5)), p90: round(quantile(ys, 0.9)) });
  }
  // margin over the whole horizon, expected
  const totalNet = new Float64Array(P);
  for (let p = 0; p < P; p++) {
    let s = 0, inf = 0;
    for (let k = 0; k < K; k++) { const i = p * K + k; s += sim.surplusBeforeDebt[i]! - sim.debt[i]!; inf += sim.inflow[i]!; }
    totalNet[p] = inf > 0 ? s / inf : 0;
  }
  // solvency buffer, as Solvency II sets an insurer's capital: the cash that would have to be added today
  // so the business stays inside its limit for 12 months in all but 1 future in 200 (and 1 in 20)
  const head = new Float64Array(P);
  for (let p = 0; p < P; p++) {
    let mn = Infinity;
    for (let k = 0; k < Math.min(12, K); k++) mn = Math.min(mn, sim.low[p * K + k]! + m.overdraftLimit);
    head[p] = mn;
  }
  const buffer = { oneIn200: round(Math.max(0, -quantile(head, 0.005))), oneIn20: round(Math.max(0, -quantile(head, 0.05))) };
  const withDebt = months.filter((x) => x.debtCoverP50 !== null);
  const share = (a: Uint8Array) => a.reduce((s, x) => s + x, 0) / P;
  const endK = K - 1;
  return {
    months,
    probBelowZero: round(share(below), 3),
    probBeyondLimit: round(share(troubled), 3),
    firstRiskMonth: firstRisk,
    end: { p10: round(q(sim.cash, endK, 0.1)), p50: round(q(sim.cash, endK, 0.5)), p90: round(q(sim.cash, endK, 0.9)) },
    yearlyMoneyIn: yearly,
    netMarginP50: round(quantile(totalNet, 0.5), 4),
    lowestDebtCoverP50: withDebt.length ? Math.min(...withDebt.map((x) => x.debtCoverP50!)) : null,
    lowestDebtCoverP10: withDebt.length ? Math.min(...withDebt.map((x) => x.debtCoverP10!)) : null,
    cashGeneratedP50: round(q(sim.cash, endK, 0.5) - m.cash0),
    ruin: ruinOf(sim.low, P, K, 1, -m.overdraftLimit),
    solvencyBuffer: buffer,
  };
}

export function longRun(m: Model, months: number, opts: SimOptions): LongRun {
  return summariseMonthly(simulateMonthly(m, months, opts));
}
