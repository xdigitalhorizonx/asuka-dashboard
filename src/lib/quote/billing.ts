import { fmtMoney, MIN_CHARGE, round2 } from "@/lib/invoice/types";
import { draftInvoiceLines } from "@/lib/proposal/draft";
import { hasUnreadablePrice, readTotal, toService, totalsWarnings, type ParsedProposal } from "@/lib/proposal/parse";
import type { QuoteBilling, QuoteProposal } from "./types";

/**
 * What a client pays when they approve a quote online: the proposal's INITIAL INVESTMENT
 * (every one-time line plus the first period of every recurring line), with the monthly /
 * yearly lines then billed by a Stripe subscription — the same rule as an invoice made from
 * a proposal PDF on the Invoices tab, through the same code (lib/proposal/draft.ts).
 *
 * An invoice made on the Invoices tab is reviewed by Brandon before it goes out. This one
 * is charged with nobody looking, so it is only offered when the prices leave nothing to
 * judge: every price reads as one amount, the lines add up to the totals printed on the
 * quote, and what is charged equals the stated initial investment. Anything else returns
 * the reason, online payment stays off for that quote, and the generator says why.
 */
export type BillingResult = { ok: true; billing: QuoteBilling } | { ok: false; reason: string };

export function quoteBilling(p: QuoteProposal): BillingResult {
  const warnings: string[] = [];
  const services = p.primaryServices.map((s) => toService(s.name, s.description, s.type, s.price, s.priceNote, warnings));
  if (warnings.length) return { ok: false, reason: warnings[0] };
  const unreadable = services.find(hasUnreadablePrice);
  if (unreadable) return { ok: false, reason: `“${unreadable.name}” is priced “${unreadable.priceText}”, which isn't a single amount that can be charged.` };

  const totals = { monthly: readTotal(p.totals.monthly), oneTime: readTotal(p.totals.oneTime), initial: readTotal(p.totals.initialInvestment) };
  const parsed: ParsedProposal = {
    ok: true,
    client: p.client,
    proposalDate: p.proposalDate,
    proposalDateISO: "",
    summary: p.summary,
    services,
    additional: [],
    totals,
    contact: { phone: "", email: "" },
    title: "",
    warnings: [],
  };
  const draft = draftInvoiceLines(parsed);

  if (draft.lines.some((l) => l.amount < 0)) return { ok: false, reason: "The quote has a credit (a negative price), which can't be charged automatically." };
  const mismatch = totalsWarnings(services, totals);
  if (mismatch.length) return { ok: false, reason: mismatch[0] };
  if (totals.initial === null) return { ok: false, reason: `The quote's INITIAL INVESTMENT (“${p.totals.initialInvestment}”) isn't a single amount.` };
  if (draft.total !== round2(totals.initial)) {
    return { ok: false, reason: `The lines charge ${fmtMoney(draft.total)} at approval, but the quote's INITIAL INVESTMENT says ${fmtMoney(totals.initial)}.` };
  }
  if (draft.total < MIN_CHARGE) return { ok: false, reason: "Nothing is due at approval on this quote, so there is nothing to pay online." };
  if (draft.total > 1_000_000) return { ok: false, reason: "The amount due at approval is too large to take by card." };
  return { ok: true, billing: { lines: draft.lines, total: draft.total, notes: draft.notes } };
}
