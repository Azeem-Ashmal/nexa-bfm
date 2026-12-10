/**
 * The book as a whole: what Nexa's lenders would see across every business, and what the book teaches each
 * business's model.
 *
 *  - Portfolio credit loss by a two-factor Gaussian copula (one economy-wide factor, one per industry), the
 *    model behind Basel IRB, simulated rather than taken in closed form so industry concentration shows.
 *    Gives expected loss, VaR and expected shortfall at 99% and 99.9%, economic capital, and each loan's
 *    share of that capital by Euler (tail-conditional) allocation.
 *  - Empirical Bayes (DerSimonian–Laird random effects): priors learned from the book instead of set by
 *    hand, e.g. how far one business's trend usually sits from the industry's, then each business's own
 *    estimate shrunk towards the book by how sure it is (James–Stein).
 */
import { Rng } from './rng.js';
import { normInv, quantile, round } from './stats.js';

export interface BookLoan {
  id: string;
  /** The borrower. Loans to the same borrower default together (cross-default); defaults to `id`. */
  obligor?: string;
  industry: string;
  exposure: number;
  lgd: number;
  pd12m: number;
}

export interface PortfolioRisk {
  loans: number;
  exposure: number;
  expectedLoss: number;
  var99: number;
  var999: number;
  es99: number;
  /** VaR at 99.9% less expected loss: capital for unexpected loss. */
  economicCapital: number;
  /** Concentration by industry (Herfindahl on exposure, 0 to 1). */
  herfindahl: number;
  contributions: { id: string; expectedLoss: number; capital: number; shareOfCapital: number }[];
  scenarios: number;
}

export interface CopulaOptions {
  scenarios?: number;
  /** Correlation with the whole economy. */
  rhoEconomy?: number;
  /** Extra correlation within an industry. */
  rhoIndustry?: number;
  seed?: string;
}

export function portfolioRisk(book: BookLoan[], o: CopulaOptions = {}): PortfolioRisk {
  const S = o.scenarios ?? 20000;
  const re = o.rhoEconomy ?? 0.08, ri = o.rhoIndustry ?? 0.07;
  const seed = o.seed ?? 'portfolio';
  // Common random numbers: the economy and each industry have their own stream, and so does each borrower,
  // keyed by name. Adding a loan never changes the draws of the others, so comparing two books shows only
  // the effect of the loans that differ, not a reshuffle of chance.
  const industries = [...new Set(book.map((b) => b.industry))];
  const obligors = [...new Set(book.map((b) => b.obligor ?? b.id))];
  const ecoRng = new Rng(`${seed}|economy`);
  const indRng = industries.map((ind) => new Rng(`${seed}|industry|${ind}`));
  const oblRng = obligors.map((ob) => new Rng(`${seed}|obligor|${ob}`));
  // one default threshold per borrower: a borrower defaults on all its loans at once, at its own default chance
  const oblPd = obligors.map((ob) => Math.max(...book.filter((b) => (b.obligor ?? b.id) === ob).map((b) => b.pd12m)));
  const thresholds = oblPd.map((p) => normInv(Math.min(0.9999, Math.max(1e-6, p))));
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
    for (let k = 0; k < obligors.length; k++) {
      const x = Math.sqrt(re) * z + Math.sqrt(ri) * zi[iIdx[k]!]! + idio * oblRng[k]!.normal();
      if (x < thresholds[k]!) hit[k]![s] = 1;
    }
    let L = 0;
    for (let i = 0; i < book.length; i++) if (hit[oIdx[i]!]![s]) L += lossGiven[i]!;
    losses[s] = L;
  }
  // expected loss in closed form (each loan's chance × loss): exact, and equal to the sum of the parts.
  // The simulation is used for what has no closed form: the tail.
  const el = book.reduce((a, b, i) => a + oblPd[oIdx[i]!]! * lossGiven[i]!, 0);
  const v99 = quantile(losses, 0.99), v999 = quantile(losses, 0.999);
  const tail: number[] = [];
  for (let s = 0; s < S; s++) if (losses[s]! >= v99) tail.push(s);
  const es99 = tail.reduce((a, s) => a + losses[s]!, 0) / Math.max(1, tail.length);
  const capital = Math.max(0, v999 - el);
  // Euler allocation of unexpected loss: each loan's loss in the worst 1% of years beyond its own expected
  // loss, scaled to the capital. A loan already certain to default adds expected loss, not capital.
  // (expected-shortfall contributions at 99%, scaled to the 99.9% capital: the 99.9% tail alone holds only
  // 20 of 20,000 years, too few to split capital between loans steadily)
  const tailEl = book.map((_, i) => {
    let t = 0;
    const h = hit[oIdx[i]!]!;
    for (const s of tail) t += h[s]!;
    return Math.max(0, (t / Math.max(1, tail.length) - oblPd[oIdx[i]!]!) * lossGiven[i]!);
  });
  const tailTotal = tailEl.reduce((a, b) => a + b, 0);
  const exposure = book.reduce((a, b) => a + b.exposure, 0);
  const byInd = industries.map((ind) => book.filter((b) => b.industry === ind).reduce((a, b) => a + b.exposure, 0) / Math.max(1, exposure));
  return {
    loans: book.length, exposure: round(exposure), expectedLoss: round(el), var99: round(v99), var999: round(v999), es99: round(es99),
    economicCapital: round(capital), herfindahl: round(byInd.reduce((a, w) => a + w * w, 0), 3),
    contributions: book.map((b, i) => {
      const elI = oblPd[oIdx[i]!]! * lossGiven[i]!;
      const share = tailTotal > 0 ? tailEl[i]! / tailTotal : 0;
      return { id: b.id, expectedLoss: round(elI), capital: round(share * capital), shareOfCapital: round(share, 3) };
    }),
    scenarios: S,
  };
}

export interface EmpiricalBayes {
  /** Book-wide mean (precision-weighted). */
  mean: number;
  /** Spread between businesses' true values: the prior sd the book supports. */
  tau: number;
  /** Each estimate shrunk towards the mean, with its credibility. */
  shrunk: { id: string; raw: number; value: number; z: number }[];
}

/** DerSimonian–Laird random-effects estimate of the between-business spread, and James–Stein shrinkage. */
export function empiricalBayes(items: { id: string; estimate: number; se: number }[]): EmpiricalBayes | null {
  const xs = items.filter((x) => Number.isFinite(x.estimate) && x.se > 0);
  if (xs.length < 3) return null;
  const w = xs.map((x) => 1 / x.se ** 2);
  const sw = w.reduce((a, b) => a + b, 0);
  const fixed = xs.reduce((a, x, i) => a + w[i]! * x.estimate, 0) / sw;
  const q = xs.reduce((a, x, i) => a + w[i]! * (x.estimate - fixed) ** 2, 0);
  const c = sw - w.reduce((a, b) => a + b * b, 0) / sw;
  const tau2 = Math.max(0, (q - (xs.length - 1)) / c);
  const wr = xs.map((x) => 1 / (x.se ** 2 + tau2));
  const mu = xs.reduce((a, x, i) => a + wr[i]! * x.estimate, 0) / wr.reduce((a, b) => a + b, 0);
  return {
    mean: round(mu, 4), tau: round(Math.sqrt(tau2), 4),
    shrunk: xs.map((x) => {
      const z = tau2 > 0 ? tau2 / (tau2 + x.se ** 2) : 0;
      return { id: x.id, raw: round(x.estimate, 4), value: round(z * x.estimate + (1 - z) * mu, 4), z: round(z, 3) };
    }),
  };
}
