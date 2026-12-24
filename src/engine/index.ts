/**
 * BFM for Nexa. One call gives the backward look (where the business stands), the forward look (the next
 * 13 weeks and the next three years), the largest loan that still leaves room, and what to change.
 * Pure TypeScript with no dependencies, so it can move into Nexa's libs/engine as it is.
 */
import { addDays, fromDay, toDay, type ISODate } from './dates.js';
import { forecast13, type Forecast13 } from './forecast.js';
import { COUNTRIES, localise, type CountryId } from './country.js';
import { assessLoan, maxSafeLoan, DEBT_COVER_FLOOR, TURNOVER_CAP_SHARE, type LoanAssessment, type SafeLoan } from './loan.js';
import { longRun, type LongRun } from './longrun.js';
import { buildModel, salesPerDay, type Model } from './model.js';
import { buildPlan, type Plan } from './plan.js';
import { pathToReady, type PathToReady } from './ready.js';
import { findInsights, type Insight } from './insights.js';
import { position, type Position } from './position.js';
import { defaultLoan, type LoanScenario } from './scenario.js';
import { BAND_K, MODEL_VERSION } from './simulate.js';
import { round } from './stats.js';
import type { CustomerData } from './types.js';
import { occurrences } from './schedule.js';
import type { ModelMethod } from './model.js';
import { nowcastMonth, type MonthNowcast } from './nowcast.js';
import { stressTest, type StressTest } from './stress.js';
import { expectedVsActual, type ExpectedVsActual } from './ae.js';
import { creditView, type CreditView } from './credit.js';
import { matchedSchedule, type MatchedSchedule } from './repay.js';
import { selfCalibrate, type SelfCalibration } from './calibrate.js';
import { checkInput, type InputCheck } from './inputcheck.js';
import { ownerBrief, type OwnerBrief } from './brief.js';
import { explainDefault, type Explanation } from './explain.js';
import { CREDIT_DEFAULTS, IFRS9_SCENARIOS } from './credit.js';
import { LAPSE_PRIOR, LAPSE_PRIOR_BY_AGE } from './model.js';
import { simulateDaily } from './simulate.js';
import { quantile } from './stats.js';
import { hashString } from './rng.js';
import { structureLoan, type LoanStructure } from './structure.js';
import { attributeRisk, type RiskAttribution } from './attribution.js';
import { macroOverlay, type MacroOverlay } from './macro.js';
import { salesPhase, type SalesPhase } from './quantview.js';
import { payerDelay, payerStatuses, type PayerDelay, type PayerStatus } from './owner.js';

/** A short fingerprint of the inputs, so a stored result can be tied to exactly the data it came from. */
export function fingerprint(d: CustomerData): string {
  const s = JSON.stringify(d.nexa ? [d.id, d.customer, d.lines, d.periods, d.vatReturns, d.bureau, d.nexa] : [d.id, d.customer, d.lines, d.periods, d.vatReturns, d.bureau]);
  let h = 0;
  const parts: string[] = [];
  for (let k = 0; k < 4; k++) { h = hashString(`${k}|${s.length}|${h}|${s}`); parts.push((h >>> 0).toString(16).padStart(8, '0')); }
  return parts.join('');
}

export { nowcastMonth, type MonthNowcast } from './nowcast.js';
export { stressTest, type StressTest } from './stress.js';
export { expectedVsActual, asKnownOn, type ExpectedVsActual } from './ae.js';
export { fitQuasiPoisson, credibility } from './glm.js';
export { creditView, irbCapital, IFRS9_SCENARIOS, CREDIT_DEFAULTS, type CreditView, type CreditOptions } from './credit.js';
export { matchedSchedule, type MatchedSchedule } from './repay.js';
export { selfCalibrate, type SelfCalibration } from './calibrate.js';
export { fitChanceCurve, calibrateChance, type ChanceCurve, type ChancePair } from './chance.js';
export { portfolioRisk, empiricalBayes, type BookLoan, type PortfolioRisk, type EmpiricalBayes } from './portfolio.js';
export { checkInput, recomputeBalances, type InputCheck, type InputProblem } from './inputcheck.js';
export { afford, billWeeks, weeklyNote, billLabel, payerStatuses, AFFORD_SAFE, AFFORD_TIGHT, type AffordInput, type AffordResult, type BillWeek, type PayerStatus, type PayerDelay, type WeeklyNote, type NoteLang } from './owner.js';
export { ownerOutlook, tryPlan, understand, oddsInWords, CUSHION_WEEKS, type OwnerOutlook, type PlanResult, type RankedAction, type Understood, type QuestionId } from './outlook.js';
export { ownerBrief, JARGON, type OwnerBrief } from './brief.js';
export { explainDefault, type Explanation, type Reason } from './explain.js';
export { reviewAdvice, type AdviceReview } from './followup.js';
export * from './ingest.js';
export { scoreFeatures, nexaScore, gradeChances, suggestWeights, rankAgreement, updateGradeChances, buildCases, STAND_IN_CARD, NEXA_GRADES, FORWARD_ITEMS_FOR_NEXA, type NexaCard, type NexaCardItem, type ScoreFeatures, type GradeChance } from './nexacard.js';
export { budgetRecall, permutationTest, psi, type Case, type BudgetRecall, type Permutation } from './validate.js';
export { structureLoan, type LoanStructure, type ShapeResult } from './structure.js';
export { attributeRisk, type RiskAttribution, type RiskShare } from './attribution.js';
export { macroOverlay, conditionalPd, fitSatellite, STAND_IN_MACRO, type MacroOverlay } from './macro.js';
export { fitRegimes, regimeNow } from './regime.js';
export { salesPhase, type SalesPhase } from './quantview.js';
export { fitRecalibration, applyRecalibration, fitHazard } from './survival.js';
export { potTail, pooledPot, returnLevel, lognormalTail } from './evt.js';
export { portfolioRiskT, tailDependence, jointDefaultChance } from './dependence.js';
export { payerShock, eisenbergNoe, debtRank, type ContagionBook } from './contagion.js';
export * as forecastChecks from './forecastchecks.js';

export * from './types.js';
export { countryOf, countryOfStatement, localise, say, signsOf, type CountryId } from './country.js';
export { assessLoan, maxSafeLoan, DEBT_COVER_FLOOR, type LoanAssessment, type SafeLoan } from './loan.js';
export { pathToReady, type PathToReady, type ReadyStep } from './ready.js';
export { findInsights, bookLinks, type Insight, type BookLink } from './insights.js';
export { instalment, effectiveAnnualRate, defaultLoan, NO_LEVERS, type LoanScenario, type Levers, type LoanUse } from './scenario.js';
export { buildModel, type Model } from './model.js';
export { forecast13, type Forecast13 } from './forecast.js';
export { longRun, type LongRun } from './longrun.js';
export { MODEL_VERSION, DEFAULT_BAND_K, BAND_K } from './simulate.js';

export interface Drivers {
  weeklySalesNow: number;
  growthPerYear: number;
  growthBasis: string;
  weeklyWobble: number;
  supplierShare: number;
  calendar: { event: string; factor: number; own: number | null; industry: number; daysSeen: number; credibility: number }[];
  /** How sure the model is of today's sales level and its trend (log scale), and the GLM's fit. */
  parameterRisk: { levelSd: number; growthSd: number };
  glm: { days: number; dispersion: number; serialInflation: number; trendPerYear: number; trendSe: number; trendCredibility: number } | null;
  monthPatternConfirmed: boolean;
  vatRate: number;
  vatRateSource: string;
  knownPayments: { what: string; cadence: string; amount: number; next: ISODate | null; source: string }[];
  otherMonthly: number;
  /** Large one-off spending (frequency and typical size), from a year of statements. */
  largeOneOffs: { perYear: number; typical: number; threshold: number; seen: number } | null;
  payerLapse: Model['payerLapse'];
}

export interface Analysis {
  /** Given when it is not Saudi Arabia. */
  country?: CountryId;
  version: string;
  id: string;
  name: string;
  industryLine: string;
  city: string;
  asOf: ISODate;
  position: Position;
  forecast: Forecast13 | null;
  longRun: LongRun | null;
  safeLoan: SafeLoan | null;
  loanTemplate: LoanScenario;
  plan: Plan | null;
  /** What the owner could change so a bigger loan becomes safe, step by step, towards Nexa's amount or the cap. */
  pathToReady: PathToReady | null;
  /** Findings from joining the business's data points to each other, on top of the plain advice: biggest first. */
  insights: Insight[] | null;
  drivers: Drivers;
  bandK: number;
  /** Why there is no forecast, when there is none. */
  noForecastReason: string | null;
  method: ModelMethod;
  /** The month in progress, by chain ladder, Bornhuetter–Ferguson and Benktander. */
  nowcast: MonthNowcast | null;
  /** Named stresses and the reverse stress test. */
  stress: StressTest | null;
  /** The last four weeks against the forecast made four weeks ago. */
  expectedVsActual: ExpectedVsActual | null;
  /** The business's own forecasting record, blended with the book's, sets its range width. */
  calibration: SelfCalibration | null;
  /** Lender's view of the debt already held (PD term structure, IFRS 9 ECL, capital). */
  creditNow: CreditView | null;
  /**
   * Nexa's own indicative amount, checked forward on the cash path. Present only when Nexa's sizing is given:
   * BFM does not size a second time, it says whether Nexa's figure holds up in the weeks and months ahead.
   */
  nexaSizingCheck: { amount: number; tenorMonths: number; source: string; assessment: LoanAssessment; agrees: boolean; note: string } | null;
  /** Which settings came from Nexa and which are BFM stand-ins (to be set in Nexa). */
  settingsSource: { setting: string; value: number | string; from: 'Nexa' | 'stand-in' }[];
  /** Lender's view if the largest safe loan were made, with its risk-based price. */
  creditAtSafeLoan: CreditView | null;
  /** The safe loan repaid on a schedule matched to the business's seasons, against level instalments. */
  seasonalSchedule: MatchedSchedule | null;
  /** Money in expected over the next two weeks, and the level below which something has changed. */
  tripwire: { from: ISODate; to: ISODate; expected: number; low: number } | null;
  /** The plain-language summary for the owner. */
  brief: OwnerBrief;
  /** Why the chance of default is what it is: plain reasons, each with its measured weight. */
  defaultReasons: Explanation | null;
  /** The quant techniques, each read as an insight for the owner or the lender. */
  quant: QuantView | null;
  /** Customers who pay on a rhythm, biggest first, with when each is next expected and who is late (owner's view). */
  payers: PayerStatus[] | null;
  /** The next 13 weeks if the biggest of those customers paid a month late. */
  payerDelay: PayerDelay | null;
  /** For audit: a fingerprint of the inputs, and every assumption used. */
  audit: AuditTrail;
}

export interface QuantView {
  /** Loan shapes that keep the bad futures inside the bank's rules, best first (Taking a loan). */
  structure: LoanStructure | null;
  /** Why the business is at risk, in riyals, split exactly between the causes (What to change). */
  attribution: RiskAttribution | null;
  /** Lower-level sales spell, for early warning. */
  salesPhase: SalesPhase | null;
  /** The default chance under Saudi macro scenarios, for IFRS 9 (Lender's view). */
  macro: MacroOverlay | null;
}

/** Reads the quant techniques for one business. Each part is null when it cannot say anything useful. */
export function quantView(m: Model, o: { paths: number; bandK: number; template: LoanScenario; limits: { turnoverCapShare: number; debtCoverFloor: number; productMaximum?: number }; tenors?: number[]; creditNow: CreditView | null; safeLoan: LoanScenario | null }): QuantView {
  const structure = structureLoan(m, o.template, { paths: Math.min(o.paths, 500), bandK: o.bandK, limits: o.limits, tenors: o.tenors });
  structure.shapes = structure.shapes.slice(0, 8);
  // the risk as things stand; when there is none, the risk with the largest safe loan in place, over its term
  const attribution = attributeRisk(m, { paths: 300, bandK: o.bandK })
    ?? (o.safeLoan ? attributeRisk(m, { paths: 300, bandK: o.bandK, loan: o.safeLoan, months: Math.min(36, o.safeLoan.tenorMonths + 6) }) : null);
  const phase = salesPhase(m);
  const cv = o.creditNow;
  // the macro scenarios are Saudi (oil, non-oil PMI), so they say nothing about another country
  const macro = cv && cv.pd12m > 0 && m.country === 'SA' ? macroOverlay(cv.pd12m, cv.capital.correlation) : null;
  return { structure, attribution, salesPhase: phase, macro };
}

export interface AuditTrail {
  inputHash: string;
  lines: number;
  firstDate: ISODate | null;
  lastDate: ISODate | null;
  seed: string;
  assumptions: Record<string, number | string>;
  inputCheck: InputCheck;
}

export interface AnalyseOptions {
  paths?: number;
  planPaths?: number;
  longRunMonths?: number;
  /** Skip the action plan (it runs the forecast many times). */
  withPlan?: boolean;
  /** Skip the stress tests (they run the forecast about 25 more times). */
  withStress?: boolean;
  bandK?: number;
  method?: ModelMethod;
  /** Skip self-calibration (it re-runs about six past forecasts). */
  withCalibration?: boolean;
  /** Use the self-calibrated width instead of the book-wide one. Off by default (see analyse). */
  useSelfCalibration?: boolean;
  /** Skip the lender's view (credit, pricing, seasonal schedule). */
  withCredit?: boolean;
  /** Skip the quant techniques (loan shaping, risk attribution, sales phase, macro overlay). */
  withQuant?: boolean;
}

export function analyse(input: CustomerData, asOf: ISODate, o: AnalyseOptions = {}): Analysis {
  const day = toDay(asOf);
  // check and clean the inputs first: nothing below ever sees an unreadable line
  const { data, check } = checkInput(input);
  const m = buildModel(data, day, { method: o.method });
  const pos = position(data, m, { debtCoverFloor: data.nexa?.bankSettings?.debtCoverFloor });
  const calibration = o.withCalibration === false || o.bandK !== undefined || pos.dataQuality.grade === 'None' ? null : selfCalibrate(data, day, { method: m.method });
  // The self-calibrated width is reported, not applied: on the sample book, trusting a business's own short
  // record over the book-wide K made ranges worse (npm run backtest, selfCalibration). Turn it on with
  // useSelfCalibration once real records are long enough for the backtest to show a gain.
  const bandK = (o.bandK ?? (o.useSelfCalibration && calibration ? calibration.k : BAND_K[m.method])) * pos.dataQuality.bandWidening;
  // Settings Nexa owns come from Nexa; a BFM stand-in is used only where Nexa gives none, and is named as such
  const bs = data.nexa?.bankSettings ?? {};
  const settingsSource: Analysis['settingsSource'] = [];
  const pick = <T extends number | string>(setting: string, nexa: T | undefined, standIn: T): T => {
    settingsSource.push({ setting, value: nexa ?? standIn, from: nexa === undefined ? 'stand-in' : 'Nexa' });
    return nexa ?? standIn;
  };
  const base0 = defaultLoan(m);
  const tenors = bs.permittedTenors?.length ? bs.permittedTenors : undefined;
  const template: LoanScenario = {
    ...base0,
    tenorMonths: pick('Tenor, months', tenors ? tenors.reduce((b, t) => (Math.abs(t - 24) < Math.abs(b - 24) ? t : b)) : undefined, base0.tenorMonths),
    annualRate: pick('Profit rate a year', bs.annualRate, base0.annualRate),
    rateType: pick('Rate type', bs.rateType, base0.rateType),
    feePct: pick('Arrangement fee', bs.feePct, base0.feePct),
  };
  const limits = {
    turnoverCapShare: pick('Turnover cap, share of yearly sales', bs.turnoverCapShare, TURNOVER_CAP_SHARE),
    debtCoverFloor: pick('Lowest debt cover accepted', bs.debtCoverFloor, DEBT_COVER_FLOOR),
    productMaximum: bs.productMaximum,
  };
  if (bs.productMaximum !== undefined) settingsSource.push({ setting: 'Product maximum', value: bs.productMaximum, from: 'Nexa' });
  const creditSettings = { lgd: pick('Loss given default', bs.lgd, CREDIT_DEFAULTS.lgd), costOfFunds: pick('Cost of funds', bs.costOfFunds, CREDIT_DEFAULTS.costOfFunds) };
  const drivers = describeDrivers(m);
  const paths = o.paths ?? 2000;
  const seed = `${MODEL_VERSION}|${data.id}|${day}`;
  const audit: AuditTrail = {
    inputHash: fingerprint(input), lines: data.lines.length,
    firstDate: data.lines[0]?.date ?? null, lastDate: data.lines[data.lines.length - 1]?.date ?? null, seed,
    assumptions: {
      modelVersion: MODEL_VERSION, method: m.method, bandK: round(bandK, 3), paths,
      costInflation: 0.02, payerLapsePrior: LAPSE_PRIOR, payerLapsePriorByAge: `${LAPSE_PRIOR_BY_AGE.firstYear} first year / ${LAPSE_PRIOR_BY_AGE.settled} after`, turnoverCapShare: limits.turnoverCapShare, debtCoverFloor: limits.debtCoverFloor, defaultMonthsPastLimit: 3,
      lgd: creditSettings.lgd, costOfFunds: creditSettings.costOfFunds, opexRate: CREDIT_DEFAULTS.opexRate, hurdleRate: CREDIT_DEFAULTS.hurdleRate,
      settingsFromNexa: settingsSource.filter((s) => s.from === 'Nexa').map((s) => s.setting).join(', ') || 'none (all stand-ins)',
      nexaSource: data.nexa?.source ?? 'none',
      ifrs9Scenarios: IFRS9_SCENARIOS.map((s) => `${s.id} ${s.weight}`).join(', '),
    },
    inputCheck: check,
  };
  const base = {
    version: MODEL_VERSION, id: data.id, ...(m.country === 'SA' ? {} : { country: m.country }), name: data.customer.name, industryLine: data.customer.industryLine,
    city: data.customer.city, asOf, position: pos, loanTemplate: template, drivers, bandK, method: m.method, audit, settingsSource,
  };
  if (pos.dataQuality.grade === 'None' || !check.usable) {
    const partial = { ...base, quant: null, forecast: null, longRun: null, safeLoan: null, plan: null, pathToReady: null, insights: null, nowcast: null, stress: null, expectedVsActual: null, nexaSizingCheck: null,
      calibration: null, creditNow: null, creditAtSafeLoan: null, seasonalSchedule: null, tripwire: null, defaultReasons: null, payers: null, payerDelay: null,
      noForecastReason: check.usable ? 'Fewer than 3 full months of statements are held, so there is no history to project from.'
        : check.problems.filter((p) => p.severity === 'stop').map((p) => p.message).join(' ') };
    return localise({ ...partial, brief: ownerBrief(partial as Analysis) }, data.country);
  }
  const fc = forecast13(m, { paths, bandK });
  const lr = longRun(m, o.longRunMonths ?? 36, { paths, bandK });
  const safe = maxSafeLoan(m, template, { paths: Math.min(paths, 600), bandK, limits });
  const plan = o.withPlan === false ? null : buildPlan(m, pos, { paths: o.planPaths ?? 600, bandK, loanTemplate: template, limits });
  // Nexa's own sizing, checked forward (not re-sized)
  const nz = data.nexa?.sizing;
  const ready = o.withPlan === false ? null : pathToReady(m, pos, {
    paths: o.planPaths ?? 500, bandK, loanTemplate: template, limits, tenors,
    target: nz && nz.indicativeAmount > 0 ? { amount: nz.indicativeAmount, source: `Nexa's indicative amount (${data.nexa?.source ?? 'Nexa Statement analysis'})` } : undefined,
  });
  const insights = o.withPlan === false ? null : findInsights(m, pos, data, { paths: o.planPaths ?? 500, bandK, loanTemplate: template, limits, safe: ready?.now });
  const nexaSizingCheck = nz && nz.indicativeAmount > 0 ? (() => {
    const assessment = assessLoan(m, { ...template, amount: nz.indicativeAmount, tenorMonths: nz.tenorMonths }, { paths: Math.min(paths, 800), bandK, debtCoverFloor: limits.debtCoverFloor });
    const agrees = assessment.verdict.level !== 'risky';
    const amt = `SAR ${Math.round(nz.indicativeAmount).toLocaleString('en-US')}`;
    return { amount: nz.indicativeAmount, tenorMonths: nz.tenorMonths, source: data.nexa?.source ?? 'Nexa Statement analysis', assessment, agrees,
      note: agrees ? `Nexa's indicative ${amt} over ${nz.tenorMonths} months holds up on the forward cash path (${assessment.verdict.level}).`
        : `Nexa's indicative ${amt} over ${nz.tenorMonths} months, sized on history, would put the business under strain on the forward cash path: refer it before offering.` };
  })() : null;
  const nowcast = nowcastMonth(m);
  const stress = o.withStress === false ? null : stressTest(m, { paths: Math.min(paths, 500), bandK });
  const ae = expectedVsActual(data, day, { bandK, method: m.method });
  const credit = o.withCredit !== false;
  const creditNow = credit ? creditView(m, null, { paths: Math.min(paths, 800), bandK, ...creditSettings }) : null;
  const safeLoanScenario = safe.amount > 0 ? { ...template, amount: safe.amount } : null;
  const creditAtSafeLoan = credit && safeLoanScenario ? creditView(m, safeLoanScenario, { paths: Math.min(paths, 800), bandK, ...creditSettings }) : null;
  const seasonalSchedule = credit && safeLoanScenario ? matchedSchedule(m, safeLoanScenario, { paths: Math.min(paths, 600), bandK }) : null;
  if (creditNow && creditNow.pd12m >= 0.05) {
    pos.signals.push({ id: 'pd', title: 'Chance of default', status: creditNow.pd12m >= 0.2 ? 'concern' : 'watch',
      detail: `In ${Math.round(creditNow.pd12m * 100)}% of futures, weighted over a base, a downturn and an upturn, the account stays past its limit for three month-ends in a row within a year.` });
  }

  // forward-looking signals next to the backward ones
  if (ae && ae.status !== 'in line') {
    const severe = ae.moneyIn.ratio !== null && ae.moneyIn.ratio < 0.85;
    pos.signals.push({ id: 'ae', title: 'Last two weeks against forecast', status: ae.status === 'below' ? (severe ? 'concern' : 'watch') : 'good', detail: ae.note });
  }
  if (nowcast && nowcast.actualVsExpected !== null && nowcast.reportedShare >= 0.15 && nowcast.actualVsExpected < 0.85) {
    pos.signals.push({ id: 'nowcast', title: 'This month so far', status: 'watch',
      detail: `Money in so far is ${Math.round((1 - nowcast.actualVsExpected) * 100)}% behind what is normal by day ${nowcast.daysSeen}; the month is heading for about SAR ${Math.round(nowcast.pick.ultimate).toLocaleString('en-US')}.` });
  }
  if (stress?.breakingPoint.salesFall !== null && stress?.breakingPoint.salesFall !== undefined) {
    const f = stress.breakingPoint.salesFall;
    pos.signals.push({ id: 'breaking', title: 'Margin of safety', status: f < 0.1 ? 'concern' : f < 0.2 ? 'watch' : 'good',
      detail: f === 0 ? 'Even with sales as they are, trouble within a year is more likely than not.'
        : `Sales could fall ${Math.round(f * 100)}% for good before trouble within a year becomes more likely than not.` });
  }
  // the owner's tripwire: money in over the next two weeks, most likely and the level below which
  // something has changed (lower than 9 in 10 futures)
  const two = simulateDaily(m, 14, { paths: Math.min(paths, 1000), bandK, seed: `${seed}|tripwire` });
  const tripwire = { from: asOf, to: fromDay(day + 13), expected: round(quantile(two.inflowTotal, 0.5)), low: round(quantile(two.inflowTotal, 0.1)) };
  const defaultReasons = credit ? explainDefault(m, null, { paths: Math.min(paths, 800), bandK, ...creditSettings }) : null;
  const quant = o.withQuant === false ? null : quantView(m, { paths, bandK, template, limits, tenors, creditNow: creditAtSafeLoan && creditAtSafeLoan.pd12m > (creditNow?.pd12m ?? 0) ? creditAtSafeLoan : creditNow, safeLoan: safeLoanScenario });
  if (quant?.salesPhase?.warn) {
    const ph = quant.salesPhase;
    pos.signals.push({ id: 'phase', title: 'Sales level', status: ph.levelRatio < 0.85 ? 'concern' : 'watch',
      detail: `Sales have moved to a lower level, about ${Math.round((1 - ph.levelRatio) * 100)}% below the usual one once the calendar is taken out (${Math.round(ph.pLow * 100)}% sure). Spells like this have lasted about ${Math.round(ph.spellWeeks)} weeks.` });
  }
  const payers = payerStatuses(m);
  const delay = payerDelay(m, fc, { paths, bandK });
  const full = { ...base, quant, payers: payers.length ? payers : null, payerDelay: delay, forecast: fc, longRun: lr, safeLoan: safe, plan, pathToReady: ready, insights, noForecastReason: null, nowcast, stress, expectedVsActual: ae, nexaSizingCheck,
    calibration, creditNow, creditAtSafeLoan, seasonalSchedule, tripwire, defaultReasons };
  return localise({ ...full, brief: ownerBrief(full as Analysis) }, data.country);
}

export function describeDrivers(m: Model): Drivers {
  return {
    weeklySalesNow: round(salesPerDay(m) * 7),
    growthPerYear: round(m.growthPerYear, 3),
    growthBasis: m.growthBasis,
    weeklyWobble: round(m.sigmaWeek, 3),
    supplierShare: round(m.variableRatio, 3),
    calendar: Object.entries(m.events).filter(([event]) => COUNTRIES[m.country].events.includes(event)).map(([event, e]) => ({ event, factor: round(e.factor, 2), own: e.own === null ? null : round(e.own, 2), industry: e.industry, daysSeen: e.daysSeen, credibility: round(e.credibility, 2) })),
    parameterRisk: { levelSd: round(m.paramUncertainty.levelSd, 3), growthSd: round(m.paramUncertainty.growthSd, 3) },
    glm: m.glm ? {
      days: m.glm.days, dispersion: round(m.glm.dispersion, 2), serialInflation: round(m.glm.serialInflation, 2),
      trendPerYear: round(m.glm.trendPerYear, 3), trendSe: round(m.glm.trendSe, 3), trendCredibility: round(m.glm.trendCredibility, 2),
    } : null,
    monthPatternConfirmed: m.monthPatternConfirmed,
    vatRate: round(m.vat.effectiveRate, 4),
    vatRateSource: m.vat.rateSource === 'returns' ? 'from the business’s own VAT returns against its bank receipts' : 'standard rate, no returns held',
    knownPayments: m.patterns.map((p) => {
      const next = occurrences(p, m.asOf, m.asOf + 400)[0];
      return { what: p.what, cadence: p.cadence, amount: round(p.amount), next: next === undefined ? null : fromDay(next), source: p.source };
    }).sort((a, b) => b.amount - a.amount),
    otherMonthly: round(m.otherWeekly * 4.33),
    largeOneOffs: m.lumps ? { perYear: round(m.lumps.perWeek * 52, 1), typical: round(Math.exp(m.lumps.logMean)), threshold: round(m.lumps.threshold), seen: m.lumps.seen } : null,
    payerLapse: m.payerLapse,
  };
}

export function defaultAsOf(data: CustomerData): ISODate {
  const last = data.lines.reduce((mx, l) => (l.date > mx ? l.date : mx), '0000-00-00');
  return addDays(last, 1);
}
