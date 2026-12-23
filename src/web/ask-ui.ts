/**
 * The "New" design: the page is built around seven questions an owner arrives with. The list on the left shows
 * every answer at once; choosing one opens the full answer. The first screen says in one sentence whether cash
 * runs short, when and why, and what to do first. A question can also be typed.
 *
 * Shown when the header switch is on New (look.ts). Every figure comes from the analysis and from outlook.ts;
 * this file only words and draws them. The bank's pages, the long run and Businesses stay as they are.
 */
import {
  assessLoan, buildModel, CUSHION_WEEKS, DEBT_COVER_FLOOR, oddsInWords as odds, ownerOutlook, tryPlan, understand,
  type AffordInput, type Analysis, type CustomerData, type LoanAssessment, type Model, type OwnerOutlook, type QuestionId,
} from '../engine/index.js';
import { toDay } from '../engine/dates.js';
import { FORECAST_PATHS } from './compute.js';
import { loc } from './local.js';

// ---------- words and numbers. Text is written in Saudi terms; `loc` swaps them for a business from another country.
const CUR = 'SAR';
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n0 = (x: number) => Math.round(x).toLocaleString('en-US').replace('-', '−');
const sar = (x: number) => `${Math.round(x) < 0 ? '−' : ''}${CUR} ${n0(Math.abs(x))}`;
const to1k = (x: number) => sar(Math.round(x / 1000) * 1000);
const k = (x: number) => {
  const a = Math.abs(x);
  return `${x < 0 ? '−' : ''}${CUR} ${a >= 999_500 ? `${(a / 1e6).toFixed(2).replace(/0$/, '')}m` : a >= 1000 ? `${Math.round(a / 1000)}k` : Math.round(a)}`;
};
const dated = (o: Intl.DateTimeFormatOptions) => (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...o });
const day = dated({ day: 'numeric', month: 'short' }), longDay = dated({ day: 'numeric', month: 'long' }), mon = dated({ month: 'short' });
const monthYear = (m: string) => dated({ month: 'long', year: 'numeric' })(`${m}-01`);
const monthsBetween = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
const plus = (iso: string, d: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + d * 864e5).toISOString().slice(0, 10);
const low1 = (s: string) => (/^[A-Z]{2}/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
const stop = (s: string) => s.replace(/[.\s]*$/, '.');
const risk = (p: number, wall: string, when = '') => (p >= 0.6 ? `Going past ${wall}${when} is ${odds(p)}` : `The chance of going past ${wall}${when} is ${odds(p)}`);
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s);
const pc = (x: number, top: number) => Math.max(0, Math.min(100, (100 * x) / Math.max(1, top))).toFixed(1);

type PageId = QuestionId | 'home' | 'summary' | 'start';
type Forecast = NonNullable<Analysis['forecast']>;
type Pager = () => { html: string; after?: () => void };

/** The business on screen and what the owner has switched on. Kept while the business and date stay the same. */
interface View {
  id: string; a: Analysis; m: Model; o: OwnerOutlook; f: Forecast; wall: string;
  plan: AffordInput; amounts: Partial<Record<keyof AffordInput, number>>;
  /** `chosen` once the owner has set it, rather than the page's starting amount. */
  loan: { amount: number; months: number; chosen?: boolean } | null;
  week: number; listed: Set<string>; route: Set<string>;
}
let V: View;
let page: PageId = 'home';
let asked = '';
let reader: 'me' | 'accountant' | 'lender' = 'me';
let lastAnalysis: Analysis | null = null;

/** What the page needs from app.ts. */
export interface AskHooks { addStatements(id?: string): void; startFrom(file: File): Promise<void> }
let hooks: AskHooks;

const PAGE_IDS: PageId[] = ['home', 'short', 'due', 'owed', 'afford', 'loan', 'profit', 'change', 'sure', 'summary', 'start'];
const hashPage = (): PageId => { const h = location.hash.slice(1) as PageId; return PAGE_IDS.includes(h) ? h : 'home'; };

// ---------- facts used by more than one page
const cash = () => V.a.position.cash;
const held = () => V.a.position.dataQuality.monthsHeld;
const kept = () => Math.round((V.a.position.margins.afterDrawings ?? 0) * 100);
const payers = () => V.a.payers ?? [];
const late = () => payers().filter((x) => x.status === 'late' || x.status === 'stopped');
const nextPayer = () => payers().filter((x) => x.status !== 'late' && x.status !== 'stopped').sort((x, y) => x.nextExpected.localeCompare(y.nextExpected))[0];
const billTotal = (w: OwnerOutlook['bills'][number]) => w.items.reduce((t, x) => t + x.amount, 0) + w.small.amount;
const tightWeek = () => V.o.breach ?? V.f.lowest.weekStart;
const best = () => V.o.actions.find((x) => x.gain >= 1000);
const cap = () => V.a.safeLoan?.turnoverCap ?? 0;
const room = () => V.a.pathToReady?.capacity?.roomPerMonth ?? null;
const routeOf = () => {
  const ps = V.a.pathToReady?.plans ?? [];
  for (const kind of ['least effort', 'furthest', 'turnaround', 'past the cap'] as const) { const p = ps.find((x) => x.kind === kind); if (p?.build?.length) return p; }
  return null;
};

/** A month more than a year away moves by several months on chance alone, so only the year is named. */
const farOff = (m: string) => monthsBetween(V.a.asOf, m) > 12;
const riskWhen = (m: string) => (farOff(m) ? `some time in ${m.slice(0, 4)}` : `around ${monthYear(m)}`);

function outlookWords(): { head: string; why: string } {
  const { f, o, wall } = V, free = V.a.position.average.freeCash;
  const bill = o.bills.find((w) => w.weekStart === tightWeek())?.items[0];
  const drain = free < -500 ? `About ${sar(Math.round(-free / 100) * 100)} more goes out each month than comes in` : '';
  if (o.breach) {
    const cause = drain ? drain + (bill ? `, and ${low1(bill.label)} of ${sar(bill.amount)} lands that week.` : '.') : bill ? `${bill.label} of ${sar(bill.amount)} lands that week.` : '';
    return { head: `You ${o.trouble >= 0.6 ? 'will probably' : 'could'} run out of room in the week of ${longDay(o.breach)}.`, why: `${cause} ${risk(o.trouble, wall)}.` };
  }
  if (o.riskMonth) return { head: `You’re covered for the next 13 weeks. Cash could run short ${riskWhen(o.riskMonth)}.`, why: `${drain || 'On the current path, costs catch up with sales'}, so the balance slowly drains.` };
  return { head: 'You won’t run short in the next 13 weeks.', why: `Your lowest point is likely the week of ${longDay(f.lowest.weekStart)}, with about ${to1k(f.lowest.p50)} left${bill ? ` after ${low1(bill.label)} goes out` : ''}. ${risk(o.trouble, wall)}.` };
}

function doFirst(): string {
  const { o } = V, x = best();
  if (o.shortfall && o.breach) return `Find about ${sar(o.shortfall)} of extra room: enough for the next 13 weeks, even in a cautious case. The first of it is needed in the week of ${longDay(o.breach)}.${x ? ` ${x.title} adds ${to1k(x.gain)} over a year, but not soon enough on its own.` : ''}`;
  if (!x) return 'Nothing needs changing now. Look again at the next check-in.';
  const moves = o.bestMoves === 'never' ? ' and removes the shortage from the next three years' : o.bestMoves && o.riskMonth && o.bestMoves > o.riskMonth ? ` and pushes the shortage back by about ${((n) => `${n} month${n === 1 ? '' : 's'}`)(monthsBetween(o.riskMonth, o.bestMoves))}` : '';
  return `${x.title}. It leaves about ${to1k(x.gain)} more in the bank a year from now${moves}.`;
}

/** Each question with its answer in a few words, for the list. */
const QUESTIONS: { group?: string; id: QuestionId; q: string; a: () => [text: string, tone?: 'good' | 'watch' | 'concern'] }[] = [
  { group: 'Right now', id: 'short', q: 'Will I run short?', a: () => (V.o.breach ? [`${V.o.trouble >= 0.6 ? 'Yes' : 'Possibly'}, around ${day(V.o.breach)}`, 'concern'] : V.o.riskMonth ? [farOff(V.o.riskMonth) ? 'Not in the next year' : `Not before ${monthYear(V.o.riskMonth)}`, 'watch'] : [`No. Lowest is ${k(V.f.lowest.p50)}`, 'good']) },
  { id: 'due', q: 'What do I have to pay?', a: () => { const w = V.o.bills[0]!, n = w.items.length + w.small.count; return n ? [`${k(billTotal(w))} this week, ${n} bill${n === 1 ? '' : 's'}`] : ['Nothing big this week']; } },
  { id: 'owed', q: 'Who should be paying me?', a: () => { const l = late()[0], n = nextPayer(); return l ? [`${l.payer} is late`, 'concern'] : n ? [`Nobody late. ${n.payer} next, ${day(n.nextExpected)}`] : ['No regular payers found']; } },
  { group: 'Before you decide', id: 'afford', q: 'Can I afford it?', a: () => (V.o.spare > 0 ? [`${k(V.o.spare)} spare after a safe cushion`, 'good'] : V.o.shortfall ? ['Not now: cash is already short', 'concern'] : ['Careful: nothing spare past your cushion', 'watch']) },
  { id: 'loan', q: 'Could I get a loan?', a: () => { const nz = V.a.nexaSizingCheck, s = V.a.safeLoan; return nz ? [`The bank’s ${k(nz.amount)} ${nz.agrees ? 'fits your cash' : 'looks too much'}`, nz.agrees ? 'good' : 'watch'] : s && s.amount > 0 ? [`Up to about ${k(s.amount)}, on these figures`, 'good'] : ['Not yet. See what blocks it', 'watch']; } },
  { group: 'Getting stronger', id: 'profit', q: 'Am I making money?', a: () => { const n = kept(); return n > 0 ? [`Yes, you keep ${n} of every 100`, 'good'] : n < 0 ? [`No, ${-n} more out per 100 in`, 'concern'] : ['Only just breaking even', 'watch']; } },
  { id: 'change', q: 'What should I change first?', a: () => { const x = best(); return x ? [`${x.title}: +${k(x.gain)} a year`] : ['Nothing stands out', 'good']; } },
];

// ---------- the cash curve: the last weeks, the most likely path, the range, and the limit when it is near
interface CurveOptions { hero?: boolean; height?: number; past?: number; alt?: number[]; chosen?: number; onPick?: (week: number) => void }

function curve(svg: SVGSVGElement | null, c: CurveOptions = {}): void {
  if (!svg) return;
  const { f } = V, od = f.overdraftLimit, W = svg.clientWidth || 600, H = c.height ?? 250;
  const ink = c.hero ? '#fff' : 'var(--q-ink)', main = c.hero ? '#fff' : 'var(--q-brand)';
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', String(H));
  const hist = f.history.slice(-(c.past ?? 4)), past = hist.length ? hist.map((h) => h.balance) : [cash()], n = past.length;
  const pts = f.weeks.map((w) => w.p50), all = [...past, ...pts], range = [...all, ...f.weeks.flatMap((w) => [w.p10, w.p90]), ...(c.alt ?? [])];
  let hi = Math.max(...range), lo = Math.min(...range);
  const wallShown = lo + od < (hi - lo) * 1.6;
  if (wallShown) lo = Math.min(lo, -od);
  const pad = (hi - lo) * 0.12 || 1;
  hi += pad; lo -= pad;
  const T = c.hero ? 34 : 26, B = 30, last = all.length - 1;
  const x = (i: number) => 14 + (i * (W - 28)) / Math.max(1, last), y = (v: number) => T + ((hi - v) * (H - T - B)) / (hi - lo);
  const line = (vs: number[], from: number) => vs.map((v, i) => `${i ? 'L' : 'M'}${x(i + from).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const edge = (key: 'p10' | 'p90') => f.weeks.map((w, i) => `${x(i + n).toFixed(1)} ${y(w[key]).toFixed(1)}`);
  const low = Math.max(0, f.weeks.findIndex((w) => w.weekStart === tightWeek())), lx = x(low + n), ly = y(pts[low]!);
  const every = W < 520 ? 4 : 2, stamp = (i: number) => (i < n ? hist[i]?.weekStart ?? V.a.asOf : f.weeks[i - n]!.weekStart);
  svg.innerHTML = loc(`
    ${c.hero ? `<path d="${line(all, 0)}L${x(last)} ${H}L${x(0)} ${H}Z" fill="#fff" opacity=".13"/>` : ''}
    <path d="M${edge('p90').join('L')}L${edge('p10').reverse().join('L')}Z" fill="${main}" opacity="${c.hero ? 0.2 : 0.15}"/>
    ${wallShown ? `<line x1="0" x2="${W}" y1="${y(-od)}" y2="${y(-od)}" stroke="${ink}" stroke-width="1.5" stroke-dasharray="5 5"/><text x="${W - 14}" y="${y(-od) - 7}" text-anchor="end" fill="${ink}">${od ? `overdraft limit −${n0(od)}` : 'zero'}</text>` : ''}
    <line x1="${x(n - 1)}" x2="${x(n - 1)}" y1="${T - 12}" y2="${H - B}" stroke="${ink}" opacity=".45"/><text x="${x(n - 1) + 6}" y="${T - 4}" fill="${ink}">Today</text>
    <path d="${line(past, 0)}" fill="none" stroke="${ink}" stroke-width="2.5" opacity="${c.hero ? 0.7 : 1}"/>
    <path d="${line([past[n - 1]!, ...pts], n - 1)}" fill="none" stroke="${main}" stroke-width="4" stroke-linejoin="round"/>
    ${c.alt ? `<path d="${line([past[n - 1]!, ...c.alt], n - 1)}" fill="none" stroke="var(--q-watch)" stroke-width="4" stroke-dasharray="7 5" stroke-linejoin="round"/>` : ''}
    ${c.chosen !== undefined ? `<rect x="${x(c.chosen + n) - 13}" y="${T - 6}" width="26" height="${H - B - T + 6}" rx="8" fill="${main}" opacity=".16"/><circle cx="${x(c.chosen + n)}" cy="${y(pts[c.chosen]!)}" r="7" fill="${main}"/>`
      : c.alt ? '' : `<circle cx="${lx}" cy="${ly}" r="6.5" fill="${main}"/><text class="q-mark" x="${lx}" y="${ly < H - B - 44 ? ly + 24 : ly - 14}" text-anchor="${lx > W - 130 ? 'end' : lx < 130 ? 'start' : 'middle'}" fill="${ink}">${V.o.breach && pts[low]! < -od ? 'past the limit' : 'lowest'}, ${k(pts[low]!)}</text>`}
    ${all.map((_, i) => (i % every === 0 && i < last ? `<text x="${x(i)}" y="${H - 9}" text-anchor="${i ? 'middle' : 'start'}" fill="${ink}" opacity=".85">${day(stamp(i))}</text>` : '')).join('')}`);
  const { onPick } = c;
  if (onPick) svg.onclick = (e) => { const at = ((e.clientX - svg.getBoundingClientRect().left - 14) / (W - 28)) * last - n; onPick(Math.max(0, Math.min(pts.length - 1, Math.round(at)))); };
}
const phone = () => innerWidth < 760;
const chartBox = (label: string, cls = '') => `<svg id="q-c" class="q-chart ${cls}" role="img" aria-label="${label}"></svg>`;

// ---------- pieces shared by the pages
const btn = (to: PageId, text: string, cls = '') => `<button class="q-btn ${cls}" type="button" data-q="${to}">${text}</button>`;
const row = (label: string, value: string, cls = '') => `<li><span>${label}</span><b class="${cls}">${value}</b></li>`;
const head = (q: string, h: string, sub = '') =>
  `<button class="q-link q-back" type="button" data-q="home">‹ All questions</button><p class="q-ask">${asked ? `You asked: ${esc(asked)}` : q}</p><h1>${h}</h1>${sub.trim() ? `<p class="q-sub">${sub}</p>` : ''}${thin()}`;
/** A short history gives a rougher answer: said beside the answer, with the way to improve it. */
const thin = () => (held() < 9 ? `<p class="q-thin"><b>A rougher answer than usual.</b> It rests on ${held()} of the last 12 months. In past tests a full year of statements was about twice as good. ${V.id.startsWith('u-') ? `<button class="q-link" type="button" data-q-add="${esc(V.id)}">Add statements</button>` : ''}</p>` : '');
const sureLine = () => `<p class="q-foot">Based on ${held()} months of statements, data grade ${V.a.position.dataQuality.grade}. <button class="q-link" type="button" data-q="sure">How sure is this?</button></p>`;

const PAGES: Record<PageId, Pager> = {
  home() {
    const { o, a, f } = V, w = outlookWords(), t = a.tripwire, wks = a.position.bufferWeeks;
    const coming = payers().filter((x) => x.status !== 'stopped' && x.nextExpected < plus(a.asOf, 14)).slice(0, 2);
    const { items, small } = o.bills[0]!, rest = items.slice(4), others = small.count + rest.length;
    const thisWeek = items.slice(0, 4).map((x) => row(`${esc(x.label)}, <i>${day(x.date)}</i>`, `−${n0(x.amount)}`));
    if (others) thisWeek.push(row(`<i>${others} ${rest.length ? 'more' : 'small'} bill${others === 1 ? '' : 's'}</i>`, `−${n0(rest.reduce((t, x) => t + x.amount, small.amount))}`));
    return {
      html: `<section class="q-hero ${o.tone}"><h1>${w.head}</h1><p class="q-sub">${esc(w.why)}</p>
          <div class="q-figs"><div><b>${sar(cash())}</b>in the bank</div>${wks !== null ? `<div><b>${wks < 1 ? 'Under 1 week' : `${Math.round(wks)} week${Math.round(wks) === 1 ? '' : 's'}`}</b>of normal bills covered</div>` : ''}${o.shortfall ? `<div><b>${sar(o.shortfall)}</b>needed to get through</div>` : ''}</div>
          ${chartBox('Cash in the bank: the last weeks and the next 13')}</section>${thin()}
        <div class="q-two"><section><h2>Do this first</h2><p class="q-do">${esc(doFirst())}</p>
          <div class="q-row">${btn('change', 'Show me how')}${o.shortfall ? btn('due', 'What can wait?', 'line') : btn('afford', 'Test a plan', 'line')}</div>
          ${t ? `<p class="q-note">Next check-in ${longDay(t.to)}: if less than ${to1k(t.low)} has come in by then, look again.</p>` : ''}</section>
        <section><h2>This week</h2><ul class="q-list">${thisWeek.join('') || '<li>No bills known</li>'}${coming.map((x) => row(`${esc(x.payer)}, <i>expected ${day(x.nextExpected)}</i>`, `+${n0(x.amount)}`, 'good')).join('')}</ul></section></div>${sureLine()}`,
      after: () => curve($('#q-c'), { hero: true, height: phone() ? 190 : 230, past: Math.min(4, f.history.length) }),
    };
  },

  short() {
    const w = outlookWords(), b = V.a.stress?.breakingPoint;
    const holds = b ? [b.salesFall ? row('Sales would have to fall for good by', `${Math.round(b.salesFall * 100)}%`) : '', b.supplierRise ? row('or supplier prices rise by', `${Math.round(b.supplierRise * 100)}%`) : ''].join('') : '';
    return {
      html: `${head('Will I run short?', w.head, esc(w.why))}
        <div class="q-sec">${chartBox('Cash week by week. The buttons below move between weeks.', 'q-pick')}<div class="q-week" id="q-week" aria-live="polite"></div>
        <p class="q-note">The line is the most likely path. The shaded band holds 8 in 10 of the ${n0(FORECAST_PATHS)} futures tested. <button class="q-link" type="button" data-go="long">See the next three years</button></p></div>
        <div class="q-two"><section><h2>Do this first</h2><p class="q-do">${esc(doFirst())}</p><div class="q-row">${btn('change', 'Show me how')}</div></section>
        ${holds ? `<section><h2>What it would take to run short within a year</h2><ul class="q-list">${holds}</ul></section>`
    : V.o.shortfall ? `<section><h2>Room you need</h2><ul class="q-list">${row('For 13 weeks, cautious case', sar(V.o.shortfall))}${row('First needed, week of', longDay(tightWeek()))}</ul></section>` : ''}</div>${sureLine()}`,
      after: () => showWeek(V.week),
    };
  },

  due() {
    const { o, f, wall } = V, od = f.overdraftLimit, w = o.bills, max = Math.max(1, ...w.flatMap((x) => x.items.map((i) => i.amount)));
    const bad = w.find((x) => x.p50 < -od);
    const bill = (label: string, amount: number, bar = true) => `<div class="q-bill"><span>${label}</span><span>${bar ? `<i class="q-bar" style="width:${pc(amount, max)}%"></i>` : ''}</span><b>${n0(amount)}</b></div>`;
    return {
      html: `${head('What do I have to pay?', `${sar(w.slice(0, 4).reduce((t, x) => t + billTotal(x), 0))} is due in the next four weeks.`,
        bad ? `Most likely, cash passes ${wall} in the week of ${longDay(bad.weekStart)}. Ask the largest payees that week for more time now, not then.` : o.breach ? `Cash probably covers it, but the week of ${longDay(o.breach)} is at risk.` : `Your cash covers it. The tightest week starts ${longDay(f.lowest.weekStart)}.`)}
        <div class="q-sec">${w.map((x) => `<div class="q-bills"><div><b>${day(x.weekStart)} to ${day(plus(x.weekStart, 6))}</b>${x.tightest ? '<br><span class="q-tag watch">Tightest week</span>' : ''}</div>
          <div>${x.items.map((i) => bill(`${esc(i.label)}${i.note ? ` <i>${esc(i.note)}</i>` : ''}`, i.amount)).join('')}${x.small.count ? bill(`<i>${x.small.count} small bill${x.small.count === 1 ? '' : 's'}</i>`, x.small.amount, false) : ''}${x.items.length || x.small.count ? '' : '<i>No known bills</i>'}</div>
          <div class="q-end"><i>leaves about</i><br><b class="${x.p50 < -od ? 'concern' : ''}">${sar(x.p50)}</b></div></div>`).join('')}</div>
        <p class="q-note">Read from regular payments in your statements, your credit report and your VAT returns. What is left counts the sales and supplier payments expected in each week.</p>${sureLine()}`,
    };
  },

  owed() {
    const ps = payers(), l = late()[0], n = nextPayer(), d = V.a.payerDelay, asOf = V.a.asOf;
    const owed = (V.a.insights ?? []).find((x) => /owed to the business/.test(x.title));
    if (!ps.length) return { html: `${head('Who should be paying me?', 'Nobody pays you on a regular cycle.', 'BFM looks for customers who pay by transfer or cheque at steady intervals, and found none in your statements. If you send invoices, a customer shows here once it has paid a few times.')}${sureLine()}` };
    const t0 = Math.min(...ps.map((x) => toDay(x.lastPaid))), t1 = Math.max(toDay(asOf), ...ps.map((x) => toDay(x.nextExpected)));
    const at = (iso: string) => 3 + (94 * (toDay(iso) - t0)) / Math.max(1, t1 - t0);
    return {
      html: `${head('Who should be paying me?', l ? `${esc(l.payer)} is ${l.daysLate} day${l.daysLate === 1 ? '' : 's'} late.` : 'Nobody is late.',
        `${l ? `It usually pays about ${sar(l.amount)} and was due ${longDay(l.nextExpected)}. ` : ''}${n ? `Next is ${esc(n.payer)}: about ${sar(n.amount)} around ${longDay(n.nextExpected)}. ` : ''}${owed ? esc(owed.title) : ''}`)}
        <div class="q-sec"><h2>Each regular customer, last payment to next</h2>${ps.map((x) => `<div class="q-payer"><div><b>${esc(x.payer)}</b><br><i>pays every ${Math.round(x.everyDays)} days</i></div>
          <div class="q-track" role="img" aria-label="Last paid ${day(x.lastPaid)}, next expected ${day(x.nextExpected)}"><s style="left:${at(x.lastPaid)}%;width:${at(x.nextExpected) - at(x.lastPaid)}%"></s><u style="left:${at(asOf)}%"></u><em style="left:${at(x.lastPaid)}%"></em><em class="q-next" style="left:${at(x.nextExpected)}%"></em></div>
          <b>${n0(x.amount)}<br><span class="${x.daysLate ? 'concern' : ''}">${x.daysLate ? `${x.daysLate} days late` : day(x.nextExpected)}</span></b></div>`).join('')}<p class="q-note">The upright line is today, ${longDay(asOf)}. A customer counts as late once it is 4 days past its usual date.</p></div>
        ${d ? `<div class="q-sec"><h2>If ${esc(d.payer)} paid a month late</h2><div class="q-cmp">${([['Lowest point, paid on time', d.lowNow, ''], ['Lowest point, a month late', d.lowLate, 'watch']] as const).map(([t, v, c]) => `<span>${t}</span><span><i class="q-bar ${c}" style="width:${pc(v, Math.max(d.lowNow, d.lowLate))}%"></i></span><b>${k(v)}</b>`).join('')}</div><p class="q-note">With that delay: ${low1(risk(d.troubleLate, V.wall))}.</p></div>` : ''}${sureLine()}`,
    };
  },

  afford() {
    const { o } = V;
    const line = (x: PlanOption) => {
      const on = V.plan[x.id] !== undefined, v = V.amounts[x.id] ?? x.start;
      return `<div class="q-opt ${on ? '' : 'off'}" data-q-opt="${x.id}"><label><input type="checkbox" ${on ? 'checked' : ''}>${esc(x.name)}</label>${x.max ? `<input type="range" min="${x.min}" max="${x.max}" step="${x.step}" value="${v}" aria-label="${esc(x.name)}, amount">` : `<i>${x.note}</i>`}<output>${x.show(v)}</output></div>`;
    };
    return {
      html: `${head('Can I afford it?', o.spare > 0 ? `You have about ${sar(o.spare)} to spare.` : o.shortfall ? 'Not without finding extra cash first.' : 'There is nothing spare past a safe cushion.',
        o.spare > 0 ? `Spend that today and, even in a cautious case, you would still hold ${CUSHION_WEEKS} weeks of normal bills through the next 13 weeks.` : o.shortfall ? `You are already about ${sar(o.shortfall)} short in a cautious case.` : `A safe cushion is ${CUSHION_WEEKS} weeks of normal bills, ${sar(o.cushion)}. In a cautious case you dip below it even with no new spending.`)}
        <div class="q-sec"><h2>What are you thinking of?</h2>${planOptions().map(line).join('')}</div><div class="q-verdict" id="q-plan" aria-live="polite"></div>${sureLine()}`,
      after: showPlan,
    };
  },

  loan() {
    const { a } = V, s = a.safeLoan, c = a.pathToReady?.capacity, nz = a.nexaSizingCheck, r = routeOf();
    if (!s) return { html: `${head('Could I get a loan?', 'There is not enough history to say.', 'Add more months of statements and this page will answer.')}${sureLine()}` };
    const months = [...new Set([24, 36, 48, nz?.tenorMonths ?? a.loanTemplate.tenorMonths, V.loan?.months ?? 24])].sort((x, y) => x - y);
    V.loan ??= { amount: nz?.amount ?? (s.amount || Math.max(10_000, Math.round(cap() / 20_000) * 5000)), months: nz?.tenorMonths ?? a.loanTemplate.tenorMonths };
    const why = { 'debt cover': 'The limit is what your trading can repay each month.', 'turnover cap': `The limit is the lender’s own cap on borrowing against yearly sales. Your cash could carry more.`, cash: 'The limit is the cash it would leave you over the term.', 'near-term cash': 'The limit is cash in the next few months.', 'no room': s.noRoomBecause === 'cash' ? `Even a small loan leaves more than a 1 in 10 chance of going past ${V.wall} before it is repaid.`
      : s.noRoomBecause === 'near-term cash' ? 'Cash is too tight in the next few months to take on a repayment.' : 'Your business does not yet leave enough to repay a new loan.' }[s.limitedBy];
    const [h, sub] = nz ? [nz.agrees ? `The bank’s figure of ${sar(nz.amount)} fits your cash.` : `The bank’s figure of ${sar(nz.amount)} looks too much.`, `Checked over ${nz.tenorMonths} months on your own cash ahead.`]
      : s.amount > 0 ? [`Up to about ${sar(s.amount)}, on these figures.`, `${why} That is about ${sar(s.instalment)} a month over ${a.loanTemplate.tenorMonths} months.`] : ['Not yet.', why];
    return {
      html: `${head('Could I get a loan?', h, sub)}
        <div class="q-sec"><h2>Try an amount</h2><div class="q-opt q-solo"><b>I want to borrow</b><input type="range" id="q-amount" aria-label="Loan amount" min="10000" max="${Math.max(cap(), 50_000, V.loan.amount)}" step="5000" value="${V.loan.amount}"><output id="q-amount-out">${sar(V.loan.amount)}</output></div>
          <div class="q-seg" role="group" aria-label="Months to repay">${months.map((x) => `<button type="button" data-q-months="${x}" aria-pressed="${x === V.loan!.months}">${x} months</button>`).join('')}</div><div class="q-verdict" id="q-loan" aria-live="polite"></div>
          <p class="q-note"><button class="q-link" type="button" data-go="loan">Change the rate, fee or purpose</button></p></div>
        ${r ? `<div class="q-sec"><h2>${r.reach > s.amount ? 'What would raise it' : 'What would close the gap'}</h2><p>Switch changes on and off. Each mix was run through your forecast.</p><div class="q-gauge"><i id="q-reach"></i><i class="q-now" style="width:${pc(s.amount, reachTop())}%"></i></div><p id="q-reach-text" aria-live="polite"></p>
          ${r.build!.map((x) => `<label class="q-step"><input type="checkbox" data-q-route="${x.id}" ${V.route.has(x.id) ? 'checked' : ''}><span><b>${esc(x.title.replace(/^Offer /, 'Ask for ').replace(/^A line/, 'Ask for a line').replace(/^Take instalments/, 'Ask to pay instalments'))}</b><small>${esc(x.why)}</small></span><span class="q-tag">${x.who === 'bank' ? 'Lender decides' : 'You decide'}</span></label>`).join('')}</div>` : ''}
        ${c ? `<div class="q-sec"><h2>What a lender will look at</h2><ul class="q-list">${row('Cash from trading in your weakest year ahead', sar(c.weakestYearSurplus), c.weakestYearSurplus < 0 ? 'concern' : '')}${row('Already going to lenders each year', sar(c.existingDebt))}${row('Cover the lender wants', `${c.floor} times`)}${row('Left for a new repayment each month', c.roomPerMonth > 0 ? sar(c.roomPerMonth) : 'none', c.roomPerMonth > 0 ? '' : 'concern')}${row('Months of statements held', `${held()} of 12`)}</ul></div>` : ''}
        <div class="q-row q-sec"><button class="q-btn" type="button" data-q-reader="lender">Make a summary for a lender</button></div><p class="q-note">This assumes you spend the loan when it arrives. A guide, not an offer: the lender decides, with its own rules.</p>${sureLine()}`,
      after: () => { showLoan(); showReach(); },
    };
  },

  profit() {
    const p = V.a.position, v = p.average, n = kept(), ch = Math.round((p.trend.change ?? 0) * 100);
    const parts: [string, number, string][] = [['Suppliers', v.suppliers, '#1a4fd6'], ['Running costs', v.runningCosts, '#6b90ee'], ['Tax and zakat', v.taxes, '#a9bff5'], ['Lenders', v.debt, '#5b6787'], ['You', v.owner, '#d0922b'], ['Left', v.freeCash, 'var(--q-good)']];
    const out = parts.reduce((t, x) => t + Math.max(0, x[1]), 0), ms = p.months.filter((x) => x.held).slice(-12), bad = ms.filter((x) => x.freeCash < 0).length;
    return {
      html: `${head('Am I making money?', n > 0 ? `Yes. You keep about ${n} of every 100 that comes in.` : n < 0 ? `No. For every 100 that comes in, ${100 - n} goes out.` : 'Only just. Almost nothing is left over.',
        `That is after every bill, loan and what you take out: ${sar(v.freeCash)} a month on average.${p.trend.change === null ? '' : ` Money coming in is ${ch > 2 ? `up ${ch}%` : ch < -2 ? `down ${-ch}%` : 'about level'} on a year ago.`}`)}
        <div class="q-sec"><h2>Where each 100 goes</h2><div class="q-stack">${parts.filter((x) => x[1] > 0).map((x) => `<i style="width:${pc(x[1], out)}%;background:${x[2]}"></i>`).join('')}</div>
          <div class="q-keys">${parts.map((x) => `<div style="border-color:${x[1] < 0 ? 'var(--q-concern)' : x[2]}"><b class="${x[1] < 0 ? 'concern' : ''}">${((100 * x[1]) / Math.max(1, v.moneyIn)).toFixed(1).replace('-', '−')}</b>${x[0]}</div>`).join('')}</div></div>
        <div class="q-sec"><h2>What was left each month</h2><p>${bad ? `${bad} of the last ${ms.length} months ended with less than they started.` : `Every one of the last ${ms.length} months ended with more than it started.`}</p>${chartBox('Cash left each month')}</div>
        <div class="q-row q-sec">${btn('change', 'What should I change first?')}</div>${sureLine()}`,
      after: () => monthBars(ms),
    };
  },

  change() {
    const acts = V.o.actions, x0 = best(), top = Math.max(1, ...acts.map((x) => x.gain));
    const others = (V.a.plan?.actions ?? []).filter((x) => !x.after), found = (V.a.insights ?? []).filter((x) => x.audience !== 'bank');
    const worked = V.listed;
    return {
      html: `${head('What should I change first?', x0 ? esc(stop(x0.title)) : 'Nothing stands out.', x0 ? esc(V.o.shortfall ? doFirst() : doFirst().slice(x0.title.length + 2)) : 'The business is in good shape on every measure the forecast can test.')}
        ${acts.length || others.length ? `<div class="q-sec"><h2>Every change, biggest first</h2>${acts.map((x) => `<div class="q-change"><div><h3>${esc(x.title)}</h3><b class="${x.gain > 0 ? 'good' : ''}">${x.gain > 0 ? '+' : ''}${k(x.gain)} in a year</b></div><i class="q-bar" style="width:${pc(x.gain, top)}%"></i>
          <p>${esc(x.why)}${x.loanGain > 10_000 ? ` It also makes room for about ${sar(x.loanGain)} more borrowing.` : ''}${x.gain < 1000 && x.lowGain > 1000 ? ` It adds ${sar(x.lowGain)} at your tightest point.` : ''}</p>
          <p class="q-row"><button class="q-btn line" type="button" data-q-list="${x.id}" aria-pressed="${worked.has(x.id)}">${worked.has(x.id) ? 'On your list' : 'I’ll do this'}</button></p></div>`).join('')}
          ${others.map((x) => `<div class="q-change"><h3>${esc(x.title)}</h3><p>${esc(x.why)}</p></div>`).join('')}</div>` : ''}
        ${found.length ? `<div class="q-sec"><h2>What your own data shows</h2>${found.map((x) => `<div class="q-change"><h3>${esc(x.title)}</h3><p>${esc(x.detail)}</p><p><b>What to do:</b> ${esc(x.action)}</p></div>`).join('')}</div>` : ''}
        <p class="q-note"><button class="q-link" type="button" data-go="change">See every route to a bigger loan</button></p>${sureLine()}`,
    };
  },

  sure() {
    const q = V.a.position.dataQuality, e = V.a.expectedVsActual, c = V.a.audit.inputCheck;
    return {
      html: `${head('How sure is this?', q.grade === 'A' ? 'As sure as statements can make it.' : q.grade === 'B' ? 'Fairly sure, with a gap to fill.' : 'Treat this as a rough guide.', esc(q.reasons[0] ?? 'Every one of the last 12 months is held in full.'))}
        <div class="q-sec"><ul class="q-list">${row('Months of statements held', `${q.monthsHeld} of 12`)}${row('Statement lines read and used', `${n0(c.linesUsed)} of ${n0(c.linesIn)}`)}${e ? row('Money in, last two weeks', sar(e.moneyIn.actual)) + row('What BFM expected two weeks ago', `${n0(e.moneyIn.p10)} to ${n0(e.moneyIn.p90)}`) : ''}</ul>
        ${c.problems.length ? `<h2 class="q-gap">What it found in the files</h2><ul class="q-list">${c.problems.map((x) => row(esc(x.message), n0(x.count))).join('')}</ul>` : ''}
        ${e ? `<p class="q-sub">${esc(e.note)}</p>` : ''}
        <p class="q-note">BFM reads your own weekdays, seasons, regular bills and trend, then runs ${n0(FORECAST_PATHS)} possible futures. It cannot see cash kept outside the bank, or things nobody has told it yet, such as a new contract.</p></div>`,
    };
  },

  summary() {
    const { a, f, o } = V, w = outlookWords(), s = a.safeLoan, v = a.position.average, lender = reader === 'lender', c = a.pathToReady?.capacity;
    const ask = V.loan?.chosen ? V.loan : s && s.amount > 0 ? { amount: s.amount, months: a.loanTemplate.tenorMonths } : null;
    const as = lender && ask ? assess(ask) : null, months = (as ? as.term.with : a.longRun!).months.slice(0, 12);
    const money = [row('Suppliers each month', sar(v.suppliers)), row('Running costs each month', sar(v.runningCosts)), row('Tax and zakat each month', sar(v.taxes))].join('');
    // the first instalment falls in the month after the loan is paid out
    const paid = (month: string) => (as && month > as.scenario.startDate.slice(0, 7) ? n0(as.impact.monthlyInstalment) : '0');
    return {
      html: `${head('Share', 'One page anyone can read.', 'Pick who it is for. It holds only what you see here, never your statements.')}<div class="q-seg q-sec" role="group" aria-label="Who it is for">${([['me', 'For me'], ['accountant', 'My accountant'], ['lender', 'A lender']] as const).map(([i, t]) => `<button type="button" data-q-reader="${i}" aria-pressed="${i === reader}">${t}</button>`).join('')}</div>
        <article class="q-sheet" id="q-sheet"><h2>${esc(a.name)}</h2><p>Figures to ${longDay(a.asOf)} ${a.asOf.slice(0, 4)}</p><p class="q-sub">${w.head} ${esc(w.why)}</p>
          <ul class="q-list">${row('Cash in the bank', sar(cash()))}${row('Lowest point, next 13 weeks', `${sar(f.lowest.p50)}, week of ${day(f.lowest.weekStart)}`)}${row(`Chance of passing ${f.overdraftLimit ? 'the overdraft limit' : 'zero'}`, odds(o.trouble))}${row('Money in each month', sar(v.moneyIn))}${row('Left after everything', `${sar(v.freeCash)} a month`)}${reader === 'me' ? '' : money}
          ${lender ? `${row('To lenders each month', sar(a.position.debt.serviceMonthly))}${c ? row('Trading cash, weakest year ahead', sar(c.weakestYearSurplus)) : ''}${s ? row('Borrowing it could carry, on these figures', s.amount > 0 ? `${sar(s.amount)} over ${a.loanTemplate.tenorMonths} months` : 'none yet') : ''}` : ''}</ul>
          ${lender ? `<h2 class="q-gap">The next 12 months${as && ask ? `, borrowing ${sar(ask.amount)} over ${ask.months} months` : ', with no new loan'}</h2>${as ? `<p>${esc(loanSays(as)[2])}</p>` : ''}
            <div class="q-scroll"><table><thead><tr><th>Month</th><th>Money in</th>${as ? '<th>Repayment</th>' : ''}<th>Closing cash</th><th>Cautious case</th></tr></thead><tbody>${months.map((x) => `<tr><td>${mon(`${x.month}-01`)} ${x.month.slice(2, 4)}</td><td>${n0(x.moneyInP50)}</td>${as ? `<td>${paid(x.month)}</td>` : ''}<td>${n0(x.p50)}</td><td>${n0(x.p10)}</td></tr>`).join('')}</tbody></table></div>`
    : `<p class="q-sub"><b>First thing to do:</b> ${esc(doFirst())}</p>`}
          <p class="q-note">Read from ${held()} months of bank statements, data grade ${a.position.dataQuality.grade}. A forecast on these figures, not a promise or an offer.</p></article>
        <div class="q-row q-sec"><button class="q-btn" type="button" id="q-print">Save as PDF or print</button><button class="q-btn line" type="button" id="q-copy">Copy as text</button><span id="q-copied" aria-live="polite"></span></div>`,
    };
  },

  start() {
    return {
      html: `<button class="q-link q-back" type="button" data-q="home">‹ All questions</button><p class="q-ask">Use my own numbers</p><h1>Know if you’ll run short before it happens.</h1><p class="q-sub">Give BFM your bank statements. It answers seven questions about your cash, in plain words.</p>
        <label class="q-drop" id="q-drop"><b>Drop your bank statement here, or choose a file</b><span>Export it from your bank as CSV. Three months is enough to start, twelve is better. PDF and Excel are not read yet.</span><input type="file" id="q-file" accept=".csv,.tsv,.txt,text/csv"></label><p class="concern" id="q-file-note" role="alert"></p>
        <div class="q-two"><section><h2>Who sees your numbers</h2><ul class="q-list"><li>Your files stay on this device, in this browser</li><li>No lender sees anything unless you send it</li><li>Delete a business and its files go with it</li></ul></section>
        <section><h2>Already added a business?</h2><p class="q-do">Pick it from the list at the top, or add more statements, VAT returns or a credit report to it.</p><div class="q-row"><button class="q-btn line" type="button" data-q-add="">Open Businesses</button></div></section></div>`,
      after: wireDrop,
    };
  },
};

// ---------- the parts that answer as the owner moves something
function showWeek(i: number): void {
  const { f, o } = V;
  V.week = Math.max(0, Math.min(f.weeks.length - 1, i));
  const w = f.weeks[V.week]!, b = o.bills[V.week]!, from = V.week ? f.weeks[V.week - 1]!.p50 : cash();
  curve($('#q-c'), { chosen: V.week, height: phone() ? 230 : 290, past: phone() ? 3 : 6, onPick: showWeek });
  $('#q-week')!.innerHTML = loc(`<div class="q-weekbar"><button type="button" data-q-week="-1" aria-label="Week before" ${V.week ? '' : 'disabled'}>‹</button><h2>${day(w.weekStart)} to ${day(plus(w.weekStart, 6))}${b.tightest ? ', your tightest week' : ''}</h2><button type="button" data-q-week="1" aria-label="Week after" ${V.week < f.weeks.length - 1 ? '' : 'disabled'}>›</button></div>
    <div class="q-flow"><div>Starts with<b>${k(from)}</b></div><div>Comes in<b class="good">${k(w.moneyIn)}</b></div><div>Goes out<b>${k(w.moneyOut)}</b></div><div>Ends with about<b class="${w.p50 < -f.overdraftLimit ? 'concern' : ''}">${k(w.p50)}</b></div></div>
    <p>${b.items.length ? `Known bills: ${b.items.slice(0, 5).map((x) => `${esc(x.label)} ${n0(x.amount)}`).join(', ')}.` : 'No large bills this week.'} In a cautious case it ends with ${sar(w.p10)}.</p>`);
}

interface PlanOption { id: keyof AffordInput; name: string; start: number; show: (v: number) => string; min?: number; max?: number; step?: number; note?: string }
/** What an owner can switch on, with slider ranges set by the size of the business. Sales change is held in points. */
function planOptions(): PlanOption[] {
  const { payers: p, average: { moneyIn } } = V.a.position, to = (x: number, s: number) => Math.max(s, Math.round(x / s) * s), monthly = (v: number) => `${sar(v)} a month`;
  const upTo = (id: keyof AffordInput, x: number) => Math.max(x, V.amounts[id] ?? 0); // a typed amount can be past the usual range
  return [
    { id: 'hireMonthly', name: 'Hire someone', min: 500, max: upTo('hireMonthly', to(moneyIn * 0.12, 10_000)), step: 500, start: 6000, show: monthly },
    { id: 'spendNow', name: 'Buy something now', min: 1000, max: upTo('spendNow', to(Math.max(cash(), moneyIn * 0.5), 50_000)), step: 1000, start: to(moneyIn * 0.2, 10_000), show: sar },
    { id: 'payMyselfMonthly', name: 'Pay myself more', min: 500, max: upTo('payMyselfMonthly', to(moneyIn * 0.1, 10_000)), step: 500, start: 5000, show: monthly },
    { id: 'salesChange', name: 'Sales change', min: -100, max: 100, step: 1, start: -10, show: (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}%` },
    ...(p.largest && p.largestShare >= 0.03 ? [{ id: 'loseBiggestCustomer' as const, name: `Lose ${p.largest}`, note: `${Math.round(p.largestShare * 100)}% of money in`, start: 1, show: () => '' }] : []),
  ];
}
function setPlan(id: keyof AffordInput, on: boolean, v: number): void {
  V.amounts[id] = v;
  if (!on) delete V.plan[id];
  else if (id === 'loseBiggestCustomer') V.plan.loseBiggestCustomer = true;
  else V.plan[id] = id === 'salesChange' ? v / 100 : v;
}

function showPlan(): void {
  const el = $('#q-plan');
  if (!el) return;
  if (!Object.keys(V.plan).length) {
    el.innerHTML = loc(`<div><p class="q-word">Pick a plan</p><p class="q-sub">Switch on one or more, then move the slider. The answer changes as you do.</p></div><div>${chartBox('Cash as things are')}</div>`);
    curve($('#q-c'), { height: 210, past: 3 });
    return;
  }
  const { o, f, wall } = V, r = tryPlan(V.m, o, V.plan, { paths: FORECAST_PATHS, bandK: V.a.bandK });
  const before = odds(r.troubleYearNow), after = odds(r.troubleYear);
  const [word, tone, why] = {
    no: ['No', 'concern', `${risk(r.trouble, wall, ' in the next 13 weeks')}.`],
    'not for long': ['Not for long', 'concern', `The next 13 weeks hold. ${risk(r.troubleYear, wall, ' within a year')}${before === after ? ', with or without this' : `, up from ${before} without this`}.`],
    tight: ['Tight', 'watch', `You stay above ${wall}, but in a cautious case you drop below ${CUSHION_WEEKS} weeks of bills.`],
    yes: ['Yes', 'good', `Even in a cautious case you keep ${CUSHION_WEEKS} weeks of bills in the bank.`],
  }[r.verdict] as [string, string, string];
  el.innerHTML = loc(`<div><p class="q-word ${tone}">${word}</p><p class="q-sub">${why}</p><ul class="q-list">${row('Lowest point, 13 weeks', `${k(f.lowest.p50)} → ${k(r.forecast.lowest.p50)}`)}${row('In the bank in a year', `${k(r.cashInYearNow)} → ${k(r.cashInYear)}`)}</ul></div><div>${chartBox('Cash as things are, and with the plan')}<p class="q-note">Solid: as things are. Dashed: with your plan.</p></div>`);
  curve($('#q-c'), { height: 230, past: 3, alt: r.forecast.weeks.map((w) => w.p50) });
}

const assess = (l: { amount: number; months: number }): LoanAssessment =>
  assessLoan(V.m, { ...V.a.loanTemplate, amount: l.amount, tenorMonths: l.months }, { paths: 500, bandK: V.a.bandK, debtCoverFloor: V.a.pathToReady?.capacity?.floor });

/** The verdict on a loan in a word, its colour and the reason. A loan the cash can carry may still fail the lender's own checks. */
function loanSays({ impact: i, verdict: v, scenario }: LoanAssessment): [word: string, tone: string, why: string] {
  const why = (v.reasons[0] ?? v.headline).replace('the overdraft limit', V.wall).replace('In 100% of futures', 'In almost every future'), cover = i.lowestDebtCover.p50;
  if (v.level === 'risky') return ['Too much', 'concern', why];
  if (scenario.amount > cap()) return ['Past the cap', 'concern', `Lenders usually cap borrowing at a share of yearly sales: about ${sar(cap())} here. The cash itself could carry more.`];
  const fails = i.probTroubleTerm.with > 0.1 || i.probTrouble13.with > 0.1 || (cover !== null && cover < (V.a.pathToReady?.capacity?.floor ?? DEBT_COVER_FLOOR));
  // the largest amount found sits right on a lender's line, so rounding must not turn it into a no
  if (fails && scenario.tenorMonths === V.a.loanTemplate.tenorMonths && scenario.amount <= (V.a.safeLoan?.amount ?? 0)) return ['Fits, just', 'watch', 'This is about the most a lender’s checks would allow on your figures.'];
  if (fails) return ['Likely a no', 'concern', `${why} A lender’s checks would probably stop here.`];
  return v.level === 'tight' ? ['Fits, just', 'watch', why] : ['Fits', 'good', why];
}

function showLoan(): void {
  const el = $('#q-loan');
  if (!el || !V.loan) return;
  const as = assess(V.loan), { impact } = as, pay = impact.monthlyInstalment, left = room(), top = Math.max(pay, left ?? 0);
  const [word, tone, why] = loanSays(as);
  el.innerHTML = loc(`<div><p class="q-word ${tone}">${word}</p><p class="q-sub">${esc(why)}</p></div>
    <div class="q-cmp"><span>You would repay each month</span><span><i class="q-bar ${tone}" style="width:${pc(pay, top)}%"></i></span><b>${n0(pay)}</b>
    ${left === null ? '' : `<span>Room a lender would see</span><span><i class="q-bar" style="width:${pc(left, top)}%"></i></span><b>${left > 0 ? n0(left) : 'none'}</b>`}<span>Cost of the loan</span><span></span><b>${n0(impact.totalProfit)}</b></div>`);
}

const reachTop = () => Math.max(cap(), routeOf()?.reach ?? 0, 1);
function showReach(): void {
  const r = routeOf(), bar = $('#q-reach');
  if (!r || !bar) return;
  const today = V.a.safeLoan!.amount, key = (ids: Iterable<string>) => [...ids].sort().join(), on = key(V.route);
  const mix = on === key(r.ids) ? { safeLoan: r.reach, surplus: r.build!.at(-1)!.surplus } : on ? r.combos?.find((c) => key(c.ids) === on) : { safeLoan: r.start?.safeLoan ?? today, surplus: r.start?.surplus ?? 0 };
  const invoices = r.build!.filter((x) => V.route.has(x.id)).reduce((t, x) => t + x.alsoLends, 0);
  bar.style.width = `${pc(mix?.safeLoan ?? 0, reachTop())}%`;
  $('#q-reach-text')!.innerHTML = loc(!mix ? 'This mix was not measured. Switch another change on or off.'
    : `${mix.safeLoan > 0 ? `With ${on ? 'these' : 'none of these'}, you could carry about <b>${sar(mix.safeLoan)}</b>${on ? `, against ${today > 0 ? sar(today) : 'none'} today` : ''}.` : !on ? `No room for a loan as things are. Trading cash in the weakest year is <b>${sar(r.start?.surplus ?? 0)}</b>.` : `Still no room for a loan. Trading cash in the weakest year goes from <b>${sar(r.start?.surplus ?? 0)}</b> to <b>${sar(mix.surplus)}</b>.`}${invoices ? ` Plus up to <b>${sar(invoices)}</b> against your unpaid invoices.` : ''}`);
}

function monthBars(ms: Analysis['position']['months']): void {
  const svg = $<SVGSVGElement>('#q-c');
  if (!svg || !ms.length) return;
  const W = svg.clientWidth, H = 210, top = Math.max(1, ...ms.map((x) => Math.abs(x.freeCash))), bad = ms.filter((x) => x.freeCash < 0).length;
  const zero = !bad ? H - 44 : bad === ms.length ? 24 : H * 0.52, scale = Math.min(bad === ms.length ? 1e9 : zero - 22, bad ? H - zero - 44 : 1e9), slot = W / ms.length;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', String(H));
  svg.innerHTML = `${ms.map((m, i) => {
    const x = (i + 0.5) * slot, h = Math.max(2, (Math.abs(m.freeCash) / top) * scale), neg = m.freeCash < 0;
    return `<rect x="${x - slot / 3}" y="${neg ? zero : zero - h}" width="${(slot * 2) / 3}" height="${h}" rx="3" fill="var(--q-${neg ? 'concern' : 'brand'})"/><text x="${x}" y="${neg ? zero + h + 15 : zero - h - 6}" text-anchor="middle" fill="var(--q-ink)">${n0(m.freeCash / 1000)}k</text>${W > 560 || i % 2 === 0 ? `<text x="${x}" y="${H - 6}" text-anchor="middle" fill="var(--q-soft)">${mon(`${m.month}-01`)}</text>` : ''}`;
  }).join('')}<line x1="0" x2="${W}" y1="${zero}" y2="${zero}" stroke="var(--q-ink)"/>`;
}

function wireDrop(): void {
  const box = $('#q-drop')!, input = $<HTMLInputElement>('#q-file')!;
  const take = (file?: File) => { if (file) void hooks.startFrom(file).catch((e: Error) => { const n = $('#q-file-note'); if (n) n.textContent = e.message; input.value = ''; }); };
  input.addEventListener('change', () => take(input.files?.[0]));
  for (const t of ['dragover', 'dragleave', 'drop'] as const) box.addEventListener(t, (e) => { e.preventDefault(); box.classList.toggle('over', t === 'dragover'); if (t === 'drop') take((e as DragEvent).dataTransfer?.files[0]); });
}

// ---------- typed questions
const HINT = 'Ask in your own words, or pick a question.';
function answer(text: string): void {
  const u = understand(text), hint = $('#q-hint')!;
  if (!u) { hint.textContent = 'BFM can’t answer that one yet. Pick a question below, or ask about hiring, buying, bills, late payers or a loan.'; return; }
  hint.textContent = HINT;
  if (u.plan) {
    V.plan = {};
    for (const o of planOptions()) {
      const v = u.plan[o.id];
      if (v === undefined) continue;
      setPlan(o.id, true, typeof v === 'number' ? (o.id === 'salesChange' ? Math.max(-100, Math.min(100, Math.round(v * 100))) : Math.max(o.min ?? 0, v)) : o.start);
    }
  }
  if (u.loan && V.a.safeLoan) {
    const months = u.loan.months ? Math.max(6, Math.min(60, Math.round(u.loan.months))) : V.a.loanTemplate.tenorMonths;
    V.loan = { amount: Math.max(10_000, u.loan.amount ?? (V.a.safeLoan.amount || cap() / 4)), months, chosen: true };
  }
  open(u.go, text);
}

// ---------- drawing and moving about
function open(to: PageId, question = ''): void {
  asked = question; page = to;
  if (hashPage() !== to) history.pushState(null, '', to === 'home' ? `${location.pathname}${location.search}` : `#${to}`);
  draw();
  window.scrollTo(0, 0);
  $('#q-main')?.focus({ preventScroll: true });
}

function draw(): void {
  const root = $('.q-app'), main = $('#q-main');
  if (!root || !main) return;
  root.classList.toggle('home', page === 'home');
  $('#q-list')!.innerHTML = loc(QUESTIONS.map((x) => { const [t, tone] = x.a(); return `${x.group ? `<p>${x.group}</p>` : ''}<button type="button" data-q="${x.id}" ${x.id === page ? 'aria-current="page"' : ''}><b>${x.q}</b><span class="${tone ?? ''}">${esc(t)}</span></button>`; }).join(''));
  const p = PAGES[page]();
  main.innerHTML = loc(p.html);
  p.after?.();
}

/** Put the New design on the page for this analysis. Returns false when there is no forecast to answer from. */
export function renderAsk(el: HTMLElement, id: string, a: Analysis, data: CustomerData): boolean {
  if (a !== lastAnalysis || !V) {
    const m = buildModel(data, toDay(a.asOf)), o = ownerOutlook(a, m);
    if (!o) { lastAnalysis = null; return false; }
    const f = a.forecast!;
    V = { id, a, m, o, f, wall: f.overdraftLimit ? 'your overdraft limit' : 'zero', plan: {}, amounts: {}, loan: null, week: 0, listed: new Set(), route: new Set() };
    V.week = Math.max(0, f.weeks.findIndex((w) => w.weekStart === tightWeek()));
    V.route = new Set(routeOf()?.ids ?? []);
    lastAnalysis = a; asked = '';
  }
  page = hashPage();
  el.innerHTML = loc(`<div class="q-app"><nav aria-label="Your questions"><form id="q-form"><input id="q-text" autocomplete="off" enterkeyhint="go" placeholder="Can I hire someone?" aria-label="Ask about your money"><button class="q-btn">Ask</button></form>
    <p id="q-hint" aria-live="polite">${HINT}</p><div id="q-list"></div>
    <div class="q-more"><button class="q-link" type="button" data-q="summary">Share a one-page summary</button><button class="q-link" type="button" data-q="start">Use my own numbers</button></div></nav><div id="q-main" tabindex="-1"></div></div>`);
  draw();
  return true;
}

/** Listeners sit on the page's main area once, so redrawing never doubles them. */
export function wireAsk(el: HTMLElement, h: AskHooks): void {
  hooks = h;
  const shown = () => $('.q-app') !== null;
  let frame = 0;
  const soon = (fn: () => void) => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fn); };
  el.addEventListener('submit', (e) => { if ((e.target as Element).id !== 'q-form') return; e.preventDefault(); const t = $<HTMLInputElement>('#q-text')!; if (t.value.trim()) { t.blur(); answer(t.value.trim()); } });
  el.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('.q-app button');
    if (!b) return;
    const d = b.dataset;
    if (d.q) open(d.q as PageId);
    else if (d.qReader) { reader = d.qReader as typeof reader; if (page === 'summary') draw(); else open('summary'); }
    else if (d.qWeek) { showWeek(V.week + Number(d.qWeek)); $<HTMLButtonElement>(`[data-q-week="${d.qWeek}"]`)?.focus(); }
    else if (d.qMonths && V.loan) { V.loan.months = Number(d.qMonths); V.loan.chosen = true; document.querySelectorAll('[data-q-months]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); showLoan(); }
    else if (d.qList) { const on = !V.listed.has(d.qList); if (on) V.listed.add(d.qList); else V.listed.delete(d.qList); b.setAttribute('aria-pressed', String(on)); b.textContent = on ? 'On your list' : 'I’ll do this'; }
    else if (d.qAdd !== undefined) hooks.addStatements(d.qAdd || undefined);
    else if (b.id === 'q-print') window.print();
    else if (b.id === 'q-copy') void navigator.clipboard.writeText($('#q-sheet')!.innerText).then(() => { $('#q-copied')!.textContent = 'Copied.'; }, () => { $('#q-copied')!.textContent = 'Copying was blocked. Select the text instead.'; });
  });
  el.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement, opt = t.closest<HTMLElement>('[data-q-opt]');
    if (opt) {
      const o = planOptions().find((x) => x.id === opt.dataset.qOpt)!, box = opt.querySelector<HTMLInputElement>('[type=checkbox]')!, range = opt.querySelector<HTMLInputElement>('[type=range]');
      if (t === range) box.checked = true;
      const v = range ? Number(range.value) : o.start;
      setPlan(o.id, box.checked, v);
      opt.classList.toggle('off', !box.checked);
      opt.querySelector('output')!.textContent = loc(o.show(v));
      soon(showPlan);
    } else if (t.id === 'q-amount' && V.loan) { V.loan.amount = Number(t.value); V.loan.chosen = true; $('#q-amount-out')!.textContent = loc(sar(V.loan.amount)); soon(showLoan); }
    else if (t.dataset.qRoute) { if (t.checked) V.route.add(t.dataset.qRoute); else V.route.delete(t.dataset.qRoute); showReach(); }
  });
  const follow = () => { if (shown() && hashPage() !== page) { page = hashPage(); asked = ''; draw(); window.scrollTo(0, 0); } };
  window.addEventListener('popstate', follow);
  window.addEventListener('hashchange', follow);
  let width = innerWidth;
  window.addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; if (shown() && page !== 'start') soon(draw); } });
}
