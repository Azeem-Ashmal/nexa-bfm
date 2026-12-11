/**
 * Real exports: a plain bank CSV (no Nexa labels) must read cleanly and give the same picture as the labelled sample.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  analyse, assembleBusiness, autoLabel, defaultAsOf, derivePeriods, detectColumns, parseCsv, parseDate, parseNumber, readBureau, readStatement, readVat, labelBreakdown,
  type BusinessProfile,
} from '../engine/index.js';
import type { CustomerData } from '../engine/types.js';

const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const fast = { paths: 600, planPaths: 200, withStress: false, withCalibration: false } as const;

test('numbers: commas, brackets, CR/DR, currency, Arabic digits', () => {
  assert.equal(parseNumber('1,234.50'), 1234.5);
  assert.equal(parseNumber('(1,234.50)'), -1234.5);
  assert.equal(parseNumber('SAR 2,000'), 2000);
  assert.equal(parseNumber('500.00 DR'), -500);
  assert.equal(parseNumber('500.00 CR'), 500);
  assert.equal(parseNumber('1.234,50'), 1234.5);
  assert.equal(parseNumber('١٢٣٤'), 1234);
  assert.equal(parseNumber('-12'), -12);
  assert.ok(Number.isNaN(parseNumber('abc')));
  assert.ok(Number.isNaN(parseNumber('')));
});

test('dates: ISO, day-first, month-first, month names, Excel serial; bad dates refused', () => {
  assert.equal(parseDate('2025-03-04'), '2025-03-04');
  assert.equal(parseDate('04/03/2025', 'dmy'), '2025-03-04');
  assert.equal(parseDate('04/03/2025', 'mdy'), '2025-04-03');
  assert.equal(parseDate('4-Mar-2025'), '2025-03-04');
  assert.equal(parseDate('Mar 4, 2025'), '2025-03-04');
  assert.equal(parseDate('45720'), '2025-03-04');
  assert.equal(parseDate('31/02/2025'), null);
  assert.equal(parseDate('Total'), null);
});

test('CSV: quotes, semicolons, a title block above the header, Arabic headers', () => {
  const t = parseCsv('﻿Account Statement\r\nAl Rajhi,,,\r\nDate;Description;Debit;Credit;Balance\r\n01/03/2025;"POS, settlement ""A""";;1.000,00;5.000,00\r\n');
  assert.deepEqual(t.headers, ['Date', 'Description', 'Debit', 'Credit', 'Balance']);
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0]![1], 'POS, settlement "A"');
  const m = detectColumns(['التاريخ', 'البيان', 'مدين', 'دائن', 'الرصيد']);
  assert.deepEqual(m, { date: 0, description: 1, moneyOut: 2, moneyIn: 3, balance: 4 });
});

test('labels: the lines the engine depends on get the right label and marks', () => {
  assert.equal(autoLabel('POS SETTLEMENT MADA', '', 100, 0).label, 'Card settlement');
  assert.equal(autoLabel('SALARY MARCH', '', 0, 100).label, 'Payroll');
  assert.equal(autoLabel('GOSI CONTRIBUTION', '', 0, 100).label, 'GOSI');
  assert.equal(autoLabel('MONTHLY RENT - EJAR', '', 0, 100).label, 'Rent');
  assert.equal(autoLabel('VAT PAYMENT ZATCA', '', 0, 100).label, 'VAT payment');
  assert.equal(autoLabel('ZAKAT 2024', '', 0, 100).label, 'Income tax and zakat');
  assert.ok(autoLabel('FINANCING INSTALMENT 12/36', 'Tamweel', 0, 100).marks.includes('Loan instalment'));
  assert.ok(autoLabel('LOAN DISBURSEMENT', '', 100, 0).marks.includes('Loan money received'));
  assert.ok(autoLabel('OWNER DRAWINGS', '', 0, 100).marks.includes('Money from or to the owners'));
  assert.ok(autoLabel('TRANSFER BETWEEN OWN ACCOUNTS', '', 100, 0).marks.includes('Transfer between own accounts'));
  assert.equal(autoLabel('TRANSFER TO GULF SUPPLIES', 'Gulf Supplies', 0, 100).label, 'Supplier payment');
  assert.equal(autoLabel('TRANSFER FROM CLIENT', '', 100, 0).label, 'Transfer in');
});

test('unreadable rows are counted, not guessed; Hijri dates are called out', () => {
  const t = parseCsv('Date,Description,Debit,Credit,Balance\n2025-01-02,Sale,,100,100\nTotal,,,100,\n1446/07/01,Sale,,5,105\n2025-01-03,No amount,,,100\n');
  const r = readStatement(t, { map: detectColumns(t.headers), account: 'Main' });
  assert.equal(r.lines.length, 1);
  assert.ok(r.notes.some((n) => /Hijri/.test(n)));
  assert.ok(r.notes.some((n) => /no readable date/.test(n)));
});

test('balances are built when the file has none, and rebuilt when they disagree with the movements', () => {
  const none = parseCsv('Date,Description,Debit,Credit\n2025-01-02,A,,100\n2025-01-03,B,30,\n');
  const r1 = readStatement(none, { map: detectColumns(none.headers), account: 'Main', openingBalance: 1000 });
  assert.deepEqual(r1.lines.map((l) => l.balance), [1100, 1070]);
  const bad = parseCsv('Date,Description,Debit,Credit,Balance\n2025-01-02,A,,100,999\n2025-01-03,B,30,,5\n2025-01-04,C,30,,1\n');
  const r2 = readStatement(bad, { map: detectColumns(bad.headers), account: 'Main' });
  assert.ok(r2.notes.some((n) => /rebuilt/.test(n)));
});

test('a month with no statement is not held; edge months are kept when the file starts and ends at the month edge', () => {
  const mk = (date: string) => ({ date, account: 'A', description: '', counterparty: '', moneyIn: 1, moneyOut: 0, balance: 1, label: 'Transfer in' as const, marks: [] });
  const p = derivePeriods([mk('2025-01-02'), mk('2025-01-30'), mk('2025-03-01'), mk('2025-03-29')]);
  assert.deepEqual(p, [{ account: 'A', from: '2025-01-01', to: '2025-01-31' }, { account: 'A', from: '2025-03-01', to: '2025-03-31' }]);
  const q = derivePeriods([mk('2025-01-15'), mk('2025-02-10')]);
  assert.equal(q[0]!.from, '2025-01-15');
});

test('VAT and credit-report files', () => {
  const v = readVat(parseCsv('Period start,Period end,Standard rated sales,Net VAT due\n01/01/2025,31/03/2025,"300,000","12,000"\n'));
  assert.deepEqual(v.returns, [{ periodStart: '2025-01-01', periodEnd: '2025-03-31', standardRatedSales: 300000, netVatDue: 12000 }]);
  const b = readBureau(parseCsv('Lender,Product,Status,Monthly instalment,Outstanding,Maturity\nBank X,Term loan,Active,"4,000","90,000",2027-06-30\n'));
  assert.equal(b.facilities[0]!.monthlyInstalment, 4000);
  assert.equal(b.facilities[0]!.maturity, '2027-06-30');
});

/** A plain bank export of a sample business: no labels, no marks, no periods. */
function asBankCsv(d: CustomerData): string {
  const rows = ['Transaction Date,Details,Beneficiary,Debit,Credit,Balance,Account'];
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  for (const l of d.lines) rows.push([l.date.split('-').reverse().join('/'), q(l.description), q(l.counterparty), l.moneyOut || '', l.moneyIn || '', l.balance, l.account].join(','));
  return rows.join('\n');
}

test('a plain bank CSV of a sample business gives much the same picture as the labelled sample', () => {
  for (const id of ['pharmacy', 'restaurant', 'workshop']) {
    const d = load(id);
    const t = parseCsv(asBankCsv(d));
    const imp = readStatement(t, { map: detectColumns(t.headers), account: 'Main' });
    assert.equal(imp.lines.length, d.lines.length, `${id}: every line read`);
    const profile: BusinessProfile = {
      name: d.customer.name, crNumber: d.customer.crNumber, industryLine: d.customer.industryLine, city: d.customer.city, establishmentDate: d.customer.establishmentDate,
      overdraftLimit: d.customer.overdraftLimit, owners: d.customer.owners, relatedParties: d.customer.relatedParties, vatFiling: d.vatFiling,
    };
    const { data } = assembleBusiness('u-test', profile, [{ id: 'f', auto: true, lines: imp.lines, periods: derivePeriods(imp.lines) }, { id: 'v', vat: d.vatReturns }, { id: 'b', bureau: d.bureau }]);
    const asOf = defaultAsOf(d);
    const a = analyse(d, asOf, fast), b = analyse(data, asOf, fast);
    assert.ok(b.forecast, `${id}: a forecast is made from the plain export`);
    const rel = (x: number, y: number) => Math.abs(x - y) / Math.max(1, Math.abs(y));
    assert.ok(rel(b.position.average.moneyIn, a.position.average.moneyIn) < 0.05, `${id}: money in a month within 5% (${b.position.average.moneyIn} vs ${a.position.average.moneyIn})`);
    assert.ok(rel(b.position.cash, a.position.cash) < 0.001, `${id}: cash in the bank agrees`);
    assert.ok(Math.abs((b.position.margins.operating ?? 0) - (a.position.margins.operating ?? 0)) < 0.08, `${id}: margin within 8 points`);
    assert.ok(labelBreakdown(data.lines).some((r) => r.label === 'Card settlement' || r.label === 'Transfer in'));
  }
});

test('two overlapping statement files count each line once; own-account transfers between accounts are paired', () => {
  const mk = (date: string, account: string, inn: number, out: number, desc: string) => ({ date, account, description: desc, counterparty: '', moneyIn: inn, moneyOut: out, balance: 100, label: 'Transfer in' as const, marks: [] });
  const file1 = [mk('2025-01-02', 'A', 50, 0, 'x'), mk('2025-01-03', 'A', 0, 500, 'move'), mk('2025-01-03', 'B', 500, 0, 'move')];
  const profile: BusinessProfile = { name: 'T', crNumber: '', industryLine: 'Other', city: '', establishmentDate: '', overdraftLimit: 0, owners: [], relatedParties: [], vatFiling: 'quarterly' };
  const { data, notes } = assembleBusiness('u-t', profile, [{ id: '1', lines: file1 }, { id: '2', lines: file1.map((l) => ({ ...l })) }]);
  assert.equal(data.lines.length, 3);
  assert.ok(notes.some((n) => /more than one file/.test(n)));
  assert.ok(data.lines.filter((l) => l.marks.includes('Transfer between own accounts')).length === 2);
});
