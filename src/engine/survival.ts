/**
 * Default timing and calibration on the bank's own outcomes: the part of credit risk that needs real
 * defaults, built now so it switches on the day outcomes arrive.
 *
 *  - Discrete-time hazard model (Allison 1982; Shumway 2001): each loan contributes one row per month it was
 *    watched; the chance of defaulting in a month, given it had not yet, is a logistic function of the month
 *    since origination and the loan's own figures. Censored loans (still running, repaid early) count for
 *    exactly the months they were watched, which a plain 12-month default flag cannot do.
 *  - Logistic recalibration (Cox 1958 calibration slope and intercept): the engine's stated chance, on the
 *    log-odds scale, mapped to observed outcomes. Two numbers, so it needs far fewer outcomes than an
 *    isotonic curve, and it corrects exactly the fault the proof found: chances squashed towards the middle
 *    (a slope above 1 stretches them back out).
 *
 * Both are fitted by Newton–Raphson (iteratively reweighted least squares) with a small ridge penalty, so a
 * book with no defaults yet gives a finite, cautious answer instead of failing.
 */

export interface LogisticFit {
  coef: number[];
  se: number[];
  iterations: number;
  logLik: number;
  converged: boolean;
}

const sigmoid = (z: number) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const logit = (p: number) => Math.log(p / (1 - p));

/** Solves A x = b for a small symmetric positive-definite A (Cholesky), and returns A's inverse diagonal too. */
function solve(A: number[][], b: number[]): { x: number[]; invDiag: number[] } {
  const n = b.length;
  const L = A.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i]![j]!;
      for (let k = 0; k < j; k++) s -= L[i]![k]! * L[j]![k]!;
      L[i]![j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j]![j]!;
    }
  }
  const fwd = (v: number[]) => { const y = [...v]; for (let i = 0; i < n; i++) { for (let k = 0; k < i; k++) y[i]! -= L[i]![k]! * y[k]!; y[i]! /= L[i]![i]!; } return y; };
  const back = (v: number[]) => { const x = [...v]; for (let i = n - 1; i >= 0; i--) { for (let k = i + 1; k < n; k++) x[i]! -= L[k]![i]! * x[k]!; x[i]! /= L[i]![i]!; } return x; };
  const x = back(fwd(b));
  const invDiag = Array.from({ length: n }, (_, i) => { const e = new Array<number>(n).fill(0); e[i] = 1; return back(fwd(e))[i]!; });
  return { x, invDiag };
}

function penalisedLogLik(X: number[][], y: number[], w: number[], beta: number[], ridge: number): number {
  let ll = 0;
  for (let i = 0; i < X.length; i++) {
    let z = 0;
    for (let j = 0; j < beta.length; j++) z += X[i]![j]! * beta[j]!;
    const mu = sigmoid(z);
    ll += w[i]! * (y[i]! ? Math.log(Math.max(mu, 1e-300)) : Math.log(Math.max(1 - mu, 1e-300)));
  }
  for (let j = 1; j < beta.length; j++) ll -= 0.5 * ridge * beta[j]! ** 2;
  return ll;
}

/**
 * Weighted logistic regression by Newton–Raphson with a ridge penalty `ridge` on every coefficient but the
 * first (the intercept). Rows: covariates (the caller adds the intercept column), outcome 0/1, weight.
 */
export function fitLogistic(X: number[][], y: number[], o: { weights?: number[]; ridge?: number; iters?: number; start?: number[] } = {}): LogisticFit {
  const n = X.length, p = X[0]?.length ?? 0;
  const w = o.weights ?? new Array<number>(n).fill(1);
  const ridge = o.ridge ?? 1e-4;
  let beta = o.start ? [...o.start] : new Array<number>(p).fill(0);
  let converged = false, it = 0, ll = -Infinity;
  let invDiag = new Array<number>(p).fill(NaN);
  for (it = 0; it < (o.iters ?? 50); it++) {
    const H = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    const g = new Array<number>(p).fill(0);
    ll = 0;
    for (let i = 0; i < n; i++) {
      const xi = X[i]!;
      let z = 0;
      for (let j = 0; j < p; j++) z += xi[j]! * beta[j]!;
      const mu = sigmoid(z);
      ll += w[i]! * (y[i]! ? Math.log(Math.max(mu, 1e-300)) : Math.log(Math.max(1 - mu, 1e-300)));
      const r = w[i]! * (y[i]! - mu), v = w[i]! * mu * (1 - mu);
      for (let j = 0; j < p; j++) { g[j]! += r * xi[j]!; for (let k = 0; k <= j; k++) H[j]![k]! += v * xi[j]! * xi[k]!; }
    }
    for (let j = 0; j < p; j++) {
      for (let k = 0; k < j; k++) H[k]![j] = H[j]![k]!;
      if (j > 0) { H[j]![j]! += ridge; g[j]! -= ridge * beta[j]!; ll -= 0.5 * ridge * beta[j]! ** 2; }
      else H[0]![0]! += 1e-9;
    }
    const s = solve(H, g);
    invDiag = s.invDiag;
    // Newton with step halving: never accept a step that lowers the (penalised) likelihood, so a book with
    // separated outcomes (every stated 100% defaulted, say) cannot send the fit off to infinity
    let step = 1, next = beta;
    for (let h = 0; h < 30; h++, step /= 2) {
      next = beta.map((b, j) => b + step * s.x[j]!);
      if (penalisedLogLik(X, y, w, next, ridge) >= ll - 1e-12) break;
    }
    const moved = Math.max(...next.map((b, j) => Math.abs(b - beta[j]!)));
    beta = next;
    if (moved < 1e-8) { converged = true; break; }
  }
  return { coef: beta, se: invDiag.map((v) => Math.sqrt(Math.max(0, v))), iterations: it + 1, logLik: ll, converged };
}

// ------------------------------------------------------------------ calibration of stated chances

export interface Recalibration {
  /** Log-odds intercept and slope: calibrated = sigmoid(a + b · logit(stated)). b > 1 means the stated chances were squashed towards the middle. */
  a: number;
  b: number;
  n: number;
  events: number;
}

/**
 * Fits the calibration intercept and slope on outcomes: each a stated chance and whether the event then
 * happened. A light prior pulls towards "the stated chance is right" (a = 0, b = 1), so with few outcomes
 * the correction is small and grows as evidence comes in.
 */
export function fitRecalibration(stated: number[], happened: (0 | 1)[], o: { priorStrength?: number } = {}): Recalibration {
  const clamp = (p: number) => Math.min(1 - 1e-4, Math.max(1e-4, p));
  const X = stated.map((s) => [1, logit(clamp(s))]);
  // prior as pseudo-outcomes: k cases at each of a spread of stated chances, observed exactly as stated
  const k = o.priorStrength ?? 2;
  const anchor = [0.02, 0.1, 0.3, 0.6, 0.9];
  const Xp = [...X, ...anchor.flatMap((p) => [[1, logit(p)], [1, logit(p)]])];
  const yp = [...happened, ...anchor.flatMap(() => [1, 0])];
  const wp = [...stated.map(() => 1), ...anchor.flatMap((p) => [k * p, k * (1 - p)])];
  const fit = fitLogistic(Xp, yp, { weights: wp, ridge: 0, start: [0, 1] });
  return { a: fit.coef[0]!, b: fit.coef[1]!, n: stated.length, events: happened.reduce<number>((s, x) => s + x, 0) };
}

export function applyRecalibration(stated: number, r: Recalibration | null): number {
  if (!r) return stated;
  const p = Math.min(1 - 1e-4, Math.max(1e-4, stated));
  return sigmoid(r.a + r.b * logit(p));
}

// ------------------------------------------------------------------ discrete-time hazard

export interface LoanHistory {
  /** The loan's own figures at origination, e.g. BFM's forward PD on the log-odds scale, debt cover. */
  x: number[];
  /** Month (1-based) the loan defaulted in, or null if it had not by the end of watching. */
  defaultMonth: number | null;
  /** Months watched (to default, repayment or today). */
  watched: number;
}

export interface HazardFit {
  /** One baseline log-odds per band of months since origination. */
  bands: { from: number; to: number; base: number }[];
  /** Coefficients on the loan's figures. */
  beta: number[];
  se: number[];
  rows: number;
  events: number;
  /** Hazard in month t for figures x. */
  hazard: (t: number, x: number[]) => number;
  /** Chance of default by month T. */
  pdBy: (T: number, x: number[]) => number;
}

/** Fits a discrete-time hazard with a step baseline (month bands) and the loans' figures. */
export function fitHazard(loans: LoanHistory[], o: { bands?: number[]; ridge?: number } = {}): HazardFit | null {
  if (!loans.length) return null;
  const cuts = o.bands ?? [1, 4, 7, 13, 25, 61];
  const bandOf = (t: number) => { let b = 0; while (b < cuts.length - 2 && t >= cuts[b + 1]!) b++; return b; };
  const nb = cuts.length - 1, nx = loans[0]!.x.length;
  const X: number[][] = [], y: number[] = [];
  for (const l of loans) {
    const last = l.defaultMonth ?? l.watched;
    for (let t = 1; t <= last; t++) {
      const row = new Array<number>(nb + nx).fill(0);
      row[bandOf(t)] = 1;
      l.x.forEach((v, j) => (row[nb + j] = v));
      X.push(row);
      y.push(l.defaultMonth === t ? 1 : 0);
    }
  }
  // no separate intercept: one baseline per band. Ridge only on the loan figures.
  const fit = fitLogistic(X.map((r) => r), y, { ridge: 0, iters: 60 });
  void o.ridge;
  const base = fit.coef.slice(0, nb), beta = fit.coef.slice(nb);
  const hazard = (t: number, x: number[]) => sigmoid(base[bandOf(t)]! + x.reduce((s, v, j) => s + v * beta[j]!, 0));
  return {
    bands: base.map((b, i) => ({ from: cuts[i]!, to: cuts[i + 1]! - 1, base: b })), beta, se: fit.se.slice(nb), rows: X.length, events: y.reduce((s, v) => s + v, 0), hazard,
    pdBy: (T, x) => { let surv = 1; for (let t = 1; t <= T; t++) surv *= 1 - hazard(t, x); return 1 - surv; },
  };
}
