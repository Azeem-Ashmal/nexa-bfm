# Does each analysis work, and is this the floor or the ceiling?

December 2026. Produced by `npm run proof` (src/proof.ts) and `python3 bench/benchmark.py`. Raw results are in `out/proof/`.

## The short answer

- **The forecasts work, and they beat every standard method we tried.** On money in over 13 weeks, the engine beat ten other local methods in all five test worlds. Those were naive, seasonal naive, a 13-week average, ETS, ARIMA, Theta, LightGBM and three ensembles. Its score beat the best standalone method by 19–35% in four worlds and by 51% in the fifth, and averaging it with the others only made it worse. Its 13-week cash ranges contain the truth 73–85% of the time, against a target of 80%.
- **The probabilities do not work yet.** That covers the chance of going past the limit and the 12-month default chance. They are squashed towards the middle: a true 5% chance reads as 25–36%, and a true 90% chance reads as 50–78%. Their average error (0.25–0.30) is no better than a naive method's. Everything built on them inherits the problem: loan verdicts, the safe loan, IFRS 9, Basel capital, pricing, the portfolio and the Scorecard calibration.
- **This is not the ceiling.** On data where we know the true process, the engine's error is 1.7–2.2 times the best possible on money in and 2.6 times on cash. The cause is mainly a centre that is off, not ranges that are too narrow. One prototype fix is already measured.
- **"100 times better" will not come from forecast accuracy.** The most any method could improve the money-in score is 40–55%, because the rest is noise that no model can foresee. The large multiples are in the probabilities, which could be about 10 times more accurate, and in data and reach (section 5).
- **Everything here is generated data. No real Nexa data has been used.** Section 1 says what that does and does not prove.

## Round 7: the path to ready as a search, checked on both of the bank's rules (15 December 2026)

Round 5's path chose from five fixed changes, one at a time, and the one it chose was nearly always "buy 5% cheaper from suppliers" (81 of 82). That was not an insight: debt cover usually holds the loan back, and of the five changes only the supplier one moved debt cover. The path now (src/engine/ready.ts):

1. **Builds a menu for each business** from what its own statements show: supplier prices (2%, 5%), own prices with the volume they cost (2%, 4%, with a cautious price elasticity per industry), payroll (5%, 10%), utilities, rent at renewal, irregular spending, owner drawings, rent paid monthly, customers paying sooner (from the measured customer pay delay), suppliers paid later, a line against invoices, and the bank's own levers: a longer term (Nexa's permitted tenors, else 36 and 48 months as stand-ins), three months' grace, refinancing existing facilities into the new loan, the instalment day, repayments matched to the seasons. 10 to 17 changes per sample business.
2. **Measures each alone** with the same safe-loan search on the same futures.
3. **Searches the combinations** (one change of each kind, up to four) for three routes: least effort, most likely to be carried through, and what the bank can do on its own. Candidates are picked with an estimate (margin changes add up; a longer term multiplies what that cash carries), and every route shown is run on the futures with all its changes made together.
4. **The frontier:** for each owner change alone, the smallest amount that makes the target safe, on the offered term and on the longest term, and for a business with no room, for a first SAR 50,000.
5. **The ceiling:** everything on the menu made, the bank's cap lifted to 60% of a year's sales, and what still holds the loan there.
6. **The debt-cover sum:** weakest year's cash from trading ÷ the bank's floor − existing debt, per month, times the riyals of loan each riyal of instalment carries. On the samples it lands within about a fifth of the searched amount; it shows the bank officer which term each change moves.

What it finds on the samples: where debt cover binds, the bank's own levers come first. A 36-month term takes the bakery from SAR 355k to its full cap; 48 months takes the pharmacy from SAR 810k to SAR 1.28m. The grocer needs both sides: 5% off suppliers, 48 months and lower bills (SAR 240k to 720k). The distributor is an invoice-finance case: a SAR 475k line against what its customers owe, then a term loan once margin moves. The workshop has no path: in its weakest year it loses SAR 284k before debt against SAR 300k of existing debt, so it needs about SAR 659k a year more (a third of its sales) before any loan, and everything on the menu adds SAR 160k. That floor is the business's, and it is shown in numbers.

Effort scores, the chance each change is carried through, and price elasticities are stand-ins, named on the page, until the bank's own follow-ups (followup.ts) show what owners carry out.

Against the truth (`UNLOCK_MODE=path UNLOCK_PATHS=500 npm run unlock`, same 249 cases, 150 true futures each). The truth check now also replays every new change (price with lost volume and VAT, bills by label, freed cash and its cost, refinanced lines stopped and the payoff made, grace and term in the schedule) and checks **both** of the bank's rules on the truth: the chance of going past the limit over the term, and debt cover in the weakest rolling year (median over true futures, as the engine reads its own).

| | Round 5 path | This round |
|---|---|---|
| Cases where the path raises the safe loan | 82 | **129** |
| SAR raised | 21.3m | **42.8m** |
| Of which truly safe on cash | 80 cases, SAR 21.1m (98%) | 115 cases, **SAR 37.4m** (89%) |
| Of which truly safe on cash and debt cover | not checked | 73 cases, SAR 21.2m |
| Changes used | suppliers 5% in 81 of 82 | 16 different changes: suppliers 56, payroll 46, 36 months 42, suppliers paid later 33, prices 29, drawings 24, 48 months 20, rent 15, invoice line 4, … |
| Also lent against invoices | – | SAR 1.9m |

By world, the path is truly safe on cash in 99 of 100 lifted cases in `base`, `fatTails` and `recentBreak`. The misses are in `randomWalk` (11 of 19) and `payerLoss` (5 of 10), the two worlds where the engine already over-lends at today's amount (round 4: 33% and 17%); a longer term stretches that error over more months.

The new debt-cover check found a fault that is not the path's: **the engine's own debt-cover reading is optimistic.** Today's amount, with no changes, passes the true cash rule in 86 of 100 cases but both rules in only 40 of 100. The futures put the weakest year's cash from trading too high for the thin-margin businesses (grocer, restaurant): a fraction of a percent on the supplier share is a large share of their margin. Where today's amount does truly pass both rules, the path's amount does too in 13 of 13 cases (SAR 4.1m). The path does not make cover worse: true cover at the path's amount is at least today's in 50 of 64 cases where both exist. Fixing the debt-cover centre is the next accuracy job (the forecast-centre item on the roadmap), and is a change to the engine, not to the path.

The ceiling: in 137 of 249 cases, everything on the menu with the cap lifted carries more than the target: there the limit is the bank's target or cap, not the business. In 82 cases no combination makes any loan safe; nearly all are the 90% opening-balance cuts and the sales-break world, and the page says by how much a year cash from trading would have to rise.

## Round 6: findings that join the data (15 December 2026)

The path to ready gives plain advice (cheaper suppliers, fewer drawings). This round adds findings on top of it that come from joining one business's data points to each other, each sized in riyals with what to do (src/engine/insights.ts, shown on What to change and, for the bank's ones, on the lender's view):

| Finding | What it joins | Fires on the samples |
|---|---|---|
| Customer pays late | supplier payments (which follow sales week by week) × money from named customers, matched at every delay 0–90 days | distributor: 42 days, about SAR 596k owed to it at any time; a receivables line up to SAR 475k fits, a term loan does not |
| Borrowed balance | today's balance × loan and owner money in the last six months | distributor: 43% of the SAR 652k balance is new loans (Tamam) and owner money; trading used SAR 155k |
| Payer leverage | largest customer × cost structure × safe-loan search | pharmacy: an 8% insurer holds 25% of the borrowing room (SAR 205k) |
| Lever price | cost structure × debt-cover rule | pharmacy and grocer: 1% off suppliers is worth 2.3–2.6× 1% more sales in safe loan |
| Timing | each fixed bill's day × the daily balance, last year replayed | workshop: rent on the 19th, not the 1st, cuts days below zero from 19 to 11 |
| Running-cost break | sales trend × fixed costs | workshop: sales −16% a year, fixed costs flat, stops covering its running costs in about 2 months |
| Cap binds | turnover cap × what the cash path could carry | coffee: cap SAR 405k, cash path SAR 860k, cap reaches about SAR 475k in six months at its growth |
| VAT against bank | ZATCA declared sales × money banked, periods with full statements only | none on clean data |
| Rising dependence | one payer's share, first half of the year against the second | none on the samples |

Across the book, `bookLinks` (in `npm run portfolio`, `sharedCounterparties`) lists payers, suppliers and lenders that several customers share: on the samples, Emkan Finance and Nayifat Finance each lend to two of the seven.

Against the truth (`npm run findings`, six dates, history known on each):
- Customer pay delay: the generator sets each customer's credit days and payment gap. The distributor was also run with credit days ×0.5, ×1.5 and ×2. Where the finding speaks (14 of 20 cases) it is within 10 days of the truth every time, mean error 3.9 days; it stays silent where the match is weak, and never fires on card-paid businesses.
- VAT against bank: a 40% gap planted in one return is found in 24 of 35 cases, with no flags on clean data. It misses the distributor (monthly receipts swing with its customers' 42-day delay) and the earliest dates (too few returns).
- Running-cost break: fires only on the workshop (true trend −18%, found −13% to −16%), never on a growing business.

Tried and dropped: reading debtor days from VAT returns against bank receipts. It found 51 days for the distributor (truth 41) and 31 for the bakery, which has no customer credit at all. Also dropped: the forecast's supplier lead as a measure of cash tied up. The generator pays suppliers after the week's sales, so the 21-day "lead" was customers paying late, not stock.

The samples only show what the generator plants. Real exports are needed to show how often each finding fires and holds.

## Round 5: the path to ready (15 December 2026)

The "What to change" tab now opens with a **path to ready** (src/engine/ready.ts). It aims at Nexa's indicative amount when Nexa has sized the business, otherwise the bank's turnover cap. From the measured changes the plan already offers, it picks, step by step, the one that raises the largest safe loan the most given the steps before it, and stops when the target is reached, nothing adds more than SAR 10,000, or four steps are taken. A last step matches repayments to the business's weak and strong months (same value to the bank) and runs the safe-loan search again with that shape. `maxSafeLoan` now scales a shaped schedule with the amount, and says what fails when there is no room at all.

Against the truth (`UNLOCK_MODE=path npm run unlock`: the engine's path is followed in each of 150 true futures, with its changes and schedule, at the amount it says becomes safe; same 249 cases as round 4):

| World | Cases | Ready now | Ready with changes | Partly | Not yet | Path raises the safe loan | Truly safe at the new amount |
|---|---|---|---|---|---|---|---|
| base | 57 | 7 | 12 | 18 | 20 | 30 cases, SAR 7.1m | 30 of 30 |
| fatTails | 57 | 7 | 16 | 13 | 21 | 29 cases, SAR 6.7m | 29 of 29 |
| randomWalk | 57 | 19 | 7 | 4 | 27 | 11 cases, SAR 3.5m | 9 of 11 |
| recentBreak | 57 | 3 | 0 | 5 | 49 | 5 cases, SAR 1.2m | 5 of 5 |
| payerLoss | 21 | 0 | 2 | 5 | 14 | 7 cases, SAR 2.8m | 7 of 7 |
| **All** | **249** | **36** | **37** | **45** | **131** | **82 cases, SAR 21.3m** | **80 of 82 (SAR 21.1m)** |

- The two cases that are not truly safe (bakery, wandering level) were already unsafe at today's amount (true chance 14% and 24%); the path lowered the chance while raising the amount (to 11% and 18%). For comparison, today's amount is truly safe in 88 of 100 cases.
- The step chosen is almost always buying 5% cheaper from suppliers (81 of 82). The binding limit is usually debt cover in the weakest year, which only margin moves; owner drawings sit below that line, and matched repayments keep the year's total the same, so neither raises the amount there. Matched repayments are still shown, with their effect on the chance of trouble.
- The truth check assumes the owner makes the change in full (5% off every supplier payment, 30% off drawings). It tests that the path is safe if followed, not that the owner can follow it; the advice follow-up (followup.ts) is what checks that, once statements come in.
- "Not yet" is common in the stressed worlds because the opening balance is cut by 90% in a third of the cases: the business is already past its limit in too many futures before any loan.

## Round 4: judged by lending, not by forecast scores (15 December 2026)

BFM exists to unlock lending that banks hold back because a business does not pass the checks yet. So this round scores the engine on that decision. `npm run unlock` (src/unlock.ts) forks each business at three dates (only the last for the distributor, whose sample has a hand-written loan and owner injection before the others), draws 150 true futures over the term, adds a 24-month working-capital loan to each future day by day, and finds the largest loan whose true chance of going past the overdraft limit during the term stays within 1 in 10. The engine's safe loan uses the same rule on its own futures. The opening balance is also cut by half and by 90% so that cash-rich businesses face the question too. All amounts are capped at the bank's turnover cap (a fifth of a year's sales). 249 cases per loan shape.

| Loan shape | Truly safe lending | Engine allows | Left on the table | Lent that should not be | Wrongly "no room" | Wrongly approved |
|---|---|---|---|---|---|---|
| 24 months | SAR 84.7m | SAR 72.2m | SAR 20.3m (24%) | SAR 7.8m (9%) | 32 of 249 | 7 |
| 24 months, owner drawings cut 30% | SAR 96.7m | SAR 77.3m | SAR 23.3m (24%) | SAR 3.9m (4%) | 42 | 5 |
| 48 months | SAR 80.9m | SAR 65.1m | SAR 26.2m (32%) | SAR 10.4m (13%) | 40 | 11 |

By world (24 months): the engine leaves 29–30% on the table in `base` and `fatTails` with no over-lending; after a sales fall (`recentBreak`) it leaves 70% on the table; when the level wanders (`randomWalk`) it over-lends 33% of the truly safe amount, and after the largest payer starts leaving (`payerLoss`) 17%. The errors are per business and per situation, not one bias: moving the engine's cut-off from 10% to 15–50% unlocks about one riyal of bad lending for every riyal of good lending it adds, and a cut-off chosen on four worlds and tested on the fifth comes back at 10%.

**Re-run on 23 December 2026, loans spent on arrival.** The figures above kept the borrowed money in the account as a cushion, in both the engine and the truth. Now both treat the loan as spent the day it arrives. The same 249 cases per loan shape:

| Loan shape | Truly safe lending | Engine allows | Left on the table | Lent that should not be | Wrongly "no room" | Wrongly approved |
|---|---|---|---|---|---|---|
| 24 months | SAR 53.7m | SAR 42.7m | SAR 19.2m (36%) | SAR 8.1m (15%) | 32 of 249 | 11 |
| 24 months, owner drawings cut 30% | SAR 63.6m | SAR 49.6m | SAR 21.1m (33%) | SAR 7.1m (11%) | 40 | 5 |
| 48 months | SAR 61.7m | SAR 44.6m | SAR 27.7m (45%) | SAR 10.6m (17%) | 39 | 13 |

Truly safe lending is smaller, because the cushion was never real. The amount wrongly lent is about the same in riyals at 24 months, so it is a larger share of a smaller total: 15%, up from 9%. The technique comparison below was run under the old rule and has not been repeated.

What each technique did to that decision:

| Technique | Lending left on the table | Over-lent | Kept? |
|---|---|---|---|
| Today's engine | 24% | 9% | — |
| Kalman local level with CUSUM changepoint, replacing the level check (3 settings) | 24% | 9% | No: cash CRPS 4–9% worse in `base`, `fatTails`, `recentBreak`; the fitted noise ratio sat at its maximum, so it followed single weeks |
| A sudden fall fitted as a one-off step, not a trend (intervention analysis) | 24% | 9% | No: 13-week median error better after a fall (5.3% → 4.2%) and when the level wanders (7.4% → 5.5%), but lending decisions did not move |
| Isotonic calibration fitted on four worlds, tested on the fifth | 39% | 9% | No: chance error rose (0.145 → 0.171); a curve borrowed from other situations misleads. It has to come from the bank's own outcomes |
| Owner drawings cut 30% as a path to "ready" | — | — | Measured: raises truly safe lending 14%. Of the 161 cases short of the cap, it lifts the engine's amount in 11 (SAR 5.1m), and 9 of those 11 are truly safe |
| 48-month term as a path to "ready" | — | — | Never lifts the safe amount here: a smaller instalment does not make up for two more years of exposure |

**A bug this found.** A business paid only by regular customers (the distributor) has no "smooth" sales once those customers are taken out, but subtraction left rounding dust of about ±1e-11 a day. Its level could be negative, its month wobble NaN, and every monthly future NaN, so the long-run chance of trouble read 0. In the `payerLoss` world at June 2026 the true 12-month default chance was 28.5% and the engine said 0%. Fixed in model.ts (dust set to zero, a finite guard on the month wobble) with a test; it now says 6.7%. The proof otherwise moves little: cash CRPS −1% to −3%, 12-month default error 0.315 → 0.308 in `base`. In the sample, the distributor's own calendar effects were measured from that dust; they now fall back to the industry pattern.

## Round 3: fixing the centre (14 December 2026)

Four fixes for the off-centre forecast were built as switches and each measured on the full harness (200 true futures, 5 worlds), against the engine as it stood. Only one helped, and it is now on by default.

| Fix | Result | Kept? |
|---|---|---|
| **Supplier payments may run ahead of money in** (delays down to −42 days, fitted per business). A business that sells on credit pays suppliers for goods its customers pay for weeks later; each simulated future now draws its money in first and pays suppliers out of what is still to come | Cash CRPS better in all 5 worlds at the same width (−4% to −10%); distributor −11%, workshop −13%, pharmacy −9%. Money in unchanged | **Yes** (`supplierLead`, on) |
| **Month pattern from 12 months held**, shrunk harder (prior spread 0.05) | Cash CRPS −1% to −4% in 4 worlds, but money-in ranges held the truth less often (70.5% against 73.2% on `base`, 66.6% against 70.0% when the level wanders) and the default chance got worse when the level wanders. The same trade-off as the 18-month attempt | No |
| **Credibility-weighted level check** (believe more of a miss the further it is beyond the four-week wobble) | Worse: cash CRPS +27% after a sales fall, money-in coverage 68% against 81% there | No |
| **A persistent decline does not fade** (trend credibility ≥ 0.7, falling ≥ 5% a year, also falling plainly) | No measurable change. The workshop's default chance is too low for another reason: fading barely moves a 12-month figure (0.43 against 0.49 of a year's trend). The diagnosis in section 4 was wrong | No |

The walk-forward backtest then refitted the range widening from 1.3 to 1.4 (classic 1.45 to 1.5): 80.2% of outcomes inside P10–P90, WIS 0.255 → 0.249, median cash miss 0.25 → 0.24 weeks of outgoings (0.47 → 0.45 at week 13). With that width, against known truth:

| World | Cash CRPS | Cash coverage | Breach-chance error | 12-month default error |
|---|---|---|---|---|
| base | 0.300 → **0.283** (−6%) | 81% → 82% | 0.31 → 0.30 | 0.32 → 0.32 |
| fatTails | 0.323 → **0.311** (−4%) | 86% → 87% | 0.25 → 0.27 | — |
| randomWalk | 0.361 → **0.348** (−4%) | 84% → 84% | 0.28 → 0.30 | 0.24 → 0.24 |
| recentBreak | 0.265 → **0.245** (−8%) | 90% → 90% | 0.30 → 0.30 | — |
| payerLoss | 0.360 → **0.332** (−8%) | 96% → 95% | 0.29 → 0.29 | 0.28 → 0.28 |

The chances are still not calibrated: the centre fix that works is small, and what remains is mostly per-business. They wait on real outcomes (`fitChanceCurve`).

## Changes since the first run (10 December 2026)

Four changes followed this report. Each was measured with the same harness: 200 true futures per case, all five worlds.

| Change | What it does | Kept? |
|---|---|---|
| **Level check** (model.ts, `LEVEL_GATE`) | The model as it stood four weeks ago forecasts those four weeks. If money in missed by more than 10%, or by twice its own four-week wobble, today's level moves halfway towards what came in | Yes |
| **Supplier payments fitted per business** | The delay is fitted from 0–21 days, and the window of sales followed is 7 or 28 days. The share's uncertainty is now its standard error from weekly payments, replacing a fixed 6% (this was the largest source of excess width) | Yes |
| **Month effects from 18 months held** (was 24) | Cash error fell 5–7%, but money-in ranges held the truth less often (75% against 79%) | No: reverted |
| **Chance calibration** (chance.ts) | Isotonic map from stated to observed chance | Built and tested. Not applied by default (see below) |

The backtest refitted the range widening from 1.05 to 1.3. `npm run all` passes: 52 tests and 891 audit checks.

**Before → after, against known truth:**

| World | Cash CRPS (weeks of outgoings) | Cash coverage | Money-in CRPS | Money-in coverage | Breach-chance error |
|---|---|---|---|---|---|
| base | 0.321 → **0.300** (−7%) | 79% → 81% | 0.121 → 0.122 | 74% → 73% | 0.29 → 0.31 |
| fatTails | 0.311 → 0.323 (+4%) | 85% → 86% | 0.136 → 0.139 | 77% → 77% | 0.25 → 0.25 |
| randomWalk | 0.414 → **0.361** (−13%) | 75% → 84% | 0.163 → **0.154** | 66% → 70% | 0.30 → 0.28 |
| recentBreak | 0.374 → **0.265** (−29%) | 73% → 90% | 0.119 → **0.105** (−12%) | 76% → 81% | 0.28 → 0.30 |
| payerLoss | 0.417 → **0.360** (−14%) | 85% → 96% | 0.168 → 0.167 | 82% → 82% | 0.28 → 0.29 |

**What improved.**
- The cash forecast is better in four of five worlds, by up to 29% when sales have just moved.
- The median's distance from the truth fell from 0.27 to 0.23 weeks of outgoings on `base`, and from 0.37 to 0.18 after a fall.
- In the shock test, the two-week warning now catches 7 of 7 sales falls (was 6 of 7), in 1.6 weeks with 8% false alarms (was 1.2 weeks and 7%).
- The warned and unwarned groups separate more in the backtest: 30% against 14% of warned businesses ended below the cautious line (was 18% against 7%).
- The engine still beats every other method on money in: by 21–52% over the best of them, depending on the world.

**What did not improve.**
- The breach and default chances are no better: errors of 0.25–0.31 and 0.24–0.32. The backtest's wider range (1.3) now makes them lean cautious: a true 5% reads as about 42%. For a lender that is the safer side, but it is still not a calibrated chance.
- Calibration fitted on four worlds and tested on the fifth cuts the error to 0.22–0.24 (breach) and 0.22–0.27 (default). It stays off by default: a curve fitted on generated futures, which are narrower than real ones, would understate real risk. It has to be fitted on the bank's own breaches and defaults (`fitChanceCurve`).
- In the single-outcome backtest, the miss at week 13 grew from 0.37 to 0.47 weeks of outgoings. The average miss fell from 0.27 to 0.25, and WIS from 0.27 to 0.255.
- The known-truth test says the refitted width is cautious: it holds 81–96% of outcomes, not 80%. The backtest decides the width because it is the only test real data allows.

What is left is mostly per-business error that a single setting cannot fix:
- businesses that sell on credit (the distributor);
- the data-grade widening when a loan on the credit report is never paid from the statements;
- persistent decline, where the default chance is still too low (the workshop: true 74%, engine 27%).

The figures in sections 2–4 below are from the first run.

## 1. How it was tested

The existing backtest scores each forecast against the one future that happened. That is the only test possible on real data, but it is noisy: one outcome cannot show whether a 30% chance was right.

The new test uses known ground truth. The sample-data generator can now fork at any past date (`build(spec, { fork })` in src/data/generate.ts). Each fork draws a different future of the same business from its true process, while the history the engine sees stays byte-identical (`src/tests/proof.test.ts` checks this). For every business and date:

- the engine forecasts from the history;
- 100 true futures make the **oracle**: the forecast of someone who knows the true process exactly, so it is the best possible;
- 100 more true futures are the outcomes that every method is scored on.

That gives 155 thirteen-week cases (7 businesses × 5 dates × 5 worlds, with the payer world on the 3 businesses that have named payers) and 51 twelve-month cases. The main score is **CRPS**, a proper score for a whole forecast range in money terms, where lower is better. We also report coverage of the 80% range (P10–P90).

**The five worlds.** The generator shares its structure with the engine (weekday, Hijri events, trend, wobble). On `base`, the engine is therefore tested on the kind of data it assumes, so `base` results are a ceiling for real data, not a promise. Four worlds break those assumptions:

| World | What changes |
|---|---|
| `base` | The sample generator as is |
| `fatTails` | Daily noise is Student-t(3), and about two weeks a year carry a jump |
| `randomWalk` | The sales level wanders and never comes back |
| `recentBreak` | Sales fall 25% six weeks before the forecast date |
| `payerLoss` | From the forecast date, the largest payer stops at a rate of 50% a year |

**What this proves:** the engine's maths and code do what they claim when the world behaves as modelled, and how quickly that degrades when it does not.
**What this cannot prove:** that real Saudi SMEs behave like any of these worlds. Real data will be noisier and stranger, and probably harder. Only Nexa's own statements and outcomes can settle that (section 5, item 1).

## 2. Evidence for each analysis

Verdicts: **Proven** means it holds against known truth or out of sample. **Partly** means some of the evidence holds and some is missing. **Not yet** means it was tested and failed, or cannot be tested without real outcomes. **Arithmetic only** means the calculation is checked, but not whether its input predicts anything.

| Analysis | What it claims | Evidence | Verdict |
|---|---|---|---|
| **Money in, next 13 weeks** (model.ts, simulate.ts) | Weekly money in, with a range | Best of 11 methods in every world (table 3a). The 13-week median error is 3.9% (base), against 0.7% for the oracle. Coverage of the 80% range is 66–82%. The weakest world is the wandering level: 66% coverage and a 7% median error | **Proven** as best available; 1.7–2.2× above the best possible |
| **Cash, next 13 weeks** (forecast.ts) | Week-end balance, P10/P50/P90 | Coverage 73–85% across the 5 worlds. CRPS 0.32 weeks of outgoings (base), against 0.57 for "today's balance plus the business's own past swings", 0.96 for "balance stays flat", and 0.12 for the oracle. That closes 56% of the gap between the naive method and perfect. But the ranges are 2.4–3.4 times wider than the truth, and the median sits 0.16–0.38 weeks of outgoings off | **Partly**: the ranges are honest because they are wide, not because they are precise |
| **Chance of going past the limit** (forecast.ts `probBeyondLimit`, ruin) | Probability over 13 weeks | Balance moved up and down so the true chance runs from 5% to 90%. Average absolute error 0.25–0.30, the same as a naive method (0.27–0.30). On average, a true 5% reads as 25–36% and a true 90% as 50–78%. The ranking is better than naive (rank correlation 0.31–0.50 against 0.21–0.46) | **Not yet**: it ranks risk, but the numbers are not calibrated |
| **12-month default chance** (credit.ts `pd12m`) | Three month-ends in a row past the limit | Error 0.24–0.30, squashed the same way. For a business in steady decline (the workshop), the true chance is 74%; the engine says 30%. Three months later the truth is 100% and the engine says 80%. For a healthy distributor, the true chance is 0%; the engine says 13–18%. Rank correlation is only 0.25–0.53 | **Not yet**, and too low exactly where a lender most needs it |
| **IFRS 9 ECL, Basel IRB, RAROC price** (credit.ts) | Provision, capital, price | The audit recomputes the formulas by hand (140 + 88 checks) | **Arithmetic only**: correct sums on an unproven PD |
| **Portfolio** (copula, Euler, empirical Bayes) | Loss distribution of the book | Audit identities; tests of copula tails and allocation. There are no defaults to compare with | **Arithmetic only** |
| **Scorecard calibration** (nexacard.ts) | Default chance behind each grade, suggested weights | Calibrated against the simulation's own PDs, so it is circular until real defaults arrive. The held-out rank gain (0.54 → 0.63) is measured against the simulation, not against outcomes | **Not yet** |
| **Month in progress** (nowcast.ts) | The month's final money in | Backtest over 62 cases: Benktander 3.1%, chain ladder 3.2%, pro-rata 7.8% | **Proven** on generated data (one outcome per case) |
| **Early warning** (ae.ts) | Two weeks below expected leads to trouble | Shock test: 6 of 7 injected 25% falls caught, in 1.2 weeks, with 7% false alarms. In the normal backtest, the gap between warned and not warned (18% vs 7%) could be chance (p = 0.25) | **Partly** |
| **Where you stand** (position.ts) | Margins, cushion, debt cover, VAT match | Deterministic sums, 82 audit checks. Mirrors what Statement analysis already computes | **Proven** (arithmetic; nothing to predict) |
| **Regular payments, bureau loans, VAT** (schedule.ts) | Known future payments | Tests, plus this run: the workshop's scheduled costs match the generated truth to within 2% each month, and the bureau-only loan is handled correctly | **Proven** on generated data; real-data traps not yet seen |
| **Loan impact, largest safe loan** (loan.ts) | What a loan does to cash and risk | The with-loan and without-loan runs face the same futures, so the cash difference is exact. The verdict reads the breach chance and default chance | **Partly**: the cash effect is right; the risk verdict inherits the miscalibration |
| **Action plan** (plan.ts) | Changes ranked by measured effect | Effects are measured on the same futures, so the ranking is sound. The "risk falls by X" wording inherits the probabilities | **Partly** |
| **Stress and reverse stress** (stress.ts) | How far sales can fall before trouble is more likely than not | The 50% point is the least distorted level (true 50% reads as 38–63%) | **Partly** |
| **3-year view** (longrun.ts) | Monthly bands, solvency buffer | 12-month bands were 4–5.5 times wider than the truth in a check on the workshop | **Not yet** |
| **Advice follow-up** (followup.ts) | Whether the owner's change worked | A 30% drawings cut was detected 7 of 7 times, with 0 false claims | **Proven** on generated data |
| **Owner brief** (brief.ts) | Plain words | A jargon test passes; no owner has read it | **Not tested with people** |
| **Seasonal repayment schedule** (repay.ts) | Same present value | Audit identity | **Proven** (arithmetic) |

### 3a. Money in: the engine against 10 local methods (CRPS in average weeks of money in; lower is better)

| Method | base | fatTails | randomWalk | recentBreak | payerLoss |
|---|---|---|---|---|---|
| **Oracle (best possible)** | 0.067 | 0.078 | 0.085 | 0.054 | 0.101 |
| **Engine** | **0.122** | **0.136** | **0.163** | **0.119** | **0.169** |
| Engine + LightGBM (average) | 0.139 | 0.156 | 0.181 | 0.132 | 0.206 |
| Engine + ETS + LightGBM | 0.146 | 0.161 | 0.181 | 0.136 | 0.217 |
| AutoARIMA | 0.164 | 0.168 | 0.200 | 0.170 | 0.254 |
| ETS + ARIMA + Theta | 0.169 | 0.176 | 0.195 | 0.156 | 0.255 |
| AutoETS | 0.179 | 0.188 | 0.205 | 0.167 | 0.264 |
| AutoTheta | 0.179 | 0.188 | 0.203 | 0.163 | 0.264 |
| 13-week average | 0.171 | 0.186 | 0.211 | 0.176 | 0.254 |
| LightGBM (global, calendar features) | 0.181 | 0.200 | 0.233 | 0.175 | 0.287 |
| Seasonal naive | 0.236 | 0.280 | 0.279 | 0.283 | 0.418 |
| Naive (last week) | 0.319 | 0.278 | 0.305 | 0.289 | 0.571 |
| *Engine above oracle* | *+82%* | *+75%* | *+93%* | *+119%* | *+67%* |

Read these numbers fairly:
- The weekly statistical methods do not know the Hijri calendar, which moves about 11 days a year. The engine does, and on `base` it knows exactly the calendar effects the generator uses. That is part of its edge.
- LightGBM learned from only 7 businesses. Global models win when they learn from thousands of series (they won the M5 competition that way), so this result says nothing about LightGBM on a full book.
- Averaging the engine with weaker methods made it worse in every world. Ensembles pay only when the members are about as good as each other.
- Not run: foundation models (Chronos-2, TimesFM, Moirai). They run locally, but they need model weights downloaded, and this environment's network did not allow that. They are the first challengers to add (section 5).

### 3b. Cash over 13 weeks (CRPS in weeks of outgoings)

| | base | fatTails | randomWalk | recentBreak | payerLoss |
|---|---|---|---|---|---|
| Oracle | 0.12 | 0.16 | 0.16 | 0.10 | 0.18 |
| **Engine** | **0.32** | **0.31** | **0.41** | **0.37** | **0.42** |
| Engine + level correction (prototype) | 0.33 | 0.32 | 0.36 | 0.30 | 0.41 |
| Today's balance + past swings | 0.57 | 0.56 | 0.75 | 0.72 | 0.56 |
| Balance stays flat | 0.96 | 0.94 | 1.16 | 0.81 | 0.86 |
| Engine coverage of P10–P90 | 79% | 85% | 75% | 73% | 85% |
| Engine range width ÷ true width | 2.5× | 3.0× | 2.4× | 3.4× | 2.9× |

## 4. Why the probabilities fail, and what was tried

The true lowest balance over 13 weeks is tightly spread: its P10 to P90 spans about 0.2–0.5 weeks of outgoings. The engine's estimate of it is off by about 0.27 weeks of outgoings (median), and its spread is 2–5 times the truth. When the truth is that narrow, a centre error of a quarter of a week moves a 5% chance to 40%. The wide ranges are what keep the coverage near 80% despite the off-centre median.

- **Narrowing the ranges alone makes things worse.** We tried scaling the spread by 0.7, 0.5 and 0.35 instead of the engine's widening. Every score got worse: cash CRPS went from 0.31 to 0.36, and breach error from 0.32 to 0.39. Removing the widening (k = 1) changed almost nothing. **Fix the centre first.**
- **Where the centre goes wrong:**
  - **Money in.** For example, the restaurant's autumn was forecast 11% low. With under 24 months of history, the month pattern is switched off, so the summer dip carries on into autumn.
  - **The distributor.** It has the worst cash score: 0.79 against 0.19 for the oracle. The engine ties supplier payments to money received, but a business that sells on credit pays suppliers on sales, 30–45 days before customers pay.
  - **Persistent decline.** The engine fades a trend over about 18 months. A business in steady decline therefore looks safer than it is, which is why the workshop's default chance is too low.
- **Prototype, measured: a level correction.** Compare the last four weeks' money in with what the engine forecast four weeks earlier. When they differ by more than 10%, move the level halfway towards the actual. Results on cash CRPS:
  - after a sales fall: −20% (0.37 to 0.30), and coverage rises from 73% to 85%;
  - when the level wanders: −13% (0.41 to 0.36);
  - steady worlds: +3–4%.

  This is the existing early-warning signal (actual against expected) fed back into the forecast. It is not wired into the engine yet, because doing so changes every output and needs the band width refitted.

## 5. Floor or ceiling: what would make it much better

**Where the work stands.** As a forecaster of money in from bank statements, it is already better than the standard toolbox on every test here. That makes it near the ceiling of what one business's statements alone can support with today's methods, but well below the ceiling of the information in the data (the oracle). As a risk engine, which is what the probabilities are for, it is at the floor: the numbers rank, but they cannot be read as chances.

**Where the large multiples are:**

| # | What | Why | Expected gain | Evidence so far |
|---|---|---|---|---|
| 1 | **Run it on real statements** (read-only exports), then rerun the backtest, shock test and benchmark | Every number above is on generated data | Turns the claims into facts or kills them | None: blocked on data |
| 2 | **Fix the centre**: (a) the level correction above, credibility-weighted by each business's own noise; (b) the month pattern from industry or book priors when under 24 months are held; (c) supplier payments tied to sales for businesses that sell on credit, and a payer-level delay model; (d) no fading of the trend for a business that has declined steadily | The centre error drives both the wide ranges and the bad probabilities | Cash CRPS: up to 2.6× better (from 0.32 towards 0.12). (a) measured: −13% to −20% in the worlds where it matters | (a) prototyped; (b)–(d) diagnosed |
| 3 | **Calibrate the probabilities against outcomes**: isotonic or beta calibration on real breaches and defaults, refitted as they arrive. Until then, show ranks or bands rather than percentages | Error 0.25–0.30 today; calibrated models reach about 0.02–0.05 | About 10× on probability error, the largest multiple available | Shown to be needed; needs outcomes |
| 4 | **Then narrow the ranges** | Ranges are 2.4–3.4× wider than the truth | Large on sharpness, once item 2 is done | Narrowing first measured as harmful |
| 5 | **Learn across the book**: one model trained on every business (global gradient boosting, hierarchical priors) | Industry and season patterns for businesses with short histories | Usually 10–30% in forecasting competitions at scale | Lost on 7 businesses, as expected; retest at 500 or more |
| 6 | **Foundation-model challengers run locally** (Chronos-2 with covariates, TimesFM) | Strong zero-shot forecasts on short histories | Unknown here; leading results on public benchmarks | Not run: model download blocked. Local only, per the no-outside-AI rule; the owner decides |
| 7 | **New data**: ZATCA e-invoices (when invoiced sales turn into cash, the receivables chain ladder already designed), point-of-sale daily sales, payment-terms data | Removes the timing error that hurts credit-sales businesses most | Largest for B2B businesses: the distributor's error is 4× the oracle's today | Design exists in HANDOVER |
| 8 | **Run the proof in CI on every change** (quick mode) | Keeps measured accuracy from slipping | Protects every gain above | Harness built |

**What a "100× better product" means in practice.** Forecast error cannot fall 100-fold: noise sets a floor that the oracle shows. What can change by orders of magnitude is how much the forecasts are worth:
- probabilities a lender can price on (about 10×, item 3);
- forecasts that improve with every customer (items 1, 5 and 8);
- reaching every SME in a bank's book from data the bank already holds.

**Against the market.**
- Treasury tools (HighRadius, Kyriba, Trovata, Agicap) sell point forecasts to companies that use ERP and accounting systems. HighRadius claims "up to 95% accuracy" at 13 weeks and 12 months, with no published method. Our 13-week money-in median error of about 4% on generated data is in that range, but the comparison is not like for like.
- Bank-distributed SME tools (ForwardAI, 9Spokes) forecast from accounting data.
- Credit-data products (Experian Cashflow Attributes, with 500+ attributes and up to 24% lift for thin files; open-banking data providers in Saudi Arabia) turn past transactions into features, not forward paths.

None of those we found publish calibrated probabilities or out-of-sample evidence. Publishing tested, calibrated results on real data would set this product apart. It cannot claim that yet.

Sources: [Kognitos, AI cash flow forecasting tools 2026](https://www.kognitos.com/blog/top-ai-cash-flow-forecasting-tools-treasury-2026/), [HighRadius vs Kyriba](https://www.highradius.com/resources/Blog/highradius-vs-kyriba/), [Experian Cashflow Attributes](https://www.openbankingexpo.com/news/experian-launches-cashflow-attributes-for-commercial-lenders/), [ForwardAI Predict-as-a-Service](https://ffnews.com/newsarticle/forwardai-announces-predict-as-a-servicetm-an-ai-powered-cash-flow-forecasting-and-planning-tool-for-financial-institutions-small-business-clients/), [9Spokes cashflow product](https://www.finextra.com/pressarticle/101552/9spokes-launches-cashflow-forecasting-product), [Chronos-2](https://arxiv.org/pdf/2510.15821), [GIFT-Eval](https://arxiv.org/pdf/2410.10393).

## 6. Reproduce

```
npm run all                       # as before
npm run proof                     # about 4 minutes: out/proof/proof.json and moneyin.json
npm run findings                  # under a minute: out/findings/findings.json, findings against the truth
npm run unlock                    # about 15 minutes (one core): out/unlock/unlock.json, safe loan against the truth
UNLOCK_MODE=path npm run unlock   # about 5 minutes: the path to ready, followed in every true future
pip install statsforecast lightgbm numpy pandas
npm run bench                     # about 6 minutes: out/proof/benchmark.json and the tables above
```

Settings (environment variables): `PROOF_DRAWS` (default 200), `PROOF_CUTS` (5), `PROOF_PATHS` (1000), `PROOF_VARIANTS`, `PROOF_CHALLENGER_K` (1), `PROOF_LEVEL_GATE` (0.1). For real data the oracle does not exist; use `npm run backtest <folder>`, and point the benchmark at the same cases once an export is in hand.
