/**
 * Why the business is at risk, in riyals: the expected shortfall past the overdraft limit over the next
 * 12 months, split exactly between the things that cause it (Shapley values, as in cooperative game theory and
 * in risk attribution at banks).
 *
 * The reason codes in explain.ts move one driver at a time to where a healthy business would have it. That
 * answers "what if only this changed", but the pieces do not add up: two drivers that only hurt together (thin
 * cash and a falling trend) each look harmless alone, and the together-case has to be reported separately.
 * Shapley values average each driver's effect over every order in which the drivers could be fixed, so the
 * parts add up exactly to the total, every driver that matters gets its share, and nothing is counted twice.
 *
 * All runs use the same random draws (common random numbers), so differences come from the drivers, not
 * chance. The drivers and their healthy levels are the same as explain.ts.
 */
import { DRIVERS, type Driver } from './explain.js';
import type { Model } from './model.js';
import { simulateMonthly } from './simulate.js';
import { round } from './stats.js';
import type { LoanScenario } from './scenario.js';

export interface RiskShare {
  id: string;
  text: string;
  /** This driver's share of the expected shortfall, SAR. */
  sar: number;
  /** Its share of the 12-month chance of going past the limit (percentage points). */
  chance: number;
}

export interface RiskAttribution {
  /** Expected shortfall past the limit over 12 months, SAR: average over every future of how far the account goes past its limit at its worst (0 when it stays inside). */
  shortfall: number;
  /** The same with every driver at its healthy level: what is left that no driver explains. */
  remaining: number;
  chance: number;
  chanceRemaining: number;
  shares: RiskShare[];
  drivers: number;
  /** The loan in place while measuring, if any (SAR), and the months covered. */
  loanAmount: number | null;
  months: number;
}

/** 12-month expected shortfall and chance past the limit for a model, on fixed draws. */
function risk(m: Model, paths: number, bandK: number | undefined, seed: string, loan: LoanScenario | null, T: number): { es: number; p: number } {
  const sim = simulateMonthly(m, T, { paths, bandK, seed, loan });
  const limit = -m.overdraftLimit;
  let es = 0, bad = 0;
  for (let p = 0; p < paths; p++) {
    let worst = Infinity;
    for (let k = 0; k < T; k++) worst = Math.min(worst, sim.low[p * T + k]!);
    if (worst < limit) { es += limit - worst; bad++; }
  }
  return { es: es / paths, p: bad / paths };
}

/**
 * Exact Shapley values over the drivers that apply (at most `maxDrivers`, the ones with the largest
 * one-at-a-time effect first), on 2^n runs. Returns null when there is no shortfall to explain.
 */
export function attributeRisk(m: Model, o: { paths?: number; bandK?: number; maxDrivers?: number; drivers?: Driver[]; loan?: LoanScenario | null; months?: number } = {}): RiskAttribution | null {
  const paths = o.paths ?? 300;
  const loan = o.loan && o.loan.amount > 0 ? o.loan : null;
  const T = o.months ?? 12;
  const seed = `attribution|${m.id}|${m.asOf}`;
  const base = risk(m, paths, o.bandK, seed, loan, T);
  if (base.es <= 0 && base.p <= 0) return null;
  let ds = (o.drivers ?? DRIVERS).filter((d) => d.applies(m));
  const maxN = o.maxDrivers ?? 8;
  if (ds.length > maxN) {
    const solo = ds.map((d) => ({ d, drop: base.es - risk(d.healthy(m), paths, o.bandK, seed, loan, T).es }));
    ds = solo.sort((a, b) => b.drop - a.drop).slice(0, maxN).map((x) => x.d);
  }
  const n = ds.length;
  // value of every coalition: the risk with that set of drivers fixed
  const v = new Array<{ es: number; p: number }>(1 << n);
  for (let mask = 0; mask < 1 << n; mask++) {
    let mm = m;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) mm = ds[i]!.healthy(mm);
    v[mask] = mask === 0 ? base : risk(mm, paths, o.bandK, seed, loan, T);
  }
  const fact = [1];
  for (let i = 1; i <= n; i++) fact[i] = fact[i - 1]! * i;
  const shares = ds.map((d, i) => {
    let sar = 0, chance = 0;
    for (let mask = 0; mask < 1 << n; mask++) {
      if (mask & (1 << i)) continue;
      let size = 0;
      for (let j = 0; j < n; j++) if (mask & (1 << j)) size++;
      const w = (fact[size]! * fact[n - size - 1]!) / fact[n]!;
      // fixing driver i lowers the risk: its contribution is how much it lowers it
      sar += w * (v[mask]!.es - v[mask | (1 << i)]!.es);
      chance += w * (v[mask]!.p - v[mask | (1 << i)]!.p);
    }
    return { id: d.id, text: d.text(m), sar, chance };
  });
  const all = v[(1 << n) - 1]!;
  return {
    shortfall: round(base.es), remaining: round(all.es), chance: round(base.p, 3), chanceRemaining: round(all.p, 3),
    shares: shares.sort((a, b) => b.sar - a.sar).map((s) => ({ ...s, sar: round(s.sar), chance: round(s.chance, 3) })),
    drivers: n, loanAmount: loan ? loan.amount : null, months: T,
  };
}
