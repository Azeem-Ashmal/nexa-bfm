/**
 * Will it work in the real world? Plain language for owners, advice that can be checked, messy and large
 * real inputs, and what a regulator asks: reasons for every default chance, and the same answer every time.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyse, defaultAsOf, fingerprint, JARGON, reviewAdvice, explainDefault, checkInput, recomputeBalances } from '../engine/index.js';
import { buildModel } from '../engine/model.js';
import { classify } from '../engine/history.js';
import { addDays, toDay } from '../engine/dates.js';
import type { CustomerData, StatementLine } from '../engine/types.js';

const IDS = ['pharmacy', 'restaurant', 'grocer', 'bakery', 'distributor', 'workshop', 'coffee'];
const load = (id: string) => JSON.parse(readFileSync(`data/${id}.json`, 'utf8')) as CustomerData;
const fast = { paths: 400, planPaths: 200, withStress: false, withCalibration: false } as const;

function noBadNumbers(x: unknown, path = ''): void {
  if (typeof x === 'number') assert.ok(Number.isFinite(x), `not a finite number at ${path}`);
  else if (Array.isArray(x)) x.forEach((v, i) => noBadNumbers(v, `${path}[${i}]`));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) if (k !== 'history') noBadNumbers(v, `${path}.${k}`);
}

test('owner brief: plain words, short sentences, how / when / what for every business', () => {
  for (const id of IDS) {
    const d = load(id);
    const a = analyse(d, defaultAsOf(d), fast);
    const text = [a.brief.headline, ...a.brief.points.map((p) => p.text)].join(' ');
    for (const w of JARGON) assert.ok(!new RegExp(`\\b${w.trim().replace(/[-]/g, '\\-')}\\b`, 'i').test(text), `${id}: brief uses "${w}"`);
    for (const s of text.split(/(?<=[.!?])\s+/)) assert.ok(s.split(/\s+/).length <= 45, `${id}: long sentence: ${s}`);
    const kinds = new Set(a.brief.points.map((p) => p.kind));
    for (const k of ['now', 'watch', 'check', 'borrow'] as const) assert.ok(kinds.has(k), `${id}: no "${k}" point`);
    assert.ok(!/NaN|undefined|null|Infinity/.test(text), `${id}: ${text}`);
  }
});

test('owner brief timeline: today first, stops in date order, every point shown once', () => {
  for (const id of IDS) {
    const d = load(id);
    const a = analyse(d, defaultAsOf(d), fast);
    const b = a.brief;
    const ids = b.stops.map((s) => s.id);
    assert.equal(ids[0], 'today', `${id}: ${ids}`);
    assert.ok(ids.includes('low'), `${id}: no low point`);
    assert.equal(new Set(ids).size, ids.length, `${id}: a stop twice: ${ids}`);
    if (ids.includes('act')) assert.equal(ids.at(-1), 'act', `${id}: ${ids}`);
    const shown = new Set<string>([...ids, 'sure', 'borrow']);
    for (const p of b.points) assert.ok(shown.has(p.place), `${id}: "${p.text}" sits on a stop that is not shown (${p.place})`);
    for (const p of b.points) if (p.lead) assert.ok(p.text.startsWith(p.lead), `${id}: lead is not the start of "${p.text}"`);
    const text = b.stops.map((s) => `${s.when} ${s.figure} ${s.caption}`).join(' ');
    assert.ok(!/NaN|undefined|null|Infinity/.test(text), `${id}: ${text}`);
    for (const w of JARGON) assert.ok(!new RegExp(`\\b${w.trim().replace(/[-]/g, '\\-')}\\b`, 'i').test(text), `${id}: timeline uses "${w}"`);
  }
});

test('owner brief still speaks plainly when there is too little data', () => {
  const d = load('bakery');
  const cut = toDay(addDays(defaultAsOf(d), -0));
  const first = d.lines[0]!.date;
  const short = { ...d, lines: d.lines.filter((l) => l.date < addDays(first, 60)), periods: d.periods.map((p) => ({ ...p, to: addDays(first, 59) })) };
  const a = analyse(short, addDays(first, 60), fast);
  void cut;
  assert.equal(a.forecast, null);
  assert.ok(a.brief.headline.length > 10 && a.brief.points.length >= 1);
});

/** The owner cuts drawings by 30% from a given day; balances follow. */
function cutDrawings(d: CustomerData, from: number, cut: number): CustomerData {
  const lines = d.lines.map((l) => (toDay(l.date) >= from && l.moneyOut > 0 && classify(l) === 'owner' ? { ...l, moneyOut: l.moneyOut * (1 - cut) } : l));
  return { ...d, lines: recomputeBalances(lines) };
}

test('advice follow-up: a 30% cut in drawings is found, and the result lands where the forecast said', () => {
  for (const id of ['bakery', 'grocer', 'pharmacy']) {
    const d = load(id);
    const now = toDay(defaultAsOf(d));
    const then = now - 112;
    const changed = cutDrawings(d, then, 0.3);
    const r = reviewAdvice(changed, then, now, { paths: 600 })!;
    assert.ok(r, `${id}: no review`);
    const dr = r.adopted.find((x) => x.id === 'drawings');
    assert.ok(dr && Math.abs(dr.size - 0.3) < 0.08, `${id}: drawings cut read as ${dr?.size}`);
    assert.ok(r.effectForecast > 0);
    assert.notEqual(r.verdict, 'worse than forecast', `${id}: ${r.note}`);
    // and on the untouched statements, no drawings change is claimed
    const plain = reviewAdvice(d, then, now, { paths: 300 })!;
    assert.ok(!plain.adopted.some((x) => x.id === 'drawings'), `${id}: claimed a drawings change that was not made`);
  }
});

test('messy inputs: unreadable lines are set aside and reported, never crash or leak NaN', () => {
  const d = load('grocer');
  const lines: StatementLine[] = d.lines.map((l) => ({ ...l }));
  lines[10] = { ...lines[10]!, moneyIn: NaN, moneyOut: NaN };
  lines[20] = { ...lines[20]!, date: '2026-13-45' as never };
  lines[30] = { ...lines[30]!, moneyIn: -500, moneyOut: 0 };
  lines[40] = { ...lines[40]!, balance: NaN };
  lines[50] = { ...lines[50]!, moneyIn: 100, moneyOut: 100 };
  lines[60] = { ...lines[60]!, marks: undefined as never, label: undefined as never };
  lines.push({ ...lines[70]!, account: 'SA-UNKNOWN', moneyIn: 5000, moneyOut: 0 });
  // shuffled order
  for (let i = lines.length - 1; i > 0; i--) { const j = (i * 7919) % (i + 1); [lines[i], lines[j]] = [lines[j]!, lines[i]!]; }
  const messy = { ...d, lines, customer: { ...d.customer, overdraftLimit: NaN } };
  const a = analyse(messy, defaultAsOf(d), fast);
  const codes = a.audit.inputCheck.problems.map((p) => p.code);
  for (const c of ['bad-amount', 'bad-date', 'negative-amount', 'balance-filled', 'both-sides', 'unsorted', 'no-period', 'overdraft-limit']) assert.ok(codes.includes(c), `missing check ${c}: ${codes}`);
  assert.ok(a.forecast, 'still forecasts');
  noBadNumbers({ ...a, drivers: undefined });
});

test('empty and broken inputs give a plain "cannot forecast", not a crash', () => {
  const d = load('bakery');
  for (const bad of [
    { ...d, lines: [] },
    { ...d, lines: [], periods: [] },
    { ...d, periods: [] },
    { ...d, lines: d.lines.slice(0, 5) },
  ]) {
    const a = analyse(bad as CustomerData, defaultAsOf(d), fast);
    assert.equal(a.forecast, null);
    assert.ok(a.noForecastReason && a.brief.headline);
  }
});

test('a large real-size file (150,000 lines) runs and gives the same answer as the same money in fewer lines', () => {
  const d = load('grocer');
  // every line split into many smaller lines on the same day: same money, far more lines
  const big: StatementLine[] = [];
  for (const l of d.lines) {
    const n = l.moneyIn > 0 && classify(l) === 'inflow' ? 170 : 1;
    // each piece's balance steps up to the original line's balance, so breaks in the real statement stay as they are
    for (let k = 0; k < n; k++) {
      big.push({ ...l, moneyIn: l.moneyIn / n, moneyOut: l.moneyOut / n, balance: l.balance - ((n - 1 - k) * (l.moneyIn - l.moneyOut)) / n, counterparty: n > 1 ? '' : l.counterparty });
    }
  }
  assert.ok(big.length > 150_000, `${big.length} lines`);
  void recomputeBalances;
  const bigData = { ...d, lines: big };
  const t0 = Date.now();
  const m = buildModel(checkInput(bigData).data, toDay(defaultAsOf(d)));
  const ms = Date.now() - t0;
  const m0 = buildModel(d, toDay(defaultAsOf(d)));
  assert.ok(Math.abs(m.cash0 - m0.cash0) < 1);
  assert.ok(Math.abs(m.baseDaily - m0.baseDaily) / m0.baseDaily < 0.03, `${m.baseDaily} vs ${m0.baseDaily}`);
  assert.ok(ms < 20_000, `${ms} ms`);
});

test('regulator: reasons are listed for a risky business, largest first, none for a safe one', () => {
  const risky = buildModel(load('distributor'), toDay('2026-12-01'));
  const e = explainDefault(risky, null, { paths: 300 });
  assert.ok(e.reasons.length >= 2, JSON.stringify(e));
  for (let i = 1; i < e.reasons.length; i++) assert.ok(e.reasons[i - 1]!.pdDrop >= e.reasons[i]!.pdDrop);
  for (const r of e.reasons) assert.ok(r.pdDrop >= 0 && r.pdDrop <= e.pd12m + 1e-9 && r.text.length > 10);
  const safe = explainDefault(buildModel(load('coffee'), toDay('2026-12-01')), null, { paths: 300 });
  assert.equal(safe.reasons.length, 0);
});

test('regulator: the same inputs always give the same answer, and the fingerprint ties result to data', () => {
  const d = load('restaurant');
  const a1 = analyse(d, defaultAsOf(d), fast), a2 = analyse(d, defaultAsOf(d), fast);
  assert.equal(JSON.stringify(a1), JSON.stringify(a2));
  assert.equal(a1.audit.inputHash, fingerprint(d));
  const changed = { ...d, lines: d.lines.map((l, i) => (i === 100 ? { ...l, moneyIn: l.moneyIn + 1 } : l)) };
  assert.notEqual(fingerprint(changed), a1.audit.inputHash);
  assert.ok(Object.keys(a1.audit.assumptions).length >= 10);
});

test('path to ready: steps never lower the safe loan, the path ends within the cap, plans are checked, the ceiling holds', () => {
  for (const id of IDS) {
    const d = load(id);
    const a = analyse(d, defaultAsOf(d), fast);
    const r = a.pathToReady;
    if (!r) continue;
    noBadNumbers(r, `${id}.pathToReady`);
    let prev = r.now.amount;
    for (const s of r.steps) {
      assert.ok(s.safeLoan >= prev, `${id}: ${s.id} must not lower the safe loan`);
      assert.equal(s.adds, s.safeLoan - prev, `${id}: ${s.id} adds`);
      prev = s.safeLoan;
    }
    if (r.steps.length) assert.ok(prev > r.now.amount, `${id}: a path with steps must raise the safe loan`);
    assert.ok(r.reach >= prev && r.reach <= r.now.turnoverCap, `${id}: reach within the cap`);
    assert.equal(r.shortBy, Math.max(0, r.target.amount - r.reach), `${id}: shortBy`);
    if (r.now.limitedBy === 'turnover cap') assert.equal(r.status, 'ready now', `${id}: at the cap is ready now`);
    if (r.status === 'not yet') assert.equal(r.reach, 0, `${id}: not yet means no safe loan at the end`);
    if (r.seasonal) {
      assert.ok(r.seasonal.range.min <= r.seasonal.range.max, `${id}: seasonal range`);
      assert.ok(r.seasonal.instalments.length === r.loan.tenorMonths, `${id}: one instalment a month`);
    }
    // every plan shown was run on the futures: one that says it reaches the target does
    for (const p of r.plans) if (p.reaches) assert.ok(p.reach >= r.target.amount - 5000, `${id}: ${p.kind} plan claims the target`);
    // at most one change of each kind in a plan
    for (const p of r.plans) {
      const groups: string[] = p.ids.map((x: string): string => r.options.find((o) => o.id === x)!.group);
      assert.equal(new Set(groups).size, groups.length, `${id}: ${p.kind} has two changes of one kind`);
    }
    // a longer term never needs more of a change than the offered term
    for (const f of r.frontier) if (f.needed !== null && f.neededLongTerm !== null) assert.ok(f.neededLongTerm <= f.needed + 0.01, `${id}: ${f.id} frontier`);
    // with the cap lifted and everything made, the ceiling is at least what the path reaches
    if (r.ceiling && r.steps.length) assert.ok(r.ceiling.amount >= prev - 5000, `${id}: ceiling ${r.ceiling.amount} below the path ${prev}`);
    // the debt-cover sum explains the measured limit where debt cover holds it
    if (r.capacity && r.now.limitedBy === 'debt cover' && r.now.amount > 50_000) {
      const ratio = r.capacity.bySum / r.now.amount;
      assert.ok(ratio > 0.6 && ratio < 1.5, `${id}: sum ${r.capacity.bySum} against measured ${r.now.amount}`);
    }
  }
});

test('path to ready finds more than cheaper suppliers: a longer term where debt cover binds, and the changes differ by business', () => {
  const used = new Set<string>();
  for (const id of IDS) {
    const d = load(id);
    const r = analyse(d, defaultAsOf(d), fast).pathToReady!;
    for (const o of r.options) used.add(o.group);
    if (id === 'bakery' || id === 'pharmacy') {
      const tenor = r.options.find((o) => o.group === 'tenor' && o.adds > 0);
      assert.ok(tenor, `${id}: a longer term should raise the safe loan when debt cover holds it`);
      assert.ok(r.plans.some((p) => p.kind === 'bank alone'), `${id}: the bank can get there on its own`);
    }
  }
  for (const g of ['suppliers', 'price', 'payroll', 'tenor', 'grace', 'refinance', 'receivables', 'drawings']) assert.ok(used.has(g), `no ${g} change on any menu`);
});

test('route cards: every business gets a route, each built change by change, and the full mix matches the end', () => {
  for (const id of IDS) {
    const d = load(id);
    const r = analyse(d, defaultAsOf(d), fast).pathToReady!;
    const routes = r.plans.filter((p) => p.build && p.start);
    assert.ok(routes.length > 0, `${id}: no route card`);
    assert.ok(r.open >= r.now.amount - 5000, `${id}: lifting the cap must not lower today's amount`);
    for (const o of r.options) assert.ok(o.upTo >= o.alone - 5000, `${id}: ${o.id} past the target is below up to the target`);
    for (const p of routes) {
      let prev = p.start!.safeLoan;
      for (const s of p.build!) { assert.equal(s.adds, s.safeLoan - prev, `${id}: ${p.kind} ${s.id} adds`); prev = s.safeLoan; }
      assert.deepEqual(p.build!.map((s) => s.id), p.ids, `${id}: ${p.kind} build follows the route`);
      if (p.combos) {
        assert.equal(p.combos.length, 2 ** p.ids.length - 1, `${id}: ${p.kind} every mix measured`);
        const all = p.combos.find((c) => c.ids.length === p.ids.length)!;
        assert.equal(all.safeLoan, prev, `${id}: ${p.kind} all changes on matches the end of the route`);
      }
      if (p.kind === 'turnaround') {
        let sp = p.start!.surplus;
        for (const s of p.build!) { assert.ok(s.surplus > sp, `${id}: turnaround ${s.id} must add cash from trading`); sp = s.surplus; }
      }
    }
  }
  // the businesses that used to show little now get room past the target, or the gap to close
  const get = (id: string) => { const d = load(id); return analyse(d, defaultAsOf(d), fast).pathToReady!; };
  assert.ok(get('coffee').plans.some((p) => p.kind === 'past the cap'), 'coffee: room past the cap');
  assert.ok(get('workshop').plans.some((p) => p.kind === 'turnaround'), 'workshop: a turnaround route');
});

test("path to ready aims at Nexa's indicative amount when Nexa has sized the business", () => {
  const d = load('grocer');
  const withNexa: CustomerData = { ...d, nexa: { ...(d.nexa ?? {}), source: 'test', sizing: { indicativeAmount: 300_000, tenorMonths: 24 } } as CustomerData['nexa'] };
  const r = analyse(withNexa, defaultAsOf(d), fast).pathToReady!;
  assert.equal(r.target.amount, 300_000);
  assert.match(r.target.source, /Nexa/);
});
