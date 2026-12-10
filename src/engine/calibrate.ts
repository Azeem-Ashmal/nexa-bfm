/**
 * Self-calibrating ranges: each business's own forecasting record, blended with the book-wide setting by
 * credibility.
 *
 * At every run the engine stands at earlier dates whose 13 weeks have now fully happened, forecasts from
 * what was known then, and measures how wide its ranges needed to be to hold 8 in 10 outcomes (split
 * conformal calibration). That business-specific width is then blended with the book-wide `BAND_K` by
 * Bühlmann credibility: a business with a short record leans on the book, one with a long record on itself.
 * Nothing about the future is used.
 */
import { asKnownOn } from './ae.js';
import { forecast13 } from './forecast.js';
import { History } from './history.js';
import { buildModel, type ModelMethod } from './model.js';
import { BAND_K } from './simulate.js';
import { clamp, median, quantile, round } from './stats.js';
import type { CustomerData } from './types.js';

export interface SelfCalibration {
  /** Past forecasts whose outcome is fully known. */
  forecastsUsed: number;
  /** How often the raw (unwidened) ranges held the outcome. */
  rawCoverage: number;
  /** Widening this business's own record needs for 8 in 10. */
  kOwn: number;
  /** Credibility given to its own record. */
  z: number;
  /** The book-wide widening for the method. */
  kBook: number;
  /** What is used: z × own + (1 − z) × book. */
  k: number;
  /** Median signed miss in range half-widths: below zero means outcomes tend to land under the forecast. */
  bias: number;
}

/** Credibility constant in forecasts: with this many, own record and book get equal weight. */
export const CALIBRATION_K0 = 8;
const STEP = 28;

export function selfCalibrate(data: CustomerData, asOf: number, o: { method?: ModelMethod; cutoffs?: number; paths?: number } = {}): SelfCalibration | null {
  const n = o.cutoffs ?? 6;
  const truth = new History(data, asOf);
  const ratios: number[] = [], signed: number[] = [];
  let used = 0, inside = 0, total = 0;
  let method: ModelMethod = o.method ?? 'glm';
  for (let j = 0; j < n; j++) {
    const cutoff = asOf - 91 - j * STEP;
    if (cutoff - truth.startDay < 150) break;
    const m = buildModel(asKnownOn(data, cutoff), cutoff, { method: o.method });
    if (m.monthsHeld < 3) break;
    method = m.method;
    const f = forecast13(m, { paths: o.paths ?? 400, bandK: 1, seed: `cal|${data.id}|${cutoff}` });
    const adj = (d: number) => truth.balanceOn(d) - truth.total('nonOperatingIn', cutoff, d + 1);
    let ok = true;
    const local: number[] = [];
    f.weeks.forEach((w, i) => {
      const d = cutoff + i * 7 + 6;
      if (!truth.isCovered(d)) { ok = false; return; }
      const y = adj(d);
      const half = y < w.p50 ? w.p50 - w.p10 : w.p90 - w.p50;
      if (half <= 0) return;
      local.push(Math.abs(y - w.p50) / half);
      signed.push((y - w.p50) / half);
      total++;
      if (y >= w.p10 && y <= w.p90) inside++;
    });
    if (!ok) continue;
    ratios.push(...local);
    used++;
  }
  if (used < 2 || ratios.length < 20) return null;
  const kBook = BAND_K[method];
  const kOwn = clamp(quantile(ratios, 0.8), 0.6, 3);
  // weeks within one forecast move together: count each forecast as one piece of evidence
  const z = used / (used + CALIBRATION_K0);
  const k = clamp(z * kOwn + (1 - z) * kBook, 0.7, 2.5);
  return {
    forecastsUsed: used, rawCoverage: round(inside / total, 3), kOwn: round(kOwn, 3), z: round(z, 3),
    kBook, k: round(k, 3), bias: round(median(signed), 3),
  };
}
