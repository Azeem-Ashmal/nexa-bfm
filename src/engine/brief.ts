/**
 * The owner's brief: everything the engine found, in a few plain sentences that answer how the business
 * is doing, what to change, and when to look again. No ranges, percentiles or model names: the numbers
 * behind each sentence stay one click away on the screens. `JARGON` lists words the brief must never use
 * (the tests check every business).
 */
import type { Analysis } from './index.js';
import { SAFE_LOAN_RESOLUTION } from './plan.js';

type Tone = 'good' | 'watch' | 'concern';

/**
 * Where a point is shown: on one of the timeline's stops (today, the low point, the check-in date, what to do),
 * in "How sure is this?" (gaps in the data), or under the timeline (borrowing).
 */
export type BriefPlace = 'today' | 'low' | 'check' | 'act' | 'sure' | 'borrow';

export interface BriefPoint {
  kind: 'now' | 'trend' | 'watch' | 'do' | 'check' | 'borrow';
  text: string;
  place: BriefPlace;
  /** The start of `text` to show in bold, where it names the change or the gap. */
  lead?: string;
  /** For the data gaps: how much it holds the picture back. */
  tone?: Tone;
}

/** One stop on the owner's timeline, in date order. Its points are those whose `place` is its `id`. */
export interface BriefStop {
  id: 'today' | 'low' | 'check' | 'act';
  when: string;
  /** The big figure or phrase under `when`. */
  figure: string;
  caption: string;
  tone: Tone;
}

export interface OwnerBrief {
  tone: Tone;
  headline: string;
  points: BriefPoint[];
  /** Empty when there is no forecast: the points are then shown as a plain list. */
  stops: BriefStop[];
}

/** Words an owner should not have to know. */
export const JARGON = [
  'P10', 'P50', 'P90', 'percentile', 'probability', 'Monte Carlo', 'simulation', 'stochastic', 'quantile', 'variance',
  'GLM', 'credibility', 'chain ladder', 'Bornhuetter', 'Benktander', 'IFRS', 'Basel', 'ECL', 'PD ', 'LGD', 'EAD',
  'expected shortfall', 'cash-at-risk', 'VaR', 'copula', 'stage 1', 'stage 2', 'stage 3', 'hazard', 'Poisson', 'lognormal',
];

const sar = (x: number) => `SAR ${Math.round(x).toLocaleString('en-US')}`;
const round1k = (x: number) => Math.round(x / 1000) * 1000;
const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const monthName = (mk: string) => new Date(`${mk}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** A chance as words that finish "… is ___". */
const inWords = (p: number) => (p >= 0.9 ? 'almost certain' : p >= 0.6 ? 'more likely than not' : p >= 0.4 ? 'about as likely as not'
  : p >= 0.25 ? 'quite possible (about 1 in 3)' : p >= 0.12 ? 'possible (about 1 in 6)' : p >= 0.05 ? 'unlikely, but possible (about 1 in 15)' : 'very unlikely');

export function ownerBrief(a: Analysis): OwnerBrief {
  const p = a.position, f = a.forecast, l = a.longRun;
  const points: BriefPoint[] = [];
  if (!f || !l) {
    return { tone: 'watch', headline: 'There is not enough history yet to look ahead.', points: [{ kind: 'do', place: 'sure', text: a.noForecastReason ?? 'Load at least three full months of statements.' }], stops: [] };
  }
  const limitWord = p.overdraftLimit > 0 ? 'past the overdraft limit' : 'below zero';

  // where the business stands
  const wks = p.bufferWeeks;
  const cushion = wks === null ? '' : p.cash <= 0 ? ', which is below zero' : wks < 1 ? ', less than a week of normal spending' : `, enough for about ${Math.round(wks)} week${Math.round(wks) === 1 ? '' : 's'} of normal spending`;
  const left = (p.margins.afterDrawings ?? 0) * 100;
  const leftText = left < -0.5 ? `More goes out than comes in: about SAR ${Math.round(-left)} more for every SAR 100 that comes in, once every bill, loan and drawing is paid.`
    : left < 1 ? 'Almost nothing is left of what comes in once every bill, loan and drawing is paid.'
      : `Out of every SAR 100 that comes in, about SAR ${Math.round(left)} is left after every bill, loan and drawing.`;
  points.push({ kind: 'now', place: 'today', text: `You have ${sar(p.cash)} in the bank${cushion}. ${leftText}` });
  if (p.trend.change !== null) {
    const ch = Math.round(p.trend.change * 100);
    points.push({ kind: 'trend', place: 'today', text: ch >= 3 ? `Money coming in is up about ${ch}% on a year ago.` : ch <= -3 ? `Money coming in is down about ${-ch}% on a year ago.` : 'Money coming in is about the same as a year ago.' });
  }

  // when: the riskiest point ahead and what causes it
  const trouble13 = f.overdraftLimit ? f.probBeyondLimit : f.probBelowZero;
  const low = f.lowest;
  const lowStart = low.weekStart;
  const lowEnd = new Date(Date.parse(`${lowStart}T00:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10);
  const cause = f.payments.filter((x) => x.date >= lowStart && x.date < lowEnd).sort((x, y) => y.amount - x.amount)[0];
  if (trouble13 >= 0.05) {
    points.push({ kind: 'watch', place: 'low', text: `The tightest point is the week of ${longDate(lowStart)}${cause ? `, when ${cause.what.replace(/\s*\(.*\)$/, '').toLowerCase()} of ${sar(cause.amount)} goes out` : ''}. Going ${limitWord} in the next three months is ${inWords(trouble13)}.` });
  } else if (l.firstRiskMonth) {
    points.push({ kind: 'watch', place: 'low', text: `The next three months look safe. Further out, cash starts to run short around ${monthName(l.firstRiskMonth)} if nothing changes.` });
  } else {
    points.push({ kind: 'watch', place: 'low', text: `The lowest point in the next three months is likely the week of ${longDate(lowStart)}, at about ${sar(round1k(low.p50))}${cause ? `, when ${cause.what.replace(/\s*\(.*\)$/, '').toLowerCase()} goes out` : ''}. Nothing in the next three years looks likely to run the account short.` });
  }

  // what and how: the measured changes, most useful first
  const measured = (a.plan?.actions ?? []).filter((x) => x.kind === 'measured' && x.before && x.after).slice(0, 3);
  for (const x of measured) {
    const cash = x.after!.cashIn12Months - x.before!.cashIn12Months;
    const loan = x.after!.safeLoan - x.before!.safeLoan;
    const lowGain = x.after!.lowestCash13 - x.before!.lowestCash13;
    const gains = [];
    if (cash >= 1000) gains.push(`about ${sar(round1k(cash))} more in the bank a year from now`);
    if (lowGain >= 1000) gains.push(`about ${sar(round1k(lowGain))} more at the tightest point of the next three months`);
    if (loan > SAFE_LOAN_RESOLUTION) gains.push(`${sar(round1k(loan))} more you could safely borrow`);
    if (x.after!.probTrouble13 < x.before!.probTrouble13 - 0.02) gains.push('a safer next three months');
    if (!gains.length) continue;
    const cost = cash <= -1000 ? ` It costs about ${sar(round1k(-cash))} over the year.` : '';
    points.push({ kind: 'do', place: 'act', lead: x.title, text: `${x.title}: ${gains.join(', ')}.${cost}` });
  }
  for (const x of (a.plan?.actions ?? []).filter((y) => y.kind !== 'measured').slice(0, 2)) {
    const gap = x.kind === 'data';
    points.push({ kind: 'do', place: gap ? 'sure' : 'act', lead: `${x.title}.`, text: `${x.title}. ${x.why}`, ...(gap ? { tone: x.id === 'missing' ? 'concern' as const : 'watch' as const } : {}) });
  }

  // too little history: the backtest shows forecasts from under a year of statements miss about twice as much
  const held = a.position.dataQuality.monthsHeld;
  if (held < 12) points.push({ kind: 'check', place: 'sure', tone: held < 6 ? 'concern' : 'watch', text: `This looks ahead from only ${held} month${held === 1 ? '' : 's'} of statements, so it is rougher than usual. In past tests, forecasts made from a full year of statements were about twice as good: add older statements if you have them.` });
  // when to look again: a number the owner can check without any software
  if (a.tripwire) {
    points.push({ kind: 'check', place: 'check', text: `Over the next two weeks, expect about ${sar(round1k(a.tripwire.expected))} to come in. If it is under ${sar(round1k(a.tripwire.low))} by ${longDate(a.tripwire.to)}, something has changed: look again then, not at the month end.` });
  }

  // borrowing: where Nexa has sized a loan, the owner hears Nexa's figure checked forward, never a second amount
  const safe = a.safeLoan;
  const nz = a.nexaSizingCheck;
  if (nz) {
    points.push({ kind: 'borrow', place: 'borrow', text: nz.agrees
      ? `The bank's figure of ${sar(round1k(nz.amount))} over ${nz.tenorMonths} months fits your cash in the months ahead, with room for a bad patch.`
      : `The bank's figure of ${sar(round1k(nz.amount))} over ${nz.tenorMonths} months would leave your cash too tight in the months ahead. Ask for less, or a longer term.` });
  } else if (safe) {
    points.push({ kind: 'borrow', place: 'borrow', text: safe.amount > 0
      ? `You could borrow up to about ${sar(round1k(safe.amount))} over ${a.loanTemplate.tenorMonths} months and still keep room for a bad patch.`
      : `Borrowing more now would leave too little room for a bad patch. The changes above are the way to make room.` });
  }

  const tone: OwnerBrief['tone'] = trouble13 >= 0.2 || l.probBeyondLimit >= 0.5 ? 'concern' : trouble13 >= 0.05 || l.firstRiskMonth ? 'watch' : 'good';
  const headline = tone === 'concern'
    ? (trouble13 >= 0.2 ? 'Cash is likely to get tight in the next three months.' : 'On the current path, cash runs short within the next few years.')
    : tone === 'watch'
      ? (l.firstRiskMonth ? `Steady for now, but on the current path cash gets tight around ${monthName(l.firstRiskMonth)}.` : 'Mostly steady, with one tight week to plan for.')
      : 'The business is on a steady footing.';

  // the timeline: today, the low point and the check-in in date order, then what to do
  const stops: (BriefStop & { date: string })[] = [{
    id: 'today', date: p.asOf, when: 'Today', figure: sar(p.cash),
    caption: p.cash < -p.overdraftLimit ? 'in the bank, past the overdraft limit' : p.cash < 0 ? 'in the bank, below zero' : 'in the bank',
    tone: p.cash < 0 ? 'concern' : wks !== null && wks < 2 ? 'watch' : 'good',
  }];
  if (trouble13 >= 0.05) {
    stops.push({ id: 'low', date: lowStart, when: `Week of ${longDate(lowStart)}`, figure: `about ${sar(round1k(low.p50))}`, caption: 'the likely low point', tone: trouble13 >= 0.2 ? 'concern' : 'watch' });
  } else if (l.firstRiskMonth) {
    stops.push({ id: 'low', date: `${l.firstRiskMonth}-01`, when: monthName(l.firstRiskMonth), figure: 'Cash runs short', caption: 'if nothing changes', tone: 'watch' });
  } else {
    stops.push({ id: 'low', date: lowStart, when: `Week of ${longDate(lowStart)}`, figure: `about ${sar(round1k(low.p50))}`, caption: 'the lowest point, still safe', tone: 'good' });
  }
  if (a.tripwire) {
    const to = a.tripwire.to;
    const lowStop = stops[1]!;
    const lowIsAWeek = trouble13 >= 0.05 || !l.firstRiskMonth;
    if (lowIsAWeek && to >= lowStart && to < lowEnd) {
      // the check-in falls in the low week: one stop, not two side by side
      lowStop.when = `${lowStop.when} · check-in ${longDate(to)}`;
      for (const x of points) if (x.place === 'check') x.place = 'low';
    } else {
      stops.push({ id: 'check', date: to, when: `${longDate(to)} · check-in`, figure: sar(round1k(a.tripwire.expected)), caption: 'expected in over the next two weeks', tone: 'watch' });
    }
  }
  stops.sort((x, y) => (x.id === 'today' ? -1 : y.id === 'today' ? 1 : x.date.localeCompare(y.date)));
  if (points.some((x) => x.place === 'act')) {
    const yearOn = points.some((x) => x.place === 'act' && x.text.includes('a year from now'));
    stops.push({ id: 'act', date: '', when: yearOn ? 'A year from now' : 'From now on', figure: 'If you act now', caption: yearOn ? 'what each change adds' : 'worth doing', tone: 'good' });
  }
  return { tone, headline, points, stops: stops.map(({ date: _d, ...x }) => x) };
}
