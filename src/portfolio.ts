/**
 * The book view across every sample business: portfolio credit loss (two-factor copula), economic
 * capital and its allocation, IFRS 9 provisions, priors learned from the book by empirical Bayes, and the
 * counterparties (payers, suppliers, lenders) that several customers share.
 * Writes out/portfolio.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { analyse, bookLinks, defaultAsOf, empiricalBayes, portfolioRisk, type BookLoan, type CustomerData } from './engine/index.js';
/** Data folder: first argument, e.g. `node dist/portfolio.js D:/exports/nexa`; default data/. Needs index.json listing {id, asOf}. */
const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string }[];
  const existing: BookLoan[] = [], proposed: BookLoan[] = [];
  const trend: { id: string; estimate: number; se: number }[] = [];
  const logK: { id: string; estimate: number; se: number }[] = [];
  const rows: unknown[] = [];
  const book: Parameters<typeof bookLinks>[0] = [];
  let lapses = 0, exposureYears = 0, ecl12 = 0, eclLife = 0, provisionsWithLoans = 0;
  for (const { id } of index) {
    const data = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const a = analyse(data, defaultAsOf(data), { withPlan: false, withStress: false, paths: 1000 });
    book.push({ id, name: a.name, data, asOf: defaultAsOf(data) });
    const cn = a.creditNow, cs = a.creditAtSafeLoan;
    if (cn && cn.exposure > 0) {
      existing.push({ id, obligor: id, industry: a.industryLine, exposure: cn.exposure, lgd: cn.lgd, pd12m: cn.pd12m });
      ecl12 += cn.stage === 1 ? cn.ecl12m : cn.eclLifetime;
      eclLife += cn.eclLifetime;
    }
    if (cs) {
      // the same borrower: with the new loan its default chance is the with-loan one, for all its debt
      proposed.push({ id: `${id} (new)`, obligor: id, industry: a.industryLine, exposure: cs.exposure, lgd: cs.lgd, pd12m: cs.pd12m });
      provisionsWithLoans += cs.stage === 1 ? cs.ecl12m : cs.eclLifetime;
    }
    if (a.drivers.glm) trend.push({ id, estimate: a.drivers.glm.trendPerYear, se: a.drivers.glm.trendSe });
    if (a.calibration) logK.push({ id, estimate: Math.log(a.calibration.kOwn), se: 0.5 / Math.sqrt(a.calibration.forecastsUsed) });
    lapses += a.drivers.payerLapse.lapses;
    exposureYears += a.drivers.payerLapse.exposureYears;
    rows.push({
      id, industry: a.industryLine, pd12m: cn?.pd12m, pdLifetime: cn?.pdLifetime, stage: cn?.stage, exposure: cn?.exposure, ecl12m: cn?.ecl12m, eclLifetime: cn?.eclLifetime,
      safeLoan: a.safeLoan?.amount, safeLoanPd12m: cs?.pd12m, requiredRate: cs?.pricing.requiredRate, requiredFlatRate: cs?.pricing.requiredFlatRate,
      buffer1in200: a.longRun?.solvencyBuffer.oneIn200, calibrationK: a.calibration?.k,
    });
  }
  const out = {
    businesses: rows,
    ifrs9: { provisionExisting: Math.round(ecl12), lifetimeExisting: Math.round(eclLife), provisionOnSafeLoans: Math.round(provisionsWithLoans) },
    existingBook: existing.length ? portfolioRisk(existing) : null,
    withSafeLoans: portfolioRisk([...existing, ...proposed]),
    // counterparties several customers share: one payer behind several customers is one risk, not several
    sharedCounterparties: bookLinks(book),
    learnedPriors: {
      salesTrend: empiricalBayes(trend),
      rangeWidening: (() => {
        const eb = empiricalBayes(logK);
        return eb ? { bookK: Math.round(Math.exp(eb.mean) * 1000) / 1000, spreadLog: eb.tau, perBusiness: eb.shrunk.map((s) => ({ id: s.id, k: Math.round(Math.exp(s.value) * 1000) / 1000, z: s.z })) } : null;
      })(),
      payerLapse: { lapses, exposureYears: Math.round(exposureYears * 10) / 10, pooledRate: exposureYears > 0 ? Math.round((lapses / exposureYears) * 1000) / 1000 : null },
    },
  };
  mkdirSync('out', { recursive: true });
  writeFileSync('out/portfolio.json', JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ ...out, businesses: undefined }, null, 1));
}

main();
