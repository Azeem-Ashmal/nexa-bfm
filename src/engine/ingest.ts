/**
 * Turns real exports into the shape the engine reads (`CustomerData`).
 *
 * Nexa normally hands BFM labelled, marked, period-checked lines. A plain bank export has none of that, so
 * this module stands in for Nexa's statement-line typing when the file does not carry it:
 *   - reads CSV / TSV (quoted fields, either delimiter, BOM, English or Arabic headers) and finds the columns;
 *   - reads dates (ISO, day-first or month-first, month names, Excel serials) and numbers (commas, brackets, CR/DR);
 *   - labels each line and sets the marks the engine relies on, by keyword rules (English and Arabic).
 *     If the file already has `label` / `marks` columns (a Nexa export), those are used as they are;
 *   - pairs transfers between the business's own accounts;
 *   - works out which months each statement covers, so a month with no statement is "not held", never zero.
 * Pure TypeScript with no Node or browser APIs, like the rest of the engine.
 */
import type { CountryId } from './country.js';
import { fromDay, toDay, type ISODate } from './dates.js';
import type {
  BureauFacility, CustomerData, CustomerFile, Label, Mark, StatementLine, StatementPeriod, VatReturn,
} from './types.js';

// ---------------------------------------------------------------- CSV

export interface Table { headers: string[]; rows: string[][]; delimiter: string }

/** Parse CSV text. Handles quotes, escaped quotes, embedded newlines, a BOM, and `,` `;` tab or `|` delimiters. */
export function parseCsv(text: string): Table {
  const src = text.replace(/^﻿/, '');
  const sample = src.split(/\r?\n/).slice(0, 12).join('\n');
  const count = (ch: string) => (sample.match(new RegExp(ch === '|' ? '\\|' : ch, 'g')) ?? []).length;
  const delimiter = [',', ';', '\t', '|'].map((d) => [d, count(d)] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  // statements often have a title block above the header: the header is the first row with several filled cells and no dates or numbers in them
  const filled = (r: string[]) => r.filter((x) => x.trim() !== '');
  const isHeader = (r: string[]) => filled(r).length >= 2 && filled(r).every((x) => !/^[\d.,()\-\s]+$/.test(x.trim()) && parseDate(x, 'dmy') === null);
  let h = rows.slice(0, 25).findIndex(isHeader);
  if (h < 0) h = 0;
  const headers = (rows[h] ?? []).map((x) => x.trim());
  return { headers, rows: rows.slice(h + 1).filter((r) => r.some((x) => x.trim() !== '')), delimiter };
}

// ---------------------------------------------------------------- numbers and dates

/** "1,234.50", "(1,234.50)", "SAR 1 234,50", "1234.5 CR", "-1,234" → number. NaN when not a number. */
export function parseNumber(raw: string | undefined): number {
  if (raw === undefined) return NaN;
  let s = raw.trim().replace(/[‎‏٬\s]/g, '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  if (s === '' || s === '-') return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/dr\.?$/i.test(s)) { neg = true; s = s.replace(/dr\.?$/i, ''); } else s = s.replace(/cr\.?$/i, '');
  s = s.replace(/^([-+]?)(sar|sr|ر\.س|﷼|gbp|£)/i, '$1').replace(/(sar|sr|ر\.س|﷼|gbp|£)$/i, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  // decide which of . and , is the decimal mark
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  if (lastComma > lastDot) {
    // 1.234,50 (comma decimal) or 1,234 (thousands only)
    const after = s.length - lastComma - 1;
    s = after === 3 && lastDot < 0 && s.indexOf(',') === lastComma && !/^0,/.test(s) ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else s = s.replace(/,/g, '');
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
  const n = Number(s);
  return neg ? -n : n;
}

export type DateOrder = 'ymd' | 'dmy' | 'mdy';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const iso = (y: number, m: number, d: number): ISODate | null => {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return fromDay(toDay(s)) === s ? s : null;
};

/** One date string to ISO. `order` settles day/month for numeric dates like 03/04/2025. Null when it is not a date. */
export function parseDate(raw: string | undefined, order: DateOrder = 'dmy'): ISODate | null {
  if (raw === undefined) return null;
  const s = raw.trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  if (!s) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:[T\s].*)?$/.exec(s);
  if (m) {
    const a = +m[1]!, b = +m[2]!, y = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!;
    return order === 'mdy' ? iso(y, a, b) : iso(y, b, a);
  }
  m = /^(\d{1,2})[\s\-/]([A-Za-z]{3,9})[\s\-/,]*(\d{4}|\d{2})/.exec(s);
  if (m) { const mi = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()); return mi < 0 ? null : iso(m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!, mi + 1, +m[1]!); }
  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/.exec(s);
  if (m) { const mi = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()); return mi < 0 ? null : iso(+m[3]!, mi + 1, +m[2]!); }
  // Excel serial day number
  if (/^\d{5}(\.\d+)?$/.test(s)) { const n = Math.floor(Number(s)); if (n > 30000 && n < 80000) return fromDay(n - 25569); }
  return null;
}

/** Day-first unless the file proves month-first (a middle part above 12) — Saudi exports are day-first. */
export function detectDateOrder(samples: string[]): DateOrder {
  let dayFirst = false, monthFirst = false;
  for (const s of samples) {
    if (/^\d{4}/.test(s.trim())) return 'ymd';
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/.exec(s.trim());
    if (!m) continue;
    if (+m[1]! > 12) dayFirst = true;
    if (+m[2]! > 12) monthFirst = true;
  }
  return monthFirst && !dayFirst ? 'mdy' : 'dmy';
}

// ---------------------------------------------------------------- columns

export type Field = 'date' | 'description' | 'counterparty' | 'moneyIn' | 'moneyOut' | 'amount' | 'balance' | 'account' | 'type' | 'label' | 'marks';
export type ColumnMap = Partial<Record<Field, number>>;

const HEADER_WORDS: Record<Field, RegExp> = {
  date: /^(date|txn date|transaction date|trans date|posting date|booking date|value date|tran date|التاريخ|تاريخ.*)$/i,
  description: /^(description|details?|narrative|narration|particulars|memo|remarks?|reference|transaction details|transaction description|statement narrative|البيان|الوصف|التفاصيل|تفاصيل.*)$/i,
  counterparty: /^(counterparty|beneficiary|payee|payer|party|name|merchant|other party|المستفيد|الطرف.*)$/i,
  moneyIn: /^(credit|credits|deposit|deposits|money in|paid in|cr|cr amount|credit amount|received|دائن|إيداع|ايداع)$/i,
  moneyOut: /^(debit|debits|withdrawal|withdrawals|money out|paid out|dr|dr amount|debit amount|مدين|سحب)$/i,
  amount: /^(amount|value|transaction amount|net amount|المبلغ|القيمة)$/i,
  balance: /^(balance|running balance|closing balance|available balance|ledger balance|الرصيد.*)$/i,
  account: /^(account|account no\.?|account number|account name|iban|acct|الحساب|رقم الحساب)$/i,
  type: /^(type|dr\/cr|cr\/dr|debit\/credit|credit\/debit|transaction type|direction|d\/c)$/i,
  label: /^(label|nexa label|line type|statement line type|category)$/i,
  marks: /^(marks?|nexa marks?|flags?)$/i,
};

/** Best guess of which column holds what, from the header names. The person can correct it before importing. */
export function detectColumns(headers: string[]): ColumnMap {
  const map: ColumnMap = {};
  (Object.keys(HEADER_WORDS) as Field[]).forEach((f) => {
    const exact = headers.findIndex((h, i) => HEADER_WORDS[f].test(h.trim()) && !Object.values(map).includes(i));
    if (exact >= 0) map[f] = exact;
  });
  // looser: header merely contains the word
  const loose: Partial<Record<Field, RegExp>> = {
    date: /date|تاريخ/i, description: /descr|detail|narrat|particular|remark|بيان/i, moneyIn: /credit|deposit|دائن/i, moneyOut: /debit|withdraw|مدين/i,
    amount: /amount|مبلغ/i, balance: /balance|رصيد/i, account: /account|iban|حساب/i, counterparty: /beneficiar|payee|counterpart|merchant|name/i,
  };
  (Object.keys(loose) as Field[]).forEach((f) => {
    if (map[f] !== undefined) return;
    const i = headers.findIndex((h, k) => loose[f]!.test(h) && !Object.values(map).includes(k));
    if (i >= 0) map[f] = i;
  });
  return map;
}

// ---------------------------------------------------------------- labelling

const hasPart = (s: string, words: string[]) => words.some((w) => s.includes(w));

const W_SA = {
  card: ['pos settle', 'pos credit', 'pos sales', 'pos terminal', 'merchant settle', 'merchant credit', 'mada settle', 'mada credit', 'card settle', 'network international', 'geidea', 'hyperpay', 'moyasar', 'paytabs', 'tap payments', 'checkout.com', 'nearpay', 'visa settle', 'mastercard settle', 'acquirer', 'مدى', 'نقاط البيع', 'نقطة بيع'],
  bnpl: ['tabby', 'tamara', 'postpay', 'spotii', 'تمارا', 'تابي'],
  ecom: ['online order', 'payout', 'salla', 'zid ', 'noon pay', 'noon seller', 'amazon', 'shopify', 'stripe', 'سلة'],
  sadad: ['sadad', 'سداد'],
  cheque: ['cheque', 'check dep', 'chq', 'شيك'],
  cashDep: ['cash dep', 'cash deposit', 'cdm', 'cash in', 'إيداع نقد', 'ايداع نقد', 'ايداع نقدي', 'إيداع نقدي'],
  loanIn: ['loan disb', 'disbursement', 'financing disb', 'finance disb', 'tamweel', 'تمويل', 'صرف تمويل'],
  loanOut: ['instal', ' finance', 'united finance', 'finance co', 'emi', 'loan repay', 'loan pay', 'loan', 'financing', 'finance pay', 'murabaha', 'tawarruq', 'ijara', 'leasing', 'قسط', 'اقساط', 'أقساط', 'تمويل', 'مرابحة', 'تورق'],
  owner: ['owner', 'shareholder', 'partner', 'director', 'drawing', 'dividend', 'capital inj', 'capital contrib', 'personal', 'مالك', 'شريك', 'مساهم', 'مسحوبات', 'أرباح', 'رأس المال'],
  own: ['own account', 'between accounts', 'inter account', 'internal transfer', 'own transfer', 'self transfer', 'transfer to savings', 'transfer from savings', 'تحويل بين حساباتي', 'تحويل داخلي'],
  payroll: ['salary', 'salaries', 'payroll', 'wps', 'wage', 'رواتب', 'راتب', 'أجور', 'اجور'],
  gosi: ['gosi', 'general organization for social', 'التأمينات'],
  rent: ['rent', 'ejar', 'lease', 'landlord', 'إيجار', 'ايجار'],
  bill: ['stc', 'mobily', 'zain', 'saudi electricity', 'electricity', 'sec bill', 'nwc', 'national water', 'water bill', 'utility', 'utilities', 'internet', 'telecom', 'fiber', 'bill pay', 'فاتورة', 'كهرباء', 'مياه', 'اتصالات'],
  vat: ['vat', 'value added', 'ضريبة القيمة', 'القيمة المضافة'],
  zakat: ['zakat', 'income tax', 'withholding', 'زكاة', 'الزكاة', 'ضريبة الدخل'],
  zatca: ['zatca', 'هيئة الزكاة'],
  gov: ['ministry', 'moi ', 'mol ', 'qiwa', 'muqeem', 'balady', 'municipal', 'chamber of commerce', 'civil defense', 'traffic', 'najiz', 'وزارة', 'بلدي', 'رسوم حكومية', 'مقيم'],
  bankFee: ['maintenance fee', 'bank charge', 'bank fee', 'service charge', 'commission', 'monthly fee', 'swift fee', 'sms fee', 'account fee', 'رسوم بنك', 'رسوم الحساب', 'عمولة'],
  ownReturned: ['returned transfer', 'transfer returned', 'payment returned', 'returned payment', 'return of payment', 'تحويل مرتجع', 'مرتجع'],
  returnedFee: ['returned item fee', 'return fee', 'dishonour fee', 'dishonor fee', 'unpaid fee'],
  returnedCheque: ['returned cheque', 'cheque return', 'chq return', 'bounced', 'dishonour', 'dishonor', 'unpaid cheque', 'شيك مرتجع'],
  atm: ['atm', 'cash wd', 'cash withdraw', 'cash out', 'سحب نقد', 'سحب'],
  cardSpend: ['pos purchase', 'purchase', 'mada purchase', 'card purchase', 'مشتريات'],
  refund: ['refund', 'reversal credit', 'chargeback', 'استرداد', 'ارجاع', 'إرجاع'],
  reversed: ['reversal', 'reversed', 'reverse', 'rev of', 'cancelled', 'canceled', 'void', 'عكس', 'الغاء قيد'],
  govIn: ['gov receipt', 'government payment', 'subsid', 'support payment', 'حساب المواطن'],
};

/** The same kinds of line in the words UK banks use, matched as whole words ("rent" is not in "current account"). */
const W_GB: Record<keyof typeof W_SA, string[]> = {
  card: ['worldpay', 'sumup', 'zettle', 'izettle', 'square', 'barclaycard', 'dojo', 'elavon', 'teya', 'takepayments', 'paymentsense', 'global payments', 'card takings', 'card settlement', 'merchant services', 'merchant settlement', 'amex settlement', 'american express'],
  bnpl: ['klarna', 'clearpay', 'laybuy'],
  ecom: ['stripe', 'paypal', 'shopify', 'amazon', 'etsy', 'ebay', 'just eat', 'deliveroo', 'uber eats', 'payout'],
  sadad: [],
  cheque: ['cheque', 'chq'],
  cashDep: ['cash deposit', 'cash paid in', 'cash in', 'paid in at', 'post office deposit'],
  loanIn: ['loan drawdown', 'loan advance', 'loan proceeds', 'loan disbursement', 'funding circle', 'iwoca', 'growth guarantee', 'recovery loan'],
  loanOut: ['loan', 'loan repayment', 'hire purchase', 'asset finance', 'finance', 'instalment', 'installment', 'funding circle', 'iwoca', 'youlend', 'capital on tap', 'lombard', 'close brothers', 'aldermore', 'bounce back', 'bbls', 'cbils', 'leasing'],
  owner: ['owner', 'shareholder', 'partner', 'director', 'directors', 'drawings', 'dividend', 'dividends', 'capital introduced', 'personal'],
  own: ['own account', 'between accounts', 'internal transfer', 'transfer to savings', 'transfer from savings', 'to savings', 'from savings', 'deposit account'],
  payroll: ['salary', 'salaries', 'payroll', 'wages', 'wage', 'staff pay'],
  gosi: ['paye', 'national insurance', 'nic', 'nest', 'nest pension', 'workplace pension', 'pension', 'pensions'],
  rent: ['rent', 'landlord', 'lease'],
  bill: ['british gas', 'edf', 'eon', 'e on', 'octopus energy', 'scottish power', 'sse', 'ovo', 'npower', 'electricity', 'gas', 'energy', 'water', 'thames water', 'severn trent', 'bt', 'bt group', 'openreach', 'vodafone', 'o2', 'ee', 'three mobile', 'sky', 'virgin media', 'talktalk', 'broadband', 'telecom', 'utilities', 'insurance', 'biffa', 'veolia'],
  vat: ['vat', 'hmrc vat'],
  zakat: ['corporation tax', 'corp tax', 'hmrc ct', 'self assessment', 'income tax'],
  zatca: [],
  gov: ['hmrc', 'business rates', 'council', 'borough', 'companies house', 'dvla', 'licence fee', 'ico'],
  bankFee: ['account fee', 'bank charge', 'bank charges', 'bank fee', 'service charge', 'monthly fee', 'commission', 'non sterling'],
  ownReturned: ['returned payment', 'payment returned', 'returned transfer', 'recalled'],
  returnedFee: ['unpaid fee', 'returned item fee', 'unpaid transaction fee'],
  returnedCheque: ['returned cheque', 'unpaid cheque', 'returned direct debit', 'unpaid direct debit', 'returned dd'],
  atm: ['atm', 'cash withdrawal', 'cashpoint'],
  cardSpend: ['card purchase', 'card payment', 'contactless', 'debit card', 'visa purchase'],
  refund: ['refund', 'chargeback'],
  reversed: ['reversal', 'reversed', 'cancelled', 'void'],
  govIn: ['hmrc', 'grant', 'council', 'smart export'],
};
const words = new Map<string, RegExp>();
const hasWord = (s: string, list: string[]) => {
  if (!list.length) return false;
  const key = list.join('|');
  let r = words.get(key);
  if (!r) { r = new RegExp(`(?<![a-z0-9])(?:${key.replace(/[.*+?^${}()\\]/g, '\\$&')})(?![a-z0-9])`); words.set(key, r); }
  return r.test(s);
};

export interface Labelled { label: Label; marks: Mark[] }

/** Label one line by keyword rules. A stand-in for Nexa's statement-line typing; a pre-labelled file bypasses it. */
export function autoLabel(description: string, counterparty: string, moneyIn: number, moneyOut: number, country: CountryId = 'SA'): Labelled {
  const W = country === 'GB' ? W_GB : W_SA, has = country === 'GB' ? hasWord : hasPart;
  const s = ` ${description} ${counterparty} `.toLowerCase();
  const marks: Mark[] = [];
  if (has(s, W.reversed)) marks.push('Reversed');
  if (has(s, W.own)) return { label: 'Own-account transfer', marks: [...marks, 'Transfer between own accounts'] };
  if (moneyIn > 0) {
    if (has(s, W.loanIn)) return { label: 'Loan disbursement', marks: [...marks, 'Loan money received'] };
    if (has(s, W.owner)) return { label: 'Owner injection', marks: [...marks, 'Money from or to the owners'] };
    if (has(s, W.returnedCheque)) return { label: 'Returned cheque', marks };
    if (has(s, W.ownReturned)) return { label: 'Own payment returned', marks };
    if (has(s, W.refund)) return { label: 'Refund received', marks };
    if (has(s, W.bnpl)) return { label: 'BNPL settlement', marks };
    if (has(s, W.ecom)) return { label: 'E-commerce settlement', marks };
    if (has(s, W.card)) return { label: 'Card settlement', marks };
    if (has(s, W.sadad)) return { label: 'SADAD collection', marks };
    if (has(s, W.cashDep)) return { label: 'Cash deposit', marks };
    if (has(s, W.cheque)) return { label: 'Cheque deposit', marks };
    if (has(s, W.govIn) || (has(s, W.zatca) && has(s, ['refund', 'استرداد']))) return { label: 'Government receipt', marks };
    return { label: 'Transfer in', marks };
  }
  if (has(s, W.returnedFee)) return { label: 'Returned item fee', marks };
  if (has(s, W.returnedCheque)) return { label: 'Own payment returned', marks };
  if (has(s, W.payroll)) return { label: 'Payroll', marks };
  if (has(s, W.gosi)) return { label: 'GOSI', marks };
  if (has(s, W.zakat)) return { label: 'Income tax and zakat', marks };
  if (has(s, W.vat) || (has(s, W.zatca) && !has(s, W.zakat))) return { label: 'VAT payment', marks };
  if (has(s, W.rent)) return { label: 'Rent', marks };
  if (has(s, W.bnpl)) return { label: 'Supplier payment', marks: [...marks, 'Buy-now-pay-later instalment'] };
  if (has(s, W.loanOut) && !has(s, ['loan disb'])) return { label: 'Supplier payment', marks: [...marks, 'Loan instalment'] }; // Nexa shows loan instalments as "Supplier payment" with this mark
  if (has(s, W.owner)) return { label: 'Supplier payment', marks: [...marks, 'Money from or to the owners'] };
  if (has(s, W.gov)) return { label: 'Government fees', marks };
  if (has(s, W.bankFee)) return { label: 'Bank charges', marks };
  if (has(s, W.atm)) return { label: 'Cash withdrawal', marks };
  if (has(s, W.refund)) return { label: 'Refund paid', marks };
  if (has(s, W.bill) || has(s, W.sadad)) return { label: 'Bill payment', marks };
  if (has(s, W.cardSpend)) return { label: 'Card spend', marks };
  return { label: 'Supplier payment', marks }; // an outgoing transfer to a named party: the common case
}

/**
 * The same lines labelled by the rules of another country. Only labels the old country's rules gave are
 * worked out again: one that came with the file, or was corrected, stays.
 */
export function relabel(lines: StatementLine[], from: CountryId, to: CountryId): StatementLine[] {
  if (from === to) return lines;
  return lines.map((l) => {
    const was = autoLabel(l.description, l.counterparty, l.moneyIn, l.moneyOut, from);
    if (was.label !== l.label || was.marks.join() !== l.marks.join()) return l;
    return { ...l, ...autoLabel(l.description, l.counterparty, l.moneyIn, l.moneyOut, to) };
  });
}

const ALL_LABELS: Label[] = ['Card settlement', 'Transfer in', 'SADAD collection', 'Cheque deposit', 'Cash deposit', 'Own-account transfer', 'Owner injection', 'Loan disbursement', 'Returned cheque', 'Supplier payment', 'Payroll', 'Bill payment', 'Bank charges', 'GOSI', 'VAT payment', 'Rent', 'Government fees', 'Income tax and zakat', 'Card spend', 'Cash withdrawal', 'Refund received', 'Refund paid', 'Own payment returned', 'Returned item fee', 'E-commerce settlement', 'BNPL settlement', 'Government receipt', 'Unclassified'];
const ALL_MARKS: Mark[] = ['Transfer between own accounts', 'Money from or to the owners', 'Reversed', 'Money that came straight back', 'Own transfer, both sides held', 'Re-presented', 'Round trip through linked parties', 'Pays in and is paid', 'Related party on both sides', 'In and out deposit', 'Passed through', 'Loan money received', 'Loan instalment', 'Regular payment to the same party', 'Buy-now-pay-later instalment', 'Instalment off its pattern', 'Lender on the bureau report', 'Paid twice', 'Possible duplicate', 'Large credit'];
export const LABELS: readonly Label[] = ALL_LABELS;
export const MARKS: readonly Mark[] = ALL_MARKS;

// ---------------------------------------------------------------- statement files

export interface StatementImport {
  lines: StatementLine[];
  /** The account(s) the lines belong to. */
  accounts: string[];
  /** What was left out or guessed, in plain words. */
  notes: string[];
  skipped: number;
  /** How many lines were labelled by rule rather than read from the file. */
  autoLabelled: number;
  order: DateOrder;
  from: ISODate | null;
  to: ISODate | null;
}

export interface StatementOptions {
  map: ColumnMap;
  /** Account name for lines that do not carry one (a file is normally one account). */
  account: string;
  /** Balance before the first line, used only when the file has no balance column. */
  openingBalance?: number;
  order?: DateOrder;
  /** Whose bank words to label by. Saudi Arabia when absent. */
  country?: CountryId;
  /** For a single amount column with no sign convention: true if a positive amount is money out. */
  positiveIsOut?: boolean;
}

/** Read statement rows into lines. Lines that cannot be read are counted and described, never guessed. */
export function readStatement(t: Table, o: StatementOptions): StatementImport {
  const { map } = o;
  const notes: string[] = [];
  if (map.date === undefined) throw new Error('No date column chosen.');
  if (map.moneyIn === undefined && map.moneyOut === undefined && map.amount === undefined) throw new Error('No amount column chosen: pick either Money in and Money out, or a single Amount.');
  const cell = (r: string[], f: Field) => (map[f] === undefined ? undefined : r[map[f]!]);
  const order = o.order ?? detectDateOrder(t.rows.slice(0, 200).map((r) => cell(r, 'date') ?? ''));
  const raw: { date: ISODate; account: string; description: string; counterparty: string; moneyIn: number; moneyOut: number; balance: number | null; label: Label | null; marks: Mark[] | null }[] = [];
  let skipped = 0, hijri = 0, noAmount = 0, bothSides = 0;
  const examples: string[] = [];
  for (const r of t.rows) {
    const date = parseDate(cell(r, 'date'), order);
    if (!date) {
      skipped++;
      const dTxt = (cell(r, 'date') ?? '').trim();
      if (/^1[34]\d\d[-/]/.test(dTxt)) hijri++;
      if (examples.length < 3 && dTxt !== '' && !/total|balance|opening|closing|b\/f|c\/f|الرصيد|المجموع/i.test(r.join(' '))) examples.push(dTxt);
      continue;
    }
    let moneyIn = 0, moneyOut = 0;
    const inV = map.moneyIn !== undefined ? parseNumber(cell(r, 'moneyIn')) : NaN;
    const outV = map.moneyOut !== undefined ? parseNumber(cell(r, 'moneyOut')) : NaN;
    if (map.moneyIn !== undefined || map.moneyOut !== undefined) {
      if (Number.isFinite(inV) && inV !== 0) { if (inV > 0) moneyIn = inV; else moneyOut = -inV; }
      if (Number.isFinite(outV) && outV !== 0) { if (outV > 0) moneyOut += outV; else moneyIn += -outV; }
      if (moneyIn > 0 && moneyOut > 0) bothSides++;
    } else {
      const a = parseNumber(cell(r, 'amount'));
      const typ = (cell(r, 'type') ?? '').trim().toLowerCase();
      if (Number.isFinite(a) && a !== 0) {
        let signed = o.positiveIsOut ? -a : a;
        if (typ) {
          const isDebit = /^(dr|debit|d|out|withdrawal|مدين)/.test(typ), isCredit = /^(cr|credit|c|in|deposit|دائن)/.test(typ);
          if (isDebit) signed = -Math.abs(a); else if (isCredit) signed = Math.abs(a);
        }
        if (signed > 0) moneyIn = signed; else moneyOut = -signed;
      }
    }
    if (moneyIn === 0 && moneyOut === 0) { noAmount++; continue; }
    const bal = map.balance !== undefined ? parseNumber(cell(r, 'balance')) : NaN;
    const description = (cell(r, 'description') ?? '').trim();
    const counterparty = (cell(r, 'counterparty') ?? '').trim();
    const labelTxt = (cell(r, 'label') ?? '').trim();
    const label = (ALL_LABELS as string[]).includes(labelTxt) ? (labelTxt as Label) : null;
    const marks = map.marks !== undefined ? (cell(r, 'marks') ?? '').split(/[;|]/).map((x) => x.trim()).filter((x): x is Mark => (ALL_MARKS as string[]).includes(x)) : null;
    raw.push({ date, account: (cell(r, 'account') ?? '').trim() || o.account, description, counterparty, moneyIn, moneyOut, balance: Number.isFinite(bal) ? bal : null, label, marks });
  }
  if (hijri > 0) notes.push(`${hijri} rows have Hijri-looking dates (year 13xx/14xx) and were left out. Export the statement with Gregorian dates.`);
  if (skipped - hijri > 0) notes.push(`${skipped - hijri} rows with no readable date were left out${examples.length ? ` (for example "${examples.join('", "')}")` : ''}. Headers, totals and blank rows are normal here.`);
  if (noAmount > 0) notes.push(`${noAmount} rows had a date but no amount and were left out.`);
  if (bothSides > 0) notes.push(`${bothSides} rows had both a debit and a credit; both were kept as written.`);

  // oldest first; within a day keep file order (stable sort)
  raw.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  // some banks list newest first: the balance column then runs backwards inside a day. Rebuild balances when needed.
  const accounts = [...new Set(raw.map((r) => r.account))];
  const lines: StatementLine[] = [];
  let autoLabelled = 0;
  for (const acc of accounts) {
    const ls = raw.filter((r) => r.account === acc);
    const haveBal = ls.every((l) => l.balance !== null);
    // does the given balance agree with the money moving? If it does not, trust the movements and say so
    let running = haveBal ? ls[0]!.balance! - ls[0]!.moneyIn + ls[0]!.moneyOut : (o.openingBalance ?? 0);
    let mismatch = 0;
    if (haveBal) {
      let b = running;
      for (const l of ls) { b += l.moneyIn - l.moneyOut; if (Math.abs(b - l.balance!) > 0.5) { mismatch++; b = l.balance!; } }
    }
    if (haveBal && mismatch > ls.length * 0.2) {
      // same-day lines in the wrong order are the usual cause: put each day's lines in the order that makes the balance chain
      notes.push(`${acc}: the balance column does not follow from the money in and out on ${mismatch} of ${ls.length} rows, so balances were rebuilt from the movements${o.openingBalance === undefined ? ' starting at the first row' : ''}.`);
      running = ls[0]!.balance! - ls[0]!.moneyIn + ls[0]!.moneyOut;
    }
    const trust = haveBal && mismatch <= ls.length * 0.2;
    if (!haveBal) notes.push(`${acc}: no balance column, so balances were built from ${o.openingBalance === undefined ? 'zero at the start' : `the opening balance of ${o.openingBalance}`} and the movements. Cash-in-bank figures are only as good as that starting balance.`);
    for (const l of ls) {
      running = trust ? l.balance! : running + l.moneyIn - l.moneyOut;
      const auto = l.label === null;
      const lab = auto ? autoLabel(l.description, l.counterparty, l.moneyIn, l.moneyOut, o.country) : { label: l.label!, marks: l.marks ?? [] };
      if (auto) autoLabelled++;
      lines.push({
        date: l.date, account: acc, description: l.description, counterparty: l.counterparty, moneyIn: round2(l.moneyIn), moneyOut: round2(l.moneyOut),
        balance: round2(running), label: lab.label, marks: l.label !== null && l.marks ? l.marks : lab.marks,
      });
    }
  }
  if (autoLabelled > 0) notes.push(`${autoLabelled} lines were labelled by keyword rules (a stand-in for Nexa's statement-line typing). Check the breakdown below; add label and marks columns to the file to override.`);
  return {
    lines, accounts, notes, skipped, autoLabelled, order,
    from: lines.length ? lines[0]!.date : null, to: lines.length ? lines[lines.length - 1]!.date : null,
  };
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Mark money that moves between two of the business's own accounts: the same amount out of one and into
 * another within two days. Only when there is more than one account.
 */
export function pairOwnTransfers(lines: StatementLine[]): number {
  const accounts = new Set(lines.map((l) => l.account));
  if (accounts.size < 2) return 0;
  const outs = lines.filter((l) => l.moneyOut > 0 && !l.marks.includes('Transfer between own accounts'));
  const ins = lines.filter((l) => l.moneyIn > 0 && !l.marks.includes('Transfer between own accounts'));
  const byAmt = new Map<number, StatementLine[]>();
  for (const l of ins) { const k = Math.round(l.moneyIn * 100); if (!byAmt.has(k)) byAmt.set(k, []); byAmt.get(k)!.push(l); }
  const used = new Set<StatementLine>();
  let pairs = 0;
  for (const o of outs) {
    const cands = byAmt.get(Math.round(o.moneyOut * 100)) ?? [];
    const od = toDay(o.date);
    const m = cands.find((c) => !used.has(c) && c.account !== o.account && Math.abs(toDay(c.date) - od) <= 2);
    if (!m) continue;
    used.add(m);
    for (const l of [o, m]) { l.label = 'Own-account transfer'; l.marks = [...l.marks.filter((x) => x !== 'Loan instalment'), 'Transfer between own accounts', 'Own transfer, both sides held']; }
    pairs++;
  }
  return pairs;
}

/**
 * Which dates each account's statements cover. A run of months with lines is one period; a calendar month
 * with no lines at all breaks the run, so it counts as "not held" rather than as a month of zeros.
 * The first and last month are taken as fully covered when the first/last line is within 5 days of the
 * month's edge (or the person gives the dates); otherwise coverage starts and ends on the real dates.
 */
export function derivePeriods(lines: StatementLine[], stated?: { from?: ISODate; to?: ISODate }): StatementPeriod[] {
  const out: StatementPeriod[] = [];
  const accounts = [...new Set(lines.map((l) => l.account))];
  for (const acc of accounts) {
    const ls = lines.filter((l) => l.account === acc);
    const months = [...new Set(ls.map((l) => l.date.slice(0, 7)))].sort();
    if (months.length === 0) continue;
    const first = stated?.from ?? ls.reduce((m, l) => (l.date < m ? l.date : m), ls[0]!.date);
    const last = stated?.to ?? ls.reduce((m, l) => (l.date > m ? l.date : m), ls[0]!.date);
    const monthStart = (m: string) => `${m}-01`;
    const monthEnd = (m: string) => fromDay(toDay(`${nextMonth(m)}-01`) - 1);
    // runs of consecutive months
    const runs: string[][] = [];
    for (const m of months) {
      const run = runs[runs.length - 1];
      if (run && nextMonth(run[run.length - 1]!) === m) run.push(m); else runs.push([m]);
    }
    // a month inside the stated range with no lines at all still splits the runs (they are separate runs already)
    runs.forEach((run, i) => {
      let from = monthStart(run[0]!), to = monthEnd(run[run.length - 1]!);
      if (i === 0) from = stated?.from ?? (toDay(first) - toDay(from) <= 5 ? from : first);
      if (i === runs.length - 1) to = stated?.to ?? (toDay(to) - toDay(last) <= 5 ? to : last);
      if (i === runs.length - 1 && !stated?.to) {
        // the export ends where the last line is; never claim days after the as-of date's own month end unless close
        if (to > monthEnd(last.slice(0, 7))) to = monthEnd(last.slice(0, 7));
      }
      out.push({ account: acc, from, to });
    });
  }
  return out;
}

const nextMonth = (m: string): string => {
  const y = +m.slice(0, 4), mo = +m.slice(5, 7);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- VAT and bureau files

export interface VatImport { returns: VatReturn[]; notes: string[]; skipped: number }

/** VAT returns: period start, period end, standard-rated sales (box 1), net VAT due. Column names are matched loosely. */
export function readVat(t: Table): VatImport {
  const find = (re: RegExp) => t.headers.findIndex((h) => re.test(h));
  const cs = find(/\bstart\b|\bfrom\b|بداية/i), ce = find(/\bend\b|\bto\b|نهاية/i), cb = find(/standard|sales|box ?1|مبيعات/i), cn = find(/net|due|payable|مستحق|صافي/i), cp = find(/period|فترة/i);
  const notes: string[] = [];
  if (cb < 0 || cn < 0 || (ce < 0 && cp < 0)) throw new Error('VAT file needs: period end (and start), standard-rated sales, and net VAT due.');
  const order = detectDateOrder(t.rows.map((r) => r[ce >= 0 ? ce : cp] ?? ''));
  const returns: VatReturn[] = [];
  let skipped = 0;
  for (const r of t.rows) {
    const end = parseDate(r[ce >= 0 ? ce : cp], order);
    let start = cs >= 0 ? parseDate(r[cs], order) : null;
    const sales = parseNumber(r[cb]), net = parseNumber(r[cn]);
    if (!end || !Number.isFinite(sales) || !Number.isFinite(net)) { skipped++; continue; }
    if (!start) start = `${end.slice(0, 7)}-01`; // a monthly return when no start is given
    returns.push({ periodStart: start, periodEnd: end, standardRatedSales: sales, netVatDue: net });
  }
  returns.sort((a, b) => (a.periodEnd < b.periodEnd ? -1 : 1));
  if (skipped) notes.push(`${skipped} VAT rows could not be read and were left out.`);
  return { returns, notes, skipped };
}

export interface BureauImport { facilities: BureauFacility[]; notes: string[]; skipped: number }

/** Credit-report facilities: lender, product, status, monthly instalment, outstanding, maturity. */
export function readBureau(t: Table): BureauImport {
  const find = (re: RegExp) => t.headers.findIndex((h) => re.test(h));
  const cl = find(/lender|\bbank\b|institution|creditor|الجهة/i), cp = find(/product|type|facility|المنتج/i), cs = find(/status|الحالة/i),
    ci = find(/instal|monthly|emi|payment|قسط/i), co = find(/outstanding|\bbalance\b|remaining|المتبقي|الرصيد/i), cm = find(/maturity|\bend\b|expiry|الاستحقاق/i);
  if (cl < 0 || ci < 0) throw new Error('Credit-report file needs at least: lender and monthly instalment.');
  const order = detectDateOrder(t.rows.map((r) => r[cm] ?? ''));
  const facilities: BureauFacility[] = [];
  let skipped = 0;
  for (const r of t.rows) {
    const inst = parseNumber(r[ci]);
    const lender = (r[cl] ?? '').trim();
    if (!lender || !Number.isFinite(inst)) { skipped++; continue; }
    const status = /clos|settled|مغلق|منتهي/i.test(r[cs] ?? '') ? 'Closed' : 'Active';
    const out = co >= 0 ? parseNumber(r[co]) : NaN;
    facilities.push({ lender, product: cp >= 0 ? (r[cp] ?? '').trim() || 'Term finance' : 'Term finance', status, monthlyInstalment: inst, outstanding: Number.isFinite(out) ? out : 0, maturity: cm >= 0 ? parseDate(r[cm], order) : null });
  }
  return { facilities, notes: skipped ? [`${skipped} rows could not be read and were left out.`] : [], skipped };
}

// ---------------------------------------------------------------- assembling a business

export interface BusinessProfile {
  name: string;
  crNumber: string;
  industryLine: string;
  city: string;
  establishmentDate: string;
  overdraftLimit: number;
  owners: CustomerFile['owners'];
  relatedParties: string[];
  vatFiling: 'monthly' | 'quarterly';
  /** Saudi Arabia when absent. */
  country?: CountryId;
}

export interface DocumentParts {
  id: string;
  /** Lines were labelled by rule, so the owners' and lenders' names held for the business may refine them. */
  auto?: boolean;
  lines?: StatementLine[];
  periods?: StatementPeriod[];
  vat?: VatReturn[];
  bureau?: BureauFacility[];
}

const nameTokens = (n: string) => n.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ').split(/\s+/).filter((t) => t.length >= 3 && !['bank', 'company', 'trading', 'est', 'establishment', 'the', 'and', 'for', 'ltd', 'llc', 'saudi', 'al'].includes(t));
const mentions = (text: string, name: string) => {
  const toks = nameTokens(name);
  if (toks.length === 0) return false;
  const hay = ` ${text.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ')} `;
  // every distinctive word of a short name, or the first two of a long one
  return toks.slice(0, 2).every((t) => hay.includes(` ${t} `) || hay.includes(` ${t}`));
};

/**
 * The file cannot say who the owners or lenders are, but the business profile and credit report can: a
 * payment to an owner is drawings, a payment to a lender on the credit report is a loan instalment.
 */
export function refineLabels(lines: StatementLine[], owners: string[], lenders: string[]): number {
  let changed = 0;
  for (const l of lines) {
    if (l.marks.includes('Transfer between own accounts')) continue;
    const text = `${l.counterparty} ${l.description}`;
    if (l.moneyOut > 0 && !l.marks.includes('Loan instalment') && lenders.some((n) => mentions(text, n))) { l.marks = [...l.marks, 'Loan instalment']; changed++; }
    else if (l.moneyOut > 0 && !l.marks.includes('Money from or to the owners') && l.label === 'Supplier payment' && owners.some((n) => mentions(text, n))) { l.marks = [...l.marks, 'Money from or to the owners']; changed++; }
    else if (l.moneyIn > 0 && !l.marks.includes('Money from or to the owners') && (l.label === 'Transfer in') && owners.some((n) => mentions(text, n))) { l.label = 'Owner injection'; l.marks = [...l.marks, 'Money from or to the owners']; changed++; }
  }
  return changed;
}

/** Everything held for one business, joined into the single object the engine reads. */
export function assembleBusiness(id: string, profile: BusinessProfile, docs: DocumentParts[]): { data: CustomerData; notes: string[] } {
  const notes: string[] = [];
  const all: StatementLine[] = [];
  const seen = new Set<string>();
  let dupes = 0, refined = 0;
  // overlapping statement files repeat lines: a line already taken from an earlier file (same account, date, text, amounts, balance) is dropped
  const ownerNames = [...profile.owners.map((o) => o.name), ...profile.relatedParties];
  const lenderNames = docs.flatMap((d) => d.bureau ?? []).filter((f) => f.status === 'Active').map((f) => f.lender);
  for (const d of docs) {
    const own = new Map<string, number>();
    const mine: StatementLine[] = [];
    for (const l of d.lines ?? []) {
      const k = `${l.account}|${l.date}|${l.description}|${l.moneyIn}|${l.moneyOut}|${l.balance}`;
      const n = (own.get(k) ?? 0) + 1; own.set(k, n);
      const key = `${k}#${n}`;
      if (seen.has(key)) { dupes++; continue; }
      seen.add(key);
      mine.push({ ...l, marks: [...l.marks] });
    }
    if (d.auto) refined += refineLabels(mine, ownerNames, lenderNames);
    all.push(...mine);
  }
  if (refined) notes.push(`${refined} payments were matched to your owners or to lenders on the credit report and marked as drawings or loan instalments.`);
  if (dupes) notes.push(`${dupes} lines appeared in more than one file and were counted once.`);
  all.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const pairs = pairOwnTransfers(all);
  if (pairs) notes.push(`${pairs} transfers between your own accounts were matched and kept out of sales and costs.`);
  // coverage: file-level periods, merged per account
  const periods = mergePeriods(docs.flatMap((d) => d.periods ?? []));
  const vat = new Map<string, VatReturn>();
  docs.forEach((d) => (d.vat ?? []).forEach((v) => vat.set(`${v.periodStart}|${v.periodEnd}`, v)));
  const bureau = docs.flatMap((d) => d.bureau ?? []);
  const data: CustomerData = {
    id, ...(profile.country && profile.country !== 'SA' ? { country: profile.country } : {}),
    customer: {
      name: profile.name, crNumber: profile.crNumber, industryLine: profile.industryLine, city: profile.city,
      establishmentDate: profile.establishmentDate || '2000-01-01', overdraftLimit: profile.overdraftLimit,
      owners: profile.owners, relatedParties: profile.relatedParties,
    },
    lines: all, periods, vatReturns: [...vat.values()].sort((a, b) => (a.periodEnd < b.periodEnd ? -1 : 1)), vatFiling: profile.vatFiling, bureau,
  };
  return { data, notes };
}

/** Join overlapping or touching periods of the same account. */
export function mergePeriods(ps: StatementPeriod[]): StatementPeriod[] {
  const out: StatementPeriod[] = [];
  const byAcc = new Map<string, StatementPeriod[]>();
  ps.forEach((p) => { if (!byAcc.has(p.account)) byAcc.set(p.account, []); byAcc.get(p.account)!.push(p); });
  for (const [acc, list] of byAcc) {
    list.sort((a, b) => (a.from < b.from ? -1 : 1));
    let cur = { ...list[0]! };
    for (const p of list.slice(1)) {
      if (toDay(p.from) <= toDay(cur.to) + 1) { if (p.to > cur.to) cur.to = p.to; } else { out.push(cur); cur = { ...p }; }
    }
    out.push({ ...cur, account: acc });
  }
  return out;
}

/** How many lines carry each label (for the "check the labelling" table). */
export function labelBreakdown(lines: StatementLine[]): { label: Label; count: number; amount: number }[] {
  const m = new Map<Label, { count: number; amount: number }>();
  for (const l of lines) {
    const e = m.get(l.label) ?? { count: 0, amount: 0 };
    e.count++; e.amount += l.moneyIn + l.moneyOut;
    m.set(l.label, e);
  }
  return [...m].map(([label, v]) => ({ label, count: v.count, amount: Math.round(v.amount) })).sort((a, b) => b.amount - a.amount);
}
