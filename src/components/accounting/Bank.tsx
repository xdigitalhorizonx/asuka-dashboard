"use client";

import { useMemo, useState } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { haptic } from "@/lib/haptics";
import { natural, sumByAccount } from "@/lib/accounting/ledger";
import { sameNameKey, txnStates } from "@/lib/accounting/txn-state";
import type { Account, BankTxn } from "@/lib/accounting/types";
import type { Ctx } from "./Accounting";
import { act, fmtDate, parseCents, post, usd } from "./shared";

type View = "review" | "booked" | "pending" | "all";

const TYPE_ORDER: Account["type"][] = ["expense", "income", "asset", "liability", "equity"];
const TYPE_LABEL: Record<Account["type"], string> = { expense: "Expenses", income: "Income", asset: "Assets", liability: "Liabilities", equity: "Equity / owners" };

export function AccountSelect({ accounts, value, onChange, moneyIn, label }: { accounts: Account[]; value: string; onChange: (v: string) => void; moneyIn?: boolean; label: string }) {
  const order = moneyIn === undefined ? TYPE_ORDER : moneyIn ? (["income", "asset", "equity", "liability", "expense"] as Account["type"][]) : TYPE_ORDER;
  return (
    <select className="input ac-select" data-tip="Pick the category this money belongs to. The Accounts tab explains each one." aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose account…</option>
      {order.map((t) => (
        <optgroup key={t} label={TYPE_LABEL[t]}>
          {accounts.filter((a) => a.type === t && a.code !== "1000").map((a) => (
            <option key={a.code} value={a.code}>{a.code} · {a.name}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export function Bank({ ctx }: { ctx: Ctx }) {
  const { snap, run, busy, say } = ctx;
  const [view, setView] = useState<View>("review");
  const [q, setQ] = useState("");
  const [allLimit, setAllLimit] = useState(200);
  const [linking, setLinking] = useState(false);
  const linked = useMemo(() => new Set(snap.links.map((l) => l.fcAccountId)), [snap.links]);
  // Lines from an account that has been unlinked are kept on file but never shown or booked.
  const states = useMemo(() => txnStates(snap.txns.filter((t) => linked.has(t.fcAccountId)), snap.entries), [snap.txns, snap.entries, linked]);
  // Lines still to review, grouped by name, so booking one can offer to book the rest with it.
  const byName = useMemo(() => {
    const ready = new Set(snap.links.filter((l) => l.directionConfirmed).map((l) => l.fcAccountId));
    const m = new Map<string, BankTxn[]>();
    for (const s of states) {
      if (s.entryId || s.txn.status !== "posted" || !ready.has(s.txn.fcAccountId)) continue;
      const k = sameNameKey(s.txn);
      m.set(k, [...(m.get(k) ?? []), s.txn]);
    }
    return m;
  }, [states, snap.links]);
  const entryById = useMemo(() => new Map(snap.entries.map((e) => [e.id, e])), [snap.entries]);
  const sums = useMemo(() => sumByAccount(snap.entries, "accrual", null, "9999-12-31"), [snap.entries]);
  const checking = snap.accounts.find((a) => a.code === "1000")!;
  const ledgerCash = natural(checking, sums.get("1000"));

  const counts = {
    review: states.filter((s) => !s.entryId && s.txn.status === "posted").length,
    booked: states.filter((s) => s.entryId).length,
    pending: states.filter((s) => !s.entryId && s.txn.status !== "posted").length,
    all: states.length,
  };
  const needle = q.trim().toLowerCase();
  const shown = states
    .filter((s) => (view === "all" ? true : view === "review" ? !s.entryId && s.txn.status === "posted" : view === "booked" ? !!s.entryId : !s.entryId && s.txn.status !== "posted"))
    .filter((s) => !needle || s.txn.description.toLowerCase().includes(needle) || usd(s.txn.cents).includes(needle));

  async function connect() {
    setLinking(true);
    try {
      const s = await post<{ clientSecret: string; sessionId: string; publishableKey: string }>("/api/accounting/bank/session", {});
      if (!s.publishableKey) throw new Error("The Stripe publishable key isn't set, so the bank window can't open.");
      const stripe = await loadStripe(s.publishableKey);
      if (!stripe) throw new Error("Couldn't load Stripe.");
      const r = await stripe.collectFinancialConnectionsAccounts({ clientSecret: s.clientSecret });
      if (r.error) throw new Error(r.error.message || "The bank connection didn't finish.");
      const accounts = r.financialConnectionsSession?.accounts ?? [];
      if (!accounts.length) {
        say("No account was linked.", true);
        return;
      }
      const done = await post<{ linked: { name: string }[]; imported: number }>("/api/accounting/bank/link", { sessionId: r.financialConnectionsSession.id });
      say(`Linked ${done.linked.map((l) => l.name).join(", ")} and imported ${done.imported} transaction${done.imported === 1 ? "" : "s"}.`);
      await run(async () => undefined);
    } catch (e) {
      say(e instanceof Error ? e.message : "Couldn't connect the bank.", true);
    } finally {
      setLinking(false);
    }
  }

  return (
    <div className="ac-stack">
      <div className="card ac-pad">
        <div className="ac-row-between">
          <h2 className="card-title" style={{ margin: 0 }}>Bank accounts</h2>
          <div className="ac-actions">
            <button className="btn btn-primary" disabled={linking || busy || !snap.stripe.configured} onClick={() => { haptic("tap"); void connect(); }}>
              {linking ? "Opening bank…" : snap.links.length ? "Link another account" : "Connect bank"}
            </button>
            {snap.links.length > 0 && (
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await act<{ imported: number; booked: number; notes: string[] }>("bank_refresh");
                    say([`Imported ${r.imported} new line${r.imported === 1 ? "" : "s"}${r.booked ? `, ${r.booked} booked by rules` : ""}.`, ...r.notes].join(" "));
                  })
                }
              >
                Refresh from bank
              </button>
            )}
            {snap.links.length > 0 && (
              <label className={`btn${busy ? " is-disabled" : ""}`}>
                Import CSV
                <input
                  type="file"
                  accept=".csv,text/csv"
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (!f) return;
                    void run(async () => {
                      const r = await act<{ rows: number; imported: number; alreadyHad: number; account: string; netCents: number; csvEndCents: number | null; startCents: number | null }>("import_csv", { csv: await f.text() });
                      const check = r.csvEndCents !== null ? ` History for ${r.account} now adds up to ${usd(r.netCents)}; the file's last balance is ${usd(r.csvEndCents)}${r.netCents === r.csvEndCents && r.startCents === 0 ? " — an exact match, so no opening balance is needed." : "."}` : "";
                      say(`Read ${r.rows} lines: added ${r.imported}, ${r.alreadyHad} were already here.${check}`);
                    });
                  }}
                />
              </label>
            )}
          </div>
        </div>
        {!snap.stripe.configured && <p className="ac-note">Stripe isn&apos;t connected to this board, so a bank can&apos;t be linked here.</p>}
        {snap.links.length === 0 && snap.stripe.configured && (
          <p className="ac-note">
            Connect United Federal Credit Union through Stripe&apos;s secure window. Your bank login goes to the bank and Stripe — this board never sees it. New transactions then arrive every day.
            {snap.stripe.mode === "test" && " (Stripe is in test mode here: use Stripe's “Test Institution”.)"}
          </p>
        )}
        {snap.links.map((l) => (
          <div key={l.fcAccountId} className="ac-link">
            <div>
              <div className="ac-strong" data-tip="A bank account linked through Stripe. The last four digits identify it.">{l.institution} · {l.name}{l.last4 ? ` ••${l.last4}` : ""}</div>
              <div className="ac-note" data-tip="Live means real bank data. 'Books to' is the books account this bank account feeds. The balance is the last one you checked, with its date.">
                {l.livemode ? "Live" : "Test"} · books to {l.ledger} · {l.balance ? `bank balance ${usd(l.balance.cents)} as of ${fmtDate(l.balance.asOf.slice(0, 10))}` : "bank balance not checked yet"}
              </div>
            </div>
            <div className="ac-recon">
              {l.balance ? (
                l.balance.cents === ledgerCash ? <span className="ac-ok" data-tip="The books and the bank agree on the balance.">Books match the bank ✓</span> : <span className="ac-warn" data-tip="The books and the bank disagree. Usually some bank lines still need booking.">Books {usd(ledgerCash)} · bank {usd(l.balance.cents)} · difference {usd(l.balance.cents - ledgerCash)}</span>
              ) : null}
              <button
                className="btn btn-ghost"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await act<{ cents?: number; error?: string }>("check_balance", { fcAccountId: l.fcAccountId });
                    say(r.error ?? `Bank balance is ${usd(r.cents ?? 0)}.`);
                  })
                }
              >
                Check balance
              </button>
              <button className="btn btn-ghost btn-danger" disabled={busy} onClick={() => { if (confirm("Stop importing from this account? Past bookings stay in the books.")) void run(() => act("unlink", { fcAccountId: l.fcAccountId })); }}>Unlink</button>
            </div>
          </div>
        ))}
        {snap.links.filter((l) => !l.directionConfirmed).map((l) => {
          const sample = snap.txns.filter((t) => t.fcAccountId === l.fcAccountId && t.status === "posted").slice(0, 4);
          return (
            <div key={`dir-${l.fcAccountId}`} className="ac-confirm" role="group" aria-label={`Check direction for ${l.name}`}>
              <div className="ac-strong">Quick check before anything is booked</div>
              <p className="ac-note" style={{ marginTop: 2 }}>
                Stripe doesn&apos;t document which way its amounts point, so check with your bank&apos;s own site: deposits should read <b className="ac-in">green</b> and spending <b className="ac-out">red</b>.
              </p>
              {sample.length ? (
                <div className="ac-sample">
                  {sample.map((t) => (
                    <div key={t.id} className="ac-sample-row"><span>{fmtDate(t.date)}</span><span className="ac-desc">{t.description}</span><span className={`ac-amt ${t.cents < 0 ? "out" : "in"}`}>{t.cents < 0 ? "−" : "+"}{usd(Math.abs(t.cents))}</span></div>
                  ))}
                </div>
              ) : (
                <p className="ac-note">No transactions yet — press Refresh from bank, then check.</p>
              )}
              <div className="ac-actions">
                <button className="btn btn-primary" disabled={busy || !sample.length} onClick={() => void run(() => act("confirm_direction", { fcAccountId: l.fcAccountId, flip: false }))}>Yes, that matches</button>
                <button className="btn" disabled={busy || !sample.length} onClick={() => void run(() => act("confirm_direction", { fcAccountId: l.fcAccountId, flip: true }))}>No, it&apos;s backwards</button>
              </div>
            </div>
          );
        })}
        {snap.links.length > 0 && <p className="ac-note">A difference is normal until old transactions are booked and an opening balance is entered (Journal → New entry → Opening balance). Pending bank items are not counted until they post.</p>}
      </div>

      {snap.links.length > 0 && (
        <div className="card ac-pad">
          <div className="ac-row-between">
            <div className="ac-tabs" role="tablist">
              {(["review", "booked", "pending", "all"] as View[]).map((v) => (
                <button key={v} role="tab" aria-selected={view === v} className="ac-tab" onClick={() => setView(v)}>
                  {v === "review" ? "To review" : v === "booked" ? "Booked" : v === "pending" ? "Pending" : "All"} <span className="ac-count">{counts[v]}</span>
                </button>
              ))}
            </div>
            <input className="input ac-search" placeholder="Search description or amount" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search bank transactions" />
          </div>

          {shown.length === 0 ? (
            <p className="ac-empty">{view === "review" ? (snap.txns.length ? "Nothing left to review. 🎉" : "No transactions imported yet — press Refresh from bank.") : "Nothing here."}</p>
          ) : view === "all" ? (
            <div className="ac-txns">
              {shown.slice(0, allLimit).map((s) => (
                <div key={s.txn.id} className="ac-txn ac-all">
                  <span className="ac-date">{fmtDate(s.txn.date)}</span>
                  <span className="ac-desc" title={s.txn.description}>{s.txn.description}</span>
                  <span className={`ac-amt ${s.txn.cents < 0 ? "out" : "in"}`}>{usd(s.txn.cents)}</span>
                  <span className="ac-cat">{s.entryId ? "Booked" : s.txn.status === "posted" ? "To review" : "Pending"}</span>
                </div>
              ))}
              <p className="ac-note">
                {shown.length} transaction{shown.length === 1 ? "" : "s"}
                {shown.length ? `, ${fmtDate(shown[shown.length - 1].txn.date)} to ${fmtDate(shown[0].txn.date)}` : ""}.{" "}
                {shown.length > allLimit && <button className="btn btn-ghost" onClick={() => setAllLimit((n) => n + 200)}>Show 200 more</button>}
              </p>
            </div>
          ) : (
            <div className="ac-txns">
              {shown.slice(0, 200).map((s) =>
                s.entryId ? (
                  <BookedRow key={s.txn.id} txn={s.txn} entryId={s.entryId} ctx={ctx} entryById={entryById} />
                ) : (
                  <ReviewRow key={s.txn.id} txn={s.txn} same={(byName.get(sameNameKey(s.txn)) ?? []).filter((t) => t.id !== s.txn.id)} ctx={ctx} readOnly={s.txn.status !== "posted"} />
                )
              )}
              {shown.length > 200 && <p className="ac-note">Showing the newest 200 of {shown.length}. Use search to narrow.</p>}
            </div>
          )}
        </div>
      )}

      {snap.links.length > 0 && <Rules ctx={ctx} />}
    </div>
  );
}

function BookedRow({ txn, entryId, ctx, entryById }: { txn: BankTxn; entryId: string; ctx: Ctx; entryById: Map<string, { lines: { account: string }[] }> }) {
  const { snap, run, busy } = ctx;
  const e = entryById.get(entryId);
  const names = (e?.lines ?? []).map((l) => l.account).filter((c) => c !== "1000").map((c) => snap.accounts.find((a) => a.code === c)?.name ?? c);
  return (
    <div className="ac-txn">
      <span className="ac-date">{fmtDate(txn.date)}</span>
      <span className="ac-desc" title={txn.description}>{txn.description}</span>
      <span className={`ac-amt ${txn.cents < 0 ? "out" : "in"}`}>{usd(txn.cents)}</span>
      <span className="ac-cat">{names.join(" + ") || "Booked"}</span>
      <button className="btn btn-ghost" disabled={busy} onClick={() => void run(() => act("uncategorize", { txnId: txn.id }))}>Undo</button>
    </div>
  );
}

function ReviewRow({ txn, same, ctx, readOnly }: { txn: BankTxn; same: BankTxn[]; ctx: Ctx; readOnly: boolean }) {
  const { snap, run, busy, say } = ctx;
  const confirmed = snap.links.find((l) => l.fcAccountId === txn.fcAccountId)?.directionConfirmed ?? false;
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(false);
  const [alike, setAlike] = useState(false);
  const [match, setMatch] = useState(() => txn.description.replace(/[0-9#*]{3,}.*$/, "").trim().slice(0, 28) || txn.description.slice(0, 28));
  const [split, setSplit] = useState<{ account: string; amount: string }[] | null>(null);
  const abs = Math.abs(txn.cents);
  const moneyIn = txn.cents > 0;

  const splitTotal = split ? split.reduce((s, r) => s + (parseCents(r.amount) ?? 0), 0) : 0;
  const canBook = split ? split.length >= 2 && split.every((r) => r.account && (parseCents(r.amount) ?? 0) > 0) && splitTotal === abs : !!code;

  function book() {
    const splits = split ? split.map((r) => ({ account: r.account, cents: parseCents(r.amount) ?? 0 })) : [{ account: code, cents: abs }];
    void run(async () => {
      const others = alike && !split ? same.map((t) => t.id) : [];
      const r = await act<{ sameName: { booked: number; failed: number } | null }>("categorize", { txnId: txn.id, splits, rule: remember && !split && match.trim().length >= 3 ? { contains: match.trim() } : undefined, sameNameIds: others.length ? others : undefined });
      const notes: string[] = [];
      if (r.sameName) notes.push(`Booked this line and ${r.sameName.booked} other${r.sameName.booked === 1 ? "" : "s"} with the same name.${r.sameName.failed ? ` ${r.sameName.failed} couldn’t be booked and ${r.sameName.failed === 1 ? "is" : "are"} still in To review.` : ""}`);
      if (remember && !split) notes.push(`${r.sameName ? "Future" : "Booked, and future"} “${match.trim()}” lines will book themselves.`);
      if (notes.length) say(notes.join(" "), !!r.sameName?.failed);
    });
  }

  return (
    <div className={`ac-txn ac-review${readOnly ? " is-pending" : ""}`}>
      <span className="ac-date">{fmtDate(txn.date)}</span>
      <span className="ac-desc" title={txn.description}>{txn.description}{readOnly && <em> · {txn.status}</em>}</span>
      <span className={`ac-amt ${moneyIn ? "in" : "out"}`}>{usd(txn.cents)}</span>
      {readOnly ? (
        <span className="ac-cat ac-note">{txn.status === "pending" ? "Waiting for the bank to post it" : "Cancelled by the bank"}</span>
      ) : (
        <div className="ac-book">
          {!split ? (
            <AccountSelect accounts={snap.accounts} value={code} onChange={setCode} moneyIn={moneyIn} label={`Account for ${txn.description}`} />
          ) : (
            <div className="ac-splits">
              {split.map((r, i) => (
                <div key={i} className="ac-split-row">
                  <AccountSelect accounts={snap.accounts} value={r.account} onChange={(v) => setSplit(split.map((x, j) => (j === i ? { ...x, account: v } : x)))} moneyIn={moneyIn} label={`Split ${i + 1} account`} />
                  <input className="input ac-amount-in" inputMode="decimal" placeholder="0.00" aria-label={`Split ${i + 1} amount`} value={r.amount} onChange={(e) => setSplit(split.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
                </div>
              ))}
              <div className="ac-note">
                {splitTotal === abs ? "Adds up ✓" : `${usd(abs - splitTotal)} left to assign`}{" "}
                <button type="button" className="ac-link-btn" onClick={() => setSplit([...split, { account: "", amount: "" }])}>+ line</button>{" "}
                <button type="button" className="ac-link-btn" onClick={() => setSplit(null)}>cancel split</button>
              </div>
            </div>
          )}
          {!split && same.length > 0 && (
            <div>
              <label className="ac-check" data-tip="Books every other line in To review with this name to the same category, each for its own amount. Reference numbers and dates in the name are ignored. Lines already booked aren't changed.">
                <input type="checkbox" checked={alike} onChange={(e) => setAlike(e.target.checked)} /> Also book {same.length === 1 ? "the 1 other transaction" : `the ${same.length} other transactions`} with this name
              </label>
              {alike && (
                <div className="ac-sample ac-same" role="group" aria-label="Transactions that will be booked too">
                  {same.map((t) => (
                    <div key={t.id} className="ac-sample-row"><span>{fmtDate(t.date)}</span><span className="ac-desc" title={t.description}>{t.description}</span><span className={`ac-amt ${t.cents < 0 ? "out" : "in"}`}>{usd(t.cents)}</span></div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="ac-book-actions">
            {!split && (
              <>
                <label className="ac-check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Always book lines containing</label>
                {remember && <input className="input ac-match" value={match} onChange={(e) => setMatch(e.target.value)} aria-label="Text to match" />}
                <button type="button" className="ac-link-btn" onClick={() => setSplit([{ account: code, amount: (abs / 100).toFixed(2) }, { account: "", amount: "" }])}>Split</button>
              </>
            )}
            <button className="btn btn-primary" disabled={busy || !canBook || !confirmed} data-tip={confirmed ? "Books this line to the category you chose." : "Do the quick check above first: confirm money in and out reads the right way round."} onClick={() => { haptic("tap"); book(); }}>{alike && !split && same.length ? `Book all ${same.length + 1}` : "Book"}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Rules({ ctx }: { ctx: Ctx }) {
  const { snap, run, busy, say } = ctx;
  const name = (c: string) => snap.accounts.find((a) => a.code === c)?.name ?? c;
  return (
    <div className="card ac-pad">
      <div className="ac-row-between">
        <h2 className="card-title" style={{ margin: 0 }}>Auto-book rules</h2>
        <button
          className="btn"
          disabled={busy || snap.rules.length === 0}
          onClick={() => void run(async () => { const r = await act<{ booked: number }>("apply_rules"); say(r.booked ? `Booked ${r.booked} line${r.booked === 1 ? "" : "s"}.` : "No new lines matched."); })}
        >
          Run rules now
        </button>
      </div>
      {snap.rules.length === 0 ? (
        <p className="ac-note">No rules yet. Tick “Always book lines containing” when you book a line and it becomes a rule. Rules only touch new, unreviewed lines.</p>
      ) : (
        <ul className="ac-list">
          {snap.rules.map((r) => (
            <li key={r.id}>
              <span>{r.direction === "in" ? "Money in" : r.direction === "out" ? "Money out" : "Any"} containing <b>“{r.contains}”</b> → {r.account} {name(r.account)}</span>
              <button className="btn btn-ghost btn-danger" disabled={busy} onClick={() => void run(() => act("delete_rule", { id: r.id }))}>Delete</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
