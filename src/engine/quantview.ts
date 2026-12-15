/**
 * Helpers that read a business's own history for the quant techniques (regime switching, extreme value tails).
 */
import { dayFactor, type Model } from './model.js';

/**
 * Money in per week for the last `weeks` weeks before the as-of day, oldest first. A week not fully covered
 * by statements is NaN (a missing week, which the regime filter rolls through), not zero.
 */
export function weeklyMoneyIn(m: Model, weeks: number): number[] {
  const h = m.history;
  const out: number[] = [];
  for (let w = weeks; w >= 1; w--) {
    const a = m.asOf - 7 * w;
    if (a < h.startDay) continue;
    let covered = true;
    for (let d = a; d < a + 7; d++) if (!h.isCovered(d)) { covered = false; break; }
    out.push(covered ? h.total('inflow', a, a + 7) : NaN);
  }
  return out;
}

/**
 * The same weeks with the calendar taken out: money in divided by what the business's weekday, month and
 * Ramadan/Eid pattern alone would give, so a season is not mistaken for a change of level.
 */
export function weeklyMoneyInAdjusted(m: Model, weeks: number): number[] {
  const raw = weeklyMoneyIn(m, weeks);
  const first = m.asOf - 7 * raw.length;
  return raw.map((x, i) => {
    let f = 0;
    for (let d = first + 7 * i; d < first + 7 * i + 7; d++) f += dayFactor(m, d);
    return x / Math.max(1e-9, f / 7);
  });
}
