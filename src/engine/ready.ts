/**
 * The path to ready: what this owner could change so that a bigger loan becomes safe, and by how much.
 *
 * Banks hold back lending because a business does not pass yet, not because it never could. This turns the
 * measured changes of the action plan into an ordered path towards a target amount: Nexa's indicative amount
 * when Nexa has sized the business, otherwise the bank's turnover cap. Each step is chosen because, added to the
 * steps before it, it raises the largest safe loan the most; every figure is the same safe-loan search
 * (loan.ts `maxSafeLoan`) run again on the same futures with the changes made, so nothing is guessed. A last
 * step shapes the repayments around the business's own weak and strong months (repay.ts `matchedSchedule`):
 * the same value to the bank, smaller instalments when cash is thin.
 *
 * Tested against true futures by `UNLOCK_MODE=path npm run unlock` (docs/proof-and-ceiling.md, round 5).
 */
import { maxSafeLoan, type LendingLimits, type SafeLoan } from './loan.js';
import type { Model } from './model.js';
import { changeCandidates, SAFE_LOAN_RESOLUTION } from './plan.js';
import type { Position } from './position.js';
import { matchedSchedule } from './repay.js';
import { NO_LEVERS, type Levers, type LoanScenario } from './scenario.js';
import { round } from './stats.js';

export interface ReadyStep {
  id: string;
  title: string;
  why: string;
  levers: Partial<Levers>;
  /** Largest safe loan with this step and every step before it. */
  safeLoan: number;
  /** What this step adds to the step before it. */
  adds: number;
}

export interface PathToReady {
  target: { amount: number; source: string };
  /** Largest safe loan as things stand. */
  now: SafeLoan;
  steps: ReadyStep[];
  /** Repayments matched to the seasons, on top of every step: the safe loan and the instalment range. */
  seasonal: {
    safeLoan: number; adds: number; instalments: number[]; range: { min: number; max: number };
    /** Chance of going past the limit during the term at that amount: level instalments against matched ones. */
    probTroubleLevel: number | null; probTroubleMatched: number | null;
  } | null;
  /** Largest safe loan at the end of the path, and what holds it there. */
  reach: number;
  limitedBy: SafeLoan['limitedBy'];
  /** Every change made on the path, together. */
  levers: Levers;
  status: 'ready now' | 'ready with changes' | 'partly' | 'not yet';
  /** How far the end of the path still falls short of the target (0 when it gets there). */
  shortBy: number;
}

export interface ReadyOptions {
  paths?: number;
  bandK?: number;
  loanTemplate: LoanScenario;
  limits?: LendingLimits;
  /** Nexa's indicative amount, when Nexa has sized the business: the target in place of the turnover cap. */
  target?: { amount: number; source: string };
}

const MAX_STEPS = 4;

export function pathToReady(m: Model, pos: Position, o: ReadyOptions): PathToReady {
  const paths = o.paths ?? 500;
  const search = (levers: Levers, template = o.loanTemplate) => maxSafeLoan(m, template, { paths, bandK: o.bandK, levers, limits: o.limits });
  const now = search(NO_LEVERS);
  const target = o.target && o.target.amount > 0 ? o.target : { amount: now.turnoverCap, source: "the bank's turnover cap" };
  const reached = (x: number) => x >= target.amount - SAFE_LOAN_RESOLUTION / 2;

  const steps: ReadyStep[] = [];
  let levers: Levers = { ...NO_LEVERS };
  let reach = now.amount;
  let limitedBy = now.limitedBy;
  // greedy: at each step, the change that adds most to the safe loan given the steps already taken
  const left = changeCandidates(m, pos);
  while (!reached(reach) && steps.length < MAX_STEPS && left.length) {
    let best: { i: number; safe: number; by: SafeLoan['limitedBy'] } | null = null;
    left.forEach((c, i) => {
      const r = search({ ...levers, ...c.levers });
      if (!best || r.amount > best.safe) best = { i, safe: r.amount, by: r.limitedBy };
    });
    const b = best as { i: number; safe: number; by: SafeLoan['limitedBy'] } | null;
    // a change of a step or two is the search's own resolution, not the change's effect (plan.ts)
    if (!b || b.safe - reach <= SAFE_LOAN_RESOLUTION) break;
    const c = left.splice(b.i, 1)[0]!;
    levers = { ...levers, ...c.levers };
    steps.push({ id: c.id, title: c.title, why: c.why, levers: c.levers, safeLoan: b.safe, adds: b.safe - reach });
    reach = b.safe;
    limitedBy = b.by;
  }

  // shape the repayments around the seasons, with every step made. If the target is still out of reach, the
  // shape is set at the target and the safe-loan search run again with it; either way, its effect on the chance
  // of trouble at the end of the path is shown against level instalments
  let seasonal: PathToReady['seasonal'] = null;
  const at = reached(reach) ? reach : target.amount;
  const ms = at > 0 ? matchedSchedule(m, { ...o.loanTemplate, amount: at }, { paths, bandK: o.bandK, levers }) : null;
  if (ms && ms.range.max - ms.range.min > 1) {
    let safe = reach;
    if (!reached(reach)) {
      const shaped = search(levers, { ...o.loanTemplate, amount: at, instalments: ms.instalments });
      if (shaped.amount - reach > SAFE_LOAN_RESOLUTION) { safe = shaped.amount; limitedBy = shaped.limitedBy; }
    }
    const k = safe > 0 ? safe / at : 0;
    const scaled = ms.instalments.map((x) => round(x * k));
    const atSafe = safe > 0 && safe !== at ? matchedSchedule(m, { ...o.loanTemplate, amount: safe }, { paths, bandK: o.bandK, levers }) : ms;
    seasonal = {
      safeLoan: safe, adds: safe - reach, instalments: scaled,
      range: { min: round(ms.range.min * k), max: round(ms.range.max * k) },
      probTroubleLevel: atSafe?.levelResult.probTrouble ?? null, probTroubleMatched: atSafe?.matchedResult.probTrouble ?? null,
    };
    reach = safe;
  }

  const status: PathToReady['status'] = reached(now.amount) ? 'ready now' : reached(reach) ? 'ready with changes'
    : reach > now.amount ? 'partly' : 'not yet';
  return { target, now, steps, seasonal, reach, limitedBy, levers, status, shortBy: Math.max(0, round(target.amount - reach)) };
}
