"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { tint, localToday } from "@/lib/crm";
import { haptic } from "@/lib/haptics";
import { at } from "@/lib/mount";
import { invoiceUrl, monthlyCardUrl } from "@/lib/invoice/origin";
import { PULL_EVENT } from "@/lib/store";
import type { PaymentsStatus } from "@/lib/invoice/payments";
import type { InvoiceInput } from "@/lib/invoice/store";
import type { InvoicePackage } from "@/lib/invoice/packages";
import type { Customer, Lead } from "@/lib/types";
import {
  cardFee,
  depositSplit,
  firstPeriods,
  fmtMoney,
  invoiceTotals,
  isCardPayment,
  localYmd,
  missingSubscriptions,
  OFFLINE_METHOD_LABELS,
  OFFLINE_METHODS,
  offlinePaymentLabel,
  recurringGroups,
  round2,
  subscriptionsDue,
  type Invoice,
  type InvoiceDiscount,
  type InvoiceLine,
  type InvoicePayment,
  type InvoiceSubscription,
  type OfflineMethod,
  type RecurringInterval,
} from "@/lib/invoice/types";
import { Icon } from "./icons";

/**
 * Invoices tab: drop a Digital Horizon proposal PDF → review the draft it becomes →
 * create a live invoice with a public, payable link (/i/<id>). Everything here goes
 * through the session-gated /api/invoices routes; the customer side lives at /i/<id>.
 */

const HUE = "var(--color-teal)";

type Payload = {
  invoices: Invoice[];
  payments: PaymentsStatus;
  cardFeeDefault: number;
  /** The surcharge ceiling in force (0 = surcharging off). */
  cardFeeMax: number;
  /** Every card pays the fee (debit too), not only credit cards. */
  cardFeeAllCards: boolean;
  origin: string;
  storage: string;
  error?: string;
};

/** `recurringText` is the "then $___ per period" price the subscription bills after this invoice. */
type EditLine = InvoiceLine & { amountText: string; recurringText: string };
/** `discountText` / `discountKind` edit the invoice discount ("" = none). */
type Draft = Omit<InvoiceInput, "lines" | "discount"> & { lines: EditLine[]; discountText: string; discountKind: InvoiceDiscount["kind"]; received?: Received };
/**
 * A payment already in hand when a new invoice is made (a Zelle deposit, a check at the
 * meeting): recorded on the invoice right after it's created. `amountText` "" = what's due
 * now (the deposit, or the whole total).
 */
type Received = { method: OfflineMethod; amountText: string; date: string; reference: string };
/** A Customers-tab or CRM record the Bill-to picker can fill the client from. */
type ClientPick = { key: string; kind: "customer" | "lead"; label: string; sub: string; client: InvoiceInput["client"] };
const PER: Record<RecurringInterval, string> = { month: "mo", year: "yr" };

/** Paid (or its deposit is), has recurring lines, but not every interval has its subscription yet. */
function missingSubs(inv: Invoice): boolean {
  return subscriptionsDue(inv) && missingSubscriptions(inv).length > 0;
}
/** Paid by check / cash / ACH only: no card was saved, so there's nothing to retry in Stripe. */
function noCardForSubs(inv: Invoice): boolean {
  return missingSubs(inv) && !inv.payments.some(isCardPayment);
}
/** "$50.00/mo", what the monthly card link asks a card for. */
function missingText(inv: Invoice): string {
  return missingSubscriptions(inv).map((g) => `${fmtMoney(g.amount)}/${PER[g.interval]}`).join(" + ");
}
function stripeSubUrl(id: string, live?: boolean): string {
  return `https://dashboard.stripe.com/${live ? "" : "test/"}subscriptions/${id}`;
}
type ParseInfo = {
  ok: boolean;
  reason?: string;
  warnings: string[];
  match?: { kind: "customer" | "lead"; label: string } | null;
  proposal?: { client: string; proposalDate: string; services: number; totals: { monthly: number | null; oneTime: number | null; initial: number | null } };
};

const ellipsis: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

function toEdit(lines: InvoiceLine[]): EditLine[] {
  return lines.map((l) => ({ ...l, amountText: l.amount ? l.amount.toFixed(2) : "0", recurringText: l.recurring ? l.recurring.amount.toFixed(2) : "" }));
}
function parseAmount(t: string): number {
  const n = Number(String(t).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n >= 0 ? round2(n) : NaN;
}
function draftDiscount(d: Draft): InvoiceDiscount | undefined {
  const v = parseAmount(d.discountText.replace(/%/g, ""));
  return Number.isFinite(v) && v > 0 ? { kind: d.discountKind, value: v } : undefined;
}
/** The draft's lines as the server will read them (amounts + repeat prices). */
function draftLines(d: Draft) {
  return d.lines.map((l) => ({
    amount: Number.isFinite(parseAmount(l.amountText)) ? parseAmount(l.amountText) : 0,
    recurring: l.recurring ? { interval: l.recurring.interval, amount: parseAmount(l.recurringText) || 0 } : null,
  }));
}
/** The draft's line sum, discount in dollars, and total — the same math the server saves. */
function draftSums(d: Draft) {
  return invoiceTotals(draftLines(d), draftDiscount(d));
}
/** Keep the proposal-style line note ("First month · then $94.99/mo") in step with the repeat price. */
function syncNote(l: EditLine, interval: RecurringInterval | null, priceText: string): string {
  const auto = !l.note.trim() || /^First (month|year) · then \$[\d,]+(\.\d+)?\/(mo|yr)$/.test(l.note.trim());
  if (!auto) return l.note;
  const price = parseAmount(priceText);
  return interval && Number.isFinite(price) && price > 0 ? `First ${interval} · then ${fmtMoney(price)}/${PER[interval]}` : "";
}
function blankDraft(fee: number): Draft {
  return {
    issueDate: localToday(),
    dueDate: "",
    client: { name: "", email: "", phone: "", address: "" },
    project: "",
    lines: toEdit([{ id: "l1", name: "", description: "", type: "One-Time", recurring: null, amount: 0, zeroLabel: "", note: "" }]),
    cardFeePercent: fee,
    notes: "",
    discountText: "",
    discountKind: "percent",
  };
}
/** "14082056364" / "408.205.6364" → "(408) 205-6364"; anything else is left as typed. */
function fmtPhone(v: string): string {
  const d = v.replace(/\D/g, "");
  const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : v.trim();
}
/** Every customer and CRM lead as something the Bill-to picker can offer. Customers first. */
function clientPicks(customers: Customer[], leads: Lead[]): ClientPick[] {
  const out: ClientPick[] = [];
  for (const c of customers) {
    const label = c.company.trim() || c.contact.trim();
    if (!label) continue;
    out.push({
      key: `c:${c.id}`,
      kind: "customer",
      label,
      sub: [c.company.trim() && c.contact.trim(), c.email, c.phone && fmtPhone(c.phone)].filter(Boolean).join(" · "),
      client: { name: label, email: c.email.trim(), phone: c.phone ? fmtPhone(c.phone) : "", address: c.address.trim() },
    });
  }
  for (const l of leads) {
    const person = l.name.trim().replace(/[,\s]+$/, "");
    const label = l.company.trim() || person;
    if (!label) continue;
    out.push({
      key: `l:${l.id}`,
      kind: "lead",
      label,
      sub: [l.company.trim() && person, l.email, l.phone && fmtPhone(l.phone)].filter(Boolean).join(" · "),
      client: { name: label, email: l.email.trim(), phone: l.phone ? fmtPhone(l.phone) : "", address: "" },
    });
  }
  return out;
}
/** Picks matching what's typed in the client name box: every word must appear somewhere. */
function matchPicks(picks: ClientPick[], q: string): ClientPick[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || q.trim().length < 2) return [];
  return picks.filter((p) => {
    const hay = `${p.label} ${p.sub}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }).slice(0, 8);
}
/** What a received payment records: the typed amount, or what's due now when left blank. */
function receivedAmount(d: Draft): number {
  if (!d.received) return 0;
  if (d.received.amountText.trim()) return parseAmount(d.received.amountText);
  const split = depositSplit(draftLines(d), draftDiscount(d), d.depositPercent);
  return split ? split.now : draftSums(d).total;
}
function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** "2026-09-28" → "Sep 28, 2026" for the compact list. */
function fmtShortDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function statusView(inv: Invoice): { label: string; color: string } {
  if (inv.status === "paid") return { label: "Paid", color: "var(--color-green)" };
  if (inv.status === "void") return { label: "Void", color: "var(--color-muted)" };
  // The due date was for the deposit; the rest is "due later".
  if (inv.deposit?.paidAt) return { label: "Deposit paid", color: "var(--color-teal)" };
  if (inv.dueDate && inv.dueDate < localToday()) return { label: "Overdue", color: "var(--color-amber)" };
  return { label: "Open", color: "var(--color-sky)" };
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  try {
    const res = await fetch(at(url), { cache: "no-store", ...init });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: "offline" } as T & { error?: string } };
  }
}

/** Saved packages, or why they couldn't be read. */
async function fetchPackages(): Promise<InvoicePackage[] | string> {
  const r = await jsonFetch<{ packages: InvoicePackage[] }>("/api/invoices/packages");
  return r.ok && r.data.packages ? r.data.packages : r.data.error || `HTTP ${r.status}`;
}

export function Invoices({ customers, leads }: { customers: Customer[]; leads: Lead[] }) {
  const [data, setData] = useState<Payload | null>(null);
  /** Saved packages; null until loaded, a string when they couldn't be. */
  const [packages, setPackages] = useState<InvoicePackage[] | string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<Invoice | null>(null);
  const [parseInfo, setParseInfo] = useState<ParseInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<Invoice | null>(null);
  /** The invoice whose Record-payment panel is open (looked up in the list, so it stays current). */
  const [payingId, setPayingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const apply = useCallback((r: { ok: boolean; status: number; data: Payload & { error?: string } }) => {
    if (r.data.invoices) setData(r.data);
    setLoadError(r.ok ? null : r.data.error || `HTTP ${r.status}`);
  }, []);
  /** Re-read after an action (create, void, delete…). */
  const load = useCallback(async () => apply(await jsonFetch<Payload>("/api/invoices")), [apply]);

  // Poll while the tab is visible so a client's payment shows up without a reload.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      const r = await jsonFetch<Payload>("/api/invoices");
      if (!cancelled) apply(r);
    };
    void tick();
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void tick();
    }, 30_000);
    const onVis = () => document.visibilityState === "visible" && void tick();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [apply]);

  /** Re-read after saving or deleting a package. */
  const loadPackages = useCallback(async () => setPackages(await fetchPackages()), []);
  useEffect(() => {
    let cancelled = false;
    void fetchPackages().then((p) => !cancelled && setPackages(p));
    return () => {
      cancelled = true;
    };
  }, []);

  // A PDF dropped outside the zone must not navigate the board away.
  useEffect(() => {
    const stray = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", stray);
    window.addEventListener("drop", stray);
    return () => {
      window.removeEventListener("dragover", stray);
      window.removeEventListener("drop", stray);
    };
  }, []);

  const origin = data?.origin || (typeof window !== "undefined" ? window.location.origin : "");
  const linkFor = (inv: Invoice) => invoiceUrl(origin, inv.id);
  const cardLinkFor = (inv: Invoice) => monthlyCardUrl(origin, inv.id);
  const feeDefault = data?.cardFeeDefault ?? 0;
  // Until the list loads, don't clamp: the draft already carries the server's fee (the server validates it).
  const feeMax = data ? data.cardFeeMax : 3;
  const feeAllCards = data?.cardFeeAllCards ?? false;

  async function readProposal(file: File) {
    setFormError(null);
    setCreated(null);
    setEditing(null);
    setPayingId(null);
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      setFormError(`${file.name} isn't a PDF — drop the proposal PDF.`);
      return;
    }
    setBusy("parse");
    const r = await jsonFetch<{ ok: boolean; reason?: string; draft: InvoiceInput; warnings: string[]; match?: ParseInfo["match"]; proposal?: ParseInfo["proposal"] }>("/api/invoices/parse", {
      method: "POST",
      headers: { "Content-Type": "application/pdf", "x-file-name": encodeURIComponent(file.name) },
      body: file,
    });
    setBusy(null);
    if (!r.ok || !r.data.draft) {
      setFormError(r.data.error || `Couldn't read that PDF (HTTP ${r.status}).`);
      return;
    }
    const d = r.data.draft;
    setParseInfo({ ok: r.data.ok, reason: r.data.reason, warnings: r.data.warnings || [], match: r.data.match ?? null, proposal: r.data.proposal });
    setDraft({
      ...d,
      lines: d.lines.length ? toEdit(d.lines) : blankDraft(feeDefault).lines,
      discountText: d.discount ? String(d.discount.value) : "",
      discountKind: d.discount?.kind ?? "percent",
    });
    haptic("tap");
  }

  function startBlank() {
    setCreated(null);
    setEditing(null);
    setPayingId(null);
    setParseInfo(null);
    setFormError(null);
    setDraft(blankDraft(feeDefault));
  }

  function startEdit(inv: Invoice) {
    setCreated(null);
    setPayingId(null);
    setParseInfo(null);
    setFormError(null);
    setEditing(inv);
    const { issueDate, dueDate, client, project, lines, cardFeePercent, notes, source, discount, depositPercent } = inv;
    setDraft({
      issueDate,
      dueDate,
      client,
      project,
      lines: toEdit(lines),
      cardFeePercent: Math.min(cardFeePercent, feeMax),
      notes,
      ...(source ? { source } : {}),
      ...(depositPercent ? { depositPercent } : {}),
      discountText: discount ? String(discount.value) : "",
      discountKind: discount?.kind ?? "percent",
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /** Open the Record-payment panel (check, cash, ACH, other) for one invoice. */
  function startPayment(inv: Invoice) {
    setDraft(null);
    setEditing(null);
    setParseInfo(null);
    setFormError(null);
    setCreated(null);
    setPayingId(inv.id);
  }

  /** Show an invoice the server just returned before the next list refresh lands. */
  function putInvoice(inv: Invoice) {
    setData((d) => (d ? { ...d, invoices: d.invoices.map((i) => (i.id === inv.id ? inv : i)) } : d));
  }

  function draftToInput(d: Draft): InvoiceInput | string {
    const lines: InvoiceLine[] = [];
    for (const [i, l] of d.lines.entries()) {
      if (!l.name.trim() && !l.amountText.trim()) continue;
      const amount = parseAmount(l.amountText);
      if (!Number.isFinite(amount)) return `Line ${i + 1}: "${l.amountText}" isn't an amount.`;
      let recurring: InvoiceLine["recurring"] = null;
      if (l.recurring) {
        const price = parseAmount(l.recurringText);
        if (!Number.isFinite(price) || price <= 0) return `Line ${i + 1}: enter the price it repeats at, or set it to one-time.`;
        recurring = { interval: l.recurring.interval, amount: price };
      }
      const rest: Partial<EditLine> = { ...l };
      delete rest.amountText;
      delete rest.recurringText;
      lines.push({ ...(rest as InvoiceLine), amount, recurring, zeroLabel: amount === 0 ? l.zeroLabel || "Included" : "" });
    }
    const dText = d.discountText.trim().replace(/%/g, "");
    if (dText && !Number.isFinite(parseAmount(dText))) return `Discount: "${d.discountText}" isn't a number.`;
    const payload: Partial<Draft> = { ...d };
    delete payload.discountText;
    delete payload.discountKind;
    delete payload.received;
    return { ...(payload as Omit<Draft, "discountText" | "discountKind">), lines, discount: draftDiscount(d) };
  }

  async function save() {
    if (!draft) return;
    const input = draftToInput(draft);
    if (typeof input === "string") {
      setFormError(input);
      return;
    }
    setBusy("save");
    setFormError(null);
    const r = editing
      ? await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${editing.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "edit", expectedVersion: editing.version, input }),
        })
      : await jsonFetch<{ invoice: Invoice; url: string }>("/api/invoices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
    if (!r.ok || !r.data.invoice) {
      setBusy(null);
      setFormError(r.data.error || `Couldn't save (HTTP ${r.status}).`);
      return;
    }
    let inv = r.data.invoice;
    let message: string | null = null;
    let payLater = false;
    // A payment already in hand (new invoices only): record it now, the same way the Record-payment panel does.
    const got = !editing && draft.received ? draft.received : null;
    if (got) {
      const amount = receivedAmount(draft);
      const word = got.method === "other" && got.reference.trim() ? got.reference.trim() : METHOD_WORD[got.method];
      const p = await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: got.method, amount, date: got.date, reference: got.reference.trim(), requestId: newRequestId() }),
      });
      if (p.ok && p.data.invoice) {
        inv = p.data.invoice;
        message = `${fmtMoney(amount)} ${word} recorded on ${inv.number} — ${inv.status === "paid" ? "paid in full" : `${fmtMoney(inv.balance)} still due`}.`;
        window.dispatchEvent(new Event(PULL_EVENT));
      } else {
        message = `${inv.number} was created, but the ${fmtMoney(amount)} payment wasn't recorded: ${p.data.error || `HTTP ${p.status}`}. Record it below.`;
        payLater = true;
      }
    }
    setBusy(null);
    haptic("save");
    setDraft(null);
    setParseInfo(null);
    setEditing(null);
    setCreated(inv);
    if (message) setNotice(message);
    if (payLater) setPayingId(inv.id);
    await load();
  }

  async function act(inv: Invoice, action: "void" | "unvoid" | "delete" | "refresh") {
    // Voiding touches nothing in Stripe: say what keeps going (a deposit invoice can be voided after its deposit).
    const byCard = round2(inv.payments.filter(isCardPayment).reduce((s, p) => s + p.amount - p.fee, 0));
    const byHand = round2(inv.paid - byCard);
    const stripeNote = [
      byCard > 0 ? ` The ${fmtMoney(byCard)} paid by card isn't refunded.` : "",
      byHand > 0 ? ` The ${fmtMoney(byHand)} recorded by check/cash/ACH stays recorded.` : "",
      inv.subscriptions.length ? " Its subscription keeps billing." : "",
      byCard > 0 || inv.subscriptions.length ? " Do those in Stripe." : "",
    ].join("");
    if (action === "void" && !window.confirm(`Void ${inv.number}? The link will show it as void and it can't be paid.${stripeNote}`)) return;
    if (action === "delete" && !window.confirm(`Delete ${inv.number} for good? Its link stops working.`)) return;
    setBusy(`${action}:${inv.id}`);
    const r =
      action === "delete"
        ? await jsonFetch(`/api/invoices/${inv.id}`, { method: "DELETE" })
        : action === "refresh"
          ? await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}/refresh`, { method: "POST" })
          : await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action, expectedVersion: inv.version }),
            });
    setBusy(null);
    if (!r.ok) {
      setNotice(r.data.error || `That didn't work (HTTP ${r.status}).`);
      await load();
      return;
    }
    if (action === "refresh") {
      const { invoice: after, warning } = r.data as { invoice?: Invoice; warning?: string };
      setNotice(
        warning
          ? `${inv.number}: ${warning}`
          : after && missingSubs(inv) && !missingSubs(after)
            ? `${inv.number}: monthly billing set up in Stripe.`
            : `${inv.number}: checked with Stripe.`
      );
    }
    if (created?.id === inv.id && action === "delete") setCreated(null);
    await load();
  }

  async function copy(inv: Invoice, what: "invoice" | "card" = "invoice") {
    const link = what === "card" ? cardLinkFor(inv) : linkFor(inv);
    try {
      await navigator.clipboard.writeText(link);
      setNotice(what === "card" ? `Card link for ${inv.number} copied: it asks for a card for the ${missingText(inv)} only.` : `Link for ${inv.number} copied.`);
      haptic("tap");
    } catch {
      window.prompt("Copy this link:", link);
    }
  }

  /** Card-link billing that is still waiting for a later first charge: charge it today instead. */
  async function chargeNow(inv: Invoice, sub: InvoiceSubscription) {
    const per = sub.interval === "month" ? "month" : "year";
    if (!window.confirm(`Charge ${inv.client.name} ${fmtMoney(sub.amount)} now on the card ending ${sub.card?.last4}? It then repeats every ${per} from today instead of starting ${fmtShortDate(localYmd(sub.startsAt))}.`)) return;
    setBusy(`charge:${inv.id}`);
    const r = await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}/charge-now`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscriptionId: sub.subscriptionId }),
    });
    setBusy(null);
    setNotice(r.ok ? `${inv.number}: ${fmtMoney(sub.amount)} charged. It repeats every ${per} from today.` : r.data.error || "No answer. Check Stripe before trying again.");
    await load();
  }

  /** The monthly card link, ready to send. */
  function cardMailto(inv: Invoice): string {
    const first = inv.client.name.split(/\s+/)[0] || "there";
    const subject = `Card for your ${missingText(inv)} with Digital Horizon`;
    const body = `Hi ${first},\n\nThanks for your payment on invoice ${inv.number}. To keep the ${missingText(inv)} going, please add a card here. The first charge is made when you save it:\n\n${cardLinkFor(inv)}\n\nThank you!\nDigital Horizon`;
    return `mailto:${encodeURIComponent(inv.client.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  function mailto(inv: Invoice): string {
    const first = inv.client.name.split(/\s+/)[0] || "there";
    const subject = `Invoice ${inv.number} from Digital Horizon`;
    const what = !inv.deposit
      ? `your invoice ${inv.number} for ${fmtMoney(inv.balance)}`
      : inv.deposit.paidAt
        ? `the remaining balance on invoice ${inv.number}: ${fmtMoney(inv.balance)}`
        : `your invoice ${inv.number} for ${fmtMoney(inv.total)} — the ${inv.deposit.percent}% deposit due now is ${fmtMoney(inv.dueNow)}`;
    const body = `Hi ${first},\n\nHere's ${what}. You can view it, save a PDF, and pay by card here:\n\n${linkFor(inv)}\n\nThank you!\nDigital Horizon`;
    return `mailto:${encodeURIComponent(inv.client.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  const invoices = data?.invoices ?? [];
  const paying = payingId ? (invoices.find((i) => i.id === payingId) ?? null) : null;
  const outstanding =round2(invoices.filter((i) => i.status === "open").reduce((s, i) => s + i.balance, 0));
  const ym = localToday().slice(0, 7);
  const collected = round2(invoices.flatMap((i) => i.payments).filter((p) => localYmd(p.paidAt).slice(0, 7) === ym).reduce((s, p) => s + p.amount, 0));
  const pay = data?.payments;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <h1 className="page-title">Invoices</h1>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={startBlank}>
            + Blank invoice
          </button>
        </div>
      </div>

      {pay && !pay.ready && (
        <div role="status" className="card" style={{ padding: "12px 14px", borderColor: tint("var(--color-amber)", 45), background: tint("var(--color-amber)", 8), fontSize: 14 }}>
          <strong style={{ color: "var(--color-amber)" }}>Card payments are off.</strong>{" "}
          {pay.mode === "mismatch"
            ? "STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY are from different modes (live vs test) — use a matching pair."
            : !pay.secretKey
              ? "Set STRIPE_SECRET_KEY in Vercel."
              : "Add STRIPE_PUBLISHABLE_KEY (pk_live_…) in Vercel → Settings → Environment Variables, then redeploy."}{" "}
          Invoices and their links still work; the pay box appears once the key is set.
        </div>
      )}
      {pay?.ready && pay.mode === "test" && (
        <div role="status" className="card" style={{ padding: "10px 14px", fontSize: 14, borderColor: tint("var(--color-amber)", 45) }}>
          Stripe is in <strong>test mode</strong> — payments on invoice links are simulated.
        </div>
      )}

      <div className="tiles-3">
        {[
          { l: "Outstanding", v: fmtMoney(outstanding), d: `${invoices.filter((i) => i.status === "open").length} open`, hue: "var(--color-teal)" },
          { l: "Collected · this month", v: fmtMoney(collected), d: "card, check, cash & ACH on invoices", hue: "var(--color-mint)" },
          { l: "Invoices", v: String(invoices.length), d: `${invoices.filter((i) => i.status === "paid").length} paid`, hue: "var(--color-sky)" },
        ].map((t) => (
          <div key={t.l} className="card" style={{ padding: 18, boxShadow: `inset 0 2px 0 0 ${tint(t.hue, 70)}` }}>
            <div className="total" style={{ color: t.hue }}>
              {t.v}
            </div>
            <div className="label" style={{ marginTop: 6 }}>
              {t.l}
            </div>
            <div style={{ marginTop: 8, fontSize: 13, color: "var(--color-muted)" }}>{t.d}</div>
          </div>
        ))}
      </div>

      {!draft && !paying && (
        <div
          role="button"
          tabIndex={0}
          aria-label="Upload a proposal PDF to generate an invoice"
          className="card"
          onClick={() => fileRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              fileRef.current?.click();
            }
          }}
          onDragEnter={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!drag) setDrag(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            const f = e.dataTransfer.files[0];
            if (f) void readProposal(f);
          }}
          style={{
            padding: 30,
            display: "grid",
            justifyItems: "center",
            gap: 6,
            textAlign: "center",
            cursor: busy === "parse" ? "progress" : "pointer",
            borderStyle: "dashed",
            borderWidth: 2,
            borderColor: drag ? HUE : "var(--color-border)",
            background: drag ? tint(HUE, 10) : undefined,
          }}
        >
          <Icon name="invoices" size={32} style={{ ["--color-primary" as string]: HUE }} />
          <p style={{ margin: "4px 0 0", fontWeight: 600 }}>{busy === "parse" ? "Reading the proposal…" : drag ? "Drop to build the invoice" : "Drop a proposal PDF — the invoice builds itself"}</p>
          <p className="label" style={{ margin: 0 }}>
            Bills the proposal&rsquo;s initial investment (one-time + first month) · you review before anything is sent
          </p>
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf,.pdf"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void readProposal(f);
              e.target.value = "";
            }}
          />
        </div>
      )}

      {formError && !draft && (
        <p role="alert" style={{ margin: 0, color: "var(--color-danger)", fontSize: 14 }}>
          {formError}
        </p>
      )}

      {created && (
        <section className="card" style={{ padding: 18, display: "grid", gap: 10, borderColor: tint("var(--color-green)", 45), background: tint("var(--color-green)", 6) }} aria-live="polite">
          <h2 className="card-title" style={{ margin: 0 }}>
            {created.number} is live{created.client.name ? ` for ${created.client.name}` : ""} · {fmtMoney(created.balance)}
            {created.status === "paid" ? " · paid in full" : created.deposit?.paidAt ? " · deposit paid" : created.deposit ? ` · ${fmtMoney(created.dueNow)} deposit due now` : ""}
          </h2>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input className="input" readOnly value={linkFor(created)} onFocus={(e) => e.currentTarget.select()} aria-label="Invoice link" style={{ flex: "1 1 320px", fontSize: 14 }} />
            <button type="button" className="btn btn-primary" onClick={() => copy(created)}>
              Copy link
            </button>
            <a className="btn" href={linkFor(created)} target="_blank" rel="noopener" style={{ textDecoration: "none" }}>
              Open ↗
            </a>
            {created.client.email && (
              <a className="btn" href={mailto(created)} style={{ textDecoration: "none" }}>
                Email it
              </a>
            )}
          </div>
          <p style={{ margin: 0, fontSize: 13, color: "var(--color-muted)" }}>Anyone with this link can view, download and pay the invoice — no login. Send it only to your client.</p>
        </section>
      )}

      {draft && (
        <DraftEditor
          draft={draft}
          setDraft={setDraft}
          info={parseInfo}
          editing={editing}
          feeMax={feeMax}
          feeAllCards={feeAllCards}
          busy={busy === "save"}
          error={formError}
          picks={clientPicks(customers, leads)}
          packages={packages}
          onPackagesChanged={loadPackages}
          onSave={save}
          onCancel={() => {
            setDraft(null);
            setEditing(null);
            setParseInfo(null);
            setFormError(null);
          }}
        />
      )}

      {paying && !draft && (
        <PaymentPanel
          key={paying.id}
          inv={paying}
          onClose={() => setPayingId(null)}
          onSaved={(inv, message) => {
            putInvoice(inv);
            setNotice(message);
            void load();
            // The payment also changed the client's Customers tab on the server: show it now.
            window.dispatchEvent(new Event(PULL_EVENT));
          }}
        />
      )}

      {notice && (
        <p role="status" style={{ margin: 0, fontSize: 13, fontWeight: 500, color: "var(--color-accent)" }}>
          {notice}{" "}
          <button type="button" className="btn btn-ghost" onClick={() => setNotice(null)} style={{ minHeight: 24, padding: "2px 8px" }} aria-label="Dismiss">
            ×
          </button>
        </p>
      )}
      {loadError && (
        <p role="alert" style={{ margin: 0, fontSize: 13, color: "var(--color-danger)" }}>
          Couldn&rsquo;t load invoices · {loadError}
        </p>
      )}

      {/* no overflow clipping here: each row's More menu drops out of this card */}
      <div className="card">
        <div className="rows label" style={{ ["--cols" as string]: "96px minmax(0, 1fr) 118px 118px 104px 250px", ["--cols-sm" as string]: "minmax(0, 1fr) 100px", padding: "10px 14px", borderBottom: "1px solid var(--color-border)" }}>
          <span className="hide-sm">Number</span>
          <span>Client</span>
          <span className="hide-sm">Issued</span>
          <span className="money">Total</span>
          <span className="hide-sm" style={{ paddingLeft: 10 }}>
            Status
          </span>
          <span className="hide-sm" />
        </div>
        {!data && !loadError && <p style={{ padding: 16, margin: 0, color: "var(--color-muted)" }}>Loading invoices…</p>}
        {data && invoices.length === 0 && <p style={{ padding: 16, margin: 0, color: "var(--color-muted)" }}>No invoices yet — drop a proposal PDF above.</p>}
        {invoices.map((inv) => {
          const st = statusView(inv);
          const rowBusy = busy?.endsWith(`:${inv.id}`);
          return (
            <div key={inv.id} style={{ borderTop: "1px solid var(--color-border)" }}>
              <div className="rows" style={{ ["--cols" as string]: "96px minmax(0, 1fr) 118px 118px 104px 250px", ["--cols-sm" as string]: "minmax(0, 1fr) 100px", padding: "12px 14px", fontSize: 15 }}>
                <span className="hide-sm" style={{ fontWeight: 600 }}>
                  {inv.number}
                </span>
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: "block", fontWeight: 500, ...ellipsis }}>{inv.client.name || "—"}</span>
                  <span className="inv-sub" style={{ display: "block", fontSize: 12, color: "var(--color-muted)", ...ellipsis }}>
                    <span className="only-sm">
                      {inv.number} · <span style={{ color: st.color, fontWeight: 600 }}>{st.label}</span> ·{" "}
                    </span>
                    {inv.status === "paid" && inv.paidAt
                      ? `Paid ${fmtShortDate(localYmd(inv.paidAt))}`
                      : inv.status === "open" && inv.deposit?.paidAt
                        ? `Deposit paid ${fmtShortDate(localYmd(inv.deposit.paidAt))}`
                        : inv.status === "open"
                          ? `${inv.dueDate ? `Due ${fmtShortDate(inv.dueDate)}` : "Due on receipt"}${inv.deposit ? ` · ${inv.deposit.percent}% deposit` : ""}`
                          : "Voided"}
                    {inv.subscriptions.map((s) => ` · ${fmtMoney(s.amount)}/${PER[s.interval]} from ${fmtShortDate(localYmd(s.startsAt))}`).join("")}
                    {inv.status === "open" && !inv.subscriptions.length && recurringGroups(inv.lines).map((g) => ` · then ${fmtMoney(g.amount)}/${PER[g.interval]}`).join("")}
                    {/* Made by the client approving a live quote (/quote/<id>), not created here. */}
                    {inv.quote ? ` · from a live quote, approved by ${inv.quote.approvedBy}` : ""}
                  </span>
                  {inv.status !== "void" &&
                    inv.subscriptions
                      .filter((x) => x.card && Date.parse(x.startsAt) > Date.now())
                      .map((x) => (
                        <button key={x.subscriptionId} type="button" className="btn" disabled={!!rowBusy} onClick={() => void chargeNow(inv, x)} style={{ minHeight: 32, padding: "6px 10px", marginTop: 6 }}>
                          Charge {fmtMoney(x.amount)} now
                        </button>
                      ))}
                  {missingSubs(inv) &&
                    (noCardForSubs(inv) ? (
                      <span style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--color-amber)", whiteSpace: "normal" }}>
                        No card on file for the {missingText(inv)}. Send the client the card link: it charges right away, then repeats.
                        <span style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                          <a className="btn" href={cardLinkFor(inv)} target="_blank" rel="noopener" style={{ minHeight: 32, padding: "6px 10px", textDecoration: "none" }}>
                            Open card link ↗
                          </a>
                          <button type="button" className="btn" onClick={() => copy(inv, "card")} style={{ minHeight: 32, padding: "6px 10px" }}>
                            Copy card link
                          </button>
                        </span>
                      </span>
                    ) : (
                      <span style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--color-amber)" }}>⚠ Monthly billing not set up — use More → Set up monthly billing</span>
                    ))}
                </span>
                <span className="hide-sm" style={{ fontSize: 13, color: "var(--color-muted)", whiteSpace: "nowrap" }}>
                  {fmtShortDate(inv.issueDate)}
                </span>
                <span className="money" style={{ fontWeight: 600 }}>
                  {fmtMoney(inv.total)}
                  {inv.status === "open" && (inv.paid > 0 || inv.dueNow < inv.balance) && (
                    <span style={{ display: "block", fontSize: 12, fontWeight: 400, color: "var(--color-muted)" }}>
                      {inv.dueNow < inv.balance ? `${fmtMoney(inv.dueNow)} now` : `${fmtMoney(inv.balance)} due`}
                    </span>
                  )}
                </span>
                <span className="hide-sm" style={{ paddingLeft: 10 }}>
                  <span className="label" style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "3px 8px", borderRadius: 999, color: st.color, background: tint(st.color, 12) }}>
                    <span style={{ width: 6, height: 6, borderRadius: "50%", background: st.color }} />
                    {st.label}
                  </span>
                </span>
                <span className="hide-sm" style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                  {inv.status !== "void" && (
                    <button type="button" className="btn" onClick={() => copy(inv)} style={{ minHeight: 32, padding: "6px 10px" }}>
                      Copy link
                    </button>
                  )}
                  <a className="btn" href={linkFor(inv)} target="_blank" rel="noopener" style={{ minHeight: 32, padding: "6px 10px", textDecoration: "none" }}>
                    Open ↗
                  </a>
                  <RowMenu
                    inv={inv}
                    busy={!!rowBusy}
                    onEdit={() => startEdit(inv)}
                    onPayments={() => startPayment(inv)}
                    onAct={(a) => void act(inv, a)}
                    mailto={inv.client.email && inv.status === "open" ? mailto(inv) : null}
                    onCopyCard={missingSubs(inv) ? () => void copy(inv, "card") : null}
                    cardMailto={inv.client.email && missingSubs(inv) ? cardMailto(inv) : null}
                  />
                </span>
              </div>
              {/* phones: actions on their own line */}
              <div className="show-sm inv-actions" style={{ display: "none", gap: 6, padding: "0 14px 12px", flexWrap: "wrap" }}>
                {inv.status !== "void" && (
                  <button type="button" className="btn" onClick={() => copy(inv)} style={{ minHeight: 32, padding: "6px 10px" }}>
                    Copy link
                  </button>
                )}
                <a className="btn" href={linkFor(inv)} target="_blank" rel="noopener" style={{ minHeight: 32, padding: "6px 10px", textDecoration: "none" }}>
                  Open ↗
                </a>
                <RowMenu
                  inv={inv}
                  busy={!!rowBusy}
                  onEdit={() => startEdit(inv)}
                  onPayments={() => startPayment(inv)}
                  onAct={(a) => void act(inv, a)}
                  mailto={inv.client.email && inv.status === "open" ? mailto(inv) : null}
                    onCopyCard={missingSubs(inv) ? () => void copy(inv, "card") : null}
                    cardMailto={inv.client.email && missingSubs(inv) ? cardMailto(inv) : null}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RowMenu({
  inv,
  busy,
  onEdit,
  onPayments,
  onAct,
  mailto,
  onCopyCard,
  cardMailto,
}: {
  inv: Invoice;
  busy: boolean;
  onEdit: () => void;
  onPayments: () => void;
  onAct: (a: "void" | "unvoid" | "delete" | "refresh") => void;
  mailto: string | null;
  /** The monthly card link, while the invoice's recurring lines still need a card. */
  onCopyCard: (() => void) | null;
  cardMailto: string | null;
}) {
  const [open, setOpen] = useState(false);
  /** Open upward when the row sits too close to the bottom of the window for the menu to fit. */
  const [up, setUp] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  const item: CSSProperties = { display: "block", width: "100%", textAlign: "left", padding: "8px 12px", background: "transparent", border: 0, color: "inherit", font: "inherit", fontSize: 14, cursor: "pointer", textDecoration: "none", borderRadius: 8 };
  const unpaid = inv.payments.length === 0;
  // Worst case is 9 items at ~37px each plus the menu's padding and gap.
  const MENU_PX = 370;
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        type="button"
        className="btn"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setUp(window.innerHeight - r.bottom < MENU_PX && r.top > MENU_PX);
          setOpen((v) => !v);
        }}
        style={{ minHeight: 32, padding: "6px 10px" }}
      >
        {busy ? "…" : "More"}
      </button>
      {open && (
        <div
          role="menu"
          className="card inv-menu"
          style={{ position: "absolute", right: 0, ...(up ? { bottom: "calc(100% + 6px)" } : { top: "calc(100% + 6px)" }), zIndex: 20, minWidth: 190, padding: 6, boxShadow: "0 12px 30px -12px rgba(58,42,54,0.35)" }}
          onClick={() => setOpen(false)}
        >
          <a role="menuitem" style={item} href={at(`/api/public/invoices/${inv.id}/pdf`)}>
            Download PDF
          </a>
          {mailto && (
            <a role="menuitem" style={item} href={mailto}>
              Email the link
            </a>
          )}
          {inv.status === "open" && (
            <button role="menuitem" type="button" style={item} onClick={onPayments}>
              Record check / cash / ACH
            </button>
          )}
          {inv.status !== "open" && !unpaid && (
            <button role="menuitem" type="button" style={item} onClick={onPayments}>
              Payments
            </button>
          )}
          {inv.status === "open" && unpaid && (
            <button role="menuitem" type="button" style={item} onClick={onEdit}>
              Edit
            </button>
          )}
          {inv.status === "open" && (
            <button role="menuitem" type="button" style={item} onClick={() => onAct("refresh")}>
              Check Stripe for payment
            </button>
          )}
          {missingSubs(inv) && !noCardForSubs(inv) && (
            <button role="menuitem" type="button" style={{ ...item, color: "var(--color-amber)" }} onClick={() => onAct("refresh")}>
              Set up monthly billing
            </button>
          )}
          {onCopyCard && (
            <button role="menuitem" type="button" style={item} onClick={onCopyCard}>
              Copy card link (monthly only)
            </button>
          )}
          {cardMailto && (
            <a role="menuitem" style={item} href={cardMailto}>
              Email the card link
            </a>
          )}
          {inv.subscriptions.map((s) => (
            <a key={s.subscriptionId} role="menuitem" style={item} href={stripeSubUrl(s.subscriptionId, s.livemode)} target="_blank" rel="noopener">
              {inv.subscriptions.length > 1 ? `${s.interval === "month" ? "Monthly" : "Yearly"} subscription` : "Subscription"} in Stripe ↗
            </a>
          ))}
          {inv.source?.path && (
            <a role="menuitem" style={item} href={at(`/api/invoices/${inv.id}/source`)} target="_blank" rel="noopener">
              Source proposal
            </a>
          )}
          {inv.status === "open" && (
            <button role="menuitem" type="button" style={{ ...item, color: "var(--color-amber)" }} onClick={() => onAct("void")}>
              Void
            </button>
          )}
          {inv.status === "void" && (
            <button role="menuitem" type="button" style={item} onClick={() => onAct("unvoid")}>
              Restore (un-void)
            </button>
          )}
          {unpaid && (
            <button role="menuitem" type="button" style={{ ...item, color: "var(--color-danger)" }} onClick={() => onAct("delete")}>
              Delete
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ── Record a check / cash / ACH / other payment ── */

const METHOD_HUE: Record<OfflineMethod, string> = { check: "var(--color-amber)", cash: "var(--color-green)", ach: "var(--color-sky)", other: "var(--color-muted)" };
const METHOD_SHORT: Record<OfflineMethod, string> = { check: "Check", cash: "Cash", ach: "ACH", other: "Other" };
const METHOD_WORD: Record<OfflineMethod, string> = { check: "check", cash: "cash", ach: "ACH payment", other: "payment" };
const REF_LABEL: Record<OfflineMethod, string> = { check: "Check number", cash: "Note (optional)", ach: "Reference (optional)", other: "What was it? (e.g. Zelle)" };

/** Today on Digital Horizon's calendar (Carson City) — the day the server checks "not in the future" against, whatever zone this device is in. */
function dhToday(): string {
  return localYmd(new Date().toISOString());
}

/** One id per submission, so a double-click or a retried request records the payment once. */
function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID().replace(/-/g, "");
  return Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
}

/** "Visa credit ••4242" for the dashboard's payment list. */
function cardLabel(p: InvoicePayment): string {
  const brand = p.brand ? p.brand.charAt(0).toUpperCase() + p.brand.slice(1) : "Card";
  return [brand, p.funding && p.funding !== "unknown" ? p.funding : "", p.last4 ? `••${p.last4}` : ""].filter(Boolean).join(" ");
}

function PaymentPanel({ inv, onClose, onSaved }: { inv: Invoice; onClose: () => void; onSaved: (inv: Invoice, message: string) => void }) {
  const open = inv.status === "open";
  const depositOwed = open && !!inv.deposit && !inv.deposit.paidAt;
  const [method, setMethod] = useState<OfflineMethod>("check");
  // What's due now: a deposit invoice's deposit until it's in, then the balance.
  const [amountText, setAmountText] = useState(() => (inv.dueNow > 0 ? inv.dueNow.toFixed(2) : ""));
  const [date, setDate] = useState(dhToday);
  const [reference, setReference] = useState("");
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  // Opened from a row far down the list (or under the stacked tiles on a phone): bring it into view.
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const amount = parseAmount(amountText);
  const valid = Number.isFinite(amount) && amount > 0;
  const left = valid ? round2(inv.balance - amount) : inv.balance;
  const blocked = !amountText.trim()
    ? "Enter the amount."
    : !valid
      ? "That amount doesn't look right."
      : amount > inv.balance
        ? `That's more than the ${fmtMoney(inv.balance)} still owed.`
        : !date
          ? "Pick the date it was received."
          : date > dhToday()
            ? "The date received can't be in the future."
            : null;
  const effect = blocked
    ? ""
    : left <= 0
      ? `Marks ${inv.number} paid in full.`
      : depositOwed && amount >= inv.dueNow
        ? `Covers the deposit — ${fmtMoney(left)} stays due as the balance.`
        : depositOwed
          ? `Part of the deposit — ${fmtMoney(round2(inv.dueNow - amount))} of it, ${fmtMoney(left)} in all, still due.`
          : `Leaves ${fmtMoney(left)} due.`;

  async function record() {
    if (blocked) return;
    setBusy("record");
    setError(null);
    const r = await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, amount, date, reference, requestId }),
    });
    setBusy(null);
    if (!r.ok || !r.data.invoice) {
      setError(r.data.error || `Couldn't record it (HTTP ${r.status}).`);
      return;
    }
    const after = r.data.invoice;
    haptic("save");
    setAmountText(after.dueNow > 0 ? after.dueNow.toFixed(2) : "");
    setReference("");
    setRequestId(newRequestId());
    onSaved(
      after,
      after.status === "paid"
        ? `${inv.number} is paid in full — ${fmtMoney(amount)} ${METHOD_WORD[method]} recorded.`
        : `${fmtMoney(amount)} ${METHOD_WORD[method]} recorded on ${inv.number} — ${fmtMoney(after.balance)} still due.`
    );
  }

  async function remove(p: InvoicePayment) {
    if (!window.confirm(`Remove the ${fmtMoney(p.amount)} ${offlinePaymentLabel(p)} payment from ${inv.number}? The balance goes back up and it comes off the Customers tab.`)) return;
    setBusy(`rm:${p.paymentIntentId}`);
    setError(null);
    const r = await jsonFetch<{ invoice: Invoice }>(`/api/invoices/${inv.id}/payments/${p.paymentIntentId}`, { method: "DELETE" });
    setBusy(null);
    if (!r.ok || !r.data.invoice) {
      setError(r.data.error || `Couldn't remove it (HTTP ${r.status}).`);
      return;
    }
    const after = r.data.invoice;
    setAmountText(after.dueNow > 0 ? after.dueNow.toFixed(2) : "");
    onSaved(after, `Removed the ${fmtMoney(p.amount)} payment from ${inv.number} — ${fmtMoney(after.balance)} due.`);
  }

  return (
    <section
      ref={ref}
      className="card"
      style={{ padding: 18, display: "grid", gap: 14, boxShadow: `inset 0 2px 0 0 ${tint(HUE, 70)}`, scrollMarginTop: 12 }}
      aria-label={`Payments on ${inv.number}`}
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "baseline" }}>
        <h2 className="card-title" style={{ margin: 0 }}>
          {open ? "Record a payment" : "Payments"} · {inv.number}
        </h2>
        <span style={{ fontSize: 13, color: "var(--color-muted)" }}>{inv.client.name}</span>
      </div>

      <div style={{ display: "flex", gap: "6px 18px", flexWrap: "wrap", fontSize: 14 }}>
        <span>
          Total <strong>{fmtMoney(inv.total)}</strong>
        </span>
        <span>
          Paid <strong>{fmtMoney(inv.paid)}</strong>
        </span>
        <span>
          Balance <strong style={{ color: HUE }}>{fmtMoney(inv.balance)}</strong>
        </span>
        {depositOwed && inv.deposit && (
          <span>
            {inv.deposit.percent}% deposit due now <strong>{fmtMoney(inv.dueNow)}</strong>
          </span>
        )}
        {inv.status !== "open" && <span style={{ color: "var(--color-muted)" }}>{inv.status === "paid" ? "Paid in full" : "Void"}</span>}
      </div>

      {open && (
        <>
          <div role="radiogroup" aria-label="How it was paid" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {OFFLINE_METHODS.map((m) => {
              const on = method === m;
              const hue = METHOD_HUE[m];
              return (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={OFFLINE_METHOD_LABELS[m]}
                  className="btn"
                  onClick={() => setMethod(m)}
                  style={{ flex: "1 1 64px", color: on ? "var(--color-on-primary)" : hue, background: on ? tint(hue, 18) : undefined, borderColor: on ? hue : tint(hue, 45) }}
                >
                  {METHOD_SHORT[m]}
                </button>
              );
            })}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, alignItems: "start" }}>
            <label style={{ display: "grid", gap: 4, minWidth: 0 }}>
              <span className="label">Amount</span>
              <input
                className="input money"
                inputMode="decimal"
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                onBlur={() => valid && setAmountText(amount.toFixed(2))}
                aria-label="Payment amount"
                style={{ textAlign: "right" }}
              />
            </label>
            <label style={{ display: "grid", gap: 4, minWidth: 0 }}>
              <span className="label">Date received</span>
              <input className="input" type="date" value={date} max={dhToday()} onChange={(e) => setDate(e.target.value)} aria-label="Date received" />
            </label>
            <label style={{ display: "grid", gap: 4, minWidth: 0 }}>
              <span className="label">{REF_LABEL[method]}</span>
              <input
                className="input"
                value={reference}
                maxLength={60}
                onChange={(e) => setReference(e.target.value)}
                placeholder={method === "check" ? "e.g. 1042" : ""}
                aria-label={REF_LABEL[method]}
              />
            </label>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {depositOwed && (
              <button type="button" className={`btn${valid && amount === inv.dueNow ? " btn-primary" : ""}`} onClick={() => setAmountText(inv.dueNow.toFixed(2))}>
                Deposit {fmtMoney(inv.dueNow)}
              </button>
            )}
            <button type="button" className={`btn${valid && amount === inv.balance ? " btn-primary" : ""}`} onClick={() => setAmountText(inv.balance.toFixed(2))}>
              Full balance {fmtMoney(inv.balance)}
            </button>
          </div>

          <div style={{ display: "grid", gap: 4, fontSize: 14 }}>
            {effect && <span style={{ fontWeight: 600, color: left <= 0 ? "var(--color-green)" : HUE }}>{effect}</span>}
            <span style={{ fontSize: 13, color: "var(--color-muted)" }}>
              Shows on the invoice link and PDF, and goes on {inv.client.name || "the client"}&rsquo;s Customers tab — don&rsquo;t enter it there too.
            </span>
          </div>
        </>
      )}

      {inv.payments.length > 0 && (
        <div style={{ display: "grid", gap: 6 }}>
          <div className="label">Payments on this invoice</div>
          {inv.payments.map((p) => (
            <div key={p.paymentIntentId} style={{ display: "flex", gap: "4px 10px", alignItems: "center", flexWrap: "wrap", padding: "8px 10px", borderRadius: 12, border: "1px solid var(--color-border)" }}>
              <span style={{ fontSize: 13, color: "var(--color-muted)", whiteSpace: "nowrap" }}>{fmtShortDate(localYmd(p.paidAt))}</span>
              <span style={{ flex: "1 1 160px", minWidth: 0 }}>
                {isCardPayment(p) ? cardLabel(p) : offlinePaymentLabel(p)}
                {p.part ? ` · ${p.part === "deposit" ? "Deposit" : "Balance"}` : ""}
              </span>
              <strong className="money">{fmtMoney(p.amount)}</strong>
              {isCardPayment(p) ? (
                <span style={{ fontSize: 12, color: "var(--color-muted)" }}>card · refunds in Stripe</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void remove(p)}
                  disabled={!!busy}
                  aria-label={`Remove the ${fmtMoney(p.amount)} ${offlinePaymentLabel(p)} payment`}
                  style={{ minHeight: 32, padding: "4px 10px", color: "var(--color-danger)" }}
                >
                  {busy === `rm:${p.paymentIntentId}` ? "Removing…" : "Remove"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" style={{ margin: 0, color: "var(--color-danger)", fontSize: 14 }}>
          {error}
        </p>
      )}

      <div className="draft-actions" style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
        {open && blocked && (
          <span id="payment-blocked" role="status" style={{ marginRight: "auto", alignSelf: "center", fontSize: 13, fontWeight: 600, color: "var(--color-amber)" }}>
            {blocked}
          </span>
        )}
        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy === "record"}>
          Close
        </button>
        {open && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void record()}
            disabled={!!busy || !!blocked}
            aria-describedby={blocked ? "payment-blocked" : undefined}
            style={{ padding: "10px 18px" }}
          >
            {busy === "record" ? "Recording…" : `Record ${valid ? `${fmtMoney(amount)} ` : ""}${METHOD_WORD[method]}`}
          </button>
        )}
      </div>
    </section>
  );
}

function DraftEditor({
  draft,
  setDraft,
  info,
  editing,
  feeMax,
  feeAllCards,
  busy,
  error,
  picks,
  packages,
  onPackagesChanged,
  onSave,
  onCancel,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  info: ParseInfo | null;
  editing: Invoice | null;
  feeMax: number;
  feeAllCards: boolean;
  busy: boolean;
  error: string | null;
  picks: ClientPick[];
  packages: InvoicePackage[] | string | null;
  onPackagesChanged: () => Promise<void>;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [pickOpen, setPickOpen] = useState(false);
  const [pickIndex, setPickIndex] = useState(0);
  const [pkgBusy, setPkgBusy] = useState<string | null>(null);
  const [pkgMsg, setPkgMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const matches = pickOpen ? matchPicks(picks, draft.client.name) : [];
  const sums = draftSums(draft);
  const total = sums.total;
  const split = depositSplit(draftLines(draft), draftDiscount(draft), draft.depositPercent);
  const firsts = firstPeriods(draftLines(draft));
  // The card fee on the first payment: the deposit when there is one.
  const today = split ? split.now : total;
  const fee = cardFee(today, Math.min(draft.cardFeePercent, feeMax));
  const repeats = recurringGroups(draft.lines.map((l) => ({ ...l, recurring: l.recurring ? { interval: l.recurring.interval, amount: parseAmount(l.recurringText) || 0 } : null })));
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  const setClient = (k: keyof Draft["client"], v: string) => set({ client: { ...draft.client, [k]: v } });
  const setLine = (i: number, patch: Partial<EditLine>) => set({ lines: draft.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const totalsMatch = info?.proposal?.totals.initial != null && round2(info.proposal.totals.initial) === sums.subtotal;
  const got = !editing ? draft.received : undefined;
  const gotAmount = got ? receivedAmount(draft) : 0;
  const setGot = (patch: Partial<Received>) => got && set({ received: { ...got, ...patch } });

  function pick(p: ClientPick) {
    set({ client: { ...p.client } });
    setPickOpen(false);
    haptic("tap");
  }

  /** Drop a package's lines in: blank starter lines make way, filled ones stay. Summary + notes fill only if empty. */
  function addPackage(p: InvoicePackage) {
    const stamp = newRequestId().slice(0, 8);
    const kept = draft.lines.filter((l) => l.name.trim() || parseAmount(l.amountText) > 0);
    const added = toEdit(p.lines).map((l, i) => ({ ...l, id: `p${stamp}${i}` }));
    set({ lines: [...kept, ...added], project: draft.project.trim() ? draft.project : p.project, notes: draft.notes.trim() ? draft.notes : p.notes });
    setPkgMsg({ text: `Added ${p.name}.` });
    haptic("tap");
  }

  async function savePackage() {
    const input = draft.lines.filter((l) => l.name.trim());
    if (!input.length) return setPkgMsg({ text: "Add a line with a service name first.", bad: true });
    const name = window.prompt("Name this package (e.g. Website + SEO starter):", "");
    if (!name?.trim()) return;
    setPkgBusy("save");
    const lines = input.map((l) => ({
      ...l,
      amount: parseAmount(l.amountText),
      recurring: l.recurring ? { interval: l.recurring.interval, amount: parseAmount(l.recurringText) } : null,
    }));
    const r = await jsonFetch<{ package: InvoicePackage }>("/api/invoices/packages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), lines, project: draft.project, notes: draft.notes }),
    });
    setPkgBusy(null);
    if (!r.ok) return setPkgMsg({ text: r.data.error || `Couldn't save it (HTTP ${r.status}).`, bad: true });
    setPkgMsg({ text: `Saved “${r.data.package.name}” — it's one click away on every new invoice.` });
    await onPackagesChanged();
  }

  async function removePackage(p: InvoicePackage) {
    if (!window.confirm(`Delete the “${p.name}” package? Invoices already made from it don't change.`)) return;
    setPkgBusy(`rm:${p.id}`);
    const r = await jsonFetch(`/api/invoices/packages/${p.id}`, { method: "DELETE" });
    setPkgBusy(null);
    setPkgMsg(r.ok ? { text: `Deleted ${p.name}.` } : { text: r.data.error || `Couldn't delete it (HTTP ${r.status}).`, bad: true });
    await onPackagesChanged();
  }
  // Why Save is off, said beside the button — never a silently dead button. The deposit rule is the server's (validate.ts).
  const blocked = !draft.client.name.trim()
    ? "Add the client’s name to save."
    : total <= 0
      ? sums.discount > 0
        ? "The discount covers the whole invoice — lower or clear it to save."
        : "Add a line with an amount to save."
      : draft.depositPercent && !split
        ? "Untick the 50% deposit — there are no one-time items to split."
        : got && !(gotAmount > 0)
          ? "Payment received: enter the amount, or untick it."
          : got && gotAmount > total
            ? `Payment received: it can't be more than the ${fmtMoney(total)} total.`
            : got && (!got.date || got.date > dhToday())
              ? "Payment received: pick the day it came in (not in the future)."
              : null;

  return (
    <section className="card" style={{ padding: 18, display: "grid", gap: 14, boxShadow: `inset 0 2px 0 0 ${tint(HUE, 70)}` }} aria-label="Invoice draft">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "baseline" }}>
        <h2 className="card-title" style={{ margin: 0 }}>
          {editing ? `Edit ${editing.number}` : "Review the invoice"}
        </h2>
        {draft.source && (
          <span style={{ fontSize: 13, color: "var(--color-muted)" }}>
            From {draft.source.fileName}
            {draft.source.proposalDate ? ` · proposal dated ${draft.source.proposalDate}` : ""}
          </span>
        )}
      </div>

      {info && (
        <div style={{ display: "grid", gap: 6, fontSize: 14 }}>
          {info.ok ? (
            <span style={{ color: "var(--color-green)" }}>
              ✓ Read {info.proposal?.services ?? draft.lines.length} services
              {info.proposal?.totals.initial != null ? ` · proposal initial investment ${fmtMoney(info.proposal.totals.initial)}` : ""}
              {totalsMatch ? " · matches this draft" : ""}
            </span>
          ) : (
            <span style={{ color: "var(--color-amber)" }}>{info.reason} Fill the invoice in by hand below — the PDF is still attached.</span>
          )}
          {info.match && (
            <span style={{ color: "var(--color-sky)" }}>
              Found “{info.match.label}” in {info.match.kind === "customer" ? "Customers" : "the CRM"} — contact details filled in.
            </span>
          )}
          {info.warnings.map((w, i) => (
            <span key={i} style={{ color: "var(--color-amber)" }}>
              ⚠ {w}
            </span>
          ))}
        </div>
      )}

      <div>
        <div className="label" style={{ marginBottom: 6 }}>
          Bill to
        </div>
        <div className="fields">
          <div style={{ position: "relative", minWidth: 0 }}>
            <input
              className="input"
              placeholder="Client name — type to search Customers + CRM"
              value={draft.client.name}
              onChange={(e) => {
                setClient("name", e.target.value);
                setPickOpen(true);
                setPickIndex(0);
              }}
              onFocus={() => setPickOpen(true)}
              onBlur={() => window.setTimeout(() => setPickOpen(false), 150)}
              onKeyDown={(e) => {
                if (!matches.length) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setPickIndex((i) => (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  pick(matches[Math.min(pickIndex, matches.length - 1)]);
                } else if (e.key === "Escape") setPickOpen(false);
              }}
              role="combobox"
              aria-expanded={matches.length > 0}
              aria-controls="client-picks"
              aria-autocomplete="list"
              aria-label="Client name"
              autoComplete="off"
              style={{ width: "100%" }}
            />
            {matches.length > 0 && (
              <div
                id="client-picks"
                role="listbox"
                className="card"
                style={{ position: "absolute", zIndex: 30, top: "calc(100% + 4px)", left: 0, width: "max(100%, min(380px, 86vw))", padding: 4, display: "grid", gap: 2, maxHeight: 320, overflowY: "auto", boxShadow: "0 12px 32px rgba(0,0,0,.28)" }}
              >
                {matches.map((m, i) => (
                  <button
                    key={m.key}
                    type="button"
                    role="option"
                    aria-selected={i === pickIndex}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(m)}
                    onMouseEnter={() => setPickIndex(i)}
                    style={{
                      display: "grid",
                      gap: 2,
                      textAlign: "left",
                      padding: "8px 10px",
                      borderRadius: 10,
                      border: 0,
                      cursor: "pointer",
                      color: "inherit",
                      font: "inherit",
                      background: i === pickIndex ? tint(HUE, 14) : "transparent",
                    }}
                  >
                    <span style={{ display: "flex", gap: 8, alignItems: "baseline", minWidth: 0 }}>
                      <strong style={ellipsis}>{m.label}</strong>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: m.kind === "customer" ? "var(--color-green)" : "var(--color-sky)", flexShrink: 0 }}>
                        {m.kind === "customer" ? "Customer" : "CRM lead"}
                      </span>
                    </span>
                    {m.sub && <span style={{ ...ellipsis, fontSize: 12, color: "var(--color-muted)" }}>{m.sub}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <input className="input" type="email" placeholder="Client email (for the receipt)" value={draft.client.email} onChange={(e) => setClient("email", e.target.value)} aria-label="Client email" />
          <input className="input" type="tel" placeholder="Phone" value={draft.client.phone} onChange={(e) => setClient("phone", e.target.value)} aria-label="Client phone" />
          <input className="input" placeholder="Address" value={draft.client.address} onChange={(e) => setClient("address", e.target.value)} aria-label="Client address" />
        </div>
      </div>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "grid", gap: 4 }}>
          <span className="label">Issue date</span>
          <input className="input" type="date" value={draft.issueDate} onChange={(e) => set({ issueDate: e.target.value })} />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span className="label">Due date</span>
          <input className="input" type="date" value={draft.dueDate} onChange={(e) => set({ dueDate: e.target.value })} />
        </label>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {[
            { l: "On receipt", v: "" },
            { l: "Net 15", v: addDays(draft.issueDate || localToday(), 15) },
            { l: "Net 30", v: addDays(draft.issueDate || localToday(), 30) },
          ].map((o) => (
            <button key={o.l} type="button" className={`btn${draft.dueDate === o.v ? " btn-primary" : ""}`} onClick={() => set({ dueDate: o.v })} aria-pressed={draft.dueDate === o.v}>
              {o.l}
            </button>
          ))}
        </div>
      </div>

      <label style={{ display: "grid", gap: 4 }}>
        <span className="label">Project summary (shown on the invoice)</span>
        <textarea className="input" style={{ minHeight: 70, resize: "vertical" }} value={draft.project} onChange={(e) => set({ project: e.target.value })} />
      </label>

      <div style={{ display: "grid", gap: 6 }} aria-label="Saved packages">
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <span className="label" style={{ marginRight: 4 }}>
            Packages
          </span>
          {packages === null && <span style={{ fontSize: 13, color: "var(--color-muted)" }}>Loading…</span>}
          {typeof packages === "string" && <span style={{ fontSize: 13, color: "var(--color-danger)" }}>Couldn&rsquo;t load packages · {packages}</span>}
          {Array.isArray(packages) && packages.length === 0 && <span style={{ fontSize: 13, color: "var(--color-muted)" }}>None saved yet — build the lines once, then save them as a package.</span>}
          {Array.isArray(packages) &&
            packages.map((p) => {
              // "$2,495.00 + $129.00/mo": the one-time price, then the repeat prices (not the first-period total).
              const once = round2(p.lines.filter((l) => !l.recurring || !(l.recurring.amount > 0)).reduce((s, l) => s + l.amount, 0));
              const reps = recurringGroups(p.lines);
              return (
                <span key={p.id} style={{ display: "inline-flex", alignItems: "stretch", borderRadius: 999, border: `1px solid ${tint(HUE, 45)}`, background: tint(HUE, 8), overflow: "hidden" }}>
                  <button
                    type="button"
                    onClick={() => addPackage(p)}
                    title={p.lines.map((l) => `${l.name} — ${fmtMoney(l.amount)}${l.recurring ? ` then ${fmtMoney(l.recurring.amount)}/${PER[l.recurring.interval]}` : ""}`).join("\n")}
                    style={{ border: 0, background: "transparent", color: "inherit", font: "inherit", fontSize: 13, padding: "6px 4px 6px 12px", cursor: "pointer" }}
                  >
                    <strong>+ {p.name}</strong>{" "}
                    <span style={{ color: "var(--color-muted)" }}>
                      {fmtMoney(once)}
                      {reps.map((g) => ` + ${fmtMoney(g.amount)}/${PER[g.interval]}`).join("")}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void removePackage(p)}
                    disabled={pkgBusy === `rm:${p.id}`}
                    aria-label={`Delete package ${p.name}`}
                    style={{ border: 0, background: "transparent", color: "var(--color-muted)", font: "inherit", padding: "0 10px 0 6px", cursor: "pointer" }}
                  >
                    ×
                  </button>
                </span>
              );
            })}
          <button type="button" className="btn btn-ghost" onClick={() => void savePackage()} disabled={pkgBusy === "save"} style={{ minHeight: 32, padding: "4px 10px", fontSize: 13 }}>
            {pkgBusy === "save" ? "Saving…" : "Save these lines as a package"}
          </button>
        </div>
        {pkgMsg && (
          <span role="status" style={{ fontSize: 13, color: pkgMsg.bad ? "var(--color-danger)" : "var(--color-accent)" }}>
            {pkgMsg.text}
          </span>
        )}
      </div>

      <div>
        <div className="label" style={{ marginBottom: 6 }}>
          Line items
        </div>
        <div style={{ display: "grid", gap: 8 }}>
          {draft.lines.map((l, i) => (
            <div key={l.id + i} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 120px 130px 36px", gap: 8, alignItems: "start", padding: 10, borderRadius: 12, border: "1px solid var(--color-border)" }} className="draft-line">
              <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
                <input className="input" placeholder="Service" value={l.name} onChange={(e) => setLine(i, { name: e.target.value })} aria-label={`Line ${i + 1} service`} style={{ fontWeight: 600 }} />
                <input className="input" placeholder="Description (optional)" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} aria-label={`Line ${i + 1} description`} style={{ fontSize: 14 }} />
                {(l.note || l.recurring) && (
                  <input className="input" placeholder="Note" value={l.note} onChange={(e) => setLine(i, { note: e.target.value })} aria-label={`Line ${i + 1} note`} style={{ fontSize: 13 }} />
                )}
              </div>
              <div style={{ display: "grid", gap: 6 }}>
                <input className="input" placeholder="Type" value={l.type} onChange={(e) => setLine(i, { type: e.target.value })} aria-label={`Line ${i + 1} type`} />
                <select
                  className="input"
                  value={l.recurring?.interval ?? ""}
                  onChange={(e) => {
                    const interval = (e.target.value || null) as RecurringInterval | null;
                    const priceText = l.recurringText || (parseAmount(l.amountText) > 0 ? l.amountText : "");
                    setLine(i, {
                      recurring: interval ? { interval, amount: parseAmount(priceText) || 0 } : null,
                      recurringText: interval ? priceText : "",
                      note: syncNote(l, interval, priceText),
                    });
                  }}
                  aria-label={`Line ${i + 1} billing`}
                  title="Repeating lines start a subscription on the client's card when they pay"
                  style={{ fontSize: 13, padding: "6px 8px" }}
                >
                  <option value="">One-time</option>
                  <option value="month">Monthly</option>
                  <option value="year">Yearly</option>
                </select>
              </div>
              <div style={{ display: "grid", gap: 4 }}>
                <input
                  className="input money"
                  inputMode="decimal"
                  value={l.amountText}
                  onChange={(e) => setLine(i, { amountText: e.target.value })}
                  onBlur={() => {
                    const n = parseAmount(l.amountText);
                    if (Number.isFinite(n)) setLine(i, { amountText: n.toFixed(2) });
                  }}
                  aria-label={`Line ${i + 1} amount`}
                  style={{ textAlign: "right" }}
                />
                {parseAmount(l.amountText) === 0 && <span style={{ fontSize: 12, color: "var(--color-muted)", textAlign: "right" }}>shows “{l.zeroLabel || "Included"}”</span>}
                {l.recurring && (
                  <label className="draft-then" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4, fontSize: 12, color: "var(--color-muted)" }}>
                    then $
                    <input
                      className="input money"
                      inputMode="decimal"
                      value={l.recurringText}
                      onChange={(e) => setLine(i, { recurringText: e.target.value, note: syncNote(l, l.recurring?.interval ?? null, e.target.value) })}
                      onBlur={() => {
                        const n = parseAmount(l.recurringText);
                        if (Number.isFinite(n) && n > 0) setLine(i, { recurringText: n.toFixed(2) });
                      }}
                      aria-label={`Line ${i + 1} price per ${l.recurring.interval}`}
                      style={{ width: 76, textAlign: "right", fontSize: 13, padding: "4px 6px", minHeight: 0 }}
                    />
                    /{PER[l.recurring.interval]}
                  </label>
                )}
              </div>
              <button type="button" className="btn btn-ghost" aria-label={`Remove line ${i + 1}`} onClick={() => set({ lines: draft.lines.filter((_, j) => j !== i) })} style={{ minHeight: 36, padding: 0 }}>
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn"
            style={{ justifySelf: "start" }}
            onClick={() => set({ lines: [...draft.lines, { id: `l${Date.now().toString(36)}`, name: "", description: "", type: "One-Time", recurring: null, amount: 0, zeroLabel: "", note: "", amountText: "", recurringText: "" }] })}
          >
            + Add line
          </button>
        </div>
      </div>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between" }}>
        <div style={{ display: "grid", gap: 4 }} className="draft-discount">
          <span className="label" id="discount-label">
            Discount
          </span>
          <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <input
              className="input"
              inputMode="decimal"
              placeholder="0"
              value={draft.discountText}
              onChange={(e) => set({ discountText: e.target.value })}
              onBlur={() => {
                const v = parseAmount(draft.discountText.replace(/%/g, ""));
                if (Number.isFinite(v)) set({ discountText: v > 0 ? String(v) : "" });
              }}
              style={{ width: 90 }}
              aria-labelledby="discount-label"
            />
            <span role="group" aria-label="Discount in percent or dollars" style={{ display: "inline-flex", gap: 4 }}>
              {(["percent", "amount"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`btn${draft.discountKind === k ? " btn-primary" : ""}`}
                  aria-pressed={draft.discountKind === k}
                  aria-label={k === "percent" ? "Percent off" : "Dollars off"}
                  onClick={() => set({ discountKind: k })}
                  style={{ minHeight: 36, minWidth: 40, padding: "6px 10px" }}
                >
                  {k === "percent" ? "%" : "$"}
                </button>
              ))}
            </span>
            <span style={{ fontSize: 14, color: "var(--color-muted)" }}>
              {sums.discount > 0 ? `−${fmtMoney(sums.discount)} off today’s total` : "Optional · this invoice only, not the monthly price"}
            </span>
          </span>
        </div>
        <label style={{ display: "grid", gap: 4 }}>
          <span className="label">Card fee</span>
          <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              className="input"
              type="number"
              min={0}
              max={feeMax}
              step={0.1}
              value={Math.min(draft.cardFeePercent, feeMax)}
              disabled={feeMax <= 0}
              onChange={(e) => set({ cardFeePercent: Math.min(feeMax, Math.max(0, Number(e.target.value) || 0)) })}
              style={{ width: 90 }}
              aria-label="Card fee percent"
            />
            <span style={{ fontSize: 14, color: "var(--color-muted)" }}>
              {feeMax > 0
                ? `% · ${feeAllCards ? "every card, debit too" : "credit cards only, never debit/prepaid"} · max ${feeMax}%`
                : "% · off until the 30-day Stripe surcharge notice has run (INVOICE_CARD_FEE_PERCENT)"}
            </span>
          </span>
        </label>
        <div style={{ display: "grid", gap: 4 }} className="draft-deposit">
          <span className="label">Payment</span>
          <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 40, fontSize: 14, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={!!draft.depositPercent}
              onChange={(e) => set({ depositPercent: e.target.checked ? 50 : undefined })}
              style={{ width: 18, height: 18, margin: 0, accentColor: HUE }}
            />
            50% deposit
          </label>
          <span style={{ fontSize: 12, color: draft.depositPercent && !split ? "var(--color-amber)" : "var(--color-muted)", maxWidth: 260 }}>
            {!draft.depositPercent
              ? "Half the one-time items now, the rest later"
              : split
                ? `Now ${fmtMoney(split.now)}${firsts.length ? ` (incl. first ${firsts.join(" and ")})` : ""} · later ${fmtMoney(split.later)}`
                : "No one-time items to split"}
          </span>
        </div>
        {/* marginLeft auto: stays on the right when the row wraps */}
        <div style={{ textAlign: "right", marginLeft: "auto" }}>
          <div className="label">Invoice total</div>
          <div className="total" style={{ color: HUE }}>
            {fmtMoney(total)}
          </div>
          {sums.discount > 0 && (
            <div style={{ fontSize: 13, color: "var(--color-muted)" }}>
              {fmtMoney(sums.subtotal)} − {fmtMoney(sums.discount)} discount
            </div>
          )}
          {split && (
            <div style={{ fontSize: 13, color: "var(--color-muted)" }}>
              {fmtMoney(split.now)} deposit now · {fmtMoney(split.later)} later
            </div>
          )}
          {fee > 0 && (
            <div style={{ fontSize: 13, color: "var(--color-muted)" }}>
              {feeAllCards ? "By card" : "Credit card"}
              {split ? " today" : ""}: {fmtMoney(today + fee)} (incl. {fmtMoney(fee)} card fee)
            </div>
          )}
          {repeats.length > 0 && (
            <div style={{ fontSize: 13, color: "var(--color-muted)", maxWidth: 320, marginLeft: "auto" }}>
              Then {repeats.map((g) => `${fmtMoney(g.amount)}/${PER[g.interval]}`).join(" + ")} — a Stripe subscription on the client&rsquo;s card starts when they pay{split ? " the deposit" : ""}.
            </div>
          )}
          {repeats.length > 0 && !draft.client.email.trim() && (
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--color-amber)", maxWidth: 320, marginLeft: "auto" }}>
              Add the client&rsquo;s email — Stripe sends their receipts and renewal notices there.
            </div>
          )}
        </div>
      </div>

      {!editing && (
        <div style={{ display: "grid", gap: 8, padding: 12, borderRadius: 12, border: `1px solid ${got ? tint("var(--color-green)", 45) : "var(--color-border)"}`, background: got ? tint("var(--color-green)", 5) : undefined }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={!!got}
              onChange={(e) => set({ received: e.target.checked ? { method: "other", amountText: "", date: dhToday(), reference: "" } : undefined })}
              style={{ width: 18, height: 18, margin: 0, accentColor: "var(--color-green)" }}
            />
            Payment already received (Zelle, check, cash…)
          </label>
          {got && (
            <>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
                <label style={{ display: "grid", gap: 4 }}>
                  <span className="label">How</span>
                  <select className="input" value={got.method} onChange={(e) => setGot({ method: e.target.value as OfflineMethod })} style={{ minWidth: 150 }}>
                    {OFFLINE_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {OFFLINE_METHOD_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: "grid", gap: 4, flex: "1 1 180px" }}>
                  <span className="label">{REF_LABEL[got.method]}</span>
                  <input className="input" value={got.reference} maxLength={60} placeholder={got.method === "other" ? "Zelle" : ""} onChange={(e) => setGot({ reference: e.target.value })} />
                </label>
                <label style={{ display: "grid", gap: 4 }}>
                  <span className="label">Amount</span>
                  <input
                    className="input money"
                    inputMode="decimal"
                    value={got.amountText}
                    placeholder={gotAmount > 0 && !got.amountText ? gotAmount.toFixed(2) : "0.00"}
                    onChange={(e) => setGot({ amountText: e.target.value })}
                    onBlur={() => {
                      const n = parseAmount(got.amountText);
                      if (got.amountText.trim() && Number.isFinite(n)) setGot({ amountText: n.toFixed(2) });
                    }}
                    style={{ width: 120, textAlign: "right" }}
                    aria-label="Amount received"
                  />
                </label>
                <label style={{ display: "grid", gap: 4 }}>
                  <span className="label">Date received</span>
                  <input className="input" type="date" value={got.date} max={dhToday()} onChange={(e) => setGot({ date: e.target.value })} />
                </label>
              </div>
              <span style={{ fontSize: 13, color: "var(--color-muted)" }}>
                {!got.amountText.trim() ? `Blank = what's due now (${fmtMoney(gotAmount)}). ` : ""}
                {gotAmount > 0 && gotAmount <= total
                  ? gotAmount >= total
                    ? "Creates the invoice already paid in full."
                    : split && gotAmount >= split.now
                      ? `Covers the deposit — ${fmtMoney(round2(total - gotAmount))} stays due on the link.`
                      : `${fmtMoney(round2(total - gotAmount))} stays due on the link.`
                  : ""}
              </span>
              {repeats.length > 0 && (
                <span style={{ fontSize: 13, fontWeight: 600, color: "var(--color-amber)" }}>
                  No card gets saved this way, so the {repeats.map((g) => `${fmtMoney(g.amount)}/${PER[g.interval]}`).join(" + ")} won&rsquo;t bill on its own. Once it&rsquo;s created, send the client the card link from its row.
                </span>
              )}
            </>
          )}
        </div>
      )}

      <label style={{ display: "grid", gap: 4 }}>
        <span className="label">Notes (shown on the invoice)</span>
        <textarea className="input" style={{ minHeight: 56, resize: "vertical" }} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
      </label>

      {error && (
        <p role="alert" style={{ margin: 0, color: "var(--color-danger)", fontSize: 14 }}>
          {error}
        </p>
      )}

      <div className="draft-actions" style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
        {blocked && (
          <span id="draft-blocked" role="status" style={{ marginRight: "auto", alignSelf: "center", fontSize: 13, fontWeight: 600, color: "var(--color-amber)" }}>
            {blocked}
          </span>
        )}
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
          {editing ? "Cancel" : "Discard"}
        </button>
        <button type="button" className="btn btn-primary" onClick={onSave} disabled={busy || !!blocked} aria-describedby={blocked ? "draft-blocked" : undefined} style={{ padding: "10px 18px" }}>
          {busy ? "Saving…" : editing ? "Save changes" : "Create live invoice"}
        </button>
      </div>
    </section>
  );
}
