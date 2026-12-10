import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toDay, addDays } from '../engine/dates.js';
import { Rng } from '../engine/rng.js';
import { fitQuasiPoisson, credibility } from '../engine/glm.js';
import { buildModel } from '../engine/model.js';
import { ruinOf } from '../engine/forecast.js';
import { nowcastMonth } from '../engine/nowcast.js';
import { stressTest } from '../engine/stress.js';
import { asKnownOn, expectedVsActual } from '../engine/ae.js';
import { analyse } from '../engine/index.js';
import type { CustomerData } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const AS_OF = '2026-12-01';

test('GLM recovers known effects from over-dispersed counts', () => {
  const rng = new Rng('glm');
  const X: number[][] = [], y: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const a = i % 2, t = i / 1000;
    const mu = Math.exp(Math.log(100) + 0.4 * a + 0.1 * t);
    X.push([1, a, t]);
    y.push(Math.max(0, mu * Math.exp(0.2 * rng.normal() - 0.02)));
  }
  const f = fitQuasiPoisson(X, y);
  assert.ok(f.converged);
  assert.ok(Math.abs(f.beta[1]! - 0.4) < 0.03, `effect ${f.beta[1]}`);
  assert.ok(Math.abs(f.beta[2]! - 0.1) < 0.05, `trend ${f.beta[2]}`);
  assert.ok(f.se[1]! > 0 && f.se[1]! < 0.05);
});

test('credibility leans on the precise source', () => {
  assert.ok(credibility(0.5, 0.01, 0, 0.2).z > 0.99);
  assert.ok(credibility(0.5, 1, 0, 0.2).z < 0.05);
  const c = credibility(0.4, 0.2, 0, 0.2);
  assert.ok(Math.abs(c.value - 0.2) < 1e-9 && Math.abs(c.z - 0.5) < 1e-9);
});

test('a Ramadan seen once is not trusted as if it were thirty pieces of evidence', () => {
  const m = buildModel(asKnownOn(load('restaurant'), toDay('2026-01-20')), toDay('2026-01-20'));
  assert.ok(m.events.ramadan.credibility < 0.7, `credibility ${m.events.ramadan.credibility}`);
});

test('the GLM carries parameter risk; the classic model does not', () => {
  const b = load('bakery');
  const g = buildModel(b, toDay(AS_OF), { method: 'glm' });
  const c = buildModel(b, toDay(AS_OF), { method: 'classic' });
  assert.ok(g.paramUncertainty.levelSd > 0 && g.paramUncertainty.growthSd > 0);
  assert.equal(c.paramUncertainty.levelSd, 0);
  assert.ok(g.glm && g.glm.dispersion > 0);
});

test('ruin measures: survival falls, shortfall is below cash-at-risk', () => {
  const P = 4, T = 3;
  const v = Float64Array.from([5, 4, 3, 5, -1, -2, 5, 5, 5, 2, -3, 1]);
  const r = ruinOf(v, P, T, 1, 0);
  assert.deepEqual(r.survival, [1, 0.5, 0.5]);
  assert.ok(r.expectedShortfall95 <= r.cashAtRisk95);
  assert.equal(r.medianTimeToRuin, 2);
});

test('chain ladder nowcast: mid-month, sensible, between so-far and a wide upper bound', () => {
  const d = load('bakery');
  const day = toDay('2026-11-15');
  const n = nowcastMonth(buildModel(asKnownOn(d, day), day))!;
  assert.ok(n);
  assert.equal(n.daysSeen, 14);
  assert.ok(n.reportedShare > 0.3 && n.reportedShare < 0.65);
  assert.ok(n.pick.ultimate > n.soFar && n.pick.ultimate < n.soFar * 4);
  assert.ok(n.pick.low <= n.pick.ultimate && n.pick.ultimate <= n.pick.high);
  assert.equal(nowcastMonth(buildModel(d, toDay(AS_OF))), null); // day 1: nothing of the month seen
});

test('stress: a bigger sales fall is never better, and the breaking point is found', () => {
  const m = buildModel(load('bakery'), toDay(AS_OF));
  const s = stressTest(m, { paths: 200 });
  const get = (id: string) => s.scenarios.find((x) => x.id === id)!;
  assert.ok(get('sales-20').cashIn12MonthsP50 < get('sales-10').cashIn12MonthsP50);
  assert.ok(get('sales-10').cashIn12MonthsP50 < get('base').cashIn12MonthsP50);
  assert.ok(s.breakingPoint.salesFall !== null && s.breakingPoint.salesFall > 0.1);
});

test('the data "as known on" a day hides everything after it', () => {
  const d = load('pharmacy');
  const k = asKnownOn(d, toDay('2026-06-01'));
  assert.ok(k.lines.every((l) => l.date < '2026-06-01'));
  assert.ok(k.periods.every((p) => p.to < '2026-06-01'));
  assert.ok(k.vatReturns.length < d.vatReturns.length);
});

test('actual against expected is in line for a business that behaved as forecast', () => {
  const r = expectedVsActual(load('bakery'), toDay(AS_OF))!;
  assert.ok(r && r.moneyIn.percentile > 0.02 && r.moneyIn.percentile < 0.98);
});

// ---- awkward inputs: nothing may throw, and no figure may be NaN or infinite
function finiteEverywhere(x: unknown, path = ''): string | null {
  if (typeof x === 'number') return Number.isFinite(x) ? null : path;
  if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) { const p = finiteEverywhere(x[i], `${path}[${i}]`); if (p) return p; } return null; }
  if (x && typeof x === 'object') { for (const [k, v] of Object.entries(x)) { const p = finiteEverywhere(v, `${path}.${k}`); if (p) return p; } }
  return null;
}

test('two months of statements: no forecast, no crash', () => {
  const d = asKnownOn(load('coffee'), toDay('2025-02-01'));
  const a = analyse(d, '2025-02-01', { paths: 200, withStress: false });
  assert.equal(a.forecast, null);
  assert.ok(a.noForecastReason);
});

test('four months of statements: a forecast with every figure finite', () => {
  const d = asKnownOn(load('coffee'), toDay('2025-04-05'));
  const a = analyse(d, '2025-04-05', { paths: 200, planPaths: 100 });
  assert.ok(a.forecast);
  assert.equal(finiteEverywhere(a), null);
});

test('a business whose sales stop: still runs, and says so', () => {
  const d = load('bakery');
  const stop = '2026-10-01';
  const lines = d.lines.filter((l) => !(l.date >= stop && l.moneyIn > 0));
  const a = analyse({ ...d, lines }, AS_OF, { paths: 200, planPaths: 100 });
  assert.equal(finiteEverywhere(a), null);
  assert.ok(a.forecast!.probBelowZero > 0.5 || a.position.signals.some((s) => s.status === 'concern'));
});

test('every sample business, at several past dates: every figure finite', () => {
  for (const id of ['pharmacy', 'restaurant', 'grocer', 'bakery', 'distributor', 'workshop', 'coffee']) {
    const full = load(id);
    for (const back of [0, 100, 300]) {
      const day = addDays(AS_OF, -back);
      const a = analyse(asKnownOn(full, toDay(day)), day, { paths: 150, planPaths: 80, withStress: back === 0 });
      const bad = finiteEverywhere(a);
      assert.equal(bad, null, `${id} at ${day}: ${bad}`);
    }
  }
});
