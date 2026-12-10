/**
 * Real data is messier than sample data. Before any figure is worked out, the inputs are checked and
 * made safe: lines that cannot be read are set aside (and counted), never guessed at; problems that would
 * bend the figures are reported with how much money they touch, so a reviewer can judge them.
 *
 * The checks include the traps seen on live Nexa: loan instalments labelled "Supplier payment" (handled by
 * the Loan instalment mark), card settlements flagged "Possible duplicate" (kept: on live this is mostly a
 * false positive), and months with no statement (never counted as zero).
 */
import { toDay, type ISODate } from './dates.js';
import type { CustomerData, StatementLine } from './types.js';

export interface InputProblem {
  severity: 'stop' | 'warn' | 'note';
  code: string;
  message: string;
  count: number;
  /** Money on the lines concerned, where it applies. */
  amount?: number;
}

export interface InputCheck {
  /** False when the problems are bad enough that no figure should be shown. */
  usable: boolean;
  linesIn: number;
  linesUsed: number;
  problems: InputProblem[];
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s: unknown): s is ISODate => typeof s === 'string' && ISO.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`));
const amount = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : NaN);

/** Running balances worked out again from each account's first balance (for tests and what-ifs that edit lines). */
export function recomputeBalances(lines: StatementLine[]): StatementLine[] {
  const out = lines.map((l) => ({ ...l }));
  const byAcc = new Map<string, StatementLine[]>();
  out.forEach((l) => { if (!byAcc.has(l.account)) byAcc.set(l.account, []); byAcc.get(l.account)!.push(l); });
  const firstOrig = new Map<string, StatementLine>();
  for (const l of lines) if (!firstOrig.has(l.account)) firstOrig.set(l.account, l);
  for (const [acc, ls] of byAcc) {
    const f = firstOrig.get(acc)!;
    let bal = f.balance - f.moneyIn + f.moneyOut;
    for (const l of ls) { bal += l.moneyIn - l.moneyOut; l.balance = bal; }
  }
  return out;
}

/** Check the inputs and return a cleaned copy that the engine can always read. */
export function checkInput(d: CustomerData): { data: CustomerData; check: InputCheck } {
  const problems: InputProblem[] = [];
  const add = (severity: InputProblem['severity'], code: string, message: string, count: number, amt?: number) => {
    if (count > 0) problems.push({ severity, code, message, count, ...(amt !== undefined ? { amount: Math.round(amt) } : {}) });
  };
  const raw = Array.isArray(d.lines) ? d.lines : [];

  // lines that cannot be read at all
  let badDate = 0, badAmount = 0, both = 0, neg = 0, negAmt = 0;
  const lines: StatementLine[] = [];
  for (const l0 of raw) {
    if (!l0 || !validDate(l0.date)) { badDate++; continue; }
    let mi = amount(l0.moneyIn), mo = amount(l0.moneyOut);
    if (Number.isNaN(mi) && Number.isNaN(mo)) { badAmount++; continue; }
    mi = Number.isNaN(mi) ? 0 : mi; mo = Number.isNaN(mo) ? 0 : mo;
    // a negative amount in a money-in column is money out (and the other way round)
    if (mi < 0) { mo += -mi; negAmt += -mi; mi = 0; neg++; }
    if (mo < 0) { mi += -mo; negAmt += -mo; mo = 0; neg++; }
    if (mi > 0 && mo > 0) { both++; continue; }
    lines.push({
      ...l0, moneyIn: mi, moneyOut: mo,
      balance: Number.isFinite(l0.balance) ? l0.balance : NaN,
      marks: Array.isArray(l0.marks) ? l0.marks : [],
      label: l0.label ?? 'Unclassified', account: l0.account ?? 'unknown', counterparty: l0.counterparty ?? '', description: l0.description ?? '',
    });
  }
  add('warn', 'bad-date', 'Lines with a date that cannot be read were set aside.', badDate);
  add('warn', 'bad-amount', 'Lines with no readable amount were set aside.', badAmount);
  add('warn', 'both-sides', 'Lines with money both in and out were set aside.', both);
  add('note', 'negative-amount', 'Negative amounts were read as money in the other direction.', neg, negAmt);

  // statement order, then balances: fill a missing balance from the line before, count breaks
  const sorted = lines.every((l, i) => i === 0 || lines[i - 1]!.date <= l.date);
  add('note', 'unsorted', 'Lines were not in date order; they have been sorted.', sorted ? 0 : 1);
  const byAcc = new Map<string, StatementLine[]>();
  lines.forEach((l) => { if (!byAcc.has(l.account)) byAcc.set(l.account, []); byAcc.get(l.account)!.push(l); });
  let breaks = 0, breakAmt = 0, filled = 0;
  for (const ls of byAcc.values()) {
    ls.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let prev: number | null = null;
    for (const l of ls) {
      if (!Number.isFinite(l.balance)) {
        l.balance = (prev ?? 0) + l.moneyIn - l.moneyOut;
        filled++;
      } else if (prev !== null && Math.abs(prev + l.moneyIn - l.moneyOut - l.balance) > 1) {
        breaks++;
        breakAmt += Math.abs(prev + l.moneyIn - l.moneyOut - l.balance);
      }
      prev = l.balance;
    }
  }
  add('note', 'balance-filled', 'Lines without a balance had it worked out from the line before.', filled);
  add('warn', 'balance-breaks', 'Running balances do not follow from the lines in places: pages or lines may be missing, or lines on the same day are out of order.', breaks, breakAmt);

  // coverage
  const periods = (Array.isArray(d.periods) ? d.periods : []).filter((p) => validDate(p.from) && validDate(p.to) && p.from <= p.to);
  add('warn', 'bad-period', 'Statement periods with unreadable or reversed dates were set aside.', (d.periods?.length ?? 0) - periods.length);
  const periodAccounts = new Set(periods.map((p) => p.account));
  const noPeriod = lines.filter((l) => !periodAccounts.has(l.account));
  add('warn', 'no-period', 'Lines on an account with no confirmed statement period: their days count as not covered.', noPeriod.length, noPeriod.reduce((s, l) => s + l.moneyIn + l.moneyOut, 0));
  const outside = lines.filter((l) => periodAccounts.has(l.account) && !periods.some((p) => p.account === l.account && p.from <= l.date && l.date <= p.to));
  add('note', 'outside-period', 'Lines dated outside every statement period of their account.', outside.length);
  let coveredDays = 0;
  if (periods.length) {
    const days = new Set<number>();
    for (const p of periods) for (let x = toDay(p.from); x <= toDay(p.to); x++) days.add(x);
    coveredDays = days.size;
  }
  if (coveredDays < 90) add('stop', 'too-short', 'Fewer than three months of statements: there is no history to look ahead from.', 1);
  // periods that claim cover but hold no lines: a statement file loaded empty, or lines lost on the way in
  const lineDays = [...new Set(lines.map((l) => toDay(l.date)))].sort((a, b) => a - b);
  const span = lineDays.length ? lineDays[lineDays.length - 1]! - lineDays[0]! + 1 : 0;
  if (coveredDays >= 90 && span < 90) add('stop', 'too-few-lines', 'The statement periods cover months, but the lines in them span less than three months: statement files may have loaded empty.', 1);
  let silent = 0;
  for (let i = 1; i < lineDays.length; i++) if (lineDays[i]! - lineDays[i - 1]! > 31) silent++;
  add('warn', 'silent-stretch', 'Stretches of more than a month with no lines at all inside the statements: those days are read as no money moving.', silent);

  // labelling
  const money = lines.reduce((s, l) => s + l.moneyIn + l.moneyOut, 0);
  const unclassified = lines.filter((l) => l.label === 'Unclassified');
  const uAmt = unclassified.reduce((s, l) => s + l.moneyIn + l.moneyOut, 0);
  if (money > 0 && uAmt / money > 0.05) add('warn', 'unclassified', `${Math.round((uAmt / money) * 100)}% of the money is on lines no rule labelled; they are treated as other spending or non-trading money in.`, unclassified.length, uAmt);
  const loanAsSupplier = lines.filter((l) => l.label === 'Supplier payment' && l.marks.includes('Loan instalment'));
  add('note', 'loan-labelled-supplier', 'Loan instalments labelled "Supplier payment" are read as debt by their Loan instalment mark.', loanAsSupplier.length, loanAsSupplier.reduce((s, l) => s + l.moneyOut, 0));
  const possDup = lines.filter((l) => l.marks.includes('Possible duplicate') && !l.marks.includes('Paid twice'));
  add('note', 'possible-duplicate', 'Lines marked "Possible duplicate" are kept (on live this mark is mostly a false positive on card settlements); lines marked "Paid twice" are left out.', possDup.length, possDup.reduce((s, l) => s + l.moneyIn + l.moneyOut, 0));

  // the rest of the inputs
  const limit = Number.isFinite(d.customer?.overdraftLimit) && d.customer.overdraftLimit >= 0 ? d.customer.overdraftLimit : 0;
  add('warn', 'overdraft-limit', 'The overdraft limit was missing or negative and is taken as zero.', limit === (d.customer?.overdraftLimit ?? NaN) ? 0 : 1);
  const vat = (Array.isArray(d.vatReturns) ? d.vatReturns : []).filter((v) => validDate(v.periodStart) && validDate(v.periodEnd) && v.periodStart <= v.periodEnd && Number.isFinite(v.netVatDue) && Number.isFinite(v.standardRatedSales));
  add('warn', 'bad-vat-return', 'VAT returns with unreadable dates or amounts were set aside.', (d.vatReturns?.length ?? 0) - vat.length);
  const bureau = (Array.isArray(d.bureau) ? d.bureau : []).filter((b) => Number.isFinite(b.monthlyInstalment) && Number.isFinite(b.outstanding) && (b.maturity === null || validDate(b.maturity)));
  add('warn', 'bad-bureau', 'Credit-report facilities with unreadable amounts or dates were set aside.', (d.bureau?.length ?? 0) - bureau.length);

  lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const usable = !problems.some((p) => p.severity === 'stop');
  return {
    data: { ...d, lines, periods, vatReturns: vat, bureau, customer: { ...d.customer, overdraftLimit: limit } },
    check: { usable, linesIn: raw.length, linesUsed: lines.length, problems },
  };
}
