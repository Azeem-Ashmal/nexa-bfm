/** The validation measures: review-budget recall, the shuffled-label test, and payer lapses by relationship age. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { budgetRecall, permutationTest, type Case } from '../engine/validate.js';
import { lapseStudy, LAPSE_PRIOR_BY_AGE } from '../engine/model.js';
import { History } from '../engine/history.js';
import { addDays, fromDay, toDay } from '../engine/dates.js';
import type { CustomerData, StatementLine } from '../engine/types.js';

test('review budget: a perfect order catches every event, a reversed one none, random sits at the budget share', () => {
  const cases: Case[] = [];
  for (let r = 0; r < 10; r++) for (let i = 0; i < 5; i++) cases.push({ round: r, score: i, event: i === 4, value: i === 4 ? 100 + r : 0 });
  const good = budgetRecall(cases, 1);
  assert.equal(good.recallCount, 1);
  assert.equal(good.recallValue, 1);
  assert.equal(good.randomCount, 0.2);
  const bad = budgetRecall(cases.map((c) => ({ ...c, score: -c.score })), 1);
  assert.equal(bad.recallCount, 0);
  // value recall weighs by money: catching only the big event counts for more than catching the small one
  const mixed: Case[] = [{ round: 1, score: 2, event: true, value: 900 }, { round: 1, score: 1, event: true, value: 100 }, { round: 1, score: 0, event: false, value: 0 }];
  const r = budgetRecall(mixed, 1);
  assert.equal(r.recallCount, 0.5);
  assert.equal(r.recallValue, 0.9);
});

test('shuffled-label test: real skill gives a small p-value, no skill a large one, and it is repeatable', () => {
  const xs = Array.from({ length: 60 }, (_, i) => ({ i, flagged: i % 4 === 0, round: i % 6 }));
  const gap = (labels: boolean[]) => {
    const f = labels.filter((_, i) => xs[i]!.flagged), u = labels.filter((_, i) => !xs[i]!.flagged);
    return f.filter(Boolean).length / f.length - u.filter(Boolean).length / u.length;
  };
  const skill = permutationTest(xs, (x) => x.flagged, (x) => x.round, gap, { seed: 's' }); // the flag is the outcome
  assert.ok(skill.pValue < 0.01, `${skill.pValue}`);
  const none = permutationTest(xs, (x) => x.i % 5 === 0, (x) => x.round, gap, { seed: 's' });
  assert.ok(none.pValue > 0.1, `${none.pValue}`);
  assert.deepEqual(permutationTest(xs, (x) => x.i % 5 === 0, (x) => x.round, gap, { seed: 's' }), none);
});

test('payer lapses by relationship age: new relationships get the first-year rate, settled ones the later rate', () => {
  const d = JSON.parse(readFileSync('data/distributor.json', 'utf8')) as CustomerData;
  const asOf = toDay('2026-12-01');
  const h = new History(d, asOf);
  const s = lapseStudy(h, asOf, null);
  assert.ok(s.byAge.firstYear.exposureYears > 0 && s.byAge.settled.exposureYears > 0);
  assert.ok(Math.abs(s.byAge.firstYear.exposureYears + s.byAge.settled.exposureYears - s.exposureYears) < 0.05);
  assert.equal(s.byAge.firstYear.lapses + s.byAge.settled.lapses, s.lapses);
  // a payer that has paid for years is settled
  const old = [...new Set(d.lines.filter((l) => l.moneyIn > 0 && l.counterparty && l.label === 'Transfer in').map((l) => l.counterparty!))][0]!;
  const so = lapseStudy(h, asOf, old);
  assert.ok(so.byAge.payerAgeYears! > 1);
  assert.equal(so.rate, so.byAge.settled.rate);
  // a new customer who started paying monthly five months ago is a first-year relationship
  const lines: StatementLine[] = [...d.lines];
  const tmpl = d.lines.find((l) => l.label === 'Transfer in')!;
  for (let k = 5; k >= 1; k--) lines.push({ ...tmpl, date: fromDay(asOf - k * 30) as never, counterparty: 'New Customer Co', moneyIn: 50_000, moneyOut: 0 });
  lines.sort((a, b) => a.date.localeCompare(b.date));
  const hn = new History({ ...d, lines }, asOf);
  const sn = lapseStudy(hn, asOf, 'New Customer Co');
  assert.ok(sn.byAge.payerAgeYears! < 1);
  assert.equal(sn.rate, sn.byAge.firstYear.rate);
  assert.ok(sn.rate > so.rate, `${sn.rate} vs ${so.rate}`);
  assert.ok(LAPSE_PRIOR_BY_AGE.firstYear > LAPSE_PRIOR_BY_AGE.settled);
  void addDays;
});
