/**
 * Payroll math checked against figures worked out by hand.
 * Run: npx tsx scripts/test-payroll.mts
 */
import assert from "node:assert/strict";
import { computePaycheck, laterPaycheck, paycheckLines, priorFor, PayrollError, wasOfficer, type Paycheck } from "../src/lib/accounting/payroll";

const S = { nvUiRate: 2_950 };
const pay = (gross: number, fed: number, ytd = 0, qtr = ytd, date = "2026-03-15", s = S) =>
  computePaycheck({ payDate: date, grossCents: gross, fedWithholdCents: fed }, { ytdGross: ytd, quarterGrossAll: qtr }, s);
const balanced = (gross: number, c: ReturnType<typeof pay>) => {
  const l = paycheckLines(gross, c);
  assert.equal(l.reduce((s, x) => s + x.debit, 0), l.reduce((s, x) => s + x.credit, 0), "entry balances");
};

// A: first $5,000 paycheck of the year, $400 federal withholding
let c = pay(500_000, 40_000);
assert.deepEqual(c.employee, { fedWithhold: 40_000, ss: 31_000, medicare: 7_250, addlMedicare: 0 });
assert.deepEqual(c.employer, { ss: 31_000, medicare: 7_250, futa: 3_000, nvUi: 14_750, nvCep: 250, nvMbt: 0 });
assert.equal(c.net, 421_750);
assert.equal(c.employerTax, 56_250);
assert.deepEqual(c.owed, { federal: 116_500, futa: 3_000, nvUi: 15_000, nvMbt: 0 });
assert.equal(c.totalTax, 134_500);
balanced(500_000, c);

// B: second $5,000 — only $2,000 is left under the $7,000 FUTA cap
c = pay(500_000, 40_000, 500_000);
assert.equal(c.employer.futa, 1_200);
assert.equal(c.employer.nvUi, 14_750);
balanced(500_000, c);

// C: crossing the 2026 Social Security base ($184,500) — $1,500 still taxable; state caps long passed
c = pay(500_000, 0, 18_300_000, 0);
assert.equal(c.employee.ss, 9_300);
assert.equal(c.employer.ss, 9_300);
assert.equal(c.employer.futa, 0);
assert.equal(c.employer.nvUi, 0);
assert.equal(c.employer.nvCep, 0);
assert.equal(c.employee.medicare, 7_250);
balanced(500_000, c);

// D: crossing $200,000 — Additional Medicare on $3,000, employee only
c = pay(500_000, 0, 19_800_000, 0);
assert.equal(c.employee.addlMedicare, 2_700);
assert.equal(c.employee.ss, 0);
assert.equal(c.employer.medicare, 7_250);
balanced(500_000, c);

// E: Nevada MBT — quarter already at $48,000, so $3,000 of this check is over $50,000
c = pay(500_000, 0, 0, 4_800_000);
assert.equal(c.employer.nvMbt, 3_510);
assert.equal(c.owed.nvMbt, 3_510);
balanced(500_000, c);

// F: 2027 uses the 2027 bases ($192,300 SS, $45,400 Nevada)
c = pay(500_000, 0, 19_000_000, 0, "2027-06-01");
assert.equal(c.employee.ss, 14_260); // $2,300 left under the base
c = pay(500_000, 0, 4_400_000, 0, "2027-06-01");
assert.equal(c.employer.nvUi, 4_130); // $1,400 left × 2.95%
assert.equal(pay(500_000, 0, 4_400_000, 0, "2026-06-01").employer.nvUi, 0); // 2026 base is $43,700

// G: an employer at the 5.4% maximum pays no CEP
c = pay(500_000, 0, 0, 0, "2026-03-15", { nvUiRate: 5_400 });
assert.equal(c.employer.nvUi, 27_000);
assert.equal(c.employer.nvCep, 0);

// H: refusals
assert.throws(() => pay(500_000, 0, 0, 0, "2028-01-05"), PayrollError); // caps not loaded
assert.throws(() => pay(0, 0), PayrollError);
assert.throws(() => pay(100_000, 95_000), PayrollError); // withholding exceeds the check
assert.throws(() => pay(100_000, 0, 0, 0, "2026-03-15", { nvUiRate: 9_000 }), PayrollError);
assert.throws(() => pay(100_050.5, 0), PayrollError);

// I: year-to-date and quarter lookups
const mk = (employee: string, payDate: string, grossCents: number): Paycheck => ({ id: payDate + employee, employee, payDate, grossCents, fedWithholdCents: 0, calc: pay(grossCents, 0), settings: S, createdAt: payDate });
const hist = [mk("Ann Lee", "2026-01-15", 300_000), mk("ann  lee", "2026-02-15", 300_000), mk("Bo Ray", "2026-02-20", 900_000), mk("Ann Lee", "2025-12-15", 700_000)];
assert.deepEqual(priorFor(hist, "ANN LEE", "2026-03-01"), { ytdGross: 600_000, quarterGrossAll: 1_500_000 });
assert.deepEqual(priorFor(hist, "Ann Lee", "2026-04-01"), { ytdGross: 600_000, quarterGrossAll: 0 });
assert.equal(laterPaycheck(hist, "Ann Lee", "2026-02-01")?.payDate, "2026-02-15");
assert.equal(laterPaycheck(hist, "Ann Lee", "2026-02-15"), undefined);
assert.equal(laterPaycheck(hist, "Bo Ray", "2026-01-01")?.payDate, "2026-02-20");

// J: an officer's gross goes to 5110 instead of 5100; every other line is identical
c = pay(500_000, 40_000);
const [staff, boss] = [paycheckLines(500_000, c), paycheckLines(500_000, c, true)];
assert.deepEqual([staff[0].account, staff[0].debit], ["5100", 500_000]);
assert.deepEqual([boss[0].account, boss[0].debit], ["5110", 500_000]);
assert.deepEqual(boss.slice(1), staff.slice(1));
assert.equal(boss.some((l) => l.account === "5100"), false);
assert.equal(wasOfficer(hist, "Ann Lee"), false);
const mixed = [{ ...mk("Ann Lee", "2026-03-15", 300_000), officer: true }, ...hist];
assert.equal(wasOfficer(mixed, "ann lee"), true); // the newest one decides, whatever the order
assert.equal(wasOfficer(mixed, "Bo Ray"), false);
assert.equal(wasOfficer(mixed, ""), false);

console.log("payroll math: all checks pass");
