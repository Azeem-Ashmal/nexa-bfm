/**
 * Lending left on the table: the engine's largest safe loan against the true one.
 *
 * BFM's end goal is to unlock lending that banks hold back because a business does not pass the checks yet.
 * Two errors matter to that goal, and they pull opposite ways:
 *  - lending left on the table: the business could safely carry more than the engine allows;
 *  - lending that should not have been made: the engine allows more than the business can carry.
 * On generated data both can be measured exactly. The generator forks at a past date and draws many true futures
 * of the same business (as in proof.ts). A working-capital loan is added to each true future day by day, and the
 * true chance that the balance goes past the overdraft limit during the term is counted. The largest amount whose
 * true chance stays within the bank's 1 in 10 is the true safe loan. The engine's safe loan uses the same rule on
 * its own simulated futures (loan.ts `maxSafeLoan`, cash part).
 *
 * Three ways to shape a loan are tested, as a path to "ready": 24 months, 48 months, and 24 months with owner
 * drawings cut by 30%.
 *
 * Run: npm run build && node dist/unlock.js  (env UNLOCK_DRAWS, UNLOCK_PATHS, UNLOCK_MODEL, UNLOCK_BANDK)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { addMonths, fromDay, lastDayOfMonth, monthOfDay, toDay, firstDayOfMonth, addDays } from './engine/dates.js';
import { History } from './engine/history.js';
import { buildModel, type ModelOptions } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn } from './engine/ae.js';
import { BAND_K } from './engine/simulate.js';
import { longRun } from './engine/longrun.js';
import { termMonths, TURNOVER_CAP_SHARE } from './engine/loan.js';
import { salesPerDay } from './engine/model.js';
import { defaultLoan, instalment, NO_LEVERS, type LoanScenario, type Levers } from './engine/scenario.js';
import { pathToReady } from './engine/ready.js';
import { build, SPECS, type Variant } from './data/generate.js';
import type { CustomerData } from './engine/types.js';

const DRAWS = Number(process.env.UNLOCK_DRAWS ?? 150);
const PATHS = Number(process.env.UNLOCK_PATHS ?? 800);
const MODEL_OPTS = JSON.parse(process.env.UNLOCK_MODEL ?? '{}') as ModelOptions;
const BANDK = process.env.UNLOCK_BANDK ? Number(process.env.UNLOCK_BANDK) : null;
const VARIANTS: Variant[] = (process.env.UNLOCK_VARIANTS?.split(',') as Variant[] | undefined) ?? ['base', 'fatTails', 'randomWalk', 'recentBreak', 'payerLoss'];
const CUTS = (process.env.UNLOCK_CUTS ?? '2025-12-01,2026-06-01,2026-12-01').split(',');
/**
 * The distributor's sample has a new loan paid out in September 2026 and an owner injection in November, written
 * into the generator by hand. A forecast made before them cannot know of them, and taking the loan's money out of
 * the truth while its instalments stay in would make the truth unfairly bad, so its cut-offs start after them.
 */
export const SCRIPTED_UNTIL: Record<string, string> = { distributor: '2026-11-11' };
const OUT = process.env.UNLOCK_OUT ?? 'out/unlock/unlock.json';
const STEPS = 30;
/** Loans up to this share of a year's sales: past the turnover cap, so the cash path, not the cap, sets the limit. */
const GRID_SHARE = 0.6;
/** The opening balance cut by these shares of itself, so cash-rich businesses also face the question. */
const CASH_CUTS = [0, 0.5, 0.9];
const LIMIT_CHANCE = 0.1;
const DRAWINGS_CUT = 0.3;

interface Shape { id: string; tenor: number; levers: Levers }
const SHAPES: Shape[] = [
  { id: '24m', tenor: 24, levers: NO_LEVERS },
  { id: '48m', tenor: 48, levers: NO_LEVERS },
  { id: '24m+drawings', tenor: 24, levers: { ...NO_LEVERS, drawingsCutPct: DRAWINGS_CUT } },
];

export function from(d: CustomerData, day: number): CustomerData {
  return { ...d, lines: d.lines.filter((l) => toDay(l.date) >= day), periods: d.periods.filter((p) => toDay(p.to) >= day) };
}

/** One true future, day by day from the cut-off: balance less money that is not trading, and owner drawings. */
export interface TruePath { bal: Float64Array; ownerCum: Float64Array; variableCum: Float64Array; otherCum: Float64Array }
export function truePath(full: CustomerData, cutoff: number, end: number): TruePath {
  const t = new History(from(full, cutoff - 1), end);
  const n = end - cutoff;
  const bal = new Float64Array(n), ownerCum = new Float64Array(n), variableCum = new Float64Array(n), otherCum = new Float64Array(n);
  let nonOp = 0, own = 0, vr = 0, ot = 0;
  for (let i = 0; i < n; i++) {
    const d = cutoff + i;
    nonOp += t.total('nonOperatingIn', d, d + 1);
    own += t.total('owner', d, d + 1);
    vr += t.total('variable', d, d + 1);
    ot += t.total('other', d, d + 1);
    bal[i] = t.balanceOn(d) - nonOp;
    ownerCum[i] = own; variableCum[i] = vr; otherCum[i] = ot;
  }
  return { bal, ownerCum, variableCum, otherCum };
}

/** True chance of going past the limit during the term, with a loan and the owner's changes made in each true future. */
export function trueChance(truths: TruePath[], lc: Float64Array, n: number, shift: number, limit: number, lv: Levers): number {
  let bad = 0;
  for (const t of truths) {
    for (let i = 0; i < n; i++) {
      const b = t.bal[i]! - shift + lc[i]! + lv.drawingsCutPct * t.ownerCum[i]! + lv.supplierCostCutPct * t.variableCum[i]! + lv.otherCostCutPct * t.otherCum[i]!;
      if (b < limit) { bad++; break; }
    }
  }
  return bad / truths.length;
}

/** Cumulative loan cash by day offset: money in at the start, each instalment out. Same timing as simulate.ts. */
export function loanCum(l: LoanScenario, cutoff: number, n: number): Float64Array {
  const out = new Float64Array(n);
  if (l.amount <= 0) return out;
  const start = toDay(l.startDate);
  const pay = instalment(l);
  const days: number[] = [];
  let mk = addMonths(monthOfDay(start), 1);
  for (let k = 0; k < l.tenorMonths; k++) {
    days.push(firstDayOfMonth(mk) + Math.min(l.instalmentDay, lastDayOfMonth(mk) - firstDayOfMonth(mk) + 1) - 1);
    mk = addMonths(mk, 1);
  }
  const delta = new Float64Array(n);
  if (start - cutoff >= 0 && start - cutoff < n) delta[start - cutoff]! += l.amount * (1 - l.feePct);
  days.forEach((d, k) => { if (d - cutoff >= 0 && d - cutoff < n) delta[d - cutoff]! -= l.instalments?.[k] ?? pay; });
  let s = 0;
  for (let i = 0; i < n; i++) { s += delta[i]!; out[i] = s; }
  return out;
}

interface Row { amount: number; engine: number; truth: number }
interface CaseOut { variant: Variant; id: string; cutoff: string; cap: number; cashCut: number; shape: string; rows: Row[] }

function runCase(spec: (typeof SPECS)[number], variant: Variant, cutoffIso: string): CaseOut[] {
  const cutoff = toDay(cutoffIso);
  const tenorMax = Math.max(...SHAPES.map((s) => s.tenor));
  const months = termMonths({ tenorMonths: tenorMax } as LoanScenario);
  const END = fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), months)));
  const fork = (seed: string) => build(spec, { fork: { from: cutoff, seed }, variant, end: END, asOf: END });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm', ...MODEL_OPTS });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return [];
  const bandK = BANDK ?? BAND_K.glm * pos.dataQuality.bandWidening;
  const cap = Math.floor((salesPerDay(m) * 365 * TURNOVER_CAP_SHARE) / 5000) * 5000;
  const top = salesPerDay(m) * 365 * GRID_SHARE;
  if (!(top > 0)) return [];

  const truths: TruePath[] = [];
  for (let k = 0; k < DRAWS; k++) truths.push(truePath(k === 0 ? first : fork(String(k)), cutoff, toDay(END) + 1));
  const limit = -m.overdraftLimit;
  const out: CaseOut[] = [];
  for (const cashCut of CASH_CUTS) {
    const shift = cashCut * Math.max(0, m.cash0);
    const mc = { ...m, cash0: m.cash0 - shift };
    for (const shape of SHAPES) {
      const term = termMonths({ tenorMonths: shape.tenor } as LoanScenario);
      const n = toDay(fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), term - 1)))) + 1 - cutoff;
      const rows: Row[] = [];
      for (let s = 0; s <= STEPS; s++) {
        const amount = Math.round((top * s) / STEPS);
        const loan: LoanScenario = { ...defaultLoan(m), amount, tenorMonths: shape.tenor, startDate: addDays(fromDay(cutoff), 14) };
        const eng = longRun(mc, term, { paths: PATHS, bandK, levers: shape.levers, loan }).probBeyondLimit;
        rows.push({ amount, engine: eng, truth: trueChance(truths, loanCum(loan, cutoff, n), n, shift, limit, shape.levers) });
      }
      out.push({ variant, id: spec.id, cutoff: cutoffIso, cap, cashCut, shape: shape.id, rows });
    }
  }
  return out;
}

/**
 * The path to ready, against the truth: the engine's path (ready.ts) is followed in every true future, with its
 * changes and its seasonal schedule, at the amount it says becomes safe. Rent paid monthly and a moved instalment
 * day cannot be replayed on a true future, so a path using them is counted but not checked.
 */
interface PathOut {
  variant: Variant; id: string; cutoff: string; cashCut: number; status: string; target: number;
  now: number; reach: number; steps: string[]; seasonal: boolean; checked: boolean;
  /** True chance of going past the limit at the amount allowed now (no changes), and at the end of the path. */
  truthNow: number | null; truthReach: number | null;
}

function runPath(spec: (typeof SPECS)[number], variant: Variant, cutoffIso: string): PathOut[] {
  const cutoff = toDay(cutoffIso);
  const END = fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), termMonths({ tenorMonths: 24 } as LoanScenario))));
  const fork = (seed: string) => build(spec, { fork: { from: cutoff, seed }, variant, end: END, asOf: END });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm', ...MODEL_OPTS });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return [];
  const bandK = BANDK ?? BAND_K.glm * pos.dataQuality.bandWidening;
  const truths: TruePath[] = [];
  for (let k = 0; k < DRAWS; k++) truths.push(truePath(k === 0 ? first : fork(String(k)), cutoff, toDay(END) + 1));
  const limit = -m.overdraftLimit;
  const template: LoanScenario = { ...defaultLoan(m), startDate: addDays(fromDay(cutoff), 14) };
  const n = toDay(END) + 1 - cutoff;
  const out: PathOut[] = [];
  for (const cashCut of CASH_CUTS) {
    const shift = cashCut * Math.max(0, m.cash0);
    const mc = { ...m, cash0: m.cash0 - shift };
    const p = pathToReady(mc, pos, { paths: PATHS, bandK, loanTemplate: template });
    const checked = !p.levers.rentMonthly && !p.levers.instalmentDay;
    const at = (amount: number, lv: Levers, instalments?: number[]) => amount > 0
      ? trueChance(truths, loanCum({ ...template, amount, instalments }, cutoff, n), n, shift, limit, lv) : null;
    out.push({
      variant, id: spec.id, cutoff: cutoffIso, cashCut, status: p.status, target: p.target.amount,
      now: p.now.amount, reach: p.reach, steps: p.steps.map((x) => x.id), seasonal: p.seasonal !== null, checked,
      truthNow: at(p.now.amount, NO_LEVERS),
      truthReach: checked && p.reach > p.now.amount ? at(p.reach, p.levers, p.seasonal?.instalments) : null,
    });
  }
  return out;
}

export function summarisePaths(ps: PathOut[]) {
  const lifted = ps.filter((p) => p.reach > p.now && p.checked && p.truthReach !== null);
  const safe = lifted.filter((p) => p.truthReach! <= LIMIT_CHANCE);
  const approvedNow = ps.filter((p) => p.truthNow !== null);
  return {
    cases: ps.length, withPath: ps.filter((p) => p.reach > p.now).length, unchecked: ps.filter((p) => p.reach > p.now && !p.checked).length,
    sarLifted: lifted.reduce((s, p) => s + p.reach - p.now, 0), sarLiftedTrulySafe: safe.reduce((s, p) => s + p.reach - p.now, 0),
    liftedCases: lifted.length, liftedTrulySafe: safe.length,
    withSeasonal: lifted.filter((p) => p.seasonal).length, seasonalTrulySafe: safe.filter((p) => p.seasonal).length,
    approvedNowTrulySafe: `${approvedNow.filter((p) => p.truthNow! <= LIMIT_CHANCE).length} of ${approvedNow.length}`,
  };
}

/** Largest amount on the grid whose chance stays within the bank's limit (and every smaller amount too). */
export function safeMax(rows: Row[], pick: (r: Row) => number): number {
  let best = 0;
  for (const r of rows) { if (pick(r) <= LIMIT_CHANCE) best = r.amount; else break; }
  return best;
}

/**
 * Within the bank's own cap (a fifth of a year's sales, as loan.ts): the true safe loan, the engine's, lending
 * left on the table (true above engine) and lending that should not have been made (engine above true), by world
 * and loan shape.
 */
export function summarise(cases: CaseOut[]) {
  const out: Record<string, Record<string, number>> = {};
  for (const c of cases) {
    const e = Math.min(c.cap, safeMax(c.rows, (r) => r.engine)), t = Math.min(c.cap, safeMax(c.rows, (r) => r.truth));
    for (const k of [`${c.variant} ${c.shape}`, `all ${c.shape}`]) {
      const a = (out[k] ??= { cases: 0, trueSafe: 0, engineSafe: 0, leftOnTable: 0, overLent: 0, wronglyNoRoom: 0, wronglyApproved: 0 });
      a.cases!++; a.trueSafe! += t; a.engineSafe! += e;
      a.leftOnTable! += Math.max(0, t - e); a.overLent! += Math.max(0, e - t);
      if (e === 0 && t > 0) a.wronglyNoRoom!++;
      if (e > 0 && t === 0) a.wronglyApproved!++;
    }
  }
  for (const a of Object.values(out)) {
    a.leftShare = Math.round((1000 * a.leftOnTable!) / Math.max(1, a.trueSafe!)) / 1000;
    a.overShare = Math.round((1000 * a.overLent!) / Math.max(1, a.trueSafe!)) / 1000;
  }
  return out;
}

function mainPath(): void {
  const t0 = Date.now();
  const ps: PathOut[] = [];
  for (const variant of VARIANTS) {
    for (const spec of SPECS) {
      if (variant === 'payerLoss' && !(spec.payers?.length)) continue;
      for (const c of CUTS) if (!SCRIPTED_UNTIL[spec.id] || c >= SCRIPTED_UNTIL[spec.id]!) ps.push(...runPath(spec, variant, c));
      process.stdout.write(`${variant} ${spec.id} (${Math.round((Date.now() - t0) / 1000)} s)\n`);
    }
  }
  const summary = summarisePaths(ps);
  mkdirSync(OUT.replace(/\/[^/]+$/, ''), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ draws: DRAWS, paths: PATHS, summary, cases: ps }));
  console.log(JSON.stringify(summary, null, 1));
}

function main(): void {
  if (process.env.UNLOCK_MODE === 'path') return mainPath();
  const t0 = Date.now();
  const cases: CaseOut[] = [];
  for (const variant of VARIANTS) {
    for (const spec of SPECS) {
      if (variant === 'payerLoss' && !(spec.payers?.length)) continue;
      for (const c of CUTS) if (!SCRIPTED_UNTIL[spec.id] || c >= SCRIPTED_UNTIL[spec.id]!) cases.push(...runCase(spec, variant, c));
      process.stdout.write(`${variant} ${spec.id} (${Math.round((Date.now() - t0) / 1000)} s)\n`);
    }
  }
  mkdirSync(OUT.replace(/\/[^/]+$/, ''), { recursive: true });
  const summary = summarise(cases);
  writeFileSync(OUT, JSON.stringify({ draws: DRAWS, paths: PATHS, model: MODEL_OPTS, bandK: BANDK, summary, cases }));
  for (const [k, a] of Object.entries(summary).filter(([k]) => k.startsWith('all '))) {
    const m = (x: number) => `SAR ${(x / 1e6).toFixed(1)}m`;
    console.log(`${k}: truly safe ${m(a.trueSafe!)}, engine allows ${m(a.engineSafe!)}, left on the table ${m(a.leftOnTable!)} (${Math.round(100 * a.leftShare!)}%), over-lent ${m(a.overLent!)} (${Math.round(100 * a.overShare!)}%), wrongly "no room" ${a.wronglyNoRoom} of ${a.cases}, wrongly approved ${a.wronglyApproved}`);
  }
  console.log(`unlock: ${cases.length} cases, ${Math.round((Date.now() - t0) / 1000)} s`);
}

if (process.argv[1]?.endsWith('unlock.js')) main();
