/**
 * W-2 payroll math for a Nevada employer — pure, no storage, no network. Integer cents.
 *
 * Recording a paycheck works out every payroll tax it creates and books one balanced entry:
 * wages and the employer's taxes as expenses, each tax owed as a liability, and the take-home
 * pay as "net wages payable" (cleared when the paycheck shows up on the bank feed).
 *
 * What is calculated: Social Security, Medicare, Additional Medicare, FUTA, Nevada unemployment
 * (UI + the Career Enhancement Program) and Nevada's Modified Business Tax.
 * What is NOT calculated: federal income tax withholding — it depends on each worker's W-4, so
 * the owner types it in. Nevada has no state income tax. Pre-tax deductions (401k, health) are
 * not modelled: gross pay is treated as taxable for every tax.
 *
 * Rates are whole numbers per 100,000 (6,200 = 6.2%) so nothing here is a float.
 */

import { ACCT, DATE_RE, type JournalLine } from "./types";

export class PayrollError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayrollError";
  }
}

/** Figures that change every year. A year that isn't listed can't be paid until it is added. */
export interface PayrollYear {
  /** Social Security wage base (cents). Source: SSA. */
  ssWageBase: number;
  /** Nevada unemployment taxable wage base (cents). Source: Nevada DETR. */
  nvUiWageBase: number;
}

export const PAYROLL_YEARS: Record<string, PayrollYear> = {
  "2026": { ssWageBase: 184_500_00, nvUiWageBase: 43_700_00 },
  "2027": { ssWageBase: 192_300_00, nvUiWageBase: 45_400_00 },
};

/** Per 100,000. */
export const RATES = {
  /** Social Security, each side. */
  ss: 6_200,
  /** Medicare, each side, no cap. */
  medicare: 1_450,
  /** Additional Medicare: employee only, on wages over $200,000 in the year. */
  addlMedicare: 900,
  /** FUTA after the full 5.4% state credit (Nevada is not a credit-reduction state). */
  futa: 600,
  /** Nevada Career Enhancement Program, on the same wages as UI. */
  nvCep: 50,
  /** Nevada Modified Business Tax, general business. */
  nvMbt: 1_170,
} as const;

export const ADDL_MEDICARE_FLOOR = 200_000_00;
export const FUTA_WAGE_BASE = 7_000_00;
/** MBT only applies to wages over this much in a calendar quarter (all employees together). */
export const MBT_QUARTER_EXEMPT = 50_000_00;

/** Nevada's rate for a new employer; an experienced employer gets its own rate each year. */
export const NV_UI_NEW_EMPLOYER = 2_950;
export const NV_UI_MIN = 250;
export const NV_UI_MAX = 5_400;

export interface PayrollSettings {
  /** Nevada unemployment (UI) rate, per 100,000. From the yearly DETR rate notice. */
  nvUiRate: number;
}

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = { nvUiRate: NV_UI_NEW_EMPLOYER };

export interface PayCalc {
  year: string;
  /** Taken out of the paycheck. */
  employee: { fedWithhold: number; ss: number; medicare: number; addlMedicare: number };
  /** Paid by the company on top of the wages. */
  employer: { ss: number; medicare: number; futa: number; nvUi: number; nvCep: number; nvMbt: number };
  /** Wages each capped tax was actually charged on (so the screen can say "cap reached"). */
  taxable: { ss: number; futa: number; nvUi: number; nvMbt: number; addlMedicare: number };
  /** Gross minus everything taken out. */
  net: number;
  /** Sum of the employer block: the company's own cost on top of gross. */
  employerTax: number;
  /** What this paycheck adds to each amount owed. */
  owed: { federal: number; futa: number; nvUi: number; nvMbt: number };
  /** Every tax this paycheck creates, both sides. */
  totalTax: number;
}

export interface Paycheck {
  id: string;
  employee: string;
  payDate: string;
  grossCents: number;
  fedWithholdCents: number;
  /** An owner/officer: the gross is booked to Officer wages. The taxes are the same as anyone's. */
  officer?: boolean;
  calc: PayCalc;
  /** Rates in force when it was recorded. */
  settings: PayrollSettings;
  createdAt: string;
}

/** What came before this paycheck, as far as the caps care. */
export interface PayPrior {
  /** This employee's gross wages already paid in the same calendar year. */
  ytdGross: number;
  /** Everyone's gross wages already paid in the same calendar quarter. */
  quarterGrossAll: number;
}

const tax = (wages: number, rate: number) => Math.round((wages * rate) / 100_000);
/** How much of `gross` still falls under a yearly `cap`, given `before` already paid. */
const underCap = (gross: number, before: number, cap: number) => Math.max(0, Math.min(gross, cap - before));
/** How much of `gross` falls over a `floor`, given `before` already paid. */
const overFloor = (gross: number, before: number, floor: number) => Math.max(0, before + gross - floor) - Math.max(0, before - floor);

export const employeeKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
export const quarterOf = (date: string) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;

export function validSettings(s: PayrollSettings): PayrollSettings {
  if (!Number.isInteger(s.nvUiRate) || s.nvUiRate < NV_UI_MIN || s.nvUiRate > NV_UI_MAX) {
    throw new PayrollError("Nevada unemployment rates run from 0.25% to 5.4%.");
  }
  return { nvUiRate: s.nvUiRate };
}

export function computePaycheck(
  input: { payDate: string; grossCents: number; fedWithholdCents: number },
  prior: PayPrior,
  settings: PayrollSettings
): PayCalc {
  const { payDate, grossCents: gross, fedWithholdCents: fed } = input;
  if (!DATE_RE.test(payDate) || Number.isNaN(new Date(`${payDate}T00:00:00Z`).getTime())) throw new PayrollError("Pick a valid pay date.");
  const year = payDate.slice(0, 4);
  const y = PAYROLL_YEARS[year];
  if (!y) throw new PayrollError(`The ${year} wage caps aren't loaded, so ${year} paychecks can't be calculated yet.`);
  if (!Number.isInteger(gross) || gross <= 0) throw new PayrollError("Enter the gross wages.");
  if (!Number.isInteger(fed) || fed < 0) throw new PayrollError("Federal income tax withheld can't be negative.");
  const { nvUiRate } = validSettings(settings);

  const taxable = {
    ss: underCap(gross, prior.ytdGross, y.ssWageBase),
    futa: underCap(gross, prior.ytdGross, FUTA_WAGE_BASE),
    nvUi: underCap(gross, prior.ytdGross, y.nvUiWageBase),
    nvMbt: overFloor(gross, prior.quarterGrossAll, MBT_QUARTER_EXEMPT),
    addlMedicare: overFloor(gross, prior.ytdGross, ADDL_MEDICARE_FLOOR),
  };
  const ss = tax(taxable.ss, RATES.ss);
  const medicare = tax(gross, RATES.medicare);
  const employee = { fedWithhold: fed, ss, medicare, addlMedicare: tax(taxable.addlMedicare, RATES.addlMedicare) };
  const employer = {
    ss,
    medicare,
    futa: tax(taxable.futa, RATES.futa),
    nvUi: tax(taxable.nvUi, nvUiRate),
    // Employers at the 5.4% maximum don't pay the CEP.
    nvCep: nvUiRate >= NV_UI_MAX ? 0 : tax(taxable.nvUi, RATES.nvCep),
    nvMbt: tax(taxable.nvMbt, RATES.nvMbt),
  };
  const withheld = employee.fedWithhold + employee.ss + employee.medicare + employee.addlMedicare;
  const net = gross - withheld;
  if (net < 0) throw new PayrollError("The withholding is more than the paycheck.");
  const employerTax = employer.ss + employer.medicare + employer.futa + employer.nvUi + employer.nvCep + employer.nvMbt;
  const owed = {
    federal: withheld + employer.ss + employer.medicare,
    futa: employer.futa,
    nvUi: employer.nvUi + employer.nvCep,
    nvMbt: employer.nvMbt,
  };
  return { year, employee, employer, taxable, net, employerTax, owed, totalTax: owed.federal + owed.futa + owed.nvUi + owed.nvMbt };
}

/** The caps' view of what was already paid before a paycheck dated `payDate` for `employee`. */
export function priorFor(live: Paycheck[], employee: string, payDate: string): PayPrior {
  const key = employeeKey(employee);
  const year = payDate.slice(0, 4);
  const quarter = quarterOf(payDate);
  let ytdGross = 0;
  let quarterGrossAll = 0;
  for (const p of live) {
    if (p.payDate > payDate) continue;
    if (p.payDate.slice(0, 4) === year && employeeKey(p.employee) === key) ytdGross += p.grossCents;
    if (quarterOf(p.payDate) === quarter) quarterGrossAll += p.grossCents;
  }
  return { ytdGross, quarterGrossAll };
}

/**
 * Caps are worked out in date order, so a paycheck can't be slipped in before one that is
 * already recorded for the same person in the same year (void the later one first).
 */
export function laterPaycheck(live: Paycheck[], employee: string, payDate: string): Paycheck | undefined {
  const key = employeeKey(employee);
  const year = payDate.slice(0, 4);
  return live.find((p) => employeeKey(p.employee) === key && p.payDate.slice(0, 4) === year && p.payDate > payDate);
}

/** Whether this person's most recent paycheck was an officer's (the starting point for their next one). */
export function wasOfficer(live: Paycheck[], employee: string): boolean {
  const key = employeeKey(employee);
  const mine = live.filter((p) => employeeKey(p.employee) === key).sort((a, b) => (a.payDate + a.createdAt < b.payDate + b.createdAt ? -1 : 1));
  return mine[mine.length - 1]?.officer === true;
}

/** The balanced journal lines for one paycheck. */
export function paycheckLines(gross: number, c: PayCalc, officer = false): JournalLine[] {
  const dr = (account: string, cents: number, memo: string): JournalLine[] => (cents > 0 ? [{ account, debit: cents, credit: 0, memo }] : []);
  const cr = (account: string, cents: number, memo: string): JournalLine[] => (cents > 0 ? [{ account, debit: 0, credit: cents, memo }] : []);
  return [
    ...(officer ? dr(ACCT.officerWages, gross, "Gross officer wages") : dr(ACCT.wages, gross, "Gross wages")),
    ...dr(ACCT.payrollTax, c.employerTax, "Employer payroll taxes"),
    ...cr(ACCT.payrollFederal, c.owed.federal, "Withheld income tax + Social Security + Medicare (both halves)"),
    ...cr(ACCT.payrollFuta, c.owed.futa, "Federal unemployment (FUTA)"),
    ...cr(ACCT.payrollNvUi, c.owed.nvUi, "Nevada unemployment + CEP"),
    ...cr(ACCT.payrollNvMbt, c.owed.nvMbt, "Nevada Modified Business Tax"),
    ...cr(ACCT.netWages, c.net, "Take-home pay"),
  ];
}

/** 6,200 → "6.2%". */
export function pct(rate: number): string {
  return `${(rate / 1000).toFixed(3).replace(/\.?0+$/, "")}%`;
}
