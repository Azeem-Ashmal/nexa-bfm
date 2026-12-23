/**
 * The inputs BFM reads, in the shape Nexa already holds them. BFM never re-parses a bank file or
 * re-labels a line: it takes Nexa's labelled, marked, period-checked data as it is.
 *
 *   Nexa source                         → field here
 *   Bank statements / Open banking      → lines (label + marks from the statement line type), periods
 *   ZATCA VAT returns                   → vatReturns, vatFiling
 *   SIMAH (Bureau facilities)           → bureau
 *   Bank's customer file / Wathq        → customer
 *   Case questions (Application date)   → asOf
 */
import type { CountryId } from './country.js';
import type { ISODate } from './dates.js';

/** The 27 labels of Nexa's statement line type, plus the label a line gets when no rule matches. */
export type Label =
  | 'Card settlement' | 'Transfer in' | 'SADAD collection' | 'Cheque deposit' | 'Cash deposit'
  | 'Own-account transfer' | 'Owner injection' | 'Loan disbursement' | 'Returned cheque'
  | 'Supplier payment' | 'Payroll' | 'Bill payment' | 'Bank charges' | 'GOSI' | 'VAT payment' | 'Rent'
  | 'Government fees' | 'Income tax and zakat' | 'Card spend' | 'Cash withdrawal' | 'Refund received'
  | 'Refund paid' | 'Own payment returned' | 'Returned item fee' | 'E-commerce settlement'
  | 'BNPL settlement' | 'Government receipt' | 'Unclassified';

/** Nexa's 20 statement line marks. */
export type Mark =
  | 'Transfer between own accounts' | 'Money from or to the owners' | 'Reversed'
  | 'Money that came straight back' | 'Own transfer, both sides held' | 'Re-presented'
  | 'Round trip through linked parties' | 'Pays in and is paid' | 'Related party on both sides'
  | 'In and out deposit' | 'Passed through' | 'Loan money received' | 'Loan instalment'
  | 'Regular payment to the same party' | 'Buy-now-pay-later instalment' | 'Instalment off its pattern'
  | 'Lender on the bureau report' | 'Paid twice' | 'Possible duplicate' | 'Large credit';

export interface StatementLine {
  date: ISODate;
  account: string;
  description: string;
  counterparty: string;
  moneyIn: number;
  moneyOut: number;
  /** Balance after the line, as the statement gives it. */
  balance: number;
  label: Label;
  marks: Mark[];
}

/** The dates a confirmed statement file covers for one account. A month no period covers is missing, never zero. */
export interface StatementPeriod {
  account: string;
  from: ISODate;
  to: ISODate;
}

export interface VatReturn {
  periodStart: ISODate;
  periodEnd: ISODate;
  /** Box 1: standard-rated sales, excluding VAT. */
  standardRatedSales: number;
  netVatDue: number;
}

export interface BureauFacility {
  lender: string;
  product: string;
  status: 'Active' | 'Closed';
  monthlyInstalment: number;
  outstanding: number;
  maturity: ISODate | null;
}

export interface Owner {
  name: string;
  nationality: string;
  share: number;
}

export interface CustomerFile {
  name: string;
  crNumber: string;
  industryLine: string;
  city: string;
  establishmentDate: ISODate;
  overdraftLimit: number;
  owners: Owner[];
  relatedParties: string[];
}

/**
 * What Nexa has already set or worked out for this customer. BFM takes these as given and never sets its
 * own: where one is missing (the sample data, or a bank that has not filled its settings), BFM uses a
 * stand-in and says so in the audit trail.
 */
export interface NexaContext {
  /** Bank settings that govern lending (Nexa: Bank settings, product limits). */
  bankSettings?: {
    /** Most a loan may be, as a share of yearly sales (Nexa's turnover cap). */
    turnoverCapShare?: number;
    /** Lowest debt cover the bank accepts. */
    debtCoverFloor?: number;
    /** Product maximum, SAR. */
    productMaximum?: number;
    /** Tenors the product allows, months. */
    permittedTenors?: number[];
    /** Yearly profit rate the product is priced at, and whether flat. */
    annualRate?: number;
    rateType?: 'flat' | 'reducing';
    feePct?: number;
    /** Funding cost, loss given default: for the indicative price and provision. */
    costOfFunds?: number;
    lgd?: number;
  };
  /** Nexa's own sizing from Statement analysis: BFM checks it forward, never replaces it. */
  sizing?: { indicativeAmount: number; tenorMonths: number; outcome?: string; product?: string };
  /** Where these came from, for the audit trail. */
  source?: string;
}

export interface CustomerData {
  id: string;
  /** Holidays, VAT and wording to use (country.ts). Saudi Arabia when absent. */
  country?: CountryId;
  customer: CustomerFile;
  lines: StatementLine[];
  periods: StatementPeriod[];
  vatReturns: VatReturn[];
  vatFiling: 'monthly' | 'quarterly';
  bureau: BureauFacility[];
  /** What Nexa has already set or decided (optional; stand-ins are used and flagged when absent). */
  nexa?: NexaContext;
}
