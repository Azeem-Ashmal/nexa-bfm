/** The UK settings, and proof that Saudi businesses are untouched by them. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COUNTRIES, countryOfStatement, easter, localise, say, signsOf, ukHolidays } from '../engine/country.js';
import { fromDay, toDay } from '../engine/dates.js';
import { analyse } from '../engine/index.js';
import { autoLabel, parseNumber, relabel } from '../engine/ingest.js';
import { buildModel } from '../engine/model.js';
import { vatDueDay } from '../engine/schedule.js';
import type { CustomerData } from '../engine/types.js';

const grocer = () => JSON.parse(readFileSync('data/grocer.json', 'utf8')) as CustomerData;

test('UK VAT is due one month and seven days after the period; Saudi dates are unchanged', () => {
  assert.equal(fromDay(vatDueDay(toDay('2026-09-30'), COUNTRIES.GB)), '2026-11-07');
  assert.equal(fromDay(vatDueDay(toDay('2026-12-31'), COUNTRIES.GB)), '2027-02-07');
  assert.equal(fromDay(vatDueDay(toDay('2026-09-30'))), '2026-10-31');
});

test('with no VAT return held, the UK quarter is read from the last HMRC payment', () => {
  const d = grocer();
  const uk: CustomerData = { ...d, country: 'GB', vatReturns: [], lines: d.lines.filter((l) => l.label !== 'VAT payment').concat(
    { ...d.lines.at(-1)!, date: '2026-11-09', description: 'HMRC VAT', counterparty: 'HMRC VAT', moneyIn: 0, moneyOut: 9000, label: 'VAT payment', marks: [] }).sort((a, b) => (a.date < b.date ? -1 : 1)) };
  const next = buildModel(uk, toDay('2026-12-01')).vat.periods[0]!;
  assert.deepEqual([fromDay(next.periodStart), fromDay(next.periodEnd), fromDay(next.dueDay)], ['2026-10-01', '2026-12-31', '2027-02-07']);
});

test('England and Wales bank holidays match the published dates, substitutes included', () => {
  const list = (y: number) => [...ukHolidays(y)].sort((a, b) => a - b).map(fromDay);
  assert.equal(fromDay(easter(2026)), '2026-04-05');
  assert.equal(fromDay(easter(2027)), '2027-03-28');
  // 26 December 2026 is a Saturday: its bank holiday moves to Monday the 28th
  assert.deepEqual(list(2026), ['2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-26', '2026-12-28']);
  // both Christmas and Boxing Day 2027 fall on a weekend: Monday and Tuesday are taken instead
  assert.deepEqual(list(2027).slice(-4), ['2027-12-25', '2027-12-26', '2027-12-27', '2027-12-28']);
  assert.equal(COUNTRIES.GB.eventOf(toDay('2026-03-05')), 'none', 'Ramadan is not a UK event');
});

test('UK bank wording is labelled, and "rent" is not found in "current account"', () => {
  const out = (d: string) => autoLabel(d, '', 0, 100, 'GB');
  assert.equal(out('HMRC VAT').label, 'VAT payment');
  assert.equal(out('HMRC PAYE NIC').label, 'GOSI');
  assert.equal(out('HMRC CORPORATION TAX').label, 'Income tax and zakat');
  assert.equal(out('BACS WAGES').label, 'Payroll');
  assert.equal(out('DD BRITISH GAS BUSINESS').label, 'Bill payment');
  assert.equal(out('STANDING ORDER QUARTERLY RENT').label, 'Rent');
  assert.equal(out('FASTER PAYMENT FROM CURRENT ACCOUNT 1234 NORTH FOODS').label, 'Supplier payment');
  assert.ok(out('DD LOMBARD HIRE PURCHASE').marks.includes('Loan instalment'));
  assert.ok(!out('PREMIUM CHEMISTS LTD').marks.includes('Loan instalment'), 'no "emi" inside other words');
  assert.equal(autoLabel('SUMUP PAYMENTS', '', 100, 0, 'GB').label, 'Card settlement');
  assert.equal(parseNumber('£1,234.50'), 1234.5);
  assert.equal(parseNumber('-£20.00'), -20);
});

test('a statement is read as UK only when its own words say so', () => {
  assert.equal(countryOfStatement('Date,Details\n01/02/2026,HMRC VAT\n02/02/2026,BACS WAGES'), 'GB');
  assert.equal(countryOfStatement('01/02/2026,SADAD BILL'), 'SA');
  assert.equal(countryOfStatement('01/02/2026,Transfer'), null);
  assert.equal(countryOfStatement('01/02/2026,GOSI\nGBP transfer\nGBP transfer'), null, 'both: do not guess');
});

test('the same sentences in UK words, and running the swap twice changes nothing', () => {
  const uk = say('Suppliers take 71 halalas of every riyal, about SAR 2,546 a year. −SAR 40 went to ZATCA for zakat and GOSI.', 'GB');
  assert.equal(uk, 'Suppliers take 71 pence of every pound, about £2,546 a year. −£40 went to HMRC for corporation tax and PAYE and National Insurance.');
  assert.equal(say(uk, 'GB'), uk);
  assert.equal(say('SAR 5'), 'SAR 5');
  const x = { a: ['SAR 5'], n: [1, 2] };
  assert.equal(localise(x), x, 'Saudi results are the same object, untouched');
});

test('a UK business gets a UK answer throughout; the Saudi one is byte for byte the same with the country named', () => {
  const o = { paths: 300, planPaths: 200 };
  const sa = analyse(grocer(), '2026-12-01', o);
  const named = analyse({ ...grocer(), country: 'SA' }, '2026-12-01', o);
  assert.deepEqual({ ...named, audit: null }, { ...sa, audit: null });
  const uk = analyse({ ...grocer(), country: 'GB' }, '2026-12-01', o);
  const strings: string[] = [];
  JSON.stringify(uk, (_, v) => { if (typeof v === 'string') strings.push(v); return v; });
  // names of real parties in the sample's own statements are data, not wording
  const own = new Set(grocer().lines.flatMap((l) => [l.counterparty, l.description]));
  const left = strings.filter((s) => /\bSAR\b|zakat|halala|riyal|\bGOSI\b|ZATCA|Ramadan|\bEid\b/i.test(s) && !own.has(s));
  assert.deepEqual(left, []);
  assert.equal(uk.country, 'GB');
  assert.equal(uk.quant!.macro, null);
  assert.equal(uk.loanTemplate.rateType, 'reducing');
  const m = buildModel({ ...grocer(), country: 'GB' }, toDay('2026-12-01'));
  assert.ok(m.vat.periods.every((p) => fromDay(p.dueDay).endsWith('-07')));
});

test('the reason for a guess names what the statement says, and a plain one gives none', () => {
  assert.deepEqual(signsOf('01/02/2026,FASTER PAYMENT ACME\n02/02/2026,HMRC VAT', 'GB'), ['HMRC', 'Faster Payments']);
  assert.deepEqual(signsOf('SADAD BILL', 'SA'), ['SADAD']);
  // every guess can say why
  for (const t of ['GBP a\nGBP b', '£1 £2', 'FPI X\nFPO Y', 'PAYE NATIONAL INSURANCE', 'SORT CODE 1 BACS']) assert.ok(signsOf(t, countryOfStatement(t)!).length > 0, t);
  for (const t of ['SAR 10', 'MADA POS', 'WPS', 'EJAR', 'zakat', 'riyal', 'راتب', 'GOSI', 'ZATCA']) assert.ok(signsOf(t, countryOfStatement(t)!).length > 0, t);
});

test('changing the country labels the lines again, keeps labels that came with the file, and can be undone', () => {
  const line = (description: string, moneyOut: number, label?: string) => ({ date: '2026-03-02', account: 'A', description, counterparty: '', moneyIn: 0, moneyOut, balance: 0, ...autoLabel(description, '', 0, moneyOut, 'SA'), ...(label ? { label } : {}) }) as CustomerData['lines'][number];
  const sa = [line('HMRC VAT', 900), line('HMRC PAYE', 400), line('ACME LTD', 50, 'Rent')];
  const uk = relabel(sa, 'SA', 'GB');
  assert.deepEqual(uk.map((l) => l.label), ['VAT payment', autoLabel('HMRC PAYE', '', 0, 400, 'GB').label, 'Rent']);
  assert.notDeepEqual(uk, sa);
  assert.deepEqual(relabel(uk, 'GB', 'SA'), sa);
});
