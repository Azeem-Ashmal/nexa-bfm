/**
 * Turns Nexa's labelled and marked statement lines into day-by-day money flows.
 *
 * The groups follow Nexa's own shared lists: adjusted inflows leave out lines marked own transfer, loan
 * money, paid twice, reversed, came straight back or owner money; committed costs are Payroll + GOSI +
 * Rent + Bill payment. Debt payments are found by the Loan instalment mark, never by the label: on live
 * Nexa, loan instalments carry the label "Supplier payment".
 */
import {
  addMonths, firstDayOfMonth, fromDay, lastDayOfMonth, monthOfDay, toDay, type MonthKey,
} from './dates.js';
import type { CustomerData, Label, StatementLine } from './types.js';

export type Flow =
  | 'inflow' | 'nonOperatingIn' | 'variable' | 'committed' | 'debt' | 'tax' | 'vat' | 'owner'
  | 'other' | 'ownTransfer' | 'excluded';

export const OPERATING_RECEIPTS: ReadonlySet<Label> = new Set<Label>([
  'Card settlement', 'Transfer in', 'SADAD collection', 'Cheque deposit', 'Cash deposit',
  'E-commerce settlement', 'BNPL settlement', 'Government receipt',
]);

const COMMITTED: ReadonlySet<Label> = new Set<Label>(['Payroll', 'GOSI', 'Rent', 'Bill payment']);
const VARIABLE: ReadonlySet<Label> = new Set<Label>(['Supplier payment', 'Card spend', 'Refund paid']);

export function classify(line: StatementLine): Flow {
  const m = line.marks;
  if (m.includes('Reversed') || m.includes('Paid twice') || m.includes('Money that came straight back')) return 'excluded';
  if (line.label === 'Own payment returned') return 'excluded';
  if (m.includes('Transfer between own accounts') || m.includes('Own transfer, both sides held') || line.label === 'Own-account transfer') {
    return 'ownTransfer';
  }
  if (line.moneyIn > 0) {
    if (m.includes('Loan money received') || line.label === 'Loan disbursement') return 'nonOperatingIn';
    if (m.includes('Money from or to the owners') || line.label === 'Owner injection') return 'nonOperatingIn';
    if (m.includes('Round trip through linked parties')) return 'nonOperatingIn';
    if (OPERATING_RECEIPTS.has(line.label)) return 'inflow';
    return 'nonOperatingIn';
  }
  if (m.includes('Loan instalment') || m.includes('Buy-now-pay-later instalment')) return 'debt';
  if (m.includes('Money from or to the owners')) return 'owner';
  if (COMMITTED.has(line.label)) return 'committed';
  if (line.label === 'VAT payment') return 'vat';
  if (line.label === 'Income tax and zakat') return 'tax';
  if (VARIABLE.has(line.label)) return 'variable';
  return 'other';
}

export const FLOW_KEYS = ['inflow', 'nonOperatingIn', 'variable', 'committed', 'debt', 'tax', 'vat', 'owner', 'other'] as const;
export type FlowKey = (typeof FLOW_KEYS)[number];

export interface MonthRow {
  month: MonthKey;
  /** Every account has a confirmed statement covering the whole month. */
  held: boolean;
  inflow: number;
  nonOperatingIn: number;
  variable: number;
  committed: number;
  debt: number;
  tax: number;
  vat: number;
  owner: number;
  other: number;
  /** Inflows less every cost of running the business (before debt and owner drawings). */
  surplusBeforeDebt: number;
  /** What is left after debt payments and owner drawings. */
  freeCash: number;
  closingBalance: number;
  lowestBalance: number;
  daysBelowZero: number;
}

/**
 * Day-by-day flows of one customer up to (not including) the as-of day. Arrays are indexed by
 * day - startDay. Money out is held as positive numbers.
 */
export class History {
  readonly startDay: number;
  readonly endDay: number; // exclusive: the as-of day
  readonly days: number;
  readonly flows: Record<FlowKey, Float64Array>;
  /** End-of-day balance summed over the accounts, carried over days with no line. */
  readonly balance: Float64Array;
  /** Every account is covered by a confirmed statement on this day. */
  readonly covered: Uint8Array;
  readonly lines: StatementLine[];
  readonly accounts: string[];

  constructor(data: CustomerData, asOf: number) {
    this.lines = data.lines.filter((l) => toDay(l.date) < asOf);
    this.accounts = [...new Set(data.periods.map((p) => p.account))].sort();
    // a loop, not Math.min(...lines): a few years of a busy shop's statements is over 100,000 lines, past
    // the argument limit of a spread call
    let first = Infinity;
    for (const l of this.lines) { const d = toDay(l.date); if (d < first) first = d; }
    for (const p of data.periods) { const d = toDay(p.from); if (d < first) first = d; }
    this.startDay = Number.isFinite(first) ? first : asOf;
    this.endDay = asOf;
    this.days = Math.max(0, asOf - this.startDay);
    const n = this.days;
    this.flows = Object.fromEntries(FLOW_KEYS.map((k) => [k, new Float64Array(n)])) as Record<FlowKey, Float64Array>;
    this.balance = new Float64Array(n);
    this.covered = new Uint8Array(n);

    // coverage: a day counts only if every account's statements cover it
    const perAccount = new Map<string, Uint8Array>();
    for (const a of this.accounts) perAccount.set(a, new Uint8Array(n));
    for (const p of data.periods) {
      const arr = perAccount.get(p.account)!;
      const a = Math.max(toDay(p.from), this.startDay);
      const b = Math.min(toDay(p.to), asOf - 1);
      for (let d = a; d <= b; d++) arr[d - this.startDay] = 1;
    }
    for (let i = 0; i < n; i++) {
      let all = this.accounts.length > 0 ? 1 : 0;
      for (const arr of perAccount.values()) if (!arr[i]) { all = 0; break; }
      this.covered[i] = all;
    }

    // flows
    for (const l of this.lines) {
      const f = classify(l);
      if (f === 'ownTransfer' || f === 'excluded') continue;
      const i = toDay(l.date) - this.startDay;
      this.flows[f][i]! += l.moneyIn > 0 ? l.moneyIn : l.moneyOut;
    }

    // balances: last balance of each account each day, carried forward, summed
    const byAccount = new Map<string, StatementLine[]>();
    for (const l of this.lines) {
      if (!byAccount.has(l.account)) byAccount.set(l.account, []);
      byAccount.get(l.account)!.push(l);
    }
    for (const [, ls] of byAccount) {
      ls.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const firstLine = ls[0]!;
      let current = firstLine.balance - firstLine.moneyIn + firstLine.moneyOut;
      let j = 0;
      for (let i = 0; i < n; i++) {
        const day = this.startDay + i;
        while (j < ls.length && toDay(ls[j]!.date) === day) { current = ls[j]!.balance; j++; }
        this.balance[i]! += current;
      }
    }
  }

  idx(day: number): number {
    return day - this.startDay;
  }

  /** Sum of one flow over [fromDay, toDay). */
  total(flow: FlowKey, fromDay: number, toDayExcl: number): number {
    const a = Math.max(0, fromDay - this.startDay);
    const b = Math.min(this.days, toDayExcl - this.startDay);
    let s = 0;
    for (let i = a; i < b; i++) s += this.flows[flow][i]!;
    return s;
  }

  balanceOn(day: number): number {
    const i = Math.min(this.days - 1, Math.max(0, day - this.startDay));
    return this.days ? this.balance[i]! : 0;
  }

  isCovered(day: number): boolean {
    const i = day - this.startDay;
    return i >= 0 && i < this.days && this.covered[i] === 1;
  }

  /** Full calendar months that end before the as-of day, oldest first. */
  months(): MonthRow[] {
    const rows: MonthRow[] = [];
    if (!this.days) return rows;
    let m = monthOfDay(this.startDay);
    const lastFull = monthOfDay(this.endDay - 1);
    const lastMonth = lastDayOfMonth(lastFull) < this.endDay ? lastFull : addMonths(lastFull, -1);
    while (m <= lastMonth) {
      const a = firstDayOfMonth(m);
      const b = lastDayOfMonth(m) + 1;
      let held = a >= this.startDay;
      let lowest = Infinity, below = 0;
      for (let d = a; d < b; d++) {
        if (!this.isCovered(d)) held = false;
        const bal = this.balanceOn(d);
        if (bal < lowest) lowest = bal;
        if (bal < 0) below++;
      }
      const t = (k: FlowKey) => this.total(k, a, b);
      const row = {
        month: m, held,
        inflow: t('inflow'), nonOperatingIn: t('nonOperatingIn'), variable: t('variable'),
        committed: t('committed'), debt: t('debt'), tax: t('tax'), vat: t('vat'), owner: t('owner'), other: t('other'),
      };
      const surplusBeforeDebt = row.inflow - row.variable - row.committed - row.other - row.tax - row.vat;
      rows.push({
        ...row,
        surplusBeforeDebt,
        freeCash: surplusBeforeDebt - row.debt - row.owner,
        closingBalance: this.balanceOn(b - 1),
        lowestBalance: Number.isFinite(lowest) ? lowest : 0,
        daysBelowZero: below,
      });
      m = addMonths(m, 1);
    }
    return rows;
  }

  /** Lines that fall in [fromDay, toDay). */
  linesBetween(fromDay: number, toDayExcl: number): StatementLine[] {
    return this.lines.filter((l) => {
      const d = toDay(l.date);
      return d >= fromDay && d < toDayExcl;
    });
  }
}

export function dayLabel(day: number): string {
  return fromDay(day);
}
