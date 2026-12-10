/**
 * Runs the full analysis for every sample business and writes out/<id>.json.
 *   node dist/cli.js            all businesses
 *   node dist/cli.js pharmacy   one business, printed in full
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { analyse, defaultAsOf, type CustomerData } from './engine/index.js';
/** Data folder: first argument, e.g. `node dist/cli.js D:/exports/nexa`; default data/. Needs index.json listing {id, asOf}. */
const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

const sar = (x: number | null | undefined) => (x === null || x === undefined ? '-' : Math.round(x).toLocaleString('en-US'));
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '-' : `${(x * 100).toFixed(1)}%`);

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string }[];
  const only = process.argv[2];
  mkdirSync('out', { recursive: true });
  for (const { id } of index) {
    if (only && id !== only) continue;
    const data = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const t0 = Date.now();
    const a = analyse(data, defaultAsOf(data));
    const ms = Date.now() - t0;
    writeFileSync(`out/${id}.json`, JSON.stringify(a, null, 1));
    const p = a.position, f = a.forecast, l = a.longRun;
    console.log(`\n=== ${a.name} (${a.industryLine}) as of ${a.asOf}  [${ms} ms, data grade ${p.dataQuality.grade}]`);
    console.log(`  cash ${sar(p.cash)} | money in/month ${sar(p.average.moneyIn)} | margins gross ${pct(p.margins.gross)} op ${pct(p.margins.operating)} after debt ${pct(p.margins.afterDebt)} | trend ${pct(p.trend.change)} | cover ${p.debt.cover ?? '-'}`);
    console.log(`  signals: ${p.signals.map((s) => `${s.title}=${s.status}`).join('; ')}`);
    if (f && l) {
      console.log(`  13 weeks: end P10/P50/P90 ${sar(f.weeks[12]!.p10)} / ${sar(f.weeks[12]!.p50)} / ${sar(f.weeks[12]!.p90)} | lowest P10 ${sar(f.lowest.p10)} | below zero ${pct(f.probBelowZero)} | past limit ${pct(f.probBeyondLimit)}`);
      console.log(`  36 months: end P50 ${sar(l.end.p50)} | past limit ${pct(l.probBeyondLimit)} | first risk ${l.firstRiskMonth ?? '-'} | net margin ${pct(l.netMarginP50)} | lowest cover P50 ${l.lowestDebtCoverP50 ?? '-'}`);
      console.log(`  safe loan: ${sar(a.safeLoan?.amount)} (limited by ${a.safeLoan?.limitedBy}, cap ${sar(a.safeLoan?.turnoverCap)})`);
      console.log(`  plan: ${a.plan?.actions.map((x) => `${x.title}${x.after ? ` [12m cash ${sar(x.before!.cashIn12Months)}→${sar(x.after.cashIn12Months)}, safe loan ${sar(x.before!.safeLoan)}→${sar(x.after.safeLoan)}]` : ''}`).join(' | ')}`);
      const s = a.stress, n = a.nowcast, ae = a.expectedVsActual, d = a.drivers;
      console.log(`  ruin 13w: cash-at-risk95 ${sar(f.ruin.cashAtRisk95)} ES95 ${sar(f.ruin.expectedShortfall95)} | 36m survival end ${l.ruin.survival.at(-1)} | breaking point sales -${pct(s?.breakingPoint.salesFall)} suppliers +${pct(s?.breakingPoint.supplierRise)} cover<1 at sales -${pct(s?.breakingPoint.salesFallToCoverOne)}`);
      console.log(`  glm: growth ${pct(d.growthPerYear)} (raw ${pct(d.glm?.trendPerYear)} ± ${d.glm?.trendSe}, Z ${d.glm?.trendCredibility}) disp ${d.glm?.dispersion} serial ×${d.glm?.serialInflation} | param risk level ${d.parameterRisk.levelSd} growth ${d.parameterRisk.growthSd} | ramadan ${d.calendar.find((c) => c.event === 'ramadan')?.factor} Z ${d.calendar.find((c) => c.event === 'ramadan')?.credibility}`);
      console.log(`  A/E: ${ae ? `${ae.status} (in ${sar(ae.moneyIn.actual)} vs P50 ${sar(ae.moneyIn.p50)}, pct ${ae.moneyIn.percentile})` : '-'} | nowcast: ${n ? `${sar(n.pick.ultimate)}` : 'none (start of month)'}`);
      const cal = a.calibration, cn = a.creditNow, cs = a.creditAtSafeLoan, ss = a.seasonalSchedule;
      console.log(`  calibration: ${cal ? `own k ${cal.kOwn} (raw cover ${cal.rawCoverage}, ${cal.forecastsUsed} past forecasts, Z ${cal.z}) → k ${cal.k} vs book ${cal.kBook}, bias ${cal.bias}` : '-'} | buffer 1-in-200 ${sar(l.solvencyBuffer.oneIn200)} 1-in-20 ${sar(l.solvencyBuffer.oneIn20)}`);
      console.log(`  credit now: PD12 ${pct(cn?.pd12m)} life ${pct(cn?.pdLifetime)} EAD ${sar(cn?.exposure)} ECL12 ${sar(cn?.ecl12m)} life ${sar(cn?.eclLifetime)} stage ${cn?.stage} | scen ${cn?.scenarios.map((x) => `${x.id} ${pct(x.pd12m)}`).join(' ')}`);
      if (cs) console.log(`  at safe loan: PD12 ${pct(cs.pd12m)} life ${pct(cs.pdLifetime)} ECL12 ${sar(cs.ecl12m)} life ${sar(cs.eclLifetime)} | ${cs.capital.approach} K ${pct(cs.capital.kIrb)} RW ${cs.capital.riskWeightIrb} | required ${pct(cs.pricing.requiredRate)} (flat ${pct(cs.pricing.requiredFlatRate)}) offered ${pct(cs.pricing.offeredRate)} margin ${pct(cs.pricing.margin)}`);
      if (ss) console.log(`  seasonal schedule: ${sar(ss.range.min)}–${sar(ss.range.max)} vs level ${sar(ss.level)} | trouble ${pct(ss.levelResult.probTrouble)}→${pct(ss.matchedResult.probTrouble)} lowest P10 ${sar(ss.levelResult.lowestCashP10)}→${sar(ss.matchedResult.lowestCashP10)}`);
      console.log(`  one-offs: ${d.largeOneOffs ? `${d.largeOneOffs.perYear}/yr typical ${sar(d.largeOneOffs.typical)} (≥${sar(d.largeOneOffs.threshold)})` : '-'} | payer lapse ${d.payerLapse.lapses}/${d.payerLapse.exposureYears}y own ${d.payerLapse.ownRate} Z ${d.payerLapse.credibility} → ${d.payerLapse.rate}`);
      console.log(`  known payments:${a.drivers.knownPayments.slice(0, 8).map((k) => `${k.what} ${k.cadence} ${sar(k.amount)} next ${k.next}`).join('; ')}`);
    } else {
      console.log(`  no forecast: ${a.noForecastReason}`);
    }
  }
}

main();
