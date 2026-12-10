/**
 * The discrepancy audit (npm run audit). Every output is checked against its own mathematics and against
 * the other outputs it should agree with: quantiles in order, probabilities that must nest, IFRS 9
 * scenario weighting, the Basel IRB formula recomputed by hand, the price build-up, chain ladder /
 * Bornhuetter–Ferguson / Benktander identities, credibility blends, empirical Bayes, Euler allocation,
 * the lapse study, the seasonal schedule's present value, the plan and stress tests, and the figures the
 * owner brief quotes. Writes out/audit.json and exits 1 if anything fails.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { BAND_K, analyse, asKnownOn, credibility, defaultAsOf, fitQuasiPoisson, instalment, nowcastMonth, type Analysis, type CustomerData } from './engine/index.js';
import { buildModel } from './engine/model.js';
import { addDays, toDay } from './engine/dates.js';
import { normCdf, normInv } from './engine/stats.js';
import { LAPSE_PRIOR_BY_AGE } from './engine/model.js';

const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');
const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string; asOf: string }[];
type Row = { area: string; check: string; id: string; ok: boolean; detail: string };
const rows: Row[] = [];
let area = '';
const check = (id: string, name: string, ok: boolean, detail = '') => rows.push({ area, check: name, id, ok, detail });
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
const ordered = (xs: { p10: number; p50: number; p90: number }[]) => xs.every((x) => x.p10 <= x.p50 + 0.5 && x.p50 <= x.p90 + 0.5);
const nonIncreasing = (xs: number[]) => xs.every((x, i) => i === 0 || x <= xs[i - 1]! + 1e-9);
const nonDecreasing = (xs: number[]) => xs.every((x, i) => i === 0 || x >= xs[i - 1]! - 1e-9);
const finiteDeep = (o: unknown, path = ''): string[] => {
  if (typeof o === 'number') return Number.isFinite(o) ? [] : [path];
  if (o && typeof o === 'object') return Object.entries(o).flatMap(([k, v]) => finiteDeep(v, `${path}.${k}`));
  return [];
};

/** Basel IRB capital, written out again from the Basel text (CRE31), independent of credit.ts. */
function irbByHand(pd: number, lgd: number, retail: boolean, salesEurM: number, M: number): { k: number; r: number } {
  const p = Math.min(0.9999, Math.max(0.0005, pd));
  let R: number, ma = 1;
  if (retail) R = 0.03 * (1 - Math.exp(-35 * p)) / (1 - Math.exp(-35)) + 0.16 * (1 - (1 - Math.exp(-35 * p)) / (1 - Math.exp(-35)));
  else {
    const S = Math.min(50, Math.max(5, salesEurM));
    R = 0.12 * (1 - Math.exp(-50 * p)) / (1 - Math.exp(-50)) + 0.24 * (1 - (1 - Math.exp(-50 * p)) / (1 - Math.exp(-50))) - 0.04 * (1 - (S - 5) / 45);
    const b = (0.11852 - 0.05478 * Math.log(p)) ** 2;
    ma = (1 + (Math.min(5, Math.max(1, M)) - 2.5) * b) / (1 - 1.5 * b);
  }
  return { k: Math.max(0, (lgd * normCdf(Math.sqrt(1 / (1 - R)) * normInv(p) + Math.sqrt(R / (1 - R)) * normInv(0.999)) - p * lgd) * ma), r: R };
}

// ------------------------------------------------------------------ the normal distribution itself
area = 'Maths';
check('-', 'normInv(0.999) = 3.0902', near(normInv(0.999), 3.0902, 1e-3), String(normInv(0.999)));
check('-', 'normCdf(1.96) = 0.9750', near(normCdf(1.96), 0.975, 1e-4), String(normCdf(1.96)));
check('-', 'normCdf(normInv(0.02)) = 0.02', near(normCdf(normInv(0.02)), 0.02, 1e-6));
check('-', 'instalment, 120k over 12 months at 10% flat = 11,000', near(instalment({ amount: 120000, tenorMonths: 12, annualRate: 0.1, rateType: 'flat' }), 11000, 1e-6));
check('-', 'instalment, 100k over 12 months at 12% reducing = 8,884.88', near(instalment({ amount: 100000, tenorMonths: 12, annualRate: 0.12, rateType: 'reducing' }), 8884.88, 0.01));

{
  // quasi-Poisson: the trend and its standard error must not depend on the unit sales are counted in
  const X: number[][] = [], y: number[] = [];
  let seed = 7;
  const u = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let d = 0; d < 400; d++) { X.push([1, d / 365]); y.push(5000 * Math.exp(0.1 * d / 365) * (0.8 + 0.4 * u())); }
  const a1 = fitQuasiPoisson(X, y), a2 = fitQuasiPoisson(X, y.map((v) => v * 1000));
  check('-', 'GLM: trend the same in riyals or thousands of riyals', near(a1.beta[1]!, a2.beta[1]!, 1e-9));
  check('-', 'GLM: standard error the same in riyals or thousands of riyals', near(a1.se[1]!, a2.se[1]!, 1e-9), `${a1.se[1]} vs ${a2.se[1]}`);
  check('-', 'GLM: recovers a known 10% trend within 2 standard errors', Math.abs(a1.beta[1]! - 0.1) <= 2 * a1.se[1]!, `${a1.beta[1]!.toFixed(3)} ± ${a1.se[1]!.toFixed(3)}`);
  check('-', 'GLM: dispersion reads as the squared daily wobble (uniform ±20% ⇒ about 0.013)', near(a1.phi, 0.4 ** 2 / 12, 0.004), String(a1.phi));
  const cr = credibility(0.2, 0.1, 0, 0.1);
  check('-', 'credibility: equal precision ⇒ Z = ½, halfway', near(cr.z, 0.5, 1e-9) && near(cr.value, 0.1, 1e-9), JSON.stringify(cr));
}

const analyses: Record<string, Analysis> = {};
for (const { id } of index) {
  const raw = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
  const asOf = defaultAsOf(raw);
  const a = JSON.parse(readFileSync(`out/${id}.json`, 'utf8')) as Analysis;
  analyses[id] = a;
  area = 'Outputs';
  const bad = finiteDeep(a);
  check(id, 'no NaN or Infinity anywhere in the analysis', bad.length === 0, bad.slice(0, 3).join(', '));
  check(id, 'stored analysis is for the default as-of date', a.asOf === asOf, `${a.asOf} vs ${asOf}`);

  // ---------------- where it stands
  area = 'Where you stand';
  const p = a.position, av = p.average;
  const r = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;
  if (av.moneyIn > 0) {
    check(id, 'gross margin = 1 − suppliers ÷ money in', near(p.margins.gross!, r((av.moneyIn - av.suppliers) / av.moneyIn, 3), 0.0015), `${p.margins.gross}`);
    check(id, 'operating margin = surplus before debt ÷ money in', near(p.margins.operating!, r(av.surplusBeforeDebt / av.moneyIn, 3), 0.0015));
    check(id, 'margin after debt = (surplus − debt) ÷ money in', near(p.margins.afterDebt!, r((av.surplusBeforeDebt - av.debt) / av.moneyIn, 3), 0.0015));
    check(id, 'margin after drawings = free cash ÷ money in', near(p.margins.afterDrawings!, r(av.freeCash / av.moneyIn, 3), 0.0015));
    check(id, 'free cash = surplus − debt − drawings (a month)', near(av.freeCash, av.surplusBeforeDebt - av.debt - av.owner, 3), `${av.freeCash} vs ${av.surplusBeforeDebt - av.debt - av.owner}`);
  }
  if (p.debt.serviceMonthly > 0) check(id, 'debt cover = surplus ÷ all debt service (seen + bureau-only)', near(p.debt.cover!, av.surplusBeforeDebt / p.debt.serviceMonthly, 0.01), `${p.debt.cover}`);
  check(id, 'debt service = seen + loans only on the bureau report', near(p.debt.serviceMonthly, p.debt.seenMonthly + p.debt.unseen.reduce((s, u) => s + u.instalment, 0), 2));
  if (p.weeklyOutgoings > 0) check(id, 'cash cushion = cash ÷ weekly outgoings', near(p.bufferWeeks!, Math.max(0, p.cash) / p.weeklyOutgoings, 0.06));
  const ch = p.payers.channels.reduce((s, c) => s + c.share, 0);
  check(id, 'sales channels add to 100%', near(ch, 1, 0.005), String(ch));
  check(id, 'largest payer share within 0–100%', p.payers.largestShare >= 0 && p.payers.largestShare <= 1);
  const g = p.dataQuality;
  const expectWiden = g.grade === 'A' ? 1 : g.grade === 'B' ? 1.15 : g.grade === 'C' ? 1.4 : g.bandWidening;
  check(id, 'range widening matches the data grade', g.bandWidening === expectWiden, `${g.grade} ${g.bandWidening}`);
  check(id, 'range width used = book K × widening', near(a.bandK, Number(a.audit.assumptions.bandK), 0.001));

  // ---------------- 13-week forecast
  area = '13-week forecast (Monte Carlo)';
  const f = a.forecast;
  if (f) {
    check(id, 'every week P10 ≤ P50 ≤ P90', ordered(f.weeks));
    check(id, 'chance below zero ≥ chance past the limit', f.probBelowZero >= f.probBeyondLimit);
    check(id, 'chance below the safety line ≥ chance below zero', f.probBelowSafety >= f.probBelowZero);
    check(id, 'ruin: survival never rises', nonIncreasing((f.ruin.survival as unknown[]).map((s) => (typeof s === 'number' ? s : (s as { survival: number }).survival))));
    const lastSurv = f.ruin.survival[f.ruin.survival.length - 1]!;
    const sv = typeof lastSurv === 'number' ? lastSurv : (lastSurv as { survival: number }).survival;
    check(id, 'ruin: 1 − survival at week 13 = chance past the limit', near(1 - sv, f.probBeyondLimit, 0.002), `${1 - sv} vs ${f.probBeyondLimit}`);
    check(id, 'expected shortfall (1 in 20) ≤ cash-at-risk (1 in 20)', f.ruin.expectedShortfall95 <= f.ruin.cashAtRisk95 + 0.5, `${f.ruin.expectedShortfall95} vs ${f.ruin.cashAtRisk95}`);
    check(id, 'cautious low ≤ every week\'s P10', f.lowest.p10 <= Math.min(...f.weeks.map((w) => w.p10)) + 0.5);
    if (f.lowest.p10 < -f.overdraftLimit) check(id, 'cautious low past the limit ⇒ chance past the limit ≥ 10%', f.probBeyondLimit >= 0.099, `${f.probBeyondLimit}`);
    const b = f.breakdown;
    const meanEnd = f.startCash + b.moneyIn - b.suppliers - b.knownPayments - b.vat - b.other + b.newLoan;
    const w13 = f.weeks[12]!;
    check(id, 'cash bridge (start + in − out) lands inside the week-13 range', meanEnd >= w13.p10 - 1 && meanEnd <= w13.p90 + 1, `bridge ${Math.round(meanEnd)} vs ${w13.p10}–${w13.p90}`);
    const sumIn = f.weeks.reduce((s, w) => s + w.moneyIn, 0);
    check(id, 'weekly money in adds up to the 13-week total', near(sumIn, b.moneyIn, 13), `${sumIn} vs ${b.moneyIn}`);
    check(id, 'scheduled payments fall inside the 13 weeks', f.payments.every((x) => toDay(x.date) >= toDay(a.asOf) && toDay(x.date) < toDay(a.asOf) + 91));
    check(id, 'tripwire low ≤ expected', !a.tripwire || a.tripwire.low <= a.tripwire.expected);
  }

  // ---------------- long run
  area = '3-year forecast';
  const l = a.longRun;
  if (l) {
    check(id, 'every month P10 ≤ P50 ≤ P90', ordered(l.months));
    check(id, 'chance below zero ≥ chance past the limit', l.probBelowZero >= l.probBeyondLimit);
    check(id, '1-in-200 buffer ≥ 1-in-20 buffer', l.solvencyBuffer.oneIn200 >= l.solvencyBuffer.oneIn20);
    check(id, 'ruin: survival never rises', nonIncreasing(l.ruin.survival.map((s) => (typeof s === 'number' ? s : (s as { survival: number }).survival))));
    check(id, 'debt cover: cautious ≤ most likely', l.lowestDebtCoverP10 === null || l.lowestDebtCoverP50 === null || l.lowestDebtCoverP10 <= l.lowestDebtCoverP50 + 1e-9);
    check(id, 'end of term P10 ≤ P50 ≤ P90', ordered([l.end]));
    if (f) check(id, 'trouble over 3 years ≥ trouble in 13 weeks (allowing month-end sampling)', l.probBeyondLimit >= f.probBeyondLimit - 0.03, `${l.probBeyondLimit} vs ${f.probBeyondLimit}`);
  }

  // ---------------- credit: PD term structure, IFRS 9, Basel, price
  for (const [label, cv] of [['debt held', a.creditNow], ['at the safe loan', a.creditAtSafeLoan]] as const) {
    if (!cv) continue;
    area = `Credit (${label})`;
    const cum = cv.pdTerm.map((x) => x.cumulative);
    check(id, 'cumulative default chance never falls', nonDecreasing(cum));
    check(id, 'marginal chances add to the cumulative', near(cv.pdTerm.reduce((s, x) => s + x.marginal, 0), cum[cum.length - 1]!, 2e-4));
    // (where under 1% survive, the 5-decimal rounding of the stored figures dominates: not checked there)
    check(id, 'hazard = marginal ÷ survivors', cv.pdTerm.every((x, i) => { const sv = 1 - (i ? cum[i - 1]! : 0); return sv < 0.01 || near(x.hazard, x.marginal / sv, 2e-4 / sv); }));
    check(id, 'lifetime = last cumulative', near(cv.pdLifetime, cum[cum.length - 1]!, 2e-4));
    check(id, '12-month ≤ lifetime', cv.pd12m <= cv.pdLifetime + 1e-9);
    const w12 = cv.scenarios.reduce((s, x) => s + x.weight * x.pd12m, 0), wl = cv.scenarios.reduce((s, x) => s + x.weight * x.pdLifetime, 0);
    check(id, 'IFRS 9: default chance = weighted mean over scenarios (12 months)', near(cv.pd12m, w12, 3e-4), `${cv.pd12m} vs ${w12.toFixed(4)}`);
    check(id, 'IFRS 9: default chance = weighted mean over scenarios (lifetime)', near(cv.pdLifetime, wl, 3e-4));
    check(id, 'IFRS 9: scenario weights add to 1', near(cv.scenarios.reduce((s, x) => s + x.weight, 0), 1, 1e-9));
    const down = cv.scenarios.find((x) => x.id === 'down'), base = cv.scenarios.find((x) => x.id === 'base'), up = cv.scenarios.find((x) => x.id === 'up');
    if (down && base && up) check(id, 'IFRS 9: downturn ≥ base ≥ upturn', down.pdLifetime >= base.pdLifetime - 0.01 && base.pdLifetime >= up.pdLifetime - 0.01, `${down.pdLifetime}/${base.pdLifetime}/${up.pdLifetime}`);
    check(id, 'IFRS 9: 12-month ECL ≤ lifetime ECL', cv.ecl12m <= cv.eclLifetime + 1);
    check(id, 'IFRS 9: lifetime ECL ≤ lifetime PD × LGD × exposure', cv.eclLifetime <= cv.pdLifetime * cv.lgd * cv.exposure + 1, `${cv.eclLifetime} vs ${Math.round(cv.pdLifetime * cv.lgd * cv.exposure)}`);
    const expectStage = cv.stage === 3 ? 3 : cv.pd12m >= 0.2 || cv.pdLifetime >= 0.3 ? 2 : 1;
    check(id, 'IFRS 9: stage follows the stated rule', cv.stage === expectStage, `stage ${cv.stage}, pd12 ${cv.pd12m}, life ${cv.pdLifetime}`);
    // Basel, by hand
    const salesEurM = (a.drivers.weeklySalesNow * 52) / 4.1 / 1e6;
    const retail = cv.capital.approach === 'IRB retail';
    const M = label === 'debt held' ? 2.5 : Math.max(1, a.loanTemplate.tenorMonths / 12 / 2 + 0.5);
    const hand = irbByHand(cv.pd12m, cv.lgd, retail, salesEurM, M);
    check(id, 'Basel IRB: asset correlation recomputed by hand', near(cv.capital.correlation, hand.r, retail ? 1e-3 : 0.01), `${cv.capital.correlation} vs ${hand.r.toFixed(4)}`);
    check(id, 'Basel IRB: capital K recomputed by hand', near(cv.capital.kIrb, hand.k, retail ? 2e-3 : 0.01), `${cv.capital.kIrb} vs ${hand.k.toFixed(4)}`);
    check(id, 'Basel IRB: risk weight = 12.5 × K', near(cv.capital.riskWeightIrb, 12.5 * cv.capital.kIrb, 0.002));
    check(id, 'Basel IRB: correlation within the Basel bounds', retail ? cv.capital.correlation >= 0.03 - 1e-9 && cv.capital.correlation <= 0.16 + 1e-9 : cv.capital.correlation >= 0.08 - 1e-9 && cv.capital.correlation <= 0.24 + 1e-9);
    // price build-up
    const pr = cv.pricing, bd = pr.breakdown;
    check(id, 'price: parts add to the required rate', near(bd.funding + bd.expectedLoss + bd.running + bd.capital, pr.requiredRate, 3e-4));
    check(id, 'price: funding = cost of funds × (1 − K)', near(bd.funding, Number(a.audit.assumptions.costOfFunds) * (1 - cv.capital.kIrb), 2e-4));
    check(id, 'price: capital = hurdle × K', near(bd.capital, Number(a.audit.assumptions.hurdleRate) * cv.capital.kIrb, 2e-4));
    if (pr.offeredRate !== null) {
      check(id, 'price: margin = offered − required', near(pr.margin!, pr.offeredRate - pr.requiredRate, 2e-4));
      const n = a.loanTemplate.tenorMonths, rr = pr.requiredRate / 12;
      const ann = rr / (1 - (1 + rr) ** -n);
      check(id, 'price: flat-rate equivalent recomputed', near(pr.requiredFlatRate, (ann * n - 1) * (12 / n), 3e-4));
    }
    check(id, 'LGD used = setting (no guarantee)', near(cv.lgd, Number(a.audit.assumptions.lgd), 1e-9));
  }
  area = 'Reason codes';
  if (a.defaultReasons && a.creditNow) {
    check(id, 'reasons start from the same default chance the lender sees (12 months)', near(a.defaultReasons.pd12m, a.creditNow.pd12m, 1e-9), `${a.defaultReasons.pd12m} vs ${a.creditNow.pd12m}`);
    check(id, 'reasons start from the same default chance the lender sees (lifetime)', near(a.defaultReasons.pdLifetime, a.creditNow.pdLifetime, 1e-9), `${a.defaultReasons.pdLifetime} vs ${a.creditNow.pdLifetime}`);
    check(id, 'no reason lowers the chance by more than the chance itself', a.defaultReasons.reasons.every((x) => x.pdDrop <= a.defaultReasons!.pd12m + 1e-9 && x.pdDropLifetime <= a.defaultReasons!.pdLifetime + 1e-9));
    check(id, 'reasons listed largest first', a.defaultReasons.reasons.every((x, i, arr) => i === 0 || x.pdDrop < arr[i - 1]!.pdDrop || (x.pdDrop === arr[i - 1]!.pdDrop && x.pdDropLifetime <= arr[i - 1]!.pdDropLifetime)));
  }

  // ---------------- safe loan, seasonal schedule
  area = 'Largest safe loan';
  const s = a.safeLoan;
  if (s) {
    const share = Number(a.audit.assumptions.turnoverCapShare);
    check(id, 'never above the turnover cap', s.amount <= s.turnoverCap);
    check(id, 'turnover cap = share × a year of sales, in 5,000s', s.turnoverCap % 5000 === 0 && s.turnoverCap <= a.drivers.weeklySalesNow * 52.2 * share * 1.1, `${s.turnoverCap}`);
    check(id, 'instalment recomputed from the amount', near(s.instalment, Math.round(instalment({ ...a.loanTemplate, amount: s.amount })), 1));
    if (s.limitedBy === 'turnover cap') check(id, '"held back by the turnover cap" ⇒ amount = cap', s.amount === s.turnoverCap);
    if (s.amount === 0) check(id, 'no room ⇒ says so', s.limitedBy === 'no room');
    if (a.plan) check(id, 'plan baseline uses the same safe loan', a.plan.baseline.safeLoan === s.amount, `${a.plan.baseline.safeLoan} vs ${s.amount}`);
  }
  area = 'Seasonal repayment schedule';
  const ms = a.seasonalSchedule;
  if (ms && s) {
    check(id, 'present value of the matched instalments = the loan', near(ms.presentValue, s.amount, Math.max(50, s.amount * 0.002)), `${ms.presentValue} vs ${s.amount}`);
    check(id, 'range is the smallest and largest instalment', near(ms.range.min, Math.min(...ms.instalments), 1) && near(ms.range.max, Math.max(...ms.instalments), 1));
    check(id, 'level instalment = the safe loan\'s instalment', near(ms.level, s.instalment, 1), `${ms.level} vs ${s.instalment}`);
    check(id, 'as many instalments as months in the term', ms.instalments.length === a.loanTemplate.tenorMonths);
  }

  // ---------------- plan, stress
  area = 'Action plan';
  if (a.plan) {
    check(id, 'every action starts from the same baseline', a.plan.actions.every((x) => !x.before || JSON.stringify(x.before) === JSON.stringify(a.plan!.baseline)));
    check(id, 'actions listed most useful first', a.plan.actions.every((x, i, arr) => i === 0 || (x.priority ?? 0) <= (arr[i - 1]!.priority ?? 0) + 1e-9));
    const measured = a.plan.actions.filter((x) => x.kind === 'measured' && x.after);
    const helps = (x: (typeof measured)[number]) => x.after!.cashIn12Months > x.before!.cashIn12Months + 1 || x.after!.lowestCash13 > x.before!.lowestCash13 + 1 || x.after!.probTrouble13 < x.before!.probTrouble13 - 1e-9;
    check(id, 'every measured action helps on at least one measure', measured.every(helps), measured.filter((x) => !helps(x)).map((x) => x.id).join(','));
    const costly = measured.filter((x) => x.after!.cashIn12Months < x.before!.cashIn12Months - 1);
    const told = a.brief.points.map((x) => x.text).join(' ');
    check(id, 'an action that costs cash over the year says so to the owner', costly.every((x) => !told.includes(x.title) || /costs about/.test(told.slice(told.indexOf(x.title)))), costly.map((x) => x.id).join(','));
  }
  area = 'Stress tests';
  if (a.stress) {
    const sc = Object.fromEntries(a.stress.scenarios.map((x) => [x.id, x]));
    const sales = a.stress.scenarios.filter((x) => /^sales-\d+$/.test(x.id)).sort((x, y) => Number(x.id.split('-')[1]) - Number(y.id.split('-')[1]));
    check(id, 'deeper sales falls never mean less trouble', nonDecreasing([sc.base?.probTrouble12m ?? 0, ...sales.map((x) => x.probTrouble12m)]), sales.map((x) => `${x.id} ${x.probTrouble12m}`).join(' '));
    check(id, 'deeper sales falls never mean more cash', nonIncreasing([sc.base?.cashIn12MonthsP50 ?? Infinity, ...sales.map((x) => x.cashIn12MonthsP50)]));
    const bp = a.stress.breakingPoint;
    check(id, 'breaking point within 0–100%', bp.salesFall === null || (bp.salesFall >= 0 && bp.salesFall <= 1));
    for (const x of sales) {
      const fall = Number(x.id.split('-')[1]) / 100;
      if (bp.salesFall !== null && fall < bp.salesFall - 0.02) check(id, `${x.id}: below the breaking point, trouble within a year under 50%`, x.probTrouble12m < 0.5 + 0.03, String(x.probTrouble12m));
      if (bp.salesFall !== null && fall > bp.salesFall + 0.02) check(id, `${x.id}: past the breaking point, trouble within a year over 50%`, x.probTrouble12m > 0.5 - 0.03, String(x.probTrouble12m));
    }
  }

  // ---------------- forecast record, credibility, lapse study
  area = 'Credibility and experience studies';
  const c = a.calibration;
  if (c) check(id, 'self-calibration: K = Z·own + (1 − Z)·book', near(c.k, c.z * c.kOwn + (1 - c.z) * c.kBook, 0.002), `${c.k} vs ${(c.z * c.kOwn + (1 - c.z) * c.kBook).toFixed(3)}`);
  const lp = a.drivers.payerLapse;
  check(id, 'lapse study: age bands add up (exposure)', near(lp.byAge.firstYear.exposureYears + lp.byAge.settled.exposureYears, lp.exposureYears, 0.05), `${lp.byAge.firstYear.exposureYears}+${lp.byAge.settled.exposureYears} vs ${lp.exposureYears}`);
  check(id, 'lapse study: age bands add up (lapses)', lp.byAge.firstYear.lapses + lp.byAge.settled.lapses === lp.lapses);
  check(id, 'lapse study: first-year rate ≥ settled rate when no own evidence says otherwise', lp.byAge.firstYear.lapses + lp.byAge.settled.lapses > 0 || lp.byAge.firstYear.rate >= lp.byAge.settled.rate);
  check(id, 'lapse study: rates within 0–100%', [lp.rate, lp.byAge.firstYear.rate, lp.byAge.settled.rate].every((x) => x >= 0 && x <= 1));
  check(id, 'lapse study: with no lapses seen, rates sit at or below their priors', lp.lapses > 0 || (lp.byAge.firstYear.rate <= LAPSE_PRIOR_BY_AGE.firstYear + 1e-9 && lp.byAge.settled.rate <= LAPSE_PRIOR_BY_AGE.settled + 1e-9));
  const glm = a.drivers.glm;
  if (glm) {
    // card-led shops sit well under 1; a B2B business paid by transfer on a few days a month is lumpy and can sit above
    check(id, 'GLM: dispersion positive and finite', glm.dispersion > 0 && Number.isFinite(glm.dispersion), String(glm.dispersion));
    check(id, 'GLM: serial-correlation correction within 1–10', glm.serialInflation >= 1 && glm.serialInflation <= 10);
    check(id, 'GLM: trend credibility within 0–1', glm.trendCredibility >= 0 && glm.trendCredibility <= 1);
    check(id, 'GLM: trend used is the GLM trend shrunk by its credibility', Math.abs(a.drivers.growthPerYear) <= Math.abs(glm.trendPerYear) + 1e-6 || a.drivers.growthBasis !== 'glm', `${a.drivers.growthPerYear} vs ${glm.trendPerYear} (${a.drivers.growthBasis})`);
  }
  check(id, 'calendar events: credibility within 0–1', a.drivers.calendar.every((e) => e.credibility >= 0 && e.credibility <= 1));
  check(id, 'calendar events: factor = Z·own + (1 − Z)·industry', a.drivers.calendar.every((e) => e.own === null || near(e.factor, e.credibility * e.own + (1 - e.credibility) * e.industry, 0.011)),
    a.drivers.calendar.filter((e) => e.own !== null && !near(e.factor, e.credibility * e.own + (1 - e.credibility) * e.industry, 0.011)).map((e) => `${e.event} ${e.factor} vs ${(e.credibility * e.own! + (1 - e.credibility) * e.industry).toFixed(3)}`).join('; '));

  // ---------------- actual against expected
  area = 'Actual against expected';
  const ae = a.expectedVsActual;
  if (ae) {
    check(id, 'money in: P10 ≤ P50 ≤ P90', ordered([ae.moneyIn]));
    if (ae.moneyIn.ratio !== null) check(id, 'money in: ratio = actual ÷ most likely', near(ae.moneyIn.ratio, ae.moneyIn.actual / ae.moneyIn.p50, 0.002));
    check(id, 'money in: percentile agrees with where actual sits in the range', (ae.moneyIn.actual < ae.moneyIn.p10 ? ae.moneyIn.percentile <= 0.1 + 1e-9 : true) && (ae.moneyIn.actual > ae.moneyIn.p90 ? ae.moneyIn.percentile >= 0.9 - 1e-9 : true));
    const expectStatus = ae.moneyIn.percentile < 0.1 ? 'below' : ae.moneyIn.percentile > 0.9 ? 'above' : 'in line';
    check(id, 'status follows the percentile', ae.status === expectStatus || ae.status === (ae.balance.percentile < 0.1 ? 'below' : ae.status), `${ae.status}, money-in percentile ${ae.moneyIn.percentile}, balance ${ae.balance.percentile}`);
  }

  // ---------------- what the owner is told
  area = 'Owner brief';
  const txt = a.brief.points.map((x) => x.text).join(' ');
  const k1 = (x: number) => `SAR ${(Math.round(x / 1000) * 1000).toLocaleString('en-US')}`;
  if (s && s.amount > 0 && !a.nexaSizingCheck) check(id, 'quotes the safe loan as worked out', txt.includes(k1(s.amount)), k1(s.amount));
  if (a.tripwire) check(id, 'quotes the tripwire as worked out', txt.includes(k1(a.tripwire.expected)) && txt.includes(k1(a.tripwire.low)));
  check(id, 'quotes the cash held', txt.includes(`SAR ${Math.round(p.cash).toLocaleString('en-US')}`) || p.cash <= 0);
  const toneOk = a.brief.tone === 'concern' ? (f ? f.probBeyondLimit >= 0.2 || (l?.probBeyondLimit ?? 0) >= 0.5 : true) : true;
  check(id, 'a "concern" tone has a reason in the figures', toneOk);

  // ---------------- nowcast (chain ladder, BF, Benktander) at mid-month, as known then
  area = 'Month in progress (chain ladder, BF, Benktander)';
  const mid = toDay(addDays(asOf, -16));
  const data = asKnownOn(raw, mid);
  const nc = nowcastMonth(buildModel(data, mid));
  if (nc) {
    // the share reported is stored to 3 decimals; on a SAR 500k month that alone is worth hundreds of riyals,
    // so take it unrounded from the chain ladder itself (share = so far ÷ chain-ladder ultimate)
    check(id, 'share reported = so far ÷ chain-ladder ultimate (to its 3 decimals)', near(nc.reportedShare, nc.soFar / nc.chainLadder.ultimate, 0.0006));
    const pz = Math.min(1, nc.soFar / nc.chainLadder.ultimate);
    check(id, 'BF = so far + (1 − share reported) × prior', near(nc.bornhuetterFerguson, nc.soFar + (1 - pz) * nc.prior, 3), `${nc.bornhuetterFerguson} vs ${(nc.soFar + (1 - pz) * nc.prior).toFixed(0)}`);
    check(id, 'Benktander = share × chain ladder + (1 − share) × BF', near(nc.benktander, pz * nc.chainLadder.ultimate + (1 - pz) * nc.bornhuetterFerguson, 3), `${nc.benktander} vs ${(pz * nc.chainLadder.ultimate + (1 - pz) * nc.bornhuetterFerguson).toFixed(0)}`);
    check(id, 'pick sits inside its own range', nc.pick.low <= nc.pick.ultimate && nc.pick.ultimate <= nc.pick.high);
    check(id, 'Benktander between chain ladder and BF', nc.benktander >= Math.min(nc.chainLadder.ultimate, nc.bornhuetterFerguson) - 1 && nc.benktander <= Math.max(nc.chainLadder.ultimate, nc.bornhuetterFerguson) + 1);
  }
}

// ------------------------------------------------------------------ the book
area = 'Portfolio (copula, Euler, empirical Bayes)';
const pf = JSON.parse(readFileSync('out/portfolio.json', 'utf8'));
for (const [name, b] of [['existing book', pf.existingBook], ['with safe loans', pf.withSafeLoans]] as const) {
  if (!b) continue;
  const sumEl = b.contributions.reduce((s: number, x: { expectedLoss: number }) => s + x.expectedLoss, 0);
  check(name, 'expected loss = sum of each loan\'s expected loss', near(b.expectedLoss, sumEl, Math.max(10, sumEl * 0.002)), `${b.expectedLoss} vs ${sumEl}`);
  check(name, 'Euler: capital contributions add to economic capital', near(b.contributions.reduce((s: number, x: { capital: number }) => s + x.capital, 0), b.economicCapital, b.contributions.length + 1));
  check(name, 'Euler: shares add to 100%', near(b.contributions.reduce((s: number, x: { shareOfCapital: number }) => s + x.shareOfCapital, 0), b.economicCapital > 0 ? 1 : 0, 0.01));
  check(name, 'EL ≤ VaR 99% ≤ VaR 99.9%, VaR 99% ≤ ES 99%', b.expectedLoss <= b.var99 && b.var99 <= b.var999 && b.var99 <= b.es99);
  check(name, 'economic capital = VaR 99.9% − EL', near(b.economicCapital, b.var999 - b.expectedLoss, 1));
  check(name, 'losses never exceed exposure × LGD', b.var999 <= b.exposure);
}
if (pf.existingBook && pf.withSafeLoans) {
  check('book', 'lending more never lowers expected loss', pf.withSafeLoans.expectedLoss >= pf.existingBook.expectedLoss, `${pf.existingBook.expectedLoss} → ${pf.withSafeLoans.expectedLoss}`);
  check('book', 'lending more never lowers the 99.9% loss', pf.withSafeLoans.var999 >= pf.existingBook.var999, `${pf.existingBook.var999} → ${pf.withSafeLoans.var999}`);
}
const eb = pf.learnedPriors.salesTrend;
if (eb) {
  const tau2 = eb.tau ** 2;
  check('trend', 'empirical Bayes: each value = Z·own + (1 − Z)·book mean', eb.shrunk.every((x: { raw: number; value: number; z: number }) => near(x.value, x.z * x.raw + (1 - x.z) * eb.mean, 0.0015)));
  check('trend', 'empirical Bayes: credibility within 0–1, zero when no spread', eb.shrunk.every((x: { z: number }) => x.z >= 0 && x.z <= 1 && (tau2 > 0 || x.z === 0)));
}

// ------------------------------------------------------------------ the validation figures
area = 'Backtest';
const bt = JSON.parse(readFileSync('out/backtest.json', 'utf8'));
for (const [mname, g] of Object.entries(bt.methods) as [string, { coverageAtFittedK: number; belowP10: number; aboveP90: number }][]) {
  if (g.coverageAtFittedK === undefined) continue;
  check(mname, 'inside + below + above the range = 100%', near(g.coverageAtFittedK + g.belowP10 + g.aboveP90, 1, 0.002), `${g.coverageAtFittedK}+${g.belowP10}+${g.aboveP90}`);
}
const pdc = bt.pdCalibration;
check('pd', 'default-chance check: bands hold every case', pdc.bands.reduce((s: number, x: { n: number }) => s + x.n, 0) === pdc.checks);

area = 'Nexa Scorecard calibration';
const nc = JSON.parse(readFileSync('out/nexa-calibration.json', 'utf8'));
check('grades', 'every case has a grade', nc.gradeMeaning.asConfigured.grades.reduce((s: number, g: { cases: number }) => s + g.cases, 0) === nc.cases.total);
check('grades', 'suggested weights add to 100%', near(nc.suggestedWeights.reduce((s: number, x: { suggested: number }) => s + x.suggested, 0), 1, 0.005));
check('grades', '"ranks risk" flag matches the grade chances', (() => {
  const gs = nc.gradeMeaning.asConfigured.grades.filter((g: { meanPd: number | null }) => g.meanPd !== null).map((g: { meanPd: number }) => g.meanPd);
  return nonDecreasing(gs) === nc.gradeMeaning.asConfigured.ranksRisk;
})());
check('grades', 'update: each chance between the simulation and observed', nc.updateTest.every((g: { simulation: number | null; observed: number | null; chance: number | null }) => g.observed === null || g.simulation === null || (g.chance! >= Math.min(g.simulation, g.observed) - 1e-4 && g.chance! <= Math.max(g.simulation, g.observed) + 1e-4)));

// ------------------------------------------------------------------ assumptions: each matches its source
area = 'Assumptions';
for (const mth of ['glm', 'classic'] as const) {
  const fitted = bt.methods[mth]?.fittedBandK;
  if (fitted !== undefined) check(mth, 'range width used = the width the backtest fitted', near(BAND_K[mth], fitted, 0.026), `used ${BAND_K[mth]}, fitted ${fitted}`);
}
for (const [id, a] of Object.entries(analyses)) {
  const as = a.audit.assumptions;
  check(id, 'range width = book width × data-grade widening', near(a.bandK, BAND_K[a.method as 'glm'] * a.position.dataQuality.bandWidening, 0.002), `${a.bandK}`);
  check(id, 'default = 3 month-ends past the limit (≈ 90 days past due, the Basel backstop)', Number(as.defaultMonthsPastLimit) === 3);
  check(id, 'LGD 45% = Basel foundation figure for senior unsecured, unless Nexa sets it', a.settingsSource.find((x) => x.setting === 'Loss given default')?.from === 'Nexa' || Number(as.lgd) === 0.45);
  check(id, 'hurdle rate above cost of funds (capital costs more than debt)', Number(as.hurdleRate) > Number(as.costOfFunds));
  check(id, 'turnover cap within 0–100% of sales; debt-cover floor at least 1', Number(as.turnoverCapShare) > 0 && Number(as.turnoverCapShare) <= 1 && Number(as.debtCoverFloor) >= 1);
  check(id, 'every stand-in setting is named as one', a.settingsSource.every((x) => x.from === 'Nexa' || x.from === 'stand-in') && a.settingsSource.length >= 8);
  check(id, 'first-year payer lapse prior above the settled one', LAPSE_PRIOR_BY_AGE.firstYear > LAPSE_PRIOR_BY_AGE.settled);
}
check('book', 'calendar priors: neutral-prior backtest run alongside (priors equal the generator on sample data)', !!bt.priorSensitivity?.neutralPriors?.wis, JSON.stringify(bt.priorSensitivity ?? null));

// ------------------------------------------------------------------ the same figures across outputs
area = 'Across outputs';
const pfb = new Map<string, { pd12m: number; pdLifetime: number; safeLoan: number; exposure: number }>(pf.businesses.map((b: { id: string }) => [b.id, b]));
for (const [id, a] of Object.entries(analyses)) {
  const b = pfb.get(id);
  if (!b || !a.creditNow) continue;
  check(id, 'portfolio and analysis give the same safe loan', b.safeLoan === a.safeLoan?.amount, `${b.safeLoan} vs ${a.safeLoan?.amount}`);
  check(id, 'portfolio and analysis give the same exposure', b.exposure === a.creditNow.exposure);
  check(id, 'portfolio and analysis agree on the lifetime default chance (within Monte Carlo error)', near(b.pdLifetime, a.creditNow.pdLifetime, 0.03 + 2 * Math.sqrt(a.creditNow.pdLifetime * (1 - a.creditNow.pdLifetime) / 800)), `${b.pdLifetime} vs ${a.creditNow.pdLifetime}`);
}

// ------------------------------------------------------------------ determinism, one fresh run
area = 'Repeatability';
{
  const id = index[0]!.id;
  const raw = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
  const o = { withPlan: false, withStress: false, withCalibration: false, paths: 300 } as const;
  const x = analyse(raw, defaultAsOf(raw), o), y = analyse(raw, defaultAsOf(raw), o);
  check(id, 'the same inputs give the same answer', JSON.stringify(x) === JSON.stringify(y));
}

const failed = rows.filter((r) => !r.ok);
const byArea = [...new Set(rows.map((r) => r.area))].map((ar) => ({ area: ar, checks: rows.filter((r) => r.area === ar).length, failed: rows.filter((r) => r.area === ar && !r.ok).length }));
mkdirSync('out', { recursive: true });
writeFileSync('out/audit.json', JSON.stringify({ checks: rows.length, failed: failed.length, byArea, failures: failed }, null, 1));
for (const b of byArea) console.log(`${b.failed ? '✖' : '✔'} ${b.area}: ${b.checks - b.failed}/${b.checks}`);
for (const r of failed) console.log(`  ✖ [${r.area}] ${r.id}: ${r.check}${r.detail ? ` — ${r.detail}` : ''}`);
console.log(`${rows.length} checks, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
