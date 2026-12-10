/**
 * Early-warning test. Each business's sales are cut by a quarter from a set day (as if a big customer
 * left, or a competitor opened next door). The question: how many weeks until each warning notices, and how
 * often does it raise a false alarm on the untouched data?
 *
 * Forward-looking warnings: actual against the forecast made 2 and 4 weeks earlier; the month-in-progress
 * nowcast running behind. Backward-looking: the usual sales-trend signal, and a "last month below 85% of
 * the six before" rule of the kind lenders' monitoring uses.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { addDays, toDay } from './engine/dates.js';
import { classify } from './engine/history.js';
import { buildModel } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn, expectedVsActual } from './engine/ae.js';
import { nowcastMonth } from './engine/nowcast.js';
import { mean } from './engine/stats.js';
import { reviewAdvice } from './engine/followup.js';
import { recomputeBalances } from './engine/inputcheck.js';
import type { CustomerData } from './engine/types.js';
/** Data folder: first argument, e.g. `node dist/shocktest.js D:/exports/nexa`; default data/. Needs index.json listing {id, asOf}. */
const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

const CUT = 0.25;

function shocked(d: CustomerData, from: number): CustomerData {
  const lines = d.lines.map((l) => (toDay(l.date) >= from && l.moneyIn > 0 && classify(l) === 'inflow' ? { ...l, moneyIn: l.moneyIn * (1 - CUT) } : { ...l }));
  // balances again, account by account, in statement order
  const byAcc = new Map<string, typeof lines>();
  for (const l of lines) { if (!byAcc.has(l.account)) byAcc.set(l.account, []); byAcc.get(l.account)!.push(l); }
  const orig = new Map(d.lines.map((l, i) => [i, l]));
  void orig;
  for (const [, ls] of byAcc) {
    const idx = ls.map((l, i) => ({ l, i })).sort((a, b) => (a.l.date < b.l.date ? -1 : a.l.date > b.l.date ? 1 : a.i - b.i));
    const first = d.lines.find((x) => x.account === idx[0]!.l.account && x.date === idx[0]!.l.date)!;
    let bal = first.balance - first.moneyIn + first.moneyOut;
    for (const { l } of idx) { bal += l.moneyIn - l.moneyOut; l.balance = bal; }
  }
  return { ...d, lines };
}

type Check = (data: CustomerData, t: number) => boolean;
const checks: Record<string, Check> = {
  'forward: last 2 weeks vs forecast': (data, t) => expectedVsActual(data, t, { window: 14 })?.status === 'below',
  'forward: last 4 weeks vs forecast': (data, t) => expectedVsActual(data, t, { window: 28 })?.status === 'below',
  'forward: month so far (chain ladder)': (data, t) => {
    const n = nowcastMonth(buildModel(asKnownOn(data, t), t));
    return !!n && n.reportedShare >= 0.15 && n.actualVsExpected !== null && n.actualVsExpected < 0.85;
  },
  'backward: sales-trend signal': (data, t) => {
    const k = asKnownOn(data, t);
    const pos = position(k, buildModel(k, t, { method: 'classic' }));
    return pos.signals.find((s) => s.id === 'trend')?.status === 'concern';
  },
  'backward: last month < 85% of prior six': (data, t) => {
    const k = asKnownOn(data, t);
    const ms = buildModel(k, t, { method: 'classic' }).history.months().filter((r) => r.held && r.month < k.lines.reduce((mx, l) => (l.date > mx ? l.date : mx), '').slice(0, 7));
    if (ms.length < 7) return false;
    const last = ms[ms.length - 1]!.inflow;
    return last < 0.85 * mean(ms.slice(-7, -1).map((r) => r.inflow));
  },
};

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string; asOf: string }[];
  const firstWeek: Record<string, (number | null)[]> = Object.fromEntries(Object.keys(checks).map((k) => [k, []]));
  const falseAlarms: Record<string, number[]> = Object.fromEntries(Object.keys(checks).map((k) => [k, []]));
  for (const { id, asOf } of index) {
    const full = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const S = toDay(addDays(asOf, -140));
    const hit = shocked(full, S);
    for (const [name, check] of Object.entries(checks)) {
      let found: number | null = null;
      for (let w = 1; w <= 12; w++) {
        const t = S + w * 7;
        if (found === null && check(hit, t)) found = w;
        falseAlarms[name]!.push(check(full, t) ? 1 : 0);
      }
      firstWeek[name]!.push(found);
    }
  }
  const summary = Object.fromEntries(Object.keys(checks).map((name) => {
    const ws = firstWeek[name]!;
    const caught = ws.filter((w): w is number => w !== null);
    return [name, {
      caught: `${caught.length} of ${ws.length}`,
      weeksToNotice: ws.map((w) => w ?? '-').join(' '),
      averageWeeksWhenCaught: caught.length ? Math.round(mean(caught) * 10) / 10 : null,
      falseAlarmRate: Math.round(mean(falseAlarms[name]!) * 100) / 100,
    }];
  }));
  // advice follow-up: did the engine see the change the owner made, and judge the outcome right?
  //   followed   — drawings cut 30% from 16 weeks ago: should be seen, and land inside the forecast for it
  //   placebo    — nothing changed: no change should be claimed
  //   followed + — drawings cut, but sales also fell 25%: the change should be seen, and the result flagged worse
  const advice = { followed: { seen: 0, inRange: 0, n: 0, sizeError: [] as number[] }, placebo: { falseClaims: 0, n: 0 }, followedButSalesFell: { seen: 0, flaggedWorse: 0, n: 0 } };
  for (const { id, asOf } of index) {
    const full = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const now = toDay(asOf), then = now - 112;
    const followed = cutDrawings(full, then, 0.3);
    const r = reviewAdvice(followed, then, now, { paths: 600 });
    if (r && full.lines.some((l) => classify(l) === 'owner')) {
      advice.followed.n++;
      const d = r.adopted.find((x) => x.id === 'drawings');
      if (d) { advice.followed.seen++; advice.followed.sizeError.push(Math.abs(d.size - 0.3)); }
      if (r.verdict === 'worked as forecast') advice.followed.inRange++;
    }
    const p = reviewAdvice(full, then, now, { paths: 400 });
    if (p) { advice.placebo.n++; if (p.adopted.length) advice.placebo.falseClaims++; }
    const worse = reviewAdvice(cutDrawings(shocked(full, then), then, 0.3), then, now, { paths: 600 });
    if (worse && full.lines.some((l) => classify(l) === 'owner')) {
      advice.followedButSalesFell.n++;
      if (worse.adopted.some((x) => x.id === 'drawings')) advice.followedButSalesFell.seen++;
      if (worse.verdict === 'worse than forecast') advice.followedButSalesFell.flaggedWorse++;
    }
  }
  const adviceSummary = {
    followed: `${advice.followed.seen} of ${advice.followed.n} changes seen; ${advice.followed.inRange} of ${advice.followed.n} landed inside the forecast for them; size read within ${Math.round(Math.max(0, ...advice.followed.sizeError) * 100)} pts`,
    placebo: `${advice.placebo.falseClaims} of ${advice.placebo.n} untouched businesses had a change wrongly claimed`,
    followedButSalesFell: `${advice.followedButSalesFell.seen} of ${advice.followedButSalesFell.n} changes still seen; ${advice.followedButSalesFell.flaggedWorse} of ${advice.followedButSalesFell.n} flagged as worse than forecast`,
    detail: advice,
  };
  mkdirSync('out', { recursive: true });
  writeFileSync('out/shocktest.json', JSON.stringify({ cut: CUT, businesses: index.map((b) => b.id), summary, adviceFollowUp: adviceSummary }, null, 1));
  console.log(`Sales cut by ${CUT * 100}% from 20 weeks before the end; businesses: ${index.map((b) => b.id).join(', ')}`);
  console.log(JSON.stringify(summary, null, 1));
  console.log('Advice follow-up:', JSON.stringify({ ...adviceSummary, detail: undefined }, null, 1));
}

function cutDrawings(d: CustomerData, from: number, cut: number): CustomerData {
  const lines = d.lines.map((l) => (toDay(l.date) >= from && l.moneyOut > 0 && classify(l) === 'owner' ? { ...l, moneyOut: l.moneyOut * (1 - cut) } : l));
  return { ...d, lines: recomputeBalances(lines) };
}

main();
