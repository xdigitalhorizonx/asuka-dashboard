import { NextResponse } from "next/server";
import { invoiceErrorResponse } from "@/lib/invoice/http";
import { clientIp, rateLimited } from "@/lib/invoice/ratelimit";
import { approveQuote } from "@/lib/quote/approve";
import { isQuoteId } from "@/lib/quote/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/public/quotes/<id>/approve — `{ name, email }`. The client approves the quote;
 * the answer says where it now stands, and the page reloads into its pay box. Public: the
 * unguessable quote id in the path is the credential, as with invoices.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isQuoteId(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (rateLimited(`approve:${id}`, 10, 10 * 60_000) || rateLimited(`approve-ip:${clientIp(req)}`, 20, 10 * 60_000)) {
    return NextResponse.json({ error: "Too many attempts — please wait a few minutes and try again." }, { status: 429 });
  }
  try {
    const body = (await req.json().catch(() => ({}))) as { name?: unknown; email?: unknown };
    const q = await approveQuote(id, body);
    return NextResponse.json({ state: q.state }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return invoiceErrorResponse(err, "The quote could not be approved");
  }
}
