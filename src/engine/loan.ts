/**
 * What a loan would do to the business: its cash over the next 13 weeks, its margins and debt cover over
 * the whole term, and whether it leaves enough room. Every comparison is the same futures run twice,
 * once with the loan and once without.
 */
import { forecast13, type Forecast13 } from './forecast.js';
import { longRun, type LongRun } from './longrun.js';
import { salesPerDay, type Model } from './model.js';
import { effectiveAnnualRate, instalment, totalProfit, type Levers, type LoanScenario } from './scenario.js';
import { round } from './stats.js';

export interface LoanImpact {
  /** Change in profit margin over the term: the loan's cost, less what its extra sales earn (points). */
  profitMarginChangePts: number;
  monthlyInstalment: number;
  totalRepaid: number;
  totalProfit: number;
  effectiveAnnualRate: number;
  /** The instalment as a share of what the business has left each month after its existing debt. */
  instalmentShareOfSurplus: number | null;
  /** Change in net margin (after debt) over the term, in percentage points. */
  netMarginChangePts: number;
  lowestCash13: { without: number; with: number };
  probTrouble13: { without: number; with: number };
  probTroubleTerm: { without: number; with: number };
  lowestDebtCover: { p50: number | null; p10: number | null };
  /** Cash at the end of the term, expected, with against without. */
  cashAtEnd: { without: number; with: number };
  /** Extra money in over the term from the loan's use, expected. */
  extraSales: number;
  /** Growth or equipment: the first month the business is better off in cash than without the loan. */
  paysForItselfMonth: string | null;
}

export interface LoanAssessment {
  scenario: LoanScenario;
  next13: { without: Forecast13; with: Forecast13 };
  term: { without: LongRun; with: LongRun };
  impact: LoanImpact;
  verdict: { level: 'comfortable' | 'tight' | 'risky'; headline: string; reasons: string[] };
}

export interface AssessOptions {
  paths?: number;
  bandK?: number;
  levers?: Levers;
  /** Lowest debt cover the bank accepts (Nexa Bank settings); 1.25 stand-in. */
  debtCoverFloor?: number;
}

export function termMonths(l: LoanScenario): number {
  return Math.min(60, Math.max(24, l.tenorMonths + 6));
}

export function assessLoan(m: Model, l: LoanScenario, o: AssessOptions = {}): LoanAssessment {
  const paths = o.paths ?? 1500;
  const base = { paths, bandK: o.bandK, levers: o.levers };
  const months = termMonths(l);
  const w13 = forecast13(m, { ...base, loan: null });
  const l13 = forecast13(m, { ...base, loan: l });
  const wT = longRun(m, months, { ...base, loan: null });
  const lT = longRun(m, months, { ...base, loan: l });

  const pay = instalment(l);
  const tenorIdx = Math.min(months, l.tenorMonths + 1) - 1;
  const surplusAfterDebt = wT.months.slice(0, 12).reduce((s, x) => s + x.moneyInP50 * x.netMarginP50, 0) / 12;
  let extra = 0;
  for (let k = 0; k <= tenorIdx; k++) extra += lT.months[k]!.moneyInP50 - wT.months[k]!.moneyInP50;
  let pays: string | null = null;
  if (l.use === 'growth' || l.use === 'equipment') {
    for (let k = 1; k < months; k++) if (lT.months[k]!.p50 >= wT.months[k]!.p50 && lT.months[k - 1]!.p50 < wT.months[k - 1]!.p50) { pays = lT.months[k]!.month; break; }
    if (!pays && lT.months.every((x, k) => x.p50 >= wT.months[k]!.p50)) pays = lT.months[0]!.month;
  }
  const marginOver = (r: LongRun) => {
    const xs = r.months.slice(0, tenorIdx + 1);
    const inf = xs.reduce((s, x) => s + x.moneyInP50, 0);
    return inf > 0 ? xs.reduce((s, x) => s + x.moneyInP50 * x.netMarginP50, 0) / inf : 0;
  };

  // profit margin: only what the loan costs (profit and fee) and what it earns (extra sales less their supplier
  // cost, less extra running costs). Repaying the amount borrowed is not a cost, so it is left out here.
  const inflowW = wT.months.slice(0, tenorIdx + 1).reduce((s, x) => s + x.moneyInP50, 0);
  const baseProfit = marginOver(wT) * inflowW;
  const deltaProfit = extra * (1 - m.variableRatio) - l.extraMonthlyCosts * l.tenorMonths - totalProfit(l) - l.amount * l.feePct;
  const profitMarginChange = inflowW > 0 ? (baseProfit + deltaProfit) / (inflowW + extra) - baseProfit / inflowW : 0;

  const impact: LoanImpact = {
    profitMarginChangePts: round(profitMarginChange * 100, 1),
    monthlyInstalment: round(pay),
    totalRepaid: round(pay * l.tenorMonths),
    totalProfit: round(totalProfit(l)),
    effectiveAnnualRate: round(effectiveAnnualRate(l), 4),
    instalmentShareOfSurplus: surplusAfterDebt > 0 ? round(pay / surplusAfterDebt, 3) : null,
    netMarginChangePts: round((marginOver(lT) - marginOver(wT)) * 100, 1),
    lowestCash13: { without: w13.lowest.p10, with: l13.lowest.p10 },
    probTrouble13: { without: w13.probBeyondLimit, with: l13.probBeyondLimit },
    probTroubleTerm: { without: wT.probBeyondLimit, with: lT.probBeyondLimit },
    lowestDebtCover: { p50: lT.lowestDebtCoverP50, p10: lT.lowestDebtCoverP10 },
    cashAtEnd: { without: wT.months[tenorIdx]!.p50, with: lT.months[tenorIdx]!.p50 },
    extraSales: round(extra),
    paysForItselfMonth: pays,
  };
  return { scenario: l, next13: { without: w13, with: l13 }, term: { without: wT, with: lT }, impact, verdict: verdict(m, l, impact, o.debtCoverFloor ?? DEBT_COVER_FLOOR) };
}

function verdict(m: Model, l: LoanScenario, i: LoanImpact, floor: number): LoanAssessment['verdict'] {
  const reasons: string[] = [];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const cov = i.lowestDebtCover;
  let level: LoanAssessment['verdict']['level'] = 'comfortable';
  const worse = (to: LoanAssessment['verdict']['level']) => {
    const order = ['comfortable', 'tight', 'risky'];
    if (order.indexOf(to) > order.indexOf(level)) level = to;
  };
  if (i.probTroubleTerm.with > 0.25) { worse('risky'); reasons.push(`In ${pct(i.probTroubleTerm.with)} of futures the balance goes past the overdraft limit during the term.`); }
  else if (i.probTroubleTerm.with > 0.1) { worse('tight'); reasons.push(`In ${pct(i.probTroubleTerm.with)} of futures the balance goes past the overdraft limit at some point during the term.`); }
  if (i.probTrouble13.with > 0.2) { worse('risky'); reasons.push(`The next 13 weeks already carry a ${pct(i.probTrouble13.with)} chance of going past the limit.`); }
  if (cov.p50 !== null && cov.p50 < 1) { worse('risky'); reasons.push(`In its weakest months, cash from trading would not cover debt payments (cover ${cov.p50.toFixed(2)} times).`); }
  else if (cov.p50 !== null && cov.p50 < floor) { worse('tight'); reasons.push(`Debt cover drops to ${cov.p50.toFixed(2)} times in the weakest months; the bank looks for ${floor}.`); }
  if (cov.p10 !== null && cov.p10 < 0.8 && level === 'comfortable') { worse('tight'); reasons.push('In a weak year, debt cover could fall well below what lenders accept.'); }
  if (i.instalmentShareOfSurplus !== null && i.instalmentShareOfSurplus > 0.6) { worse('tight'); reasons.push(`The instalment takes ${pct(i.instalmentShareOfSurplus)} of what the business has left each month.`); }
  if (i.instalmentShareOfSurplus === null) { worse('risky'); reasons.push('The business has nothing left each month after its existing debt to pay an instalment from.'); }
  if (l.use === 'growth' || l.use === 'equipment') {
    if (i.paysForItselfMonth) reasons.push(`On the expected path, the extra sales pay the loan back in cash by ${i.paysForItselfMonth}.`);
    else reasons.push('On the expected path, the extra sales do not cover the instalments within the term.');
  }
  if (level === 'comfortable') reasons.unshift(`The instalment of SAR ${Math.round(i.monthlyInstalment).toLocaleString('en-US')} fits inside what the business generates, with room to spare in weak months.`);
  const headline = level === 'comfortable' ? 'This loan looks affordable.' : level === 'tight' ? 'This loan is affordable, but leaves little room.' : 'This loan would put the business under strain.';
  void m;
  return { level, headline, reasons };
}

// ------------------------------------------------------------------ the largest loan that still leaves room

export interface SafeLoan {
  amount: number;
  instalment: number;
  /** Which limit stopped it going higher. */
  limitedBy: 'cash' | 'debt cover' | 'turnover cap' | 'near-term cash' | 'no room';
  /** When there is no room at all: what already fails at the smallest loan. */
  noRoomBecause?: 'cash' | 'debt cover' | 'near-term cash';
  turnoverCap: number;
}

/**
 * Stand-ins used only when Nexa's Bank settings do not give the figure: a fifth of yearly sales as the
 * turnover cap, and 1.25 times debt cover. In Nexa, the bank's own settings are used.
 */
export const TURNOVER_CAP_SHARE = 0.2;
export const DEBT_COVER_FLOOR = 1.25;

export interface LendingLimits { turnoverCapShare?: number; debtCoverFloor?: number; productMaximum?: number }

type Failure = NonNullable<SafeLoan['noRoomBecause']>;

/**
 * Does a loan of this amount pass the bank's three checks on the simulated futures: the chance of going past
 * the limit over the term, debt cover in the weakest year, and cash in the next 13 weeks. Null when it passes,
 * else the first check it fails. A shaped schedule (template.instalments) keeps its shape at any amount.
 */
export function loanFails(m: Model, template: LoanScenario, amount: number, o: AssessOptions & { limits?: LendingLimits } = {}): Failure | null {
  const paths = o.paths ?? 500;
  const floor = o.limits?.debtCoverFloor ?? DEBT_COVER_FLOOR;
  const l = scaledLoan(template, amount);
  const t = longRun(m, termMonths(template), { paths, bandK: o.bandK, levers: o.levers, loan: l });
  if (t.probBeyondLimit > 0.1) return 'cash';
  if (t.lowestDebtCoverP50 !== null && t.lowestDebtCoverP50 < floor) return 'debt cover';
  const n = forecast13(m, { paths, bandK: o.bandK, levers: o.levers, loan: l });
  if (n.probBeyondLimit > 0.1) return 'near-term cash';
  return null;
}

/**
 * A shaped schedule (template.instalments, e.g. matched to the seasons) keeps its shape: every instalment scales
 * with the amount, so each amount tried is worth the same to the lender as a level loan of that size.
 */
function scaledLoan(template: LoanScenario, amount: number): LoanScenario {
  return template.instalments && template.amount > 0
    ? { ...template, amount, instalments: template.instalments.map((x) => (x * amount) / template.amount) }
    : { ...template, amount, instalments: undefined };
}

/** The bank's turnover cap for this business, in SAR 5,000 steps. */
export function turnoverCapOf(m: Model, limits?: LendingLimits): number {
  const annual = salesPerDay(m) * 365;
  return Math.floor(Math.min(annual * (limits?.turnoverCapShare ?? TURNOVER_CAP_SHARE), limits?.productMaximum ?? Infinity) / 5000) * 5000;
}

/**
 * The largest loan the forward cash path can carry, within the bank's own caps. This is a forward check
 * beside Nexa's sizing (which works from history), not a second sizing: where Nexa has an indicative
 * amount, `assessLoan` on that amount is the answer to show.
 *
 * A refinance (template.use 'refinance') first pays off the facilities it names: the amount searched and
 * reported is the new money on top of that payoff, and the payoff counts against the cap.
 */
export function maxSafeLoan(m: Model, template: LoanScenario, o: AssessOptions & { limits?: LendingLimits; payoff?: number } = {}): SafeLoan {
  const payoff = o.payoff ?? 0;
  const cap = turnoverCapOf(m, o.limits);
  const room = Math.floor((cap - payoff) / 5000) * 5000;
  const test = (x: number) => loanFails(m, template, payoff + x, o);
  const firstPay = (x: number) => {
    const l = scaledLoan(template, payoff + x);
    return round(l.instalments?.[0] ?? instalment(l));
  };
  if (room <= 0) return { amount: 0, instalment: 0, limitedBy: 'no room', turnoverCap: cap };
  const atCap = test(room);
  if (atCap === null) return { amount: room, instalment: firstPay(room), limitedBy: 'turnover cap', turnoverCap: cap };
  let lo = 0, hi = room, why: SafeLoan['limitedBy'] = atCap;
  const atSmall = test(5000);
  if (atSmall !== null) return { amount: 0, instalment: 0, limitedBy: 'no room', noRoomBecause: atSmall, turnoverCap: cap };
  for (let i = 0; i < 10 && hi - lo > 5000; i++) {
    const mid = Math.round((lo + hi) / 2 / 5000) * 5000;
    const r = test(mid);
    if (r === null) lo = mid; else { hi = mid; why = r; }
  }
  return { amount: lo, instalment: lo > 0 ? firstPay(lo) : 0, limitedBy: lo > 0 ? why : 'no room', turnoverCap: cap };
}
