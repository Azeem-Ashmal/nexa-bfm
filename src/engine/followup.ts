/**
 * Did the advice work? Weeks after a plan was given, read from the statements what the owner actually
 * changed (drawings, supplier share, irregular spending, rent cadence, instalment day), then compare what
 * happened with two forecasts made back then on the same futures: as if nothing changed, and with the
 * changes as actually made. This is the experience study applied to advice: it is how the plan earns
 * (or loses) trust, and how Nexa learns which advice works for which kind of business.
 */
import { asKnownOn } from './ae.js';
import { firstDayOfMonth, fromDay, lastDayOfMonth } from './dates.js';
import { History } from './history.js';
import { buildModel } from './model.js';
import { NO_LEVERS, type Levers } from './scenario.js';
import { simulateDaily } from './simulate.js';
import { clamp, quantile, round } from './stats.js';
import type { CustomerData } from './types.js';

export interface Adoption { id: string; what: string; size: number }

export interface AdviceReview {
  from: string;
  to: string;
  adopted: Adoption[];
  actual: number;
  /** Forecast end balance made back then, as if nothing changed. */
  without: { p10: number; p50: number; p90: number };
  /** The same forecast with the changes as actually made. */
  withChanges: { p10: number; p50: number; p90: number };
  /** Effect the forecast gave the changes, and the effect seen (actual against the no-change forecast). */
  effectForecast: number;
  effectSeen: number;
  verdict: 'no change made' | 'worked as forecast' | 'better than forecast' | 'worse than forecast';
  note: string;
}

const MIN_DAYS = 28;

export function reviewAdvice(data: CustomerData, then: number, now: number, o: { paths?: number; bandK?: number } = {}): AdviceReview | null {
  const days = now - then;
  if (days < MIN_DAYS) return null;
  const h = new History(data, now);
  if (then - h.startDay < 120 || !h.isCovered(now - 1) || !h.isCovered(then)) return null;
  // whole months on each side: drawings, rent and the like are paid monthly, and a window that catches three
  // payments on one side and four on the other would read as a change that never happened
  const rows = h.months().filter((r) => r.held);
  const after = rows.filter((r) => firstDayOfMonth(r.month) >= then && lastDayOfMonth(r.month) < now);
  const prior = rows.filter((r) => lastDayOfMonth(r.month) < then).slice(-6);
  if (after.length < 1 || prior.length < 3) return null;
  const avg = (rs: typeof rows, f: (r: (typeof rows)[number]) => number) => rs.reduce((s, r) => s + f(r), 0) / rs.length;
  const rate = (flow: 'owner' | 'variable' | 'other' | 'inflow', rs: typeof rows) => avg(rs, (r) => r[flow]);

  // a change counts only when it is larger than the business's own month-to-month swing would make by
  // chance: the fall must be more than twice its standard error, judged from the months before
  const real = (before: number[], afterV: number[], minCut: number) => {
    const mb = before.reduce((s, x) => s + x, 0) / before.length, ma = afterV.reduce((s, x) => s + x, 0) / afterV.length;
    if (!(mb > 0)) return null;
    const sd = Math.sqrt(before.reduce((s, x) => s + (x - mb) ** 2, 0) / Math.max(1, before.length - 1));
    const se = sd * Math.sqrt(1 / before.length + 1 / afterV.length);
    const cut = clamp(1 - ma / mb, -1, 1);
    return cut >= minCut && mb - ma > 2 * se ? cut : null;
  };
  const adopted: Adoption[] = [];
  const lv: Levers = { ...NO_LEVERS };
  const drawCut = real(prior.map((r) => r.owner), after.map((r) => r.owner), 0.1);
  if (drawCut !== null) { lv.drawingsCutPct = round(drawCut, 3); adopted.push({ id: 'drawings', what: `Owner drawings down ${Math.round(drawCut * 100)}%`, size: drawCut }); }
  if (after.length >= 2 && prior.every((r) => r.inflow > 0) && after.every((r) => r.inflow > 0)) {
    const supCut = real(prior.map((r) => r.variable / r.inflow), after.map((r) => r.variable / r.inflow), 0.03);
    if (supCut !== null) { lv.supplierCostCutPct = round(supCut, 3); adopted.push({ id: 'suppliers', what: `Suppliers' share of sales down ${Math.round(supCut * 100)}%`, size: supCut }); }
  }
  const othCut = real(prior.map((r) => r.other), after.map((r) => r.other), 0.1);
  if (othCut !== null) { lv.otherCostCutPct = round(othCut, 3); adopted.push({ id: 'other', what: `Irregular spending down ${Math.round(othCut * 100)}%`, size: othCut }); }
  void rate;

  const past = asKnownOn(data, then);
  const m = buildModel(past, then);
  const paths = o.paths ?? 800;
  const seed = `followup|${data.id}|${then}`;
  const end = (levers: Levers) => {
    const sim = simulateDaily(m, days, { paths, bandK: o.bandK, levers, seed });
    const xs = new Float64Array(paths);
    for (let p = 0; p < paths; p++) xs[p] = sim.balance[p * days + days - 1]!;
    return { p10: round(quantile(xs, 0.1)), p50: round(quantile(xs, 0.5)), p90: round(quantile(xs, 0.9)) };
  };
  const without = end(NO_LEVERS);
  const withChanges = adopted.length ? end(lv) : without;
  // new loans and owner money are not trading: take them out of what happened
  const actual = round(h.balanceOn(now - 1) - h.total('nonOperatingIn', then, now));
  const effectForecast = round(withChanges.p50 - without.p50);
  const effectSeen = round(actual - without.p50);
  const verdict: AdviceReview['verdict'] = !adopted.length ? 'no change made'
    : actual < withChanges.p10 ? 'worse than forecast' : actual > withChanges.p90 ? 'better than forecast' : 'worked as forecast';
  const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;
  const note = !adopted.length
    ? 'None of the measured changes shows in the statements since then.'
    : verdict === 'worked as forecast'
      ? `${adopted.map((x) => x.what).join(', ')}. The forecast said this would leave about ${sar(effectForecast)} more in the bank by now; the balance landed inside the range forecast for it.`
      : verdict === 'better than forecast'
        ? `${adopted.map((x) => x.what).join(', ')}. The balance is higher than even the hopeful end of the forecast with these changes: something else improved too.`
        : `${adopted.map((x) => x.what).join(', ')}. The balance is lower than the cautious end of the forecast with these changes: something else has gone the other way, worth a look.`;
  return { from: fromDay(then), to: fromDay(now - 1), adopted, actual, without, withChanges, effectForecast, effectSeen, verdict, note };
}
