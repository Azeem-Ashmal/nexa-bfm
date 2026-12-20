/**
 * The owner's cards: "Can I afford it?", "Bills coming up", "Customers who pay on a rhythm" and "This week's note".
 * Each is checked against the forecast it is built from, so the cards can never disagree with the page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afford, analyse, billWeeks, defaultAsOf, forecast13, JARGON, weeklyNote } from '../engine/index.js';
import { buildModel, detectReceipts, receiptRhythms } from '../engine/model.js';
import { billLabel, payerStatuses, prettyName, troubleOf, AFFORD_TIGHT } from '../engine/owner.js';
import { toDay } from '../engine/dates.js';
import type { CustomerData } from '../engine/types.js';

const IDS = ['pharmacy', 'restaurant', 'grocer', 'bakery', 'distributor', 'workshop', 'coffee'];
const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const modelOf = (d: CustomerData) => buildModel(d, toDay(defaultAsOf(d)));
const O = { paths: 400, bandK: 1.4 };
const analysed = new Map<string, ReturnType<typeof analyse>>();
const analysis = (id: string) => {
  if (!analysed.has(id)) analysed.set(id, analyse(load(id), defaultAsOf(load(id)), { paths: 300, planPaths: 150, withStress: false, withCalibration: false, withCredit: false, withQuant: false }));
  return analysed.get(id)!;
};

test('can I afford it: no plan gives the page forecast, and spending more never leaves more', () => {
  for (const id of ['grocer', 'distributor', 'workshop']) {
    const m = modelOf(load(id));
    const base = forecast13(m, O);
    const none = afford(m, {}, O);
    assert.equal(none.lowest.p50, base.lowest.p50, `${id}: an empty plan should match the forecast`);
    assert.equal(none.endP50, base.endP50, id);
    const spend = afford(m, { spendNow: 100_000 }, O);
    assert.ok(spend.lowest.p50 <= none.lowest.p50 - 99_000, `${id}: SAR 100,000 spent today should lower the low by about that`);
    const hire = afford(m, { hireMonthly: 10_000 }, O);
    assert.ok(hire.endP50 < none.endP50, `${id}: a hire should leave less cash in 13 weeks`);
    if (none.maxSpendNow > 0) {
      const r = afford(m, { spendNow: none.maxSpendNow }, O);
      assert.ok(r.trouble <= AFFORD_TIGHT + 1e-9, `${id}: the largest safe spend should itself be safe (${r.trouble})`);
    }
  }
});

test('can I afford it: verdicts follow the chance of trouble', () => {
  const m = modelOf(load('grocer'));
  const big = afford(m, { spendNow: m.cash0 + m.overdraftLimit }, O);
  assert.equal(big.verdict, 'no', 'spending every riyal and the overdraft cannot be affordable');
  assert.ok(big.trouble > 0.5);
});

test('rhythm payers: the forecast keeps exactly the ones still expected', () => {
  for (const id of IDS) {
    const d = load(id), m = modelOf(d);
    const all = receiptRhythms(m.history, m.asOf);
    assert.deepEqual(detectReceipts(m.history, m.asOf), all.filter((r) => r.expected).map(({ expected: _, ...r }) => r), id);
    assert.deepEqual(m.receipts.map((r) => r.payer).sort(), all.filter((r) => r.expected).map((r) => r.payer).sort(), id);
  }
});

test('rhythm payers: a customer whose last payment is missing shows as late', () => {
  const d = load('distributor');
  const lines = d.lines.filter((l) => l.counterparty === 'Riyadh Hypermarkets' && l.moneyIn > 0).sort((a, b) => a.date.localeCompare(b.date));
  const lastDate = lines[lines.length - 1]!.date;
  const asOf = defaultAsOf(d);
  const cut = { ...d, lines: d.lines.filter((l) => !(l.counterparty === 'Riyadh Hypermarkets' && l.date === lastDate)) };
  const m = buildModel(cut, toDay(asOf));
  const p = payerStatuses(m).find((x) => x.payer === 'Riyadh Hypermarkets');
  assert.ok(p, 'the payer should still be listed');
  assert.ok(p.status === 'late' || p.status === 'stopped', `expected late, got ${p.status}`);
  assert.ok(p.daysLate >= 4);
  for (const x of payerStatuses(m)) {
    const over = toDay(asOf) - toDay(x.nextExpected);
    if (x.status === 'late') assert.ok(over >= 4);
    if (x.status === 'on-time') assert.ok(toDay(x.nextExpected) - toDay(asOf) >= 7);
  }
});

test('bills coming up: every known payment and VAT bill in the 13 weeks, once, in its week', () => {
  for (const id of IDS) {
    const a = analysis(id);
    const f = a.forecast;
    if (!f) continue;
    const weeks = billWeeks(f);
    assert.equal(weeks.length, f.weeks.length, id);
    const end = new Date(Date.parse(`${f.weeks[f.weeks.length - 1]!.weekStart}T00:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10);
    const want = f.payments.filter((p) => p.date < end).reduce((s, p) => s + p.amount, 0) + f.vat.filter((v) => v.due < end).reduce((s, v) => s + v.p50, 0);
    const got = weeks.reduce((s, w) => s + w.small.amount + w.items.reduce((t, x) => t + x.amount, 0), 0);
    assert.ok(Math.abs(want - got) < 1 + weeks.length, `${id}: bills add to ${got}, payments to ${want}`);
    assert.equal(weeks.filter((w) => w.tightest).length, 1, id);
    assert.equal(weeks.find((w) => w.tightest)!.p50, f.lowest.p50, id);
    for (const w of weeks) for (const x of w.items) assert.ok(!/undefined|NaN/.test(x.label + x.labelAr), `${id}: ${x.label}`);
  }
});

test("this week's note: short, plain, and in both languages for every business", () => {
  for (const id of IDS) {
    const a = analysis(id);
    for (const lang of ['en', 'ar'] as const) {
      const n = weeklyNote(a, lang);
      if (!a.forecast) { assert.equal(n, null); continue; }
      assert.ok(n && n.lines.length >= 3 && n.lines.length <= 6, `${id} ${lang}: ${n?.lines.length} lines`);
      const text = n.lines.join(' ');
      assert.ok(!/NaN|undefined|Infinity/.test(text), `${id} ${lang}: ${text}`);
      assert.ok(text.length < 600, `${id} ${lang}: too long for a phone message (${text.length})`);
      if (lang === 'ar') assert.ok(/[\u0600-\u06FF]/.test(text) && !/\b(Cash|Due|week)\b/.test(text), `${id}: Arabic note has English words: ${text}`);
      else for (const w of JARGON) assert.ok(!new RegExp(`\\b${w.trim()}\\b`, 'i').test(text), `${id}: note uses "${w}"`);
    }
    assert.equal(troubleOf(a.forecast ?? { overdraftLimit: 0, probBeyondLimit: 0, probBelowZero: 0 }) >= 0, true);
  }
});

test('names the owner would use', () => {
  assert.equal(prettyName('SAUDI ELECTRICITY CO'), 'Saudi Electricity Co');
  assert.equal(prettyName('STC'), 'STC');
  assert.equal(prettyName('Nayifat Finance'), 'Nayifat Finance');
  assert.equal(billLabel({ what: 'Loan instalment, Saudi Investment Bank (on the credit report, not seen in these statements)', counterparty: 'Saudi Investment Bank', flow: 'debt' }), 'Saudi Investment Bank instalment');
  assert.equal(billLabel({ what: 'Owner drawings, Faisal Al Dosari', counterparty: 'Faisal Al Dosari', flow: 'owner' }), 'Owner drawings');
});
