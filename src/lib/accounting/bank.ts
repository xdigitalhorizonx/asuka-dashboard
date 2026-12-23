import type Stripe from "stripe";
import { ruleMatches } from "./ledger";
import { sameNameKey, txnStates } from "./txn-state";
import {
  addEntry,
  addRule,
  DuplicateEntryError,
  getHolder,
  isFlipped,
  listAccounts,
  listBankLinks,
  listBankTxns,
  listBankTxnsRaw,
  listEntries,
  listRules,
  lockedThrough,
  nextDay,
  nowIso,
  reverseEntry,
  saveBankBalance,
  saveBankLink,
  saveBankTxns,
  saveHolder,
} from "./store";
import { localDate, stripeClient } from "./sync";
import { ACCT, type Account, type BankLink, type BankTxn, type JournalEntry } from "./types";

/**
 * Bank feed through Stripe Financial Connections (the same Stripe account that bills invoices).
 *
 *   1. POST bank/session → a client secret; the browser opens Stripe's own bank-login window
 *      (the board never sees bank credentials).
 *   2. POST bank/link   → saves the accounts the owner picked, subscribes them to daily
 *      transaction refreshes and does the first import.
 *   3. refresh / cron    → pull new transactions; rules book the ones they recognise.
 */

/** Stripe's FC transaction amount → signed cents from the bank's side (positive = money in). */
export { txnStates };
export function bankCents(
  t: Pick<Stripe.FinancialConnections.Transaction, "amount">,
): number {
  return t.amount;
}

async function holderCustomer(): Promise<string> {
  const stripe = stripeClient();
  const h = await getHolder();
  if (h) return h.customerId;
  const c = await stripe.customers.create({
    name: "Digital Horizon — bank connection",
    description:
      "Owner of the bank accounts linked in Central Dogma accounting",
    metadata: { purpose: "accounting-bank-link" },
  });
  await saveHolder({ customerId: c.id, livemode: c.livemode });
  return (await getHolder())?.customerId ?? c.id;
}

export async function createLinkSession(): Promise<{
  clientSecret: string;
  sessionId: string;
}> {
  const stripe = stripeClient();
  const customer = await holderCustomer();
  const s = await stripe.financialConnections.sessions.create({
    account_holder: { type: "customer", customer },
    permissions: ["transactions", "balances"],
    filters: { account_subcategories: ["checking", "savings"] },
    prefetch: ["transactions"], // balances are only fetched when someone presses "Check balance"
  });
  return { clientSecret: s.client_secret ?? "", sessionId: s.id };
}

export async function completeLink(
  sessionId: string,
  ledger: string = ACCT.checking,
): Promise<{ linked: BankLink[]; imported: number }> {
  const stripe = stripeClient();
  const s = await stripe.financialConnections.sessions.retrieve(sessionId, {
    expand: ["accounts"],
  });
  const accts = (s.accounts?.data ??
    []) as Stripe.FinancialConnections.Account[];
  if (!accts.length) throw new Error("No bank account was linked.");
  const linked: BankLink[] = [];
  for (const a of accts) {
    const link: BankLink = {
      fcAccountId: a.id,
      institution: a.institution_name,
      name: a.display_name || a.institution_name,
      last4: a.last4,
      ledger,
      linkedAt: nowIso(),
      livemode: a.livemode,
    };
    await saveBankLink(link);
    try {
      await stripe.financialConnections.accounts.subscribe(a.id, {
        features: ["transactions"],
      });
    } catch (e) {
      // Not fatal: the import below still works and the manual Refresh button stays available.
      console.error(
        "FC subscribe failed",
        a.id,
        e instanceof Error ? e.message : e,
      );
    }
    linked.push(link);
  }
  const imported = (await importTransactions()).imported;
  return { linked, imported };
}

export interface ImportResult {
  imported: number;
  booked: number;
  notes: string[];
}

/** Pull every transaction Stripe has for each linked account; new ones are saved, rules book what they recognise. */
export async function importTransactions(
  opts: { refresh?: boolean } = {},
): Promise<ImportResult> {
  const stripe = stripeClient();
  const links = await listBankLinks();
  const res: ImportResult = { imported: 0, booked: 0, notes: [] };
  if (!links.length) {
    res.notes.push("No bank account is linked yet.");
    return res;
  }
  // Compare against what is stored RAW (before any direction flip), so a flip never looks like a change.
  const have = new Map((await listBankTxnsRaw()).map((t) => [t.id, t]));
  for (const link of links) {
    if (opts.refresh) {
      try {
        await stripe.financialConnections.accounts.refresh(link.fcAccountId, {
          features: ["transactions"],
        });
      } catch (e) {
        res.notes.push(
          `${link.name}: refresh not started (${e instanceof Error ? e.message : "error"}). Showing what the bank last sent.`,
        );
      }
    }
    const fresh: BankTxn[] = [];
    try {
      for await (const t of stripe.financialConnections.transactions.list({
        account: link.fcAccountId,
        limit: 100,
      })) {
        const status: BankTxn["status"] =
          t.status === "pending"
            ? "pending"
            : t.status === "void"
              ? "void"
              : "posted";
        const row: BankTxn = {
          id: t.id,
          fcAccountId: link.fcAccountId,
          date: localDate(t.transacted_at),
          description: t.description,
          cents: bankCents(t),
          status,
          importedAt: nowIso(),
        };
        const prev = have.get(t.id);
        if (
          !prev ||
          prev.status !== row.status ||
          prev.cents !== row.cents ||
          prev.description !== row.description
        ) {
          fresh.push(row);
          have.set(t.id, row);
        }
      }
    } catch (e) {
      // One broken account must not stop the others (or the rules) from running.
      res.notes.push(
        `${link.name}: couldn't read transactions (${e instanceof Error ? e.message : "error"}).`,
      );
    }
    if (fresh.length) await saveBankTxns(fresh);
    res.imported += fresh.length;
  }
  if (links.every((l) => l.directionConfirmed))
    res.booked = (await applyRules()).booked;
  else if (res.imported)
    res.notes.push(
      "Confirm the money-in / money-out check on the Bank tab before rules can book anything.",
    );
  return res;
}

export interface Split {
  account: string;
  cents: number;
}

/** Everything booking needs to look up, so a batch can read it once. */
interface Books {
  txns: BankTxn[];
  entries: JournalEntry[];
  links: BankLink[];
  accounts: Account[];
  locked: string | null;
}

async function loadBooks(): Promise<Books> {
  const [txns, entries, links, accounts, locked] = await Promise.all([
    listBankTxns(),
    listEntries(),
    listBankLinks(),
    listAccounts(),
    lockedThrough(),
  ]);
  return { txns, entries, links, accounts, locked };
}

/** Book one bank line against one or more accounts (cents are positive; they must add up to the bank amount). */
export async function categorizeTxn(
  txnId: string,
  splits: Split[],
  memo?: string,
): Promise<JournalEntry> {
  return bookTxn(await loadBooks(), txnId, splits, memo);
}

/**
 * Book other unbooked, posted lines that share this line's name to the same account, each for its
 * own full amount. Only the ids asked for are touched (the ones the owner was shown), and each is
 * checked again here, so a line with another name or direction is never booked by this.
 */
export async function categorizeSameName(
  txnId: string,
  account: string,
  ids: string[],
): Promise<{ booked: number; failed: number }> {
  const books = await loadBooks();
  const txn = books.txns.find((t) => t.id === txnId);
  if (!txn) throw new Error("Bank transaction not found.");
  const key = sameNameKey(txn);
  const want = new Set(ids);
  const todo = txnStates(books.txns, books.entries).filter(
    (s) =>
      s.txn.id !== txnId &&
      want.has(s.txn.id) &&
      !s.entryId &&
      s.txn.status === "posted" &&
      sameNameKey(s.txn) === key,
  );
  let booked = 0;
  let failed = 0;
  // Small batches: a long history can hold a hundred lines from one place.
  for (let i = 0; i < todo.length; i += 10) {
    const done = await Promise.allSettled(
      todo
        .slice(i, i + 10)
        .map((s) =>
          bookTxn(books, s.txn.id, [{ account, cents: Math.abs(s.txn.cents) }]),
        ),
    );
    for (const d of done) {
      if (d.status === "fulfilled") booked++;
      else {
        failed++;
        console.error("same-name booking failed", d.reason);
      }
    }
  }
  return { booked, failed };
}

async function bookTxn(
  { txns, entries, links, accounts, locked }: Books,
  txnId: string,
  splits: Split[],
  memo?: string,
): Promise<JournalEntry> {
  const txn = txns.find((t) => t.id === txnId);
  if (!txn) throw new Error("Bank transaction not found.");
  if (txn.status !== "posted")
    throw new Error(
      "Only posted transactions can be booked (this one is " +
        txn.status +
        ").",
    );
  const state = txnStates([txn], entries)[0];
  if (state.entryId)
    throw new Error(
      "This transaction is already booked — undo it first to change it.",
    );
  const link = links.find((l) => l.fcAccountId === txn.fcAccountId);
  if (!link) throw new Error("That bank account is no longer linked.");
  if (!link.directionConfirmed)
    throw new Error(
      "First confirm that money in and out reads the right way round for this account (Bank tab).",
    );
  const abs = Math.abs(txn.cents);
  if (
    !splits.length ||
    splits.some((s) => !Number.isInteger(s.cents) || s.cents <= 0)
  )
    throw new Error("Enter an amount for each split.");
  if (splits.reduce((s, x) => s + x.cents, 0) !== abs)
    throw new Error(`Splits must add up to $${(abs / 100).toFixed(2)}.`);
  const money = txn.cents > 0;
  const lines = [
    money
      ? { account: link.ledger, debit: abs, credit: 0 }
      : { account: link.ledger, debit: 0, credit: abs },
    ...splits.map((s) =>
      money
        ? { account: s.account, debit: 0, credit: s.cents }
        : { account: s.account, debit: s.cents, credit: 0 },
    ),
  ];
  const date = locked && txn.date <= locked ? nextDay(locked) : txn.date;
  const prior = entries.filter(
    (e) => e.source?.type === "bank" && e.source.ref === txnId && !e.reversalOf,
  ).length;
  try {
    return await addEntry({
      id: prior ? `bank_${txnId}_r${prior}` : `bank_${txnId}`,
      date,
      memo: memo?.trim() || txn.description,
      kind: "bank",
      lines,
      source: { type: "bank", ref: txnId },
    }, { accounts, locked });
  } catch (e) {
    if (e instanceof DuplicateEntryError)
      throw new Error("This transaction was just booked.");
    throw e;
  }
}

export async function uncategorizeTxn(txnId: string): Promise<void> {
  const [txns, entries] = await Promise.all([listBankTxns(), listEntries()]);
  const txn = txns.find((t) => t.id === txnId);
  if (!txn) throw new Error("Bank transaction not found.");
  const st = txnStates([txn], entries)[0];
  if (!st.entryId) throw new Error("This transaction isn't booked.");
  await reverseEntry(st.entryId);
}

/** Book every unbooked, posted bank line that a saved rule matches (first rule wins). */
export async function applyRules(): Promise<{ booked: number }> {
  const [txns, entries, rules] = await Promise.all([
    listBankTxns(),
    listEntries(),
    listRules(),
  ]);
  if (!rules.length) return { booked: 0 };
  let booked = 0;
  for (const st of txnStates(txns, entries)) {
    if (st.entryId || st.txn.status !== "posted") continue;
    const rule = rules.find((r) =>
      ruleMatches(r, st.txn.description, st.txn.cents),
    );
    if (!rule) continue;
    try {
      await categorizeTxn(st.txn.id, [
        { account: rule.account, cents: Math.abs(st.txn.cents) },
      ]);
      booked++;
    } catch (e) {
      console.error(
        "rule booking failed",
        st.txn.id,
        e instanceof Error ? e.message : e,
      );
    }
  }
  return { booked };
}

export async function ruleFromTxn(
  txn: Pick<BankTxn, "description" | "cents">,
  contains: string,
  account: string,
) {
  return addRule({
    contains,
    direction: txn.cents > 0 ? "in" : "out",
    account,
  });
}

/**
 * Ask the bank for a fresh balance — only ever called when someone presses "Check balance"
 * (Stripe bills each balance refresh). The answer is stored; the board shows the stored value.
 */
export async function checkBankBalance(
  link: BankLink,
): Promise<{ cents: number; asOf: string } | { error: string }> {
  const stripe = stripeClient();
  try {
    await stripe.financialConnections.accounts.refresh(link.fcAccountId, { features: ["balance"] });
  } catch (e) {
    // e.g. refreshed too recently: fall through and read what Stripe already holds.
    void e;
  }
  type Acct = { balance?: { as_of: number; current?: Record<string, number> } | null; balance_refresh?: { status?: string } | null };
  let a: Acct | null = null;
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    a = (await stripe.financialConnections.accounts.retrieve(link.fcAccountId)) as unknown as Acct;
    if (a.balance_refresh?.status && a.balance_refresh.status !== "pending") break;
  }
  const cur = a?.balance?.current?.usd;
  if (!a?.balance || typeof cur !== "number") return { error: "The bank didn't return a balance yet. Try again in a minute." };
  const v = { cents: cur, asOf: new Date(a.balance.as_of * 1000).toISOString() };
  await saveBankBalance({ fcAccountId: link.fcAccountId, ...v });
  return v;
}

/* ───────── CSV history import (older than the bank feed reaches) ───────── */

/** Split one CSV document into rows of cells (handles quoted cells, doubled quotes and CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

function moneyCents(s: string): number {
  const t = s.replace(/[$,\s]/g, "");
  if (!t) return 0;
  if (!/^-?\d*\.?\d+$/.test(t)) throw new Error(`"${s}" isn't an amount.`);
  return Math.round(parseFloat(t) * 100);
}

function csvDate(s: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim());
  if (!m) throw new Error(`"${s}" isn't a date (expected M/D/YYYY).`);
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

const dayNum = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

export interface CsvResult {
  rows: number;
  imported: number;
  alreadyHad: number;
  account: string;
  /** Net of every line we now hold for this account, in cents. */
  netCents: number;
  /** Balance the CSV shows after its newest row, in cents (null if the file has no Balance column). */
  csvEndCents: number | null;
  /** Balance implied just before the CSV's oldest row, in cents. */
  startCents: number | null;
}

/**
 * Import a credit-union "Account History" CSV (Account Number, Post Date, Description, Debit, Credit,
 * Status, Balance). Lines the bank feed already has (same amount, dates within 4 days) are skipped, so
 * importing the same file twice — or a file that overlaps the feed — never double counts.
 */
export async function importCsv(text: string): Promise<CsvResult> {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error("That file has no rows.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (n: string) => head.indexOf(n);
  const ci = { acct: col("account number"), date: col("post date"), desc: col("description"), debit: col("debit"), credit: col("credit"), status: col("status"), bal: col("balance") };
  if (ci.date < 0 || ci.desc < 0 || ci.debit < 0 || ci.credit < 0) {
    throw new Error("This doesn't look like an account-history file (needs Post Date, Description, Debit and Credit columns).");
  }

  const links = await listBankLinks();
  const acctNo = rows[1][ci.acct] ?? "";
  const matches = ci.acct >= 0 ? links.filter((l) => l.last4 && acctNo.replace(/\D/g, "").endsWith(l.last4)) : [];
  const link = matches.length === 1 ? matches[0] : links.length === 1 && ci.acct < 0 ? links[0] : null;
  if (!link) throw new Error(`Couldn't tell which linked bank account ${acctNo ? `"${acctNo}"` : "this file"} belongs to.`);
  if (!link.directionConfirmed) throw new Error("First confirm that money in and out reads the right way round for this account (Bank tab).");
  const flip = await isFlipped(link.fcAccountId);

  type Row = { date: string; description: string; cents: number; shown: number; bal: number | null; n: number };
  const parsed: Row[] = [];
  const seen = new Map<string, number>();
  for (const r of rows.slice(1)) {
    if (ci.status >= 0 && r[ci.status].trim() && !/^posted$/i.test(r[ci.status].trim())) continue; // pending lines aren't history yet
    const date = csvDate(r[ci.date]);
    const description = r[ci.desc].replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    const asShown = moneyCents(r[ci.credit]) - moneyCents(r[ci.debit]); // money in positive
    const cents = flip ? -asShown : asShown; // stored the way the bank feed stores it
    const key = `${date}|${cents}`; // two different lines can share a day and amount, so number them by that
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    parsed.push({ date, description, cents, shown: asShown, bal: ci.bal >= 0 && r[ci.bal].trim() ? moneyCents(r[ci.bal]) : null, n });
  }
  if (!parsed.length) throw new Error("No posted lines found in that file.");

  // Lines we already hold (from the bank feed or an earlier import of this file).
  const raw = (await listBankTxnsRaw()).filter((t) => t.fcAccountId === link.fcAccountId && t.status !== "void");
  const csvId = (p: Row) => `csv_${link.last4}_${p.date.replace(/-/g, "")}_${p.cents}_${p.n}`;
  const free = raw.map((t) => ({ id: t.id, cents: t.cents, day: dayNum(t.date) }));
  const fresh: BankTxn[] = [];
  let had = 0;
  const now = nowIso();
  // Pass 1: lines this importer already saved are recognised by their exact id, so a re-import is a no-op.
  const rest: Row[] = [];
  for (const p of parsed) {
    const at = free.findIndex((f) => f.id === csvId(p));
    if (at >= 0) {
      free.splice(at, 1);
      had++;
    } else rest.push(p);
  }
  // Pass 2: the rest are matched against the bank feed's own lines (same amount, dates within 4 days).
  // Oldest first, so the closest date is preferred.
  for (const p of rest.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    const d = dayNum(p.date);
    let best = -1;
    for (let i = 0; i < free.length; i++) {
      if (free[i].cents !== p.cents) continue;
      const gap = Math.abs(free[i].day - d);
      if (gap > 4) continue;
      if (best < 0 || gap < Math.abs(free[best].day - d)) best = i;
    }
    if (best >= 0) {
      free.splice(best, 1);
      had++;
      continue;
    }
    fresh.push({ id: csvId(p), fcAccountId: link.fcAccountId, date: p.date, description: p.description, cents: p.cents, status: "posted", importedAt: now });
  }
  if (fresh.length) await saveBankTxns(fresh);

  // Net of everything held, in money-in-positive terms.
  const net = [...raw, ...fresh].reduce((sum, t) => sum + (flip ? -t.cents : t.cents), 0);
  const newestFirst = parsed[0].date >= parsed[parsed.length - 1].date;
  const newestRow = newestFirst ? parsed[0] : parsed[parsed.length - 1];
  const oldestRow = newestFirst ? parsed[parsed.length - 1] : parsed[0];
  return {
    rows: parsed.length,
    imported: fresh.length,
    alreadyHad: had,
    account: `${link.name} ••${link.last4}`,
    netCents: net,
    csvEndCents: newestRow.bal,
    startCents: oldestRow.bal !== null ? oldestRow.bal - oldestRow.shown : null,
  };
}
