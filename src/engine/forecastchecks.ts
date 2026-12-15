/**
 * The forecast validation pack a bank's model-validation team expects: calibration of the whole
 * distribution (PIT), backtests of the band's breach count (Kupiec) and breach clustering
 * (Christoffersen), a test of whether one forecast beats another (Diebold–Mariano), the Brier score's
 * Murphy decomposition, and purged, embargoed walk-forward splits so none of it is fitted on the answer.
 * Every p-value comes from exact distribution functions below, not lookup tables.
 */
import { normInv } from './stats.js';

// ---------- distribution functions ----------

const LG = [57.1562356658629235, -59.5979603554754912, 14.1360979747417471, -0.491913816097620199, 0.339946499848118887e-4,
  0.465236289270485756e-4, -0.983744753048795646e-4, 0.158088703224912494e-3, -0.210264441724104883e-3,
  0.217439618115212643e-3, -0.164318106536763890e-3, 0.844182239838527433e-4, -0.261908384015814087e-4, 0.368991826595316234e-5];

/** ln Γ(x) for x > 0 (Numerical Recipes 3rd ed. Lanczos, 14 terms; good to about 1e-15). */
export function lnGamma(x: number): number {
  let y = x, ser = 0.999999999999997092;
  const t = x + 5.2421875;
  for (const c of LG) ser += c / ++y;
  return (x + 0.5) * Math.log(t) - t + Math.log((2.5066282746310005 * ser) / x);
}

/** Regularised lower incomplete gamma P(a, x). */
export function gammaP(a: number, x: number): number {
  return gammaPQ(a, x)[0];
}

/** Upper tail of the chi-square distribution: P(X ≥ stat) with df degrees of freedom. Taken from Q directly so far tails keep their digits. */
export function chi2Sf(stat: number, df: number): number {
  if (!(stat > 0)) return 1;
  return gammaPQ(df / 2, stat / 2)[1];
}

/** [P(a, x), Q(a, x)]: the series converges fast below a + 1, the continued fraction (Lentz) above it, Numerical Recipes style. */
function gammaPQ(a: number, x: number): [number, number] {
  if (x <= 0) return [0, 1];
  if (!Number.isFinite(x)) return [1, 0];
  const front = Math.exp(-x + a * Math.log(x) - lnGamma(a));
  if (x < a + 1) {
    let ap = a, del = 1 / a, s = del;
    for (let n = 0; n < 500; n++) {
      ap += 1; del *= x / ap; s += del;
      if (Math.abs(del) < Math.abs(s) * 1e-15) break;
    }
    const p = Math.min(1, s * front);
    return [p, 1 - p];
  }
  const tiny = 1e-300;
  let b = x + 1 - a, c = 1 / tiny, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  const q = Math.min(1, Math.max(0, front * h));
  return [1 - q, q];
}

/** Regularised incomplete beta I_x(a, b) via the Numerical Recipes continued fraction, using the symmetry to keep it convergent. */
export function betaInc(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (front * betaCf(a, b, x)) / a;
  return 1 - (front * betaCf(b, a, 1 - x)) / b;
}

function betaCf(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m < 500; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}

/** Two-sided p-value of a Student t statistic: P(|T| ≥ |t|) with df degrees of freedom. */
export function tTwoSided(t: number, df: number): number {
  if (Number.isNaN(t)) return 1;
  if (!Number.isFinite(t)) return 0;
  return betaInc(df / 2, 0.5, df / (df + t * t));
}

/** 0·ln 0 counts as 0, so likelihoods with an empty cell stay finite. */
function xlogy(x: number, y: number): number {
  return x === 0 ? 0 : x * Math.log(y);
}

// ---------- probability integral transform ----------

/** The 99 levels 0.01..0.99 that a quantile forecast is stored at. */
export const LEVELS_99: readonly number[] = Array.from({ length: 99 }, (_, i) => (i + 1) / 100);

/** PIT from a sorted sample: the share of draws below the outcome, ties counting half, so a tie is not pushed to either side. */
export function pitFromSamples(sorted: ArrayLike<number>, outcome: number): number {
  const n = sorted.length;
  if (!n) return NaN;
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m]! < outcome) lo = m + 1; else hi = m; }
  const below = lo;
  hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m]! <= outcome) lo = m + 1; else hi = m; }
  return (below + 0.5 * (lo - below)) / n;
}

/**
 * PIT from quantiles (by default the 99 at levels 0.01..0.99): linear between neighbouring quantiles, so every
 * level boundary is exact. Beyond the outer quantiles the end segment's slope is carried on and clamped to [0, 1];
 * an outcome sitting on a run of equal quantiles gets the middle of their levels.
 */
export function pitFromQuantiles(q: ArrayLike<number>, outcome: number, levels: readonly number[] = LEVELS_99): number {
  const n = q.length;
  if (n < 2 || levels.length !== n) throw new Error('pitFromQuantiles: need at least two quantiles, one per level');
  let lo = 0;
  while (lo < n && q[lo]! < outcome) lo++;
  let hi = lo;
  while (hi < n && q[hi]! === outcome) hi++;
  if (hi > lo) return (levels[lo]! + levels[hi - 1]!) / 2;
  const i = lo === 0 ? 0 : lo === n ? n - 2 : lo - 1; // segment to interpolate or extrapolate on
  const dq = q[i + 1]! - q[i]!;
  const p = dq > 0 ? levels[i]! + ((outcome - q[i]!) / dq) * (levels[i + 1]! - levels[i]!) : lo === 0 ? 0 : 1;
  return Math.min(1, Math.max(0, p));
}

/** Probability integral transform: a sorted sample array or, when `quantiles` is set, a quantile vector at the 99 levels. */
export function pit(samplesOrQuantiles: ArrayLike<number>, outcome: number, quantiles = samplesOrQuantiles.length === 99): number {
  return quantiles ? pitFromQuantiles(samplesOrQuantiles, outcome) : pitFromSamples(samplesOrQuantiles, outcome);
}

/** Counts of PIT values in equal-width bins on [0, 1]; 1 itself goes in the last bin. */
export function pitHistogram(values: readonly number[], bins = 10): number[] {
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) counts[Math.min(bins - 1, Math.max(0, Math.floor(v * bins)))]!++;
  return counts;
}

export interface TestResult { statistic: number; df: number; pValue: number }

/** Chi-square goodness-of-fit of the PIT histogram against uniform: a calibrated forecast's PIT is flat. */
export function pitChi2(values: readonly number[], bins = 10): TestResult & { counts: number[] } {
  const counts = pitHistogram(values, bins);
  const e = values.length / bins;
  let statistic = 0;
  for (const c of counts) statistic += e > 0 ? (c - e) ** 2 / e : 0;
  return { statistic, df: bins - 1, pValue: values.length ? chi2Sf(statistic, bins - 1) : 1, counts };
}

/**
 * Kolmogorov–Smirnov test of PIT uniformity. The p-value is the asymptotic Kolmogorov series with Stephens'
 * finite-sample scaling (√n + 0.12 + 0.11/√n), good to a few percent from n ≈ 20.
 */
export function pitKS(values: readonly number[]): { statistic: number; pValue: number } {
  const n = values.length;
  if (!n) return { statistic: 0, pValue: 1 };
  const s = [...values].sort((a, b) => a - b);
  let d = 0;
  for (let i = 0; i < n; i++) d = Math.max(d, (i + 1) / n - s[i]!, s[i]! - i / n);
  const rn = Math.sqrt(n);
  const lam = (rn + 0.12 + 0.11 / rn) * d;
  let p = 0;
  for (let k = 1; k <= 100; k++) {
    const term = 2 * (k % 2 ? 1 : -1) * Math.exp(-2 * k * k * lam * lam);
    p += term;
    if (Math.abs(term) < 1e-12) break;
  }
  return { statistic: d, pValue: lam < 0.2 ? 1 : Math.min(1, Math.max(0, p)) };
}

// ---------- breach backtests ----------

export interface Kupiec { hits: number; n: number; rate: number; lr: number; pValue: number }

/**
 * Kupiec's proportion-of-failures test: is the breach count consistent with the promised rate? LR is chi-square
 * with 1 df. Given an array, its length is the sample size and `n` is ignored.
 */
export function kupiec(hits: readonly boolean[] | number, n: number, expectedRate: number): Kupiec {
  const x = typeof hits === 'number' ? hits : hits.filter(Boolean).length;
  const m = typeof hits === 'number' ? n : hits.length;
  if (!m) return { hits: 0, n: 0, rate: 0, lr: 0, pValue: 1 };
  const r = x / m;
  const l0 = xlogy(m - x, 1 - expectedRate) + xlogy(x, expectedRate);
  const l1 = xlogy(m - x, 1 - r) + xlogy(x, r);
  const lr = Math.max(0, -2 * (l0 - l1));
  return { hits: x, n: m, rate: r, lr, pValue: chi2Sf(lr, 1) };
}

export interface Christoffersen {
  n00: number; n01: number; n10: number; n11: number;
  lrInd: number; pInd: number;
  lrUc: number; lrCc: number; pCc: number;
}

/**
 * Christoffersen's tests. Independence: do breaches follow breaches more than chance would (first-order Markov,
 * LR chi-square 1 df)? Conditional coverage LR_cc = LR_uc + LR_ind (2 df), with LR_uc from Kupiec on the whole
 * sample as is usual in practice (Christoffersen's exact form drops the first observation; the gap is one case).
 */
export function christoffersen(hits: readonly boolean[], expectedRate: number): Christoffersen {
  let n00 = 0, n01 = 0, n10 = 0, n11 = 0;
  for (let i = 1; i < hits.length; i++) {
    if (hits[i - 1]) { if (hits[i]) n11++; else n10++; } else if (hits[i]) n01++; else n00++;
  }
  const p01 = n00 + n01 ? n01 / (n00 + n01) : 0;
  const p11 = n10 + n11 ? n11 / (n10 + n11) : 0;
  const tot = n00 + n01 + n10 + n11;
  const p = tot ? (n01 + n11) / tot : 0;
  const lNull = xlogy(n00 + n10, 1 - p) + xlogy(n01 + n11, p);
  const lAlt = xlogy(n00, 1 - p01) + xlogy(n01, p01) + xlogy(n10, 1 - p11) + xlogy(n11, p11);
  const lrInd = Math.max(0, -2 * (lNull - lAlt));
  const lrUc = kupiec(hits, hits.length, expectedRate).lr;
  const lrCc = lrUc + lrInd;
  return { n00, n01, n10, n11, lrInd, pInd: chi2Sf(lrInd, 1), lrUc, lrCc, pCc: chi2Sf(lrCc, 2) };
}

// ---------- comparing two forecasts ----------

export interface DieboldMariano { meanDiff: number; dm: number; pValue: number; n: number; kernel: 'rectangular' | 'bartlett' }

/**
 * Diebold–Mariano test of equal accuracy on per-case losses, h the forecast horizon in steps. The variance of
 * the mean loss gap uses h−1 autocovariances with equal (rectangular) weights, as in the original paper, since
 * h-step errors are MA(h−1); if that comes out non-positive it falls back to Bartlett weights. The statistic gets
 * the Harvey–Leybourne–Newbold small-sample correction and is read off Student t with n−1 df.
 * Negative means A has the lower loss.
 */
export function dieboldMariano(lossA: readonly number[], lossB: readonly number[], h = 1): DieboldMariano {
  const n = Math.min(lossA.length, lossB.length);
  if (n < 2) return { meanDiff: n ? lossA[0]! - lossB[0]! : 0, dm: 0, pValue: 1, n, kernel: 'rectangular' };
  const d = Array.from({ length: n }, (_, i) => lossA[i]! - lossB[i]!);
  let dbar = 0;
  for (const x of d) dbar += x;
  dbar /= n;
  const acov = (k: number) => { let s = 0; for (let i = k; i < n; i++) s += (d[i]! - dbar) * (d[i - k]! - dbar); return s / n; };
  const lags = Math.min(h - 1, n - 1);
  const g = Array.from({ length: lags + 1 }, (_, k) => acov(k));
  let kernel: DieboldMariano['kernel'] = 'rectangular';
  let lrv = g[0]! + 2 * g.slice(1).reduce((a, b) => a + b, 0);
  if (!(lrv > 0)) {
    kernel = 'bartlett';
    lrv = g[0]! + 2 * g.slice(1).reduce((a, b, j) => a + (1 - (j + 1) / (lags + 1)) * b, 0);
  }
  if (!(lrv > 0)) {
    // every case has the same loss gap: no doubt about the sign unless the gap is zero
    const dm = dbar === 0 ? 0 : dbar > 0 ? Infinity : -Infinity;
    return { meanDiff: dbar, dm, pValue: dbar === 0 ? 1 : 0, n, kernel };
  }
  const raw = dbar / Math.sqrt(lrv / n);
  const hln = Math.sqrt(Math.max(0, (n + 1 - 2 * h + (h * (h - 1)) / n) / n));
  const dm = raw * hln;
  return { meanDiff: dbar, dm, pValue: tTwoSided(dm, n - 1), n, kernel };
}

// ---------- Brier score ----------

export interface Murphy {
  brier: number; reliability: number; resolution: number; uncertainty: number;
  /** Within-bin variance of the forecasts and within-bin covariance term (Stephenson, Coelho & Jolliffe 2008): zero when bins hold one forecast value each. */
  withinBinVariance: number; withinBinCovariance: number;
  bins: { n: number; meanForecast: number; observedRate: number }[];
}

/**
 * Brier score and its Murphy decomposition BS = REL − RES + UNC + WBV − WBC. With no `bins`, forecasts are
 * grouped by distinct value, the within-bin terms vanish and the classic three-term identity is exact; with
 * `bins` equal-width bins the two extra terms close the gap exactly.
 */
export function murphy(probs: readonly number[], outcomes: readonly (0 | 1)[], bins?: number): Murphy {
  const n = Math.min(probs.length, outcomes.length);
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const key = bins ? Math.min(bins - 1, Math.max(0, Math.floor(probs[i]! * bins))) : probs[i]!;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(i);
  }
  let brier = 0, obar = 0;
  for (let i = 0; i < n; i++) { brier += (probs[i]! - outcomes[i]!) ** 2; obar += outcomes[i]!; }
  if (!n) return { brier: 0, reliability: 0, resolution: 0, uncertainty: 0, withinBinVariance: 0, withinBinCovariance: 0, bins: [] };
  brier /= n; obar /= n;
  let rel = 0, res = 0, wbv = 0, wbc = 0;
  const out: Murphy['bins'] = [];
  for (const key of [...groups.keys()].sort((a, b) => a - b)) {
    const idx = groups.get(key)!;
    let f = 0, o = 0;
    for (const i of idx) { f += probs[i]!; o += outcomes[i]!; }
    f /= idx.length; o /= idx.length;
    rel += idx.length * (f - o) ** 2;
    res += idx.length * (o - obar) ** 2;
    for (const i of idx) { wbv += (probs[i]! - f) ** 2; wbc += 2 * (probs[i]! - f) * (outcomes[i]! - o); }
    out.push({ n: idx.length, meanForecast: f, observedRate: o });
  }
  return {
    brier, reliability: rel / n, resolution: res / n, uncertainty: obar * (1 - obar),
    withinBinVariance: wbv / n, withinBinCovariance: wbc / n, bins: out,
  };
}

// ---------- purged, embargoed splits ----------

export interface Split { train: number[]; test: number[] }

export interface SplitOptions {
  /** Number of equal blocks the time-ordered cases are cut into; each block is a test fold once. */
  folds: number;
  /** Folds whose training set is smaller than this are dropped (walk-forward's first block has no past). Default 1. */
  minTrain?: number;
  /** Extra time after the test window's end in which training cases may not start (López de Prado's embargo). Default 0. */
  embargo?: number;
  /** Also train on cases after the test fold (purged k-fold). Default false: pure walk-forward, past only. */
  future?: boolean;
}

/**
 * Purged, embargoed walk-forward splits (López de Prado 2018, ch. 7) for forecasts whose outcome windows
 * [t, t + horizon) overlap. A training case is kept only if its window does not overlap the test window
 * [first test t, last test t + horizon) and, when later cases are allowed, it does not start within the embargo
 * after that window, since serially correlated outcomes there would leak the answer. Indices refer to `times`.
 */
export function purgedWalkForward(times: readonly number[], horizon: number, opts: SplitOptions): Split[] {
  const order = times.map((_, i) => i).sort((a, b) => times[a]! - times[b]! || a - b);
  const k = Math.max(1, Math.min(opts.folds, order.length));
  const minTrain = opts.minTrain ?? 1, embargo = opts.embargo ?? 0;
  const out: Split[] = [];
  for (let f = 0; f < k; f++) {
    const test = order.slice(Math.floor((f * order.length) / k), Math.floor(((f + 1) * order.length) / k));
    if (!test.length) continue;
    const start = times[test[0]!]!, end = times[test[test.length - 1]!]! + horizon;
    const inTest = new Set(test);
    const train = order.filter((i) => {
      if (inTest.has(i)) return false;
      const t = times[i]!;
      if (t + horizon <= start) return true; // resolved before the test window opens
      return !!opts.future && t >= end + embargo; // starts after the window and its embargo
    });
    if (train.length >= minTrain) out.push({ train, test });
  }
  return out;
}

// ---------- one-call report ----------

/** One forecast case: 99 quantiles at levels 0.01..0.99, or just the 80% band, plus what happened. */
export type BandCase = { outcome: number } & ({ quantiles: ArrayLike<number> } | { p10: number; p90: number });

export interface CoverageReport {
  n: number;
  /** Share of outcomes inside [P10, P90]; 0.8 is the promise. */
  coverage80: number;
  kupiec: Kupiec;
  christoffersen: Christoffersen;
  /** PIT uniformity; null unless every case has the full 99 quantiles. */
  pitChi2: (TestResult & { counts: number[] }) | null;
  pitKS: { statistic: number; pValue: number } | null;
}

/**
 * Coverage of the 80% band with its Kupiec and Christoffersen backtests (a breach is an outcome outside
 * [P10, P90], promised 20% of the time) and, given full quantile vectors, PIT uniformity. Cases must be in time
 * order for the clustering test to mean anything.
 */
export function coverageReport(cases: readonly BandCase[]): CoverageReport {
  const band = (c: BandCase): [number, number] => ('quantiles' in c ? [c.quantiles[9]!, c.quantiles[89]!] : [c.p10, c.p90]);
  const hits = cases.map((c) => { const [lo, hi] = band(c); return c.outcome < lo || c.outcome > hi; });
  const full = cases.length > 0 && cases.every((c) => 'quantiles' in c && c.quantiles.length === 99);
  const pits = full ? cases.map((c) => pitFromQuantiles((c as { quantiles: ArrayLike<number> }).quantiles, c.outcome)) : null;
  return {
    n: cases.length,
    coverage80: cases.length ? 1 - hits.filter(Boolean).length / cases.length : 0,
    kupiec: kupiec(hits, hits.length, 0.2),
    christoffersen: christoffersen(hits, 0.2),
    pitChi2: pits ? pitChi2(pits) : null,
    pitKS: pits ? pitKS(pits) : null,
  };
}

/** Normal-quantile vector at the 99 levels: turns a mean and sd into a forecast in the stored shape. */
export function normalQuantiles(mu: number, sd: number): number[] {
  return LEVELS_99.map((p) => mu + sd * normInv(p));
}
