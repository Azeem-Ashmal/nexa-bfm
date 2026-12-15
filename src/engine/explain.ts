/**
 * Reason codes: why the chance of default is what it is, in plain words, each with its measured weight.
 *
 * Every driver is set, one at a time, to where a healthy business of this size would have it, and the same
 * futures are run again (same random draws). The fall in the 12-month default chance is that driver's
 * contribution. Regulators expect a lender to be able to give these reasons for every decision; owners get
 * the same list read the other way round, as what would lower their price.
 */
import { creditView, type CreditOptions } from './credit.js';
import { weeklyOutgoings } from './forecast.js';
import type { Model } from './model.js';
import type { LoanScenario } from './scenario.js';
import { round } from './stats.js';

export interface Reason {
  id: string;
  /** Plain words, for the lender's file and for the owner. */
  text: string;
  /** How much lower the 12-month default chance would be with this driver at a healthy level. */
  pdDrop: number;
  pdDropLifetime: number;
}

export interface Explanation {
  pd12m: number;
  pdLifetime: number;
  reasons: Reason[];
  /** When no single driver moves a near-certain default: all the drivers fixed at once. */
  together: { drivers: string[]; pdDrop: number; pdDropLifetime: number } | null;
}

export interface Driver { id: string; text: (m: Model) => string; applies: (m: Model) => boolean; healthy: (m: Model) => Model }

export const DRIVERS: Driver[] = [
  {
    id: 'cushion', text: () => 'Little cash in the bank against normal spending.',
    applies: (m) => m.cash0 < 4 * weeklyOutgoings(m),
    healthy: (m) => ({ ...m, cash0: 4 * weeklyOutgoings(m) }),
  },
  {
    id: 'trend', text: (m) => `Sales are falling (about ${Math.round(-m.growthPerYear * 100)}% a year).`,
    applies: (m) => m.growthPerYear < -0.01,
    healthy: (m) => ({ ...m, growthPerYear: 0 }),
  },
  {
    id: 'margin', text: (m) => `Suppliers take a large share of sales (${Math.round(m.variableRatio * 100)} halalas in every riyal).`,
    applies: (m) => m.variableRatio > 0.3,
    healthy: (m) => ({ ...m, variableRatio: m.variableRatio * 0.95 }),
  },
  {
    id: 'debt', text: () => 'Existing loan payments take a large part of the cash the business makes.',
    applies: (m) => m.patterns.some((p) => p.flow === 'debt'),
    healthy: (m) => ({ ...m, patterns: m.patterns.map((p) => (p.flow === 'debt' ? { ...p, amount: p.amount * 0.5 } : p)) }),
  },
  {
    id: 'drawings', text: () => 'Owner drawings are high for what the business makes.',
    applies: (m) => m.patterns.some((p) => p.flow === 'owner'),
    healthy: (m) => ({ ...m, patterns: m.patterns.map((p) => (p.flow === 'owner' ? { ...p, amount: p.amount * 0.7 } : p)) }),
  },
  {
    id: 'volatility', text: () => 'Sales swing a lot from week to week and month to month.',
    applies: (m) => m.sigmaMonth > 0.08,
    healthy: (m) => ({ ...m, sigmaMonth: 0.08, sigmaWeek: Math.min(m.sigmaWeek, 0.1), weeklyResiduals: m.weeklyResiduals.map((r) => r * Math.min(1, 0.1 / Math.max(1e-9, m.sigmaWeek))) }),
  },
  {
    id: 'concentration', text: (m) => `One customer pays ${Math.round(m.largestPayerShare * 100)}% of the money in.`,
    applies: (m) => m.largestPayerShare > 0.2,
    healthy: (m) => ({ ...m, largestPayerShare: 0.15 }),
  },
  {
    id: 'thinData', text: () => 'The statements are short or patchy, so the outlook is less certain.',
    applies: (m) => m.paramUncertainty.levelSd > 0.06 || m.paramUncertainty.growthSd > 0.12 || m.monthsHeld < 12,
    healthy: (m) => ({ ...m, paramUncertainty: { levelSd: Math.min(m.paramUncertainty.levelSd, 0.04), growthSd: Math.min(m.paramUncertainty.growthSd, 0.08) } }),
  },
  {
    id: 'oneOffs', text: () => 'Large one-off payments come often.',
    applies: (m) => m.lumps !== null,
    healthy: (m) => ({ ...m, lumps: null, otherWeekly: m.otherSmallWeekly }),
  },
];

/** Reasons for the default chance, largest first. Only drivers that measurably raise it are listed. */
export function explainDefault(m: Model, loan: LoanScenario | null, o: CreditOptions = {}): Explanation {
  const opts = { paths: 400, ...o };
  const base = creditView(m, loan, opts);
  const reasons: Reason[] = [];
  if (base.pdLifetime >= 0.005) {
    for (const d of DRIVERS) {
      if (!d.applies(m)) continue;
      const c = creditView(d.healthy(m), loan, opts);
      const drop = base.pd12m - c.pd12m, dropL = base.pdLifetime - c.pdLifetime;
      if (drop >= 0.005 || dropL >= 0.01) reasons.push({ id: d.id, text: d.text(m), pdDrop: round(drop, 4), pdDropLifetime: round(dropL, 4) });
    }
  }
  reasons.sort((a, b) => b.pdDrop - a.pdDrop || b.pdDropLifetime - a.pdDropLifetime);
  // when the chance is near certain, no single fix moves it: say what fixing everything at once would do
  let together: Explanation['together'] = null;
  const applicable = DRIVERS.filter((d) => d.applies(m));
  if (base.pd12m >= 0.5 && applicable.length > 1 && !reasons.some((r) => r.pdDrop >= 0.05)) {
    const all = applicable.reduce((mm, d) => d.healthy(mm), m);
    const c = creditView(all, loan, opts);
    together = { drivers: applicable.map((d) => d.id), pdDrop: round(base.pd12m - c.pd12m, 4), pdDropLifetime: round(base.pdLifetime - c.pdLifetime, 4) };
  }
  return { pd12m: base.pd12m, pdLifetime: base.pdLifetime, reasons, together };
}
