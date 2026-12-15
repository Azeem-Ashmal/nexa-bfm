/** The known-truth generator behind `npm run proof`: forks share their history exactly and differ only after it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build, SPECS } from '../data/generate.js';
import { asKnownOn } from '../engine/ae.js';
import { toDay } from '../engine/dates.js';
import { buildModel } from '../engine/model.js';
import { calibrateChance, fitChanceCurve } from '../engine/chance.js';
import { simulateDaily, simulateMonthly } from '../engine/simulate.js';

test('oracle futures: same history before the fork, different futures after it, sample data unchanged', () => {
  const spec = SPECS.find((s) => s.id === 'distributor')!;
  const cut = toDay('2026-08-31');
  for (const variant of ['base', 'fatTails', 'recentBreak', 'payerLoss'] as const) {
    const a = build(spec, { fork: { from: cut, seed: '1' }, variant });
    const b = build(spec, { fork: { from: cut, seed: '2' }, variant });
    assert.deepEqual(asKnownOn(a, cut).lines, asKnownOn(b, cut).lines, `${variant}: history must not depend on the future's seed`);
    const after = (d: typeof a) => JSON.stringify(d.lines.filter((l) => toDay(l.date) >= cut));
    assert.notEqual(after(a), after(b), `${variant}: futures must differ`);
  }
  // without a fork the generator is exactly what wrote the sample businesses
  for (const s of SPECS) assert.deepEqual(build(s), JSON.parse(readFileSync(`data/${s.id}.json`, 'utf8')), s.id);
});

test('level check: moves the level after a real fall, leaves a steady business alone', () => {
  const spec = SPECS.find((s) => s.id === 'bakery')!;
  const cut = toDay('2026-08-31');
  const steady = asKnownOn(build(spec, { fork: { from: cut, seed: '1' } }), cut);
  const fell = asKnownOn(build(spec, { fork: { from: cut, seed: '1' }, variant: 'recentBreak' }), cut);
  const ms = buildModel(steady, cut, { method: 'glm' });
  const mf = buildModel(fell, cut, { method: 'glm' });
  assert.ok(ms.levelCheck && mf.levelCheck);
  assert.equal(ms.levelCheck!.applied, 1, 'a steady business is not moved by noise');
  assert.ok(mf.levelCheck!.gap < -0.1 && mf.levelCheck!.applied < 1, 'a 25% fall is seen and the level lowered');
  const off = buildModel(fell, cut, { method: 'glm', levelCheck: false });
  assert.ok(mf.baseDaily < off.baseDaily);
});

test('chance calibration: isotonic, keeps the order, undoes a squash, and is a no-op without a curve', () => {
  // stated chances squashed towards the middle: true 5% reads 30%, true 90% reads 70%
  const pairs = Array.from({ length: 200 }, (_, i) => { const t = (i % 20) / 20 + 0.025; return { stated: 0.3 + 0.45 * t, observed: t }; });
  const curve = fitChanceCurve(pairs, 'test')!;
  for (let i = 1; i < curve.y.length; i++) assert.ok(curve.y[i]! >= curve.y[i - 1]!);
  assert.ok(Math.abs(calibrateChance(0.3 + 0.45 * 0.05, curve) - 0.05) < 0.03);
  assert.ok(Math.abs(calibrateChance(0.3 + 0.45 * 0.9, curve) - 0.9) < 0.03);
  assert.equal(calibrateChance(0.42, null), 0.42);
});

test('credit-sales timing: the distributor pays suppliers ahead of its customers, and the forecast stays sound', () => {
  const data = JSON.parse(readFileSync('data/distributor.json', 'utf8'));
  const asOf = toDay('2026-12-01');
  const m = buildModel(data, asOf, { method: 'glm' });
  const old = buildModel(data, asOf, { method: 'glm', supplierLead: false });
  assert.ok(m.supplierLagDays < 0, `a business paid 30–45 days after it sells pays suppliers ahead of money in (got ${m.supplierLagDays})`);
  assert.ok(old.supplierLagDays >= 0, 'with the option off, delays stay at 0–21 days');
  const sim = simulateDaily(m, 91, { paths: 200 });
  assert.ok(sim.balance.every(Number.isFinite), 'no NaN or Infinity in any future');
  const sum = (xs: Float64Array) => xs.reduce((s, x) => s + x, 0);
  const share = sum(sim.meanVariable) / sum(sim.meanInflow);
  assert.ok(Math.abs(share - m.variableRatio) < 0.15, `suppliers still take about the fitted share of money in (${share.toFixed(2)} vs ${m.variableRatio.toFixed(2)})`);
});

test('a business paid only by regular customers gets finite long-run futures at every date', () => {
  // its smooth sales are nothing but rounding dust once the regular customers are taken out; that dust once
  // made the month wobble NaN, every monthly future NaN, and so the chance of trouble read 0
  const spec = SPECS.find((s) => s.id === 'distributor')!;
  for (const iso of ['2025-12-01', '2026-03-01', '2026-06-01', '2026-12-01']) {
    const cut = toDay(iso);
    const m = buildModel(asKnownOn(build(spec, { fork: { from: cut, seed: '0' }, end: '2028-06-30', asOf: '2028-06-30' }), cut), cut, { method: 'glm' });
    assert.ok(Number.isFinite(m.sigmaMonth) && Number.isFinite(m.sigmaWeek), `${iso}: wobble must be finite`);
    assert.ok(m.baseDaily >= 0, `${iso}: level must not be negative`);
    const s = simulateMonthly(m, 24, { paths: 100, bandK: 1 });
    assert.ok(s.cash.every(Number.isFinite) && s.low.every(Number.isFinite), `${iso}: every monthly future must be finite`);
  }
});
