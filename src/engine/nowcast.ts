/**
 * The month in progress, read the way an actuary reads claims that are still coming in (reserving):
 *
 * - **Chain ladder.** Past months form a development triangle: how much of each month's money had arrived
 *   by day k, against what the month ended with. The link from "day k" to "month end" is applied to this
 *   month's money so far. Links are calendar-adjusted (a day k that holds two weekends or the start of
 *   Ramadan is not treated like an ordinary one), and Mack's formula gives the standard error.
 * - **Bornhuetter–Ferguson.** Early in a month the chain ladder rests on very little money. BF trusts what
 *   has arrived and fills only the part still to come from the forecast's own expectation (the prior).
 * - **Benktander.** Credibility between the two: the more of the month is in, the more it follows the
 *   chain ladder.
 *
 * Money in so far against what was expected by this day (actual against expected) is an early sign that the
 * month is running weak, before any month-end ratio could show it.
 */
import { daysInMonth, firstDayOfMonth, lastDayOfMonth, monthOfDay, type MonthKey } from './dates.js';
import { dayFactor, growthMultiplier, type Model } from './model.js';
import { round } from './stats.js';

export interface MonthNowcast {
  month: MonthKey;
  daysSeen: number;
  daysInMonth: number;
  soFar: number;
  /** What the forecast expected for the whole month before any of it was seen. */
  prior: number;
  /** Share of a month's money that has normally arrived by this day. */
  reportedShare: number;
  chainLadder: { ultimate: number; se: number };
  bornhuetterFerguson: number;
  benktander: number;
  /** The figure to show, with an 80% range. */
  pick: { ultimate: number; low: number; high: number };
  /** Money in so far against what was expected by this day. Below 0.85 is a warning. */
  actualVsExpected: number | null;
  monthsInTriangle: number;
}

/** Expected money in on a day, from the model (smooth sales plus customers who pay on a rhythm). */
function expectedOn(m: Model, d: number): number {
  const rhythm = m.receipts.reduce((s, r) => s + r.amount / r.everyDays, 0);
  return (m.baseDaily * dayFactor(m, d) + rhythm) * growthMultiplier(m, d - m.asOf);
}

export function nowcastMonth(m: Model): MonthNowcast | null {
  const h = m.history;
  const asOf = m.asOf;
  const month = monthOfDay(asOf);
  const a = firstDayOfMonth(month);
  const k = asOf - a;
  if (k <= 0) return null; // nothing of this month seen yet
  const inflow = h.flows.inflow;
  const sumDays = (from: number, to: number) => { let s = 0; for (let d = from; d < to; d++) s += d >= h.startDay && d < h.endDay ? inflow[h.idx(d)]! : 0; return s; };
  // share of a month's expected money that falls in its first k days (weekdays, Ramadan, month length)
  const expShare = (ma: number, mb: number) => {
    let part = 0, all = 0;
    for (let d = ma; d <= mb; d++) { const e = expectedOn(m, d); all += e; if (d < ma + k) part += e; }
    return all > 0 ? part / all : k / (mb - ma + 1);
  };

  const rows: { ck: number; cu: number; E: number }[] = [];
  for (const r of h.months().filter((x) => x.held && x.month < month).slice(-24)) {
    const ma = firstDayOfMonth(r.month), mb = lastDayOfMonth(r.month);
    const ck = sumDays(ma, ma + k), cu = sumDays(ma, mb + 1);
    if (ck > 0 && cu > 0) rows.push({ ck, cu, E: 1 / expShare(ma, mb) });
  }
  if (rows.length < 6) return null;

  // calendar-adjusted chain ladder: link = â × (expected link for this month)
  const sCk = rows.reduce((s, r) => s + r.ck, 0);
  const aHat = rows.reduce((s, r) => s + r.cu, 0) / rows.reduce((s, r) => s + r.ck * r.E, 0);
  const sigma2 = rows.reduce((s, r) => s + r.ck * (r.cu / r.ck - aHat * r.E) ** 2, 0) / (rows.length - 1);
  const eCur = 1 / expShare(a, lastDayOfMonth(month));
  const link = aHat * eCur;
  const soFar = sumDays(a, asOf);
  const cl = soFar * link;
  const mse = soFar * sigma2 + soFar ** 2 * (sigma2 / sCk) * eCur ** 2;

  let prior = 0;
  for (let d = a; d <= lastDayOfMonth(month); d++) prior += expectedOn(m, d);
  const p = Math.min(1, 1 / link);
  const bf = soFar + (1 - p) * prior;
  const gb = soFar + (1 - p) * bf; // Benktander: BF applied to its own answer
  const se = Math.sqrt(Math.max(0, mse));
  // the range: the Mack error, but never narrower than the spread of BF's unknown part
  const half = 1.2816 * Math.max(se, (1 - p) * prior * 0.15);
  return {
    month, daysSeen: k, daysInMonth: daysInMonth(month), soFar: round(soFar), prior: round(prior), reportedShare: round(p, 3),
    chainLadder: { ultimate: round(cl), se: round(se) }, bornhuetterFerguson: round(bf), benktander: round(gb),
    pick: { ultimate: round(gb), low: round(Math.max(soFar, gb - half)), high: round(gb + half) },
    actualVsExpected: prior > 0 && p > 0 ? round(soFar / (p * prior), 3) : null,
    monthsInTriangle: rows.length,
  };
}
