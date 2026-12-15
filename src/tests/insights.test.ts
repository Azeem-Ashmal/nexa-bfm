/**
 * Findings that join data points: each fires on the business whose data plants it, stays quiet where it
 * should, carries only finite figures and plain words, and the book view finds shared counterparties.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyse, bookLinks, defaultAsOf, JARGON } from '../engine/index.js';
import { buildModel } from '../engine/model.js';
import { position } from '../engine/position.js';
import { findInsights } from '../engine/insights.js';
import { defaultLoan } from '../engine/scenario.js';
import { toDay } from '../engine/dates.js';
import type { CustomerData } from '../engine/types.js';

const IDS = ['pharmacy', 'restaurant', 'grocer', 'bakery', 'distributor', 'workshop', 'coffee'];
const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const fast = { paths: 400, planPaths: 300, withStress: false, withCalibration: false } as const;

test('findings: the planted ones are found, every figure finite, plain words, biggest first', () => {
  const found = new Map<string, string[]>();
  for (const id of IDS) {
    const d = load(id);
    const a = analyse(d, defaultAsOf(d), fast);
    const xs = a.insights!;
    found.set(id, xs.map((x) => x.id));
    for (let i = 1; i < xs.length; i++) assert.ok(xs[i - 1]!.size >= xs[i]!.size, `${id}: not biggest first`);
    for (const x of xs) {
      assert.ok(Number.isFinite(x.size) && x.size > 0, `${id}/${x.id}: size ${x.size}`);
      const text = [x.title, x.detail, x.action, x.how, ...x.figures.flat()].join(' ');
      assert.ok(!/NaN|undefined|null|Infinity|SAR -0\b/.test(text), `${id}/${x.id}: ${text}`);
      for (const w of JARGON) assert.ok(!new RegExp(`\\b${w.trim().replace(/[-]/g, '\\-')}\\b`, 'i').test(x.title + ' ' + x.detail), `${id}/${x.id}: uses "${w}"`);
    }
  }
  // what the sample data plants
  assert.ok(found.get('distributor')!.includes('cash-cycle'), 'distributor: customers pay weeks after the sale');
  assert.ok(found.get('distributor')!.includes('borrowed-balance'), 'distributor: new loan and owner money behind the balance');
  assert.ok(found.get('workshop')!.includes('cost-break'), 'workshop: sales falling, fixed costs flat');
  assert.ok(found.get('workshop')!.includes('timing'), 'workshop: overdraft days from timing');
  assert.ok(found.get('coffee')!.includes('cap-binds'), 'coffee: turnover cap binds');
  assert.ok(found.get('pharmacy')!.includes('payer-leverage'), 'pharmacy: the insurer holds more of the room than of sales');
  // and what it does not: card-paid businesses have no customer credit, nothing declines but the workshop
  for (const id of ['grocer', 'coffee', 'bakery', 'restaurant']) assert.ok(!found.get(id)!.includes('cash-cycle'), `${id}: no customer credit`);
  for (const id of IDS.filter((x) => x !== 'workshop')) assert.ok(!found.get(id)!.includes('cost-break'), `${id}: no cost break`);
  for (const id of IDS) assert.ok(!found.get(id)!.includes('vat-gap'), `${id}: clean VAT flagged`);
});

test('VAT against bank: a gap planted in one return is found; a month without a statement is not taken for one', () => {
  const d = load('bakery');
  const asOf = toDay(defaultAsOf(d));
  const i = d.vatReturns.length - 2;
  const planted = { ...d, vatReturns: d.vatReturns.map((v, k) => (k === i ? { ...v, standardRatedSales: Math.round(v.standardRatedSales * 1.4) } : v)) };
  const m = buildModel(planted, asOf, { method: 'glm' });
  const xs = findInsights(m, position(planted, m), planted, { paths: 200, loanTemplate: defaultLoan(m) });
  const v = xs.find((x) => x.id === 'vat-gap');
  assert.ok(v, 'planted gap not found');
  assert.ok(v.title.includes(planted.vatReturns[i]!.periodStart.slice(0, 7)), v.title);
  // the grocer's sample is missing March 2026: its quarter must not be read as undeclared takings
  const g = load('grocer');
  const gm = buildModel(g, toDay(defaultAsOf(g)), { method: 'glm' });
  assert.ok(!findInsights(gm, position(g, gm), g, { paths: 200, loanTemplate: defaultLoan(gm) }).some((x) => x.id === 'vat-gap'));
});

test('book links: a payer and a lender shared by two customers are found, one customer alone is not', () => {
  const a = load('distributor'), b = load('restaurant');
  const asOfA = defaultAsOf(a);
  // give the restaurant a catering customer that also buys from the distributor
  const payer = a.lines.find((l) => l.counterparty === 'Riyadh Hypermarkets')!;
  const b2: CustomerData = { ...b, lines: [...b.lines, { ...payer, account: b.lines[0]!.account, date: b.lines[b.lines.length - 1]!.date, moneyIn: 12_000, moneyOut: 0 }] };
  const links = bookLinks([{ id: 'distributor', name: 'D', data: a, asOf: asOfA }, { id: 'restaurant', name: 'R', data: b2, asOf: defaultAsOf(b2) }]);
  const shared = links.find((l) => l.counterparty === 'Riyadh Hypermarkets');
  assert.ok(shared && shared.role === 'payer' && shared.customers.length === 2);
  assert.ok(links.some((l) => l.role === 'lender' && /Emkan/.test(l.counterparty)), 'Emkan lends to both');
  assert.equal(bookLinks([{ id: 'distributor', name: 'D', data: a, asOf: asOfA }]).length, 0);
});
