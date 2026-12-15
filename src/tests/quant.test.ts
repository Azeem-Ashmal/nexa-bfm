/** Loan shaping, outcome calibration, default timing, the macro satellite and risk attribution, each against known truth. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildModel } from '../engine/model.js';
import { defaultAsOf } from '../engine/index.js';
import { toDay } from '../engine/dates.js';
import { defaultLoan } from '../engine/scenario.js';
import { longRun } from '../engine/longrun.js';
import { termMonths } from '../engine/loan.js';
import { shapedInstalments, structureLoan } from '../engine/structure.js';
import { applyRecalibration, fitHazard, fitRecalibration, type LoanHistory } from '../engine/survival.js';
import { conditionalPd, fitSatellite, impliedZ, macroOverlay } from '../engine/macro.js';
import { attributeRisk } from '../engine/attribution.js';
import { Rng } from '../engine/rng.js';
import type { CustomerData } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const model = (id: string) => { const d = load(id); return buildModel(d, toDay(defaultAsOf(d))); };

test('loan shaping: reading loans off one set of futures matches running each loan in full', () => {
  const m = model('restaurant');
  const s = structureLoan(m, defaultLoan(m), { paths: 400 });
  const l = { ...defaultLoan(m), amount: s.standard.amount };
  const full = longRun(m, termMonths(l), { paths: 400, loan: l });
  assert.ok(Math.abs(full.probBeyondLimit - s.standard.probBeyondLimit) <= 0.02, `${full.probBeyondLimit} vs ${s.standard.probBeyondLimit}`);
  assert.ok(s.best.amount >= s.standard.amount);
  for (const r of s.shapes) assert.ok(r.amount <= s.turnoverCap && Number.isFinite(r.cvar10) && r.cvar10 >= 0);
});

test('loan shaping: grace and seasonal schedules are worth exactly the level schedule to the lender', () => {
  const m = model('grocer');
  const t = { ...defaultLoan(m), amount: 100_000 };
  const level = shapedInstalments(t, { id: 'x', label: '', tenorMonths: 24, graceMonths: 0, seasonal: false }, null);
  const grace = shapedInstalments(t, { id: 'y', label: '', tenorMonths: 24, graceMonths: 6, seasonal: true }, Array.from({ length: 24 }, (_, k) => 1 + 0.4 * Math.sin(k)));
  // the level instalment for one riyal equals instalment() for one riyal
  assert.ok(Math.abs(level[0]! - (1 + 0.1 * 2) / 24) < 1e-12);
  // the same value at the level schedule's own rate: find that rate, then compare present values
  let lo = 0, hi = 0.2;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (level[0]! * (1 - (1 + mid) ** -24) / mid > 1) lo = mid; else hi = mid; }
  const r = (lo + hi) / 2, pv = (xs: number[]) => xs.reduce((s, x, k) => s + x / (1 + r) ** (k + 1), 0);
  assert.ok(Math.abs(pv(level) - pv(grace)) < 1e-9);
  assert.equal(grace.slice(0, 6).every((x) => x === 0), true);
});

test('outcome calibration: recovers a known squash, and leaves right chances alone', () => {
  const rng = new Rng('t|recal');
  const squashed: number[] = [], right: number[] = [], y: (0 | 1)[] = [];
  for (let i = 0; i < 3000; i++) {
    const t = 0.02 + 0.96 * rng.next();
    const lg = Math.log(t / (1 - t));
    squashed.push(1 / (1 + Math.exp(-0.5 * lg))); // stated chances pulled halfway to 50%
    right.push(t);
    y.push(rng.next() < t ? 1 : 0);
  }
  const r = fitRecalibration(squashed, y);
  assert.ok(r.b > 1.7 && r.b < 2.3, `slope ${r.b}, truth 2`);
  assert.ok(Math.abs(applyRecalibration(1 / (1 + Math.exp(-0.5 * Math.log(0.05 / 0.95))), r) - 0.05) < 0.02);
  const ok = fitRecalibration(right, y);
  assert.ok(Math.abs(ok.b - 1) < 0.15 && Math.abs(ok.a) < 0.1, `${ok.a} ${ok.b}`);
  // separated outcomes (every stated 100% defaulted) stay finite
  const sep = fitRecalibration([0.999, 0.999, 0.001, 0.001, 0.5], [1, 1, 0, 0, 1]);
  assert.ok(Number.isFinite(sep.a) && Number.isFinite(sep.b));
});

test('default timing: a discrete-time hazard recovers known month effects and a loan figure, with censoring', () => {
  const rng = new Rng('t|hazard');
  const trueBase = [-4.5, -3.6, -3.9, -4.2, -4.6], trueBeta = 0.8;
  const cuts = [1, 4, 7, 13, 25, 61];
  const band = (t: number) => { let b = 0; while (b < cuts.length - 2 && t >= cuts[b + 1]!) b++; return b; };
  const loans: LoanHistory[] = [];
  let watchedDefaults = 0;
  for (let i = 0; i < 4000; i++) {
    const x = rng.normal();
    const watched = 6 + rng.int(43); // still running, or repaid: watched 6 to 48 months
    let dm: number | null = null;
    for (let t = 1; t <= watched; t++) if (rng.next() < 1 / (1 + Math.exp(-(trueBase[band(t)]! + trueBeta * x)))) { dm = t; break; }
    if (dm) watchedDefaults++;
    loans.push({ x: [x], defaultMonth: dm, watched });
  }
  const f = fitHazard(loans, { bands: cuts })!;
  assert.ok(Math.abs(f.beta[0]! - trueBeta) < 0.1, `beta ${f.beta[0]}`);
  f.bands.forEach((b, i) => assert.ok(Math.abs(b.base - trueBase[i]!) < 0.3, `band ${i}: ${b.base} vs ${trueBase[i]}`));
  assert.equal(f.events, watchedDefaults);
  // its 12-month chance for an average loan matches the truth worked out directly
  let surv = 1;
  for (let t = 1; t <= 12; t++) surv *= 1 - 1 / (1 + Math.exp(-trueBase[band(t)]!));
  assert.ok(Math.abs(f.pdBy(12, [0]) - (1 - surv)) < 0.01);
});

test('macro satellite: averages back to the business\'s own chance, inverts exactly, and recovers a known macro link', () => {
  // E over z ~ N(0,1) of PD(z) = PD (Vasicek): integrate on a fine grid
  for (const [pd, rho] of [[0.02, 0.12], [0.1, 0.04], [0.3, 0.16]] as const) {
    let s = 0, w = 0;
    for (let z = -8; z <= 8; z += 0.005) { const d = Math.exp(-z * z / 2); s += d * conditionalPd(pd, rho, z); w += d; }
    assert.ok(Math.abs(s / w - pd) < 1e-4, `${pd}: ${s / w}`);
    assert.ok(Math.abs(impliedZ(pd, rho, conditionalPd(pd, rho, -1.3)) + 1.3) < 1e-5);
  }
  // 20 years of a book's default rates made from a known link: z = 2 × oil change + 0.15 × PMI change + noise
  const rng = new Rng('t|macro');
  const years = Array.from({ length: 20 }, () => {
    const oil = 0.25 * rng.normal(), pmi = 3 * rng.normal();
    const z = 2 * oil + 0.15 * pmi + 0.2 * rng.normal();
    return { defaultRate: conditionalPd(0.04, 0.12, z), macro: { oil, pmi } };
  });
  const sat = fitSatellite(years, 0.12)!;
  assert.ok(Math.abs(sat.coef.oil! - 2) < 0.4 && Math.abs(sat.coef.pmi! - 0.15) < 0.04, JSON.stringify(sat));
  assert.ok(sat.r2 > 0.8 && Math.abs(sat.pdTtc - 0.04) < 0.015);
  // with a downturn in the weights, IFRS 9's weighted chance sits above the central one
  const o = macroOverlay(0.05, 0.12);
  assert.ok(o.weighted > o.scenarios.find((s) => s.id === 'base')!.pd && o.uplift > 0);
});

test('risk attribution: the parts add up exactly to the whole, and a driver with no effect gets nothing', () => {
  const m = model('workshop');
  const a = attributeRisk(m, { paths: 200 })!;
  const total = a.shares.reduce((s, x) => s + x.sar, 0) + a.remaining;
  assert.ok(Math.abs(total - a.shortfall) <= a.drivers + 1, `${total} vs ${a.shortfall}`);
  const chances = a.shares.reduce((s, x) => s + x.chance, 0) + a.chanceRemaining;
  assert.ok(Math.abs(chances - a.chance) < 0.01);
  const noop = attributeRisk(m, { paths: 200, drivers: [{ id: 'none', text: () => 'nothing', applies: () => true, healthy: (x) => x }, { id: 'cash', text: () => 'cash', applies: () => true, healthy: (x) => ({ ...x, cash0: x.cash0 + 1e6 }) }] })!;
  assert.equal(noop.shares.find((s) => s.id === 'none')!.sar, 0);
});
