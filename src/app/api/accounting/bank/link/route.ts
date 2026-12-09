import { NextResponse } from "next/server";
import { completeLink } from "@/lib/accounting/bank";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** POST {sessionId} — save the accounts the owner just linked and import their transactions. */
export async function POST(req: Request) {
  try {
    const { sessionId } = (await req.json()) as { sessionId?: string };
    if (!sessionId || !/^fcsess_[A-Za-z0-9_]+$/.test(sessionId)) return NextResponse.json({ error: "bad session" }, { status: 400 });
    return NextResponse.json(await completeLink(sessionId), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("fc link", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "link failed" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
