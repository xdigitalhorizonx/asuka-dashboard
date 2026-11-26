import { NextResponse } from "next/server";
import { loadTokenDrop } from "@/lib/tokendrop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** GET /api/tokendrop — session-gated by proxy.ts. Read-only: posts, numbers, notes, runs. `?fresh=1` skips the 5-minute cache. */
export async function GET(req: Request) {
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  try {
    return NextResponse.json(await loadTokenDrop(fresh), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "failed" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
