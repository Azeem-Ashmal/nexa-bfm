/**
 * The owner's everyday questions, answered from the same forecast the rest of BFM uses:
 *   - "Can I afford it?": hiring, a one-off spend, paying myself more, a change in sales, losing the biggest
 *     customer, alone or together, run on the same futures as the page's forecast;
 *   - "What bills are coming?": every known payment and VAT bill, week by week, with the cash left after;
 *   - "Who owes me?": customers who pay on a rhythm, when each is next expected and who is late;
 *   - "This week's note": a short message, in English or Arabic, that fits on a phone.
 *
 * Nothing here sets or decides anything Nexa owns. It reads BFM's own forecast and the statements.
 */
import { fromDay, toDay, type ISODate } from './dates.js';
import { forecast13, type Forecast13 } from './forecast.js';
import { receiptRhythms, type Model } from './model.js';
import type { Plan } from './plan.js';
import { NO_LEVERS, type Levers } from './scenario.js';
import type { ScheduledPayment } from './schedule.js';
import { round } from './stats.js';

// ---------- Can I afford it?

/** What the owner is thinking of doing. Leave a field out (or at zero) to leave it off. */
export interface AffordInput {
  /** A new hire, all in, per month (SAR). */
  hireMonthly?: number;
  /** A one-off spend today: stock, equipment, a fit-out (SAR). */
  spendNow?: number;
  /** More taken out by the owner each month (SAR). */
  payMyselfMonthly?: number;
  /** Sales from today, up or down, e.g. -0.1 = 10% lower. */
  salesChange?: number;
  /** The largest customer stops paying from today. */
  loseBiggestCustomer?: boolean;
}

export interface AffordResult {
  /** The most likely cash at the end of each of the 13 weeks, with the plan made. */
  p50: number[];
  lowest: { weekStart: ISODate; p50: number };
  endP50: number;
  /** Chance of going past the overdraft limit (below zero when there is none) at any point in 13 weeks. */
  trouble: number;
  verdict: 'yes' | 'tight' | 'no';
  /**
   * The largest one-off spend today that, with everything else switched on, still keeps the chance of trouble at
   * 1 in 10 or less. 0 when even no spend is safe.
   */
  maxSpendNow: number;
}

/** The chance of trouble the page shows: past the overdraft limit, or below zero when there is none. */
export const troubleOf = (f: Pick<Forecast13, 'overdraftLimit' | 'probBeyondLimit' | 'probBelowZero'>) => (f.overdraftLimit ? f.probBeyondLimit : f.probBelowZero);

/** A plan counts as affordable when trouble stays at 1 in 20 or less, and tight up to 1 in 10 (the safe-loan line). */
export const AFFORD_SAFE = 0.05;
export const AFFORD_TIGHT = 0.1;

export function affordLevers(x: AffordInput): Levers {
  const monthlyToWeekly = 12 / 52;
  return {
    ...NO_LEVERS,
    extraWeeklyCost: (Math.max(0, x.hireMonthly ?? 0) + Math.max(0, x.payMyselfMonthly ?? 0)) * monthlyToWeekly,
    cashReleased: -Math.max(0, x.spendNow ?? 0),
    salesChangePct: Math.max(-1, x.salesChange ?? 0),
    largestPayerLost: x.loseBiggestCustomer === true,
  };
}

/** Run the plan on the same futures as the page's forecast (same seed, same number of paths). */
export function afford(m: Model, x: AffordInput, o: { paths: number; bandK: number }): AffordResult {
  const run = (spend: number) => forecast13(m, { paths: o.paths, bandK: o.bandK, levers: affordLevers({ ...x, spendNow: spend }) });
  const spend = Math.max(0, x.spendNow ?? 0);
  const f = run(spend);
  const trouble = troubleOf(f);
  // the largest spend today that keeps trouble at 1 in 10 or less, found by halving (to the nearest SAR 1,000)
  let maxSpendNow = 0;
  if (troubleOf(run(0)) <= AFFORD_TIGHT) {
    let lo = 0, hi = Math.max(10_000, m.cash0 + m.overdraftLimit + f.breakdown.moneyIn);
    if (troubleOf(run(hi)) <= AFFORD_TIGHT) lo = hi;
    while (hi - lo > 1000) {
      const mid = (lo + hi) / 2;
      if (troubleOf(run(mid)) <= AFFORD_TIGHT) lo = mid; else hi = mid;
    }
    maxSpendNow = Math.floor(lo / 1000) * 1000;
  }
  return {
    p50: f.weeks.map((w) => w.p50),
    lowest: { weekStart: f.lowest.weekStart, p50: f.lowest.p50 },
    endP50: f.endP50,
    trouble,
    verdict: trouble <= AFFORD_SAFE ? 'yes' : trouble <= AFFORD_TIGHT ? 'tight' : 'no',
    maxSpendNow,
  };
}

// ---------- names the owner would use

const ACRONYMS = new Set(['STC', 'GOSI', 'SADAD', 'ZATCA', 'WPS', 'ATM', 'VAT', 'SAR', 'NWC', 'SEC']);
/** "SAUDI ELECTRICITY CO" → "Saudi Electricity Co"; a short one-word name (STC) and known acronyms stay in capitals. */
export function prettyName(s: string): string {
  if (s !== s.toUpperCase() || /^[A-Z0-9&]{2,4}$/.test(s)) return s;
  return s.split(/\s+/).map((w) => (ACRONYMS.has(w) ? w : w.charAt(0) + w.slice(1).toLowerCase())).join(' ');
}

/** A payment as the owner would name it, in English. */
export function billLabel(p: Pick<ScheduledPayment, 'what' | 'counterparty' | 'flow'>): string {
  const what = p.what.replace(/\s*\(.*\)$/, '');
  if (p.flow === 'owner' || /^Owner drawings/.test(what)) return 'Owner drawings';
  const loan = /^Loan instalment, (.+)$/.exec(what);
  if (loan) return `${loan[1]} instalment`;
  if (what === 'Utilities and bills' && p.counterparty) return prettyName(p.counterparty);
  if (/^ATM WITHDRAWAL$/i.test(what)) return 'Cash withdrawal';
  if (what === 'VAT') return 'VAT';
  return prettyName(what);
}

/** The same in Arabic. Names of companies and lenders stay as the bank writes them. */
export function billLabelAr(p: Pick<ScheduledPayment, 'what' | 'counterparty' | 'flow'>): string {
  const what = p.what.replace(/\s*\(.*\)$/, '');
  if (p.flow === 'owner' || /^Owner drawings/.test(what)) return 'مسحوبات المالك';
  const loan = /^Loan instalment, (.+)$/.exec(what);
  if (loan) return `قسط ${loan[1]}`;
  if (what === 'Utilities and bills') {
    if (/ELECTRIC/i.test(p.counterparty)) return 'الكهرباء';
    if (/WATER|NWC/i.test(p.counterparty)) return 'المياه';
    if (/\b(STC|MOBILY|ZAIN)\b/i.test(p.counterparty)) return `الاتصالات (${p.counterparty})`;
    return 'فواتير الخدمات';
  }
  const fixed: Record<string, string> = {
    Payroll: 'الرواتب', GOSI: 'التأمينات الاجتماعية', Rent: 'الإيجار', Zakat: 'الزكاة', 'Government fees': 'الرسوم الحكومية',
    VAT: 'ضريبة القيمة المضافة', 'ACCOUNT MAINTENANCE FEE': 'رسوم الحساب', 'ATM WITHDRAWAL': 'سحب نقدي', 'RETURNED ITEM FEE': 'رسوم شيك مرتجع',
  };
  return fixed[what] ?? fixed[what.toUpperCase()] ?? billLabel(p);
}

// ---------- bills coming up

export interface BillItem { date: ISODate; label: string; labelAr: string; amount: number; kind: 'payment' | 'vat'; note?: string }
export interface BillWeek {
  weekStart: ISODate;
  items: BillItem[];
  /** Payments too small to list one by one, added together. */
  small: { count: number; amount: number };
  /** Most likely and cautious (1 in 10) cash at the end of the week, after these bills. */
  p50: number;
  p10: number;
  tightest: boolean;
}

const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Every known payment and VAT bill in the 13 weeks, grouped by the forecast's weeks, largest first within a week. */
export function billWeeks(f: Forecast13): BillWeek[] {
  const smallBelow = Math.max(250, f.safetyLine * 0.01);
  const items: BillItem[] = [
    ...f.payments.map((p): BillItem => ({
      date: p.date, label: billLabel(p), labelAr: billLabelAr(p), amount: p.amount, kind: 'payment',
      note: p.source === 'bureau' ? 'from the credit report' : /\(seen once/.test(p.what) ? 'seen once before, expected again' : undefined,
    })),
    ...f.vat.map((v): BillItem => {
      const month = MONTHS_EN[Number(v.periodEnd.slice(5, 7)) - 1];
      return { date: v.due, label: `VAT to ${month}`, labelAr: 'ضريبة القيمة المضافة', amount: v.p50, kind: 'vat', note: v.filed ? undefined : `an estimate: the period is still open (range ${Math.round(v.p10).toLocaleString('en-US')}–${Math.round(v.p90).toLocaleString('en-US')})` };
    }),
  ];
  const lowStart = f.lowest.weekStart;
  return f.weeks.map((w) => {
    const from = w.weekStart, to = fromDay(toDay(w.weekStart) + 7);
    const inWeek = items.filter((x) => x.date >= from && x.date < to).sort((a, b) => b.amount - a.amount);
    const big = inWeek.filter((x) => x.amount >= smallBelow || x.kind === 'vat');
    const small = inWeek.filter((x) => !big.includes(x));
    return {
      weekStart: w.weekStart, items: big, small: { count: small.length, amount: round(small.reduce((s, x) => s + x.amount, 0)) },
      p50: w.p50, p10: w.p10, tightest: w.weekStart === lowStart,
    };
  });
}

// ---------- customers who pay on a rhythm

export interface PayerStatus {
  payer: string;
  everyDays: number;
  amount: number;
  lastPaid: ISODate;
  nextExpected: ISODate;
  /** Share of all money in over the last year. */
  share: number;
  status: 'on-time' | 'due' | 'late' | 'stopped';
  /** Days past the usual date (0 unless late or stopped). */
  daysLate: number;
}

export interface PayerDelay { payer: string; lowNow: number; lowLate: number; troubleNow: number; troubleLate: number }

/** A customer counts as late once it is this many days past its usual date. */
export const LATE_AFTER_DAYS = 4;

/** Customers who pay on a rhythm, biggest first, with when each is next expected and who is late. */
export function payerStatuses(m: Model): PayerStatus[] {
  return receiptRhythms(m.history, m.asOf)
    .filter((r) => m.asOf - r.lastDay <= Math.max(120, 3 * r.everyDays))
    .map((r): PayerStatus => {
      const next = r.lastDay + Math.round(r.everyDays);
      const over = m.asOf - next;
      const status = !r.expected ? 'stopped' : over >= LATE_AFTER_DAYS ? 'late' : next - m.asOf < 7 ? 'due' : 'on-time';
      return {
        payer: r.payer, everyDays: round(r.everyDays, 1), amount: round(r.amount), lastPaid: fromDay(r.lastDay), nextExpected: fromDay(next),
        share: round(r.share, 3), status, daysLate: status === 'late' || status === 'stopped' ? Math.max(0, over) : 0,
      };
    })
    .sort((a, b) => b.share - a.share);
}

/** What happens to the next 13 weeks if the biggest customer the forecast counts on pays a month late. */
export function payerDelay(m: Model, base: Forecast13, o: { paths: number; bandK: number }): PayerDelay | null {
  const biggest = [...m.receipts].sort((a, b) => b.share - a.share)[0];
  if (!biggest) return null;
  const late = forecast13({ ...m, receipts: m.receipts.map((r) => (r === biggest ? { ...r, lastDay: r.lastDay + 30 } : r)) }, o);
  return { payer: biggest.payer, lowNow: base.lowest.p50, lowLate: late.lowest.p50, troubleNow: troubleOf(base), troubleLate: troubleOf(late) };
}

// ---------- this week's note

export type NoteLang = 'en' | 'ar';
export interface WeeklyNote { lang: NoteLang; title: string; week: string; lines: string[] }

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const dayMonth = (iso: string, lang: NoteLang) => `${Number(iso.slice(8, 10))} ${(lang === 'ar' ? MONTHS_AR : MONTHS_EN)[Number(iso.slice(5, 7)) - 1]}`;
const riyals = (x: number) => Math.round(x).toLocaleString('en-US');
const round1k = (x: number) => Math.round(x / 1000) * 1000;
const pctText = (p: number) => (p < 0.01 ? 'under 1%' : `${Math.round(p * 100)}%`);
const pctAr = (p: number) => (p < 0.01 ? 'أقل من 1%' : `${Math.round(p * 100)}%`);

/** The measured change worth the most cash over a year, as a line for the note. */
function oneThing(plan: Plan | null, lang: NoteLang): string | null {
  const best = (plan?.actions ?? [])
    .filter((x) => x.kind === 'measured' && x.before && x.after)
    .map((x) => ({ x, gain: x.after!.cashIn12Months - x.before!.cashIn12Months }))
    .filter((y) => y.gain >= 1000)
    .sort((a, b) => b.gain - a.gain)[0];
  if (!best) return null;
  const { x, gain } = best;
  if (lang === 'en') return `One thing to do: ${x.title.charAt(0).toLowerCase()}${x.title.slice(1)}. It is worth about SAR ${riyals(round1k(gain))} over a year.`;
  const day = x.levers?.instalmentDay;
  const ar: Record<string, string> = {
    suppliers: 'اشترِ من الموردين بسعر أقل بنسبة 5%',
    drawings: 'خفّض مسحوبات المالك بنسبة 30% لفترة',
    other: 'خفّض المصروفات غير المنتظمة بنسبة 15%',
    rent: 'اطلب من المالك أن يكون الإيجار شهريًا',
    instalmentDay: `انقل موعد أقساط التمويل إلى يوم ${day ?? ''} من الشهر`,
  };
  const what = ar[x.id];
  return what ? `خطوة واحدة: ${what}، وقيمتها حوالي ${riyals(round1k(gain))} ريال خلال سنة.` : null;
}

/**
 * A short note for the owner, in English or Arabic: cash today, the tightest week ahead, what is due this week,
 * any customer who is late, and the one change worth the most. Built from figures already on the page.
 */
export function weeklyNote(a: { name: string; asOf: ISODate; position: { cash: number }; forecast: Forecast13 | null; plan: Plan | null; payers?: PayerStatus[] | null }, lang: NoteLang): WeeklyNote | null {
  const f = a.forecast;
  if (!f) return null;
  const en = lang === 'en';
  const lines: string[] = [];
  lines.push(en ? `Cash today: SAR ${riyals(a.position.cash)}.` : `الرصيد اليوم: ${riyals(a.position.cash)} ريال.`);

  const trouble = troubleOf(f);
  const low = f.lowest;
  const limit = f.overdraftLimit > 0;
  if (trouble >= AFFORD_SAFE) {
    lines.push(en
      ? `Watch the week of ${dayMonth(low.weekStart, lang)}: there is a ${pctText(trouble)} chance of going ${limit ? 'past your overdraft limit' : 'below zero'} in the next 13 weeks.`
      : `انتبه لأسبوع ${dayMonth(low.weekStart, lang)}: احتمال ${limit ? 'تجاوز حد السحب على المكشوف' : 'نزول الرصيد تحت الصفر'} خلال 13 أسبوعًا هو ${pctAr(trouble)}.`);
  } else {
    lines.push(en
      ? `Tightest point ahead: about SAR ${riyals(round1k(low.p50))} in the week of ${dayMonth(low.weekStart, lang)}. You stay safe.`
      : `أدنى رصيد متوقع: حوالي ${riyals(round1k(low.p50))} ريال في أسبوع ${dayMonth(low.weekStart, lang)}. وضعك آمن.`);
  }

  const week = billWeeks(f)[0];
  const due = (week?.items ?? []).slice(0, 3);
  if (due.length) {
    const list = due.map((x) => (en ? `${x.label === 'Owner drawings' ? 'owner drawings' : x.label} SAR ${riyals(x.amount)}` : `${x.labelAr} ${riyals(x.amount)} ريال`));
    lines.push(en ? `Due this week: ${list.join(', ')}.` : `مستحق هذا الأسبوع: ${list.join('، ')}.`);
  } else {
    lines.push(en ? 'Nothing large is due this week.' : 'لا توجد مدفوعات كبيرة مستحقة هذا الأسبوع.');
  }

  const late = (a.payers ?? []).find((p) => p.status === 'late');
  if (late) {
    lines.push(en
      ? `Late: ${late.payer} usually pays about SAR ${riyals(late.amount)} and was due on ${dayMonth(late.nextExpected, lang)}.`
      : `متأخر: ${late.payer} يدفع عادة حوالي ${riyals(late.amount)} ريال، وكان موعده ${dayMonth(late.nextExpected, lang)}.`);
  }

  const act = oneThing(a.plan, lang);
  if (act) lines.push(act);
  return { lang, title: a.name, week: en ? `Week of ${dayMonth(a.asOf, lang)}` : `أسبوع ${dayMonth(a.asOf, lang)}`, lines };
}
