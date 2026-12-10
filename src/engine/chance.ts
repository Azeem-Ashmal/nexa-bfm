/**
 * Calibrating the engine's chances (going past the limit, default) against outcomes.
 *
 * The known-truth test (docs/proof-and-ceiling.md) found the simulated chances rank businesses correctly but
 * are squashed towards the middle: a true 5% reads as about 30%. A monotone map from the stated chance to the
 * observed rate fixes that without changing the order: isotonic regression (pool adjacent violators), the
 * standard tool for it, fitted on pairs of (stated chance, what happened). With real outcomes each pair is a
 * 0/1 event; with known truth it can be the true chance.
 *
 * No curve is applied by default. A curve fitted on generated data would carry the generator's narrow futures
 * into real ones and understate real risk, which is the worse error for a lender. Fit it on the bank's own
 * breaches and defaults (fitChanceCurve) and pass it in; until then the raw chances are shown and are to be
 * read as rankings.
 */

export interface ChanceCurve {
  /** Stated chances, ascending, and the calibrated chance at each; straight lines in between, flat beyond. */
  x: number[];
  y: number[];
  /** Pairs it was fitted on, and where they came from. */
  n: number;
  source: string;
}

export interface ChancePair { stated: number; observed: number; weight?: number }

/** Isotonic (non-decreasing) fit by pool adjacent violators. */
export function fitChanceCurve(pairs: ChancePair[], source: string): ChanceCurve | null {
  const pts = pairs.filter((p) => Number.isFinite(p.stated) && Number.isFinite(p.observed)).sort((a, b) => a.stated - b.stated);
  if (pts.length < 10) return null;
  // blocks of pooled points: mean stated, mean observed, weight
  const blocks: { x: number; y: number; w: number }[] = [];
  for (const p of pts) {
    const w = p.weight ?? 1;
    blocks.push({ x: p.stated * w, y: p.observed * w, w });
    while (blocks.length >= 2) {
      const b = blocks[blocks.length - 1]!, a = blocks[blocks.length - 2]!;
      if (a.y / a.w <= b.y / b.w) break;
      blocks.splice(-2, 2, { x: a.x + b.x, y: a.y + b.y, w: a.w + b.w });
    }
  }
  return { x: blocks.map((b) => b.x / b.w), y: blocks.map((b) => Math.min(1, Math.max(0, b.y / b.w))), n: pts.length, source };
}

/** The calibrated chance for a stated one; the stated chance itself when there is no curve. */
export function calibrateChance(stated: number, curve: ChanceCurve | null | undefined): number {
  if (!curve || !curve.x.length) return stated;
  const { x, y } = curve;
  if (stated <= x[0]!) return y[0]!;
  if (stated >= x[x.length - 1]!) return y[y.length - 1]!;
  let i = 1;
  while (x[i]! < stated) i++;
  const t = (stated - x[i - 1]!) / (x[i]! - x[i - 1]! || 1);
  return y[i - 1]! + t * (y[i]! - y[i - 1]!);
}
