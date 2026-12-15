# Quant techniques in BFM: what was built, what it proved, what did not help

December 2026. Every number here is from generated data, where the true futures are known. On generated data a gain is a ceiling, because the generator shares the engine's structure. Only a run on real statements turns these into facts.

How each was proved: the generator forks a business at a past date and draws 100 to 200 true futures from its true process, sharing exactly the history the engine sees (`npm run quant`, `npm run proof`, `npm run unlock`). Pure maths is proved in unit tests against textbook values or simulated data with known parameters (`npm test`, 110 tests).

## Kept, and shown on the screens

| Technique | Where it shows | What it proved against the truth |
|---|---|---|
| Loan shaping by tail risk (CVaR over the simulated futures, Rockafellar and Uryasev) | Taking a loan: "Shape the loan to the business" | On 171 forked cases, the best shape lifts truly safe lending from SAR 36.7m to SAR 43.3m (+18%). Of SAR 10.5m extra lent, SAR 8.2m is truly safe. Over-lent cases go from 9 to 13. Moving the cut-off traded about 1 riyal of bad lending for each riyal of good; this trades about 1 for 3.5. In 6 cases the standard loan found no room; another shape found room in all 6, and in 4 of them (SAR 350k to 1.34m) it was truly safe. |
| Regime switching (Hamilton filter, Kim smoother, HQ criterion) | Where you stand: "Sales level" warning | After a planted 25% fall, it warns in 19 of 36 cases with 0 false alarms in 36 cases with no fall. The existing two-week warning catches 13 with 4 false alarms. Ranking power (AUC) 0.78 against 0.61. |
| Risk attribution (exact Shapley split of the shortfall past the limit) | What to change: "Where the risk comes from, in riyals" | The parts add up to the whole exactly (unit test). A cause with no effect gets zero. It fixes a known gap in the reason codes: two causes that only hurt together each looked harmless one at a time. |
| Bank validation pack (Kupiec, Christoffersen, PIT, Diebold–Mariano, Murphy, purged splits) | Lender's view: "How BFM's forecasts are tested"; runs in CI | 80.2% of 910 past weeks inside the 80% range (Kupiec p = 0.87). On forecasts that share no outcome day: 85.7% of 21, p = 0.50. Misses do not bunch (p = 0.93). Better than "the balance stays where it is" by 0.73 weeks of outgoings (p = 0.001). The GLM and the classic model are not significantly different (p = 0.72). Unit tests: right-sized forecasts rejected 4–6% of the time at the 5% level, too-narrow ones 100%. |
| Macro satellite for IFRS 9 (Vasicek link with the loan's own Basel correlation) | Lender's view: "The economy and this business's default chance" | Averages back to the business's own chance to 1e-4. A satellite fitted on 20 years of simulated default rates recovers a known oil and PMI link (R² above 0.8). The scenario states are stand-ins until the bank's yearly default history is read. Distributor: 9% central, 11% weighted (+13% provision from the weighting). |
| Payer contagion across the book (Eisenberg–Noe clearing, DebtRank second round) | Lender's view: "If a customer's own customer stops paying" | Textbook clearing vector and DebtRank values reproduced exactly. On the sample book, if Riyadh Hypermarkets stops paying, the distributor's 12-month default chance goes from 10% to 40% on its own futures, an extra SAR 66.6k of expected loss. The sample book has no payer shared by two borrowers, so the second round is empty; a real book is where it shows. |
| Student-t copula and tail dependence | Lender's view, in the book card | On a 60-loan test book, the t copula (4 degrees of freedom) keeps every loan's own default chance but needs 2.1× the capital of the Gaussian copula behind Basel. Two 2% borrowers default together 3.4× as often. In the 7-business sample book one borrower carries almost all the default chance, so it adds nothing measurable there. |

## Built and tested, waiting on outcomes or real data

| Technique | Why it is not on a screen yet | What the test showed |
|---|---|---|
| Calibration on outcomes (logistic slope and intercept) | Needs the bank's own defaults | On 357 proof cases, calibration fitted on bank-style outcomes cuts the chance error from 0.27 to 0.24 and stops improving after about 100 outcomes. The fitted slope is 0.14: the engine's chances are not squashed towards the middle, they are weakly ordered. **The remaining error is per business, so book-wide calibration alone cannot fix it.** That points to better per-business inputs (real e-invoices, payer timing), not more maths. |
| Discrete-time hazard model (default timing, with censoring) | Needs the bank's loan histories | Recovers known month effects within 0.3 on the log-odds scale and a loan figure within 0.1, with censored loans. |
| Extreme value tails for big one-off bills (peaks over threshold, pooled by industry) | The generator plants no heavy-tailed one-off bills, so there is nothing on the samples to fit | On Pareto-shaped bills a lognormal reads the 1-in-20-year bill at 0.43× the truth, the GPD fit at 1.02×. When the truth is lognormal, it is 2.8× worse than the lognormal, so it should run beside the lognormal, pooled by industry, not replace it blindly. Pooling 8 businesses cuts the shape error 4×. |

## Tried and dropped, with the numbers

| Technique | Result |
|---|---|
| Adaptive conformal ranges (Gibbs and Candès) | On a synthetic shift in noise it holds 80% coverage where a fixed range falls to 48–68%. On the backtest, with 35 forecasts it could score, the early misses pushed it to 100% coverage against 83% fixed: far too wide. Not kept until a business has a long record. |
| Grace periods (no instalments for the first 3 or 6 months) | Never chosen in 171 cases. With the same value to the bank, the deferred instalments land in fewer months and are larger, which hurts debt cover more than the grace helps cash. |
| Detrending before the regime model | Raised false alarms from 9 to 14 of 37 and cut ranking power from 0.76 to 0.71. Dropped. |
| Earlier rounds | Kalman level with changepoints, break-as-step, borrowed isotonic calibration, moving the cut-off: none improved lending (round 4, PR 13). |

## One finding the bank should hear

The engine reads how deep its worst futures go at about half the true depth (average shortfall in the worst tenth of futures: SAR 109k engine, SAR 240k true, over 21 cases with a true tail). The chance of going past the limit is close; the depth is not. The screen says so and tells the lender to read that column as a floor.

## Run it

- `npm run all` runs the validation pack inside the backtest and writes the book file the site shows.
- `npm run proof`, then `QUANT_PART=calibration npm run quant` for the outcomes test.
- `QUANT_PART=structure npm run quant` (about a minute) and `QUANT_PART=regime npm run quant` for the other two.
