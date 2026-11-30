import { NextResponse } from "next/server";
import { clientIp, rateLimited } from "@/lib/invoice/ratelimit";
import { loadQuote } from "@/lib/quote/approve";
import { isQuoteId, readQuotePdf } from "@/lib/quote/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/public/quotes/<id>/pdf — the proposal PDF (download by default, `?inline=1` to
 * view). It expires with the quote's link: 410 once the quote has expired or been withdrawn.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isQuoteId(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (rateLimited(`qpdf-ip:${clientIp(req)}`, 40, 10 * 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const q = await loadQuote(id);
    if (!q) return NextResponse.json({ error: "not found" }, { status: 404 });
    if (q.state === "expired" || q.state === "withdrawn") return NextResponse.json({ error: "This quote has expired." }, { status: 410 });
    const bytes = await readQuotePdf(q);
    if (!bytes) return NextResponse.json({ error: "not found" }, { status: 404 });
    const inline = new URL(req.url).searchParams.get("inline") === "1";
    const name = q.doc.proposal.client.replace(/[^A-Za-z0-9]+/g, "").slice(0, 60) || "Quote";
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="DigitalHorizon-Proposal-${name}.pdf"`,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    console.error("quote pdf failed", err);
    return NextResponse.json({ error: "Could not load the PDF" }, { status: 502 });
  }
}
