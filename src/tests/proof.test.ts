/** The known-truth generator behind `npm run proof`: forks share their history exactly and differ only after it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build, SPECS } from '../data/generate.js';
import { asKnownOn } from '../engine/ae.js';
import { toDay } from '../engine/dates.js';
import { buildModel } from '../engine/model.js';
import { calibrateChance, fitChanceCurve } from '../engine/chance.js';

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
