/**
 * The bank's book, for the lender's page: what only a bank that sees every customer can see.
 *
 *  - Joint bad years: the same book under the Gaussian copula (portfolio.ts, the model behind Basel IRB) and a
 *    Student-t copula with 4 degrees of freedom, which keeps each loan's own default chance but lets bad years
 *    hit many borrowers at once (Saudi SMEs share the oil and government-spending cycle).
 *  - A payer stops paying: each named customer that pays a borrower on a rhythm is stopped in turn; the borrower's
 *    default chance is run again on the engine's own futures with that money gone, and the extra expected loss
 *    across the book is summed, with a second round through any borrower that is another's customer.
 *  - How the forecasts are tested: the bank validation pack from the walk-forward backtest (out/backtest.json).
 *
 * Reads the analyses precompute.ts wrote (out/precomputed/<id>.json); writes out/precomputed/book.json, which the
 * site serves. Run after precompute and backtest (run-all.mjs does).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { buildModel, creditView, jointDefaultChance, portfolioRisk, portfolioRiskT, payerShock, type BookLoan, type ContagionBook, type CustomerData } from './engine/index.js';
import type { LoadResult } from './web/compute.js';
import { toDay } from './engine/dates.js';
import { round } from './engine/stats.js';

const DATA = (process.argv[2] ?? 'data').replace(/[\\/]+$/, '');

function main(): void {
  const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string }[];
  const book: BookLoan[] = [];
  const net: ContagionBook = { borrowers: [], payers: [], debts: [] };
  const pdAfter = new Map<string, (fall: number) => number>();
  const names = new Map<string, string>();
  for (const { id } of index) {
    const r = JSON.parse(readFileSync(`out/precomputed/${id}.json`, 'utf8')) as LoadResult;
    const data = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
    const a = r.a;
    names.set(id, a.name);
    const cn = a.creditNow, cs = a.creditAtSafeLoan;
    if (cn && cn.exposure > 0) book.push({ id, obligor: id, industry: a.industryLine, exposure: cn.exposure, lgd: cn.lgd, pd12m: cn.pd12m });
    if (cs) book.push({ id: `${id} (new)`, obligor: id, industry: a.industryLine, exposure: cs.exposure, lgd: cs.lgd, pd12m: cs.pd12m });
    if (!a.forecast) continue;
    const m = buildModel(data, toDay(r.asOf));
    const pd = (cs ?? cn)?.pd12m ?? 0;
    const ead = (cn?.exposure ?? 0) + (cs?.exposure ?? 0);
    net.borrowers.push({ id, name: a.name, cashBuffer: Math.max(0, m.cash0 + m.overdraftLimit), monthlyIn: a.position.average.moneyIn, pd12m: pd, ead, lgd: cs?.lgd ?? cn?.lgd ?? 0.45 });
    for (const rc of m.receipts) net.payers.push({ borrower: id, counterparty: rc.payer, share: rc.share });
    // the engine's own answer: the default chance with that share of sales gone, on the same futures
    const loan = cs && a.safeLoan && a.safeLoan.amount > 0 ? { ...a.loanTemplate, amount: a.safeLoan.amount } : null;
    pdAfter.set(id, (fall) => creditView(m, loan, { paths: 600, bandK: a.bandK, scenarios: [{ id: 'shock', name: 'payer stops', weight: 1, levers: { salesChangePct: -fall } }] }).pd12m);
  }

  // a borrower already past the point of no return (default chance one in two or more) is a provision, not a
  // tail risk: it would default in every year, good or bad, and hide what joint bad years do to the rest
  const live = book.filter((b) => b.pd12m < 0.5);
  const gauss = portfolioRisk(live, { scenarios: 100_000 });
  const t4 = portfolioRiskT(live, { nu: 4, scenarios: 100_000 });
  // pairs of borrowers defaulting in the same year: one per obligor, correlation as portfolio.ts (economy 8%,
  // plus 7% within an industry), the Gaussian copula against the t copula with the same correlation
  const obligors = [...new Map(live.map((b) => [b.obligor ?? b.id, b])).values()];
  let pairsG = 0, pairsT = 0;
  for (let i = 0; i < obligors.length; i++) for (let j = i + 1; j < obligors.length; j++) {
    const x = obligors[i]!, y = obligors[j]!;
    const rho = 0.08 + (x.industry === y.industry ? 0.07 : 0);
    pairsG += jointDefaultChance(x.pd12m, y.pd12m, rho, 'gaussian');
    pairsT += jointDefaultChance(x.pd12m, y.pd12m, rho, 't', 4);
  }
  const payers = [...new Set(net.payers.map((p) => p.counterparty))];
  const shocks = payers.map((p) => payerShock(net, p, 1, { pdAfter: (id, fall) => pdAfter.get(id)?.(fall) ?? 0 }))
    .filter((s) => s.hit.length)
    .sort((a, b) => b.extraExpectedLoss - a.extraExpectedLoss)
    .slice(0, 6)
    .map((s) => ({
      payer: s.payer, extraExpectedLoss: round(s.extraExpectedLoss), knockOn: round(s.knockOnExpectedLoss), exposedShare: round(s.exposedEadShare, 3),
      hit: s.hit.map((h) => ({ id: h.id, name: names.get(h.id) ?? h.id, channel: h.channel, dependence: round(h.dependence, 3), monthsOfBuffer: h.monthsOfBuffer === null ? null : round(h.monthsOfBuffer, 1), pd: round(h.pd, 4), pdStressed: round(h.pdStressed, 4), extraExpectedLoss: round(h.extraExpectedLoss) })),
    }));
  const bt = existsSync('out/backtest.json') ? (JSON.parse(readFileSync('out/backtest.json', 'utf8')) as { bankValidation?: unknown }).bankValidation ?? null : null;
  const out = {
    businesses: index.length,
    loans: book.length,
    jointBadYears: {
      gaussian: { var999: gauss.var999, es99: gauss.es99, capital: gauss.economicCapital },
      t4: { var999: t4.var999, es99: t4.es99, capital: t4.economicCapital },
      expectedLoss: gauss.expectedLoss, loans: live.length, leftOut: book.filter((b) => b.pd12m >= 0.5).map((b) => b.id),
      capitalRatio: gauss.economicCapital > 0 ? round(t4.economicCapital / gauss.economicCapital, 2) : null,
      jointPairs: { gaussian: round(pairsG, 5), t4: round(pairsT, 5), ratio: pairsG > 0 ? round(pairsT / pairsG, 2) : null, borrowers: obligors.length },
    },
    payerShocks: shocks,
    validation: bt,
  };
  writeFileSync('out/precomputed/book.json', JSON.stringify(out));
  console.log(JSON.stringify(out, null, 1));
}

main();
