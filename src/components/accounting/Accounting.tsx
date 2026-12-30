"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { localToday } from "@/lib/crm";
import { haptic } from "@/lib/haptics";
import { arAging, natural, profitLoss, sumByAccount, trialBalance } from "@/lib/accounting/ledger";
import { txnStates } from "@/lib/accounting/txn-state";
import { post, load, usd, type Snapshot, ApiError } from "./shared";
import { Tooltips } from "./Tooltips";
import { Bank } from "./Bank";
import { Journal } from "./Journal";
import { Reports } from "./Reports";
import { Chart } from "./Chart";
import { Payroll } from "./Payroll";
import "./accounting.css";

type Sub = "overview" | "bank" | "payroll" | "journal" | "reports" | "chart";
const SUBS: { id: Sub; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "bank", label: "Bank" },
  { id: "payroll", label: "Payroll" },
  { id: "journal", label: "Journal" },
  { id: "reports", label: "Reports" },
  { id: "chart", label: "Accounts" },
];

export interface Ctx {
  snap: Snapshot;
  today: string;
  /** Run a write, then reload the books; shows the error in the banner if it fails. */
  run: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  busy: boolean;
  say: (text: string, error?: boolean) => void;
}

export function Accounting() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sub, setSub] = useState<Sub>("overview");
  const [syncing, setSyncing] = useState(false);
  const today = useMemo(() => localToday(), []);
  const synced = useRef(false);

  const reload = useCallback(async () => {
    try {
      setSnap(await load());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the books.");
    }
  }, []);

  const say = useCallback((text: string, isError = false) => setNotice({ text, error: isError }), []);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      setBusy(true);
      try {
        const r = await fn();
        await reload();
        return r;
      } catch (e) {
        say(e instanceof Error ? e.message : "That didn't work.", true);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [reload, say]
  );

  const sync = useCallback(
    async (full = false) => {
      setSyncing(true);
      try {
        const r = await post<{ invoicesBooked: number; invoicesRebooked: number; paymentsBooked: number; stripeBooked: number; reversed: number; bankImported: number; bankBooked: number; notes: string[] }>(
          `/api/accounting/sync${full ? "?full=1" : ""}`,
          {}
        );
        const parts = [
          r.invoicesBooked + r.invoicesRebooked && `${r.invoicesBooked + r.invoicesRebooked} invoice${r.invoicesBooked + r.invoicesRebooked === 1 ? "" : "s"}`,
          r.paymentsBooked && `${r.paymentsBooked} payment${r.paymentsBooked === 1 ? "" : "s"}`,
          r.stripeBooked && `${r.stripeBooked} Stripe item${r.stripeBooked === 1 ? "" : "s"}`,
          r.bankImported && `${r.bankImported} bank line${r.bankImported === 1 ? "" : "s"} imported`,
          r.bankBooked && `${r.bankBooked} booked by rules`,
          r.reversed && `${r.reversed} corrected`,
        ].filter(Boolean);
        say([parts.length ? `Synced: ${parts.join(", ")}.` : "Books are up to date.", ...r.notes].join(" "), false);
        await reload();
      } catch (e) {
        say(e instanceof ApiError || e instanceof Error ? e.message : "Sync failed.", true);
      } finally {
        setSyncing(false);
      }
    },
    [reload, say]
  );

  useEffect(() => {
    let alive = true;
    load()
      .then((s) => alive && setSnap(s))
      .catch((e) => alive && setError(e instanceof Error ? e.message : "Couldn't load the books."));
    return () => {
      alive = false;
    };
  }, []);

  // Bring invoices and card activity into the books once per visit (it is idempotent).
  useEffect(() => {
    if (snap && !synced.current) {
      synced.current = true;
      void sync();
    }
  }, [snap, sync]);

  if (error && !snap) {
    return (
      <div className="card ac-pad" role="alert">
        <h2 className="card-title">Accounting</h2>
        <p style={{ margin: 0, color: "var(--color-danger)" }}>{error}</p>
        <button className="btn" style={{ marginTop: 12 }} onClick={() => void reload()}>Try again</button>
      </div>
    );
  }
  if (!snap) return <p style={{ color: "var(--color-muted)", margin: 0 }}>Loading the books…</p>;

  const ctx: Ctx = { snap, today, run, busy, say };
  return (
    <div className="ac">
      <Tooltips />
      <div className="ac-head">
        <h1 className="page-title">Accounting</h1>
        <div className="ac-head-r">
          <span className="ac-pill" data-tip={snap.stripe.mode === "live" ? "Connected to your live Stripe account: real money." : snap.stripe.mode === "test" ? "Connected to Stripe's test mode: practice data, not real money." : "Which Stripe account the card data comes from."}>
            Stripe: {snap.stripe.configured ? snap.stripe.mode : "not connected"}
          </span>
          <button className="btn" disabled={syncing} onClick={() => { haptic("tap"); void sync(); }}>
            {syncing ? "Syncing…" : "Sync now"}
          </button>
        </div>
      </div>

      <nav className="ac-subs" aria-label="Accounting sections">
        {SUBS.map((s) => (
          <button key={s.id} type="button" className="ac-sub" aria-current={sub === s.id ? "page" : undefined} onClick={() => setSub(s.id)}>
            {s.label}
            {s.id === "bank" && <Badge snap={snap} />}
          </button>
        ))}
      </nav>

      {notice && (
        <div className={`ac-notice${notice.error ? " is-error" : ""}`} role={notice.error ? "alert" : "status"}>
          <span>{notice.text}</span>
          <button className="btn btn-ghost" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
        </div>
      )}

      {sub === "overview" ? <Overview ctx={ctx} go={setSub} sync={() => sync(true)} syncing={syncing} /> : sub === "bank" ? <Bank ctx={ctx} /> : sub === "payroll" ? <Payroll ctx={ctx} /> : sub === "journal" ? <Journal ctx={ctx} /> : sub === "reports" ? <Reports ctx={ctx} /> : <Chart ctx={ctx} />}
    </div>
  );
}

function unbooked(snap: Snapshot): number {
  return txnStates(snap.txns, snap.entries).filter((s) => !s.entryId && s.txn.status === "posted").length;
}

function Badge({ snap }: { snap: Snapshot }) {
  const n = unbooked(snap);
  return n ? <span className="ac-badge">{n}</span> : null;
}

function monthStart(today: string, back: number): [string, string] {
  const d = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, 1);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const p = (n: number) => String(n).padStart(2, "0");
  return [`${d.getFullYear()}-${p(d.getMonth() + 1)}-01`, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(last)}`];
}

function Overview({ ctx, go, sync, syncing }: { ctx: Ctx; go: (s: Sub) => void; sync: () => void; syncing: boolean }) {
  const { snap, today } = ctx;
  const acct = (code: string) => snap.accounts.find((a) => a.code === code)!;
  const sums = useMemo(() => sumByAccount(snap.entries, "accrual", null, today), [snap.entries, today]);
  const cash = natural(acct("1000"), sums.get("1000"));
  const clearing = natural(acct("1150"), sums.get("1150"));
  const ar = arAging(snap.invoices, today).total;
  const arBooks = natural(acct("1200"), sums.get("1200"));
  const mtd = useMemo(() => profitLoss(snap.entries, snap.accounts, monthStart(today, 0)[0], today, "accrual"), [snap, today]);
  const ytd = useMemo(() => profitLoss(snap.entries, snap.accounts, `${today.slice(0, 4)}-01-01`, today, "accrual"), [snap, today]);
  const tb = useMemo(() => trialBalance(snap.entries, snap.accounts, "9999-12-31"), [snap]);
  const todo = unbooked(snap);
  const bars = useMemo(
    () =>
      [5, 4, 3, 2, 1, 0].map((b) => {
        const [f, t] = monthStart(today, b);
        const p = profitLoss(snap.entries, snap.accounts, f, t, "accrual");
        return { label: new Date(`${f}T00:00:00`).toLocaleDateString([], { month: "short" }), income: p.totalIncome, expense: p.totalExpenses };
      }),
    [snap, today]
  );
  const max = Math.max(1, ...bars.flatMap((b) => [b.income, b.expense]));
  const linked = snap.links.filter((l) => l.ledger === "1000" && l.balance);
  const bankBal = linked.reduce((s, l) => s + (l.balance?.cents ?? 0), 0);
  const empty = snap.entries.length === 0 && snap.links.length === 0;

  return (
    <div className="ac-grid">
      {empty && (
        <div className="card ac-pad ac-wide">
          <h2 className="card-title">Start your books</h2>
          <ol className="ac-steps">
            <li>Press <b>Sync now</b>: every invoice and payment on the board is booked automatically.</li>
            <li>Open <b>Bank</b> and connect United Federal Credit Union; its transactions flow in daily.</li>
            <li>In <b>Journal</b>, add an <i>opening balance</i> entry so cash matches your bank on the day you start.</li>
          </ol>
        </div>
      )}

      <div className="tiles ac-wide">
        <Tile tip="What the books say is in your bank account. The note underneath compares it with the bank's own balance when you've checked it." label="Cash in books" value={usd(cash)} note={linked.length ? `Bank says ${usd(bankBal)}${bankBal === cash ? " — matches" : ` (${usd(bankBal - cash)} off)`}` : "No bank linked yet"} warn={linked.length > 0 && bankBal !== cash} />
        <Tile label="Owed to you (A/R)" value={usd(ar)} note={`${snap.invoices.filter((i) => i.balanceCents > 0).length} open invoice${snap.invoices.filter((i) => i.balanceCents > 0).length === 1 ? "" : "s"}`} />
        <Tile label="Income this month" value={usd(mtd.totalIncome)} note={`Expenses ${usd(mtd.totalExpenses)}`} />
        <Tile label="Net this month" value={usd(mtd.netIncome)} note={`Year to date ${usd(ytd.netIncome)}`} bad={mtd.netIncome < 0} />
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Needs attention</h2>
        <ul className="ac-list">
          <li>
            <span data-tip="Bank lines you haven't put in a category yet. Booking them keeps the books and the bank in step.">{todo ? `${todo} bank line${todo === 1 ? "" : "s"} to review` : snap.links.length ? "Every bank line is booked" : "No bank account linked"}</span>
            <button className="btn" onClick={() => go("bank")}>{snap.links.length ? "Review" : "Connect"}</button>
          </li>
          <li>
            <span data-tip="Every entry has equal debits and credits. If this is red, something was entered wrongly.">{tb.debit === tb.credit ? `Books balance (debits = credits = ${usd(tb.debit)})` : `Out of balance by ${usd(tb.debit - tb.credit)}`}</span>
            <span className={`ac-dot ${tb.debit === tb.credit ? "ok" : "bad"}`} aria-hidden />
          </li>
          <li>
            <span data-tip="Compares what the books say customers owe with the open invoices on your Invoices tab. They should agree.">{arBooks === ar ? `Receivables match your open invoices (${usd(ar)})` : `Receivables in the books (${usd(arBooks)}) differ from open invoices (${usd(ar)}) by ${usd(arBooks - ar)} — press Sync now, or check for an unbooked payment`}</span>
            <span className={`ac-dot ${arBooks === ar ? "ok" : "bad"}`} aria-hidden />
          </li>
          {Math.abs(clearing) > 0 && (
            <li>
              <span data-tip="Card payments Stripe has collected but not yet paid out. Booking the bank's Stripe deposit moves it to checking.">Stripe clearing holds {usd(clearing)} (card money not yet paid out to the bank)</span>
            </li>
          )}
          <li>
            <span data-tip="A closed period is locked so earlier months can't change by accident.">{snap.lockedThrough ? `Books closed through ${snap.lockedThrough}` : "No period closed yet"}</span>
            <button className="btn" onClick={() => go("chart")}>Close period</button>
          </li>
          <li>
            <span data-tip="Normal syncs only look at the last 60 days of Stripe. This re-reads everything.">Re-check all Stripe history (slow; usually not needed)</span>
            <button className="btn" disabled={syncing} onClick={sync}>Full re-sync</button>
          </li>
        </ul>
      </div>

      <div className="card ac-pad">
        <h2 className="card-title">Last 6 months</h2>
        <div className="ac-bars" role="img" aria-label="Income and expenses by month">
          {bars.map((b) => (
            <div key={b.label} className="ac-bar-col">
              <div className="ac-bar-pair">
                <div className="ac-bar inc" style={{ height: `${(b.income / max) * 100}%` }} title={`${b.label} income ${usd(b.income)}`} />
                <div className="ac-bar exp" style={{ height: `${(b.expense / max) * 100}%` }} title={`${b.label} expenses ${usd(b.expense)}`} />
              </div>
              <span>{b.label}</span>
            </div>
          ))}
        </div>
        <div className="ac-legend"><span data-tip="Money earned from customers."><i className="inc" />Income</span><span data-tip="Money spent running the business."><i className="exp" />Expenses</span></div>
      </div>
    </div>
  );
}

function Tile({ label, value, note, warn, bad, tip }: { label: string; value: string; note?: string; warn?: boolean; bad?: boolean; tip?: string }) {
  return (
    <div className="card ac-pad">
      <div className="label" data-tip={tip}>{label}</div>
      <div className="total" style={bad ? { color: "var(--color-danger)" } : undefined}>{value}</div>
      {note && <div className="ac-note" style={warn ? { color: "var(--color-amber)" } : undefined}>{note}</div>}
    </div>
  );
}
