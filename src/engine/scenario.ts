/**
 * What-ifs: a loan the business might take, and changes it might make. Both are applied to the same
 * model and run with the same random draws as the plain forecast, so a difference between two results
 * comes from the change, not from chance.
 */
import { COUNTRIES } from './country.js';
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
  /**
   * Share of the new money kept in the account as a cushion. None unless said otherwise: money is borrowed to be
   * spent, and counting it as cash in hand would let a loan vouch for itself.
   */
  keptShare?: number;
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
  /**
   * Raise prices by this share, e.g. 0.02. Customers buy less as prices rise: volume falls by
   * `priceElasticity` times the rise, and so does what is bought from suppliers.
   */
  priceRisePct?: number;
  priceElasticity?: number;
  /** Cut the payroll (WPS) bill by this share: rotas, overtime, unfilled roles. */
  payrollCutPct?: number;
  /** Cut electricity, water and telecom bills by this share. */
  utilitiesCutPct?: number;
  /** Cut rent by this share (a renegotiated lease). */
  rentCutPct?: number;
  /**
   * Cash freed once from working capital (customers paying sooner, suppliers paid later, a line against
   * invoices). It stays in the business for as long as the new terms hold.
   */
  cashReleased?: number;
  /** What freeing that cash costs each week (e.g. the fee on a line against invoices). */
  extraWeeklyCost?: number;
}

/** Labels of the fixed bills each cut applies to, by what the recurring payment is and who it goes to. */
export const isPayroll = (what: string, who: string) => /payroll/i.test(what) || /wps/i.test(who);
export const isUtilities = (what: string, who: string) => /utilit|bill/i.test(what) || /electric|stc|mobily|zain|water/i.test(who);
export const isRent = (what: string, who: string) => /rent/i.test(what) || /ejar/i.test(who);

export const NO_LEVERS: Levers = {
  supplierCostCutPct: 0, drawingsCutPct: 0, otherCostCutPct: 0, rentMonthly: false, salesChangePct: 0, instalmentDay: 0,
};

export function defaultLoan(m: Model): LoanScenario {
  return {
    amount: 0, tenorMonths: 24, ...COUNTRIES[m.country].loan,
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

/**
 * What the loan adds to the balance on the day it is paid out: the money received, less any loans it pays off, and
 * of what is left only the share that is kept. If paying those loans off costs more than comes in, that gap leaves.
 */
export function loanCashIn(l: Pick<LoanScenario, 'amount' | 'feePct' | 'keptShare'>, payoff = 0): number {
  const net = l.amount * (1 - l.feePct) - payoff;
  return net > 0 ? net * (l.keptShare ?? 0) : net;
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
    const rent = isRent(q.what, q.counterparty);
    if (q.flow === 'committed') {
      if (lv.payrollCutPct && isPayroll(q.what, q.counterparty)) q.amount *= 1 - lv.payrollCutPct;
      else if (lv.rentCutPct && rent) q.amount *= 1 - lv.rentCutPct;
      else if (lv.utilitiesCutPct && isUtilities(q.what, q.counterparty)) q.amount *= 1 - lv.utilitiesCutPct;
    }
    if (lv.rentMonthly && rent && (q.cadence === 'half-yearly' || q.cadence === 'yearly' || q.cadence === 'quarterly')) {
      const months = q.cadence === 'yearly' ? 12 : q.cadence === 'half-yearly' ? 6 : 3;
      q = { ...q, cadence: 'monthly', amount: (q.amount / months) * 1.03, what: `${q.what} (paid monthly)`, lastDay: m.asOf - 20, dayOfMonth: 1 };
    }
    patterns.push(q);
  }
  const lost = lv.largestPayerLost && m.largestPayer ? m.largestPayer : null;
  const onRhythm = lost !== null && m.receipts.some((r) => r.payer === lost);
  // a price rise: each sale brings in more, fewer sales are made, and suppliers are paid for the goods sold, so
  // their share of each riyal falls by the rise
  const price = lv.priceRisePct ?? 0;
  const revenue = price ? (1 + price) * Math.max(0, 1 - (lv.priceElasticity ?? 0) * price) : 1;
  const extra = lv.extraWeeklyCost ?? 0;
  return {
    ...m,
    cash0: m.cash0 + (lv.cashReleased ?? 0),
    baseDaily: m.baseDaily * (1 + lv.salesChangePct) * revenue * (lost && !onRhythm ? 1 - m.largestPayerShare : 1),
    receipts: m.receipts.filter((r) => r.payer !== lost).map((r) => ({ ...r, amount: r.amount * (1 + lv.salesChangePct) * revenue })),
    largestPayerShare: lost ? 0 : m.largestPayerShare,
    variableRatio: (m.variableRatio * (1 - lv.supplierCostCutPct)) / (1 + price),
    otherWeekly: m.otherWeekly * (1 - lv.otherCostCutPct) + extra,
    otherSmallWeekly: m.otherSmallWeekly * (1 - lv.otherCostCutPct) + extra,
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
