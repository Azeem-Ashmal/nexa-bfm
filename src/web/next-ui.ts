/**
 * The draft design, shown only when the address carries ?ui=new. Everything the classic screens say is still here:
 * numbers become shapes, the long sentences move behind a tap, and the old text is one "Read it in words" away.
 * Nothing in this file runs for anyone who opens the app without the flag.
 */
import type { Analysis } from '../engine/index.js';
import { formatMonth } from '../engine/dates.js';
import { axisLabels, chart, day, esc, labelStep, num, pointTip, sar } from './app.js';

type Tone = 'good' | 'watch' | 'concern';

/** The draft is on only for ?ui=new. */
// `?ui=new` is also honoured when it was typed onto the end of a link that already had a query (`?b=bakery?ui=new`)
export const NEW_UI = /[?&]ui=new(?:&|$|#)/.test(location.search);

/** The draft's stylesheet is requested only for ?ui=new, so the classic page never loads it. start() waits for it, so the first screen never appears unstyled. */
export const styleReady: Promise<void> = NEW_UI
  ? new Promise((done) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'web/next-ui.css'; l.onload = l.onerror = () => done(); document.head.append(l); })
  : Promise.resolve();

// ---------- small shared pieces
/** 222,000 → 222k; 1,280,000 → 1.28m. */
export const compact = (x: number): string => {
  const a = Math.abs(x);
  return a >= 1e6 ? `${(x / 1e6).toFixed(a >= 1e7 ? 1 : 2)}m` : a >= 1e3 ? `${Math.round(x / 1e3)}k` : `${Math.round(x)}`;
};
export const signed = (x: number): string => `${x < 0 ? '−' : '+'}${compact(Math.abs(x))}`;
const chanceText = (p: number): string => (p < 0.005 ? 'under 1%' : p > 0.995 ? 'over 99%' : `${Math.round(p * 100)}%`);
const oddsTone = (p: number): Tone => (p < 0.05 ? 'good' : p < 0.2 ? 'watch' : 'concern');

/** A small "i" that explains the thing next to it, in a sentence or two. */
export const infoDot = (title: string, body: string): string =>
  `<span class="info" tabindex="0" role="note" aria-label="${esc(title)}" data-tip="${esc(`<div class="tip-h">${esc(title)}</div><div class="tip-how">${esc(body)}</div>`)}">i</span>`;

const ICON: Record<Tone, string> = {
  good: '<path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5"/>',
  watch: '<path pathLength="1" d="M12 7v6.5M12 17.2v.1"/>',
  concern: '<path pathLength="1" d="M7.5 7.5l9 9M16.5 7.5l-9 9"/>',
};

// ---------- a gauge: where the figure sits between "trouble" and "comfortable"
interface MeterSpec { value: number; max: number; zones: [number, Tone][]; mark?: { at: number; label: string }; tone: Tone }
const ZONE: Record<Tone, string> = { concern: '#ffd9d6', watch: '#ffe9c2', good: '#d6f0de' };
export function meter(m: MeterSpec): string {
  let from = 0;
  const stops = m.zones.map(([upTo, t]) => { const a = from, b = Math.min(100, (upTo / m.max) * 100); from = b; return `${ZONE[t]} ${a.toFixed(1)}% ${b.toFixed(1)}%`; });
  if (from < 100) stops.push(`${ZONE[m.zones[m.zones.length - 1]![1]]} ${from.toFixed(1)}% 100%`);
  const at = (v: number) => `${Math.max(2, Math.min(98, (v / m.max) * 100)).toFixed(1)}%`;
  return `<div class="meter" aria-hidden="true"><div class="m-track" style="background:linear-gradient(90deg,${stops.join(',')})"></div>`
    + (m.mark ? `<u style="left:${at(m.mark.at)}"></u><b class="${(m.mark.at / m.max) * 100 < 28 ? 'l' : ''}" style="left:${at(m.mark.at)}">${esc(m.mark.label)}</b>` : '')
    + `<i class="${m.tone}" style="left:${at(m.value)}"></i></div>`;
}
export const cushionMeter = (weeks: number | null, tone: Tone): string =>
  weeks === null ? '' : meter({ value: weeks, max: Math.max(13, Math.ceil(weeks * 1.1)), zones: [[2, 'concern'], [4, 'watch'], [999, 'good']], mark: { at: 4, label: '4 weeks' }, tone });
export const coverMeter = (cover: number | null, floor: number, tone: Tone): string =>
  cover === null ? '' : meter({ value: cover, max: Math.max(floor * 3, Math.min(cover * 1.12, floor * 8)), zones: [[floor, 'concern'], [floor + 0.25, 'watch'], [999, 'good']], mark: { at: floor, label: `bank minimum ${floor}×` }, tone });

// ---------- "What the statements say": the exceptions first, the rest quiet
export function signalsNew(signals: Analysis['position']['signals']): string {
  const odd = signals.filter((s) => s.status !== 'good');
  const good = signals.filter((s) => s.status === 'good');
  const tally = [odd.length ? `${odd.length} to look at` : '', `${good.length} fine`].filter(Boolean).join(' · ');
  const row = (s: (typeof signals)[number]) => `<li class="sig ${s.status}"><span class="dot"></span><span><span class="t">${esc(s.title)}</span><span class="d">${esc(s.detail)}</span></span></li>`;
  const chip = (s: (typeof signals)[number]) => `<li><span class="chipg" tabindex="0" data-tip="${esc(`<div class="tip-h">${esc(s.title)}</div><div class="tip-how">${esc(s.detail)}</div>`)}"><i></i>${esc(s.title)}</span></li>`;
  return `<div class="rowhead"><h3>What the statements say</h3><span class="tally">${esc(tally)}</span></div>
    ${odd.length ? `<ul class="signals-new">${odd.map(row).join('')}</ul>` : ''}
    ${good.length ? `<ul class="goodchips" aria-label="Fine">${good.map(chip).join('')}</ul>` : ''}`;
}

// ---------- the glance block that opens "Where you stand"
function drawPath(W: number, H: number, a: Analysis): string {
  const f = a.forecast!;
  const hist = f.history.slice(-12), wk = f.weeks;
  const R = 16, T = 44, B = 30;
  const vals = [...hist.map((h) => h.balance), ...wk.map((w) => w.p10), ...wk.map((w) => w.p90)];
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.1 || 1;
  lo -= pad; hi += pad;
  const tickVals = [lo, (lo + hi) / 2, hi];
  const tickText = axisLabels(tickVals);
  const L = Math.ceil(Math.max(...tickText.map((t) => t.length)) * 6.4) + 18;
  const n = hist.length + wk.length, off = hist.length;
  const x = (i: number) => L + (i / Math.max(1, n - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const path = (v: number[], s: number) => v.map((q, i) => `${i ? 'L' : 'M'}${x(s + i).toFixed(1)},${y(q).toFixed(1)}`).join('');
  let g = '';
  tickVals.forEach((v, k) => { g += `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#eef0f4"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${tickText[k]}</text>`; });
  const labels = [...hist.map((h) => day(h.weekStart)), ...wk.map((w) => day(w.weekStart))];
  const every = labelStep(labels, W - L - R);
  labels.forEach((lb, i) => { if (i % every === 0) g += `<text x="${x(i).toFixed(1)}" y="${H - 9}" text-anchor="${x(i) > W - R - 24 ? 'end' : 'middle'}">${esc(lb)}</text>`; });
  const band = `${path(wk.map((w) => w.p90), off)}${wk.map((_, i) => `L${x(off + wk.length - 1 - i).toFixed(1)},${y(wk[wk.length - 1 - i]!.p10).toFixed(1)}`).join('')}Z`;
  g += `<path d="${band}" fill="var(--band)"/>`;
  g += `<line x1="${x(off).toFixed(1)}" x2="${x(off).toFixed(1)}" y1="${T - 8}" y2="${H - B}" stroke="#c9ced8" stroke-dasharray="3 3"/>`;
  g += `<path d="${path(hist.map((h) => h.balance), 0)}" fill="none" stroke="var(--ink)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  g += `<path d="M${x(off - 1).toFixed(1)},${y(hist[off - 1]!.balance).toFixed(1)}L${x(off).toFixed(1)},${y(wk[0]!.p50).toFixed(1)}" stroke="var(--accent)" stroke-width="2" stroke-dasharray="2 4" stroke-linecap="round"/>`;
  g += `<path d="${path(wk.map((w) => w.p50), off)}" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  g += `<circle class="pulse" cx="${x(off - 1).toFixed(1)}" cy="${y(hist[off - 1]!.balance).toFixed(1)}" r="4.5"/><circle cx="${x(off - 1).toFixed(1)}" cy="${y(hist[off - 1]!.balance).toFixed(1)}" r="4.5" fill="var(--ink)"/>`;
  // the two moments worth a flag: the check-in and the lowest point
  const flags: { i: number; v: number; label: string; color: string }[] = [];
  if (a.tripwire) {
    const i = Math.max(0, wk.findIndex((w, k) => w.weekStart <= a.tripwire!.to && (k === wk.length - 1 || wk[k + 1]!.weekStart > a.tripwire!.to)));
    flags.push({ i, v: wk[i]!.p50, label: `${day(a.tripwire.to)} check-in`, color: 'var(--watch)' });
  }
  const li = wk.findIndex((w) => w.weekStart === f.lowest.weekStart);
  if (li >= 0) flags.push({ i: li, v: f.lowest.p50, label: `${day(f.lowest.weekStart)} lowest`, color: a.brief.stops.find((s) => s.id === 'low')?.tone === 'concern' ? 'var(--concern)' : 'var(--good)' });
  flags.sort((p, q) => p.i - q.i).forEach((fl, k, all) => {
    const px = x(off + fl.i);
    const close = k > 0 && px - x(off + all[k - 1]!.i) < 120;
    const ty = close ? 30 : 16;
    g += `<line x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${(y(fl.v) - 6).toFixed(1)}" y2="${ty + 4}" stroke="${fl.color}" stroke-dasharray="2 3" opacity=".55"/>`
      + `<circle cx="${px.toFixed(1)}" cy="${y(fl.v).toFixed(1)}" r="5" fill="#fff" stroke="${fl.color}" stroke-width="2.5"/>`
      + `<text x="${px.toFixed(1)}" y="${ty}" text-anchor="${px > W * 0.62 ? 'end' : px < L + 70 ? 'start' : 'middle'}" style="fill:${fl.color};font-weight:600">${esc(fl.label)}</text>`;
  });
  // hover columns, one per week
  const step = (W - L - R) / Math.max(1, n - 1);
  const rows: { title: string; cells: [string, string][]; v: number }[] = [
    ...hist.map((h) => ({ title: `Week of ${day(h.weekStart)}`, cells: [['In the bank', sar(h.balance)]] as [string, string][], v: h.balance })),
    ...wk.map((w) => ({ title: `Week of ${day(w.weekStart)}`, cells: [['Most likely', sar(w.p50)], ['8 in 10 between', `${num(w.p10)} – ${num(w.p90)}`]] as [string, string][], v: w.p50 })),
  ];
  rows.forEach((r, i) => {
    const x0 = Math.max(L, x(i) - step / 2), x1 = Math.min(W - R, x(i) + step / 2);
    g += `<g class="hit"${pointTip(r.title, r.cells)}><rect x="${x0.toFixed(1)}" y="${T - 8}" width="${(x1 - x0).toFixed(1)}" height="${H - T - B + 8}" fill="transparent"/>`
      + `<line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${T - 8}" y2="${H - B}"/><circle cx="${x(i).toFixed(1)}" cy="${y(r.v).toFixed(1)}" r="4"/></g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cash in the bank for the past 12 weeks and the next 13">${g}</svg>`;
}

const deltaOf = (after: number, before: number) => after - before;

/** The opening block of "Where you stand", or null when there is not enough to draw it (the classic block is shown instead). */
export function glanceTop(a: Analysis, words: string, sure: string): string | null {
  const b = a.brief, f = a.forecast;
  if (!f || !b.stops.length || !f.history.length || !f.weeks.length) return null;
  const tone = b.tone as Tone;
  const odds = [['13 weeks', f.probBelowZero], ['3 years', a.longRun?.probBelowZero ?? null]].filter((o): o is [string, number] => o[1] !== null)
    .map(([k, p]) => `<span class="odds ${oddsTone(p)}"><b>${esc(chanceText(p))}</b>${esc(k)}</span>`).join('');
  const at = (place: string) => b.points.filter((x) => x.place === place);
  const stops = b.stops.filter((s) => s.id !== 'act').map((s) => {
    const body = at(s.id).map((x) => `<p>${esc(x.text)}</p>`).join('');
    const tip = body ? ` data-tip="${esc(`<div class="tip-h">${esc(s.when)}</div><div class="tip-how">${body}</div>`)}" tabindex="0"` : '';
    return `<li class="gs ${s.tone}"${tip}><span class="when">${esc(s.when)}</span><span class="fig">${esc(s.figure)}</span>${s.caption ? `<span class="cap">${esc(s.caption)}</span>` : ''}</li>`;
  }).join('');

  const acts = (a.plan?.actions ?? []).flatMap((x) => (x.before && x.after ? [{ x, cash: deltaOf(x.after.cashIn12Months, x.before.cashIn12Months), low: deltaOf(x.after.lowestCash13, x.before.lowestCash13), loan: deltaOf(x.after.safeLoan, x.before.safeLoan) }] : []));
  const best = Math.max(1, ...acts.map((q) => q.cash));
  const help = acts.length ? `
    <section class="card g-help">
      <div class="rowhead"><h3>What would help most</h3><span class="tally">extra cash in 12 months</span>${infoDot('How these are measured', 'Each change is run through the same futures as today, so the effect is measured, not guessed. Most useful first.')}</div>
      <ol class="rows">${acts.map((q) => `<li data-tip="${esc(`<div class="tip-h">${esc(q.x.title)}</div><div class="tip-how">${esc(q.x.why)}</div>`)}" tabindex="0">
        <span class="nm">${esc(q.x.title)}</span>
        <span class="track"><span class="${q.cash > 0 ? '' : 'flat'}" style="width:${Math.max(2, (Math.max(0, q.cash) / best) * 100).toFixed(1)}%"></span></span>
        <span class="v ${q.cash > 0 ? '' : 'flat'}">${signed(q.cash)}</span>
        <span class="also">${q.low !== 0 ? `<em>${signed(q.low)} at the tightest point</em>` : ''}${q.loan !== 0 ? `<em>${signed(q.loan)} you could safely borrow</em>` : ''}</span></li>`).join('')}</ol>
      <div class="foot-link">${a.plan?.together?.effect && a.plan.baseline ? `<span>All together: <b>${signed(deltaOf(a.plan.together.effect.cashIn12Months, a.plan.baseline.cashIn12Months))}</b> a year from now</span>` : '<span></span>'}<button class="link" data-go="change">All the changes →</button></div>
    </section>` : '';

  const s = a.safeLoan;
  const borrow = s ? `
    <section class="card g-borrow">
      <div class="rowhead"><h3>Room to borrow</h3>${infoDot('How this is set', 'The most the business could borrow and still keep room for a bad patch. It is never more than the bank’s cap on loan size.')}</div>
      <div class="big"><small>SAR</small> ${s.amount > 0 ? compact(s.amount) : '0'}</div>
      ${s.amount > 0 ? `<div class="bar"><span style="width:${Math.min(100, (s.amount / Math.max(1, s.turnoverCap)) * 100).toFixed(1)}%"></span></div>
      <div class="ends"><span>0</span><span>bank's cap ${compact(s.turnoverCap)}</span></div>
      <div class="meta">Over ${a.loanTemplate.tenorMonths} months · ${sar(s.instalment)} a month</div>` : ''}
      <div class="why">${s.limitedBy ? `<span class="pillg">held back by ${esc(s.limitedBy)}</span>` : ''}</div>
      <button class="link" data-go="loan">Try it in Taking a loan →</button>
    </section>` : '';

  return `
  <section class="g-verdict ${tone}">
    <span class="badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${ICON[tone]}</svg></span>
    <div class="txt"><div class="title">${esc(b.headline)}</div></div>
    <div class="oddsrow"><span class="lab">Chance of going below zero</span>${odds}</div>
  </section>
  <div class="g-row">
    <section class="card g-path">
      <div class="rowhead"><h3>Cash in the bank</h3>${infoDot('Reading the chart', 'The past 12 weeks, and the next 13. Black is what happened. The blue line is the most likely path; the shaded band is where 8 in 10 futures end up.')}</div>
      ${chart(236, (w, h) => drawPath(w, h, a))}
      <ol class="g-stops">${stops}</ol>
    </section>
    <div class="g-side">${borrow}${sure}</div>
  </div>
  ${help}
  <details class="g-words"><summary>Read it in words</summary>${words}</details>`;
}

/** "How sure is this?" in one slim row: a grade, the twelve months, and only the gaps that matter. */
export function sureNew(a: Analysis, at: (place: string) => Analysis['brief']['points']): string {
  const p = a.position, dq = p.dataQuality;
  const last12 = p.months.slice(-12);
  const cells = last12.map((r, n) => `<li style="--n:${n}" class="${r.held ? 'held' : 'gap'}"${pointTip(formatMonth(r.month), [['Statement', r.held ? 'held' : 'missing, left out of every average']])} tabindex="0"><span class="sr">${esc(formatMonth(r.month))}: ${r.held ? 'held' : 'missing'}</span><i></i><span aria-hidden="true">${esc(formatMonth(r.month).slice(0, 1))}</span></li>`).join('');
  const missing = last12.length - dq.monthsHeld;
  const gaps = at('sure');
  const good = !gaps.length;
  return `<section class="card g-sure">
    <div class="line">
      <span class="grade ${good ? 'good' : 'watch'}">How sure · grade ${esc(dq.grade)}</span>
      <ol class="sure-strip" aria-label="Statements held for each of the last ${last12.length} months">${cells}</ol>
      <span class="cnt">${dq.monthsHeld} of ${last12.length} months${missing > 0 ? ` · ${missing} missing` : ''}</span>
      ${good ? infoDot('How sure', 'A full year of statements from the main account: nothing is holding the picture back.') : ''}
    </div>
    ${good ? '' : `<ul class="sure-items">${gaps.map((x) => `<li><span class="light ${x.tone ?? 'watch'}" aria-hidden="true"></span><span>${esc(x.text)}</span></li>`).join('')}</ul>`}
  </section>`;
}

// ---------- the long opening sentences, shortened, with the whole of it a tap away
const LEADS: [string, string, string, string][] = [
  ['The detail behind it', 'The detail, read from the statements, VAT returns and credit report.', 'Where the detail comes from', 'Averages cover the last full months held. A month with no statement is left out, never counted as zero.'],
  ['The way insurers test', 'Plausible bad things, run through the same futures as today.', 'How a stress test works', 'Insurers test their own solvency this way: add the shock, then work backwards from failure to see how much room there really is.'],
  ['The same simulated futures', 'The same futures, read the way a lender reads a loan.', 'What this covers', 'Chance of default, the IFRS 9 provision, the Basel capital to hold, and the price that pays for it. Default means past the limit at three month-ends in a row (about 90 days), until Nexa’s own flag is read.'],
  ['Day by day:', 'Day by day, across 1,500 possible futures.', 'How the 13 weeks are built', 'Sales follow the business’s own weekdays, Ramadan and Eid, and its trend. Known payments land on their dates and VAT is paid when due. The band shows where 8 in 10 futures end up.'],
  ['Change the loan', 'With and without the loan, on the same futures.', 'Why the comparison is fair', 'The loan and the whole term are run again with and without it, on the same futures, so the difference is the loan, not luck.'],
  ['Month by month:', 'Month by month, widening the further out.', 'How the three years are built', 'Today’s sales and trend (the trend fades with time), Ramadan and the seasons, costs up about 2% a year, every loan to its end date. The band widens because no one can know the far future.'],
  ['Each change below', 'Each change was tried on the forecast, most useful first.', 'Why it is measured', 'The same futures are run again with the change made, so the effect shown is measured, not guessed.'],
];
/** Swap each long opening paragraph for one line and an "i" that holds the rest. Called on every screen in the new design. */
export function shortenLeads(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('p.lead').forEach((el) => {
    const hit = LEADS.find(([start]) => (el.textContent ?? '').trim().startsWith(start));
    if (!hit) return;
    el.classList.add('lead-short');
    el.innerHTML = `${esc(hit[1])} ${infoDot(hit[2], hit[3])}`;
  });
}

/** First sentence of a long explanation stays in the tip; the rest drops to a quieter line under it. */
export function tipSplit(how: string): string {
  const m = /^(.+?[.!?])\s+(.+)$/s.exec(how);
  return m && how.length > 130 ? `${esc(m[1]!)}<span class="tip-more">${esc(m[2]!)}</span>` : esc(how);
}

// ---------- one system for every card: the same anatomy, the same corner "i", prose moved behind it, rows that line up
const ROWS = '.grid.two, .grid.half';
const plain = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Sentences of explanation under a card's title move behind a small "i" in the card's corner; figures, visuals and status stay. */
function condense(card: HTMLElement): void {
  const title = card.querySelector(':scope > h3, :scope > .rowhead h3');
  const notes = (Array.from(card.children) as HTMLElement[]).filter((k) => {
    if (k.tagName !== 'P' || k.querySelector('b') || k.matches('.busy, .good, .concern, .watch')) return false;
    return k.classList.contains('small') ? plain(k).length > 40 : plain(k).length > 80;
  });
  const rest = (Array.from(card.children) as HTMLElement[]).filter((k) => !notes.includes(k) && k !== title && !k.classList.contains('info'));
  if (!notes.length || !rest.length) return;
  const body = notes.map((n) => plain(n)).join(' ');
  notes.forEach((n) => n.remove());
  const dot = document.createElement('span');
  dot.innerHTML = infoDot(title ? plain(title) : 'More', body);
  card.append(dot.firstElementChild!);
  card.lastElementChild!.classList.add('corner');
}

/** A card that is only a title and a line becomes a slim bar, so it never takes the room of a real card. */
function slim(card: HTMLElement): void {
  const kids = (Array.from(card.children) as HTMLElement[]).filter((k) => !k.classList.contains('info'));
  const shape = kids.map((k) => k.tagName).join('');
  if ((shape === 'H3P' || shape === 'P') && plain(card).length <= 170 && !card.querySelector('table, .chart')) card.classList.add('slim');
}

/** A long worked-out paragraph keeps its first sentence (and the figure in it); the rest opens in a drawer on a tap. */
function fold(p: HTMLElement): void {
  if (plain(p).length < 170 || p.matches('.busy, .good, .concern, .watch, .lead-short')) return;
  const m = /^([\s\S]{60,240}?[.!?])\s+(?=[A-Z<])([\s\S]+)$/.exec(p.innerHTML);
  // never cut inside bold text
  if (!m || (m[1]!.match(/<b>/g) ?? []).length !== (m[1]!.match(/<\/b>/g) ?? []).length) return;
  p.innerHTML = `${m[1]} <button type="button" class="more-btn" aria-expanded="false">Show the working</button><span class="more"><span>${m[2]}</span></span>`;
  p.classList.add('folded');
}

/** Findings: the title and who it is for stay on one line; the explanation and what to do open under it. The first one starts open. */
function finds(card: HTMLElement): void {
  card.querySelectorAll<HTMLElement>('.find').forEach((f, i) => {
    const head = f.querySelector<HTMLElement>('.ft'), why = f.querySelector<HTMLElement>('.fw'), act = f.querySelector<HTMLElement>('.fa');
    if (!head || !why || !act) return;
    const more = document.createElement('div');
    more.className = 'find-more';
    const inner = document.createElement('div');
    inner.append(why, act);
    more.append(inner);
    head.insertAdjacentHTML('beforeend', '<button type="button" class="find-toggle" aria-label="Show the detail" aria-expanded="false"><svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5l3 3 3-3"/></svg></button>');
    f.append(more);
    if (i === 0) { f.classList.add('open'); f.querySelector('.find-toggle')!.setAttribute('aria-expanded', 'true'); }
  });
}

/** Tidy the screen once its markup is in: shorten, condense, line up. Safe to run again: each card is done once. */
export function tidy(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('.card:not([data-tidy])').forEach((card) => {
    card.dataset.tidy = '1';
    if (card.closest('.g-words') || /\bg-/.test(card.className) || card.classList.contains('kpi')) return;
    condense(card);
    slim(card);
    if (card.classList.contains('finds')) finds(card);
    if (!card.classList.contains('slim')) card.querySelectorAll<HTMLElement>(':scope > p').forEach(fold);
  });
  // small print right under a screen's opening line joins that line's "i"
  root.querySelectorAll<HTMLElement>(':scope > p.small:not([data-tidy])').forEach((p) => {
    p.dataset.tidy = '1';
    const lead = p.previousElementSibling as HTMLElement | null;
    if (!lead?.classList.contains('lead-short')) return;
    const dot = lead.querySelector<HTMLElement>('.info');
    if (dot) dot.setAttribute('data-tip', `${dot.getAttribute('data-tip') ?? ''}<div class="tip-how tip-more-block">${esc(plain(p))}</div>`);
    else lead.insertAdjacentHTML('beforeend', ` ${infoDot('Good to know', plain(p))}`);
    p.remove();
  });
  // a change's reason is the title's "i", not a second line under it
  root.querySelectorAll<HTMLElement>('.action:not([data-tidy])').forEach((act) => {
    act.dataset.tidy = '1';
    const why = act.querySelector<HTMLElement>(':scope > .w'), t = act.querySelector<HTMLElement>(':scope > .t');
    if (!why || !t) return;
    t.insertAdjacentHTML('beforeend', ` ${infoDot(plain(t), plain(why))}`);
    why.remove();
  });
  // the cash chart beside the two side cards takes the height they set
  root.querySelectorAll<HTMLElement>('.g-path > .chart:not(.fill)').forEach((ch) => { ch.classList.add('fill'); ch.style.maxHeight = `${Math.round(Number(ch.dataset.h || 240) * 1.9)}px`; });
  root.querySelectorAll<HTMLElement>(`${ROWS}:not([data-rowed])`).forEach((row) => {
    row.dataset.rowed = '1';
    const cards = Array.from(row.children) as HTMLElement[];
    if (cards.length === 1) row.classList.add('one');
    // an odd card at the end of a row takes the full width rather than leaving a hole beside it
    else if (cards.length % 2 === 1) cards[cards.length - 1]!.classList.add('span');
    // in a row, a card with a chart lets the chart take whatever height its neighbour sets
    cards.forEach((c) => c.querySelectorAll<HTMLElement>(':scope > .chart').forEach((ch) => { ch.classList.add('fill'); ch.style.maxHeight = `${Math.round(Number(ch.dataset.h || 240) * 2.4)}px`; }));
  });
}

/** Tidy again when content arrives late (the loan result, the lender's view). */
export function watchLayout(main: HTMLElement, after: () => void = () => undefined): void {
  // the two little toggles above: a folded paragraph's working, and a finding's detail
  main.addEventListener('click', (e) => {
    const t = e.target as Element;
    const more = t.closest<HTMLElement>('.more-btn');
    if (more) {
      const p = more.closest<HTMLElement>('.folded')!;
      const on = p.classList.toggle('open');
      more.setAttribute('aria-expanded', String(on));
      more.textContent = on ? 'Hide the working' : 'Show the working';
      e.stopPropagation();
      return;
    }
    const tog = t.closest<HTMLElement>('.find-toggle');
    if (tog) {
      const f = tog.closest<HTMLElement>('.find')!;
      tog.setAttribute('aria-expanded', String(f.classList.toggle('open')));
      e.stopPropagation();
    }
  }, true);
  let frame = 0;
  new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { tidy(main); after(); }); }).observe(main, { childList: true, subtree: true });
}

// ---------- a trend as a shape: the last few points of a figure, in the card that shows it
export function spark(values: number[], tone: Tone = 'good', label = ''): string {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length < 3) return '';
  const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
  const X = (i: number) => (i / (v.length - 1)) * 100, Y = (q: number) => 4 + (1 - (q - lo) / span) * 22;
  const line = v.map((q, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(q).toFixed(1)}`).join('');
  return `<div class="spark ${tone}" aria-hidden="true"><svg viewBox="0 0 100 30" preserveAspectRatio="none"><path class="a" d="${line}L100,30L0,30Z"/><path class="l" pathLength="1" d="${line}"/></svg><i style="left:${X(v.length - 1)}%;top:${((Y(v[v.length - 1]!) / 30) * 100).toFixed(1)}%"></i>${label ? `<b>${esc(label)}</b>` : ''}</div>`;
}

// ---------- a long calm stretch, as a strip of months instead of a flat line
export function calm(headline: string, cells: { label: string; tip: string; tone: Tone }[]): string {
  const first = cells[0]?.label ?? '', last = cells[cells.length - 1]?.label ?? '';
  return `<div class="calm"><div class="big">${esc(headline)}</div>
    <ol class="cells">${cells.map((c, n) => `<li style="--n:${n}" class="${c.tone}"${pointTip(c.label, [['Chance', c.tip]])} tabindex="0"><i></i></li>`).join('')}</ol>
    <div class="ends"><span>${esc(first)}</span><span>${esc(last)}</span></div></div>`;
}

// ---------- "what to change": the effect of a change as four small cells, not four sentences
export function deltas(e: { cashIn12Months: number; lowestCash13: number; probTrouble13: number; safeLoan: number }, b: typeof e, chance: (p: number) => string): string {
  const d = (name: string, delta: number, before: string, after: string, how: string) => {
    const t = delta > 0 ? 'up' : delta < 0 ? 'dn' : 'z';
    return `<div class="dl ${t}"${pointTip(name, [['Today', before], ['With the change', after], ['Measured on', how]])} tabindex="0"><span class="k">${esc(name)}</span><b>${delta === 0 ? 'no change' : signed(delta)}</b></div>`;
  };
  const pb = chance(b.probTrouble13), pa = chance(e.probTrouble13);
  return `<div class="deltas">
    ${d('Cash in 12 months', e.cashIn12Months - b.cashIn12Months, sar(b.cashIn12Months), sar(e.cashIn12Months), 'the same futures, run again with the change')}
    ${d('Lowest cash, 13 weeks', e.lowestCash13 - b.lowestCash13, sar(b.lowestCash13), sar(e.lowestCash13), 'the middle future, day by day')}
    <div class="dl ${e.probTrouble13 < b.probTrouble13 - 1e-9 ? 'up' : e.probTrouble13 > b.probTrouble13 + 1e-9 ? 'dn' : 'z'}"${pointTip('Chance of trouble', [['Today', pb], ['With the change', pa], ['Measured on', 'share of futures in trouble within 13 weeks']])} tabindex="0"><span class="k">Chance of trouble</span><b>${esc(pa)}</b>${pa === pb ? '<span class="was">no change</span>' : `<span class="was">was ${esc(pb)}</span>`}</div>
    ${d('Largest safe loan', e.safeLoan - b.safeLoan, sar(b.safeLoan), sar(e.safeLoan), 'the loan search, run again with the change')}
  </div>`;
}
