/**
 * The model report a regulator or a bank's model-risk team asks for: what the model is for, what goes in,
 * every assumption and who should own it, how it was validated (out-of-sample), how sensitive its credit
 * figures are to each judgement, how stable they are, the reasons behind each default chance, and its
 * limits. Written from the latest runs to out/model-report.md (run backtest, shocktest and portfolio first).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { analyse, BAND_K, creditView, defaultAsOf, IFRS9_SCENARIOS, MODEL_VERSION, type CreditOptions, type CustomerData } from './engine/index.js';
import { buildModel } from './engine/model.js';
import { toDay } from './engine/dates.js';
import { checkInput } from './engine/inputcheck.js';
/** Data folder: first argument, e.g. `node dist/report.js D:/exports/nexa`; default data/. Needs index.json listing {id, asOf}. */
const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

const pc = (x: number | null | undefined, dp = 1) => (x === null || x === undefined ? '–' : `${(x * 100).toFixed(dp)}%`);
const sar = (x: number | null | undefined) => (x === null || x === undefined ? '–' : Math.round(x).toLocaleString('en-US'));
const readJson = (f: string) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string }[];
  const out: string[] = [];
  const w = (s = '') => out.push(s);
  w(`# Nexa BFM — model report (${MODEL_VERSION})`);
  w();
  w(`Generated ${new Date().toISOString().slice(0, 10)} from the sample book (${index.length} businesses, generated data). Every figure below is reproduced by \`npm run all\`.`);
  w();
  w('## 1. Purpose and use');
  w('- **For the owner:** where the business stands, a 13-week and 3-year cash forecast as ranges, the effect of a loan, measured changes to make, and an early warning.');
  w('- **For the lender:** the chance of default by month, the IFRS 9 provision, Basel capital and a risk-based price, with reasons. These are decision support: the bank\'s Nexa Scorecard and credit policy stay the decision, and BFM\'s forward figures feed them.');
  w('- **Not for:** businesses with under three months of statements (the engine declines), or any decision without a credit officer.');
  w();
  w('## 2. Inputs');
  w('Nexa\'s labelled and marked bank statement lines and statement periods, ZATCA VAT returns, the SIMAH credit report, and the customer file (overdraft limit). Every run checks and cleans its inputs first (`inputcheck.ts`); what was set aside or flagged is stored with the result.');
  w();
  w('## 3. Assumptions and who should own them');
  const a0 = (() => { const d = JSON.parse(readFileSync(`${DATA}/${index[0]!.id}.json`, 'utf8')) as CustomerData; return analyse(d, defaultAsOf(d), { withPlan: false, withStress: false, withCalibration: false, paths: 300 }); })();
  const owners: Record<string, string> = {
    bandK: 'Model owner, from the backtest', costInflation: 'Economics / ALM', payerLapsePrior: 'Model owner, from the book', payerLapsePriorByAge: 'Model owner, from the book', turnoverCapShare: 'Credit policy (Nexa Bank settings)', debtCoverFloor: 'Credit policy (Nexa Bank settings)', settingsFromNexa: '—', nexaSource: '—',
    defaultMonthsPastLimit: 'Credit risk (default definition)', lgd: 'Credit risk, from recoveries', costOfFunds: 'Treasury', opexRate: 'Finance', hurdleRate: 'Finance / capital planning',
    ifrs9Scenarios: 'Credit risk with economics (IFRS 9 committee)', paths: 'Model owner', modelVersion: '—', method: 'Model owner, champion/challenger',
  };
  w('| Assumption | Value | Owner |');
  w('|---|---|---|');
  for (const [k, v] of Object.entries(a0.audit.assumptions)) w(`| ${k} | ${v} | ${owners[k] ?? 'Model owner'} |`);
  w();

  w('## 4. Validation (out of sample)');
  const bt = readJson('out/backtest.json'), st = readJson('out/shocktest.json'), pf = readJson('out/portfolio.json');
  if (bt) {
    const g = bt.methods.glm;
    w(`- **Cash forecast, 13 weeks:** ${g.weeksCompared} weeks compared from ${g.forecasts} forecasts. Median miss ${g.medianMissWeeks} weeks of outgoings (${g.medianMissWeeksAtWeek13} at week 13); a flat-balance guess misses by ${bt.flatBalanceMedianMissWeeks}.`);
    w(`- **Ranges:** ${pc(g.coverageAtFittedK)} of outcomes inside the 80% range (target 80%); ${pc(g.belowP10)} below, ${pc(g.aboveP90)} above. Champion: ${bt.champion}.`);
    w(`- **Money in, 13 weeks:** median error ${pc(bt.moneyIn13wMedianAPE.glm)}; challengers ETS ${pc(bt.moneyIn13wMedianAPE.ets)}, seasonal naive ${pc(bt.moneyIn13wMedianAPE.seasonalNaive)}, recent naive ${pc(bt.moneyIn13wMedianAPE.recentNaive)}.`);
    w(`- **Month in progress:** Benktander ${pc(bt.nowcastMedianAPE.benktander)}, chain ladder ${pc(bt.nowcastMedianAPE.chainLadder)}, pro-rata ${pc(bt.nowcastMedianAPE.proRata)} (${bt.nowcastMedianAPE.cases} cases).`);
    w(`- **12-month default chance:** ${bt.pdCalibration.checks} past dates, ${bt.pdCalibration.defaults} defaults, Brier ${bt.pdCalibration.brier}. With no defaults in the sample, calibration on defaults is **untested**.`);
    const ew = bt.earlyWarning;
    if (ew?.gapPValue !== undefined) {
      w(`- **Early warning, is the gap real?** Flagged checks ended below P10 ${pc(ew.endBelowP10WhenFlagged, 0)} of the time against ${pc(ew.endBelowP10WhenNotFlagged, 0)} unflagged; with the outcomes shuffled, a gap this large appears ${pc(ew.gapPValue, 0)} of the time. **Not proven on this sample.**`);
      const rb = ew.reviewBudget;
      const line = (o: string, s: string) => (rb[o][s] as { budget: number; recallCount: number | null; recallValue: number | null; randomValue: number | null; pValueValue: number; events: number }[])
        .map((r) => `review ${r.budget}: ${pc(r.recallValue, 0)} of the money (random ${pc(r.randomValue, 0)}, p ${r.pValueValue})`).join('; ');
      w(`- **At a fixed review budget** (about ${rb.businessesPerRound} businesses a round, value-based recall):`);
      const troubled = Object.entries(ew.eventsByBusiness.cashTrouble as Record<string, number>);
      w(`  - Real cash trouble (under a week of outgoings of room), ranked by the forecast's low end: ${line('cashTrouble', 'forecastLowEnd')}. Events: ${troubled.map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}${troubled.length === 1 ? ' — all one business, so this shows only that the obvious case is ranked first.' : '.'}`);
      w(`  - The same, ranked by the two-week warning: ${line('cashTrouble', 'warning')}. The warning measures change, not level: it is not a ranking of who is in trouble.`);
      w(`  - Worse than forecast, ranked by the warning: ${line('worseThanForecast', 'warning')}. No better than a random list on this sample.`);
    }
    const hl = bt.historyLength;
    if (hl?.all?.wis) {
      w(`- **How much history is enough** (${hl.all.forecasts} forecasts, same dates, only the last N months used): ${hl.byMonths.map((r: { months: number; wis: number; coverage: number }) => `${r.months} months: score ${r.wis}, inside range ${pc(r.coverage, 0)}`).join('; ')}; all held: score ${hl.all.wis}. Lower score is better (it charges for both misses and needlessly wide ranges): forecasts from under 12 months of statements score about twice as badly, and 6 or 9 months are no better than 3. The yearly cycle (rent, zakat, seasons) is what 12 months adds. Ranges stay honest at every length (86–93% inside the 80% range: cautious, not overconfident).`);
    }
    const ps = bt.priorSensitivity;
    if (ps) w(`- **How much the calendar priors flatter this:** on generated data the industry priors for Ramadan, Eid and holidays equal the generator's own settings. Run again with no calendar effect assumed: score ${ps.neutralPriors.wis} against ${ps.industryPriors.wis}, inside the range ${pc(ps.neutralPriors.coverage, 0)} against ${pc(ps.industryPriors.coverage, 0)}, money-in error ${pc(ps.neutralPriors.moneyIn13wMedianAPE)} against ${pc(ps.industryPriors.moneyIn13wMedianAPE)}. ${Math.abs(ps.neutralPriors.wis - ps.industryPriors.wis) <= 0.03 && Math.abs(ps.neutralPriors.moneyIn13wMedianAPE - ps.industryPriors.moneyIn13wMedianAPE) <= 0.01 ? 'The results barely depend on the priors: each business\'s own history outweighs them.' : '**The results lean on the priors**: treat the industry rows as optimistic.'} Set the priors from Nexa's book before relying on them.`);
    w(`- **Self-calibrated ranges:** worse than the book-wide setting at every credibility constant tried; reported, not applied.`);
  } else w('_Run `npm run backtest` first._');
  if (st) {
    const s = st.summary['forward: last 2 weeks vs forecast'];
    w(`- **Early warning (25% sales fall injected):** two-week check caught ${s.caught}, average ${s.averageWeeksWhenCaught} weeks, false alarms ${pc(s.falseAlarmRate, 0)}.`);
    if (st.adviceFollowUp) {
      w(`- **Advice follow-up:** followed advice — ${st.adviceFollowUp.followed}. Untouched — ${st.adviceFollowUp.placebo}. Advice followed but sales fell — ${st.adviceFollowUp.followedButSalesFell}.`);
    }
  }
  if (pf?.withSafeLoans) {
    w(`- **Portfolio:** expected loss ${sar(pf.withSafeLoans.expectedLoss)}, 99.9% loss ${sar(pf.withSafeLoans.var999)}, economic capital ${sar(pf.withSafeLoans.economicCapital)} on exposure ${sar(pf.withSafeLoans.exposure)} (all debt the businesses owe, to any lender, plus the safe loans).`);
    w(`  - Each borrower defaults on all its loans at once, and every book is run on the same random draws, so adding a loan never lowers the loss figures by chance. Expected loss is exact (each loan's chance × loss); the simulation gives the tail. Capital is split by each loan's share of the worst 1% of years (expected-shortfall contributions), scaled to the 99.9% capital.`);
    w(`  - The book's one-year expected loss (${sar(pf.existingBook?.expectedLoss)}) uses today's balance, Basel's convention; the IFRS 9 lifetime provision (${sar(pf.ifrs9.lifetimeExisting)}) uses the balance expected when default happens, discounted. A business likely to default after paying some debt down has the lower provision. Both are right for their purpose.`);
  }
  w();

  const nc = readJson('out/nexa-calibration.json');
  if (nc) {
    type G = { grade: string; cases: number; businesses: number; meanPd: number | null };
    const gm = nc.gradeMeaning;
    w('## 4a. Calibrating Nexa\'s Scorecard from the simulation');
    w(`BFM keeps no score of its own: the bank's Nexa Scorecard grades the business. This section gives that Scorecard what it lacks before any loan has gone bad: what each grade means as a default chance, and whether the grades rank risk. On the sample it uses a stand-in with Nexa's structure (items scored 0–100, weighted, grades A ≥94 to E <72), built from figures Nexa's Statement analysis already computes; in Nexa, the bank's own items are read instead. ${nc.cases.total} cases: ${nc.cases.businessDates} business-dates and ${nc.cases.variantsEach} credible variants of each.`);
    w();
    w('| Grade | Cases (businesses), as configured | Simulated default chance, 12 months | With suggested weights |');
    w('|---|---|---|---|');
    gm.asConfigured.grades.forEach((g: G, i: number) => { const s = gm.withSuggestedWeights.grades[i] as G; w(`| ${g.grade} | ${g.cases} (${g.businesses}) | ${pc(g.meanPd)} | ${s.cases} cases, ${pc(s.meanPd)} |`); });
    w();
    w(`- **Do the grades rank risk?** As configured: ${gm.asConfigured.ranksRisk ? 'yes' : '**no**'} (rank agreement with the simulation ${gm.asConfigured.rank}). With the suggested weights: ${gm.withSuggestedWeights.ranksRisk ? 'yes' : 'no'} (${gm.withSuggestedWeights.rank}).`);
    w(`- **Suggested weights** (for the Scorecard's owners to accept or not; never applied automatically): ${nc.suggestedWeights.map((x: { item: string; now: number; suggested: number }) => `${x.item} ${pc(x.now, 0)} → ${pc(x.suggested, 0)}`).join('; ')}. A weight of 0% means the simulation sees no extra risk from that item on these 7 businesses, not that it carries none: drop an item only once a real book agrees.`);
    w(`- **On businesses left out of the fit:** rank agreement ${nc.heldOut.rankAsConfigured} as configured, ${nc.heldOut.rankSuggested} with weights fitted without that business. ${nc.heldOut.rankSuggested > nc.heldOut.rankAsConfigured ? 'The gain holds on unseen businesses.' : 'The gain does not hold on unseen businesses: keep the configured weights.'}`);
    w(`- **Real outcomes:** ${nc.realOutcomes.defaults} defaults in ${nc.realOutcomes.cases} — each grade's chance stays the simulation's until real defaults arrive. Test of the update (2,000 outcomes drawn at twice the simulation's chance; each grade moves towards what was observed, further the more outcomes it has): ${nc.updateTest.filter((g: { outcomes: number }) => g.outcomes > 0).map((g: { grade: string; simulation: number; observed: number; chance: number; credibility: number }) => `${g.grade} ${pc(g.simulation)} → ${pc(g.chance)} (observed ${pc(g.observed)}, credibility ${g.credibility})`).join('; ')}.`);
    w(`- **Forward items BFM adds to Nexa's Scorecard and early warning** (as Library calculations): ${nc.forwardItemsForNexa.map((x: { libraryName: string }) => x.libraryName.replace('Forward: ', '')).join('; ')}.`);
    w();
  }
  w('## 4b. How each part sits with Nexa');
  w('Every part of BFM either takes a figure from Nexa, feeds one back, checks one forward, or fills a gap Nexa does not cover. None replaces a Nexa figure or runs beside one.');
  w();
  w('| BFM part | Relation to Nexa | Nexa part |');
  w('|---|---|---|');
  for (const [p, r, n] of [
    ['Statement lines, labels, marks, periods; VAT returns; SIMAH; customer file', 'Takes', 'Files, line types, Library labels and marks, ZATCA and SIMAH sources'],
    ['Input checks', 'Takes Nexa\'s marks (paid twice, own transfers, reversals) as they are; flags only what would break a forecast', 'Line marks'],
    ['Where you stand (balance, recurring costs, seasons, margin, VAT match, bureau loans seen)', 'Worked out here only because the prototype cannot read Statement analysis; in Nexa these are read from Statement analysis, not computed twice. The forecast\'s own inputs (daily rhythm, payment dates) stay in BFM', 'Statement analysis'],
    ['13-week and 3-year cash forecast, ranges, chance of going past the limit', 'New (Nexa\'s formulas are monthly and never project)', '—'],
    ['Loan effect on the cash path', 'Checks Nexa\'s indicative amount forward (`nexaSizingCheck`); never re-sizes', 'Statement analysis sizing'],
    ['Largest loan the cash path carries', 'Within Nexa\'s turnover cap, product maximum and debt-cover floor (Bank settings); stand-ins only where unset', 'Bank settings'],
    ['Default chance, reason codes', 'Feeds Nexa\'s Scorecard and early warning as forward Library items', 'Scorecard, Early warning'],
    ['Scorecard calibration', 'Gives the bank\'s Scorecard grades a meaning and checks they rank risk; suggests weights', 'Scorecard'],
    ['Two-week tripwire', 'Feeds Nexa\'s early warning as a forward sign', 'Early warning'],
    ['IFRS 9, Basel capital, risk-based price', 'Indicative only: the bank\'s own systems own provisions, capital and price', 'Bank systems'],
    ['Portfolio loss', 'Indicative; Nexa\'s Portfolio holds the book\'s actual DPD and roll rates, which should set its inputs', 'Portfolio'],
    ['Action plan, owner\'s view', 'New (Nexa is bank-staff only)', '—'],
  ]) w(`| ${p} | ${r} | ${n} |`);
  w();
  w('**Where BFM and Nexa define a figure differently** (to settle in Nexa, not by keeping two figures):');
  w('- *Payer concentration:* BFM leaves out card settlements (thousands of shoppers, one acquirer); Nexa counts the acquirer as one payer, so Pharmacy reads 100%. A Nexa defect to fix there.');
  w('- *Committed costs:* the same as Nexa\'s list (Payroll, Bill payment, GOSI, Rent). Loan instalments are taken from the Loan instalment mark, not the label, since live Nexa labels them Supplier payment.');
  w('- *Default:* BFM\'s stand-in is three month-ends in a row past the limit; Nexa\'s Portfolio DPD (90+) is the definition to use once read.');
  w('- *Debt cover floor and turnover cap:* Nexa\'s Bank settings; 1.25 and 20% stand in while they are empty on live.');
  w();
  w(`Settings for this run: ${a0.settingsSource.map((s) => `${s.setting} ${s.value} (${s.from === 'Nexa' ? 'Nexa' : 'stand-in'})`).join('; ')}.`);
  w();
  w('## 5. Sensitivity of the credit figures to each judgement');
  w('A SAR 200,000, 24-month loan at 10% flat for every business; one judgement changed at a time, the same futures each time. "Life" is the default chance over the term.');
  w();
  const variants: { name: string; o: CreditOptions }[] = [
    { name: 'Base', o: {} },
    { name: 'LGD 35%', o: { lgd: 0.35 } },
    { name: 'LGD 55%', o: { lgd: 0.55 } },
    { name: 'Scenarios 80/20/0', o: { scenarios: IFRS9_SCENARIOS.map((s) => ({ ...s, weight: s.id === 'base' ? 0.8 : s.id === 'down' ? 0.2 : 0 })) } },
    { name: 'Scenarios 40/40/20', o: { scenarios: IFRS9_SCENARIOS.map((s) => ({ ...s, weight: s.id === 'base' ? 0.4 : s.id === 'down' ? 0.4 : 0.2 })) } },
    { name: 'Downturn −25% sales', o: { scenarios: IFRS9_SCENARIOS.map((s) => (s.id === 'down' ? { ...s, levers: { salesChangePct: -0.25, supplierCostCutPct: -0.03 } } : s)) } },
    { name: 'Ranges ×0.8', o: { bandK: BAND_K.glm * 0.8 } },
    { name: 'Ranges ×1.2', o: { bandK: BAND_K.glm * 1.2 } },
    { name: 'Funding 7%', o: { costOfFunds: 0.07 } },
  ];
  w('| Business | Judgement | Default 12m | Default life | Lifetime provision | Rate needed |');
  w('|---|---|---|---|---|---|');
  const stability: string[] = [];
  const reasons: string[] = [];
  for (const { id } of index) {
    const raw = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const d = checkInput(raw).data;
    const asOf = defaultAsOf(d);
    const m = buildModel(d, toDay(asOf));
    const loan = { ...analyse(d, asOf, { withPlan: false, withStress: false, withCredit: false, withCalibration: false, paths: 200 }).loanTemplate, amount: 200_000 };
    for (const v of variants) {
      const c = creditView(m, loan, { paths: 600, bandK: BAND_K.glm, ...v.o });
      w(`| ${v.name === 'Base' ? id : ''} | ${v.name} | ${pc(c.pd12m)} | ${pc(c.pdLifetime)} | ${sar(c.eclLifetime)} | ${pc(c.pricing.requiredRate, 2)} |`);
    }
    const lo = creditView(m, loan, { paths: 600, bandK: BAND_K.glm }), hi = creditView(m, loan, { paths: 3000, bandK: BAND_K.glm });
    stability.push(`| ${id} | ${pc(lo.pd12m, 2)} | ${pc(hi.pd12m, 2)} | ${pc(lo.pdLifetime, 2)} | ${pc(hi.pdLifetime, 2)} |`);
    const a = analyse(raw, asOf, { withPlan: false, withStress: false, withCalibration: false, paths: 600 });
    const r = a.defaultReasons;
    reasons.push(`- **${id}** (default within 12 months ${pc(r?.pd12m)}, over 3 years ${pc(r?.pdLifetime)}): ${r && r.reasons.length ? r.reasons.slice(0, 4).map((x) => `${x.text} (if fixed: −${pc(x.pdDrop)} within 12 months, −${pc(x.pdDropLifetime)} over 3 years)`).join(' ') : 'no driver measurably raises it.'}${r?.together ? ` No single fix is enough: all of them at once would lower the 12-month chance by ${pc(r.together.pdDrop)}.` : ''}`);
    if (a.audit.inputCheck.problems.length) reasons.push(`  - Input checks: ${a.audit.inputCheck.problems.map((p) => `${p.code} (${p.count})`).join(', ')}`);
  }
  w();
  w('## 6. Stability (Monte Carlo error)');
  w('| Business | Default 12m, 600 paths | 3,000 paths | Life, 600 | Life, 3,000 |');
  w('|---|---|---|---|---|');
  for (const s of stability) w(s);
  w();
  w('Every run is seeded from the model version, the business and the date: the same inputs always give the same figures (tested).');
  w();
  w('## 7. Reasons behind each default chance (existing debt, today)');
  w('Each driver is set to a healthy level, one at a time, on the same futures; the fall in the default chance is its weight.');
  w();
  for (const r of reasons) w(r);
  w();
  w('## 8. Limits');
  w('- Validated on generated data only. **Re-run every section on real Nexa customers before relying on any figure**, and set the assumptions in section 3 from that.');
  w('- No defaults in the sample: default chances are shown not to be far too high, but their calibration is untested.');
  w('- The early warning is not yet shown to beat chance; the forecast\'s low end ranks real cash trouble well, but on one troubled business only. Both need a real book with many troubled businesses.');
  w('- The Scorecard calibration uses a stand-in with Nexa\'s structure; its grade meanings carry the simulation\'s mistakes until real defaults move them. Run it on the bank\'s own Scorecard items.');
  w('- Lending settings (turnover cap, debt-cover floor, profit rate, tenor, fee, loss given default, cost of funds) are stand-ins wherever Nexa\'s Bank settings are empty, as they are on live today.');
  w('- Payer lapse rates by relationship age (first year 12%, after 5% a year) are starting assumptions until Nexa\'s book sets them.');
  w('- Default is a cash-based proxy (three month-ends past the limit), not the bank\'s own default flag. Map it to Nexa\'s outcomes when available.');
  w('- A business that trades through accounts Nexa does not hold looks worse than it is (data grade C): its figures carry a warning and wider ranges.');
  w('- Loss given default is an assumption (Basel foundation 45%), not measured from recoveries.');
  w();
  mkdirSync('out', { recursive: true });
  writeFileSync('out/model-report.md', out.join('\n'));
  console.log(`wrote out/model-report.md (${out.length} lines)`);
}

main();
