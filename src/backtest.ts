/**
 * Walk-forward test: stand at past dates, forecast using only what was known then, and score against what
 * happened. Everything here is out of sample.
 *
 *  1. Champion against challenger: the GLM model against the classic one, each calibrated on its own.
 *  2. Proper scores, not just "was it inside the band": the weighted interval score (WIS), which rewards
 *     narrow ranges and punishes misses, plus how often reality fell below P10 or above P90 (should be ~10% each).
 *  3. Money in over 13 weeks against standard time-series challengers: damped Holt (ETS), seasonal naive,
 *     last-13-weeks naive.
 *  4. The month-in-progress nowcast: chain ladder, Bornhuetter–Ferguson, Benktander, the forecast alone, pro-rata.
 *  5. Whether the actual-against-expected warning comes before forecasts going wrong.
 *  6. How much the answer moves with the random seed (Monte Carlo error).
 *
 * The widening factor (DEFAULT_BAND_K) is set from (1)–(2).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { addDays, firstDayOfMonth, fromDay, lastDayOfMonth, monthOfDay, toDay } from './engine/dates.js';
import { forecast13 } from './engine/forecast.js';
import { History } from './engine/history.js';
import { buildModel, type ModelMethod } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn, expectedVsActual } from './engine/ae.js';
import { nowcastMonth } from './engine/nowcast.js';
import { mean, median } from './engine/stats.js';
import { selfCalibrate } from './engine/calibrate.js';
import { creditView } from './engine/credit.js';
import { BAND_K } from './engine/simulate.js';
import { addMonths } from './engine/dates.js';
import type { CustomerData } from './engine/types.js';
import { budgetRecall, permutationTest, type Case } from './engine/validate.js';
import { chi2Sf, christoffersen, dieboldMariano, kupiec, murphy } from './engine/forecastchecks.js';
import { conformalQuantile, intervalScore } from './engine/adaptive.js';

/** Statements from `from` on only: what the engine would see with a shorter history. */
function trimFrom(d: CustomerData, from: number): CustomerData {
  return {
    ...d,
    lines: d.lines.filter((l) => toDay(l.date) >= from),
    periods: d.periods.filter((p) => toDay(p.to) >= from).map((p) => (toDay(p.from) < from ? { ...p, from: fromDay(from) } : p)),
    vatReturns: d.vatReturns.filter((r) => toDay(r.periodEnd) >= from),
  };
}
const HISTORY_MONTHS = [3, 6, 9, 12, 18];
const HISTORY_NEEDED_DAYS = 18 * 30.5 + 10;
/** Data folder: first argument, e.g. `node dist/backtest.js D:/exports/nexa`; default data/. Needs index.json listing {id, asOf}. */
const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

interface Point { id: string; cutoff: number; week: number; actual: number; p10: number; p50: number; p90: number; flat: number; scale: number }

const r2 = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Damped Holt (ETS A,Ad,N) on weekly totals, parameters by grid search on one-step errors. */
function dampedHolt(y: number[], h: number): number[] {
  const run = (a: number, b: number, phi: number) => {
    let l = y[0]!, t = 0, sse = 0;
    for (let i = 1; i < y.length; i++) {
      const f = l + phi * t;
      sse += (y[i]! - f) ** 2;
      const nl = a * y[i]! + (1 - a) * f;
      t = b * (nl - l) + (1 - b) * phi * t;
      l = nl;
    }
    return { sse, l, t };
  };
  let best = { sse: Infinity, a: 0.3, b: 0.1, phi: 0.9 };
  for (const a of [0.1, 0.2, 0.3, 0.5, 0.7]) for (const b of [0.01, 0.05, 0.1, 0.2]) for (const phi of [0.8, 0.9, 0.98]) {
    const r = run(a, b, phi);
    if (r.sse < best.sse) best = { sse: r.sse, a, b, phi };
  }
  const { l, t } = run(best.a, best.b, best.phi);
  const out: number[] = [];
  let damp = 0;
  for (let k = 1; k <= h; k++) { damp += best.phi ** k; out.push(Math.max(0, l + damp * t)); }
  return out;
}

/** Weighted interval score for one 80% interval and the median, scaled by weekly outgoings. */
function wis(p: Point, k: number): number {
  const lo = p.p50 + k * (p.p10 - p.p50), hi = p.p50 + k * (p.p90 - p.p50), y = p.actual, alpha = 0.2;
  const is = (hi - lo) + (2 / alpha) * Math.max(0, lo - y) + (2 / alpha) * Math.max(0, y - hi);
  return ((0.5 * Math.abs(y - p.p50) + (alpha / 2) * is) / 1.5) / p.scale;
}

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string; asOf: string }[];
  const methods: ModelMethod[] = ['glm', 'classic'];
  const points: Record<ModelMethod, Point[]> = { glm: [], classic: [] };
  const brier: Record<ModelMethod, number[]> = { glm: [], classic: [] };
  const naiveBrier: number[] = [];
  const breachProb: number[] = [], breachOut: (0 | 1)[] = [];
  const moneyIn: Record<string, number[]> = { glm: [], classic: [], ets: [], seasonalNaive: [], recentNaive: [] };
  const nowcastErr: Record<string, number[]> = { chainLadder: [], bornhuetterFerguson: [], benktander: [], forecastOnly: [], proRata: [] };
  const warn: { id: string; round: number; flagged: boolean; missedLow: boolean; aeScore: number; headroomScore: number; shortfall: number; tight: boolean; tightBy: number }[] = [];
  // the same forecast made with only the last N months of statements, on cut-offs with at least 24 months held
  const byHistory: Record<number, { points: Point[]; tried: number; declined: number }> = Object.fromEntries(HISTORY_MONTHS.map((n) => [n, { points: [], tried: 0, declined: 0 }]));
  const fullForHistory: Point[] = [];
  // self-calibration: the same GLM forecasts, each business's width set from its own earlier record
  const K0S = [4, 8, 16, 32];
  const selfCal: Record<number, Point[]> = Object.fromEntries(K0S.map((k) => [k, []]));
  // the lender's view: 12-month PD at each cut-off against whether the business then defaulted (3 month-ends past limit)
  const pdCheck: { id: string; pd: number; defaulted: number; grade: string; scen: number[]; minHeadroom: number }[] = [];
  const seedGaps: number[] = [];
  const neutralPts: Point[] = [], industryPts: Point[] = [], neutralIn: number[] = [], industryIn: number[] = [];

  for (const { id, asOf } of index) {
    const full = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const truth = new History(full, toDay(asOf));
    // PD: 12-month default probability at past dates, against whether the balance then sat past the
    // limit at three month-ends in a row within those 12 months
    for (let j = 0; j < 12; j++) {
      const cutoff = toDay(addDays(asOf, -366 - j * 28));
      if (cutoff - truth.startDay < 180) break;
      const data = asKnownOn(full, cutoff);
      const m = buildModel(data, cutoff, { method: 'glm' });
      const pos = position(data, m);
      if (pos.dataQuality.grade === 'None') continue;
      const cv = creditView(m, null, { paths: 400, bandK: BAND_K.glm * pos.dataQuality.bandWidening });
      let run = 0, def = 0;
      for (let mk = monthOfDay(cutoff), i = 0; i < 12; i++, mk = addMonths(mk, 1)) {
        run = truth.balanceOn(lastDayOfMonth(mk)) < -m.overdraftLimit ? run + 1 : 0;
        if (run >= 3) { def = 1; break; }
      }
      let minEnd = Infinity;
      for (let mk = monthOfDay(cutoff), i = 0; i < 12; i++, mk = addMonths(mk, 1)) minEnd = Math.min(minEnd, truth.balanceOn(lastDayOfMonth(mk)) + m.overdraftLimit);
      pdCheck.push({ id, pd: cv.pd12m, defaulted: def, grade: pos.dataQuality.grade, scen: cv.scenarios.map((s) => s.pd12m), minHeadroom: Math.round(minEnd) });
    }
    for (let k = 0; k < 10; k++) {
      const cutoff = toDay(addDays(asOf, -91 - k * 28));
      const data = asKnownOn(full, cutoff);
      // new loans and owner money after the cut-off cannot be forecast from trading: take them out of the truth
      const adj = (d: number) => truth.balanceOn(d) - truth.total('nonOperatingIn', cutoff, d + 1);
      let minActual = Infinity;
      for (let d = cutoff; d < cutoff + 91; d++) minActual = Math.min(minActual, adj(d));
      const actualIn = truth.total('inflow', cutoff, cutoff + 91);

      for (const method of methods) {
        const m = buildModel(data, cutoff, { method });
        const pos = position(data, m);
        if (pos.dataQuality.grade === 'None') continue;
        const f = forecast13(m, { paths: 1000, bandK: pos.dataQuality.bandWidening });
        const scale = Math.max(1, pos.weeklyOutgoings);
        f.weeks.forEach((w, i) => points[method].push({ id, cutoff, week: i + 1, actual: adj(cutoff + i * 7 + 6), p10: w.p10, p50: w.p50, p90: w.p90, flat: m.cash0, scale }));
        const breached = minActual < -m.overdraftLimit ? 1 : 0;
        brier[method].push((f.probBeyondLimit - breached) ** 2);
        if (method === 'glm') { breachProb.push(f.probBeyondLimit); breachOut.push(breached); }
        const fIn = f.weeks.reduce((s, w) => s + w.moneyIn, 0);
        if (actualIn > 0) moneyIn[method]!.push(Math.abs(fIn - actualIn) / actualIn);
        if (method !== 'glm') continue;

        // the same forecast with neutral calendar priors: on generated data the industry priors are the
        // generator's own settings, so this shows how much the results lean on them
        {
          const mn = buildModel(data, cutoff, { method, priors: 'neutral' });
          const fn = forecast13(mn, { paths: 1000, bandK: pos.dataQuality.bandWidening });
          fn.weeks.forEach((w, i) => neutralPts.push({ id, cutoff, week: i + 1, actual: adj(cutoff + i * 7 + 6), p10: w.p10, p50: w.p50, p90: w.p90, flat: mn.cash0, scale }));
          industryPts.push(...points.glm.slice(-13));
          if (actualIn > 0) { neutralIn.push(Math.abs(fn.weeks.reduce((s, w) => s + w.moneyIn, 0) - actualIn) / actualIn); industryIn.push(Math.abs(fIn - actualIn) / actualIn); }
        }

        naiveBrier.push((Math.min(1, (pos.overdraft.daysBeyondLimit90 / 90) * 3) - breached) ** 2);
        // self-calibrated widths, using only forecasts whose outcome was known at the cut-off
        const cal = selfCalibrate(data, cutoff, { method });
        for (const k0 of K0S) {
          const z = cal ? cal.forecastsUsed / (cal.forecastsUsed + k0) : 0;
          const rel = cal ? (z * cal.kOwn + (1 - z) * BAND_K[method]) / BAND_K[method] : 1;
          f.weeks.forEach((w, i) => selfCal[k0]!.push({ id, cutoff, week: i + 1, actual: adj(cutoff + i * 7 + 6), p10: w.p50 + rel * (w.p10 - w.p50), p50: w.p50, p90: w.p50 + rel * (w.p90 - w.p50), flat: m.cash0, scale }));
        }
        // time-series challengers on weekly money in
        const h = m.history;
        const weekly: number[] = [];
        for (let w0 = cutoff - 52 * 7; w0 + 7 <= cutoff; w0 += 7) if (w0 >= h.startDay) weekly.push(h.total('inflow', w0, w0 + 7));
        if (actualIn > 0 && weekly.length >= 13) {
          moneyIn.ets!.push(Math.abs(dampedHolt(weekly, 13).reduce((s, x) => s + x, 0) - actualIn) / actualIn);
          moneyIn.recentNaive!.push(Math.abs(weekly.slice(-13).reduce((s, x) => s + x, 0) - actualIn) / actualIn);
          if (cutoff - 364 >= h.startDay) moneyIn.seasonalNaive!.push(Math.abs(h.total('inflow', cutoff - 364, cutoff - 364 + 91) - actualIn) / actualIn);
        }
        // the month in progress
        const nc = nowcastMonth(m);
        if (nc) {
          const mk = monthOfDay(cutoff);
          const actualMonth = truth.total('inflow', firstDayOfMonth(mk), lastDayOfMonth(mk) + 1);
          if (actualMonth > 0) {
            const e = (x: number) => Math.abs(x - actualMonth) / actualMonth;
            nowcastErr.chainLadder!.push(e(nc.chainLadder.ultimate));
            nowcastErr.bornhuetterFerguson!.push(e(nc.bornhuetterFerguson));
            nowcastErr.benktander!.push(e(nc.benktander));
            nowcastErr.forecastOnly!.push(e(nc.prior));
            nowcastErr.proRata!.push(e((nc.soFar * nc.daysInMonth) / nc.daysSeen));
          }
        }
        // does the A/E warning come before the forecast going wrong on the low side?
        const ae = expectedVsActual(data, cutoff, { bandK: 1 });
        const endActual = adj(cutoff + 90), w13 = f.weeks[12]!;
        if (ae) {
          warn.push({
            id, round: k, flagged: ae.status === 'below', missedLow: endActual < w13.p10,
            // review order: the warning (how far the last two weeks fell below what was expected), or the
            // forecast itself (how little room it leaves at its low end, in weeks of outgoings)
            aeScore: 1 - ae.balance.percentile, headroomScore: -(w13.p10 + m.overdraftLimit) / scale,
            shortfall: Math.max(0, w13.p50 - endActual),
            // real cash trouble, whatever the forecast said: at its lowest in the 13 weeks, less than one
            // week of outgoings of room left before the limit
            tight: minActual + m.overdraftLimit < scale, tightBy: Math.max(0, scale - (minActual + m.overdraftLimit)),
          });
        }
        // how much history is enough: the same cut-off with only the last N months
        if (cutoff - truth.startDay >= HISTORY_NEEDED_DAYS) {
          f.weeks.forEach((w, i) => fullForHistory.push({ id, cutoff, week: i + 1, actual: adj(cutoff + i * 7 + 6), p10: w.p10, p50: w.p50, p90: w.p90, flat: m.cash0, scale }));
          for (const n of HISTORY_MONTHS) {
            const slot = byHistory[n]!;
            slot.tried++;
            const short = trimFrom(data, toDay(addMonths(monthOfDay(cutoff), -n) + '-01'));
            const ms = buildModel(short, cutoff, { method });
            const ps = position(short, ms);
            if (ps.dataQuality.grade === 'None' || ms.history.days < 60) { slot.declined++; continue; }
            const fs = forecast13(ms, { paths: 600, bandK: ps.dataQuality.bandWidening });
            fs.weeks.forEach((w, i) => slot.points.push({ id, cutoff, week: i + 1, actual: adj(cutoff + i * 7 + 6), p10: w.p10, p50: w.p50, p90: w.p90, flat: m.cash0, scale }));
          }
        }
        // Monte Carlo error: the same forecast with another seed
        if (k % 3 === 0) {
          const g = forecast13(m, { paths: 1000, bandK: pos.dataQuality.bandWidening, seed: `other|${id}|${cutoff}` });
          seedGaps.push(Math.abs(g.weeks[12]!.p10 - f.weeks[12]!.p10) / scale);
        }
      }
    }
  }

  const coverage = (ps: Point[], k: number) => mean(ps.map((p) => {
    const lo = p.p50 + k * (p.p10 - p.p50), hi = p.p50 + k * (p.p90 - p.p50);
    return p.actual >= lo && p.actual <= hi ? 1 : 0;
  }));
  const fitK = (ps: Point[]) => {
    let bestK = 1, gap = Infinity;
    for (let k = 0.6; k <= 3.001; k += 0.05) { const c = coverage(ps, k); if (Math.abs(c - 0.8) < gap) { gap = Math.abs(c - 0.8); bestK = Math.round(k * 100) / 100; } }
    return bestK;
  };
  const perMethod: Record<string, { wisAtFittedK: number; fittedBandK: number; byBusiness: unknown }> = {};
  for (const method of methods) {
    const ps = points[method];
    const k = fitK(ps);
    perMethod[method] = {
      forecasts: brier[method].length, weeksCompared: ps.length, fittedBandK: k,
      coverageAtK1: r3(coverage(ps, 1)), coverageAtFittedK: r3(coverage(ps, k)),
      belowP10: r3(mean(ps.map((p) => (p.actual < p.p50 + k * (p.p10 - p.p50) ? 1 : 0)))),
      aboveP90: r3(mean(ps.map((p) => (p.actual > p.p50 + k * (p.p90 - p.p50) ? 1 : 0)))),
      wisAtFittedK: r3(mean(ps.map((p) => wis(p, k)))),
      medianMissWeeks: r2(median(ps.map((p) => Math.abs(p.actual - p.p50) / p.scale))),
      medianMissWeeksAtWeek13: r2(median(ps.filter((p) => p.week === 13).map((p) => Math.abs(p.actual - p.p50) / p.scale))),
      breachBrier: r3(mean(brier[method])),
      byBusiness: [...new Set(ps.map((p) => p.id))].map((id) => {
        const b = ps.filter((p) => p.id === id);
        return { id, miss: r2(median(b.map((p) => Math.abs(p.actual - p.p50) / p.scale))), flatMiss: r2(median(b.map((p) => Math.abs(p.actual - p.flat) / p.scale))), coverage: r2(coverage(b, k)), wis: r2(mean(b.map((p) => wis(p, k)))) };
      }),
    } as never;
  }
  const fl = warn.filter((w) => w.flagged), un = warn.filter((w) => !w.flagged);
  const summary = {
    // the rule, fixed in advance: lower WIS wins; within 2% it is a tie, and the model whose misses split
    // more evenly between the low and high tails (closer to 10% each) wins
    champion: (() => {
      const g = perMethod.glm as unknown as { wisAtFittedK: number; belowP10: number; aboveP90: number };
      const c = perMethod.classic as unknown as { wisAtFittedK: number; belowP10: number; aboveP90: number };
      if (Math.abs(g.wisAtFittedK - c.wisAtFittedK) > 0.02 * Math.min(g.wisAtFittedK, c.wisAtFittedK)) return g.wisAtFittedK < c.wisAtFittedK ? 'glm' : 'classic';
      const tail = (x: typeof g) => Math.abs(x.belowP10 - 0.1) + Math.abs(x.aboveP90 - 0.1);
      return tail(g) <= tail(c) ? 'glm (tie on WIS, better-balanced tails)' : 'classic (tie on WIS, better-balanced tails)';
    })(),
    methods: perMethod,
    flatBalanceMedianMissWeeks: r2(median(points.glm.map((p) => Math.abs(p.actual - p.flat) / p.scale))),
    naiveBreachBrier: r3(mean(naiveBrier)),
    moneyIn13wMedianAPE: Object.fromEntries(Object.entries(moneyIn).map(([k, v]) => [k, r3(median(v))])),
    nowcastMedianAPE: { cases: nowcastErr.chainLadder!.length, ...Object.fromEntries(Object.entries(nowcastErr).map(([k, v]) => [k, r3(median(v))])) },
    earlyWarning: (() => {
      const rate = (xs: typeof warn) => (xs.length ? mean(xs.map((w) => (w.missedLow ? 1 : 0))) : 0);
      // is the gap between flagged and unflagged more than luck? shuffle which checks went wrong, within each round
      const gap = permutationTest(warn, (w) => w.missedLow, (w) => w.round, (labels) => {
        const f = labels.filter((_, i) => warn[i]!.flagged), u = labels.filter((_, i) => !warn[i]!.flagged);
        return (f.length ? f.filter(Boolean).length / f.length : 0) - (u.length ? u.filter(Boolean).length / u.length : 0);
      }, { seed: 'backtest|warning-gap' });
      // a credit team reviewing a fixed number of businesses each round: which order catches most?
      type W = (typeof warn)[number];
      const scores: Record<string, (w: W) => number> = { warning: (w) => w.aeScore, forecastLowEnd: (w) => w.headroomScore, both: (w) => w.headroomScore + 2 * w.aeScore };
      const outcomes: Record<string, { event: (w: W) => boolean; value: (w: W) => number }> = {
        worseThanForecast: { event: (w) => w.missedLow, value: (w) => w.shortfall },
        cashTrouble: { event: (w) => w.tight, value: (w) => w.tightBy },
      };
      const budgets = [1, 2, 3];
      const evaluate = (score: (w: W) => number, oc: (typeof outcomes)[string]) => budgets.map((b) => {
        const cs: Case[] = warn.map((w) => ({ round: w.round, score: score(w), event: oc.event(w), value: oc.event(w) ? oc.value(w) : 0 }));
        const r = budgetRecall(cs, b);
        // significance of the value captured: shuffle which cases went wrong (and their amounts) within rounds
        const order = new Map<string | number, Case[]>();
        for (const c of cs) order.set(c.round, [...(order.get(c.round) ?? []), c]);
        const picked = new Set<Case>();
        for (const g of order.values()) [...g].sort((a, c) => c.score - a.score).slice(0, b).forEach((c) => picked.add(c));
        const idx = cs.map((_, i) => i);
        const vals = cs.map((c) => c.value);
        const perm = permutationTest(idx, (i) => cs[i]!.event, (i) => cs[i]!.round, (labels) => {
          // move each event's amount with its label: the k-th event in a round keeps the k-th amount of that round
          const byRound = new Map<string | number, number[]>();
          cs.forEach((c, i) => { if (c.event) byRound.set(c.round, [...(byRound.get(c.round) ?? []), vals[i]!]); });
          let hit = 0, tot = 0;
          const used = new Map<string | number, number>();
          labels.forEach((ev, i) => {
            if (!ev) return;
            const rd = cs[i]!.round, k = used.get(rd) ?? 0;
            used.set(rd, k + 1);
            const v = byRound.get(rd)![k]!;
            tot += v; if (picked.has(cs[i]!)) hit += v;
          });
          return tot > 0 ? hit / tot : 0;
        }, { seed: `backtest|budget|${b}`, shuffles: 3000 });
        return { ...r, pValueValue: perm.pValue };
      });
      const recall = Object.fromEntries(Object.entries(outcomes).map(([on, oc]) => [on, Object.fromEntries(Object.entries(scores).map(([sn, s]) => [sn, evaluate(s, oc)]))]));
      return {
        checks: warn.length, flagged: fl.length,
        endBelowP10WhenFlagged: fl.length ? r2(rate(fl)) : null,
        endBelowP10WhenNotFlagged: un.length ? r2(rate(un)) : null,
        gapPValue: gap.pValue,
        eventsByBusiness: Object.fromEntries(Object.keys(outcomes).map((o) => [o, Object.fromEntries([...new Set(warn.filter((w) => outcomes[o]!.event(w)).map((w) => w.id))].map((id) => [id, warn.filter((w) => w.id === id && outcomes[o]!.event(w)).length]))])),
        reviewBudget: { note: 'Each round (one past date), review the N businesses ranked riskiest. worseThanForecast: the 13-week end fell below the forecast\'s P10 (value: SAR below P50). cashTrouble: at its lowest in the 13 weeks, less than one week of outgoings of room before the limit (value: SAR short of that line). pValueValue: chance of capturing that much value with the outcomes shuffled.', businessesPerRound: r2(warn.length / Math.max(1, new Set(warn.map((w) => w.round)).size)), ...recall },
      };
    })(),
    historyLength: (() => {
      const k = (perMethod.glm as unknown as { fittedBandK: number }).fittedBandK;
      const row = (ps: Point[]) => ({ forecasts: ps.length / 13, wis: ps.length ? r3(mean(ps.map((p) => wis(p, k)))) : null, coverage: ps.length ? r3(coverage(ps, k)) : null, medianMissWeek13: ps.length ? r2(median(ps.filter((p) => p.week === 13).map((p) => Math.abs(p.actual - p.p50) / p.scale))) : null });
      return {
        note: 'The same cut-offs (each with at least 18 months held), forecast again with only the last N months of statements. Scored at the book-wide width.',
        all: row(fullForHistory),
        byMonths: HISTORY_MONTHS.map((n) => ({ months: n, tried: byHistory[n]!.tried, declined: byHistory[n]!.declined, ...row(byHistory[n]!.points) })),
      };
    })(),
    monteCarloP10ShiftWeeks: { median: r3(median(seedGaps)), max: r3(Math.max(...seedGaps)) },
    // book-wide K against each business's own self-calibrated width, both at the book K fitted above
    selfCalibration: (() => {
      const k = (perMethod.glm as unknown as { fittedBandK: number }).fittedBandK;
      const ids = [...new Set(points.glm.map((p) => p.id))];
      const spread = (ps: Point[]) => r3(mean(ids.map((id) => Math.abs(coverage(ps.filter((p) => p.id === id), k) - 0.8))));
      return {
        bookOnly: { wis: r3(mean(points.glm.map((p) => wis(p, k)))), coverage: r3(coverage(points.glm, k)), meanBusinessCoverageGap: spread(points.glm) },
        byCredibilityConstant: K0S.map((k0) => {
          const ps = selfCal[k0]!;
          return { k0, wis: r3(mean(ps.map((p) => wis(p, k)))), coverage: r3(coverage(ps, k)), meanBusinessCoverageGap: spread(ps) };
        }),
        byBusinessAtK0_8: ids.map((id) => ({ id, book: r2(coverage(points.glm.filter((p) => p.id === id), k)), self: r2(coverage(selfCal[8]!.filter((p) => p.id === id), k)) })),
      };
    })(),
    priorSensitivity: (() => {
      const k = (perMethod.glm as unknown as { fittedBandK: number }).fittedBandK;
      const row = (ps: Point[], ins: number[]) => ({ wis: r3(mean(ps.map((p) => wis(p, k)))), coverage: r3(coverage(ps, k)), moneyIn13wMedianAPE: r3(median(ins)) });
      return { forecasts: neutralPts.length / 13, industryPriors: row(industryPts, industryIn), neutralPriors: row(neutralPts, neutralIn),
        note: 'On generated data the industry priors equal the generator settings; the neutral row is the fairer guide to real-data accuracy.' };
    })(),
    bankValidation: bankValidation(points, breachProb, breachOut),
    pdCalibration: (() => {
      const n = pdCheck.length, d = pdCheck.reduce((s, x) => s + x.defaulted, 0);
      const bands = [[0, 0.02], [0.02, 0.1], [0.1, 0.5], [0.5, 1.01]].map(([lo, hi]) => {
        const xs = pdCheck.filter((x) => x.pd >= lo! && x.pd < hi!);
        return { band: `${lo}-${Math.min(1, hi!)}`, n: xs.length, meanPd: xs.length ? r3(mean(xs.map((x) => x.pd))) : null, defaultRate: xs.length ? r3(mean(xs.map((x) => x.defaulted))) : null };
      });
      // ranking power: Gini = 2·AUC − 1
      const pos = pdCheck.filter((x) => x.defaulted), neg = pdCheck.filter((x) => !x.defaulted);
      let auc = 0;
      for (const p of pos) for (const q of neg) auc += p.pd > q.pd ? 1 : p.pd === q.pd ? 0.5 : 0;
      const byBusiness = [...new Set(pdCheck.map((x) => x.id))].map((id) => {
        const xs = pdCheck.filter((x) => x.id === id);
        return { id, grade: xs[0]!.grade, n: xs.length, pds: xs.map((x) => x.pd), scenarios: xs.map((x) => x.scen.join('/')), defaults: xs.reduce((s, x) => s + x.defaulted, 0), minHeadroom: xs.map((x) => x.minHeadroom) };
      });
      return { byBusiness, checks: n, defaults: d, brier: r3(mean(pdCheck.map((x) => (x.pd - x.defaulted) ** 2))), gini: pos.length && neg.length ? r3(2 * auc / (pos.length * neg.length) - 1) : null, bands };
    })(),
  };
  mkdirSync('out', { recursive: true });
  writeFileSync('out/backtest.json', JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, (k, v) => (k === 'byBusiness' ? undefined : v), 1));
  for (const method of methods) console.log(`byBusiness (${method}):`, JSON.stringify(perMethod[method]!.byBusiness));
}

/**
 * The tests a bank's model validation team and SAMA reviewers know, on the same walk-forward forecasts, at the
 * width the engine ships with (BAND_K). Forecasts made 28 days apart over 13 weeks overlap, so the coverage test
 * that assumes independent misses is also run on a purged sample: week-13 outcomes from cut-offs at least 91
 * days apart, so no two outcome windows share a day.
 */
function bankValidation(points: Record<ModelMethod, Point[]>, breachProb: number[], breachOut: (0 | 1)[]) {
  const k = BAND_K.glm;
  const band = (p: Point) => ({ lo: p.p50 + k * (p.p10 - p.p50), hi: p.p50 + k * (p.p90 - p.p50) });
  const outside = (p: Point) => { const b = band(p); return p.actual < b.lo || p.actual > b.hi; };
  const ps = points.glm;
  const all = kupiec(ps.map(outside), ps.length, 0.2);
  // purged: per business, week-13 points from cut-offs at least 91 days apart
  const purged: Point[] = [];
  for (const id of new Set(ps.map((p) => p.id))) {
    let last = -Infinity;
    for (const p of ps.filter((q) => q.id === id && q.week === 13).sort((a, b) => a.cutoff - b.cutoff)) if (p.cutoff - last >= 91) { purged.push(p); last = p.cutoff; }
  }
  const kp = kupiec(purged.map(outside), purged.length, 0.2);
  // misses that bunch together: week-4 outcomes per business in time order (one a cut-off, so 28 days apart)
  const seq = [...new Set(ps.map((p) => p.id))].flatMap((id) => ps.filter((q) => q.id === id && q.week === 4).sort((a, b) => a.cutoff - b.cutoff).map(outside));
  const ch = christoffersen(seq, 0.2);
  // where the outcomes land in the range: 10% below P10, 40% to P50, 40% to P90, 10% above
  const counts = [0, 0, 0, 0];
  for (const p of ps) { const b = band(p); counts[p.actual < b.lo ? 0 : p.actual < p.p50 ? 1 : p.actual <= b.hi ? 2 : 3]!++; }
  const expect = [0.1, 0.4, 0.4, 0.1].map((x) => x * ps.length);
  const chi = counts.reduce((s, c, i) => s + (c - expect[i]!) ** 2 / expect[i]!, 0);
  // the GLM against the classic model, and against "the balance stays where it is", on the same weeks
  const key = (p: Point) => `${p.id}|${p.cutoff}|${p.week}`;
  const classic = new Map(points.classic.map((p) => [key(p), p]));
  const pairs = ps.filter((p) => classic.has(key(p)) && p.week === 13);
  const wisAt = (p: Point) => { const b = band(p), y = p.actual; return ((0.5 * Math.abs(y - p.p50) + 0.1 * ((b.hi - b.lo) + 10 * Math.max(0, b.lo - y) + 10 * Math.max(0, y - b.hi))) / 1.5) / p.scale; };
  const dmClassic = dieboldMariano(pairs.map(wisAt), pairs.map((p) => wisAt(classic.get(key(p))!)), 4);
  const wk13 = ps.filter((p) => p.week === 13);
  const dmFlat = dieboldMariano(wk13.map((p) => Math.abs(p.actual - p.p50) / p.scale), wk13.map((p) => Math.abs(p.actual - p.flat) / p.scale), 4);
  const mu = murphy(breachProb, breachOut, 10);
  // adaptive conformal (Gibbs and Candès), as a test of whether online widening would help: walk the week-13
  // forecasts in date order, and widen or narrow each one by the scores of earlier forecasts whose outcome was
  // already known on its date (91 days later), stepping the miss rate towards 20%
  const ordered = [...wk13].sort((a, b) => a.cutoff - b.cutoff);
  let alpha = 0.2, inAci = 0, used = 0, fed = 0, inFixed = 0;
  const known = ordered.map((p) => { const b = band(p); return { at: p.cutoff + 91, score: intervalScore(b.lo, b.hi, p.actual) / p.scale, miss: outside(p) }; });
  const byArrival = [...known].sort((a, b) => a.at - b.at);
  for (const p of ordered) {
    // feed every outcome that became known by this forecast's date, once, in the order they arrived
    while (fed < byArrival.length && byArrival[fed]!.at <= p.cutoff) { alpha += 0.02 * (0.2 - (byArrival[fed]!.miss ? 1 : 0)); fed++; }
    if (fed < 10) continue;
    const q = conformalQuantile(byArrival.slice(0, fed).map((x) => x.score), alpha);
    const b = band(p), s = p.scale;
    if (!Number.isFinite(q)) continue; // too short a record for this miss rate: no adaptive range yet
    used++;
    if (!outside(p)) inFixed++;
    if (p.actual >= b.lo - q * s && p.actual <= b.hi + q * s) inAci++;
  }
  return {
    note: 'At the shipped width (BAND_K). p-values above 0.05 mean the test finds no fault. Overlapping 13-week windows make the all-weeks Kupiec optimistic; the purged one is the honest one.',
    coverage: { weeks: ps.length, inside: r3(1 - all.rate), kupiecAllWeeks: { lr: r3(all.lr), pValue: r3(all.pValue) }, purged: { n: kp.n, inside: r3(1 - kp.rate), lr: r3(kp.lr), pValue: r3(kp.pValue) } },
    clustering: { n: seq.length, missAfterMiss: r3(ch.n11 / Math.max(1, ch.n10 + ch.n11)), missAfterHit: r3(ch.n01 / Math.max(1, ch.n00 + ch.n01)), independencePValue: r3(ch.pInd), conditionalCoveragePValue: r3(ch.pCc) },
    whereOutcomesLand: { belowP10: r3(counts[0]! / ps.length), p10toP50: r3(counts[1]! / ps.length), p50toP90: r3(counts[2]! / ps.length), aboveP90: r3(counts[3]! / ps.length), chi2: r3(chi), pValue: r3(chi2Sf(chi, 3)) },
    dieboldMariano: {
      glmVsClassic: { n: dmClassic.n, meanWisDiff: r3(dmClassic.meanDiff), dm: r2(dmClassic.dm), pValue: r3(dmClassic.pValue) },
      glmVsFlatBalance: { n: dmFlat.n, meanMissDiffWeeks: r3(dmFlat.meanDiff), dm: r2(dmFlat.dm), pValue: r3(dmFlat.pValue) },
    },
    breachBrierMurphy: { n: breachProb.length, brier: r3(mu.brier), reliability: r3(mu.reliability), resolution: r3(mu.resolution), uncertainty: r3(mu.uncertainty) },
    adaptiveConformal: { week13Forecasts: ordered.length, scored: used, coverageAdaptive: r3(inAci / Math.max(1, used)), coverageFixed: r3(inFixed / Math.max(1, used)) },
  };
}

main();
