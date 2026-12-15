/** The forecast validation pack, each test checked against a known truth: exact values or the rejection rate a correct test must have. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  betaInc, chi2Sf, christoffersen, coverageReport, dieboldMariano, gammaP, kupiec, murphy, normalQuantiles,
  pit, pitChi2, pitFromQuantiles, pitFromSamples, pitHistogram, pitKS, purgedWalkForward, tTwoSided,
} from '../engine/forecastchecks.js';
import { normCdf } from '../engine/stats.js';
import { Rng } from '../engine/rng.js';

const near = (a: number, b: number, tol: number, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} vs ${b}`);

test('distribution functions match known values', () => {
  near(chi2Sf(3.841458820694124, 1), 0.05, 1e-9, 'chi2 df1 95%');
  near(chi2Sf(5.991464547107979, 2), 0.05, 1e-9, 'chi2 df2 95%');
  near(chi2Sf(16.918977604620448, 9), 0.05, 1e-9, 'chi2 df9 95%');
  const far = chi2Sf(100, 9); // ≈ e^-50·50^3.5/Γ(4.5)·(1 + 3.5/50 + …) ≈ 1.6e-17
  assert.ok(far > 1.4e-17 && far < 1.8e-17, `far tail ${far}`);
  near(gammaP(1, 2), 1 - Math.exp(-2), 1e-13, 'P(1,x) is the exponential CDF');
  near(betaInc(2, 3, 0.4), 0.5248, 1e-12, 'I_0.4(2,3)'); // 1 - (0.6^4 + 4·0.4·0.6^3)
  near(tTwoSided(2.228138851986274, 10), 0.05, 1e-9, 't df10 97.5%');
  near(tTwoSided(1.959963984540054, 1e6), 0.05, 1e-6, 't tends to normal');
  near(tTwoSided(1, 1), 0.5, 1e-12, 'Cauchy');
});

test('PIT: samples and quantiles give the right value, ties and tails included', () => {
  assert.equal(pitFromSamples([1, 2, 3, 4], 2.5), 0.5);
  assert.equal(pitFromSamples([1, 2, 2, 4], 2), 0.5); // one below, two tied count half each
  assert.equal(pitFromSamples([1, 2, 3], 0), 0);
  const q = normalQuantiles(100, 10);
  near(pitFromQuantiles(q, 100), 0.5, 1e-6); // stats.normInv is good to ~1e-7
  near(pit(q, q[89]!), 0.9, 1e-15, 'level boundary exact');
  near(pit(q, 107), normCdf(0.7), 0.002, 'between levels close to the true CDF');
  assert.ok(pit(q, 60) >= 0 && pit(q, 60) < 0.01 && pit(q, 160) > 0.99 && pit(q, 160) <= 1);
  assert.equal(pitFromQuantiles([0, ...Array(97).fill(5), 10], 5), 0.5); // a flat run gets its middle level
  assert.deepEqual(pitHistogram([0, 0.05, 0.1, 0.95, 1], 10), [2, 1, 0, 0, 0, 0, 0, 0, 0, 2]);
});

/** 300 cases from N(μ_i, 1) with varying μ_i; the forecast claims sd = `sdRatio`. */
function pitStudy(seed: number, sdRatio: number, n = 300) {
  const rng = new Rng(seed);
  const pits: number[] = [];
  const base = normalQuantiles(0, sdRatio);
  for (let i = 0; i < n; i++) {
    const mu = 50 * rng.next();
    pits.push(pitFromQuantiles(base.map((x) => x + mu), mu + rng.normal()));
  }
  return pits;
}

test('PIT uniformity: the true distribution passes at the stated size, a too-narrow one is caught', () => {
  let rejChi = 0, rejKs = 0, rejNarrow = 0, rejNarrowKs = 0;
  const seeds = 200;
  for (let s = 1; s <= seeds; s++) {
    const good = pitStudy(s, 1);
    if (pitChi2(good).pValue < 0.05) rejChi++;
    if (pitKS(good).pValue < 0.05) rejKs++;
    const narrow = pitStudy(1000 + s, 0.6);
    if (pitChi2(narrow).pValue < 0.05) rejNarrow++;
    if (pitKS(narrow).pValue < 0.05) rejNarrowKs++;
  }
  console.log(`PIT reject @5%: true chi2 ${rejChi / seeds}, KS ${rejKs / seeds}; sd×0.6 chi2 ${rejNarrow / seeds}, KS ${rejNarrowKs / seeds}`);
  assert.ok(rejChi / seeds >= 0.02 && rejChi / seeds <= 0.09, `chi2 size ${rejChi / seeds}`);
  assert.ok(rejKs / seeds >= 0.01 && rejKs / seeds <= 0.09, `KS size ${rejKs / seeds}`);
  assert.ok(rejNarrow / seeds >= 0.98, `chi2 power ${rejNarrow / seeds}`);
});

test('Kupiec: the hand-computed textbook value, finite at 0 and n hits, and the right size', () => {
  // n = 250 days of 1% VaR with 8 breaches
  const p = 0.01, x = 8, n = 250, r = x / n;
  const byHand = -2 * ((n - x) * Math.log(1 - p) + x * Math.log(p) - (n - x) * Math.log(1 - r) - x * Math.log(r));
  const k = kupiec(x, n, p);
  near(k.lr, byHand, 1e-10);
  near(k.lr, 7.7335, 1e-3);
  assert.ok(k.pValue < 0.01);
  const zero = kupiec(0, 250, 0.01);
  near(zero.lr, -2 * 250 * Math.log(0.99), 1e-10); // 5.025
  const all = kupiec(Array(20).fill(true), 0, 0.2);
  near(all.lr, -2 * 20 * Math.log(0.2), 1e-10);
  assert.equal(kupiec(25, 250, 0.1).lr, 0);
  const rng = new Rng('kupiec');
  let rej = 0;
  const reps = 2000;
  for (let i = 0; i < reps; i++) {
    let hits = 0;
    for (let j = 0; j < 250; j++) if (rng.next() < 0.2) hits++;
    if (kupiec(hits, 250, 0.2).pValue < 0.05) rej++;
  }
  console.log(`Kupiec size @5% (n=250, rate 0.2): ${rej / reps}`);
  assert.ok(rej / reps >= 0.02 && rej / reps <= 0.09, `${rej / reps}`);
});

test('Christoffersen: clustered breaches are caught, independent ones mostly pass, empty cells stay finite', () => {
  const rng = new Rng('cluster');
  const reps = 300, n = 500;
  let rejClustered = 0, rejIid = 0, rejCcIid = 0;
  for (let r = 0; r < reps; r++) {
    // Markov breaches: after a breach the next is likely (0.6), otherwise rare (0.1); long-run rate 0.2
    const clustered: boolean[] = [];
    let prev = false;
    for (let i = 0; i < n; i++) { prev = rng.next() < (prev ? 0.6 : 0.1); clustered.push(prev); }
    if (christoffersen(clustered, 0.2).pInd < 0.05) rejClustered++;
    const iid = Array.from({ length: n }, () => rng.next() < 0.2);
    const c = christoffersen(iid, 0.2);
    if (c.pInd < 0.05) rejIid++;
    if (c.pCc < 0.05) rejCcIid++;
  }
  console.log(`Christoffersen @5%: clustered ind ${rejClustered / reps}; iid ind ${rejIid / reps}, cc ${rejCcIid / reps}`);
  assert.ok(rejClustered / reps >= 0.95);
  assert.ok(rejIid / reps <= 0.1 && rejCcIid / reps <= 0.1);
  for (const h of [Array(50).fill(false), Array(50).fill(true), [true, false, false, false]]) {
    const c = christoffersen(h, 0.2);
    assert.ok(Number.isFinite(c.lrInd) && Number.isFinite(c.lrCc) && Number.isFinite(c.pCc));
  }
  const runs = christoffersen([false, false, true, true, false], 0.2);
  assert.deepEqual([runs.n00, runs.n01, runs.n10, runs.n11], [1, 1, 1, 1]);
});

test('Diebold–Mariano: a noisier forecast loses clearly, equal forecasts are rejected at about the stated rate', () => {
  const rng = new Rng('dm');
  const n = 200;
  const study = (noiseB: number, h: number) => {
    const la: number[] = [], lb: number[] = [];
    for (let i = 0; i < n; i++) {
      const signal = rng.normal(), y = signal + rng.normal();
      la.push((y - (signal + 0.5 * rng.normal())) ** 2);
      lb.push((y - (signal + noiseB * rng.normal())) ** 2);
    }
    return dieboldMariano(la, lb, h);
  };
  const better = study(1.2, 1);
  console.log(`DM A better: dm ${better.dm.toFixed(2)}, p ${better.pValue.toExponential(2)}, mean diff ${better.meanDiff.toFixed(3)}`);
  assert.ok(better.dm < -3 && better.pValue < 0.01 && better.meanDiff < 0);
  assert.ok(study(1.2, 4).dm < -3, 'multi-step variant agrees');
  let rej = 0;
  const reps = 500;
  for (let r = 0; r < reps; r++) if (study(0.5, 1).pValue < 0.05) rej++;
  console.log(`DM size @5% (equal forecasts, h=1): ${rej / reps}`);
  assert.ok(rej / reps >= 0.02 && rej / reps <= 0.09, `${rej / reps}`);
  const same = dieboldMariano([1, 2, 3], [1, 2, 3]);
  assert.equal(same.dm, 0); assert.equal(same.pValue, 1);
  // HLN correction by hand for h = 1: √((n − 1)/n)
  const d = [0.3, -0.1, 0.5, 0.2, -0.4, 0.6];
  const m = d.reduce((a, b) => a + b) / d.length, v = d.reduce((a, b) => a + (b - m) ** 2, 0) / d.length;
  near(dieboldMariano(d, d.map(() => 0)).dm, (m / Math.sqrt(v / d.length)) * Math.sqrt(5 / 6), 1e-12);
});

test('Murphy: identity exact with distinct-value bins and with fixed bins, calibrated → reliability ≈ 0, climatology → resolution 0', () => {
  const rng = new Rng('murphy');
  const levels = [0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.9];
  const probs: number[] = [], outs: (0 | 1)[] = [];
  for (let i = 0; i < 20000; i++) { const p = levels[rng.int(levels.length)]!; probs.push(p); outs.push(rng.next() < p ? 1 : 0); }
  const m = murphy(probs, outs);
  near(m.brier, m.reliability - m.resolution + m.uncertainty, 1e-12, 'three-term identity');
  near(m.withinBinVariance, 0, 1e-20); // only rounding in the bin mean
  console.log(`Murphy calibrated: BS ${m.brier.toFixed(4)}, REL ${m.reliability.toExponential(2)}, RES ${m.resolution.toFixed(4)}, UNC ${m.uncertainty.toFixed(4)}`);
  assert.ok(m.reliability < 2e-4);
  assert.ok(m.resolution > 0.05);
  const cont = probs.map((p) => Math.min(1, Math.max(0, p + 0.03 * rng.normal())));
  const f = murphy(cont, outs, 10);
  near(f.brier, f.reliability - f.resolution + f.uncertainty + f.withinBinVariance - f.withinBinCovariance, 1e-12, 'extended identity');
  const base = outs.reduce((a: number, b) => a + b, 0) / outs.length;
  const clim = murphy(outs.map(() => base), outs);
  near(clim.resolution, 0, 1e-15); near(clim.reliability, 0, 1e-15);
  near(clim.brier, clim.uncertainty, 1e-12);
  const over = murphy(probs.map((p) => Math.min(1, p * 1.6)), outs);
  assert.ok(over.reliability > 0.01, 'overconfident forecast shows up in reliability');
});

test('purged splits: no training window overlaps a test window, the embargo holds, walk-forward never trains on the future', () => {
  const times = Array.from({ length: 120 }, (_, i) => i * 7).reverse(); // weekly cases, given out of order
  const horizon = 30, embargo = 14;
  const check = (future: boolean) => {
    const splits = purgedWalkForward(times, horizon, { folds: 6, embargo, future });
    for (const { train, test } of splits) {
      const start = Math.min(...test.map((i) => times[i]!)), end = Math.max(...test.map((i) => times[i]!)) + horizon;
      for (const i of train) {
        const t = times[i]!;
        assert.ok(t + horizon <= start || t >= end, 'overlap');
        if (t >= end) { assert.ok(future); assert.ok(t >= end + embargo, 'embargo'); }
      }
    }
    return splits;
  };
  const wf = check(false);
  assert.equal(wf.length, 5); // the first block has no past to train on
  assert.equal(wf[0]!.test.length, 20);
  // first fold's test starts at t = 140; cases at t ≤ 110 are resolved before it: 16 of them
  assert.equal(wf[0]!.train.length, 16);
  const kf = check(true);
  assert.equal(kf.length, 6);
  // first block: test t = 0..133, window ends 163, embargo to 177 → training starts at t = 182: 120 − 26 = 94 cases
  assert.equal(kf[0]!.train.length, 94);
  assert.equal(purgedWalkForward(times, horizon, { folds: 6, minTrain: 50 }).length, 3);
});

test('coverage report: a calibrated band passes, a too-narrow band fails every check', () => {
  const rng = new Rng('cov');
  const run = (sd: number) => coverageReport(Array.from({ length: 400 }, () => {
    const mu = 1000 * rng.next();
    return { quantiles: normalQuantiles(mu, 100 * sd), outcome: mu + 100 * rng.normal() };
  }));
  const good = run(1), narrow = run(0.6);
  console.log(`coverage80 true ${good.coverage80}, narrow ${narrow.coverage80}`);
  near(good.coverage80, 0.8, 0.06);
  assert.ok(good.kupiec.pValue > 0.01 && good.pitChi2!.pValue > 0.01);
  assert.ok(narrow.coverage80 < 0.65 && narrow.kupiec.pValue < 1e-6 && narrow.pitChi2!.pValue < 1e-6 && narrow.christoffersen.pCc < 1e-6);
  const bands = coverageReport([{ p10: 0, p90: 1, outcome: 0.5 }, { p10: 0, p90: 1, outcome: 2 }]);
  assert.equal(bands.coverage80, 0.5);
  assert.equal(bands.pitChi2, null);
});
