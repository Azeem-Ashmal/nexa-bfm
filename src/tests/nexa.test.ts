/**
 * BFM fits Nexa, never runs beside it: it calibrates Nexa's Scorecard rather than keeping its own, takes
 * lending settings from Nexa's Bank settings where they are given, and checks Nexa's own sizing forward.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gradeChances, nexaScore, rankAgreement, STAND_IN_CARD, suggestWeights, updateGradeChances, type Case, type ScoreFeatures } from '../engine/nexacard.js';
import { analyse, defaultAsOf } from '../engine/index.js';
import { Rng } from '../engine/rng.js';
import type { CustomerData } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;

/** Cases whose default chance is driven by the cash cushion alone. */
function cushionCases(n = 300): Case[] {
  const rng = new Rng('nexa-test');
  return Array.from({ length: n }, (_, i) => {
    const f: ScoreFeatures = { cushionWeeks: rng.next() * 10, marginAfterAll: rng.next() * 0.2, trend: rng.normal() * 0.1, debtShare: rng.next() * 0.2, concentration: rng.next() * 0.6, volatility: 0.05 + rng.next() * 0.2 };
    return { id: `b${i % 5}`, features: f, pd: 0.4 / (1 + f.cushionWeeks) };
  });
}

test('Nexa scorecard structure: weighted 0–100 points and grades A ≥94 … E <72', () => {
  const best: ScoreFeatures = { cushionWeeks: 20, marginAfterAll: 0.3, trend: 0.2, debtShare: 0, concentration: 0.1, volatility: 0.03 };
  const worst: ScoreFeatures = { cushionWeeks: 0, marginAfterAll: -0.2, trend: -0.4, debtShare: 0.5, concentration: 0.9, volatility: 0.5 };
  assert.equal(nexaScore(STAND_IN_CARD, best).total, 100);
  assert.equal(nexaScore(STAND_IN_CARD, best).grade, 'A');
  assert.equal(nexaScore(STAND_IN_CARD, worst).grade, 'E');
  assert.ok(nexaScore(STAND_IN_CARD, worst).total < 72);
});

test('calibration: grades get a default chance, suggested weights find the item that drives risk', () => {
  const cases = cushionCases();
  const g = gradeChances(STAND_IN_CARD, cases);
  assert.equal(g.grades.reduce((s, x) => s + x.cases, 0), cases.length);
  const w = suggestWeights(STAND_IN_CARD, cases);
  assert.ok(Math.abs(w.reduce((s, v) => s + v, 0) - 1) < 0.01, 'weights sum to 1');
  assert.ok(w.every((v) => v >= 0), 'no item may earn points for risk');
  const cushion = STAND_IN_CARD.items.findIndex((i) => i.id === 'cushionWeeks');
  assert.equal(w.indexOf(Math.max(...w)), cushion, 'cash on hand gets the most weight');
  assert.ok(rankAgreement(STAND_IN_CARD, cases, w) > rankAgreement(STAND_IN_CARD, cases), 'the suggested weights rank risk better');
});

test('grade chances move to observed default rates by credibility', () => {
  const sim = [{ grade: 'C', cases: 10, businesses: 2, meanPd: 0.05 }];
  const none = updateGradeChances(sim, []);
  assert.equal(none[0]!.chance, 0.05);
  assert.equal(none[0]!.credibility, 0);
  const obs = Array.from({ length: 50 }, (_, i) => ({ grade: 'C', defaulted: i < 10 })); // 20% observed
  const u = updateGradeChances(sim, obs, { k0: 50 });
  assert.equal(u[0]!.credibility, 0.5);
  assert.ok(Math.abs(u[0]!.chance! - 0.125) < 1e-9, 'halfway between 5% and 20%');
});

test('settings come from Nexa when given, stand-ins only when not', () => {
  const d = load('pharmacy');
  const asOf = defaultAsOf(d);
  const o = { withPlan: false, withStress: false, withCalibration: false, paths: 200 } as const;
  const bare = analyse(d, asOf, o);
  assert.ok(bare.settingsSource.every((s) => s.from === 'stand-in'));
  assert.equal(bare.nexaSizingCheck, null, 'no Nexa sizing given, so none is checked');
  const withNexa = analyse({ ...d, nexa: { source: 'test', bankSettings: { turnoverCapShare: 0.1, productMaximum: 150_000, annualRate: 0.08, permittedTenors: [12, 36], lgd: 0.4 }, sizing: { indicativeAmount: 120_000, tenorMonths: 36 } } }, asOf, o);
  const from = Object.fromEntries(withNexa.settingsSource.map((s) => [s.setting, s.from]));
  assert.equal(from['Turnover cap, share of yearly sales'], 'Nexa');
  assert.equal(from['Profit rate a year'], 'Nexa');
  assert.equal(from['Lowest debt cover accepted'], 'stand-in');
  assert.equal(withNexa.loanTemplate.annualRate, 0.08);
  assert.equal(withNexa.loanTemplate.tenorMonths, 12, 'nearest permitted tenor to 24 (ties go to the first)');
  assert.ok(withNexa.safeLoan!.amount <= 150_000, 'never above Nexa\'s product maximum');
  assert.equal(withNexa.audit.assumptions.lgd, 0.4);
  assert.ok(withNexa.nexaSizingCheck, 'Nexa\'s indicative amount is checked forward');
  assert.equal(withNexa.nexaSizingCheck!.amount, 120_000);
  assert.ok(['comfortable', 'tight', 'risky'].includes(withNexa.nexaSizingCheck!.assessment.verdict.level));
  // the owner hears the bank's figure, never a second BFM amount beside it
  const borrow = withNexa.brief.points.filter((p) => p.kind === 'borrow');
  assert.equal(borrow.length, 1);
  assert.match(borrow[0]!.text, /bank's figure of SAR 120,000/);
});

test('the bank\'s debt-cover floor from Nexa replaces the 1.25 stand-in everywhere it is used', () => {
  const d = load('restaurant');
  const asOf = defaultAsOf(d);
  const o = { withPlan: false, withStress: false, withCalibration: false, withCredit: false, paths: 200 } as const;
  const strict = analyse({ ...d, nexa: { bankSettings: { debtCoverFloor: 3 } } }, asOf, o);
  assert.equal(strict.audit.assumptions.debtCoverFloor, 3);
  const cover = strict.position.signals.find((s) => s.id === 'cover');
  if (cover) assert.match(cover.detail, /3 times or more/);
  const loose = analyse({ ...d, nexa: { bankSettings: { debtCoverFloor: 0.5 } } }, asOf, o);
  assert.ok(loose.safeLoan!.amount >= strict.safeLoan!.amount, 'a stricter floor never allows a larger loan');
});
