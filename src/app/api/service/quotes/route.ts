import { NextResponse } from "next/server";
import { bearerMatchesTools } from "@/lib/auth";
import { storeMode } from "@/lib/blobstore";
import { fmtLongDate, fmtMoney, recurringGroups } from "@/lib/invoice/types";
import { paymentsStatus } from "@/lib/invoice/payments";
import { quoteBilling } from "@/lib/quote/billing";
import { quoteOrigin, quoteUrl } from "@/lib/quote/http";
import { createQuote } from "@/lib/quote/store";
import { QuoteInputError, validateQuoteProposal, validThroughYmd } from "@/lib/quote/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 256 * 1024;

/**
 * POST /api/service/quotes — `{ proposal, payOnline }`, bearer DH_TOOLS_TOKEN.
 *
 * Called by the proposal engine on digitalhorizon.dev once it has drafted a proposal: it
 * publishes the proposal as a live quote and answers with the link (and when it expires)
 * for the engine to print on the PDF and put in its email. proxy.ts leaves /api/service
 * open; the token is checked here.
 *
 * `payOnline` is the generator's checkbox. It only takes effect when the prices can be
 * billed exactly as written and card payments are set up; otherwise the quote is published
 * view-only and `payOffReason` says why.
 */
export async function POST(req: Request) {
  if (!bearerMatchesTools(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (storeMode() === "none") return NextResponse.json({ error: "BLOB_READ_WRITE_TOKEN is not configured on the board" }, { status: 503 });

  const text = await req.text();
  if (text.length > MAX_BODY) return NextResponse.json({ error: "request too large" }, { status: 413 });
  let body: { proposal?: unknown; payOnline?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  try {
    const proposal = validateQuoteProposal(body.proposal);
    const wantsPay = body.payOnline === true;
    let payOffReason = "";
    let billing;
    if (wantsPay) {
      const b = quoteBilling(proposal);
      if (!b.ok) payOffReason = b.reason;
      else if (!paymentsStatus().ready) payOffReason = "Card payments aren't set up on the board (Stripe keys).";
      else billing = b.billing;
    }
    const doc = await createQuote({ proposal, payOnline: wantsPay && !!billing, ...(payOffReason ? { payOffReason } : {}), ...(billing ? { billing } : {}) });
    const recurring = billing ? recurringGroups(billing.lines).map((g) => `${fmtMoney(g.amount)}/${g.interval === "month" ? "mo" : "yr"}`) : [];
    return NextResponse.json(
      {
        id: doc.id,
        url: quoteUrl(quoteOrigin(req), doc.id),
        expiresAt: doc.expiresAt,
        /** "December 7, 2026": the last day the link works. */
        validThrough: fmtLongDate(validThroughYmd(doc.expiresAt)),
        payRequested: wantsPay,
        payOnline: doc.payOnline,
        ...(payOffReason ? { payOffReason } : {}),
        ...(billing ? { dueAtApproval: fmtMoney(billing.total), thenRecurring: recurring.join(" + ") } : {}),
      },
      { status: 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof QuoteInputError) return NextResponse.json({ error: err.message }, { status: 400 });
    console.error("quote publish failed", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "could not publish the quote" }, { status: 502 });
  }
}
