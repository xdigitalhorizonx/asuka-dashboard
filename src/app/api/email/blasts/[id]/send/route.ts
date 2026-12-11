import { NextResponse } from "next/server";
import { readState } from "@/lib/server-state";
import { gmailAuthFor } from "@/lib/google";
import { BatchClaimedError, batchCount, readBlast, sendBatch } from "@/lib/email/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** A batch is up to 10 messages, ~0.5 s apart (fewer when attachments are big); Gmail retries can add a few seconds each. */
export const maxDuration = 60;

/**
 * POST /api/email/blasts/<id>/send { batch } — send one batch (up to 10 recipients) of a stored blast.
 * Each batch can go out once: a second request for it answers 409 with what is on record.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { batch } = (await req.json()) as { batch?: number };
    const found = await readBlast(id);
    if (!found) return NextResponse.json({ error: "Blast not found" }, { status: 404 });
    const n = Number(batch);
    if (!Number.isInteger(n) || n < 0 || n >= batchCount(found.blast)) return NextResponse.json({ error: "No such batch" }, { status: 400 });
    const auth = await gmailAuthFor(await readState());
    if (!auth) return NextResponse.json({ error: "Gmail sending isn't connected — use Connect Gmail first" }, { status: 409 });
    try {
      const results = await sendBatch(auth, found.blast, n);
      return NextResponse.json({ batch: n, results });
    } catch (err) {
      if (err instanceof BatchClaimedError) return NextResponse.json({ error: err.message, alreadySent: true, batch: n }, { status: 409 });
      throw err;
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Sending failed" }, { status: 500 });
  }
}
