/**
 * What differs from one country to the next: the holidays that move trading, VAT, the words bank statements use,
 * and the words the owner reads. Saudi Arabia is the default and is never altered by anything here.
 *
 * The engine writes its sentences once, in Saudi terms. For another country `localise` swaps the terms in the
 * finished analysis, and the page does the same for its own text, so there is one set of sentences to keep right.
 * Internal labels (GOSI, "Income tax and zakat") stay as Nexa's line types name them.
 *
 * The weekend needs no setting: the weekly rhythm is learned from each business's own statements.
 */
import { dayOfMonth, EVENTS, eventOf, firstDayOfMonth, fromDay, lastDayOfMonth, addMonths, monthOfDay, toDay, weekday, type CalendarEvent } from './dates.js';

export type CountryId = 'SA' | 'GB';

export interface Country {
  id: CountryId;
  vatRate: number;
  /** The day VAT for a period is due. */
  vatDue: (periodEnd: number) => number;
  /**
   * The last day of the period a VAT payment settled, read from its date alone. Null where that is not used:
   * a Saudi business without returns keeps the filing rhythm it always had.
   */
  vatPeriodPaid: (paidOn: number) => number | null;
  /** The calendar events this country has. */
  events: readonly string[];
  /** The calendar event a day falls in, if any. */
  eventOf: (day: number) => CalendarEvent;
  /** Use the Saudi industry calendar figures as a starting point; otherwise no effect is assumed until seen. */
  industryPriors: boolean;
  /** Stand-in loan terms where the lender's own are not given. */
  loan: { annualRate: number; rateType: 'flat' | 'reducing'; feePct: number };
}

const endOfNextMonth = (periodEnd: number) => lastDayOfMonth(addMonths(monthOfDay(periodEnd), 1));

// ------------------------------------------------------------------ England and Wales bank holidays

/** Easter Sunday (Gregorian; the Meeus/Jones/Butcher rule). */
export function easter(year: number): number {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return toDay(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
}

const ukYears = new Map<number, Set<number>>();
/** Bank holidays with their substitute days, and Christmas, Boxing and New Year's Day themselves. One-off holidays are not listed. */
export function ukHolidays(year: number): Set<number> {
  const hit = ukYears.get(year);
  if (hit) return hit;
  const out = new Set<number>(), e = easter(year);
  const firstMonday = (month: string) => { let d = firstDayOfMonth(month); while (weekday(d) !== 1) d++; return d; };
  const lastMonday = (month: string) => { let d = lastDayOfMonth(month); while (weekday(d) !== 1) d--; return d; };
  for (const d of [e - 2, e + 1, firstMonday(`${year}-05`), lastMonday(`${year}-05`), lastMonday(`${year}-08`)]) out.add(d);
  // a fixed holiday on a weekend is also taken on the next weekday that is not one already
  for (const iso of [`${year}-01-01`, `${year}-12-25`, `${year}-12-26`]) out.add(toDay(iso));
  for (const iso of [`${year}-01-01`, `${year}-12-25`, `${year}-12-26`]) {
    let d = toDay(iso);
    if (weekday(d) !== 0 && weekday(d) !== 6) continue;
    while (weekday(d) === 0 || weekday(d) === 6 || out.has(d)) d++;
    out.add(d);
  }
  ukYears.set(year, out);
  return out;
}

export const COUNTRIES: Record<CountryId, Country> = {
  SA: { id: 'SA', vatRate: 0.15, vatDue: endOfNextMonth, vatPeriodPaid: () => null, events: EVENTS, eventOf, industryPriors: true, loan: { annualRate: 0.1, rateType: 'flat', feePct: 0.01 } },
  // HMRC: a return and its payment are due one calendar month and seven days after the period ends
  GB: {
    id: 'GB', events: ['national-holiday'], vatRate: 0.2, vatDue: (end) => endOfNextMonth(end) + 7,
    // paid by the 7th (a direct debit leaves about three working days later), so an early-month payment is for the period before last month
    vatPeriodPaid: (d) => lastDayOfMonth(addMonths(monthOfDay(d), dayOfMonth(d) <= 12 ? -2 : -1)),
    industryPriors: false, loan: { annualRate: 0.14, rateType: 'reducing', feePct: 0.03 },
    eventOf: (day) => (ukHolidays(Number(fromDay(day).slice(0, 4))).has(day) ? 'national-holiday' : 'none'),
  },
};
export const countryOf = (x: { country?: CountryId }): Country => COUNTRIES[x.country ?? 'SA'];

// ------------------------------------------------------------------ wording

/** Longer phrases first: each swap runs on the text the one before it left. */
const UK_WORDS: [RegExp, string][] = [
  [/([−-]?)\bSAR[ \u00a0]([−-]?)(?=\d)/g, '$1$2£'],
  [/\(SAR\)/g, '(£)'], [/>SAR</g, '>£<'],
  [/\bhalalas (of|in) every riyal\b/g, 'pence $1 every pound'], [/\bhalalas?\b/g, 'pence'], [/\briyals\b/g, 'pounds'], [/\briyal\b/g, 'pound'],
  [/\b(T|t)ax (?:and|&(?:amp;|#38;)?) zakat\b/g, '$1ax'], [/\bZakat\b/g, 'Corporation tax'], [/\bzakat\b/g, 'corporation tax'],
  [/\bGOSI\b/g, 'PAYE and National Insurance'], [/\bZATCA\b/g, 'HMRC'], [/ \/ SIMAH facilities/g, ' facilities'], [/\bSIMAH\b/g, 'credit report'],
  [/ \(WPS\)/g, ''], [/the right STC business plan/g, 'the right phone plan'],
  [/, the month after Eid/g, ''], [/\bRamadan(?:,| and) (?:the )?Eids?\b/g, 'bank holidays'], [/\bRamadan\b/g, 'bank holidays'],
  [/\bProfit rate\b/g, 'Interest rate'], [/\bprofit rate\b/g, 'interest rate'],
  [/\bCR number\b/g, 'Company number'], [/\bKhalid Al Otaibi, Saudi, 60\b/g, 'Jane Smith, British, 60'],
];

/** The engine's or the page's text in the words of the country. Running it twice changes nothing more. */
export function say(text: string, country: CountryId = 'SA'): string {
  if (country === 'SA') return text;
  let s = text;
  for (const [from, to] of UK_WORDS) s = s.replace(from, to);
  return s;
}

/** Every sentence in a finished result, in the words of the country. Saudi results are returned untouched. */
export function localise<T>(x: T, country: CountryId = 'SA'): T {
  if (country === 'SA') return x;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return say(v, country);
    if (Array.isArray(v)) return typeof v[0] === 'number' ? v : v.map(walk);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, y]) => [k, walk(y)]));
    return v;
  };
  return walk(x) as T;
}

// ------------------------------------------------------------------ which country a statement comes from

const UK_SIGNS = /\b(hmrc|bacs|faster payments?|fpi|fpo|sort code|gbp|paye|national insurance)\b|£/gi;
const SAUDI_SIGNS = /\b(sar|sadad|mada|zatca|gosi|wps|ejar|zakat|riyals?)\b|[\u0600-\u06FF]/i;

/** A UK statement says so in its words (HMRC, BACS, Faster Payment, £), more than once. Null when it says neither, or both. */
export function countryOfStatement(text: string): CountryId | null {
  const uk = (text.match(UK_SIGNS) ?? []).length >= 2, sa = SAUDI_SIGNS.test(text);
  return uk === sa ? null : uk ? 'GB' : 'SA';
}

/** The names a person would know the signs by, the most telling first. */
const SIGN_NAMES: Record<CountryId, [RegExp, string][]> = {
  GB: [[/\bhmrc\b/i, 'HMRC'], [/\b(faster payments?|fpi|fpo)\b/i, 'Faster Payments'], [/\bbacs\b/i, 'BACS'], [/\bpaye\b/i, 'PAYE'], [/\bnational insurance\b/i, 'National Insurance'], [/\bsort code\b/i, 'a sort code'], [/£|\bgbp\b/i, 'pounds']],
  SA: [[/\bsadad\b/i, 'SADAD'], [/\bmada\b/i, 'mada'], [/\bzatca\b/i, 'ZATCA'], [/\bgosi\b/i, 'GOSI'], [/\bzakat\b/i, 'zakat'], [/\bejar\b/i, 'Ejar'], [/\bwps\b/i, 'WPS'], [/\b(sar|riyals?)\b/i, 'riyals'], [/[\u0600-\u06FF]/, 'Arabic text']],
};
/** Up to two signs found in the statement, to say why it was read as this country's. */
export const signsOf = (text: string, country: CountryId): string[] => SIGN_NAMES[country].filter(([re]) => re.test(text)).slice(0, 2).map(([, name]) => name);
