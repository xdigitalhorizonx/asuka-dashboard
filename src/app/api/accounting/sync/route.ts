import { NextResponse } from "next/server";
import { importTransactions } from "@/lib/accounting/bank";
import { listBankLinks } from "@/lib/accounting/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST (or GET, for Vercel Cron) /api/accounting/sync — pulls new bank transactions and applies
 * the saved rules. The books run on the bank statement only: invoices and Stripe charges are
 * not booked. Idempotent. Gate: session cookie, or CRON_SECRET (proxy.ts).
 */
async function run() {
  try {
    let bank = { imported: 0, booked: 0, notes: [] as string[] };
    if (process.env.STRIPE_SECRET_KEY && (await listBankLinks()).length) bank = await importTransactions();
    return NextResponse.json({ bankImported: bank.imported, bankBooked: bank.booked, notes: bank.notes }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("accounting sync", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "sync failed" }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export const POST = run;
export const GET = run;
