/**
 * The next 13 weeks: where the balance is likely to be each week (cautious P10, expected P50, strong P90),
 * the chance it dips below zero or past the overdraft limit, and the payments that drive it.
 */
import { fromDay, type ISODate } from './dates.js';
import type { Model } from './model.js';
import type { ScheduledPayment } from './schedule.js';
import { simulateDaily, MODEL_VERSION, type DailySim, type SimOptions } from './simulate.js';
import { quantile, round } from './stats.js';

export const WEEKS = 13;

export interface WeekBand {
  weekStart: ISODate;
  p10: number;
  p50: number;
  p90: number;
  /** Cautious lowest point inside the week (end-of-week figures hide mid-week dips). */
  lowP10: number;
  moneyIn: number;
  moneyOut: number;
}

export interface Forecast13 {
  version: string;
  asOf: ISODate;
  startCash: number;
  overdraftLimit: number;
  weeks: WeekBand[];
  history: { weekStart: ISODate; balance: number }[];
  probBelowZero: number;
  probBeyondLimit: number;
  /** One week of normal outgoings: the cushion a business should not drop below. */
  safetyLine: number;
  probBelowSafety: number;
  lowest: { weekStart: ISODate; p50: number; p10: number };
  endP50: number;
  payments: ScheduledPayment[];
  vat: { due: ISODate; periodEnd: ISODate; filed: boolean; p10: number; p50: number; p90: number }[];
  breakdown: { moneyIn: number; suppliers: number; knownPayments: number; vat: number; other: number; newLoan: number };
  ruin: Ruin;
}

/**
 * Ruin theory, as for an insurer's surplus: the cash balance is the surplus, sales are the premiums, money
 * out is the claims. "Ruin" is going past the overdraft limit (below zero when there is none).
 */
export interface Ruin {
  threshold: number;
  /** Chance of not yet having been ruined, at the end of each week (or month). */
  survival: number[];
  /** Cash-at-Risk: the lowest balance in the worst 1-in-20 future. */
  cashAtRisk95: number;
  /** Expected shortfall (tail value at risk): the average lowest balance across the worst 1 in 20 futures. */
  expectedShortfall95: number;
  /** Among futures that are ruined, the median time it takes (weeks or months). */
  medianTimeToRuin: number | null;
}

/** Ruin measures from path-major balances: values[p * T + i], grouped into steps of `step` entries. */
export function ruinOf(values: Float64Array, P: number, T: number, step: number, threshold: number): Ruin {
  const mins = new Float64Array(P);
  const firstHit = new Float64Array(P).fill(Infinity);
  for (let p = 0; p < P; p++) {
    let mn = Infinity;
    for (let i = 0; i < T; i++) {
      const v = values[p * T + i]!;
      if (v < mn) mn = v;
      if (v < threshold && firstHit[p] === Infinity) firstHit[p] = i;
    }
    mins[p] = mn;
  }
  const steps = Math.ceil(T / step);
  const survival: number[] = [];
  for (let s = 0; s < steps; s++) {
    const end = Math.min(T, (s + 1) * step);
    let alive = 0;
    for (let p = 0; p < P; p++) if (firstHit[p]! >= end) alive++;
    survival.push(round(alive / P, 3));
  }
  const sorted = Float64Array.from(mins).sort();
  const n5 = Math.max(1, Math.floor(P * 0.05));
  let es = 0;
  for (let i = 0; i < n5; i++) es += sorted[i]!;
  const hits = Array.from(firstHit).filter(Number.isFinite).map((i) => Math.floor(i / step) + 1).sort((x, y) => x - y);
  return {
    threshold,
    survival,
    cashAtRisk95: round(sorted[n5 - 1]!),
    expectedShortfall95: round(es / n5),
    medianTimeToRuin: hits.length ? hits[Math.floor(hits.length / 2)]! : null,
  };
}

export function weeklyOutgoings(m: Model): number {
  const h = m.history;
  const a = m.asOf - 91;
  let s = 0;
  for (const k of ['variable', 'committed', 'debt', 'tax', 'vat', 'other'] as const) s += h.total(k, a, m.asOf);
  return s / 13;
}

export function summariseDaily(sim: DailySim): Forecast13 {
  const m = sim.model;
  const { days, paths: P, balance } = sim;
  const weeks: WeekBand[] = [];
  const mins = new Float64Array(P);
  mins.fill(Infinity);
  for (let p = 0; p < P; p++) for (let i = 0; i < days; i++) if (balance[p * days + i]! < mins[p]!) mins[p] = balance[p * days + i]!;

  const col = new Float64Array(P), wmin = new Float64Array(P);
  for (let w = 0; w < WEEKS; w++) {
    const a = w * 7, b = Math.min(days, a + 7);
    for (let p = 0; p < P; p++) {
      col[p] = balance[p * days + b - 1]!;
      let mn = Infinity;
      for (let i = a; i < b; i++) mn = Math.min(mn, balance[p * days + i]!);
      wmin[p] = mn;
    }
    let mi = 0, mo = 0;
    for (let i = a; i < b; i++) {
      mi += sim.meanInflow[i]!;
      mo += sim.meanVariable[i]! + sim.meanScheduled[i]! + sim.meanOther[i]! + sim.meanVat[i]! + Math.max(0, sim.meanLoan[i]!);
    }
    weeks.push({
      weekStart: fromDay(m.asOf + a), p10: round(quantile(col, 0.1)), p50: round(quantile(col, 0.5)), p90: round(quantile(col, 0.9)),
      lowP10: round(quantile(wmin, 0.1)), moneyIn: round(mi), moneyOut: round(mo),
    });
  }
  const lowIdx = weeks.reduce((bi, w, i, arr) => (w.p50 < arr[bi]!.p50 ? i : bi), 0);
  const safety = weeklyOutgoings(m);
  const count = (t: (x: number) => boolean) => { let n = 0; for (let p = 0; p < P; p++) if (t(mins[p]!)) n++; return n / P; };

  const hist: Forecast13['history'] = [];
  for (let w = 12; w >= 1; w--) {
    const d = m.asOf - w * 7;
    if (d >= m.history.startDay) hist.push({ weekStart: fromDay(d), balance: round(m.history.balanceOn(d + 6)) });
  }
  const sumOf = (a: Float64Array) => a.reduce((s, x) => s + x, 0);
  return {
    version: MODEL_VERSION,
    asOf: fromDay(m.asOf),
    startCash: round(m.cash0),
    overdraftLimit: m.overdraftLimit,
    weeks,
    history: hist,
    probBelowZero: round(count((x) => x < 0), 3),
    probBeyondLimit: round(count((x) => x < -m.overdraftLimit), 3),
    safetyLine: round(safety),
    probBelowSafety: round(count((x) => x < safety), 3),
    lowest: { weekStart: weeks[lowIdx]!.weekStart, p50: weeks[lowIdx]!.p50, p10: Math.min(...weeks.map((w) => w.lowP10)) },
    endP50: weeks[WEEKS - 1]!.p50,
    payments: sim.payments.map((p) => ({ ...p, amount: round(p.amount) })),
    vat: sim.vat.map((v) => ({
      due: fromDay(v.dueDay), periodEnd: fromDay(v.periodEnd), filed: v.filed !== null,
      p10: round(quantile(v.samples, 0.1)), p50: round(quantile(v.samples, 0.5)), p90: round(quantile(v.samples, 0.9)),
    })),
    breakdown: {
      moneyIn: round(sumOf(sim.meanInflow)), suppliers: round(sumOf(sim.meanVariable)), knownPayments: round(sumOf(sim.meanScheduled)),
      vat: round(sumOf(sim.meanVat)), other: round(sumOf(sim.meanOther)), newLoan: round(-sumOf(sim.meanLoan)),
    },
    ruin: ruinOf(balance, P, days, 7, -m.overdraftLimit),
  };
}

export function forecast13(m: Model, opts: SimOptions): Forecast13 {
  return summariseDaily(simulateDaily(m, WEEKS * 7, opts));
}
