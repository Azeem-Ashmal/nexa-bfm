/**
 * Loan structuring over the simulated futures: which shape of loan (term, months of grace, level or matched to
 * the seasons) lets the business carry the most, within the bank's own rules, and how deep the bad futures go.
 *
 * The bank's rule is a chance: the account may go past its limit in at most 1 future in 10. A chance says
 * nothing about how far past the limit those futures go, so each shape is also read by its conditional value at
 * risk (CVaR, Rockafellar and Uryasev 2000): the average shortfall below the limit in the worst 10% of futures.
 * Two shapes allowed the same amount are not equally safe if one leaves the worst futures SAR 300k past the limit
 * and the other SAR 30k.
 *
 * Every shape is worth exactly the same to the lender: grace months and seasonal instalments are re-sized so
 * the present value at the loan's own rate equals the level schedule's. So a bigger amount comes from timing,
 * not from a cheaper loan.
 *
 * Speed: a working-capital loan only adds known cash to each future (whatever is kept at the start, instalments out),
 * and the range widening is a per-month stretch around the median, which a per-month shift passes straight
 * through. So the business is simulated once without the loan, and every shape and amount is read off those
 * same futures by adding its cash, month by month. A test checks this against running each loan in full.
 */
import { addMonths, firstDayOfMonth, lastDayOfMonth, monthOfDay } from './dates.js';
import { termMonths, type LendingLimits, TURNOVER_CAP_SHARE, DEBT_COVER_FLOOR } from './loan.js';
import { salesPerDay, type Model } from './model.js';
import { instalment, loanCashIn, loanStartDay, type LoanScenario } from './scenario.js';
import { simulateMonthly, type MonthlySim } from './simulate.js';
import { quantile, round } from './stats.js';

export interface Shape {
  id: string;
  /** Plain words, e.g. "36 months, first 3 months interest-free of instalments, matched to the seasons". */
  label: string;
  tenorMonths: number;
  graceMonths: number;
  seasonal: boolean;
}

export interface ShapeResult extends Shape {
  /** The largest amount this shape allows within the bank's rules (chance of going past the limit and debt cover). */
  amount: number;
  limitedBy: 'cash' | 'debt cover' | 'turnover cap' | 'no room';
  /** At that amount: chance of going past the limit over the term. */
  probBeyondLimit: number;
  /** Average shortfall below the limit in the worst 10% of futures (0 when even those stay inside). */
  cvar10: number;
  /** Lowest median 12-month debt cover over the term. */
  lowestCover: number | null;
  instalments: number[];
}

export interface LoanStructure {
  /** The bank's standard shape (the template's term, level, no grace) and the best shape found. */
  standard: ShapeResult;
  best: ShapeResult;
  /** Every shape tried, best first. */
  shapes: ShapeResult[];
  /** Extra amount the best shape allows over the standard one, at the same rules and the same value to the lender. */
  extra: number;
  turnoverCap: number;
  paths: number;
}

export interface StructureOptions {
  paths?: number;
  bandK?: number;
  limits?: LendingLimits;
  /** Terms to try (Nexa's permitted tenors where set). */
  tenors?: number[];
  grace?: number[];
  /** Chance of going past the limit the bank accepts (the rule loan.ts uses). */
  limitChance?: number;
}

/** Present value of a schedule at a monthly rate, first payment one month out. */
const pv = (pays: number[], r: number) => pays.reduce((s, p, k) => s + p / (1 + r) ** (k + 1), 0);

/** The monthly rate at which level instalments of `pay` over n months repay `amount`. */
function monthlyRate(amount: number, pay: number, n: number): number {
  if (pay * n <= amount) return 0;
  let lo = 0, hi = 0.2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (pay * (1 - (1 + mid) ** -n) / mid > amount) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Instalments for one riyal lent, in a given shape: no payments in the grace months, then level or seasonal
 * payments, scaled so the schedule is worth exactly what the level schedule is worth at the loan's own rate.
 * `weights` are the seasonal weights, one per month of the term (1 = level).
 */
export function shapedInstalments(template: LoanScenario, shape: Shape, weights: number[] | null): number[] {
  const unit = { ...template, amount: 1, tenorMonths: shape.tenorMonths };
  const level = instalment(unit);
  const r = monthlyRate(1, level, shape.tenorMonths);
  const value = pv(Array(shape.tenorMonths).fill(level), r);
  const raw = Array.from({ length: shape.tenorMonths }, (_, k) => (k < shape.graceMonths ? 0 : shape.seasonal && weights ? weights[k]! : 1));
  const scale = value / pv(raw, r);
  return raw.map((x) => x * scale);
}

/** The month (index from the forecast's first month) each instalment lands in, and the month the money arrives. */
function loanMonths(m: Model, template: LoanScenario, tenor: number, sim: MonthlySim): { start: number; pays: number[] } {
  const first = firstDayOfMonth(monthOfDay(m.asOf));
  const idx = (d: number) => {
    for (let k = 0; k < sim.months.length; k++) if (d <= lastDayOfMonth(sim.months[k]!)) return k;
    return sim.months.length;
  };
  const startDay = loanStartDay(template);
  const pays: number[] = [];
  let mk = addMonths(monthOfDay(startDay), 1);
  for (let k = 0; k < tenor; k++) {
    const d = firstDayOfMonth(mk) + Math.min(template.instalmentDay, lastDayOfMonth(mk) - firstDayOfMonth(mk) + 1) - 1;
    pays.push(idx(Math.max(first, d)));
    mk = addMonths(mk, 1);
  }
  return { start: idx(startDay), pays };
}

/** Seasonal weights from the expected room each month (as repay.ts): more in strong months, within ±50%. */
function seasonalWeights(sim: MonthlySim, payMonths: number[]): number[] | null {
  const P = sim.paths, T = sim.months.length;
  const room = new Float64Array(T);
  for (let p = 0; p < P; p++) for (let k = 0; k < T; k++) {
    const i = p * T + k;
    room[k]! += (sim.surplusBeforeDebt[i]! - sim.debt[i]! - sim.owner[i]!) / P;
  }
  const xs = payMonths.map((k) => room[Math.min(T - 1, k)]!);
  const avg = xs.reduce((s, x) => s + x, 0) / xs.length;
  if (!(avg > 0)) return null;
  return xs.map((x) => Math.min(1.5, Math.max(0.5, x / avg)));
}

/**
 * Reads one shape and amount off the shared futures: chance of going past the limit, CVaR of the shortfall,
 * and the lowest median 12-month debt cover. `unitPays` is the schedule for one riyal lent.
 */
export function evaluateOnFutures(m: Model, sim: MonthlySim, months: number, start: number, payIdx: number[], unitPays: number[], amount: number, terms: Pick<LoanScenario, 'feePct' | 'keptShare'>, level = 0.1) {
  const P = sim.paths, T = sim.months.length, K = Math.min(months, T);
  const flow = new Float64Array(K);
  if (start < K) flow[start]! += loanCashIn({ ...terms, amount });
  const pay = new Float64Array(K);
  payIdx.forEach((k, j) => { if (k < K) { flow[k]! -= amount * unitPays[j]!; pay[k]! += amount * unitPays[j]!; } });
  const limit = -m.overdraftLimit;
  const worst = new Float64Array(P);
  let bad = 0;
  const covers: number[][] = Array.from({ length: K }, () => []);
  for (let p = 0; p < P; p++) {
    let cum = 0, minGap = Infinity;
    for (let k = 0; k < K; k++) {
      cum += flow[k]!;
      const gap = sim.low[p * T + k]! + cum - limit;
      if (gap < minGap) minGap = gap;
      if (k >= 11) {
        let s = 0, d = 0;
        for (let j = k - 11; j <= k; j++) { s += sim.surplusBeforeDebt[p * T + j]!; d += sim.debt[p * T + j]! + pay[j]!; }
        if (d > 0) covers[k]!.push(s / d);
      }
    }
    worst[p] = minGap;
    if (minGap < 0) bad++;
  }
  // CVaR: the average shortfall in the worst `level` share of futures (Rockafellar–Uryasev estimator on the sample)
  const sorted = Float64Array.from(worst).sort();
  const n = Math.max(1, Math.round(level * P));
  let tail = 0;
  for (let i = 0; i < n; i++) tail += Math.max(0, -sorted[i]!);
  let lowestCover: number | null = null;
  for (let k = 0; k < K; k++) {
    if (covers[k]!.length > P / 2) {
      const med = quantile(covers[k]!, 0.5);
      lowestCover = lowestCover === null ? med : Math.min(lowestCover, med);
    }
  }
  return { prob: bad / P, cvar: tail / n, lowestCover };
}

/**
 * The best shape of loan for this business: for each shape, the largest amount within the bank's rules, then
 * the shape that allows the most. Between shapes within 5% of the most, the one whose worst futures go least
 * far past the limit (lowest CVaR) is chosen: nearly the same amount, a safer tail.
 */
export function structureLoan(m: Model, template: LoanScenario, o: StructureOptions = {}): LoanStructure {
  const paths = o.paths ?? 500;
  const limitChance = o.limitChance ?? 0.1;
  const floor = o.limits?.debtCoverFloor ?? DEBT_COVER_FLOOR;
  const annual = salesPerDay(m) * 365;
  const cap = Math.floor(Math.min(annual * (o.limits?.turnoverCapShare ?? TURNOVER_CAP_SHARE), o.limits?.productMaximum ?? Infinity) / 5000) * 5000;
  const tenors = [...new Set(o.tenors ?? [12, 24, 36, 48])].sort((a, b) => a - b);
  const graces = o.grace ?? [0, 3, 6];
  const longest = termMonths({ ...template, tenorMonths: Math.max(...tenors, template.tenorMonths) });
  const sim = simulateMonthly(m, longest, { paths, bandK: o.bandK, loan: null });

  const shapes: Shape[] = [];
  for (const t of tenors) for (const g of graces) for (const s of [false, true]) {
    if (g >= t / 2) continue;
    const words = [`${t} months`, g > 0 ? `no instalments for the first ${g} months` : '', s ? 'instalments matched to the seasons' : 'level instalments'].filter(Boolean);
    shapes.push({ id: `${t}m${g ? `-grace${g}` : ''}${s ? '-seasonal' : ''}`, label: words.join(', '), tenorMonths: t, graceMonths: g, seasonal: s });
  }
  if (!shapes.some((s) => s.tenorMonths === template.tenorMonths && !s.graceMonths && !s.seasonal)) {
    shapes.push({ id: `${template.tenorMonths}m`, label: `${template.tenorMonths} months, level instalments`, tenorMonths: template.tenorMonths, graceMonths: 0, seasonal: false });
  }

  const results: ShapeResult[] = shapes.map((shape) => {
    const months = termMonths({ ...template, tenorMonths: shape.tenorMonths });
    const { start, pays } = loanMonths(m, template, shape.tenorMonths, sim);
    const weights = shape.seasonal ? seasonalWeights(sim, pays) : null;
    const unit = shapedInstalments(template, shape, weights);
    const ev = (amount: number) => evaluateOnFutures(m, sim, months, start, pays, unit, amount, template);
    const fails = (amount: number): ShapeResult['limitedBy'] | null => {
      const e = ev(amount);
      if (e.prob > limitChance) return 'cash';
      if (e.lowestCover !== null && e.lowestCover < floor) return 'debt cover';
      return null;
    };
    const done = (amount: number, limitedBy: ShapeResult['limitedBy']): ShapeResult => {
      const e = ev(amount);
      return { ...shape, amount, limitedBy, probBeyondLimit: round(e.prob, 3), cvar10: round(e.cvar), lowestCover: e.lowestCover === null ? null : round(e.lowestCover, 2), instalments: unit.map((x) => round(x * amount, 2)) };
    };
    if (shape.seasonal && !weights) return done(0, 'no room');
    if (cap <= 0) return done(0, 'no room');
    const atCap = fails(cap);
    if (atCap === null) return done(cap, 'turnover cap');
    if (fails(5000) !== null) return done(0, 'no room');
    let lo = 5000, hi = cap, why: ShapeResult['limitedBy'] = atCap;
    while (hi - lo > 5000) {
      const mid = Math.round((lo + hi) / 2 / 5000) * 5000;
      if (mid <= lo || mid >= hi) break;
      const f = fails(mid);
      if (f === null) lo = mid; else { hi = mid; why = f; }
    }
    return done(lo, why);
  });
  const standard = results.find((r) => r.tenorMonths === template.tenorMonths && !r.graceMonths && !r.seasonal)!;
  const most = Math.max(...results.map((r) => r.amount));
  const near = results.filter((r) => r.amount >= most * 0.95 && r.amount > 0);
  // ties: least deep tail, then the simplest shape (shorter, no grace, level)
  const simplicity = (r: ShapeResult) => r.tenorMonths + 10 * r.graceMonths + (r.seasonal ? 5 : 0);
  near.sort((a, b) => a.cvar10 - b.cvar10 || simplicity(a) - simplicity(b));
  const best = near[0] ?? standard;
  results.sort((a, b) => b.amount - a.amount || a.cvar10 - b.cvar10);
  return { standard, best, shapes: results, extra: Math.max(0, best.amount - standard.amount), turnoverCap: cap, paths };
}
