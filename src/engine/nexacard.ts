/**
 * Calibrating Nexa's own Scorecard from the simulation. BFM keeps no score of its own: Nexa's Scorecard
 * (items scored 0–100, weighted, graded A ≥94, B ≥88, C ≥80, D ≥72, E below) is the bank's grade.
 *
 * What this adds, before a bank has enough defaults of its own:
 *  - what each grade means: the simulation's 12-month default chance for the businesses in it, and
 *    whether the grades rank risk at all (the question Nexa's "Does the grade rank risk?" asks, which
 *    otherwise has to wait for loans to go bad);
 *  - suggested item weights that would rank risk better, for the scorecard's owners to accept or not
 *    (never applied automatically);
 *  - the forward items BFM can add to the Scorecard through the Library;
 *  - as real defaults arrive, each grade's chance moves from the simulation's figure to the observed rate,
 *    by credibility.
 *
 * The scorecard used on the sample is a stand-in with Nexa's structure, built from figures Nexa's
 * Statement analysis already computes. In Nexa, the bank's configured items replace it.
 */
import { creditView, type CreditOptions } from './credit.js';
import { weeklyOutgoings } from './forecast.js';
import type { Model } from './model.js';
import { Rng } from './rng.js';
import { defaultLoan, instalment, type LoanScenario } from './scenario.js';
import type { RecurringPattern } from './schedule.js';
import { clamp, round } from './stats.js';

/** Characteristics of a business, each one a figure Nexa's Statement analysis already computes. */
export interface ScoreFeatures {
  /** Cash plus unused overdraft, in weeks of normal outgoings (Nexa: days of cash on hand ÷ 7). */
  cushionWeeks: number;
  /** What is left of each riyal in after suppliers, fixed costs, loans and drawings (Nexa: surplus after drawings ÷ inflows). */
  marginAfterAll: number;
  /** Yearly sales trend (Nexa: momentum, half on half). */
  trend: number;
  /** Loan payments, including any new loan, as a share of sales (Nexa: debt burden). */
  debtShare: number;
  /** Largest single payer's share of money in (Nexa: payer concentration). */
  concentration: number;
  /** Month-to-month swing in sales (Nexa: inflow variability). */
  volatility: number;
}

const PER_YEAR: Record<RecurringPattern['cadence'], number> = { weekly: 52, monthly: 12, quarterly: 4, 'half-yearly': 2, yearly: 1 };

export function scoreFeatures(m: Model, loan: LoanScenario | null = null): ScoreFeatures {
  const salesYear = Math.max(1, m.baseDaily * 365 * (1 + Math.min(0, m.growthPerYear) / 2));
  const yearly = (flow: string) => m.patterns.filter((p) => p.flow === flow && (p.endDay === null || p.endDay > m.asOf)).reduce((s, p) => s + p.amount * PER_YEAR[p.cadence], 0);
  const newLoan = loan && loan.amount > 0 ? instalment(loan) * 12 : 0;
  const debt = yearly('debt') + newLoan, owner = yearly('owner'), fixed = yearly('committed') + yearly('tax');
  const wo = Math.max(1, weeklyOutgoings(m) + newLoan / 52);
  const cash = m.cash0 + (loan && loan.amount > 0 ? loan.amount * (1 - loan.feePct) : 0);
  return {
    cushionWeeks: round((cash + m.overdraftLimit) / wo, 2),
    marginAfterAll: round(1 - m.variableRatio - (fixed + debt + owner + m.otherWeekly * 52) / salesYear, 4),
    trend: round(m.growthPerYear, 4),
    debtShare: round(debt / salesYear, 4),
    concentration: round(m.largestPayerShare, 4),
    volatility: round(m.sigmaMonth, 4),
  };
}

// ------------------------------------------------------------------ Nexa's scorecard structure

export interface NexaCardItem {
  id: keyof ScoreFeatures;
  label: string;
  /** The Library calculation it reads in Nexa. */
  nexaCalculation: string;
  /** Points 0–100 by band: `from` is the lower edge of the band (null = no lower edge), in rising order. */
  bands: { from: number | null; points: number }[];
  weight: number;
}
export interface NexaCard { name: string; items: NexaCardItem[]; grades: { grade: string; min: number }[] }

export const NEXA_GRADES = [{ grade: 'A', min: 94 }, { grade: 'B', min: 88 }, { grade: 'C', min: 80 }, { grade: 'D', min: 72 }, { grade: 'E', min: -Infinity }];

/** A stand-in with Nexa's structure, for the sample only. In Nexa, the bank's configured Scorecard replaces it. */
export const STAND_IN_CARD: NexaCard = {
  name: 'Stand-in with Nexa\'s structure (sample only)',
  grades: NEXA_GRADES,
  items: [
    { id: 'cushionWeeks', label: 'Cash on hand', nexaCalculation: 'Days of cash on hand', bands: [{ from: null, points: 20 }, { from: 1, points: 50 }, { from: 2, points: 75 }, { from: 4, points: 90 }, { from: 8, points: 100 }], weight: 1 / 6 },
    { id: 'marginAfterAll', label: 'Surplus after drawings', nexaCalculation: 'Surplus after drawings ÷ adjusted inflows', bands: [{ from: null, points: 20 }, { from: 0, points: 60 }, { from: 0.05, points: 80 }, { from: 0.1, points: 100 }], weight: 1 / 6 },
    { id: 'trend', label: 'Momentum', nexaCalculation: 'Momentum (half on half)', bands: [{ from: null, points: 30 }, { from: -0.15, points: 60 }, { from: -0.05, points: 90 }, { from: 0.05, points: 100 }], weight: 1 / 6 },
    { id: 'debtShare', label: 'Debt burden', nexaCalculation: 'Debt burden', bands: [{ from: null, points: 100 }, { from: 0.05, points: 85 }, { from: 0.1, points: 60 }, { from: 0.2, points: 30 }], weight: 1 / 6 },
    { id: 'concentration', label: 'Payer concentration', nexaCalculation: 'Largest payer\'s share', bands: [{ from: null, points: 100 }, { from: 0.2, points: 90 }, { from: 0.35, points: 75 }, { from: 0.5, points: 50 }], weight: 1 / 6 },
    { id: 'volatility', label: 'Inflow variability', nexaCalculation: 'Inflow variability', bands: [{ from: null, points: 100 }, { from: 0.08, points: 90 }, { from: 0.12, points: 75 }, { from: 0.2, points: 50 }], weight: 1 / 6 },
  ],
};

const itemPoints = (it: NexaCardItem, x: number) => { let p = it.bands[0]!.points; for (const b of it.bands) if (b.from === null || x >= b.from) p = b.points; return p; };
const gradeOf = (card: NexaCard, total: number) => card.grades.find((g) => total >= g.min)!.grade;

export function nexaScore(card: NexaCard, f: ScoreFeatures, weights?: number[]): { total: number; grade: string; items: { id: string; points: number }[] } {
  const w = weights ?? card.items.map((i) => i.weight);
  const sw = w.reduce((s, v) => s + v, 0) || 1;
  const items = card.items.map((it) => ({ id: it.id, points: itemPoints(it, f[it.id]) }));
  const total = round(items.reduce((s, it, i) => s + (w[i]! / sw) * it.points, 0), 1);
  return { total, grade: gradeOf(card, total), items };
}

export interface Case { id: string; features: ScoreFeatures; pd: number }

export interface GradeChance { grade: string; cases: number; businesses: number; meanPd: number | null }

/** What each grade means: the simulation's mean 12-month default chance of the cases in it. */
export function gradeChances(card: NexaCard, cases: Case[], weights?: number[]): { grades: GradeChance[]; ranksRisk: boolean } {
  const by = new Map<string, Case[]>();
  for (const c of cases) { const g = nexaScore(card, c.features, weights).grade; by.set(g, [...(by.get(g) ?? []), c]); }
  const grades = card.grades.map(({ grade }) => {
    const cs = by.get(grade) ?? [];
    return { grade, cases: cs.length, businesses: new Set(cs.map((c) => c.id)).size, meanPd: cs.length ? round(cs.reduce((s, c) => s + c.pd, 0) / cs.length, 4) : null };
  });
  const used = grades.filter((g) => g.meanPd !== null);
  const ranksRisk = used.every((g, i) => i === 0 || g.meanPd! >= used[i - 1]!.meanPd! - 1e-9);
  return { grades, ranksRisk };
}

const logistic = (z: number) => 1 / (1 + Math.exp(-z));

/**
 * Item weights that would best rank the simulation's default chance, keeping Nexa's own bands and points.
 * Penalised logistic regression of the chance on each item's points (more points must never mean more
 * risk); the coefficients, normalised, are the suggested weights. A suggestion for the scorecard's owners.
 */
export function suggestWeights(card: NexaCard, cases: Case[], o: { penalty?: number } = {}): number[] {
  const pen = o.penalty ?? 1;
  const X = cases.map((c) => card.items.map((it) => itemPoints(it, c.features[it.id]) / 100));
  const y = cases.map((c) => clamp(c.pd, 0, 1));
  const K = card.items.length;
  // beta[0] intercept, beta[1..K] item slopes, each held at or below zero (more points, less risk)
  const beta = new Array<number>(K + 1).fill(0);
  const mean = y.reduce((s, v) => s + v, 0) / Math.max(1, y.length);
  beta[0] = Math.log(clamp(mean, 1e-4, 1 - 1e-4) / (1 - clamp(mean, 1e-4, 1 - 1e-4)));
  for (let it = 0; it < 300; it++) {
    // one projected Newton step per coordinate block (small K: plain coordinate descent is enough)
    for (let j = 0; j <= K; j++) {
      let g = j > 0 ? pen * beta[j]! : 0, h = j > 0 ? pen : 0;
      X.forEach((x, n) => {
        const z = beta[0]! + x.reduce((s, v, k) => s + v * beta[k + 1]!, 0);
        const p = logistic(z), xj = j === 0 ? 1 : x[j - 1]!;
        g += (p - y[n]!) * xj; h += Math.max(p * (1 - p), 1e-6) * xj * xj;
      });
      beta[j] = beta[j]! - clamp(g / Math.max(h, 1e-9), -2, 2);
      if (j > 0 && beta[j]! > 0) beta[j] = 0;
    }
  }
  const slopes = beta.slice(1).map((b) => -b);
  const s = slopes.reduce((a, b) => a + b, 0);
  return s > 0 ? slopes.map((v) => round(v / s, 3)) : card.items.map((i) => i.weight);
}

/** Rank agreement between a scorecard total (higher = safer) and the default chance: 1 is perfect. */
export function rankAgreement(card: NexaCard, cases: Case[], weights?: number[]): number {
  const a = cases.map((c) => -nexaScore(card, c.features, weights).total), b = cases.map((c) => c.pd);
  const rank = (xs: number[]) => { const o = xs.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0]); const r = new Array<number>(xs.length); let i = 0; while (i < o.length) { let j = i; while (j + 1 < o.length && o[j + 1]![0] === o[i]![0]) j++; for (let k = i; k <= j; k++) r[o[k]![1]] = (i + j) / 2; i = j + 1; } return r; };
  const ra = rank(a), rb = rank(b), n = ra.length;
  const ma = ra.reduce((s, v) => s + v, 0) / n, mb = rb.reduce((s, v) => s + v, 0) / n;
  let c = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { c += (ra[i]! - ma) * (rb[i]! - mb); da += (ra[i]! - ma) ** 2; db += (rb[i]! - mb) ** 2; }
  return da && db ? round(c / Math.sqrt(da * db), 3) : 0;
}

/**
 * As real defaults arrive: each grade's chance moves from the simulation's figure towards the observed
 * default rate, with weight n / (n + k0) on the observed rate (n = cases in the grade with an outcome).
 */
export function updateGradeChances(sim: GradeChance[], observed: { grade: string; defaulted: boolean }[], o: { k0?: number } = {}): (GradeChance & { observedRate: number | null; outcomes: number; credibility: number; chance: number | null })[] {
  const k0 = o.k0 ?? 50;
  return sim.map((g) => {
    const xs = observed.filter((x) => x.grade === g.grade);
    const rate = xs.length ? xs.filter((x) => x.defaulted).length / xs.length : null;
    const z = xs.length / (xs.length + k0);
    const chance = g.meanPd === null ? rate : rate === null ? g.meanPd : z * rate + (1 - z) * g.meanPd;
    return { ...g, observedRate: rate === null ? null : round(rate, 4), outcomes: xs.length, credibility: round(z, 3), chance: chance === null ? null : round(chance, 4) };
  });
}

/** Forward figures BFM can add to Nexa's Scorecard (and early warning) as Library calculations. */
export const FORWARD_ITEMS_FOR_NEXA = [
  { libraryName: 'Forward: chance of default within 12 months', from: 'creditNow.pd12m' },
  { libraryName: 'Forward: chance of going past the limit in 13 weeks', from: 'forecast.probBeyondLimit' },
  { libraryName: 'Forward: weeks of outgoings left at the 13-week low (1 in 10)', from: 'forecast low P10 ÷ weekly outgoings' },
  { libraryName: 'Forward: money in, last two weeks against forecast', from: 'expectedVsActual.moneyIn.ratio' },
  { libraryName: 'Forward: sales fall the business can take for a year', from: 'stress.breakingPoint.salesFall' },
] as const;

// ------------------------------------------------------------------ cases from the simulation

/** Credible "what if" versions of a business, so the calibration sees the range a book will hold. */
function variant(m: Model, rng: Rng): { model: Model; loan: LoanScenario | null } {
  const u = (lo: number, hi: number) => lo + (hi - lo) * rng.next();
  const patterns = m.patterns.map((p) => (p.flow === 'debt' ? { ...p, amount: p.amount * u(0.3, 2.2) } : p.flow === 'owner' ? { ...p, amount: p.amount * u(0.4, 1.6) } : p.flow === 'committed' ? { ...p, amount: p.amount * u(0.85, 1.2) } : p));
  const model: Model = {
    ...m, patterns,
    cash0: m.cash0 * u(0.1, 2.5) + (rng.next() < 0.2 ? -m.overdraftLimit * u(0, 0.8) : 0),
    growthPerYear: m.growthPerYear + rng.normal() * 0.08,
    variableRatio: clamp(m.variableRatio * u(0.94, 1.06), 0, 0.97),
    sigmaMonth: m.sigmaMonth * u(0.7, 1.6),
    largestPayerShare: rng.next() < 0.3 ? u(0.1, 0.6) : m.largestPayerShare,
  };
  const loan = rng.next() < 0.4 ? { ...defaultLoan(m), amount: Math.round((m.baseDaily * 30 * u(0.2, 2.5)) / 1000) * 1000, tenorMonths: [12, 24, 36][Math.floor(rng.next() * 3)]! } : null;
  return { model, loan };
}

/** Each business on each date, plus credible variants, each with the simulation's 12-month default chance. */
export function buildCases(models: Model[], o: { variants?: number; credit?: CreditOptions; seed?: string } = {}): Case[] {
  const rng = new Rng(o.seed ?? 'nexa-card-cases');
  const out: Case[] = [];
  for (const m of models) {
    const items: { model: Model; loan: LoanScenario | null }[] = [{ model: m, loan: null }];
    for (let v = 0; v < (o.variants ?? 6); v++) items.push(variant(m, rng));
    for (const it of items) out.push({ id: m.id, features: scoreFeatures(it.model, it.loan), pd: creditView(it.model, it.loan, { paths: 300, ...o.credit }).pd12m });
  }
  return out;
}
