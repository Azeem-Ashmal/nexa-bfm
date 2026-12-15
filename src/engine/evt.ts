/**
 * Extreme value theory for one-off business payments ("lumps": an equipment repair, a big stock buy).
 *
 * Why this exists: the engine models a lump's size as lognormal, fitted to the handful of lumps a business
 * has shown. A lognormal's tail thins out quickly, so when the true sizes are heavy-tailed (Pareto-like,
 * which bills often are) it understates how big the rare bill can get, and the 1-in-10 or 1-in-20 year
 * bill is exactly what breaks a small business's cash. Extreme value theory says the part of almost any
 * distribution above a high enough threshold looks like a generalised Pareto distribution (GPD,
 * Pickands–Balkema–de Haan), so we fit that to the excesses and read the far tail from it instead of
 * from a shape chosen for the middle of the data.
 *
 * A single business rarely has enough lumps for a stable tail shape, so `pooledPot` fits one shape across
 * the businesses of an industry after putting them on a common scale: the "industry-level" tail.
 *
 * GPD for an excess y >= 0 over the threshold, shape xi, scale sigma:
 *   P(Y > y) = (1 + xi * y / sigma)^(-1/xi)     (xi = 0: exp(-y / sigma))
 * xi > 0 is a heavy (Pareto) tail with tail index 1/xi; xi = 0 exponential; xi < 0 a capped tail.
 */
import { mean, normCdf, normInv, std } from './stats.js';
import type { Rng } from './rng.js';

/** Below this |xi| we use the exponential limit so formulas stay accurate instead of dividing by ~0. */
const XI_EPS = 1e-9;
/** Shape limits: below -0.5 the usual likelihood theory breaks down; at 1 and above the mean is infinite. */
export const XI_MIN = -0.5;
export const XI_MAX = 0.999;
/** Fewer excesses than this and a two-parameter tail fit is noise, so we decline to fit. */
export const MIN_EXCESSES = 10;

/** A generalised Pareto fit to excesses over a threshold. */
export interface GpdFit {
  /** Shape. Positive = heavy (Pareto-like) tail. */
  xi: number;
  /** Scale, in the units of the excesses. */
  sigma: number;
  /** Number of excesses fitted. */
  n: number;
  /** Log-likelihood at the fit. */
  loglik: number;
  /** Standard errors and covariance of (xi, sigma), or null when they cannot be had (shape at its limit). */
  se: { xi: number; sigma: number; cov: number } | null;
  /** Where the standard errors came from: the observed information (curvature of this sample's likelihood),
   *  the textbook expected information as a fallback, or none. */
  seMethod: 'observed' | 'expected' | 'none';
  /** The probability-weighted-moment estimate the fit started from (Hosking & Wallis 1987). */
  start: { xi: number; sigma: number };
  /** True when the best shape sat on a limit of [XI_MIN, XI_MAX]: treat the shape as "at least/at most". */
  atBound: boolean;
}

/** Log of the GPD density summed over the excesses; -Infinity outside the support. */
export function gpdLogLik(xi: number, sigma: number, ys: ArrayLike<number>): number {
  if (!(sigma > 0)) return -Infinity;
  const n = ys.length;
  let s = -n * Math.log(sigma);
  if (Math.abs(xi) < XI_EPS) {
    for (let i = 0; i < n; i++) s -= ys[i]! / sigma;
    return s;
  }
  const c = 1 + 1 / xi;
  for (let i = 0; i < n; i++) {
    const t = 1 + (xi * ys[i]!) / sigma;
    if (t <= 0) return -Infinity;
    s -= c * Math.log(t);
  }
  return s;
}

/** P(Y > y) for a GPD excess. */
export function gpdSurvival(y: number, xi: number, sigma: number): number {
  if (y <= 0) return 1;
  if (Math.abs(xi) < XI_EPS) return Math.exp(-y / sigma);
  const t = 1 + (xi * y) / sigma;
  return t <= 0 ? 0 : t ** (-1 / xi);
}

/** The excess y with P(Y > y) = q, for q in (0, 1]. */
export function gpdQuantileExcess(q: number, xi: number, sigma: number): number {
  if (q >= 1) return 0;
  if (q <= 0) return xi >= 0 ? Infinity : -sigma / xi;
  return sigma * powm1Over(1 / q, xi);
}

/** (z^xi - 1) / xi, with its limit log z at xi = 0. */
function powm1Over(z: number, xi: number): number {
  return Math.abs(xi) < XI_EPS ? Math.log(z) : (z ** xi - 1) / xi;
}

/** One GPD draw by inverting the distribution function. Use for simulating lump sizes above a threshold. */
export function sampleGpd(rng: Rng, xi: number, sigma: number): number {
  const u = 1 - rng.next(); // in (0, 1], so the log and power never see zero
  return gpdQuantileExcess(u, xi, sigma);
}

/** Probability-weighted moments (Hosking & Wallis 1987): quick, never fails, a good start for the likelihood. */
function pwmStart(sorted: Float64Array): { xi: number; sigma: number } {
  const n = sorted.length;
  let a0 = 0, a1 = 0;
  for (let i = 0; i < n; i++) {
    a0 += sorted[i]!;
    a1 += (1 - (i + 1 - 0.35) / n) * sorted[i]!;
  }
  a0 /= n;
  a1 /= n;
  const d = a0 - 2 * a1;
  if (!(d > 0)) return { xi: XI_MAX, sigma: a0 };
  const xi = Math.min(XI_MAX, Math.max(XI_MIN, 2 - a0 / d));
  return { xi, sigma: Math.max(1e-12, (2 * a0 * a1) / d) };
}

/**
 * Fit a GPD to excesses (values already minus the threshold, all >= 0). Returns null with fewer than 10.
 *
 * Method: Grimshaw's reparametrisation. With theta = xi / sigma, the best xi for a given theta has a closed
 * form, xi = mean(log(1 + theta * y)), so the two-parameter likelihood collapses to a one-dimensional curve
 * in theta. That curve is searched on a grid (it can have more than one bump, so a single local climb is not
 * trusted) and the best point polished by golden-section search. xi rises steadily along the curve, which
 * lets us keep the search to shapes inside [-0.5, 0.999] exactly. The PWM estimate is kept as a fallback
 * and as a reference. Standard errors come from the observed information, else the expected information.
 */
export function fitGpd(excesses: number[]): GpdFit | null {
  const ys = Float64Array.from(excesses.filter((y) => Number.isFinite(y) && y >= 0)).sort();
  const n = ys.length;
  if (n < MIN_EXCESSES) return null;
  const ymax = ys[n - 1]!;
  const start = pwmStart(ys);
  if (!(ymax > 0)) return null;

  // Search coordinate g: theta * ymax = e^g - 1, which covers (-1, inf) and stays well spread near theta = 0.
  const point = (g: number) => {
    const s = Math.expm1(g);
    if (Math.abs(s) < 1e-8) {
      const sigma = mean(ys);
      return { xi: 0, sigma, ll: gpdLogLik(0, sigma, ys) };
    }
    const theta = s / ymax;
    let S = 0;
    for (let i = 0; i < n; i++) S += Math.log1p(theta * ys[i]!);
    const xi = S / n;
    const sigma = xi / theta;
    return { xi, sigma, ll: -n * Math.log(sigma) - S - n };
  };

  // xi rises with g, so bisection finds the g range that keeps xi inside its limits.
  const G = 16;
  const findG = (target: number) => {
    let lo = -G, hi = G;
    if (point(lo).xi >= target) return lo;
    if (point(hi).xi <= target) return hi;
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2;
      if (point(mid).xi < target) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const gLo = findG(XI_MIN), gHi = findG(XI_MAX);

  const STEPS = 80;
  let bestI = 0, bestLl = -Infinity;
  const grid: number[] = [];
  for (let i = 0; i <= STEPS; i++) {
    const g = gLo + ((gHi - gLo) * i) / STEPS;
    grid.push(g);
    const ll = point(g).ll;
    if (ll > bestLl) { bestLl = ll; bestI = i; }
  }
  // Golden-section polish between the grid neighbours of the best point.
  let a = grid[Math.max(0, bestI - 1)]!, b = grid[Math.min(STEPS, bestI + 1)]!;
  const r = (Math.sqrt(5) - 1) / 2;
  let c = b - r * (b - a), d = a + r * (b - a);
  let fc = point(c).ll, fd = point(d).ll;
  for (let k = 0; k < 60 && b - a > 1e-10; k++) {
    if (fc > fd) { b = d; d = c; fd = fc; c = b - r * (b - a); fc = point(c).ll; }
    else { a = c; c = d; fc = fd; d = a + r * (b - a); fd = point(d).ll; }
  }
  let best = point((a + b) / 2);
  if (!(best.ll >= bestLl - 1e-9)) best = point(grid[bestI]!);
  // Never return something worse than the moment estimate (guards odd samples).
  const llStart = gpdLogLik(start.xi, start.sigma, ys);
  if (!Number.isFinite(best.ll) || llStart > best.ll) best = { xi: start.xi, sigma: start.sigma, ll: llStart };

  const xi = Math.min(XI_MAX, Math.max(XI_MIN, best.xi));
  const atBound = xi <= XI_MIN + 1e-3 || xi >= XI_MAX - 1e-3;
  const { se, seMethod } = standardErrors(xi, best.sigma, ys, atBound);
  return { xi, sigma: best.sigma, n, loglik: best.ll, se, seMethod, start, atBound };
}

/**
 * Standard errors from the observed information (minus the inverse Hessian of the log-likelihood, by central
 * differences). If that curvature is not a proper maximum (can happen in small samples), fall back to the
 * expected information: Var(xi) = (1+xi)^2/n, Var(sigma) = 2 sigma^2 (1+xi)/n, Cov = sigma (1+xi)/n
 * (valid for xi > -0.5). At a shape limit the usual theory does not hold, so we give none.
 */
function standardErrors(xi: number, sigma: number, ys: Float64Array, atBound: boolean): Pick<GpdFit, 'se' | 'seMethod'> {
  if (atBound) return { se: null, seMethod: 'none' };
  const hx = 1e-4, hs = 1e-4 * sigma;
  const f = (x: number, s: number) => gpdLogLik(x, s, ys);
  const f0 = f(xi, sigma);
  const fxx = (f(xi + hx, sigma) - 2 * f0 + f(xi - hx, sigma)) / (hx * hx);
  const fss = (f(xi, sigma + hs) - 2 * f0 + f(xi, sigma - hs)) / (hs * hs);
  const fxs = (f(xi + hx, sigma + hs) - f(xi + hx, sigma - hs) - f(xi - hx, sigma + hs) + f(xi - hx, sigma - hs)) / (4 * hx * hs);
  // Information matrix I = -Hessian; covariance = I^-1.
  const a = -fxx, b = -fxs, d = -fss;
  const det = a * d - b * b;
  if (Number.isFinite(det) && det > 0 && a > 0 && d > 0) {
    return { se: { xi: Math.sqrt(d / det), sigma: Math.sqrt(a / det), cov: -b / det }, seMethod: 'observed' };
  }
  const n = ys.length;
  return {
    se: { xi: (1 + xi) / Math.sqrt(n), sigma: sigma * Math.sqrt((2 * (1 + xi)) / n), cov: (sigma * (1 + xi)) / n },
    seMethod: 'expected',
  };
}

/** A whole-distribution tail: the data below the threshold as seen, a GPD above it. */
export interface PotTail {
  /** The threshold u, in the values' units. */
  threshold: number;
  /** Share of all values above the threshold (the tail's weight). */
  zeta: number;
  /** Count of values above the threshold. */
  nAbove: number;
  /** Count of all values. */
  n: number;
  /** The GPD fitted to the excesses (sigma in the values' units). */
  fit: GpdFit;
  /** P(X > x) for one value (one lump). */
  exceedProb(x: number): number;
  /** The value x with P(X <= x) = p: empirical below the threshold, GPD beyond it. */
  quantile(p: number): number;
}

function buildTail(sorted: Float64Array, threshold: number, zeta: number, nAbove: number, fit: GpdFit): PotTail {
  const n = sorted.length;
  return {
    threshold, zeta, nAbove, n, fit,
    exceedProb(x: number): number {
      if (x >= threshold) return zeta * gpdSurvival(x - threshold, fit.xi, fit.sigma);
      let k = 0; // empirical share above x
      for (let i = n - 1; i >= 0 && sorted[i]! > x; i--) k++;
      return k / n;
    },
    quantile(p: number): number {
      const q = 1 - p;
      if (q < zeta) return threshold + gpdQuantileExcess(q / zeta, fit.xi, fit.sigma);
      const pos = (n - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos);
      return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
    },
  };
}

/** Threshold from options: an explicit one, else the given quantile (default 0.9), lowered if needed so at
 *  least MIN_EXCESSES values sit above it. Returns null when there are too few values. */
function chooseThreshold(sorted: Float64Array, opts: { threshold?: number; quantile?: number }): number | null {
  const n = sorted.length;
  if (opts.threshold !== undefined) return opts.threshold;
  if (n < MIN_EXCESSES + 1) return null;
  const q = opts.quantile ?? 0.9;
  const pos = (n - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  let u = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  // The (MIN_EXCESSES + 1)-th largest value leaves exactly MIN_EXCESSES strictly above it (ties aside).
  u = Math.min(u, sorted[n - MIN_EXCESSES - 1]!);
  return u;
}

/**
 * Peaks over threshold: choose a threshold (default the 90th percentile, lowered so at least 10 values are
 * above it), fit a GPD to the excesses, and return a tail usable across the whole distribution.
 * Returns null when fewer than 10 values lie above the threshold.
 */
export function potTail(values: number[], opts: { threshold?: number; quantile?: number } = {}): PotTail | null {
  const sorted = Float64Array.from(values.filter(Number.isFinite)).sort();
  const u = chooseThreshold(sorted, opts);
  if (u === null) return null;
  const ex: number[] = [];
  for (const v of sorted) if (v > u) ex.push(v - u);
  const fit = fitGpd(ex);
  if (!fit) return null;
  return buildTail(sorted, u, ex.length / sorted.length, ex.length, fit);
}

/** A return level: the bill size reached about once in `years`, with a confidence interval when available. */
export interface ReturnLevel {
  /** The size of the 1-in-`years` bill. */
  level: number;
  years: number;
  /** Chance one event is at least this big: 1 / (eventsPerYear * years). */
  exceedProbPerEvent: number;
  /** Delta-method standard error, or null (no standard errors, or the level lies in the observed body). */
  se: number | null;
  /** Two-sided interval at `confidence`; the lower end is never below the threshold. Null as for se. */
  ci: { lower: number; upper: number; confidence: number } | null;
}

/**
 * The size of a one-off bill seen about once in `years` years, given how many such events happen a year.
 * Formula (Coles 2001, 4.3.3): x = u + sigma/xi * ((m * zeta)^xi - 1), with m = eventsPerYear * years.
 * The interval is the delta method over (zeta, xi, sigma), with zeta's binomial variance. It is symmetric,
 * so for heavy tails the upper end is if anything too low; read it as a guide to how sure we are.
 */
export function returnLevel(tail: PotTail, eventsPerYear: number, years: number, confidence = 0.9): ReturnLevel {
  const m = eventsPerYear * years;
  const pEvent = m > 0 ? 1 / m : 1;
  const { xi, sigma, se } = tail.fit;
  const zeta = tail.zeta, u = tail.threshold;
  const mz = m * zeta;
  if (!(mz > 1)) return { level: tail.quantile(1 - pEvent), years, exceedProbPerEvent: pEvent, se: null, ci: null };
  const level = u + sigma * powm1Over(mz, xi);
  if (!se) return { level, years, exceedProbPerEvent: pEvent, se: null, ci: null };
  // Gradient of the level in (zeta, xi, sigma).
  const pw = Math.abs(xi) < XI_EPS ? 1 : mz ** xi;
  const dZeta = sigma * m * (Math.abs(xi) < XI_EPS ? 1 / mz : mz ** (xi - 1));
  const dSigma = powm1Over(mz, xi);
  const dXi = Math.abs(xi) < XI_EPS
    ? (sigma * Math.log(mz) ** 2) / 2
    : (-sigma / (xi * xi)) * (pw - 1) + (sigma / xi) * pw * Math.log(mz);
  const varZeta = (zeta * (1 - zeta)) / tail.n;
  const variance = dZeta * dZeta * varZeta
    + dXi * dXi * se.xi * se.xi + dSigma * dSigma * se.sigma * se.sigma + 2 * dXi * dSigma * se.cov;
  const sd = Math.sqrt(Math.max(0, variance));
  const z = normInv(0.5 + confidence / 2);
  return { level, years, exceedProbPerEvent: pEvent, se: sd, ci: { lower: Math.max(u, level - z * sd), upper: level + z * sd, confidence } };
}

/** A lognormal fitted to the same values, for "lognormal says X, EVT says Y" comparisons. */
export interface LognormalTail {
  logMean: number;
  logSd: number;
  n: number;
  /** P(X > x). */
  exceedProb(x: number): number;
  /** The value with P(X <= x) = p. */
  quantile(p: number): number;
  /** The 1-in-`years` size and a delta-method interval on the log scale. */
  returnLevel(eventsPerYear: number, years: number, confidence?: number): ReturnLevel;
}

/** Fit a lognormal (mean and sd of the logs, as the engine's lump model does). Null with fewer than 2 positive values. */
export function lognormalTail(values: number[]): LognormalTail | null {
  const logs = values.filter((v) => v > 0 && Number.isFinite(v)).map(Math.log);
  const n = logs.length;
  if (n < 2) return null;
  const mu = mean(logs), s = Math.max(1e-12, std(logs));
  return {
    logMean: mu, logSd: s, n,
    exceedProb: (x) => (x <= 0 ? 1 : 1 - normCdf((Math.log(x) - mu) / s)),
    quantile: (p) => Math.exp(mu + s * normInv(p)),
    returnLevel(eventsPerYear, years, confidence = 0.9) {
      const m = eventsPerYear * years;
      const pEvent = m > 1 ? 1 / m : 1;
      const zq = pEvent < 1 ? normInv(1 - pEvent) : -Infinity;
      if (!Number.isFinite(zq)) return { level: 0, years, exceedProbPerEvent: pEvent, se: null, ci: null };
      const logLevel = mu + s * zq;
      // Var(mu-hat) = s^2/n, Var(s-hat) ~ s^2 / (2(n-1)), independent for a normal sample.
      const logSe = s * Math.sqrt(1 / n + (zq * zq) / (2 * (n - 1)));
      const z = normInv(0.5 + confidence / 2);
      const level = Math.exp(logLevel);
      return {
        level, years, exceedProbPerEvent: pEvent, se: level * logSe,
        ci: { lower: Math.exp(logLevel - z * logSe), upper: Math.exp(logLevel + z * logSe), confidence },
      };
    },
  };
}

/** The result of an industry-level (pooled) tail fit. */
export interface PooledPot {
  /** The shared GPD fit, on the median-scaled values (sigma in "multiples of a business's median"). */
  fit: GpdFit;
  /** The threshold on the scaled values. */
  scaledThreshold: number;
  /** Each group's median (its scale), or null for a group with no positive values. */
  scales: (number | null)[];
  /** Each group's tail in its own units (shared shape, scale and threshold times its median), or null. */
  tails: (PotTail | null)[];
  /** Total excesses pooled. */
  nExcesses: number;
}

/**
 * Industry-level peaks over threshold. Each business's values are divided by its own median so a big business
 * does not dominate, the scaled values are pooled, and one GPD is fitted to the pooled excesses. Each business
 * then gets the shared shape, with threshold and scale multiplied back by its median.
 *
 * A business's tail weight (its share of values above its threshold) is credibility-weighted toward the
 * pooled share, as actuaries do with thin experience: weight n / (n + credibility), default credibility 10
 * values, so a business with 5 lumps leans on the industry, one with 200 on itself.
 *
 * Options: `threshold` on the scaled values (0 means "these values are already excesses", e.g. lumps minus
 * the lump threshold), else `quantile` of the pooled scaled values (default 0.9, at least 10 excesses).
 */
export function pooledPot(groups: number[][], opts: { threshold?: number; quantile?: number; credibility?: number } = {}): PooledPot | null {
  const scales = groups.map((g) => {
    const pos = g.filter((v) => v > 0 && Number.isFinite(v)).sort((a, b) => a - b);
    if (!pos.length) return null;
    const mid = (pos.length - 1) / 2;
    return (pos[Math.floor(mid)]! + pos[Math.ceil(mid)]!) / 2;
  });
  const scaled: number[] = [];
  groups.forEach((g, i) => {
    const s = scales[i];
    if (s) for (const v of g) if (Number.isFinite(v)) scaled.push(v / s);
  });
  const sortedAll = Float64Array.from(scaled).sort();
  const u = chooseThreshold(sortedAll, opts);
  if (u === null) return null;
  const ex: number[] = [];
  for (const z of sortedAll) if (z > u) ex.push(z - u);
  const fit = fitGpd(ex);
  if (!fit) return null;
  const zetaPool = ex.length / sortedAll.length;
  const cred = opts.credibility ?? 10;
  const tails = groups.map((g, i) => {
    const s = scales[i];
    if (!s) return null;
    const sorted = Float64Array.from(g.filter(Number.isFinite)).sort();
    const ug = u * s;
    let above = 0;
    for (const v of sorted) if (v > ug) above++;
    const w = sorted.length / (sorted.length + cred);
    const zeta = w * (above / Math.max(1, sorted.length)) + (1 - w) * zetaPool;
    const se = fit.se ? { xi: fit.se.xi, sigma: fit.se.sigma * s, cov: fit.se.cov * s } : null;
    return buildTail(sorted, ug, zeta, above, { ...fit, sigma: fit.sigma * s, se, start: { xi: fit.start.xi, sigma: fit.start.sigma * s } });
  });
  return { fit, scaledThreshold: u, scales, tails, nExcesses: ex.length };
}
