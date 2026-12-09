"use client";

import { useMemo, useState } from "react";
import { arAging, balanceSheet, generalLedger, profitLoss, trialBalance, type Basis, type ReportRow } from "@/lib/accounting/ledger";
import type { Ctx } from "./Accounting";
import { csv, download, fmtDate, PRESETS, presetRange, usd, type Preset } from "./shared";

type Kind = "pl" | "bs" | "tb" | "gl" | "ar";
const KINDS: { id: Kind; label: string }[] = [
  { id: "pl", label: "Profit & loss" },
  { id: "bs", label: "Balance sheet" },
  { id: "tb", label: "Trial balance" },
  { id: "gl", label: "General ledger" },
  { id: "ar", label: "A/R aging" },
];

export function Reports({ ctx }: { ctx: Ctx }) {
  const { snap, today } = ctx;
  const [kind, setKind] = useState<Kind>("pl");
  const [preset, setPreset] = useState<Preset | "Custom">("This month");
  const [range, setRange] = useState<[string, string]>(() => presetRange("This month", today));
  const [basis, setBasis] = useState<Basis>("accrual");
  const [glCode, setGlCode] = useState("1000");
  const [from, to] = range;
  const periodic = kind === "pl" || kind === "gl";

  const pick = (p: Preset) => {
    setPreset(p);
    setRange(presetRange(p, today));
  };

  const title = KINDS.find((k) => k.id === kind)!.label;
  const sub = periodic ? `${fmtDate(from)} – ${fmtDate(to)}` : `As of ${fmtDate(to)}`;
  const file = `${kind}-${periodic ? `${from}_${to}` : to}.csv`;

  const pl = useMemo(() => profitLoss(snap.entries, snap.accounts, from, to, basis), [snap, from, to, basis]);
  const bs = useMemo(() => balanceSheet(snap.entries, snap.accounts, to), [snap, to]);
  const tb = useMemo(() => trialBalance(snap.entries, snap.accounts, to), [snap, to]);
  const glAcct = snap.accounts.find((a) => a.code === glCode) ?? snap.accounts[0];
  const gl = useMemo(() => generalLedger(snap.entries, glAcct, from, to), [snap, glAcct, from, to]);
  const ar = useMemo(() => arAging(snap.invoices, to), [snap, to]);

  function exportCsv() {
    const head = [[`Digital Horizon — ${title}`], [sub + (kind === "pl" ? ` · ${basis} basis` : "")], []];
    const sec = (name: string, rows: ReportRow[], total: number) => [[name], ...rows.map((r) => [`${r.code} ${r.name}`, (r.cents / 100).toFixed(2)]), [`Total ${name}`, (total / 100).toFixed(2)], []];
    let body: (string | number)[][] = [];
    if (kind === "pl") body = [...sec("Income", pl.income, pl.totalIncome), ...sec("Expenses", pl.expenses, pl.totalExpenses), ["Net income", (pl.netIncome / 100).toFixed(2)]];
    if (kind === "bs") body = [...sec("Assets", bs.assets, bs.totalAssets), ...sec("Liabilities", bs.liabilities, bs.totalLiabilities), ...sec("Equity", [...bs.equity, { code: "", name: "Earnings to date", cents: bs.earnings }], bs.totalEquity)];
    if (kind === "tb") body = [["Account", "Debit", "Credit"], ...tb.rows.map((r) => [`${r.code} ${r.name}`, r.debit ? (r.debit / 100).toFixed(2) : "", r.credit ? (r.credit / 100).toFixed(2) : ""]), ["Total", (tb.debit / 100).toFixed(2), (tb.credit / 100).toFixed(2)]];
    if (kind === "gl") body = [["Date", "Description", "Debit", "Credit", "Balance"], ["", "Opening balance", "", "", (gl.opening / 100).toFixed(2)], ...gl.rows.map((r) => [r.date, r.memo, r.debit ? (r.debit / 100).toFixed(2) : "", r.credit ? (r.credit / 100).toFixed(2) : "", (r.balance / 100).toFixed(2)])];
    if (kind === "ar") body = [["Invoice", "Client", "Issued", "Due", "Days past due", "Balance"], ...ar.rows.map((r) => [r.number, r.client, r.issueDate, r.dueDate, Math.max(0, r.daysPast), (r.balanceCents / 100).toFixed(2)]), ["Total", "", "", "", "", (ar.total / 100).toFixed(2)]];
    download(file, csv([...head, ...(kind === "gl" ? [[`Account: ${glAcct.code} ${glAcct.name}`], []] : []), ...body]));
  }

  return (
    <div className="ac-stack">
      <div className="card ac-pad ac-noprint">
        <div className="ac-tabs" role="tablist">
          {KINDS.map((k) => (
            <button key={k.id} role="tab" aria-selected={kind === k.id} className="ac-tab" onClick={() => setKind(k.id)}>{k.label}</button>
          ))}
        </div>
        <div className="ac-controls">
          {periodic ? (
            <>
              <select className="input" aria-label="Period" value={preset} onChange={(e) => (e.target.value === "Custom" ? setPreset("Custom") : pick(e.target.value as Preset))}>
                {PRESETS.map((p) => <option key={p}>{p}</option>)}
                <option>Custom</option>
              </select>
              <input className="input" type="date" aria-label="From" value={from} onChange={(e) => { setPreset("Custom"); setRange([e.target.value, to]); }} />
              <input className="input" type="date" aria-label="To" value={to} onChange={(e) => { setPreset("Custom"); setRange([from, e.target.value]); }} />
            </>
          ) : (
            <label className="ac-inline"><span className="label">As of</span><input className="input" type="date" value={to} onChange={(e) => setRange([from, e.target.value])} /></label>
          )}
          {kind === "pl" && (
            <div className="ac-seg" role="group" aria-label="Basis">
              {(["accrual", "cash"] as Basis[]).map((b) => (
                <button key={b} aria-pressed={basis === b} onClick={() => setBasis(b)}>{b === "accrual" ? "Accrual" : "Cash"}</button>
              ))}
            </div>
          )}
          {kind === "gl" && (
            <select className="input" aria-label="Account" value={glCode} onChange={(e) => setGlCode(e.target.value)}>
              {snap.accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
            </select>
          )}
          <button className="btn" onClick={exportCsv}>Export CSV</button>
          <button className="btn" onClick={() => window.print()}>Print</button>
        </div>
        {kind === "pl" && <p className="ac-note">{basis === "accrual" ? "Accrual: income counts when you invoice it." : "Cash: income counts when the payment is received (invoice payments only; Stripe and bank-booked income already count when received)."}</p>}
      </div>

      <div className="card ac-pad ac-report">
        <header className="ac-report-head">
          <div className="label">Digital Horizon</div>
          <h2 className="card-title" style={{ margin: 0 }}>{title}</h2>
          <div className="ac-note">{sub}{kind === "pl" ? ` · ${basis === "accrual" ? "Accrual" : "Cash"} basis` : ""}{kind === "gl" ? ` · ${glAcct.code} ${glAcct.name}` : ""}</div>
        </header>

        {kind === "pl" && (
          <table className="ac-table">
            <tbody>
              <Section name="Income" rows={pl.income} total={pl.totalIncome} />
              <Section name="Expenses" rows={pl.expenses} total={pl.totalExpenses} />
              <tr className="grand"><td>Net income</td><td className="num" style={pl.netIncome < 0 ? { color: "var(--color-danger)" } : undefined}>{usd(pl.netIncome)}</td></tr>
            </tbody>
          </table>
        )}
        {kind === "bs" && (
          <table className="ac-table">
            <tbody>
              <Section name="Assets" rows={bs.assets} total={bs.totalAssets} />
              <Section name="Liabilities" rows={bs.liabilities} total={bs.totalLiabilities} />
              <Section name="Equity" rows={[...bs.equity, ...(bs.earnings ? [{ code: "", name: "Earnings to date", cents: bs.earnings }] : [])]} total={bs.totalEquity} />
              <tr className="grand"><td>Liabilities + equity</td><td className="num">{usd(bs.totalLiabilities + bs.totalEquity)}</td></tr>
              <tr><td colSpan={2} className={bs.balanced ? "ac-ok" : "ac-warn"}>{bs.balanced ? "Balanced: assets equal liabilities plus equity ✓" : "Does not balance — something is wrong. Check the Journal."}</td></tr>
            </tbody>
          </table>
        )}
        {kind === "tb" && (
          <table className="ac-table">
            <thead><tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
            <tbody>
              {tb.rows.map((r) => <tr key={r.code}><td>{r.code} · {r.name}</td><td className="num">{r.debit ? usd(r.debit) : ""}</td><td className="num">{r.credit ? usd(r.credit) : ""}</td></tr>)}
              {tb.rows.length === 0 && <tr><td colSpan={3} className="ac-empty">No activity yet.</td></tr>}
              <tr className="grand"><td>Total</td><td className="num">{usd(tb.debit)}</td><td className="num">{usd(tb.credit)}</td></tr>
              <tr><td colSpan={3} className={tb.debit === tb.credit ? "ac-ok" : "ac-warn"}>{tb.debit === tb.credit ? "Debits equal credits ✓" : `Out of balance by ${usd(tb.debit - tb.credit)}`}</td></tr>
            </tbody>
          </table>
        )}
        {kind === "gl" && (
          <table className="ac-table">
            <thead><tr><th>Date</th><th>Description</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
            <tbody>
              <tr><td /><td><i>Opening balance</i></td><td /><td /><td className="num">{usd(gl.opening)}</td></tr>
              {gl.rows.map((r, i) => <tr key={i}><td>{fmtDate(r.date)}</td><td>{r.memo}</td><td className="num">{r.debit ? usd(r.debit) : ""}</td><td className="num">{r.credit ? usd(r.credit) : ""}</td><td className="num">{usd(r.balance)}</td></tr>)}
              <tr className="grand"><td /><td>Closing balance</td><td /><td /><td className="num">{usd(gl.closing)}</td></tr>
            </tbody>
          </table>
        )}
        {kind === "ar" && (
          <>
            <div className="tiles" style={{ marginBottom: 12 }}>
              {(["current", "1-30", "31-60", "61-90", "90+"] as const).map((b) => (
                <div key={b} className="ac-mini"><div className="label">{b === "current" ? "Not yet due" : `${b} days`}</div><div className="ac-strong">{usd(ar.totals[b])}</div></div>
              ))}
            </div>
            <table className="ac-table">
              <thead><tr><th>Invoice</th><th>Client</th><th>Due</th><th className="num">Days past due</th><th className="num">Balance</th></tr></thead>
              <tbody>
                {ar.rows.map((r) => <tr key={r.id}><td>{r.number}</td><td>{r.client}</td><td>{r.dueDate ? fmtDate(r.dueDate) : "On receipt"}</td><td className="num">{r.daysPast > 0 ? r.daysPast : "—"}</td><td className="num">{usd(r.balanceCents)}</td></tr>)}
                {ar.rows.length === 0 && <tr><td colSpan={5} className="ac-empty">Nothing owed. 🎉</td></tr>}
                <tr className="grand"><td colSpan={4}>Total owed</td><td className="num">{usd(ar.total)}</td></tr>
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

function Section({ name, rows, total }: { name: string; rows: ReportRow[]; total: number }) {
  return (
    <>
      <tr className="sec"><td colSpan={2}>{name}</td></tr>
      {rows.map((r) => <tr key={r.code + r.name}><td className="ind">{r.code ? `${r.code} · ` : ""}{r.name}</td><td className="num">{usd(r.cents)}</td></tr>)}
      {rows.length === 0 && <tr><td className="ind ac-note" colSpan={2}>None in this period</td></tr>}
      <tr className="tot"><td>Total {name.toLowerCase()}</td><td className="num">{usd(total)}</td></tr>
    </>
  );
}
