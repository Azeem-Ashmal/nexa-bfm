/**
 * The owner's cards: "Can I afford it?" and "Bills coming up" on Next 13 weeks, "Customers who pay on a
 * rhythm" and "This week's note" on Where you stand. Figures come from the engine (owner.ts); this file only
 * draws them and wires the controls.
 */
import { billWeeks, weeklyNote, type AffordInput, type AffordResult, type Analysis, type NoteLang } from '../engine/index.js';
import { day, esc, num, pointTip, sar } from './app.js';

const chance = (p: number) => (p < 0.005 ? 'under 1%' : p > 0.995 ? 'over 99%' : `${Math.round(p * 100)}%`);
const k = (x: number) => sar(Math.round(x / 1000) * 1000);

// ---------- Can I afford it?

interface Option { id: keyof AffordInput; name: string; hint: string; unit?: string; start?: number; step?: number }

function options(a: Analysis): Option[] {
  const opts: Option[] = [
    { id: 'hireMonthly', name: 'Hire someone', hint: 'Cost a month, all in (SAR)', start: 6000, step: 500 },
    { id: 'spendNow', name: 'Spend now', hint: 'Stock, equipment, a fit-out (SAR)', start: 50000, step: 5000 },
    { id: 'payMyselfMonthly', name: 'Pay myself more', hint: 'Extra a month (SAR)', start: 5000, step: 500 },
    { id: 'salesChange', name: 'Sales change', hint: 'From today, up or down (%)', unit: '%', start: -10, step: 1 },
  ];
  const p = a.position.payers;
  if (p.largest && p.largestShare >= 0.03) opts.push({ id: 'loseBiggestCustomer', name: `Lose ${p.largest}`, hint: `Its ${Math.round(p.largestShare * 100)}% of money in stops from today` });
  return opts;
}

export function affordCard(a: Analysis, plan: AffordInput): string {
  const box = (o: Option) => {
    const on = o.id === 'loseBiggestCustomer' ? plan.loseBiggestCustomer === true : plan[o.id] !== undefined;
    const val = o.id === 'salesChange' ? Math.round(((plan.salesChange ?? (o.start! / 100)) * 100)) : (plan[o.id] as number | undefined) ?? o.start;
    return `<div class="af-opt${on ? ' on' : ''}" data-af="${o.id}">
      <label class="af-h"><span>${esc(o.name)}</span><input type="checkbox" class="af-tg" role="switch" ${on ? 'checked' : ''} aria-label="${esc(o.name)}"></label>
      <span class="af-hint">${esc(o.hint)}</span>
      ${o.start !== undefined ? `<input type="number" class="af-v" step="${o.step}" ${o.id === 'salesChange' ? 'min="-100" max="200"' : 'min="0"'} value="${val}" aria-label="${esc(o.hint)}">` : ''}
    </div>`;
  };
  return `<div class="card af" id="afford" style="margin-top:14px">
    <div class="af-head"><h3>Can I afford it?</h3><span class="small">Switch on what you are thinking of, alone or together. Each plan is run on the same futures as the chart.</span></div>
    <div class="af-opts">${options(a).map(box).join('')}</div>
    <div id="af-out" aria-live="polite"></div>
  </div>`;
}

/** Which options are switched on, read from the card. */
export function readAfford(): AffordInput {
  const plan: AffordInput = {};
  document.querySelectorAll<HTMLElement>('#afford .af-opt').forEach((el) => {
    const id = el.dataset.af as keyof AffordInput;
    const on = (el.querySelector('.af-tg') as HTMLInputElement).checked;
    el.classList.toggle('on', on);
    if (!on) return;
    const v = Number((el.querySelector('.af-v') as HTMLInputElement | null)?.value ?? 0);
    if (id === 'loseBiggestCustomer') plan.loseBiggestCustomer = true;
    else if (id === 'salesChange') plan.salesChange = Number.isFinite(v) ? Math.max(-100, v) / 100 : 0;
    else (plan as Record<string, number>)[id] = Number.isFinite(v) ? Math.max(0, v) : 0;
  });
  return plan;
}

export const planIsEmpty = (p: AffordInput) => !p.loseBiggestCustomer && !p.hireMonthly && !p.spendNow && !p.payMyselfMonthly && !p.salesChange;

export function affordResult(a: Analysis, plan: AffordInput, r: AffordResult): string {
  const f = a.forecast!;
  const nowTrouble = f.overdraftLimit ? f.probBeyondLimit : f.probBelowZero;
  const past = f.overdraftLimit ? 'past the overdraft limit' : 'below zero';
  const tone = r.verdict === 'yes' ? 'good' : r.verdict === 'tight' ? 'watch' : 'concern';
  const word = r.verdict === 'yes' ? 'Yes' : r.verdict === 'tight' ? 'Tight' : 'Not safely';
  const what = [plan.hireMonthly ? 'the hire' : '', plan.spendNow ? 'the spend' : '', plan.payMyselfMonthly ? 'the extra pay' : '',
    plan.salesChange ? `sales ${plan.salesChange > 0 ? 'up' : 'down'} ${Math.abs(Math.round(plan.salesChange * 100))}%` : '', plan.loseBiggestCustomer ? 'losing that customer' : ''].filter(Boolean);
  const withWhat = what.length > 1 ? `With ${what.slice(0, -1).join(', ')} and ${what[what.length - 1]}` : `With ${what[0]}`;
  const head = r.verdict === 'no'
    ? `${withWhat}, the account goes ${past} in ${chance(r.trouble)} of futures within 13 weeks.`
    : `${withWhat}, your tightest week keeps about <b>${k(r.lowest.p50)}</b>${r.verdict === 'yes' ? '' : ', but the chance of going ' + past + ' rises to ' + chance(r.trouble)}.`;
  const others = what.filter((w) => w !== 'the spend');
  const room = r.maxSpendNow > 0
    ? ` The most you could spend today${others.length ? ` alongside ${others.join(' and ')}` : ''} and keep that chance at 1 in 10 or less is about <b>${k(r.maxSpendNow)}</b>.`
    : ` Even with nothing spent today, the chance stays above 1 in 10${others.length ? ` with ${others.join(' and ')}` : ''}.`;
  const res = (label: string, v: string, was: string, cls = '') => `<div class="af-r"><div class="l">${label}</div><div class="v ${cls}">${v}</div><div class="b">${was}</div></div>`;
  return `<div class="af-res">
      ${res('Lowest point, next 13 weeks', sar(r.lowest.p50), `now ${sar(f.lowest.p50)} · week of ${day(r.lowest.weekStart)}`, r.lowest.p50 < -f.overdraftLimit ? 'concern' : '')}
      ${res(`Chance of going ${past}`, chance(r.trouble), `now ${chance(nowTrouble)}`, tone)}
      ${res('Cash in 13 weeks', sar(r.endP50), `now ${sar(f.endP50)}`)}
    </div>
    <div class="af-verdict ${tone}"><span class="pill ${tone}">${word}</span><span>${head}${room}</span></div>
    <p class="small" style="margin:10px 0 0">The chart above shows this plan as a dashed line. Hiring and extra pay are spread evenly over each month; a spend today leaves the account at once.</p>`;
}

// ---------- Bills coming up

const SHOWN_WEEKS = 6;

export function billsCard(a: Analysis): string {
  const f = a.forecast!;
  const weeks = billWeeks(f);
  if (!weeks.some((w) => w.items.length || w.small.count)) return '';
  const row = (w: ReturnType<typeof billWeeks>[number], i: number) => {
    const end = new Date(Date.parse(`${w.weekStart}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10);
    const chips = w.items.map((x) => `<span class="bl-chip"${pointTip(x.label, [['Due', day(x.date)], ['Amount', sar(x.amount)], ...(x.note ? [['Note', x.note] as [string, string]] : [])])} tabindex="0">${esc(x.label)} <b>${num(x.amount)}</b></span>`).join('')
      + (w.small.count ? `<span class="bl-chip quiet">${w.small.count} small ${w.small.count === 1 ? 'bill' : 'bills'} ${num(w.small.amount)}</span>` : '')
      || '<span class="small">No known bills</span>';
    return `<div class="bl-wk${i >= SHOWN_WEEKS ? ' more' : ''}"${i >= SHOWN_WEEKS ? ' hidden' : ''}>
      <div class="bl-d"><b>${day(w.weekStart)} – ${day(end)}</b>${w.tightest ? ' <span class="pill watch">Tightest</span>' : ''}</div>
      <div class="bl-items">${chips}</div>
      <div class="bl-cash">after these <b>${sar(w.p50)}</b><br><span>cautious case ${sar(w.p10)}</span></div>
    </div>`;
  };
  return `<div class="card bl" id="bills" style="margin-top:14px">
    <div class="af-head"><h3>Bills coming up</h3><button type="button" class="btn ghost bl-all" aria-expanded="false">Show all 13 weeks</button></div>
    <p class="small" style="margin:0 0 4px">Every payment already known from the statements, the credit report and VAT returns, week by week, with the cash likely left at the end of that week.</p>
    ${weeks.map(row).join('')}
  </div>`;
}

export function wireBills(): void {
  const b = document.querySelector<HTMLButtonElement>('#bills .bl-all');
  b?.addEventListener('click', () => {
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(open));
    b.textContent = open ? 'Show fewer weeks' : 'Show all 13 weeks';
    document.querySelectorAll<HTMLElement>('#bills .bl-wk.more').forEach((r) => { r.hidden = !open; });
  });
}

// ---------- Customers who pay on a rhythm

export function payersCard(a: Analysis): string {
  const ps = a.payers;
  if (!ps?.length) return '';
  const status = (p: NonNullable<Analysis['payers']>[number]) => p.status === 'on-time' ? '<span class="pill good">On time</span>'
    : p.status === 'due' ? '<span class="pill watch">Due this week</span>'
      : p.status === 'late' ? `<span class="pill concern">${p.daysLate} day${p.daysLate === 1 ? '' : 's'} late</span>`
        : `<span class="pill concern">Quiet ${p.daysLate} days</span>`;
  const next = (p: NonNullable<Analysis['payers']>[number]) => (p.status === 'late' || p.status === 'stopped' ? `was due ${day(p.nextExpected)}` : `about ${day(p.nextExpected)}`);
  const d = a.payerDelay;
  const delay = d ? `<p style="margin:10px 0 0">${esc(d.payer)} brings in ${Math.round((ps.find((p) => p.payer === d.payer)?.share ?? 0) * 100)}% of all money in. If its next payment came a month late, your lowest point in the next 13 weeks would ${d.lowLate < d.lowNow - 500 ? `fall from about <b>${k(d.lowNow)}</b> to <b>${k(d.lowLate)}</b>` : `stay at about <b>${k(d.lowNow)}</b>`}${d.troubleLate >= 0.05 ? `, with a ${chance(d.troubleLate)} chance of trouble` : ': still safe'}.</p>` : '';
  const quiet = ps.some((p) => p.status === 'stopped') ? '<p class="small" style="margin:8px 0 0">"Quiet" customers are so far past their usual date that the forecast no longer counts on them.</p>' : '';
  return `<div class="card" id="payers" style="margin-top:14px">
    <h3>Customers who pay you on a rhythm</h3>
    <p class="small" style="margin:0 0 8px">Read from the statements: customers who pay by transfer, SADAD or cheque on a regular cycle. A customer is marked late once it is 4 days past its usual date.</p>
    <table><tr><th class="l">Customer</th><th>Pays every</th><th>Usual amount</th><th>Last paid</th><th>Next expected</th><th>Status</th></tr>
    ${ps.map((p) => `<tr><td class="l">${esc(p.payer)}</td><td>${Math.round(p.everyDays)} days</td><td>${num(p.amount)}</td><td>${day(p.lastPaid)}</td><td>${next(p)}</td><td>${status(p)}</td></tr>`).join('')}
    </table>
    ${delay}${quiet}
  </div>`;
}

// ---------- This week's note

const LANG_KEY = 'bfm.noteLang';
function noteLang(): NoteLang {
  try { return localStorage.getItem(LANG_KEY) === 'ar' ? 'ar' : 'en'; } catch { return 'en'; }
}

function noteBody(a: Analysis, lang: NoteLang): string {
  const n = weeklyNote(a, lang);
  if (!n) return '';
  return `<div class="nt-msg" ${lang === 'ar' ? 'dir="rtl" lang="ar"' : 'lang="en"'}>
    <div class="nt-top"><span>${esc(n.title)}</span><span>${esc(n.week)}</span></div>
    ${n.lines.map((l) => `<p>${esc(l)}</p>`).join('')}
  </div>`;
}

export function noteCard(a: Analysis): string {
  if (!a.forecast) return '';
  const lang = noteLang();
  return `<div class="card nt" id="note" style="margin-bottom:14px">
    <div class="af-head"><h3>This week's note for the owner</h3>
      <span class="nt-ctl"><span class="nt-seg" role="group" aria-label="Language">
        <button type="button" data-lang="en" aria-pressed="${lang === 'en'}">English</button><button type="button" data-lang="ar" aria-pressed="${lang === 'ar'}" lang="ar">العربية</button>
      </span><button type="button" class="btn ghost nt-copy">Copy</button></span></div>
    <p class="small" style="margin:0 0 10px">Short enough to send as a phone message. Built from the figures on this page.</p>
    <div id="nt-body">${noteBody(a, lang)}</div>
  </div>`;
}

export function wireNote(a: Analysis): void {
  const card = document.querySelector<HTMLElement>('#note');
  if (!card) return;
  card.querySelectorAll<HTMLButtonElement>('.nt-seg button').forEach((b) => b.addEventListener('click', () => {
    const lang = b.dataset.lang as NoteLang;
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* ignore */ }
    card.querySelectorAll('.nt-seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    card.querySelector('#nt-body')!.innerHTML = noteBody(a, lang);
  }));
  const copy = card.querySelector<HTMLButtonElement>('.nt-copy')!;
  copy.addEventListener('click', () => {
    const n = weeklyNote(a, noteLang());
    if (!n) return;
    const text = [`${n.title} · ${n.week}`, ...n.lines].join('\n');
    const done = () => { copy.textContent = 'Copied'; window.setTimeout(() => { copy.textContent = 'Copy'; }, 1600); };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => { copy.textContent = 'Copy failed'; });
    else { copy.textContent = 'Copy failed'; }
  });
}
