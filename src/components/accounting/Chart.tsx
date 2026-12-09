"use client";

import { useMemo, useState } from "react";
import { natural, sumByAccount } from "@/lib/accounting/ledger";
import type { Account, AccountType } from "@/lib/accounting/types";
import type { Ctx } from "./Accounting";
import { act, fmtDate, usd } from "./shared";
import { accountTip } from "./Tooltips";

const GROUPS: { type: AccountType; label: string; hint: string }[] = [
  { type: "asset", label: "Assets", hint: "1xxx" },
  { type: "liability", label: "Liabilities", hint: "2xxx" },
  { type: "equity", label: "Equity", hint: "3xxx" },
  { type: "income", label: "Income", hint: "4xxx" },
  { type: "expense", label: "Expenses", hint: "5xxx–9xxx" },
];

export function Chart({ ctx }: { ctx: Ctx }) {
  const { snap, run, busy, today, say } = ctx;
  const sums = useMemo(() => sumByAccount(snap.entries, "accrual", null, "9999-12-31"), [snap.entries]);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [type, setType] = useState<AccountType>("expense");
  const [note, setNote] = useState("");
  const [through, setThrough] = useState(() => {
    const d = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 0);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });

  return (
    <div className="ac-stack">
      <div className="card ac-pad">
        <h2 className="card-title">Chart of accounts</h2>
        {GROUPS.map((g) => (
          <div key={g.type} className="ac-group">
            <div className="label">{g.label}</div>
            <table className="ac-table">
              <tbody>
                {snap.accounts.filter((a: Account) => a.type === g.type).map((a) => {
                  const bal = natural(a, sums.get(a.code));
                  return (
                    <tr key={a.code} data-tip={accountTip(a.code) ?? a.note}>
                      <td className="ac-code">{a.code}</td>
                      <td>{a.name}{a.note && <span className="ac-note"> — {a.note}</span>}{a.custom && <span className="ac-kind"> custom</span>}</td>
                      <td className="num">{bal ? usd(bal) : ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Add an account</h2>
        <div className="fields">
          <label><span className="label">Type</span>
            <select className="input" value={type} onChange={(e) => setType(e.target.value as AccountType)}>{GROUPS.map((g) => <option key={g.type} value={g.type}>{g.label} ({g.hint})</option>)}</select>
          </label>
          <label><span className="label">Code (4 digits)</span><input className="input" inputMode="numeric" maxLength={4} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="6150" /></label>
          <label><span className="label">Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Domain registrations" /></label>
          <label><span className="label">Note (optional)</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        </div>
        <button className="btn btn-primary" style={{ marginTop: 10 }} disabled={busy || code.length !== 4 || !name.trim()} onClick={() => void run(async () => { await act("add_account", { code, name, type, note }); setCode(""); setName(""); setNote(""); say("Account added."); })}>Add account</button>
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Close the books</h2>
        <p className="ac-note">Closing a period locks it: nothing can be dated on or before the closing date. Do it after you&apos;ve reviewed a month and filed anything that depends on it. It can&apos;t be undone from here.{snap.lockedThrough ? ` Currently closed through ${fmtDate(snap.lockedThrough)}.` : ""}</p>
        <div className="ac-actions">
          <input className="input" type="date" value={through} onChange={(e) => setThrough(e.target.value)} aria-label="Close through" style={{ maxWidth: 200 }} />
          <button className="btn btn-danger" disabled={busy || !through || through > today} onClick={() => { if (confirm(`Close the books through ${fmtDate(through)}? Nothing dated on or before it can be added afterwards.`)) void run(async () => { await act("close_period", { through }); say(`Closed through ${fmtDate(through)}.`); }); }}>Close period</button>
        </div>
      </div>
    </div>
  );
}
