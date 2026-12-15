/**
 * What to change. Each change the business could make is run through the same forecast, so its effect
 * is measured, not guessed: on the chance of running out of room, the lowest cash point, cash in a year,
 * and the largest loan that would still leave room.
 */
import { dayOfMonth } from './dates.js';
import { forecast13, weeklyOutgoings } from './forecast.js';
import { maxSafeLoan, type LendingLimits } from './loan.js';
import { longRun } from './longrun.js';
import type { Model } from './model.js';
import type { Position } from './position.js';
import { NO_LEVERS, type Levers, type LoanScenario } from './scenario.js';
import { mean, round } from './stats.js';

export interface Effect {
  probTrouble13: number;
  lowestCash13: number;
  cashIn12Months: number;
  safeLoan: number;
}

export interface Action {
  id: string;
  title: string;
  why: string;
  kind: 'measured' | 'data' | 'habit';
  levers?: Partial<Levers>;
  before?: Effect;
  after?: Effect;
  /** Higher means do it first. */
  priority: number;
}

export interface Plan {
  baseline: Effect;
  actions: Action[];
  together: { levers: Levers; effect: Effect } | null;
}

interface PlanOptions { paths?: number; bandK?: number; loanTemplate: LoanScenario; limits?: LendingLimits }

/**
 * The safe-loan search stops within SAR 5,000 and runs on simulated futures, so a change of one or two
 * steps is the search's own resolution, not an effect of the action: only more than SAR 10,000 counts.
 */
export const SAFE_LOAN_RESOLUTION = 10_000;
const loanMoved = (a: Effect, b: Effect) => Math.abs(a.safeLoan - b.safeLoan) > SAFE_LOAN_RESOLUTION;

function measure(m: Model, lv: Levers, o: PlanOptions): Effect {
  const paths = o.paths ?? 600;
  const f = forecast13(m, { paths, bandK: o.bandK, levers: lv });
  const t = longRun(m, 12, { paths, bandK: o.bandK, levers: lv });
  const s = maxSafeLoan(m, o.loanTemplate, { paths, bandK: o.bandK, levers: lv, limits: o.limits });
  return { probTrouble13: f.probBeyondLimit, lowestCash13: f.lowest.p10, cashIn12Months: t.months[11]!.p50, safeLoan: s.amount };
}

/** The day of the month the balance is usually highest: the best day to take an instalment. */
export function bestPaymentDay(m: Model): number {
  const byDay = Array.from({ length: 28 }, () => [] as number[]);
  for (let d = Math.max(m.history.startDay, m.asOf - 180); d < m.asOf; d++) {
    const dom = dayOfMonth(d);
    if (dom <= 28) byDay[dom - 1]!.push(m.history.balanceOn(d));
  }
  const avg = byDay.map((xs) => (xs.length ? mean(xs) : -Infinity));
  return avg.indexOf(Math.max(...avg)) + 1;
}

/** A change the owner could make that the forecast can measure: run the same futures again with its levers. */
export interface ChangeCandidate { id: string; title: string; why: string; levers: Partial<Levers> }

/** The changes worth measuring for this business: only those its own statements show could apply. */
export function changeCandidates(m: Model, pos: Position): ChangeCandidate[] {
  const wk = Math.max(1, weeklyOutgoings(m));
  const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;
  const candidates: ChangeCandidate[] = [];
  if (m.variableRatio > 0.2) {
    candidates.push({
      id: 'suppliers', title: 'Buy 5% cheaper from suppliers',
      why: `Suppliers take ${Math.round(m.variableRatio * 100)} halalas of every riyal of sales. Better terms, fewer suppliers or less waste lift every month that follows.`,
      levers: { supplierCostCutPct: 0.05 },
    });
  }
  if (pos.average.owner > 0) {
    candidates.push({
      id: 'drawings', title: 'Take 30% less out as owner drawings for a while',
      why: `Owners take ${sar(pos.average.owner)} a month on average. Leaving more in the business rebuilds its cushion fastest.`,
      levers: { drawingsCutPct: 0.3 },
    });
  }
  if (m.otherWeekly > wk * 0.1) {
    candidates.push({
      id: 'other', title: 'Cut irregular spending by 15%',
      why: `About ${sar(m.otherWeekly * 4.33)} a month goes on spending that follows no pattern (cash withdrawals, fees, one-off purchases).`,
      levers: { otherCostCutPct: 0.15 },
    });
  }
  const lumpRent = m.patterns.find((p) => (/rent/i.test(p.what) || /ejar/i.test(p.counterparty)) && p.cadence !== 'monthly' && p.cadence !== 'weekly');
  if (lumpRent) {
    candidates.push({
      id: 'rent', title: 'Ask the landlord to switch to monthly rent',
      why: `Rent of ${sar(lumpRent.amount)} leaves in one go every ${lumpRent.cadence === 'yearly' ? 'year' : lumpRent.cadence === 'half-yearly' ? 'six months' : 'quarter'}, which makes the deepest dips of the year.`,
      levers: { rentMonthly: true },
    });
  }
  const debt = m.patterns.filter((p) => p.flow === 'debt' && p.source === 'statements');
  if (debt.length) {
    const best = bestPaymentDay(m);
    const now = Math.round(mean(debt.map((p) => p.dayOfMonth)));
    if (Math.abs(best - now) >= 5) {
      candidates.push({
        id: 'instalmentDay', title: `Move loan instalments to the ${ordinal(best)} of the month`,
        why: `Instalments leave around the ${ordinal(now)}, but the balance is usually highest around the ${ordinal(best)}, after most money has come in.`,
        levers: { instalmentDay: best },
      });
    }
  }

  return candidates;
}

export function buildPlan(m: Model, pos: Position, o: PlanOptions): Plan {
  const baseline = measure(m, NO_LEVERS, o);
  const actions: Action[] = [];
  const wk = Math.max(1, weeklyOutgoings(m));
  const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;

  const candidates = changeCandidates(m, pos);

  for (const c of candidates) {
    const lv = { ...NO_LEVERS, ...c.levers };
    const after = measure(m, lv, o);
    const priority = (baseline.probTrouble13 - after.probTrouble13) * 20 + (after.cashIn12Months - baseline.cashIn12Months) / (wk * 4)
      + (after.lowestCash13 - baseline.lowestCash13) / (wk * 2) + (loanMoved(after, baseline) ? (after.safeLoan - baseline.safeLoan) / (wk * 8) : 0);
    const moved = Math.abs(after.cashIn12Months - baseline.cashIn12Months) > wk * 0.25 || Math.abs(after.lowestCash13 - baseline.lowestCash13) > wk * 0.25
      || Math.abs(after.probTrouble13 - baseline.probTrouble13) > 0.01 || loanMoved(after, baseline);
    if (!moved || priority <= 0) continue; // a change that makes no measurable difference is not worth asking for
    actions.push({ id: c.id, title: c.title, why: c.why, kind: 'measured', levers: c.levers, before: baseline, after, priority: round(priority * 20, 1) });
  }

  // changes the forecast cannot measure, but a lender will look for
  const dq = pos.dataQuality;
  if (dq.missingMonths.length) {
    actions.push({ id: 'missing', kind: 'data', priority: 50, title: `Load the missing statement${dq.missingMonths.length > 1 ? 's' : ''} (${dq.missingMonths.join(', ')})`,
      why: 'A missing month is left out, never counted as zero, so the picture is thinner and every range is drawn wider until it is filled.' });
  }
  if (pos.debt.unseen.length || !dq.accountLooksPrimary) {
    actions.push({ id: 'otherAccount', kind: 'data', priority: 45, title: 'Add the statements of the other account the business uses',
      why: dq.reasons.filter((r) => !r.includes('no statement')).join(' ') || 'Some regular costs are not paid from these accounts.' });
  }
  if (pos.vat.overdue.length) {
    actions.push({ id: 'vatOverdue', kind: 'habit', priority: 40, title: 'Pay the overdue VAT',
      why: `ZATCA adds late-payment penalties every month; ${sar(pos.vat.overdue.reduce((s, v) => s + v.amount, 0))} is outstanding.` });
  }
  if (pos.vat.gap !== null && Math.abs(pos.vat.gap) > 0.1) {
    actions.push({ id: 'vatGap', kind: 'habit', priority: 25, title: 'Reconcile VAT returns with the bank',
      why: `Sales reaching the bank differ from the sales declared by ${Math.round(Math.abs(pos.vat.gap) * 100)}%. Lenders check this first.` });
  }
  if (pos.bounces90 > 0) {
    actions.push({ id: 'bounces', kind: 'habit', priority: 30, title: 'Keep enough in the account on payment days',
      why: `${pos.bounces90} payment${pos.bounces90 > 1 ? 's' : ''} came back unpaid in 90 days. Each one stays on the record lenders read for months.` });
  }
  if (pos.payers.largest && pos.payers.largestShare > 0.3) {
    actions.push({ id: 'concentration', kind: 'habit', priority: 15, title: 'Win more customers',
      why: `${pos.payers.largest} pays ${Math.round(pos.payers.largestShare * 100)}% of money in. Losing it is the largest single risk in the forecast.` });
  }
  if (pos.bufferWeeks !== null && pos.bufferWeeks < 4) {
    const target = 4 * wk;
    actions.push({ id: 'cushion', kind: 'habit', priority: 20, title: `Build the cash cushion to ${sar(target)}`,
      why: `Cash covers ${pos.bufferWeeks.toFixed(1)} weeks of outgoings today. Four weeks absorbs a bad month without touching the overdraft.` });
  }

  actions.sort((a, b) => b.priority - a.priority);
  const helpful = actions.filter((a) => a.kind === 'measured' && a.after && a.before && (a.after.cashIn12Months > a.before.cashIn12Months || a.after.probTrouble13 < a.before.probTrouble13));
  let together: Plan['together'] = null;
  if (helpful.length > 1) {
    const levers = helpful.reduce((lv, a) => ({ ...lv, ...a.levers }), { ...NO_LEVERS });
    together = { levers, effect: measure(m, levers, o) };
  }
  return { baseline, actions, together };
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}
