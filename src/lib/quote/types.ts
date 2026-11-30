import { localYmd, type InvoiceLine, type Invoice } from "@/lib/invoice/types";

/**
 * A live quote: the proposal the DH Tools proposal engine drafted, published at
 * /quote/<id> for the client to read for seven days. When the "pay from the quote" box was
 * ticked in the generator, the client can also approve it there and pay the initial
 * investment by card; approving makes an ordinary invoice (lib/invoice) and the page's pay
 * box is that invoice's.
 *
 * The proposal is kept exactly as the engine wrote it (prices are its display strings,
 * "$435 / mo", "FREE", ""). What would be charged is worked out once, when the quote is
 * published (lib/quote/billing.ts), and stored with it, so the figure the client sees is
 * the figure the invoice carries.
 */

export interface QuoteService {
  name: string;
  description: string;
  type: string;
  price: string;
  priceNote: string;
}

export interface QuoteProposal {
  client: string;
  proposalDate: string;
  summary: string;
  primaryServices: QuoteService[];
  totals: { monthly: string; oneTime: string; initialInvestment: string };
  additionalServices: { name: string; pricing: string }[];
  notes: string[];
  callToActionNote: string;
}

/** What approving the quote bills: the proposal's initial investment, as invoice lines. */
export interface QuoteBilling {
  lines: InvoiceLine[];
  total: number;
  /** What keeps billing after the first period ("… continues at $435.00/mo …"), or "". */
  notes: string;
}

export interface QuoteDoc {
  /** Public, unguessable id: the link is /quote/<id>. */
  id: string;
  createdAt: string;
  /** The link stops working at this instant (unless the quote was paid). */
  expiresAt: string;
  proposal: QuoteProposal;
  /** The generator's "pay from the quote" box, AND the prices could be billed as written. */
  payOnline: boolean;
  /** Why online payment is off although the box was ticked. */
  payOffReason?: string;
  billing?: QuoteBilling;
}

/** Written once, when the client approves: the invoice id is fixed here before the invoice exists. */
export interface QuoteApproval {
  invoiceId: string;
  name: string;
  email: string;
  approvedAt: string;
}

export type QuoteState = "open" | "approved" | "paid" | "expired" | "withdrawn";

/** How long a quote link lives, in whole days after the day it was made. */
export const QUOTE_DAYS = 7;

const ZONE = "America/Los_Angeles";

/** The instant a calendar day begins on Digital Horizon's clock (Pacific, either side of DST). */
function pacificMidnight(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  for (const offset of [7, 8]) {
    const t = new Date(Date.UTC(y, m - 1, d, offset));
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(t);
    const get = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
    if (`${get("year")}-${get("month")}-${get("day")}` === ymd && Number(get("hour")) === 0) return t;
  }
  return new Date(Date.UTC(y, m - 1, d, 8));
}

function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * When a quote made at `createdAt` expires: the end of the seventh day after it, Pacific
 * time. So "valid through December 7" means all of December 7, and the link always lives
 * at least seven full days.
 */
export function quoteExpiry(createdAt: Date): Date {
  return pacificMidnight(addDays(localYmd(createdAt.toISOString()), QUOTE_DAYS + 1));
}

/** The last calendar day the link works ("YYYY-MM-DD", Pacific). */
export function validThroughYmd(expiresAt: string): string {
  return localYmd(new Date(Date.parse(expiresAt) - 1000).toISOString());
}

/**
 * Where a quote stands. A paid quote never expires (the client keeps their receipt), and
 * neither does one a payment has already been taken on. An invoice Brandon voided withdraws
 * the quote.
 */
export function quoteState(doc: QuoteDoc, approval: QuoteApproval | null, invoice: Invoice | null, now: Date = new Date()): QuoteState {
  if (invoice?.status === "paid") return "paid";
  if (invoice?.status === "void") return "withdrawn";
  if (now.getTime() >= Date.parse(doc.expiresAt) && !invoice?.payments.length) return "expired";
  return approval && invoice ? "approved" : "open";
}

/* ───────────────────────── Validation of what the engine sends ───────────────────────── */

export class QuoteInputError extends Error {}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
/** Paragraph text: keeps single newlines out, but nothing else is touched. */
const para = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** The proposal JSON as the engine produced it → a size-capped copy, or a QuoteInputError. */
export function validateQuoteProposal(raw: unknown): QuoteProposal {
  const o = (raw ?? {}) as Record<string, unknown>;
  const client = str(o.client, 160);
  if (!client) throw new QuoteInputError("The proposal has no client name.");
  const services = Array.isArray(o.primaryServices) ? o.primaryServices : [];
  if (!services.length) throw new QuoteInputError("The proposal has no services.");
  if (services.length > 60) throw new QuoteInputError("The proposal has too many services for a live quote.");
  const primaryServices = services.map((v, i) => {
    const s = (v ?? {}) as Record<string, unknown>;
    const name = str(s.name, 200);
    if (!name) throw new QuoteInputError(`Service ${i + 1} has no name.`);
    return { name, description: str(s.description, 600), type: str(s.type, 40), price: str(s.price, 60), priceNote: str(s.priceNote, 200) };
  });
  const t = (o.totals ?? {}) as Record<string, unknown>;
  const additional = Array.isArray(o.additionalServices) ? o.additionalServices.slice(0, 40) : [];
  const notes = (Array.isArray(o.notes) ? o.notes.slice(0, 12) : []).map((n) => para(n, 1500)).filter(Boolean);
  return {
    client,
    proposalDate: str(o.proposalDate, 60),
    summary: para(o.summary, 2000),
    primaryServices,
    totals: { monthly: str(t.monthly, 40), oneTime: str(t.oneTime, 40), initialInvestment: str(t.initialInvestment, 40) },
    additionalServices: additional
      .map((v) => {
        const s = (v ?? {}) as Record<string, unknown>;
        return { name: str(s.name, 200), pricing: str(s.pricing, 200) };
      })
      .filter((s) => s.name),
    notes,
    callToActionNote: para(o.callToActionNote, 600),
  };
}
