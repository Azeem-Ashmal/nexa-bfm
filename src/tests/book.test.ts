/**
 * The book-level models against known truth: the t copula against the Gaussian one and against its own
 * closed forms, rank measures against their textbook values, and the network models against hand-worked cases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portfolioRisk, type BookLoan } from '../engine/portfolio.js';
import { copulaTailDependence, jointDefaultChance, kendallTau, portfolioRiskT, tailDependence, tCdf, tInv } from '../engine/dependence.js';
import { debtRank, eisenbergNoe, payerShock, type ContagionBook } from '../engine/contagion.js';
import { Rng } from '../engine/rng.js';

const near = (a: number, b: number, tol: number, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} vs ${b} (tol ${tol})`);

/** 60 borrowers in 4 industries, PDs 2%, 5% and 10%, unequal sizes. */
function testBook(): BookLoan[] {
  const pds = [0.02, 0.05, 0.1];
  return Array.from({ length: 60 }, (_, i) => ({
    id: `L${i}`, industry: ['trade', 'construction', 'food', 'services'][i % 4]!,
    exposure: 200_000 + 50_000 * (i % 7), lgd: 0.45, pd12m: pds[i % 3]!,
  }));
}

test('Student t: distribution function and inverse agree with known values', () => {
  near(tCdf(0, 4), 0.5, 1e-12);
  // t_1 is Cauchy: F(1) = 3/4; t_2 has F(t) = 1/2 + t/(2√(2+t²))
  near(tCdf(1, 1), 0.75, 1e-10);
  near(tCdf(-2, 2), 0.5 - 2 / (2 * Math.sqrt(6)), 1e-10);
  near(tInv(0.975, 4), 2.776445, 1e-5, 't_4 97.5%'); // tables: 2.7764
  near(tInv(0.01, 4), -3.746947, 1e-5, 't_4 1%');
  for (const p of [1e-5, 0.02, 0.3]) near(tCdf(tInv(p, 4.5), 4.5), p, p * 1e-8, 'round trip');
});

test('t copula: ν = 10⁶ reproduces the Gaussian book; ν = 4 keeps each PD but fattens the tail', () => {
  const book = testBook();
  const S = 60_000;
  const gauss = portfolioRisk(book, { scenarios: S, seed: 'book' });
  const nearGauss = portfolioRiskT(book, { scenarios: S, seed: 'book', nu: 1e6 });
  const rel999 = nearGauss.var999 / gauss.var999 - 1;
  console.log(`  Gaussian VaR99.9 ${gauss.var999}, t(1e6) VaR99.9 ${nearGauss.var999} (${(rel999 * 100).toFixed(2)}%)`);
  assert.ok(Math.abs(rel999) < 0.03, `${rel999}`);
  assert.equal(nearGauss.expectedLoss, gauss.expectedLoss);

  const t4 = portfolioRiskT(book, { scenarios: S, seed: 'book', nu: 4 });
  // each loan's own simulated default rate still matches its PD (binomial SE at 2% and 60k years: 2.9% relative)
  let worst = 0;
  for (const r of t4.defaultRates) worst = Math.max(worst, Math.abs(r.simulated / r.pd - 1));
  console.log(`  t(4): worst per-loan |simulated/PD − 1| = ${(worst * 100).toFixed(1)}%`);
  assert.ok(worst < 0.1, `${worst}`);
  const rVar = t4.var999 / gauss.var999, rEs = t4.es99 / gauss.es99;
  console.log(`  t(4)/Gaussian: VaR99.9 ${t4.var999}/${gauss.var999} = ${rVar.toFixed(2)}×, ES99 ${t4.es99}/${gauss.es99} = ${rEs.toFixed(2)}×, capital ${t4.economicCapital}/${gauss.economicCapital}`);
  assert.ok(rVar > 1.1, `${rVar}`);
  assert.ok(rEs > 1.1, `${rEs}`);
  assert.equal(t4.expectedLoss, gauss.expectedLoss); // same PDs, same expected loss: only the tail moved
  near(t4.contributions.reduce((a, c) => a + c.shareOfCapital, 0), 1, 0.01, 'capital shares');
});

/** n pairs from a Gaussian (nu undefined) or t copula with correlation rho. Ranks only, so the margins do not matter. */
function pairs(n: number, rho: number, nu: number | undefined, seed: string): [Float64Array, Float64Array] {
  const r = new Rng(seed);
  const x = new Float64Array(n), y = new Float64Array(n);
  const s = Math.sqrt(1 - rho * rho);
  for (let i = 0; i < n; i++) {
    const z1 = r.normal(), z2 = rho * z1 + s * r.normal();
    const k = nu ? Math.sqrt(nu / (2 * r.gamma(nu / 2))) : 1;
    x[i] = z1 * k; y[i] = z2 * k;
  }
  return [x, y];
}

test('tail dependence: t pairs keep joint extremes near the closed form, Gaussian pairs lose them', () => {
  const lam = copulaTailDependence(0.5, 't', 4);
  // 2·t_5(−√(5·0.5/1.5)) = 2·t_5(−1.291) ≈ 0.25
  near(lam, 0.25, 0.01, 'closed form');
  assert.equal(copulaTailDependence(0.5, 'gaussian'), 0);
  const [tx, ty] = pairs(60_000, 0.5, 4, 'tail-t');
  const [gx, gy] = pairs(60_000, 0.5, undefined, 'tail-g');
  const et = tailDependence(tx, ty, 0.02), eg = tailDependence(gx, gy, 0.02);
  const et5 = tailDependence(tx, ty, 0.005), eg5 = tailDependence(gx, gy, 0.005);
  console.log(`  λ_L closed form ${lam.toFixed(3)}; t: u=2% ${et.lower.toFixed(3)} (n=${et.inLowerTail}), u=0.5% ${et5.lower.toFixed(3)}; Gaussian: u=2% ${eg.lower.toFixed(3)}, u=0.5% ${eg5.lower.toFixed(3)}`);
  near(et.lower, lam, 0.07, 't empirical λ at 2%');
  // the Gaussian's joint-extreme rate falls away as u shrinks; the t's stays near its limit
  assert.ok(eg5.lower < 0.6 * et5.lower, `${eg5.lower} vs ${et5.lower}`);
  assert.ok(eg.lower < et.lower, `${eg.lower} vs ${et.lower}`);
});

test('Kendall tau of a Gaussian copula is (2/π)·asin(ρ)', () => {
  for (const rho of [0.3, 0.7]) {
    const [x, y] = pairs(2000, rho, undefined, `tau-${rho}`);
    const tau = kendallTau(x, y), truth = (2 / Math.PI) * Math.asin(rho);
    console.log(`  ρ=${rho}: τ ${tau.toFixed(4)} vs ${truth.toFixed(4)}`);
    near(tau, truth, 0.03, `tau rho=${rho}`);
  }
  // also for a t copula (elliptical): same formula
  const [x, y] = pairs(2000, 0.5, 4, 'tau-t');
  near(kendallTau(x, y), (2 / Math.PI) * Math.asin(0.5), 0.03, 'tau t');
});

test('joint default chance: orthant formula, independence, and the t copula\'s joint bad years', () => {
  // P(X<0, Y<0) = 1/4 + asin(ρ)/(2π) for any elliptical copula, Gaussian or t
  const orth = 0.25 + Math.asin(0.4) / (2 * Math.PI);
  near(jointDefaultChance(0.5, 0.5, 0.4, 'gaussian'), orth, 1e-6, 'gaussian orthant');
  near(jointDefaultChance(0.5, 0.5, 0.4, 't', 4), orth, 1e-5, 't orthant');
  near(jointDefaultChance(0.03, 0.05, 0, 'gaussian'), 0.0015, 1e-8, 'independent');
  const g = jointDefaultChance(0.02, 0.02, 0.15, 'gaussian'), t = jointDefaultChance(0.02, 0.02, 0.15, 't', 4);
  const t0 = jointDefaultChance(0.02, 0.02, 0, 't', 4);
  console.log(`  PD 2% each, ρ 0.15: Gaussian ${g.toExponential(3)}, t(4) ${t.toExponential(3)} (${(t / g).toFixed(2)}×); t(4) at ρ=0: ${t0.toExponential(3)} vs independent 4.000e-4`);
  assert.ok(t > 1.5 * g);
  assert.ok(t0 > 0.0004 * 1.5); // even uncorrelated, a t copula's shared bad years make joint defaults likelier
});

test('Eisenberg–Noe: a hand-worked three-firm cascade, and full payment when nobody fails', () => {
  // A owes B 10 and C 10 (20); B owes C 10 and A 5 (15); C owes A 10 (10). Outside assets A 4, B 5.2, C 1.
  // Round 1, everyone paying in full: A has 4 + 5 + 10 = 19 < 20 -> A fails. B has 5.2 + 10 = 15.2 >= 15. C has 21.
  //   With only A failing, A pays all it has: p_A = 4 + 5 + 10 = 19.
  // Round 2: B receives half of 19 = 9.5, has 5.2 + 9.5 = 14.7 < 15 -> B fails because A paid less.
  //   Solve p_A = 4 + (5/15)·p_B + 10 and p_B = 5.2 + 0.5·p_A:
  //   p_A = 14 + (5.2 + 0.5·p_A)/3  ->  (5/6)·p_A = 15.7333  ->  p_A = 18.88, p_B = 5.2 + 9.44 = 14.64.
  //   C has 1 + 9.44 + (10/15)·14.64 = 20.2 >= 10, pays in full.
  // Round 3: nobody new. Clearing vector (18.88, 14.64, 10).
  const L = [[0, 10, 10], [5, 0, 10], [10, 0, 0]];
  const r = eisenbergNoe(L, [4, 5.2, 1]);
  near(r.payments[0]!, 18.88, 1e-9, 'A'); near(r.payments[1]!, 14.64, 1e-9, 'B'); near(r.payments[2]!, 10, 1e-9, 'C');
  assert.deepEqual(r.defaulted, [true, true, false]);
  assert.deepEqual(r.defaultRound, [1, 2, null]);
  near(r.equity[2]!, 10.2, 1e-9, 'C equity');
  console.log(`  clearing ${r.payments.map((x) => x.toFixed(2)).join(', ')}; rounds ${r.defaultRound.join(', ')}`);
  const ok = eisenbergNoe(L, [10, 10, 10]);
  assert.deepEqual(ok.payments, [20, 15, 10]);
  assert.deepEqual(ok.defaulted, [false, false, false]);
});

test('DebtRank: a three-node chain spreads hand-computed distress; an isolated node spreads nothing', () => {
  // exposure[i][j]: what i loses if j fails. 1 holds 5 on 0 (capital 10): W = 0.5. 2 holds 8 on 1 (capital 10): W = 0.8.
  // Shock 0 to h = 0.6. Step 1: h1 = 0.5·0.6 = 0.3. Step 2: h2 = 0.8·0.3 = 0.24. Then everyone is inactive.
  // Equal capital, so each node weighs 1/3: total loss (0.6 + 0.3 + 0.24)/3 = 0.38, of which the network added 0.18.
  const E = [[0, 0, 0, 0], [5, 0, 0, 0], [0, 8, 0, 0], [0, 0, 0, 0]];
  const r = debtRank(E.slice(0, 3).map((row) => row.slice(0, 3)), [10, 10, 10], { 0: 0.6 });
  near(r.h[0]!, 0.6, 1e-12); near(r.h[1]!, 0.3, 1e-12); near(r.h[2]!, 0.24, 1e-12);
  near(r.totalLoss, 0.38, 1e-12); near(r.debtRank, 0.18, 1e-12);
  console.log(`  h = ${r.h.join(', ')}; total ${r.totalLoss.toFixed(3)}, DebtRank ${r.debtRank.toFixed(3)}`);
  // a cycle does not echo: 0 and 1 fully exposed to each other, shock 0 by 0.5. Step 1: 1 gets 0.5, 0 goes inactive.
  // Step 2: 1 passes its 0.5 back, so 0 ends at 1, but 0 is inactive and passes nothing on again, so 1 stays at 0.5
  // (a plain feedback model would drive both to 1).
  const cyc = debtRank([[0, 10], [10, 0]], [10, 10], { 0: 0.5 });
  assert.deepEqual(cyc.h, [1, 0.5]);
  const iso = debtRank(E, [10, 10, 10, 10], { 3: 1 });
  assert.deepEqual(iso.h, [0, 0, 0, 1]);
  assert.equal(iso.debtRank, 0);
});

test('payer shock: the more dependent borrower ranks first, and the hit passes on to its own suppliers', () => {
  const book: ContagionBook = {
    counterparties: [{ id: 'X', name: 'Ministry X', kind: 'government' }],
    borrowers: [
      { id: 'A', cashBuffer: 300_000, monthlyIn: 500_000, monthlyOut: 480_000, pd12m: 0.03, ead: 1_000_000, lgd: 0.45 },
      { id: 'B', cashBuffer: 300_000, monthlyIn: 500_000, monthlyOut: 480_000, pd12m: 0.03, ead: 1_000_000, lgd: 0.45 },
      // C sells to A (A is 50% of C's money in) and is owed money by A, but has no link to X
      { id: 'C', cashBuffer: 200_000, monthlyIn: 200_000, monthlyOut: 190_000, pd12m: 0.03, ead: 500_000, lgd: 0.45 },
      { id: 'D', cashBuffer: 100_000, monthlyIn: 100_000, pd12m: 0.03, ead: 400_000, lgd: 0.45 },
    ],
    payers: [
      { borrower: 'A', counterparty: 'X', share: 0.4 },
      { borrower: 'B', counterparty: 'X', share: 0.05 },
      { borrower: 'C', counterparty: 'A', share: 0.5 },
    ],
    debts: [{ borrower: 'A', creditor: 'C', amount: 150_000 }],
  };
  // a monotone stand-in for the engine's simulation: PD rises with the sales fall
  const pdAfter = (id: string, fall: number) => Math.min(1, 0.03 + 0.8 * fall);
  const r = payerShock(book, 'Ministry X', 1, { pdAfter });
  console.log(`  ${r.hit.map((h) => `${h.id} [${h.channel}] dep ${h.dependence} PD ${h.pd}→${h.pdStressed} months ${h.monthsOfBuffer} ΔEL ${h.extraExpectedLoss}`).join(' | ')}; total ΔEL ${r.extraExpectedLoss}, knock-on ${r.knockOnExpectedLoss}`);
  assert.equal(r.hit[0]!.id, 'A');
  const a = r.hit.find((h) => h.id === 'A')!, b = r.hit.find((h) => h.id === 'B')!, c = r.hit.find((h) => h.id === 'C');
  assert.ok(a.pdStressed > b.pdStressed);
  near(a.pdDirect, 0.03 + 0.8 * 0.4, 1e-9, 'A direct PD');
  near(b.pdDirect, 0.03 + 0.8 * 0.05, 1e-9, 'B direct PD');
  assert.equal(a.monthlyLoss, 200_000);
  near(a.monthsOfBuffer!, 300_000 / 180_000, 0.05, 'A months');
  // C never deals with X, yet its PD rises through A: the second round only a bank sees
  assert.ok(c && c.channel === 'knock-on' && c.pdStressed > 0.03, JSON.stringify(c));
  assert.ok(r.knockOnExpectedLoss > 0);
  assert.equal(r.hit.find((h) => h.id === 'D'), undefined);
  // extra EL is the sum of the parts
  near(r.extraExpectedLoss, r.hit.reduce((s, h) => s + h.extraExpectedLoss, 0), 2, 'sum');
  // a smaller cut hurts less
  assert.ok(payerShock(book, 'X', 0.3, { pdAfter }).extraExpectedLoss < r.extraExpectedLoss);
});
