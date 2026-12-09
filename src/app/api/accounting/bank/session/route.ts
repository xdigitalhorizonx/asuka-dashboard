import { NextResponse } from "next/server";
import { createLinkSession } from "@/lib/accounting/bank";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST — start a Stripe Financial Connections session; the browser opens Stripe's bank-login window with it. */
export async function POST() {
  try {
    const s = await createLinkSession();
    return NextResponse.json({ ...s, publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || "" }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("fc session", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "could not start the bank link" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
