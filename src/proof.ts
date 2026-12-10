/**
 * Proof against known ground truth.
 *
 * The backtest (npm run backtest) scores each forecast against the one future that happened. That is the
 * only test possible on real data, but one outcome per forecast is noisy: a range can look right or wrong by
 * luck. On generated data we can do better. The generator can fork at any past date and draw many possible
 * futures of the same business from its true process (src/data/generate.ts, `fork`), all sharing exactly the
 * history the engine sees. That gives the true distribution of what comes next: the oracle. Here the engine is
 * scored against it:
 *
 *  1. Money in, week by week: how close the engine's ranges are to the oracle's (CRPS, a proper score in
 *     money terms), and how often the truth lands inside P10–P90 (should be 80%). The weekly cases are written
 *     to out/proof/moneyin.json so bench/benchmark.py can score standard and state-of-the-art methods on the
 *     very same cases.
 *  2. Cash at each week end: the same scores, against two naive forecasts (balance stays flat; today's balance
 *     plus the business's own past 13-week swings).
 *  3. The chance of going past the limit within 13 weeks: the balance is moved up or down so the true chance
 *     runs from 5% to 90%, and the engine's stated chance is compared with it (a reliability curve).
 *  4. The 12-month default chance (three month-ends in a row past the limit, as credit.ts), the same way.
 *
 * Each runs on the generator as the sample uses it ('base') and on four worlds that break the engine's own
 * assumptions: fat tails, a random-walk level, a 25% fall six weeks before the forecast, and the largest
 * payer leaving at 50% a year. On 'base' the generator and the engine share their structure, so 'base'
 * results are a ceiling for real data, not a promise. The other worlds show how fast that falls away.
 *
 * Run: npm run proof (env PROOF_DRAWS, PROOF_CUTS, PROOF_PATHS to trade time for precision).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { addMonths, eventOf, fromDay, lastDayOfMonth, monthOfDay, toDay, weekday } from './engine/dates.js';
import { History } from './engine/history.js';
import { buildModel, type ModelOptions } from './engine/model.js';
import { position } from './engine/position.js';
import { asKnownOn } from './engine/ae.js';
import { BAND_K, simulateDaily, simulateMonthly } from './engine/simulate.js';
import { build, SPECS, AS_OF, type Variant } from './data/generate.js';
import type { CustomerData } from './engine/types.js';
import { calibrateChance, fitChanceCurve } from './engine/chance.js';

const DRAWS = Number(process.env.PROOF_DRAWS ?? 200);
const CUTS = Number(process.env.PROOF_CUTS ?? 5);
const PATHS = Number(process.env.PROOF_PATHS ?? 1000);
const VARIANTS: Variant[] = (process.env.PROOF_VARIANTS?.split(',') as Variant[] | undefined) ?? ['base', 'fatTails', 'randomWalk', 'recentBreak', 'payerLoss'];
/**
 * The challenger: the same simulated futures with their spread scaled by k in place of the engine's
 * BAND_K × data-grade widening. Default 1, the simulation as it comes. A sweep on 'base' (k = 1, 0.7, 0.5,
 * 0.35) made every score worse as k fell: the engine's ranges are wide because its centre is off, so narrowing
 * them alone does not help (docs/proof-and-ceiling.md).
 */
const CHALLENGER_K = Number(process.env.PROOF_CHALLENGER_K ?? 1);
/** Prototype level correction applies only when the last four weeks missed by more than this share. */
const LEVEL_GATE = Number(process.env.PROOF_LEVEL_GATE ?? 0.1);
/** Model options for A/B runs, e.g. PROOF_MODEL='{"levelCheck":false}' for the engine before the level check. */
const MODEL_OPTS = JSON.parse(process.env.PROOF_MODEL ?? '{}') as ModelOptions;
const WEEKS = 13, H = WEEKS * 7;
/** 99 levels: the average pinball loss over them, doubled, is the CRPS (to within 0.1%). */
const LEVELS = Array.from({ length: 99 }, (_, i) => (i + 1) / 100);

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };

function quantiles(xs: ArrayLike<number>, levels = LEVELS): number[] {
  const s = Float64Array.from(xs).sort();
  return levels.map((q) => {
    const pos = q * (s.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
  });
}
/** CRPS from 99 quantiles. */
function crps(q: number[], y: number): number {
  let s = 0;
  for (let i = 0; i < LEVELS.length; i++) {
    const t = LEVELS[i]!, e = y - q[i]!;
    s += e >= 0 ? t * e : (t - 1) * e;
  }
  return (2 * s) / LEVELS.length;
}
const q10 = (q: number[]) => q[9]!, q90 = (q: number[]) => q[89]!;
const frac = (xs: ArrayLike<number>, t: (x: number) => boolean) => { let n = 0; for (let i = 0; i < xs.length; i++) if (t(xs[i]!)) n++; return n / xs.length; };

/** Statements from day `from` on: enough for flows and balances from that day (History back-fills the opening). */
function from(d: CustomerData, day: number): CustomerData {
  return { ...d, lines: d.lines.filter((l) => toDay(l.date) >= day), periods: d.periods.filter((p) => toDay(p.to) >= day) };
}

interface Truth { weeklyIn: number[]; weekEnd: number[]; minAdj: number; monthEnd: number[] }

/** What happened in one drawn future, measured as the backtest measures it. */
function truthOf(full: CustomerData, cutoff: number, months: number): Truth {
  const end = months > 0 ? lastDayOfMonth(addMonths(monthOfDay(cutoff), months - 1)) + 1 : cutoff + H + 1;
  const t = new History(from(full, cutoff - 1), end);
  // money that is not trading (a new loan, owner money) cannot be forecast from trading: take it out
  const adj = (d: number) => t.balanceOn(d) - t.total('nonOperatingIn', cutoff, d + 1);
  const weeklyIn: number[] = [], weekEnd: number[] = [];
  let minAdj = Infinity;
  if (months === 0) {
    for (let w = 0; w < WEEKS; w++) { weeklyIn.push(t.total('inflow', cutoff + 7 * w, cutoff + 7 * w + 7)); weekEnd.push(adj(cutoff + 7 * w + 6)); }
    for (let d = cutoff; d < cutoff + H; d++) minAdj = Math.min(minAdj, adj(d));
  }
  const monthEnd: number[] = [];
  for (let k = 0; k < months; k++) monthEnd.push(adj(lastDayOfMonth(addMonths(monthOfDay(cutoff), k))));
  return { weeklyIn, weekEnd, minAdj, monthEnd };
}

/** Lowest of the three-month-end maxima: default (three month-ends in a row below t) happens iff this is below t. */
function defaultStat(c: ArrayLike<number>, off = 0, n = c.length): number {
  let d = Infinity;
  for (let k = 0; k + 2 < n; k++) d = Math.min(d, Math.max(c[off + k]!, c[off + k + 1]!, c[off + k + 2]!));
  return d;
}

/** Prototype level correction: actual money in over the last 28 days against the engine's forecast of it made 28 days earlier. */
function levelCorrection(data: CustomerData, cutoff: number): number {
  const then = cutoff - 28;
  const past = asKnownOn(data, then);
  const m0 = buildModel(past, then, { method: 'glm', levelCheck: false });
  if (position(past, m0).dataQuality.grade === 'None') return 1;
  const s0 = simulateDaily(m0, 28, { paths: 300, bandK: 1 });
  const expected = s0.meanInflow.reduce((a, x) => a + x, 0);
  const actual = new History(data, cutoff).total('inflow', then, cutoff);
  if (!(expected > 0) || !(actual > 0)) return 1;
  // only when the gap is beyond normal four-week wobble (about two standard deviations, set before testing);
  // an ungated version helped after a fall (cash score 21% better) but cost 4–5% in the steady worlds
  const gap = actual / expected - 1;
  if (Math.abs(gap) < LEVEL_GATE) return 1;
  return Math.min(1.4, Math.max(0.6, 1 + 0.5 * gap));
}

const sameHistory = (x: CustomerData, y: CustomerData) => JSON.stringify(x.lines) === JSON.stringify(y.lines);

interface CaseOut {
  variant: Variant; id: string; cutoff: string; grade: string;
  moneyIn: { scale: number; engineCrps: number; oracleCrps: number; cover: number; below: number; above: number; medianErr13: number; oracleMedianErr13: number; widthRatio: number; levelCorrection: number; correctedCrps: number; correctedCover: number };
  cash: { scale: number; engineCrps: number; oracleCrps: number; flatCrps: number; swingsCrps: number; cover: number; below: number; above: number; swingsCover: number; challengerCrps: number; challengerCover: number; widthRatio: number; biasWeeks: number; correctedCrps: number; correctedCover: number };
  breach: { level: number; truth: number; engine: number; challenger: number; swings: number }[];
  breachAsIs: { truth: number; engine: number };
}

const BREACH_LEVELS = [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9];

function weekly(variantSpec: (typeof SPECS)[number], variant: Variant, cutoff: number, exportCases: unknown[]): CaseOut | null {
  const fork = (seed: string) => build(variantSpec, { fork: { from: cutoff, seed }, variant });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm', ...MODEL_OPTS });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return null;
  const bandK = BAND_K.glm * pos.dataQuality.bandWidening;
  const sim = simulateDaily(m, H, { paths: PATHS, bandK });
  // challenger: the same simulated futures with their spread scaled by CHALLENGER_K instead of the engine's widening
  const raw = simulateDaily(m, H, { paths: PATHS, bandK: CHALLENGER_K });
  const P = sim.paths;

  // prototype: correct the level by how the last four weeks came in against what the engine expected four weeks
  // ago (actual against expected, credibility 0.5). Money in is scaled by r; cash moves by the extra money in
  // less what suppliers take of it.
  const r = levelCorrection(data, cutoff);

  // the oracle: DRAWS futures with exactly this history
  const truths: Truth[] = [];
  for (let k = 0; k < DRAWS; k++) {
    const full = k === 0 ? first : fork(String(k));
    if (k < 3 && k > 0 && !sameHistory(asKnownOn(full, cutoff), data)) throw new Error(`history differs between futures: ${variantSpec.id} ${fromDay(cutoff)}`);
    truths.push(truthOf(full, cutoff, 0));
  }
  // half the draws make the oracle's own forecast, the other half are the outcomes everyone is scored on
  const half = Math.floor(DRAWS / 2);
  const oracleSide = truths.slice(0, half), outcomes = truths.slice(half);

  // ---- 1. money in, week by week
  const h = m.history;
  const scaleIn = Math.max(1, h.total('inflow', cutoff - 91, cutoff) / 13);
  const engQ: number[][] = [], oraQ: number[][] = [], inWidth: number[] = [];
  let eC = 0, oC = 0, aC = 0, aIn = 0, n = 0, inside = 0, below = 0, above = 0;
  for (let w = 0; w < WEEKS; w++) {
    const col = new Float64Array(P);
    for (let p = 0; p < P; p++) col[p] = sim.inflowByWeek[p * WEEKS + w]!;
    const eq = quantiles(col), oq = quantiles(oracleSide.map((t) => t.weeklyIn[w]!));
    engQ.push(eq); oraQ.push(oq);
    inWidth.push((q90(eq) - q10(eq)) / Math.max(1, q90(oq) - q10(oq)));
    for (const t of outcomes) {
      const y = t.weeklyIn[w]!;
      const aq = eq.map((x) => x * r);
      eC += crps(eq, y); oC += crps(oq, y); aC += crps(aq, y); n++;
      if (y >= q10(aq) && y <= q90(aq)) aIn++;
      if (y < q10(eq)) below++; else if (y > q90(eq)) above++; else inside++;
    }
  }
  const trueTotals = outcomes.map((t) => t.weeklyIn.reduce((s, x) => s + x, 0));
  const tm = median(trueTotals);
  const engineTotalMedian = median(Array.from(sim.inflowTotal));
  const oracleTotalMedian = median(oracleSide.map((t) => t.weeklyIn.reduce((s, x) => s + x, 0)));

  // for the benchmark: the daily history, calendar, the engine's quantiles and the outcomes
  const covered: number[] = [], dailyIn: number[] = [];
  for (let d = h.startDay; d < cutoff; d++) { dailyIn.push(Math.round(h.flows.inflow[d - h.startDay]!)); covered.push(h.covered[d - h.startDay]!); }
  const events: string[] = [], weekdays: number[] = [];
  for (let d = h.startDay; d < cutoff + H; d++) { events.push(eventOf(d)); weekdays.push(weekday(d)); }
  exportCases.push({
    variant, id: variantSpec.id, cutoff: fromDay(cutoff), start: fromDay(h.startDay), scale: Math.round(scaleIn),
    dailyIn, covered, events, weekdays,
    engine: engQ.map((q) => q.map((x) => Math.round(x))),
    oracleForecast: oracleSide.map((t) => t.weeklyIn.map((x) => Math.round(x))),
    outcomes: outcomes.map((t) => t.weeklyIn.map((x) => Math.round(x))),
  });

  // ---- 2. cash at each week end
  const scaleCash = Math.max(1, pos.weeklyOutgoings);
  // naive: today's balance plus the business's own past swings over the same number of weeks
  const swings: number[][] = [];
  for (let w = 0; w < WEEKS; w++) {
    const ds: number[] = [];
    for (let d = h.startDay; d + 7 * w + 6 < cutoff; d++) ds.push(h.balanceOn(d + 7 * w + 6) - h.balanceOn(d - 1 >= h.startDay ? d - 1 : d));
    swings.push(quantiles(ds.length ? ds.map((x) => m.cash0 + x) : [m.cash0]));
  }
  let ce = 0, co = 0, cf = 0, cs = 0, cr = 0, cc = 0, cn = 0, cin = 0, cb = 0, ca = 0, sin = 0, rin = 0, ccin = 0;
  const cumIn = new Float64Array(P);
  const widthRatio: number[] = [], bias: number[] = [];
  for (let w = 0; w < WEEKS; w++) {
    const col = new Float64Array(P), rcol = new Float64Array(P);
    const ccol = new Float64Array(P);
    for (let p = 0; p < P; p++) {
      col[p] = sim.balance[p * H + 7 * w + 6]!; rcol[p] = raw.balance[p * H + 7 * w + 6]!;
      cumIn[p]! += sim.inflowByWeek[p * WEEKS + w]!;
      ccol[p] = col[p]! + (r - 1) * (1 - m.variableRatio) * cumIn[p]!;
    }
    const cq = quantiles(ccol);
    const eq = quantiles(col), rq = quantiles(rcol), oq = quantiles(oracleSide.map((t) => t.weekEnd[w]!));
    // sharpness and bias: how wide the engine's P10–P90 is against the truth's, and how far its median sits
    widthRatio.push((q90(eq) - q10(eq)) / Math.max(1, q90(oq) - q10(oq)));
    bias.push((quantiles(col, [0.5])[0]! - quantiles(oracleSide.map((t) => t.weekEnd[w]!), [0.5])[0]!) / scaleCash);
    for (const t of outcomes) {
      const y = t.weekEnd[w]!;
      cc += crps(cq, y); if (y >= q10(cq) && y <= q90(cq)) ccin++;
      ce += crps(eq, y); co += crps(oq, y); cf += Math.abs(y - m.cash0); cs += crps(swings[w]!, y); cr += crps(rq, y); cn++;
      if (y < q10(eq)) cb++; else if (y > q90(eq)) ca++; else cin++;
      if (y >= q10(swings[w]!) && y <= q90(swings[w]!)) sin++;
      if (y >= q10(rq) && y <= q90(rq)) rin++;
    }
  }

  // ---- 3. chance of going past the limit within 13 weeks, with the balance moved so the truth spans 5%–90%
  const minsOf = (b: Float64Array) => {
    const out = new Float64Array(P);
    for (let p = 0; p < P; p++) { let mn = Infinity; for (let i = 0; i < H; i++) mn = Math.min(mn, b[p * H + i]!); out[p] = mn; }
    return out;
  };
  const engMins = minsOf(sim.balance), rawMins = minsOf(raw.balance);
  const trueMins = truths.map((t) => t.minAdj);
  // naive: past 13-week drawdowns applied to today's balance
  const dd: number[] = [];
  for (let d = h.startDay; d + H < cutoff; d += 3) { let mn = Infinity; const b0 = h.balanceOn(d); for (let i = 1; i <= H; i++) mn = Math.min(mn, h.balanceOn(d + i) - b0); dd.push(m.cash0 + mn); }
  const breach = BREACH_LEVELS.map((level) => {
    const t = quantiles(trueMins, [level])[0]!;
    return { level, truth: r3(frac(trueMins, (x) => x < t)), engine: r3(frac(engMins, (x) => x < t)), challenger: r3(frac(rawMins, (x) => x < t)), swings: dd.length ? r3(frac(dd, (x) => x < t)) : NaN };
  });
  const limit = -m.overdraftLimit;

  return {
    variant, id: variantSpec.id, cutoff: fromDay(cutoff), grade: pos.dataQuality.grade,
    moneyIn: {
      scale: Math.round(scaleIn), engineCrps: r3(eC / n / scaleIn), oracleCrps: r3(oC / n / scaleIn),
      cover: r3(inside / n), below: r3(below / n), above: r3(above / n),
      medianErr13: r3(Math.abs(engineTotalMedian - tm) / tm), oracleMedianErr13: r3(Math.abs(oracleTotalMedian - tm) / tm),
      widthRatio: r3(median(inWidth)), levelCorrection: r3(r), correctedCrps: r3(aC / n / scaleIn), correctedCover: r3(aIn / n),
    },
    cash: {
      scale: Math.round(scaleCash), engineCrps: r3(ce / cn / scaleCash), oracleCrps: r3(co / cn / scaleCash), flatCrps: r3(cf / cn / scaleCash),
      swingsCrps: r3(cs / cn / scaleCash), cover: r3(cin / cn), below: r3(cb / cn), above: r3(ca / cn), swingsCover: r3(sin / cn),
      challengerCrps: r3(cr / cn / scaleCash), challengerCover: r3(rin / cn), widthRatio: r3(median(widthRatio)), biasWeeks: r3(median(bias)),
      correctedCrps: r3(cc / cn / scaleCash), correctedCover: r3(ccin / cn),
    },
    breach,
    breachAsIs: { truth: r3(frac(trueMins, (x) => x < limit)), engine: r3(frac(engMins, (x) => x < limit)) },
  };
}

interface PdOut { variant: Variant; id: string; cutoff: string; rows: { level: number; truth: number; engine: number; challenger: number }[]; asIs: { truth: number; engine: number } }

/** 12-month default chance against the truth, with the balance moved so the true chance spans 5%–90%. */
function pd12(spec: (typeof SPECS)[number], variant: Variant, cutoff: number): PdOut | null {
  const END = fromDay(lastDayOfMonth(addMonths(monthOfDay(cutoff), 12)));
  const fork = (seed: string) => build(spec, { fork: { from: cutoff, seed }, variant, end: END, asOf: END });
  const first = fork('0');
  const data = asKnownOn(first, cutoff);
  const m = buildModel(data, cutoff, { method: 'glm', ...MODEL_OPTS });
  const pos = position(data, m);
  if (pos.dataQuality.grade === 'None') return null;
  const T = 12;
  const sim = simulateMonthly(m, T, { paths: PATHS, bandK: BAND_K.glm * pos.dataQuality.bandWidening });
  const eng = Array.from({ length: sim.paths }, (_, p) => defaultStat(sim.cash, p * T, T));
  const rawSim = simulateMonthly(m, T, { paths: PATHS, bandK: CHALLENGER_K });
  const rawEng = Array.from({ length: rawSim.paths }, (_, p) => defaultStat(rawSim.cash, p * T, T));
  const tru: number[] = [];
  for (let k = 0; k < DRAWS; k++) tru.push(defaultStat(truthOf(k === 0 ? first : fork(String(k)), cutoff, T).monthEnd));
  const limit = -m.overdraftLimit;
  return {
    variant, id: spec.id, cutoff: fromDay(cutoff),
    rows: BREACH_LEVELS.map((level) => {
      const t = quantiles(tru, [level])[0]!;
      return { level, truth: r3(frac(tru, (x) => x < t)), engine: r3(frac(eng, (x) => x < t)), challenger: r3(frac(rawEng, (x) => x < t)) };
    }),
    asIs: { truth: r3(frac(tru, (x) => x < limit)), engine: r3(frac(eng, (x) => x < limit)) },
  };
}

function summarise(cases: CaseOut[], pds: PdOut[]) {
  const by = <T extends { variant: Variant }>(xs: T[], v: Variant) => xs.filter((c) => c.variant === v);
  const out: Record<string, unknown> = {};
  for (const v of VARIANTS) {
    const cs = by(cases, v);
    if (!cs.length) continue;
    const gap = (e: number, o: number, b: number) => (b - o > 0 ? (b - e) / (b - o) : NaN);
    const mi = { engine: mean(cs.map((c) => c.moneyIn.engineCrps)), oracle: mean(cs.map((c) => c.moneyIn.oracleCrps)) };
    const ca = { engine: mean(cs.map((c) => c.cash.engineCrps)), oracle: mean(cs.map((c) => c.cash.oracleCrps)), flat: mean(cs.map((c) => c.cash.flatCrps)), swings: mean(cs.map((c) => c.cash.swingsCrps)) };
    const levels = BREACH_LEVELS.map((level) => {
      const rows = cs.map((c) => c.breach.find((b) => b.level === level)!);
      return { level, truth: r3(mean(rows.map((r) => r.truth))), engine: r3(mean(rows.map((r) => r.engine))), challenger: r3(mean(rows.map((r) => r.challenger))), swings: r3(mean(rows.map((r) => r.swings).filter(Number.isFinite))) };
    });
    const pv = by(pds, v);
    out[v] = {
      cases: cs.length,
      moneyIn: {
        crpsEngine: r3(mi.engine), crpsOracle: r3(mi.oracle), excessOverOracle: r3(mi.engine / mi.oracle - 1),
        cover80: r3(mean(cs.map((c) => c.moneyIn.cover))), below10: r3(mean(cs.map((c) => c.moneyIn.below))), above90: r3(mean(cs.map((c) => c.moneyIn.above))),
        median13Err: r3(median(cs.map((c) => c.moneyIn.medianErr13))), oracleMedian13Err: r3(median(cs.map((c) => c.moneyIn.oracleMedianErr13))),
        widthRatio: r3(median(cs.map((c) => c.moneyIn.widthRatio))),
        crpsCorrected: r3(mean(cs.map((c) => c.moneyIn.correctedCrps))), correctedCover80: r3(mean(cs.map((c) => c.moneyIn.correctedCover))),
      },
      cash: {
        crpsEngine: r3(ca.engine), crpsOracle: r3(ca.oracle), crpsFlat: r3(ca.flat), crpsSwings: r3(ca.swings),
        gapClosedVsSwings: r3(gap(ca.engine, ca.oracle, ca.swings)), gapClosedVsFlat: r3(gap(ca.engine, ca.oracle, ca.flat)),
        cover80: r3(mean(cs.map((c) => c.cash.cover))), below10: r3(mean(cs.map((c) => c.cash.below))), above90: r3(mean(cs.map((c) => c.cash.above))),
        swingsCover80: r3(mean(cs.map((c) => c.cash.swingsCover))),
        crpsChallenger: r3(mean(cs.map((c) => c.cash.challengerCrps))), challengerCover80: r3(mean(cs.map((c) => c.cash.challengerCover))),
        widthRatio: r3(median(cs.map((c) => c.cash.widthRatio))), biasWeeks: r3(median(cs.map((c) => c.cash.biasWeeks))),
        absBiasWeeks: r3(median(cs.map((c) => Math.abs(c.cash.biasWeeks)))),
        crpsCorrected: r3(mean(cs.map((c) => c.cash.correctedCrps))), correctedCover80: r3(mean(cs.map((c) => c.cash.correctedCover))),
      },
      breach13w: {
        levels,
        meanAbsErrEngine: r3(mean(cs.flatMap((c) => c.breach.map((b) => Math.abs(b.engine - b.truth))))),
        meanAbsErrChallenger: r3(mean(cs.flatMap((c) => c.breach.map((b) => Math.abs(b.challenger - b.truth))))),
        meanAbsErrSwings: r3(mean(cs.flatMap((c) => c.breach.map((b) => Math.abs(b.swings - b.truth))).filter(Number.isFinite))),
        asIsTruthMax: Math.max(...cs.map((c) => c.breachAsIs.truth)), asIsEngineMax: Math.max(...cs.map((c) => c.breachAsIs.engine)),
      },
      pd12m: pv.length ? {
        cases: pv.length,
        levels: BREACH_LEVELS.map((level) => {
          const rows = pv.map((c) => c.rows.find((b) => b.level === level)!);
          return { level, truth: r3(mean(rows.map((r) => r.truth))), engine: r3(mean(rows.map((r) => r.engine))), challenger: r3(mean(rows.map((r) => r.challenger))) };
        }),
        meanAbsErr: r3(mean(pv.flatMap((c) => c.rows.map((b) => Math.abs(b.engine - b.truth))))),
        meanAbsErrChallenger: r3(mean(pv.flatMap((c) => c.rows.map((b) => Math.abs(b.challenger - b.truth))))),
        asIs: pv.map((c) => ({ id: c.id, cutoff: c.cutoff, ...c.asIs })),
      } : null,
    };
  }
  return out;
}

/**
 * What calibration could do: an isotonic curve from stated to true chance, fitted on four worlds and tested
 * on the fifth (leave one world out), for the 13-week breach chance and the 12-month default chance.
 */
function heldOutCalibration(cases: CaseOut[], pds: PdOut[]) {
  const out: Record<string, unknown> = {};
  const run = (name: string, rows: { variant: Variant; stated: number; truth: number }[]) => {
    const worlds = [...new Set(rows.map((r) => r.variant))];
    const res: Record<string, { before: number; after: number; rows: number }> = {};
    for (const w of worlds) {
      const train = rows.filter((r) => r.variant !== w), test = rows.filter((r) => r.variant === w);
      const curve = fitChanceCurve(train.map((r) => ({ stated: r.stated, observed: r.truth })), `held out: ${w}`);
      res[w] = {
        before: r3(mean(test.map((r) => Math.abs(r.stated - r.truth)))),
        after: r3(mean(test.map((r) => Math.abs(calibrateChance(r.stated, curve) - r.truth)))),
        rows: test.length,
      };
    }
    out[name] = res;
  };
  run('breach13w', cases.flatMap((c) => c.breach.map((b) => ({ variant: c.variant, stated: b.engine, truth: b.truth }))));
  run('pd12m', pds.flatMap((p) => p.rows.map((b) => ({ variant: p.variant, stated: b.engine, truth: b.truth }))));
  return out;
}

function main(): void {
  const t0 = Date.now();
  mkdirSync('out/proof', { recursive: true });
  const cases: CaseOut[] = [], pds: PdOut[] = [], exportCases: unknown[] = [];
  for (const variant of VARIANTS) {
    for (const spec of SPECS) {
      if (variant === 'payerLoss' && !(spec.payers?.length)) continue;
      for (let k = 0; k < CUTS; k++) {
        const cutoff = toDay(AS_OF) - H - 1 - k * 56;
        const c = weekly(spec, variant, cutoff, exportCases);
        if (c) cases.push(c);
      }
      // 12 months ahead: cut-offs on the first of a month with at least a year of history
      if (variant === 'base' || variant === 'randomWalk' || variant === 'payerLoss') {
        for (const mk of ['2025-12', '2026-03', '2026-06']) {
          const p = pd12(spec, variant, toDay(`${mk}-01`));
          if (p) pds.push(p);
        }
      }
      process.stdout.write(`${variant} ${spec.id} done (${Math.round((Date.now() - t0) / 1000)} s)\n`);
    }
  }
  const summary = { ...summarise(cases, pds), heldOutCalibration: heldOutCalibration(cases, pds) };
  writeFileSync('out/proof/proof.json', JSON.stringify({ draws: DRAWS, cuts: CUTS, paths: PATHS, challengerK: CHALLENGER_K, summary, cases, pds }, null, 1));
  writeFileSync('out/proof/moneyin.json', JSON.stringify(exportCases));
  for (const [v, s] of Object.entries(summary)) console.log(v, JSON.stringify(s, null, 1));
  console.log(`proof: ${cases.length} weekly cases, ${pds.length} 12-month cases, ${DRAWS} true futures each, ${Math.round((Date.now() - t0) / 1000)} s`);
}

main();
