/**
 * The lender's view, derived from the same simulated futures as the owner's forecast.
 *
 *  - Probability of default as a term structure (marginal, cumulative, hazard), not one number. Default
 *    is the regulatory backstop: 90 days past due, read as the balance staying past the overdraft limit
 *    at three month-ends in a row.
 *  - IFRS 9 expected credit loss: 12-month (Stage 1) and lifetime (Stage 2), discounted at the loan's
 *    effective rate, probability-weighted over forward-looking scenarios as IFRS 9 5.5.17 requires.
 *  - Basel capital: the IRB risk-weight formula (retail or SME corporate, by exposure size) and the
 *    standardised regulatory-retail charge, for comparison.
 *  - Risk-based pricing: the rate that pays for funding, expected loss, running cost and a return on the
 *    capital held, also stated as the flat rate Saudi SME finance is quoted in.
 */
import type { Model } from './model.js';
import { addMonths, firstDayOfMonth, monthOfDay, toDay } from './dates.js';
import { instalment, loanStartDay, NO_LEVERS, type Levers, type LoanScenario } from './scenario.js';
import { simulateMonthly } from './simulate.js';
import { normCdf, normInv, round } from './stats.js';

export interface CreditOptions {
  paths?: number;
  bandK?: number;
  /** Loss given default. 45% is Basel's foundation figure for senior unsecured claims. */
  lgd?: number;
  /** Share of the loss a guarantee (for example Kafalah) would cover. */
  guaranteeCover?: number;
  costOfFunds?: number;
  /** Yearly running cost of the loan, as a share of the balance. */
  opexRate?: number;
  /** Return wanted on the capital held against the loan. */
  hurdleRate?: number;
  /** Forward-looking scenarios and weights (IFRS 9); the default set when absent. */
  scenarios?: typeof IFRS9_SCENARIOS;
}

export const CREDIT_DEFAULTS = { lgd: 0.45, guaranteeCover: 0, costOfFunds: 0.06, opexRate: 0.02, hurdleRate: 0.15 } as const;

/** IFRS 9 forward-looking scenarios and their weights. */
export const IFRS9_SCENARIOS: { id: string; name: string; weight: number; levers: Partial<Levers> }[] = [
  { id: 'base', name: 'As forecast', weight: 0.6, levers: {} },
  { id: 'down', name: 'Downturn: sales 15% lower, suppliers 3% dearer', weight: 0.3, levers: { salesChangePct: -0.15, supplierCostCutPct: -0.03 } },
  { id: 'up', name: 'Upturn: sales 5% higher', weight: 0.1, levers: { salesChangePct: 0.05 } },
];

/** Months in a row past the limit that count as default (about 90 days past due). */
export const DEFAULT_MONTHS = 3;
/** Rough SAR per EUR, only to place the business in Basel's size bands. */
const SAR_PER_EUR = 4.1;
const PD_FLOOR = 0.0005;

export interface PdPoint { month: number; marginal: number; cumulative: number; hazard: number }

export interface CreditView {
  /** Months covered: the loan's term, or 36 for the existing book. */
  horizonMonths: number;
  pdTerm: PdPoint[];
  pd12m: number;
  pdLifetime: number;
  /** Each IFRS 9 scenario's own figures. */
  scenarios: { id: string; name: string; weight: number; pd12m: number; pdLifetime: number }[];
  exposure: number;
  lgd: number;
  ecl12m: number;
  eclLifetime: number;
  /** Stage the loan would sit in today, with why. A relative test against origination needs the PD stored at origination. */
  stage: 1 | 2 | 3;
  stageReason: string;
  capital: {
    approach: 'IRB retail' | 'IRB SME corporate';
    correlation: number;
    /** Capital per riyal lent, IRB. */
    kIrb: number;
    riskWeightIrb: number;
    /** Capital per riyal lent, standardised regulatory retail (75% risk weight at 8%). */
    kStandardised: number;
  };
  pricing: {
    /** Yearly rate (reducing balance) that covers funding, expected loss, running cost and return on capital. */
    requiredRate: number;
    /** The same as a flat profit rate on the original amount. */
    requiredFlatRate: number;
    offeredRate: number | null;
    /** Offered less required, yearly. */
    margin: number | null;
    /** Expected loss per year as a share of the average balance. */
    expectedLossRate: number;
    breakdown: { funding: number; expectedLoss: number; running: number; capital: number };
  };
}

/** The monthly rate at which the instalments repay the amount: the effective interest rate, fee excluded. */
function monthlyEir(amount: number, pays: number[]): number {
  let lo = 0, hi = 0.2;
  const pv = (r: number) => pays.reduce((s, p, k) => s + p / (1 + r) ** (k + 1), 0);
  if (pv(0) <= amount) return 0;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > amount) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function schedule(l: LoanScenario): number[] {
  const level = instalment(l);
  return Array.from({ length: l.tenorMonths }, (_, k) => l.instalments?.[k] ?? level);
}

/** Basel IRB capital per unit of exposure. */
export function irbCapital(pd: number, lgd: number, opts: { retail: boolean; salesEurM: number; maturityYears: number }): { k: number; r: number } {
  const p = Math.min(0.9999, Math.max(PD_FLOOR, pd));
  let r: number, adj = 1;
  if (opts.retail) {
    const w = (1 - Math.exp(-35 * p)) / (1 - Math.exp(-35));
    r = 0.03 * w + 0.16 * (1 - w);
  } else {
    const w = (1 - Math.exp(-50 * p)) / (1 - Math.exp(-50));
    const s = Math.min(50, Math.max(5, opts.salesEurM));
    r = 0.12 * w + 0.24 * (1 - w) - 0.04 * (1 - (s - 5) / 45);
    const b = (0.11852 - 0.05478 * Math.log(p)) ** 2;
    adj = (1 + (Math.min(5, Math.max(1, opts.maturityYears)) - 2.5) * b) / (1 - 1.5 * b);
  }
  const k = (lgd * normCdf((normInv(p) + Math.sqrt(r) * normInv(0.999)) / Math.sqrt(1 - r)) - p * lgd) * adj;
  return { k: Math.max(0, k), r };
}

/**
 * The credit view of a loan (or, with `loan` null, of the debt the business already has).
 * Every scenario runs on the same random draws, so differences come from the scenario, not chance.
 */
export function creditView(m: Model, loan: LoanScenario | null, o: CreditOptions = {}): CreditView {
  const paths = o.paths ?? 1000;
  const c = { ...CREDIT_DEFAULTS, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } as Required<CreditOptions>;
  const lgd = c.lgd * (1 - c.guaranteeCover);
  const hasLoan = loan !== null && loan.amount > 0;

  // months covered and the exposure at the end of each month
  const start = hasLoan ? loanStartDay(loan) : m.asOf;
  const firstMonth = monthOfDay(m.asOf);
  const offset = hasLoan ? Math.max(0, Math.round((firstDayOfMonth(monthOfDay(start)) - firstDayOfMonth(firstMonth)) / 30.4)) : 0;
  let T: number;
  let ead: number[];
  let rMonthly: number;
  let pays: number[] = [];
  if (hasLoan) {
    pays = schedule(loan);
    T = offset + loan.tenorMonths + 1;
    rMonthly = monthlyEir(loan.amount, pays);
    ead = Array.from({ length: T }, (_, k) => {
      const j = k - offset; // instalments paid by the end of month k (the first is due the month after the start)
      if (j < 0) return 0;
      // what is still owed: the remaining instalments valued at the effective rate
      return pays.slice(j).reduce((s, p, i) => s + p / (1 + rMonthly) ** (i + 1), 0);
    });
  } else {
    T = 36;
    rMonthly = c.costOfFunds / 12;
    const active = m.bureau.filter((f) => f.status === 'Active' && f.outstanding > 0);
    ead = Array.from({ length: T }, (_, k) => active.reduce((s, f) => {
      const left = f.maturity ? Math.max(1, Math.round((firstDayOfMonth(monthOfDay(toDay(f.maturity))) - firstDayOfMonth(firstMonth)) / 30.4)) : 36;
      return s + f.outstanding * Math.max(0, 1 - k / left);
    }, 0));
  }

  // default month per path and scenario
  const marg = new Float64Array(T);
  const scen: CreditView['scenarios'] = [];
  for (const sc of o.scenarios ?? IFRS9_SCENARIOS) {
    const levers = Object.keys(sc.levers).length ? { ...NO_LEVERS, ...sc.levers } : NO_LEVERS;
    const sim = simulateMonthly(m, T, { paths, bandK: o.bandK, levers, loan: hasLoan ? loan : null });
    const limit = -m.overdraftLimit;
    const local = new Float64Array(T);
    for (let p = 0; p < paths; p++) {
      let run = 0;
      for (let k = 0; k < T; k++) {
        run = sim.cash[p * T + k]! < limit ? run + 1 : 0;
        if (run >= DEFAULT_MONTHS) { local[k]! += 1 / paths; break; }
      }
    }
    let cum12 = 0, cumAll = 0;
    for (let k = 0; k < T; k++) {
      marg[k]! += sc.weight * local[k]!;
      cumAll += local[k]!;
      if (k < offset + 12) cum12 += local[k]!;
    }
    scen.push({ id: sc.id, name: sc.name, weight: sc.weight, pd12m: round(cum12, 4), pdLifetime: round(cumAll, 4) });
  }

  const pdTerm: PdPoint[] = [];
  let cum = 0;
  for (let k = 0; k < T; k++) {
    const surv = 1 - cum;
    cum += marg[k]!;
    pdTerm.push({ month: k + 1, marginal: round(marg[k]!, 5), cumulative: round(cum, 5), hazard: round(surv > 0 ? marg[k]! / surv : 0, 5) });
  }
  const pd12 = pdTerm[Math.min(T, offset + 12) - 1]!.cumulative;
  const pdLife = cum;

  // expected credit loss: sum over months of marginal PD × exposure × LGD, discounted
  let ecl12 = 0, eclLife = 0, expYears = 0, lossUndisc = 0;
  for (let k = 0; k < T; k++) {
    const df = 1 / (1 + rMonthly) ** (k + 1);
    const loss = marg[k]! * ead[k]! * lgd;
    eclLife += loss * df;
    lossUndisc += loss;
    if (k < offset + 12) ecl12 += loss * df;
    expYears += ead[k]! / 12;
  }
  const exposure = hasLoan ? loan.amount : ead[0]!;
  // already in default: past the limit at each of the last three month-ends (credit-impaired, Stage 3)
  let pastDue = 0;
  for (let j = 0, mk = monthOfDay(m.asOf); j < 3; j++) {
    mk = addMonths(mk, -1);
    const end = firstDayOfMonth(addMonths(mk, 1)) - 1;
    if (end >= m.history.startDay && m.history.balanceOn(end) < -m.overdraftLimit) pastDue++;
  }
  const stage: 1 | 2 | 3 = pastDue >= DEFAULT_MONTHS ? 3 : pd12 >= 0.2 || pdLife >= 0.3 ? 2 : 1;
  const stageReason = stage === 3
    ? 'The balance has been past the limit at each of the last three month-ends: credit-impaired.'
    : stage === 2
      ? `A ${Math.round(pd12 * 100)}% chance of default within 12 months (${Math.round(pdLife * 100)}% over the term) is past the absolute backstop for a significant increase in credit risk.`
      : 'Credit risk is not high in absolute terms. Once lent, compare against the PD stored at origination for the relative test.';

  // Basel capital, on the one-year PD
  const salesEurM = (m.baseDaily * 365) / SAR_PER_EUR / 1e6;
  // Basel's retail test is on everything the borrower owes (CRE30.25), not this loan alone
  const owedAlready = m.bureau.filter((f) => f.status === 'Active').reduce((s, f) => s + f.outstanding, 0);
  const totalOwed = hasLoan ? owedAlready + loan.amount : owedAlready;
  const retail = totalOwed / SAR_PER_EUR <= 1e6 && salesEurM < 50;
  const maturity = hasLoan ? Math.max(1, loan.tenorMonths / 12 / 2 + 0.5) : 2.5; // amortising: about half the term
  const irb = irbCapital(pd12, lgd, { retail, salesEurM, maturityYears: maturity });
  const kStd = 0.75 * 0.08;

  // risk-based price: r = funding on the debt-funded part + expected loss + running cost + hurdle on capital
  const elRate = expYears > 0 ? lossUndisc / expYears : 0;
  const k = irb.k;
  const breakdown = { funding: c.costOfFunds * (1 - k), expectedLoss: elRate, running: c.opexRate, capital: c.hurdleRate * k };
  const required = breakdown.funding + breakdown.expectedLoss + breakdown.running + breakdown.capital;
  let requiredFlat = required;
  let offered: number | null = null;
  if (hasLoan) {
    const n = loan.tenorMonths, r = required / 12;
    const annuity = r === 0 ? 1 / n : r / (1 - (1 + r) ** -n);
    requiredFlat = (annuity * n - 1) * (12 / n);
    offered = monthlyEir(loan.amount * (1 - loan.feePct), pays) * 12;
  }
  return {
    horizonMonths: T, pdTerm, pd12m: round(pd12, 4), pdLifetime: round(pdLife, 4), scenarios: scen,
    exposure: round(exposure), lgd: round(lgd, 3), ecl12m: round(ecl12), eclLifetime: round(eclLife), stage, stageReason,
    capital: { approach: retail ? 'IRB retail' : 'IRB SME corporate', correlation: round(irb.r, 4), kIrb: round(k, 4), riskWeightIrb: round(k * 12.5, 3), kStandardised: kStd },
    pricing: {
      requiredRate: round(required, 4), requiredFlatRate: round(requiredFlat, 4), offeredRate: offered === null ? null : round(offered, 4),
      margin: offered === null ? null : round(offered - required, 4), expectedLossRate: round(elRate, 4),
      breakdown: { funding: round(breakdown.funding, 4), expectedLoss: round(breakdown.expectedLoss, 4), running: round(breakdown.running, 4), capital: round(breakdown.capital, 4) },
    },
  };
}
