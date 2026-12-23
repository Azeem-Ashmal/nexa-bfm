/**
 * Everything the forecast needs, measured from the business's own history: today's level of sales,
 * its weekly rhythm, how Ramadan and the Eids move it (by Hijri date), its growth, how much its sales
 * wobble week to week, what it pays suppliers per riyal of sales, and the payments it already knows about.
 *
 * Where the business's own history is thin, patterns lean on what is typical for its industry line and
 * move towards its own figures as its history grows.
 */
import {
  EVENTS, firstDayOfMonth, lastDayOfMonth, monthNumber, toDay, weekday, type CalendarEvent,
} from './dates.js';
import { COUNTRIES, countryOf, type CountryId } from './country.js';
import { classify, History, OPERATING_RECEIPTS } from './history.js';
import { detectRecurring, sameParty, vatPlan, type RecurringPattern, type VatPlan } from './schedule.js';
import { clamp, mean, median, round, std } from './stats.js';
import { credibility, fitQuasiPoisson } from './glm.js';
import type { BureauFacility, CustomerData } from './types.js';

type EventKey = Exclude<CalendarEvent, 'none'>;

/** What is typical for an industry line. Used only until the business's own history says otherwise. */
const INDUSTRY_PRIORS: Record<string, Record<EventKey, number>> = {
  'Full-Service Restaurants': { 'pre-ramadan': 1.0, ramadan: 1.25, 'eid-al-fitr': 1.4, 'eid-al-adha': 1.2, 'national-holiday': 1.2 },
  'Coffee Shops': { 'pre-ramadan': 1.0, ramadan: 1.15, 'eid-al-fitr': 1.3, 'eid-al-adha': 1.15, 'national-holiday': 1.25 },
  'Pharmacies and drug stores': { 'pre-ramadan': 1.0, ramadan: 1.0, 'eid-al-fitr': 0.85, 'eid-al-adha': 0.9, 'national-holiday': 0.9 },
  'Grocery Stores, Supermarkets': { 'pre-ramadan': 1.35, ramadan: 1.15, 'eid-al-fitr': 0.9, 'eid-al-adha': 1.2, 'national-holiday': 1.0 },
  Bakeries: { 'pre-ramadan': 1.05, ramadan: 1.25, 'eid-al-fitr': 1.3, 'eid-al-adha': 1.1, 'national-holiday': 1.0 },
  Wholesale: { 'pre-ramadan': 1.2, ramadan: 0.9, 'eid-al-fitr': 0.4, 'eid-al-adha': 0.5, 'national-holiday': 0.3 },
  'Automotive Repair Shops': { 'pre-ramadan': 1.0, ramadan: 0.85, 'eid-al-fitr': 0.5, 'eid-al-adha': 0.6, 'national-holiday': 0.6 },
};
/** The industry lines the model has its own seasonal figures for; any other line uses a neutral default. */
export const INDUSTRY_LINES: string[] = Object.keys(INDUSTRY_PRIORS);
const DEFAULT_PRIOR: Record<EventKey, number> = { 'pre-ramadan': 1.0, ramadan: 1.0, 'eid-al-fitr': 0.8, 'eid-al-adha': 0.85, 'national-holiday': 0.85 };

/** How many observed days make a business's own pattern count as much as the industry's. */
const PRIOR_STRENGTH_DAYS = 20;

export interface EventPattern {
  factor: number;
  own: number | null;
  industry: number;
  daysSeen: number;
  /** How much the business's own evidence counts against the industry figure (0–1). */
  credibility: number;
}

/**
 * 'glm': factors, trend and their uncertainty from a quasi-Poisson GLM with credibility blending (default).
 * 'classic': ratio estimates with fixed shrinkage. Both kept so the backtest can compare them.
 */
export type ModelMethod = 'glm' | 'classic';
export const DEFAULT_METHOD: ModelMethod = 'glm';
/**
 * `priors`: 'industry' (default) uses INDUSTRY_PRIORS; 'neutral' assumes no calendar effect until the
 * business's own history shows one. The backtest runs both, because on the generated sample the industry
 * priors are the generator's own settings and would otherwise flatter the result.
 */
export interface ModelOptions {
  method?: ModelMethod;
  horizonDays?: number;
  priors?: 'industry' | 'neutral';
  /**
   * Check today's level against the last four weeks (default on): see LEVEL_GATE. Off inside the check itself,
   * and for comparisons in the proof harness.
   */
  levelCheck?: boolean;
  /** Months of statements from which the GLM fits Gregorian month effects (with credibility). Default GLM_MONTHS_FROM. */
  monthsFrom?: number;
  /** Let supplier payments run ahead of money received, for businesses that sell on credit (default on). */
  supplierLead?: boolean;
}

/**
 * The level check. The model as it stood four weeks ago forecasts those four weeks; when the money that came in
 * differs by more than this share (or twice the business's own four-week wobble, if larger), today's level is
 * moved halfway towards it. Measured in docs/proof-and-ceiling.md: after a sales fall or a drifting level it
 * cuts the cash forecast's error by 13–20%; the gate keeps steady businesses from being moved by noise.
 */
export const LEVEL_GATE = 0.1;
const LEVEL_WEIGHT = 0.5;
/**
 * The GLM fits month effects from this many months held, each shrunk towards none by credibility. 18 was tried
 * (December 2026): cash error fell 5–7% but money-in ranges held the truth less often (75% against 79%, 68%
 * against 76% when the level wanders), so 24 stays until real data says otherwise.
 */
export const GLM_MONTHS_FROM = 24;
/**
 * A business that sells on credit pays its suppliers for goods it has sold but not yet been paid for, so its
 * supplier payments follow money that comes in up to six weeks later (negative delays, in days). Measured in
 * docs/proof-and-ceiling.md: cash error fell 4–10% in all five test worlds, 11% for the distributor.
 */
const SUPPLIER_LEADS = [-42, -35, -28, -21, -14, -7];
const NEUTRAL_PRIOR: Record<EventKey, number> = { 'pre-ramadan': 1, ramadan: 1, 'eid-al-fitr': 1, 'eid-al-adha': 1, 'national-holiday': 1 };

/** Recent days count more when the GLM is fitted: weight halves every this many days back. */
const GLM_HALF_LIFE_DAYS = 270;
/** Prior spread (log scale) for event effects around the industry figure, month effects around none, and growth around flat. */
const EVENT_PRIOR_SD = 0.2, MONTH_PRIOR_SD = 0.1, GROWTH_PRIOR_SD = 0.2;
/** How much an event's effect moves from one year to the next (log scale), e.g. Ramadan falling in summer or winter. */
const EVENT_YEAR_SD = 0.15;

export interface GlmSummary {
  days: number;
  dispersion: number;
  serialInflation: number;
  trendPerYear: number;
  trendSe: number;
  trendCredibility: number;
}

export interface Model {
  id: string;
  country: CountryId;
  name: string;
  industryLine: string;
  asOf: number;
  history: History;
  cash0: number;
  overdraftLimit: number;
  /** Operating inflow per day at today's level, with the weekday, calendar and month effects taken out. */
  baseDaily: number;
  dowFactor: number[];
  events: Record<EventKey, EventPattern>;
  /** Gregorian month effects (summer, school terms). GLM: from GLM_MONTHS_FROM months held; classic: 24. Otherwise all 1. */
  monthFactor: number[];
  monthPatternConfirmed: boolean;
  growthPerYear: number;
  growthBasis: string;
  /** Log deviations of weekly sales from their expected level, centred so they neither lift nor lower sales on average. */
  weeklyResiduals: number[];
  /** 7 for steady receipts, 28 when a few customers pay in lumps. */
  residualBlockDays: number;
  sigmaWeek: number;
  sigmaMonth: number;
  variableRatio: number;
  /** Uncertainty of variableRatio (log scale): each simulated future draws its own share from it. */
  variableRatioSd: number;
  /** Week-to-week spread of each supplier payment around that share (log scale), drawn afresh each week. */
  variableWeeklySd: number;
  supplierDay: number;
  /**
   * Days between the money in a supplier payment follows and the payment (0–21). Negative (down to −42) for a
   * business that sells on credit: it pays suppliers before its customers pay it.
   */
  supplierLagDays: number;
  /** Days of sales each supplier payment follows (7, or 28 for a business paid in lumps), averaged to a week. */
  supplierWindowDays: number;
  patterns: RecurringPattern[];
  /** Other money out that follows no pattern, per week, expected (small items plus expected large one-offs). */
  otherWeekly: number;
  /** The small, steady part of it. */
  otherSmallWeekly: number;
  otherWeeklySd: number;
  /** Large one-off spending as a compound Poisson process; null when too few were seen. */
  lumps: LumpModel | null;
  /** How often rhythm payers stop paying (per payer per year), credibility-blended. */
  payerLapse: LapseStudy;
  vat: VatPlan;
  largestPayerShare: number;
  largestPayer: string | null;
  /** Typical gap between a month's closing balance and its lowest day: end-of-month figures hide this dip. */
  intraMonthDip: number;
  /** Recent operating inflows before the as-of day, newest last, for supplier payments that lag sales. */
  recentInflows: number[];
  monthsHeld: number;
  bureau: BureauFacility[];
  /** Customers who pay on a rhythm, forecast as dated receipts. */
  receipts: ReceiptPattern[];
  method: ModelMethod;
  /**
   * Parameter risk (log scale): how unsure we are of today's sales level and of the yearly trend. Each
   * simulated future draws its own level and trend from these, on top of the day-to-day wobble.
   */
  paramUncertainty: { levelSd: number; growthSd: number };
  glm: GlmSummary | null;
  /** The level check (LEVEL_GATE): money in over the last four weeks against the forecast made four weeks ago. */
  levelCheck: { expected: number; actual: number; gap: number; gate: number; applied: number } | null;
}

export interface LumpModel {
  /** Lines at or above this count as large one-offs. */
  threshold: number;
  seen: number;
  weeks: number;
  perWeek: number;
  /** Severity: lognormal on the amount. */
  logMean: number;
  logSd: number;
}

export interface LapseStudy {
  payers: number;
  lapses: number;
  exposureYears: number;
  ownRate: number | null;
  credibility: number;
  /** Yearly chance a given rhythm payer stops, as used: the rate for the largest payer's relationship age. */
  rate: number;
  /**
   * Select-and-ultimate split, as in life-insurance lapse tables: new relationships (first year) stop far
   * more often than settled ones. Each band blends its own record with its own prior by credibility.
   */
  byAge: {
    firstYear: { lapses: number; exposureYears: number; rate: number };
    settled: { lapses: number; exposureYears: number; rate: number };
    /** Age of the payer the rate is applied to (the largest), in years; null if not known. */
    payerAgeYears: number | null;
  };
}

/** Book-wide prior for a regular B2B payer stopping within a year. Set from Nexa's portfolio. */
export const LAPSE_PRIOR = 0.06;
/** The same prior split by relationship age: first year and after. Set from Nexa's portfolio. */
export const LAPSE_PRIOR_BY_AGE = { firstYear: 0.12, settled: 0.05 } as const;
/** Payer-years at which the business's own record and the prior get equal weight. */
const LAPSE_K0 = 10;

/**
 * Lapse study on payers who paid by name at least four times: exposure runs from their first payment to
 * their last plus one usual gap; a payer silent for three usual gaps (and at least 60 days) has lapsed.
 * Exposure and lapses are split at the first anniversary of each relationship.
 */
export function lapseStudy(h: History, asOf: number, payer: string | null = null): LapseStudy {
  const byPayer = new Map<string, number[]>();
  for (const l of h.linesBetween(h.startDay, asOf)) {
    if (l.moneyIn <= 0 || !NAMED_RECEIPTS.has(l.label) || !l.counterparty || classify(l) !== 'inflow') continue;
    const d = toDay(l.date);
    const a = byPayer.get(l.counterparty) ?? [];
    if (a[a.length - 1] !== d) a.push(d);
    byPayer.set(l.counterparty, a);
  }
  let payers = 0, lapses = 0, exposure = 0;
  const band = { firstYear: { lapses: 0, exposure: 0 }, settled: { lapses: 0, exposure: 0 } };
  for (const days of byPayer.values()) {
    if (days.length < 4) continue;
    const gap = median(days.slice(1).map((d, i) => d - days[i]!));
    if (gap > 120) continue;
    payers++;
    const first = days[0]!, last = days[days.length - 1]!;
    const silent = asOf - last;
    const lapsed = silent > Math.max(60, 3 * gap);
    const end = lapsed ? last + gap : asOf;
    if (lapsed) lapses++;
    exposure += (end - first) / 365;
    band.firstYear.exposure += (Math.min(end, first + 365) - first) / 365;
    band.settled.exposure += Math.max(0, end - (first + 365)) / 365;
    if (lapsed) band[end - first < 365 ? 'firstYear' : 'settled'].lapses++;
  }
  const own = exposure > 0 ? lapses / exposure : null;
  const z = exposure / (exposure + LAPSE_K0);
  const blended = (b: { lapses: number; exposure: number }, prior: number) => {
    const zb = b.exposure / (b.exposure + LAPSE_K0);
    return { lapses: b.lapses, exposureYears: round(b.exposure, 2), rate: round(zb * (b.exposure > 0 ? b.lapses / b.exposure : prior) + (1 - zb) * prior, 4) };
  };
  const firstYear = blended(band.firstYear, LAPSE_PRIOR_BY_AGE.firstYear), settled = blended(band.settled, LAPSE_PRIOR_BY_AGE.settled);
  // the age of the payer the rate is for: from its first payment by name
  let firstSeen: number | null = null;
  if (payer) for (const l of h.linesBetween(h.startDay, asOf)) if (l.moneyIn > 0 && l.counterparty === payer) { firstSeen = toDay(l.date); break; }
  const ageYears = firstSeen === null ? null : (asOf - firstSeen) / 365;
  // a payer first seen near the start of the statements may be older than it looks: only call it new
  // when its first payment is well inside the history held
  const looksNew = ageYears !== null && ageYears < 1 && firstSeen! - h.startDay > 60;
  const overall = round(z * (own ?? LAPSE_PRIOR) + (1 - z) * LAPSE_PRIOR, 4);
  const rate = ageYears === null ? overall : looksNew ? firstYear.rate : settled.rate;
  return {
    payers, lapses, exposureYears: round(exposure, 2), ownRate: own === null ? null : round(own, 3), credibility: round(z, 3), rate,
    byAge: { firstYear, settled, payerAgeYears: ageYears === null ? null : round(ageYears, 2) },
  };
}

function quantileOf(xs: number[], q: number): number {
  if (!xs.length) return Infinity;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!;
}

export interface ReceiptPattern {
  payer: string;
  everyDays: number;
  amount: number;
  /** Spread of the payer's amounts, as a log standard deviation. */
  amountSd: number;
  lastDay: number;
  share: number;
}

const NAMED_RECEIPTS = new Set(['Transfer in', 'SADAD collection', 'Cheque deposit', 'Government receipt']);

/** A customer who has paid on a rhythm over the last year, however long ago it last paid. */
export interface PayerRhythm extends ReceiptPattern {
  /** False when it is so far past its usual date that the forecast no longer expects it. */
  expected: boolean;
}

/**
 * Every customer that paid on a rhythm in the last year (named transfers, SADAD, cheques), including those
 * now well past their usual date. The forecast keeps only the ones still expected (see detectReceipts); the
 * owner's view shows them all, so a customer that has gone quiet is named rather than silently dropped.
 */
export function receiptRhythms(h: History, asOf: number): PayerRhythm[] {
  const groups = new Map<string, Map<number, number>>();
  let total = 0;
  for (const l of h.linesBetween(asOf - 365, asOf)) {
    if (l.moneyIn <= 0 || classify(l) !== 'inflow') continue;
    total += l.moneyIn;
    if (!NAMED_RECEIPTS.has(l.label) || !l.counterparty) continue;
    const d = toDay(l.date);
    const g = groups.get(l.counterparty) ?? new Map<number, number>();
    g.set(d, (g.get(d) ?? 0) + l.moneyIn);
    groups.set(l.counterparty, g);
  }
  const out: PayerRhythm[] = [];
  for (const [payer, g] of groups) {
    const days = [...g.keys()].sort((a, b) => a - b);
    if (days.length < 4) continue;
    const gap = median(days.slice(1).map((d, i) => d - days[i]!));
    if (gap < 5 || gap > 45) continue;
    const last = days[days.length - 1]!;
    const amounts = days.slice(-6).map((d) => g.get(d)!);
    const sum = [...g.values()].reduce((s, x) => s + x, 0);
    if (total <= 0 || sum / total < 0.03) continue;
    out.push({
      payer, everyDays: gap, amount: median(amounts), amountSd: clamp(std(amounts.map(Math.log)), 0.05, 0.8), lastDay: last, share: sum / total,
      expected: asOf - last <= 1.6 * gap + 3,
    });
  }
  return out;
}

/**
 * Customers who pay in lumps on a rhythm (a retail chain every four weeks, an insurer every month). Their
 * money is forecast as dated receipts, not spread smoothly over every day. A customer long past its usual
 * date is left out: the forecast no longer counts on it.
 */
export function detectReceipts(h: History, asOf: number): ReceiptPattern[] {
  return receiptRhythms(h, asOf).filter((r) => r.expected).map(({ expected: _, ...r }) => r);
}

/** Today's sales a day: the smooth part plus customers who pay on a rhythm. */
export function salesPerDay(m: Pick<Model, 'baseDaily' | 'receipts'>): number {
  return m.baseDaily + m.receipts.reduce((s, r) => s + r.amount / r.everyDays, 0);
}

export function buildModel(data: CustomerData, asOf: number, opts: ModelOptions | number = {}): Model {
  const o: ModelOptions = typeof opts === 'number' ? { horizonDays: opts } : opts;
  const horizonDays = o.horizonDays ?? 366 * 5;
  const method = o.method ?? DEFAULT_METHOD;
  const country = countryOf(data), cal = country.eventOf;
  const h = new History(data, asOf);
  const start = Math.max(h.startDay, asOf - 730);
  const receipts = detectReceipts(h, asOf);
  // the smooth part of sales: everything except receipts from customers who pay on a rhythm
  const inflowAll = h.flows.inflow;
  const inflow = Float64Array.from(inflowAll);
  if (receipts.length) {
    const payers = new Set(receipts.map((r) => r.payer));
    for (const l of h.lines) {
      if (l.moneyIn > 0 && payers.has(l.counterparty) && classify(l) === 'inflow') inflow[h.idx(toDay(l.date))]! -= l.moneyIn;
    }
    // subtracting leaves rounding dust (±1e-11) on days that were all rhythm receipts. Left in, a business paid
    // only by such customers has a "level" of about 1e-13 that can be negative, its month wobble becomes NaN,
    // and every long-run future with it: the chance of trouble then reads 0 (NaN never falls below the limit).
    for (let i = 0; i < inflow.length; i++) if (Math.abs(inflow[i]!) < 0.005) inflow[i] = 0;
  }
  const covered = (d: number) => h.isCovered(d);

  // ---- calendar events, own evidence against a local baseline (45 days either side, no events)
  const prior = o.priors === 'neutral' || !country.industryPriors ? NEUTRAL_PRIOR : INDUSTRY_PRIORS[data.customer.industryLine] ?? DEFAULT_PRIOR;
  const events = {} as Record<EventKey, EventPattern>;
  for (const e of EVENTS) {
    let inSum = 0, inN = 0, baseSum = 0, baseN = 0;
    for (let d = start; d < asOf; d++) {
      if (!covered(d) || cal(d) !== e) continue;
      inSum += inflow[h.idx(d)]!;
      inN++;
    }
    if (inN >= 3) {
      const eventDays = new Set<number>();
      for (let d = start; d < asOf; d++) if (cal(d) === e) eventDays.add(d);
      const seen = new Set<number>();
      for (const d0 of eventDays) {
        for (let d = d0 - 45; d <= d0 + 45; d++) {
          if (d < start || d >= asOf || seen.has(d) || !covered(d) || cal(d) !== 'none') continue;
          seen.add(d);
          baseSum += inflow[h.idx(d)]!;
          baseN++;
        }
      }
    }
    const own = inN >= 3 && baseN >= 14 && baseSum > 0 ? (inSum / inN) / (baseSum / baseN) : null;
    const w = own === null ? 0 : inN / (inN + PRIOR_STRENGTH_DAYS);
    events[e] = { factor: own === null ? prior[e] : w * own + (1 - w) * prior[e], own, industry: prior[e], daysSeen: own === null ? 0 : inN, credibility: w };
  }
  const eventF = (d: number) => {
    const e = cal(d);
    return e === 'none' ? 1 : events[e].factor;
  };

  // ---- weekday rhythm over the last 26 weeks of ordinary days
  const dowSum = new Array(7).fill(0), dowN = new Array(7).fill(0);
  for (let d = Math.max(start, asOf - 182); d < asOf; d++) {
    if (!covered(d) || cal(d) !== 'none') continue;
    dowSum[weekday(d)] += inflow[h.idx(d)]!;
    dowN[weekday(d)]++;
  }
  const dowMean = dowSum.map((s, i) => (dowN[i] ? s / dowN[i] : 0));
  const overall = mean(dowMean.filter((_, i) => dowN[i] > 0)) || 1;
  const dowFactor = dowMean.map((m, i) => (dowN[i] ? m / overall : 1));

  // ---- Gregorian month pattern: only with two full years, and only half-trusted
  const months = h.months().filter((r) => r.held);
  const monthFactor = new Array(12).fill(1);
  const monthPatternConfirmed = months.length >= 24;
  const deseason = (d: number) => {
    const f = dowFactor[weekday(d)]! * eventF(d);
    return f > 0 ? inflow[h.idx(d)]! / f : 0;
  };
  const glmMonths = method === 'glm' && months.length >= (o.monthsFrom ?? GLM_MONTHS_FROM);
  if (monthPatternConfirmed) {
    const byMonth: number[][] = Array.from({ length: 12 }, () => []);
    const monthly = months.slice(-24).map((r) => {
      const a = firstDayOfMonth(r.month), b = lastDayOfMonth(r.month);
      let s = 0;
      for (let d = a; d <= b; d++) s += deseason(d);
      return { m: Number(r.month.slice(5)), v: s / (b - a + 1) };
    });
    const yearMean = mean(monthly.map((x) => x.v)) || 1;
    // take the trend out: compare each month with the average of its own year
    for (let i = 0; i < monthly.length; i++) {
      const yr = monthly.slice(Math.floor(i / 12) * 12, Math.floor(i / 12) * 12 + 12);
      const ym = mean(yr.map((x) => x.v)) || yearMean;
      byMonth[monthly[i]!.m - 1]!.push(monthly[i]!.v / ym);
    }
    for (let m = 0; m < 12; m++) {
      const own = byMonth[m]!.length ? mean(byMonth[m]!) : 1;
      monthFactor[m] = 1 + 0.5 * (own - 1);
    }
    const mf = mean(monthFactor);
    for (let m = 0; m < 12; m++) monthFactor[m] /= mf;
  }

  // ---- the GLM: weekday, Hijri events, months and trend fitted together, each with a standard error
  let glmTrend: { value: number; sd: number; z: number; se: number; est: number } | null = null;
  let glmFitInfo: { phi: number; infl: number; n: number; ybar: number } | null = null;
  let smoothInfo: { phi: number; infl: number; ybar: number } | null = null;
  const design = (d: number, evCols: EventKey[], useMonth: boolean) => {
    const row = [1];
    const wd = weekday(d);
    for (let k = 1; k < 7; k++) row.push(wd === k ? 1 : 0);
    const e = cal(d);
    for (const ev of evCols) row.push(e === ev ? 1 : 0);
    if (useMonth) { const mn = monthNumber(d); for (let k = 2; k <= 12; k++) row.push(mn === k ? 1 : 0); }
    row.push((d - asOf) / 365);
    return row;
  };
  if (method === 'glm') {
    const evCols = EVENTS.filter((e) => { let n = 0; for (let d = start; d < asOf; d++) if (covered(d) && cal(d) === e) n++; return n >= 3; });
    const fitOn = (arr: Float64Array) => {
      const X: number[][] = [], y: number[] = [], w: number[] = [];
      for (let d = start; d < asOf; d++) {
        if (!covered(d)) continue;
        X.push(design(d, evCols, glmMonths));
        y.push(arr[h.idx(d)]!);
        w.push(0.5 ** ((asOf - d) / GLM_HALF_LIFE_DAYS));
      }
      return X.length >= 56 && y.some((v) => v > 0) ? { fit: fitQuasiPoisson(X, y, w), y, w } : null;
    };
    const smooth = fitOn(inflow);
    if (smooth) {
      const { fit } = smooth;
      const ybar = smooth.y.reduce((s, v, i) => s + v * smooth.w[i]!, 0) / smooth.w.reduce((s, v) => s + v, 0);
      smoothInfo = { phi: fit.phi, infl: fit.serialInflation, ybar };
      const wdRaw = [1, ...[1, 2, 3, 4, 5, 6].map((k) => Math.exp(fit.beta[k]!))];
      const wdMean = mean(wdRaw) || 1;
      for (let k = 0; k < 7; k++) dowFactor[k] = wdRaw[k]! / wdMean;
      evCols.forEach((e, j) => {
        const est = fit.beta[7 + j]!;
        let n = 0, occurrences = 0, last = -Infinity;
        for (let d = start; d < asOf; d++) {
          if (!covered(d) || cal(d) !== e) continue;
          n++;
          if (d - last > 60) occurrences++;
          last = d;
        }
        // Bühlmann–Straub: a Ramadan seen once is one piece of evidence, not thirty. The effect itself moves
        // from year to year, so that spread is added to the error, divided by the number of times it was seen.
        const se = Math.sqrt(fit.se[7 + j]! ** 2 + EVENT_YEAR_SD ** 2 / Math.max(1, occurrences));
        const c = credibility(est, se, Math.log(prior[e]), EVENT_PRIOR_SD);
        events[e] = { factor: Math.exp(c.value), own: Math.exp(est), industry: prior[e], daysSeen: n, credibility: c.z };
      });
      for (const e of EVENTS) if (!evCols.includes(e)) events[e] = { factor: prior[e], own: null, industry: prior[e], daysSeen: 0, credibility: 0 };
      if (glmMonths) {
        const off = 7 + evCols.length;
        const lm = [0, ...Array.from({ length: 11 }, (_, k) => fit.beta[off + k]!)];
        const centre = mean(lm);
        for (let k = 0; k < 12; k++) {
          const seFit = k === 0 ? mean(fit.se.slice(off, off + 11)) : fit.se[off + k - 1]!;
          const years = months.filter((r) => Number(r.month.slice(5)) === k + 1).length;
          const se = Math.sqrt(seFit ** 2 + 0.08 ** 2 / Math.max(1, years));
          monthFactor[k] = Math.exp(credibility(lm[k]! - centre, se, 0, MONTH_PRIOR_SD).value);
        }
        const mf = mean(monthFactor);
        for (let k = 0; k < 12; k++) monthFactor[k] /= mf;
      }
    }
    // the trend is judged on all sales, rhythm customers included
    const all = receipts.length || !smooth ? fitOn(inflowAll) : smooth;
    if (all) {
      const t = all.fit.beta.length - 1;
      const est = all.fit.beta[t]!, se = all.fit.se[t]!;
      const c = credibility(est, se, 0, GROWTH_PRIOR_SD);
      glmTrend = { value: c.value, sd: c.sd, z: c.z, se, est };
      const ybar = all.y.reduce((s, v, i) => s + v * all.w[i]!, 0) / all.w.reduce((s, v) => s + v, 0);
      glmFitInfo = { phi: all.fit.phi, infl: all.fit.serialInflation, n: all.fit.n, ybar };
    }
  }
  const factor =(d: number) => dowFactor[weekday(d)]! * eventF(d) * monthFactor[monthNumber(d) - 1]!;
  const levelOf = (arr: Float64Array, a: number, b: number) => {
    let s = 0, f = 0;
    for (let d = a; d < b; d++) {
      if (!covered(d)) continue;
      s += arr[h.idx(d)]!;
      f += factor(d);
    }
    return f > 0 ? s / f : null;
  };
  const level = (a: number, b: number) => levelOf(inflow, a, b);

  // ---- today's level, and growth measured on all sales (rhythm receipts included)
  const baseDaily = level(asOf - 56, asOf) ?? level(asOf - 120, asOf) ?? 0;
  const recent = levelOf(inflowAll, asOf - 91, asOf);
  const yearAgo = levelOf(inflowAll, asOf - 365 - 91, asOf - 365);
  const prev = levelOf(inflowAll, asOf - 182, asOf - 91);
  let growthPerYear = 0, growthBasis = 'not enough history: assumed flat';
  if (recent && yearAgo) {
    growthPerYear = recent / yearAgo - 1;
    growthBasis = 'the last 13 weeks against the same weeks a year earlier';
  } else if (recent && prev) {
    growthPerYear = 0.5 * ((recent / prev) ** 4 - 1);
    growthBasis = 'the last 13 weeks against the 13 before, half-weighted (no year-earlier weeks held)';
  }
  // ---- lumpy receipts (a few customers paying every few weeks) are judged over 4-week blocks, not weeks
  const weekSums: number[] = [];
  for (let w0 = asOf - 182; w0 + 7 <= asOf; w0 += 7) {
    if (w0 < h.startDay) continue;
    let s = 0;
    for (let d = w0; d < w0 + 7; d++) s += inflow[h.idx(d)]!;
    weekSums.push(s);
  }
  const weeklyCv = mean(weekSums) > 0 ? std(weekSums) / mean(weekSums) : 1;
  const blockDays = weeklyCv > 0.45 ? 28 : 7;

  // ---- wobble: actual blocks against the trailing level before them
  const residuals: number[] = [];
  const trail = blockDays === 7 ? 56 : 84;
  for (let w0 = Math.max(start + trail, asOf - 7 * 52); w0 + blockDays <= asOf; w0 += blockDays) {
    const lv = level(w0 - trail, w0);
    if (!lv) continue;
    let act = 0, exp = 0, ok = true;
    for (let d = w0; d < w0 + blockDays; d++) {
      if (!covered(d)) { ok = false; break; }
      act += inflow[h.idx(d)]!;
      exp += lv * factor(d);
    }
    if (ok && act > 0 && exp > 0) residuals.push(Math.log(act / exp));
  }

  // a trend measured over a few weeks is partly noise: pull it towards flat by how noisy those weeks are
  const blockSd = residuals.length >= 4 ? std(residuals) : 0.2;
  const trendNoise = blockSd * Math.sqrt((2 * blockDays) / 91) * 1.5;
  growthPerYear = clamp(growthPerYear * (growthPerYear ** 2 / (growthPerYear ** 2 + trendNoise ** 2 + 1e-9)), -0.35, 0.4);
  let paramUncertainty = { levelSd: 0, growthSd: 0 };
  if (glmTrend && glmFitInfo) {
    growthPerYear = clamp(Math.exp(glmTrend.value) - 1, -0.35, 0.4);
    growthBasis = `trend fitted over ${Math.round(glmFitInfo.n / 30.4)} months (recent months count more), trusted ${Math.round(glmTrend.z * 100)}% against “flat”`;
    // how sure we are of today's level of smooth sales: the money seen in the last 8 weeks, against the
    // over-dispersion. Customers who pay on a rhythm are not included: each of their payments already
    // varies in every simulated future, so counting them here too would count that doubt twice.
    let recentSum = 0;
    for (let d = Math.max(h.startDay, asOf - 56); d < asOf; d++) if (covered(d)) recentSum += inflow[h.idx(d)]!;
    const units = smoothInfo && smoothInfo.ybar > 0 ? recentSum / smoothInfo.ybar : 0;
    paramUncertainty = {
      levelSd: smoothInfo && units > 0 ? clamp(Math.sqrt((smoothInfo.phi * smoothInfo.infl) / units), 0, 0.3) : receipts.length ? 0.05 : 0.15,
      growthSd: clamp(glmTrend.sd, 0, 0.3),
    };
  }
  // too little history to measure the wobble: assume a wide one rather than a falsely calm one
  if (residuals.length < 8) residuals.push(-0.3, -0.15, 0, 0.15, 0.3);
  const centre = Math.log(mean(residuals.map(Math.exp)));
  const weeklyResiduals = residuals.map((r) => r - centre);
  const sigmaWeek = clamp(std(weeklyResiduals), 0.03, 1.2);

  // monthly wobble for the long view, with Ramadan, weekdays and seasons taken out first (they are already in the forecast)
  const mres: number[] = [];
  for (const r of months.slice(-24)) {
    const a = firstDayOfMonth(r.month), b = lastDayOfMonth(r.month);
    const lv = level(a - 84, a);
    if (!lv || a - 84 < h.startDay) continue;
    let f = 0, act = 0;
    for (let d = a; d <= b; d++) { f += factor(d); act += inflow[h.idx(d)]!; }
    if (act > 0 && f > 0) mres.push(Math.log(act / (lv * f)));
  }
  const sigmaMonth = clamp(mres.length >= 6 && Number.isFinite(std(mres)) ? std(mres) : sigmaWeek * 0.6, 0.02, 0.6);

  // ---- costs that follow sales
  const last6 = months.slice(-6);
  const inflow6 = last6.reduce((s, r) => s + r.inflow, 0);
  const variableRatio = inflow6 > 0 ? clamp(last6.reduce((s, r) => s + r.variable, 0) / inflow6, 0, 1.5) : 0;

  const supplierDays = new Array(7).fill(0);
  for (const l of h.linesBetween(asOf - 182, asOf)) if (l.moneyOut > 0 && (l.label === 'Supplier payment') && !l.marks.includes('Loan instalment') && !l.marks.includes('Money from or to the owners')) supplierDays[weekday(toDay(l.date))] += l.moneyOut;
  const supplierDay = supplierDays.indexOf(Math.max(...supplierDays));
  // how the supplier share moves: each supplier day's payment against the week of sales it pays for, at the
  // delay that fits best (0–21 days: the simulation pays out of the sales that delay earlier). The week-to-week
  // spread is noise that averages out; only its standard error is uncertainty about the share itself. Monthly
  // shares cannot be used for this: four or five supplier days in a month swing them by a fifth.
  // A business paid by a few customers in lumps pays its suppliers more smoothly than its money comes in, so
  // the sales a payment follows are averaged over 7 or 28 days, whichever fits better.
  const ratiosAt = (lag: number, win: number) => {
    const out: number[] = [];
    for (let d = asOf - 182; d < asOf; d++) {
      // the sales a payment follows must all be known by today (a negative delay looks ahead of the payment)
      if (d - lag - win < h.startDay || d - lag > asOf || weekday(d) !== supplierDay || !covered(d)) continue;
      const paid = h.total('variable', Math.max(h.startDay, d - 3), Math.min(asOf, d + 4));
      const sales = (h.total('inflow', d - lag - win, d - lag) * 7) / win;
      if (paid > 0 && sales > 0) out.push(Math.log(paid / sales));
    }
    return out;
  };
  let supplierLagDays = 7, supplierWindowDays = 7, weekRatios = ratiosAt(7, 7);
  for (const win of [7, 28]) {
    for (const lag of o.supplierLead === false ? [0, 2, 4, 7, 10, 14, 21] : [...SUPPLIER_LEADS, 0, 2, 4, 7, 10, 14, 21]) {
      if (lag === 7 && win === 7) continue;
      const r = ratiosAt(lag, win);
      if (r.length >= 8 && (weekRatios.length < 8 || std(r) < std(weekRatios) - 0.01)) { supplierLagDays = lag; supplierWindowDays = win; weekRatios = r; }
    }
  }
  const weeklySpread = weekRatios.length >= 8 ? std(weekRatios) : 0.15;
  const variableWeeklySd = clamp(weeklySpread, 0, 0.5);
  const variableRatioSd = weekRatios.length >= 8 ? clamp(weeklySpread / Math.sqrt(weekRatios.length), 0.005, 0.06) : 0.06;

  // ---- known payments and the rest
  const patterns = detectRecurring(h, data);
  // spending that follows no pattern, split actuarially: a steady stream of small items, plus large
  // one-offs (repairs, equipment, fines) as a compound Poisson process: how often (frequency) and how big
  // (severity), learned from a full year so one lucky or unlucky quarter does not set them
  const unpatterned = (from: number, to: number) => h.linesBetween(Math.max(h.startDay, from), to).filter((l) => {
    if (l.moneyOut <= 0) return false;
    const lf = classifyOut(l);
    if (!lf) return false;
    return !patterns.some((p) => p.flow === lf && p.source === 'statements' && sameParty(p.counterparty, l.counterparty || l.description));
  });
  const yearLines = unpatterned(asOf - 365, asOf);
  const yearWeeks = Math.max(1, (asOf - Math.max(h.startDay, asOf - 365)) / 7);
  const monthlyIn = Math.max(1, h.total('inflow', Math.max(h.startDay, asOf - 365), asOf) / (yearWeeks / 4.33));
  // "large" is set by the business's size and its ordinary items, not by the tail itself (which the large
  // items would set): 5% of a month's money in, and at least three times a typical (upper-quartile) item
  const lumpThreshold = Math.max(3 * quantileOf(yearLines.map((l) => l.moneyOut), 0.75), 0.05 * monthlyIn);
  const big = yearLines.filter((l) => l.moneyOut >= lumpThreshold).map((l) => l.moneyOut);
  let lumps: LumpModel | null = null;
  if (big.length >= 3) {
    const logs = big.map(Math.log);
    // a Gamma posterior on the frequency (Jeffreys prior) feeds parameter risk in the simulation
    lumps = { threshold: lumpThreshold, seen: big.length, weeks: yearWeeks, perWeek: big.length / yearWeeks, logMean: mean(logs), logSd: Math.max(0.1, std(logs)) };
  }
  const otherWeeks: number[] = [];
  for (let w0 = asOf - 91; w0 < asOf; w0 += 7) {
    let s = 0;
    for (const l of unpatterned(w0, w0 + 7)) if (!lumps || l.moneyOut < lumps.threshold) s += l.moneyOut;
    otherWeeks.push(s);
  }
  const otherSmallWeekly = mean(otherWeeks);
  const otherWeeklySd = std(otherWeeks);
  const otherWeekly = otherSmallWeekly + (lumps ? lumps.perWeek * Math.exp(lumps.logMean + lumps.logSd ** 2 / 2) : 0);

  // ---- payer persistency: how often customers who paid on a rhythm stopped, from this business's own
  // record (an actuarial lapse study), blended by credibility with a book-wide prior
  // ---- who pays: the largest single payer among payments that name one (card sales come from many people)
  const payers = new Map<string, number>();
  let inflow12 = 0;
  for (const l of h.linesBetween(asOf - 365, asOf)) {
    if (l.moneyIn <= 0 || !OPERATING_RECEIPTS.has(l.label)) continue;
    if (l.marks.some((m) => m === 'Reversed' || m === 'Money that came straight back' || m === 'Transfer between own accounts')) continue;
    inflow12 += l.moneyIn;
    if (['Transfer in', 'SADAD collection', 'Cheque deposit', 'Government receipt'].includes(l.label) && l.counterparty) {
      payers.set(l.counterparty, (payers.get(l.counterparty) ?? 0) + l.moneyIn);
    }
  }
  let largestPayer: string | null = null, largestAmt = 0;
  for (const [p, v] of payers) if (v > largestAmt) { largestAmt = v; largestPayer = p; }
  const payerLapse = lapseStudy(h, asOf, largestPayer);

  // ---- the level check: did the last four weeks come in as the model of four weeks ago expected?
  let levelCheck: Model['levelCheck'] = null;
  let levelApplied = 1;
  const then = asOf - 28;
  let allCovered = then - h.startDay >= 120;
  for (let d = then; d < asOf && allCovered; d++) if (!covered(d)) allCovered = false;
  if (o.levelCheck !== false && allCovered) {
    const m0 = buildModel(data, then, { ...o, levelCheck: false, horizonDays: 90 });
    const perDayReceipts = m0.receipts.reduce((s, r) => s + r.amount / r.everyDays, 0);
    let expected = 0, actual = 0;
    for (let i = 0; i < 28; i++) {
      const g = growthMultiplier(m0, i);
      expected += (m0.baseDaily * dayFactor(m0, then + i) + perDayReceipts) * g;
      actual += inflowAll[h.idx(then + i)]!;
    }
    if (expected > 0 && actual > 0) {
      const gap = actual / expected - 1;
      // a four-week block's own wobble: weekly wobble averaged over four weeks, or the block wobble itself
      const sigma28 = blockDays === 28 ? sigmaWeek : sigmaWeek / 2;
      const gate = Math.max(LEVEL_GATE, 2 * sigma28);
      if (Math.abs(gap) >= gate) levelApplied = clamp(1 + LEVEL_WEIGHT * gap, 0.6, 1.4);
      levelCheck = { expected: Math.round(expected), actual: Math.round(actual), gap: Math.round(gap * 1000) / 1000, gate: Math.round(gate * 1000) / 1000, applied: Math.round(levelApplied * 1000) / 1000 };
    }
  }

  const dips = months.slice(-12).map((r) => Math.max(0, r.closingBalance - r.lowestBalance));
  const recentInflows: number[] = [];
  for (let d = asOf - 56; d < asOf; d++) recentInflows.push(d >= h.startDay ? inflowAll[h.idx(d)]! : 0);

  return {
    id: data.id, country: country.id, name: data.customer.name, industryLine: data.customer.industryLine, asOf, history: h,
    cash0: h.balanceOn(asOf - 1), overdraftLimit: data.customer.overdraftLimit,
    baseDaily: baseDaily * levelApplied, dowFactor, events, monthFactor, monthPatternConfirmed: monthPatternConfirmed || glmMonths, growthPerYear, growthBasis,
    weeklyResiduals, residualBlockDays: blockDays, sigmaWeek, sigmaMonth, variableRatio, variableRatioSd, variableWeeklySd, supplierDay, supplierLagDays, supplierWindowDays,
    patterns, otherWeekly, otherSmallWeekly, otherWeeklySd, lumps, payerLapse, vat: vatPlan(data, h, asOf + horizonDays),
    largestPayerShare: inflow12 > 0 ? largestAmt / inflow12 : 0, largestPayer,
    intraMonthDip: dips.length ? median(dips) : 0, recentInflows, monthsHeld: months.length,
    bureau: data.bureau, receipts: levelApplied === 1 ? receipts : receipts.map((r) => ({ ...r, amount: r.amount * levelApplied })), method, paramUncertainty, levelCheck,
    glm: glmTrend && glmFitInfo ? {
      days: glmFitInfo.n, dispersion: glmFitInfo.phi, serialInflation: glmFitInfo.infl,
      trendPerYear: Math.exp(glmTrend.est) - 1, trendSe: glmTrend.se, trendCredibility: glmTrend.z,
    } : null,
  };
}

function classifyOut(l: { label: string; marks: string[] }): 'committed' | 'other' | 'tax' | 'owner' | null {
  if (l.marks.includes('Reversed') || l.marks.includes('Paid twice') || l.marks.includes('Money that came straight back')) return null;
  if (l.marks.includes('Transfer between own accounts') || l.marks.includes('Own transfer, both sides held') || l.label === 'Own-account transfer') return null;
  if (l.marks.includes('Loan instalment') || l.marks.includes('Buy-now-pay-later instalment')) return null;
  if (l.marks.includes('Money from or to the owners')) return 'owner';
  if (['Payroll', 'GOSI', 'Rent', 'Bill payment'].includes(l.label)) return 'committed';
  if (l.label === 'Income tax and zakat') return 'tax';
  if (['Supplier payment', 'Card spend', 'Refund paid', 'VAT payment', 'Own payment returned'].includes(l.label)) return null;
  return 'other';
}

/** The expected-sales multiplier for a day: weekday × Ramadan/Eid × month. */
export function dayFactor(m: Model, day: number): number {
  const e = COUNTRIES[m.country].eventOf(day);
  return m.dowFactor[weekday(day)]! * (e === 'none' ? 1 : m.events[e].factor) * m.monthFactor[monthNumber(day) - 1]!;
}

/** Growth damps towards flat: nobody grows 30% a year for ever. Half the effect is gone after 18 months. */
export function growthMultiplier(m: Model, daysAhead: number): number {
  const years = daysAhead / 365;
  const h = 1.5;
  return Math.exp(Math.log(1 + m.growthPerYear) * h * (1 - Math.exp(-years / h)));
}
