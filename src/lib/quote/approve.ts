import { ObjectExistsError } from "../blobstore";
import { PayError } from "@/lib/invoice/payments";
import { createInvoice, getInvoice, type InvoiceInput } from "@/lib/invoice/store";
import { localYmd, type Invoice } from "@/lib/invoice/types";
import { defaultCardFeePercent } from "@/lib/invoice/validate";
import { claimApproval, getQuote, type StoredQuote } from "./store";
import { quoteState, type QuoteApproval, type QuoteDoc, type QuoteState } from "./types";

/**
 * Approving a live quote. The client types their name and an email for the receipt, and
 * the quote becomes an ordinary invoice for the initial investment: it shows on the
 * Invoices tab, is paid through the same pay box and Stripe flow as any other, starts the
 * monthly billing the same way, and emails Brandon when it's paid (lib/invoice/notify.ts).
 *
 * Idempotent from end to end: the approval is written once and names the invoice id before
 * the invoice exists, so a retry after any failure finishes the same invoice instead of
 * starting a second one.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A quote with its invoice (when approved) and where that leaves it. */
export interface LoadedQuote extends StoredQuote {
  invoice: Invoice | null;
  state: QuoteState;
}

export async function loadQuote(id: string, now: Date = new Date()): Promise<LoadedQuote | null> {
  const q = await getQuote(id);
  if (!q) return null;
  const invoice = q.approval ? await getInvoice(q.approval.invoiceId) : null;
  return { ...q, invoice, state: quoteState(q.doc, q.approval, invoice, now) };
}

function invoiceInput(doc: QuoteDoc, approval: QuoteApproval): InvoiceInput {
  const billing = doc.billing;
  if (!billing) throw new PayError("Online payment isn't available on this quote.", 409);
  return {
    issueDate: localYmd(approval.approvedAt),
    dueDate: "",
    client: { name: doc.proposal.client, email: approval.email, phone: "", address: "" },
    project: doc.proposal.summary.slice(0, 2000),
    lines: billing.lines,
    cardFeePercent: defaultCardFeePercent(),
    notes: billing.notes.slice(0, 1000),
    quote: { id: doc.id, approvedBy: approval.name, approvedAt: approval.approvedAt },
  };
}

async function ensureInvoice(doc: QuoteDoc, approval: QuoteApproval): Promise<Invoice> {
  const existing = await getInvoice(approval.invoiceId);
  if (existing) return existing;
  try {
    return await createInvoice(invoiceInput(doc, approval), { id: approval.invoiceId });
  } catch (err) {
    if (!(err instanceof ObjectExistsError)) throw err;
  }
  const made = await getInvoice(approval.invoiceId);
  if (!made) throw new Error("the invoice for this quote could not be read back");
  return made;
}

export async function approveQuote(id: string, raw: { name?: unknown; email?: unknown }): Promise<LoadedQuote> {
  const q = await loadQuote(id);
  if (!q) throw new PayError("Quote not found.", 404);
  if (q.state === "paid") return q;
  if (q.state === "expired") throw new PayError("This quote has expired. Contact us for an updated one.", 410);
  if (q.state === "withdrawn") throw new PayError("This quote is no longer available. Contact us for an updated one.", 410);
  if (!q.doc.payOnline || !q.doc.billing) throw new PayError("Online payment isn't available on this quote.", 409);

  let approval = q.approval;
  if (!approval) {
    const name = typeof raw.name === "string" ? raw.name.replace(/\s+/g, " ").trim() : "";
    const email = typeof raw.email === "string" ? raw.email.trim() : "";
    if (name.length < 2 || name.length > 120) throw new PayError("Please enter your full name.", 400);
    if (email.length > 200 || !EMAIL_RE.test(email)) throw new PayError("Please enter a valid email address for your receipt.", 400);
    approval = await claimApproval(id, { name, email, approvedAt: new Date().toISOString() });
  }
  const invoice = await ensureInvoice(q.doc, approval);
  return { ...q, approval, invoice, state: quoteState(q.doc, approval, invoice) };
}
