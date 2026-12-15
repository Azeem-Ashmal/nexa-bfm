/**
 * Helpers that read a business's own history for the quant techniques (regime switching, extreme value tails).
 */
import { dayFactor, type Model } from './model.js';
import { fitRegimes, regimeNow } from './regime.js';
import { median, round } from './stats.js';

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

/** Sales phase from a two-state regime-switching model on the weekly money in (calendar taken out). */
export interface SalesPhase {
  /** Chance the business is in its lower state now. */
  pLow: number;
  /** How many weeks a spell in the lower state tends to last. */
  spellWeeks: number;
  /** The lower state's level against the higher one, e.g. 0.78 = 22% lower. */
  levelRatio: number;
  weeks: number;
  oneState: boolean;
  /** The early-warning rule: in the lower state (9 in 10 sure), at least 15% lower, in spells that last a month or more. */
  warn: boolean;
}

/**
 * Hamilton regime switching on the last 78 weeks of money in, calendar taken out (HQ criterion, which caught
 * more young falls than BIC with no extra false alarms in regime.test.ts). Null when weeks of money in are
 * lumpy (a business paid by a few customers every few weeks has empty weeks that are not a lower level).
 */
export function salesPhase(m: Model): SalesPhase | null {
  const raw = weeklyMoneyInAdjusted(m, 78);
  const seen = raw.filter(Number.isFinite);
  if (seen.length < 26) return null;
  const mid = median(seen);
  if (!(mid > 0) || seen.filter((x) => x < 0.2 * mid).length > 2) return null;
  const fit = fitRegimes(raw.map((x) => (Number.isFinite(x) ? Math.log(Math.max(1, x)) : NaN)), { criterion: 'hq' });
  if (!fit) return null;
  const now = regimeNow(fit);
  const spellWeeks = fit.oneState ? 0 : fit.expectedDuration[fit.declining] ?? 0;
  const levelRatio = fit.oneState ? 1 : Math.exp(fit.means[fit.declining]! - fit.means[0]!);
  const pLow = fit.oneState ? 0 : now.pLowState;
  return { pLow: round(pLow, 3), spellWeeks: round(spellWeeks, 1), levelRatio: round(levelRatio, 3), weeks: seen.length, oneState: fit.oneState,
    warn: pLow >= 0.9 && levelRatio <= 0.85 && spellWeeks >= 4 };
}
