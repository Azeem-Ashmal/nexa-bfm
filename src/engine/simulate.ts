/**
 * The Monte Carlo engine. Each path is one possible future: sales follow the business's rhythm and
 * calendar, wobble the way its own weeks have wobbled (whole blocks of its real weeks are replayed, not a
 * smooth bell curve), drift up or down for a while, and can lose the largest customer. Known payments
 * land on their dates. Seeded, so the same inputs always give the same result.
 */
import { nthSmallest } from './stats.js';
import { addMonths, firstDayOfMonth, lastDayOfMonth, monthOfDay, weekday, type MonthKey } from './dates.js';
import { dayFactor, growthMultiplier, type Model } from './model.js';
import { Rng } from './rng.js';
import { applyLevers, instalment, loanCashIn, loanStartDay, NO_LEVERS, refinanced, type Levers, type LoanScenario } from './scenario.js';
import { occurrences, sameParty, type ScheduledPayment } from './schedule.js';
import { fromDay } from './dates.js';

export const MODEL_VERSION = 'bfm-0.2';

/**
 * Widens each day's spread around its median path. Set from the walk-forward backtest so that about
 * 8 in 10 real outcomes land between the cautious (P10) and strong (P90) lines.
 */
/**
 * Fitted by the walk-forward backtest (npm run backtest) so 8 in 10 real outcomes land inside P10–P90.
 * The GLM needs less: its parameter risk already accounts for much of what the classic model leaves out.
 */
export const BAND_K: Record<'glm' | 'classic', number> = { glm: 1.4, classic: 1.5 };
export const DEFAULT_BAND_K = BAND_K.glm;

/**
 * Chance in a year that the largest customer cuts back or leaves, when it pays more than a fifth of all money
 * in: the business's own payer lapse rate (credibility-blended with the book prior, about 6% a year),
 * rising with how much rides on it, never above 25%.
 */
export function yearlyLossChance(m: Model): number {
  return m.largestPayerShare > 0.2 ? Math.min(0.25, m.payerLapse.rate + 0.15 * (m.largestPayerShare - 0.2)) : 0;
}

/** Fixed costs (payroll, rent, bills) rise with prices: about 2% a year in Saudi Arabia. */
const COST_INFLATION = 0.02;

export interface SimOptions {
  paths: number;
  seed?: string;
  levers?: Levers;
  loan?: LoanScenario | null;
  bandK?: number;
}

export interface DailySim {
  model: Model;
  days: number;
  paths: number;
  /** End-of-day balance, path-major: balance[p * days + i]. */
  balance: Float64Array;
  /** Money in over the whole horizon, per path. */
  inflowTotal: Float64Array;
  /** Money in per week, path-major: inflowByWeek[p * weeks + w], weeks = ceil(days / 7). */
  inflowByWeek: Float64Array;
  /** Mean over paths per day. */
  meanInflow: Float64Array;
  meanVariable: Float64Array;
  meanScheduled: Float64Array;
  meanOther: Float64Array;
  meanVat: Float64Array;
  meanLoan: Float64Array;
  payments: ScheduledPayment[];
  vat: { dueDay: number; periodEnd: number; filed: number | null; samples: Float64Array }[];
}

function seedOf(m: Model, opts: SimOptions): string {
  return opts.seed ?? `${MODEL_VERSION}|${m.id}|${m.asOf}`;
}

interface LoanFlows {
  /** Money that stays from the loan (none when it is spent on arrival), by day. */
  oneOff: Map<number, number>;
  instalmentDays: number[];
  /** Amount of each instalment, in step with instalmentDays. */
  amounts: number[];
  removedLenders: string[];
  upliftAt: (day: number) => number;
  extraMonthly: number;
  startDay: number;
}

function loanFlows(m: Model, loan: LoanScenario | null | undefined): LoanFlows | null {
  if (!loan || loan.amount <= 0) return null;
  const start = loanStartDay(loan);
  const pay = instalment(loan);
  const ref = refinanced(m, loan);
  const oneOff = new Map<number, number>();
  oneOff.set(start, loanCashIn(loan, ref.payoff));
  const days: number[] = [];
  let mk = addMonths(monthOfDay(start), 1);
  for (let k = 0; k < loan.tenorMonths; k++) {
    days.push(firstDayOfMonth(mk) + Math.min(loan.instalmentDay, lastDayOfMonth(mk) - firstDayOfMonth(mk) + 1) - 1);
    mk = addMonths(mk, 1);
  }
  const lift = loan.use === 'growth' || loan.use === 'equipment' ? loan.salesUpliftPct : 0;
  const ramp = Math.max(1, loan.rampMonths) * 30.4;
  const amounts = days.map((_, k) => loan.instalments?.[k] ?? pay);
  return {
    oneOff, instalmentDays: days, amounts, removedLenders: ref.lenders,
    upliftAt: (d) => (d < start || lift === 0 ? 1 : 1 + lift * Math.min(1, (d - start) / ramp)),
    extraMonthly: loan.use === 'growth' || loan.use === 'equipment' ? loan.extraMonthlyCosts : 0,
    startDay: start,
  };
}

/** Known payments in [from, to), after levers and any refinance. */
export function scheduledPayments(m: Model, from: number, to: number, lf: LoanFlows | null): ScheduledPayment[] {
  const out: ScheduledPayment[] = [];
  for (const p of m.patterns) {
    const removed = lf && p.flow === 'debt' && lf.removedLenders.some((n) => sameParty(n, p.counterparty));
    for (const d of occurrences(p, from, to)) {
      if (removed && d >= lf!.startDay) continue;
      const years = (d - m.asOf) / 365;
      const grow = p.flow === 'committed' || p.flow === 'other' ? (1 + COST_INFLATION) ** years : 1;
      out.push({ day: d, date: fromDay(d), what: p.what, counterparty: p.counterparty, flow: p.flow, amount: p.amount * grow, cadence: p.cadence, source: p.source });
    }
  }
  if (lf) {
    lf.instalmentDays.forEach((d, k) => {
      if (d >= from && d < to) out.push({ day: d, date: fromDay(d), what: 'New loan instalment', counterparty: 'New loan', flow: 'debt', amount: lf.amounts[k]!, cadence: 'monthly', source: 'loan' });
    });
    if (lf.extraMonthly > 0) {
      let mk = monthOfDay(Math.max(from, lf.startDay));
      while (firstDayOfMonth(mk) < to) {
        const d = Math.max(firstDayOfMonth(mk), lf.startDay);
        if (d >= from && d < to) out.push({ day: d, date: fromDay(d), what: 'New running costs from the loan’s use', counterparty: '', flow: 'committed', amount: lf.extraMonthly, cadence: 'monthly', source: 'loan' });
        mk = addMonths(mk, 1);
      }
    }
  }
  return out.sort((a, b) => a.day - b.day);
}

// ------------------------------------------------------------------ the next weeks, day by day

export function simulateDaily(base: Model, days: number, opts: SimOptions): DailySim {
  const m = applyLevers(base, opts.levers ?? NO_LEVERS);
  const P = opts.paths;
  const rng = new Rng(seedOf(base, opts));
  const lf = loanFlows(m, opts.loan);
  const asOf = m.asOf;

  const mult = new Float64Array(days);
  for (let i = 0; i < days; i++) {
    const d = asOf + i;
    mult[i] = dayFactor(m, d) * growthMultiplier(m, i) * (lf ? lf.upliftAt(d) : 1);
  }
  // a loan on the credit report that these accounts never pay is paid from somewhere else: it counts for
  // debt cover, but it does not leave these accounts
  const payments = scheduledPayments(m, asOf, asOf + days, lf).filter((p) => p.source !== 'bureau');
  const fixed = new Float64Array(days);
  for (const p of payments) fixed[p.day - asOf]! += p.amount;
  const oneOff = new Float64Array(days);
  if (lf) for (const [d, v] of lf.oneOff) if (d >= asOf && d < asOf + days) oneOff[d - asOf]! += v;
  const vatItems = m.vat.periods.filter((v) => v.dueDay >= asOf && v.dueDay < asOf + days);
  const vat = vatItems.map((v) => ({ dueDay: v.dueDay, periodEnd: v.periodEnd, filed: v.filedAmount, samples: new Float64Array(P) }));

  const R = m.weeklyResiduals.length;
  const B = m.residualBlockDays;
  // slow drift of the level: about 0.6 of one block's wobble over the 13 weeks, never more than 25% in all
  const tauBlock = Math.min(0.25 / Math.sqrt(91 / B), (0.6 * m.sigmaWeek) / Math.sqrt(91 / B));
  const pLoss = yearlyLossChance(m) * (days / 365);
  const lag = m.supplierLagDays, win = m.supplierWindowDays, lead = lag < 0;
  const pre = m.recentInflows.length;

  const balance = new Float64Array(P * days);
  const meanInflow = new Float64Array(days), meanVariable = new Float64Array(days), meanOther = new Float64Array(days), meanVat = new Float64Array(days);
  const buf = new Float64Array(pre + days);
  const rec = new Float64Array(days);
  const inflowTotal = new Float64Array(P);
  const W = Math.ceil(days / 7);
  const inflowByWeek = new Float64Array(P * W);
  const largestOnRhythm = m.receipts.some((r) => r.payer === m.largestPayer);

  const shape = new Float64Array(days);
  for (let i = 0; i < days; i++) shape[i] = trendExposure(i);

  for (let p = 0; p < P; p++) {
    buf.set(m.recentInflows, 0);
    let level = 0, block = rng.int(R);
    const ratio = m.variableRatio * Math.exp(m.variableRatioSd * rng.normal());
    // parameter risk: this future's own sales level and trend, drawn from how sure the model is of them
    const pLevel = m.paramUncertainty.levelSd * rng.normal();
    const pGrowth = m.paramUncertainty.growthSd * rng.normal();
    const lossDay = rng.next() < pLoss ? asOf + rng.int(days) : Infinity;
    const lossCut = largestOnRhythm ? 0.5 + 0.5 * rng.next() : m.largestPayerShare * (0.5 + 0.5 * rng.next());
    // receipts from customers who pay on a rhythm: dated, a few days early or late, each amount its own
    rec.fill(0);
    for (const r of m.receipts) {
      const jitter = Math.max(1, Math.round(r.everyDays * 0.15));
      let next = r.lastDay + r.everyDays;
      if (next < asOf) next = asOf + rng.int(Math.max(1, Math.min(7, r.everyDays)));
      for (; next < asOf + days; next += r.everyDays) {
        const d = Math.round(next) + rng.int(2 * jitter + 1) - jitter;
        const amt = r.amount * Math.exp(r.amountSd * rng.normal() - 0.5 * r.amountSd ** 2);
        if (d < asOf || d >= asOf + days) continue;
        const lost = largestOnRhythm && r.payer === m.largestPayer && d >= lossDay ? 1 - lossCut : 1;
        rec[d - asOf]! += amt * growthMultiplier(m, d - asOf) * (lf ? lf.upliftAt(d) : 1) * lost;
      }
    }
    let bal = m.cash0;
    let other = 0;
    // large one-offs: this future's own frequency (Gamma posterior, parameter risk), lognormal sizes
    const lumpRate = m.lumps ? rng.gamma(m.lumps.seen + 0.5) / m.lumps.weeks / 7 : 0;
    const inflowStep = (i: number): number => {
      const d = asOf + i;
      if (i % B === 0) {
        // weekly blocks replay four real weeks in a row; 4-week blocks are drawn one at a time
        if (B === 28 || (i / B) % 4 === 0) block = rng.int(R);
        level += tauBlock * rng.normal();
      }
      const res = m.weeklyResiduals[(block + (B === 7 ? Math.floor(i / 7) % 4 : 0)) % R]!;
      const param = Math.exp(pLevel + pGrowth * shape[i]!);
      const inf = (m.baseDaily * mult[i]! * Math.exp(level + res) * (!largestOnRhythm && d >= lossDay ? 1 - lossCut : 1)
        + rec[i]! * Math.exp(level)) * param;
      inflowTotal[p]! += inf;
      inflowByWeek[p * W + Math.floor(i / 7)]! += inf;
      buf[pre + i] = inf;
      meanInflow[i]! += inf / P;
      return inf;
    };
    // a business that sells on credit pays its suppliers before its customers pay it: the money in a supplier
    // payment follows comes later, so this future's money in is drawn first (past the horizon: its last 4 weeks' pace)
    let tail = 0;
    if (lead) {
      for (let i = 0; i < days; i++) inflowStep(i);
      for (let i = Math.max(0, days - 28); i < days; i++) tail += buf[pre + i]!;
      tail /= Math.min(28, days);
    }
    for (let i = 0; i < days; i++) {
      const d = asOf + i;
      if (i % 7 === 0) other = Math.max(0, m.otherSmallWeekly + 0.5 * m.otherWeeklySd * rng.normal()) / 7;
      let lump = 0;
      if (lumpRate > 0) for (let n = rng.poisson(lumpRate); n > 0; n--) lump += Math.exp(m.lumps!.logMean + m.lumps!.logSd * rng.normal());
      const inf = lead ? buf[pre + i]! : inflowStep(i);
      let out = fixed[i]! + other + lump;
      let variable = 0;
      if (weekday(d) === m.supplierDay) {
        let s = 0;
        for (let k = pre + i - lag - win; k < pre + i - lag; k++) if (k >= 0) s += k < pre + days ? buf[k]! : tail;
        s *= 7 / win;
        variable = ratio * s * Math.exp(m.variableWeeklySd * rng.normal() - 0.5 * m.variableWeeklySd ** 2);
        out += variable;
      }
      let vatOut = 0;
      for (let v = 0; v < vatItems.length; v++) {
        const it = vatItems[v]!;
        if (it.dueDay !== d) continue;
        let amount = it.filedAmount;
        if (amount === null) {
          let s = it.inflowSoFar;
          for (let k = it.futureFrom; k <= it.periodEnd; k++) s += buf[pre + k - asOf] ?? 0;
          amount = Math.max(0, m.vat.effectiveRate * s);
        }
        vat[v]!.samples[p] = amount;
        vatOut += amount;
      }
      bal += inf - out - vatOut + oneOff[i]!;
      balance[p * days + i] = bal;
      meanVariable[i]! += variable / P;
      meanOther[i]! += (other + lump) / P;
      meanVat[i]! += vatOut / P;
    }
  }

  widen(balance, P, days, opts.bandK ?? BAND_K[m.method]);
  const meanScheduled = new Float64Array(days), meanLoan = new Float64Array(days);
  for (const pmt of payments) {
    if (pmt.source === 'loan') meanLoan[pmt.day - asOf]! += pmt.amount;
    else meanScheduled[pmt.day - asOf]! += pmt.amount;
  }
  for (let i = 0; i < days; i++) meanLoan[i]! -= oneOff[i]!;
  return { model: m, days, paths: P, balance, inflowTotal, inflowByWeek, meanInflow, meanVariable, meanScheduled, meanOther, meanVat, meanLoan, payments, vat };
}

/** How much of a yearly log-trend has built up after this many days, with the trend fading (half-life about 18 months). */
export function trendExposure(daysAhead: number): number {
  const h = 1.5;
  return h * (1 - Math.exp(-daysAhead / 365 / h));
}

/** Scale every path's distance from the day's median by k. */
function widen(values: Float64Array, P: number, T: number, k: number): void {
  if (k === 1) return;
  const col = new Float64Array(P), scratch = new Float64Array(P);
  for (let i = 0; i < T; i++) {
    for (let p = 0; p < P; p++) col[p] = values[p * T + i]!;
    scratch.set(col);
    const med = nthSmallest(scratch, Math.floor(P / 2));
    for (let p = 0; p < P; p++) values[p * T + i] = med + k * (col[p]! - med);
  }
}

// ------------------------------------------------------------------ the long view, month by month

export interface MonthlySim {
  model: Model;
  months: MonthKey[];
  paths: number;
  /** Path-major arrays: x[p * months + k]. */
  cash: Float64Array;
  low: Float64Array;
  inflow: Float64Array;
  surplusBeforeDebt: Float64Array;
  debt: Float64Array;
  owner: Float64Array;
  newLoan: Float64Array;
}

export function simulateMonthly(base: Model, nMonths: number, opts: SimOptions): MonthlySim {
  const m = applyLevers(base, opts.levers ?? NO_LEVERS);
  const P = opts.paths;
  const rng = new Rng(`${seedOf(base, opts)}|monthly`);
  const lf = loanFlows(m, opts.loan);
  const asOf = m.asOf;
  const first = monthOfDay(asOf);
  const months: MonthKey[] = Array.from({ length: nMonths }, (_, k) => addMonths(first, k));
  const bounds = months.map((mk, k) => [k === 0 ? asOf : firstDayOfMonth(mk), lastDayOfMonth(mk) + 1] as [number, number]);
  const end = bounds[nMonths - 1]![1];

  // expected-sales multiplier per month, and the fixed money out per month
  const mult = new Float64Array(nMonths), recBase = new Float64Array(nMonths);
  for (let k = 0; k < nMonths; k++) {
    const [a, b] = bounds[k]!;
    let s = 0, r = 0;
    for (let d = a; d < b; d++) {
      const g = growthMultiplier(m, d - asOf) * (lf ? lf.upliftAt(d) : 1);
      s += dayFactor(m, d) * g;
      r += g;
    }
    mult[k] = s;
    recBase[k] = r;
  }
  const largestOnRhythm = m.receipts.some((r) => r.payer === m.largestPayer);
  const payments = scheduledPayments(m, asOf, end, lf);
  const fixedOther = new Float64Array(nMonths), fixedDebt = new Float64Array(nMonths), fixedOwner = new Float64Array(nMonths), loanPay = new Float64Array(nMonths);
  const offAccountDebt = new Float64Array(nMonths);
  const monthIndex = (d: number) => {
    for (let k = 0; k < nMonths; k++) if (d < bounds[k]![1]) return k;
    return nMonths - 1;
  };
  for (const p of payments) {
    const k = monthIndex(p.day);
    if (p.flow === 'debt' && p.source === 'bureau') offAccountDebt[k]! += p.amount;
    else if (p.flow === 'debt') {
      fixedDebt[k]! += p.amount;
      if (p.source === 'loan') loanPay[k]! += p.amount;
    } else if (p.flow === 'owner') fixedOwner[k]! += p.amount;
    else fixedOther[k]! += p.amount;
  }
  for (let k = 0; k < nMonths; k++) {
    const [a, b] = bounds[k]!;
    fixedOther[k]! += (m.otherSmallWeekly * (b - a)) / 7 * (1 + COST_INFLATION) ** ((a - asOf) / 365);
  }
  const oneOff = new Float64Array(nMonths);
  if (lf) for (const [d, v] of lf.oneOff) if (d >= asOf && d < end) oneOff[monthIndex(d)]! += v;
  const vatDue = m.vat.periods.filter((v) => v.dueDay >= asOf && v.dueDay < end).map((v) => ({
    k: monthIndex(v.dueDay), filed: v.filedAmount, soFar: v.inflowSoFar,
    from: v.futureFrom, to: v.periodEnd,
  }));

  const pLoss = yearlyLossChance(m); // per year
  // the level drifts slowly: about 0.2 of a month's wobble each month, so years ahead are less certain than months ahead
  const tauMonth = 0.2 * m.sigmaMonth;
  const size = P * nMonths;
  const cash = new Float64Array(size), low = new Float64Array(size), inflow = new Float64Array(size);
  const surplus = new Float64Array(size), debt = new Float64Array(size), owner = new Float64Array(size), newLoan = new Float64Array(size);
  const inflowByMonth = new Float64Array(nMonths);

  // what does not change from one simulated future to the next is worked out once per month, not once per future
  const sdM = m.variableWeeklySd / Math.sqrt(4.33);
  const costGrow = new Float64Array(nMonths), trendAt = new Float64Array(nMonths), fixedLump = new Float64Array(nMonths);
  const recBaseAmt = m.receipts.map((r) => Float64Array.from({ length: nMonths }, (_, k) => (r.amount / r.everyDays) * recBase[k]!));
  const recSd = m.receipts.map((r) => Float64Array.from({ length: nMonths }, (_, k) => r.amountSd / Math.sqrt(Math.max(1, recBase[k]! / r.everyDays))));
  const recIsLargest = m.receipts.map((r) => largestOnRhythm && r.payer === m.largestPayer);
  for (let k = 0; k < nMonths; k++) {
    costGrow[k] = (1 + COST_INFLATION) ** ((bounds[k]![0] - asOf) / 365);
    trendAt[k] = trendExposure((bounds[k]![0] + bounds[k]![1]) / 2 - asOf);
    fixedLump[k] = bounds[k]![1] - bounds[k]![0];
  }
  const shockBias = 0.5 * m.sigmaMonth ** 2 / 0.75;

  for (let p = 0; p < P; p++) {
    let s = 0, lvl = 0, bal = m.cash0;
    const ratio = m.variableRatio * Math.exp(m.variableRatioSd * rng.normal());
    const lossMonth = rng.next() < pLoss * (nMonths / 12) ? rng.int(nMonths) : Infinity;
    const lossCut = largestOnRhythm ? 0.5 + 0.5 * rng.next() : m.largestPayerShare * (0.5 + 0.5 * rng.next());
    const pLevel = m.paramUncertainty.levelSd * rng.normal();
    const pGrowth = m.paramUncertainty.growthSd * rng.normal();
    const lumpRate = m.lumps ? rng.gamma(m.lumps.seen + 0.5) / m.lumps.weeks / 7 : 0;
    for (let k = 0; k < nMonths; k++) {
      let lumpOut = 0;
      if (lumpRate > 0) {
        const grow = costGrow[k]!;
        for (let n = rng.poisson(lumpRate * fixedLump[k]!); n > 0; n--) lumpOut += Math.exp(m.lumps!.logMean + m.lumps!.logSd * rng.normal()) * grow;
      }
      s = 0.5 * s + m.sigmaMonth * rng.normal();
      lvl += tauMonth * rng.normal();
      const trendK = pGrowth * trendAt[k]!;
      const shock = Math.exp(s + lvl - shockBias + pLevel + trendK);
      let receipts = 0;
      for (let ri = 0; ri < m.receipts.length; ri++) {
        const sd = recSd[ri]![k]!;
        const lost = recIsLargest[ri] && k >= lossMonth ? 1 - lossCut : 1;
        receipts += recBaseAmt[ri]![k]! * Math.exp(sd * rng.normal() - 0.5 * sd ** 2) * lost;
      }
      const inf = m.baseDaily * mult[k]! * shock * (!largestOnRhythm && k >= lossMonth ? 1 - lossCut : 1)
        + receipts * Math.exp(lvl + pLevel + trendK);
      inflowByMonth[k] = inf;
      let vatOut = 0;
      for (const v of vatDue) {
        if (v.k !== k) continue;
        if (v.filed !== null) { vatOut += v.filed; continue; }
        let sum = v.soFar;
        for (let j = 0; j <= k; j++) {
          const [a, b] = bounds[j]!;
          const ov = Math.max(0, Math.min(b, v.to + 1) - Math.max(a, v.from));
          if (ov > 0) sum += inflowByMonth[j]! * (ov / (b - a));
        }
        vatOut += m.vat.effectiveRate * sum;
      }
      // the monthly run sums four or five supplier payments, so their week-to-week spread mostly averages out
      const variable = ratio * inf * Math.exp(sdM * rng.normal() - 0.5 * sdM ** 2);
      const sur = inf - variable - fixedOther[k]! - lumpOut - vatOut;
      bal += sur - fixedDebt[k]! - fixedOwner[k]! + oneOff[k]!;
      const i = p * nMonths + k;
      cash[i] = bal;
      low[i] = bal - m.intraMonthDip;
      inflow[i] = inf;
      surplus[i] = sur;
      debt[i] = fixedDebt[k]! + offAccountDebt[k]!;
      owner[i] = fixedOwner[k]!;
      newLoan[i] = loanPay[k]!;
    }
  }
  widen(cash, P, nMonths, opts.bandK ?? BAND_K[m.method]);
  widen(low, P, nMonths, opts.bandK ?? BAND_K[m.method]);
  return { model: m, months, paths: P, cash, low, inflow, surplusBeforeDebt: surplus, debt, owner, newLoan };
}
