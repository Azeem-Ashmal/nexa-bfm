/**
 * Dates as plain day numbers (days since 1970-01-01, UTC) so the engine never trips over time zones.
 * Hijri dates come from the Umm al-Qura calendar built into every modern JavaScript runtime.
 */
export type ISODate = string; // YYYY-MM-DD
export type MonthKey = string; // YYYY-MM

const MS_PER_DAY = 86_400_000;

// Both conversions are pure and hit the same few thousand dates over and over (every simulated path, every backtest
// origin), so each answer is remembered. The number of distinct dates is small, so the caches stay small.
const toDayCache = new Map<ISODate, number>();
const fromDayCache = new Map<number, ISODate>();

export function toDay(iso: ISODate): number {
  let d = toDayCache.get(iso);
  if (d === undefined) {
    d = Math.round(Date.parse(`${iso}T00:00:00Z`) / MS_PER_DAY);
    toDayCache.set(iso, d);
  }
  return d;
}

export function fromDay(day: number): ISODate {
  let s = fromDayCache.get(day);
  if (s === undefined) {
    s = new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
    fromDayCache.set(day, s);
  }
  return s;
}

export function addDays(iso: ISODate, n: number): ISODate {
  return fromDay(toDay(iso) + n);
}

/** 0 = Sunday … 6 = Saturday. In Saudi Arabia Friday (5) and Saturday (6) are the weekend. */
export function weekday(day: number): number {
  return (((Math.floor(day) + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday (4)
}

export function isWeekend(day: number): boolean {
  const d = weekday(day);
  return d === 5 || d === 6;
}

export function monthOf(iso: ISODate): MonthKey {
  return iso.slice(0, 7);
}

export function monthOfDay(day: number): MonthKey {
  return fromDay(day).slice(0, 7);
}

export function addMonths(month: MonthKey, n: number): MonthKey {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12);
  const nm = idx - ny * 12 + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

export function monthsBetween(a: MonthKey, b: MonthKey): number {
  const [ay, am] = a.split('-').map(Number) as [number, number];
  const [by, bm] = b.split('-').map(Number) as [number, number];
  return (by - ay) * 12 + (bm - am);
}

export function firstDayOfMonth(month: MonthKey): number {
  return toDay(`${month}-01`);
}

export function daysInMonth(month: MonthKey): number {
  return firstDayOfMonth(addMonths(month, 1)) - firstDayOfMonth(month);
}

export function lastDayOfMonth(month: MonthKey): number {
  return firstDayOfMonth(addMonths(month, 1)) - 1;
}

/** The day in a month, capped at the month's last day (the 31st becomes the 30th in a 30-day month). */
export function dayInMonth(month: MonthKey, dom: number): number {
  return firstDayOfMonth(month) + Math.min(dom, daysInMonth(month)) - 1;
}

export function dayOfMonth(day: number): number {
  return new Date(day * MS_PER_DAY).getUTCDate();
}

export function monthNumber(day: number): number {
  return new Date(day * MS_PER_DAY).getUTCMonth() + 1;
}

// ------------------------------------------------------------------ Hijri calendar

export interface HijriDate { year: number; month: number; day: number }

const hijriFormat = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
  timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric',
});
const hijriCache = new Map<number, HijriDate>();

export function hijri(day: number): HijriDate {
  const hit = hijriCache.get(day);
  if (hit) return hit;
  let year = 0, month = 0, dd = 0;
  for (const p of hijriFormat.formatToParts(new Date(day * MS_PER_DAY))) {
    if (p.type === 'year') year = parseInt(p.value, 10);
    else if (p.type === 'month') month = parseInt(p.value, 10);
    else if (p.type === 'day') dd = parseInt(p.value, 10);
  }
  const h = { year, month, day: dd };
  hijriCache.set(day, h);
  return h;
}

/**
 * Calendar moments that move Saudi trading. Ramadan and the two Eids move about 11 days earlier every
 * Gregorian year, so they are found by Hijri date, never by Gregorian month.
 */
export type CalendarEvent = 'pre-ramadan' | 'ramadan' | 'eid-al-fitr' | 'eid-al-adha' | 'national-holiday' | 'none';

export const EVENTS: Exclude<CalendarEvent, 'none'>[] = ['pre-ramadan', 'ramadan', 'eid-al-fitr', 'eid-al-adha', 'national-holiday'];

export function eventOf(day: number): CalendarEvent {
  const h = hijri(day);
  if (h.month === 9) return 'ramadan';
  if (h.month === 10 && h.day <= 4) return 'eid-al-fitr';
  if (h.month === 12 && h.day >= 9 && h.day <= 13) return 'eid-al-adha';
  if (h.month === 8 && h.day >= 15) return 'pre-ramadan';
  const md = fromDay(day).slice(5);
  if (md === '09-23' || md === '02-22') return 'national-holiday'; // National Day, Founding Day
  return 'none';
}

export function formatDayMonth(iso: ISODate): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function formatMonth(month: MonthKey): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
}
