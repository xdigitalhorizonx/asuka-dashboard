import { NextResponse } from "next/server";
import { loadTokenDropRivals } from "@/lib/tokendrop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** GET /api/tokendrop/rivals — session-gated by proxy.ts. The watched accounts' posts from the last 7 days. */
export async function GET(req: Request) {
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  try {
    return NextResponse.json(await loadTokenDropRivals(fresh), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "failed" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
