/**
 * The path to ready: what this owner, and this bank, could change so that a bigger loan becomes safe.
 *
 * Banks hold back lending because a business does not pass yet, not because it never could. A declined
 * application is usually one of three things: the margin is too thin to cover the debt (debt cover binds), the
 * cash runs too close to the limit (the cash checks bind), or the loan on offer is the wrong shape for the
 * business. Each has its own levers, and most of them are not the owner's at all.
 *
 * So the path is not a fixed list. For each business it:
 *  1. builds a menu of changes its own data shows could apply, each with the reason in this business's numbers:
 *     margin (supplier prices, own prices with the volume they cost, payroll, utilities, rent, irregular
 *     spending), cash (drawings, rent paid monthly, customers paying sooner, suppliers paid later, a line
 *     against invoices) and the loan itself (term, a grace period, refinancing existing debt into it, the
 *     instalment day, repayments matched to the seasons);
 *  2. measures every change alone with the same safe-loan search on the same simulated futures (loan.ts);
 *  3. searches the combinations for the plan that reaches the target with the least effort, the plan the owner
 *     is most likely to carry through, and what the bank can do on its own, and checks each plan it shows on
 *     the futures, never by adding up;
 *  4. finds, for each owner change on its own, the smallest amount that would get there (the frontier), on the
 *     loan as offered and on the longest term the bank allows;
 *  5. finds the ceiling: everything done, the bank's cap lifted, and what still holds the loan there;
 *  6. writes the debt-cover limit as a sum, so a bank officer can see which term each change moves.
 *
 * Effort and follow-through chances are stand-ins until the bank's own book shows which advice owners carry out
 * (followup.ts measures exactly that once outcomes exist). Price elasticities are stand-ins by industry.
 *
 * Tested against true futures by `UNLOCK_MODE=path npm run unlock` (docs/proof-and-ceiling.md, round 7).
 */
import { maxSafeLoan, loanFails, termMonths, turnoverCapOf, DEBT_COVER_FLOOR, type LendingLimits, type SafeLoan } from './loan.js';
import { salesPerDay, type Model } from './model.js';
import { bestPaymentDay, ordinal, SAFE_LOAN_RESOLUTION } from './plan.js';
import type { Position } from './position.js';
import { matchedSchedule } from './repay.js';
import { instalment, isPayroll, isRent, isUtilities, NO_LEVERS, type Levers, type LoanScenario } from './scenario.js';
import { simulateMonthly } from './simulate.js';
import { longRun } from './longrun.js';
import { forecast13 } from './forecast.js';
import { customerPayDelay } from './insights.js';
import { mean, quantile, round } from './stats.js';

export type Who = 'owner' | 'bank';
/** Which term of the borrowing sum a change moves (see `Capacity`). */
export type Acts = 'margin' | 'fixed costs' | 'cash' | 'loan shape' | 'existing debt';

/** One change on the menu. Options in the same group are alternatives: at most one is chosen. */
export interface ReadyOption {
  id: string;
  group: string;
  title: string;
  /** Why it matters for this business, in its own numbers. */
  why: string;
  who: Who;
  acts: Acts;
  /** 1 (a phone call) to 5 (changes how the business runs). Stand-in. */
  effort: number;
  /** Chance an owner (or the bank) carries it through, before the book shows it. Stand-in. */
  followThrough: number;
  levers?: Partial<Levers>;
  loan?: { tenorMonths?: number; graceMonths?: number; instalmentDay?: number };
  refinance?: { lenders: string[]; payoff: number };
  /** Lending the bank makes on this change besides the term loan (a line against invoices). */
  alsoLends?: number;
  /** Measured: largest safe new money with this change alone, at most the target. */
  alone: number;
  /** What it adds alone to the safe loan today. */
  adds: number;
  /** Measured past the target: the largest safe new money with this change alone, the bank's cap lifted to the
   * ceiling's. Against `PathToReady.open` it shows what a change is worth where the target or the cap hides it. */
  upTo: number;
}

export interface ReadyStep {
  id: string;
  title: string;
  why: string;
  who: Who;
  levers: Partial<Levers>;
  /** Largest safe loan with this step and every step before it. */
  safeLoan: number;
  /** What this step adds to the step before it. */
  adds: number;
}

/** Where the business stands at one point of a route: the safe loan and the debt-cover sum behind it. */
export interface RoutePoint {
  safeLoan: number;
  limitedBy: SafeLoan['limitedBy'];
  /** Cash from trading before debt in the weakest year of the term, with the changes so far made. */
  surplus: number;
  /** Most a new instalment may take each month under the bank's debt-cover floor (negative: none). */
  roomPerMonth: number;
  /** Riyals of loan each riyal of monthly instalment carries at the term so far. */
  loanPerInstalment: number;
  tenorMonths: number;
}

/** One change on a route, with the business as it stands once it and every change before it are made. */
export interface RouteStep extends RoutePoint {
  id: string;
  title: string;
  why: string;
  who: Who;
  acts: Acts;
  effort: number;
  followThrough: number;
  /** What it adds to the safe loan after the changes before it. */
  adds: number;
  /** Lending the bank makes on this change besides the term loan (a line against invoices). */
  alsoLends: number;
}

export interface ReadyPlan {
  /** 'furthest': no route reaches the target, so the ladder's changes as far as they go. 'past the cap': the
   * target is met, so the changes that show the room past it. 'turnaround': no loan is safe with every change,
   * so how far each closes the gap in cash from trading. */
  kind: 'least effort' | 'most likely' | 'bank alone' | 'furthest' | 'past the cap' | 'turnaround';
  ids: string[];
  /** Largest safe new money with the plan, checked on the futures. */
  reach: number;
  reaches: boolean;
  effort: number;
  /** Chance every change in it is carried through, if each is independent. */
  followThrough: number;
  /** The business before the route, then after each change in order (filled when `detail` is on). */
  start?: RoutePoint;
  build?: RouteStep[];
  /** Every subset of the route's changes, measured: the page lets the reader switch changes on and off. */
  combos?: { ids: string[]; safeLoan: number; limitedBy: SafeLoan['limitedBy']; surplus: number }[];
  /** Measured with the bank's cap lifted (the 'past the cap' and 'turnaround' routes). */
  capLifted?: boolean;
}

/** The smallest amount of one owner change that reaches the target on its own. */
export interface FrontierPoint {
  id: 'suppliers' | 'price' | 'payroll' | 'drawings';
  label: string;
  /** Needed on the loan as offered; null when even the most it can do is not enough. */
  needed: number | null;
  /** Needed with the longest term the bank allows. */
  neededLongTerm: number | null;
  /** When no loan is safe today: needed before any loan (SAR 50,000) is safe. */
  neededFirst: number | null;
  /** Largest safe loan with the most this change can do, on the loan as offered. */
  reachAtMost: number;
  most: number;
  unit: '%';
}

/** The debt-cover limit as a sum, from the futures without a loan. */
export interface Capacity {
  /** Cash from trading before debt, in the weakest twelve months of the term, expected. */
  weakestYearSurplus: number;
  /** Existing debt paid in those twelve months. */
  existingDebt: number;
  floor: number;
  /** Most that can go to a new loan's instalments each month: (surplus / floor - existing debt) / 12. */
  roomPerMonth: number;
  /** Riyals of loan each riyal of monthly instalment carries, at the offered term and rate. */
  loanPerInstalment: number;
  /** roomPerMonth x loanPerInstalment: the debt-cover limit by the sum. */
  bySum: number;
  /** SAR of yearly cash from trading that 1% cheaper suppliers is worth, and 1% fewer payroll costs. */
  perSupplierPoint: number;
  perPayrollPoint: number;
  /** More yearly cash from trading needed before debt cover allows any new loan (0 when it already does). */
  neededBeforeAnyLoan: number;
  /** The weakest year's cash from trading with every change on the menu made (the ceiling's changes). */
  withEverything?: number;
}

export interface Ceiling {
  /** Largest safe new money with every change on the menu made, and the bank's cap lifted. */
  amount: number;
  limitedBy: SafeLoan['limitedBy'];
  /** The bank's own cap on this business, with the changes made (sales may move). */
  cap: number;
  ids: string[];
  levers: Levers;
}

export interface PathToReady {
  target: { amount: number; source: string };
  /** Largest safe loan as things stand. */
  now: SafeLoan;
  /** Largest safe loan as things stand with the bank's cap lifted to the ceiling's: the room the cap hides. */
  open: number;
  /** Every change measured, biggest first. */
  options: ReadyOption[];
  /** The plan shown as the ladder, in the order to do it. */
  steps: ReadyStep[];
  plans: ReadyPlan[];
  frontier: FrontierPoint[];
  ceiling: Ceiling | null;
  capacity: Capacity | null;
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
  /** The loan at the end of the path: term, grace, instalment day, any refinance, any matched schedule. */
  loan: LoanScenario;
  /** Existing debt the path pays off inside the new loan (0 when none). */
  payoff: number;
  /** Other lending the path brings (a line against invoices). */
  alsoLends: number;
  /** Chance the path is carried through, from the stand-in follow-through chances. */
  followThrough: number;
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
  /** Terms the bank offers (Nexa Bank settings, permitted tenors). Stand-in: up to 48 months. */
  tenors?: number[];
  /** Measure each route change by change, and every subset of it, for the page (default true; the truth test
   * turns it off). */
  detail?: boolean;
}

const MAX_PLAN = 4;
/** Terms tried when Nexa's Bank settings name none. Stand-in, named as such on the page. */
export const STAND_IN_TENORS = [36, 48];
/** A cap past any bank's, so the ceiling shows what the business could carry rather than the bank's rule. */
const CEILING_CAP_SHARE = 0.6;

/**
 * Price elasticity a single shop faces (its customers can walk to the next one), by industry. Stand-ins, set
 * high on purpose so a price rise is never oversold: firm-level demand is far more elastic than a market's.
 */
export function priceElasticity(industry: string): number {
  if (/pharm|drug/i.test(industry)) return 0.6;
  if (/grocer|supermarket|food store/i.test(industry)) return 2;
  if (/wholesale|distribut|trading/i.test(industry)) return 2.5;
  if (/restaurant|coffee|cafe|bakery|bakeries|food service/i.test(industry)) return 1.2;
  if (/repair|workshop|automotive|service/i.test(industry)) return 1;
  return 1.5;
}

const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;
const pctS = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;

/** Yearly SAR of a recurring payment. */
function yearly(p: { amount: number; cadence: string }): number {
  const per: Record<string, number> = { weekly: 52, monthly: 12, quarterly: 4, 'half-yearly': 2, yearly: 1 };
  return p.amount * (per[p.cadence] ?? 12);
}

/** The changes worth measuring for this business: only those its own statements show could apply. */
export function readyMenu(m: Model, pos: Position, template: LoanScenario, tenors: number[]): Omit<ReadyOption, 'alone' | 'adds' | 'upTo'>[] {
  const out: Omit<ReadyOption, 'alone' | 'adds' | 'upTo'>[] = [];
  const sales = salesPerDay(m) * 365;
  const supplierYear = m.variableRatio * sales;
  const committed = m.patterns.filter((p) => p.flow === 'committed');
  const sum = (f: (what: string, who: string) => boolean) => committed.filter((p) => f(p.what, p.counterparty)).reduce((s, p) => s + yearly(p), 0);
  const payroll = sum(isPayroll), utilities = sum(isUtilities), rent = sum(isRent);
  const fixedYear = committed.reduce((s, p) => s + yearly(p), 0);

  // margin: what is paid for goods, and what goods are sold for
  if (m.variableRatio > 0.2) {
    for (const [cut, effort, ft] of [[0.02, 2, 0.65], [0.05, 3, 0.4]] as const) {
      out.push({ id: `suppliers${cut * 100}`, group: 'suppliers', who: 'owner', acts: 'margin', effort, followThrough: ft,
        title: `Buy ${cut * 100}% cheaper from suppliers`,
        why: `Suppliers take ${Math.round(m.variableRatio * 100)} halalas of every riyal, about ${sar(supplierYear)} a year, so each 1% off their prices keeps ${sar(supplierYear / 100)} a year: consolidate orders, ask for volume or early-payment discounts, cut waste.`,
        levers: { supplierCostCutPct: cut } });
    }
  }
  const eps = priceElasticity(m.industryLine);
  const netPerPoint = 1 - eps * (1 - m.variableRatio); // share of each 1% rise that is kept after lost volume
  if (netPerPoint > 0.15) {
    const pharmacy = /pharm|drug/i.test(m.industryLine);
    for (const [rise, effort, ft] of (pharmacy ? [[0.02, 2, 0.5]] : [[0.02, 2, 0.6], [0.04, 3, 0.4]]) as [number, number, number][]) {
      out.push({ id: `price${rise * 100}`, group: 'price', who: 'owner', acts: 'margin', effort, followThrough: ft,
        title: `Raise prices ${rise * 100}%${pharmacy ? ' on lines SFDA does not price' : ''}`,
        why: `With suppliers at ${Math.round(m.variableRatio * 100)}% of sales, a 1% rise keeps about ${Math.round(netPerPoint * 100)}% of itself even if customers buy ${eps}% less (a cautious assumption for ${m.industryLine.toLowerCase()}): about ${sar((sales * netPerPoint) / 100)} a year per 1%.`,
        levers: { priceRisePct: pharmacy ? rise / 2 : rise, priceElasticity: eps } });
    }
  }
  // fixed costs, named by the bill
  if (payroll > 0.05 * sales || payroll > 0.3 * fixedYear) {
    for (const [cut, effort, ft] of [[0.05, 3, 0.45], [0.1, 4, 0.25]] as const) {
      out.push({ id: `payroll${cut * 100}`, group: 'payroll', who: 'owner', acts: 'fixed costs', effort, followThrough: ft,
        title: `Trim the payroll bill ${cut * 100}%`,
        why: `Payroll is ${sar(payroll)} a year, ${pctS(payroll / Math.max(1, sales), 1)} of sales and ${Math.round((payroll / Math.max(1, fixedYear)) * 100)}% of fixed costs. Rotas matched to the busy days and less overtime move it without cutting staff.`,
        levers: { payrollCutPct: cut } });
    }
  }
  if (utilities > 24_000) {
    out.push({ id: 'utilities', group: 'utilities', who: 'owner', acts: 'fixed costs', effort: 1, followThrough: 0.7,
      title: 'Cut electricity and telecom bills 10%',
      why: `Bills run ${sar(utilities)} a year. Cooling set points, LED lighting and the right STC business plan usually take a tenth off.`,
      levers: { utilitiesCutPct: 0.1 } });
  }
  if (rent > 0.03 * sales) {
    out.push({ id: 'rentCut', group: 'rent', who: 'owner', acts: 'fixed costs', effort: 3, followThrough: 0.3,
      title: 'Renegotiate rent 10% at renewal',
      why: `Rent is ${sar(rent)} a year, ${pctS(rent / Math.max(1, sales), 1)} of sales. A longer lease is the usual trade for a lower rent.`,
      levers: { rentCutPct: 0.1 } });
  }
  if (m.otherWeekly * 52 > 0.01 * sales) {
    out.push({ id: 'other', group: 'other', who: 'owner', acts: 'fixed costs', effort: 2, followThrough: 0.6,
      title: 'Cut irregular spending 15%',
      why: `About ${sar(m.otherWeekly * 52)} a year goes on spending that follows no pattern (cash withdrawals, card spend, fees).`,
      levers: { otherCostCutPct: 0.15 } });
  }
  // cash: what leaves, when it leaves, and the money tied up between sale and payment
  if (pos.average.owner > 0) {
    out.push({ id: 'drawings', group: 'drawings', who: 'owner', acts: 'cash', effort: 2, followThrough: 0.55,
      title: 'Take 30% less out as owner drawings for a year',
      why: `Owners take ${sar(pos.average.owner)} a month. Drawings do not count against debt cover, but they drain the cash cushion the cash checks look at.`,
      levers: { drawingsCutPct: 0.3 } });
  }
  const lumpRent = m.patterns.find((p) => isRent(p.what, p.counterparty) && p.cadence !== 'monthly' && p.cadence !== 'weekly');
  if (lumpRent) {
    out.push({ id: 'rentMonthly', group: 'rentTiming', who: 'owner', acts: 'cash', effort: 2, followThrough: 0.5,
      title: 'Ask the landlord to switch to monthly rent',
      why: `Rent of ${sar(lumpRent.amount)} leaves in one go every ${lumpRent.cadence === 'yearly' ? 'year' : lumpRent.cadence === 'half-yearly' ? 'six months' : 'quarter'}, which makes the deepest dip of the year.`,
      levers: { rentMonthly: true } });
  }
  const delay = customerPayDelay(m);
  if (delay) {
    const owed = delay.days * delay.namedDaily;
    const faster = Math.min(20, Math.round(delay.days / 2));
    out.push({ id: 'collect', group: 'receivables', who: 'owner', acts: 'cash', effort: 3, followThrough: 0.4,
      title: `Get customers to pay ${faster} days sooner`,
      why: `Customers paying by transfer take about ${delay.days} days, so about ${sar(owed)} is owed to the business at any time. ${faster} days sooner frees ${sar(faster * delay.namedDaily)} once: an early-payment discount or SADAD invoices with a due date.`,
      levers: { cashReleased: round(faster * delay.namedDaily) } });
    const line = Math.floor((owed * 0.8) / 5000) * 5000;
    if (line >= 50_000) {
      out.push({ id: 'invoiceLine', group: 'receivables', who: 'bank', acts: 'cash', effort: 1, followThrough: 0.85,
        title: `A line against invoices of up to ${sar(line)}`,
        why: `${sar(owed)} is owed by customers at any time. The bank can lend 80% of it, repaid by the customers themselves: the cash gap that holds back a term loan becomes lending of its own. Priced here at 1.5% a month on the line.`,
        levers: { cashReleased: line, extraWeeklyCost: round((line * 0.015 * 12) / 52) }, alsoLends: line });
    }
  }
  if (m.variableRatio > 0.3 && m.supplierLagDays <= 7) {
    const days = 15;
    out.push({ id: 'supplierTerms', group: 'supplierTerms', who: 'owner', acts: 'cash', effort: 2, followThrough: 0.45,
      title: `Ask the main suppliers for ${days} more days to pay`,
      why: `Suppliers are paid ${m.supplierLagDays < 0 ? `about ${-m.supplierLagDays} days before` : 'within a week of'} the sales they stock. ${days} more days on ${sar(supplierYear)} a year of purchases keeps ${sar((supplierYear * days) / 365)} in the business for as long as the terms hold.`,
      levers: { cashReleased: round((supplierYear * days) / 365) } });
  }
  // the loan itself: the bank's levers
  for (const t of tenors.filter((t) => t > template.tenorMonths)) {
    out.push({ id: `tenor${t}`, group: 'tenor', who: 'bank', acts: 'loan shape', effort: 1, followThrough: 0.9,
      title: `Offer ${t} months instead of ${template.tenorMonths}`,
      why: `Debt cover is judged on a year of instalments. Over ${t} months each instalment is ${Math.round((1 - instalment({ ...template, amount: 100_000, tenorMonths: t }) / instalment({ ...template, amount: 100_000 })) * 100)}% smaller for the same amount, so the same yearly cash carries more loan.`,
      loan: { tenorMonths: t } });
  }
  out.push({ id: 'grace', group: 'grace', who: 'bank', acts: 'loan shape', effort: 1, followThrough: 0.8,
    title: 'Start repayments after 3 months',
    why: 'The first instalments land while the money is still being put to work. Three months of grace, with the profit for them added to the instalments, keeps the near-term cash checks clear.',
    loan: { graceMonths: 3 } });
  const facilities = m.bureau.filter((f) => f.status === 'Active' && f.outstanding > 0 && f.maturity && Date.parse(f.maturity) / 864e5 - m.asOf > 365);
  if (facilities.length) {
    const payoff = facilities.reduce((s, f) => s + f.outstanding, 0);
    const monthly = facilities.reduce((s, f) => s + f.monthlyInstalment, 0);
    out.push({ id: 'refinance', group: 'refinance', who: 'bank', acts: 'existing debt', effort: 2, followThrough: 0.75,
      title: `Refinance the ${facilities.length === 1 ? `${facilities[0]!.lender} facility` : `${facilities.length} existing facilities`} into the new loan`,
      why: `Existing loans take ${sar(monthly)} a month on ${sar(payoff)} still owed. Paid off inside one longer loan, the same debt costs less each month, and debt cover is judged on what leaves each month.`,
      refinance: { lenders: facilities.map((f) => f.lender), payoff } });
  }
  const debt = m.patterns.filter((p) => p.flow === 'debt' && p.source === 'statements');
  const best = bestPaymentDay(m);
  const usual = debt.length ? Math.round(mean(debt.map((p) => p.dayOfMonth))) : template.instalmentDay;
  if (Math.abs(best - usual) >= 5 || Math.abs(best - template.instalmentDay) >= 5) {
    out.push({ id: 'instalmentDay', group: 'day', who: 'bank', acts: 'loan shape', effort: 1, followThrough: 0.95,
      title: `Take instalments on the ${ordinal(best)} of the month`,
      why: `The balance is usually highest around the ${ordinal(best)}, after most money has come in; instalments now leave around the ${ordinal(debt.length ? usual : template.instalmentDay)}.`,
      levers: { instalmentDay: best }, loan: { instalmentDay: best } });
  }
  return out;
}

/** Grace months, profit included, as an explicit schedule scaled to `ref`. */
function withGrace(l: LoanScenario, grace: number, ref = 100_000): LoanScenario {
  const T = l.tenorMonths;
  const base = { ...l, amount: ref };
  const total = l.rateType === 'flat' ? ref * (1 + l.annualRate * ((T + grace) / 12))
    : instalment({ ...base, amount: ref * (1 + l.annualRate / 12) ** grace }) * T;
  const pay = total / T;
  return { ...l, amount: ref, tenorMonths: T + grace, instalments: [...Array<number>(grace).fill(0), ...Array<number>(T).fill(pay)] };
}

interface Built { template: LoanScenario; levers: Levers; payoff: number; alsoLends: number }

function build(base: LoanScenario, chosen: Omit<ReadyOption, 'alone' | 'adds' | 'upTo'>[]): Built {
  let levers: Levers = { ...NO_LEVERS };
  let t: LoanScenario = { ...base, instalments: undefined };
  let grace = 0, payoff = 0, alsoLends = 0;
  for (const o of chosen) {
    // cash freed by different changes adds up (suppliers paid later and customers paying sooner); so do their costs
    const cash = (levers.cashReleased ?? 0) + (o.levers?.cashReleased ?? 0), cost = (levers.extraWeeklyCost ?? 0) + (o.levers?.extraWeeklyCost ?? 0);
    levers = { ...levers, ...o.levers, cashReleased: cash || undefined, extraWeeklyCost: cost || undefined };
    if (o.loan?.tenorMonths) t = { ...t, tenorMonths: o.loan.tenorMonths };
    if (o.loan?.instalmentDay) t = { ...t, instalmentDay: o.loan.instalmentDay };
    if (o.loan?.graceMonths) grace = o.loan.graceMonths;
    if (o.refinance) { t = { ...t, use: 'refinance', refinanceLenders: o.refinance.lenders }; payoff = o.refinance.payoff; }
    alsoLends += o.alsoLends ?? 0;
  }
  if (grace > 0) t = withGrace(t, grace);
  return { template: t, levers, payoff, alsoLends };
}

export function pathToReady(m: Model, pos: Position, o: ReadyOptions): PathToReady {
  const paths = o.paths ?? 500;
  const floor = o.limits?.debtCoverFloor ?? DEBT_COVER_FLOOR;
  const now = maxSafeLoan(m, o.loanTemplate, { paths, bandK: o.bandK, limits: o.limits });
  const target = o.target && o.target.amount > 0 ? o.target : { amount: now.turnoverCap, source: "the bank's turnover cap" };
  const reached = (x: number) => x >= target.amount - SAFE_LOAN_RESOLUTION / 2;
  const tenors = (o.tenors?.length ? o.tenors : STAND_IN_TENORS).filter((t) => t <= 60);
  const menu = readyMenu(m, pos, o.loanTemplate, tenors);

  // every search stops at the target: past it, more room changes nothing on the path
  const memo = new Map<string, SafeLoan>();
  const measure = (chosen: Omit<ReadyOption, 'alone' | 'adds' | 'upTo'>[], limits = o.limits, stopAt: number | null = target.amount): SafeLoan => {
    const key = `${chosen.map((c) => c.id).sort().join('+')}|${limits?.turnoverCapShare ?? ''}|${stopAt}`;
    const hit = memo.get(key);
    if (hit) return hit;
    const b = build(o.loanTemplate, chosen);
    const max = stopAt === null ? limits?.productMaximum : Math.min(limits?.productMaximum ?? Infinity, stopAt + b.payoff);
    const r = maxSafeLoan(m, b.template, { paths, bandK: o.bandK, levers: b.levers, payoff: b.payoff, limits: { ...limits, productMaximum: max } });
    memo.set(key, r);
    return r;
  };

  // how far the smallest loan is from passing each check (0 when it passes): guides the climb when no loan is safe
  const distance = (chosen: Omit<ReadyOption, 'alone' | 'adds' | 'upTo'>[]): number => {
    const b = build(o.loanTemplate, chosen);
    const l = { ...b.template, amount: b.payoff + 5000, instalments: b.template.instalments?.map((x) => (x * (b.payoff + 5000)) / b.template.amount) };
    const t = longRun(m, termMonths(b.template), { paths, bandK: o.bandK, levers: b.levers, loan: l });
    const n = forecast13(m, { paths, bandK: o.bandK, levers: b.levers, loan: l });
    const cover = t.lowestDebtCoverP50 === null ? 0 : Math.max(0, floor - t.lowestDebtCoverP50) / floor;
    return Math.max(0, t.probBeyondLimit - 0.1) + Math.max(0, n.probBeyondLimit - 0.1) + cover;
  };

  // past the target: the same search with the bank's cap lifted to the ceiling's and no stop at the target
  const lifted = { ...o.limits, turnoverCapShare: CEILING_CAP_SHARE, productMaximum: undefined };
  const detail = o.detail !== false;
  const open = detail ? measure([], lifted, null).amount : now.amount;
  const options: ReadyOption[] = menu.map((c) => {
    const alone = measure([c]).amount;
    return { ...c, alone, adds: Math.max(0, alone - now.amount), upTo: detail ? measure([c], lifted, null).amount : alone };
  }).sort((a, b) => b.adds - a.adds || b.upTo - a.upTo || a.effort - b.effort);
  const byId = new Map(options.map((x) => [x.id, x]));

  // ---- plans: search the combinations, one option per group, up to MAX_PLAN changes
  const plans: ReadyPlan[] = [];
  const useful = options.filter((x) => x.adds > SAFE_LOAN_RESOLUTION);
  const gap = target.amount - now.amount;
  type Combo = { ids: string[]; est: number; effort: number; ft: number };
  const combos: Combo[] = [];
  // the estimate that picks candidates: what each change adds to the cash a loan is paid from adds up, and a
  // longer term multiplies the loan that cash carries (the sum in `capacityOf`); every plan shown is then checked
  const estimate = (xs: ReadyOption[]) => {
    const term = xs.filter((x) => x.group === 'tenor');
    const rest = xs.filter((x) => x.group !== 'tenor').reduce((s, x) => s + x.adds, now.amount);
    return now.amount > 0 ? term.reduce((v, x) => v * (x.alone / now.amount), rest) : rest + term.reduce((s, x) => s + x.adds, 0);
  };
  const walk = (start: number, xs: ReadyOption[], groups: Set<string>) => {
    if (xs.length) combos.push({ ids: xs.map((x) => x.id), est: estimate(xs) - now.amount, effort: xs.reduce((s, x) => s + x.effort, 0), ft: xs.reduce((s, x) => s * x.followThrough, 1) });
    if (xs.length >= MAX_PLAN) return;
    for (let i = start; i < useful.length; i++) {
      const x = useful[i]!;
      if (groups.has(x.group)) continue;
      xs.push(x); groups.add(x.group);
      walk(i + 1, xs, groups);
      xs.pop(); groups.delete(x.group);
    }
  };
  if (!reached(now.amount)) walk(0, [], new Set());
  const verify = (ids: string[]) => measure(ids.map((id) => byId.get(id)!));
  const pick = (kind: ReadyPlan['kind'], pool: Combo[], order: (a: Combo, b: Combo) => number) => {
    // a combination is a candidate when its changes, added up, would close the gap; changes overlap, so each
    // candidate is checked on the futures and the first that really gets there is kept
    const cands = pool.filter((c) => c.est >= gap * 0.9).sort(order).slice(0, 8);
    let near: { c: Combo; r: SafeLoan } | null = null;
    for (const c of cands) {
      const r = verify(c.ids);
      if (reached(r.amount)) { plans.push({ kind, ids: c.ids, reach: r.amount, reaches: true, effort: c.effort, followThrough: round(c.ft, 3) }); return; }
      if (!near || r.amount > near.r.amount) near = { c, r };
    }
    // none got there: finish the closest with the one extra change, from a kind not in it yet, that best fits
    // the route (least effort, or most likely carried through)
    if (!near || near.c.ids.length >= MAX_PLAN) return;
    const inIt = new Set(near.c.ids.map((id) => byId.get(id)!.group));
    const extra = useful.filter((x) => !inIt.has(x.group)).map((x) => ({ ids: [...near!.c.ids, x.id], est: 0, effort: near!.c.effort + x.effort, ft: near!.c.ft * x.followThrough }))
      .sort(order).slice(0, 3);
    for (const c of extra) {
      const r = verify(c.ids);
      if (reached(r.amount)) { plans.push({ kind, ids: c.ids, reach: r.amount, reaches: true, effort: c.effort, followThrough: round(c.ft, 3) }); return; }
    }
  };
  if (!reached(now.amount)) {
    pick('least effort', combos, (a, b) => a.effort - b.effort || b.ft - a.ft || b.est - a.est);
    pick('most likely', combos, (a, b) => b.ft - a.ft || a.effort - b.effort || b.est - a.est);
    const bankOnly = combos.filter((c) => c.ids.every((id) => byId.get(id)!.who === 'bank'));
    pick('bank alone', bankOnly, (a, b) => b.ft - a.ft || a.effort - b.effort);
    if (!plans.some((p) => p.kind === 'bank alone') && bankOnly.length) {
      const bestBank = [...bankOnly].sort((a, b) => b.est - a.est)[0]!;
      const r = verify(bestBank.ids);
      if (r.amount - now.amount > SAFE_LOAN_RESOLUTION) plans.push({ kind: 'bank alone', ids: bestBank.ids, reach: r.amount, reaches: false, effort: bestBank.effort, followThrough: round(bestBank.ft, 3) });
    }
  }

  // ---- the ladder: the least-effort plan when one gets there; otherwise climb greedily as far as the menu goes
  let chosen: ReadyOption[] = [];
  const main = plans.find((p) => p.kind === 'least effort');
  if (main) chosen = main.ids.map((id) => byId.get(id)!);
  else if (!reached(now.amount)) {
    // no plan within MAX_PLAN changes gets there: climb as far as the menu goes, the change that adds most first.
    // When nothing yet makes any loan safe, the change that brings the business closest to passing is taken
    // (how far each check is from passing at the smallest loan), so a business with no room still gets a path.
    let left = [...options];
    let reach = now.amount;
    const strongestOf = new Map<string, ReadyOption>();
    for (const x of options) { const s0 = strongestOf.get(x.group); if (!s0 || x.alone > s0.alone || (x.alone === s0.alone && menuRank(menu, x.id) > menuRank(menu, s0.id))) strongestOf.set(x.group, x); }
    while (!reached(reach) && chosen.length < MAX_PLAN + 2 && left.length) {
      const pool = reach > 0 ? left.filter((x) => x.adds > 0).slice(0, 8) : left.filter((x) => strongestOf.get(x.group) === x);
      let best: { x: ReadyOption; r: SafeLoan; gap: number } | null = null;
      for (const x of pool) {
        const r = measure([...chosen, x]);
        const g = r.amount > 0 ? 0 : distance([...chosen, x]);
        if (!best || r.amount > best.r.amount || (r.amount === best.r.amount && (g < best.gap - 1e-9 || (Math.abs(g - best.gap) < 1e-9 && x.effort < best.x.effort)))) best = { x, r, gap: g };
      }
      if (!best) break;
      const moved = best.r.amount - reach > SAFE_LOAN_RESOLUTION || (reach === 0 && best.r.amount === 0 && best.gap < distance(chosen) - 0.01);
      if (!moved) break;
      chosen.push(best.x);
      reach = best.r.amount;
      left = left.filter((x) => x.group !== best!.x.group);
    }
    if (reach === 0) chosen = []; // changes that bring it closer but still make no loan safe are shown as the gap, not as a path
  }
  // order: biggest single effect first, each rung measured with every rung above it
  chosen.sort((a, b) => b.adds - a.adds || a.effort - b.effort);
  const steps: ReadyStep[] = [];
  let reach = now.amount;
  let limitedBy = now.limitedBy;
  for (let i = 0; i < chosen.length; i++) {
    const r = measure(chosen.slice(0, i + 1));
    const c = chosen[i]!;
    steps.push({ id: c.id, title: c.title, why: c.why, who: c.who, levers: { ...c.levers }, safeLoan: r.amount, adds: r.amount - reach });
    reach = r.amount; limitedBy = r.limitedBy;
  }
  const built = build(o.loanTemplate, chosen);

  // ---- repayments shaped around the seasons, with every step made (as before)
  let seasonal: PathToReady['seasonal'] = null;
  let loan: LoanScenario = { ...built.template };
  const at = reached(reach) ? reach : target.amount;
  const plain = !built.template.instalments && built.payoff === 0;
  const ms = at > 0 && plain ? matchedSchedule(m, { ...built.template, amount: at }, { paths, bandK: o.bandK, levers: built.levers }) : null;
  if (ms && ms.range.max - ms.range.min > 1) {
    let safe = reach;
    if (!reached(reach)) {
      const shaped = maxSafeLoan(m, { ...built.template, amount: at, instalments: ms.instalments }, { paths, bandK: o.bandK, levers: built.levers, limits: o.limits });
      if (shaped.amount - reach > SAFE_LOAN_RESOLUTION) { safe = shaped.amount; limitedBy = shaped.limitedBy; }
    }
    const k = safe > 0 ? safe / at : 0;
    const scaled = ms.instalments.map((x) => round(x * k));
    const atSafe = safe > 0 && safe !== at ? matchedSchedule(m, { ...built.template, amount: safe }, { paths, bandK: o.bandK, levers: built.levers }) : ms;
    seasonal = {
      safeLoan: safe, adds: safe - reach, instalments: scaled,
      range: { min: round(ms.range.min * k), max: round(ms.range.max * k) },
      probTroubleLevel: atSafe?.levelResult.probTrouble ?? null, probTroubleMatched: atSafe?.matchedResult.probTrouble ?? null,
    };
    if (seasonal.adds > 0) loan = { ...built.template, amount: safe, instalments: scaled };
    reach = safe;
  }

  // ---- the frontier: how much of one owner change gets there alone, on the offered term and the longest
  const longest = Math.max(o.loanTemplate.tenorMonths, ...tenors);
  const frontier: FrontierPoint[] = [];
  const FIRST_LOAN = 50_000;
  if (!reached(now.amount) && target.amount > 0) {
    const fails = (lv: Partial<Levers>, tenor: number, amount = target.amount) => loanFails(m, { ...o.loanTemplate, tenorMonths: tenor, instalments: undefined }, amount,
      { paths, bandK: o.bandK, levers: { ...NO_LEVERS, ...lv }, limits: o.limits }) !== null;
    const eps = priceElasticity(m.industryLine);
    const dims: { id: FrontierPoint['id']; label: string; most: number; lv: (x: number) => Partial<Levers>; on: boolean }[] = [
      { id: 'suppliers', label: 'Cheaper suppliers', most: 0.15, lv: (x) => ({ supplierCostCutPct: x }), on: m.variableRatio > 0.2 },
      { id: 'price', label: 'Higher prices', most: 0.1, lv: (x) => ({ priceRisePct: x, priceElasticity: eps }), on: options.some((x) => x.group === 'price') },
      { id: 'payroll', label: 'Lower payroll', most: 0.3, lv: (x) => ({ payrollCutPct: x }), on: options.some((x) => x.group === 'payroll') },
      { id: 'drawings', label: 'Lower owner drawings', most: 1, lv: (x) => ({ drawingsCutPct: x }), on: pos.average.owner > 0 },
    ];
    const smallest = (d: (typeof dims)[number], tenor: number, amount = target.amount): number | null => {
      if (fails(d.lv(d.most), tenor, amount)) return null;
      let lo = 0, hi = d.most;
      for (let i = 0; i < 6; i++) { const mid = (lo + hi) / 2; if (fails(d.lv(mid), tenor, amount)) lo = mid; else hi = mid; }
      return round(hi, 3);
    };
    for (const d of dims.filter((x) => x.on)) {
      const needed = smallest(d, o.loanTemplate.tenorMonths);
      frontier.push({ id: d.id, label: d.label, most: d.most, unit: '%', needed,
        neededLongTerm: longest > o.loanTemplate.tenorMonths ? smallest(d, longest) : null,
        neededFirst: now.amount === 0 && target.amount > FIRST_LOAN ? smallest(d, o.loanTemplate.tenorMonths, FIRST_LOAN) : null,
        reachAtMost: needed !== null ? target.amount
          : maxSafeLoan(m, o.loanTemplate, { paths, bandK: o.bandK, levers: { ...NO_LEVERS, ...d.lv(d.most) }, limits: o.limits }).amount });
    }
  }

  // ---- the ceiling: every change at its strongest, the cap lifted
  let ceiling: Ceiling | null = null;
  // the strongest option of each group is the last on the menu (2% then 5%; 36 then 48 months; customers paying
  // sooner then a line against invoices). Loan-shape changes are not always better together: a longer term
  // stretches the cash checks over more months, so the ceiling is the best of every owner change made with each
  // loan shape on its own, with all of them, and with none
  const strongest = [...new Map(menu.map((x) => [x.group, byId.get(x.id)!])).values()];
  if (strongest.length) {
    const ownerSide = strongest.filter((x) => x.who === 'owner' || x.acts === 'cash');
    const bankSide = strongest.filter((x) => !ownerSide.includes(x));
    const variants = [strongest, ownerSide, ...bankSide.map((x) => [...ownerSide, x]), chosen].filter((v) => v.length);
    let best: { r: SafeLoan; v: ReadyOption[] } | null = null;
    for (const v of variants) {
      const r = measure(v, lifted, null);
      if (!best || r.amount > best.r.amount) best = { r, v };
    }
    const b = build(o.loanTemplate, best!.v);
    const capWith = turnoverCapOf({ ...m, baseDaily: m.baseDaily * priceRevenue(b.levers) }, o.limits);
    ceiling = { amount: best!.r.amount, limitedBy: best!.r.limitedBy, cap: capWith, ids: best!.v.map((x) => x.id), levers: b.levers };
  }

  const capacity = capacityOf(m, o.loanTemplate, floor, paths, o.bandK);
  if (capacity && ceiling) {
    const all = capacityOf(m, o.loanTemplate, floor, paths, o.bandK, ceiling.levers);
    if (all) capacity.withEverything = all.weakestYearSurplus;
  }
  const ft = chosen.reduce((s, x) => s * x.followThrough, 1);
  const status0 = reached(now.amount) ? 'ready now' : reached(reach) ? 'ready with changes' : reach > now.amount ? 'partly' : 'not yet';

  // ---- routes for the page: when none reaches the target, the ladder as far as it goes; when the target is met,
  // the room past it; when no loan is safe even with everything, the gap in cash from trading. Then each route
  // change by change, and every subset of it, so the reader can see how each change gets the business there.
  if (detail) {
    const strongIds = ceiling ? ceiling.ids : [];
    if (!plans.some((p) => p.kind === 'least effort') && chosen.length) {
      const r = measure(chosen);
      plans.unshift({ kind: 'furthest', ids: chosen.map((x) => x.id), reach: r.amount, reaches: reached(r.amount), effort: chosen.reduce((s, x) => s + x.effort, 0), followThrough: round(ft, 3) });
    }
    if (ceiling && ceiling.amount > Math.max(reach, target.amount) + SAFE_LOAN_RESOLUTION && status0 !== 'not yet' && status0 !== 'partly') {
      const xs = strongIds.map((id) => byId.get(id)!).sort((a, b) => b.upTo - a.upTo || a.effort - b.effort);
      plans.push({ kind: 'past the cap', ids: xs.map((x) => x.id), reach: ceiling.amount, reaches: true, effort: xs.reduce((s, x) => s + x.effort, 0), followThrough: round(xs.reduce((s, x) => s * x.followThrough, 1), 3), capLifted: true });
    }
    if (status0 === 'not yet' && strongIds.length) {
      const xs = strongIds.map((id) => byId.get(id)!);
      plans.push({ kind: 'turnaround', ids: xs.map((x) => x.id), reach: ceiling?.amount ?? 0, reaches: false, effort: xs.reduce((s, x) => s + x.effort, 0), followThrough: round(xs.reduce((s, x) => s * x.followThrough, 1), 3), capLifted: true });
    }
    const capMemo = new Map<string, Capacity | null>();
    const point = (xs: ReadyOption[], lim: LendingLimits | undefined, stop: number | null): RoutePoint => {
      const r = measure(xs, lim, stop);
      const b = build(o.loanTemplate, xs);
      const key = xs.map((x) => x.id).sort().join('+');
      if (!capMemo.has(key)) capMemo.set(key, capacityOf(m, b.template, floor, paths, o.bandK, b.levers));
      const c = capMemo.get(key)!;
      return { safeLoan: r.amount, limitedBy: r.limitedBy, surplus: c?.weakestYearSurplus ?? 0, roomPerMonth: c?.roomPerMonth ?? 0,
        loanPerInstalment: c?.loanPerInstalment ?? 0, tenorMonths: b.template.tenorMonths };
    };
    const MAX_SHOWN = 5;
    for (const p of plans) {
      const lim = p.capLifted ? lifted : o.limits, stop = p.capLifted ? null : target.amount;
      let xs = p.ids.map((id) => byId.get(id)!);
      if (p.kind === 'turnaround') {
        // no loan moves, so the order is by what each change alone adds to cash from trading in the weakest year;
        // loan-shape changes do not change trading, so they are left out of this route
        const base = point([], lim, stop).surplus;
        xs = xs.filter((x) => x.acts !== 'loan shape' && x.acts !== 'existing debt')
          .map((x) => ({ x, g: point([x], lim, stop).surplus - base })).filter((v) => v.g > 1000)
          .sort((a, b) => b.g - a.g).slice(0, MAX_SHOWN).map((v) => v.x);
      } else if (p.kind !== 'furthest') {
        // the order to do them in: what each adds alone, biggest first (as on the ladder)
        xs = [...xs].sort((a, b) => (p.capLifted ? b.upTo - a.upTo : b.adds - a.adds) || a.effort - b.effort);
      }
      const walkRoute = (ys: ReadyOption[]) => {
        const start = point([], lim, stop);
        let prev = start.safeLoan;
        const build = ys.map((x, i) => {
          const pt = point(ys.slice(0, i + 1), lim, stop);
          const st: RouteStep = { ...pt, id: x.id, title: x.title, why: x.why, who: x.who, acts: x.acts, effort: x.effort, followThrough: x.followThrough, adds: pt.safeLoan - prev, alsoLends: x.alsoLends ?? 0 };
          prev = pt.safeLoan;
          return st;
        });
        return { start, build };
      };
      let w = walkRoute(xs);
      if (p.kind === 'past the cap') {
        // keep the changes that move it, the biggest five, and walk the route again with only those
        const keep = new Set(w.build.filter((b) => b.adds > SAFE_LOAN_RESOLUTION).sort((a, b) => b.adds - a.adds).slice(0, MAX_SHOWN).map((b) => b.id));
        xs = xs.filter((x) => keep.has(x.id));
        w = walkRoute(xs);
        p.reach = w.build.length ? w.build[w.build.length - 1]!.safeLoan : w.start.safeLoan;
      }
      p.ids = xs.map((x) => x.id);
      p.effort = xs.reduce((t, x) => t + x.effort, 0);
      p.followThrough = round(xs.reduce((t, x) => t * x.followThrough, 1), 3);
      p.start = w.start;
      p.build = w.build;
      if (xs.length <= MAX_SHOWN) {
        p.combos = [];
        for (let mask = 1; mask < 1 << xs.length; mask++) {
          const sub = xs.filter((_, i) => mask & (1 << i));
          const pt = point(sub, lim, stop);
          p.combos.push({ ids: sub.map((x) => x.id), safeLoan: pt.safeLoan, limitedBy: pt.limitedBy, surplus: pt.surplus });
        }
      }
    }
  }
  const status: PathToReady['status'] = reached(now.amount) ? 'ready now' : reached(reach) ? 'ready with changes'
    : reach > now.amount ? 'partly' : 'not yet';
  return {
    target, now, open, options, steps, plans, frontier, ceiling, capacity, seasonal, reach, limitedBy, levers: built.levers, loan,
    payoff: built.payoff, alsoLends: built.alsoLends, followThrough: round(ft, 3), status, shortBy: Math.max(0, round(target.amount - reach)),
  };
}

const menuRank = (menu: { id: string }[], id: string) => menu.findIndex((x) => x.id === id);

function priceRevenue(lv: Levers): number {
  const p = lv.priceRisePct ?? 0;
  return p ? (1 + p) * Math.max(0, 1 - (lv.priceElasticity ?? 0) * p) : 1;
}

/**
 * The debt-cover limit as a sum. From the futures without a new loan: cash from trading before debt in the
 * weakest rolling year of the term (expected), less the existing debt paid in it, gives the most a new
 * instalment may take; times the riyals of loan each riyal of instalment carries at the offered term and rate.
 * It explains the measured limit, it does not replace it: the search on the futures is what the path uses.
 */
export function capacityOf(m: Model, template: LoanScenario, floor: number, paths: number, bandK?: number, levers?: Levers): Capacity | null {
  const K = termMonths(template);
  if (K < 12) return null;
  const sim = simulateMonthly(m, K, { paths, bandK, levers });
  // as the debt-cover check reads it: each rolling year's expected cash and debt across the futures, then the
  // weakest year
  const S = new Float64Array(paths), D = new Float64Array(paths);
  let s = Infinity, d = 0;
  for (let k = 11; k < K; k++) {
    for (let p = 0; p < paths; p++) {
      let a = 0, b = 0;
      for (let j = k - 11; j <= k; j++) { a += sim.surplusBeforeDebt[p * K + j]!; b += sim.debt[p * K + j]!; }
      S[p] = a; D[p] = b;
    }
    const sk = quantile(S, 0.5);
    if (sk < s) { s = sk; d = quantile(D, 0.5); }
  }
  const per = 100_000 / instalment({ ...template, amount: 100_000 });
  const room = (s / floor - d) / 12;
  const sales = salesPerDay(m) * 365;
  const payroll = m.patterns.filter((p) => p.flow === 'committed' && isPayroll(p.what, p.counterparty)).reduce((t, p) => t + yearly(p), 0);
  return {
    weakestYearSurplus: round(s), existingDebt: round(d), floor, roomPerMonth: round(room), loanPerInstalment: round(per, 2),
    bySum: round(Math.max(0, room * per)), perSupplierPoint: round(m.variableRatio * sales / 100), perPayrollPoint: round(payroll / 100),
    neededBeforeAnyLoan: round(Math.max(0, floor * d - s)),
  };
}
