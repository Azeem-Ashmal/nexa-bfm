import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eventOf, hijri, isWeekend, toDay } from '../engine/dates.js';
import { Rng } from '../engine/rng.js';
import { vatDueDay, detectRecurring } from '../engine/schedule.js';
import { instalment, effectiveAnnualRate } from '../engine/scenario.js';
import { History } from '../engine/history.js';
import { buildModel } from '../engine/model.js';
import { forecast13 } from '../engine/forecast.js';
import { assessLoan, maxSafeLoan } from '../engine/loan.js';
import { defaultLoan, loanCashIn } from '../engine/scenario.js';
import { position } from '../engine/position.js';
import type { CustomerData } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const AS_OF = toDay('2026-12-01');

test('Hijri calendar: Ramadan 1447 starts around 18–19 Feb 2026, Eid al-Fitr follows', () => {
  assert.equal(hijri(toDay('2026-02-25')).month, 9);
  assert.equal(eventOf(toDay('2026-03-05')), 'ramadan');
  assert.equal(eventOf(toDay('2026-03-21')), 'eid-al-fitr');
  assert.equal(eventOf(toDay('2026-09-23')), 'national-holiday');
});

test('KSA weekend is Friday and Saturday', () => {
  assert.equal(isWeekend(toDay('2026-12-04')), true); // Friday
  assert.equal(isWeekend(toDay('2026-12-05')), true); // Saturday
  assert.equal(isWeekend(toDay('2026-12-06')), false); // Sunday
});

test('the random numbers repeat for the same seed', () => {
  const a = new Rng('x|1'), b = new Rng('x|1');
  for (let i = 0; i < 100; i++) assert.equal(a.next(), b.next());
});

test('VAT is due on the last day of the month after the period', () => {
  assert.equal(vatDueDay(toDay('2026-03-31')), toDay('2026-04-30'));
  assert.equal(vatDueDay(toDay('2026-01-31')), toDay('2026-02-28'));
});

test('instalments: flat and reducing balance', () => {
  // 120,000 over 12 months at 10% flat: 12,000 profit, 11,000 a month
  assert.equal(Math.round(instalment({ amount: 120_000, tenorMonths: 12, annualRate: 0.1, rateType: 'flat' })), 11_000);
  // reducing balance at 12% a year: the standard annuity
  assert.equal(Math.round(instalment({ amount: 100_000, tenorMonths: 12, annualRate: 0.12, rateType: 'reducing' })), 8_885);
  // 10% flat costs close to 18% a year in truth
  const ear = effectiveAnnualRate({ amount: 100_000, tenorMonths: 24, annualRate: 0.1, rateType: 'flat', feePct: 0 });
  assert.ok(ear > 0.17 && ear < 0.21, `got ${ear}`);
});

test('a missing month is left out, never counted as zero', () => {
  const g = load('grocer');
  const h = new History(g, AS_OF);
  const march = h.months().find((r) => r.month === '2026-03')!;
  assert.equal(march.held, false);
  const pos = position(g, buildModel(g, AS_OF));
  assert.ok(pos.dataQuality.missingMonths.includes('2026-03'));
  assert.ok(pos.average.moneyIn > 200_000);
});

test('payroll, rent and loans are found as regular payments', () => {
  const p = load('pharmacy');
  const h = new History(p, AS_OF);
  const pats = detectRecurring(h, p);
  assert.ok(pats.some((x) => x.what === 'Payroll' && x.cadence === 'monthly'));
  assert.ok(pats.some((x) => x.what === 'Rent' && x.cadence === 'half-yearly'));
  assert.ok(pats.some((x) => x.flow === 'debt' && x.what.includes('Al Rajhi')));
});

test('a loan on the credit report but not in the statements is still counted', () => {
  const w = load('workshop');
  const pos = position(w, buildModel(w, AS_OF));
  assert.ok(pos.debt.unseen.some((u) => u.lender.includes('Saudi Investment Bank')));
});

test('the forecast is the same every time for the same data', () => {
  const b = load('bakery');
  const m = buildModel(b, AS_OF);
  const a1 = forecast13(m, { paths: 300 }), a2 = forecast13(m, { paths: 300 });
  assert.deepEqual(a1.weeks, a2.weeks);
});

test('a loan is spent when it arrives: it never props up the balance, unless it is kept', () => {
  const m = buildModel(load('bakery'), AS_OF);
  const l = { ...defaultLoan(m), amount: 150_000 };
  const spent = assessLoan(m, l, { paths: 300 }), kept = assessLoan(m, { ...l, keptShare: 1 }, { paths: 300 });
  assert.ok(spent.term.with.months.every((x, k) => x.p50 <= spent.term.without.months[k]!.p50 + 1), 'no month is better off for having borrowed');
  assert.ok(kept.term.with.months[0]!.p50 > spent.term.with.months[0]!.p50 + 140_000, 'kept money stays in the account');
  assert.ok(maxSafeLoan(m, l, { paths: 300 }).amount <= maxSafeLoan(m, { ...l, keptShare: 1 }, { paths: 300 }).amount);
  // a refinance that costs more than it brings in still takes the gap out of the account
  assert.equal(loanCashIn({ amount: 100, feePct: 0 }, 130), -30);
  assert.equal(loanCashIn({ amount: 100, feePct: 0 }, 60), 0);
});

test('a loan lowers cash at the end of its term and is compared on the same futures', () => {
  const b = load('bakery');
  const m = buildModel(b, AS_OF);
  const l = { ...defaultLoan(m), amount: 150_000 };
  const r = assessLoan(m, l, { paths: 300 });
  assert.ok(r.impact.cashAtEnd.with < r.impact.cashAtEnd.without);
  assert.ok(r.impact.profitMarginChangePts < 0);
  assert.ok(r.impact.monthlyInstalment > 6_000 && r.impact.monthlyInstalment < 8_000);
});
