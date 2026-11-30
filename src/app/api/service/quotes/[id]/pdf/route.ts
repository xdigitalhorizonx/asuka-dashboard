import { NextResponse } from "next/server";
import { bearerMatchesTools } from "@/lib/auth";
import { attachQuotePdf, getQuote, isQuoteId, QuotePdfError } from "@/lib/quote/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PUT /api/service/quotes/<id>/pdf — the proposal PDF itself as the body, bearer
 * DH_TOOLS_TOKEN. The proposal engine sends it after rendering (the PDF prints the quote's
 * link, so the quote has to exist first). It is what the quote page's "Download PDF" serves.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!bearerMatchesTools(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!isQuoteId(id) || !(await getQuote(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    const stored = await attachQuotePdf(id, new Uint8Array(await req.arrayBuffer()));
    return NextResponse.json({ ok: true, stored }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof QuotePdfError) return NextResponse.json({ error: err.message }, { status: 400 });
    console.error("quote pdf upload failed", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "could not store the PDF" }, { status: 502 });
  }
}
