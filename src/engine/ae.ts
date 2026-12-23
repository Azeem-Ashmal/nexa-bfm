/**
 * Actual against expected (A/E), the actuary's experience study. Four weeks ago the model made a forecast
 * from what it knew then; this checks the last four weeks against it. When money in lands in the bottom
 * tenth of what was thought possible, something has changed before any monthly ratio can show it, which
 * makes it an early warning that is forward and backward at once.
 */
import { fromDay, toDay } from './dates.js';
import { History } from './history.js';
import { buildModel, type ModelMethod } from './model.js';
import { simulateDaily } from './simulate.js';
import { quantile, round } from './stats.js';
import { countryOf } from './country.js';
import { vatDueDay } from './schedule.js';
import type { CustomerData } from './types.js';

/** The data as it stood on a past day: nothing dated on or after it, statements cut there, VAT returns not yet due. */
export function asKnownOn(d: CustomerData, day: number): CustomerData {
  return {
    ...d,
    lines: d.lines.filter((l) => toDay(l.date) < day),
    periods: d.periods.filter((p) => toDay(p.from) < day).map((p) => ({ ...p, to: toDay(p.to) >= day ? fromDay(day - 1) : p.to })),
    vatReturns: d.vatReturns.filter((r) => vatDueDay(toDay(r.periodEnd), countryOf(d)) < day),
  };
}

export interface ExpectedVsActual {
  from: string;
  to: string;
  moneyIn: { actual: number; p10: number; p50: number; p90: number; ratio: number | null; percentile: number };
  /** Balance at the end, with any new loans or owner money taken out (those cannot be forecast from trading). */
  balance: { actual: number; p10: number; p50: number; p90: number; percentile: number };
  status: 'below' | 'in line' | 'above';
  note: string;
}

export function expectedVsActual(data: CustomerData, asOf: number, o: { bandK?: number; method?: ModelMethod; window?: number } = {}): ExpectedVsActual | null {
  // two weeks: the shock test (npm run shocktest) shows it notices a lasting 25% fall in about a week, with few false alarms
  const win = o.window ?? 14;
  const span = win === 7 ? 'week' : `${Math.round(win / 7)} weeks`;
  const from = asOf - win;
  const then = buildModel(asKnownOn(data, from), from, { method: o.method });
  if (then.monthsHeld < 3 || then.history.days < 90) return null;
  const sim = simulateDaily(then, win, { paths: 800, bandK: o.bandK, seed: `ae|${data.id}|${from}` });
  const now = new History(data, asOf);
  if (!now.isCovered(asOf - 1) || !now.isCovered(from)) return null;
  const actualIn = now.total('inflow', from, asOf);
  const actualBal = now.balanceOn(asOf - 1) - now.total('nonOperatingIn', from, asOf);
  const ends = new Float64Array(sim.paths);
  for (let p = 0; p < sim.paths; p++) ends[p] = sim.balance[p * win + win - 1]!;
  const pct = (arr: Float64Array, x: number) => { let n = 0; for (const v of arr) if (v <= x) n++; return n / arr.length; };
  const inP = pct(sim.inflowTotal, actualIn);
  const p50 = quantile(sim.inflowTotal, 0.5);
  const status = inP < 0.1 ? 'below' : inP > 0.9 ? 'above' : 'in line';
  const ratio = p50 > 0 ? actualIn / p50 : null;
  return {
    from: fromDay(from), to: fromDay(asOf - 1),
    moneyIn: {
      actual: round(actualIn), p10: round(quantile(sim.inflowTotal, 0.1)), p50: round(p50), p90: round(quantile(sim.inflowTotal, 0.9)),
      ratio: ratio === null ? null : round(ratio, 3), percentile: round(inP, 3),
    },
    balance: {
      actual: round(actualBal), p10: round(quantile(ends, 0.1)), p50: round(quantile(ends, 0.5)), p90: round(quantile(ends, 0.9)),
      percentile: round(pct(ends, actualBal), 3),
    },
    status,
    note: status === 'below'
      ? `Money in over the last ${span} was ${ratio === null ? 'well' : `${Math.round((1 - ratio) * 100)}%`} below what was forecast ${span} ago — lower than 9 in 10 of the futures thought possible then.`
      : status === 'above'
        ? `Money in over the last ${span} was higher than 9 in 10 of the futures thought possible ${span} ago.`
        : `The last ${span} landed within the range forecast ${span} ago.`,
  };
}
