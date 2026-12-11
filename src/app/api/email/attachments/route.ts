import { NextResponse } from "next/server";
import { storeMode } from "@/lib/blobstore";
import { saveAttachment } from "@/lib/email/attachments";
import { ATTACH_MAX_TOTAL, blockedReason, isAttachId } from "@/lib/email/attachments-shared";
import { errorMessage } from "@/lib/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/email/attachments — local-dev upload path only (raw body, `x-file-id` + `x-file-name`
 * headers). On Vercel the browser uploads straight to Blob via /api/email/attachments/upload.
 */
export async function POST(req: Request) {
  if (storeMode() !== "local") {
    return NextResponse.json({ error: "Uploads go directly to storage on this deployment (/api/email/attachments/upload)." }, { status: 405 });
  }
  const id = req.headers.get("x-file-id") || "";
  const name = decodeURIComponent(req.headers.get("x-file-name") || "");
  if (!isAttachId(id) || !name) return NextResponse.json({ error: "x-file-id and x-file-name required" }, { status: 400 });
  const blocked = blockedReason(name);
  if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });
  const bytes = Buffer.from(await req.arrayBuffer());
  if (bytes.byteLength > ATTACH_MAX_TOTAL) return NextResponse.json({ error: "file too large" }, { status: 413 });
  try {
    return NextResponse.json(await saveAttachment(id, name, bytes, req.headers.get("content-type") || ""));
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) || "upload failed" }, { status: 500 });
  }
}
