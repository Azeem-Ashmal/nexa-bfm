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
import { classify, FLOW_KEYS, History, type FlowKey } from './engine/history.js';
import { buildModel, type ModelOptions } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn } from './engine/ae.js';
import { BAND_K } from './engine/simulate.js';
import { longRun } from './engine/longrun.js';
import { DEBT_COVER_FLOOR, termMonths, TURNOVER_CAP_SHARE } from './engine/loan.js';
import { salesPerDay } from './engine/model.js';
import { defaultLoan, instalment, isPayroll, isRent, isUtilities, loanCashIn, NO_LEVERS, type LoanScenario, type Levers } from './engine/scenario.js';
import { scheduledPayments } from './engine/simulate.js';
import { sameParty } from './engine/schedule.js';
import { pathToReady } from './engine/ready.js';
import { build, SPECS, type Variant } from './data/generate.js';
import type { CustomerData, StatementLine } from './engine/types.js';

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

/** Cumulative loan cash by day offset: whatever is kept at the start, each instalment out. Same timing as simulate.ts. */
export function loanCum(l: LoanScenario, cutoff: number, n: number, payoff = 0): Float64Array {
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
  if (start - cutoff >= 0 && start - cutoff < n) delta[start - cutoff]! += loanCashIn(l, payoff);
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
 * changes, its loan shape (term, grace, instalment day, any refinance, any seasonal schedule) and at the amount it
 * says becomes safe. Both of the bank's rules are checked on the truth: the chance of going past the limit over
 * the term, and debt cover in the weakest rolling year (the median over true futures, as the engine reads its own).
 * Rent paid monthly, and existing instalments moved to another day, cannot be replayed on a true future, so a path
 * using them is counted but not checked.
 */
interface PathOut {
  variant: Variant; id: string; cutoff: string; cashCut: number; status: string; target: number;
  now: number; reach: number; steps: string[]; seasonal: boolean; checked: boolean; alsoLends: number; followThrough: number;
  /** True chance of going past the limit at the amount allowed now (no changes), and at the end of the path. */
  truthNow: number | null; truthReach: number | null;
  /** True debt cover in the weakest year at the end of the path, and at today's amount (null: no debt in the term). */
  coverReach: number | null; coverNow: number | null;
  ceiling: number | null; ceilingBy: string | null;
}

/** One true future with every flow it needs to replay any change on the menu. */
interface TrueFlows {
  bal: Float64Array;
  cum: Record<FlowKey, Float64Array>;
  payroll: Float64Array; utilities: Float64Array; rent: Float64Array;
  /** Debt paid per lender, cumulative. */
  debtBy: Map<string, Float64Array>;
}
export function trueFlows(full: CustomerData, cutoff: number, end: number): TrueFlows {
  const t = new History(from(full, cutoff - 1), end);
  const n = end - cutoff;
  const mk = () => new Float64Array(n);
  const cum = Object.fromEntries(FLOW_KEYS.map((k) => [k, mk()])) as Record<FlowKey, Float64Array>;
  const payroll = mk(), utilities = mk(), rent = mk(), bal = mk();
  const debtBy = new Map<string, Float64Array>();
  const run = Object.fromEntries(FLOW_KEYS.map((k) => [k, 0])) as Record<FlowKey, number>;
  let pr = 0, ut = 0, re = 0;
  const lines = t.linesBetween(cutoff, end);
  const perDay = new Map<number, StatementLine[]>();
  for (const l of lines) { const d = toDay(l.date); (perDay.get(d) ?? perDay.set(d, []).get(d)!).push(l); }
  const debtRun = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const d = cutoff + i;
    for (const l of perDay.get(d) ?? []) {
      const f = classify(l);
      if (f === 'excluded' || f === 'ownTransfer') continue;
      run[f] += l.moneyIn > 0 ? l.moneyIn : l.moneyOut;
      if (f === 'committed' && l.moneyOut > 0) {
        if (isPayroll(l.label, l.counterparty)) pr += l.moneyOut;
        else if (isRent(l.label, l.counterparty)) re += l.moneyOut;
        else if (isUtilities(l.label, l.counterparty)) ut += l.moneyOut;
      }
      if (f === 'debt' && l.moneyOut > 0) {
        const k = l.counterparty;
        debtRun.set(k, (debtRun.get(k) ?? 0) + l.moneyOut);
        if (!debtBy.has(k)) debtBy.set(k, mk());
      }
    }
    for (const k of FLOW_KEYS) cum[k][i] = run[k];
    payroll[i] = pr; utilities[i] = ut; rent[i] = re;
    for (const [k, arr] of debtBy) arr[i] = debtRun.get(k) ?? 0;
    bal[i] = t.balanceOn(d) - run.nonOperatingIn;
  }
  return { bal, cum, payroll, utilities, rent, debtBy };
}

/** What the path's changes add to the balance by day i (cumulative), and to cash from trading. */
export function changeCum(t: TrueFlows, i: number, lv: Levers, vatRate: number): { cash: number; trading: number } {
  const p = lv.priceRisePct ?? 0, eps = lv.priceElasticity ?? 0;
  const rev = p ? (1 + p) * Math.max(0, 1 - eps * p) : 1;
  const trading = (rev - 1) * t.cum.inflow[i]! * (1 - vatRate)
    + (1 - (1 - lv.supplierCostCutPct) * (1 - eps * p)) * t.cum.variable[i]!
    + lv.otherCostCutPct * t.cum.other[i]!
    + (lv.payrollCutPct ?? 0) * t.payroll[i]! + (lv.utilitiesCutPct ?? 0) * t.utilities[i]! + (lv.rentCutPct ?? 0) * t.rent[i]!
    - (lv.extraWeeklyCost ?? 0) * ((i + 1) / 7);
  return { trading, cash: trading + lv.drawingsCutPct * t.cum.owner[i]! + (lv.cashReleased ?? 0) };
}

function scaled(l: LoanScenario, amount: number): LoanScenario {
  return l.instalments && l.amount > 0 ? { ...l, amount, instalments: l.instalments.map((x) => (x * amount) / l.amount) } : { ...l, amount, instalments: undefined };
}

function runPath(spec: (typeof SPECS)[number], variant: Variant, cutoffIso: string): PathOut[] {
  const cutoff = toDay(cutoffIso);
  // long enough for the longest term on the menu, with grace: the engine's horizon is capped at 60 months
  const END = fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), 60)));
  const fork = (seed: string) => build(spec, { fork: { from: cutoff, seed }, variant, end: END, asOf: END });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm', ...MODEL_OPTS });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return [];
  const bandK = BANDK ?? BAND_K.glm * pos.dataQuality.bandWidening;
  const truths: TrueFlows[] = [];
  for (let k = 0; k < DRAWS; k++) truths.push(trueFlows(k === 0 ? first : fork(String(k)), cutoff, toDay(END) + 1));
  const limit = -m.overdraftLimit;
  const template: LoanScenario = { ...defaultLoan(m), startDate: addDays(fromDay(cutoff), 14) };
  const out: PathOut[] = [];
  for (const cashCut of CASH_CUTS) {
    const shift = cashCut * Math.max(0, m.cash0);
    const mc = { ...m, cash0: m.cash0 - shift };
    const p = pathToReady(mc, pos, { paths: PATHS, bandK, loanTemplate: template, detail: false });
    const existingMoved = p.levers.instalmentDay > 0 && m.patterns.some((x) => x.flow === 'debt' && x.source === 'statements');
    const checked = !p.levers.rentMonthly && !existingMoved;
    const term = termMonths(p.loan);
    const n = toDay(fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), term - 1)))) + 1 - cutoff;
    // the existing debt a refinance pays off: its lines stop from the start day (added back below)
    const refi = p.payoff > 0 ? p.loan.refinanceLenders : [];
    const startI = toDay(p.loan.startDate) - cutoff;
    const refiCum = (t: TrueFlows, i: number) => i < startI ? 0 : refi.reduce((s, name) => {
      for (const [k, arr] of t.debtBy) if (sameParty(k, name)) s += arr[i]! - (startI > 0 ? arr[startI - 1]! : 0);
      return s;
    }, 0);
    const chanceAt = (amount: number, lv: Levers, loan: LoanScenario, payoff: number) => {
      const lc = loanCum(scaled(loan, payoff + amount), cutoff, n, payoff);
      let bad = 0;
      for (const t of truths) {
        for (let i = 0; i < n; i++) {
          const b = t.bal[i]! - shift + lc[i]! + changeCum(t, i, lv, m.vat.effectiveRate).cash + refiCum(t, i);
          if (b < limit) { bad++; break; }
        }
      }
      return bad / truths.length;
    };
    // true debt cover: each rolling year of the term, cash from trading over debt paid (statement debt less what
    // was refinanced, the new loan, and debt seen only on the credit report), median over true futures, weakest year
    const coverAt = (amount: number, lv: Levers, loan: LoanScenario, payoff: number): number | null => {
      const l = scaled(loan, payoff + amount);
      const ic = instalmentCum(l, cutoff, n);
      const months = Array.from({ length: term }, (_, k) => {
        const mk = addMonths(monthOfDay(cutoff), k);
        return Math.min(n, toDay(fromDay(lastDayOfMonth(mk))) + 1 - cutoff);
      });
      const bureau = scheduledPayments(m, cutoff, cutoff + n, null).filter((x) => x.flow === 'debt' && x.source === 'bureau' && !refi.some((r) => sameParty(r, x.counterparty)));
      const bureauCum = new Float64Array(n);
      for (const x of bureau) bureauCum[x.day - cutoff]! += x.amount;
      for (let i = 1; i < n; i++) bureauCum[i]! += bureauCum[i - 1]!;
      const at = (arr: Float64Array, e: number) => (e <= 0 ? 0 : arr[e - 1]!);
      let worst: number | null = null;
      for (let k = 11; k < term; k++) {
        const a0 = k >= 12 ? months[k - 12]! : 0, a1 = months[k]!;
        const ratios: number[] = [];
        for (const t of truths) {
          const c = t.cum;
          const tr = (e: number) => (e <= 0 ? 0 : at(c.inflow, e) - at(c.variable, e) - at(c.committed, e) - at(c.other, e) - at(c.vat, e) - at(c.tax, e) + changeCum(t, e - 1, lv, m.vat.effectiveRate).trading);
          const debt = (e: number) => (e <= 0 ? 0 : at(c.debt, e) - refiCum(t, e - 1) + at(bureauCum, e) + at(ic, e));
          const d = debt(a1) - debt(a0);
          if (d > 0) ratios.push((tr(a1) - tr(a0)) / d);
        }
        if (ratios.length > truths.length / 2) {
          ratios.sort((x, y) => x - y);
          const med = ratios[Math.floor((ratios.length - 1) / 2)]!;
          worst = worst === null ? med : Math.min(worst, med);
        }
      }
      return worst;
    };
    const plain = { ...template, instalments: undefined };
    const lifted = p.reach > p.now.amount;
    out.push({
      variant, id: spec.id, cutoff: cutoffIso, cashCut, status: p.status, target: p.target.amount,
      now: p.now.amount, reach: p.reach, steps: p.steps.map((x) => x.id), seasonal: p.seasonal !== null && p.seasonal.adds > 0, checked,
      alsoLends: p.alsoLends, followThrough: p.followThrough,
      truthNow: p.now.amount > 0 ? chanceAt(p.now.amount, NO_LEVERS, plain, 0) : null,
      truthReach: checked && lifted ? chanceAt(p.reach, p.levers, p.loan, p.payoff) : null,
      coverReach: checked && lifted ? coverAt(p.reach, p.levers, p.loan, p.payoff) : null,
      coverNow: p.now.amount > 0 ? coverAt(p.now.amount, NO_LEVERS, plain, 0) : null,
      ceiling: p.ceiling?.amount ?? null, ceilingBy: p.ceiling?.limitedBy ?? null,
    });
  }
  return out;
}

/** New-loan instalments paid by day offset, cumulative. Same timing as simulate.ts. */
export function instalmentCum(l: LoanScenario, cutoff: number, n: number): Float64Array {
  const out = new Float64Array(n);
  if (l.amount <= 0) return out;
  const pay = instalment(l);
  let mk = addMonths(monthOfDay(toDay(l.startDate)), 1);
  for (let k = 0; k < l.tenorMonths; k++) {
    const d = firstDayOfMonth(mk) + Math.min(l.instalmentDay, lastDayOfMonth(mk) - firstDayOfMonth(mk) + 1) - 1;
    if (d - cutoff >= 0 && d - cutoff < n) out[d - cutoff]! += l.instalments?.[k] ?? pay;
    mk = addMonths(mk, 1);
  }
  for (let i = 1; i < n; i++) out[i]! += out[i - 1]!;
  return out;
}

export function summarisePaths(ps: PathOut[]) {
  const lifted = ps.filter((p) => p.reach > p.now && p.checked && p.truthReach !== null);
  const coverOk = (p: PathOut) => p.coverReach === null || p.coverReach >= DEBT_COVER_FLOOR;
  const cashSafe = lifted.filter((p) => p.truthReach! <= LIMIT_CHANCE);
  const safe = cashSafe.filter(coverOk);
  const approvedNow = ps.filter((p) => p.truthNow !== null);
  const nowPasses = (p: PathOut) => p.truthNow !== null && p.truthNow <= LIMIT_CHANCE && (p.coverNow === null || p.coverNow >= DEBT_COVER_FLOOR);
  // the path judged on its own: where today's amount truly passes both rules, does the path's amount too?
  const fromSound = lifted.filter(nowPasses);
  const status: Record<string, number> = {};
  const used: Record<string, number> = {};
  for (const p of ps) {
    status[p.status] = (status[p.status] ?? 0) + 1;
    for (const id of p.steps) used[id] = (used[id] ?? 0) + 1;
  }
  const byWorld: Record<string, { cases: number; lifted: number; sar: number; trulySafe: number; sarSafe: number; alsoLends: number }> = {};
  for (const p of ps) {
    const w = (byWorld[p.variant] ??= { cases: 0, lifted: 0, sar: 0, trulySafe: 0, sarSafe: 0, alsoLends: 0 });
    w.cases++;
    if (p.reach > p.now && p.checked && p.truthReach !== null) {
      w.lifted++; w.sar += p.reach - p.now; w.alsoLends += p.alsoLends;
      if (p.truthReach <= LIMIT_CHANCE && coverOk(p)) { w.trulySafe++; w.sarSafe += p.reach - p.now; }
    }
  }
  return {
    cases: ps.length, status, withPath: ps.filter((p) => p.reach > p.now).length, unchecked: ps.filter((p) => p.reach > p.now && !p.checked).length,
    sarLifted: lifted.reduce((s, p) => s + p.reach - p.now, 0), sarLiftedTrulySafe: safe.reduce((s, p) => s + p.reach - p.now, 0),
    liftedCases: lifted.length, liftedCashSafe: cashSafe.length, liftedTrulySafe: safe.length,
    alsoLends: lifted.reduce((s, p) => s + p.alsoLends, 0),
    reachedTarget: ps.filter((p) => p.status === 'ready with changes').length,
    withSeasonal: lifted.filter((p) => p.seasonal).length, seasonalTrulySafe: safe.filter((p) => p.seasonal).length,
    approvedNowTrulySafe: `${approvedNow.filter((p) => p.truthNow! <= LIMIT_CHANCE).length} of ${approvedNow.length}`,
    approvedNowBothRules: `${approvedNow.filter(nowPasses).length} of ${approvedNow.length}`,
    fromSoundStart: `${fromSound.filter((p) => p.truthReach! <= LIMIT_CHANCE && coverOk(p)).length} of ${fromSound.length}`,
    sarFromSound: fromSound.reduce((s, p) => s + p.reach - p.now, 0), sarFromSoundSafe: fromSound.filter((p) => p.truthReach! <= LIMIT_CHANCE && coverOk(p)).reduce((s, p) => s + p.reach - p.now, 0),
    notSafe: lifted.filter((p) => !(p.truthReach! <= LIMIT_CHANCE && coverOk(p))).map((p) => `${p.variant} ${p.id} ${p.cutoff} cut${p.cashCut}: ${p.steps.join('+')} now ${p.now} reach ${p.reach} truth ${p.truthReach} cover ${p.coverReach} (truth now ${p.truthNow}, cover now ${p.coverNow})`),
    changesUsed: used, byWorld,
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
