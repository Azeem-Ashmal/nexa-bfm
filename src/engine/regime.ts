/**
 * Markov regime switching (Hamilton 1989) for a business's sales growth.
 *
 * Why: a single average growth rate hides the thing a lender most wants to know, namely whether the
 * business has quietly moved from "steady" into "declining". Week-to-week sales are noisy, so one bad
 * week means little; a run of weeks that look like they came from a lower-mean, wider distribution
 * means a lot. A two-state hidden Markov model separates the two: each week the business is in an
 * unseen state (steady or declining), each state has its own mean growth and its own volatility, and
 * the states persist with probabilities we estimate from the data. From that we get, in plain terms:
 * "how likely is it the business is in decline right now", "how long do its declines usually last",
 * and "what does the next quarter look like if it is".
 *
 * Fitting is EM (Baum–Welch) built on the Hamilton filter (forward pass) and the Kim smoother
 * (backward pass), with several restarts. A one-state model is always fitted too, and if BIC prefers
 * it we say so instead of inventing a second regime out of noise.
 */
import { Rng } from './rng.js';
import { mean, std, quantile } from './stats.js';

/** Options for {@link fitRegimes}. */
export interface RegimeOptions {
  /** Number of hidden states: 2 (steady, declining) or 3 (recovering, normal, declining). Default 2. */
  states?: 2 | 3;
  /** Maximum EM iterations per restart. Default 300. */
  iters?: number;
  /** Seed for the random restarts, so a fit can be re-run exactly. Default 1. */
  seed?: number;
  /** Number of EM starts (the first is the quantile split, the rest random). Default 6. */
  restarts?: number;
  /** Minimum number of observed points. Default 20. */
  minPoints?: number;
  /**
   * Pseudo-count added to every transition cell in the M-step (a light Dirichlet prior). Without it a
   * business that entered decline 10 weeks ago and has not left would get p(stay in decline) = 1 and an
   * infinite expected spell. Default 0.5.
   */
  transitionPrior?: number;
  /**
   * How to decide between one state and the switching model. 'bic' (default) is the strict choice and
   * rarely invents a regime from pure noise, but with ~2 years of weekly data it can miss a decline that
   * is only a few weeks old. 'hq' (Hannan–Quinn, penalty 2 ln ln n per parameter) is quicker to accept a
   * genuine recent decline at a small cost in false regimes.
   */
  criterion?: 'bic' | 'hq';
}

/** The one-state (no switching) benchmark model. */
export interface OneStateModel {
  mean: number;
  sd: number;
  loglik: number;
  bic: number;
}

/** A fitted Gaussian hidden Markov model of growth rates. States are ordered by mean, highest first. */
export interface RegimeFit {
  /** Number of states in the switching model (2 or 3). */
  states: number;
  /** Human labels, index-aligned with the states. */
  labels: string[];
  /** Index of the declining state (always the last, lowest-mean state). */
  declining: number;
  /** True when BIC prefers a single state: the series shows no convincing second regime. */
  oneState: boolean;
  /** The one-state benchmark. */
  oneStateModel: OneStateModel;
  /** Mean growth per step in each state. */
  means: number[];
  /** Standard deviation of growth per step in each state. */
  sds: number[];
  /** transition[i][j] = P(state j next step | state i now). */
  transition: number[][];
  /** Long-run share of time in each state. */
  stationary: number[];
  /** Estimated distribution of the first state. */
  initial: number[];
  /** Log-likelihood of the switching model. */
  loglik: number;
  /** BIC of the switching model (lower is better). */
  bic: number;
  /** Hannan–Quinn criterion of the switching model and of the one-state model (lower is better). */
  hq: { switching: number; oneState: number };
  /** Which criterion decided `oneState`. */
  criterion: 'bic' | 'hq';
  /**
   * How clearly the declining state's mean sits below the top state's: the gap divided by its standard
   * error (using each state's expected number of weeks). Below 2 the "declining" state differs mainly in
   * volatility, which fat-tailed but steady sales can produce on their own.
   */
  meanGapT: number;
  /** Number of free parameters in the switching model. */
  params: number;
  /** filtered[t][k] = P(state_t = k | y_1..y_t): what we could have known at the time (Hamilton filter). */
  filtered: number[][];
  /** smoothed[t][k] = P(state_t = k | all data): the best hindsight view (Kim smoother). */
  smoothed: number[][];
  /** Expected length of a spell in each state, in steps: 1 / (1 - p_ii). */
  expectedDuration: number[];
  /** Number of observed (finite) points used. */
  n: number;
  /** EM iterations used by the winning restart. */
  iterations: number;
}

interface Params {
  means: number[];
  sds: number[];
  P: number[][];
  init: number[];
}

interface PassResult {
  loglik: number;
  filtered: number[][];
  predicted: number[][];
  smoothed: number[][];
}

const LOG_SQRT_2PI = 0.5 * Math.log(2 * Math.PI);

function logNormal(y: number, m: number, s: number): number {
  const z = (y - m) / s;
  return -0.5 * z * z - Math.log(s) - LOG_SQRT_2PI;
}

/**
 * Hamilton filter forward, Kim smoother backward. Missing (non-finite) points contribute no
 * evidence: the state distribution just rolls forward through the transition matrix.
 */
function filterSmooth(y: number[], p: Params): PassResult {
  const K = p.means.length, T = y.length;
  const filtered: number[][] = new Array(T);
  const predicted: number[][] = new Array(T);
  let loglik = 0;
  let pred = p.init.slice();
  const logf = new Array<number>(K);
  for (let t = 0; t < T; t++) {
    predicted[t] = pred;
    const yt = y[t]!;
    const f = new Array<number>(K);
    if (Number.isFinite(yt)) {
      // Work in logs and subtract the max so an outlier week cannot underflow every state to zero.
      let mx = -Infinity;
      for (let k = 0; k < K; k++) { logf[k] = logNormal(yt, p.means[k]!, p.sds[k]!); if (logf[k]! > mx) mx = logf[k]!; }
      let c = 0;
      for (let k = 0; k < K; k++) { f[k] = pred[k]! * Math.exp(logf[k]! - mx); c += f[k]!; }
      if (c <= 0 || !Number.isFinite(c)) { for (let k = 0; k < K; k++) f[k] = 1 / K; c = 1e-300; }
      for (let k = 0; k < K; k++) f[k] = f[k]! / c;
      loglik += Math.log(c) + mx;
    } else {
      for (let k = 0; k < K; k++) f[k] = pred[k]!;
    }
    filtered[t] = f;
    const next = new Array<number>(K).fill(0);
    for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) next[j] = next[j]! + f[i]! * p.P[i]![j]!;
    pred = next;
  }
  // Kim (1994) smoother: xi_{t|T} = xi_{t|t} * P (xi_{t+1|T} / xi_{t+1|t}).
  const smoothed: number[][] = new Array(T);
  smoothed[T - 1] = filtered[T - 1]!.slice();
  for (let t = T - 2; t >= 0; t--) {
    const s = new Array<number>(K);
    let tot = 0;
    for (let i = 0; i < K; i++) {
      let acc = 0;
      for (let j = 0; j < K; j++) {
        const pr = predicted[t + 1]![j]!;
        if (pr > 0) acc += p.P[i]![j]! * smoothed[t + 1]![j]! / pr;
      }
      s[i] = filtered[t]![i]! * acc;
      tot += s[i]!;
    }
    for (let i = 0; i < K; i++) s[i] = tot > 0 ? s[i]! / tot : 1 / K;
    smoothed[t] = s;
  }
  return { loglik, filtered, predicted, smoothed };
}

/** One EM run from a starting point. */
function emRun(y: number[], start: Params, iters: number, sdFloor: number, prior: number): { p: Params; pass: PassResult; iterations: number } {
  const K = start.means.length, T = y.length;
  let p = start;
  let pass = filterSmooth(y, p);
  let it = 0;
  for (; it < iters; it++) {
    const { filtered, predicted, smoothed } = pass;
    // Expected transition counts from the smoother's pairwise probabilities.
    const counts = Array.from({ length: K }, () => new Array<number>(K).fill(prior));
    for (let t = 0; t < T - 1; t++) {
      for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
        const pr = predicted[t + 1]![j]!;
        if (pr > 0) counts[i]![j] = counts[i]![j]! + filtered[t]![i]! * p.P[i]![j]! * smoothed[t + 1]![j]! / pr;
      }
    }
    const P = counts.map((row) => { const s = row.reduce((a, b) => a + b, 0); return row.map((c) => c / s); });
    const means = new Array<number>(K), sds = new Array<number>(K);
    for (let k = 0; k < K; k++) {
      let w = 0, wy = 0;
      for (let t = 0; t < T; t++) if (Number.isFinite(y[t]!)) { w += smoothed[t]![k]!; wy += smoothed[t]![k]! * y[t]!; }
      const m = w > 1e-12 ? wy / w : p.means[k]!;
      let v = 0;
      for (let t = 0; t < T; t++) if (Number.isFinite(y[t]!)) v += smoothed[t]![k]! * (y[t]! - m) ** 2;
      means[k] = m;
      // A floor on volatility stops a state collapsing onto a single point (infinite likelihood).
      sds[k] = Math.max(sdFloor, w > 1e-12 ? Math.sqrt(v / w) : p.sds[k]!);
    }
    const init = smoothed[0]!.map((x) => (x + 1e-3) / (1 + K * 1e-3));
    p = { means, sds, P, init };
    const prevLL = pass.loglik;
    pass = filterSmooth(y, p);
    if (Math.abs(pass.loglik - prevLL) < 1e-8 * (1 + Math.abs(prevLL))) { it++; break; }
  }
  return { p, pass, iterations: it };
}

function matPow(P: number[][], v: number[]): number[] {
  const K = v.length, out = new Array<number>(K).fill(0);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) out[j] = out[j]! + v[i]! * P[i]![j]!;
  return out;
}

function stationaryOf(P: number[][]): number[] {
  const K = P.length;
  let v = new Array<number>(K).fill(1 / K);
  for (let it = 0; it < 10000; it++) {
    const n = matPow(P, v);
    let d = 0;
    for (let k = 0; k < K; k++) d += Math.abs(n[k]! - v[k]!);
    v = n;
    if (d < 1e-13) break;
  }
  return v;
}

/**
 * Fit a Markov-switching model (Gaussian hidden Markov model with state-dependent mean and variance)
 * to a series of growth rates, e.g. weekly log changes in money in. Non-finite points are treated as
 * missing weeks. Returns null when there are fewer than ~20 observed points or no variation at all:
 * there is nothing to learn regimes from.
 *
 * States are ordered by mean, highest first, so the declining state is always the last.
 */
export function fitRegimes(y: number[], o: RegimeOptions = {}): RegimeFit | null {
  const K = o.states ?? 2;
  const iters = o.iters ?? 300;
  const restarts = Math.max(1, o.restarts ?? 6);
  const prior = o.transitionPrior ?? 0.5;
  const obs = y.filter((v) => Number.isFinite(v));
  const n = obs.length;
  if (n < (o.minPoints ?? 20)) return null;
  const sdAll = std(obs);
  if (!(sdAll > 1e-12)) return null;
  const sdFloor = 0.05 * sdAll;
  const rng = new Rng(o.seed ?? 1);

  // Start 1: split the sorted values into K equal-count buckets, which puts the lowest-growth weeks
  // in the declining state; the others are random perturbations so EM is not trapped by one start.
  const starts: Params[] = [];
  {
    const means: number[] = [], sds: number[] = [];
    for (let k = 0; k < K; k++) {
      const lo = quantile(obs, 1 - (k + 1) / K), hi = quantile(obs, 1 - k / K);
      const bucket = obs.filter((v) => v >= lo && v <= hi);
      means.push(bucket.length ? mean(bucket) : mean(obs));
      sds.push(Math.max(sdFloor, bucket.length > 1 ? std(bucket) : sdAll));
    }
    starts.push({ means, sds, P: diagP(K, 0.9), init: new Array<number>(K).fill(1 / K) });
  }
  for (let r = 1; r < restarts; r++) {
    const means = Array.from({ length: K }, () => obs[rng.int(n)]!).sort((a, b) => b - a);
    const sds = Array.from({ length: K }, () => sdAll * (0.4 + 0.8 * rng.next()));
    starts.push({ means, sds, P: diagP(K, 0.75 + 0.23 * rng.next()), init: new Array<number>(K).fill(1 / K) });
  }

  let best: { p: Params; pass: PassResult; iterations: number } | null = null;
  for (const s of starts) {
    const r = emRun(y, s, iters, sdFloor, prior);
    if (Number.isFinite(r.pass.loglik) && (!best || r.pass.loglik > best.pass.loglik)) best = r;
  }
  if (!best) return null;

  // Order states by mean, highest first.
  const order = best.p.means.map((m, k) => [m, k] as const).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
  const perm = (v: number[]) => order.map((k) => v[k]!);
  const means = perm(best.p.means), sds = perm(best.p.sds), initial = perm(best.p.init);
  const transition = order.map((i) => order.map((j) => best!.p.P[i]![j]!));
  const filtered = best.pass.filtered.map(perm), smoothed = best.pass.smoothed.map(perm);

  const params = K + K + K * (K - 1) + (K - 1);
  const bic = -2 * best.pass.loglik + params * Math.log(n);
  const m1 = mean(obs);
  const s1 = Math.sqrt(obs.reduce((a, v) => a + (v - m1) ** 2, 0) / n); // MLE sd
  const ll1 = obs.reduce((a, v) => a + logNormal(v, m1, s1), 0);
  const oneStateModel: OneStateModel = { mean: m1, sd: s1, loglik: ll1, bic: -2 * ll1 + 2 * Math.log(n) };
  const hqPen = 2 * Math.log(Math.log(n));
  const hq = { switching: -2 * best.pass.loglik + params * hqPen, oneState: -2 * ll1 + 2 * hqPen };
  const criterion = o.criterion ?? 'bic';
  // Expected weeks spent in each state, to put a standard error on the gap between state means.
  const occ = new Array<number>(K).fill(0);
  for (let t = 0; t < y.length; t++) if (Number.isFinite(y[t]!)) for (let k = 0; k < K; k++) occ[k] = occ[k]! + smoothed[t]![k]!;
  const d = K - 1;
  const se = Math.sqrt(sds[0]! ** 2 / Math.max(1, occ[0]!) + sds[d]! ** 2 / Math.max(1, occ[d]!));
  const meanGapT = (means[0]! - means[d]!) / se;

  return {
    states: K,
    labels: K === 2 ? ['steady', 'declining'] : ['recovering', 'normal', 'declining'],
    declining: d,
    oneState: criterion === 'bic' ? oneStateModel.bic <= bic : hq.oneState <= hq.switching,
    oneStateModel,
    means, sds, transition,
    stationary: stationaryOf(transition),
    initial,
    loglik: best.pass.loglik,
    bic, hq, criterion, meanGapT, params,
    filtered, smoothed,
    expectedDuration: transition.map((row, i) => 1 / Math.max(1e-12, 1 - row[i]!)),
    n,
    iterations: best.iterations,
  };
}

function diagP(K: number, d: number): number[][] {
  return Array.from({ length: K }, (_, i) => Array.from({ length: K }, (_, j) => (i === j ? d : (1 - d) / (K - 1))));
}

/** Where the business stands now, according to a regime fit. */
export interface RegimeNow {
  /**
   * P(declining state at the last point | data to date). Reported as 0 when the criterion found no
   * second regime, or when the low state's mean is not clearly below the top state's (meanGapT < 2), in
   * which case the low state is a volatility regime, not a decline (see pLowState).
   */
  pDeclining: number;
  /** P(lowest-mean state now) from the switching model, without the gating above. */
  pLowState: number;
  /** Full current state distribution (filtered at the last point). */
  stateProbs: number[];
  /** Label of the most likely current state ('volatile' when the low state is gated out, 'single' when one-state). */
  mostLikely: string;
  /** Expected total length of a decline spell, in steps: 1 / (1 - p_dd). */
  declineSpell: number;
  /** If in decline now, expected further steps before it ends: p_dd / (1 - p_dd) (spells are memoryless). */
  expectedStepsRemaining: number;
  /** forward[h-1] = state distribution h steps ahead (h = 1..k). */
  forward: number[][];
  /** Expected number of declining steps over the next k steps. */
  expectedDecliningSteps: number;
  /** Mean growth per step implied by the forward distribution, summed over the k steps (log scale). */
  expectedCumulativeGrowth: number;
  /** True when this reading comes from the one-state model (no convincing regime switch). */
  oneState: boolean;
}

/**
 * Read off the current regime: probability of being in decline now, how long a decline is expected to
 * last, and the state distribution for each of the next k steps (filtered now, rolled forward through
 * the transition matrix). When BIC preferred one state, the series shows no second regime, so the
 * declining probability is reported as 0 and the forward path is the single state's drift.
 */
export function regimeNow(fit: RegimeFit, k = 13): RegimeNow {
  if (fit.oneState) {
    const forward = Array.from({ length: k }, () => [1]);
    return {
      pDeclining: 0, pLowState: fit.filtered[fit.filtered.length - 1]![fit.declining]!, stateProbs: [1], mostLikely: 'single', declineSpell: 0, expectedStepsRemaining: 0,
      forward, expectedDecliningSteps: 0, expectedCumulativeGrowth: k * fit.oneStateModel.mean, oneState: true,
    };
  }
  const d = fit.declining;
  const now = fit.filtered[fit.filtered.length - 1]!.slice();
  const forward: number[][] = [];
  let v = now, expDecl = 0, cum = 0;
  for (let h = 0; h < k; h++) {
    v = matPow(fit.transition, v);
    forward.push(v);
    expDecl += v[d]!;
    for (let s = 0; s < v.length; s++) cum += v[s]! * fit.means[s]!;
  }
  const pdd = fit.transition[d]![d]!;
  let ml = 0;
  for (let s = 1; s < now.length; s++) if (now[s]! > now[ml]!) ml = s;
  return {
    pDeclining: fit.meanGapT >= 2 ? now[d]! : 0,
    pLowState: now[d]!,
    stateProbs: now,
    // A low state whose mean is not clearly lower is a volatile spell, not a decline: name it so.
    mostLikely: ml === d && fit.meanGapT < 2 ? 'volatile' : fit.labels[ml]!,
    declineSpell: fit.expectedDuration[d]!,
    expectedStepsRemaining: pdd / Math.max(1e-12, 1 - pdd),
    forward,
    expectedDecliningSteps: expDecl,
    expectedCumulativeGrowth: cum,
    oneState: false,
  };
}

/**
 * Simulate one future path of states and growth rates for Monte Carlo use. `startProbs` is the
 * distribution of the state at the last observed point (default: the filtered distribution now);
 * the path covers the next `steps` steps. When the fit is one-state, growth is drawn from the single
 * Normal and every state is 0.
 */
export function simulateRegimePath(fit: RegimeFit, rng: Rng, steps: number, startProbs?: number[]): { states: number[]; growth: number[] } {
  const states: number[] = [], growth: number[] = [];
  if (fit.oneState) {
    for (let h = 0; h < steps; h++) { states.push(0); growth.push(fit.oneStateModel.mean + fit.oneStateModel.sd * rng.normal()); }
    return { states, growth };
  }
  const p0 = startProbs ?? fit.filtered[fit.filtered.length - 1]!;
  let s = draw(p0, rng);
  for (let h = 0; h < steps; h++) {
    s = draw(fit.transition[s]!, rng);
    states.push(s);
    growth.push(fit.means[s]! + fit.sds[s]! * rng.normal());
  }
  return { states, growth };
}

function draw(p: number[], rng: Rng): number {
  const u = rng.next();
  let c = 0;
  for (let k = 0; k < p.length; k++) { c += p[k]!; if (u < c) return k; }
  return p.length - 1;
}
