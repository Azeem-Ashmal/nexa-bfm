/**
 * Where the business stands: the backward look. What came in, where it went, what is left, how steady it
 * is, how its debt is covered, and how far the forecast can be trusted.
 */
import { countryOf } from './country.js';
import { addMonths, fromDay, monthOfDay, type ISODate, type MonthKey } from './dates.js';
import type { MonthRow } from './history.js';
import type { Model } from './model.js';
import { sameParty } from './schedule.js';
import { mean, ratio, round, std } from './stats.js';
import type { CustomerData, Label } from './types.js';
import { weeklyOutgoings } from './forecast.js';

export type Status = 'good' | 'watch' | 'concern';

export interface Signal {
  id: string;
  title: string;
  status: Status;
  detail: string;
}

export interface DataQuality {
  grade: 'A' | 'B' | 'C' | 'None';
  monthsHeld: number;
  missingMonths: MonthKey[];
  accountLooksPrimary: boolean;
  reasons: string[];
  /** How much wider the forecast ranges are drawn because of gaps in the data. */
  bandWidening: number;
}

export interface Position {
  asOf: ISODate;
  cash: number;
  overdraftLimit: number;
  months: (Omit<MonthRow, 'held'> & { held: boolean })[];
  average: {
    moneyIn: number; suppliers: number; runningCosts: number; taxes: number; debt: number; owner: number;
    surplusBeforeDebt: number; freeCash: number;
  };
  margins: { gross: number | null; operating: number | null; afterDebt: number | null; afterDrawings: number | null };
  trend: { change: number | null; basis: string };
  variability: number | null;
  weeklyOutgoings: number;
  bufferWeeks: number | null;
  overdraft: { daysBelowZero90: number; daysBeyondLimit90: number; lowest90: number };
  bounces90: number;
  debt: {
    seenMonthly: number; bureauMonthly: number; unseen: { lender: string; instalment: number }[];
    serviceMonthly: number; cover: number | null;
  };
  vat: { gap: number | null; returnsChecked: number; overdue: { periodEnd: ISODate; amount: number }[]; effectiveRate: number };
  payers: { largestShare: number; largest: string | null; channels: { label: Label; share: number }[] };
  seasonality: { event: string; factor: number; own: number | null; daysSeen: number }[];
  dataQuality: DataQuality;
  signals: Signal[];
}

/** `debtCoverFloor`: the lowest debt cover the bank accepts, from Nexa's Bank settings (1.25 stand-in). */
export function position(data: CustomerData, m: Model, o: { debtCoverFloor?: number } = {}): Position {
  const h = m.history;
  const asOf = m.asOf;
  const all = h.months();
  const last12 = all.slice(-12);
  const held = last12.filter((r) => r.held);
  const avg = (f: (r: MonthRow) => number) => (held.length ? mean(held.map(f)) : 0);

  const average = {
    moneyIn: avg((r) => r.inflow), suppliers: avg((r) => r.variable), runningCosts: avg((r) => r.committed + r.other),
    taxes: avg((r) => r.vat + r.tax), debt: avg((r) => r.debt), owner: avg((r) => r.owner),
    surplusBeforeDebt: avg((r) => r.surplusBeforeDebt), freeCash: avg((r) => r.freeCash),
  };
  const margins = {
    gross: ratio(average.moneyIn - average.suppliers, average.moneyIn),
    operating: ratio(average.surplusBeforeDebt, average.moneyIn),
    afterDebt: ratio(average.surplusBeforeDebt - average.debt, average.moneyIn),
    afterDrawings: ratio(average.freeCash, average.moneyIn),
  };

  // trend: last 3 held months against the same months a year earlier, else the 3 before
  const byMonth = new Map(all.map((r) => [r.month, r]));
  const lastMonths = held.slice(-3);
  let change: number | null = null, basis = 'not enough months held';
  if (lastMonths.length === 3) {
    const now = lastMonths.reduce((s, r) => s + r.inflow, 0);
    const ly = lastMonths.map((r) => byMonth.get(addMonths(r.month, -12)));
    if (ly.every((r) => r && r.held)) {
      change = ratio(now, ly.reduce((s, r) => s + r!.inflow, 0)) ;
      basis = 'last 3 months against the same months a year earlier';
    } else {
      const before = lastMonths.map((r) => byMonth.get(addMonths(r.month, -3)));
      if (before.every((r) => r && r.held)) {
        change = ratio(now, before.reduce((s, r) => s + r!.inflow, 0));
        basis = 'last 3 months against the 3 before';
      }
    }
    if (change !== null) change -= 1;
  }
  const inflows = held.map((r) => r.inflow);
  const variability = inflows.length >= 6 ? ratio(std(inflows), mean(inflows)) : null;

  // balances over the last 90 days
  let below = 0, beyond = 0, lowest = Infinity;
  for (let d = asOf - 90; d < asOf; d++) {
    if (d < h.startDay) continue;
    const b = h.balanceOn(d);
    if (b < 0) below++;
    if (b < -m.overdraftLimit) beyond++;
    lowest = Math.min(lowest, b);
  }
  const wk = weeklyOutgoings(m);
  const recentLines = h.linesBetween(asOf - 90, asOf);
  const bounces90 = recentLines.filter((l) => l.label === 'Own payment returned' || l.label === 'Returned item fee' || l.label === 'Returned cheque').length;

  // debt: what the statements show, what the bureau reports, and what the bureau reports that the statements never show
  const seenMonthly = h.total('debt', asOf - 91, asOf) / 3;
  const active = data.bureau.filter((f) => f.status === 'Active');
  const bureauMonthly = active.reduce((s, f) => s + f.monthlyInstalment, 0);
  const debtLines = h.linesBetween(asOf - 91, asOf).filter((l) => l.moneyOut > 0 && l.marks.includes('Loan instalment'));
  const unseen = active.filter((f) => !debtLines.some((l) => sameParty(l.counterparty || l.description, f.lender)))
    .map((f) => ({ lender: f.lender, instalment: f.monthlyInstalment }));
  const serviceMonthly = seenMonthly + unseen.reduce((s, u) => s + u.instalment, 0);
  const cover = serviceMonthly > 0 ? ratio(average.surplusBeforeDebt, serviceMonthly) : null;

  // VAT: what the bank received against what was declared, over months both cover
  let bankNet = 0, declared = 0, checked = 0;
  for (const r of data.vatReturns) {
    const months: MonthKey[] = [];
    for (let mk = r.periodStart.slice(0, 7); mk <= r.periodEnd.slice(0, 7); mk = addMonths(mk, 1)) months.push(mk);
    if (!months.every((mk) => byMonth.get(mk)?.held)) continue;
    if (!last12.some((x) => x.month === months[months.length - 1])) continue;
    bankNet += months.reduce((s, mk) => s + byMonth.get(mk)!.inflow, 0) / (1 + countryOf(data).vatRate);
    declared += r.standardRatedSales;
    checked++;
  }
  const vatGap = checked && bankNet > 0 ? (bankNet - declared) / bankNet : null;

  // channels
  const byLabel = new Map<Label, number>();
  let inSum = 0;
  for (const l of h.linesBetween(asOf - 365, asOf)) {
    if (l.moneyIn <= 0) continue;
    const f = l.marks.some((x) => x === 'Reversed' || x === 'Money that came straight back' || x === 'Transfer between own accounts');
    if (f) continue;
    if (!['Card settlement', 'Transfer in', 'SADAD collection', 'Cheque deposit', 'Cash deposit', 'E-commerce settlement', 'BNPL settlement', 'Government receipt'].includes(l.label)) continue;
    byLabel.set(l.label, (byLabel.get(l.label) ?? 0) + l.moneyIn);
    inSum += l.moneyIn;
  }
  const channels = [...byLabel].map(([label, v]) => ({ label, share: round(v / inSum, 3) })).sort((a, b) => b.share - a.share);

  // data quality: is there enough, unbroken, from the account the business really runs on?
  const missing = last12.filter((r) => !r.held).map((r) => r.month);
  const firstNeeded = addMonths(monthOfDay(asOf), -12);
  for (let mk = firstNeeded; mk < (last12[0]?.month ?? firstNeeded); mk = addMonths(mk, 1)) missing.unshift(mk);
  const payrollSeen = recentLines.some((l) => l.label === 'Payroll' || l.label === 'GOSI');
  const premisesSeen = recentLines.some((l) => l.label === 'Rent' || l.label === 'Bill payment');
  const primary = payrollSeen && premisesSeen && unseen.length === 0;
  const reasons: string[] = [];
  if (missing.length) reasons.push(`${missing.length} of the last 12 months ${missing.length === 1 ? 'has' : 'have'} no statement: they are left out, not counted as zero.`);
  if (!payrollSeen) reasons.push('No payroll or GOSI is paid from these accounts: the business may run its staff costs from another bank.');
  if (!premisesSeen) reasons.push('No rent or utility bills are paid from these accounts.');
  if (unseen.length) reasons.push(`The credit report shows ${unseen.length === 1 ? 'a loan' : 'loans'} (${unseen.map((u) => u.lender).join(', ')}) never paid from these accounts: another account is likely in use.`);
  const heldCount = held.length;
  let grade: DataQuality['grade'];
  if (heldCount < 3) grade = 'None';
  else if (heldCount >= 12 && !missing.length && primary) grade = 'A';
  else if (heldCount >= 6 && missing.length <= 1 && primary) grade = 'B';
  else grade = 'C';
  const bandWidening = grade === 'A' ? 1 : grade === 'B' ? 1.15 : 1.4;

  const signals = buildSignals({
    margins, change, basis, variability, bufferWeeks: wk > 0 ? Math.max(0, m.cash0) / wk : null,
    below, beyond, bounces90, cover, unseen, vatGap, overdue: m.vat.overdue, largestShare: m.largestPayerShare,
    largest: m.largestPayer, grade, owner: average.owner, free: average.freeCash, coverFloor: o.debtCoverFloor ?? 1.25,
  });

  return {
    asOf: fromDay(asOf), cash: round(m.cash0), overdraftLimit: m.overdraftLimit,
    months: last12.map((r) => roundRow(r)),
    average: Object.fromEntries(Object.entries(average).map(([k, v]) => [k, round(v)])) as Position['average'],
    margins: {
      gross: rnd(margins.gross), operating: rnd(margins.operating), afterDebt: rnd(margins.afterDebt), afterDrawings: rnd(margins.afterDrawings),
    },
    trend: { change: rnd(change), basis },
    variability: rnd(variability),
    weeklyOutgoings: round(wk),
    bufferWeeks: wk > 0 ? round(Math.max(0, m.cash0) / wk, 1) : null,
    overdraft: { daysBelowZero90: below, daysBeyondLimit90: beyond, lowest90: round(Number.isFinite(lowest) ? lowest : 0) },
    bounces90,
    debt: { seenMonthly: round(seenMonthly), bureauMonthly: round(bureauMonthly), unseen, serviceMonthly: round(serviceMonthly), cover: rnd(cover, 2) },
    vat: { gap: rnd(vatGap), returnsChecked: checked, overdue: m.vat.overdue, effectiveRate: round(m.vat.effectiveRate, 4) },
    payers: { largestShare: round(m.largestPayerShare, 3), largest: m.largestPayer, channels },
    seasonality: Object.entries(m.events).filter(([event]) => countryOf(data).events.includes(event)).map(([event, e]) => ({ event, factor: round(e.factor, 2), own: e.own === null ? null : round(e.own, 2), daysSeen: e.daysSeen })),
    dataQuality: { grade, monthsHeld: heldCount, missingMonths: missing, accountLooksPrimary: primary, reasons, bandWidening },
    signals,
  };
}

function rnd(x: number | null, dp = 3): number | null {
  return x === null ? null : round(x, dp);
}

function roundRow(r: MonthRow): Omit<MonthRow, 'held'> & { held: boolean } {
  const out = { ...r };
  for (const k of Object.keys(out) as (keyof MonthRow)[]) {
    const v = out[k];
    if (typeof v === 'number') (out as Record<string, unknown>)[k] = round(v);
  }
  return out;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;

function buildSignals(s: {
  margins: { gross: number | null; operating: number | null; afterDebt: number | null };
  change: number | null; basis: string; variability: number | null; bufferWeeks: number | null;
  below: number; beyond: number; bounces90: number; cover: number | null;
  unseen: { lender: string; instalment: number }[]; vatGap: number | null; overdue: { periodEnd: string; amount: number }[];
  largestShare: number; largest: string | null; grade: string; owner: number; free: number; coverFloor: number;
}): Signal[] {
  const out: Signal[] = [];
  const add = (id: string, title: string, status: Status, detail: string) => out.push({ id, title, status, detail });

  if (s.margins.operating !== null) {
    const v = s.margins.operating;
    add('margin', 'Cash margin from trading', v >= 0.12 ? 'good' : v >= 0.05 ? 'watch' : 'concern',
      `${pct(v)} of every riyal of sales is left after suppliers, staff, rent, bills and taxes, before debt and owner drawings.`);
  }
  if (s.change !== null) {
    add('trend', 'Sales trend', s.change >= 0 ? 'good' : s.change >= -0.1 ? 'watch' : 'concern',
      `Money in is ${s.change >= 0 ? 'up' : 'down'} ${pct(Math.abs(s.change))} (${s.basis}).`);
  }
  if (s.variability !== null) {
    add('steady', 'How steady sales are', s.variability <= 0.15 ? 'good' : s.variability <= 0.3 ? 'watch' : 'concern',
      `Monthly money in moves by about ${pct(s.variability)} around its average.`);
  }
  if (s.bufferWeeks !== null) {
    add('buffer', 'Cash cushion', s.bufferWeeks >= 4 ? 'good' : s.bufferWeeks >= 2 ? 'watch' : 'concern',
      `Cash today covers ${s.bufferWeeks.toFixed(1)} weeks of normal outgoings. Four weeks is a comfortable cushion.`);
  }
  add('overdraft', 'Overdraft use', s.beyond > 0 ? 'concern' : s.below > 10 ? 'watch' : 'good',
    s.below === 0 ? 'The balance stayed above zero for the last 90 days.'
      : `Below zero on ${s.below} of the last 90 days${s.beyond ? `, past the agreed limit on ${s.beyond}` : ''}.`);
  add('bounces', 'Returned payments', s.bounces90 === 0 ? 'good' : s.bounces90 <= 1 ? 'watch' : 'concern',
    s.bounces90 === 0 ? 'No payment came back unpaid in the last 90 days.' : `${s.bounces90} payment${s.bounces90 > 1 ? 's' : ''} came back unpaid in the last 90 days.`);
  if (s.cover !== null) {
    add('cover', 'Debt cover', s.cover >= s.coverFloor + 0.25 ? 'good' : s.cover >= s.coverFloor ? 'watch' : 'concern',
      `Cash from trading covers debt payments ${s.cover.toFixed(2)} times. The bank looks for ${s.coverFloor} times or more.`);
  }
  if (s.unseen.length) {
    add('unseen', 'Loans not seen in these statements', 'concern',
      `${s.unseen.map((u) => `${u.lender} (${sar(u.instalment)} a month)`).join(', ')} on the credit report ${s.unseen.length > 1 ? 'are' : 'is'} never paid from these accounts.`);
  }
  if (s.vatGap !== null) {
    const g = Math.abs(s.vatGap);
    add('vat', 'Bank matches VAT returns', g <= 0.1 ? 'good' : g <= 0.25 ? 'watch' : 'concern',
      `Sales reaching the bank (before VAT) are ${pct(g)} ${s.vatGap >= 0 ? 'above' : 'below'} the sales declared to ZATCA.`);
  }
  if (s.overdue.length) {
    add('vatOverdue', 'VAT not paid', 'concern', `${s.overdue.length} recent VAT return${s.overdue.length > 1 ? 's show' : ' shows'} no payment (${sar(s.overdue.reduce((a, b) => a + b.amount, 0))}).`);
  }
  if (s.largest) {
    add('payer', 'Largest customer', s.largestShare <= 0.2 ? 'good' : s.largestShare <= 0.35 ? 'watch' : 'concern',
      `${s.largest} pays ${pct(s.largestShare)} of all money in.`);
  }
  if (s.owner > 0 && s.free < 0) {
    add('drawings', 'Owner drawings', 'concern', `Owners take ${sar(s.owner)} a month on average, more than the business has left after its costs and debt.`);
  }
  return out;
}
