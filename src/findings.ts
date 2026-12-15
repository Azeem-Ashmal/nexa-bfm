/**
 * Findings against known truth. The generator plants each business's real process, so some findings can be
 * checked exactly:
 *  - how long customers who pay by transfer take: the generator sets each payer's credit days and how often it
 *    pays, so the true delay from sale to payment is known;
 *  - VAT against bank: a gap planted in one return must be found, and clean data must give none;
 *  - running-cost break: the generator sets the sales trend.
 * The check runs at several dates, on the history known on each, for every sample business.
 *
 * Run: npm run build && node dist/findings.js
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { asKnownOn } from './engine/ae.js';
import { addMonths, toDay } from './engine/dates.js';
import { customerPayDelay, findInsights } from './engine/insights.js';
import { buildModel } from './engine/model.js';
import { position } from './engine/position.js';
import { defaultLoan } from './engine/scenario.js';
import { BAND_K } from './engine/simulate.js';
import { build, SPECS } from './data/generate.js';
import type { CustomerData } from './engine/types.js';

const CUTS = (process.env.FINDINGS_CUTS ?? '2025-09-01,2025-12-01,2026-03-01,2026-06-01,2026-09-01,2026-12-01').split(',');
/** The distributor's history has a hand-written loan and owner injection late in 2026 (see unlock.ts). */
const PLANT = 0.4;

interface DelayRow { id: string; cutoff: string; truth: number | null; found: number | null; fit: number | null }
interface VatRow { id: string; cutoff: string; clean: boolean; planted: boolean }
interface TrendRow { id: string; cutoff: string; truth: number; found: number; fired: boolean }

/** True delay from sale to payment for customers paying by transfer: credit days, plus half the gap between payments. */
function trueDelay(spec: (typeof SPECS)[number]): number | null {
  const ps = spec.payers ?? [];
  const w = ps.reduce((s, p) => s + p.share, 0);
  if (!ps.length || spec.channels.transfer < 0.3 || w <= 0) return null;
  return ps.reduce((s, p) => s + p.share * (p.lagDays + p.everyDays / 2), 0) / w;
}

function plantVat(d: CustomerData, cutoff: number): CustomerData {
  // the latest return wholly before the cut-off, in a period with full statements, gets PLANT more declared sales
  const i = d.vatReturns.map((v, k) => ({ v, k })).filter(({ v }) => toDay(v.periodEnd) < cutoff - 40).pop()?.k;
  if (i === undefined) return d;
  return { ...d, vatReturns: d.vatReturns.map((v, k) => (k === i ? { ...v, standardRatedSales: Math.round(v.standardRatedSales * (1 + PLANT)) } : v)) };
}

const delays: DelayRow[] = [], vats: VatRow[] = [], trends: TrendRow[] = [];
/**
 * Only the distributor sells mostly to customers who pay by transfer, so it is also run with every customer's
 * credit days scaled, to see the delay found move with the true one.
 */
const STRETCH = [0.5, 1.5, 2];
const stretched = SPECS.filter((s) => s.id === 'distributor').flatMap((s) => STRETCH.map((k) => ({
  ...s, id: `${s.id}×${k}`, payers: s.payers?.map((p) => ({ ...p, lagDays: Math.round(p.lagDays * k) })),
})));
for (const spec of [...SPECS, ...stretched]) {
  const full = build(spec);
  for (const c of CUTS) {
    const cutoff = toDay(c);
    const data = asKnownOn(full, cutoff);
    if (toDay(data.lines[0]!.date) > toDay(addMonths(c.slice(0, 7), -12) + '-01')) continue;
    const m = buildModel(data, cutoff, { method: 'glm' });
    const pos = position(data, m);
    const d = customerPayDelay(m);
    delays.push({ id: spec.id, cutoff: c, truth: trueDelay(spec), found: d?.days ?? null, fit: d ? Math.round(d.fit * 100) / 100 : null });
    if (spec.id.includes('×')) continue;
    const o = { paths: 300, bandK: BAND_K.glm, loanTemplate: defaultLoan(m) };
    const clean = findInsights(m, pos, data, o).some((x) => x.id === 'vat-gap');
    const pd = plantVat(data, cutoff);
    const planted = findInsights(buildModel(pd, cutoff, { method: 'glm' }), position(pd, m), pd, o).some((x) => x.id === 'vat-gap');
    vats.push({ id: spec.id, cutoff: c, clean, planted });
    const ins = findInsights(m, pos, data, o);
    trends.push({ id: spec.id, cutoff: c, truth: spec.growth, found: Math.round(m.growthPerYear * 100) / 100, fired: ins.some((x) => x.id === 'cost-break') });
  }
}

const withTruth = delays.filter((r) => r.truth !== null);
const found = withTruth.filter((r) => r.found !== null);
const err = found.map((r) => Math.abs(r.found! - r.truth!));
const falsePos = delays.filter((r) => r.truth === null && r.found !== null);
const summary = {
  delay: {
    cases: withTruth.length, found: found.length,
    meanAbsErrorDays: err.length ? Math.round((err.reduce((s, x) => s + x, 0) / err.length) * 10) / 10 : null,
    within10Days: err.filter((x) => x <= 10).length,
    falsePositives: falsePos.length, casesWithoutTransferCustomers: delays.length - withTruth.length,
  },
  vat: { cases: vats.length, plantedFound: vats.filter((v) => v.planted).length, cleanFlagged: vats.filter((v) => v.clean).length },
  costBreak: { fired: trends.filter((t) => t.fired).map((t) => `${t.id} ${t.cutoff}: true trend ${t.truth}, found ${t.found}`), firedOnGrowing: trends.filter((t) => t.fired && t.truth > -0.05).length },
};
console.log('Customer pay delay, by business and date (truth / found / fit):');
for (const r of delays) if (r.truth !== null || r.found !== null) console.log(`  ${r.id.padEnd(12)} ${r.cutoff}  ${r.truth?.toFixed(0) ?? '–'} / ${r.found ?? '–'} / ${r.fit ?? '–'}`);
console.log('VAT gap, planted +40% in one return:');
for (const v of vats) console.log(`  ${v.id.padEnd(12)} ${v.cutoff}  clean flagged: ${v.clean ? 'yes' : 'no'}  planted found: ${v.planted ? 'yes' : 'no'}`);
console.log(JSON.stringify(summary, null, 2));
mkdirSync('out/findings', { recursive: true });
writeFileSync('out/findings/findings.json', JSON.stringify({ summary, delays, vats, trends }, null, 2));
