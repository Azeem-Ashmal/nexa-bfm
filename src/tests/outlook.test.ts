/** The owner's seven questions: the answers must agree with the forecast they are read from. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyse, defaultAsOf, forecast13, ownerOutlook, tryPlan, understand, CUSHION_WEEKS } from '../engine/index.js';
import { buildModel } from '../engine/model.js';
import { toDay } from '../engine/dates.js';
import type { CustomerData } from '../engine/types.js';

const IDS = ['pharmacy', 'restaurant', 'grocer', 'bakery', 'distributor', 'workshop', 'coffee'];
const PATHS = 300;
const made = new Map(IDS.map((id) => {
  const d = JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData, asOf = defaultAsOf(d);
  const a = analyse(d, asOf, { paths: PATHS, planPaths: 150, withStress: false, withCalibration: false, withCredit: false, withQuant: false });
  const m = buildModel(d, toDay(asOf));
  return [id, { a, m, o: ownerOutlook(a, m)!, opt: { paths: PATHS, bandK: a.bandK } }] as const;
}));

test('outlook: a week is named exactly when running short is a real chance', () => {
  for (const [id, { a, o }] of made) {
    assert.equal(o.breach !== null, o.trouble >= 0.05, id);
    if (o.breach) assert.ok(a.forecast!.weeks.some((w) => w.weekStart === o.breach), id);
    if (o.trouble >= 0.2) assert.equal(o.tone, 'concern', id);
    if (o.tone === 'good') assert.ok(!o.riskMonth && !o.breach, id);
  }
  assert.ok(made.get('workshop')!.o.breach, 'the workshop runs short within 13 weeks');
});

test('outlook: spending what is spare still leaves the cushion, and a little more does not', () => {
  for (const [id, { a, m, o, opt }] of made) {
    assert.ok(Math.abs(o.cushion - CUSHION_WEEKS * a.forecast!.safetyLine) < 1, id);
    assert.ok(o.spare === 0 || o.shortfall === 0, `${id}: cannot have money spare and be short`);
    if (!o.spare) continue;
    assert.ok(tryPlan(m, o, { spendNow: o.spare }, opt).forecast.lowest.p10 >= o.cushion - 1, id);
    assert.ok(tryPlan(m, o, { spendNow: o.spare + 2000 }, opt).forecast.lowest.p10 < o.cushion, id);
  }
});

test('outlook: the room said to be needed is enough in a cautious case', () => {
  const { a, m, o, opt } = made.get('workshop')!;
  assert.ok(o.shortfall > 0);
  const helped = forecast13({ ...m, overdraftLimit: m.overdraftLimit + o.shortfall }, opt);
  assert.ok(helped.lowest.p10 >= -(a.forecast!.overdraftLimit + o.shortfall));
});

test('plans: an empty plan is the page forecast, and a bigger hire never gives a better verdict', () => {
  const rank = { yes: 0, tight: 1, 'not for long': 2, no: 3 };
  for (const [id, { a, m, o, opt }] of made) {
    assert.equal(tryPlan(m, o, {}, opt).forecast.endP50, a.forecast!.endP50, id);
    let last = -1;
    for (const hireMonthly of [0, 10_000, 60_000]) {
      const r = rank[tryPlan(m, o, { hireMonthly }, opt).verdict];
      assert.ok(r >= last, `${id}: hiring for ${hireMonthly} improved the verdict`);
      last = r;
    }
  }
});

test('typed questions reach the right page with the right amounts', () => {
  const plan = (q: string) => understand(q)?.plan;
  assert.deepEqual(plan('Can I hire someone for 6,000?'), { hireMonthly: 6000 });
  assert.deepEqual(plan('can i buy a van for 80k'), { spendNow: 80_000 });
  assert.deepEqual(plan('Can I pay myself 3000 more'), { payMyselfMonthly: 3000 });
  assert.deepEqual(plan('what if sales drop 20%'), { salesChange: -0.2 });
  assert.deepEqual(plan('What if I lose my biggest customer?'), { loseBiggestCustomer: true });
  assert.deepEqual(plan('can I hire someone'), { hireMonthly: null });
  assert.deepEqual(understand('borrow 1.2m over 36 months'), { go: 'loan', loan: { amount: 1_200_000, months: 36 } });
  assert.deepEqual(understand('a loan over 2 years'), { go: 'loan', loan: { amount: null, months: 24 } });
  const go: [string, string][] = [['who owes me money', 'owed'], ['when is VAT due', 'due'], ['will I run out of cash', 'short'], ['am I making money', 'profit'], ['what should I change first', 'change'], ['how sure is this', 'sure']];
  for (const [q, id] of go) assert.equal(understand(q)?.go, id, q);
  for (const q of ['is it raining', 'hello', '']) assert.equal(understand(q), null, q);
});
