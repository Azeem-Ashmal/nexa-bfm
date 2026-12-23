/**
 * The prototype's screens. The engine runs here in the browser, on the same code Nexa would run on the
 * server: nothing in it needs a back end.
 */
import {
  asKnownOn, CREDIT_DEFAULTS,
  type Explanation,
  type AffordInput, type AffordResult, type Analysis, type CreditView, type CustomerData, type LoanAssessment, type LoanScenario, type LoanUse, type MatchedSchedule, type SafeLoan,
} from '../engine/index.js';
import { Computer, NEED_DATA, type LenderResult, type LoadResult, type Request } from './compute.js';
import { country, loc, setCountry } from './local.js';
import { toDay, formatMonth } from '../engine/dates.js';
import { dataOf, getBusiness, listBusinesses } from './store.js';
import { renderManage, showManage, startFromStatement, type Hooks, type MockEntry } from './manage.js';
import { stage, drawIn } from './motion.js';
import { NEW_UI, styleReady, tidy, watchLayout, infoDot, glanceTop, sureNew, signalsNew, cushionMeter, coverMeter, shortenLeads, tipSplit, spark, calm, deltas } from './next-ui.js';
import { askOn, lookReady, lookParam, onDesignChange, startLook } from './look.js';
import { renderAsk, wireAsk } from './ask-ui.js';
import { affordCard, affordResult, billsCard, borrowCard, fold, helpCard, noteCard, payersCard, planIsEmpty, readAfford, thisWeekCard, todayHero, wireBills, wireNote } from './owner-ui.js';

// ---------- formatting
const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const sar = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `SAR ${nf.format(Math.round(x))}`);
export const num = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : nf.format(Math.round(x)));
/** Axis labels that are all different: more decimals are added until no two ticks read the same. */
export function axisLabels(vals: number[], unit = ''): string[] {
  const top = Math.max(...vals.map(Math.abs));
  const one = (x: number, dp: number) => {
    const a = Math.abs(x);
    if (a < 1e-9) return '0';
    return a >= 1e6 || (top >= 1e6 && a >= 1e5) ? `${(x / 1e6).toFixed(Math.max(1, dp))}m` : a >= 1e3 ? `${(x / 1e3).toFixed(Math.max(0, dp - 1))}k` : x.toFixed(a >= 20 ? Math.max(0, dp - 1) : Math.max(1, dp));
  };
  for (let dp = 1; dp <= 4; dp++) {
    const out = vals.map((v) => one(v, dp));
    if (new Set(out).size === out.length) return out.map((t) => `${t}${t === '0' ? '' : unit}`);
  }
  return vals.map((v) => `${one(v, 4)}${unit}`);
}
const pct = (x: number | null | undefined, dp = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${(x * 100).toFixed(dp)}%`);
const chance = (p: number) => (p < 0.005 ? 'under 1%' : p > 0.995 ? 'over 99%' : `${Math.round(p * 100)}%`);
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const times = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${x.toFixed(2)}×`);
export const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

// ---------- "where does this number come from": every figure can carry its working
/** How a figure is worked out: the sum or rule, the inputs with their values, and where the inputs come from. */
interface Src { how: string; inputs?: [string, string][]; from: string; go?: string }
const TAB_NAMES: Record<string, string> = {
  stand: 'Today', weeks: 'Next 13 weeks', loan: 'Borrowing', long: 'Longer term', stress: 'Stress test', lender: "Lender's view", change: 'What to change',
};
const rowsHtml = (rows: [string, string][]) =>
  rows.length ? `<table class="tip-in">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>` : '';
const tipHtml = (s: Src) => `<div class="tip-h">How it is worked out</div><div class="tip-how">${NEW_UI ? tipSplit(s.how) : esc(s.how)}</div>${rowsHtml(s.inputs ?? [])}`
  + `<div class="tip-from"><span>Source</span>${esc(s.from)}</div>`
  + (s.go ? `<button class="tip-go" data-go="${s.go}">Open ${esc(TAB_NAMES[s.go] ?? s.go)} &rarr;</button>` : '');
/** Attributes that make an element explain itself on hover, focus or tap. */
const explain = (s: Src) => ` data-tip="${esc(tipHtml(s))}" tabindex="0"`;
/** A short tip for a chart point or table cell: a title and a few label–value rows. */
export const pointTip = (title: string, rows: [string, string][]) => ` data-tip="${esc(`<div class="tip-h">${esc(title)}</div>${rowsHtml(rows)}`)}"`;

const SRC = {
  statements: 'Bank statements held in Nexa: the last 12 full months, a month with no statement left out (never counted as zero).',
  recent: 'Bank statements held in Nexa: the last 13 weeks.',
  bureau: 'Bank statements (last 3 months of loan payments) plus the credit bureau report held in Nexa.',
  sim: (n: number) => `The forecast engine: ${num(n)} simulated futures built from the statements, VAT returns and known payments.`,
};

// ---------- charts (hand-drawn SVG, with hover columns that show each point's figures)
interface BandSeries { labels: string[]; p10: number[]; p50: number[]; p90: number[] }
interface ChartOpts {
  past?: { labels: string[]; values: number[] };
  compare?: { p50: number[]; label: string };
  rules?: { value: number; label: string; tone: 'zero' | 'limit' | 'safety' }[];
  height?: number;
  /** Fix the vertical range (and so the gridlines), for charts of a share or a chance. */
  domain?: [number, number];
  ticks?: number;
  /** Written after each axis figure, such as %. */
  unit?: string;
  /** How a value reads in the hover tip (default: whole riyals). */
  fmt?: (v: number) => string;
  /** Rows of the hover tip for forecast point i, in place of the default most-likely-and-range rows. */
  tip?: (i: number) => [string, string][];
}
/** Charts are drawn at the width they are shown at, so their text and lines are the same size on every chart and every screen. */
const chartFns = new Map<number, (w: number, h: number) => string>();
let chartSeq = 0;
export function chart(height: number, draw: (w: number, h: number) => string): string {
  const id = ++chartSeq;
  chartFns.set(id, draw);
  if (chartFns.size > 600) chartFns.delete(chartFns.keys().next().value!);
  return `<div class="chart" data-cid="${id}" data-h="${height}" style="min-height:${height}px"></div>`;
}
const bandChart = (s: BandSeries, o: ChartOpts = {}): string => chart(o.height ?? 300, (w, h) => drawBand(w, h, s, o));
const barChart = (labels: string[], series: { values: number[]; color: string; name: string }[], height = 240, fmt: (v: number) => string = num, unit = ''): string =>
  chart(height, (w, h) => drawBars(w, labels, series, h, fmt, unit));
export const labelStep = (labels: string[], room: number) => {
  const widest = Math.max(...labels.map((l) => l.length), 1) * 6.3 + 22;
  return Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor(room / widest))));
};

function drawBand(W: number, H: number, s: BandSeries, o: ChartOpts): string {
  const R = 16, T = 14, B = 30;
  const fmt = o.fmt ?? num;
  const past = o.past ?? { labels: [], values: [] };
  const n = past.labels.length + s.labels.length;
  const data = [...past.values, ...s.p10, ...s.p90, ...(o.compare?.p50 ?? [])];
  let lo = Math.min(...data), hi = Math.max(...data);
  if (o.domain) { [lo, hi] = o.domain; }
  else {
    // show a reference line only when it is near the data, so a healthy business's band is not flattened
    const near = (v: number) => v >= lo - (hi - lo) * 0.6 && v <= hi + (hi - lo) * 0.6;
    o = { ...o, rules: (o.rules ?? []).filter((r) => near(r.value)) };
    for (const r of o.rules!) { lo = Math.min(lo, r.value); hi = Math.max(hi, r.value); }
    const pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
  }
  const ticks = o.ticks ?? 5;
  const tickVals = Array.from({ length: ticks + 1 }, (_, k) => lo + ((hi - lo) * k) / ticks);
  const tickText = axisLabels(tickVals, o.unit ?? '');
  const L = Math.ceil(Math.max(...tickText.map((t) => t.length)) * 6.4) + 18;
  const x = (i: number) => L + (i / Math.max(1, n - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const off = past.labels.length;
  let g = '';
  tickVals.forEach((v, k) => {
    g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#edf0f5"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${tickText[k]}</text>`;
  });
  const labels = [...past.labels, ...s.labels];
  const every = labelStep(labels, W - L - R);
  labels.forEach((lb, i) => { if (i % every === 0) g += `<text x="${x(i)}" y="${H - 10}" text-anchor="${x(i) > W - R - 24 ? 'end' : 'middle'}">${esc(lb)}</text>`; });
  const path = (vals: number[], start: number) => vals.map((v, i) => `${i ? 'L' : 'M'}${x(start + i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = (a: number[], b: number[], start: number) =>
    `${path(a, start)}${b.map((v, i) => `L${x(start + b.length - 1 - i).toFixed(1)},${y(b[b.length - 1 - i]!).toFixed(1)}`).join('')}Z`;
  g += `<path d="${area(s.p90, s.p10, off)}" fill="var(--band)"/>`;
  if (off) {
    g += `<path d="${path(past.values, 0)}" fill="none" stroke="var(--ink)" stroke-width="2"/>`;
    g += `<line x1="${x(off)}" x2="${x(off)}" y1="${T}" y2="${H - B}" stroke="#c9ced8" stroke-dasharray="3 3"/><text x="${x(off) + 4}" y="${T + 10}">today</text>`;
    g += `<path d="M${x(off - 1)},${y(past.values[off - 1]!)}L${x(off)},${y(s.p50[0]!)}" stroke="var(--accent)" stroke-width="2" stroke-dasharray="2 3"/>`;
  }
  if (o.compare) g += `<path d="${path(o.compare.p50, off)}" fill="none" stroke="var(--alt)" stroke-width="2" stroke-dasharray="6 4"/>`;
  g += `<path d="${path(s.p50, off)}" fill="none" stroke="var(--accent)" stroke-width="2.4"/>`;
  for (const r of o.rules ?? []) {
    const c = r.tone === 'zero' ? '#7a8394' : r.tone === 'limit' ? 'var(--concern)' : 'var(--watch)';
    g += `<line x1="${L}" x2="${W - R}" y1="${y(r.value)}" y2="${y(r.value)}" stroke="${c}" stroke-dasharray="${r.tone === 'zero' ? '0' : '5 4'}" stroke-width="1.2"/>`;
    g += `<text x="${W - R - 4}" y="${y(r.value) - 4}" text-anchor="end" style="fill:${c}">${esc(r.label)}</text>`;
  }
  // hover columns: one per point, each with a guide line and a dot, carrying that point's figures
  const step = (W - L - R) / Math.max(1, n - 1);
  labels.forEach((lb, i) => {
    const f = i - off;
    const v = f < 0 ? past.values[i]! : s.p50[f]!;
    const rows: [string, string][] = f < 0 ? [['Actual', fmt(v)]]
      : o.tip ? o.tip(f)
      : [['Most likely', fmt(s.p50[f]!)], ...(s.p10[f] !== s.p90[f] ? [['8 in 10 between', `${fmt(s.p10[f]!)} – ${fmt(s.p90[f]!)}`] as [string, string]] : []),
        ...(o.compare ? [[o.compare.label, fmt(o.compare.p50[f]!)] as [string, string]] : [])];
    const x0 = Math.max(L, x(i) - step / 2), x1 = Math.min(W - R, x(i) + step / 2);
    g += `<g class="hit"${pointTip(lb, rows)}><rect x="${x0.toFixed(1)}" y="${T}" width="${(x1 - x0).toFixed(1)}" height="${H - T - B}" fill="transparent"/>`
      + `<line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${T}" y2="${H - B}"/><circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="4"/></g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
}

function drawBars(W: number, labels: string[], series: { values: number[]; color: string; name: string }[], H: number, fmt: (v: number) => string, unit: string): string {
  const R = 10, T = 12, B = 28;
  const all = series.flatMap((s) => s.values).concat(0);
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = (hi - lo) * 0.08 || 1;
  hi += pad; if (lo < 0) lo -= pad;
  const tickVals = Array.from({ length: 5 }, (_, k) => lo + ((hi - lo) * k) / 4);
  const tickText = axisLabels(tickVals, unit);
  const L = Math.ceil(Math.max(...tickText.map((t) => t.length)) * 6.4) + 18;
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const n = labels.length, slot = (W - L - R) / n, bw = (slot * 0.74) / series.length;
  const every = labelStep(labels, W - L - R);
  let g = '';
  tickVals.forEach((v, k) => {
    g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#edf0f5"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${tickText[k]}</text>`;
  });
  g += `<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="#9aa2b1"/>`;
  labels.forEach((lb, i) => {
    series.forEach((s, j) => {
      const v = s.values[i]!;
      const x0 = L + i * slot + slot * 0.13 + j * bw;
      g += `<rect x="${x0}" y="${Math.min(y(v), y(0))}" width="${Math.max(1, bw - 1)}" height="${Math.abs(y(v) - y(0))}" fill="${v < 0 ? 'var(--concern)' : s.color}" rx="1.5"/>`;
    });
    if (i % every === 0) g += `<text x="${L + i * slot + slot / 2}" y="${H - 9}" text-anchor="middle">${esc(lb)}</text>`;
    g += `<g class="hit bar"${pointTip(lb, series.map((s) => [s.name, fmt(s.values[i]!)]))}><rect x="${L + i * slot}" y="${T}" width="${slot}" height="${H - T - B}"/></g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
}

const legend = (items: [string, string][]) =>
  `<div class="legend">${items.map(([c, t]) => `<span><i style="background:${c}"></i>${esc(t)}</span>`).join('')}</div>`;
const kpi = (label: string, value: string, note = '', tone = '', src?: Src, meter = '') => {
  const longNote = NEW_UI && src && note.replace(/<[^>]*>/g, '').length > 56;
  const s = longNote ? { ...src, inputs: [...(src.inputs ?? []), ['In full', note.replace(/<[^>]*>/g, '')] as [string, string]] } : src;
  return `<div class="card kpi${src ? ' explained' : ''}"${s ? explain(s) : ''}><div class="label">${esc(label)}</div><div class="value ${tone}">${value.replace(/^SAR /, '<span class="cur">SAR</span>')}</div>${note ? `<div class="note">${note}</div>` : ''}${NEW_UI ? meter : ''}</div>`;
};

// ---------- heavy work happens off the page
/** The numbers are worked out in a background worker so the page never freezes. If workers are unavailable the same code runs on the page. */
let worker: Worker | null = null;
let inline: Computer | null = null;
let nextCall = 1;
const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
function startWorker(): void {
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; value?: unknown; error?: string }>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if (e.data.ok) w.ok(e.data.value); else w.fail(new Error(e.data.error));
    };
    worker.onerror = () => { worker = null; sent.clear(); inline ??= new Computer(); waiting.forEach((w) => w.fail(new Error('The background calculator stopped. Try again.'))); waiting.clear(); };
  } catch { worker = null; }
}
function compute<T>(req: Request): Promise<T> {
  if (worker) {
    const id = nextCall++;
    return new Promise<T>((ok, fail) => { waiting.set(id, { ok: ok as (v: unknown) => void, fail }); worker!.postMessage({ id, req }); });
  }
  inline ??= new Computer();
  // give the page a moment to paint what it is showing before the calculation holds it up
  return new Promise<T>((ok, fail) => setTimeout(() => { try { ok(inline!.handle(req) as T); } catch (e) { fail(e as Error); } }, 30));
}
/** Bumps each time a business's data is (re)read, so the calculator knows when it must be sent again. */
let dataVersion = 0;
const sent = new Set<string>();

/** The heavy results (the lender's view, a loan run) are kept for as long as the business stays loaded, so coming back to a screen costs nothing. */
function cached<T>(s: State, req: Request): Promise<T> {
  const cache = (s.cache ??= new Map());
  const key = JSON.stringify(req);
  let hit = cache.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = compute<T>(req);
    cache.set(key, hit);
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
    hit.catch(() => cache.delete(key));
  }
  return hit;
}
/** While the person reads the first screen, work out the two heavy ones they are most likely to open next. */
function warm(s: State): void {
  const run = () => {
    if (state !== s) return;
    if (s.a.longRun) void cached<LenderResult>(s, { kind: 'lender', loan: s.loan, bandK: s.a.bandK, credit: creditSettings() }).catch(() => undefined);
    void cached<LoanAssessment>(s, { kind: 'assess', loan: s.loan, bandK: s.a.bandK, debtCoverFloor: coverFloor() }).catch(() => undefined);
  };
  const idle = (window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
  window.setTimeout(() => (idle ? idle(run, { timeout: 5000 }) : run()), 1200);
}

// ---------- state
interface State {
  data: CustomerData; a: Analysis; review: LoadResult['review']; loan: LoanScenario; assessed: LoanAssessment | null; cache?: Map<string, Promise<unknown>>;
  /** What the owner has switched on in "Can I afford it?", and its result once worked out. */
  plan?: AffordInput; afforded?: AffordResult | null;
}
let state: State | null = null;
let tab = 'stand';

let loaded: { id: string; ver: number; data: CustomerData; ready?: LoadResult | null } | null = null;
/** The analysis on screen is out of date (a business was edited): rebuild it before the next analysis screen. */
let stale = false;
let mocks: MockEntry[] = [];
const isMine = (id: string) => id.startsWith('u-');

/** A "Mock data" label beside the picker, shown only while a sample business is selected. */
function setKind(id: string): void {
  $('#kind').hidden = isMine(id);
}

const wrapTables = (el: HTMLElement): void => {
  // a column heading with no words still needs a name for people using a screen reader
  el.querySelectorAll('th:empty').forEach((th) => { (th as HTMLElement).style.position = 'relative'; th.innerHTML = '<span class="sr">Item</span>'; });
  el.querySelectorAll('table').forEach((t) => {
    if (t.closest('.scroll, .tip-in')) return;
    const box = document.createElement('div');
    box.className = 'scroll';
    t.replaceWith(box);
    box.append(t);
  });
};

async function buildPicker(selectId?: string): Promise<string> {
  const mine = await listBusinesses();
  const sel = $('#business') as HTMLSelectElement;
  const keep = selectId === undefined ? sel.value : selectId;
  sel.innerHTML = [...mine.map((b) => [b.id, b.profile.name]), ...mocks.map((m) => [m.id, m.name])].map(([id, name]) => `<option value="${id}">${esc(name!)}</option>`).join('');
  sel.value = Array.from(sel.options).some((o) => o.value === keep) ? keep : sel.options[0]!.value;
  setKind(sel.value);
  return sel.value;
}

const hooks: Hooks = {
  get mocks() { return mocks; },
  async refresh(selectId) {
    const before = ($('#business') as HTMLSelectElement).value;
    const now = await buildPicker(selectId);
    if (now !== before || selectId === now) { loaded = null; state = null; }
    stale = true;
  },
  open(id) {
    const sel = $('#business') as HTMLSelectElement;
    sel.value = id;
    history.replaceState(null, '', urlFor(id));
    tab = 'stand';
    stale = false;
    setKind(id);
    void load(id);
  },
  current: () => ($('#business') as HTMLSelectElement).value,
};

/** The loading curtain: a soft, blurred ghost of the page with a small frosted label. Only shows if loading takes a moment (see CSS). */
const CURTAIN = '<div class="curtain" role="status" aria-live="polite"><div class="skel" aria-hidden="true"><i class="g gt"></i><i class="g gv"></i><div class="gr k"><i class="g"></i><i class="g"></i><i class="g"></i><i class="g"></i><i class="g"></i><i class="g"></i></div><div class="gr t"><i class="g"></i><i class="g"></i></div></div><div class="curtain-msg"><span class="dots"><i></i><i></i><i></i></span>Working out the numbers</div></div>';

const empty = (id: string, why: string) => {
  state = null;
  $('#asof').textContent = '';
  $('#foot').textContent = '';
  $('#main').innerHTML = `<div class="card"><h3>${esc(why)}</h3><p>Upload a bank statement for this business and every screen will work from it.</p><p><button class="btn" data-manage="${id}">Add documents</button></p></div>`;
};

async function load(id: string, asOfWanted?: string): Promise<void> {
  $('#main').innerHTML = CURTAIN;
  $('#main').classList.remove('enter');
  // let the curtain paint before the heavy work starts
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
  setKind(id);
  try {
    if (!loaded || loaded.id !== id) {
      if (isMine(id)) {
        const rec = await getBusiness(id);
        if (!rec) { empty(id, 'This business is no longer stored on this device'); return; }
        loaded = { id, ver: ++dataVersion, data: dataOf(rec).data };
      } else {
        // the analysis made when the site was built (if there is one) is fetched alongside the data, so a sample business opens at once
        const [data, ready] = await Promise.all([
          fetch(`data/${id}.json`).then((r) => r.json() as Promise<CustomerData>),
          fetch(`precomputed/${id}.json`).then((r) => (r.ok ? (r.json() as Promise<LoadResult>) : null)).catch(() => null),
        ]);
        loaded = { id, ver: ++dataVersion, data, ready };
      }
    }
    stale = false;
    try { localStorage.setItem('bfm.last', id); } catch { /* storage refused: fine */ }
    if (loaded.data.lines.length === 0) { empty(id, 'No bank statements yet'); return; }
    await analyseAndShow(id, asOfWanted);
  } catch (err) {
    state = null;
    $('#main').innerHTML = `<div class="card"><h3>This business could not be analysed</h3><p>${esc(err instanceof Error ? err.message : String(err))}</p><p class="small">Check the uploaded files on the <b>Businesses</b> page: the date and amount columns, and that the statement has some months of lines.</p><p><button class="btn" data-manage="${id}">Open the business</button></p></div>`;
  }
}

async function analyseAndShow(id: string, asOfWanted?: string): Promise<void> {
  if (!loaded) return;
  const key = `${loaded.id}#${loaded.ver}`;
  const ask = (withData: boolean) => compute<LoadResult>({ kind: 'load', key, ...(withData ? { data: loaded!.data } : {}), ...(asOfWanted ? { asOf: asOfWanted } : {}), ...(loaded!.ready && !asOfWanted ? { ready: loaded!.ready } : {}) });
  // the calculator keeps the last few businesses; send this one only if it may not have it, and again if it says it has let it go
  const first = !sent.has(key);
  sent.add(key);
  const r = await ask(first).catch((e: Error) => (e.message === NEED_DATA ? ask(true) : Promise.reject(e)));
  if (!loaded || loaded.id !== id) return; // the person moved on while it was being worked out
  const { latest, asOf, a } = r;
  const dateInput = $('#asofDate') as HTMLInputElement;
  dateInput.max = latest;
  dateInput.value = asOf;
  // standing on a past date: the model sees only what was known then
  const data = asOf === latest ? loaded.data : asKnownOn(loaded.data, toDay(asOf));
  // the loan looked at first: Nexa's own indicative amount where Nexa has sized one, else the cash path's largest
  const loan: LoanScenario = a.nexaSizingCheck
    ? { ...a.loanTemplate, amount: a.nexaSizingCheck.amount, tenorMonths: a.nexaSizingCheck.tenorMonths }
    : { ...a.loanTemplate, amount: Math.max(50_000, Math.round((a.safeLoan?.amount || 100_000) / 10_000) * 10_000) };
  state = { data, a, review: r.review, loan, assessed: null };
  setCountry(data.country);
  warm(state);
  const asofEl = $('#asof');
  asofEl.classList.remove('swap'); void asofEl.offsetWidth; asofEl.classList.add('swap');
  asofEl.textContent = [a.industryLine, a.city, `figures to ${day(asOf)} ${asOf.slice(0, 4)}`].filter((x) => x && x !== 'Other').join(' · ');
  const g = a.drivers.glm;
  $('#foot').innerHTML = `Model ${a.version} (${a.method === 'glm' ? 'quasi-Poisson GLM with credibility blending' : 'classic'}), Monte Carlo with parameter and process risk. `
    + `Ranges cover about 8 in 10 outcomes (widened ×${a.bandK.toFixed(2)}, set by testing past forecasts against what happened). `
    + (g ? `Trend ${pct(g.trendPerYear)} ± ${pct(g.trendSe)} a year, trusted ${Math.round(g.trendCredibility * 100)}%. ` : '')
    + `Statements: ${a.position.dataQuality.monthsHeld} full months held, data grade ${a.position.dataQuality.grade}. `
    + `Inputs fingerprint ${a.audit.inputHash.slice(0, 12)}: the same inputs always give these same figures.`;
  render();
}

/** Put a view on the page. Every table sits in its own scroll box, so a wide table never pushes the page sideways on a phone. */
function fill(el: HTMLElement, html: string): void {
  hideTip();
  el.innerHTML = loc(html);
  wrapTables(el);
  if (NEW_UI) { shortenLeads(el); tidy(el); stage(el); }
  enter(el);
}

/** Let the headline figures settle into place: each number counts up from just below its value. Text is rebuilt with the same format, then restored exactly. */
function settleNumbers(el: HTMLElement): void {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.querySelectorAll<HTMLElement>(NEW_UI ? '.kpi .value, .g-borrow .big, .gs .fig, .g-help .v, .dl b, .odds b' : '.kpi .value').forEach((v) => {
    const walker = document.createTreeWalker(v, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/\d/.test(n.nodeValue ?? '') && !/^\s*SAR\s*$/.test(n.nodeValue ?? '')) { node = n as Text; break; }
    const m = node && /(-?)(\d[\d,]*)(\.\d+)?/.exec(node.nodeValue!);
    if (!node || !m) return;
    const original = node.nodeValue!;
    const target = Number(`${m[2]!.replace(/,/g, '')}${m[3] ?? ''}`);
    if (!Number.isFinite(target) || target === 0) return;
    const dp = m[3] ? m[3].length - 1 : 0, grouped = m[2]!.includes(',');
    const t0 = performance.now(), dur = 650;
    const fmt = (x: number) => (grouped ? x.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }) : x.toFixed(dp));
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      node!.nodeValue = k >= 1 ? original : original.replace(m[0], `${m[1]}${fmt(target * (0.55 + 0.45 * e))}`);
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** Fill each chart placeholder at its real width, and again if that width changes (window resized, phone turned). */
function paintChart(el: HTMLElement, width: number): void {
  const w = Math.round(width);
  const base = Number(el.dataset.h) || 0;
  // a chart in a card that has room to grow is drawn to the room it has (draft design only)
  const h = el.classList.contains('fill') ? Math.max(base, Math.round(el.clientHeight)) : base;
  const key = `${w}x${h}`;
  if (w < 120 || el.dataset.w === key) return;
  const draw = chartFns.get(Number(el.dataset.cid));
  if (!draw) return;
  const again = el.dataset.w !== undefined;
  el.dataset.w = key;
  el.innerHTML = loc(draw(w, h));
  el.firstElementChild?.setAttribute('aria-label', el.closest('.card')?.querySelector('h3')?.textContent?.trim() || 'Chart');
  if (NEW_UI) drawIn(el);
  if (again) (el.firstElementChild as SVGElement | null)?.style.setProperty('animation', 'none');
}
function watchCharts(): void {
  const sizes = new ResizeObserver((entries) => { for (const e of entries) paintChart(e.target as HTMLElement, e.contentRect.width); });
  const scan = () => document.querySelectorAll<HTMLElement>('#main .chart:not([data-seen])').forEach((el) => {
    el.dataset.seen = '1';
    paintChart(el, el.clientWidth);
    sizes.observe(el);
  });
  new MutationObserver(scan).observe($('#main'), { childList: true, subtree: true });
  scan();
}

/** Play the short fade-in on a view that has just been put on the page (skipped for people who ask for less motion, in CSS). */
function enter(el: HTMLElement): void {
  el.classList.remove('enter');
  void el.offsetWidth;
  el.classList.add('enter');
  settleNumbers(el);
}

function go(to: string): void {
  tab = to;
  if (to !== 'manage' && (!state || stale)) { void load(($('#business') as HTMLSelectElement).value); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  leaveThen(render);
}

/** The chosen tab answers at once, the old screen blurs away, and only then does the new one arrive. */
let leaving = 0;
function leaveThen(show: () => void): void {
  const main = $('#main');
  const mine = ++leaving;
  document.querySelectorAll<HTMLButtonElement>('.tabwrap button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  moveThumb();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !main.firstElementChild) { show(); window.scrollTo({ top: 0 }); return; }
  main.classList.add('leaving');
  window.setTimeout(() => {
    if (mine !== leaving) return; // a newer choice has taken over
    window.scrollTo({ top: 0 });
    show();
    requestAnimationFrame(() => main.classList.remove('leaving'));
  }, 150);
}

/** Glide the white selector under the chosen tab. The first placement is instant; after that it moves with a soft spring. */
function moveThumb(): void {
  document.querySelectorAll<HTMLElement>('.tabs').forEach((bar) => {
    const thumb = bar.querySelector<HTMLElement>('.thumb')!;
    const on = bar.querySelector<HTMLElement>('button.on');
    thumb.style.opacity = on ? '' : '0'; // the other group of tabs has nothing chosen
    if (!on) return;
    thumb.style.width = `${on.offsetWidth}px`;
    thumb.style.transform = `translateX(${on.offsetLeft}px)`;
    on.scrollIntoView({ block: 'nearest', inline: 'center' });
    requestAnimationFrame(() => { thumb.classList.add('ready'); fadeTabEdges(); });
  });
}
/** When the tabs scroll sideways (phones), soften the edge that has more tabs hidden behind it. */
function fadeTabEdges(): void {
  const bar = $('#tabs');
  bar.classList.toggle('fade-l', bar.scrollLeft > 4);
  bar.classList.toggle('fade-r', bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 4);
}

function render(): void {
  document.querySelectorAll<HTMLButtonElement>('.tabwrap button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  moveThumb();
  if (tab === 'manage') { void renderManage($('#main'), hooks).then(() => { wrapTables($('#main')); enter($('#main')); }); return; }
  if (!state) return;
  const { a } = state;
  if (askOn() && tab === 'stand') { hideTip(); if (renderAsk($('#main'), ($('#business') as HTMLSelectElement).value, a, state.data)) return; }
  if (!a.forecast && tab !== 'stand') {
    fill($('#main'), `<div class="card"><h3>No forecast yet</h3><p>${esc(a.noForecastReason ?? '')}</p></div>`);
    return;
  }
  const views: Record<string, () => string> = { stand: viewStand, weeks: viewWeeks, loan: viewLoan, long: viewLong, stress: viewStress, lender: viewLender, change: viewChange };
  fill($('#main'), views[tab]!());
  if (tab === 'loan') wireLoan();
  if (tab === 'lender') wireLender();
  if (tab === 'weeks') { wireAfford(); wireBills(); }
  if (tab === 'stand') wireNote(a);
}

// ---------- Where you stand
/** A brief point, with its lead (the change or gap it names) in bold. */
const pointHtml = (x: Analysis['brief']['points'][number]) =>
  x.lead && x.text.startsWith(x.lead) ? `<b>${esc(x.lead)}</b>${esc(x.text.slice(x.lead.length))}` : esc(x.text);

/** The owner's brief as a timeline (today, the low point, the check-in, what to do) and "How sure is this?". */
function briefHtml(a: Analysis): string {
  const b = a.brief;
  const tone = b.tone === 'good' ? 'comfortable' : b.tone === 'watch' ? 'tight' : 'risky';
  if (!b.stops.length) {
    return `<div class="verdict ${tone}" style="margin-bottom:14px"><div class="h">${esc(b.headline)}</div>
      <ul>${b.points.map((x) => `<li>${pointHtml(x)}</li>`).join('')}</ul></div>`;
  }
  const at = (place: string) => b.points.filter((x) => x.place === place);
  const stops = b.stops.map((s) => `
    <li class="tl-stop ${s.tone}">
      <div class="tl-when">${esc(s.when)}</div>
      <div class="tl-fig">${esc(s.figure)}</div>
      ${s.caption ? `<div class="tl-cap">${esc(s.caption)}</div>` : ''}
      ${at(s.id).map((x) => `<p>${pointHtml(x)}</p>`).join('')}
    </li>`).join('');
  const borrow = at('borrow').map((x) => `<p class="tl-borrow">${esc(x.text)}</p>`).join('');

  return `
  <div class="verdict ${tone} tl-head">${esc(b.headline)}</div>
  <div class="card tl">
    <ol class="tl-stops">${stops}</ol>
    ${borrow}
  </div>
  ${sureCard(a)}`;
}

/** "How sure is this?": which of the last 12 months have a statement, and the gaps that hold the picture back. */
function sureCard(a: Analysis): string {
  const at = (place: string) => a.brief.points.filter((x) => x.place === place);
  // how sure: which of the last 12 months have a statement, and the gaps that hold the picture back
  const p = a.position, dq = p.dataQuality;
  const last12 = p.months.slice(-12);
  const cells = last12.map((r) => `<li class="${r.held ? 'held' : 'gap'}"${pointTip(formatMonth(r.month), [['Statement', r.held ? 'held' : 'missing, left out of every average']])} tabindex="0">
      <span class="sr">${esc(formatMonth(r.month))}: ${r.held ? 'held' : 'missing'}</span><i></i><span aria-hidden="true">${esc(formatMonth(r.month).slice(0, 3))}</span></li>`).join('');
  const gaps = at('sure');
  const missing = last12.length - dq.monthsHeld;
  const caption = `${dq.monthsHeld} month${dq.monthsHeld === 1 ? '' : 's'} of statements held${missing > 0 ? ` · dashed: ${missing} missing` : ''}`;
  const items = gaps.length
    ? gaps.map((x) => `<li><span class="light ${x.tone ?? 'watch'}" role="img" aria-label="${x.tone === 'concern' ? 'Holds it back most' : 'Worth fixing'}"></span><span>${pointHtml(x)}</span></li>`).join('')
    : `<li><span class="light good" role="img" aria-label="Fine"></span><span>A full year of statements from the main account: nothing is holding the picture back.</span></li>`;

  return `<div class="card sure">
    <h3>How sure is this?</h3>
    <ol class="sure-strip" aria-label="Statements held for each of the last ${last12.length} months">${cells}</ol>
    <div class="sure-cap">${esc(caption)}</div>
    <ul class="sure-items">${items}</ul>
  </div>`;
}

function viewStand(): string {
  const { a } = state!;
  const p = a.position;
  const held = p.months.filter((r) => r.held).slice(-12);
  const sig = (id: string) => p.signals.find((s) => s.id === id)?.status ?? '';
  const av = p.average;
  const months = `${held.length} full month${held.length === 1 ? '' : 's'}`;
  const src = {
    cash: { how: 'The balance on the last statement line on or before the date above.', inputs: [['Balance', sar(p.cash)], ['Overdraft limit', p.overdraftLimit ? sar(p.overdraftLimit) : 'none']], from: 'Bank statements held in Nexa.', go: 'weeks' },
    moneyIn: { how: `Everything that came into the account, averaged over the ${months} held in the last 12. The trend compares the ${p.trend.basis}.`,
      inputs: [['Average a month', sar(av.moneyIn)], ['Months held', String(held.length)], ['Trend', pct(p.trend.change)]], from: SRC.statements, go: 'long' },
    margin: { how: 'Cash from trading ÷ money in. Cash from trading is money in less suppliers, running costs, and tax and zakat — before loan payments and owner drawings.',
      inputs: [['Money in', sar(av.moneyIn)], ['− Suppliers', sar(av.suppliers)], ['− Running costs', sar(av.runningCosts)], ['− Tax & zakat', sar(av.taxes)], ['= Cash from trading', sar(av.surplusBeforeDebt)], ['Margin', pct(p.margins.operating)]], from: `${SRC.statements} Averages a month.` },
    free: { how: 'Cash from trading less what goes to lenders and to the owner, a month on average.',
      inputs: [['Cash from trading', sar(av.surplusBeforeDebt)], ['− Lenders', sar(av.debt)], ['− Owner drawings', sar(av.owner)], ['= Left', sar(av.freeCash)]], from: SRC.statements, go: 'change' },
    cushion: { how: 'Cash in the bank ÷ normal weekly outgoings. Outgoings are everything paid out over the last 13 weeks (suppliers, running costs, loans, tax and VAT; not owner drawings) ÷ 13.',
      inputs: [['Cash now', sar(p.cash)], ['Weekly outgoings', sar(p.weeklyOutgoings)], ['Cushion', p.bufferWeeks === null ? '–' : `${p.bufferWeeks.toFixed(1)} weeks`]], from: SRC.recent, go: 'weeks' },
    cover: { how: 'Cash from trading ÷ what the business pays lenders each month. Loan payments are those seen on the statements over the last 3 months, plus any instalment the credit report shows that the statements do not.',
      inputs: [['Cash from trading', sar(av.surplusBeforeDebt)], ['Seen on statements', sar(p.debt.seenMonthly)], ...p.debt.unseen.map((u) => [`+ ${u.lender} (credit report only)`, sar(u.instalment)] as [string, string]), ['= To lenders a month', sar(p.debt.serviceMonthly)], ['Cover', times(p.debt.cover)]], from: SRC.bureau, go: 'lender' },
  } satisfies Record<string, Src>;
  const kpis = `<div class="grid kpis">
    ${kpi('Cash in the bank now', sar(p.cash), p.overdraftLimit ? `overdraft limit ${sar(p.overdraftLimit)}` : 'no overdraft', p.cash < 0 ? 'concern' : '', src.cash, spark((a.forecast?.history ?? []).slice(-12).map((h) => h.balance), p.cash < 0 ? 'concern' : 'good'))}
    ${kpi('Money in a month', sar(p.average.moneyIn), `trend ${pct(p.trend.change)} · ${esc(p.trend.basis)}`, sig('trend'), src.moneyIn, spark(held.map((r) => r.inflow), (sig('trend') || 'good') as 'good'))}
    ${kpi('Cash margin from trading', pct(p.margins.operating), `after suppliers and running costs`, sig('margin'), src.margin, spark(held.map((r) => (r.inflow ? r.surplusBeforeDebt / r.inflow : 0)), (sig('margin') || 'good') as 'good'))}
    ${kpi('Left after debt and drawings', sar(p.average.freeCash), `a month · ${pct(p.margins.afterDrawings)} of money in`, p.average.freeCash < 0 ? 'concern' : '', src.free, spark(held.map((r) => r.freeCash), p.average.freeCash < 0 ? 'concern' : 'good'))}
    ${kpi('Cash cushion', p.bufferWeeks === null ? '–' : `${p.bufferWeeks.toFixed(1)} weeks`, `of normal outgoings (${sar(p.weeklyOutgoings)} a week)`, sig('buffer'), src.cushion, cushionMeter(p.bufferWeeks, sig('buffer') as 'good' | 'watch' | 'concern'))}
    ${kpi('Debt cover', times(p.debt.cover), p.debt.serviceMonthly ? `${sar(p.debt.serviceMonthly)} a month to lenders` : 'no loan payments', sig('cover'), src.cover, coverMeter(p.debt.cover, coverFloor(), sig('cover') as 'good' | 'watch' | 'concern'))}
  </div>`;
  if (!NEW_UI && a.forecast) {
    // Today, owner first: the answer, this week, what helps and room to borrow; the detail and the checks folded away
    const e = a.expectedVsActual;
    const held12 = p.months.slice(-12).filter((r) => r.held).length;
    return `
  <h2>${esc(a.name)} today</h2>
  ${todayHero(a, heroChart(a))}
  <div class="o-row">${thisWeekCard(a)}${helpCard(a)}${borrowCard(a)}</div>
  ${payersCard(a)}
  ${fold('fold-detail', 'The detail behind these numbers', 'Money in and out each month, margins, cushion, debt cover, what the statements say, seasons',
    `<p class="lead">Read from the bank statements, VAT returns and credit report held in Nexa. Averages are over the last full months held; a month with no statement is left out, never counted as zero.</p>
    ${kpis}${monthsAndSignals(a, held)}<div style="margin-top:14px">${seasonsCard(a)}</div>`)}
  ${fold('fold-sure', 'How sure are we?', `Grade ${p.dataQuality.grade} · ${held12} of 12 months held${e ? ` · ${e.status === 'in line' ? 'the last two weeks landed inside the forecast' : e.status === 'below' ? 'the last two weeks came in below the forecast' : 'the last two weeks came in above the forecast'}` : ''}`,
    `${sureCard(a)}${nowAndExpected(a)}${gradeCard(a)}`)}`;
  }
  return `
  <h2>Where ${esc(a.name)} stands today</h2>
  ${NEW_UI ? (glanceTop(a, briefHtml(a), sureNew(a, (pl) => a.brief.points.filter((x) => x.place === pl))) ?? briefHtml(a)) : briefHtml(a)}
  ${noteCard(a)}
  <p class="lead">The detail behind it, read from the bank statements, VAT returns and credit report held in Nexa. Averages are over the last full months held; a month with no statement is left out, never counted as zero.</p>
  ${kpis}
  ${nowAndExpected(a)}
  ${payersCard(a)}
  ${NEW_UI ? standRows(a, held) : standRowsClassic(a, held)}`;
}

/** The lower half of "Where you stand", as the classic design draws it. */
function monthsAndSignals(a: Analysis, held: Analysis['position']['months']): string {
  const p = a.position;
  const tone = (s: 'good' | 'watch' | 'concern') => s;
  return `<div class="grid two">
    <div class="card">
      <h3>The last 12 months</h3>
      ${barChart(held.map((r) => formatMonth(r.month)), [
        { values: held.map((r) => r.inflow), color: '#b9c9ef', name: 'Money in' },
        { values: held.map((r) => r.surplusBeforeDebt), color: 'var(--accent)', name: 'Cash from trading' },
        { values: held.map((r) => r.freeCash), color: 'var(--good)', name: 'Left after debt and drawings' },
      ])}
      ${legend([['#b9c9ef', 'Money in'], ['var(--accent)', 'Cash from trading'], ['var(--good)', 'Left after debt and drawings']])}
      ${split(p)}
    </div>
    <div class="card">
      <h3>What the statements say</h3>
      <ul class="signals">${p.signals.map((s) => `<li><span><span class="pill ${tone(s.status)}">${s.status === 'good' ? 'Good' : s.status === 'watch' ? 'Watch' : 'Concern'}</span></span><span><span class="t">${esc(s.title)}</span><br><span class="d">${esc(s.detail)}</span></span></li>`).join('')}</ul>
    </div>
  </div>`;
}

/** How sure the figures are: the data grade, the reasons for it and the input checks. */
function gradeCard(a: Analysis): string {
  const dq = a.position.dataQuality;
  return `<div class="card">
      <h3>How sure the figures are — grade ${dq.grade}</h3>
      <ul class="small" style="margin:0;padding-left:18px">${dq.reasons.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>Every month held in full, on the account the business trades through.</li>'}</ul>
      ${dq.bandWidening > 1 ? `<p class="small">Forecast ranges are drawn ${Math.round((dq.bandWidening - 1) * 100)}% wider because of this.</p>` : ''}
      <p class="small"><b>Input checks</b> (${num(a.audit.inputCheck.linesUsed)} of ${num(a.audit.inputCheck.linesIn)} lines used):</p>
      <ul class="small" style="margin:0;padding-left:18px">${a.audit.inputCheck.problems.map((x) => `<li>${esc(x.message)} (${num(x.count)}${x.amount ? `, SAR ${num(x.amount)}` : ''})</li>`).join('') || '<li>No problems found.</li>'}</ul>
    </div>`;
}

/** Seasons the business feels: how Ramadan, the Eids and holidays move its sales. */
function seasonsCard(a: Analysis): string {
  const p = a.position;
  return `<div class="card">
      <h3>Seasons the business feels</h3>
      <table><tr><th>Period</th><th>Sales vs normal</th><th>From own history</th></tr>
      ${p.seasonality.map((s) => `<tr><td>${esc(s.event.replace(/-/g, ' '))}</td><td>${pct(s.factor - 1, 0)}</td><td>${s.own === null ? 'industry pattern' : `${pct(s.own - 1, 0)} over ${s.daysSeen} days`}</td></tr>`).join('')}</table>
    </div>`;
}

/** The 13 weeks ahead for the Today card: the last four weeks, the most likely path and its range, and the overdraft limit. */
function heroChart(a: Analysis): string {
  const f = a.forecast!;
  const rules: ChartOpts['rules'] = f.overdraftLimit ? [{ value: -f.overdraftLimit, label: 'overdraft limit', tone: 'limit' }] : [{ value: 0, label: 'zero', tone: 'zero' }];
  const past = f.history.slice(-4);
  return `${bandChart({ labels: f.weeks.map((w) => day(w.weekStart)), p10: f.weeks.map((w) => w.p10), p50: f.weeks.map((w) => w.p50), p90: f.weeks.map((w) => w.p90) },
    { past: { labels: past.map((h) => day(h.weekStart)), values: past.map((h) => h.balance) }, rules, height: 240 })}
    <div class="o-legend">${legend([['var(--ink)', 'Last 4 weeks'], ['var(--accent)', 'Most likely'], ['var(--band)', '8 in 10 futures']])}<button type="button" class="link" data-go="weeks">Week by week →</button></div>`;
}

/** The lower half of the old "Where you stand", kept for a business with no forecast. */
function standRowsClassic(a: Analysis, held: Analysis['position']['months']): string {
  return `${monthsAndSignals(a, held)}
  <div class="grid half" style="margin-top:14px">${gradeCard(a)}${seasonsCard(a)}</div>`;
}

/** The same content for the new design: rows that line up, the split of each SAR 100 beside the seasons, and the data checks as one wide card. */
function standRows(a: Analysis, held: Analysis['position']['months']): string {
  const p = a.position, dq = p.dataQuality, ic = a.audit.inputCheck;
  const problems = ic.problems.map((x) => `<li>${esc(x.message)} (${num(x.count)}${x.amount ? `, SAR ${num(x.amount)}` : ''})</li>`).join('');
  return `<div class="grid two">
    <div class="card">
      <h3>The last 12 months</h3>
      ${barChart(held.map((r) => formatMonth(r.month)), [
        { values: held.map((r) => r.inflow), color: '#b9c9ef', name: 'Money in' },
        { values: held.map((r) => r.surplusBeforeDebt), color: 'var(--accent)', name: 'Cash from trading' },
        { values: held.map((r) => r.freeCash), color: 'var(--good)', name: 'Left after debt and drawings' },
      ], 260)}
      ${legend([['#b9c9ef', 'Money in'], ['var(--accent)', 'Cash from trading'], ['var(--good)', 'Left after debt and drawings']])}
    </div>
    <div class="card">${signalsNew(p.signals)}</div>
  </div>
  <div class="grid half">
    <div class="card">
      <h3>Seasons the business feels</h3>
      <table><tr><th>Period</th><th>Sales vs normal</th><th>From own history</th></tr>
      ${p.seasonality.map((s) => `<tr><td>${esc(s.event.replace(/-/g, ' '))}</td><td>${pct(s.factor - 1, 0)}</td><td>${s.own === null ? 'industry pattern' : `${pct(s.own - 1, 0)} over ${s.daysSeen} days`}</td></tr>`).join('')}</table>
    </div>
    <div class="card"><h3>Where each SAR 100 that comes in goes</h3>${split(p, true)}</div>
  </div>
  <div class="grid one"><div class="card">
    <h3>How sure the figures are — grade ${dq.grade}</h3>
    <div class="duo">
      <div>
        <ul class="small">${dq.reasons.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>Every month held in full, on the account the business trades through.</li>'}</ul>
        ${dq.bandWidening > 1 ? `<p class="small">Forecast ranges are drawn ${Math.round((dq.bandWidening - 1) * 100)}% wider because of this.</p>` : ''}
      </div>
      <div>
        <div class="checks"><span>Input checks</span><b>${num(ic.linesUsed)} of ${num(ic.linesIn)} lines used</b></div>
        <div class="usedbar"><span style="width:${Math.min(100, (ic.linesUsed / Math.max(1, ic.linesIn)) * 100).toFixed(1)}%"></span></div>
        <ul class="small">${problems || '<li>No problems found.</li>'}</ul>
      </div>
    </div>
  </div></div>`;
}

/** Where each SAR 100 that comes in goes: one bar split by use, each part explaining itself. */
function split(p: Analysis['position'], bare = false): string {
  const av = p.average;
  if (!(av.moneyIn > 0)) return '';
  const parts = [
    ['Suppliers', av.suppliers, '#8fa9e6'], ['Running costs', av.runningCosts, '#5b82dc'], ['Tax & zakat', av.taxes, '#a7b4cc'],
    ['Lenders', av.debt, '#8a5cc2'], ['Owner', av.owner, '#c8a24a'], ['Left', av.freeCash, 'var(--good)'],
  ] as const;
  const per100 = (v: number) => (100 * v) / av.moneyIn;
  const tipOf = (name: string, v: number) => pointTip(name, [['A month on average', sar(v)], ['Out of every SAR 100 in', `SAR ${per100(v).toFixed(1)}`], ['Months averaged', String(p.months.filter((r) => r.held).slice(-12).length)]]);
  const shown = parts.filter(([, v]) => v > 0);
  const total = shown.reduce((t, [, v]) => t + v, 0);
  return `<div class="split${bare ? ' bare' : ''}">
    ${bare ? '' : '<div class="split-h">Where each SAR 100 that comes in goes</div>'}
    <div class="split-bar">${shown.map(([n, v, c]) => `<span${tipOf(n, v)} tabindex="0" style="width:${(100 * v / total).toFixed(2)}%;background:${c}"></span>`).join('')}</div>
    <div class="split-keys">${parts.map(([n, v, c]) => `<span class="key"${tipOf(n, v)} tabindex="0"><i style="background:${v < 0 ? 'var(--concern)' : c}"></i>${esc(n)}<b class="${v < 0 ? 'concern' : ''}">${per100(v).toFixed(1)}</b></span>`).join('')}</div>
  </div>`;
}

/** The bridge between backward and forward: this month so far (reserving methods) and the last two weeks against forecast. */
function nowAndExpected(a: Analysis): string {
  const n = a.nowcast, e = a.expectedVsActual;
  const nc = n ? `
    <h3>This month so far — ${esc(formatMonth(n.month))}, day ${n.daysSeen} of ${n.daysInMonth}</h3>
    <p style="margin:0 0 8px">${sar(n.soFar)} in so far. The month is heading for <b>${sar(n.pick.ultimate)}</b> (80% range ${num(n.pick.low)} – ${num(n.pick.high)}).</p>
    <table><tr><th>Method</th><th>Whole month</th></tr>
      <tr><td>Chain ladder (past months' build-up by this day)</td><td>${num(n.chainLadder.ultimate)} ± ${num(n.chainLadder.se)}</td></tr>
      <tr><td>Bornhuetter–Ferguson (so far + forecast for the rest)</td><td>${num(n.bornhuetterFerguson)}</td></tr>
      <tr><td>Benktander (the two blended by how much is in)</td><td><b>${num(n.benktander)}</b></td></tr>
      <tr><td>Forecast before the month began</td><td>${num(n.prior)}</td></tr></table>
    <p class="small">By day ${n.daysSeen} a month normally has ${pct(n.reportedShare, 0)} of its money in. ${n.actualVsExpected !== null ? `This month is at ${pct(n.actualVsExpected, 0)} of what is normal by now.` : ''}</p>`
    : `<h3>This month so far</h3><p class="small">The month has only just started. Pick a mid-month date above to see the month-in-progress estimate (chain ladder and Bornhuetter–Ferguson, as actuaries use for claims still coming in).</p>`;
  const ae = e ? `
    <h3>Last two weeks against the forecast made two weeks ago</h3>
    <p style="margin:0 0 8px" class="${e.status === 'below' ? 'concern' : e.status === 'above' ? 'good' : ''}">${esc(e.note)}</p>
    <table><tr><th></th><th>Actual</th><th>Forecast</th><th>Range then</th><th>Landed at</th></tr>
      <tr><td>Money in</td><td>${num(e.moneyIn.actual)}</td><td>${num(e.moneyIn.p50)}</td><td class="rng">${num(e.moneyIn.p10)} – ${num(e.moneyIn.p90)}</td><td>${ordinal(Math.round(e.moneyIn.percentile * 100))} pct</td></tr>
      <tr><td>Cash at the end</td><td>${num(e.balance.actual)}</td><td>${num(e.balance.p50)}</td><td class="rng">${num(e.balance.p10)} – ${num(e.balance.p90)}</td><td>${ordinal(Math.round(e.balance.percentile * 100))} pct</td></tr></table>
    <p class="small">Tested: when sales fell 25% for good, this check noticed in about a week; the usual month-end checks took 4 to 7 weeks.</p>`
    : '<h3>Last two weeks against forecast</h3><p class="small">Not enough history before two weeks ago to check.</p>';
  if (NEW_UI && !n) return `<div class="grid half"><div class="card">${ae}</div></div>`;
  return `<div class="grid half" style="margin-bottom:14px"><div class="card">${nc}</div><div class="card">${ae}</div></div>`;
}

function survivalChart(labels: string[], survival: number[]): string {
  if (NEW_UI && Math.min(...survival) >= 0.995) return calm('Clear of trouble in every month', survival.map((s, i) => ({ label: labels[i]!, tip: chance(s), tone: 'good' as const })));
  const pctv = survival.map((s) => s * 100);
  const floor = Math.max(0, Math.floor((Math.min(...pctv, 90) - 8) / 5) * 5);
  return bandChart({ labels, p10: pctv, p50: pctv, p90: pctv }, { height: 170, domain: [floor, 100], ticks: Math.min(5, (100 - floor) / 5), unit: '%', rules: [{ value: 90, label: '90% safe', tone: 'safety' }],
    tip: (i) => [['Futures still clear of trouble', chance(survival[i]!)]] });
}

// ---------- Stress test
function viewStress(): string {
  const { a } = state!;
  const s = a.stress;
  if (!s) return '<div class="card">No stress test for this business.</div>';
  const b = s.breakingPoint;
  const base = s.scenarios[0]!;
  const search = (what: string) => `Found by searching: ${what} by more and more, for good, running the same futures again each time, until the answer turns.`;
  const sim = SRC.sim(1500);
  const src = {
    sales: { how: search('sales are cut') + ' This is the cut at which trouble within a year becomes more likely than not.', inputs: [['Largest fall it can take', b.salesFall === null ? 'over 90%' : pct(b.salesFall, 0)], ['Chance of trouble in 12 months today', chance(base.probTrouble12m)]], from: sim },
    suppliers: { how: search('supplier prices are raised') + ' The rise at which trouble within a year becomes more likely than not.', inputs: [['Largest rise it can take', b.supplierRise === null ? 'over 50%' : pct(b.supplierRise, 0)], ['Suppliers today, a month', sar(a.position.average.suppliers)]], from: sim },
    cover: { how: search('sales are cut') + ' This is the cut at which cash from trading no longer pays what is owed to lenders (debt cover under 1×).', inputs: [['Paid to lenders a month', sar(a.position.debt.serviceMonthly)], ['Debt cover today', times(a.position.debt.cover)]], from: `${sim} Loan payments from the statements and credit report.`, go: 'lender' },
  } satisfies Record<string, Src>;
  const cell = (v: number, ref: number, better: 'high' | 'low', fmt: (x: number) => string) => {
    const worse = better === 'high' ? v < ref - 1e-9 : v > ref + 1e-9;
    return `<td class="${worse ? 'down' : ''}">${fmt(v)}</td>`;
  };
  return `
  <h2>Stress test</h2>
  <p class="lead">The way insurers test their own solvency: run plausible bad things through the whole forecast, on the same futures as today, and then work backwards from failure to find how much room there really is.</p>
  <div class="grid kpis">
    ${kpi('Sales could fall', b.salesFall === null ? 'over 90%' : b.salesFall === 0 ? 'no room' : pct(b.salesFall, 0),
      'for good, before trouble within a year is more likely than not', b.salesFall !== null && b.salesFall < 0.1 ? 'concern' : b.salesFall !== null && b.salesFall < 0.2 ? 'watch' : 'good', src.sales)}
    ${kpi('Supplier prices could rise', b.supplierRise === null ? 'over 50%' : b.supplierRise === 0 ? 'no room' : pct(b.supplierRise, 0),
      'with the same effect', b.supplierRise !== null && b.supplierRise < 0.05 ? 'concern' : b.supplierRise !== null && b.supplierRise < 0.1 ? 'watch' : 'good', src.suppliers)}
    ${kpi('Loans stop being covered', b.salesFallToCoverOne === null ? (a.position.debt.serviceMonthly ? 'over 90% fall' : 'no loans') : b.salesFallToCoverOne === 0 ? 'already' : `at a ${pct(b.salesFallToCoverOne, 0)} fall`,
      'when cash from trading no longer pays the lenders', b.salesFallToCoverOne !== null && b.salesFallToCoverOne < 0.15 ? 'concern' : 'good', src.cover)}
  </div>
  <div class="card scroll cmp">
    ${NEW_UI ? '<h3>What each bad thing does</h3>' : ''}<table>
      <tr><th>What happens</th><th>Chance of trouble, 13 weeks</th><th>Lowest cash, 13 weeks (cautious)</th><th>Chance of trouble, 12 months</th><th>Cash in 12 months (likely)</th><th>Weakest debt cover</th></tr>
      ${s.scenarios.map((x) => `<tr><td style="white-space:normal">${esc(x.name)}</td>
        ${cell(x.probTrouble13, base.probTrouble13, 'low', chance)}${cell(x.lowestCash13P10, base.lowestCash13P10, 'high', num)}
        ${cell(x.probTrouble12m, base.probTrouble12m, 'low', chance)}${cell(x.cashIn12MonthsP50, base.cashIn12MonthsP50, 'high', num)}
        <td>${times(x.lowestDebtCoverP50)}</td></tr>`).join('')}
    </table>
    <p class="small">“Trouble” means going past the overdraft limit, or below zero with no overdraft. Red marks a figure worse than today's.</p>
  </div>`;
}

// ---------- Lender's view
function viewLender(): string {
  const { a, loan } = state!;
  const cn = a.creditNow;
  const buf = a.longRun!.solvencyBuffer;
  const defaultRule = 'Default means the account sits past its limit at three month-ends in a row (about 90 days past due).';
  const src = {
    pd: { how: `The share of simulated futures, with the loans already held, that reach default. ${defaultRule}`, inputs: cn ? [['Within 12 months', chance(cn.pd12m)], ['Within 3 years', chance(cn.pdLifetime)], ['IFRS 9 stage', String(cn.stage)]] : [], from: `${SRC.sim(800)} Loans from the credit report.` },
    ecl: { how: 'Expected credit loss = chance of default × loss when it happens × amount owed, summed month by month and discounted. Stage 1 counts 12 months; stages 2 and 3 count the whole life.',
      inputs: cn ? [['Amount owed', sar(cn.exposure)], ['Loss when it happens', pct(cn.lgd, 0)], ['12-month loss', sar(cn.ecl12m)], ['Lifetime loss', sar(cn.eclLifetime)]] : [], from: `Credit report held in Nexa, the simulated futures, and loss-given-default from ${creditSettingFrom('Loss given default')}.` },
    buffer: { how: 'Cash that would have to be added today so the account stays inside its limit for 12 months in all but the worst futures: the 1-in-200 and 1-in-20 shortfalls.', inputs: [['1 in 200', sar(buf.oneIn200)], ['1 in 20', sar(buf.oneIn20)]], from: SRC.sim(1500) },
  } satisfies Record<string, Src>;
  return `
  <h2>The lender's view</h2>
  <p class="lead">The same simulated futures, read the way a lender and its regulator read a loan: the chance of default month by month, the IFRS 9 provision, the Basel capital to hold, and the price that pays for all of it. Default here means the account sits past its limit at three month-ends in a row (about 90 days past due), a stand-in until Nexa's own default flag is read.</p>
  <p class="small" style="margin-top:-6px">All indicative: the bank's own systems set the provision, capital and price, and the bank's Nexa Scorecard grades the business. These figures feed them; they do not replace them.</p>
  <div class="grid kpis">
    ${kpi('Debt already held: chance of default, 12 months', cn ? chance(cn.pd12m) : '–', cn ? `${chance(cn.pdLifetime)} over 3 years · IFRS 9 stage ${cn.stage}` : '', cn && cn.pd12m >= 0.2 ? 'concern' : cn && cn.pd12m >= 0.05 ? 'watch' : 'good', cn ? src.pd : undefined)}
    ${kpi('Provision on debt already held', cn ? sar(cn.stage === 1 ? cn.ecl12m : cn.eclLifetime) : '–', cn ? `${cn.stage === 1 ? '12-month' : 'lifetime'} expected credit loss on ${sar(cn.exposure)} owed` : '', '', cn ? src.ecl : undefined)}
    ${kpi('Cash buffer for a 1-in-200 year', sar(buf.oneIn200), `cash to add today to stay inside the limit for 12 months in all but 1 future in 200 · 1 in 20: ${sar(buf.oneIn20)}`, buf.oneIn200 > 0 ? 'watch' : 'good', src.buffer)}
  </div>
  ${reasonsCard(a.defaultReasons, 'Why the debt already held carries the default chance it does')}
  ${macroCard()}
  ${viewFindings(true)}
  <div id="book-out"></div>
  <div class="card" style="margin-bottom:14px"><p style="margin:0">The loan being looked at: <b>${sar(loan.amount)}</b> over ${loan.tenorMonths} months at ${pct(loan.annualRate)} ${loan.rateType}, fee ${pct(loan.feePct, 2)}. Change it on the <b>Borrowing</b> tab.</p></div>
  <div id="lender-out"><p class="busy">Working out the lender's view…</p></div>`;
}

/** The default chance under Saudi macro scenarios (Vasicek link, Basel's own correlation), for IFRS 9. */
function macroCard(): string {
  const mo = state!.a.quant?.macro;
  if (!mo || mo.pd < 0.005) return '';
  return `<div class="card" style="margin-bottom:14px">
    <h3>The economy and this business's default chance (IFRS 9)</h3>
    <p style="margin:0 0 8px">Default chances bend sharply in a downturn, so weighting the scenarios gives <b>${chance(mo.weighted)}</b> against <b>${chance(mo.scenarios.find((x) => x.id === 'base')?.pd ?? mo.pd)}</b> in the central case alone: ${pct(mo.uplift, 0)} more provision from the weighting itself.</p>
    <table><tr><th style="text-align:left">Scenario</th><th>Weight</th><th>State of the economy</th><th>Default, 12 months</th></tr>
      ${mo.scenarios.map((x) => `<tr><td style="text-align:left;white-space:normal">${esc(x.name)}</td><td>${pct(x.weight, 0)}</td><td>${x.z >= 0 ? '+' : ''}${x.z.toFixed(2)}</td><td>${chance(x.pd)}</td></tr>`).join('')}
      <tr><td style="text-align:left"><b>Weighted</b></td><td></td><td></td><td><b>${chance(mo.weighted)}</b></td></tr></table>
    <p class="small">The one-factor model behind Basel IRB, with this loan's own asset correlation (${mo.rho.toFixed(3)}): averaged over every state of the economy it gives back the business's own default chance, and each scenario moves it as the economy would. ${mo.source === 'stand-in' ? 'The scenarios’ economy states are stand-ins until the link is fitted on the bank’s own yearly default rates against oil, non-oil PMI and spending (BFM fits it in one step once that history is read).' : 'The economy states come from the link fitted on the bank’s own default history.'}</p>
  </div>`;
}

interface BookFile {
  jointBadYears: { expectedLoss: number; loans: number; leftOut: string[]; capitalRatio: number | null; jointPairs: { gaussian: number; t4: number; ratio: number | null; borrowers: number } };
  payerShocks: { payer: string; extraExpectedLoss: number; knockOn: number; exposedShare: number; hit: { id: string; name: string; channel: string; dependence: number; monthsOfBuffer: number | null; pd: number; pdStressed: number; extraExpectedLoss: number }[] }[];
  validation: null | {
    coverage: { weeks: number; inside: number; kupiecAllWeeks: { pValue: number }; purged: { n: number; inside: number; pValue: number } };
    clustering: { n: number; independencePValue: number; conditionalCoveragePValue: number };
    whereOutcomesLand: { belowP10: number; p10toP50: number; p50toP90: number; aboveP90: number; pValue: number };
    dieboldMariano: { glmVsClassic: { n: number; dm: number; pValue: number }; glmVsFlatBalance: { n: number; dm: number; pValue: number; meanMissDiffWeeks: number } };
  };
}
let bookFile: Promise<BookFile | null> | null = null;

/** The bank's whole book: a payer stopping, joint bad years, and how the forecasts are tested. Sample book only. */
function bookHtml(b: BookFile): string {
  // a borrower already near-certain to default is a provision, not a contagion risk
  const shocks = b.payerShocks.map((x) => ({ ...x, hit: x.hit.filter((h) => h.pd < 0.5) })).filter((x) => x.hit.length && x.extraExpectedLoss >= 100).slice(0, 4);
  const v = b.validation;
  const pv = (p: number) => (p < 0.001 ? 'under 0.001' : p.toFixed(3));
  const pass = (p: number) => `<span class="${p >= 0.05 ? 'good' : 'concern'}">${p >= 0.05 ? 'passes' : 'fails'}</span>`;
  const jp = b.jointBadYears.jointPairs;
  return `${shocks.length ? `<div class="card" style="margin-bottom:14px">
    <h3>Across the bank's book: if a customer's own customer stops paying</h3>
    <p class="small" style="margin:0 0 8px">Only the bank sees every borrower's payers. Each named payer is stopped in turn; each borrower it pays is run again on its own futures with that money gone, and any borrower that is another's customer passes the loss on (a second round, DebtRank). Sample book of ${esc(String(b.payerShocks.length ? new Set(b.payerShocks.flatMap((x) => x.hit.map((h) => h.id))).size : 0))} borrowers with named payers.</p>
    <table><tr><th style="text-align:left">If this payer stops</th><th style="text-align:left">Who is hit</th><th>Share of money in</th><th>Months of cash</th><th>Default, 12 months</th><th>Extra expected loss</th></tr>
      ${shocks.flatMap((x) => x.hit.map((h, i) => `<tr><td style="text-align:left;white-space:normal">${i === 0 ? `<b>${esc(x.payer)}</b>` : ''}</td><td style="text-align:left;white-space:normal">${esc(h.name)}${h.channel === 'knock-on' ? ' (knock-on)' : ''}</td><td>${pct(h.dependence, 0)}</td><td>${h.monthsOfBuffer === null ? '–' : h.monthsOfBuffer.toFixed(1)}</td><td>${chance(h.pd)} → <b>${chance(h.pdStressed)}</b></td><td>${sar(h.extraExpectedLoss)}</td></tr>`)).join('')}</table>
    <p class="small">Joint bad years: Saudi SMEs share the oil and spending cycle, which the Gaussian copula behind Basel understates. With the same correlations, a Student-t copula ${jp.ratio ? `makes two borrowers defaulting in the same year ${jp.ratio}× as likely` : 'adds nothing measurable in this sample book, where one borrower carries almost all the default chance'}${b.jointBadYears.leftOut.length ? ` (${esc(b.jointBadYears.leftOut.join(', '))} left out: already near-certain to default, a provision rather than a tail risk)` : ''}. On a 60-loan test book it needed 2.1× the capital.</p>
  </div>` : ''}
  ${v ? `<div class="card" style="margin-bottom:14px">
    <h3>How BFM's forecasts are tested (the checks a bank validator runs)</h3>
    <table><tr><th style="text-align:left">Test</th><th>Result</th><th>p-value</th><th></th></tr>
      <tr><td style="text-align:left;white-space:normal">Kupiec: do 8 in 10 outcomes land inside the range? (${v.coverage.weeks} past weeks)</td><td>${pct(v.coverage.inside, 1)}</td><td>${pv(v.coverage.kupiecAllWeeks.pValue)}</td><td>${pass(v.coverage.kupiecAllWeeks.pValue)}</td></tr>
      <tr><td style="text-align:left;white-space:normal">The same on forecasts that share no outcome days (${v.coverage.purged.n})</td><td>${pct(v.coverage.purged.inside, 1)}</td><td>${pv(v.coverage.purged.pValue)}</td><td>${pass(v.coverage.purged.pValue)}</td></tr>
      <tr><td style="text-align:left;white-space:normal">Christoffersen: do misses bunch together? (${v.clustering.n})</td><td>independent</td><td>${pv(v.clustering.independencePValue)}</td><td>${pass(v.clustering.independencePValue)}</td></tr>
      <tr><td style="text-align:left;white-space:normal">Where outcomes land: 10% / 40% / 40% / 10% expected</td><td>${[v.whereOutcomesLand.belowP10, v.whereOutcomesLand.p10toP50, v.whereOutcomesLand.p50toP90, v.whereOutcomesLand.aboveP90].map((x) => Math.round(x * 100)).join(' / ')}%</td><td>${pv(v.whereOutcomesLand.pValue)}</td><td>${pass(v.whereOutcomesLand.pValue)}</td></tr>
      <tr><td style="text-align:left;white-space:normal">Diebold–Mariano: better than "the balance stays where it is"?</td><td>${Math.abs(v.dieboldMariano.glmVsFlatBalance.meanMissDiffWeeks).toFixed(2)} weeks of outgoings ${v.dieboldMariano.glmVsFlatBalance.meanMissDiffWeeks <= 0 ? 'closer' : 'further'}</td><td>${pv(v.dieboldMariano.glmVsFlatBalance.pValue)}</td><td><span class="${v.dieboldMariano.glmVsFlatBalance.pValue < 0.05 ? 'good' : 'concern'}">${v.dieboldMariano.glmVsFlatBalance.pValue < 0.05 ? 'better' : 'no better'}</span></td></tr>
    </table>
    <p class="small">Walk-forward on the sample book: each forecast uses only what was known on its date. A p-value above 0.05 means the test finds no fault. Run on every change, so a bank's model risk team can rerun it on its own data.</p>
  </div>` : ''}`;
}

function wireLender(): void {
  const s = state!;
  // the book is a sample of Saudi borrowers: it says nothing to a lender elsewhere
  bookFile ??= fetch('precomputed/book.json').then((r) => (r.ok ? (r.json() as Promise<BookFile>) : null)).catch(() => null);
  void bookFile.then((b) => { const el = document.querySelector('#book-out'); if (b && el && country() === 'SA' && state === s && tab === 'lender') fill(el as HTMLElement, bookHtml(b)); });
  const credit = creditSettings();
  void cached<LenderResult>(s, { kind: 'lender', loan: s.loan, bandK: s.a.bandK, credit }).then(({ cv, ms, why }) => {
    if (state !== s || tab !== 'lender') return; // the person has moved on
    const el = document.querySelector('#lender-out');
    if (el) fill(el as HTMLElement, reasonsCard(why, 'Why this loan\'s chance of default is what it is') + lenderResult(cv, ms) + forNexaCard(cv));
  }).catch((e: Error) => { const el = document.querySelector('#lender-out'); if (el) el.innerHTML = `<div class="card"><p class="concern" style="margin:0">${esc(e.message)}</p></div>`; });
}

/** The lowest debt cover the bank accepts, as the analysis used it (Nexa's Bank settings, or the 1.25 stand-in). */
function coverFloor(): number { return Number(state!.a.audit.assumptions.debtCoverFloor); }

/** Where a lending setting came from: Nexa's Bank settings, or a stand-in until the bank sets it. */
function creditSettingFrom(key: string): string {
  const hit = state!.a.settingsSource.find((x) => x.setting.toLowerCase().includes(key.toLowerCase()));
  return hit?.from === 'Nexa' ? "Nexa's Bank settings" : 'a stand-in until the bank sets it in Nexa';
}

/** Loss given default and funding cost as the analysis used them: Nexa's Bank settings where given. */
function creditSettings(): { lgd: number; costOfFunds: number } {
  const a = state!.a.audit.assumptions;
  return { lgd: Number(a.lgd), costOfFunds: Number(a.costOfFunds) };
}

/**
 * What BFM hands to Nexa: forward figures for the bank's own Scorecard and early warning (as Library
 * calculations), and which lending settings came from Nexa. BFM keeps no score of its own.
 */
function forNexaCard(cv: CreditView): string {
  const a = state!.a;
  const f = a.forecast;
  const wo = a.position.weeklyOutgoings;
  const rows: [string, string][] = [
    ['Forward: chance of default within 12 months (with this loan)', chance(cv.pd12m)],
    ['Forward: chance of going past the limit in 13 weeks', f ? pct(f.probBeyondLimit, 0) : '–'],
    ['Forward: weeks of outgoings left at the 13-week low (1 in 10)', f && wo > 0 ? ((w: number) => (w >= 0 ? `${w.toFixed(1)} weeks` : `past the limit by ${(-w).toFixed(1)} weeks of outgoings`))((f.lowest.p10 + f.overdraftLimit) / wo) : '–'],
    ['Forward: money in, last two weeks against forecast', a.expectedVsActual?.moneyIn.ratio != null ? pct(a.expectedVsActual.moneyIn.ratio, 0) : '–'],
    ['Forward: sales fall the business can take for a year', a.stress?.breakingPoint.salesFall != null ? pct(a.stress.breakingPoint.salesFall, 0) : '–'],
  ];
  const stand = a.settingsSource.filter((x) => x.from === 'stand-in').map((x) => x.setting);
  return `<div class="card" style="margin-top:14px">
    <h3>For Nexa's Scorecard and early warning</h3>
    <p class="small" style="margin:0 0 8px">BFM does not grade the business: the bank's Nexa Scorecard does. These forward figures go into Nexa as Library calculations, so the bank's own Scorecard and early warning can use them next to the figures from the statements.</p>
    <table>${rows.map(([k, v]) => `<tr><td style="text-align:left;white-space:normal">${esc(k)}</td><td>${v}</td></tr>`).join('')}</table>
    <p class="small" style="margin:8px 0 0">${stand.length ? `Not yet set in Nexa's Bank settings, so BFM used stand-ins: ${esc(stand.join(', '))}. Once the bank sets them in Nexa, BFM uses the bank's figures.` : 'Every lending setting used here comes from Nexa\'s Bank settings.'}</p>
  </div>`;
}

/** Reason codes: what drives the default chance, and how much lower it would be with each fixed. */
function reasonsCard(e: Explanation | null, title: string): string {
  if (!e) return '';
  const rows = e.reasons.slice(0, 5);
  return `<div class="card" style="margin-bottom:14px">
    <h3>${esc(title)}</h3>
    ${rows.length ? `<table><tr><th>Reason</th><th>Lower by, first 12 months</th><th>Lower by, whole term</th></tr>
      ${rows.map((r) => `<tr><td style="text-align:left;white-space:normal">${esc(r.text)}</td><td>${pct(r.pdDrop)}</td><td>${pct(r.pdDropLifetime)}</td></tr>`).join('')}</table>
      ${e.together ? `<p style="margin:8px 0 0"><b>No single fix is enough here.</b> With every one of these fixed at once, the chance within 12 months would be ${pct(e.together.pdDrop)} lower.</p>` : ''}
      <p class="small">Each reason is measured: that one driver set to where a healthy business would have it, the same futures run again. Read the other way round, this is what would lower the price.</p>`
      : '<p class="small" style="margin:0">Nothing measurably raises the chance of default: it is low on every driver.</p>'}
  </div>`;
}

function lenderResult(c: CreditView, ms: MatchedSchedule | null): string {
  const p = c.pricing, k = c.capital;
  const cum = c.pdTerm.map((x) => x.cumulative * 100);
  const pdTop = Math.max(1, Math.ceil(Math.max(...cum) * 1.25));
  const offered = p.offeredRate;
  const sim = SRC.sim(800);
  const src = {
    pd: { how: 'The share of simulated futures, with this loan added, in which the account sits past its limit at three month-ends in a row.', inputs: [['First 12 months', chance(c.pd12m)], ['Whole term', chance(c.pdLifetime)], ['Months covered', String(c.horizonMonths)]], from: sim },
    ecl: { how: 'Chance of default × loss when it happens × amount owed, month by month, discounted. Stage 1 counts the first 12 months; stage 2 and 3 count the whole term.',
      inputs: [['Amount lent', sar(c.exposure)], ['Loss when it happens', pct(c.lgd, 0)], ['12-month loss', sar(c.ecl12m)], ['Lifetime loss', sar(c.eclLifetime)], ['Stage', String(c.stage)]], from: `${sim} Loss-given-default from ${creditSettingFrom('Loss given default')}.` },
    capital: { how: `Basel ${k.approach} formula: from the 12-month default chance, the loss when it happens and the asset correlation, the capital that covers a 1-in-1,000 year.`,
      inputs: [['Default chance used', chance(c.pd12m)], ['Correlation', k.correlation.toFixed(3)], ['Capital per riyal', pct(k.kIrb, 2)], ['Risk weight', pct(k.riskWeightIrb, 0)], ['Standardised instead', pct(k.kStandardised, 1)]], from: 'Basel III IRB and standardised formulas, on the simulated default chance.' },
    rate: { how: 'Funding + expected loss + running cost + return on capital, a year on the balance. If the offered rate is under this, the loan does not pay for its risk.',
      inputs: [['Funding', pct(p.breakdown.funding, 2)], ['Expected loss', pct(p.breakdown.expectedLoss, 2)], ['Running cost', pct(p.breakdown.running, 2)], ['Return on capital', pct(p.breakdown.capital, 2)], ['= Rate needed', pct(p.requiredRate, 2)], ['Offered', pct(offered, 2)]], from: `Funding cost from ${creditSettingFrom('Cost of funds')}; the rest as worked out on this page.` },
  } satisfies Record<string, Src>;
  return `
  <div class="grid kpis">
    ${kpi('Chance of default, first 12 months', chance(c.pd12m), `${chance(c.pdLifetime)} over the whole term`, c.pd12m >= 0.2 ? 'concern' : c.pd12m >= 0.05 ? 'watch' : 'good', src.pd)}
    ${kpi(`IFRS 9 stage ${c.stage} provision`, sar(c.stage === 1 ? c.ecl12m : c.eclLifetime), `${c.stage === 1 ? '12-month' : 'lifetime'} expected credit loss · lifetime ${sar(c.eclLifetime)}`, c.stage === 1 ? '' : 'watch', src.ecl)}
    ${kpi('Capital to hold (Basel IRB)', sar(k.kIrb * c.exposure), `${pct(k.kIrb, 2)} of the loan, ${esc(k.approach)} · standardised ${pct(k.kStandardised, 1)}`, '', src.capital)}
    ${kpi('Rate that pays for the risk', pct(p.requiredRate), `true yearly rate · as a flat rate ${pct(p.requiredFlatRate)} · offered ${pct(offered)}`, p.margin !== null && p.margin < 0 ? 'concern' : 'good', src.rate)}
  </div>
  <div class="grid two">
    <div class="card">
      <h3>Chance of having defaulted by each month (%)</h3>
      ${NEW_UI && Math.max(...cum) < 0.5 ? calm('Under 1% in every month', c.pdTerm.map((x) => ({ label: `Month ${x.month}`, tip: chance(x.cumulative), tone: 'good' as const }))) : bandChart({ labels: c.pdTerm.map((x) => `Month ${x.month}`), p10: cum, p50: cum, p90: cum }, { height: 220, domain: [0, pdTop], ticks: pdTop === 1 ? 2 : Math.min(pdTop, 5), unit: '%', tip: (i) => [['Defaulted by this month', chance(c.pdTerm[i]!.cumulative)]] })}
      <p class="small">${esc(c.stageReason)}</p>
    </div>
    <div class="card">
      <h3>Forward-looking scenarios (IFRS 9)</h3>
      <table><tr><th>Scenario</th><th>Weight</th><th>Default, 12 months</th><th>Default, term</th></tr>
      ${c.scenarios.map((x) => `<tr><td style="text-align:left;white-space:normal">${esc(x.name)}</td><td>${pct(x.weight, 0)}</td><td>${chance(x.pd12m)}</td><td>${chance(x.pdLifetime)}</td></tr>`).join('')}
      <tr><td style="text-align:left"><b>Weighted</b></td><td></td><td><b>${chance(c.pd12m)}</b></td><td><b>${chance(c.pdLifetime)}</b></td></tr></table>
      <h3 style="margin-top:14px">How the price is built (a year, on the balance)</h3>
      <table>
        <tr><td style="text-align:left">Funding (${pct(creditSettings().costOfFunds)} on the part not funded by capital)</td><td>${pct(p.breakdown.funding, 2)}</td></tr>
        <tr><td style="text-align:left">Expected loss (default chance × ${pct(c.lgd, 0)} loss when it happens)</td><td>${pct(p.breakdown.expectedLoss, 2)}</td></tr>
        <tr><td style="text-align:left">Running cost</td><td>${pct(p.breakdown.running, 2)}</td></tr>
        <tr><td style="text-align:left">Return on capital (${pct(CREDIT_DEFAULTS.hurdleRate, 0)} on ${pct(k.kIrb, 2)})</td><td>${pct(p.breakdown.capital, 2)}</td></tr>
        <tr><td style="text-align:left"><b>Rate that pays for the risk</b></td><td><b>${pct(p.requiredRate, 2)}</b></td></tr>
        <tr><td style="text-align:left">Rate offered (true yearly, with the fee)</td><td class="${p.margin !== null && p.margin < 0 ? 'down' : 'up'}">${pct(offered, 2)}</td></tr>
      </table>
      <p class="small">Funding cost, running cost, the return wanted on capital and the 45% loss-given-default are set for Nexa's lenders to change.</p>
    </div>
  </div>
  ${ms ? `<div class="card" style="margin-top:14px">
    <h3>Repayments matched to the business's seasons</h3>
    <p class="small" style="margin-top:0">Larger instalments in months the forecast expects strong cash, smaller ones in weak months (VAT quarters, summer, the month after Eid). Worth exactly the same to the lender at the loan's own rate, and fixed in advance, so the owner knows every amount on day one.</p>
    ${barChart(ms.instalments.map((_, i) => `m${i + 1}`), [{ values: ms.instalments, color: 'var(--accent)', name: 'Matched instalment' }, { values: ms.instalments.map(() => ms.level), color: '#c9d3e6', name: 'Level instalment' }], 200)}
    ${legend([['var(--accent)', 'Matched to the seasons'], ['#c9d3e6', 'Level']])}
    <table class="cmp"><tr><th></th><th>Level</th><th>Matched</th></tr>
      <tr><td>Chance of trouble over the term</td><td>${chance(ms.levelResult.probTrouble)}</td><td class="${ms.matchedResult.probTrouble <= ms.levelResult.probTrouble ? 'up' : 'down'}">${chance(ms.matchedResult.probTrouble)}</td></tr>
      <tr><td>Lowest cash, cautious case</td><td>${sar(ms.levelResult.lowestCashP10)}</td><td class="${ms.matchedResult.lowestCashP10 >= ms.levelResult.lowestCashP10 ? 'up' : 'down'}">${sar(ms.matchedResult.lowestCashP10)}</td></tr>
      <tr><td>Weakest debt cover</td><td>${times(ms.levelResult.lowestDebtCoverP50)}</td><td>${times(ms.matchedResult.lowestDebtCoverP50)}</td></tr>
    </table>
  </div>` : ''}`;
}

// ---------- Next 13 weeks
function viewWeeks(): string {
  const { a } = state!;
  const f = a.forecast!;
  const sim = SRC.sim(1500);
  const flows: [string, string][] = [['Cash today', sar(a.position.cash)], ['+ Money in from sales', sar(f.breakdown.moneyIn)], ['− Suppliers', sar(f.breakdown.suppliers)],
    ['− Known payments', sar(f.breakdown.knownPayments)], ['− VAT', sar(f.breakdown.vat)], ['− Other spending', sar(f.breakdown.other)]];
  const troubleAt = f.overdraftLimit ? `past the overdraft limit (${sar(-f.overdraftLimit)})` : 'below zero';
  const src = {
    end: { how: 'Each future is played out day by day for 13 weeks. This is the middle of where the balance ends up; the range holds 8 in 10 of the futures. The money flows below are the most likely amounts over the 13 weeks.',
      inputs: [...flows, ['Most likely in 13 weeks', sar(f.endP50)]], from: sim },
    lowest: { how: 'The lowest daily balance in each future. The figure is the middle of those lows; the cautious case is the low that only 1 future in 10 falls under.',
      inputs: [['Middle of the lows', sar(f.lowest.p50)], ['Cautious case (1 in 10)', sar(f.lowest.p10)], ['Week it usually happens', day(f.lowest.weekStart)]], from: sim },
    zero: { how: 'The share of futures in which the balance goes under zero on any day of the 13 weeks.',
      inputs: [['Futures run', num(1500)], ['Share that go under zero', chance(f.probBelowZero)]], from: sim, go: 'stress' },
    trouble: { how: f.overdraftLimit ? 'The share of futures in which the balance goes past the overdraft limit on any day.' : 'The share of futures in which the balance drops under one normal week of outgoings on any day.',
      inputs: f.overdraftLimit ? [['Overdraft limit', sar(f.overdraftLimit)], ['Share that pass it', chance(f.probBeyondLimit)]] : [['One week of outgoings', sar(f.safetyLine)], ['Share that drop under it', chance(f.probBelowSafety)]], from: sim, go: 'stress' },
  } satisfies Record<string, Src>;
  return `
  <h2>The next 13 weeks</h2>
  <p class="lead">Day by day: sales follow the business's own weekdays, Ramadan and Eid, and its trend; every known payment lands on its date; suppliers are paid from recent sales; VAT is paid when due. ${num(1500)} possible futures are run and the band shows where 8 in 10 of them end up.</p>
  <div class="grid kpis">
    ${kpi('Most likely in 13 weeks', sar(f.endP50), `between ${sar(f.weeks[12]!.p10)} and ${sar(f.weeks[12]!.p90)}`, '', src.end)}
    ${kpi('Lowest point', sar(f.lowest.p50), `week of ${day(f.lowest.weekStart)} · cautious case ${sar(f.lowest.p10)}`, f.lowest.p10 < 0 ? 'concern' : '', src.lowest)}
    ${kpi('Chance of going below zero', chance(f.probBelowZero), 'at any point in 13 weeks', f.probBelowZero > 0.3 ? 'concern' : f.probBelowZero > 0.1 ? 'watch' : 'good', src.zero)}
    ${kpi(f.overdraftLimit ? 'Chance of passing the overdraft limit' : 'Chance of dropping under one week of outgoings',
      chance(f.overdraftLimit ? f.probBeyondLimit : f.probBelowSafety), 'at any point in 13 weeks', (f.overdraftLimit ? f.probBeyondLimit : f.probBelowSafety) > 0.1 ? 'concern' : 'good', src.trouble)}
  </div>
  <div class="card" id="weeks-chart">${weeksChart()}</div>
  ${affordCard(a, state!.plan ?? {})}
  <div class="grid half start" style="margin-top:14px">
    <div class="card">
      <h3>How bad could it get?</h3>
      <table>
        <tr${explain({ how: 'Take each future\'s lowest balance and sort them. This is the low that only the worst 1 in 20 futures go under.', inputs: [['Futures run', num(1500)], ['Worst 1 in 20 starts at', sar(f.ruin.cashAtRisk95)]], from: sim })}><td>Lowest cash in the worst 1 in 20 futures (cash-at-risk)</td><td class="${f.ruin.cashAtRisk95 < f.ruin.threshold ? 'concern' : ''}">${sar(f.ruin.cashAtRisk95)}</td></tr>
        <tr${explain({ how: 'The average of the lowest balances across the worst 1 in 20 futures: how deep it goes when it goes wrong.', inputs: [['Cash-at-risk', sar(f.ruin.cashAtRisk95)], ['Average of the worst', sar(f.ruin.expectedShortfall95)], ['Trouble starts', troubleAt]], from: sim })}><td>Average lowest cash across those worst futures (expected shortfall)</td><td class="${f.ruin.expectedShortfall95 < f.ruin.threshold ? 'concern' : ''}">${sar(f.ruin.expectedShortfall95)}</td></tr>
        <tr><td>Where trouble starts</td><td>${f.overdraftLimit ? `${sar(-f.overdraftLimit)} (overdraft limit)` : 'below zero'}</td></tr>
        ${f.ruin.medianTimeToRuin ? `<tr><td>In futures that get there, typically by</td><td>week ${f.ruin.medianTimeToRuin}</td></tr>` : ''}
      </table>
      <h3 style="margin-top:12px">Chance of still being clear of trouble, week by week</h3>
      ${survivalChart(f.weeks.map((w) => day(w.weekStart)), f.ruin.survival)}
    </div>
    <div class="card">
      <h3>Where the money goes over 13 weeks (most likely)</h3>
      <table>
        <tr><td>Money in from sales</td><td>${sar(f.breakdown.moneyIn)}</td></tr>
        <tr><td>Suppliers</td><td>−${num(f.breakdown.suppliers)}</td></tr>
        <tr><td>Known payments (payroll, rent, loans, drawings…)</td><td>−${num(f.breakdown.knownPayments)}</td></tr>
        <tr><td>VAT</td><td>−${num(f.breakdown.vat)}</td></tr>
        <tr><td>Other spending</td><td>−${num(f.breakdown.other)}</td></tr>
      </table>
    </div>
  </div>
  ${billsCard(a)}`;
}

/** The week-by-week chart, with the "Can I afford it?" plan drawn over it as a dashed line when one is on. */
function weeksChart(): string {
  const { a, plan, afforded } = state!;
  const f = a.forecast!;
  const rules: ChartOpts['rules'] = [{ value: 0, label: 'zero', tone: 'zero' }];
  if (f.overdraftLimit) rules.push({ value: -f.overdraftLimit, label: 'overdraft limit', tone: 'limit' });
  rules.push({ value: f.safetyLine, label: 'one week of outgoings', tone: 'safety' });
  const withPlan = afforded && plan && !planIsEmpty(plan) ? afforded : null;
  return `<h3>Cash in the bank, week by week</h3>
    ${bandChart({ labels: f.weeks.map((w) => day(w.weekStart)), p10: f.weeks.map((w) => w.p10), p50: f.weeks.map((w) => w.p50), p90: f.weeks.map((w) => w.p90) },
      { past: { labels: f.history.map((h) => day(h.weekStart)), values: f.history.map((h) => h.balance) }, rules, ...(withPlan ? { compare: { p50: withPlan.p50, label: 'with your plan' } } : {}) })}
    ${legend([['var(--ink)', 'Actual (last 12 weeks)'], ['var(--accent)', 'Most likely'], ['var(--band)', 'Range of 8 in 10 outcomes'], ...(withPlan ? [['var(--alt)', 'With your plan (most likely)'] as [string, string]] : [])])}`;
}

let affordRun = 0;
/** "Can I afford it?": run the plan whenever a switch or an amount changes, then redraw the chart with it. */
function wireAfford(): void {
  const s = state!;
  const out = document.querySelector<HTMLElement>('#af-out');
  if (!out) return;
  const redrawChart = () => { const c = document.querySelector<HTMLElement>('#weeks-chart'); if (c) c.innerHTML = loc(weeksChart()); };
  const show = () => {
    const plan = s.plan ?? {};
    if (planIsEmpty(plan)) { out.innerHTML = '<p class="small" style="margin:4px 0 0">Switch something on to see what it does to the next 13 weeks.</p>'; return; }
    if (s.afforded) fill(out, affordResult(s.a, plan, s.afforded));
  };
  let timer = 0;
  const run = () => {
    s.plan = readAfford();
    s.afforded = null;
    const mine = ++affordRun;
    if (planIsEmpty(s.plan)) { show(); redrawChart(); return; }
    out.innerHTML = '<p class="busy">Running your plan…</p>';
    void cached<AffordResult>(s, { kind: 'afford', plan: s.plan, bandK: s.a.bandK }).then((r) => {
      if (mine !== affordRun || state !== s || tab !== 'weeks') return;
      s.afforded = r;
      show();
      redrawChart();
    }).catch((e: Error) => { if (mine === affordRun && state === s) out.innerHTML = `<p class="concern" style="margin:0">${esc(e.message)}</p>`; });
  };
  const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(run, 300); };
  document.querySelectorAll<HTMLInputElement>('#afford .af-tg').forEach((el) => el.addEventListener('change', run));
  document.querySelectorAll<HTMLInputElement>('#afford .af-v').forEach((el) => {
    el.addEventListener('input', soon);
    // typing an amount means the owner wants it on
    el.addEventListener('focus', () => { const tg = el.closest('.af-opt')?.querySelector<HTMLInputElement>('.af-tg'); if (tg && !tg.checked) { tg.checked = true; run(); } });
  });
  if (s.plan && !planIsEmpty(s.plan) && !s.afforded) run(); else show();
}

// ---------- Taking a loan
function viewLoan(): string {
  const { a, loan, data } = state!;
  const lenders = [...new Set(data.bureau.filter((b) => b.status === 'Active').map((b) => b.lender))];
  const opt = (v: string, t: string, cur: string) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${t}</option>`;
  return `
  <h2>What would a loan do?</h2>
  <p class="lead">Change the loan and the business's next 13 weeks and the whole loan term are run again, with and without it, on the same futures — so the difference is the loan, not luck. The money is taken as spent when it arrives, not left in the account as a cushion.</p>
  <div class="card" style="margin-bottom:14px">
    <div class="form">
      <label>Amount (SAR)<input id="l-amount" type="number" step="10000" min="10000" value="${loan.amount}"></label>
      <label>Months to repay<input id="l-tenor" type="number" min="6" max="60" step="6" value="${loan.tenorMonths}"></label>
      <label>Profit rate a year (%)<input id="l-rate" type="number" step="0.5" min="0" value="${(loan.annualRate * 100).toFixed(1)}"></label>
      <label>Rate type<select id="l-type">${opt('flat', 'Flat (on the full amount)', loan.rateType)}${opt('reducing', 'Reducing balance', loan.rateType)}</select></label>
      <label>Fee (%)<input id="l-fee" type="number" step="0.25" min="0" value="${(loan.feePct * 100).toFixed(2)}"></label>
      <label>What it is for<select id="l-use">${opt('working-capital', 'Working capital', loan.use)}${opt('growth', 'Growth (more sales)', loan.use)}${opt('equipment', 'Equipment', loan.use)}${lenders.length ? opt('refinance', 'Pay off existing loans', loan.use) : ''}</select></label>
      <label>Extra sales it brings (%)<input id="l-uplift" type="number" step="1" min="0" value="${Math.round(loan.salesUpliftPct * 100)}"></label>
      <label>Months to reach that<input id="l-ramp" type="number" step="1" min="0" value="${loan.rampMonths}"></label>
      <label>Extra running costs a month<input id="l-costs" type="number" step="1000" min="0" value="${loan.extraMonthlyCosts}"></label>
    </div>
    ${NEW_UI ? safeLoanNote(a) : `<p class="small formnote">Largest loan that still leaves room: <b>${sar(a.safeLoan?.amount)}</b>${a.safeLoan && a.safeLoan.amount > 0 ? ` at ${sar(a.safeLoan.instalment)} a month (held back by ${esc(a.safeLoan.limitedBy)})` : a.safeLoan ? ` — held back by ${esc(a.safeLoan.limitedBy)}` : ''}. Never more than ${sar(a.safeLoan?.turnoverCap)} (the bank's turnover cap: ${pct(Number(a.audit.assumptions.turnoverCapShare), 0)} of a year's money in${a.settingsSource.find((x) => x.setting.startsWith('Turnover cap'))?.from === 'Nexa' ? ', from Nexa' : ', a stand-in until set in Nexa'}).${a.nexaSizingCheck ? ` ${esc(a.nexaSizingCheck.note)}` : ''}
    </p>`}
    <div class="actions"><button class="btn ghost" id="l-safe">Try the largest safe loan</button><button class="btn" id="l-run">Run</button></div>
  </div>
  ${shapeCard()}
  <div id="loan-out"><p class="busy">Running the loan…</p></div>`;
}

/**
 * Loan shapes: for each term, grace and repayment pattern, the largest amount within the bank's rules, and how
 * deep the worst futures go (CVaR). Every shape is worth the same to the bank at the loan's own rate.
 */
function shapeCard(): string {
  const st = state!.a.quant?.structure;
  if (!st) return '';
  const best = st.best, std = st.standard;
  const lead = best.amount <= 0 ? 'No shape of loan finds room yet: the cash path cannot carry a new instalment within the bank’s rules, however it is spread.'
    : best.amount > std.amount ? `Shaped as <b>${esc(best.label)}</b>, the same rules allow <b>${sar(best.amount)}</b>: ${sar(best.amount - std.amount)} more than the standard ${std.tenorMonths}-month level loan${std.amount > 0 ? ` (${sar(std.amount)})` : ', which finds no room'}. The bank gets the same value back at the loan’s own rate.`
    : `The standard ${std.tenorMonths}-month level loan is already the best shape: ${sar(std.amount)}.`;
  const limited: Record<string, string> = { cash: 'cash', 'debt cover': 'debt cover', 'turnover cap': 'turnover cap', 'no room': 'no room' };
  const rows = st.shapes.filter((r) => r.amount > 0).slice(0, 6);
  return `<div class="card" style="margin-bottom:14px">
    <h3>Shape the loan to the business</h3>
    <p style="margin:0 0 8px">${lead}</p>
    ${rows.length ? `<table><tr><th style="text-align:left">Shape</th><th>Largest safe amount</th><th>Held back by</th><th>Chance past the limit</th><th>Worst 1 in 10 futures, average past the limit</th></tr>
      ${rows.map((r) => `<tr${pointTip(r.label, [['Largest safe amount', sar(r.amount)], ['Chance past the limit over the term', chance(r.probBeyondLimit)], ['Worst 1 in 10 futures', `on average ${sar(r.cvar10)} past the limit`], ['Weakest debt cover, most likely', times(r.lowestCover)], ['First instalments', r.instalments.slice(0, 6).map((x) => nf.format(Math.round(x))).join(', ')]])} tabindex="0"><td style="text-align:left;white-space:normal">${r.id === best.id ? '<b>' : ''}${esc(r.label)}${r.id === best.id ? '</b>' : ''}</td><td>${sar(r.amount)}</td><td>${esc(limited[r.limitedBy] ?? r.limitedBy)}</td><td>${chance(r.probBeyondLimit)}</td><td>${sar(r.cvar10)}</td></tr>`).join('')}</table>` : ''}
    ${best.amount > 0 && (best.amount !== state!.loan.amount || best.tenorMonths !== state!.loan.tenorMonths) ? `<p style="margin:10px 0 0"><button class="btn ghost" id="l-shape">Try ${esc(best.label)}, ${sar(best.amount)}</button></p>` : ''}
    <p class="small">In bold, the shape chosen: of the shapes within 5% of the largest amount, the one whose worst futures go least far past the limit. Every shape keeps the bank’s rules: past the overdraft limit in no more than 1 future in 10, and debt cover at the bank’s floor. The last column is the conditional value at risk: in the worst tenth of futures, how far past the limit the account goes on average. Two shapes that allow the same amount are not equally safe if one goes much deeper. Tested on 171 true futures, the best shape lifted truly safe lending by 18%; the engine read the depth of the worst futures at about half the true figure, so treat that column as a floor.</p>
  </div>`;
}

/** The "largest safe loan" line in the draft design: the figure, what holds it back, and the cap's small print behind an "i". */
function safeLoanNote(a: Analysis): string {
  const sl = a.safeLoan;
  if (!sl) return '';
  const capFrom = a.settingsSource.find((x) => x.setting.startsWith('Turnover cap'))?.from === 'Nexa' ? 'from Nexa' : 'a stand-in until set in Nexa';
  const cap = `Never more than ${sar(sl.turnoverCap)}: the bank's turnover cap, ${pct(Number(a.audit.assumptions.turnoverCapShare), 0)} of a year's money in (${capFrom}).${a.nexaSizingCheck ? ` ${a.nexaSizingCheck.note}` : ''}`;
  return `<div class="safeline"><span class="lab">Largest safe loan</span><b>${sar(sl.amount)}</b>
    ${sl.amount > 0 ? `<span class="pillg">${sar(sl.instalment)} a month</span>` : ''}<span class="pillg">held back by ${esc(sl.limitedBy)}</span>${infoDot('Loan size limit', cap)}</div>`;
}

function readLoan(): LoanScenario {
  const v = (id: string) => Number(($(`#${id}`) as HTMLInputElement).value);
  const s = state!;
  const use = ($('#l-use') as HTMLSelectElement).value as LoanUse;
  const amount = Math.max(0, v('l-amount')), tenorMonths = Math.max(1, Math.round(v('l-tenor')));
  return {
    ...s.loan,
    // a shaped schedule (grace, seasons) holds only for the amount and term it was made for
    instalments: s.loan.instalments && s.loan.amount === amount && s.loan.tenorMonths === tenorMonths ? s.loan.instalments : undefined,
    amount, tenorMonths, annualRate: Math.max(0, v('l-rate')) / 100,
    rateType: ($('#l-type') as HTMLSelectElement).value as 'flat' | 'reducing', feePct: Math.max(0, v('l-fee')) / 100, use,
    salesUpliftPct: v('l-uplift') / 100, rampMonths: Math.max(0, Math.round(v('l-ramp'))), extraMonthlyCosts: Math.max(0, v('l-costs')),
    refinanceLenders: use === 'refinance' ? [...new Set(s.data.bureau.filter((b) => b.status === 'Active').map((b) => b.lender))] : [],
  };
}

let loanRun = 0;
function wireLoan(): void {
  const run = () => {
    const s = state!;
    s.loan = readLoan();
    const mine = ++loanRun;
    // a loan of nothing is not a loan: say so, rather than calling it affordable
    if (!(s.loan.amount > 0)) { s.assessed = null; $('#loan-out').innerHTML = '<div class="card"><p class="concern" style="margin:0">Enter the amount of the loan to see what it would do.</p></div>'; return; }
    $('#loan-out').innerHTML = '<p class="busy">Running the loan…</p>';
    void cached<LoanAssessment>(s, { kind: 'assess', loan: s.loan, bandK: s.a.bandK, debtCoverFloor: coverFloor() }).then((r) => {
      if (mine !== loanRun || state !== s || tab !== 'loan') return; // a newer run (or another screen) has taken over
      s.assessed = r;
      fill($('#loan-out'), loanResult(r));
    }).catch((e: Error) => { const out = document.querySelector('#loan-out'); if (mine === loanRun && out && state === s) out.innerHTML = `<div class="card"><p class="concern" style="margin:0">${esc(e.message)}</p></div>`; });
  };
  document.querySelectorAll('#main .form input, #main .form select').forEach((el) => el.addEventListener('change', run));
  $('#l-run').addEventListener('click', run);
  document.querySelector('#l-shape')?.addEventListener('click', () => {
    const s = state!, b = s.a.quant?.structure?.best;
    if (!b) return;
    ($('#l-amount') as HTMLInputElement).value = String(b.amount);
    ($('#l-tenor') as HTMLInputElement).value = String(b.tenorMonths);
    s.loan = { ...s.loan, amount: b.amount, tenorMonths: b.tenorMonths, instalments: b.graceMonths || b.seasonal ? b.instalments : undefined };
    run();
  });
  $('#l-safe').addEventListener('click', () => {
    const s = state!;
    const as = s.a.audit.assumptions;
    const productMaximum = s.a.settingsSource.find((x) => x.setting === 'Product maximum')?.value;
    const btn = $('#l-safe') as HTMLButtonElement;
    btn.disabled = true;
    void compute<SafeLoan>({ kind: 'safe', loan: readLoan(), bandK: s.a.bandK,
      limits: { turnoverCapShare: Number(as.turnoverCapShare), debtCoverFloor: Number(as.debtCoverFloor), productMaximum: productMaximum === undefined ? undefined : Number(productMaximum) } })
      .then((safe) => { if (state !== s || tab !== 'loan') return; ($('#l-amount') as HTMLInputElement).value = String(Math.max(10_000, safe.amount)); run(); })
      .catch(() => { /* leave the amount as it was */ })
      .finally(() => { btn.disabled = false; });
  });
  run();
}

function loanResult(r: LoanAssessment): string {
  const i = r.impact;
  const row = (label: string, w: string, wo: string, better: boolean | null) =>
    `<tr><td>${label}</td><td>${wo}</td><td class="${better === null ? '' : better ? 'up' : 'down'}">${w}</td></tr>`;
  const nw = r.next13.without, tw = r.term.without, twi = r.term.with;
  const rules: ChartOpts['rules'] = [{ value: 0, label: 'zero', tone: 'zero' }];
  if (nw.overdraftLimit) rules.push({ value: -nw.overdraftLimit, label: 'overdraft limit', tone: 'limit' });
  const months = twi.months;
  const sc = r.scenario;
  const terms: [string, string][] = [['Amount', sar(sc.amount)], ['Months to repay', String(sc.tenorMonths)], ['Profit rate', `${pct(sc.annualRate)} ${sc.rateType}`], ['Fee', pct(sc.feePct, 2)]];
  const floorFrom = creditSettingFrom('Lowest debt cover');
  const sim = SRC.sim(800);
  const src = {
    instalment: { how: sc.rateType === 'flat' ? 'Flat rate: the profit is the rate on the full amount for every year of the term, added to the amount and split into equal monthly payments.' : 'Reducing balance: equal monthly payments that pay the rate only on what is still owed.',
      inputs: [...terms, ['Monthly instalment', sar(i.monthlyInstalment)], ["Today's cash from trading a month", sar(state!.a.position.average.surplusBeforeDebt)]], from: 'The loan terms set above, and the bank statements.' },
    cost: { how: 'Everything repaid less the amount borrowed. The true yearly cost is the reducing-balance rate that gives the same payments, with the fee taken off what is received.',
      inputs: [...terms, ['Total repaid', sar(i.totalRepaid)], ['Cost of the money', sar(i.totalProfit)], ['True yearly cost', pct(i.effectiveAnnualRate)]], from: 'The loan terms set above.' },
    margin: { how: 'What the loan costs each year as a share of money in, less what any extra sales from it earn. Negative means the loan eats into the margin.',
      inputs: [['Change in profit margin', `${i.profitMarginChangePts.toFixed(1)} pts`], ['Extra sales over the term', sar(i.extraSales)], ['Cash margin while repaying', `${i.netMarginChangePts.toFixed(1)} pts`]], from: `${sim} Run with and without the loan on the same futures.` },
    cover: { how: 'For each month of the term: the last 12 months of cash from trading ÷ the last 12 months of all loan payments, this loan included. The figure is the weakest month, in the middle future and in the cautious (1 in 10) future.',
      inputs: [['Weakest, most likely', times(i.lowestDebtCover.p50)], ['Weakest, cautious', times(i.lowestDebtCover.p10)], ['Bank minimum', `${coverFloor()}× (${floorFrom})`]], from: sim, go: 'lender' },
  } satisfies Record<string, Src>;
  return `
  <div class="verdict ${r.verdict.level}"><div class="h">${esc(r.verdict.headline)}</div><ul>${r.verdict.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
  <div class="grid kpis">
    ${kpi('Monthly instalment', sar(i.monthlyInstalment), i.instalmentShareOfSurplus === null ? '' : `${pct(i.instalmentShareOfSurplus, 0)} of today's monthly cash from trading`, '', src.instalment)}
    ${kpi('Cost of the money', sar(i.totalProfit), `true yearly cost ${pct(i.effectiveAnnualRate)} with the fee · repay ${sar(i.totalRepaid)}`, '', src.cost)}
    ${kpi('Effect on profit margin', `${i.profitMarginChangePts >= 0 ? '+' : ''}${i.profitMarginChangePts.toFixed(1)} pts`,
      `what the money costs${i.extraSales > 0 ? ', less what extra sales earn' : ''} · cash margin while repaying ${i.netMarginChangePts >= 0 ? '+' : ''}${i.netMarginChangePts.toFixed(1)} pts`,
      i.profitMarginChangePts < -2 ? 'concern' : i.profitMarginChangePts < 0 ? 'watch' : 'good', src.margin)}
    ${kpi('Weakest debt cover', times(i.lowestDebtCover.p50), `cautious case ${times(i.lowestDebtCover.p10)} · the bank looks for ${coverFloor()}×`, (i.lowestDebtCover.p50 ?? 9) < coverFloor() ? 'concern' : (i.lowestDebtCover.p10 ?? 9) < 1 ? 'watch' : 'good', src.cover)}
  </div>
  <div class="grid two">
    <div class="card">
      <h3>The whole term: cash at each month end</h3>
      ${bandChart({ labels: months.map((m) => formatMonth(m.month)), p10: months.map((m) => m.p10), p50: months.map((m) => m.p50), p90: months.map((m) => m.p90) },
        { compare: { p50: tw.months.map((m) => m.p50), label: 'without' }, rules })}
      ${legend([['var(--accent)', 'With the loan, most likely'], ['var(--band)', 'With the loan, 8 in 10'], ['var(--alt)', 'Without the loan, most likely']])}
    </div>
    <div class="card">
      <h3>With and without</h3>
      <table class="cmp">
        <tr><th></th><th>Without</th><th>With</th></tr>
        ${row('Lowest cash, next 13 weeks', sar(i.lowestCash13.with), sar(i.lowestCash13.without), i.lowestCash13.with >= i.lowestCash13.without)}
        ${row('Chance of trouble, 13 weeks', chance(i.probTrouble13.with), chance(i.probTrouble13.without), i.probTrouble13.with <= i.probTrouble13.without + 0.005)}
        ${row('Chance of trouble over the term', chance(i.probTroubleTerm.with), chance(i.probTroubleTerm.without), i.probTroubleTerm.with <= i.probTroubleTerm.without + 0.005)}
        ${row('Cash at the end of the term', sar(i.cashAtEnd.with), sar(i.cashAtEnd.without), i.cashAtEnd.with >= i.cashAtEnd.without)}
        ${row('Net cash margin', pct(twi.netMarginP50), pct(tw.netMarginP50), twi.netMarginP50 >= tw.netMarginP50)}
        ${row('Money in over the term', sar(twi.months.reduce((s, m) => s + m.moneyInP50, 0)), sar(tw.months.reduce((s, m) => s + m.moneyInP50, 0)), null)}
      </table>
      <p class="small">“Trouble” means going past the overdraft limit (or below zero with no overdraft).${i.extraSales > 0 ? ` The loan is expected to bring ${sar(i.extraSales)} more in sales${i.paysForItselfMonth ? `, and to have paid for itself by ${esc(i.paysForItselfMonth)}` : ', but not enough to pay for itself within the term'}.` : ''}</p>
    </div>
  </div>
  <div class="card" style="margin-top:14px">
    <h3>Debt cover month by month (cash from trading ÷ all loan payments, last 12 months)</h3>
    ${bandChart({ labels: months.map((m) => formatMonth(m.month)), p10: months.map((m) => m.debtCoverP10 ?? 0), p50: months.map((m) => m.debtCoverP50 ?? 0), p90: months.map((m) => m.debtCoverP50 ?? 0) },
      { rules: [{ value: coverFloor(), label: `bank minimum ${coverFloor()}×`, tone: 'safety' }, { value: 1, label: '1× — only just paying', tone: 'limit' }], height: 220, fmt: times,
        tip: (k) => [['Most likely', times(months[k]!.debtCoverP50)], ['Cautious case', times(months[k]!.debtCoverP10)]] })}
    ${legend([['var(--accent)', 'Most likely'], ['var(--band)', 'Down to the cautious case']])}
  </div>`;
}

// ---------- The long run
function viewLong(): string {
  const { a } = state!;
  const l = a.longRun!;
  const ms = l.months;
  const rules: ChartOpts['rules'] = [{ value: 0, label: 'zero', tone: 'zero' }];
  if (a.position.overdraftLimit) rules.push({ value: -a.position.overdraftLimit, label: 'overdraft limit', tone: 'limit' });
  const sim = SRC.sim(1500);
  const trouble = a.position.overdraftLimit ? l.probBeyondLimit : l.probBelowZero;
  const src = {
    end: { how: 'Each future is played out month by month for three years from today\'s cash. The figure is the middle of where cash ends; the range holds 8 in 10 futures.',
      inputs: [['Cash today', sar(a.position.cash)], ['Sales today, a month', sar(a.drivers.weeklySalesNow * 52 / 12)], ['Trend a year', pct(a.drivers.growthPerYear)], ['Most likely in 3 years', sar(l.end.p50)]], from: sim },
    made: { how: 'Cash in three years less cash today, in the middle future: what the business adds (or loses) after every bill, loan and drawing.',
      inputs: [['Cash today', sar(a.position.cash)], ['Most likely in 3 years', sar(l.end.p50)], ['Cash made', sar(l.cashGeneratedP50)]], from: sim },
    margin: { how: 'Cash made over the three years ÷ all money in over the three years, in the middle future.',
      inputs: [['Money in, 3 years', sar(l.yearlyMoneyIn.reduce((t, y) => t + y.p50, 0))], ['Net cash margin', pct(l.netMarginP50)]], from: sim },
    trouble: { how: `The share of futures that go ${a.position.overdraftLimit ? 'past the overdraft limit' : 'below zero'} at any month end in the three years.`,
      inputs: [['Share of futures', chance(trouble)], ['First month the risk shows', l.firstRiskMonth ? formatMonth(l.firstRiskMonth) : 'none stands out']], from: sim, go: 'stress' },
  } satisfies Record<string, Src>;
  return `
  <h2>The next three years, if nothing changes</h2>
  <p class="lead">Month by month: today's sales level and trend (the trend fades with time — fast growth rarely lasts), Ramadan and the seasons, costs rising about 2% a year, every loan running to its end date. The band widens because the further out, the less anyone can know.</p>
  <div class="grid kpis">
    ${kpi('Cash in three years, most likely', sar(l.end.p50), `range ${sar(l.end.p10)} to ${sar(l.end.p90)}`, l.end.p50 < 0 ? 'concern' : '', src.end)}
    ${kpi('Cash the business makes', sar(l.cashGeneratedP50), 'over three years, after everything', l.cashGeneratedP50 < 0 ? 'concern' : 'good', src.made)}
    ${kpi('Net cash margin', pct(l.netMarginP50), 'of money in, over three years', l.netMarginP50 < 0.03 ? 'concern' : l.netMarginP50 < 0.08 ? 'watch' : 'good', src.margin)}
    ${kpi('Chance of trouble at some point', chance(trouble), l.firstRiskMonth ? `first real risk around ${formatMonth(l.firstRiskMonth)}` : 'no month stands out', l.probBeyondLimit > 0.2 ? 'concern' : l.probBeyondLimit > 0.05 ? 'watch' : 'good', src.trouble)}
  </div>
  <div class="card">
    <h3>Cash at each month end</h3>
    ${bandChart({ labels: ms.map((m) => formatMonth(m.month)), p10: ms.map((m) => m.p10), p50: ms.map((m) => m.p50), p90: ms.map((m) => m.p90) },
      { past: { labels: a.position.months.slice(-12).map((r) => formatMonth(r.month)), values: a.position.months.slice(-12).map((r) => r.closingBalance) }, rules })}
    ${legend([['var(--ink)', 'Actual'], ['var(--accent)', 'Most likely'], ['var(--band)', 'Range of 8 in 10 outcomes']])}
  </div>
  <div class="grid half" style="margin-top:14px">
    <div class="card">
      <h3>Money in by year</h3>
      <table><tr><th>Year</th><th>Most likely</th><th>Range</th></tr>
      ${l.yearlyMoneyIn.map((y) => `<tr><td>Year ${y.year}</td><td>${sar(y.p50)}</td><td>${num(y.p10)} – ${num(y.p90)}</td></tr>`).join('')}</table>
      <p class="small">Sales today ${sar(a.drivers.weeklySalesNow * 52 / 12)} a month in steady trade; trend ${pct(a.drivers.growthPerYear)} a year (${esc(a.drivers.growthBasis)}).</p>
    </div>
    <div class="card">
      <h3>Chance of still being clear of trouble, month by month</h3>
      ${survivalChart(ms.map((m) => formatMonth(m.month)), l.ruin.survival)}
      <p class="small">Worst 1 in 20 futures: lowest point ${sar(l.ruin.cashAtRisk95)}; average of those ${sar(l.ruin.expectedShortfall95)}.${l.ruin.medianTimeToRuin ? ` Futures that get into trouble typically do so within ${l.ruin.medianTimeToRuin} months.` : ''}</p>
    </div>
    <div class="card">
      <h3>Net cash margin by month (most likely)</h3>
      ${barChart(ms.map((m) => formatMonth(m.month)), [{ values: ms.map((m) => m.netMarginP50 * 100), color: 'var(--accent)', name: 'Net cash margin' }], 200, (v) => `${v.toFixed(1)}%`, '%')}
    </div>
  </div>`;
}

// ---------- What to change
/** The path to ready: the changes that make a bigger loan safe, searched over a menu built for this business. */
/**
 * Route cards (What to change): one card per route to the target. A tap opens the route underneath, change by
 * change: what each change moves in the business (cash from trading in the weakest year, the room for an
 * instalment, the loan each riyal of instalment carries), which check then holds the loan, and a panel to switch
 * the route's changes on and off, read from every subset measured on the futures.
 */
function routeCards(): string {
  const r = state!.a.pathToReady!;
  const plans = r.plans.filter((p) => p.build);
  if (!plans.length) return '';
  const limitName: Record<string, string> = { cash: 'cash over the term', 'debt cover': 'debt cover in the weakest year', 'near-term cash': 'cash in the next 13 weeks', 'turnover cap': "the bank's turnover cap", 'no room': 'no loan safe yet' };
  const kindName: Record<string, string> = { 'least effort': 'Least effort', 'most likely': 'Most likely carried through', 'bank alone': 'The bank on its own', furthest: 'As far as the changes go', 'past the cap': 'Past the target and the cap', turnaround: 'Turnaround first' };
  // the same changes found by two searches are one card with both names
  const groups: { kinds: string[]; p: (typeof plans)[number] }[] = [];
  for (const p of plans) {
    const k = p.ids.join('+') + (p.capLifted ? '|open' : '');
    const g = groups.find((x) => x.p.ids.join('+') + (x.p.capLifted ? '|open' : '') === k);
    if (g) g.kinds.push(kindName[p.kind]!); else groups.push({ kinds: [kindName[p.kind]!], p });
  }
  const whoPill = (who: string) => `<span class="pill ${who === 'bank' ? 'watch' : 'good'}">${who === 'bank' ? 'Bank' : 'Owner'}</span>`;
  const signed = (x: number) => `${x >= 0 ? '+' : '−'}${num(Math.abs(x))}`;
  const turn = (p: (typeof plans)[number]) => p.kind === 'turnaround';
  const need = r.capacity ? r.capacity.floor * r.capacity.existingDebt : 0; // cash from trading before any loan is safe
  const held = (lim: string, lifted?: boolean) => lifted && lim === 'turnover cap' ? 'the most tested here, 60% of a year’s sales' : limitName[lim] ?? lim;

  const cards = groups.map(({ kinds, p }, i) => {
    const b = p.build!;
    const end = b.length ? b[b.length - 1]! : p.start!;
    const head = turn(p) ? `${sar(end.surplus)}<span>cash from trading in the weakest year, from ${sar(p.start!.surplus)}</span>`
      : `${sar(p.reach)}<span>${p.capLifted ? `safe with the cap lifted; ${sar(r.now.amount)} today` : p.reaches ? `reaches the target of ${sar(r.target.amount)}` : `${sar(r.target.amount - p.reach)} short of the target`}</span>`;
    const tone = turn(p) ? 'concern' : p.capLifted ? 'alt' : p.reaches ? 'good' : 'watch';
    const tag = turn(p) ? 'No loan yet' : p.capLifted ? 'Headroom' : p.reaches ? 'Gets there' : 'Part way';
    return `<button type="button" class="route" data-route="${i}" aria-expanded="false" aria-controls="route-${i}">
      <div class="rk"><span class="pill ${tone}">${tag}</span> ${esc(kinds.join(' · '))}</div>
      <div class="rr">${head}</div>
      <ol class="rc">${b.map((s) => `<li>${whoPill(s.who)} <span>${esc(s.title)}</span><b>${turn(p) ? signed(s.surplus - (b[b.indexOf(s) - 1]?.surplus ?? p.start!.surplus)) : signed(s.adds)}</b></li>`).join('')}</ol>
      <div class="rf">${b.length} change${b.length === 1 ? '' : 's'} · chance carried through ${chance(p.followThrough)}${r.alsoLends && b.some((s) => s.alsoLends) ? ` · plus ${sar(b.reduce((t, s) => t + s.alsoLends, 0))} against invoices` : ''}</div>
      <div class="rmore">See how it gets there</div>
    </button>`;
  });

  const details = groups.map(({ kinds, p }, i) => {
    const b = p.build!, st = p.start!;
    const isTurn = turn(p);
    // scale: loans from 0 to the larger of the end and the target; a turnaround from its start to what is needed
    const lo = isTurn ? Math.min(st.surplus, ...b.map((x) => x.surplus)) : 0;
    const hi = isTurn ? Math.max(need, ...b.map((x) => x.surplus)) : Math.max(p.reach, r.target.amount, ...b.map((x) => x.safeLoan), 1);
    const pos = (x: number) => `${Math.max(0, Math.min(100, ((x - lo) / (hi - lo || 1)) * 100)).toFixed(1)}%`;
    const val = (x: { safeLoan: number; surplus: number }) => isTurn ? x.surplus : x.safeLoan;
    const goal = isTurn ? need : p.capLifted ? r.now.amount : r.target.amount;
    const goalName = isTurn ? 'where debt cover first allows a loan' : p.capLifted ? "today's cap" : 'the target';
    const bar = (from: number, to: number, cls: string) => `<div class="rb"><div class="seg now" style="width:${pos(Math.min(from, to))}"></div>${to > from ? `<div class="seg ${cls}" style="width:calc(${pos(to)} - ${pos(from)})"></div>` : ''}<div class="goal" style="left:${pos(goal)}"></div></div>`;
    const steps = b.map((s, k) => {
      const prev = k ? b[k - 1]! : st;
      const dS = s.surplus - prev.surplus, dRoom = s.roomPerMonth - prev.roomPerMonth;
      const termMoved = s.tenorMonths !== prev.tenorMonths;
      const tile = (name: string, before: string, after: string, delta: string, on: boolean) => `<div class="rt${on ? ' on' : ''}"><div>${name}</div><b>${after}</b><span>${before} before · ${delta}</span></div>`;
      const how = s.acts === 'loan shape'
        ? `It changes nothing in the trading. ${termMoved ? `Over ${s.tenorMonths} months instead of ${prev.tenorMonths}, each riyal of monthly instalment carries ${num(s.loanPerInstalment)} riyals of loan instead of ${num(prev.loanPerInstalment)}, so the same room for an instalment carries a bigger loan.` : 'It moves when and how the instalments fall, so the cash checks pass at a higher amount.'}${s.adds < 0 ? ' Here it lowers the amount: a longer term stretches the cash checks over more months, which only pays off once the changes that add cash are made.' : ''}`
        : s.acts === 'existing debt' ? 'It pays off existing loans inside the new one, so less of each month goes on old debt and more room is left for the new instalment.'
        : s.acts === 'cash' ? `It frees cash rather than adding profit, so it mostly helps the cash checks (going past the overdraft limit) rather than debt cover.${s.alsoLends ? ` The bank also lends ${sar(s.alsoLends)} against invoices on it.` : ''}`
        : `It adds ${sar(dS)} a year to cash from trading in the weakest year. The bank lets 1 riyal in every ${String(r.capacity?.floor ?? 1.25)} of that go on debt, so the room for a new instalment grows by ${sar(dRoom)} a month${s.roomPerMonth <= 0 ? `, but it is still below nothing: existing debt takes more than the bank allows, so this closes the gap rather than making room` : s.loanPerInstalment ? `, and at ${num(s.loanPerInstalment)} riyals of loan per riyal of instalment that is room for about ${sar(Math.max(0, s.roomPerMonth - Math.max(0, prev.roomPerMonth)) * s.loanPerInstalment)} more loan` : ''}.`;
      const loanLine = isTurn ? `Still no loan is safe: ${sar(Math.max(0, need - s.surplus))} a year more is needed before debt cover allows one.` : `Safe loan ${sar(prev.safeLoan)} → <b>${sar(s.safeLoan)}</b> (${signed(s.adds)}), now held by ${held(s.limitedBy, p.capLifted)}.`;
      return `<div class="rstep">
        <button type="button" class="rung rs" data-step aria-expanded="false">
          <div class="rl"><b><i>${k + 1}</i> ${whoPill(s.who)} ${esc(s.title)}</b><span>${isTurn ? `cash from trading ${signed(dS)} a year` : `held by ${held(s.limitedBy, p.capLifted)}`}</span></div>
          ${bar(val(prev), val(s), 'step')}
          <div class="rv">${sar(val(s))}<span class="${(isTurn ? dS : s.adds) >= 0 ? 'good' : 'concern'}">${signed(isTurn ? dS : s.adds)}</span></div>
        </button>
        <div class="rwhy" hidden>
          <p><b>Why here.</b> ${esc(s.why)}</p>
          <p><b>How it gets there.</b> ${how}</p>
          <div class="rtiles">
            ${tile('Cash from trading, weakest year', sar(prev.surplus), sar(s.surplus), signed(dS), Math.abs(dS) >= 1000)}
            ${tile('Room for a new instalment', `${sar(prev.roomPerMonth)}/mo`, `${sar(s.roomPerMonth)}/mo`, signed(dRoom), Math.abs(dRoom) >= 100)}
            ${tile('Loan per riyal of instalment', num(prev.loanPerInstalment), `${num(s.loanPerInstalment)} (${s.tenorMonths} mo)`, termMoved ? `${prev.tenorMonths} → ${s.tenorMonths} months` : 'same term', termMoved)}
          </div>
          <p>${loanLine}</p>
          <p class="small">${s.who === 'bank' ? 'The bank does this, in how it offers the loan.' : 'The owner does this.'} Effort ${s.effort} of 5; chance it is carried through ${chance(s.followThrough)} (a stand-in until the bank's own follow-ups show it). Every figure is from the same simulated futures, with this change and every one above it made.</p>
        </div>
      </div>`;
    }).join('');
    const combos = p.combos ? esc(JSON.stringify(p.combos.map((c) => [c.ids, c.safeLoan, c.limitedBy, c.surplus]))) : '';
    const tryIt = p.combos && b.length > 1 ? `<div class="rtry" data-combos="${combos}" data-start="${val(st)}" data-start-surplus="${st.surplus}" data-start-limit="${esc(st.limitedBy)}" data-turn="${isTurn ? 1 : 0}" data-lifted="${p.capLifted ? 1 : 0}" data-goal="${goal}" data-lo="${lo}" data-hi="${hi}">
        <h4>Try it: switch changes on and off</h4>
        <div class="rtoggles">${b.map((s) => `<label><input type="checkbox" value="${esc(s.id)}" checked> ${esc(s.title)}</label>`).join('')}</div>
        <div class="rout"></div>
        <p class="small">Every mix of these changes was run on the futures beforehand, so each answer here is measured, not added up: changes that overlap add less together than apart.</p>
      </div>` : '';
    return `<div class="rdetail" id="route-${i}" data-route-detail="${i}" hidden>
      <h4>${esc(kinds.join(' · '))}: how it gets there</h4>
      <p class="small" style="margin:0 0 8px">Tap a change to see what it moves in the business. The line marks ${goalName}${isTurn ? ` (${sar(need)} a year: the bank's ${String(r.capacity?.floor ?? 1.25)} times the ${sar(r.capacity?.existingDebt ?? 0)} of debt already paid each year)` : ''}.</p>
      <div class="ladder">
        <div class="rung rs0"><div class="rl"><b>${isTurn ? 'Today' : p.capLifted ? 'Today, cap lifted' : 'Today'}</b><span>${isTurn ? 'cash from trading in the weakest year' : `held by ${held(st.limitedBy, p.capLifted)}`}</span></div>${bar(0, val(st), 'now')}<div class="rv">${sar(val(st))}</div></div>
        ${steps}
      </div>
      ${tryIt}
    </div>`;
  });

  return `<h3 style="margin-top:4px">Routes</h3>
    <div class="routes">${cards.join('')}</div>
    ${details.join('')}
    <p class="small">Tap a route to open it underneath. Bank changes are in how the loan is offered and need nothing from the owner. A loan counts as safe when cash goes past the overdraft limit in 1 future in 10 or fewer over the term, and debt cover in the weakest year stays at the bank's floor.</p>`;
}

/** Route cards: open one route at a time, open a change's detail, and read a mix of changes from the measured subsets. */
function wireRoutes(): void {
  const limitName: Record<string, string> = { cash: 'cash over the term', 'debt cover': 'debt cover in the weakest year', 'near-term cash': 'cash in the next 13 weeks', 'turnover cap': "the bank's turnover cap", 'no room': 'no loan safe yet' };
  const update = (box: HTMLElement) => {
    const combos = JSON.parse(box.dataset.combos ?? '[]') as [string[], number, string, number][];
    const on = Array.from(box.querySelectorAll<HTMLInputElement>('input:checked')).map((x) => x.value).sort().join('+');
    const turn = box.dataset.turn === '1';
    const hit = combos.find((c) => [...c[0]].sort().join('+') === on);
    const loan = hit ? hit[1] : Number(box.dataset.start), surplus = hit ? hit[3] : Number(box.dataset.startSurplus), lim = hit ? hit[2] : box.dataset.startLimit ?? '';
    const v = turn ? surplus : loan, lo = Number(box.dataset.lo), hi = Number(box.dataset.hi), goal = Number(box.dataset.goal);
    const pos = (x: number) => `${Math.max(0, Math.min(100, ((x - lo) / (hi - lo || 1)) * 100)).toFixed(1)}%`;
    box.querySelector('.rout')!.innerHTML = loc(`<div class="rb big"><div class="seg step" style="width:${pos(v)}"></div><div class="goal" style="left:${pos(goal)}"></div></div>
      <p>${turn ? `Cash from trading in the weakest year: <b>${sar(surplus)}</b>. ${surplus >= goal ? 'Debt cover now allows a loan.' : `${sar(goal - surplus)} a year short of where debt cover allows any loan.`}`
        : `Safe loan with these: <b>${sar(loan)}</b>, held by ${box.dataset.lifted === '1' && lim === 'turnover cap' ? 'the most tested here, 60% of a year’s sales' : limitName[lim] ?? lim}. Cash from trading in the weakest year: ${sar(surplus)}.`}</p>`);

  };
  document.addEventListener('click', (e) => {
    const t = e.target as Element;
    const card = t.closest?.('.route') as HTMLElement | null;
    if (card) {
      const i = card.dataset.route!, open = card.getAttribute('aria-expanded') === 'true';
      document.querySelectorAll<HTMLElement>('.route').forEach((c) => c.setAttribute('aria-expanded', 'false'));
      document.querySelectorAll<HTMLElement>('[data-route-detail]').forEach((d) => { d.hidden = true; });
      if (!open) {
        card.setAttribute('aria-expanded', 'true');
        const d = document.querySelector<HTMLElement>(`[data-route-detail="${i}"]`);
        if (d) {
          d.hidden = false;
          d.querySelectorAll<HTMLElement>('.rtry').forEach(update);
          d.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
      return;
    }
    const step = t.closest?.('[data-step]') as HTMLElement | null;
    if (step) {
      const why = step.nextElementSibling as HTMLElement | null;
      const open = step.getAttribute('aria-expanded') === 'true';
      step.setAttribute('aria-expanded', open ? 'false' : 'true');
      if (why) why.hidden = open;
    }
  });
  document.addEventListener('change', (e) => {
    const box = (e.target as Element).closest?.('.rtry') as HTMLElement | null;
    if (box) update(box);
  });
}

function viewPath(): string {
  const { a } = state!;
  const r = a.pathToReady;
  if (!r) return '';
  const top = Math.max(r.target.amount, r.reach, 1);
  const w = (x: number) => `${Math.max(0, Math.min(100, (x / top) * 100)).toFixed(1)}%`;
  const target = `${sar(r.target.amount)} (${esc(r.target.source)})`;
  const full = r.target.source.startsWith('the ') ? esc(r.target.source) : `the full ${esc(r.target.source)}`;
  const blocked = r.now.noRoomBecause === 'debt cover' ? 'cash from trading does not cover the debt already held, with the room the bank asks for'
    : r.now.noRoomBecause === 'near-term cash' ? 'the next 13 weeks already carry too high a chance of going past the overdraft limit'
    : 'cash goes past the overdraft limit in too many futures even without a new loan';
  const limitName: Record<string, string> = { cash: 'cash over the term', 'debt cover': 'debt cover in the weakest year', 'near-term cash': 'cash in the next 13 weeks', 'turnover cap': "the bank's turnover cap", 'no room': 'no room' };
  const unlocked = Math.max(0, r.reach - r.now.amount) + r.alsoLends;
  const also = r.alsoLends > 0 ? ` On top of the term loan, the bank lends ${sar(r.alsoLends)} against invoices.` : '';
  const capHides = r.open > r.now.amount + 5000 ? ` The cap holds it there: without it, the business could already carry ${sar(r.open)} as it trades today.` : '';
  const lead = r.status === 'ready now' ? `Ready now: the business can safely carry ${sar(r.now.amount)}, ${full}.${capHides}`
    : r.status === 'ready with changes' ? `Ready with ${r.steps.length === 1 ? 'one change' : `${r.steps.length} changes`}: the safe loan goes from ${sar(r.now.amount)} to ${sar(r.reach)}, ${full}.${also}`
    : r.status === 'partly' ? `These changes take the safe loan from ${sar(r.now.amount)} to ${sar(r.reach)}, ${sar(r.shortBy)} short of ${target}.${also}`
    : `Not ready yet: ${blocked}. Nothing on the menu below changes that on its own; the sum further down shows how far off it is.`;
  const whoPill = (who: string) => `<span class="pill ${who === 'bank' ? 'watch' : 'good'}">${who === 'bank' ? 'Bank' : 'Owner'}</span>`;
  const row = (label: string, sub: string, before: number, after: number, tone: 'now' | 'step' | 'season', tip: string, who = '') => `
    <div class="rung"${tip} tabindex="0">
      <div class="rl"><b>${who ? `${whoPill(who)} ` : ''}${esc(label)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
      <div class="rb"><div class="seg now" style="width:${w(before)}"></div>${after > before ? `<div class="seg ${tone}" style="width:${w(after - before)}"></div>` : ''}<div class="goal" style="left:${w(r.target.amount)}"></div></div>
      <div class="rv">${sar(after)}${after > before && tone !== 'now' ? `<span class="good">+${nf.format(Math.round(after - before))}</span>` : ''}</div>
    </div>`;
  const prev = r.steps.length ? r.steps[r.steps.length - 1]!.safeLoan : r.now.amount;
  const se = r.seasonal;
  const seasonLine = !se ? '' : se.adds > 0
    ? row('Repay more in strong months, less in weak ones', `instalments from ${sar(se.range.min)} to ${sar(se.range.max)} a month, the same value to the bank as level ones`, prev, se.safeLoan, 'season',
      pointTip('Repayments matched to the seasons', [['Safe loan with level instalments', sar(prev)], ['With matched instalments', sar(se.safeLoan)], ['Instalments', `${sar(se.range.min)} to ${sar(se.range.max)}`], ['Measured on', 'the same futures, with every change above made']]), 'bank')
    : '';
  const seasonNote = se && se.adds === 0 && r.status !== 'ready now' ? `<p class="small">Matching repayments to the seasons (${sar(se.range.min)} to ${sar(se.range.max)} a month, the same value to the bank) does not raise this amount${r.limitedBy === 'debt cover' ? ': the limit is debt cover over a full year, which the shape of the year’s payments does not change' : ''}.${se.probTroubleLevel !== null && se.probTroubleMatched !== null && se.probTroubleLevel - se.probTroubleMatched >= 0.01 ? ` It does lower the chance of going past the limit during the term from ${chance(se.probTroubleLevel)} to ${chance(se.probTroubleMatched)}.` : ''}</p>` : '';

  const routes = routeCards();
  // any one of these on its own
  const pp = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
  const longest = Math.max(...r.options.filter((x) => x.group === 'tenor').map((x) => x.loan?.tenorMonths ?? 0), 0);
  const fr = r.frontier.filter((f) => f.needed !== null || f.neededLongTerm !== null || f.neededFirst !== null || f.reachAtMost > r.now.amount);
  const frontier = fr.length ? `<h3 style="margin-top:16px">Or any one of these on its own</h3>
    <table><tr><th>Change</th><th>Needed for ${sar(r.target.amount)}${longest ? ` over ${a.loanTemplate.tenorMonths} months` : ''}</th>${longest ? `<th>Over ${longest} months</th>` : ''}${fr.some((f) => f.neededFirst !== null) ? '<th>Needed for a first loan of SAR 50,000</th>' : ''}</tr>
    ${fr.map((f) => `<tr><td>${esc(f.label)}</td><td>${f.needed !== null ? `<b>${pp(f.needed)}</b>` : `not on its own: ${pp(f.most)} gets to ${sar(f.reachAtMost)}`}</td>${longest ? `<td>${f.neededLongTerm !== null ? pp(f.neededLongTerm) : 'not on its own'}</td>` : ''}${fr.some((x) => x.neededFirst !== null) ? `<td>${f.neededFirst !== null ? pp(f.neededFirst) : 'not on its own'}</td>` : ''}</tr>`).join('')}
    </table><p class="small">The smallest amount of each change that makes the target safe with nothing else changed, found by trying amounts on the futures until the checks just pass.</p>` : '';

  // the sum behind debt cover
  const c = r.capacity;
  const capSum = c && (r.now.limitedBy === 'debt cover' || r.now.noRoomBecause === 'debt cover' || r.limitedBy === 'debt cover') ? `<h3 style="margin-top:16px">Why debt cover sets the amount</h3>
    <p style="margin:0 0 6px">In its weakest year over the term, the business makes about <b>${sar(c.weakestYearSurplus)}</b> from trading before debt. The bank wants that to cover debt ${c.floor} times, so at most ${sar(c.weakestYearSurplus / c.floor)} a year can go on debt; ${sar(c.existingDebt)} already does. That leaves <b>${sar(c.roomPerMonth)} a month</b> for a new instalment, and over ${a.loanTemplate.tenorMonths} months each riyal of instalment carries about ${num(c.loanPerInstalment)} riyals of loan: about <b>${sar(c.bySum)}</b>.</p>
    <p class="small">So there are three ways up: more cash from trading (each 1% off supplier prices is about ${sar(c.perSupplierPoint)} a year${c.perPayrollPoint > 0 ? `, each 1% off payroll ${sar(c.perPayrollPoint)}` : ''}), less existing debt each month (refinancing it over a longer term), or more loan per riyal of instalment (a longer term). The sum explains the limit; the amounts on this page come from the search on the futures, which also checks cash.</p>` : '';

  // the ceiling
  const ce = r.ceiling;
  const ceilingText = !ce ? '' : ce.amount <= 0
    ? `<h3 style="margin-top:16px">How far it can go</h3><p style="margin:0">Even with every change on the menu made, no loan is safe yet.${c ? ` In its weakest year the business makes ${sar(c.weakestYearSurplus)} from trading before debt, against ${sar(c.existingDebt)} of existing debt: it needs about ${sar(c.neededBeforeAnyLoan)} a year more before debt cover allows any new loan${c.withEverything !== undefined ? `, and everything on the menu adds ${sar(c.withEverything - c.weakestYearSurplus)}` : ''}.` : ''} This is a turnaround before it is a loan: start with the changes that add most to cash from trading, in the list below.</p>`
    : `<h3 style="margin-top:16px">How far it can go</h3><p style="margin:0">With every change on the menu made, the cash path could carry up to <b>${sar(ce.amount)}</b>, held there by ${limitName[ce.limitedBy] ?? ce.limitedBy}. ${ce.amount > ce.cap ? `The bank’s own cap is ${sar(ce.cap)}: past it, the limit is the bank’s rule, not the business.` : `That is the ceiling for this business as it trades today; past it, only more sales would move it.`}</p>`;

  // every change measured
  const horizon = 'Less than today on its own: a longer term stretches the cash checks over more months, so it only helps once the changes that add cash are made';
  const menuRows = r.options.map((o) => `<tr${pointTip(o.title, [['Why here', o.why], ['Safe loan with this alone', sar(o.alone)], ['Most it carries alone, cap lifted', sar(o.upTo)], ...(o.alone < r.now.amount && o.group === 'tenor' ? [['Why lower', horizon]] as [string, string][] : []), ['Effort (1 to 5)', String(o.effort)], ['Chance it is carried through', `${chance(o.followThrough)} (stand-in)`]])} tabindex="0"><td>${whoPill(o.who)} ${esc(o.title)}</td><td>${o.adds > 0 ? `+${num(o.adds)}` : o.alone < r.now.amount ? `<span class="concern">${num(o.alone - r.now.amount)}</span>` : '–'}</td><td>${o.upTo > r.open ? `+${num(o.upTo - r.open)}` : '–'}</td><td>${o.effort}</td></tr>`).join('');
  const menu = r.options.length ? `<details style="margin-top:14px"><summary>Every change tried for this business (${r.options.length}), and what each does alone</summary>
    <table><tr><th>Change</th><th>Adds to the safe loan, up to the target</th><th>Adds past the target and cap</th><th>Effort</th></tr>${menuRows}</table>
    <p class="small">Only changes this business's own statements show could apply are tried. Tap one for why it matters here. The first column stops at the target; the second measures the same change with the bank's cap lifted, so it shows what each is worth even where the target is already met.${r.options.some((o) => o.alone < r.now.amount && o.group === 'tenor') ? ' A longer term can show less than today on its own: it stretches the cash checks over more months, so it helps only once changes that add cash are made.' : ''}</p></details>` : '';

  return `<div class="card path" style="margin-bottom:14px">
    <h3>Path to ready</h3>
    <p class="lead" style="margin:0 0 10px">${lead}${unlocked > 0 && r.status !== 'ready now' ? ` <b>${sar(unlocked)}</b> of lending unlocked.` : ''}</p>
    ${routes}
    ${seasonLine ? `<div class="ladder">${seasonLine}</div>` : ''}
    ${seasonNote}${frontier}${capSum}${ceilingText}${menu}
  </div>`;
}

/**
 * What we found: findings that join the business's data points to each other, on top of the plain advice.
 * The owner's page shows them all; the lender's page shows those that matter to the bank.
 */
function viewFindings(forBank: boolean): string {
  const { a } = state!;
  const list = (a.insights ?? []).filter((x) => !forBank || x.audience !== 'owner');
  if (!list.length) return '';
  const who = { owner: 'For the owner', bank: 'For the bank', both: 'Owner and bank' } as const;
  return `<div class="card finds" style="margin-bottom:14px">
    <h3>${forBank ? 'What the data shows that the checks do not' : 'What we found in your data'}</h3>
    <p class="small" style="margin:0 0 8px">Each finding links two or more things that are usually looked at one at a time: who pays, when bills leave, what was declared to ZATCA, and the same forecast futures as above. Biggest first. Tap one to see how it was measured.</p>
    ${list.map((x) => `<div class="find" tabindex="0"${pointTip(x.title, [...x.figures, ['How', x.how]])}>
      <div class="ft"><span class="pill ${x.audience === 'owner' ? 'good' : 'watch'}">${who[x.audience]}</span> ${esc(x.title)}</div>
      <div class="fw">${esc(x.detail)}</div>
      <div class="fa"><b>What to do.</b> ${esc(x.action)}</div>
    </div>`).join('')}
  </div>`;
}

/** Where the risk comes from, in riyals: the expected shortfall past the limit, split exactly between its causes (Shapley). */
function riskSplitCard(): string {
  const at = state!.a.quant?.attribution;
  if (!at || at.shortfall < 100 || !at.shares.length) return '';
  const top = Math.max(...at.shares.map((x) => x.sar), at.remaining, 1);
  const bar = (label: string, v: number, sub: string, tip: string) => `<div class="rung"${tip} tabindex="0">
      <div class="rl"><b>${esc(label)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
      <div class="rb"><div class="seg now" style="width:${Math.max(0, Math.min(100, (v / top) * 100)).toFixed(1)}%"></div></div>
      <div class="rv">${sar(v)}</div></div>`;
  const shown = at.shares.filter((x) => x.sar >= Math.max(50, at.shortfall * 0.01));
  const loan = at.loanAmount ? ` with a ${sar(at.loanAmount)} loan in place` : '';
  return `<div class="card path" style="margin-bottom:14px">
    <h3>Where the risk comes from, in riyals</h3>
    <p class="lead" style="margin:0 0 10px">Over the next ${at.months} months${loan}, ${chance(at.chance)} of futures take the account past its limit. Averaged over every future, that is <b>${sar(at.shortfall)}</b> of shortfall. Here it is split between its causes, and the parts add up to the whole.</p>
    <div class="ladder">${shown.map((x) => bar(x.text, x.sar, `${Math.round((x.sar / at.shortfall) * 100)}% of the shortfall · ${Math.round(x.chance * 100)} points of the chance`,
      pointTip(x.text, [['Share of the shortfall', sar(x.sar)], ['Share of the chance', `${(x.chance * 100).toFixed(1)} points`], ['Measured on', 'the same futures, with this cause fixed in every order alongside the others']]))).join('')}
      ${at.remaining >= 50 ? bar('What is left with every cause fixed', at.remaining, 'ordinary ups and downs no change removes', '') : ''}</div>
    <p class="small">Each cause is set to where a healthy business would have it, in every combination with the others, on the same futures. Its share is its average effect over all the orders in which the fixes could be made (a Shapley value), so two causes that only hurt together are both counted, and nothing is counted twice.</p>
  </div>`;
}

function viewChange(): string {
  const { a } = state!;
  const p = a.plan!;
  const chip = (name: string, before: string, after: string, how: string) =>
    `<span class="chip"${pointTip(name, [['Today', before], ['With the change', after], ['Measured on', how]])}>${esc(name)}: ${before} → <b>${after}</b></span>`;
  const eff = (e?: { cashIn12Months: number; lowestCash13: number; probTrouble13: number; safeLoan: number }, b?: typeof e) => !e || !b ? '' : NEW_UI ? deltas(e, b, chance) : `<div class="chips">
    ${chip('Cash in 12 months', sar(b.cashIn12Months), sar(e.cashIn12Months), 'the same futures, run again with the change')}
    ${chip('Lowest cash, 13 weeks', sar(b.lowestCash13), sar(e.lowestCash13), 'the middle future, day by day')}
    ${chip('Chance of trouble', chance(b.probTrouble13), chance(e.probTrouble13), 'share of futures in trouble within 13 weeks')}
    ${chip('Largest safe loan', sar(b.safeLoan), sar(e.safeLoan), 'the loan search, run again with the change')}</div>`;
  const kindName = { measured: 'Measured', data: 'Data', habit: 'Habit' } as const;
  const review = state!.review;
  const fu = review ? `<div class="card" style="margin-top:14px">
    <h3>Did the last changes work? ${day(review.from)} to ${day(review.to)}</h3>
    <p style="margin:0 0 8px" class="${review.verdict === 'worse than forecast' ? 'concern' : review.verdict === 'no change made' ? '' : 'good'}">${esc(review.note)}</p>
    ${review.adopted.length ? `<table class="cmp"><tr><th></th><th>Cash now</th></tr>
      <tr><td>Forecast then, if nothing changed</td><td>${sar(review.without.p50)} (${num(review.without.p10)} – ${num(review.without.p90)})</td></tr>
      <tr><td>Forecast then, with the changes as made</td><td>${sar(review.withChanges.p50)} (${num(review.withChanges.p10)} – ${num(review.withChanges.p90)})</td></tr>
      <tr><td>What happened (new loans and owner money taken out)</td><td><b>${sar(review.actual)}</b></td></tr></table>` : ''}
    <p class="small">Read from the statements: what the owner actually changed in the last 16 weeks, judged against the business's normal month-to-month swing, then checked against what the forecast made back then said it would do.</p>
  </div>` : '';
  return `
  <h2>What to change</h2>
  <p class="lead">Each change below was tried on the forecast itself — the same futures run again with the change made — so the effect shown is measured, not guessed. Most useful first.</p>
  ${viewPath()}
  ${riskSplitCard()}
  ${viewFindings(false)}
  ${p.together ? `<div class="card" style="margin-bottom:14px"><h3>All the measured changes together</h3>${eff(p.together.effect, p.baseline)}</div>` : ''}
  <div class="card">
    ${p.actions.map((x) => `<div class="action"><div class="t"><span class="pill ${x.kind === 'measured' ? 'good' : 'watch'}">${kindName[x.kind]}</span> ${esc(x.title)}</div><div class="w">${esc(x.why)}</div>${eff(x.after, x.before)}</div>`).join('') || '<p>Nothing stands out: the business is in good shape on every measure.</p>'}
  </div>
  ${fu}`;
}

// ---------- the hover / tap tip
let tipEl: HTMLDivElement | null = null;
let pinned: Element | null = null;
let shownFor: Element | null = null;

function hideTip(): void {
  pinned?.classList.remove('pinned');
  pinned = shownFor = null;
  tipEl?.classList.remove('on', 'is-pinned');
}

function showTip(el: Element, at?: { x: number; y: number }): void {
  if (!tipEl) return;
  if (shownFor !== el) { tipEl.innerHTML = loc(el.getAttribute('data-tip') ?? ''); shownFor = el; }
  tipEl.classList.add('on');
  const r = el.getBoundingClientRect();
  const tw = tipEl.offsetWidth, th = tipEl.offsetHeight, vw = document.documentElement.clientWidth, vh = window.innerHeight;
  // chart points follow the pointer; cards and cells sit just under (or over) the element
  const ax = at ? at.x : r.left + r.width / 2;
  let top = at ? at.y + 16 : r.bottom + 8;
  if (top + th > vh - 8) top = (at ? at.y - 16 : r.top - 8) - th;
  const left = Math.min(Math.max(8, ax - tw / 2), vw - tw - 8);
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${Math.max(8, top)}px`;
}

function wireTips(): void {
  tipEl = document.createElement('div');
  tipEl.id = 'tip';
  tipEl.setAttribute('role', 'tooltip');
  document.body.append(tipEl);
  const target = (e: Event) => (e.target as Element | null)?.closest?.('[data-tip]') ?? null;
  const isPoint = (el: Element) => el instanceof SVGElement;
  document.addEventListener('mouseover', (e) => {
    const el = target(e);
    if (el && !pinned) showTip(el, isPoint(el) ? { x: e.clientX, y: e.clientY } : undefined);
  });
  document.addEventListener('mousemove', (e) => {
    const el = target(e);
    if (el && !pinned && isPoint(el)) showTip(el, { x: e.clientX, y: e.clientY });
  });
  document.addEventListener('mouseout', (e) => {
    const el = target(e);
    const to = e.relatedTarget as Element | null;
    if (el && !pinned && !(to && (el.contains(to) || tipEl!.contains(to)))) { tipEl!.classList.remove('on'); shownFor = null; }
  });
  document.addEventListener('focusin', (e) => { const el = target(e); if (el && !pinned) showTip(el); });
  document.addEventListener('focusout', () => { if (!pinned) { tipEl!.classList.remove('on'); shownFor = null; } });
  // a click or tap pins the tip open, so it can be read on a phone and its link followed
  document.addEventListener('click', (e) => {
    const t = e.target as Element;
    const jump = t.closest?.('[data-go]');
    if (jump) { go(jump.getAttribute('data-go')!); return; }
    const opener = t.closest?.('[data-open]');
    if (opener) {
      const d = document.getElementById(opener.getAttribute('data-open')!) as HTMLDetailsElement | null;
      if (d) { d.open = true; d.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); }
      return;
    }
    if (tipEl!.contains(t)) return;
    const el = target(e);
    if (!el || el === pinned) { hideTip(); return; }
    hideTip();
    pinned = el;
    el.classList.add('pinned');
    tipEl!.classList.add('is-pinned');
    showTip(el, isPoint(el) ? { x: e.clientX, y: e.clientY } : undefined);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideTip();
    if (e.key === 'Enter' && document.activeElement?.hasAttribute('data-tip')) (document.activeElement as HTMLElement).click();
  });
  window.addEventListener('scroll', () => { if (!pinned || isPoint(pinned)) hideTip(); else showTip(pinned); }, { passive: true });
  window.addEventListener('resize', hideTip);
}

/** The address for a business: the draft design flag, if it is on, rides along. */
const urlFor = (id: string) => `?b=${id}${NEW_UI ? '&ui=new' : ''}${lookParam()}`;

// ---------- start
async function start(): Promise<void> {
  document.documentElement.dataset.ui = NEW_UI ? 'new' : 'classic';
  startWorker();
  mocks = (await (await fetch('data/index.json')).json()) as MockEntry[];
  const sel = $('#business') as HTMLSelectElement;
  let last: string | null = null;
  try { last = localStorage.getItem('bfm.last'); } catch { /* ignore */ }
  await Promise.all([styleReady, lookReady]);
  startLook();
  const first = await buildPicker(new URLSearchParams(location.search).get('b')?.split('?')[0] ?? last ?? mocks[0]!.id);
  sel.addEventListener('change', () => {
    history.replaceState(null, '', urlFor(sel.value));
    if (tab === 'manage') tab = 'stand';
    void load(sel.value);
  });
  ($('#asofDate') as HTMLInputElement).addEventListener('change', (e) => { const v = (e.target as HTMLInputElement).value; if (v) void load(sel.value, v); });
  document.querySelectorAll<HTMLButtonElement>('.tabwrap button').forEach((b) => b.addEventListener('click', () => {
    // choosing the tab you are already on does nothing new: no second animation, just back to the top
    if (b.dataset.tab === tab && tab !== 'manage' && state && !stale && $('#main').firstElementChild) { if (window.scrollY > 4) window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    go(b.dataset.tab!);
  }));
  document.addEventListener('click', (e) => {
    const m = (e.target as Element).closest?.('[data-manage]');
    if (m) { showManage({ v: 'detail', id: m.getAttribute('data-manage')! }); go('manage'); }
  });
  wireTips();
  wireRoutes();
  wireAsk($('#main'), {
    addStatements(id) { showManage(id ? { v: 'detail', id } : { v: 'list' }); go('manage'); },
    async startFrom(file) { await startFromStatement(file); go('manage'); },
  });
  onDesignChange(() => { if (tab !== 'manage') { if (askOn()) tab = 'stand'; render(); } });
  watchCharts();
  if (NEW_UI) watchLayout($('#main'), () => stage($('#main')));
  window.addEventListener('scroll', () => $('.bar').classList.toggle('lifted', window.scrollY > 4), { passive: true });
  moveThumb();
  $('#tabs').addEventListener('scroll', fadeTabEdges, { passive: true });
  window.addEventListener('resize', moveThumb);
  void document.fonts?.ready.then(moveThumb);
  await load(first);
}

void start();
