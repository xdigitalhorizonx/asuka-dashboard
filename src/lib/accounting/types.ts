/**
 * Accounting model for Digital Horizon's books.
 *
 * Money is integer CENTS everywhere in this module (never floats), so a total can't drift
 * by a cent. Dates are local "YYYY-MM-DD" strings.
 *
 * The ledger is an append-only list of balanced journal entries. Nothing is edited or
 * deleted: a mistake is fixed by a reversing entry, an adjustment is a new entry.
 */

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";

export interface Account {
  /** Four-digit code, also the account's id. */
  code: string;
  name: string;
  type: AccountType;
  /** One-line note shown in the chart of accounts. */
  note?: string;
  /** True for accounts the system posts to (can't be removed). */
  system?: boolean;
  /** Custom account added by the owner. */
  custom?: boolean;
}

/** Codes the importers post to — referenced by name so a rename of a code is a one-line change. */
export const ACCT = {
  checking: "1000",
  undeposited: "1100",
  stripeClearing: "1150",
  receivable: "1200",
  payable: "2000",
  creditCard: "2100",
  deferredRevenue: "2300",
  ownerContrib: "3000",
  ownerDraw: "3100",
  design: "4000",
  recurring: "4100",
  software: "4200",
  refunds: "4090",
  otherIncome: "4800",
  surcharge: "4900",
  payrollFederal: "2200",
  payrollFuta: "2210",
  payrollNvUi: "2220",
  payrollNvMbt: "2230",
  netWages: "2250",
  wages: "5100",
  officerWages: "5110",
  payrollTax: "5150",
  merchantFees: "6100",
  uncatExpense: "6990",
} as const;

export const DEFAULT_ACCOUNTS: Account[] = [
  { code: "1000", name: "Checking — United Federal CU", type: "asset", system: true, note: "The linked bank account." },
  { code: "1100", name: "Undeposited funds", type: "asset", system: true, note: "Checks and cash received, not yet in the bank." },
  { code: "1150", name: "Stripe clearing", type: "asset", system: true, note: "Card money sitting in Stripe until it pays out." },
  { code: "1200", name: "Accounts receivable", type: "asset", system: true, note: "Invoices sent and not yet paid." },
  { code: "1500", name: "Equipment & computers", type: "asset" },
  { code: "1590", name: "Accumulated depreciation", type: "asset" },
  { code: "2000", name: "Accounts payable", type: "liability", system: true },
  { code: "2100", name: "Credit card", type: "liability" },
  { code: "2200", name: "Federal payroll taxes payable", type: "liability", system: true, note: "Withheld income tax, Social Security and Medicare (Form 941)." },
  { code: "2210", name: "Federal unemployment (FUTA) payable", type: "liability", system: true, note: "Form 940." },
  { code: "2220", name: "Nevada unemployment tax payable", type: "liability", system: true, note: "UI and CEP, paid to DETR each quarter." },
  { code: "2230", name: "Nevada Modified Business Tax payable", type: "liability", system: true, note: "Only on wages over $50,000 in a quarter." },
  { code: "2250", name: "Net wages payable", type: "liability", system: true, note: "Paychecks recorded, not yet matched to the bank." },
  { code: "2300", name: "Customer deposits (deferred revenue)", type: "liability", note: "Prepaid work not yet delivered." },
  { code: "2500", name: "Loans payable", type: "liability" },
  { code: "3000", name: "Owner contributions", type: "equity", system: true },
  { code: "3100", name: "Owner distributions", type: "equity", system: true },
  { code: "4000", name: "Web design & development", type: "income", system: true },
  { code: "4090", name: "Refunds & discounts", type: "income", system: true, note: "Contra-income: shows as a negative." },
  { code: "4100", name: "Hosting, SEO & recurring services", type: "income", system: true },
  { code: "4200", name: "Software & custom builds", type: "income" },
  { code: "4800", name: "Other income", type: "income", system: true },
  { code: "4900", name: "Card surcharge income", type: "income", system: true },
  { code: "5000", name: "Contractors", type: "expense" },
  { code: "5100", name: "Wages & salaries", type: "expense", system: true, note: "Gross W-2 wages, everyone except officers." },
  { code: "5110", name: "Officer wages", type: "expense", system: true, note: "Gross W-2 wages of an owner who works in the company (Form 1120-S, compensation of officers)." },
  { code: "5150", name: "Payroll taxes (employer)", type: "expense", system: true, note: "The company's share: Social Security, Medicare, FUTA, Nevada." },
  { code: "6000", name: "Software & subscriptions", type: "expense" },
  { code: "6050", name: "Hosting & infrastructure", type: "expense" },
  { code: "6100", name: "Merchant processing fees", type: "expense", system: true },
  { code: "6200", name: "Advertising & marketing", type: "expense" },
  { code: "6300", name: "Professional fees", type: "expense" },
  { code: "6400", name: "Office & supplies", type: "expense" },
  { code: "6500", name: "Bank fees & interest", type: "expense" },
  { code: "6600", name: "Travel & meals", type: "expense" },
  { code: "6700", name: "Insurance", type: "expense" },
  { code: "6800", name: "Taxes & licenses", type: "expense" },
  { code: "6900", name: "Depreciation", type: "expense" },
  { code: "6990", name: "Uncategorized expense", type: "expense", system: true },
];

export interface JournalLine {
  account: string;
  /** Integer cents, ≥ 0. Exactly one of debit / credit is non-zero. */
  debit: number;
  credit: number;
  memo?: string;
  /**
   * Cash-basis view of this line: on a cash-basis report the line is replaced by these
   * (same side, same total). Used so a payment that clears A/R shows up as the income
   * the invoice was for.
   */
  cash?: { account: string; cents: number }[];
}

export type EntryKind =
  | "manual"
  | "adjustment"
  | "opening"
  | "bank"
  | "invoice"
  | "payment"
  | "stripe"
  | "payroll"
  | "reversal";

export interface EntrySource {
  /** "invoice" | "payment" | "bank" | "stripe" … */
  type: string;
  /** Stable key of the thing this entry was made from (invoice id, payment id, bank txn id). */
  ref: string;
}

export interface JournalEntry {
  id: string;
  date: string;
  memo: string;
  kind: EntryKind;
  lines: JournalLine[];
  source?: EntrySource;
  /** Set on a reversing entry: the entry it cancels. */
  reversalOf?: string;
  /** Accrual-only entries (invoice recognition) are skipped on a cash-basis report. */
  accrualOnly?: boolean;
  createdAt: string;
}

export interface BankLink {
  /** Stripe Financial Connections account id (fca_…). */
  fcAccountId: string;
  institution: string;
  name: string;
  last4: string | null;
  /** Ledger account this bank account's money is booked to. */
  ledger: string;
  linkedAt: string;
  livemode: boolean;
  /**
   * Set once the owner has checked that money in / out reads the right way round for this
   * account (Stripe doesn't document the sign of its transaction amounts, so we ask).
   * Derived on read from the account's direction record; never stored on the link itself.
   */
  directionConfirmed?: boolean;
}

export interface BankTxn {
  /** Stripe FC transaction id (fctxn_…) — the dedupe key. */
  id: string;
  fcAccountId: string;
  /** Local date the bank says it happened. */
  date: string;
  description: string;
  /** Signed cents: positive = money in, negative = money out (from the bank's point of view). */
  cents: number;
  status: "pending" | "posted" | "void";
  importedAt: string;
}

export interface Rule {
  id: string;
  /** Case-insensitive text the bank description must contain. */
  contains: string;
  /** Only match money in / out / either. */
  direction: "in" | "out" | "any";
  /** Ledger account to post the other side to. */
  account: string;
  createdAt: string;
}

export interface PeriodLock {
  /** Entries dated on or before this day can no longer be added. */
  through: string;
  lockedAt: string;
}

export const dollars = (cents: number) => cents / 100;

export function toCents(d: number): number {
  return Math.round((Number(d) + Number.EPSILON) * 100);
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
