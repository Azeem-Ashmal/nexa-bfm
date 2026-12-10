/**
 * Builds seven Saudi sample businesses in exactly the shape Nexa holds them: labelled and marked statement
 * lines, statement periods, ZATCA VAT returns, credit bureau facilities and the bank's customer file.
 * Each one carries the traps found on live Nexa: loan instalments labelled "Supplier payment" (with the
 * Loan instalment mark), rent paid in lumps, a missing month, a loan on the credit report never paid from
 * these accounts, money that goes out and straight back, unpaid VAT.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  addMonths, dayOfMonth, eventOf, fromDay, lastDayOfMonth, monthNumber, monthOfDay, toDay, weekday, type CalendarEvent,
} from '../engine/dates.js';
import { Rng } from '../engine/rng.js';
import type { BureauFacility, CustomerData, CustomerFile, Label, Mark, StatementLine, StatementPeriod, VatReturn } from '../engine/types.js';

const START = '2024-12-01';
const END = '2026-11-30';
export const AS_OF = '2026-12-01';

type EventMult = Partial<Record<Exclude<CalendarEvent, 'none'>, number>>;

interface Payer { name: string; share: number; everyDays: number; lagDays: number; label: Label }
interface Loan { lender: string; instalment: number; from: string; to?: string; day: number; onBureau: boolean; outstanding: number; maturity: string }

interface Spec {
  id: string;
  file: CustomerFile;
  vatFiling: 'monthly' | 'quarterly';
  accounts: string[];
  opening: number;
  dailyGross: number;
  growth: number;
  dow: number[];
  events: EventMult;
  months?: number[];
  weeklyNoise: number;
  channels: { card: number; cash: number; ecommerce: number; transfer: number };
  payers?: Payer[];
  variableRatio: number;
  supplierDow: number;
  suppliers: string[];
  payroll: number;
  gosi: number;
  rent: { amount: number; months: number[]; landlord: string; day: number };
  utilities: number;
  summerUtilities: number;
  owner: { amount: number; day: number };
  loans: Loan[];
  bureauOnly: Omit<Loan, 'from' | 'day'>[];
  zakat: number;
  standardShare: number;
  missingMonths: string[];
  missingVatPeriodEnds: string[];
  unpaidVatPeriodEnds: string[];
  extras?: (g: Gen, end: number) => void;
}

interface RawLine { day: number; account: string; description: string; counterparty: string; amount: number; label: Label; marks: Mark[] }

class Gen {
  lines: RawLine[] = [];
  constructor(readonly spec: Spec) {}
  add(day: number, amount: number, label: Label, counterparty: string, description: string, marks: Mark[] = [], account?: string) {
    if (Math.abs(amount) < 0.5) return;
    this.lines.push({ day, account: account ?? this.spec.accounts[0]!, description, counterparty, amount: Math.round(amount * 100) / 100, label, marks });
  }
}

const SUNDAY_THURSDAY = (d: number) => weekday(d) <= 4;
function nextBusinessDay(d: number): number {
  let x = d + 1;
  while (!SUNDAY_THURSDAY(x)) x++;
  return x;
}
function previousBusinessDay(d: number): number {
  let x = d;
  while (!SUNDAY_THURSDAY(x)) x--;
  return x;
}

/**
 * Ways the proof harness (src/proof.ts) bends the generator to test the engine outside its own assumptions.
 * 'base' is the generator as the sample businesses use it.
 */
export type Variant = 'base' | 'fatTails' | 'randomWalk' | 'recentBreak' | 'payerLoss';

export interface BuildOptions {
  /**
   * Known ground truth: from day `from` on, every random draw comes from a second generator seeded with
   * `seed`. The history before `from` is the same for every seed, so many seeds give many possible
   * futures of one business drawn from its true process (the oracle the engine is scored against).
   */
  fork?: { from: number; seed: string };
  /** Last day generated (default END) and the day VAT returns are known to (default AS_OF). */
  end?: string;
  asOf?: string;
  variant?: Variant;
}

/** Student-t with 3 degrees of freedom, scaled to unit variance. */
function studentT3(r: Rng): number {
  const z = r.normal();
  const chi = r.normal() ** 2 + r.normal() ** 2 + r.normal() ** 2;
  return z / Math.sqrt(chi / 3) / Math.sqrt(3);
}

export function build(spec: Spec, o: BuildOptions = {}): CustomerData {
  const rng = new Rng(`generate|${spec.id}`);
  const future = o.fork ? new Rng(`generate|${spec.id}|future|${o.fork.seed}`) : null;
  /** The generator for day d: the business's own before the fork, the future's own from it on. */
  const R = (d: number) => (future && d >= o.fork!.from ? future : rng);
  const variant = o.variant ?? 'base';
  const endDate = o.end ?? END, asOfDate = o.asOf ?? AS_OF;
  const g = new Gen(spec);
  const a = toDay(START), b = toDay(endDate);
  const sales = new Map<number, number>();

  // ---- sales, day by day
  let shock = 0, walk = 0;
  const breakFrom = variant === 'recentBreak' && o.fork ? o.fork.from - 42 : Infinity;
  for (let d = a; d <= b; d++) {
    const r = R(d);
    if ((d - a) % 7 === 0) {
      shock = 0.55 * shock + spec.weeklyNoise * r.normal();
      // fat tails: about two weeks a year carry a jump on top of the usual wobble
      if (variant === 'fatTails' && r.next() < 0.04) shock += 0.35 * r.normal();
      // random walk: the level wanders and never comes back
      if (variant === 'randomWalk') walk += 0.035 * r.normal();
    }
    const e = eventOf(d);
    const em = e === 'none' ? 1 : spec.events[e] ?? 1;
    const mm = spec.months ? spec.months[monthNumber(d) - 1]! : 1;
    const brk = d >= breakFrom ? 0.75 : 1;
    const level = spec.dailyGross * (1 + spec.growth) ** ((d - a) / 365) * spec.dow[weekday(d)]! * em * mm * brk;
    const daily = variant === 'fatTails' ? 0.1 * studentT3(r) : 0.1 * r.normal();
    sales.set(d, Math.max(0, level * Math.exp(shock + walk + daily)));
  }

  // card: settled the next business day, weekend sales together on Sunday
  let pendingCard = 0, pendingCash = 0, pendingEcom = 0;
  for (let d = a; d <= b; d++) {
    const s = sales.get(d)!;
    pendingCard += s * spec.channels.card;
    pendingCash += s * spec.channels.cash;
    pendingEcom += s * spec.channels.ecommerce;
    const settle = nextBusinessDay(d);
    if (settle === d + 1 || weekday(d) === 4) {
      if (pendingCard > 0 && settle <= b) g.add(settle, pendingCard, 'Card settlement', 'MADA POS SETTLEMENT', `POS SETTLEMENT ${fromDay(d)}`);
      pendingCard = 0;
    }
    if ((weekday(d) === 0 || weekday(d) === 3) && pendingCash > 0) { g.add(d, Math.round(pendingCash / 10) * 10, 'Cash deposit', '', 'CASH DEPOSIT BRANCH'); pendingCash = 0; }
    if (weekday(d) === 1 && pendingEcom > 0) { g.add(d, pendingEcom, 'E-commerce settlement', 'DELIVERY APP PAYOUT', 'ONLINE ORDERS PAYOUT'); pendingEcom = 0; }
  }
  // named payers: invoices build up and are paid in lumps after a delay
  const largestShare = Math.max(0, ...(spec.payers ?? []).map((p) => p.share));
  for (const p of spec.payers ?? []) {
    // payer loss: from the fork on, the largest payer stops for good at a hazard of 50% a year
    const canStop = variant === 'payerLoss' && o.fork !== undefined && p.share === largestShare;
    let stopped = false;
    // the business was trading before the statements start: customers already owe for those weeks
    let owed: { day: number; amount: number }[] = [];
    let next = a + rng.int(p.everyDays);
    for (let d = a - p.lagDays - p.everyDays; d <= b; d++) {
      owed.push({ day: d, amount: (sales.get(d) ?? sales.get(a)!) * spec.channels.transfer * p.share });
      if (d < a) continue;
      if (canStop && !stopped && d >= o.fork!.from && R(d).next() < 0.5 / 365) stopped = true;
      if (stopped) continue;
      if (d === next) {
        const due = owed.filter((x) => x.day <= d - p.lagDays);
        const amt = due.reduce((s, x) => s + x.amount, 0);
        owed = owed.filter((x) => x.day > d - p.lagDays);
        const pay = SUNDAY_THURSDAY(d) ? d : nextBusinessDay(d);
        if (amt > 0 && pay <= b) g.add(pay, amt, p.label, p.name, `${p.label === 'SADAD collection' ? 'SADAD' : 'INCOMING TRANSFER'} ${p.name.toUpperCase()}`);
        next = d + p.everyDays + R(d).int(5) - 2;
      }
    }
  }

  // ---- money out
  let weekSales = 0;
  for (let d = a; d <= b; d++) {
    const rng = R(d);
    weekSales += sales.get(d)!;
    if (weekday(d) === spec.supplierDow && d - a >= 7) {
      const total = weekSales * spec.variableRatio * Math.exp(0.05 * rng.normal());
      const split = spec.suppliers.map(() => 0.5 + rng.next());
      const sum = split.reduce((s, x) => s + x, 0);
      spec.suppliers.forEach((sup, i) => g.add(d, -total * split[i]! / sum, 'Supplier payment', sup, `TRANSFER TO ${sup.toUpperCase()}`));
      weekSales = 0;
    }
    const dom = dayOfMonth(d);
    const month = monthOfDay(d);
    const lastDom = dayOfMonth(lastDayOfMonth(month));
    if (dom === Math.min(27, lastDom)) {
      const pd = previousBusinessDay(d);
      g.add(pd, -spec.payroll * (1 + 0.03 * Math.floor((d - a) / 365)), 'Payroll', 'WPS PAYROLL', 'WPS SALARY TRANSFER', ['Regular payment to the same party']);
    }
    if (dom === 12) g.add(d, -spec.gosi, 'GOSI', 'GOSI', 'GOSI CONTRIBUTION', ['Regular payment to the same party']);
    if (dom === spec.rent.day && spec.rent.months.includes(monthNumber(d))) {
      g.add(d, -spec.rent.amount, 'Rent', spec.rent.landlord, `RENT ${spec.rent.landlord.toUpperCase()}`);
    }
    if (dom === 6) {
      const summer = [6, 7, 8, 9].includes(monthNumber(d)) ? 1 + spec.summerUtilities : 1;
      g.add(d, -spec.utilities * summer * Math.exp(0.08 * rng.normal()), 'Bill payment', 'SAUDI ELECTRICITY CO', 'SEC BILL PAYMENT');
    }
    if (dom === 9) g.add(d, -(450 + rng.int(150)), 'Bill payment', 'STC', 'STC BUSINESS BILL');
    if (dom === 1) g.add(d, -(115 + rng.int(40)), 'Bank charges', '', 'ACCOUNT MAINTENANCE FEE');
    if (spec.owner.amount > 0 && dom === spec.owner.day) {
      const owner = spec.file.owners[0]!.name;
      g.add(d, -spec.owner.amount, 'Supplier payment', owner, `TRANSFER TO ${owner.toUpperCase()}`, ['Money from or to the owners']);
    }
    for (const l of spec.loans) {
      if (dom !== l.day || month < l.from || (l.to && month > l.to)) continue;
      const marks: Mark[] = ['Loan instalment', 'Regular payment to the same party'];
      if (l.onBureau) marks.push('Lender on the bureau report');
      // as on live Nexa: the transfer code gives "Supplier payment"; only the mark says it is a loan
      g.add(d, -l.instalment, 'Supplier payment', l.lender, `TRANSFER TO ${l.lender.toUpperCase()}`, marks);
    }
    if (monthNumber(d) === 4 && dom === 20 && spec.zakat > 0) g.add(d, -spec.zakat, 'Income tax and zakat', 'ZATCA', 'ZATCA ZAKAT PAYMENT');
    if ([2, 8].includes(monthNumber(d)) && dom === 15) g.add(d, -(2500 + rng.int(2000)) * (spec.payroll / 40000), 'Government fees', 'QIWA', 'QIWA WORK PERMIT FEES');
    if (rng.next() < 0.12 && SUNDAY_THURSDAY(d)) g.add(d, -(200 + rng.int(1800)), 'Cash withdrawal', '', 'ATM WITHDRAWAL');
    if (rng.next() < 0.06) g.add(d, -(150 + rng.int(900)), 'Card spend', 'CARD PURCHASE', 'POS PURCHASE');
  }

  // ---- VAT returns, and their payments
  const returns: VatReturn[] = [];
  const step = spec.vatFiling === 'monthly' ? 1 : 3;
  for (let pm = monthOfDay(a); ; pm = addMonths(pm, step)) {
    const ps = toDay(`${pm}-01`), pe = lastDayOfMonth(addMonths(pm, step - 1));
    const due = lastDayOfMonth(addMonths(monthOfDay(pe), 1));
    if (due > toDay(asOfDate)) break;
    let gross = 0, purchases = 0;
    for (let d = ps; d <= pe; d++) gross += sales.get(d) ?? 0;
    for (const l of g.lines) if (l.day >= ps && l.day <= pe && l.label === 'Supplier payment' && !l.marks.includes('Loan instalment') && !l.marks.includes('Money from or to the owners')) purchases -= l.amount;
    const box1 = (gross * spec.standardShare) / 1.15;
    const net = Math.round(box1 * 0.15 - (purchases * 0.15 / 1.15) * 0.9);
    const periodEnd = fromDay(pe);
    if (!spec.missingVatPeriodEnds.includes(periodEnd)) {
      returns.push({ periodStart: fromDay(ps), periodEnd, standardRatedSales: Math.round(box1), netVatDue: net });
    }
    if (!spec.unpaidVatPeriodEnds.includes(periodEnd) && net > 0) {
      g.add(previousBusinessDay(due), -net, 'VAT payment', 'ZATCA', `ZATCA VAT PAYMENT ${periodEnd.slice(0, 7)}`);
    }
  }

  spec.extras?.(g, b);

  // ---- balances per account, credits before debits within a day; drop months no statement covers
  const lines: StatementLine[] = [];
  for (const acc of spec.accounts) {
    let bal = acc === spec.accounts[0] ? spec.opening : 20000;
    const ls = g.lines.filter((l) => l.account === acc).sort((x, y) => x.day - y.day || y.amount - x.amount);
    for (const l of ls) {
      bal += l.amount;
      if (spec.missingMonths.includes(monthOfDay(l.day))) continue;
      lines.push({
        date: fromDay(l.day), account: acc, description: l.description, counterparty: l.counterparty,
        moneyIn: l.amount > 0 ? l.amount : 0, moneyOut: l.amount < 0 ? -l.amount : 0, balance: Math.round(bal * 100) / 100,
        label: l.label, marks: l.marks,
      });
    }
  }
  lines.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  const periods: StatementPeriod[] = [];
  for (const acc of spec.accounts) {
    for (let m = monthOfDay(a); m <= monthOfDay(b); m = addMonths(m, 1)) {
      if (spec.missingMonths.includes(m)) continue;
      periods.push({ account: acc, from: `${m}-01`, to: fromDay(lastDayOfMonth(m)) });
    }
  }
  const bureau: BureauFacility[] = [
    ...spec.loans.filter((l) => l.onBureau).map((l) => ({ lender: l.lender, product: 'Term finance', status: 'Active' as const, monthlyInstalment: l.instalment, outstanding: l.outstanding, maturity: l.maturity })),
    ...spec.bureauOnly.map((l) => ({ lender: l.lender, product: 'Term finance', status: 'Active' as const, monthlyInstalment: l.instalment, outstanding: l.outstanding, maturity: l.maturity })),
  ];
  return { id: spec.id, customer: spec.file, lines, periods, vatReturns: returns, vatFiling: spec.vatFiling, bureau };
}

// ------------------------------------------------------------------ the seven businesses

const flatWeek = [1, 1, 1, 1, 1.05, 1, 0.95];
const retailWeek = [0.95, 0.9, 0.9, 0.95, 1.15, 1.2, 1.05];
const restaurantWeek = [0.85, 0.85, 0.9, 1.0, 1.25, 1.3, 1.0];
const tradeWeek = [1.15, 1.15, 1.1, 1.1, 1.05, 0.15, 0.3];
const summerDip = [1, 1, 1, 1, 1, 0.92, 0.85, 0.88, 1, 1, 1, 1.02];

function owner(name: string, nationality = 'Saudi', share = 1) {
  return { name, nationality, share };
}

export const SPECS: Spec[] = [
  {
    id: 'pharmacy',
    file: { name: 'Al Shifa Pharmacy', crNumber: '1010456781', industryLine: 'Pharmacies and drug stores', city: 'Riyadh', establishmentDate: '2019-03-10', overdraftLimit: 0, owners: [owner('Khalid Al Otaibi')], relatedParties: [] },
    vatFiling: 'monthly', accounts: ['SA03 8000 0000 6080 1016 7519'], opening: 420000,
    dailyGross: 16500, growth: 0.05, dow: flatWeek, events: { 'eid-al-fitr': 0.85, 'eid-al-adha': 0.9 }, weeklyNoise: 0.05,
    channels: { card: 0.78, cash: 0.08, ecommerce: 0, transfer: 0.14 },
    payers: [
      { name: 'Tamkeen Health Insurance', share: 0.6, everyDays: 30, lagDays: 45, label: 'Transfer in' },
      { name: 'Wafa Cooperative Insurance', share: 0.4, everyDays: 30, lagDays: 50, label: 'Transfer in' },
    ],
    variableRatio: 0.66, supplierDow: 1, suppliers: ['Nahdi Medical Supply', 'Gulf Pharma Distribution'],
    payroll: 62000, gosi: 7400, rent: { amount: 96000, months: [1, 7], landlord: 'Olaya Properties', day: 5 },
    utilities: 4500, summerUtilities: 0.6, owner: { amount: 25000, day: 2 },
    loans: [{ lender: 'Al Rajhi Bank', instalment: 5556, from: '2024-12', day: 5, onBureau: true, outstanding: 116700, maturity: '2028-08-05' }],
    bureauOnly: [], zakat: 18000, standardShare: 0.9, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: [],
  },
  {
    id: 'restaurant',
    file: { name: 'Bait Al Mandi Restaurant', crNumber: '4030215566', industryLine: 'Full-Service Restaurants', city: 'Jeddah', establishmentDate: '2021-09-01', overdraftLimit: 30000, owners: [owner('Ahmed Hassan', 'Egyptian', 0.6), owner('Saad Al Ghamdi', 'Saudi', 0.4)], relatedParties: [] },
    vatFiling: 'quarterly', accounts: ['SA44 1000 0000 1234 5678 9012'], opening: 60000,
    dailyGross: 7000, growth: 0.02, dow: restaurantWeek, events: { ramadan: 1.3, 'eid-al-fitr': 1.5, 'eid-al-adha': 1.25, 'national-holiday': 1.3 },
    months: summerDip, weeklyNoise: 0.08,
    channels: { card: 0.8, cash: 0.12, ecommerce: 0.08, transfer: 0 },
    variableRatio: 0.42, supplierDow: 0, suppliers: ['Red Sea Foods', 'Hejaz Meat Supply', 'Fresh Valley Produce'],
    payroll: 48000, gosi: 3800, rent: { amount: 22000, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], landlord: 'EJAR', day: 1 },
    utilities: 7000, summerUtilities: 0.5, owner: { amount: 9000, day: 3 },
    loans: [{ lender: 'Emkan Finance', instalment: 1389, from: '2024-12', day: 10, onBureau: true, outstanding: 22000, maturity: '2028-03-10' }],
    bureauOnly: [], zakat: 6000, standardShare: 0.95, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: [],
  },
  {
    id: 'grocer',
    file: { name: 'Al Baraka Market', crNumber: '2050331198', industryLine: 'Grocery Stores, Supermarkets', city: 'Dammam', establishmentDate: '2020-01-15', overdraftLimit: 25000, owners: [owner('Faisal Al Dosari')], relatedParties: [] },
    vatFiling: 'quarterly', accounts: ['SA12 2000 0000 2233 4455 6677'], opening: 180000,
    dailyGross: 9500, growth: 0.03, dow: retailWeek, events: { 'pre-ramadan': 1.35, ramadan: 1.15, 'eid-al-fitr': 0.9, 'eid-al-adha': 1.2 }, weeklyNoise: 0.06,
    channels: { card: 0.62, cash: 0.35, ecommerce: 0.03, transfer: 0 },
    variableRatio: 0.7, supplierDow: 2, suppliers: ['Eastern Foodstuff Trading', 'Coast Dairy Co', 'Dammam Wholesale Market'],
    payroll: 30000, gosi: 2400, rent: { amount: 140000, months: [9], landlord: 'Al Khobar Real Estate', day: 3 },
    utilities: 6500, summerUtilities: 0.7, owner: { amount: 12000, day: 2 },
    loans: [{ lender: 'Nayifat Finance', instalment: 3200, from: '2024-12', day: 15, onBureau: true, outstanding: 54000, maturity: '2028-05-15' }],
    bureauOnly: [], zakat: 9000, standardShare: 0.95, missingMonths: ['2026-03'], missingVatPeriodEnds: ['2026-03-31'], unpaidVatPeriodEnds: [],
  },
  {
    id: 'bakery',
    file: { name: 'Golden Crust Bakery', crNumber: '1010778802', industryLine: 'Bakeries', city: 'Riyadh', establishmentDate: '2022-05-20', overdraftLimit: 0, owners: [owner('Majed Al Harbi')], relatedParties: [] },
    vatFiling: 'quarterly', accounts: ['SA70 4000 0000 9988 7766 5544'], opening: 95000,
    dailyGross: 4800, growth: 0.04, dow: flatWeek, events: { ramadan: 1.25, 'eid-al-fitr': 1.3, 'eid-al-adha': 1.1 }, weeklyNoise: 0.04,
    channels: { card: 0.5, cash: 0.5, ecommerce: 0, transfer: 0 },
    variableRatio: 0.5, supplierDow: 0, suppliers: ['Grain Silos Flour Co', 'Najd Dairy'],
    payroll: 28000, gosi: 2000, rent: { amount: 9000, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], landlord: 'EJAR', day: 1 },
    utilities: 5000, summerUtilities: 0.3, owner: { amount: 8000, day: 3 },
    loans: [], bureauOnly: [], zakat: 4000, standardShare: 0.95, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: [],
  },
  {
    id: 'distributor',
    file: { name: 'Noor Trading & Distribution', crNumber: '7001600007', industryLine: 'Wholesale', city: 'Riyadh', establishmentDate: '2018-02-01', overdraftLimit: 50000, owners: [owner('Abdullah Al Noor')], relatedParties: ['Desert Holding', 'Noor Logistics'] },
    vatFiling: 'monthly', accounts: ['SA09 3000 0000 1100 2200 3300', 'SA09 3000 0000 1100 2200 4400'], opening: 300000,
    dailyGross: 15000, growth: 0.08, dow: tradeWeek, events: { 'pre-ramadan': 1.2, ramadan: 0.9, 'eid-al-fitr': 0.4, 'eid-al-adha': 0.5, 'national-holiday': 0.3 }, weeklyNoise: 0.1,
    channels: { card: 0, cash: 0, ecommerce: 0, transfer: 1 },
    payers: [
      { name: 'Riyadh Hypermarkets', share: 0.42, everyDays: 28, lagDays: 30, label: 'Transfer in' },
      { name: 'Najd Retail Group', share: 0.25, everyDays: 21, lagDays: 30, label: 'Transfer in' },
      { name: 'Eastern Markets Co', share: 0.18, everyDays: 30, lagDays: 45, label: 'Transfer in' },
      { name: 'Corner Shops (SADAD)', share: 0.15, everyDays: 7, lagDays: 7, label: 'SADAD collection' },
    ],
    variableRatio: 0.72, supplierDow: 1, suppliers: ['Gulf Consumer Goods', 'Arabian Packaging', 'Orient Foods Import'],
    payroll: 38000, gosi: 3600, rent: { amount: 120000, months: [3, 9], landlord: 'Sulay Warehouses', day: 1 },
    utilities: 3000, summerUtilities: 0.4, owner: { amount: 12000, day: 2 },
    loans: [
      { lender: 'Emkan Finance', instalment: 15000, from: '2024-12', day: 20, onBureau: true, outstanding: 260000, maturity: '2028-06-20' },
      { lender: 'Nayifat Finance', instalment: 4000, from: '2024-12', day: 22, onBureau: true, outstanding: 40000, maturity: '2027-09-22' },
      { lender: 'Tamam Finance', instalment: 9800, from: '2026-10', day: 25, onBureau: true, outstanding: 196000, maturity: '2028-09-25' },
    ],
    bureauOnly: [], zakat: 15000, standardShare: 1, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: [],
    extras: (g, end) => {
      const [main, coll] = g.spec.accounts as [string, string];
      // SADAD lands in the collections account, swept to the main account every Thursday
      for (const l of g.lines) if (l.label === 'SADAD collection') l.account = coll;
      for (let d = toDay(START) + 4; d <= end; d += 7) {
        const inColl = g.lines.filter((l) => l.account === coll && l.day > d - 7 && l.day <= d).reduce((s, l) => s + l.amount, 0);
        if (inColl <= 0) continue;
        g.add(d, -inColl, 'Own-account transfer', 'NOOR TRADING', 'TRANSFER TO OWN ACCOUNT', ['Transfer between own accounts', 'Own transfer, both sides held'], coll);
        g.add(d, inColl, 'Own-account transfer', 'NOOR TRADING', 'TRANSFER FROM OWN ACCOUNT', ['Transfer between own accounts', 'Own transfer, both sides held'], main);
      }
      // money out to a related company that comes straight back
      for (const ds of ['2026-04-14', '2026-08-11']) {
        const d = toDay(ds);
        g.add(d, -150000, 'Supplier payment', 'Desert Holding', 'TRANSFER TO DESERT HOLDING', ['Money that came straight back', 'Round trip through linked parties']);
        g.add(d + 4, 150000, 'Transfer in', 'Desert Holding', 'INCOMING TRANSFER DESERT HOLDING', ['Money that came straight back', 'Round trip through linked parties']);
      }
      g.add(toDay('2026-09-08'), 200000, 'Loan disbursement', 'Tamam Finance', 'FINANCE DISBURSEMENT TAMAM', ['Loan money received']);
      g.add(toDay('2026-11-10'), 80000, 'Owner injection', 'Abdullah Al Noor', 'CAPITAL INJECTION', ['Money from or to the owners']);
    },
  },
  {
    id: 'workshop',
    file: { name: 'Speed Fix Auto Service', crNumber: '2050119934', industryLine: 'Automotive Repair Shops', city: 'Dammam', establishmentDate: '2017-07-01', overdraftLimit: 40000, owners: [owner('Turki Al Shammari')], relatedParties: [] },
    vatFiling: 'quarterly', accounts: ['SA51 6000 0000 5566 7788 9900'], opening: 80000,
    dailyGross: 9000, growth: -0.18, dow: [1.1, 1.1, 1.05, 1.05, 1.0, 0.3, 0.9], events: { ramadan: 0.85, 'eid-al-fitr': 0.5, 'eid-al-adha': 0.6, 'national-holiday': 0.6 }, weeklyNoise: 0.09,
    channels: { card: 0.55, cash: 0.3, ecommerce: 0, transfer: 0.15 },
    payers: [{ name: 'Gulf Fleet Leasing', share: 1, everyDays: 30, lagDays: 40, label: 'Transfer in' }],
    variableRatio: 0.48, supplierDow: 2, suppliers: ['Eastern Auto Parts', 'Lubricants Trading Co'],
    payroll: 52000, gosi: 4200, rent: { amount: 18000, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], landlord: 'EJAR', day: 1 },
    utilities: 3500, summerUtilities: 0.4, owner: { amount: 10000, day: 2 },
    loans: [{ lender: 'Abdul Latif Jameel United Finance', instalment: 6500, from: '2024-12', day: 18, onBureau: true, outstanding: 98000, maturity: '2028-02-18' }],
    bureauOnly: [{ lender: 'Saudi Investment Bank', instalment: 25000, outstanding: 900000, maturity: '2029-12-01', onBureau: true }],
    zakat: 7000, standardShare: 0.9, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: ['2026-09-30'],
    extras: (g) => {
      // payments that came back unpaid in the last months
      for (const ds of ['2026-09-17', '2026-10-21', '2026-11-18']) {
        const d = toDay(ds);
        g.add(d, -14500, 'Supplier payment', 'Eastern Auto Parts', 'TRANSFER TO EASTERN AUTO PARTS', ['Reversed']);
        g.add(d + 1, 14500, 'Own payment returned', 'Eastern Auto Parts', 'RETURNED TRANSFER', ['Reversed']);
        g.add(d + 1, -100, 'Returned item fee', '', 'RETURNED ITEM FEE');
      }
    },
  },
  {
    id: 'coffee',
    file: { name: 'Brew Lab Coffee', crNumber: '1010902231', industryLine: 'Coffee Shops', city: 'Riyadh', establishmentDate: '2023-05-14', overdraftLimit: 0, owners: [owner('Nora Al Qahtani')], relatedParties: [] },
    vatFiling: 'quarterly', accounts: ['SA81 8000 0000 4321 8765 1098'], opening: 70000,
    dailyGross: 3000, growth: 0.35, dow: [0.9, 0.9, 0.95, 1.05, 1.25, 1.2, 0.95], events: { ramadan: 1.15, 'eid-al-fitr': 1.3, 'eid-al-adha': 1.15, 'national-holiday': 1.25 }, weeklyNoise: 0.06,
    channels: { card: 0.88, cash: 0, ecommerce: 0.12, transfer: 0 },
    variableRatio: 0.34, supplierDow: 3, suppliers: ['Origin Roasters', 'Riyadh Dairy Supply'],
    payroll: 30000, gosi: 2500, rent: { amount: 16000, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], landlord: 'EJAR', day: 1 },
    utilities: 3000, summerUtilities: 0.4, owner: { amount: 6000, day: 3 },
    loans: [], bureauOnly: [], zakat: 3000, standardShare: 1, missingMonths: [], missingVatPeriodEnds: [], unpaidVatPeriodEnds: [],
  },
];

function main(): void {
  mkdirSync('data', { recursive: true });
  const index = [];
  for (const s of SPECS) {
    const d = build(s);
    writeFileSync(`data/${s.id}.json`, JSON.stringify(d));
    index.push({ id: s.id, name: s.file.name, industryLine: s.file.industryLine, city: s.file.city, asOf: AS_OF, lines: d.lines.length });
    console.log(`${s.id.padEnd(12)} ${String(d.lines.length).padStart(5)} lines, ${d.vatReturns.length} VAT returns, ${d.bureau.length} bureau facilities`);
  }
  writeFileSync('data/index.json', JSON.stringify(index, null, 1));
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('data/generate.js')) main();
