"use client";

import { useMemo, useState } from "react";
import { natural, sumByAccount } from "@/lib/accounting/ledger";
import {
  computePaycheck,
  employeeKey,
  FUTA_WAGE_BASE,
  laterPaycheck,
  MBT_QUARTER_EXEMPT,
  NV_UI_MAX,
  PAYROLL_YEARS,
  PayrollError,
  pct,
  priorFor,
  RATES,
  wasOfficer,
  type PayCalc,
} from "@/lib/accounting/payroll";
import { ACCT } from "@/lib/accounting/types";
import type { Ctx } from "./Accounting";
import { act, fmtDate, parseCents, usd } from "./shared";

/** Where each payroll tax is owed, and what clears it. */
const OWED: { code: string; label: string; tip: string }[] = [
  { code: ACCT.payrollFederal, label: "Federal (941)", tip: "Income tax you withheld plus both halves of Social Security and Medicare. Paid to the IRS through EFTPS. When you pay, book that bank line to account 2200." },
  { code: ACCT.payrollFuta, label: "FUTA (940)", tip: "Federal unemployment tax. When you pay, book that bank line to account 2210." },
  { code: ACCT.payrollNvUi, label: "Nevada unemployment", tip: "Nevada UI and CEP, paid to DETR each quarter. When you pay, book that bank line to account 2220." },
  { code: ACCT.payrollNvMbt, label: "Nevada MBT", tip: "Modified Business Tax, paid to the Nevada Department of Taxation each quarter. When you pay, book that bank line to account 2230." },
  { code: ACCT.netWages, label: "Paychecks not matched", tip: "Take-home pay recorded here but not yet matched to the bank. Book each paycheck's bank line to account 2250 and this returns to zero." },
];

export function Payroll({ ctx }: { ctx: Ctx }) {
  const { snap, run, busy, today, say } = ctx;
  const [employee, setEmployee] = useState("");
  const [payDate, setPayDate] = useState(today);
  const [gross, setGross] = useState("");
  const [fed, setFed] = useState("");
  // null = nobody has touched the box, so it follows this person's last paycheck.
  const [officerPick, setOfficerPick] = useState<boolean | null>(null);
  const [rate, setRate] = useState(() => (snap.payroll.nvUiRate / 1000).toString());
  const [year, setYear] = useState(today.slice(0, 4));

  const live = useMemo(() => snap.paychecks.filter((p) => !p.voided), [snap.paychecks]);
  const names = useMemo(() => [...new Map(live.map((p) => [employeeKey(p.employee), p.employee])).values()].sort(), [live]);
  const sums = useMemo(() => sumByAccount(snap.entries, "accrual", null, "9999-12-31"), [snap.entries]);
  const owed = OWED.map((o) => {
    const a = snap.accounts.find((x) => x.code === o.code);
    return { ...o, cents: a ? natural(a, sums.get(o.code)) : 0 };
  });

  const officer = officerPick ?? wasOfficer(live, employee);
  const grossCents = parseCents(gross);
  const fedCents = fed.trim() === "" ? 0 : parseCents(fed);
  // The same math the server runs, so what you see is what gets booked.
  const preview = useMemo((): { calc?: PayCalc; why?: string } => {
    if (!employee.trim() || grossCents === null || fedCents === null) return {};
    const later = laterPaycheck(live, employee, payDate);
    if (later) return { why: `${later.employee} already has a paycheck dated ${fmtDate(later.payDate)}. Enter paychecks oldest first, or void that one.` };
    try {
      return { calc: computePaycheck({ payDate, grossCents, fedWithholdCents: fedCents }, priorFor(live, employee, payDate), snap.payroll) };
    } catch (e) {
      return { why: e instanceof PayrollError ? e.message : "That can't be calculated." };
    }
  }, [employee, payDate, grossCents, fedCents, live, snap.payroll]);
  const calc = preview.calc;
  const caps = PAYROLL_YEARS[payDate.slice(0, 4)];

  const years = useMemo(() => [...new Set([today.slice(0, 4), ...snap.paychecks.map((p) => p.payDate.slice(0, 4))])].sort().reverse(), [snap.paychecks, today]);
  const shown = snap.paychecks.filter((p) => p.payDate.slice(0, 4) === year).slice().reverse();
  const shownLive = shown.filter((p) => !p.voided);
  const total = (f: (c: PayCalc) => number) => shownLive.reduce((s, p) => s + f(p.calc), 0);
  // Only the newest live paycheck per person can be voided (the caps run in date order).
  const voidable = new Set(live.filter((p) => !laterPaycheck(live, p.employee, p.payDate)).map((p) => p.id));
  const byPerson = [...new Map(shownLive.map((p) => [employeeKey(p.employee), p.employee])).entries()].map(([key, name]) => {
    const mine = shownLive.filter((p) => employeeKey(p.employee) === key);
    return { name, gross: mine.reduce((s, p) => s + p.grossCents, 0), fed: mine.reduce((s, p) => s + p.calc.employee.fedWithhold, 0), ss: mine.reduce((s, p) => s + p.calc.employee.ss, 0), medicare: mine.reduce((s, p) => s + p.calc.employee.medicare + p.calc.employee.addlMedicare, 0), net: mine.reduce((s, p) => s + p.calc.net, 0) };
  });

  const rateNum = Number(rate);
  const ratePer100k = Number.isFinite(rateNum) ? Math.round(rateNum * 1000) : NaN;
  const rateChanged = ratePer100k !== snap.payroll.nvUiRate;

  return (
    <div className="ac-stack">
      <div className="card ac-pad">
        <h2 className="card-title">Payroll taxes owed</h2>
        <div className="tiles">
          {owed.map((o) => (
            <div key={o.code} className="card ac-pad" data-tip={o.tip}>
              <div className="label">{o.label}</div>
              <div className="total">{usd(o.cents)}</div>
              <div className="ac-note">Account {o.code}</div>
            </div>
          ))}
        </div>
        <p className="ac-note" style={{ marginBottom: 0 }}>
          These are running balances in the books. Each one drops when you book the bank line that paid it to the account shown. This page does not file or pay anything.
        </p>
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Record a paycheck</h2>
        <div className="fields">
          <label>
            <span className="label">Employee</span>
            <input className="input" list="ac-employees" value={employee} onChange={(e) => { setEmployee(e.target.value); setOfficerPick(null); }} placeholder="Full name" />
            <datalist id="ac-employees">{names.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
          <label><span className="label">Pay date</span><input className="input" type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></label>
          <label><span className="label" data-tip="Wages before anything is taken out.">Gross wages</span><input className="input" inputMode="decimal" value={gross} onChange={(e) => setGross(e.target.value)} placeholder="0.00" /></label>
          <label><span className="label" data-tip="From the worker's W-4 and the IRS withholding tables (Publication 15-T). This one isn't calculated for you.">Federal income tax withheld</span><input className="input" inputMode="decimal" value={fed} onChange={(e) => setFed(e.target.value)} placeholder="0.00" /></label>
        </div>
        <label className="ac-check" style={{ marginTop: 12, width: "fit-content" }} data-tip="Books the gross wages to 5110 Officer wages instead of 5100, because the S corp return reports officer pay on its own line. The taxes are the same.">
          <input type="checkbox" checked={officer} onChange={(e) => setOfficerPick(e.target.checked)} />
          <span>Owner / officer of the company</span>
        </label>

        {preview.why && <p className="ac-note" role="alert" style={{ color: "var(--color-danger)" }}>{preview.why}</p>}
        {!calc && !preview.why && <p className="ac-note">Enter a name and the gross wages to see the taxes.</p>}

        {calc && (
          <div className="ac-grid" style={{ marginTop: 12 }}>
            <div>
              <div className="label">Taken out of the paycheck</div>
              <table className="ac-table">
                <tbody>
                  <tr><td>Federal income tax (you entered)</td><td className="num">{usd(calc.employee.fedWithhold)}</td></tr>
                  <tr data-tip={`${pct(RATES.ss)} of wages, up to ${usd(caps.ssWageBase)} a year.`}><td>Social Security {pct(RATES.ss)}{calc.taxable.ss < grossCents! && <span className="ac-note"> — cap reached</span>}</td><td className="num">{usd(calc.employee.ss)}</td></tr>
                  <tr><td>Medicare {pct(RATES.medicare)}</td><td className="num">{usd(calc.employee.medicare)}</td></tr>
                  {calc.employee.addlMedicare > 0 && <tr data-tip="Extra Medicare on wages over $200,000 in the year. Employee only."><td>Additional Medicare {pct(RATES.addlMedicare)}</td><td className="num">{usd(calc.employee.addlMedicare)}</td></tr>}
                  <tr className="ac-strong"><td>Take-home pay</td><td className="num">{usd(calc.net)}</td></tr>
                </tbody>
              </table>
            </div>
            <div>
              <div className="label">Company pays on top</div>
              <table className="ac-table">
                <tbody>
                  <tr><td>Social Security {pct(RATES.ss)}</td><td className="num">{usd(calc.employer.ss)}</td></tr>
                  <tr><td>Medicare {pct(RATES.medicare)}</td><td className="num">{usd(calc.employer.medicare)}</td></tr>
                  <tr data-tip={`${pct(RATES.futa)} of the first ${usd(FUTA_WAGE_BASE)} each person earns in a year.`}><td>FUTA {pct(RATES.futa)}{calc.taxable.futa < grossCents! && <span className="ac-note"> — {calc.taxable.futa ? "cap reached" : "over the cap"}</span>}</td><td className="num">{usd(calc.employer.futa)}</td></tr>
                  <tr data-tip={`Your Nevada rate on the first ${usd(caps.nvUiWageBase)} each person earns in a year.`}><td>Nevada unemployment {pct(snap.payroll.nvUiRate)}{calc.taxable.nvUi < grossCents! && <span className="ac-note"> — {calc.taxable.nvUi ? "cap reached" : "over the cap"}</span>}</td><td className="num">{usd(calc.employer.nvUi)}</td></tr>
                  <tr data-tip="Nevada Career Enhancement Program, on the same wages as unemployment."><td>Nevada CEP {snap.payroll.nvUiRate >= NV_UI_MAX ? "(exempt at 5.4%)" : pct(RATES.nvCep)}</td><td className="num">{usd(calc.employer.nvCep)}</td></tr>
                  <tr data-tip={`${pct(RATES.nvMbt)} of all wages over ${usd(MBT_QUARTER_EXEMPT)} in a calendar quarter.`}><td>Nevada MBT {pct(RATES.nvMbt)}{calc.taxable.nvMbt === 0 && <span className="ac-note"> — under {usd(MBT_QUARTER_EXEMPT)} this quarter</span>}</td><td className="num">{usd(calc.employer.nvMbt)}</td></tr>
                  <tr className="ac-strong"><td>Employer taxes</td><td className="num">{usd(calc.employerTax)}</td></tr>
                </tbody>
              </table>
            </div>
            <div className="ac-wide">
              <table className="ac-table">
                <tbody>
                  <tr className="ac-strong" data-tip="Every tax this paycheck creates, both halves. It is added to the amounts owed above."><td>Tax liability from this paycheck</td><td className="num">{usd(calc.totalTax)}</td></tr>
                  <tr data-tip="Gross wages plus the employer's own taxes."><td>Total cost to the company</td><td className="num">{usd(grossCents! + calc.employerTax)}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        )}

        <button
          className="btn btn-primary"
          style={{ marginTop: 12 }}
          disabled={busy || !calc}
          onClick={() =>
            void run(async () => {
              await act("add_paycheck", { employee, payDate, grossCents, fedWithholdCents: fedCents, officer });
              setGross("");
              setFed("");
              setOfficerPick(null);
              setYear(payDate.slice(0, 4));
              say(`Paycheck recorded for ${employee.trim()}.`);
            })
          }
        >
          Record paycheck
        </button>
      </div>

      <div className="card ac-pad">
        <div className="ac-row-between">
          <h2 className="card-title" style={{ margin: 0 }}>Paychecks</h2>
          <select className="input" value={year} onChange={(e) => setYear(e.target.value)} aria-label="Year" style={{ width: "auto" }}>
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        {shown.length === 0 ? (
          <p className="ac-empty">No paychecks recorded for {year}.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
          <table className="ac-table">
            <thead>
              <tr><th>Date</th><th>Employee</th><th className="num">Gross</th><th className="num" data-tip="Federal income tax, Social Security and Medicare taken out of the paycheck.">Withheld</th><th className="num">Take-home</th><th className="num" data-tip="The company's own taxes on top of the wages.">Employer tax</th><th /></tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.id} style={p.voided ? { opacity: 0.45, textDecoration: "line-through" } : undefined}>
                  <td>{fmtDate(p.payDate)}</td>
                  <td>{p.employee}{p.officer && <span className="ac-kind"> officer</span>}{p.voided && <span className="ac-kind"> voided</span>}</td>
                  <td className="num">{usd(p.grossCents)}</td>
                  <td className="num">{usd(p.grossCents - p.calc.net)}</td>
                  <td className="num">{usd(p.calc.net)}</td>
                  <td className="num">{usd(p.calc.employerTax)}</td>
                  <td className="num">
                    {!p.voided && voidable.has(p.id) && (
                      <button className="btn btn-ghost" disabled={busy} onClick={() => { if (confirm(`Void ${p.employee}'s ${fmtDate(p.payDate)} paycheck? Its entry is reversed in the Journal.`)) void run(async () => { await act("void_paycheck", { id: p.id }); say("Paycheck voided."); }); }}>Void</button>
                    )}
                  </td>
                </tr>
              ))}
              {shownLive.length > 0 && (
                <tr className="ac-strong">
                  <td colSpan={2}>{year} total</td>
                  <td className="num">{usd(shownLive.reduce((s, p) => s + p.grossCents, 0))}</td>
                  <td className="num">{usd(shownLive.reduce((s, p) => s + p.grossCents - p.calc.net, 0))}</td>
                  <td className="num">{usd(total((c) => c.net))}</td>
                  <td className="num">{usd(total((c) => c.employerTax))}</td>
                  <td />
                </tr>
              )}
            </tbody>
          </table>
          </div>
        )}
        {byPerson.length > 0 && (
          <>
            <div className="label" style={{ marginTop: 16 }} data-tip="Year-to-date figures per person, the same numbers a W-2 is built from.">{year} by employee</div>
            <div style={{ overflowX: "auto" }}>
            <table className="ac-table">
              <thead><tr><th>Employee</th><th className="num">Wages</th><th className="num">Federal tax withheld</th><th className="num">Social Security</th><th className="num">Medicare</th><th className="num">Take-home</th></tr></thead>
              <tbody>
                {byPerson.map((r) => (
                  <tr key={r.name}><td>{r.name}</td><td className="num">{usd(r.gross)}</td><td className="num">{usd(r.fed)}</td><td className="num">{usd(r.ss)}</td><td className="num">{usd(r.medicare)}</td><td className="num">{usd(r.net)}</td></tr>
                ))}
              </tbody>
            </table>
            </div>
          </>
        )}
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Rates used</h2>
        <table className="ac-table">
          <tbody>
            <tr><td>Social Security</td><td>{pct(RATES.ss)} each side, wages up to {Object.entries(PAYROLL_YEARS).map(([y, v]) => `${usd(v.ssWageBase)} (${y})`).join(", ")}</td></tr>
            <tr><td>Medicare</td><td>{pct(RATES.medicare)} each side, no cap; plus {pct(RATES.addlMedicare)} from the employee over $200,000</td></tr>
            <tr><td>FUTA</td><td>{pct(RATES.futa)} on the first {usd(FUTA_WAGE_BASE)} per person a year</td></tr>
            <tr><td>Nevada unemployment</td><td>{pct(snap.payroll.nvUiRate)} (yours) + {pct(RATES.nvCep)} CEP, wages up to {Object.entries(PAYROLL_YEARS).map(([y, v]) => `${usd(v.nvUiWageBase)} (${y})`).join(", ")}</td></tr>
            <tr><td>Nevada MBT</td><td>{pct(RATES.nvMbt)} of wages over {usd(MBT_QUARTER_EXEMPT)} in a quarter</td></tr>
          </tbody>
        </table>
        <div className="ac-actions" style={{ marginTop: 12 }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span className="label" data-tip="Nevada sends each employer its own rate every year. New employers pay 2.95%. Changing it affects paychecks recorded from now on.">Your Nevada unemployment rate %</span>
            <input className="input" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} aria-label="Nevada unemployment rate percent" style={{ width: 90 }} />
          </label>
          <button className="btn" disabled={busy || !rateChanged || !Number.isInteger(ratePer100k)} onClick={() => void run(async () => { await act("payroll_settings", { nvUiRate: ratePer100k }); say("Nevada unemployment rate saved."); })}>Save rate</button>
        </div>
        <p className="ac-note" style={{ marginBottom: 0 }}>
          Gross wages are treated as fully taxable: pre-tax deductions such as a 401(k) or health premiums are not handled here. Federal income tax withholding is whatever you enter. Check the figures with your accountant before you file.
        </p>
      </div>
    </div>
  );
}
