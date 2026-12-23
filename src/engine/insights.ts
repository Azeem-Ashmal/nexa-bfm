/**
 * What we found: findings that come from joining one business's data points to each other, not from any one
 * ratio on its own. Each one is sized in riyals and says what to do. They sit on top of the plain advice in
 * plan.ts and ready.ts, never in place of it.
 *
 * Every finding links at least two things a checklist looks at separately:
 *  - payer leverage: who pays (statement counterparties) × the cost structure × the safe-loan search;
 *  - lever price: the cost structure × the bank's debt-cover rule, priced in riyals of borrowing;
 *  - borrowed balance: today's balance × the loan money and owner money that came in to make it;
 *  - cash cycle: when suppliers are paid for what is sold × when customers pay for it;
 *  - timing: the day each fixed bill leaves × the day money arrives, replayed on the business's own year;
 *  - running-cost break: the sales trend × costs that do not move with sales;
 *  - cap binds: the bank's turnover cap × what the cash path could carry, and where growth takes the cap;
 *  - VAT against bank: sales declared to ZATCA × money that reached the bank in the same quarter;
 *  - rising dependence: one payer's share of money in × how its payments are moving.
 * Across a bank's book, `bookLinks` finds counterparties that several customers share.
 */
import { countryOf } from './country.js';
import { addDays, addMonths, dayOfMonth, fromDay, monthOfDay, toDay } from './dates.js';
import { classify } from './history.js';
import { maxSafeLoan, TURNOVER_CAP_SHARE, type LendingLimits, type SafeLoan } from './loan.js';
import { salesPerDay, type Model } from './model.js';
import type { Position } from './position.js';
import { NO_LEVERS, type Levers, type LoanScenario } from './scenario.js';
import { mean, median } from './stats.js';
import type { CustomerData, StatementLine } from './types.js';

export type InsightId = 'payer-leverage' | 'lever-price' | 'borrowed-balance' | 'cash-cycle' | 'timing' | 'cost-break' | 'cap-binds' | 'vat-gap' | 'rising-dependence';

export interface Insight {
  id: InsightId;
  /** Who it is mostly for: the owner, the bank, or both. */
  audience: 'owner' | 'bank' | 'both';
  /** One sentence with the number in it. */
  title: string;
  /** The link between the data points, in plain words. */
  detail: string;
  /** What to do about it. */
  action: string;
  /** How it was measured, for the tip. */
  how: string;
  /** Its size in riyals, to put the biggest first. */
  size: number;
  /** The figures behind it, for the tip. */
  figures: [string, string][];
}

interface InsightOptions { paths?: number; bandK?: number; loanTemplate: LoanScenario; limits?: LendingLimits; safe?: SafeLoan }

const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const NAMED_RECEIPTS = new Set(['Transfer in', 'SADAD collection', 'Cheque deposit', 'Government receipt']);
/** The safe-loan search moves in SAR 5,000 steps on simulated futures: smaller gaps are not findings. */
const RESOLUTION = 10_000;

function safeLoan(m: Model, o: InsightOptions, levers?: Partial<Levers>, limits?: LendingLimits): SafeLoan {
  return maxSafeLoan(m, o.loanTemplate, { paths: o.paths ?? 500, bandK: o.bandK, limits: limits ?? o.limits, levers: levers ? { ...NO_LEVERS, ...levers } : undefined });
}

/** The largest payer holds more of the borrowing room than of the money in: costs stay when its sales go. */
function payerLeverage(m: Model, base: SafeLoan, o: InsightOptions): Insight | null {
  if (!m.largestPayer || m.largestPayerShare < 0.03 || base.amount <= 0) return null;
  const without = safeLoan(m, o, { largestPayerLost: true });
  const lost = base.amount - without.amount;
  if (lost <= RESOLUTION) return null;
  const capShare = lost / base.amount;
  const lever = capShare / m.largestPayerShare;
  if (lever < 1.5) return null;
  return {
    id: 'payer-leverage', audience: 'both', size: lost,
    title: `${m.largestPayer} pays ${pct(m.largestPayerShare)} of money in but holds ${pct(capShare)} of the borrowing room (${sar(lost)}).`,
    detail: `When a customer goes, its sales go but rent, salaries and the other fixed costs stay, so the surplus that repays a loan falls ${lever.toFixed(1)} times faster than sales. The loan is, in large part, a bet on this one customer.`,
    action: `Owner: get a longer contract or a second customer of the same kind before borrowing. Bank: lend against it with the customer's payments routed to this account, or lend ${sar(without.amount)} without depending on it.`,
    how: 'The largest-safe-loan search run twice on the same simulated futures: as things stand, and with this customer stopping from today.',
    figures: [['Share of money in, last 12 months', pct(m.largestPayerShare)], ['Largest safe loan', sar(base.amount)], ['Without this customer', sar(without.amount)], ['Leverage', `${lever.toFixed(1)}×`]],
  };
}

/** What 1% off supplier costs is worth in borrowing room against 1% more sales. */
function leverPrice(m: Model, base: SafeLoan, o: InsightOptions): Insight | null {
  if (base.amount <= 0 || base.limitedBy !== 'debt cover' || m.variableRatio < 0.2) return null;
  const STEP = 0.03;
  const sup = (safeLoan(m, o, { supplierCostCutPct: STEP }).amount - base.amount) / (STEP * 100);
  const sales = (safeLoan(m, o, { salesChangePct: STEP }).amount - base.amount) / (STEP * 100);
  if (sup <= 0 || sales <= 0) return null;
  const r = sup / sales;
  if (r < 1.4 && r > 1 / 1.4) return null;
  const costWins = r >= 1.4;
  const big = costWins ? sup : sales, small = costWins ? sales : sup;
  return {
    id: 'lever-price', audience: 'owner', size: big * 5,
    title: costWins
      ? `Each 1% off supplier costs adds ${sar(sup)} to the safe loan; each 1% more sales adds only ${sar(sales)}.`
      : `Each 1% more sales adds ${sar(sales)} to the safe loan; each 1% off supplier costs adds only ${sar(sup)}.`,
    detail: costWins
      ? `Suppliers take ${Math.round(m.variableRatio * 100)} halalas of every riyal of sales, so a riyal more of sales leaves only ${Math.round((1 - m.variableRatio) * 100)} halalas, while a riyal saved on suppliers is kept whole. Here buying is ${(big / small).toFixed(1)} times as strong as selling.`
      : `Suppliers take only ${Math.round(m.variableRatio * 100)} halalas of every riyal of sales, so most of each extra riyal of sales is kept. Here selling is ${(big / small).toFixed(1)} times as strong as cheaper buying.`,
    action: costWins ? 'Put the effort into buying: fewer suppliers, volume terms, less waste, before pushing for more sales.' : 'Put the effort into sales: a loan that funds more selling pays back faster here than one spent on cutting costs.',
    how: 'The largest-safe-loan search run again on the same futures with suppliers 3% cheaper, then with sales 3% higher, each divided by 3.',
    figures: [['Safe loan today', sar(base.amount)], ['Per 1% off supplier costs', sar(sup)], ['Per 1% more sales', sar(sales)], ['Held back by', 'debt cover in the weakest year']],
  };
}

/** Today's balance against the loan money and owner money that came in to make it. */
function borrowedBalance(m: Model, pos: Position): Insight | null {
  const h = m.history, asOf = m.asOf, from = asOf - 182;
  let loans = 0, owner = 0;
  const lenders = new Set<string>();
  for (const l of h.linesBetween(from, asOf)) {
    if (l.moneyIn <= 0 || classify(l) !== 'nonOperatingIn') continue;
    if (l.marks.includes('Loan money received') || l.label === 'Loan disbursement') { loans += l.moneyIn; lenders.add(l.counterparty || l.description); }
    else if (l.marks.includes('Money from or to the owners') || l.label === 'Owner injection') owner += l.moneyIn;
  }
  const propped = loans + owner;
  const cash = pos.cash;
  if (propped < 0.25 * Math.max(cash, 1) || propped < 50_000) return null;
  const trading = h.total('inflow', from, asOf) - ['variable', 'committed', 'debt', 'tax', 'vat', 'owner', 'other'].reduce((s, k) => s + h.total(k as 'variable', from, asOf), 0);
  const without = cash - propped;
  const parts = [loans > 0 ? `${sar(loans)} of new loans${lenders.size ? ` (${[...lenders].join(', ')})` : ''}` : '', owner > 0 ? `${sar(owner)} put in by the owner` : ''].filter(Boolean).join(' and ');
  return {
    id: 'borrowed-balance', audience: 'bank', size: propped,
    title: `${pct(Math.min(1, propped / Math.max(cash, 1)))} of today's ${sar(cash)} balance came from ${loans > 0 ? 'new loans' : ''}${loans > 0 && owner > 0 ? ' and ' : ''}${owner > 0 ? 'the owner' : ''} in the last six months, not from trading.`,
    detail: `In the last six months ${parts} came in. Trading over the same months ${trading >= 0 ? `added ${sar(trading)}` : `used ${sar(-trading)}`} after every bill and repayment. Without that money the account would stand near ${sar(without)}, and the balance a check sees today hides it.`,
    action: 'Bank: judge the loan on what trading makes, not on the balance. Owner: a new loan should replace the old ones on better terms, not stack on top of them.',
    how: 'Every line in the last 182 days classed as trading, loan money or owner money; loan and owner money summed against the balance today.',
    figures: [['Balance today', sar(cash)], ['New loan money, 6 months', sar(loans)], ['Owner money in, 6 months', sar(owner)], ['Trading after all payments, 6 months', sar(trading)], ['Debt cover today', pos.debt.cover === null ? '–' : `${pos.debt.cover.toFixed(2)}×`]],
  };
}

/**
 * How long customers who pay by transfer take to pay, read from the bank data alone. Supplier payments follow
 * the business's sales week by week (they are bought for what is sold), so the delay at which money from named
 * customers best tracks supplier payments is the time from sale to payment. Measured on 28-day sums over the
 * last 18 months, every 3 days of delay from 0 to 90.
 */
export function customerPayDelay(m: Model): { days: number; fit: number; namedShare: number; namedDaily: number } | null {
  const h = m.history, asOf = m.asOf, from = Math.max(h.startDay, asOf - 540), n = asOf - from, W = 28;
  if (n < 300) return null;
  const S = new Float64Array(n), P = new Float64Array(n);
  let inflow = 0, named = 0;
  for (const l of h.linesBetween(from, asOf)) {
    const t = toDay(l.date) - from, f = classify(l);
    if (f === 'variable') S[t]! += l.moneyOut;
    if (f === 'inflow') {
      inflow += l.moneyIn;
      if (NAMED_RECEIPTS.has(l.label) && l.counterparty) { P[t]! += l.moneyIn; named += l.moneyIn; }
    }
  }
  if (inflow <= 0 || named / inflow < 0.3) return null;
  const cs = (X: Float64Array) => { const c = new Float64Array(n + 1); for (let i = 0; i < n; i++) c[i + 1] = c[i]! + X[i]!; return c; };
  const cS = cs(S), cP = cs(P);
  const corrAt = (L: number) => {
    const xs: number[] = [], ys: number[] = [];
    for (let t = W + L + 7; t <= n; t += 7) { xs.push(cS[t - L]! - cS[t - L - W]!); ys.push(cP[t]! - cP[t - W]!); }
    if (xs.length < 20) return -1;
    const mx = mean(xs), my = mean(ys);
    let sxy = 0, sxx = 0, syy = 0;
    xs.forEach((x, i) => { sxy += (x - mx) * (ys[i]! - my); sxx += (x - mx) ** 2; syy += (ys[i]! - my) ** 2; });
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : -1;
  };
  let best = { days: 0, fit: -1 };
  for (let L = 0; L <= 90; L += 3) { const c = corrAt(L); if (c > best.fit) best = { days: L, fit: c }; }
  // a clear peak away from "pays at once", or nothing
  if (best.fit < 0.45 || best.days < 14 || best.fit - corrAt(0) < 0.1) return null;
  return { ...best, namedShare: named / inflow, namedDaily: named / n };
}

/** Customers pay weeks after the sale: the business lends to its customers, and that is a receivable to lend against. */
function cashCycle(m: Model, base: SafeLoan): Insight | null {
  const d = customerPayDelay(m);
  if (!d) return null;
  const owed = d.days * d.namedDaily;
  if (owed < 50_000) return null;
  const line = Math.floor((owed * 0.8) / 5000) * 5000;
  return {
    id: 'cash-cycle', audience: 'both', size: owed,
    title: `Customers who pay by transfer take about ${d.days} days from sale to payment, so about ${sar(owed)} is owed to the business at any time.`,
    detail: `Suppliers are paid for what is sold within the week; the money for the same sales arrives about ${d.days} days later. The business is lending ${sar(owed)} to its customers out of its own cash. That shows as thin cash, not as a loss, so a check on profit or on the balance misses it.${base.amount <= 0 ? ' It is also why a term loan finds no room here: the cash goes into the gap.' : ''}`,
    action: `Bank: a working-capital line against these invoices (up to about ${sar(line)}, 80% of what is owed) rises and falls with sales and is repaid by the customers themselves, which a term loan is not. Owner: each 10 days customers pay sooner frees about ${sar(10 * d.namedDaily)} once.`,
    how: 'Money from customers paying by transfer, matched to supplier payments (which follow sales week by week) at every delay from 0 to 90 days over 18 months; the best-fitting delay times a day of that money.',
    figures: [['Delay from sale to payment', `${d.days} days`], ['Fit at that delay (correlation)', d.fit.toFixed(2)], ['Share of money in paid by transfer', pct(d.namedShare)], ['Owed to the business, about', sar(owed)], ['Freed per 10 days sooner', sar(10 * d.namedDaily)]],
  };
}

/** Replay last year with one fixed bill moved to another day: days spent below zero and past the limit. */
function timing(m: Model): Insight | null {
  const h = m.history, asOf = m.asOf, from = asOf - 365;
  const bal: number[] = [];
  for (let t = from; t < asOf; t++) bal.push(h.balanceOn(t));
  const limit = -m.overdraftLimit;
  const score = (b: number[]) => ({ below0: b.filter((x) => x < 0).length, beyond: b.filter((x) => x < limit).length });
  const now = score(bal);
  if (now.below0 < 5 && now.beyond === 0) return null;
  const groups = new Map<string, { t: number; a: number }[]>();
  for (const l of h.linesBetween(from, asOf)) {
    if (l.moneyOut <= 0) continue;
    const f = classify(l);
    const g = f === 'owner' ? 'Owner drawings' : f === 'committed' && ['Rent', 'Payroll', 'GOSI', 'Bill payment'].includes(l.label) ? l.label : null;
    if (!g) continue;
    const xs = groups.get(g) ?? [];
    xs.push({ t: toDay(l.date), a: l.moneyOut });
    groups.set(g, xs);
  }
  let best: { g: string; day: number; usual: number; below0: number; beyond: number; total: number } | null = null;
  for (const [g, xs] of groups) {
    if (xs.length < 6) continue;
    const usual = median(xs.map((x) => dayOfMonth(x.t)));
    for (let target = 1; target <= 28; target++) {
      if (Math.abs(target - usual) < 3) continue;
      const b = bal.slice();
      for (const x of xs) {
        const shift = target - dayOfMonth(x.t);
        if (shift > 0) for (let t = x.t; t < Math.min(asOf, x.t + shift); t++) b[t - from]! += x.a;
        else for (let t = Math.max(from, x.t + shift); t < x.t; t++) b[t - from]! -= x.a;
      }
      const s = score(b);
      const better = !best || s.beyond < best.beyond || (s.beyond === best.beyond && s.below0 < best.below0);
      if (better) best = { g, day: target, usual, ...s, total: xs.reduce((s2, x) => s2 + x.a, 0) };
    }
  }
  if (!best) return null;
  const gain0 = now.below0 - best.below0, gainL = now.beyond - best.beyond;
  if (gainL <= 0 && gain0 < Math.max(3, now.below0 * 0.25)) return null;
  const what = best.g === 'Owner drawings' ? 'owner drawings' : best.g === 'Bill payment' ? 'bills' : best.g.toLowerCase();
  return {
    id: 'timing', audience: 'owner', size: best.total / 12,
    title: `Paying ${what} on the ${ord(best.day)} instead of the ${ord(best.usual)} would have cut days below zero from ${now.below0} to ${best.below0} last year${gainL > 0 ? `, and days past the limit from ${now.beyond} to ${best.beyond}` : ''}.`,
    detail: `The overdraft comes from timing, not from the year's total: ${what} (${sar(best.total / 12)} a month) leaves before the money that pays for it arrives. The same year replayed with only that date moved shows the difference.`,
    action: `Ask to move ${what} to the ${ord(best.day)}${best.g === 'Rent' ? ' (landlords often agree for a small fee)' : ''}. It costs nothing in the year's totals and lowers overdraft interest and missed-payment risk.`,
    how: 'Last year\'s daily balance replayed with every payment of this kind moved to the new day; every other line where it was.',
    figures: [['Usual day', ord(best.usual)], ['Better day', ord(best.day)], ['Days below zero, as paid', String(now.below0)], ['Days below zero, moved', String(best.below0)], ['Days past the limit, as paid / moved', `${now.beyond} / ${best.beyond}`]],
  };
}

/** Sales moving one way and fixed costs not following: when the business stops covering its own costs. */
function costBreak(m: Model, pos: Position): Insight | null {
  const g = m.growthPerYear;
  if (!(g <= -0.08)) return null;
  const months = pos.months.filter((x) => x.held).slice(-12);
  if (months.length < 9) return null;
  const inflow = mean(months.map((x) => x.inflow));
  const fixed = mean(months.map((x) => x.committed));
  const half = Math.floor(months.length / 2);
  const fixedEarly = mean(months.slice(0, half).map((x) => x.committed)), fixedLate = mean(months.slice(half).map((x) => x.committed));
  const fixedChange = fixedEarly > 0 ? fixedLate / fixedEarly - 1 : 0;
  if (fixedChange < g / 2) return null; // costs are coming down with sales
  const keep = 1 - m.variableRatio;
  const surplus = pos.average.surplusBeforeDebt;
  const fallPerMonth = inflow * keep * (-g) / 12;
  if (fallPerMonth <= 0) return null;
  const monthsLeft = surplus > 0 ? Math.floor(surplus / fallPerMonth) : 0;
  const when = surplus > 0 ? addDays(fromDay(m.asOf), Math.round(monthsLeft * 30.4)) : null;
  const whenText = surplus <= 0 ? 'already' : monthsLeft <= 24 ? `in about ${monthsLeft} month${monthsLeft === 1 ? '' : 's'}${when ? ` (around ${monthName(when)})` : ''}` : null;
  if (!whenText) return null;
  return {
    id: 'cost-break', audience: 'both', size: fallPerMonth * 12,
    title: `Sales are falling ${pct(-g)} a year while fixed costs are flat: ${surplus <= 0 ? 'the business already does not cover its own running costs, before any loan.' : `the business stops covering its own running costs, before any loan, ${whenText}.`}`,
    detail: `Each month about ${sar(fallPerMonth)} less is left after suppliers, because sales fall and rent, salaries and bills (${sar(fixed)} a month, ${fixedChange >= 0 ? 'up' : 'down'} ${pct(Math.abs(fixedChange))} over the year) do not. Today ${sar(surplus)} a month is left before debt; debt payments are ${sar(pos.debt.serviceMonthly)} a month.`,
    action: 'Owner: bring fixed costs down with sales now (staff hours, a smaller site, renegotiated rent), before borrowing. Bank: a new loan here funds losses; a restructure of the existing debt fits better.',
    how: 'Sales trend from the forecast model (credibility-weighted against flat); fixed costs from the last 12 held months; surplus falls by the trend times what is left of each riyal after suppliers.',
    figures: [['Sales trend', `${pct(g)} a year`], ['Fixed costs a month', sar(fixed)], ['Fixed costs over the year', `${fixedChange >= 0 ? '+' : ''}${pct(fixedChange)}`], ['Left before debt, a month', sar(surplus)], ['Falls each month by', sar(fallPerMonth)], ['Debt payments a month', sar(pos.debt.serviceMonthly)]],
  };
}

/** The bank's turnover cap, not risk, sets the loan: what the cash path could carry, and where growth takes the cap. */
function capBinds(m: Model, base: SafeLoan, o: InsightOptions): Insight | null {
  if (base.limitedBy !== 'turnover cap' || base.amount <= 0) return null;
  const share = o.limits?.turnoverCapShare ?? TURNOVER_CAP_SHARE;
  const free = safeLoan(m, o, undefined, { ...o.limits, turnoverCapShare: 5 });
  const room = free.amount - base.amount;
  if (room <= RESOLUTION) return null;
  const g = m.growthPerYear;
  const capIn6 = g > 0.05 ? Math.floor((salesPerDay(m) * 365 * share * Math.sqrt(1 + g)) / 5000) * 5000 : null;
  return {
    id: 'cap-binds', audience: 'bank', size: room,
    title: `The turnover cap holds the loan at ${sar(base.amount)}, but the cash path could safely carry ${sar(free.amount)}.`,
    detail: `${pct(share)} of a year's sales caps the loan. On the forecast cash path and debt cover, the business could take ${sar(room)} more within the same 1-in-10 rule.${capIn6 ? ` Sales are growing ${pct(g)} a year, so the cap alone reaches about ${sar(capIn6)} in six months.` : ''}`,
    action: `Bank: lend up to the cap now and agree a top-up${capIn6 ? ` to ${sar(capIn6)} in six months if sales hold` : ' once sales grow'}, or ask whether policy allows a higher cap for this case. Owner: the limit is the bank's rule, not the business.`,
    how: 'The largest-safe-loan search run again with the turnover cap lifted, every other rule the same.',
    figures: [['Loan at the cap', sar(base.amount)], ['Without the cap', sar(free.amount)], ['Held back by', free.limitedBy], ['Sales trend', `${pct(g)} a year`]],
  };
}

/** Sales declared to ZATCA against money that reached the bank in the same return period. */
function vatGap(m: Model, data: CustomerData): Insight | null {
  const h = m.history;
  const held = new Set(h.months().filter((x) => x.held).map((x) => x.month));
  const rows = data.vatReturns
    .map((v) => ({ v, a: toDay(v.periodStart), b: toDay(v.periodEnd) + 1 }))
    // only periods whose every month has a full statement: a missing month would look like missing sales
    .filter((r) => r.b <= m.asOf && r.a >= h.startDay && r.v.standardRatedSales > 0
      && Array.from({ length: 12 }, (_, i) => addMonths(monthOfDay(r.a), i)).filter((mk) => mk <= monthOfDay(r.b - 1)).every((mk) => held.has(mk)))
    .map((r) => ({ ...r, bank: h.total('inflow', r.a, r.b) / (1 + countryOf(data).vatRate) }))
    .filter((r) => r.bank > 0)
    .map((r) => ({ ...r, ratio: r.v.standardRatedSales / r.bank }));
  if (rows.length < 4) return null;
  const mid = median(rows.map((r) => r.ratio));
  const spread = median(rows.map((r) => Math.abs(r.ratio - mid)));
  const odd = rows.filter((r) => Math.abs(r.ratio - mid) > Math.max(0.2, 5 * spread));
  if (!odd.length || odd.length > Math.max(1, rows.length / 4)) return null;
  const w = odd.reduce((x, r) => (Math.abs(r.ratio - mid) > Math.abs(x.ratio - mid) ? r : x));
  const gap = w.v.standardRatedSales - w.bank * mid;
  const more = w.ratio > mid;
  return {
    id: 'vat-gap', audience: 'bank', size: Math.abs(gap),
    title: `For ${w.v.periodStart.slice(0, 7)} to ${w.v.periodEnd.slice(0, 7)} the VAT return declared ${pct(Math.abs(w.ratio / mid - 1))} ${more ? 'more' : 'less'} in sales than reached the bank (about ${sar(Math.abs(gap))}).`,
    detail: `In every other return, declared sales and bank receipts move together at about ${mid.toFixed(2)} to 1. In this one they part. ${more ? 'Sales were declared that did not arrive: takings kept in cash, paid into another account, or customers who have not paid.' : 'More money arrived than was declared: an under-declared return, or money that is not sales.'}`,
    action: `Bank: ask about this period before lending; ${more ? 'unpaid invoices from it are a receivable to check, and cash kept outside the account is turnover the statements miss' : 'a ZATCA amendment would be a cost to plan for'}.`,
    how: 'Standard-rated sales in each VAT return against operating money in over the same dates, less 15% VAT; flagged when one period sits far outside the business\'s own usual ratio.',
    figures: [['Usual ratio, declared to banked', mid.toFixed(2)], ['This period', w.ratio.toFixed(2)], ['Declared', sar(w.v.standardRatedSales)], ['Banked, less VAT', sar(w.bank)], ['Returns compared', String(rows.length)]],
  };
}

/** One payer taking a growing share of money in. */
function risingDependence(m: Model, data: CustomerData): Insight | null {
  const h = m.history, asOf = m.asOf;
  const pay = new Map<string, { t: number; a: number }[]>();
  let total = 0, totalEarly = 0;
  const isSale = (l: StatementLine) => l.moneyIn > 0 && classify(l) === 'inflow';
  for (const l of h.linesBetween(asOf - 365, asOf)) {
    if (!isSale(l)) continue;
    const t = toDay(l.date);
    total += l.moneyIn;
    if (t < asOf - 182) totalEarly += l.moneyIn;
    if (!NAMED_RECEIPTS.has(l.label) || !l.counterparty) continue;
    const xs = pay.get(l.counterparty) ?? [];
    xs.push({ t, a: l.moneyIn });
    pay.set(l.counterparty, xs);
  }
  const totalLate = total - totalEarly;
  if (totalEarly <= 0 || totalLate <= 0) return null;
  let best: Insight | null = null;
  for (const [p, xs] of pay) {
    if (xs.length < 6) continue;
    const early = xs.filter((x) => x.t < asOf - 182).reduce((s, x) => s + x.a, 0) / totalEarly;
    const late = xs.filter((x) => x.t >= asOf - 182).reduce((s, x) => s + x.a, 0) / totalLate;
    if (late < 0.25 || late - early < 0.04) continue;
    const size = (late - early) * totalLate * 2;
    if (best && best.size >= size) continue;
    best = {
      id: 'rising-dependence', audience: 'both', size,
      title: `${p} has gone from ${pct(early)} to ${pct(late)} of money in within a year.`,
      detail: `Its payments are growing faster than the rest of the business, so each month more of the business rests on one customer. Today's check sees a ${pct(late)} customer; the direction says it will be more.`,
      action: 'Owner: grow other customers alongside it, and get its terms in writing. Bank: size the loan on the business without its growth from this customer, or watch its payments as an early warning.',
      how: 'Money in from this payer as a share of all operating money in, first half of the last year against the second half.',
      figures: [['Share, 7–12 months ago', pct(early)], ['Share, last 6 months', pct(late)], ['Payments in the year', String(xs.length)]],
    };
  }
  void data;
  return best;
}

export function findInsights(m: Model, pos: Position, data: CustomerData, o: InsightOptions): Insight[] {
  const base = o.safe ?? safeLoan(m, o);
  const found = [
    payerLeverage(m, base, o), leverPrice(m, base, o), borrowedBalance(m, pos), cashCycle(m, base), timing(m),
    costBreak(m, pos), capBinds(m, base, o), vatGap(m, data), risingDependence(m, data),
  ].filter((x): x is Insight => x !== null);
  return found.sort((a, b) => b.size - a.size);
}

// ---------------- across the bank's book

export interface BookLink {
  counterparty: string;
  role: 'payer' | 'supplier' | 'lender';
  customers: { id: string; name: string; amount: number; share: number }[];
  /** Money that moved with this counterparty across the book in the last 12 months. */
  total: number;
}

/**
 * Counterparties that several of the bank's customers share. One customer's file cannot show it: a payer that
 * pays three customers is one risk, not three; a lender that several customers are paying shows how much of
 * the book it has lent to.
 */
export function bookLinks(book: { id: string; name: string; data: CustomerData; asOf: ISODateLike }[]): BookLink[] {
  const map = new Map<string, BookLink>();
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').replace(/\b(co|company|est|llc|ltd)\b/g, '').trim();
  for (const c of book) {
    const asOf = toDay(c.asOf), from = asOf - 365;
    const lines = c.data.lines.filter((l) => { const t = toDay(l.date); return t >= from && t < asOf && l.counterparty; });
    const ownerNames = new Set(c.data.customer.owners?.map((x) => key(x.name)) ?? []);
    let inflow = 0, outflow = 0;
    const seen = new Map<string, { role: BookLink['role']; amount: number; name: string }>();
    for (const l of lines) {
      const f = classify(l);
      if (f === 'inflow') inflow += l.moneyIn;
      if (l.moneyOut > 0 && f !== 'ownTransfer' && f !== 'excluded') outflow += l.moneyOut;
      const role: BookLink['role'] | null = f === 'debt' || (l.moneyIn > 0 && f === 'nonOperatingIn' && l.marks.includes('Loan money received')) ? 'lender'
        : f === 'inflow' && NAMED_RECEIPTS.has(l.label) ? 'payer' : f === 'variable' && l.label === 'Supplier payment' ? 'supplier' : null;
      if (!role || ownerNames.has(key(l.counterparty))) continue;
      const k = `${role}|${key(l.counterparty)}`;
      const s = seen.get(k) ?? { role, amount: 0, name: l.counterparty };
      s.amount += l.moneyIn > 0 ? l.moneyIn : l.moneyOut;
      seen.set(k, s);
    }
    for (const [k, s] of seen) {
      const link = map.get(k) ?? { counterparty: s.name, role: s.role, customers: [], total: 0 };
      const base = s.role === 'payer' ? inflow : outflow;
      link.customers.push({ id: c.id, name: c.name, amount: Math.round(s.amount), share: base > 0 ? s.amount / base : 0 });
      link.total += s.amount;
      map.set(k, link);
    }
  }
  return [...map.values()].filter((l) => l.customers.length > 1).map((l) => ({ ...l, total: Math.round(l.total) })).sort((a, b) => b.total - a.total);
}

type ISODateLike = string;

function ord(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${s}`;
}

function monthName(iso: string): string {
  const [y, mo] = monthOfDay(toDay(iso)).split('-');
  return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(mo) - 1]} ${y}`;
}
