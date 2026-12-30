"use client";

import { useMemo, useState } from "react";
import { reversedIds } from "@/lib/accounting/ledger";
import type { JournalEntry } from "@/lib/accounting/types";
import type { Ctx } from "./Accounting";
import { act, fmtDate, parseCents, usd } from "./shared";

const KIND_LABEL: Record<string, string> = {
  manual: "Manual",
  adjustment: "Adjustment",
  opening: "Opening balance",
  bank: "Bank",
  invoice: "Invoice",
  payment: "Payment",
  stripe: "Stripe",
  payroll: "Payroll",
  reversal: "Reversal",
};

export function Journal({ ctx }: { ctx: Ctx }) {
  const { snap, run, busy } = ctx;
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const gone = useMemo(() => reversedIds(snap.entries), [snap.entries]);
  const name = (c: string) => snap.accounts.find((a) => a.code === c)?.name ?? c;
  const needle = q.trim().toLowerCase();
  const list = useMemo(
    () =>
      [...snap.entries]
        .reverse()
        .filter((e) => !needle || e.memo.toLowerCase().includes(needle) || KIND_LABEL[e.kind].toLowerCase().includes(needle) || e.lines.some((l) => l.account.includes(needle) || name(l.account).toLowerCase().includes(needle) || usd(l.debit || l.credit).includes(needle))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snap.entries, needle]
  );

  return (
    <div className="ac-stack">
      <div className="card ac-pad">
        <div className="ac-row-between">
          <h2 className="card-title" style={{ margin: 0 }}>Journal</h2>
          <div className="ac-actions">
            <input className="input ac-search" placeholder="Search memo, account or amount" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search journal" />
            <button className="btn btn-primary" onClick={() => setAdding((v) => !v)}>{adding ? "Close" : "New entry"}</button>
          </div>
        </div>
        <p className="ac-note">Entries are permanent. To fix one, reverse it (a mirror entry cancels it) and book the right one — that keeps a clean audit trail.{snap.lockedThrough ? ` Closed through ${snap.lockedThrough}.` : ""}</p>
        {adding && <NewEntry ctx={ctx} done={() => setAdding(false)} />}
      </div>

      <div className="card ac-pad">
        {list.length === 0 ? (
          <p className="ac-empty">{snap.entries.length ? "No entries match." : "No entries yet. Press Sync now, or add one."}</p>
        ) : (
          <div className="ac-journal">
            {list.slice(0, 300).map((e) => {
              const total = e.lines.reduce((s, l) => s + l.debit, 0);
              const cancelled = gone.has(e.id);
              const isOpen = open === e.id;
              return (
                <div key={e.id} className={`ac-entry${cancelled ? " is-cancelled" : ""}`}>
                  <button className="ac-entry-head" onClick={() => setOpen(isOpen ? null : e.id)} aria-expanded={isOpen}>
                    <span className="ac-date">{fmtDate(e.date)}</span>
                    <span className="ac-desc">{e.memo}</span>
                    <span className="ac-kind">{KIND_LABEL[e.kind] ?? e.kind}</span>
                    <span className="ac-amt">{usd(total)}</span>
                  </button>
                  {isOpen && (
                    <div className="ac-entry-body">
                      <table className="ac-table">
                        <thead><tr><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
                        <tbody>
                          {e.lines.map((l, i) => (
                            <tr key={i}><td>{l.account} · {name(l.account)}{l.memo ? ` — ${l.memo}` : ""}</td><td className="num">{l.debit ? usd(l.debit) : ""}</td><td className="num">{l.credit ? usd(l.credit) : ""}</td></tr>
                          ))}
                        </tbody>
                      </table>
                      <div className="ac-row-between">
                        <span className="ac-note">{cancelled ? "Cancelled by a reversal." : e.reversalOf ? "This entry cancels another one." : e.source ? `From ${e.source.type}: ${e.source.ref}` : "Entered by hand."}</span>
                        {!cancelled && !e.reversalOf && (
                          <button className="btn btn-danger" disabled={busy} onClick={() => { if (confirm("Reverse this entry? A mirror entry will cancel it.")) void run(() => act("reverse", { id: e.id })); }}>Reverse</button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {list.length > 300 && <p className="ac-note">Showing the newest 300 of {list.length}. Use search to narrow.</p>}
          </div>
        )}
      </div>
    </div>
  );
}

type Draft = { account: string; debit: string; credit: string };

function NewEntry({ ctx, done }: { ctx: Ctx; done: () => void }) {
  const { snap, run, busy, today, say } = ctx;
  const [kind, setKind] = useState<JournalEntry["kind"]>("adjustment");
  const [date, setDate] = useState(today);
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState<Draft[]>([{ account: "", debit: "", credit: "" }, { account: "", debit: "", credit: "" }]);
  const debit = lines.reduce((s, l) => s + (parseCents(l.debit) ?? 0), 0);
  const credit = lines.reduce((s, l) => s + (parseCents(l.credit) ?? 0), 0);
  const bad = lines.some((l) => (l.debit && parseCents(l.debit) === null) || (l.credit && parseCents(l.credit) === null) || (l.debit && l.credit));
  const ready = !bad && debit > 0 && debit === credit && memo.trim() && lines.every((l) => !!l.account === !!(l.debit || l.credit)) && lines.filter((l) => l.account).length >= 2;
  const set = (i: number, p: Partial<Draft>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...p } : l)));
  const presets: Record<string, string> = { adjustment: "Adjustment: ", opening: "Opening balance as of the start date", manual: "" };

  function save() {
    void run(async () => {
      await act("add_entry", {
        kind,
        date,
        memo,
        lines: lines.filter((l) => l.account).map((l) => ({ account: l.account, debit: parseCents(l.debit) ?? 0, credit: parseCents(l.credit) ?? 0 })),
      });
      say("Entry booked.");
      done();
    });
  }

  return (
    <div className="ac-form">
      <div className="fields">
        <label><span className="label">Type</span>
          <select className="input" value={kind} onChange={(e) => { setKind(e.target.value as JournalEntry["kind"]); if (!memo || Object.values(presets).includes(memo)) setMemo(presets[e.target.value] ?? ""); }}>
            <option value="adjustment">Adjustment</option>
            <option value="manual">Manual entry (cash, expense, owner money…)</option>
            <option value="opening">Opening balance</option>
          </select>
        </label>
        <label><span className="label">Date</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label style={{ gridColumn: "1 / -1" }}><span className="label">Description</span><input className="input" value={memo} maxLength={300} placeholder="What and why" onChange={(e) => setMemo(e.target.value)} /></label>
      </div>
      <div className="ac-lines">
        <div className="ac-line ac-line-head"><span className="label">Account</span><span className="label num">Debit</span><span className="label num">Credit</span><span /></div>
        {lines.map((l, i) => (
          <div key={i} className="ac-line">
            <select className="input" aria-label={`Line ${i + 1} account`} value={l.account} onChange={(e) => set(i, { account: e.target.value })}>
              <option value="">Choose account…</option>
              {snap.accounts.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}
            </select>
            <input className="input num" inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} debit`} value={l.debit} onChange={(e) => set(i, { debit: e.target.value, credit: e.target.value ? "" : l.credit })} />
            <input className="input num" inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} credit`} value={l.credit} onChange={(e) => set(i, { credit: e.target.value, debit: e.target.value ? "" : l.debit })} />
            <button className="btn btn-ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 2} onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</button>
          </div>
        ))}
        <div className="ac-line ac-line-total">
          <button className="ac-link-btn" onClick={() => setLines([...lines, { account: "", debit: "", credit: "" }])}>+ Add line</button>
          <span className="num ac-strong">{usd(debit)}</span>
          <span className="num ac-strong">{usd(credit)}</span>
          <span />
        </div>
      </div>
      <div className="ac-row-between">
        <span className={debit === credit && debit > 0 ? "ac-ok" : "ac-warn"}>{debit === credit ? (debit ? "Balanced ✓" : "Enter amounts") : `Off by ${usd(Math.abs(debit - credit))} — debits must equal credits`}</span>
        <button className="btn btn-primary" disabled={busy || !ready} onClick={save}>Book entry</button>
      </div>
    </div>
  );
}
