/**
 * The owner's seven questions, answered from the forecast the rest of BFM uses: will I run short, what do I have
 * to pay, who should be paying me, can I afford it, could I get a loan, am I making money, what should I change.
 *
 *   ownerOutlook   the facts behind the answers: when cash runs short, the room needed to get through, what is
 *                  spare after a cushion, and what the best single change does to the first risky month
 *   tryPlan        "Can I afford it?" judged on 13 weeks, on a year and on the cushion
 *   understand     a typed question matched to one of the seven, word by word, with no outside service
 *
 * Like the rest of the owner's view it decides nothing Nexa owns; the borrowing figures come from the analysis.
 */
import type { ISODate, MonthKey } from './dates.js';
import { forecast13, type Forecast13 } from './forecast.js';
import type { Analysis } from './index.js';
import { longRun, type LongRun } from './longrun.js';
import type { Model } from './model.js';
import { affordLevers, AFFORD_SAFE, AFFORD_TIGHT, billWeeks, troubleOf, type AffordInput, type BillWeek } from './owner.js';
import type { Action } from './plan.js';
import { NO_LEVERS } from './scenario.js';

/** Weeks of normal outgoings an owner should still hold in a cautious case. A stand-in until the owner can set it. */
export const CUSHION_WEEKS = 4;
const YEAR_PATHS = 600;
const down1k = (x: number) => Math.floor(x / 1000) * 1000;
const up1k = (x: number) => Math.ceil(x / 1000) * 1000;

export interface RankedAction extends Action {
  /** Cash a year from now, the largest safe loan and the lowest point: each with the change less without it. */
  gain: number;
  loanGain: number;
  lowGain: number;
}

export interface OwnerOutlook {
  /** Chance of passing the overdraft limit (zero when there is none) within 13 weeks. */
  trouble: number;
  /** The week it is most likely to happen, when the chance is 1 in 20 or more. */
  breach: ISODate | null;
  /** First later month with more than a 1 in 10 chance of running short. */
  riskMonth: MonthKey | null;
  tone: 'good' | 'watch' | 'concern';
  bills: BillWeek[];
  /** The cushion in riyals, and what could be spent today and still leave it in a cautious case. */
  cushion: number;
  spare: number;
  /** Extra room needed to stay inside the limit for all 13 weeks in a cautious case. 0 when none is. */
  shortfall: number;
  /** The measured changes, most cash first. */
  actions: RankedAction[];
  /** What the first of them does to `riskMonth`: a later month, 'never' (none in three years), or null. */
  bestMoves: MonthKey | 'never' | null;
  /** The next 12 months as things are, to set a plan against. */
  year: LongRun;
}

export function ownerOutlook(a: Analysis, m: Model): OwnerOutlook | null {
  const f = a.forecast, l = a.longRun;
  if (!f || !l) return null;
  const trouble = troubleOf(f);
  // the week by which half of the futures that run short have done so
  const by = f.ruin.survival.findIndex((s) => 1 - s >= Math.max(AFFORD_SAFE, trouble / 2));
  const breach = trouble >= AFFORD_SAFE ? f.weeks[by < 0 ? f.weeks.length - 1 : by]!.weekStart : null;
  const actions = (a.plan?.actions ?? []).filter((x) => x.before && x.after).map((x): RankedAction => ({
    ...x, gain: x.after!.cashIn12Months - x.before!.cashIn12Months, loanGain: x.after!.safeLoan - x.before!.safeLoan, lowGain: x.after!.lowestCash13 - x.before!.lowestCash13,
  })).sort((x, y) => y.gain - x.gain);
  const cushion = CUSHION_WEEKS * f.safetyLine;
  const best = actions[0];
  const bestMoves = best && best.gain > 0 && l.firstRiskMonth && !breach
    ? longRun(m, l.months.length, { paths: YEAR_PATHS, bandK: a.bandK, levers: { ...NO_LEVERS, ...best.levers } }).firstRiskMonth ?? 'never' : null;
  return {
    trouble, breach, riskMonth: l.firstRiskMonth, tone: trouble >= 0.2 ? 'concern' : breach || l.firstRiskMonth ? 'watch' : 'good',
    bills: billWeeks(f), cushion, spare: Math.max(0, down1k(f.lowest.p10 - cushion)), shortfall: Math.max(0, up1k(-f.lowest.p10 - f.overdraftLimit)),
    actions, bestMoves, year: longRun(m, 12, { paths: YEAR_PATHS, bandK: a.bandK }),
  };
}

export interface PlanResult {
  verdict: 'yes' | 'tight' | 'not for long' | 'no';
  forecast: Forecast13;
  /** Chance of passing the limit within 13 weeks, and within a year with and without the plan. */
  trouble: number;
  troubleYear: number;
  troubleYearNow: number;
  cashInYear: number;
  cashInYearNow: number;
}

/** Run a plan on the page's own futures: no when 13 weeks are not safe, "not for long" when the year is not. */
export function tryPlan(m: Model, o: OwnerOutlook, x: AffordInput, opt: { paths: number; bandK: number }): PlanResult {
  const levers = affordLevers(x);
  const f = forecast13(m, { ...opt, levers });
  const end = longRun(m, 12, { paths: YEAR_PATHS, bandK: opt.bandK, levers }).months[11]!, now = o.year.months[11]!;
  const trouble = troubleOf(f), troubleYear = Math.max(trouble, end.probTroubleSoFar);
  const verdict = trouble > AFFORD_TIGHT ? 'no' : troubleYear > AFFORD_TIGHT ? 'not for long' : f.lowest.p10 < o.cushion ? 'tight' : 'yes';
  return { verdict, forecast: f, trouble, troubleYear, troubleYearNow: Math.max(o.trouble, now.probTroubleSoFar), cashInYear: end.p50, cashInYearNow: now.p50 };
}

/** A chance in words an owner would use. */
export const oddsInWords = (p: number) => (p >= 0.95 ? 'almost certain' : p >= 0.6 ? 'more likely than not' : p >= 0.4 ? 'about 1 in 2' : p >= 0.29 ? 'about 1 in 3'
  : p >= 0.22 ? 'about 1 in 4' : p >= 0.15 ? 'about 1 in 6' : p >= 0.075 ? 'about 1 in 10' : p >= 0.03 ? 'about 1 in 20' : p >= 0.01 ? 'about 1 in 50' : 'less than 1 in 100');

export type QuestionId = 'short' | 'due' | 'owed' | 'afford' | 'loan' | 'profit' | 'change' | 'sure';
export interface Understood {
  go: QuestionId;
  /** For a plan: what is switched on, null where no amount was given. Sales change is a share. */
  plan?: { [K in keyof AffordInput]?: number | true | null };
  loan?: { amount: number | null; months: number | null };
}

const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 };

/** Match a typed question to one of the seven by the words in it. Null when none fits: better than a wrong answer. */
export function understand(question: string): Understood | null {
  const s = question.toLowerCase().replace(/[’']/g, '');
  const has = (r: RegExp) => r.test(s);
  const n = /(\d[\d,]*(?:\.\d+)?)\s*(k|m|thousand|million)?\b/.exec(s.replace(/\d+(?:\.\d+)?\s*(%|percent|weeks?|months?|years?|days?|people|staff)/g, ' '));
  const amount = n ? Number(n[1]!.replace(/,/g, '')) * (SCALE[n[2] ?? ''] ?? 1) : null;
  const share = /(\d+(?:\.\d+)?)\s*(%|percent)/.exec(s);
  if (has(/\b(borrow|loans?|financ\w*|lend\w*|credit)\b/)) {
    const months = /(\d+)\s*months?/.exec(s), years = /(\d+)\s*years?/.exec(s);
    return { go: 'loan', loan: { amount, months: months ? Number(months[1]) : years ? Number(years[1]) * 12 : null } };
  }
  const plan: NonNullable<Understood['plan']> = {};
  if (has(/\b(lose|losing|lost|leaves?)\b/) && has(/\b(customer|client)/)) plan.loseBiggestCustomer = true;
  if (has(/\b(hir(e|ing)|employ|recruit|new (person|worker|staff))/)) plan.hireMonthly = amount;
  else if (has(/\b(pay myself|my (own )?salary|draw more|take (out )?more|take home)\b/)) plan.payMyselfMonthly = amount;
  else if (has(/\b(buy|spend|purchase|equipment|van|machine|afford|renovat\w*|fit.?out)\b/)) plan.spendNow = amount;
  if (has(/\b(sales?|revenue|takings)\b/) && (share || has(/\b(fall|drop|down|rise|grow|slow)/))) {
    plan.salesChange = (has(/\b(rise|rises|grow|grows|up|increase)\b/) ? 1 : -1) * (share ? Number(share[1]) / 100 : 0.1);
  }
  if (Object.keys(plan).length) return { go: 'afford', plan };
  if (has(/\b(owe|owes|owed|late|chase|invoices?)\b|pay(ing)? me|customers?\b/)) return { go: 'owed' };
  if (has(/\b(bills?|due|vat|tax|rent|payroll|salar(y|ies)|zakat|paye|hmrc)\b|have to pay/)) return { go: 'due' };
  if (has(/\b(profit\w*|margin|losing money)\b|mak(e|ing) money|money go/)) return { go: 'profit' };
  if (has(/\b(sure|trust|accurate|reliable)\b/)) return { go: 'sure' };
  if (has(/\b(change|improve|fix|better|save|cut)\b/)) return { go: 'change' };
  if (has(/run (out|short|dry)|\b(short|enough|survive|cash|okay|ok)\b/)) return { go: 'short' };
  return null;
}
