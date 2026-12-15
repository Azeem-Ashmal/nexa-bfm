/**
 * Contagion through the payer/supplier network of a bank's book.
 *
 * One business sees only its own statement. A bank that lends to hundreds sees the network: the same ministry,
 * retailer or contractor paying many of its borrowers, borrowers that are each other's customers or suppliers.
 * When one big payer cuts or delays payments, the loss does not stop at the businesses it pays directly: a
 * borrower that loses sales pays its own suppliers late, and some of those suppliers are borrowers too. A
 * single-name view misses this second round; this module measures it.
 *
 *  - `eisenbergNoe`: the clearing payments of a network of debts (Eisenberg & Noe 2001): who can pay what when
 *    everyone's ability to pay depends on being paid, with the round each one fails in.
 *  - `debtRank`: how far a shock spreads through exposures (Battiston et al. 2012), counting each node's
 *    distress once so cycles do not inflate it.
 *  - `payerShock`: a named counterparty cuts its payments by some share. Each borrower's lost money in, months
 *    of cash left, stressed PD, a second round through borrower-to-borrower links, and the extra expected loss.
 */
import { normCdf, normInv, round } from './stats.js';

/* ------------------------------------------------------------------------------------------------------ */
/* Eisenberg–Noe clearing                                                                                  */
/* ------------------------------------------------------------------------------------------------------ */

export interface Clearing {
  /** What each node actually pays in total. */
  payments: number[];
  /** What each node owed in total. */
  owed: number[];
  /** payments / owed (1 for a node that owed nothing). */
  recovery: number[];
  defaulted: boolean[];
  /** The fictitious-default round in which each node was first found unable to pay (1 = fails on its own), or null. */
  defaultRound: (number | null)[];
  rounds: number;
  /** Assets left after paying: outside assets plus what was received, less what was paid (0 for a defaulter). */
  equity: number[];
}

/**
 * Clearing payment vector by the fictitious-default algorithm (Eisenberg & Noe 2001).
 *
 * `liabilities[i][j]` is what node i owes node j; `externalAssets[i]` is cash from outside the network. Each
 * node pays its debts in full if it can, else everything it has, split pro rata between creditors. Start by
 * assuming everyone pays in full; find who cannot; solve the linear system for the payments of those that
 * cannot, given everyone else pays in full; repeat until no new defaulter appears (at most n rounds). The
 * rounds are meaningful: round 1 nodes fail on their own, later ones fail because others paid them less.
 */
export function eisenbergNoe(liabilities: number[][], externalAssets: number[]): Clearing {
  const n = externalAssets.length;
  const owed = liabilities.map((row) => row.reduce((a, b) => a + b, 0));
  // relative liabilities Π[i][j]: the share of i's payments that goes to j
  const pi = liabilities.map((row, i) => row.map((l) => (owed[i]! > 0 ? l / owed[i]! : 0)));
  const p = owed.slice();
  const defaulted = new Array<boolean>(n).fill(false);
  const defaultRound: (number | null)[] = new Array(n).fill(null);
  const assetsOf = (pay: number[]) => Array.from({ length: n }, (_, i) => {
    let a = externalAssets[i]!;
    for (let j = 0; j < n; j++) a += pi[j]![i]! * pay[j]!;
    return a;
  });
  let rounds = 0;
  for (let r = 1; r <= n + 1; r++) {
    const assets = assetsOf(p);
    let fresh = false;
    for (let i = 0; i < n; i++) if (!defaulted[i] && assets[i]! < owed[i]! - 1e-9 * Math.max(1, owed[i]!)) { defaulted[i] = true; defaultRound[i] = r; fresh = true; }
    if (!fresh) break;
    rounds = r;
    // solve p_D = e_D + Π_DD^T p_D + Σ_{j∉D} Π_jD·owed_j, everyone outside D paying in full
    const D = [...Array(n).keys()].filter((i) => defaulted[i]);
    const m = D.length;
    const A = D.map((i, a) => D.map((j, b) => (a === b ? 1 : 0) - pi[j]![i]!));
    const rhs = D.map((i) => {
      let v = externalAssets[i]!;
      for (let j = 0; j < n; j++) if (!defaulted[j]) v += pi[j]![i]! * owed[j]!;
      return v;
    });
    const x = solve(A, rhs, m);
    D.forEach((i, a) => { p[i] = Math.max(0, Math.min(owed[i]!, x[a]!)); });
  }
  const assets = assetsOf(p);
  return {
    payments: p, owed,
    recovery: p.map((x, i) => (owed[i]! > 0 ? x / owed[i]! : 1)),
    defaulted, defaultRound, rounds,
    equity: assets.map((a, i) => Math.max(0, a - p[i]!)),
  };
}

/** Gaussian elimination with partial pivoting on an m×m system (m is small: the defaulters). */
function solve(A: number[][], b: number[], m: number): number[] {
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < m; c++) {
    let piv = c;
    for (let r = c + 1; r < m; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const d = M[c]![c]!;
    if (Math.abs(d) < 1e-15) continue; // a closed group that pays only itself: leave at zero
    for (let r = 0; r < m; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / d;
      if (f !== 0) for (let k = c; k <= m; k++) M[r]![k] = M[r]![k]! - f * M[c]![k]!;
    }
  }
  return M.map((row, i) => (Math.abs(row[i]!) < 1e-15 ? 0 : row[m]! / row[i]!));
}

/* ------------------------------------------------------------------------------------------------------ */
/* DebtRank                                                                                                */
/* ------------------------------------------------------------------------------------------------------ */

export interface DebtRankResult {
  /** Each node's final distress h_i in [0, 1]: the share of its capital lost (1 = gone). */
  h: number[];
  /** Σ v_i·h_i at the end: the share of total economic value lost, the initial shock included. */
  totalLoss: number;
  /** Σ v_i·h_i(end) − Σ v_i·h_i(start): the loss the network added on top of the shock (Battiston's DebtRank R). */
  debtRank: number;
  steps: number;
}

/**
 * DebtRank (Battiston, Puliga, Kaushik, Tasca & Caldarelli 2012).
 *
 * `exposure[i][j]` is what i stands to lose if j fails (i's asset on j: a receivable, a loan, future sales);
 * `capital[i]` is i's buffer. j's distress passes to i with weight W_ji = min(1, exposure[i][j] / capital[i]).
 * `shocked` gives the starting distress of the shocked nodes (index → h in (0, 1]).
 *
 * States: undistressed (h = 0), distressed (passes its distress on once, in the next step), inactive (has
 * passed it on). Each node propagates only once, so a cycle cannot echo the same loss round and round.
 * `value` is each node's economic weight (summing to 1); by default its share of total capital.
 */
export function debtRank(exposure: number[][], capital: number[], shocked: Record<number, number>, value?: number[]): DebtRankResult {
  const n = capital.length;
  const W = Array.from({ length: n }, (_, j) => Array.from({ length: n }, (_, i) =>
    (capital[i]! > 0 ? Math.min(1, (exposure[i]?.[j] ?? 0) / capital[i]!) : (exposure[i]?.[j] ?? 0) > 0 ? 1 : 0)));
  const totalCap = capital.reduce((a, b) => a + Math.max(0, b), 0);
  const v = value ?? capital.map((c) => (totalCap > 0 ? Math.max(0, c) / totalCap : 1 / n));
  let h = new Array<number>(n).fill(0);
  // 0 undistressed, 1 distressed, 2 inactive
  let s = new Array<number>(n).fill(0);
  for (const [k, x] of Object.entries(shocked)) {
    const i = Number(k);
    h[i] = Math.min(1, Math.max(0, x));
    if (h[i]! > 0) s[i] = 1;
  }
  const h0 = h.slice();
  let steps = 0;
  while (s.some((x) => x === 1) && steps < 10 * n + 10) {
    steps++;
    const nh = h.slice();
    for (let i = 0; i < n; i++) {
      let add = 0;
      for (let j = 0; j < n; j++) if (s[j] === 1) add += W[j]![i]! * h[j]!;
      nh[i] = Math.min(1, h[i]! + add);
    }
    const ns = s.map((x, i) => (x === 1 ? 2 : x === 2 ? 2 : nh[i]! > 0 ? 1 : 0));
    h = nh; s = ns;
  }
  const lost = (hh: number[]) => hh.reduce((a, x, i) => a + x * v[i]!, 0);
  return { h, totalLoss: lost(h), debtRank: lost(h) - lost(h0), steps };
}

/* ------------------------------------------------------------------------------------------------------ */
/* Payer shock across a bank's book                                                                        */
/* ------------------------------------------------------------------------------------------------------ */

/** A borrower in the bank's book. */
export interface NetworkBorrower {
  id: string;
  name?: string;
  /** Cash on hand plus undrawn facilities: what absorbs a loss of money in. */
  cashBuffer: number;
  /** Average monthly money in. */
  monthlyIn: number;
  /** Average monthly money out (operating costs and debt service). Without it, months of buffer = buffer / monthly loss. */
  monthlyOut?: number;
  pd12m: number;
  /** Exposure at default to the bank. */
  ead: number;
  lgd: number;
}

/** A counterparty outside the book: a ministry, a retailer, a main contractor. */
export interface Counterparty { id: string; name?: string; kind?: 'government' | 'retailer' | 'corporate' | 'supplier' | 'lender' | string }

/** Borrower `borrower` gets `share` of its money in from `counterparty` (a Counterparty or another borrower's id). */
export interface PayerLink { borrower: string; counterparty: string; share: number }

/** Borrower `borrower` owes `creditor` (a supplier or lender: a Counterparty or another borrower) `amount`. */
export interface DebtLink { borrower: string; creditor: string; amount: number }

export interface ContagionBook {
  borrowers: NetworkBorrower[];
  counterparties?: Counterparty[];
  payers: PayerLink[];
  debts?: DebtLink[];
}

export interface PayerShockOptions {
  /**
   * The borrower's 12-month PD after a permanent fall in sales of `salesFall` (0..1). Plug in the engine's own
   * simulation here. Default: a documented stand-in, Φ⁻¹(PD′) = Φ⁻¹(PD) + slope·salesFall/(1 − salesFall) with
   * slope 4 (a 20% permanent fall moves the borrower one standard deviation nearer default).
   */
  pdAfter?: (id: string, salesFall: number) => number;
  /** Months of a borrower's money in from another borrower that are at risk when that one is distressed (default 3: receivables outstanding plus orders in the pipeline). */
  horizonMonths?: number;
}

export interface ShockedBorrower {
  id: string;
  name?: string;
  /** 'direct': paid by the shocked counterparty. 'knock-on': hit only through other borrowers. */
  channel: 'direct' | 'knock-on';
  /** Share of money in from the shocked counterparty. */
  dependence: number;
  /** Money in lost per month. */
  monthlyLoss: number;
  /** Months until the cash buffer is spent at the new rate; null when money in still covers money out. */
  monthsOfBuffer: number | null;
  pd: number;
  /** PD after the direct loss only. */
  pdDirect: number;
  /** PD after the second round through borrower-to-borrower links. */
  pdStressed: number;
  /** (pdStressed − pd) × EAD × LGD. */
  extraExpectedLoss: number;
}

export interface PayerShockResult {
  payer: string;
  cut: number;
  /** Everyone whose PD moved, the largest extra expected loss first. */
  hit: ShockedBorrower[];
  /** Σ (PD_stressed − PD) × EAD × LGD over the book. */
  extraExpectedLoss: number;
  /** The part of it that came from the second round: what a borrower-by-borrower review would miss. */
  knockOnExpectedLoss: number;
  /** Borrower exposure to the counterparty, as a share of the book's EAD. */
  exposedEadShare: number;
}

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim();

/** The stand-in PD mapping: a permanent sales fall moves the borrower towards default on the probit scale. */
export function defaultPdAfter(pd: number, salesFall: number, slope = 4): number {
  if (salesFall <= 0) return pd;
  if (salesFall >= 1) return 1;
  const p = Math.min(0.9999, Math.max(1e-6, pd));
  return normCdf(normInv(p) + (slope * salesFall) / (1 - salesFall));
}

/**
 * A named counterparty (id or name) cuts its payments by `cut` (1 = stops paying). For each borrower:
 *
 *  1. Direct round: money in lost = share × cut × monthly money in, treated as a permanent fall in sales of
 *     share × cut; months of buffer left at the new rate; PD from `pdAfter`.
 *  2. Second round: the distress of each borrower, h = (PD′ − PD)/(1 − PD) (how far it moved towards
 *     certain default), spreads through borrower-to-borrower links by DebtRank. A borrower is exposed to
 *     another when that one pays it (share × monthly money in × `horizonMonths`) or owes it (the debt), against
 *     its cash buffer. Final PD = PD + h_final·(1 − PD), never below the direct-round PD.
 *
 * Extra expected loss = Σ (PD_stressed − PD) × EAD × LGD. Only a bank sees all of the links; each borrower
 * alone sees just its own.
 */
export function payerShock(book: ContagionBook, payer: string, cut: number, o: PayerShockOptions = {}): PayerShockResult {
  const c = Math.min(1, Math.max(0, cut));
  const B = book.borrowers;
  const n = B.length;
  const byId = new Map(B.map((b, i) => [b.id, i]));
  const target = normName(payer);
  const ids = new Set<string>([payer]);
  for (const cp of book.counterparties ?? []) if (normName(cp.id) === target || (cp.name && normName(cp.name) === target)) ids.add(cp.id);
  for (const b of B) if (normName(b.id) === target || (b.name && normName(b.name) === target)) ids.add(b.id);
  const isPayer = (x: string) => ids.has(x) || normName(x) === target;
  const pdAfter = o.pdAfter ?? ((id: string, fall: number) => defaultPdAfter(B[byId.get(id)!]!.pd12m, fall));
  const horizon = o.horizonMonths ?? 3;

  // 1. direct round
  const dep = new Array<number>(n).fill(0);
  for (const l of book.payers) { const i = byId.get(l.borrower); if (i !== undefined && isPayer(l.counterparty)) dep[i] = dep[i]! + l.share; }
  const pdDirect = B.map((b, i) => {
    const fall = Math.min(1, dep[i]! * c);
    return fall > 0 ? Math.max(b.pd12m, Math.min(1, pdAfter(b.id, fall))) : b.pd12m;
  });

  // 2. second round: borrower-to-borrower exposures, then DebtRank seeded with the direct distress
  const exposure = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (const l of book.payers) {
    const i = byId.get(l.borrower), j = byId.get(l.counterparty); // j pays i: i loses sales if j is distressed
    if (i !== undefined && j !== undefined && i !== j) exposure[i]![j] = exposure[i]![j]! + l.share * B[i]!.monthlyIn * horizon;
  }
  for (const d of book.debts ?? []) {
    const i = byId.get(d.creditor), j = byId.get(d.borrower); // j owes i: i loses the receivable if j is distressed
    if (i !== undefined && j !== undefined && i !== j) exposure[i]![j] = exposure[i]![j]! + d.amount;
  }
  const shocked: Record<number, number> = {};
  B.forEach((b, i) => { if (pdDirect[i]! > b.pd12m) shocked[i] = (pdDirect[i]! - b.pd12m) / Math.max(1e-12, 1 - b.pd12m); });
  const dr = debtRank(exposure, B.map((b) => Math.max(0, b.cashBuffer)), shocked);
  const pdStressed = B.map((b, i) => Math.max(pdDirect[i]!, Math.min(1, b.pd12m + dr.h[i]! * (1 - b.pd12m))));

  const hit: ShockedBorrower[] = [];
  let extra = 0, knockOn = 0, exposed = 0;
  const totalEad = B.reduce((a, b) => a + b.ead, 0);
  B.forEach((b, i) => {
    if (dep[i]! > 0) exposed += b.ead;
    const dEl = (pdStressed[i]! - b.pd12m) * b.ead * b.lgd;
    if (pdStressed[i]! <= b.pd12m + 1e-12) return;
    extra += dEl;
    knockOn += (pdStressed[i]! - pdDirect[i]!) * b.ead * b.lgd;
    const loss = dep[i]! * c * b.monthlyIn;
    const net = b.monthlyOut === undefined ? -loss : b.monthlyIn - loss - b.monthlyOut;
    hit.push({
      id: b.id, name: b.name, channel: dep[i]! > 0 ? 'direct' : 'knock-on', dependence: round(dep[i]!, 4),
      monthlyLoss: round(loss), monthsOfBuffer: net >= 0 ? null : round(Math.max(0, b.cashBuffer) / -net, 1),
      pd: b.pd12m, pdDirect: round(pdDirect[i]!, 5), pdStressed: round(pdStressed[i]!, 5), extraExpectedLoss: round(dEl),
    });
  });
  hit.sort((a, b) => b.extraExpectedLoss - a.extraExpectedLoss || b.pdStressed - b.pd - (a.pdStressed - a.pd));
  return { payer, cut: c, hit, extraExpectedLoss: round(extra), knockOnExpectedLoss: round(knockOn), exposedEadShare: round(totalEad > 0 ? exposed / totalEad : 0, 4) };
}
