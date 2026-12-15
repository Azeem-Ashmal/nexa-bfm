/**
 * A repayment schedule matched to the business's own seasons: instalments larger in the months the
 * forecast expects strong cash, smaller in weak ones (summer for a coffee shop, the month after Eid for a
 * grocer), with the same value to the lender at the loan's effective rate. Fixed in advance from the
 * forecast, so unlike revenue-based finance the owner knows every amount on day one.
 */
import { longRun } from './longrun.js';
import type { Model } from './model.js';
import { firstDayOfMonth, monthOfDay } from './dates.js';
import { instalment, loanStartDay, type Levers, type LoanScenario } from './scenario.js';
import { simulateMonthly } from './simulate.js';
import { round } from './stats.js';

export interface ScheduleResult {
  probTrouble: number;
  lowestCashP10: number;
  lowestDebtCoverP50: number | null;
}

export interface MatchedSchedule {
  instalments: number[];
  level: number;
  /** Smallest and largest matched instalment against the level one. */
  range: { min: number; max: number };
  levelResult: ScheduleResult;
  matchedResult: ScheduleResult;
  /** Present value of both schedules at the loan's own rate: equal by construction. */
  presentValue: number;
}

/** How far a matched instalment may move from the level one. */
const SWING = 0.5;

export function matchedSchedule(m: Model, loan: LoanScenario, o: { paths?: number; bandK?: number; levers?: Levers } = {}): MatchedSchedule | null {
  if (loan.amount <= 0 || loan.tenorMonths < 3) return null;
  const paths = o.paths ?? 600;
  const level = instalment(loan);
  const offset = Math.max(0, Math.round((firstDayOfMonth(monthOfDay(loanStartDay(loan))) - firstDayOfMonth(monthOfDay(m.asOf))) / 30.4));
  const T = offset + loan.tenorMonths + 1;

  // expected room each month: cash from trading less the debt and drawings already committed
  const base = simulateMonthly(m, T, { paths, bandK: o.bandK, levers: o.levers, loan: null });
  const room = new Float64Array(T);
  for (let p = 0; p < paths; p++) {
    for (let k = 0; k < T; k++) {
      const i = p * T + k;
      room[k]! += (base.surplusBeforeDebt[i]! - base.debt[i]! - base.owner[i]!) / paths;
    }
  }
  const months = Array.from({ length: loan.tenorMonths }, (_, j) => room[Math.min(T - 1, offset + 1 + j)]!);
  const avg = months.reduce((s, x) => s + x, 0) / months.length;
  if (!(avg > 0)) return null;
  const weights = months.map((x) => Math.min(1 + SWING, Math.max(1 - SWING, x / avg)));

  // scale so the matched schedule is worth exactly the level one at the effective rate
  const r = monthlyRate(loan.amount, level, loan.tenorMonths);
  const pv = (pays: number[]) => pays.reduce((s, p, k) => s + p / (1 + r) ** (k + 1), 0);
  const pvLevel = pv(weights.map(() => level));
  const scale = pvLevel / pv(weights);
  const instalments = weights.map((w) => round(w * scale, 2));

  const run = (l: LoanScenario): ScheduleResult => {
    const lr = longRun(m, T, { paths, bandK: o.bandK, levers: o.levers, loan: l });
    return {
      probTrouble: round(lr.probBeyondLimit, 3),
      lowestCashP10: round(Math.min(...lr.months.map((x) => x.lowP10))),
      lowestDebtCoverP50: lr.lowestDebtCoverP50,
    };
  };
  return {
    instalments, level: round(level, 2),
    range: { min: round(Math.min(...instalments)), max: round(Math.max(...instalments)) },
    levelResult: run({ ...loan, instalments: undefined }),
    matchedResult: run({ ...loan, instalments }),
    presentValue: round(pvLevel),
  };
}

function monthlyRate(amount: number, pay: number, n: number): number {
  if (pay * n <= amount) return 0;
  let lo = 0, hi = 0.2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const pv = (pay * (1 - (1 + mid) ** -n)) / mid;
    if (pv > amount) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
