/** The known-truth generator behind `npm run proof`: forks share their history exactly and differ only after it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build, SPECS } from '../data/generate.js';
import { asKnownOn } from '../engine/ae.js';
import { toDay } from '../engine/dates.js';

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
