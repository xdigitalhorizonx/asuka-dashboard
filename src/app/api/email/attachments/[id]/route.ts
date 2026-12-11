import { NextResponse } from "next/server";
import { openObject } from "@/lib/blobstore";
import { openAttachment } from "@/lib/email/attachments";
import { errorMessage } from "@/lib/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * GET /api/email/attachments/<id> — download an email attachment, to check what customers get.
 * Session only. Always a download (never rendered in the board's origin); bytes are proxied so
 * the storage URL never reaches the browser.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const hit = await openAttachment(id);
    const body = hit ? await openObject(hit.obj) : null;
    if (!hit || !body) return NextResponse.json({ error: "not found" }, { status: 404 });
    const headers: Record<string, string> = {
      "Content-Type": body.contentType || "application/octet-stream",
      "Content-Disposition": disposition(hit.name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    };
    if (body.size) headers["Content-Length"] = String(body.size);
    return new Response(body.stream, { headers });
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) || "could not read attachment" }, { status: 502 });
  }
}
