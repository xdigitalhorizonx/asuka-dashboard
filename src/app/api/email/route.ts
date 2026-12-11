import { NextResponse } from "next/server";
import { readState } from "@/lib/server-state";
import { googleAccount, googleStatus } from "@/lib/google";
import { seller } from "@/lib/invoice/seller";
import { storeMode } from "@/lib/blobstore";
import { defaultFromName, footerAddress, listBlasts, listOptoutKeys, senderEmail } from "@/lib/email/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/email — what Customers → Email blasts needs to draw itself: whether Gmail sending is
 * connected, who mail comes from, the footer address, the opt-out keys (first 32 hex of
 * sha-256(address); the browser hashes customer emails to match) and recent blasts.
 * Session only (proxy.ts keeps the bot's sync bearer out of /api/email).
 */
export async function GET() {
  try {
    const state = await readState();
    const g = googleStatus(state);
    const [optouts, blasts] = await Promise.all([listOptoutKeys(), listBlasts()]);
    return NextResponse.json({
      gmail: { configured: g.configured, ready: !!g.gmail, account: googleAccount() },
      fromEmail: senderEmail(),
      fromName: defaultFromName(),
      sender: seller().name,
      footer: footerAddress(),
      optouts: [...optouts],
      /** How the composer uploads attachments: "vercel" direct to Blob, "local" through the app (dev). */
      storage: storeMode(),
      blasts,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not load email blasts" }, { status: 500 });
  }
}
