/**
 * Invoice model shared by the dashboard (Invoices tab), the public live-invoice page
 * (/i/<id>), the PDF renderer and the Stripe payment flow.
 *
 * Money is in dollars with two decimals everywhere in this module; convert to cents
 * only at the Stripe boundary (`toCents`). Every derived figure goes through `round2`
 * so a total never drifts by a floating-point cent.
 */

export type RecurringInterval = "month" | "year";

export interface InvoiceLine {
  id: string;
  name: string;
  /** Italic subtitle from the proposal; may be "". */
  description: string;
  /** The proposal's TYPE column as printed ("One-Time", "Monthly", "Setup", …). Display only. */
  type: string;
  /** Set when the service repeats; this invoice bills its first period (`amount`). */
  recurring: null | { interval: RecurringInterval; amount: number };
  /** Dollars billed on this invoice for the line. 0 → print `zeroLabel` instead of $0.00. */
  amount: number;
  /** "FREE" or "Included" for zero-priced lines; "" otherwise. */
  zeroLabel: string;
  /** Small print under the name, e.g. "First month · then $94.99/mo". May be "". */
  note: string;
}

/**
 * A discount on this invoice's total: a percent of the lines, or a dollar amount. It lowers
 * what's paid today (and so the card fee); later subscription charges use each line's own
 * recurring price.
 */
export interface InvoiceDiscount {
  kind: "percent" | "amount";
  /** Percent (0–100) or dollars. */
  value: number;
}

export interface InvoiceParty {
  name: string;
  email: string;
  phone: string;
  address: string;
}

/** One immutable version of an invoice as saved (a new version is written on every edit). */
export interface InvoiceDoc {
  /** Public, unguessable id — it is also the share-link token (/i/<id>). */
  id: string;
  /** Human number, e.g. "DH-1001". */
  number: string;
  version: number;
  voided: boolean;
  /** Local "YYYY-MM-DD". */
  issueDate: string;
  /** Local "YYYY-MM-DD", or "" for due on receipt. */
  dueDate: string;
  client: InvoiceParty;
  /** One-paragraph scope (the proposal summary). May be "". */
  project: string;
  lines: InvoiceLine[];
  /** Optional discount, applied to the sum of the lines. */
  discount?: InvoiceDiscount;
  /**
   * Deposit invoice (the dashboard's "50% deposit" box): the first payment is this percent of
   * the one-time lines plus every recurring line's first period; the rest is paid later.
   */
  depositPercent?: number;
  /** What's owed: the sum of the lines, less any discount. */
  total: number;
  /**
   * Surcharge added at payment time when the customer pays with a CREDIT card
   * (never debit/prepaid — card-network rules). 0 = no fee.
   */
  cardFeePercent: number;
  /** Free-form note printed near the totals (e.g. what continues monthly). May be "". */
  notes: string;
  /** The proposal this invoice was generated from, when there was one. */
  source?: {
    fileName: string;
    /** Storage pathname of the uploaded proposal PDF (never exposed publicly). */
    path: string;
    /** As printed on the proposal, e.g. "September 18, 2026". */
    proposalDate: string;
  };
  /**
   * Set when the client made this invoice themselves by approving a live quote
   * (/quote/<id>). Paying it emails Brandon the paid invoice (see lib/invoice/notify.ts).
   */
  quote?: InvoiceQuoteRef;
  createdAt: string;
  updatedAt: string;
}

/** The live quote an invoice came from, and who approved it there. */
export interface InvoiceQuoteRef {
  /** The quote's id (its link is /quote/<id>). */
  id: string;
  /** The name the client typed when approving. */
  approvedBy: string;
  approvedAt: string;
}

/** Payments Brandon keys in by hand: they arrive outside Stripe, so they carry no card fee. */
export const OFFLINE_METHODS = ["check", "cash", "ach", "other"] as const;
export type OfflineMethod = (typeof OFFLINE_METHODS)[number];
export const OFFLINE_METHOD_LABELS: Record<OfflineMethod, string> = { check: "Check", cash: "Cash", ach: "ACH / bank transfer", other: "Other" };

/**
 * A payment on an invoice, written once and never edited: a card payment (one per
 * PaymentIntent), or a check / cash / ACH / other payment recorded in the dashboard.
 */
export interface InvoicePayment {
  /** Unique per payment: the Stripe PaymentIntent id for a card payment, `off_…` for one recorded by hand. */
  paymentIntentId: string;
  /** Absent on card payments; set on payments recorded by hand. */
  method?: "card" | OfflineMethod;
  /** Recorded payments: check number, ACH reference, or what "other" was (shown on the invoice). */
  reference?: string;
  /** Recorded payments: when Brandon keyed it in (`paidAt` is the date it was received). */
  recordedAt?: string;
  chargeId?: string;
  /** Dollars actually charged, card fee included. */
  amount: number;
  /** The surcharge portion of `amount` (0 for debit / prepaid cards). */
  fee: number;
  brand?: string;
  last4?: string;
  /** "credit" | "debit" | "prepaid" | "unknown" */
  funding?: string;
  paidAt: string;
  receiptUrl?: string;
  livemode?: boolean;
  /** Stripe customer the card was saved to (invoices with monthly/yearly lines). */
  customerId?: string;
  /** Deposit invoices: which of the two payments this was. */
  part?: "deposit" | "balance";
}

/**
 * The Stripe subscription that bills an invoice's recurring lines after the first period
 * (the first period is on the invoice itself). Written once when it's created, never edited;
 * Stripe is the source of truth for its later status.
 */
export interface InvoiceSubscription {
  subscriptionId: string;
  customerId: string;
  interval: RecurringInterval;
  /** Dollars per period, all of this interval's lines together. */
  amount: number;
  /** When Stripe first charges the saved card (ISO). */
  startsAt: string;
  createdAt: string;
  livemode?: boolean;
  /** The card it bills, when the client added one just for it (the monthly card link). */
  card?: { brand: string; last4: string };
}

export type InvoiceStatus = "open" | "paid" | "void";

/** A deposit invoice's two payments, in dollars before any card fee. */
export interface InvoiceDeposit {
  percent: number;
  /** The first payment: the deposit share of the one-time lines + recurring first periods. */
  now: number;
  /** The rest of the one-time lines, paid later on the same link. */
  later: number;
  /** When the deposit was paid in full. */
  paidAt?: string;
}

/** An invoice as served: latest version + its payments + derived balance. */
export interface Invoice extends InvoiceDoc {
  payments: InvoicePayment[];
  subscriptions: InvoiceSubscription[];
  /** Applied to the invoice balance (payments minus card fees). */
  paid: number;
  balance: number;
  /** What the next card payment covers: a deposit invoice's deposit until it's in, else the balance. 0 unless open. */
  dueNow: number;
  deposit?: InvoiceDeposit;
  status: InvoiceStatus;
  /** When the balance reached zero. */
  paidAt?: string;
}

/** Stripe's card minimum in USD. */
export const MIN_CHARGE = 0.5;

export function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function toCents(dollars: number): number {
  return Math.round(round2(dollars) * 100);
}

export function sumLines(lines: Pick<InvoiceLine, "amount">[]): number {
  return round2(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));
}

/** Lines → their sum, the discount in dollars (never more than the sum), and the total due. */
export function invoiceTotals(lines: Pick<InvoiceLine, "amount">[], discount?: InvoiceDiscount | null): { subtotal: number; discount: number; total: number } {
  const subtotal = sumLines(lines);
  let off = 0;
  if (discount && discount.value > 0 && subtotal > 0) {
    off = discount.kind === "percent" ? round2((subtotal * Math.min(discount.value, 100)) / 100) : Math.min(round2(discount.value), subtotal);
  }
  return { subtotal, discount: off, total: round2(Math.max(subtotal - off, 0)) };
}

/** A line that keeps billing after this invoice (a zero repeat price never does). */
function recurs(l: Pick<InvoiceLine, "recurring">): boolean {
  return !!l.recurring && l.recurring.amount > 0;
}

/**
 * A deposit invoice's two payments: `percent` of the one-time lines plus every recurring
 * line's first period now, the rest of the one-time lines later. A discount comes off both
 * in proportion, so 10% off still leaves exactly half the one-time price for later.
 * Null when there's no deposit or nothing one-time to split.
 */
export function depositSplit(
  lines: Pick<InvoiceLine, "amount" | "recurring">[],
  discount: InvoiceDiscount | null | undefined,
  percent: number | null | undefined
): { now: number; later: number } | null {
  if (!percent || !(percent > 0 && percent < 100)) return null;
  const { subtotal, discount: off, total } = invoiceTotals(lines, discount);
  const oneTime = sumLines(lines.filter((l) => !recurs(l)));
  if (!(oneTime > 0) || !(subtotal > 0)) return null;
  const later = round2((oneTime * (1 - off / subtotal) * (100 - percent)) / 100);
  return { now: round2(total - later), later };
}

/** The repeating intervals whose first period is billed on this invoice (a free first month isn't). */
export function firstPeriods(lines: Pick<InvoiceLine, "amount" | "recurring">[]): RecurringInterval[] {
  return (["month", "year"] as const).filter((i) => sumLines(lines.filter((l) => recurs(l) && l.recurring?.interval === i)) > 0);
}

/** "50% deposit on the one-time items, plus the first month. The other $1,200.00 is due later." */
export function depositWording(d: Pick<InvoiceDeposit, "percent" | "later">, lines: InvoiceLine[]): string {
  const firsts = firstPeriods(lines).map((i) => `first ${i}`);
  return `${round2(d.percent)}% deposit on the one-time items${firsts.length ? `, plus the ${firsts.join(" and ")}` : ""}. The other ${fmtMoney(d.later)} is due later.`;
}

/** Which payment a deposit invoice is waiting for: its deposit, then the balance. "" for other invoices. */
export type PaymentPart = "deposit" | "balance" | "";
export function paymentPart(inv: Pick<Invoice, "deposit">): PaymentPart {
  return inv.deposit ? (inv.deposit.paidAt ? "balance" : "deposit") : "";
}

/** A card payment (taken through Stripe), as opposed to one recorded by hand. */
export function isCardPayment(p: Pick<InvoicePayment, "method">): boolean {
  return !p.method || p.method === "card";
}

/** "Check #1042", "Cash", "ACH / bank transfer · 88812", "Other · Zelle" — a payment recorded by hand. */
export function offlinePaymentLabel(p: Pick<InvoicePayment, "method" | "reference">): string {
  const method: OfflineMethod = p.method && p.method !== "card" ? p.method : "other";
  const ref = (p.reference ?? "").trim();
  if (method === "check") return ref ? `Check #${ref.replace(/^(?:no\.?|#)\s*/i, "")}` : "Check";
  return ref ? `${OFFLINE_METHOD_LABELS[method]} · ${ref}` : OFFLINE_METHOD_LABELS[method];
}

/** "Discount (10%)" or "Discount". */
export function discountLabel(d: InvoiceDiscount): string {
  return d.kind === "percent" ? `Discount (${round2(d.value)}%)` : "Discount";
}

/** "$2,494.99" — always two decimals, US grouping. */
export function fmtMoney(n: number): string {
  const v = round2(n);
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The fee a CREDIT card adds on top of `base` at `percent` (3 → 3%). */
export function cardFee(base: number, percent: number): number {
  if (!(percent > 0) || !(base > 0)) return 0;
  return round2((base * percent) / 100);
}

/** Only credit cards carry the surcharge; debit, prepaid and unknown never do. */
export function feeAppliesTo(funding: string | null | undefined): boolean {
  return funding === "credit";
}

export interface CardFeeWording {
  /** Line under the amount in the pay box. */
  hint: string;
  /** The fee line in the pay box's review step. */
  label: string;
  /** The invoice page's note, given this invoice's fee in dollars. */
  note: (fee: string) => string;
  /** PDF pay-box clauses (it breaks between them when one line is too narrow). */
  pdf: (fee: string) => string[];
}

/**
 * What the page, pay box and PDF say about the card fee. `allCards` = every card pays it,
 * debit too; otherwise credit cards only. "Not more than our cost" is only claimed at or
 * under 2.9% (DH's Stripe cost is 2.9% + 30¢).
 */
export function cardFeeWording(percent: number, allCards: boolean): CardFeeWording {
  const p = `${round2(percent)}%`;
  if (allCards) {
    return {
      hint: `Card payments add a ${p} card processing fee.`,
      label: `Card processing fee (${p})`,
      note: (fee) => `Paying by card adds a ${p} card processing fee (${fee}). You’ll see the exact total before you confirm.`,
      pdf: (fee) => [`Card payments add a ${p} processing fee (${fee}).`],
    };
  }
  if (percent <= 2.9) {
    return {
      hint: `Credit cards add our ${p} surcharge (not more than our cost). Debit and prepaid cards pay none.`,
      label: `Credit card surcharge (${p})`,
      note: (fee) =>
        `Paying by credit card adds our ${p} credit card surcharge (${fee}), which is not more than our cost of accepting credit cards. Debit and prepaid cards pay no surcharge. You’ll see the exact total before you confirm.`,
      pdf: (fee) => [`Credit cards add our ${p} surcharge (${fee}), not more than our cost;`, "debit and prepaid cards pay none."],
    };
  }
  return {
    hint: `Credit cards add a ${p} card processing fee. Debit and prepaid cards pay none.`,
    label: `Credit card fee (${p})`,
    note: (fee) => `Paying by credit card adds a ${p} card processing fee (${fee}). Debit and prepaid cards pay no fee. You’ll see the exact total before you confirm.`,
    pdf: (fee) => [`Paying by credit card adds a ${p} card fee (${fee});`, "debit and prepaid cards pay none."],
  };
}

export interface RecurringGroup {
  interval: RecurringInterval;
  /** Dollars per period for these lines together. */
  amount: number;
  lines: InvoiceLine[];
}

/**
 * The lines that keep billing after this invoice, one group per interval (a Stripe
 * subscription can't mix monthly and yearly prices). Zero-priced lines never recur.
 */
export function recurringGroups(lines: InvoiceLine[]): RecurringGroup[] {
  const out: RecurringGroup[] = [];
  for (const interval of ["month", "year"] as const) {
    const ls = lines.filter((l) => l.recurring?.interval === interval && l.recurring.amount > 0);
    if (ls.length) out.push({ interval, amount: round2(ls.reduce((s, l) => s + (l.recurring?.amount ?? 0), 0)), lines: ls });
  }
  return out;
}

/**
 * The payment that covers the recurring lines' first period saves the card for the
 * subscription: the invoice's first payment (a deposit invoice's deposit). A later balance
 * payment doesn't — the subscription already has its card. A check / cash / ACH payment
 * recorded by hand counts as that first payment: it saves no card, so the monthly billing
 * then has to be set up separately (the dashboard says so).
 */
export function savesCard(inv: Pick<Invoice, "lines" | "payments">): boolean {
  return recurringGroups(inv.lines).length > 0 && inv.payments.length === 0;
}

/** The first period is paid for — in full, or a deposit invoice's deposit — so billing should start. */
export function subscriptionsDue(inv: Pick<Invoice, "status" | "deposit">): boolean {
  return inv.status === "paid" || (inv.status === "open" && !!inv.deposit?.paidAt);
}

/**
 * One billing period after `from`, same time of day. A month-end date clamps to the
 * shorter month (Jan 31 → Feb 28), as Stripe does, so the first charge never skips a month.
 */
export function addPeriod(from: Date, interval: RecurringInterval): Date {
  const y = from.getUTCFullYear() + (interval === "year" ? 1 : 0);
  const m = from.getUTCMonth() + (interval === "month" ? 1 : 0);
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = new Date(from.getTime());
  d.setUTCFullYear(y, m, Math.min(from.getUTCDate(), lastDay));
  return d;
}

/**
 * When a subscription's first charge lands: one period after the payment. Stripe refuses an
 * anchor later than its own next natural billing date (now + one period, month ends clamped),
 * which a retry across a month end can hit (paid Oct 30, retried Oct 31) — then just under it.
 */
export function firstChargeAt(paidAt: Date, interval: RecurringInterval, now: Date = new Date()): Date {
  const want = addPeriod(paidAt, interval);
  const latest = addPeriod(now, interval);
  return want.getTime() <= latest.getTime() ? want : new Date(latest.getTime() - 60_000);
}

/** Recurring intervals that should have a subscription but don't yet. */
export function missingSubscriptions(inv: Pick<Invoice, "lines" | "subscriptions">): RecurringGroup[] {
  return recurringGroups(inv.lines).filter((g) => !inv.subscriptions.some((s) => s.interval === g.interval));
}

/** What adding a card on the monthly card link starts, for one interval. */
export interface CardTerm {
  interval: RecurringInterval;
  /** Dollars per period. */
  amount: number;
  /** First charge (ISO): one period after the first period was paid for, or now when that has passed. */
  startsAt: string;
  /** That date has already passed, so the first charge is made as the card is added. */
  chargeNow: boolean;
}

/**
 * The monthly card link (/invoice/<id>?card=monthly): what's still to be billed automatically
 * on an invoice whose first period is paid, e.g. by check. Empty when there's nothing to set
 * up. Periods missed before the card is added are never back-billed.
 */
export function cardTerms(inv: Invoice, now: Date = new Date()): CardTerm[] {
  const paidAt = inv.deposit?.paidAt ?? inv.paidAt;
  if (!subscriptionsDue(inv) || !paidAt) return [];
  return missingSubscriptions(inv).map((g) => {
    // Stripe needs the first charge to be in the future; ten minutes is the margin for that.
    const chargeNow = addPeriod(new Date(paidAt), g.interval).getTime() < now.getTime() + 10 * 60_000;
    const startsAt = (chargeNow ? now : firstChargeAt(new Date(paidAt), g.interval, now)).toISOString();
    return { interval: g.interval, amount: g.amount, startsAt, chargeNow };
  });
}

/** The terms a client agreed to, as one string the page sends back and the server compares. */
export function cardTermsKey(terms: CardTerm[]): string {
  return terms.map((t) => `${t.interval}:${toCents(t.amount)}:${t.chargeNow ? "now" : localYmd(t.startsAt)}`).join("|");
}

/** Fold a version + its payments into what the dashboard and public page show. */
export function deriveInvoice(doc: InvoiceDoc, payments: InvoicePayment[], subscriptions: InvoiceSubscription[] = []): Invoice {
  const sorted = payments.slice().sort((a, b) => (a.paidAt < b.paidAt ? -1 : a.paidAt > b.paidAt ? 1 : 0));
  const paid = round2(sorted.reduce((s, p) => s + (p.amount - p.fee), 0));
  const balance = round2(Math.max(doc.total - paid, 0));
  const status: InvoiceStatus = doc.voided ? "void" : balance <= 0 && doc.total > 0 ? "paid" : "open";
  /** When payments (less fees) first added up to `target`. */
  const reached = (target: number): string | undefined => {
    let running = 0;
    for (const p of sorted) {
      running = round2(running + p.amount - p.fee);
      if (running >= target) return p.paidAt;
    }
    return undefined;
  };
  const paidAt = status === "paid" ? reached(doc.total) : undefined;
  const split = depositSplit(doc.lines, doc.discount, doc.depositPercent);
  const depositPaidAt = split ? reached(split.now) : undefined;
  const deposit: InvoiceDeposit | undefined = split
    ? { percent: doc.depositPercent as number, ...split, ...(depositPaidAt ? { paidAt: depositPaidAt } : {}) }
    : undefined;
  const dueNow = status !== "open" ? 0 : deposit && paid < deposit.now ? round2(deposit.now - paid) : balance;
  const subs = subscriptions.slice().sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  return { ...doc, payments: sorted, subscriptions: subs, paid, balance, dueNow, ...(deposit ? { deposit } : {}), status, ...(paidAt ? { paidAt } : {}) };
}

/**
 * An instant (ISO) → "YYYY-MM-DD" on Digital Horizon's calendar (Carson City, NV), so an
 * evening payment isn't shown as the next day's UTC date. Same zone as the PDF and the
 * Customers tab.
 */
export function localYmd(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

/** "2026-09-18" → "September 18, 2026" (no time-zone shift: the date is a calendar date). */
export function fmtLongDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}
