/**
 * A small generalised linear model: quasi-Poisson with a log link, fitted by iteratively reweighted least
 * squares (the method actuaries use for claims frequency and for chain-ladder-as-GLM).
 *
 * Daily sales are counts of money, often zero on a B2B business's quiet days, and their spread grows with
 * their size, which is exactly what a quasi-Poisson (over-dispersed Poisson) model assumes. It returns
 * standard errors, so the forecast can carry parameter risk (how unsure we are of the trend and the
 * level) and not only process risk (how much days wobble).
 */

export interface GlmFit {
  beta: number[];
  /** Covariance of beta, already scaled by the dispersion and the serial-correlation correction. */
  cov: number[][];
  se: number[];
  /**
   * Over-dispersion, measured with the data scaled to an average day (y ÷ its mean), so it reads as the
   * squared day-to-day wobble around the fitted pattern (0.01 ≈ 10%). The standard errors do not depend on
   * that scale: quasi-Poisson's φ·(X'WX)⁻¹ is the same whatever unit the sales are counted in.
   */
  phi: number;
  /** Variance inflation for days that move together (1 when residuals are independent). */
  serialInflation: number;
  n: number;
  converged: boolean;
}

/** Cholesky solve of a symmetric positive-definite system, with a small ridge for safety. Returns the inverse too. */
function invertSpd(a: number[][]): number[][] {
  const n = a.length;
  const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = a[i]![j]!;
      for (let k = 0; k < j; k++) s -= L[i]![k]! * L[j]![k]!;
      if (i === j) L[i]![i] = Math.sqrt(Math.max(s, 1e-10));
      else L[i]![j] = s / L[j]![j]!;
    }
  }
  const inv: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let c = 0; c < n; c++) {
    const y = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      let s = i === c ? 1 : 0;
      for (let k = 0; k < i; k++) s -= L[i]![k]! * y[k]!;
      y[i] = s / L[i]![i]!;
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = y[i]!;
      for (let k = i + 1; k < n; k++) s -= L[k]![i]! * inv[k]![c]!;
      inv[i]![c] = s / L[i]![i]!;
    }
  }
  return inv;
}

/**
 * Fit log E[y] = X·beta with prior weights w (recent days can count more). Rows of X are covariates;
 * the first column should be the intercept.
 */
export function fitQuasiPoisson(X: number[][], y: number[], w?: number[], maxIter = 30): GlmFit {
  const n = y.length, p = X[0]!.length;
  const wt = w ?? new Array(n).fill(1);
  const ybar = y.reduce((s, v, i) => s + v * wt[i]!, 0) / wt.reduce((s, v) => s + v, 0);
  const scale = ybar > 0 ? ybar : 1;
  const ys = y.map((v) => Math.max(0, v) / scale);
  const beta = new Array(p).fill(0);
  beta[0] = 0; // log of the mean of the scaled data
  let converged = false;
  let info: number[][] = [];
  const eta = new Array(n).fill(0);
  for (let it = 0; it < maxIter; it++) {
    const XtWX: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
    const XtWz = new Array(p).fill(0);
    for (let i = 0; i < n; i++) {
      const row = X[i]!;
      let e = 0;
      for (let j = 0; j < p; j++) e += row[j]! * beta[j]!;
      e = Math.max(-30, Math.min(30, e));
      eta[i] = e;
      const mu = Math.exp(e);
      const z = e + (ys[i]! - mu) / mu;
      const ww = wt[i]! * mu;
      for (let j = 0; j < p; j++) {
        const xj = row[j]! * ww;
        if (xj === 0) continue;
        XtWz[j] += xj * z;
        for (let k = 0; k <= j; k++) XtWX[j]![k] += xj * row[k]!;
      }
    }
    for (let j = 0; j < p; j++) {
      XtWX[j]![j] += 1e-6; // a whisper of ridge keeps rare columns (an Eid seen on two days) from blowing up
      for (let k = 0; k < j; k++) XtWX[k]![j] = XtWX[j]![k]!;
    }
    info = invertSpd(XtWX);
    let change = 0;
    for (let j = 0; j < p; j++) {
      let nb = 0;
      for (let k = 0; k < p; k++) nb += info[j]![k]! * XtWz[k]!;
      change = Math.max(change, Math.abs(nb - beta[j]!));
      beta[j] = nb;
    }
    if (change < 1e-7) { converged = true; break; }
  }
  // dispersion from Pearson residuals, and how much neighbouring days' residuals move together
  const res = new Array(n).fill(0);
  let chi = 0, wsum = 0;
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let j = 0; j < p; j++) e += X[i]![j]! * beta[j]!;
    const mu = Math.exp(e);
    res[i] = (ys[i]! - mu) / Math.sqrt(mu);
    chi += wt[i]! * res[i]! ** 2;
    wsum += wt[i]!;
  }
  const phi = Math.max(1e-6, chi / Math.max(1, wsum - p));
  // Newey–West style correction: sum of the first 13 autocorrelations, Bartlett-weighted
  let v0 = 0;
  for (let i = 0; i < n; i++) v0 += res[i]! ** 2;
  let inflation = 1;
  for (let lag = 1; lag <= 13 && lag < n; lag++) {
    let c = 0;
    for (let i = lag; i < n; i++) c += res[i]! * res[i - lag]!;
    inflation += 2 * (1 - lag / 14) * (v0 > 0 ? c / v0 : 0);
  }
  inflation = Math.max(1, Math.min(10, inflation));
  const cov = info.map((r) => r.map((v) => v * phi * inflation));
  beta[0] += Math.log(scale);
  return { beta, cov, se: cov.map((r, i) => Math.sqrt(Math.max(0, r[i]!))), phi, serialInflation: inflation, n, converged };
}

/**
 * Credibility blend on the log scale (Bühlmann / Bayesian normal–normal): how far to trust the business's
 * own estimate against a prior, by how precise each is. Z = 1 means own figure only.
 */
export function credibility(estimate: number, se: number, prior: number, priorSd: number): { value: number; z: number; sd: number } {
  if (!Number.isFinite(estimate) || !Number.isFinite(se) || se <= 0) return { value: prior, z: 0, sd: priorSd };
  const a = 1 / se ** 2, b = 1 / priorSd ** 2;
  const z = a / (a + b);
  return { value: z * estimate + (1 - z) * prior, z, sd: Math.sqrt(1 / (a + b)) };
}
