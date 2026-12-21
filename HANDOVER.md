# Nexa BFM prototype: handover

A working model of BFM that looks **backward** (where the business stands, from its statements) and **forward**
(the next 13 weeks day by day, and the next three years month by month). It answers "what would a loan do?"
and "what should we change?". The forward figures are measured by running thousands of possible futures, not guessed.

## Run it

Node 26 (developed and tested on it; the GitHub workflow uses it too; older versions are untested). From this folder:

```
npm install
npm run all        # build, make the 7 sample businesses, analyse them, backtest, test
npm run serve      # then open https://localhost:5180 (self-signed certificate: trust it once)
```

### On GitHub Pages

`.github/workflows/pages.yml` runs `npm run all` (tests and audit included; its independent steps run in parallel via `run-all.mjs`, `npm run all:sequential` is the old one-by-one order) on every push and pull request. A push to `main` that passes is built with `npm run site` and deployed to Pages; any failure stops it and nothing is deployed. To switch it on: push this folder to a GitHub repository, then under Settings → Pages set Source to "GitHub Actions".

- `npm run site` writes `site/`, containing only what the browser needs: the page, its stylesheet, the compiled engine and page script (no source maps), and the sample businesses. Source, tests, `out/` (reports, audit) and this file stay out.
- `npm run serve:site` serves `site/` at https://localhost:5181/nexa-bfm/, a sub-folder like a Pages project site, to check it before pushing. Every path in the page is relative, so it works at the domain root and in a sub-folder.
- **A Pages site is public** on GitHub Free, Pro and Team, even from a private repository; only Enterprise Cloud can restrict it. The businesses are generated, but the page shows Nexa's Scorecard grade cut-offs, which Bank settings it reads, Library calculation names and the calibration findings. Agree publication with the Nexa owners first. To keep the tests without a public site, delete the `upload-pages-artifact` step and the `deploy` job.

The local server is encrypted by default (HTTPS, TLS 1.2+, security headers, GET/HEAD only, compression, ETag). It makes a self-signed localhost certificate in `.certs/` on first run; set `TLS_CERT` and `TLS_KEY` to use a real one, `HOST` to listen beyond localhost, or pass `--http` for plain HTTP behind a TLS proxy. GitHub Pages is served over HTTPS by GitHub.

### Your own businesses (the Businesses tab)

The page has a **Businesses** tab. The seven generated businesses carry a **Mock data** label (on the Businesses page, and beside the picker while one is selected). A person can add a business of their own, upload its documents, and every screen then runs on them.

- **Bank statements (CSV):** columns are found from the headings (English or Arabic) and can be corrected before import; dates (day-first by default), numbers (commas, brackets, CR/DR), debit/credit or a single amount column, and a missing balance column (built from an opening balance) are handled. Several files and accounts are allowed; overlapping lines count once. Unreadable rows are counted and described, never guessed.
- **VAT returns (CSV)**, **credit report (CSV)**, or a **full business file (JSON)** in the shape of `data/*.json`.
- Where a file has no Nexa labels, `src/engine/ingest.ts` labels lines by keyword rules (a stand-in for Nexa's statement-line typing; a file with `label` and `marks` columns is used as it is). Owners named on the profile and lenders on the credit report turn matching payments into drawings and loan instalments. Transfers between the business's own accounts are paired. A month with no statement is "not held".
- Everything is read and stored in the browser (IndexedDB), on that device only; nothing is uploaded. The page also carries a Content-Security-Policy that blocks outside connections. Businesses can be downloaded as JSON.
- **Speed:** the heavy calculations run in a background worker (`src/web/worker.ts`, using `src/web/compute.ts`, which also runs on the page if workers are unavailable), so the page stays smooth while figures are worked out. The last few analyses are remembered, so going back to a business or date is instant. `npm run precompute` (part of `npm run all`) works out each sample business's analysis at build time into `out/precomputed/`; `npm run site` ships it, so the samples open without calculating. A different as-of date, or your own business, is calculated in the browser.
- Not yet: Excel (.xlsx) and PDF statements (save as CSV first), a server-side store or sharing between users, and per-line relabelling in the screen.
- `src/tests/ingest.test.ts` checks the readers, and that a plain unlabelled bank CSV of a sample business gives much the same picture as the labelled sample.

On real exports: put one `CustomerData` JSON per business in a folder, with an `index.json` listing `{ "id", "asOf" }`, then
`node dist/backtest.js <folder>` (likewise `shocktest`, `portfolio`, `report`, `cli`). Results go to `out/`.

| Command | What it does |
|---|---|
| `npm run build` | Compiles `src/` into `dist/` |
| `npm run site` | Builds `site/` for GitHub Pages (`npm run serve:site` previews it in a sub-folder, as Pages serves it) |
| `npm run generate` | Writes 7 sample KSA businesses to `data/` in Nexa's shape: statement lines with labels and marks, statement periods, VAT returns, credit report, customer file |
| `npm run analyse` | Runs the full analysis for each business into `out/<id>.json` and prints the headline figures |
| `npm run backtest` | Stands at 10 past dates per business, forecasts with only what was known then, and compares with what happened (`out/backtest.json`) |
| `npm run portfolio` | The book: copula loss distribution, economic capital and its allocation, IFRS 9 provisions, priors learned by empirical Bayes (`out/portfolio.json`) |
| `npm run shocktest` | Cuts each business's sales by a quarter and measures how many weeks each warning takes to notice, and its false-alarm rate |
| `npm run report` | Writes `out/model-report.md`, the model report a bank's model-risk team or SAMA asks for: purpose, inputs, every assumption with its owner, out-of-sample validation, sensitivity of default chance, provision and price to each judgement, Monte Carlo stability, reasons per business, limits. Run after backtest, shocktest and portfolio (`npm run all` does). |
| `npm run nexacal` | Calibrates Nexa's own Scorecard from the simulation (`out/nexa-calibration.json`): the default chance behind each grade, whether the grades rank risk, suggested item weights checked on businesses left out, and each grade's chance moved towards real default rates by credibility. BFM keeps no score of its own. Optional data-folder argument |
| `npm run proof` | Not part of `npm run all` (about 4 minutes). Scores the engine against known ground truth: the generator forks at past dates and draws 200 true futures each, in 5 worlds (the sample's own and 4 that break the engine's assumptions). Money in, cash, the chance of passing the limit and the 12-month default chance against the truth and naive methods (`out/proof/`). Then `npm run bench` (Python: statsforecast, lightgbm) scores 10 standard and state-of-the-art methods on the same cases. Findings and roadmap: `docs/proof-and-ceiling.md` |
| `npm run audit` | The discrepancy audit, last step of `npm run all` (`out/audit.json`; exits 1 on any failure). 891 checks that every output agrees with its own maths and with the other outputs: Basel IRB capital and correlation recomputed by hand, IFRS 9 scenario weighting, PD term structure, price build-up, chain ladder / BF / Benktander identities, GLM (known trend recovered, unit-free errors), credibility blends, empirical Bayes, Euler allocation, the lapse study, cash bridge and ruin, stress and plan, the figures the owner brief quotes, and every assumption against its source (range width = backtest fit, Basel/IFRS 9 conventions, stand-ins named) |
| `npm test` | 66 unit tests. The newest 3 (`proof.test.ts`) check the known-truth generator (forked futures share their history exactly; the sample data is unchanged), the level check (moves the level after a real fall, leaves a steady business alone) and chance calibration (isotonic, order kept, a squash undone). The 5 before it (`nexa.test.ts`) check that BFM fits Nexa: the stand-in card has Nexa's structure (0–100, A ≥94 … E <72); calibration finds the item that drives risk and never rewards risk; grade chances move to observed rates by credibility; settings come from Nexa's Bank settings when given (turnover cap, product maximum, rate, tenor, LGD), with Nexa's sizing checked forward and the owner told the bank's figure, not a second one; and Nexa's debt-cover floor replaces 1.25 everywhere. Before them, 3 (`validation.test.ts`) check review-budget recall, the shuffled-label test and lapses by relationship age. Before them, 8 (`readiness.test.ts`) ask "will it work in the real world": plain-language brief with no jargon on every business; advice follow-up finds a real 30% drawings cut and claims none where none was made; messy lines (bad dates, NaN, negative, unsorted, no balance) are set aside and reported; empty files give "cannot forecast", not a crash; a 150,000-line file gives the same answer as the same money in fewer lines; reasons behind a default chance; same inputs give the same answer. The 33 before: The 10 newest cover the Basel formula checked by hand, the PD term structure and ECL, risk pricing order, the seasonal schedule's value, copula tails and Euler allocation, empirical-Bayes shrinkage, frequency–severity, the once-seen rent, and lapses. The first 23 come in three groups: core maths (Hijri calendar, VAT due dates, instalments, missing months, recurring payments, credit-report loans, repeatable forecasts, loan impact); the actuarial methods (GLM recovery, credibility, ruin, chain ladder, stress, no look-ahead); and awkward inputs (two months of data, sales stopping, every business at past dates with no NaN anywhere) |

## What is where

`src/engine/` is the part to move into Nexa (`libs/engine`). It is pure TypeScript with no dependencies and no
Node or browser APIs. The web screens run it in the browser as is.

| File | Job |
|---|---|
| `types.ts` | Inputs, shaped like Nexa's: `StatementLine` (label and marks), `StatementPeriod`, `VatReturn`, `BureauFacility`, `CustomerFile` |
| `history.ts` | Sorts every line into a flow: sales, suppliers, committed costs, debt, tax, VAT, owner, own transfers, excluded. Builds daily and monthly figures. **Debt is found by the "Loan instalment" mark, not the label.** Reversed, paid-twice and came-straight-back lines are dropped. A month without a statement is marked not held, never counted as zero. |
| `schedule.ts` | Finds regular payments (payroll, rent, GOSI, loans, bills, drawings) and their rhythm. Adds credit-report loans that the statements never show. Works out VAT due dates and amounts. |
| `model.ts` | Learns the business: weekday pattern, Ramadan, Eid and holiday effects (its own history blended with industry figures), month pattern (only with 24 months held), trend (fading over about 18 months), wobble, supplier share, customers who pay on a rhythm. |
| `model.ts` level check | Before forecasting, the model of four weeks ago forecasts those four weeks. When money in missed by more than 10% (or twice its own four-week wobble), today's level moves halfway towards what came in (`LEVEL_GATE`, `Model.levelCheck`). Supplier payments: the delay (−42 to 21 days; negative when a business that sells on credit pays suppliers before its customers pay it) and the window of sales they follow (7 or 28 days) are fitted per business, and the uncertainty of the supplier share is its standard error, not a fixed 6% |
| `chance.ts` | Isotonic calibration of breach and default chances against outcomes (`fitChanceCurve`, `calibrateChance`). Not applied by default: fit it on the bank's own breaches and defaults |
| `simulate.ts` | The Monte Carlo engine. A daily run for 13 weeks and a monthly run for years. Seeded, so the same data always gives the same answer. Uses common random numbers, so with-loan and without-loan runs face the same futures. |
| `forecast.ts`, `longrun.ts` | Turn the runs into P10/P50/P90 bands, chances of going below zero or past the limit, debt cover, and margins |
| `position.ts` | The backward view: margins, trend, cushion, overdraft use, bounces, debt cover, VAT against the bank, payer concentration, data grade A/B/C, signals |
| `loan.ts` | `assessLoan` (with and without, 13 weeks and the whole term, margin effect, debt cover, verdict) and `maxSafeLoan` |
| `plan.ts` | Tries each change on the forecast itself (cheaper suppliers, lower drawings, monthly rent, instalment day…) and ranks them by measured effect |
| `index.ts` | `analyse(data, asOf)`: one call for everything |
| `glm.ts` | Quasi-Poisson GLM by IRLS (with serial-correlation-corrected standard errors) and the credibility blend |
| `nowcast.ts` | The month in progress: calendar-adjusted chain ladder with Mack's standard error, Bornhuetter–Ferguson, Benktander |
| `stress.ts` | Named stress scenarios and the reverse stress test (breaking points) |
| `ae.ts` | Actual against expected: the last two weeks against the forecast made two weeks earlier; `asKnownOn` cuts data to a past date |
| `brief.ts` | The owner brief: a headline and short points in plain words (where you stand, the trend, the tightest week, what to do with its measured gain, the two-week tripwire, borrowing). `JARGON` lists the words it must never use; a test enforces it |
| `inputcheck.ts` | Checks and cleans inputs before anything runs; every problem is stored with the result and shown in the data-quality card |
| `explain.ts` | Reason codes: each driver set to a healthy level on the same futures; the fall in the default chance is its weight |
| `nexacard.ts` | Calibrates **Nexa's** Scorecard, never a second one: `nexaScore` scores a card with Nexa's structure, `gradeChances` gives each grade a default chance from the simulation, `suggestWeights` proposes item weights for the Scorecard's owners, `updateGradeChances` moves grades to real default rates by credibility, `FORWARD_ITEMS_FOR_NEXA` lists the forward figures to add to the Library. `STAND_IN_CARD` is for the sample only |
| `types.ts` `NexaContext` | What Nexa has already set or decided: Bank settings (turnover cap, debt-cover floor, product maximum, tenors, rate, fee, LGD, cost of funds) and Nexa's own sizing. Used as given; stand-ins only where empty, listed in `analysis.settingsSource` |
| `validate.ts` | Review-budget recall, the shuffled-label test, and the population stability index for monitoring a card |
| `followup.ts` | Did the advice work? Reads from the statements what the owner actually changed (beyond normal month-to-month swing), re-runs the old forecast with those changes, and compares with what happened |

## Actuarial methods: what is used, and why

| Method | Where it is used | Why it fits |
|---|---|---|
| **Monte Carlo simulation** | Every forward figure | Cash is a path, not a point. A breach on one bad day matters even if the month ends fine. Common random numbers make with/without comparisons fair. |
| **GLM (quasi-Poisson, log link)** | `model.ts`: weekday, Hijri events, month, trend fitted together | Daily sales behave like over-dispersed counts, including B2B zero days. Standard errors give **parameter risk**: each simulated future draws its own level and trend. Standard errors are corrected for neighbouring days moving together (Newey–West). |
| **Credibility (Bühlmann–Straub)** | Events, months and trend blended with industry priors | A Ramadan seen once is one piece of evidence, not 30 days of it. The year-to-year spread of the effect is in the error. The backtest found and fixed exactly this overconfidence. |
| **Chain ladder + Mack** | `nowcast.ts`: the month in progress | Money still coming in is the same problem as claims incurred but not yet reported. Links are adjusted for weekdays and Ramadan. |
| **Bornhuetter–Ferguson, Benktander** | `nowcast.ts` | Early in the month the chain ladder rests on little money. BF trusts what is in and uses the forecast only for the rest. Benktander blends the two by how much is in. |
| **Ruin theory** | `forecast.ruin`, `longRun.ruin` | The balance is a surplus process: survival curve, time to ruin. |
| **Cash-at-Risk, expected shortfall (TVaR)** | Same | Insurer tail measures: the worst 1 in 20, and how bad it is on average. |
| **Stress and reverse stress testing (ORSA)** | `stress.ts` | "How far can sales fall before trouble is more likely than not?" is the real margin of safety, in one number. |
| **Actual against expected (experience study)** | `ae.ts` | The forecast becomes the early warning. |
| **Proper scoring (WIS), champion/challenger** | `backtest.ts` | Decides the model from out-of-sample scores, not opinion. |
| **PD term structure (marginal, cumulative, hazard)** | `credit.ts` | Default read off the simulated paths: past the limit at three month-ends in a row, about 90 days past due. |
| **IFRS 9 expected credit loss** | `credit.ts` | 12-month (Stage 1) and lifetime (Stage 2) ECL from PD × exposure × LGD, discounted at the effective rate. It is weighted over base, downturn and upturn scenarios (60/30/10), as IFRS 9 5.5.17 requires. Stage 3 when the account is already past due. |
| **Basel IRB capital** | `credit.ts` | The regulatory risk-weight formula (retail, or SME corporate with the firm-size adjustment), with the standardised 75% retail weight alongside. |
| **Risk-based pricing (RAROC)** | `credit.ts` | Required rate = funding on the debt-funded part + expected loss + running cost + hurdle × capital, also given as the Saudi flat rate. |
| **Frequency–severity (compound Poisson)** | `model.ts`, `simulate.ts` | Large one-off spending: Poisson frequency (Gamma posterior for parameter risk), lognormal size, from a full year of statements. |
| **Lapse / persistency study** | `model.ts` | How often rhythm payers stop. This sets the chance of losing the largest customer, credibility-blended with the book prior. |
| **Solvency buffer (1-in-200, Solvency II style)** | `longRun.solvencyBuffer` | Cash to add today to stay inside the limit for 12 months in all but 1 future in 200 (and 1 in 20). |
| **Seasonal repayment schedule** | `repay.ts` | Instalments follow expected monthly room and are worth the same present value at the loan's rate. They are fixed in advance, unlike revenue-based finance. |
| **Two-factor Gaussian copula (Vasicek), Euler allocation** | `portfolio.ts` | Book loss distribution with economy and industry factors: EL, VaR and ES at 99% and 99.9%, economic capital, and each loan's share of the unexpected loss. |
| **Empirical Bayes (DerSimonian–Laird, James–Stein)** | `portfolio.ts` | Priors learned from the book instead of set by hand. On the sample, the spread of trends between businesses is 0.17 a year, close to the hand-set 0.2. |
| **Split-conformal self-calibration + credibility** | `calibrate.ts` | Each business's own past forecasts set its range width, blended with the book's. **Reported, not applied:** see results. |

**Considered and left out for now:**
- **Cox or discrete-time hazard models fitted on outcomes:** they need Nexa's real defaults. The simulated PD term structure is the per-business input such a model would take as a covariate, and the place to calibrate it.
- **Markov transition matrices between health states:** they need months of stored signals across the book. They suit Nexa's early-warning stages.
- **Chain ladder on receivables or ZATCA e-invoices:** this would forecast when invoiced sales turn into receipts (the IBNR analogue for B2B). It needs invoice data; Nexa holds VAT returns, not invoices.
- **Extreme value theory (GPD tails):** too little tail data per business. Fit it across the book once real data is in.
- **ARIMA and ETS as the main model:** tested as challengers and they lost: on 13-week money in, damped Holt misses by 7.6% and the engine by 4.6%. The fuller benchmark (`npm run bench`: ARIMA, Theta, LightGBM, ensembles) agrees.
- **Credibility-weighted per-business ranges:** built and tested; they made ranges worse on this data (below).

## How accurate it is

**Read `docs/proof-and-ceiling.md` first (December 2026).** Scored against known truth, the forecasts beat every standard method tried, but the chance of passing the limit and the default chance are squashed towards the middle (a true 5% reads as about 30%). Treat them as rankings, not chances, until they are calibrated on real outcomes.

All figures are walk-forward and out of sample: `npm run backtest` and `npm run shocktest` (full output in `out/`). There were 70 forecasts and 910 weeks compared. **GLM is the champion:** it ties the classic model on WIS (0.270 against 0.269) and its misses split more evenly between the two tails.

**Accuracy**

| Test | Result |
|---|---|
| 13-week cash, median miss | 0.24 weeks of outgoings (0.45 at week 13; it was 0.37 before the December 2026 changes, the one figure that got worse). "Balance stays flat" misses by 0.71. |
| Ranges | 80.2% of outcomes inside P10–P90 at the fitted widening 1.4: 8.6% fell below, 11.2% above. Against known truth (`npm run proof`) the same width holds 82–95% (cautious): one outcome per forecast is a noisy guide, but it is the only one real data offers |
| 13-week money in, median error | Engine 4.7%, damped Holt (ETS) 7.6%, same weeks last year 7.5%, last 13 weeks 6.7% |
| 12-month PD (49 past dates) | Brier 0.015. No business defaulted in the sample, so PDs can only be shown to be not too high. The 15 forecasts between 10% and 50% (mean 21%) saw no default, which suggests they lean cautious. |
| Self-calibrated ranges | Worse than book-wide K at every credibility setting tried (WIS 0.270 book; 0.271–0.278 self). Kept as a diagnostic, `useSelfCalibration` off. |
| Month in progress, median error | Benktander 3.1%, chain ladder 3.2%, BF 3.2%, forecast alone 4.0%, simple pro-rata 7.8% |
| Monte Carlo noise | Changing the seed moves P10 by a median of 0.04 weeks of outgoings |

**Early warning: a 25% sales fall injected into each business**

| Check | Caught | Weeks to notice (average) | False alarms |
|---|---|---|---|
| Two-week actual against expected | 7 of 7 | 1.6 | 8% |
| Backward: month-end rule | 7 of 7 | 4.3 | 7% |
| Backward: sales-trend signal | 6 of 7 | 6.8 | 14% |

In the normal backtest, a firing warning meant the business ended below the cautious line 30% of the time, against 14% when it did not fire (p = 0.16; was 18% vs 7%, p = 0.25, before the December 2026 accuracy changes).

**A bug the default-probability backtest caught.** A rent or zakat paid once in the last four months was counted as everyday spending, so a SAR 140k yearly rent became SAR 10.8k a week, every week. The grocer's 12-month default chance read 71–98% while its cash never came within SAR 227k of the limit. Now a rent seen once is always a yearly obligation (half-yearly when there is too little history to tell). The PD Brier score fell from 0.061 to 0.015, and the week-13 cash miss from 0.44 to 0.37 weeks.

**What it cannot claim yet**
- No business went past its limit in the test windows, so breach probabilities are untested.
- The data is generated, so these figures prove the engine works end to end, not that it suits real customers. **Run both tests on real Nexa customers before trusting any number, and set `BAND_K` from that.**

## What makes this different (market check, December 2026)

- **Owner tools** (Float, Fathom, Agicap, Cash Flow Frog, Dryrun, LivePlan): forward-looking, but they run on accounting software (Xero, QuickBooks), give scenarios one fixed answer each, and are not built for lenders or for Saudi data.
- **Lender tools** (bank-statement analytics, open-banking scores such as Tarabut and Lean data in KSA, PD models): built on backward-looking features of past transactions.
- **Not found in public material:** one engine that forecasts probabilistically from bank statements and the credit report. It would serve both the owner and the lender, and include:
  - loan impact compared on the same futures;
  - a measured action plan;
  - Hijri-calendar effects and Saudi VAT and loan conventions;
  - published, backtested calibration;
  - a forecast that doubles as the early warning.

  Not finding it publicly does not prove nobody has built it privately.

## What decides whether this works, and where each stands

| Deciding factor | Built | Evidence (sample data) | Still needs |
|---|---|---|---|
| **Translation**: the owner understands and acts | The Today tab opens on what an owner checks first: status, cash, lowest point, chance of running short, look-again date and the 13-week chart, then This week, What would help most and Room to borrow; the detail and "How sure are we?" fold away. Stress test and Lender's view sit under "For the bank". Every action shows its measured gain in SAR and its cost; two-week tripwire with a figure and a date. Owner cards (`owner.ts`): "Can I afford it?" and "Bills coming up" on Next 13 weeks; "Customers who pay on a rhythm" and "This week's note" (English or Arabic, to copy into a phone message) on Today | Jargon test passes on all 7 businesses; sentences under 45 words; `owner.test.ts` checks every card against the forecast it reads | Owners reading it. Test with 5–10 real owners; a native speaker to check the Arabic note; the rest of the screens in Arabic |
| **Advice proves itself** | `followup.ts`, shown on "What to change" | Drawings cut 30%: seen 7 of 7, size read exactly, 6 of 7 landed inside the forecast. Nothing changed: 0 of 7 false claims. Cut made but sales fell 25%: 7 of 7 flagged worse than forecast | Real owners following real advice, over months |
| **Real data** | Input checks and cleaning; data-folder runs; large-file path | Messy, empty and 150,000-line inputs pass; nothing crashes or prints NaN | Run backtest, shocktest, portfolio and report on real Nexa exports (read-only) and set `BAND_K` and the priors from them |
| **Regulation** (a lender relying on it makes it a credit model) | Reason codes on the Lender's view and in the report; audit trail (input fingerprint, seed, assumptions) on every result; `out/model-report.md` | Same inputs give byte-identical output; fingerprint changes with any input; sensitivity and stability tables generated | Independent validation, the bank's own default definition, LGD from recoveries. With no defaults in the data, PD calibration is untested |
| **Moat** | Credibility and empirical Bayes that learn from the book; Saudi calendar, VAT, SIMAH and Nexa marks | Learned trend spread 0.17 vs 0.20 set by hand | Real customer volume, and outcomes over time: this is earned, not coded |

### Ideas taken from J.P. Morgan's Large Payments Model paper (arXiv 2611.15814)

| Idea | Built | Result on the sample |
|---|---|---|
| Recall at a fixed review budget, by count and by value (`validate.ts` `budgetRecall`, in the backtest) | Each round, the credit team reviews the N riskiest | Real cash trouble: ranking by the forecast's low end puts it first every time (p 0.003), but all 3 events are the workshop. The two-week warning does not rank trouble: it measures change, not level |
| Shuffled-label test (`permutationTest`) | Applied to the early-warning gap and to every recall figure | The early warning's 18% vs 7% gap appears by chance 25% of the time: **not proven** here. The shock test (6 of 7 caught) remains the evidence for it |
| How much history is enough (backtest `historyLength`) | Same dates, forecast from the last 3–18 months only | 3, 6 and 9 months score alike; 12 months is twice as good; 18 adds nothing more. The owner brief now says so when under 12 months are held |
| Payer drop-off by relationship age (`lapseStudy` `byAge`) | Select-and-ultimate split: first year vs settled, each blended with its own prior (12% / 5%) | The largest payer's age now picks the rate. Book-wide range coverage moved from 81% to 79% (within noise) |

| Learning from the simulation's chances when real defaults are too few (`nexacard.ts`, `npm run nexacal`) | **Applied to Nexa's own Scorecard, not as a second card.** A separate BFM points card was built first, then removed: Nexa already has a Scorecard | On a stand-in with Nexa's structure and equal weights, the grades do **not** rank risk (C 6.5% vs D 5.5%). Suggested weights (cash on hand 47%, momentum 23%, surplus 16%, debt burden 14%) make them rank (A 0.2% … E 37.5%), and the gain holds on businesses left out of the fit (rank 0.54 → 0.63, better on all 7). 0 real defaults in 42 outcomes, so the grade chances are the simulation's until they arrive |

Left for real data: stratified sampling when setting the book-wide settings, running BFM's forward items in Nexa's Scorecard beside the current grades before switching them on, and a statement-delay gap in the backtest.

## Discrepancy audit (December 2026): what it found and fixed

| Found | Fixed |
|---|---|
| Portfolio: adding loans could lower expected loss (random draws reshuffled); a business's old and new loans defaulted independently; total EL simulated but parts exact | Common random numbers per economy, industry and borrower; one default per borrower across its loans; EL exact |
| Reason codes started from a different default chance than the lender's figure (300 vs 800 paths) | Same paths and seed, so they start from exactly that figure |
| Basel retail test looked at the new loan only | Counts everything the borrower owes (CRE30) |
| Range width in the engine (1.1 / 1.2) had drifted from the backtest's fit (1.05 / 1.15) | Set to the fit; the audit now fails if they drift apart |
| Plan advised moving the instalment day for "SAR 5,000 more borrowing", the safe-loan search's own step | Changes within SAR 10,000 are no longer counted as effects |
| Industry calendar priors equal the sample generator's settings, which could flatter the backtest | Backtest also runs with neutral priors: score 0.263 vs 0.27, money-in error 5.0% vs 4.7%, so the results do not lean on them. Set the priors from Nexa's book |
| GLM dispersion described as "1 for a pure Poisson" | It is on the scale of an average day (0.01 ≈ 10% daily wobble); errors shown to be unit-free |

## How each part sits with Nexa

Rule: every part takes from Nexa, feeds Nexa, checks a Nexa figure forward, or fills a gap Nexa does not cover. None replaces a Nexa figure or runs beside one. The full table is in section 4b of `out/model-report.md`.

- **Takes:** labelled and marked lines, periods, VAT returns, SIMAH, customer file; Bank settings (`NexaContext`).
- **Checks forward:** Nexa's indicative amount (`analysis.nexaSizingCheck`). When Nexa has sized a loan, the owner brief and the loan tab show Nexa's figure checked against the cash path, never a second BFM amount. BFM's own "largest the cash path carries" stays within Nexa's turnover cap, product maximum and debt-cover floor.
- **Feeds:** forward Library items for the bank's Scorecard and early warning (shown on the Lender's view as "For Nexa's Scorecard and early warning"); the Scorecard calibration.
- **New:** the 13-week and 3-year forecast, chances of trouble, what-ifs, the action plan, the owner's view.
- **Indicative only:** IFRS 9 provision, Basel capital, risk-based price, portfolio loss. The bank's systems own them.
- **Mirrored only in the prototype:** the "Where you stand" figures (margins, VAT match, bureau loans seen). In Nexa, read them from Statement analysis rather than computing them twice.
- **Defined differently, to settle in Nexa:** payer concentration (BFM leaves card settlements out; Nexa counts the acquirer as one payer, a Nexa defect); default (BFM's stand-in is 3 month-ends past the limit; use Nexa's DPD 90+ once read).

## Wiring into Nexa

1. **Inputs.** Map Nexa's held statements, VAT returns, bureau report and customer file into `CustomerData`. The labels and marks are already Nexa's own. Two traps seen on live:
   - Loans are often labelled "Supplier payment", so rely on the "Loan instalment" mark.
   - The card acquirer must not count as one payer.
2. **Run.** Run `analyse()` server-side when statements change and store the `Analysis` JSON per customer and date. It is deterministic, so a stored result can always be reproduced.
3. **Feed the rest of Nexa.** Forward figures can become calculations in the Library, so scorecards and early warning can use them:
   - `forecast.probBeyondLimit`
   - `longRun.lowestDebtCoverP50`
   - `safeLoan.amount`
   - `position.bufferWeeks`
   - `creditNow.pd12m` and `stress.breakingPoint.salesFall` (the full list is `FORWARD_ITEMS_FOR_NEXA`)
   - then run `npm run nexacal` on the bank's own Scorecard items (replace `STAND_IN_CARD`) to give its grades a meaning
4. **Pass what Nexa has decided** in `CustomerData.nexa`: Bank settings and Statement analysis's indicative amount and tenor. Live Bank settings were empty when explored (32 with no value), so stand-ins (debt-cover floor 1.25, turnover cap 20%, 24 months at 10% flat, LGD 45%, funding 6%) are used until the bank sets them; each run lists which in `settingsSource`.
5. **Assumptions to check against Nexa's data, then set:**
   - industry event priors (`INDUSTRY_PRIORS`; on the sample they equal the generator's settings)
   - chance of losing the largest customer (`yearlyLossChance`)
   - cost inflation (2% a year)

## Not in yet

- Accrual profit and loss: this is all cash, so margins are cash margins.
- POS and e-commerce feeds beyond the bank.
- Multi-currency.
- Choosing which accounts belong to the business: all held accounts are used.
- Scenarios saved by users.
- Arabic screens.
