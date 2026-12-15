/**
 * Adaptive conformal inference (Gibbs & Candès 2021) for forecast intervals that keep their promised
 * coverage when the world changes.
 *
 * Why: an 80% interval is only useful if it really holds 80% of outcomes. Split conformal calibrates
 * the interval width once, on past errors, and is exact only while the future looks like the past.
 * A business whose sales become twice as volatile (a lost anchor customer, a new season, a shock)
 * breaks that: the old width now covers far less than 80%. Adaptive conformal watches its own misses
 * and nudges the working miss level after every outcome:
 *
 *   alpha_{t+1} = alpha_t + gamma * (alpha - err_t),   err_t = 1 if y_t fell outside, else 0.
 *
 * A miss lowers alpha_t (wider intervals), a hit raises it slightly (narrower). Whatever the data do,
 * the long-run miss rate is pinned near alpha: |missRate - alpha| <= (max(alpha_1, 1 - alpha_1) + gamma)
 * / (gamma * T), with no distributional assumptions at all.
 */
import { nthSmallest } from './stats.js';

/** Nonconformity scores, e.g. |y - forecast|. Interval at threshold q is [forecast - q, forecast + q]. */
export interface ScoreInput {
  scores: number[];
}

/**
 * A sequence of base intervals and outcomes (e.g. quantile-forecast bands). The score is
 * max(lo - y, y - hi) (conformalized quantile regression), and the adjusted interval at threshold q
 * is [lo - q, hi + q]; a negative q narrows an interval that was too wide.
 */
export interface IntervalInput {
  lo: number[];
  hi: number[];
  y: number[];
}

/** Options for {@link adaptiveConformal}. */
export interface AdaptiveOptions {
  /** Points used only as history before the first scored step. Default 20. */
  warmup?: number;
  /** Use only the most recent `window` scores for the quantile (default: all past scores). */
  window?: number;
}

/** Result of running adaptive conformal over a sequence. */
export interface AdaptiveResult {
  /** alpha_t used at each scored step (index 0 = first step after warm-up). */
  alphas: number[];
  /** Threshold q_t used at each scored step (may be +Infinity when alpha_t <= 0). */
  thresholds: number[];
  /** 1 when the outcome fell outside the interval at that step. */
  errs: number[];
  /** Realised long-run miss rate over the scored steps. */
  missRate: number;
  /** 1 - missRate. */
  coverage: number;
  /** alpha to use for the next, not yet observed, step. */
  nextAlpha: number;
  /** Threshold for the next step: quantile of the score history at level 1 - nextAlpha. */
  nextThreshold: number;
  /** Interval around a point forecast at the next step's threshold. */
  band: (center: number) => [number, number];
  /** Widen (or narrow) a base interval at the next step's threshold. */
  widen: (lo: number, hi: number) => [number, number];
}

/** Conformal score for a base interval: how far y fell outside it (negative when inside). */
export function intervalScore(lo: number, hi: number, y: number): number {
  return Math.max(lo - y, y - hi);
}

/**
 * The conformal quantile of a score history at miss level a: the ceil((n + 1)(1 - a))-th smallest
 * score. The (n + 1) is the finite-sample correction that makes coverage exact for exchangeable data.
 * Returns +Infinity when a <= 0 or the history is too short to reach that rank (cover everything),
 * and -Infinity when a >= 1 (cover nothing).
 */
export function conformalQuantile(history: ArrayLike<number>, a: number): number {
  const n = history.length;
  if (a >= 1) return -Infinity;
  if (a <= 0 || n === 0) return Infinity;
  const rank = Math.ceil((n + 1) * (1 - a));
  if (rank > n) return Infinity;
  return nthSmallest(Float64Array.from(history), Math.max(0, rank - 1));
}

function toScores(input: ScoreInput | IntervalInput): number[] {
  if ('scores' in input) return input.scores;
  return input.y.map((y, i) => intervalScore(input.lo[i]!, input.hi[i]!, y));
}

/**
 * Run adaptive conformal inference online over a sequence of scores (or intervals and outcomes).
 * At each step the threshold is the conformal quantile of past scores at level 1 - alpha_t; the
 * outcome is then checked and alpha_t updated. `alpha` is the target miss rate (0.2 for an 80%
 * interval); `gamma` is the step size (larger reacts faster but wobbles more; 0.005–0.05 is typical).
 */
export function adaptiveConformal(input: ScoreInput | IntervalInput, alpha: number, gamma = 0.01, o: AdaptiveOptions = {}): AdaptiveResult {
  const scores = toScores(input);
  const warmup = Math.max(1, Math.min(o.warmup ?? 20, scores.length));
  const hist = (t: number) => (o.window ? scores.slice(Math.max(0, t - o.window), t) : scores.slice(0, t));
  const alphas: number[] = [], thresholds: number[] = [], errs: number[] = [];
  let a = alpha;
  for (let t = warmup; t < scores.length; t++) {
    const q = conformalQuantile(hist(t), a);
    const err = scores[t]! > q ? 1 : 0;
    alphas.push(a); thresholds.push(q); errs.push(err);
    a = a + gamma * (alpha - err);
  }
  const missRate = errs.length ? errs.reduce((s, e) => s + e, 0) / errs.length : 0;
  const nextThreshold = conformalQuantile(hist(scores.length), a);
  return {
    alphas, thresholds, errs, missRate, coverage: 1 - missRate, nextAlpha: a, nextThreshold,
    band: (c) => [c - nextThreshold, c + nextThreshold],
    widen: (lo, hi) => [lo - nextThreshold, hi + nextThreshold],
  };
}

/** Result of plain split conformal. */
export interface SplitResult {
  /** The fixed threshold calibrated once. */
  threshold: number;
  /** Coverage over the test scores (NaN when none are given). */
  coverage: number;
  /** errs[i] = 1 when test score i exceeded the threshold. */
  errs: number[];
  band: (center: number) => [number, number];
  widen: (lo: number, hi: number) => [number, number];
}

/**
 * Plain split conformal, the non-adaptive baseline: calibrate one threshold on `calibration` scores at
 * miss level alpha and apply it unchanged to `test` scores. Exact when the future is exchangeable
 * with the calibration data, and blind to any change after calibration.
 */
export function splitConformal(calibration: number[], alpha: number, test: number[] = []): SplitResult {
  const q = conformalQuantile(calibration, alpha);
  const errs = test.map((s) => (s > q ? 1 : 0));
  return {
    threshold: q,
    coverage: errs.length ? 1 - errs.reduce((s: number, e) => s + e, 0) / errs.length : NaN,
    errs,
    band: (c) => [c - q, c + q],
    widen: (lo, hi) => [lo - q, hi + q],
  };
}
