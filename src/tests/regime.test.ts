/**
 * Regime switching and adaptive conformal, checked against known truth: we simulate data from a model
 * whose parameters we chose, then show the fit recovers them and the readings mean what they say.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Rng } from '../engine/rng.js';
import { fitRegimes, regimeNow, simulateRegimePath } from '../engine/regime.js';
import { adaptiveConformal, splitConformal, conformalQuantile } from '../engine/adaptive.js';

// The true model: steady weeks grow +0.5%, declining weeks shrink 3%, with their own volatility.
const TRUE = { means: [0.005, -0.03], sds: [0.015, 0.025], stay: [0.97, 0.9] };

/** Simulate a 2-state Gaussian HMM from its stationary distribution. */
function simulateHmm(rng: Rng, T: number): { y: number[]; s: number[] } {
  const pi1 = (1 - TRUE.stay[0]!) / (2 - TRUE.stay[0]! - TRUE.stay[1]!); // long-run share declining
  let s = rng.next() < pi1 ? 1 : 0;
  const y: number[] = [], st: number[] = [];
  for (let t = 0; t < T; t++) {
    if (t > 0 && rng.next() > TRUE.stay[s]!) s = 1 - s;
    st.push(s);
    y.push(TRUE.means[s]! + TRUE.sds[s]! * rng.normal());
  }
  return { y, s: st };
}

const f3 = (x: number) => x.toFixed(3);
const pct = (x: number) => (100 * x).toFixed(1) + '%';

test('regime fit recovers known means, volatilities and persistence; the filter classifies the true state', () => {
  const seeds = Array.from({ length: 12 }, (_, i) => i + 1);
  const accs: number[] = [];
  const sampleP11: number[] = [];
  const est = { m0: [] as number[], m1: [] as number[], s0: [] as number[], s1: [] as number[], p00: [] as number[], p11: [] as number[] };
  for (const seed of seeds) {
    const { y, s } = simulateHmm(new Rng(seed), 150);
    const fit = fitRegimes(y, { seed })!;
    assert.ok(fit, 'fit returned');
    assert.equal(fit.oneState, false, `seed ${seed}: a real 2-regime series must not be called one-state`);
    // The persistence a perfect estimator would see in this particular sample (few decline spells in
    // 150 weeks, so the sample value can sit well away from the population 0.90).
    const stay = [0, 0], visits = [0, 0];
    for (let t = 0; t < s.length - 1; t++) { visits[s[t]!]!++; if (s[t + 1] === s[t]) stay[s[t]!]!++; }
    const r00 = stay[0]! / visits[0]!, r11 = stay[1]! / visits[1]!;
    sampleP11.push(r11);
    est.m0.push(fit.means[0]!); est.m1.push(fit.means[1]!);
    est.s0.push(fit.sds[0]!); est.s1.push(fit.sds[1]!);
    est.p00.push(fit.transition[0]![0]!); est.p11.push(fit.transition[1]![1]!);
    let hit = 0;
    for (let t = 0; t < y.length; t++) if ((fit.filtered[t]![1]! > 0.5 ? 1 : 0) === s[t]) hit++;
    const acc = hit / y.length;
    accs.push(acc);
    console.log(`  seed ${seed}: means ${f3(fit.means[0]!)}/${f3(fit.means[1]!)} sds ${f3(fit.sds[0]!)}/${f3(fit.sds[1]!)} ` +
      `p00 ${f3(fit.transition[0]![0]!)} (sample ${f3(r00)}) p11 ${f3(fit.transition[1]![1]!)} (sample ${f3(r11)}, ${visits[1]} decline wks) ` +
      `filtered accuracy ${pct(acc)}, BIC 2-state ${fit.bic.toFixed(1)} vs 1-state ${fit.oneStateModel.bic.toFixed(1)}`);
    assert.ok(Math.abs(fit.means[0]! - 0.005) < 0.005, `seed ${seed} steady mean`);
    assert.ok(Math.abs(fit.means[1]! + 0.03) < 0.012, `seed ${seed} declining mean`);
    assert.ok(Math.abs(fit.sds[0]! - 0.015) < 0.005, `seed ${seed} steady sd`);
    assert.ok(Math.abs(fit.sds[1]! - 0.025) < 0.012, `seed ${seed} declining sd`);
    assert.ok(Math.abs(fit.transition[0]![0]! - r00) < 0.04, `seed ${seed} p00 vs sample`);
    assert.ok(Math.abs(fit.transition[1]![1]! - r11) < 0.2, `seed ${seed} p11 vs sample`);
    assert.ok(fit.meanGapT > 2, `seed ${seed} mean gap t`);
    assert.ok(acc >= 0.85, `seed ${seed} filtered accuracy ${pct(acc)}`);
  }
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  console.log(`  average over ${seeds.length} seeds: means ${f3(avg(est.m0))}/${f3(avg(est.m1))} (true 0.005/-0.030), ` +
    `sds ${f3(avg(est.s0))}/${f3(avg(est.s1))} (true 0.015/0.025), p00 ${f3(avg(est.p00))} (true 0.97), p11 ${f3(avg(est.p11))} (true 0.90, sample average ${f3(avg(sampleP11))}), ` +
    `filtered accuracy ${pct(avg(accs))} (min ${pct(Math.min(...accs))})`);
  // Averaged over seeds, the estimates land on the population truth.
  assert.ok(Math.abs(avg(est.m0) - 0.005) < 0.0015);
  assert.ok(Math.abs(avg(est.m1) + 0.03) < 0.004);
  assert.ok(Math.abs(avg(est.s0) - 0.015) < 0.0015);
  assert.ok(Math.abs(avg(est.s1) - 0.025) < 0.004);
  assert.ok(Math.abs(avg(est.p00) - 0.97) < 0.02);
  // Decline persistence is biased down a little at this length (short spells are partly missed and the
  // light transition prior adds half an exit), so it gets a wider band.
  assert.ok(Math.abs(avg(est.p11) - 0.9) < 0.08);
  assert.ok(Math.abs(avg(est.p11) - avg(sampleP11)) < 0.06);
  assert.ok(avg(accs) >= 0.9);
});

/** 104 steady weeks, then 12 weeks of decline. */
function turnedDown(rng: Rng): number[] {
  const y: number[] = [];
  for (let t = 0; t < 104; t++) y.push(0.005 + 0.015 * rng.normal());
  for (let t = 0; t < 12; t++) y.push(-0.03 + 0.025 * rng.normal());
  return y;
}
const steadyOnly = (rng: Rng) => Array.from({ length: 116 }, () => 0.005 + 0.015 * rng.normal());
/** Steady but fat-tailed (Student-t, 5 degrees of freedom): occasional big weeks with no regime behind them. */
const steadyFat = (rng: Rng) => Array.from({ length: 116 }, () => 0.005 + 0.012 * rng.normal() / Math.sqrt(rng.gamma(2.5) / 2.5));

test('regimeNow: one worked case of each kind', () => {
  const fit = fitRegimes(turnedDown(new Rng(202)), { seed: 1 })!;
  const now = regimeNow(fit, 13);
  console.log(`  turned down 12 wks ago: P(declining now) ${f3(now.pDeclining)}, decline spell ${now.declineSpell.toFixed(1)} wks, ` +
    `expected further decline wks ${now.expectedStepsRemaining.toFixed(1)}, expected declining wks in next 13 ${now.expectedDecliningSteps.toFixed(1)}, ` +
    `expected 13-wk log growth ${f3(now.expectedCumulativeGrowth)}, BIC ${fit.bic.toFixed(1)} vs one-state ${fit.oneStateModel.bic.toFixed(1)}`);
  assert.equal(fit.oneState, false);
  assert.ok(now.pDeclining > 0.7);
  assert.equal(now.mostLikely, 'declining');
  assert.equal(now.forward.length, 13);
  for (const d of now.forward) assert.ok(Math.abs(d[0]! + d[1]! - 1) < 1e-9);
  // Rolling forward, the chance of still being in decline fades towards the long-run share.
  assert.ok(now.forward[12]![1]! < now.pDeclining && now.forward[12]![1]! > fit.stationary[1]! - 1e-9);

  const fit2 = fitRegimes(steadyOnly(new Rng(203)), { seed: 1 })!;
  const now2 = regimeNow(fit2, 13);
  console.log(`  steady: one-state wins ${fit2.oneState} (BIC ${fit2.bic.toFixed(1)} vs ${fit2.oneStateModel.bic.toFixed(1)}), P(declining now) ${f3(now2.pDeclining)}`);
  assert.ok(fit2.oneState);
  assert.ok(now2.pDeclining < 0.3);
});

test('regimeNow over 30 businesses of each kind: declines are seen, noise is not called a decline', () => {
  const N = 30;
  const run = (mk: (r: Rng) => number[], salt: number, criterion: 'bic' | 'hq') => {
    const ps: number[] = [];
    let one = 0;
    for (let i = 1; i <= N; i++) {
      const fit = fitRegimes(mk(new Rng(i * 97 + salt)), { seed: i, criterion, restarts: 3, iters: 150 })!;
      if (fit.oneState) one++;
      ps.push(regimeNow(fit).pDeclining);
    }
    const sorted = ps.slice().sort((a, b) => a - b);
    return { median: sorted[N >> 1]!, above07: ps.filter((p) => p > 0.7).length / N, below03: ps.filter((p) => p < 0.3).length / N, max: sorted[N - 1]!, oneState: one / N };
  };
  for (const criterion of ['bic', 'hq'] as const) {
    const d = run(turnedDown, 1, criterion), s = run(steadyOnly, 2, criterion), f = run(steadyFat, 3, criterion);
    console.log(`  [${criterion}] turned down: median P(declining) ${f3(d.median)}, share > 0.7 ${pct(d.above07)}, one-state ${pct(d.oneState)}`);
    console.log(`  [${criterion}] steady:      max P(declining) ${f3(s.max)}, share < 0.3 ${pct(s.below03)}, one-state ${pct(s.oneState)}`);
    console.log(`  [${criterion}] steady, fat-tailed: share < 0.3 ${pct(f.below03)}, one-state ${pct(f.oneState)}`);
    assert.ok(d.median > 0.7);
    assert.ok(d.above07 >= (criterion === 'bic' ? 0.5 : 0.65));
    assert.ok(s.below03 >= 0.95);
    assert.ok(f.below03 >= 0.85);
  }
});

test('guards: short or flat series give null; missing weeks are tolerated; three states and simulation work', () => {
  assert.equal(fitRegimes([0.01, -0.02, 0.03]), null);
  assert.equal(fitRegimes(new Array(40).fill(0.01)), null);
  const { y } = simulateHmm(new Rng(9), 150);
  const gappy = y.map((v, i) => (i % 17 === 5 ? NaN : v));
  const fit = fitRegimes(gappy, { seed: 9 })!;
  assert.ok(fit && fit.filtered.length === 150 && fit.n === 150 - 9);
  assert.ok(fit.means[0]! > fit.means[1]!);
  const s = fit.stationary;
  assert.ok(Math.abs(s[0]! + s[1]! - 1) < 1e-9);
  // Stationary distribution is a fixed point of the transition matrix.
  assert.ok(Math.abs(s[0]! * fit.transition[0]![1]! - s[1]! * fit.transition[1]![0]!) < 1e-9);

  const fit3 = fitRegimes(y, { states: 3, seed: 9 })!;
  const fit2 = fitRegimes(y, { seed: 9 })!;
  assert.equal(fit3.states, 3);
  assert.ok(fit3.means[0]! >= fit3.means[1]! && fit3.means[1]! >= fit3.means[2]!);
  assert.equal(fit3.labels[fit3.declining], 'declining');
  // On a true 2-state series, a third state should not beat the two-state model on BIC.
  console.log(`  BIC on 2-state truth: 2 states ${fit2.bic.toFixed(1)}, 3 states ${fit3.bic.toFixed(1)}`);
  assert.ok(fit2.bic < fit3.bic);

  // Simulated paths: long-run share of declining steps matches the stationary distribution.
  const rng = new Rng(5);
  let decl = 0, total = 0;
  for (let i = 0; i < 400; i++) {
    const p = simulateRegimePath(fit, rng, 50, fit.stationary);
    for (const st of p.states) { decl += st; total++; }
    assert.equal(p.growth.length, 50);
  }
  console.log(`  simulated declining share ${pct(decl / total)} vs stationary ${pct(fit.stationary[1]!)}`);
  assert.ok(Math.abs(decl / total - fit.stationary[1]!) < 0.03);
});

test('adaptive conformal holds 80% coverage through a volatility shift that breaks split conformal', () => {
  const alpha = 0.2;
  const rows: string[] = [];
  for (const seed of [1, 2, 3]) {
    const rng = new Rng(seed);
    const T = 2000, half = T / 2;
    // Forecast errors whose variance doubles halfway (sd x1.41), and a harsher case (sd x2, variance x4).
    for (const sdMult of [Math.SQRT2, 2]) {
      const scores = Array.from({ length: T }, (_, t) => Math.abs((t < half ? 1 : sdMult) * rng.normal()));
      // Split conformal: calibrate on the first half's last 500 errors, then apply unchanged.
      const split = splitConformal(scores.slice(half - 500, half), alpha, scores.slice(half));
      const aci = adaptiveConformal({ scores }, alpha, 0.02, { window: 300 });
      const secondHalfErrs = aci.errs.slice(aci.errs.length - half);
      const aciSecond = 1 - secondHalfErrs.reduce((a, b) => a + b, 0) / secondHalfErrs.length;
      rows.push(`  seed ${seed}, sd x${sdMult.toFixed(2)} (variance x${(sdMult ** 2).toFixed(0)}): split coverage 2nd half ${pct(split.coverage)}; ` +
        `adaptive long-run ${pct(aci.coverage)}, adaptive 2nd half ${pct(aciSecond)}; final alpha_t ${f3(aci.nextAlpha)}`);
      assert.ok(Math.abs(aci.coverage - 0.8) < 0.025, `aci long-run ${aci.coverage}`);
      assert.ok(Math.abs(aciSecond - 0.8) < 0.03, `aci second half ${aciSecond}`);
      if (sdMult === 2) assert.ok(split.coverage < 0.6, `split ${split.coverage}`);
      else assert.ok(split.coverage < 0.72, `split ${split.coverage}`);
    }
  }
  for (const r of rows) console.log(r);
});

test('conformal quantile and interval adjustment basics', () => {
  const h = Array.from({ length: 99 }, (_, i) => i + 1); // 1..99
  assert.equal(conformalQuantile(h, 0.2), 80); // ceil(100 * 0.8) = 80th smallest
  assert.equal(conformalQuantile(h, 0.001), Infinity);
  assert.equal(conformalQuantile(h, 1), -Infinity);
  // Interval mode: base bands that are too narrow get widened until ~80% of outcomes fall inside.
  const rng = new Rng(4);
  const y = Array.from({ length: 1500 }, () => rng.normal());
  const lo = y.map(() => -0.5), hi = y.map(() => 0.5); // covers ~38%
  const r = adaptiveConformal({ lo, hi, y }, 0.2, 0.01);
  const [a, b] = r.widen(-0.5, 0.5);
  console.log(`  interval mode: coverage ${pct(r.coverage)}, widened band [${f3(a)}, ${f3(b)}] (true 80% band ±1.282)`);
  assert.ok(Math.abs(r.coverage - 0.8) < 0.03);
  assert.ok(Math.abs(b - 1.2816) < 0.25 && Math.abs(a + 1.2816) < 0.25);
});
