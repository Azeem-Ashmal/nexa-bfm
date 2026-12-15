/**
 * The quant techniques, proved against known truth on generated data (npm run quant).
 *
 * As in unlock.ts, the generator forks each business at a past date and draws many true futures from its true
 * process, sharing exactly the history the engine sees. Each technique is scored on what it claims:
 *
 *  1. Loan shaping by tail risk (structure.ts): the engine's best shape and amount, followed in every true
 *     future. Does it lend more than the standard 24-month level loan, and is that extra truly safe (true chance
 *     of going past the limit within the bank's 1 in 10)? Is the engine's CVaR (average shortfall in the worst
 *     10% of futures) close to the true one?
 *  3. Calibration on outcomes (survival.ts): from the proof's 12-month default cases (engine chance against the
 *     true chance, out/proof/proof.json), N outcomes are drawn as a bank would see them (default or not, at the
 *     true chance), the calibration is fitted on them and scored on held-out businesses. How many outcomes until
 *     the squashed chances are fixed?
 *  2. Regime switching (regime.ts): does "sales have dropped to a lower level" fire after a planted 25% fall,
 *     and stay quiet when nothing happened?
 *
 * Run: npm run build && node dist/quant.js  (env QUANT_DRAWS, QUANT_PATHS, QUANT_VARIANTS, QUANT_CUTS, QUANT_PART)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Rng } from './engine/rng.js';
import { applyRecalibration, fitRecalibration } from './engine/survival.js';
import { calibrateChance, fitChanceCurve } from './engine/chance.js';
import { addDays, addMonths, fromDay, lastDayOfMonth, monthOfDay, toDay } from './engine/dates.js';
import { buildModel } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn, expectedVsActual } from './engine/ae.js';
import { BAND_K } from './engine/simulate.js';
import { termMonths } from './engine/loan.js';
import { defaultLoan, NO_LEVERS, type LoanScenario } from './engine/scenario.js';
import { structureLoan, type ShapeResult } from './engine/structure.js';
import { fitRegimes, regimeNow } from './engine/regime.js';
import { weeklyMoneyInAdjusted } from './engine/quantview.js';
import { build, SPECS, type Variant } from './data/generate.js';
import { loanCum, SCRIPTED_UNTIL, truePath, type TruePath } from './unlock.js';

const DRAWS = Number(process.env.QUANT_DRAWS ?? 100);
const PATHS = Number(process.env.QUANT_PATHS ?? 500);
const VARIANTS: Variant[] = (process.env.QUANT_VARIANTS?.split(',') as Variant[] | undefined) ?? ['base', 'fatTails', 'randomWalk', 'recentBreak', 'payerLoss'];
const CUTS = (process.env.QUANT_CUTS ?? '2025-12-01,2026-06-01,2026-12-01').split(',');
const PART = process.env.QUANT_PART ?? 'all';
const CASH_CUTS = [0, 0.5, 0.9];
const LIMIT_CHANCE = 0.1;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const DETREND = process.env.QUANT_DETREND === '1';

/** Takes out a straight-line trend (least squares over the observed weeks), so a slow slide is not read as a lower state. */
export function detrend(y: number[]): number[] {
  const pts = y.map((v, i) => [i, v] as const).filter(([, v]) => Number.isFinite(v));
  const n = pts.length, mx = pts.reduce((s, [x]) => s + x, 0) / n, my = pts.reduce((s, [, v]) => s + v, 0) / n;
  const b = pts.reduce((s, [x, v]) => s + (x - mx) * (v - my), 0) / Math.max(1e-9, pts.reduce((s, [x]) => s + (x - mx) ** 2, 0));
  return y.map((v, i) => v - b * (i - mx));
}

/** True chance of going past the limit, and the true CVaR of the shortfall (worst 10% of true futures). */
function truthAt(truths: TruePath[], lc: Float64Array, n: number, shift: number, limit: number): { chance: number; cvar: number } {
  const worst = truths.map((t) => {
    let g = Infinity;
    for (let i = 0; i < n; i++) g = Math.min(g, t.bal[i]! - shift + lc[i]! - limit);
    return g;
  }).sort((a, b) => a - b);
  const k = Math.max(1, Math.round(0.1 * worst.length));
  let tail = 0;
  for (let i = 0; i < k; i++) tail += Math.max(0, -worst[i]!);
  return { chance: worst.filter((g) => g < 0).length / worst.length, cvar: tail / k };
}

interface StructureCase {
  variant: Variant; id: string; cutoff: string; cashCut: number;
  standard: { amount: number; trueChance: number | null; engineCvar: number; trueCvar: number | null };
  best: { shape: string; amount: number; trueChance: number | null; engineCvar: number; trueCvar: number | null };
}

function structureCases(spec: (typeof SPECS)[number], variant: Variant, cutoffIso: string): StructureCase[] {
  const cutoff = toDay(cutoffIso);
  const months = termMonths({ tenorMonths: 48 } as LoanScenario);
  const END = fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), months)));
  const fork = (seed: string) => build(spec, { fork: { from: cutoff, seed }, variant, end: END, asOf: END });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm' });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return [];
  const bandK = BAND_K.glm * pos.dataQuality.bandWidening;
  const truths: TruePath[] = [];
  for (let k = 0; k < DRAWS; k++) truths.push(truePath(k === 0 ? first : fork(String(k)), cutoff, toDay(END) + 1));
  const limit = -m.overdraftLimit;
  const template: LoanScenario = { ...defaultLoan(m), startDate: addDays(fromDay(cutoff), 14) };
  const out: StructureCase[] = [];
  for (const cashCut of CASH_CUTS) {
    const shift = cashCut * Math.max(0, m.cash0);
    const mc = { ...m, cash0: m.cash0 - shift };
    const s = structureLoan(mc, template, { paths: PATHS, bandK });
    const check = (r: ShapeResult) => {
      if (r.amount <= 0) return { chance: null, cvar: null };
      const term = termMonths({ tenorMonths: r.tenorMonths } as LoanScenario);
      const n = toDay(fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), term - 1)))) + 1 - cutoff;
      const t = truthAt(truths, loanCum({ ...template, amount: r.amount, tenorMonths: r.tenorMonths, instalments: r.instalments }, cutoff, n), n, shift, limit);
      return { chance: r3(t.chance), cvar: Math.round(t.cvar) };
    };
    const a = check(s.standard), b = check(s.best);
    out.push({
      variant, id: spec.id, cutoff: cutoffIso, cashCut,
      standard: { amount: s.standard.amount, trueChance: a.chance, engineCvar: s.standard.cvar10, trueCvar: a.cvar },
      best: { shape: s.best.id, amount: s.best.amount, trueChance: b.chance, engineCvar: s.best.cvar10, trueCvar: b.cvar },
    });
  }
  return out;
}

function summariseStructure(cs: StructureCase[]) {
  const safe = (x: { amount: number; trueChance: number | null }) => x.amount > 0 && x.trueChance !== null && x.trueChance <= LIMIT_CHANCE;
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const lifted = cs.filter((c) => c.best.amount > c.standard.amount);
  const bothChecked = cs.filter((c) => c.best.trueCvar !== null);
  const cvarPairs = bothChecked.filter((c) => c.best.trueChance! > 0);
  return {
    cases: cs.length,
    standard: { sarAllowed: sum(cs.map((c) => c.standard.amount)), sarTrulySafe: sum(cs.filter((c) => safe(c.standard)).map((c) => c.standard.amount)), overLentCases: cs.filter((c) => c.standard.amount > 0 && !safe(c.standard)).length },
    best: { sarAllowed: sum(cs.map((c) => c.best.amount)), sarTrulySafe: sum(cs.filter((c) => safe(c.best)).map((c) => c.best.amount)), overLentCases: cs.filter((c) => c.best.amount > 0 && !safe(c.best)).length },
    liftedCases: lifted.length,
    liftedTrulySafe: lifted.filter((c) => safe(c.best)).length,
    sarLifted: sum(lifted.map((c) => c.best.amount - c.standard.amount)),
    sarLiftedTrulySafe: sum(lifted.filter((c) => safe(c.best)).map((c) => c.best.amount - c.standard.amount)),
    shapesChosen: Object.fromEntries([...new Set(lifted.map((c) => c.best.shape))].map((s) => [s, lifted.filter((c) => c.best.shape === s).length])),
    cvar: {
      casesWithTrueTail: cvarPairs.length,
      meanEngine: Math.round(sum(cvarPairs.map((c) => c.best.engineCvar)) / Math.max(1, cvarPairs.length)),
      meanTrue: Math.round(sum(cvarPairs.map((c) => c.best.trueCvar!)) / Math.max(1, cvarPairs.length)),
    },
  };
}

/** Regime: P(lower sales state now) after a planted fall, against the same business with no fall. */
function regimeCase(spec: (typeof SPECS)[number], variant: Variant, cutoffIso: string) {
  const cutoff = toDay(cutoffIso);
  const data = asKnownOn(build(spec, { fork: { from: cutoff, seed: '0' }, variant, end: cutoffIso, asOf: cutoffIso }), cutoff);
  const m = buildModel(data, cutoff, { method: 'glm' });
  const raw = weeklyMoneyInAdjusted(m, 78).map((x) => Math.log(Math.max(1, x)));
  const y = DETREND ? detrend(raw) : raw;
  const ae = expectedVsActual(data, cutoff, { bandK: 1 });
  const fit = fitRegimes(y, { criterion: 'hq' });
  if (!fit) return null;
  const now = regimeNow(fit);
  return { variant, id: spec.id, cutoff: cutoffIso, aeShortfall: ae?.moneyIn.ratio != null ? r3(1 - ae.moneyIn.ratio) : 0, pLow: r3(now.pLowState), pDeclining: r3(now.pDeclining), oneState: fit.oneState, planted: variant === 'recentBreak' };
}

function auc(pos: number[], neg: number[]): number {
  let s = 0;
  for (const p of pos) for (const q of neg) s += p > q ? 1 : p === q ? 0.5 : 0;
  return pos.length && neg.length ? r3(s / (pos.length * neg.length)) : NaN;
}

/** Calibration against the number of outcomes a bank has seen, on held-out cases. */
function calibrationCurve() {
  if (!existsSync('out/proof/proof.json')) return { skipped: 'run npm run proof first' };
  const proof = JSON.parse(readFileSync('out/proof/proof.json', 'utf8')) as { pds: { variant: string; id: string; cutoff: string; rows: { truth: number; engine: number }[] }[] };
  const cases = proof.pds.map((c) => c.rows.map((r) => ({ key: `${c.id}`, stated: r.engine, truth: r.truth }))).flat();
  const ids = [...new Set(cases.map((c) => c.key))];
  const rng = new Rng('quant|calibration');
  const out: { outcomes: number; raw: number; logistic: number; isotonic: number }[] = [];
  for (const N of [25, 50, 100, 200, 500, 1000, 2000]) {
    let raw = 0, lg = 0, iso = 0, runs = 0;
    for (let rep = 0; rep < 40; rep++) {
      // hold out two businesses: the curve must work on businesses it never saw
      const held = new Set([ids[rng.int(ids.length)]!, ids[rng.int(ids.length)]!]);
      const train = cases.filter((c) => !held.has(c.key)), test = cases.filter((c) => held.has(c.key));
      if (!train.length || !test.length) continue;
      const draws = Array.from({ length: N }, () => { const c = train[rng.int(train.length)]!; return { stated: c.stated, y: (rng.next() < c.truth ? 1 : 0) as 0 | 1 }; });
      const r = fitRecalibration(draws.map((d) => d.stated), draws.map((d) => d.y));
      const curve = fitChanceCurve(draws.map((d) => ({ stated: d.stated, observed: d.y })), 'quant');
      for (const c of test) {
        raw += Math.abs(c.stated - c.truth); lg += Math.abs(applyRecalibration(c.stated, r) - c.truth); iso += Math.abs(calibrateChance(c.stated, curve) - c.truth);
      }
      runs += test.length;
    }
    out.push({ outcomes: N, raw: r3(raw / runs), logistic: r3(lg / runs), isotonic: r3(iso / runs) });
  }
  return { pairs: cases.length, businesses: ids.length, meanAbsError: out };
}

function main(): void {
  const t0 = Date.now();
  const out: Record<string, unknown> = { draws: DRAWS, paths: PATHS };
  if (PART === 'all' || PART === 'regime') {
    const rs = [];
    for (const variant of ['base', 'recentBreak'] as Variant[]) for (const spec of SPECS) for (const c of ['2025-09-01', '2025-12-01', '2026-03-01', '2026-06-01', '2026-09-01', '2026-12-01']) {
      if (SCRIPTED_UNTIL[spec.id] && c < SCRIPTED_UNTIL[spec.id]!) continue;
      const r = regimeCase(spec, variant, c);
      if (r) rs.push(r);
    }
    const pos = rs.filter((r) => r.planted), neg = rs.filter((r) => !r.planted);
    out.regime = {
      cases: rs.length,
      aucLowState: auc(pos.map((r) => r.pLow), neg.map((r) => r.pLow)),
      aucExistingWarning: auc(pos.map((r) => r.aeShortfall), neg.map((r) => r.aeShortfall)),
      firesAfterFall: `${pos.filter((r) => r.pLow > 0.7).length} of ${pos.length}`,
      falseAlarms: `${neg.filter((r) => r.pLow > 0.7).length} of ${neg.length}`,
      byCase: rs,
    };
    console.log('regime', JSON.stringify({ ...(out.regime as object), byCase: undefined }));
  }
  if (PART === 'all' || PART === 'calibration') {
    out.calibration = calibrationCurve();
    console.log('calibration', JSON.stringify(out.calibration));
  }
  if (PART === 'all' || PART === 'structure') {
    const cs: StructureCase[] = [];
    for (const variant of VARIANTS) {
      for (const spec of SPECS) {
        if (variant === 'payerLoss' && !(spec.payers?.length)) continue;
        for (const c of CUTS) if (!SCRIPTED_UNTIL[spec.id] || c >= SCRIPTED_UNTIL[spec.id]!) cs.push(...structureCases(spec, variant, c));
        process.stdout.write(`${variant} ${spec.id} (${Math.round((Date.now() - t0) / 1000)} s)\n`);
      }
    }
    out.structure = { summary: summariseStructure(cs), byVariant: Object.fromEntries(VARIANTS.map((v) => [v, summariseStructure(cs.filter((c) => c.variant === v))])), cases: cs };
    console.log('structure', JSON.stringify((out.structure as { summary: unknown }).summary, null, 1));
  }
  mkdirSync('out/quant', { recursive: true });
  writeFileSync(`out/quant/quant-${PART}.json`, JSON.stringify(out));
  console.log(`quant: ${Math.round((Date.now() - t0) / 1000)} s`);
}

if (process.argv[1]?.endsWith('quant.js')) main();
void NO_LEVERS;
