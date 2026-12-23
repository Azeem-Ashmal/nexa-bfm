/**
 * The payments a business already knows are coming: payroll, GOSI, rent (often paid in one or two large
 * sums a year in Saudi Arabia), utilities, loan instalments until their maturity, zakat and VAT returns.
 * Found from the statements' own pattern and from the credit bureau report, then placed on future dates.
 */
import {
  addMonths, dayInMonth, dayOfMonth, firstDayOfMonth, fromDay, lastDayOfMonth, monthOfDay, toDay, type ISODate,
} from './dates.js';
import { COUNTRIES, countryOf, type Country } from './country.js';
import { classify, type FlowKey, type History } from './history.js';
import { median } from './stats.js';
import type { CustomerData } from './types.js';

export type Cadence = 'weekly' | 'monthly' | 'quarterly' | 'half-yearly' | 'yearly';

export interface RecurringPattern {
  counterparty: string;
  what: string;
  flow: FlowKey;
  cadence: Cadence;
  amount: number;
  dayOfMonth: number;
  lastDay: number;
  occurrences: number;
  /** Day after which it stops (a loan's maturity). */
  endDay: number | null;
  source: 'statements' | 'bureau';
}

export interface ScheduledPayment {
  day: number;
  date: ISODate;
  what: string;
  counterparty: string;
  flow: FlowKey;
  amount: number;
  cadence: Cadence | 'once';
  source: 'statements' | 'bureau' | 'vat' | 'loan';
}

const CADENCE_GAPS: [Cadence, number, number, number][] = [
  // cadence, min gap, max gap, months per step (0 = weekly)
  ['weekly', 6, 8, 0],
  ['monthly', 25, 35, 1],
  ['quarterly', 84, 98, 3],
  ['half-yearly', 168, 196, 6],
  ['yearly', 345, 385, 12],
];

function normalise(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function sameParty(a: string, b: string): boolean {
  const x = normalise(a), y = normalise(b);
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const stop = new Set(['BANK', 'AL', 'THE', 'CO', 'COMPANY', 'FINANCE', 'LTD', 'SAUDI']);
  const wx = x.split(' ').filter((w) => !stop.has(w) && w.length > 2);
  const wy = new Set(y.split(' ').filter((w) => !stop.has(w) && w.length > 2));
  return wx.some((w) => wy.has(w));
}

const WHAT: Partial<Record<string, string>> = {
  Payroll: 'Payroll', GOSI: 'GOSI', Rent: 'Rent', 'Bill payment': 'Utilities and bills',
  'Income tax and zakat': 'Zakat', 'Government fees': 'Government fees',
};

/** Recurring money out, read from the statements. Supplier payments are left to the cost ratio, not scheduled. */
export function detectRecurring(history: History, data: CustomerData): RecurringPattern[] {
  const groups = new Map<string, { flow: FlowKey; label: string; party: string; days: number[]; amounts: Map<number, number> }>();
  for (const l of history.lines) {
    if (l.moneyOut <= 0) continue;
    const flow = classify(l);
    if (flow === 'variable' || flow === 'ownTransfer' || flow === 'excluded' || flow === 'vat') continue;
    const key = `${flow}|${normalise(l.counterparty || l.description)}`;
    let g = groups.get(key);
    if (!g) {
      g = { flow: flow as FlowKey, label: l.label, party: l.counterparty || l.description, days: [], amounts: new Map() };
      groups.set(key, g);
    }
    const d = toDay(l.date);
    g.amounts.set(d, (g.amounts.get(d) ?? 0) + l.moneyOut);
  }

  const asOf = history.endDay;
  const out: RecurringPattern[] = [];
  for (const g of groups.values()) {
    const days = [...g.amounts.keys()].sort((a, b) => a - b);
    // seen once: Saudi rent and zakat are paid in large yearly (or half-yearly) sums. Never treat one as
    // everyday spending: that would expect the whole sum again every year spread over every week. With
    // 200+ days of statements before it and no earlier payment it is yearly; with less, half-yearly (the
    // cautious reading, since Ejar rents are often paid twice a year).
    if (days.length === 1 && (g.label === 'Rent' || g.label === 'Income tax and zakat')) {
      const only = days[0]!;
      const age = asOf - only;
      if (age <= 380) {
        const yearly = g.label === 'Income tax and zakat' || history.startDay <= only - 200;
        out.push({
          counterparty: g.party, what: `${WHAT[g.label] ?? g.party} (seen once, expected ${yearly ? 'yearly' : 'half-yearly'})`, flow: g.flow, cadence: yearly ? 'yearly' : 'half-yearly',
          amount: g.amounts.get(only)!, dayOfMonth: dayOfMonth(only), lastDay: only, occurrences: 1, endDay: null, source: 'statements',
        });
      }
      continue;
    }
    if (days.length < 2) continue;
    const gaps = days.slice(1).map((d, i) => d - days[i]!);
    const gap = median(gaps);
    const match = CADENCE_GAPS.find(([, lo, hi]) => gap >= lo && gap <= hi);
    if (!match) continue;
    const [cadence, , hi] = match;
    const need = cadence === 'weekly' || cadence === 'monthly' ? 3 : 2;
    if (days.length < need) continue;
    const last = days[days.length - 1]!;
    if (asOf - last > hi * 1.5) continue; // stopped
    const recent = days.slice(-3).map((d) => g.amounts.get(d)!);
    const amount = cadence === 'weekly' || cadence === 'monthly' ? median(recent) : recent[recent.length - 1]!;
    const what = g.flow === 'debt' ? `Loan instalment, ${g.party}` : g.flow === 'owner' ? `Owner drawings, ${g.party}` : (WHAT[g.label] ?? g.party);
    out.push({
      counterparty: g.party, what, flow: g.flow, cadence, amount,
      dayOfMonth: Math.round(median(days.slice(-4).map(dayOfMonth))),
      lastDay: last, occurrences: days.length, endDay: null, source: 'statements',
    });
  }

  // loans on the bureau report: stop instalments at maturity; add the ones the statements never show
  for (const f of data.bureau) {
    if (f.status !== 'Active') continue;
    const seen = out.find((p) => p.flow === 'debt' && sameParty(p.counterparty, f.lender));
    const end = f.maturity ? toDay(f.maturity) : null;
    // a new loan may have only one or two instalments so far: too few for a pattern, but it is paid from here
    const recent = history.lines.filter((l) => l.moneyOut > 0 && l.marks.includes('Loan instalment') && asOf - toDay(l.date) <= 62
      && sameParty(l.counterparty || l.description, f.lender)).sort((a, b) => (a.date < b.date ? -1 : 1));
    if (seen) {
      seen.endDay = end;
      seen.what = `Loan instalment, ${f.lender}`;
    } else if (recent.length) {
      const last = recent[recent.length - 1]!;
      out.push({
        counterparty: f.lender, what: `Loan instalment, ${f.lender}`, flow: 'debt', cadence: 'monthly',
        amount: last.moneyOut, dayOfMonth: dayOfMonth(toDay(last.date)), lastDay: toDay(last.date),
        occurrences: recent.length, endDay: end, source: 'statements',
      });
    } else {
      out.push({
        counterparty: f.lender, what: `Loan instalment, ${f.lender} (on the credit report, not seen in these statements)`,
        flow: 'debt', cadence: 'monthly', amount: f.monthlyInstalment, dayOfMonth: 25, lastDay: asOf - 30,
        occurrences: 0, endDay: end, source: 'bureau',
      });
    }
  }
  return out;
}

/** Days in [from, to) on which a pattern falls. */
export function occurrences(p: RecurringPattern, from: number, to: number): number[] {
  const res: number[] = [];
  const stop = (d: number) => d >= to || (p.endDay !== null && d > p.endDay);
  if (p.cadence === 'weekly') {
    for (let d = p.lastDay + 7; !stop(d); d += 7) if (d >= from) res.push(d);
    return res;
  }
  const step = p.cadence === 'monthly' ? 1 : p.cadence === 'quarterly' ? 3 : p.cadence === 'half-yearly' ? 6 : 12;
  let m = addMonths(monthOfDay(p.lastDay), step);
  for (let k = 0; k < 400; k++) {
    const d = dayInMonth(m, p.dayOfMonth);
    if (stop(d)) break;
    if (d >= from) res.push(d);
    m = addMonths(m, step);
  }
  return res;
}

// ------------------------------------------------------------------ VAT

export interface VatPeriodDue {
  periodStart: number;
  periodEnd: number;
  dueDay: number;
  /** The return is filed and its amount is known. */
  filedAmount: number | null;
  /** Operating inflows already received inside the period (for a period still running). */
  inflowSoFar: number;
  /** Days of the period on or after the as-of day: their sales are still to come. */
  futureFrom: number;
}

export interface VatPlan {
  effectiveRate: number;
  rateSource: 'returns' | 'standard';
  periods: VatPeriodDue[];
  overdue: { periodEnd: ISODate; amount: number }[];
}

/** The day VAT is due: in Saudi Arabia, the last day of the month after the period ends. */
export function vatDueDay(periodEnd: number, country: Country = COUNTRIES.SA): number {
  return country.vatDue(periodEnd);
}

export function vatPlan(data: CustomerData, history: History, horizonEnd: number): VatPlan {
  const country = countryOf(data);
  const asOf = history.endDay;
  const filed = data.vatReturns
    .filter((r) => toDay(r.periodEnd) < asOf)
    .sort((a, b) => (a.periodEnd < b.periodEnd ? -1 : 1));

  // effective rate: net VAT due as a share of the bank's operating inflows over the same months
  let due = 0, inflow = 0;
  for (const r of filed) {
    const a = toDay(r.periodStart), b = toDay(r.periodEnd) + 1;
    if (a < history.startDay) continue;
    let held = true;
    for (let d = a; d < b; d += 5) if (!history.isCovered(d)) { held = false; break; }
    if (!held) continue;
    due += r.netVatDue;
    inflow += history.total('inflow', a, b);
  }
  const fromReturns = inflow > 0 && due > 0;
  const effectiveRate = fromReturns ? due / inflow : (country.vatRate / (1 + country.vatRate)) * 0.45;

  const vatPaid = history.lines.filter((l) => l.label === 'VAT payment' && l.moneyOut > 0);
  const isPaid = (r: { periodEnd: string; netVatDue: number }) =>
    vatPaid.some((l) => toDay(l.date) > toDay(r.periodEnd) && Math.abs(l.moneyOut - r.netVatDue) <= Math.max(50, r.netVatDue * 0.05));

  const periods: VatPeriodDue[] = [];
  const overdue: VatPlan['overdue'] = [];
  for (const r of filed) {
    const pe = toDay(r.periodEnd);
    const dd = vatDueDay(pe, country);
    if (isPaid(r) || r.netVatDue <= 0) continue;
    if (dd < asOf) {
      // only flag recent misses; old ones are history, not a cash call
      if (asOf - dd < 120) overdue.push({ periodEnd: r.periodEnd, amount: r.netVatDue });
      continue;
    }
    periods.push({ periodStart: toDay(r.periodStart), periodEnd: pe, dueDay: dd, filedAmount: r.netVatDue, inflowSoFar: 0, futureFrom: pe + 1 });
  }

  // periods not filed yet: continue the filing rhythm from the last return
  const months = data.vatFiling === 'monthly' ? 1 : 3;
  const last = filed[filed.length - 1];
  // no return held: the latest payment in the statement still shows which months the periods end in
  const paidLast = last ? undefined : vatPaid.filter((l) => toDay(l.date) < asOf).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  const settled = paidLast ? country.vatPeriodPaid(toDay(paidLast.date)) : null;
  let start = last ? toDay(last.periodEnd) + 1 : settled !== null ? settled + 1 : firstDayOfMonth(addMonths(monthOfDay(asOf), -months));
  for (let k = 0; k < 80; k++) {
    const endMonth = addMonths(monthOfDay(start), months - 1);
    const end = lastDayOfMonth(endMonth);
    const dd = vatDueDay(end, country);
    if (dd >= horizonEnd) break;
    if (dd >= asOf) {
      periods.push({
        periodStart: start, periodEnd: end, dueDay: dd, filedAmount: null,
        inflowSoFar: history.total('inflow', start, Math.min(asOf, end + 1)),
        futureFrom: Math.max(start, asOf),
      });
    }
    start = end + 1;
  }
  return { effectiveRate, rateSource: fromReturns ? 'returns' : 'standard', periods, overdue };
}

export function describeDay(day: number): ISODate {
  return fromDay(day);
}
