/**
 * How defaults move together, beyond one correlation number.
 *
 * The Gaussian copula in portfolio.ts lets bad years cluster through shared factors, but its tails are thin:
 * two loans that each have a 1-in-100 chance of failing almost never fail together in the very worst years,
 * however correlated they are on average (tail dependence is zero). Real books do not behave like that: in a
 * Saudi downturn (oil price, delayed government payments, a credit squeeze) many unrelated businesses fail in
 * the same year. The Student-t copula keeps every loan's own default chance exactly as before but adds one
 * economy-wide "how bad is this year" variable, so the worst years are worse, together.
 *
 *  - `portfolioRiskT`: the book's loss distribution under a grouped Student-t copula, same seeds as the
 *    Gaussian one, so the two differ only by that joint-bad-years variable.
 *  - `tailDependence`, `copulaTailDependence`: how often two series are both in their worst u-share, measured
 *    on ranks, and the closed form a t or Gaussian copula implies.
 *  - `kendallTau`: rank correlation (unaffected by outliers or by how each series is scaled).
 *  - `jointDefaultChance`: the chance two borrowers both default, by deterministic numerical integration.
 */
import type { BookLoan, CopulaOptions, PortfolioRisk } from './portfolio.js';
import { Rng } from './rng.js';
import { normCdf, normInv, quantile, round } from './stats.js';

/* ------------------------------------------------------------------------------------------------------ */
/* Student t distribution                                                                                  */
/* ------------------------------------------------------------------------------------------------------ */

/** Degrees of freedom above which the t distribution is the normal to well under one part in 10^5. */
const NORMAL_LIMIT = 1e5;

/** log Γ(x) for x > 0 (Lanczos, g = 7, 9 terms; relative error ~1e-15). */
export function logGamma(x: number): number {
  const g = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = g[0]!;
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += g[i]! / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta (modified Lentz, as in Numerical Recipes `betacf`). */
function betaCf(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 10000; m++) {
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
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
export function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbt = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  // the continued fraction converges fast only on one side of the mean; use the symmetry I_x(a,b) = 1 − I_{1−x}(b,a)
  return x < (a + 1) / (a + b + 2) ? (Math.exp(lbt) * betaCf(a, b, x)) / a : 1 - (Math.exp(lbt) * betaCf(b, a, 1 - x)) / b;
}

/** Student t distribution function with `nu` degrees of freedom (normal beyond 10^5 degrees of freedom). */
export function tCdf(t: number, nu: number): number {
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
  if (nu >= NORMAL_LIMIT) return normCdf(t);
  // P(|T| > |t|) = I_{nu/(nu+t²)}(nu/2, 1/2)
  const tail = 0.5 * incompleteBeta(nu / (nu + t * t), nu / 2, 0.5);
  return t > 0 ? 1 - tail : tail;
}

/** Student t density. */
export function tPdf(t: number, nu: number): number {
  if (nu >= NORMAL_LIMIT) return Math.exp(-0.5 * t * t) / Math.sqrt(2 * Math.PI);
  return Math.exp(logGamma((nu + 1) / 2) - logGamma(nu / 2) - 0.5 * Math.log(nu * Math.PI) - ((nu + 1) / 2) * Math.log(1 + (t * t) / nu));
}

/** Inverse Student t: the t with tCdf(t, nu) = p. Newton from the normal quantile, kept inside a bisection bracket. */
export function tInv(p: number, nu: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  if (nu >= NORMAL_LIMIT) return normInv(p);
  if (nu === 1) return Math.tan(Math.PI * (p - 0.5));
  if (nu === 2) return (2 * p - 1) / Math.sqrt(2 * p * (1 - p));
  if (p > 0.5) return -tInv(1 - p, nu); // symmetric: work in the lower tail, where precision matters for small PDs
  let lo = Math.min(-1, normInv(p) * 2), hi = 0;
  while (tCdf(lo, nu) > p) lo *= 2; // heavy tails: the quantile can lie far beyond the normal one
  let x = Math.max(lo, Math.min(hi, normInv(p)));
  for (let i = 0; i < 200; i++) {
    const f = tCdf(x, nu) - p;
    if (Math.abs(f) <= 1e-15 * Math.max(p, 1e-300) || hi - lo < 1e-13 * Math.max(1, Math.abs(x))) break;
    if (f > 0) hi = x; else lo = x;
    const step = f / tPdf(x, nu);
    let nx = x - step;
    if (!(nx > lo && nx < hi)) nx = (lo + hi) / 2; // Newton left the bracket: bisect instead
    x = nx;
  }
  return x;
}

/* ------------------------------------------------------------------------------------------------------ */
/* Portfolio loss under a grouped Student-t copula                                                         */
/* ------------------------------------------------------------------------------------------------------ */

export interface PortfolioRiskT extends PortfolioRisk {
  /** Degrees of freedom of the economy-wide mixing variable (smaller = fatter joint tails). */
  nu: number;
  /** Each loan's simulated default rate against its PD: proof that the t copula left each loan's own chance alone. */
  defaultRates: { id: string; pd: number; simulated: number }[];
}

/**
 * The two-factor book model of `portfolioRisk`, with a Student-t copula instead of a Gaussian one.
 *
 * Each borrower's latent health is X = (√re·Z + √ri·Z_industry + √(1−re−ri)·ε) / √(W/ν), W ~ χ²(ν) drawn once
 * per simulated year for the whole economy. A small W is a year in which every business is pushed further from
 * its mean together: a joint bad year. The default threshold is t_ν⁻¹(PD), so each loan's own default chance is
 * exactly its PD; only how defaults cluster changes. ν → ∞ gives back the Gaussian model.
 *
 * Common random numbers: Z, Z_industry and ε come from the same named streams (and the same seed) as
 * `portfolioRisk`, and W from its own stream, so the Gaussian and t results differ only by W.
 */
export function portfolioRiskT(book: BookLoan[], o: CopulaOptions & { nu?: number } = {}): PortfolioRiskT {
  const S = o.scenarios ?? 20000;
  const re = o.rhoEconomy ?? 0.08, ri = o.rhoIndustry ?? 0.07;
  const seed = o.seed ?? 'portfolio';
  const nu = o.nu ?? 4;
  if (!(nu > 0)) throw new Error('nu must be positive');
  const industries = [...new Set(book.map((b) => b.industry))];
  const obligors = [...new Set(book.map((b) => b.obligor ?? b.id))];
  const ecoRng = new Rng(`${seed}|economy`);
  const indRng = industries.map((ind) => new Rng(`${seed}|industry|${ind}`));
  const oblRng = obligors.map((ob) => new Rng(`${seed}|obligor|${ob}`));
  const mixRng = new Rng(`${seed}|mixing`);
  const oblPd = obligors.map((ob) => Math.max(...book.filter((b) => (b.obligor ?? b.id) === ob).map((b) => b.pd12m)));
  const thresholds = oblPd.map((p) => tInv(Math.min(0.9999, Math.max(1e-6, p)), nu));
  const oIdx = book.map((b) => obligors.indexOf(b.obligor ?? b.id));
  const iIdx = obligors.map((ob) => industries.indexOf(book.find((b) => (b.obligor ?? b.id) === ob)!.industry));
  const lossGiven = book.map((b) => b.exposure * b.lgd);
  const losses = new Float64Array(S);
  const hit = obligors.map(() => new Uint8Array(S));
  const zi = new Float64Array(industries.length);
  const idio = Math.sqrt(1 - re - ri);
  for (let s = 0; s < S; s++) {
    const z = ecoRng.normal();
    for (let j = 0; j < industries.length; j++) zi[j] = indRng[j]!.normal();
    // χ²(ν) = 2·Gamma(ν/2); the scale √(ν/W) has mean ≈ 1 and stretches every borrower's health the same way
    const w = 2 * mixRng.gamma(nu / 2);
    const scale = Math.sqrt(nu / Math.max(w, 1e-300));
    for (let k = 0; k < obligors.length; k++) {
      const x = (Math.sqrt(re) * z + Math.sqrt(ri) * zi[iIdx[k]!]! + idio * oblRng[k]!.normal()) * scale;
      if (x < thresholds[k]!) hit[k]![s] = 1;
    }
    let L = 0;
    for (let i = 0; i < book.length; i++) if (hit[oIdx[i]!]![s]) L += lossGiven[i]!;
    losses[s] = L;
  }
  // Below this point the same summaries as portfolioRisk, so the two outputs compare line by line.
  const el = book.reduce((a, b, i) => a + oblPd[oIdx[i]!]! * lossGiven[i]!, 0);
  const v99 = quantile(losses, 0.99), v999 = quantile(losses, 0.999);
  const tail: number[] = [];
  for (let s = 0; s < S; s++) if (losses[s]! >= v99) tail.push(s);
  const es99 = tail.reduce((a, s) => a + losses[s]!, 0) / Math.max(1, tail.length);
  const capital = Math.max(0, v999 - el);
  const tailEl = book.map((_, i) => {
    let t = 0;
    const h = hit[oIdx[i]!]!;
    for (const s of tail) t += h[s]!;
    return Math.max(0, (t / Math.max(1, tail.length) - oblPd[oIdx[i]!]!) * lossGiven[i]!);
  });
  const tailTotal = tailEl.reduce((a, b) => a + b, 0);
  const exposure = book.reduce((a, b) => a + b.exposure, 0);
  const byInd = industries.map((ind) => book.filter((b) => b.industry === ind).reduce((a, b) => a + b.exposure, 0) / Math.max(1, exposure));
  const rate = obligors.map((_, k) => { let n = 0; const h = hit[k]!; for (let s = 0; s < S; s++) n += h[s]!; return n / S; });
  return {
    loans: book.length, exposure: round(exposure), expectedLoss: round(el), var99: round(v99), var999: round(v999), es99: round(es99),
    economicCapital: round(capital), herfindahl: round(byInd.reduce((a, w) => a + w * w, 0), 3),
    contributions: book.map((b, i) => {
      const elI = oblPd[oIdx[i]!]! * lossGiven[i]!;
      const share = tailTotal > 0 ? tailEl[i]! / tailTotal : 0;
      return { id: b.id, expectedLoss: round(elI), capital: round(share * capital), shareOfCapital: round(share, 3) };
    }),
    scenarios: S,
    nu,
    defaultRates: book.map((b, i) => ({ id: b.id, pd: oblPd[oIdx[i]!]!, simulated: rate[oIdx[i]!]! })),
  };
}

/* ------------------------------------------------------------------------------------------------------ */
/* Rank-based dependence                                                                                   */
/* ------------------------------------------------------------------------------------------------------ */

/** Pseudo-observations rank/(n+1) in (0, 1), ties given their average rank. */
export function pseudoObservations(x: ArrayLike<number>): Float64Array {
  const n = x.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => x[a]! - x[b]!);
  const u = new Float64Array(n);
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && x[idx[j + 1]!] === x[idx[i]!]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) u[idx[k]!] = r / (n + 1);
    i = j + 1;
  }
  return u;
}

export interface TailDependence {
  /** λ_L(u) = P(V ≤ u | U ≤ u): of the times x was in its worst u-share, how often y was too. */
  lower: number;
  /** λ_U(u) = P(V > 1−u | U > 1−u). */
  upper: number;
  /** How many observations sat in x's lower tail: the denominator, so the caller can judge the noise. */
  inLowerTail: number;
  n: number;
}

/**
 * Empirical tail dependence at level u, on ranks (so it depends only on the copula, not on the series' scales).
 * For an independent pair λ_L(u) ≈ u; for comonotone series it is 1.
 */
export function tailDependence(x: ArrayLike<number>, y: ArrayLike<number>, u: number): TailDependence {
  if (x.length !== y.length) throw new Error('x and y must have the same length');
  const U = pseudoObservations(x), V = pseudoObservations(y);
  let lowU = 0, lowBoth = 0, highU = 0, highBoth = 0;
  for (let i = 0; i < U.length; i++) {
    if (U[i]! <= u) { lowU++; if (V[i]! <= u) lowBoth++; }
    if (U[i]! > 1 - u) { highU++; if (V[i]! > 1 - u) highBoth++; }
  }
  return { lower: lowU ? lowBoth / lowU : 0, upper: highU ? highBoth / highU : 0, inLowerTail: lowU, n: U.length };
}

/**
 * The limit λ = lim_{u→0} λ_L(u) a copula implies: 2·t_{ν+1}(−√((ν+1)(1−ρ)/(1+ρ))) for a t copula
 * (Embrechts, McNeil & Straumann 2002), and 0 for a Gaussian one whatever ρ < 1 (joint extremes vanish).
 */
export function copulaTailDependence(rho: number, copula: 'gaussian' | 't', nu = 4): number {
  if (rho >= 1) return 1;
  if (copula === 'gaussian') return 0;
  return 2 * tCdf(-Math.sqrt(((nu + 1) * (1 - rho)) / (1 + rho)), nu + 1);
}

/**
 * Kendall's tau-b: (concordant − discordant) pairs over the pairs not tied, O(n²). For a Gaussian or t copula
 * τ = (2/π)·asin(ρ), which makes it a robust way to estimate ρ from ranks.
 */
export function kendallTau(x: ArrayLike<number>, y: ArrayLike<number>): number {
  const n = x.length;
  if (n !== y.length) throw new Error('x and y must have the same length');
  let c = 0, d = 0, tx = 0, ty = 0;
  for (let i = 0; i < n; i++) {
    const xi = x[i]!, yi = y[i]!;
    for (let j = i + 1; j < n; j++) {
      const a = Math.sign(xi - x[j]!), b = Math.sign(yi - y[j]!);
      if (a === 0 && b === 0) continue;
      if (a === 0) { tx++; continue; }
      if (b === 0) { ty++; continue; }
      if (a === b) c++; else d++;
    }
  }
  const den = Math.sqrt((c + d + tx) * (c + d + ty));
  return den > 0 ? (c - d) / den : 0;
}

/* ------------------------------------------------------------------------------------------------------ */
/* Joint default chance                                                                                    */
/* ------------------------------------------------------------------------------------------------------ */

/** Composite Simpson's rule on [a, b] with n (even) intervals. */
function simpson(f: (x: number) => number, a: number, b: number, n: number): number {
  if (b <= a) return 0;
  const h = (b - a) / n;
  let s = f(a) + f(b);
  for (let i = 1; i < n; i++) s += (i % 2 ? 4 : 2) * f(a + i * h);
  return (s * h) / 3;
}

/** P(X ≤ a, Y ≤ b) for standard bivariate normal with correlation rho: ∫_{−∞}^{a} φ(z)·Φ((b − ρz)/√(1−ρ²)) dz. */
function bivariateNormalCdf(a: number, b: number, rho: number): number {
  if (a === -Infinity || b === -Infinity) return 0;
  if (Math.abs(rho) >= 1 - 1e-12) return rho > 0 ? normCdf(Math.min(a, b)) : Math.max(0, normCdf(a) + normCdf(b) - 1);
  const s = Math.sqrt(1 - rho * rho);
  // the mass below −9 sd or above +9 sd is under 1e-18: integrate over [−9, min(a, 9)]
  return simpson((z) => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI) * normCdf((b - rho * z) / s), -9, Math.min(a, 9), 800);
}

/**
 * The chance both borrowers default within the horizon, each with its own PD, under a Gaussian or Student-t
 * copula with correlation rho. Deterministic (numerical integration, no random draws).
 *
 * Gaussian: Φ₂(Φ⁻¹(pdA), Φ⁻¹(pdB); ρ). t: the same, averaged over the shared mixing variable,
 * E_W[Φ₂(a·√(W/ν), b·√(W/ν); ρ)] with a = t_ν⁻¹(pdA), integrated over log W so the χ² density is smooth for any ν.
 */
export function jointDefaultChance(pdA: number, pdB: number, rho: number, copula: 'gaussian' | 't', nu = 4): number {
  if (pdA <= 0 || pdB <= 0) return 0;
  if (pdA >= 1) return Math.min(1, pdB);
  if (pdB >= 1) return pdA;
  if (copula === 'gaussian' || nu >= NORMAL_LIMIT) return bivariateNormalCdf(normInv(pdA), normInv(pdB), rho);
  const a = tInv(pdA, nu), b = tInv(pdB, nu);
  const k = nu / 2;
  const logNorm = k * Math.log(2) + logGamma(k);
  // density of y = log W, W ~ χ²(ν): w^k·e^{−w/2} / (2^k Γ(k))
  const dens = (y: number) => { const w = Math.exp(y); return Math.exp(k * y - w / 2 - logNorm); };
  const sd = Math.sqrt(2 * nu);
  const yHi = Math.log(nu + 12 * sd + 60);
  const yLo = Math.log(Math.max(1e-300, nu)) - 60 / Math.max(k, 0.5); // the density in log W falls like e^{k·y} on the left
  const f = (y: number) => {
    const sc = Math.sqrt(Math.exp(y) / nu);
    return dens(y) * bivariateNormalCdf(a * sc, b * sc, rho);
  };
  return simpson(f, yLo, yHi, 600);
}
