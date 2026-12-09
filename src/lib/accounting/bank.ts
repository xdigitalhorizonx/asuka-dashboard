import type Stripe from "stripe";
import { ruleMatches } from "./ledger";
import { txnStates } from "./txn-state";
import {
  addEntry,
  addRule,
  DuplicateEntryError,
  getHolder,
  listBankLinks,
  listBankTxns,
  listBankTxnsRaw,
  listEntries,
  listRules,
  lockedThrough,
  nextDay,
  nowIso,
  reverseEntry,
  saveBankLink,
  saveBankTxns,
  saveHolder,
} from "./store";
import { localDate, stripeClient } from "./sync";
import { ACCT, type BankLink, type BankTxn, type JournalEntry } from "./types";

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
    prefetch: ["transactions", "balances"],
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
          features: ["transactions", "balance"],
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

/** Book one bank line against one or more accounts (cents are positive; they must add up to the bank amount). */
export async function categorizeTxn(
  txnId: string,
  splits: Split[],
  memo?: string,
): Promise<JournalEntry> {
  const [txns, entries, links] = await Promise.all([
    listBankTxns(),
    listEntries(),
    listBankLinks(),
  ]);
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
  const locked = await lockedThrough();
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
    });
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

/** Live bank balances (cents) per linked account, from Stripe. Cached briefly. */
const balCache = new Map<
  string,
  { at: number; v: { cents: number; asOf: string } | null }
>();
export async function bankBalance(
  link: BankLink,
): Promise<{ cents: number; asOf: string } | null> {
  const hit = balCache.get(link.fcAccountId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
  let v: { cents: number; asOf: string } | null = null;
  try {
    const a = await stripeClient().financialConnections.accounts.retrieve(
      link.fcAccountId,
    );
    const cur = a.balance?.current?.usd;
    if (a.balance && typeof cur === "number")
      v = { cents: cur, asOf: new Date(a.balance.as_of * 1000).toISOString() };
  } catch {
    v = null;
  }
  balCache.set(link.fcAccountId, { at: Date.now(), v });
  return v;
}
