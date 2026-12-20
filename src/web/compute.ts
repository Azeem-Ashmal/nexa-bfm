/**
 * Every heavy calculation the screens ask for, in one place, so it can run in a background worker (the page
 * stays smooth while the numbers are worked out) or, if workers are not available, on the page itself.
 * The same code either way: the figures do not depend on where they were worked out.
 */
import {
  afford, analyse, asKnownOn, assessLoan, buildModel, creditView, defaultAsOf, explainDefault, matchedSchedule, maxSafeLoan, reviewAdvice,
  type AffordInput, type AffordResult, type Analysis, type CreditView, type CustomerData, type Explanation, type LoanScenario, type MatchedSchedule, type Model, type SafeLoan,
} from '../engine/index.js';
import { toDay } from '../engine/dates.js';

type ReviewResult = ReturnType<typeof reviewAdvice>;
type Limits = { turnoverCapShare: number; debtCoverFloor: number; productMaximum: number | undefined };
type Credit = { lgd: number; costOfFunds: number };

/** Futures run for the page's forecast. */
export const FORECAST_PATHS = 1500;

export type Request =
  | { kind: 'load'; key: string; data?: CustomerData; asOf?: string; /** An analysis already worked out for this business at its latest date (made when the site was built). */ ready?: LoadResult }
  | { kind: 'assess'; loan: LoanScenario; bandK: number; debtCoverFloor: number }
  | { kind: 'safe'; loan: LoanScenario; bandK: number; limits: Limits }
  | { kind: 'lender'; loan: LoanScenario; bandK: number; credit: Credit }
  | { kind: 'afford'; plan: AffordInput; bandK: number };

export interface LoadResult { asOf: string; latest: string; a: Analysis; review: ReviewResult }
export interface LenderResult { cv: CreditView; ms: MatchedSchedule | null; why: Explanation }

interface Cached { a: Analysis; review: ReviewResult; asOf: string; data: CustomerData; model: Model | null }

/** Raised when the calculator no longer holds the business asked about; the page then sends it again. */
export const NEED_DATA = 'need-data';

/** What one calculator remembers: the last few businesses sent to it and their finished analyses, so going back to one is instant. */
export class Computer {
  private raws = new Map<string, CustomerData>();
  private cache = new Map<string, Cached>();
  private current: Cached | null = null;

  handle(r: Request): unknown {
    switch (r.kind) {
      case 'load': return this.load(r);
      case 'assess': return assessLoan(this.need().model, r.loan, { paths: 800, bandK: r.bandK, debtCoverFloor: r.debtCoverFloor });
      case 'safe': return maxSafeLoan(this.need().model, r.loan, { paths: 500, bandK: r.bandK, limits: r.limits }) satisfies SafeLoan;
      // the same number of futures as the page's forecast and the same seed, so "now" matches the figures above it
      case 'afford': return afford(this.need().model, r.plan, { paths: FORECAST_PATHS, bandK: r.bandK }) satisfies AffordResult;
      case 'lender': {
        const { model } = this.need();
        const cv = creditView(model, r.loan, { paths: 800, bandK: r.bandK, ...r.credit });
        const ms = matchedSchedule(model, r.loan, { paths: 500, bandK: r.bandK });
        // the same paths as the lender's figure, so the reasons start from exactly that default chance
        const why = explainDefault(model, r.loan, { paths: 800, bandK: r.bandK, ...r.credit });
        return { cv, ms, why } satisfies LenderResult;
      }
    }
  }

  private need(): { model: Model } {
    const c = this.current;
    if (!c) throw new Error('No business is loaded yet.');
    // a ready-made analysis comes without its model; the model is quick to build, so it is built only when a loan or lender screen needs it
    c.model ??= buildModel(c.data, toDay(c.asOf));
    return { model: c.model };
  }

  private load(r: Extract<Request, { kind: 'load' }>): LoadResult {
    if (r.data) {
      this.raws.delete(r.key); this.raws.set(r.key, r.data);
      if (this.raws.size > 4) this.raws.delete(this.raws.keys().next().value!);
      // a business sent again may have changed: forget what was worked out from the earlier copy
      for (const k of [...this.cache.keys()]) if (k.startsWith(`${r.key}|`)) this.cache.delete(k);
    }
    const raw = this.raws.get(r.key);
    if (!raw) throw new Error(NEED_DATA);
    const latest = defaultAsOf(raw);
    const asOf = r.asOf && r.asOf < latest ? r.asOf : latest;
    const ck = `${r.key}|${asOf}`;
    if (r.ready && asOf === latest && r.ready.asOf === asOf && !this.cache.has(ck)) {
      this.cache.set(ck, { a: r.ready.a, review: r.ready.review, asOf, data: raw, model: null });
    }
    const hit = this.cache.get(ck);
    if (hit) {
      this.cache.delete(ck); this.cache.set(ck, hit); // newest last
      this.current = hit;
      return { asOf, latest, a: hit.a, review: hit.review };
    }
    // standing on a past date: the model sees only what was known then
    const data = asOf === latest ? raw : asKnownOn(raw, toDay(asOf));
    const a = analyse(data, asOf, { paths: FORECAST_PATHS, planPaths: 400 });
    const model = buildModel(data, toDay(asOf));
    const now = toDay(asOf);
    const review = a.forecast ? reviewAdvice(data, now - 112, now, { paths: 600, bandK: a.bandK }) : null;
    const entry: Cached = { a, review, asOf, data, model };
    this.cache.set(ck, entry);
    if (this.cache.size > 6) this.cache.delete(this.cache.keys().next().value!);
    this.current = entry;
    return { asOf, latest, a, review };
  }
}
