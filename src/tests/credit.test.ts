import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildModel } from '../engine/model.js';
import { toDay } from '../engine/dates.js';
import { creditView, irbCapital } from '../engine/credit.js';
import { matchedSchedule } from '../engine/repay.js';
import { portfolioRisk, empiricalBayes } from '../engine/portfolio.js';
import { defaultLoan, NO_LEVERS } from '../engine/scenario.js';
import { simulateDaily } from '../engine/simulate.js';
import { normCdf, normInv } from '../engine/stats.js';
import { lapseStudy } from '../engine/model.js';
import { detectRecurring } from '../engine/schedule.js';
import { History } from '../engine/history.js';
import type { CustomerData, StatementLine } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const AS_OF = toDay('2026-12-01');

test('normal distribution helpers invert each other', () => {
  for (const p of [0.001, 0.05, 0.3, 0.5, 0.9, 0.999]) assert.ok(Math.abs(normCdf(normInv(p)) - p) < 1e-6);
  assert.ok(Math.abs(normInv(0.999) - 3.0902) < 1e-3);
});

test('Basel IRB: retail capital at PD 1%, LGD 45% matches the published formula', () => {
  // Basel II other retail: R = 0.03w + 0.16(1-w), w = (1-e^-0.35)/(1-e^-35) = 0.2953 → R = 0.1216;
  // K = 0.45·N((−2.3263 + 0.3487·3.0902)/0.9372) − 0.0045 = 0.45·N(−1.3323) − 0.0045 ≈ 0.0366
  const { k, r } = irbCapital(0.01, 0.45, { retail: true, salesEurM: 1, maturityYears: 2 });
  assert.ok(Math.abs(r - 0.1216) < 0.0005, `R ${r}`);
  assert.ok(Math.abs(k - 0.0366) < 0.0005, `K ${k}`);
  // capital rises with PD and with LGD
  assert.ok(irbCapital(0.05, 0.45, { retail: true, salesEurM: 1, maturityYears: 2 }).k > k);
  assert.ok(irbCapital(0.01, 0.6, { retail: true, salesEurM: 1, maturityYears: 2 }).k > k);
});

test('credit view: PD term structure is a proper distribution and ECL is consistent', () => {
  const m = buildModel(load('distributor'), AS_OF);
  const c = creditView(m, null, { paths: 300 });
  let prev = 0;
  for (const p of c.pdTerm) {
    assert.ok(p.marginal >= 0 && p.cumulative >= prev - 1e-9 && p.cumulative <= 1 + 1e-9);
    prev = p.cumulative;
  }
  assert.ok(c.pd12m <= c.pdLifetime + 1e-9);
  assert.ok(c.ecl12m <= c.eclLifetime + 1e-6);
  // the downturn scenario is never safer than the base
  const base = c.scenarios.find((s) => s.id === 'base')!, down = c.scenarios.find((s) => s.id === 'down')!;
  assert.ok(down.pdLifetime >= base.pdLifetime);
  assert.ok(c.eclLifetime <= c.exposure * c.lgd + 1);
});

test('credit view: a riskier business needs a higher risk-based price for the same loan', () => {
  const safe = buildModel(load('bakery'), AS_OF), risky = buildModel(load('distributor'), AS_OF);
  const loan = (m: typeof safe) => ({ ...defaultLoan(m), amount: 200_000 });
  const a = creditView(safe, loan(safe), { paths: 300 }), b = creditView(risky, loan(risky), { paths: 300 });
  assert.ok(b.pd12m >= a.pd12m);
  assert.ok(b.pricing.requiredRate > a.pricing.requiredRate, `${b.pricing.requiredRate} vs ${a.pricing.requiredRate}`);
  // a guarantee cuts expected loss
  const g = creditView(risky, loan(risky), { paths: 300, guaranteeCover: 0.8 });
  assert.ok(g.eclLifetime < b.eclLifetime || b.eclLifetime === 0);
});

test('seasonal schedule is worth the same as level instalments', () => {
  const m = buildModel(load('coffee'), AS_OF);
  const s = matchedSchedule(m, { ...defaultLoan(m), amount: 200_000 }, { paths: 200 })!;
  assert.ok(s);
  assert.equal(s.instalments.length, 24);
  // undiscounted totals stay close (equal present value at the loan's rate)
  const total = s.instalments.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - s.level * 24) / (s.level * 24) < 0.03, `${total} vs ${s.level * 24}`);
  assert.ok(s.range.min >= s.level * 0.4 && s.range.max <= s.level * 1.6);
});

test('portfolio: correlated defaults fatten the tail; certain losses need no capital', () => {
  const book = Array.from({ length: 50 }, (_, i) => ({ id: `b${i}`, industry: i % 2 ? 'A' : 'B', exposure: 100_000, lgd: 0.45, pd12m: 0.03 }));
  const lo = portfolioRisk(book, { rhoEconomy: 0.01, rhoIndustry: 0.01, scenarios: 5000 });
  const hi = portfolioRisk(book, { rhoEconomy: 0.2, rhoIndustry: 0.1, scenarios: 5000 });
  assert.ok(Math.abs(lo.expectedLoss - 50 * 100_000 * 0.45 * 0.03) / (50 * 100_000 * 0.45 * 0.03) < 0.1);
  assert.ok(hi.var999 > lo.var999);
  const withDead = portfolioRisk([...book, { id: 'dead', industry: 'A', exposure: 100_000, lgd: 0.45, pd12m: 0.9999 }], { scenarios: 5000 });
  assert.ok(withDead.contributions.find((c) => c.id === 'dead')!.capital < 0.01 * withDead.economicCapital + 1);
});

test('empirical Bayes: noisy estimates shrink more than precise ones', () => {
  const eb = empiricalBayes([
    { id: 'a', estimate: 0.3, se: 0.01 }, { id: 'b', estimate: -0.2, se: 0.01 }, { id: 'c', estimate: 0.05, se: 0.01 },
    { id: 'd', estimate: 0.6, se: 0.5 },
  ])!;
  assert.ok(eb.tau > 0.1);
  const d = eb.shrunk.find((x) => x.id === 'd')!, a = eb.shrunk.find((x) => x.id === 'a')!;
  assert.ok(d.z < a.z);
  assert.ok(Math.abs(d.value - eb.mean) < Math.abs(d.raw - eb.mean));
});

test('frequency-severity: large one-offs are found and their expected cost is simulated', () => {
  const d = load('bakery');
  const extra: StatementLine[] = [];
  // irregular dates and different payees, so no rhythm can be read into them
  const dates = ['2026-01-03', '2026-02-21', '2026-03-09', '2026-05-02', '2026-05-27', '2026-07-14', '2026-09-30', '2026-11-11'];
  const who = ['AL JAZIRA COOLING', 'RIYADH OVENS', 'NAJD ELECTRIC', 'GULF GLASS', 'SAUDI PUMPS', 'TECH FIX', 'BUILD CO', 'FIRE SAFETY'];
  dates.forEach((date, i) => extra.push({ ...d.lines[0]!, date, moneyIn: 0, moneyOut: 30_000 + i * 2_000, label: 'Cash withdrawal', counterparty: '', description: `REPAIR ${who[i]}`, marks: [] }));
  const data = { ...d, lines: [...d.lines, ...extra].sort((a, b) => (a.date < b.date ? -1 : 1)) };
  const m = buildModel(data, AS_OF);
  assert.ok(m.lumps, 'lumps found');
  assert.ok(Math.abs(m.lumps!.perWeek * 52 - 8) < 1.5, `per year ${m.lumps!.perWeek * 52}`);
  const sim = simulateDaily(m, 364, { paths: 400, levers: NO_LEVERS, bandK: 1 });
  const other = sim.meanOther.reduce((a, b) => a + b, 0);
  const expected = m.otherWeekly * 52;
  assert.ok(Math.abs(other - expected) / expected < 0.2, `simulated ${other} vs expected ${expected}`);
});

test('a rent seen once is a yearly obligation, never everyday spending', () => {
  const d = load('grocer');
  const cut = toDay('2025-09-07');
  const h = new History({ ...d, lines: d.lines.filter((l) => toDay(l.date) < cut) }, cut);
  const pats = detectRecurring(h, d);
  assert.ok(pats.some((p) => /Rent/.test(p.what) && p.cadence === 'yearly'));
  const m = buildModel({ ...d, lines: d.lines.filter((l) => toDay(l.date) < cut) }, cut);
  assert.ok(m.otherWeekly < 5_000, `other weekly ${m.otherWeekly}`);
});

test('payer lapse study: a payer that went silent counts as a lapse', () => {
  const d = load('distributor');
  const h = new History(d, AS_OF);
  const base = lapseStudy(h, AS_OF);
  assert.ok(base.payers > 0 && base.rate > 0 && base.rate < 0.5);
  // looked at from a year later with no new money in, every payer has lapsed
  const later = lapseStudy(h, AS_OF + 365);
  assert.ok(later.lapses >= base.payers);
  assert.ok(later.rate > base.rate);
});
