/** Extreme value theory: every check is against a distribution whose true tail we know. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Rng } from '../engine/rng.js';
import { fitGpd, gpdQuantileExcess, lognormalTail, pooledPot, potTail, returnLevel, sampleGpd } from '../engine/evt.js';

const draws = (n: number, f: () => number) => Array.from({ length: n }, f);
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = (s.length - 1) / 2; return (s[Math.floor(m)]! + s[Math.ceil(m)]!) / 2; };
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

test('GPD fit recovers a known shape and scale (xi = 0.3, sigma = 1, 2,000 draws, several seeds)', (t) => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const rng = new Rng(seed);
    const fit = fitGpd(draws(2000, () => sampleGpd(rng, 0.3, 1)))!;
    t.diagnostic(`seed ${seed}: xi ${fit.xi.toFixed(3)} (se ${fit.se?.xi.toFixed(3)}, ${fit.seMethod}), sigma ${fit.sigma.toFixed(3)}, PWM start xi ${fit.start.xi.toFixed(3)}`);
    assert.ok(Math.abs(fit.xi - 0.3) < 0.1, `seed ${seed}: xi ${fit.xi}`);
    assert.ok(Math.abs(fit.sigma - 1) < 0.15, `seed ${seed}: sigma ${fit.sigma}`);
    assert.equal(fit.seMethod, 'observed');
    // the reported standard error should match the textbook (1 + xi) / sqrt(n) roughly
    assert.ok(Math.abs(fit.se!.xi / (1.3 / Math.sqrt(2000)) - 1) < 0.25, `se ${fit.se!.xi}`);
  }
});

test('too few excesses: no fit rather than a noisy one', () => {
  assert.equal(fitGpd([1, 2, 3, 4, 5, 6, 7, 8, 9]), null);
  assert.equal(potTail([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), null);
});

test('exponential truth (xi = 0): fitted shape near zero', (t) => {
  const errs: number[] = [];
  for (const seed of [11, 12, 13, 14, 15]) {
    const rng = new Rng(seed);
    const fit = fitGpd(draws(2000, () => -2 * Math.log(1 - rng.next())))!;
    errs.push(fit.xi);
    assert.ok(Math.abs(fit.xi) < 0.06, `seed ${seed}: xi ${fit.xi}`);
    assert.ok(Math.abs(fit.sigma / 2 - 1) < 0.1, `seed ${seed}: sigma ${fit.sigma}`);
  }
  t.diagnostic(`fitted xi over 5 seeds: ${errs.map((x) => x.toFixed(3)).join(', ')}`);
});

test('tail functions agree with each other and with the GPD formula', () => {
  const rng = new Rng('consistency');
  const tail = potTail(draws(1000, () => 5 + sampleGpd(rng, 0.25, 2)))!;
  assert.ok(Math.abs(tail.zeta - 0.1) < 0.01);
  for (const p of [0.95, 0.99, 0.999]) {
    const x = tail.quantile(p);
    assert.ok(Math.abs(tail.exceedProb(x) - (1 - p)) < 1e-9, `p ${p}`);
  }
  const rl = returnLevel(tail, 10, 20); // 10 events a year, 1-in-20 years: P = 1/200 per event
  assert.ok(Math.abs(rl.level - tail.quantile(1 - 1 / 200)) < 1e-9);
  assert.ok(rl.ci && rl.ci.lower < rl.level && rl.level < rl.ci.upper);
  assert.ok(Math.abs(gpdQuantileExcess(0.5, 0, 1) - Math.log(2)) < 1e-12);
});

/**
 * One-off bills that are truly Pareto (alpha = 2.5, so xi = 0.4): 200 lumps at 20 a year (10 years of
 * history), the 1-in-20-year bill is the 1-in-400 lump. True value: 400^(1/2.5) = 10.99 times the minimum.
 */
test('Pareto bills: the 1-in-20-year bill from POT is far closer to the truth than the lognormal fit', (t) => {
  const alpha = 2.5, perYear = 20, years = 20;
  const truth = (perYear * years) ** (1 / alpha);
  const potErr: number[] = [], lnErr: number[] = [], potLog: number[] = [], lnLog: number[] = [], potCover: boolean[] = [];
  for (let seed = 0; seed < 50; seed++) {
    const rng = new Rng(1000 + seed);
    const lumps = draws(200, () => (1 - rng.next()) ** (-1 / alpha));
    const pot = returnLevel(potTail(lumps)!, perYear, years);
    const ln = lognormalTail(lumps)!.returnLevel(perYear, years);
    potErr.push(Math.abs(pot.level / truth - 1));
    lnErr.push(Math.abs(ln.level / truth - 1));
    potLog.push(Math.log(pot.level / truth));
    lnLog.push(Math.log(ln.level / truth));
    potCover.push(!!pot.ci && pot.ci.lower <= truth && truth <= pot.ci.upper);
  }
  const closer = potErr.filter((e, i) => e < lnErr[i]!).length;
  const msg = `true 1-in-20 ${truth.toFixed(2)}; mean |relative error| POT ${pct(avg(potErr))} vs lognormal ${pct(avg(lnErr))}; `
    + `median POT ${pct(median(potErr))} vs lognormal ${pct(median(lnErr))}; typical level vs truth POT x${Math.exp(avg(potLog)).toFixed(2)}, `
    + `lognormal x${Math.exp(avg(lnLog)).toFixed(2)}; POT closer in ${closer}/50 seeds; POT 90% interval covers truth in ${potCover.filter(Boolean).length}/50`;
  t.diagnostic(msg);
  assert.ok(avg(potErr) < avg(lnErr), msg);
  assert.ok(median(potErr) < 0.7 * median(lnErr), msg);
  assert.ok(closer >= 35, msg);
  // the lognormal's failure is one-sided: it understates the big bill, which is the dangerous direction
  assert.ok(Math.exp(avg(lnLog)) < 0.6 && Math.abs(avg(potLog)) < 0.2, msg);
});

/** The honest counter-check: when the truth IS lognormal, POT should not cost much. */
test('lognormal bills: POT pays a bounded price (about 3x the relative error) when the lognormal is the true model', (t) => {
  const mu = 0, s = 1, perYear = 20, years = 20;
  const truth = Math.exp(mu + s * 2.807033768343811); // z at 1 - 1/400
  const potErr: number[] = [], lnErr: number[] = [];
  for (let seed = 0; seed < 50; seed++) {
    const rng = new Rng(5000 + seed);
    const lumps = draws(200, () => Math.exp(mu + s * rng.normal()));
    potErr.push(Math.abs(returnLevel(potTail(lumps)!, perYear, years).level / truth - 1));
    lnErr.push(Math.abs(lognormalTail(lumps)!.returnLevel(perYear, years).level / truth - 1));
  }
  const ratio = avg(potErr) / avg(lnErr);
  const msg = `true ${truth.toFixed(2)}; mean |relative error| POT ${pct(avg(potErr))} vs lognormal ${pct(avg(lnErr))}; ratio ${ratio.toFixed(2)}`;
  t.diagnostic(msg);
  // POT throws away 90% of the data, so it is noisier here; the price is bounded and it does not run away high
  assert.ok(ratio < 3.5 && avg(potErr) < 0.45, msg);
});

/** 8 businesses, 25 lumps each, same shape xi = 0.35 but scales from 1 to 50: pooling finds the shape better. */
test('industry pooling: shared shape is closer to the truth than the average single-business fit', (t) => {
  const xi = 0.35;
  const scales = [1, 2, 3, 5, 8, 13, 25, 50];
  const pooledErr: number[] = [], singleErr: number[] = [];
  for (let seed = 0; seed < 20; seed++) {
    const rng = new Rng(9000 + seed);
    const groups = scales.map((sc) => draws(25, () => sampleGpd(rng, xi, sc)));
    // lumps here are already excesses over the lump threshold, so the pooled threshold is 0
    const pooled = pooledPot(groups, { threshold: 0 })!;
    pooledErr.push(Math.abs(pooled.fit.xi - xi));
    const per = groups.map((g) => fitGpd(g)!);
    singleErr.push(avg(per.map((f) => Math.abs(f.xi - xi))));
    // each business gets the shared shape back in its own units
    assert.equal(pooled.tails[7]!.fit.xi, pooled.fit.xi);
    assert.ok(Math.abs(pooled.tails[7]!.fit.sigma / pooled.tails[0]!.fit.sigma / (pooled.scales[7]! / pooled.scales[0]!) - 1) < 1e-12);
  }
  const msg = `mean |xi error| pooled ${avg(pooledErr).toFixed(3)} vs single business ${avg(singleErr).toFixed(3)} (20 seeds)`;
  t.diagnostic(msg);
  assert.ok(avg(pooledErr) < avg(singleErr), msg);
  assert.ok(avg(pooledErr) < 0.7 * avg(singleErr), msg);
});
