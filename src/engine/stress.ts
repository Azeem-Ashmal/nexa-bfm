/**
 * Stress testing, as insurers do it in their own risk and solvency assessment (ORSA):
 *
 * - **Named stresses.** Plausible bad things (sales down, suppliers dearer, the largest customer gone),
 *   each run through the full forecast on the same futures as the base, so the difference is the stress.
 * - **Reverse stress test.** Start from failure and work back: how far could sales fall, or supplier prices
 *   rise, before the business more likely than not runs past its limit within a year, or stops covering
 *   its loan payments from trading? That is the business's real margin of safety, in one number.
 */
import { forecast13 } from './forecast.js';
import { longRun } from './longrun.js';
import type { Model } from './model.js';
import { NO_LEVERS, type Levers } from './scenario.js';
import { round } from './stats.js';

export interface StressResult {
  id: string;
  name: string;
  probTrouble13: number;
  lowestCash13P10: number;
  probTrouble12m: number;
  cashIn12MonthsP50: number;
  lowestDebtCoverP50: number | null;
}

export interface BreakingPoint {
  /** Permanent fall in sales at which trouble within 12 months becomes more likely than not. Null: beyond 90%. */
  salesFall: number | null;
  /** Rise in supplier prices with the same effect. Null: beyond 50%. */
  supplierRise: number | null;
  /** Fall in sales at which cash from trading no longer covers loan payments (cover below 1). Null when no debt or beyond 90%. */
  salesFallToCoverOne: number | null;
}

export interface StressTest { scenarios: StressResult[]; breakingPoint: BreakingPoint }

export interface StressOptions { paths?: number; bandK?: number }

function runOne(m: Model, id: string, name: string, lv: Levers, o: StressOptions): StressResult {
  const paths = o.paths ?? 500;
  const f = forecast13(m, { paths, bandK: o.bandK, levers: lv });
  // 24 months, so debt cover is judged on full years; trouble and cash are read at month 12
  const l = longRun(m, 24, { paths, bandK: o.bandK, levers: lv });
  const m12 = l.months[11]!;
  return {
    id, name,
    probTrouble13: f.probBeyondLimit, lowestCash13P10: f.lowest.p10,
    probTrouble12m: m12.probTroubleSoFar, cashIn12MonthsP50: m12.p50, lowestDebtCoverP50: l.lowestDebtCoverP50,
  };
}

/** Smallest x in [0, hi] where bad(x) holds, by bisection (bad must only get worse as x grows). */
function firstFailure(bad: (x: number) => boolean, hi: number, steps = 7): number | null {
  if (bad(0)) return 0;
  if (!bad(hi)) return null;
  let lo = 0, up = hi;
  for (let i = 0; i < steps; i++) {
    const mid = (lo + up) / 2;
    if (bad(mid)) up = mid; else lo = mid;
  }
  return round(up, 3);
}

export function stressTest(m: Model, o: StressOptions = {}): StressTest {
  const lv = (x: Partial<Levers>): Levers => ({ ...NO_LEVERS, ...x });
  const scenarios: StressResult[] = [runOne(m, 'base', 'As things are', NO_LEVERS, o)];
  scenarios.push(runOne(m, 'sales-10', 'Sales 10% lower from today', lv({ salesChangePct: -0.1 }), o));
  scenarios.push(runOne(m, 'sales-20', 'Sales 20% lower from today', lv({ salesChangePct: -0.2 }), o));
  scenarios.push(runOne(m, 'suppliers+5', 'Suppliers 5% dearer', lv({ supplierCostCutPct: -0.05 }), o));
  if (m.largestPayer && m.largestPayerShare >= 0.1) {
    scenarios.push(runOne(m, 'customer-lost', `${m.largestPayer} stops buying`, lv({ largestPayerLost: true }), o));
  }
  scenarios.push(runOne(m, 'bad-year', 'A bad year: sales 15% lower and suppliers 5% dearer', lv({ salesChangePct: -0.15, supplierCostCutPct: -0.05 }), o));

  const paths = Math.min(o.paths ?? 500, 300);
  const trouble = (x: Partial<Levers>) => longRun(m, 12, { paths, bandK: o.bandK, levers: lv(x) }).probBeyondLimit >= 0.5;
  const hasDebt = m.patterns.some((p) => p.flow === 'debt');
  const coverBelowOne = (fall: number) => {
    const c = longRun(m, 24, { paths, bandK: o.bandK, levers: lv({ salesChangePct: -fall }) }).lowestDebtCoverP50;
    return c !== null && c < 1;
  };
  return {
    scenarios,
    breakingPoint: {
      salesFall: firstFailure((x) => trouble({ salesChangePct: -x }), 0.9),
      supplierRise: firstFailure((x) => trouble({ supplierCostCutPct: -x }), 0.5),
      salesFallToCoverOne: hasDebt ? firstFailure(coverBelowOne, 0.9) : null,
    },
  };
}
