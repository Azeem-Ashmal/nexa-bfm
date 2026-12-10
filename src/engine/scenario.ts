/**
 * What-ifs: a loan the business might take, and changes it might make. Both are applied to the same
 * model and run with the same random draws as the plain forecast, so a difference between two results
 * comes from the change, not from chance.
 */
import { addDays, fromDay, toDay, type ISODate } from './dates.js';
import type { Model } from './model.js';
import { sameParty, type RecurringPattern } from './schedule.js';

export type LoanUse = 'working-capital' | 'growth' | 'equipment' | 'refinance';

export interface LoanScenario {
  amount: number;
  tenorMonths: number;
  /** Yearly profit rate, e.g. 0.12. */
  annualRate: number;
  /** Saudi SME finance is often quoted as a flat profit rate on the original amount. */
  rateType: 'flat' | 'reducing';
  feePct: number;
  startDate: ISODate;
  /** Day of the month the instalment is taken. */
  instalmentDay: number;
  use: LoanUse;
  /** Growth or equipment: the lift in sales once fully working, e.g. 0.15 = 15%. */
  salesUpliftPct: number;
  /** Months until the lift is fully felt. */
  rampMonths: number;
  /** New fixed costs the use brings (a second branch's rent and staff), per month. */
  extraMonthlyCosts: number;
  /** Refinance: lenders whose facilities this loan pays off. */
  refinanceLenders: string[];
  /**
   * Explicit instalments, one per month of the term (e.g. a schedule matched to the business's seasons,
   * see `matchedSchedule`). Level instalments when absent.
   */
  instalments?: number[];
}

export interface Levers {
  /** Cut what is paid to suppliers per riyal of sales by this share, e.g. 0.05 = 5% cheaper. */
  supplierCostCutPct: number;
  /** Cut owner drawings by this share. */
  drawingsCutPct: number;
  /** Cut other irregular spending by this share. */
  otherCostCutPct: number;
  /** Pay rent monthly instead of in one or two large sums (landlords often charge a little more). */
  rentMonthly: boolean;
  /** A stress: sales this much lower (negative) or higher. */
  salesChangePct: number;
  /** Move every loan instalment to this day of the month (0 = leave as is). */
  instalmentDay: number;
  /** A stress: the largest customer stops paying from today. */
  largestPayerLost?: boolean;
}

export const NO_LEVERS: Levers = {
  supplierCostCutPct: 0, drawingsCutPct: 0, otherCostCutPct: 0, rentMonthly: false, salesChangePct: 0, instalmentDay: 0,
};

export function defaultLoan(m: Model): LoanScenario {
  return {
    amount: 0, tenorMonths: 24, annualRate: 0.1, rateType: 'flat', feePct: 0.01,
    startDate: addDays(fromDay(m.asOf), 14), instalmentDay: 27, use: 'working-capital',
    salesUpliftPct: 0, rampMonths: 6, extraMonthlyCosts: 0, refinanceLenders: [],
  };
}

/** The level monthly instalment. Flat: profit on the original amount for the whole term. Reducing: an annuity. */
export function instalment(l: Pick<LoanScenario, 'amount' | 'tenorMonths' | 'annualRate' | 'rateType'>): number {
  if (l.amount <= 0 || l.tenorMonths <= 0) return 0;
  if (l.rateType === 'flat') return (l.amount * (1 + l.annualRate * (l.tenorMonths / 12))) / l.tenorMonths;
  const r = l.annualRate / 12;
  if (r === 0) return l.amount / l.tenorMonths;
  return (l.amount * r) / (1 - (1 + r) ** -l.tenorMonths);
}

/** The yearly rate the instalments really cost (what a flat rate works out to on a reducing balance). */
export function effectiveAnnualRate(l: Pick<LoanScenario, 'amount' | 'tenorMonths' | 'annualRate' | 'rateType' | 'feePct'>): number {
  const pay = instalment(l);
  const net = l.amount * (1 - l.feePct);
  if (pay <= 0 || net <= 0) return 0;
  let lo = 0, hi = 1;
  const pv = (r: number) => (r === 0 ? pay * l.tenorMonths : (pay * (1 - (1 + r) ** -l.tenorMonths)) / r);
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > net) lo = mid; else hi = mid;
  }
  return ((lo + hi) / 2) * 12;
}

export function totalProfit(l: LoanScenario): number {
  return instalment(l) * l.tenorMonths - l.amount + l.amount * l.feePct;
}

/** A model with the levers applied. The original is not changed. */
export function applyLevers(m: Model, lv: Levers): Model {
  if (lv === NO_LEVERS) return m;
  const patterns: RecurringPattern[] = [];
  for (const p of m.patterns) {
    let q = { ...p };
    if (q.flow === 'owner') q.amount *= 1 - lv.drawingsCutPct;
    if (lv.instalmentDay > 0 && q.flow === 'debt') q.dayOfMonth = lv.instalmentDay;
    const isRent = /rent/i.test(q.what) || /ejar/i.test(q.counterparty);
    if (lv.rentMonthly && isRent && (q.cadence === 'half-yearly' || q.cadence === 'yearly' || q.cadence === 'quarterly')) {
      const months = q.cadence === 'yearly' ? 12 : q.cadence === 'half-yearly' ? 6 : 3;
      q = { ...q, cadence: 'monthly', amount: (q.amount / months) * 1.03, what: `${q.what} (paid monthly)`, lastDay: m.asOf - 20, dayOfMonth: 1 };
    }
    patterns.push(q);
  }
  const lost = lv.largestPayerLost && m.largestPayer ? m.largestPayer : null;
  const onRhythm = lost !== null && m.receipts.some((r) => r.payer === lost);
  return {
    ...m,
    baseDaily: m.baseDaily * (1 + lv.salesChangePct) * (lost && !onRhythm ? 1 - m.largestPayerShare : 1),
    receipts: m.receipts.filter((r) => r.payer !== lost).map((r) => ({ ...r, amount: r.amount * (1 + lv.salesChangePct) })),
    largestPayerShare: lost ? 0 : m.largestPayerShare,
    variableRatio: m.variableRatio * (1 - lv.supplierCostCutPct),
    otherWeekly: m.otherWeekly * (1 - lv.otherCostCutPct),
    otherSmallWeekly: m.otherSmallWeekly * (1 - lv.otherCostCutPct),
    lumps: m.lumps && lv.otherCostCutPct ? { ...m.lumps, logMean: m.lumps.logMean + Math.log(Math.max(0.01, 1 - lv.otherCostCutPct)) } : m.lumps,
    patterns,
  };
}

/** Facilities a refinance pays off, with what is still owed on them. */
export function refinanced(m: Model, l: LoanScenario | null): { lenders: string[]; payoff: number } {
  if (!l || l.use !== 'refinance' || !l.refinanceLenders.length) return { lenders: [], payoff: 0 };
  let payoff = 0;
  for (const name of l.refinanceLenders) {
    for (const f of m.bureau) if (f.status === 'Active' && sameParty(f.lender, name)) payoff += f.outstanding;
  }
  return { lenders: l.refinanceLenders, payoff };
}

export function loanStartDay(l: LoanScenario): number {
  return toDay(l.startDate);
}
