import { NextResponse } from "next/server";
import { importTransactions } from "@/lib/accounting/bank";
import { listBankLinks, listEntries } from "@/lib/accounting/store";
import { syncInvoices, syncStripe } from "@/lib/accounting/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST (or GET, for Vercel Cron) /api/accounting/sync — books invoices, invoice payments and
 * Stripe fees/refunds, then pulls new bank transactions and applies the saved rules.
 * Idempotent. Gate: session cookie, or CRON_SECRET (proxy.ts).
 */
async function run(req: Request) {
  try {
    const inv = await syncInvoices();
    // Stripe history is walked from 60 days back unless ?full=1 — and the very first run always reads it all.
    const first = !(await listEntries()).some((e) => e.kind === "stripe");
    const full = first || new URL(req.url).searchParams.get("full") === "1";
    const since = full ? undefined : new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
    const stripe = await syncStripe(since);
    let bank = { imported: 0, booked: 0, notes: [] as string[] };
    if (process.env.STRIPE_SECRET_KEY && (await listBankLinks()).length) bank = await importTransactions();
    return NextResponse.json(
      { ...inv, stripeBooked: stripe.stripeBooked, bankImported: bank.imported, bankBooked: bank.booked, notes: [...inv.notes, ...stripe.notes, ...bank.notes] },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("accounting sync", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "sync failed" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export const POST = run;
export const GET = run;
