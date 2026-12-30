import { NextResponse } from "next/server";
import { invoiceErrorResponse } from "@/lib/invoice/http";
import { chargeSubscriptionNow } from "@/lib/invoice/payments";
import { getInvoice } from "@/lib/invoice/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** POST /api/invoices/<id>/charge-now — `{ subscriptionId }`: make a card-link subscription's first charge today. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const invoice = await getInvoice(id);
    if (!invoice) return NextResponse.json({ error: "not found" }, { status: 404 });
    const body = (await req.json().catch(() => ({}))) as { subscriptionId?: unknown };
    return NextResponse.json({ invoice: await chargeSubscriptionNow(invoice, String(body.subscriptionId || "")) });
  } catch (err) {
    return invoiceErrorResponse(err, "The card could not be charged");
  }
}
