/**
 * Calibrating Nexa's Scorecard from the simulation (npm run nexacal). BFM keeps no score of its own.
 * On the sample, a stand-in with Nexa's structure plays the bank's Scorecard; in Nexa, the bank's own items
 * and bands are read instead. Writes out/nexa-calibration.json:
 *  - what each grade means (the simulation's 12-month default chance of the cases in it) and whether the
 *    grades rank risk at all, before any loan has gone bad;
 *  - suggested item weights, checked on businesses left out of the fit;
 *  - each grade's chance moved towards real default rates by credibility, as outcomes arrive.
 * Optional first argument: a data folder (default data/).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { addDays, addMonths, lastDayOfMonth, monthOfDay, toDay } from './engine/dates.js';
import { asKnownOn } from './engine/ae.js';
import { History } from './engine/history.js';
import { buildModel, type Model } from './engine/model.js';
import { position } from './engine/position.js';
import { buildCases, gradeChances, nexaScore, rankAgreement, STAND_IN_CARD, suggestWeights, updateGradeChances, FORWARD_ITEMS_FOR_NEXA, type Case } from './engine/nexacard.js';
import { Rng } from './engine/rng.js';
import type { CustomerData } from './engine/types.js';

const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');
const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string; asOf: string }[];
const t0 = Date.now();

const models: Model[] = [];
/** Business-dates with a real 12-month outcome: index into `models`, and whether it defaulted. */
const real: { at: number; defaulted: boolean }[] = [];
for (const { id, asOf } of index) {
  const full = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
  const truth = new History(full, toDay(asOf));
  for (let j = 0; j < 40; j++) {
    const cutoff = toDay(addDays(asOf, -j * 28));
    if (cutoff - truth.startDay < 182) break;
    const data = asKnownOn(full, cutoff);
    const m = buildModel(data, cutoff, { method: 'glm' });
    if (position(data, m).dataQuality.grade === 'None') continue;
    models.push(m);
    // a real outcome where a full year has passed: three month-ends in a row past the limit (BFM's proxy
    // until Nexa's own default flag is read)
    if (toDay(asOf) - cutoff >= 366) {
      let run = 0, def = false;
      for (let mk = monthOfDay(cutoff), i = 0; i < 12; i++, mk = addMonths(mk, 1)) {
        run = truth.balanceOn(lastDayOfMonth(mk)) < -m.overdraftLimit ? run + 1 : 0;
        if (run >= 3) { def = true; break; }
      }
      real.push({ at: models.length - 1, defaulted: def });
    }
  }
}
const cases = buildCases(models, { variants: 6, seed: 'nexacal' });
// the real-outcome cases are the un-varied business-dates: the first of each group of 1 + 6 variants
const realCases = real.map((r) => ({ case: cases[r.at * 7]!, defaulted: r.defaulted }));

const card = STAND_IN_CARD;
const ids = [...new Set(cases.map((c) => c.id))];
const asIs = gradeChances(card, cases);
const w = suggestWeights(card, cases);
const suggested = gradeChances(card, cases, w);

// held out: weights fitted without a business, then used to score it
const heldOut: { case: Case; total: number }[] = [];
const byBusiness = ids.map((id) => {
  const train = cases.filter((c) => c.id !== id), test = cases.filter((c) => c.id === id);
  const wi = suggestWeights(card, train);
  for (const c of test) heldOut.push({ case: c, total: nexaScore(card, c.features, wi).total });
  return { id, weights: wi, rankAsIs: rankAgreement(card, test), rankSuggested: rankAgreement(card, test, wi) };
});
const rankOf = (pairs: { total: number; pd: number }[]) => {
  const rank = (xs: number[]) => { const o = xs.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0]); const r = new Array<number>(xs.length); let i = 0; while (i < o.length) { let j = i; while (j + 1 < o.length && o[j + 1]![0] === o[i]![0]) j++; for (let k = i; k <= j; k++) r[o[k]![1]] = (i + j) / 2; i = j + 1; } return r; };
  const a = rank(pairs.map((p) => -p.total)), b = rank(pairs.map((p) => p.pd)), n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n;
  let c = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { c += (a[i]! - ma) * (b[i]! - mb); da += (a[i]! - ma) ** 2; db += (b[i]! - mb) ** 2; }
  return da && db ? Math.round((c / Math.sqrt(da * db)) * 1000) / 1000 : 0;
};

// real outcomes, graded as the bank's card grades them today
const observed = realCases.map((r) => ({ grade: nexaScore(card, r.case.features).grade, defaulted: r.defaulted }));
const updated = updateGradeChances(asIs.grades, observed);
// test of the update: outcomes drawn at twice the simulation's chance, 2,000 cases
const rng = new Rng('nexacal-update-test');
const drawn = Array.from({ length: 2000 }, () => { const c = cases[Math.floor(rng.next() * cases.length)]!; return { grade: nexaScore(card, c.features).grade, defaulted: rng.next() < Math.min(1, 2 * c.pd) }; });
const updateTest = updateGradeChances(asIs.grades, drawn);

const out = {
  note: 'BFM keeps no score of its own. This calibrates the bank\'s Nexa Scorecard from the simulation; the card used on the sample is a stand-in with Nexa\'s structure.',
  card: { name: card.name, items: card.items.map((i) => ({ label: i.label, nexaCalculation: i.nexaCalculation, weight: Math.round(i.weight * 1000) / 1000, bands: i.bands })), grades: card.grades.map((g) => ({ grade: g.grade, min: Number.isFinite(g.min) ? g.min : null })) },
  cases: { total: cases.length, businessDates: models.length, businesses: ids.length, variantsEach: 6 },
  gradeMeaning: { asConfigured: { ...asIs, rank: rankAgreement(card, cases) }, withSuggestedWeights: { ...suggested, rank: rankAgreement(card, cases, w) } },
  suggestedWeights: card.items.map((it, i) => ({ item: it.label, now: Math.round(it.weight * 1000) / 1000, suggested: w[i] })),
  heldOut: {
    rankAsConfigured: rankOf(heldOut.map((h) => ({ total: nexaScore(card, h.case.features).total, pd: h.case.pd }))),
    rankSuggested: rankOf(heldOut.map((h) => ({ total: h.total, pd: h.case.pd }))),
    byBusiness,
  },
  realOutcomes: { cases: observed.length, defaults: observed.filter((o) => o.defaulted).length, byGrade: updated },
  updateTest: updateTest.map((g) => ({ grade: g.grade, simulation: g.meanPd, observed: g.observedRate, outcomes: g.outcomes, credibility: g.credibility, chance: g.chance })),
  forwardItemsForNexa: FORWARD_ITEMS_FOR_NEXA,
  seconds: Math.round((Date.now() - t0) / 100) / 10,
};
mkdirSync('out', { recursive: true });
writeFileSync('out/nexa-calibration.json', JSON.stringify(out, null, 2));
console.log(`wrote out/nexa-calibration.json — ${cases.length} cases; grades rank risk as configured: ${asIs.ranksRisk}, rank ${out.gradeMeaning.asConfigured.rank} → suggested ${out.gradeMeaning.withSuggestedWeights.rank}; held out ${out.heldOut.rankAsConfigured} → ${out.heldOut.rankSuggested}; ${out.seconds}s`);
console.log(asIs.grades.map((g) => `${g.grade}: ${g.cases} cases, ${g.meanPd === null ? '–' : (g.meanPd * 100).toFixed(1) + '%'}`).join(' | '));
