import { NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { storeMode } from "@/lib/blobstore";
import { ATTACH_MAX_TOTAL, blockedReason, parseAttachPathname } from "@/lib/email/attachments-shared";
import { errorMessage } from "@/lib/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/email/attachments/upload — signs a one-hour client token so the browser can upload an
 * email attachment straight to Vercel Blob (no 4.5 MB function body cap). Session only (proxy.ts
 * keeps the bot out of /api/email). Only email/attachments/<16-char id>/<safe name> paths are
 * signed, never an overwrite, never a file type Gmail refuses.
 */
export async function POST(req: Request) {
  if (storeMode() !== "vercel") {
    return NextResponse.json({ error: "Client uploads need Vercel Blob (BLOB_READ_WRITE_TOKEN)." }, { status: 501 });
  }
  let body: HandleUploadBody;
  try {
    body = (await req.json()) as HandleUploadBody;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  try {
    const result = await handleUpload({
      body,
      request: req,
      token: process.env.BLOB_READ_WRITE_TOKEN,
      onBeforeGenerateToken: async (pathname) => {
        const p = parseAttachPathname(pathname);
        if (!p) throw new Error("invalid upload path");
        const blocked = blockedReason(p.name);
        if (blocked) throw new Error(blocked);
        return {
          maximumSizeInBytes: ATTACH_MAX_TOTAL,
          addRandomSuffix: false,
          allowOverwrite: false,
          validUntil: Date.now() + 60 * 60 * 1000,
        };
      },
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) || "upload not allowed" }, { status: 400 });
  }
}
