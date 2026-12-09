import Stripe from "stripe";
import { listInvoices } from "../invoice/store";
import type { Invoice, InvoicePayment } from "../invoice/types";
import { toCents } from "../invoice/types";
import { reversedIds } from "./ledger";
import { addEntry, DuplicateEntryError, listAccounts, listEntries, lockedThrough, nextDay, reverseEntry } from "./store";
import { ACCT, type JournalEntry, type JournalLine } from "./types";

/**
 * Importers that keep the books in step with what the board already knows:
 *  - invoices  → "Invoice DH-1001" (Dr A/R, Cr income) when issued; re-booked if it's edited, reversed if voided
 *  - payments  → Dr Stripe clearing / Undeposited funds, Cr A/R (+ card surcharge income)
 *  - Stripe    → fees, refunds and charges that aren't invoice payments (e.g. monthly retainers)
 *
 * Every entry has a deterministic id, so running a sync twice books nothing twice.
 * Changes that land in a closed period are dated the first open day instead.
 */

const TZ = "America/Los_Angeles";

/** Pacific-time calendar date of an instant (ISO string or unix seconds). */
export function localDate(when: string | number): string {
  const d = typeof when === "number" ? new Date(when * 1000) : new Date(when);
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

const L = (account: string, debit: number, credit: number, extra: Partial<JournalLine> = {}): JournalLine => ({ account, debit, credit, ...extra });

export interface SyncResult {
  invoicesBooked: number;
  invoicesRebooked: number;
  paymentsBooked: number;
  stripeBooked: number;
  reversed: number;
  /** Plain-English notes the owner should see (skipped Stripe types, no key …). */
  notes: string[];
}

function sameLines(a: JournalLine[], b: JournalLine[]): boolean {
  return JSON.stringify(a.map((l) => [l.account, l.debit, l.credit])) === JSON.stringify(b.map((l) => [l.account, l.debit, l.credit]));
}

/** Split `total` cents across weights, largest-remainder, so the parts add up exactly. */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((s, v) => s + v, 0);
  const order = raw.map((r, i) => ({ i, f: r - Math.floor(r) })).sort((a, b) => b.f - a.f);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k].i]++;
  return out;
}

/** Revenue split of an invoice: recurring lines → 4100, everything else → 4000, discount spread pro rata. */
export function invoiceRevenue(inv: Invoice): { account: string; cents: number }[] {
  const oneTime = inv.lines.filter((l) => !l.recurring).reduce((s, l) => s + toCents(l.amount), 0);
  const rec = inv.lines.filter((l) => !!l.recurring).reduce((s, l) => s + toCents(l.amount), 0);
  const total = toCents(inv.total);
  const [a, b] = allocate(total, [oneTime, rec]);
  const out: { account: string; cents: number }[] = [];
  if (a > 0) out.push({ account: ACCT.design, cents: a });
  if (b > 0) out.push({ account: ACCT.recurring, cents: b });
  if (!out.length && total > 0) out.push({ account: ACCT.design, cents: total });
  return out;
}

function invoiceEntryLines(inv: Invoice): JournalLine[] {
  const rev = invoiceRevenue(inv);
  const total = rev.reduce((s, r) => s + r.cents, 0);
  return [L(ACCT.receivable, total, 0), ...rev.map((r) => L(r.account, 0, r.cents))];
}

function paymentEntryLines(inv: Invoice, p: InvoicePayment): { lines: JournalLine[]; clearing: string } {
  const gross = toCents(p.amount);
  const fee = Math.min(toCents(p.fee || 0), gross);
  const applied = gross - fee;
  const clearing = p.method && p.method !== "card" ? ACCT.undeposited : ACCT.stripeClearing;
  // Cash basis: the A/R credit becomes the income the invoice was for (pro rata over its income accounts).
  const rev = invoiceRevenue(inv);
  const parts = allocate(applied, rev.map((r) => r.cents));
  const cash = rev.map((r, i) => ({ account: r.account, cents: parts[i] })).filter((c) => c.cents > 0);
  const lines = [L(clearing, gross, 0)];
  if (applied > 0) lines.push(L(ACCT.receivable, 0, applied, cash.length ? { cash } : {}));
  if (fee > 0) lines.push(L(ACCT.surcharge, 0, fee));
  return { lines, clearing };
}

export async function syncInvoices(): Promise<SyncResult> {
  const res: SyncResult = { invoicesBooked: 0, invoicesRebooked: 0, paymentsBooked: 0, stripeBooked: 0, reversed: 0, notes: [] };
  const [invoices, entries, accounts, locked] = await Promise.all([listInvoices(), listEntries(), listAccounts(), lockedThrough()]);
  const gone = reversedIds(entries);
  const live = entries.filter((e) => !e.reversalOf && !gone.has(e.id));
  const open = (d: string) => (locked && d <= locked ? nextDay(locked) : d);
  const ctx = { accounts, locked: null as string | null };

  const liveBy = (type: string) => {
    const m = new Map<string, JournalEntry[]>();
    for (const e of live) if (e.source?.type === type) m.set(e.source.ref, [...(m.get(e.source.ref) ?? []), e]);
    return m;
  };
  const liveInvoice = liveBy("invoice");
  const livePayment = liveBy("payment");

  const liveKey = /_live_/.test(stripeKey());
  const wantedPayments = new Set<string>();
  for (const inv of invoices) {
    if (!inv.voided && toCents(inv.total) > 0) {
      const lines = invoiceEntryLines(inv);
      const have = liveInvoice.get(inv.id) ?? [];
      const current = have.find((e) => sameLines(e.lines, lines) && e.date === inv.issueDate);
      for (const e of have) {
        if (e !== current) {
          await reverseEntry(e.id);
          res.reversed++;
        }
      }
      if (!current) {
        try {
          await addEntry(
            {
              id: `inv_${inv.id}_v${inv.version}`,
              date: open(inv.issueDate),
              memo: `Invoice ${inv.number} — ${inv.client.name || "client"}`,
              kind: "invoice",
              lines,
              source: { type: "invoice", ref: inv.id },
              accrualOnly: true,
            },
            ctx
          );
          if (have.length) res.invoicesRebooked++;
          else res.invoicesBooked++;
        } catch (e) {
          if (!(e instanceof DuplicateEntryError)) throw e;
        }
      }
    } else {
      for (const e of liveInvoice.get(inv.id) ?? []) {
        await reverseEntry(e.id);
        res.reversed++;
      }
    }

    for (const p of inv.payments) {
      if (p.livemode === false && liveKey) continue; // a test-mode payment isn't real money — on the live board it is never booked
      wantedPayments.add(p.paymentIntentId);
      if (livePayment.has(p.paymentIntentId)) continue;
      if (toCents(p.amount) <= 0) continue;
      const { lines } = paymentEntryLines(inv, p);
      try {
        await addEntry(
          {
            id: `pay_${p.paymentIntentId}`,
            date: open(localDate(p.paidAt)),
            memo: `Payment on ${inv.number} (${p.method ?? "card"}${p.reference ? ` ${p.reference}` : ""}) — ${inv.client.name || "client"}`,
            kind: "payment",
            lines,
            source: { type: "payment", ref: p.paymentIntentId },
          },
          ctx
        );
        res.paymentsBooked++;
      } catch (e) {
        if (!(e instanceof DuplicateEntryError)) throw e;
      }
    }
  }
  // A recorded payment that was deleted (or whose invoice was voided) leaves a live entry with no source: cancel it.
  for (const [ref, es] of livePayment) {
    if (wantedPayments.has(ref)) continue;
    for (const e of es) {
      await reverseEntry(e.id);
      res.reversed++;
    }
  }
  return res;
}

/* ───────── Stripe: fees, refunds, non-invoice charges ───────── */

export function stripeKey(): string {
  return process.env.STRIPE_SECRET_KEY || "";
}

let client: Stripe | null = null;
let clientKey = "";
export function stripeClient(): Stripe {
  const key = stripeKey();
  if (!key) throw new Error("Stripe isn't configured (STRIPE_SECRET_KEY).");
  if (!client || clientKey !== key) {
    client = new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: "Central Dogma accounting" } });
    clientKey = key;
  }
  return client;
}

export async function syncStripe(since?: string): Promise<Pick<SyncResult, "stripeBooked" | "notes">> {
  const out = { stripeBooked: 0, notes: [] as string[] };
  if (!stripeKey()) {
    out.notes.push("Stripe isn't connected here, so card fees and refunds were not imported.");
    return out;
  }
  const stripe = stripeClient();
  const [invoices, entries, accounts, locked] = await Promise.all([listInvoices(), listEntries(), listAccounts(), lockedThrough()]);
  void entries;
  const invoicePayments = new Set<string>();
  const invoiceCharges = new Set<string>();
  for (const i of invoices) {
    for (const p of i.payments) {
      invoicePayments.add(p.paymentIntentId);
      if (p.chargeId) invoiceCharges.add(p.chargeId);
    }
  }
  const open = (d: string) => (locked && d <= locked ? nextDay(locked) : d);
  const ctx = { accounts, locked: null as string | null };
  const skipped = new Map<string, number>();
  const created = since ? { gte: Math.floor(new Date(`${since}T00:00:00Z`).getTime() / 1000) } : undefined;

  for await (const bt of stripe.balanceTransactions.list({ limit: 100, created, expand: ["data.source"] })) {
    const date = open(localDate(bt.created));
    const gross = bt.amount;
    const fee = bt.fee;
    const type = bt.type as string;
    let src: Stripe.Charge | null = null;
    if (typeof bt.source === "object" && bt.source && (bt.source as { object?: string }).object === "charge") src = bt.source as Stripe.Charge;
    const label = bt.description || src?.description || type;
    const book = async (suffix: string, memo: string, lines: JournalLine[]) => {
      try {
        await addEntry({ id: `stripe_${bt.id}${suffix}`, date, memo, kind: "stripe", lines, source: { type: "stripe", ref: bt.id } }, ctx);
        out.stripeBooked++;
      } catch (e) {
        if (!(e instanceof DuplicateEntryError)) throw e;
      }
    };

    if (type === "charge" || type === "payment") {
      const pi = src && typeof src.payment_intent === "string" ? src.payment_intent : (src?.payment_intent as Stripe.PaymentIntent | null)?.id;
      const isInvoice = (src && invoiceCharges.has(src.id)) || (pi && invoicePayments.has(pi));
      if (!isInvoice && gross > 0) {
        const who = src?.billing_details?.name || src?.receipt_email || "";
        await book("", `Stripe charge${who ? ` — ${who}` : ""}${label && label !== type ? ` (${label})` : ""}`, [L(ACCT.stripeClearing, gross, 0), L(ACCT.recurring, 0, gross)]);
      }
      if (fee > 0) await book("_fee", `Stripe processing fee (${bt.id})`, [L(ACCT.merchantFees, fee, 0), L(ACCT.stripeClearing, 0, fee)]);
    } else if (type === "refund" || type === "payment_refund") {
      const n = Math.abs(gross);
      if (n > 0) await book("", `Stripe refund${label ? ` — ${label}` : ""}`, [L(ACCT.refunds, n, 0), L(ACCT.stripeClearing, 0, n)]);
    } else if (type === "stripe_fee" || type === "network_cost" || type === "billing_fee") {
      const n = Math.abs(gross);
      if (n > 0) await book("", `Stripe fee — ${label}`, [L(ACCT.merchantFees, n, 0), L(ACCT.stripeClearing, 0, n)]);
    } else if (type !== "payout" && type !== "payout_cancel" && type !== "payout_failure") {
      skipped.set(type, (skipped.get(type) ?? 0) + 1);
    }
  }
  if (skipped.size) out.notes.push(`Stripe items not booked (book them by hand): ${[...skipped].map(([t, n]) => `${n}× ${t}`).join(", ")}.`);
  return out;
}
