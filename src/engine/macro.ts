/**
 * A macro satellite for IFRS 9: how the economy moves a business's chance of default.
 *
 * IFRS 9 (5.5.17) wants expected loss weighted over forward-looking scenarios, and because default chances
 * bend sharply in a downturn, the weighted chance is higher than the chance in the central scenario. This
 * file makes that link explicit with the one-factor Vasicek model behind Basel IRB:
 *
 *   PD(z) = Φ( (Φ⁻¹(PD) − √ρ · z) / √(1 − ρ) )
 *
 * where z is the state of the economy (0 = average, negative = worse) and ρ is Basel's asset correlation for
 * the loan, the same one credit.ts uses for capital. Averaged over z ~ N(0, 1) it gives back PD exactly, so
 * the business's own through-the-cycle chance is kept; each scenario moves it as the economy would.
 *
 * The satellite links z to Saudi macro figures (oil price, non-oil PMI, government spending): a straight line
 * fitted on the bank's own yearly default rates (`fitSatellite`). Until the bank's history is read, the
 * scenarios' z values are stand-ins and are named as such.
 */
import { normCdf, normInv } from './stats.js';

/** Default chance in an economy at z (0 = average, −1 = a one-in-six bad year, −2 = one in forty). */
export function conditionalPd(pd: number, rho: number, z: number): number {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, pd));
  return normCdf((normInv(p) - Math.sqrt(rho) * z) / Math.sqrt(1 - rho));
}

/** The state of the economy implied by a year's observed default rate (the inverse of conditionalPd). */
export function impliedZ(pdTtc: number, rho: number, defaultRate: number): number {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, pdTtc)), d = Math.min(1 - 1e-9, Math.max(1e-9, defaultRate));
  return (normInv(p) - Math.sqrt(1 - rho) * normInv(d)) / Math.sqrt(rho);
}

export interface MacroScenario {
  id: string;
  name: string;
  weight: number;
  /** Macro figures, as changes from normal (e.g. oil price −30%, non-oil PMI 2 points below 55). */
  macro: Record<string, number>;
  /** The economy's state in this scenario, from the satellite (or a stand-in). */
  z: number;
  source: 'satellite' | 'stand-in';
}

/**
 * Stand-in Saudi scenarios until the satellite is fitted on the bank's own default history. z values are
 * set so the downturn is a one-in-ten bad year and the upturn a one-in-four good one; weights as credit.ts.
 */
export const STAND_IN_MACRO: MacroScenario[] = [
  { id: 'base', name: 'Central: oil near USD 70, non-oil PMI about 56', weight: 0.6, macro: { oil: 0, pmi: 0 }, z: 0, source: 'stand-in' },
  { id: 'down', name: 'Downturn: oil 30% lower, non-oil PMI near 50, spending cut', weight: 0.3, macro: { oil: -0.3, pmi: -6 }, z: -1.28, source: 'stand-in' },
  { id: 'up', name: 'Upturn: oil 15% higher, non-oil PMI near 58', weight: 0.1, macro: { oil: 0.15, pmi: 2 }, z: 0.67, source: 'stand-in' },
];

export interface MacroOverlay {
  pd: number;
  rho: number;
  scenarios: { id: string; name: string; weight: number; z: number; pd: number }[];
  /** Probability-weighted default chance. */
  weighted: number;
  /** Weighted against the central scenario alone: how much IFRS 9's weighting adds (the non-linearity). */
  uplift: number;
  source: 'satellite' | 'stand-in';
}

/** The business's default chance under each macro scenario, and the probability-weighted chance. */
export function macroOverlay(pd: number, rho: number, scenarios: MacroScenario[] = STAND_IN_MACRO): MacroOverlay {
  const rows = scenarios.map((s) => ({ id: s.id, name: s.name, weight: s.weight, z: s.z, pd: conditionalPd(pd, rho, s.z) }));
  const wsum = rows.reduce((a, r) => a + r.weight, 0);
  const weighted = rows.reduce((a, r) => a + r.weight * r.pd, 0) / wsum;
  const central = rows.find((r) => r.id === 'base')?.pd ?? conditionalPd(pd, rho, 0);
  return { pd, rho, scenarios: rows, weighted, uplift: central > 0 ? weighted / central - 1 : 0, source: scenarios.some((s) => s.source === 'stand-in') ? 'stand-in' : 'satellite' };
}

export interface Satellite {
  /** z = intercept + Σ coef[k] · macro[k]. */
  intercept: number;
  coef: Record<string, number>;
  r2: number;
  years: number;
  /** The book's through-the-cycle default rate used. */
  pdTtc: number;
}

/**
 * Fits the satellite on yearly history: the book's default rate each year and that year's macro figures.
 * Each year's rate is turned into the economy's state z (Vasicek inverse), then z is regressed on the macro
 * figures by least squares. Needs more years than macro figures plus two.
 */
export function fitSatellite(years: { defaultRate: number; macro: Record<string, number> }[], rho: number): Satellite | null {
  const keys = Object.keys(years[0]?.macro ?? {});
  if (years.length < keys.length + 3) return null;
  // through-the-cycle PD: the rate whose implied z average to zero (solved by bisection)
  const meanZ = (p: number) => years.reduce((s, y) => s + impliedZ(p, rho, y.defaultRate), 0) / years.length;
  let lo = 1e-6, hi = 0.999;
  for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (meanZ(mid) > 0) hi = mid; else lo = mid; }
  const pdTtc = (lo + hi) / 2;
  const z = years.map((y) => impliedZ(pdTtc, rho, y.defaultRate));
  // ordinary least squares, z on [1, macro...], by the normal equations
  const X = years.map((y) => [1, ...keys.map((k) => y.macro[k]!)]);
  const p = keys.length + 1;
  const A = Array.from({ length: p }, (_, i) => Array.from({ length: p }, (_, j) => X.reduce((s, r) => s + r[i]! * r[j]!, 0)));
  const b = Array.from({ length: p }, (_, i) => X.reduce((s, r, t) => s + r[i]! * z[t]!, 0));
  // Gaussian elimination with partial pivoting
  for (let c = 0; c < p; c++) {
    let piv = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r]![c]!) > Math.abs(A[piv]![c]!)) piv = r;
    [A[c], A[piv]] = [A[piv]!, A[c]!]; [b[c], b[piv]] = [b[piv]!, b[c]!];
    for (let r = c + 1; r < p; r++) { const f = A[r]![c]! / A[c]![c]!; for (let k = c; k < p; k++) A[r]![k]! -= f * A[c]![k]!; b[r]! -= f * b[c]!; }
  }
  const beta = new Array<number>(p).fill(0);
  for (let r = p - 1; r >= 0; r--) { let s = b[r]!; for (let k = r + 1; k < p; k++) s -= A[r]![k]! * beta[k]!; beta[r] = s / A[r]![r]!; }
  const fitted = X.map((r) => r.reduce((s, v, i) => s + v * beta[i]!, 0));
  const zm = z.reduce((s, v) => s + v, 0) / z.length;
  const ssr = z.reduce((s, v, i) => s + (v - fitted[i]!) ** 2, 0), sst = z.reduce((s, v) => s + (v - zm) ** 2, 0);
  return { intercept: beta[0]!, coef: Object.fromEntries(keys.map((k, i) => [k, beta[i + 1]!])), r2: sst > 0 ? 1 - ssr / sst : 0, years: years.length, pdTtc };
}

/** Scenarios with z from a fitted satellite. */
export function satelliteScenarios(sat: Satellite, scenarios: Omit<MacroScenario, 'z' | 'source'>[]): MacroScenario[] {
  return scenarios.map((s) => ({ ...s, z: sat.intercept + Object.entries(sat.coef).reduce((a, [k, c]) => a + c * (s.macro[k] ?? 0), 0), source: 'satellite' }));
}
