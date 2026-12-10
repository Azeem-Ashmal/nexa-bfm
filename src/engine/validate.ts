/**
 * Validation measures a credit team and a model-risk reviewer ask for, beyond accuracy:
 *
 *  - Recall at a fixed review budget: the team can look at only so many businesses each round. Of the
 *    businesses that went wrong, how many were on the list, and how much of the money that went wrong?
 *    (count-based and value-based recall; the value-based one is what a lender feels).
 *  - A shuffled-label (permutation) test: how often a gap this large would appear by chance alone,
 *    holding everything else fixed. With a small book, a good-looking number is often luck.
 */
import { Rng } from './rng.js';

export interface Case {
  /** The review round (e.g. a month-end) the case belongs to. */
  round: string | number;
  /** Higher = review first. */
  score: number;
  /** Whether it went wrong afterwards. */
  event: boolean;
  /** How much went wrong (SAR), for value-based recall. 0 when no event. */
  value: number;
}

export interface BudgetRecall {
  budget: number;
  rounds: number;
  events: number;
  /** Share of the events that were on a review list. */
  recallCount: number | null;
  /** Share of the money that went wrong that was on a review list. */
  recallValue: number | null;
  /** The same, expected if the list were drawn at random. */
  randomCount: number | null;
  randomValue: number | null;
}

/** Each round, review the `budget` highest-scoring cases; ties broken by order given. */
export function budgetRecall(cases: Case[], budget: number): BudgetRecall {
  const rounds = new Map<string | number, Case[]>();
  for (const c of cases) rounds.set(c.round, [...(rounds.get(c.round) ?? []), c]);
  let ev = 0, evHit = 0, val = 0, valHit = 0, evRand = 0, valRand = 0;
  for (const cs of rounds.values()) {
    const share = Math.min(1, budget / cs.length);
    const picked = new Set([...cs].sort((a, b) => b.score - a.score).slice(0, budget));
    for (const c of cs) {
      if (!c.event) continue;
      ev++; val += c.value; evRand += share; valRand += share * c.value;
      if (picked.has(c)) { evHit++; valHit += c.value; }
    }
  }
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    budget, rounds: rounds.size, events: ev,
    recallCount: ev ? r(evHit / ev) : null, recallValue: val > 0 ? r(valHit / val) : null,
    randomCount: ev ? r(evRand / ev) : null, randomValue: val > 0 ? r(valRand / val) : null,
  };
}

/**
 * Population stability index between two sets of scores (e.g. the scores a card was built on, and this
 * month's). Under 0.1 stable; 0.1–0.25 watch; over 0.25 the book has shifted and the card needs a look.
 */
export function psi(expected: number[], actual: number[], cuts: number[]): number {
  const share = (xs: number[]) => {
    const c = new Array<number>(cuts.length + 1).fill(0);
    for (const x of xs) { let b = 0; while (b < cuts.length && x >= cuts[b]!) b++; c[b]!++; }
    return c.map((v) => Math.max(v / Math.max(1, xs.length), 1e-4));
  };
  const e = share(expected), a = share(actual);
  return Math.round(e.reduce((s, ei, i) => s + (a[i]! - ei) * Math.log(a[i]! / ei), 0) * 1000) / 1000;
}

export interface Permutation {
  observed: number;
  /** Chance of a result at least this good with the labels shuffled: (hits + 1) / (n + 1). */
  pValue: number;
  /** Mean of the shuffled results: what "no skill" looks like. */
  nullMean: number;
  shuffles: number;
}

/**
 * Permutation test. `stat` scores a labelling; labels are shuffled within each group (round), so each
 * round keeps its own number of events. Higher stat = better.
 */
export function permutationTest<T>(items: T[], labelOf: (x: T) => boolean, groupOf: (x: T) => string | number,
  stat: (labels: boolean[]) => number, o: { shuffles?: number; seed?: string } = {}): Permutation {
  const n = o.shuffles ?? 5000;
  const rng = new Rng(o.seed ?? 'permutation');
  const labels = items.map(labelOf);
  const observed = stat(labels);
  const groups = new Map<string | number, number[]>();
  items.forEach((x, i) => groups.set(groupOf(x), [...(groups.get(groupOf(x)) ?? []), i]));
  let hits = 0, sum = 0;
  const shuffled = [...labels];
  for (let s = 0; s < n; s++) {
    for (const idx of groups.values()) {
      const vals = idx.map((i) => labels[i]!);
      for (let i = vals.length - 1; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); [vals[i], vals[j]] = [vals[j]!, vals[i]!]; }
      idx.forEach((i, k) => { shuffled[i] = vals[k]!; });
    }
    const v = stat(shuffled);
    sum += v;
    if (v >= observed - 1e-12) hits++;
  }
  return { observed: Math.round(observed * 1000) / 1000, pValue: Math.round(((hits + 1) / (n + 1)) * 1000) / 1000, nullMean: Math.round((sum / n) * 1000) / 1000, shuffles: n };
}
