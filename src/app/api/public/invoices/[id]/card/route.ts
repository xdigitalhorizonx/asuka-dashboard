import { NextResponse } from "next/server";
import { invoiceErrorResponse, monthlyCardUrl, publicOrigin } from "@/lib/invoice/http";
import { addMonthlyCard, finalizeMonthlyCard } from "@/lib/invoice/payments";
import { clientIp, rateLimited } from "@/lib/invoice/ratelimit";
import { isInvoiceId } from "@/lib/invoice/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/public/invoices/<id>/card — the monthly card link's form.
 *   `{ confirmationTokenId, terms }`  save the card and start the monthly billing; `terms` is
 *                                     what the page showed, 409 if that changed
 *   `{ setupIntentId }`               after 3-D Secure or a bank redirect back
 * Public: the unguessable invoice id in the path is the credential.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isInvoiceId(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    const body = (await req.json().catch(() => ({}))) as { confirmationTokenId?: unknown; terms?: unknown; setupIntentId?: unknown };
    if (typeof body.setupIntentId === "string") {
      if (rateLimited(`card-fin-ip:${clientIp(req)}`, 30, 10 * 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      return NextResponse.json(await finalizeMonthlyCard(id, body.setupIntentId));
    }
    if (rateLimited(`card:${id}`, 8, 10 * 60_000) || rateLimited(`card-ip:${clientIp(req)}`, 12, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many attempts — please wait a few minutes, or contact us." }, { status: 429 });
    }
    const result = await addMonthlyCard(id, String(body.confirmationTokenId || ""), String(body.terms || ""), monthlyCardUrl(publicOrigin(req), id));
    return NextResponse.json(result);
  } catch (err) {
    return invoiceErrorResponse(err, "The card could not be saved");
  }
}
