/**
 * The Businesses page: see every business (made-up samples and your own), add one, upload its statements,
 * VAT returns and credit report, and fix its profile. Everything is read and kept in this browser.
 */
import {
  derivePeriods, detectColumns, detectDateOrder, labelBreakdown, parseCsv, parseDate, parseNumber, readBureau, readStatement, readVat, relabel,
  type BusinessProfile, type ColumnMap, type DateOrder, type Field, type Table,
} from '../engine/ingest.js';
import { countryOfStatement, say, signsOf, type CountryId } from '../engine/country.js';
import { INDUSTRY_LINES } from '../engine/model.js';
import { toDay } from '../engine/dates.js';
import type { CustomerData } from '../engine/types.js';
import { dataOf, getBusiness, keepStorage, listBusinesses, newId, persistent, removeBusiness, saveBusiness, type BusinessRecord, type DocKind, type DocRecord } from './store.js';

export interface MockEntry { id: string; name: string; industryLine: string; city: string; lines: number }

export interface Hooks {
  mocks: MockEntry[];
  /** Rebuild the business picker and show this business (or keep the current one). */
  refresh(selectId?: string): Promise<void>;
  /** Open the analysis for a business. */
  open(id: string): void;
  current(): string;
  /** Let wide tables scroll inside the page, each time it is drawn again. */
  wrap(el: HTMLElement): void;
}

const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const mb = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

type View = { v: 'list' } | { v: 'new' } | { v: 'detail'; id: string };
let view: View = { v: 'list' };
let flash: { tone: 'good' | 'concern'; text: string } | null = null;

/** A file chosen for a statement, waiting for the person to confirm which column is which. */
interface Pending {
  businessId: string;
  /** The country choice, asked once: with the statement that settles it. Null before anyone, or the file's own words, has chosen. */
  country: CountryId | null;
  askCountry: boolean;
  /** Why that country is chosen, or why none is. */
  why: string;
  fileName: string;
  size: number;
  table: Table;
  map: ColumnMap;
  account: string;
  order: DateOrder;
  opening: string;
  positiveIsOut: boolean;
  from: string;
  to: string;
}
let pending: Pending | null = null;

const FIELD_NAMES: [Field, string, string][] = [
  ['date', 'Date', 'required'], ['description', 'Description', ''], ['counterparty', 'Counterparty', 'if separate'],
  ['moneyIn', 'Money in (credit)', 'if split'], ['moneyOut', 'Money out (debit)', 'if split'], ['amount', 'Amount', 'if one column'],
  ['type', 'Debit / credit marker', 'if the amount has no sign'], ['balance', 'Balance', 'recommended'], ['account', 'Account', 'if several in one file'],
  ['label', 'Nexa label', 'if the file has one'], ['marks', 'Nexa marks', 'if the file has them'],
];

// ---------------------------------------------------------------- public entry

export async function renderManage(el: HTMLElement, hooks: Hooks): Promise<void> {
  const stale = view.v === 'detail' ? await getBusiness(view.id) : null;
  if (view.v === 'detail' && !stale) view = { v: 'list' };
  el.innerHTML = view.v === 'list' ? await listHtml(hooks) : view.v === 'new' ? newHtml() : await detailHtml(view.id, hooks);
  flash = null;
  hooks.wrap(el);
  wire(el, hooks);
  // straight from a dropped statement: open at the country, not at the empty profile above it
  if (reveal) { reveal = false; requestAnimationFrame(() => el.querySelector('.country')?.scrollIntoView({ block: 'start' })); }
}

// ---------------------------------------------------------------- list

async function listHtml(hooks: Hooks): Promise<string> {
  const mine = await listBusinesses();
  const mockPill = '<span class="pill mock">Mock data</span>';
  const own = mine.map((b) => {
    const d = dataOf(b).data;
    const range = d.lines.length ? `${d.lines[0]!.date} to ${d.lines[d.lines.length - 1]!.date}` : 'no statements yet';
    return `<tr><td><b>${esc(b.profile.name)}</b></td><td>${esc(b.profile.industryLine)}</td><td>${esc(b.profile.city)}</td><td>${nf.format(d.lines.length)}</td><td class="rng">${range}</td>
      <td class="acts"><button class="btn ghost" data-act="detail" data-id="${b.id}">Manage</button>
      <button class="btn" data-act="open" data-id="${b.id}"${d.lines.length ? '' : ' disabled'}>Open analysis</button></td></tr>`;
  });
  const mocks = hooks.mocks.map((m) => `<tr><td><b>${esc(m.name)}</b> ${mockPill}</td><td>${esc(m.industryLine)}</td><td>${esc(m.city)}</td><td>${nf.format(m.lines)}</td><td class="rng">–</td>
    <td class="acts"><button class="btn ghost" data-act="open" data-id="${m.id}">Open analysis</button></td></tr>`);
  return `
  <div class="rowhead"><div><h2>Businesses</h2>
    <p class="lead" style="margin:0">Add a business, upload its bank statements, VAT returns and credit report, and every screen works from that data.</p></div>
    <button class="btn" data-act="new">Add a business</button></div>
  ${flashHtml()}
  <div class="card notice"><b>Your files stay on this device.</b> They are read in this browser and kept in its storage; nothing is uploaded or sent anywhere.
    ${persistent ? 'Clearing the browser\'s site data deletes them, so download a backup from a business\'s page if you need one.' : '<span class="concern">This browser is not keeping storage (a private window?), so businesses will be lost when the tab closes.</span>'}</div>
  <div class="card"><table class="list"><thead><tr><th>Business</th><th>Industry</th><th>City</th><th>Statement lines</th><th>Covers</th><th></th></tr></thead><tbody>${[...own, ...mocks].join('')}</tbody></table>
    <p class="small" style="margin:12px 0 0">${mockPill} marks generated sample businesses, not real companies. ${mine.length ? '' : 'Use <b>Add a business</b> to upload a real one.'}</p></div>`;
}

const flashHtml = () => (flash ? `<div class="card flash ${flash.tone}">${esc(flash.text)}</div>` : '');

// ---------------------------------------------------------------- country

const COUNTRY_NAMES: [CountryId, string][] = [['GB', 'United Kingdom'], ['SA', 'Saudi Arabia']];
const COUNTRY_USES: Record<CountryId, string> = { GB: 'BFM will use pounds, UK VAT and UK bank holidays.', SA: 'BFM will use riyals, Saudi VAT and the Saudi calendar.' };
/** A business is settled once it has a country, or statement lines read before BFM asked (those are Saudi). */
const settled = (rec: BusinessRecord) => !!rec.profile.country || rec.documents.some((d) => d.lines?.length);

function countryHtml(p: Pending): string {
  return `<fieldset class="country"><legend>Where is this business?</legend>
    <div>${COUNTRY_NAMES.map(([id, name]) => `<button type="button" data-act="country" data-id="${id}" aria-pressed="${p.country === id}">${name}</button>`).join('')}</div>
    <p id="country-why">${p.why}${p.country ? ` ${COUNTRY_USES[p.country]}` : ''}</p></fieldset>`;
}

// ---------------------------------------------------------------- profile form

const blank = (): BusinessProfile => ({ name: '', crNumber: '', industryLine: 'Other', city: '', establishmentDate: '', overdraftLimit: 0, owners: [], relatedParties: [], vatFiling: 'quarterly' });

function profileForm(p: BusinessProfile, idp: string, isSettled: boolean): string {
  const lines = [...INDUSTRY_LINES, 'Other'];
  const known = lines.includes(p.industryLine) ? p.industryLine : 'Other';
  return `<div class="form">
    <label>Business name<input id="${idp}name" value="${esc(p.name)}" required></label>
    <label>Country<select id="${idp}country">${isSettled ? '' : `<option value=""${p.country ? '' : ' selected'}>Read it from the statement</option>`}${COUNTRY_NAMES.map(([id, name]) => `<option value="${id}"${(p.country ?? (isSettled ? 'SA' : '')) === id ? ' selected' : ''}>${name}</option>`).join('')}</select></label>
    <label>CR number<input id="${idp}cr" value="${esc(p.crNumber)}"></label>
    <label>Industry<select id="${idp}industry">${lines.map((l) => `<option${l === known ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
    <label>City<input id="${idp}city" value="${esc(p.city)}"></label>
    <label>Established<input id="${idp}est" type="date" value="${esc(p.establishmentDate)}"></label>
    <label>Overdraft limit (SAR)<input id="${idp}od" type="number" min="0" step="1000" value="${p.overdraftLimit}"></label>
    <label>VAT returns are filed<select id="${idp}vat"><option value="quarterly"${p.vatFiling === 'quarterly' ? ' selected' : ''}>Quarterly</option><option value="monthly"${p.vatFiling === 'monthly' ? ' selected' : ''}>Monthly</option></select></label>
  </div>
  <div class="form" style="margin-top:12px">
    <label>Owners, one per line: name, nationality, share %<textarea id="${idp}owners" rows="3" placeholder="Khalid Al Otaibi, Saudi, 60">${esc(p.owners.map((o) => `${o.name}, ${o.nationality}, ${Math.round(o.share * 100)}`).join('\n'))}</textarea></label>
    <label>Related parties, one per line (other companies the owners control)<textarea id="${idp}related" rows="3">${esc(p.relatedParties.join('\n'))}</textarea></label>
  </div>
  <p class="small">Owners' names are used to spot drawings: a payment to an owner is not a supplier cost. Use the name as it appears on the statement.</p>`;
}

function readProfile(idp: string, root: ParentNode = document): BusinessProfile {
  const v = (id: string) => (root.querySelector(`#${idp}${id}`) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  const owners = v('owners').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, nationality, share] = l.split(',').map((x) => x.trim());
    const s = parseNumber(share ?? '');
    return { name: name ?? '', nationality: nationality ?? '', share: Number.isFinite(s) ? (s > 1 ? s / 100 : s) : 1 };
  });
  return {
    name: v('name').trim() || 'Untitled business', crNumber: v('cr').trim(), industryLine: v('industry'), city: v('city').trim(), establishmentDate: v('est'),
    overdraftLimit: Math.max(0, Number(v('od')) || 0), owners, relatedParties: v('related').split('\n').map((l) => l.trim()).filter(Boolean), vatFiling: v('vat') as 'monthly' | 'quarterly',
    country: (v('country') || undefined) as CountryId | undefined,
  };
}

function newHtml(): string {
  return `<h2>Add a business</h2>
  <p class="lead">Start with the basics. Next you will upload its documents.</p>
  <div class="card">${profileForm(blank(), 'n-', false)}
    <p style="margin:16px 0 0"><button class="btn" data-act="create">Create and add documents</button> <button class="btn ghost" data-act="list">Cancel</button></p></div>
  <div class="card" style="margin-top:16px"><h3>Or start from a full business file</h3>
    <p class="small" style="margin-top:0">A JSON file in the engine's own format (as <code>data/*.json</code>): profile, statement lines with labels, VAT returns and credit report together.</p>
    <input type="file" id="n-json" accept=".json,application/json"></div>`;
}

// ---------------------------------------------------------------- detail

const KIND_NAMES: Record<DocKind, string> = { statement: 'Bank statement', vat: 'VAT returns', bureau: 'Credit report', full: 'Full business file' };

async function detailHtml(id: string, hooks: Hooks): Promise<string> {
  const rec = (await getBusiness(id))!;
  const { data, notes } = dataOf(rec);
  const choosing = pending && pending.businessId === id && pending.askCountry ? pending : null;
  const profile = choosing ? { ...rec.profile, country: choosing.country ?? undefined } : rec.profile;
  const months = new Set(data.lines.map((l) => l.date.slice(0, 7)));
  const heldDays = data.periods.reduce((n, p) => n + toDay(p.to) - toDay(p.from) + 1, 0);
  const labels = labelBreakdown(data.lines);
  const auto = rec.documents.some((d) => d.auto);
  const docs = rec.documents.map((d) => `<tr><td><b>${esc(d.name)}</b>${d.notes.length ? `<ul class="small docnotes">${d.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}</td>
    <td>${KIND_NAMES[d.kind]}</td><td>${d.lines ? `${nf.format(d.lines.length)} lines` : d.vat ? `${d.vat.length} returns` : d.bureau ? `${d.bureau.length} facilities` : ''}</td>
    <td>${d.addedAt.slice(0, 10)}</td><td class="acts"><button class="btn ghost" data-act="deldoc" data-doc="${d.id}">Remove</button></td></tr>`).join('');
  return `
  <p style="margin:0 0 8px"><button class="btn ghost" data-act="list">← All businesses</button></p>
  <h2>${esc(rec.profile.name)}</h2>
  <p class="lead">Upload its documents below. Every screen then works from them. Figures are only as good as what is uploaded: months with no statement are left out, never counted as zero.</p>
  ${flashHtml()}
  <div class="grid half">
    <div class="card"><h3>Profile</h3>${say(profileForm(profile, 'p-', settled(rec)), profile.country)}<p style="margin:14px 0 0"><button class="btn" data-act="saveprofile">Save profile</button></p></div>
    <div class="card"><h3>What is held</h3>
      <table><tbody>
        <tr><td>Statement lines</td><td>${nf.format(data.lines.length)}</td></tr>
        <tr><td>Accounts</td><td>${new Set(data.lines.map((l) => l.account)).size}</td></tr>
        <tr><td>From – to</td><td>${data.lines.length ? `${data.lines[0]!.date} – ${data.lines[data.lines.length - 1]!.date}` : '–'}</td></tr>
        <tr><td>Months with lines</td><td>${months.size}</td></tr>
        <tr><td>Days covered by a statement</td><td>${nf.format(heldDays)}</td></tr>
        <tr><td>VAT returns</td><td>${data.vatReturns.length}</td></tr>
        <tr><td>Credit-report facilities</td><td>${data.bureau.length}</td></tr>
      </tbody></table>
      ${notes.map((n) => `<p class="small" style="margin:8px 0 0">${esc(n)}</p>`).join('')}
      ${data.lines.length && months.size < 6 ? '<p class="small concern" style="margin:8px 0 0">Under 6 months of statements: the forecast will be thin. 12 to 24 months works best.</p>' : ''}
      <p style="margin:14px 0 0"><button class="btn" data-act="open" data-id="${rec.id}"${data.lines.length ? '' : ' disabled'}>Open analysis</button>
      <button class="btn ghost" data-act="export">Download backup (JSON)</button></p></div>
  </div>
  <div class="card" style="margin-top:16px"><h3>Documents</h3>
    ${rec.documents.length ? `<table><thead><tr><th>File</th><th>Type</th><th>Read</th><th>Added</th><th></th></tr></thead><tbody>${docs}</tbody></table>` : '<p style="margin-top:0">Nothing uploaded yet.</p>'}
    ${pending && pending.businessId === id ? mappingHtml(pending) : say(addDocHtml(), profile.country)}
  </div>
  ${labels.length ? say(`<div class="card" style="margin-top:16px"><h3>How the statement lines were labelled</h3>
    <p class="small" style="margin-top:0">${auto ? 'No Nexa labels came with the file, so lines were labelled by keyword rules. Check that money in and the big costs sit under the right heading; if not, add <b>label</b> and <b>marks</b> columns to the file, or tell the owners of the rules.' : 'Labels as read from the files.'}</p>
    <table><thead><tr><th>Label</th><th>Lines</th><th>Money moved (SAR)</th></tr></thead><tbody>${labels.map((l) => `<tr><td>${esc(l.label)}</td><td>${nf.format(l.count)}</td><td>${nf.format(l.amount)}</td></tr>`).join('')}</tbody></table></div>`, profile.country) : ''}
  <div class="card" style="margin-top:16px"><h3>Delete this business</h3><p class="small" style="margin-top:0">Removes the business and everything uploaded for it from this browser.</p><button class="btn danger" data-act="delbiz">Delete ${esc(rec.profile.name)}</button></div>`;
}

function addDocHtml(): string {
  return `<div class="adddoc"><h3 style="margin-top:18px">Add a document</h3>
    <div class="form">
      <label>What is it?<select id="d-kind">
        <option value="statement">Bank statement (CSV)</option>
        <option value="vat">VAT returns (CSV)</option>
        <option value="bureau">Credit report / SIMAH facilities (CSV)</option>
        <option value="full">Full business file (JSON)</option></select></label>
      <label>File<input type="file" id="d-file" accept=".csv,.tsv,.txt,.json,text/csv,application/json"></label>
    </div>
    <p class="small" id="d-help"></p></div>`;
}

const HELP: Record<DocKind, string> = {
  statement: 'Export the account statement from internet banking as CSV: a date, a description, money out and in (or one amount), and ideally the balance. One file per account; add as many files as you have. Overlaps are counted once. In Excel, use Save As, CSV.',
  vat: 'One row per VAT return: period start, period end, standard-rated sales (box 1, excluding VAT) and net VAT due.',
  bureau: 'One row per facility: lender, product, status (active or closed), monthly instalment, outstanding amount and maturity date. Used to find loans the statements never show.',
  full: 'The engine\'s own JSON format (see data/*.json). Lines, periods, VAT returns and the credit report are added to this business.',
};

function mappingHtml(p: Pending): string {
  const opt = (sel: number | undefined) => `<option value="">— none —</option>${p.table.headers.map((h, i) => `<option value="${i}"${sel === i ? ' selected' : ''}>${esc(h || `Column ${i + 1}`)}</option>`).join('')}`;
  const pv = p.table.rows.slice(0, 5);
  const col = (r: string[], f: Field) => (p.map[f] === undefined ? '' : r[p.map[f]!] ?? '');
  return `<div class="adddoc">${p.askCountry ? countryHtml(p) : ''}<h3 style="margin-top:18px">Check the columns in ${esc(p.fileName)}</h3>
    <p class="small" style="margin-top:0">${nf.format(p.table.rows.length)} rows found. We guessed which column is which from the headings; correct any that are wrong.</p>
    ${p.map.date === undefined || (p.map.amount === undefined && p.map.moneyIn === undefined && p.map.moneyOut === undefined) ? '<p class="small concern" style="margin:0 0 10px">We could not find the date or amount columns by their headings. Choose them below, or check this is a bank statement.</p>' : ''}
    <div class="form">${FIELD_NAMES.map(([f, name, hint]) => `<label>${name}${hint ? ` <span class="faint">(${hint})</span>` : ''}<select data-map="${f}">${opt(p.map[f])}</select></label>`).join('')}</div>
    <div class="form" style="margin-top:12px">
      <label>Account name<input id="m-account" value="${esc(p.account)}"></label>
      <label>Dates are written<select id="m-order"><option value="dmy"${p.order === 'dmy' ? ' selected' : ''}>Day first (31/12/2025)</option><option value="mdy"${p.order === 'mdy' ? ' selected' : ''}>Month first (12/31/2025)</option><option value="ymd"${p.order === 'ymd' ? ' selected' : ''}>Year first (2025-12-31)</option></select></label>
      <label>Balance before the first row (only if no balance column)<input id="m-opening" type="number" value="${esc(p.opening)}" placeholder="0"></label>
      <label>One amount column: a positive amount is<select id="m-sign"><option value="in"${p.positiveIsOut ? '' : ' selected'}>money in</option><option value="out"${p.positiveIsOut ? ' selected' : ''}>money out</option></select></label>
      <label>Statement covers from (optional)<input id="m-from" type="date" value="${esc(p.from)}"></label>
      <label>to (optional)<input id="m-to" type="date" value="${esc(p.to)}"></label>
    </div>
    <p class="small">Leave the dates empty unless the statement was exported for a wider range than its first and last transaction (for example 1 Jan to 31 Dec with the first entry on 3 Jan). They decide which months count as fully held.</p>
    <div class="scroll"><table><thead><tr><th>Date read as</th><th>Description</th><th>In</th><th>Out</th><th>Amount</th><th>Balance</th></tr></thead><tbody>
    ${pv.map((r) => `<tr><td>${esc(parseDate(col(r, 'date'), p.order) ?? '⚠ not a date')}</td><td>${esc(col(r, 'description'))}</td><td>${esc(col(r, 'moneyIn'))}</td><td>${esc(col(r, 'moneyOut'))}</td><td>${esc(col(r, 'amount'))}</td><td>${esc(col(r, 'balance'))}</td></tr>`).join('')}</tbody></table></div>
    <p style="margin:14px 0 0"><button class="btn" data-act="import"${p.askCountry && !p.country ? ' disabled aria-describedby="country-why"' : ''}>Import statement</button> <button class="btn ghost" data-act="cancelimport">Cancel</button></p></div>`;
}

// ---------------------------------------------------------------- behaviour

function wire(el: HTMLElement, hooks: Hooks): void {
  const rerender = () => renderManage(el, hooks);
  const fail = (text: string) => { flash = { tone: 'concern', text }; return rerender(); };
  el.onclick = async (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act!, id = b.dataset.id;
    try {
      if (act === 'list') { view = { v: 'list' }; pending = null; await rerender(); }
      else if (act === 'new') { view = { v: 'new' }; await rerender(); }
      else if (act === 'open') hooks.open(id!);
      else if (act === 'detail') { view = { v: 'detail', id: id! }; pending = null; await rerender(); }
      else if (act === 'create') {
        const profile = readProfile('n-', el);
        const rec: BusinessRecord = { id: newId('u'), profile, documents: [], createdAt: new Date().toISOString(), updatedAt: '' };
        await saveBusiness(rec); void keepStorage();
        view = { v: 'detail', id: rec.id };
        flash = { tone: 'good', text: `${profile.name} created. Now upload its bank statement.` };
        await hooks.refresh(); await rerender();
      } else if (act === 'saveprofile' && view.v === 'detail') {
        const rec = (await getBusiness(view.id))!;
        const from = rec.profile.country ?? 'SA', had = settled(rec);
        rec.profile = readProfile('p-', el);
        const to = rec.profile.country ?? 'SA', moved = had && from !== to;
        if (moved) for (const d of rec.documents) if (d.auto && d.lines) d.lines = relabel(d.lines, from, to);
        await saveBusiness(rec);
        if (pending?.askCountry && rec.profile.country && rec.profile.country !== pending.country) { pending.country = rec.profile.country; pending.why = 'You chose this in the profile.'; }
        flash = { tone: 'good', text: moved ? `Profile saved. ${COUNTRY_USES[to]}` : 'Profile saved.' };
        await hooks.refresh(hooks.current() === rec.id ? rec.id : undefined); await rerender();
      } else if (act === 'deldoc' && view.v === 'detail') {
        const rec = (await getBusiness(view.id))!;
        const doc = rec.documents.find((d) => d.id === b.dataset.doc);
        if (!doc || !confirm(`Remove ${doc.name}? Its lines leave the analysis.`)) return;
        rec.documents = rec.documents.filter((d) => d.id !== doc.id);
        await saveBusiness(rec);
        flash = { tone: 'good', text: `${doc.name} removed.` };
        await hooks.refresh(hooks.current() === rec.id ? rec.id : undefined); await rerender();
      } else if (act === 'delbiz' && view.v === 'detail') {
        const rec = (await getBusiness(view.id))!;
        if (!confirm(`Delete ${rec.profile.name} and everything uploaded for it? This cannot be undone.`)) return;
        await removeBusiness(rec.id);
        view = { v: 'list' };
        flash = { tone: 'good', text: `${rec.profile.name} deleted.` };
        await hooks.refresh(hooks.current() === rec.id ? '' : undefined); await rerender();
      } else if (act === 'export' && view.v === 'detail') {
        const rec = (await getBusiness(view.id))!;
        download(`${rec.profile.name.replace(/[^\w]+/g, '-').toLowerCase() || 'business'}.json`, JSON.stringify(dataOf(rec).data));
      } else if (act === 'country' && pending) {
        syncPending(el);
        pending.country = id as CountryId;
        pending.why = `You chose ${id === 'GB' ? 'the UK' : 'Saudi Arabia'}.`;
        await rerender();
        el.querySelector<HTMLElement>('.country [aria-pressed=true]')?.focus({ preventScroll: true });
      } else if (act === 'cancelimport') {
        pending = null;
        if (quickId && view.v === 'detail' && view.id === quickId) { await removeBusiness(quickId); quickId = null; view = { v: 'list' }; }
        await rerender();
      } else if (act === 'import' && pending && view.v === 'detail') await importStatement(el, hooks);
    } catch (err) { await fail(err instanceof Error ? err.message : String(err)); }
  };
  el.onchange = async (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    try {
      if (t.id === 'd-kind') { const h = el.querySelector('#d-help'); if (h) h.textContent = HELP[t.value as DocKind]; }
      else if (t.id === 'd-file' && (t as HTMLInputElement).files?.[0] && view.v === 'detail') await chooseFile(el, hooks, (t as HTMLInputElement).files![0]!);
      else if (t.id === 'n-json' && (t as HTMLInputElement).files?.[0]) await createFromJson(hooks, (t as HTMLInputElement).files![0]!, el);
      else if (t.dataset.map && pending) { const v = (t as HTMLSelectElement).value; pending.map[t.dataset.map as Field] = v === '' ? undefined : Number(v); syncPending(el); await rerender(); }
      else if (pending && ['m-account', 'm-order', 'm-opening', 'm-sign', 'm-from', 'm-to'].includes(t.id)) { syncPending(el); await rerender(); }
    } catch (err) { await fail(err instanceof Error ? err.message : String(err)); }
  };
  const help = el.querySelector('#d-help');
  if (help) help.textContent = HELP.statement;
}

function syncPending(el: HTMLElement): void {
  if (!pending) return;
  const v = (id: string) => (el.querySelector(`#${id}`) as HTMLInputElement | null)?.value ?? '';
  pending.account = v('m-account').trim() || 'Main account';
  pending.order = (v('m-order') || pending.order) as DateOrder;
  pending.opening = v('m-opening');
  pending.positiveIsOut = v('m-sign') === 'out';
  pending.from = v('m-from');
  pending.to = v('m-to');
  el.querySelectorAll<HTMLSelectElement>('[data-map]').forEach((s) => { pending!.map[s.dataset.map as Field] = s.value === '' ? undefined : Number(s.value); });
}

const download = (name: string, text: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

const MAX_BYTES = 60 * 1024 * 1024;

/** A statement file with its columns guessed, ready for the person to check. */
function readyToImport(rec: BusinessRecord, file: File, text: string): Pending {
  const table = parseCsv(text);
  if (!table.rows.length) throw new Error('No rows were found in this file.');
  const map = detectColumns(table.headers);
  const askCountry = !rec.documents.some((d) => d.lines?.length), given = rec.profile.country, guess = countryOfStatement(text);
  const country = askCountry ? given ?? guess : null;
  const signs = country ? signsOf(text, country).join(' and ') : '';
  const why = given ? 'You chose this in the profile.' : country ? `We think it’s in ${country === 'GB' ? 'the UK' : 'Saudi Arabia'}: your statement mentions ${signs}.` : 'We couldn’t tell from your statement. Pick one to carry on.';
  return {
    businessId: rec.id, country, askCountry, why, fileName: file.name, size: file.size, table, map, account: file.name.replace(/\.[^.]+$/, '') || 'Main account',
    order: detectDateOrder(table.rows.slice(0, 300).map((r) => (map.date === undefined ? '' : r[map.date] ?? ''))), opening: '', positiveIsOut: false, from: '', to: '',
  };
}

/** The business made by startFromStatement: opened as soon as its first statement is in, removed if that is cancelled. */
let quickId: string | null = null;
let reveal = false;
/** The futures are drawn from the business's id, so the same file must give the same id to give the same answer. */
const textHash = (t: string) => { let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193); return (h >>> 0).toString(36); };
/** Straight from a dropped statement to the column check: the business is made here and can be named later. */
export async function startFromStatement(file: File): Promise<void> {
  checkReadable(file);
  const text = await file.text(), same = `u-${textHash(text)}`;
  const rec: BusinessRecord = {
    id: (await getBusiness(same)) ? newId('u') : same, createdAt: new Date().toISOString(), updatedAt: '', documents: [],
    profile: { name: 'My business', crNumber: '', industryLine: 'Other', city: '', establishmentDate: '', overdraftLimit: 0, owners: [], relatedParties: [], vatFiling: 'quarterly' },
  };
  const next = readyToImport(rec, file, text);
  await saveBusiness(rec); void keepStorage();
  view = { v: 'detail', id: rec.id };
  pending = next;
  quickId = rec.id;
  reveal = true;
}

function checkReadable(file: File): void {
  if (file.size > MAX_BYTES) throw new Error(`${file.name} is ${mb(file.size)}. Files over 60 MB are not supported; export a shorter date range.`);
  if (/\.(xlsx?|pdf)$/i.test(file.name)) throw new Error(`${file.name}: Excel and PDF files are not read yet. In Excel use Save As, then CSV, and add that file.`);
}

async function chooseFile(el: HTMLElement, hooks: Hooks, file: File): Promise<void> {
  if (view.v !== 'detail') return;
  checkReadable(file);
  const kind = (el.querySelector('#d-kind') as HTMLSelectElement).value as DocKind;
  const text = await file.text();
  const rec = (await getBusiness(view.id))!;
  const base = { id: newId('d'), name: file.name, size: file.size, addedAt: new Date().toISOString(), notes: [] as string[] };
  if (kind === 'full') {
    const j = JSON.parse(text) as Partial<CustomerData>;
    if (!Array.isArray(j.lines)) throw new Error('This JSON has no "lines" list, so it is not a business file.');
    const lines = j.lines;
    const doc: DocRecord = { ...base, kind: 'full', lines, periods: j.periods ?? derivePeriods(lines), vat: j.vatReturns ?? [], bureau: j.bureau ?? [] };
    doc.notes.push(`${lines.length} lines, ${(j.vatReturns ?? []).length} VAT returns and ${(j.bureau ?? []).length} credit-report facilities read as labelled in the file.`);
    if (!settled(rec) && j.country) rec.profile.country = j.country;
    rec.documents.push(doc);
    if (j.customer && rec.profile.name === 'Untitled business') rec.profile = { ...rec.profile, name: j.customer.name };
  } else if (kind === 'vat') {
    const r = readVat(parseCsv(text));
    if (!r.returns.length) throw new Error('No VAT returns could be read from this file.');
    rec.documents.push({ ...base, kind, vat: r.returns, notes: [`${r.returns.length} VAT returns read.`, ...r.notes] });
  } else if (kind === 'bureau') {
    const r = readBureau(parseCsv(text));
    if (!r.facilities.length) throw new Error('No credit-report facilities could be read from this file.');
    rec.documents.push({ ...base, kind, bureau: r.facilities, notes: [`${r.facilities.length} facilities read (${r.facilities.filter((f) => f.status === 'Active').length} active).`, ...r.notes] });
  } else {
    pending = readyToImport(rec, file, text);
    flash = null;
    await renderManage(el, hooks);
    return;
  }
  await saveBusiness(rec); void keepStorage();
  flash = { tone: 'good', text: `${file.name} added.` };
  await hooks.refresh(hooks.current() === rec.id ? rec.id : undefined);
  await renderManage(el, hooks);
}

async function importStatement(el: HTMLElement, hooks: Hooks): Promise<void> {
  syncPending(el);
  const p = pending!;
  const rec = (await getBusiness(p.businessId))!;
  const opening = p.opening.trim() === '' ? undefined : Number(p.opening);
  // the first statement settles the country; after that only the profile changes it
  if (p.askCountry) {
    if (!p.country) throw new Error('Choose where the business is, then import the statement.');
    rec.profile.country = p.country;
  }
  const r = readStatement(p.table, { country: rec.profile.country, map: p.map, account: p.account, openingBalance: Number.isFinite(opening) ? opening : undefined, order: p.order, positiveIsOut: p.positiveIsOut });
  if (!r.lines.length) throw new Error(`No statement lines could be read. ${r.notes.join(' ')}`);
  const stated = { ...(p.from ? { from: p.from } : {}), ...(p.to ? { to: p.to } : {}) };
  const doc: DocRecord = {
    id: newId('d'), kind: 'statement', name: p.fileName, size: p.size, addedAt: new Date().toISOString(), auto: r.autoLabelled > 0,
    lines: r.lines, periods: derivePeriods(r.lines, stated), notes: [`${nf.format(r.lines.length)} lines read, ${r.from} to ${r.to}.`, ...r.notes],
  };
  rec.documents.push(doc);
  await saveBusiness(rec); void keepStorage();
  pending = null;
  flash = { tone: 'good', text: `${p.fileName} added: ${nf.format(r.lines.length)} lines.` };
  const quick = quickId === rec.id;
  quickId = null;
  await hooks.refresh(hooks.current() === rec.id || quick ? rec.id : undefined);
  if (quick) { hooks.open(rec.id); return; }
  await renderManage(el, hooks);
}

async function createFromJson(hooks: Hooks, file: File, el: HTMLElement): Promise<void> {
  if (file.size > MAX_BYTES) throw new Error('That file is over 60 MB.');
  const j = JSON.parse(await file.text()) as Partial<CustomerData>;
  if (!Array.isArray(j.lines) || !j.customer) throw new Error('This JSON is not a business file (it needs "customer" and "lines").');
  const c = j.customer;
  const profile: BusinessProfile = {
    name: c.name || file.name.replace(/\.[^.]+$/, ''), crNumber: c.crNumber ?? '', industryLine: c.industryLine ?? 'Other', city: c.city ?? '', establishmentDate: c.establishmentDate ?? '',
    overdraftLimit: c.overdraftLimit ?? 0, owners: c.owners ?? [], relatedParties: c.relatedParties ?? [], vatFiling: j.vatFiling ?? 'quarterly', country: j.country,
  };
  const rec: BusinessRecord = {
    id: newId('u'), profile, createdAt: new Date().toISOString(), updatedAt: '',
    documents: [{ id: newId('d'), kind: 'full', name: file.name, size: file.size, addedAt: new Date().toISOString(), notes: [`${j.lines.length} lines read as labelled in the file.`], lines: j.lines, periods: j.periods ?? derivePeriods(j.lines), vat: j.vatReturns ?? [], bureau: j.bureau ?? [] }],
  };
  await saveBusiness(rec); void keepStorage();
  view = { v: 'detail', id: rec.id };
  flash = { tone: 'good', text: `${profile.name} created from ${file.name}.` };
  await hooks.refresh(); await renderManage(el, hooks);
}

/** Go to the add-a-business form or a business's page from outside (e.g. the "no statements yet" notice). */
export function showManage(v: View = { v: 'list' }): void { view = v; pending = null; }
