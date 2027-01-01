import { NextResponse } from "next/server";
import { listInvoices } from "@/lib/invoice/store";
import { toCents } from "@/lib/invoice/types";
import { applyRules, categorizeSameName, categorizeTxn, checkBankBalance, importCsv, importTransactions, ruleFromTxn, uncategorizeTxn } from "@/lib/accounting/bank";
import { EntryError } from "@/lib/accounting/ledger";
import { PayrollError } from "@/lib/accounting/payroll";
import { addPaycheck, paycheckStates, setNvUiRate, voidPaycheck } from "@/lib/accounting/payroll-server";
import {
  addAccount,
  addEntry,
  addRule,
  closePeriod,
  deleteRule,
  listAccounts,
  listBankLinks,
  listBankTxns,
  listEntries,
  listPaychecks,
  listRules,
  lockedThrough,
  payrollSettings,
  reverseEntry,
  latestBankBalances,
  setDirection,
  unlinkBank,
} from "@/lib/accounting/store";
import { stripeKey } from "@/lib/accounting/sync";
import { storeMode } from "@/lib/blobstore";
import type { EntryKind } from "@/lib/accounting/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

function fail(e: unknown, status = 400) {
  const known = e instanceof EntryError || e instanceof PayrollError || (e instanceof Error && !(e as { status?: number }).status && status === 400);
  if (!known) console.error("accounting", e);
  return NextResponse.json({ error: e instanceof Error ? e.message : "failed" }, { status: known ? 400 : 502, headers: NO_STORE });
}

/** GET /api/accounting — everything the Accounting tab renders (session-gated by proxy.ts). */
export async function GET() {
  try {
    if (storeMode() === "none") return NextResponse.json({ error: "Storage isn't configured (BLOB_READ_WRITE_TOKEN)." }, { status: 503, headers: NO_STORE });
    const [accounts, entries, links, txns, rules, locked, invoices, paychecks, payroll] = await Promise.all([
      listAccounts(),
      listEntries(),
      listBankLinks(),
      listBankTxns(),
      listRules(),
      lockedThrough(),
      listInvoices(),
      listPaychecks(),
      payrollSettings(),
    ]);
    const stored = await latestBankBalances(); // last balance someone checked; never calls Stripe
    const key = stripeKey();
    return NextResponse.json(
      {
        accounts,
        entries,
        links: links.map((l) => { const b = stored.get(l.fcAccountId); return { ...l, balance: b ? { cents: b.cents, asOf: b.asOf, checkedAt: b.checkedAt } : null }; }),
        txns,
        rules,
        lockedThrough: locked,
        paychecks: paycheckStates(paychecks, entries),
        payroll,
        // Only what A/R aging needs from an invoice.
        invoices: invoices
          .filter((i) => i.status === "open")
          .map((i) => ({ id: i.id, number: i.number, client: i.client.name, issueDate: i.issueDate, dueDate: i.dueDate, balanceCents: toCents(i.balance) })),
        stripe: { configured: !!key, mode: /_live_/.test(key) ? "live" : /_test_/.test(key) ? "test" : "unknown", publishable: !!(process.env.STRIPE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) },
      },
      { headers: NO_STORE }
    );
  } catch (e) {
    return fail(e, 502);
  }
}

interface Body {
  action?: string;
  [k: string]: unknown;
}

const KINDS: EntryKind[] = ["manual", "adjustment", "opening"];

/** POST /api/accounting {action, …} — every write the Accounting tab can make. */
export async function POST(req: Request) {
  let b: Body;
  try {
    b = (await req.json()) as Body;
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  try {
    switch (b.action) {
      case "add_entry": {
        const kind = KINDS.includes(b.kind as EntryKind) ? (b.kind as EntryKind) : "manual";
        const lines = (Array.isArray(b.lines) ? b.lines : []).map((l: { account?: unknown; debit?: unknown; credit?: unknown; memo?: unknown }) => ({
          account: String(l.account ?? ""),
          debit: Number(l.debit) || 0,
          credit: Number(l.credit) || 0,
          memo: l.memo ? String(l.memo).slice(0, 200) : undefined,
        }));
        const entry = await addEntry({ date: String(b.date ?? ""), memo: String(b.memo ?? "").slice(0, 300), kind, lines });
        return NextResponse.json({ entry }, { headers: NO_STORE });
      }
      case "reverse":
        return NextResponse.json({ entry: await reverseEntry(String(b.id ?? ""), b.date ? String(b.date) : undefined) }, { headers: NO_STORE });
      case "add_account":
        return NextResponse.json({ account: await addAccount({ code: String(b.code ?? ""), name: String(b.name ?? ""), type: b.type as never, note: b.note ? String(b.note) : undefined }) }, { headers: NO_STORE });
      case "close_period":
        return NextResponse.json({ lock: await closePeriod(String(b.through ?? "")) }, { headers: NO_STORE });
      case "categorize": {
        const splits = (Array.isArray(b.splits) ? b.splits : []).map((s: { account?: unknown; cents?: unknown }) => ({ account: String(s.account ?? ""), cents: Number(s.cents) }));
        const entry = await categorizeTxn(String(b.txnId ?? ""), splits, b.memo ? String(b.memo) : undefined);
        const ids = Array.isArray(b.sameNameIds) ? b.sameNameIds.map(String) : [];
        const sameName = ids.length && splits.length === 1 ? await categorizeSameName(String(b.txnId), splits[0].account, ids) : null;
        let rule = null;
        const r = b.rule as { contains?: unknown } | undefined;
        if (r && typeof r.contains === "string" && splits.length === 1) {
          const txn = (await listBankTxns()).find((t) => t.id === b.txnId);
          if (txn) rule = await ruleFromTxn(txn, r.contains, splits[0].account);
        }
        return NextResponse.json({ entry, rule, sameName }, { headers: NO_STORE });
      }
      case "uncategorize":
        await uncategorizeTxn(String(b.txnId ?? ""));
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "add_rule":
        return NextResponse.json({ rule: await addRule({ contains: String(b.contains ?? ""), direction: (["in", "out", "any"].includes(String(b.direction)) ? b.direction : "any") as "in" | "out" | "any", account: String(b.account ?? "") }) }, { headers: NO_STORE });
      case "delete_rule":
        await deleteRule(String(b.id ?? ""));
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "apply_rules":
        return NextResponse.json(await applyRules(), { headers: NO_STORE });
      case "bank_refresh":
        return NextResponse.json(await importTransactions({ refresh: true }), { headers: NO_STORE });
      case "check_balance": {
        const link = (await listBankLinks()).find((l) => l.fcAccountId === String(b.fcAccountId ?? ""));
        if (!link) throw new Error("That bank account isn't linked.");
        return NextResponse.json(await checkBankBalance(link), { headers: NO_STORE });
      }
      case "import_csv":
        if (typeof b.csv !== "string" || b.csv.length > 2_000_000) throw new Error("Send the CSV file's text (under 2 MB).");
        return NextResponse.json(await importCsv(b.csv), { headers: NO_STORE });
      case "confirm_direction":
        await setDirection(String(b.fcAccountId ?? ""), b.flip === true);
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "add_paycheck":
        return NextResponse.json(
          await addPaycheck({ employee: String(b.employee ?? ""), payDate: String(b.payDate ?? ""), grossCents: Number(b.grossCents), fedWithholdCents: Number(b.fedWithholdCents) || 0, officer: b.officer === true }),
          { headers: NO_STORE }
        );
      case "void_paycheck":
        await voidPaycheck(String(b.id ?? ""));
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "payroll_settings":
        return NextResponse.json({ payroll: await setNvUiRate(Number(b.nvUiRate)) }, { headers: NO_STORE });
      case "unlink":
        await unlinkBank(String(b.fcAccountId ?? ""));
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      default:
        return NextResponse.json({ error: "unknown action" }, { status: 400, headers: NO_STORE });
    }
  } catch (e) {
    return fail(e);
  }
}
