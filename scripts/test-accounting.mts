/**
 * Accounting checks — ledger math, reports, reversals, period close and bank-only books —
 * against the local file-storage backend in a throwaway directory (never the live Blob store).
 *
 *   npx tsx scripts/test-accounting.mts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "accounting-"));
process.chdir(work);
delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.STRIPE_SECRET_KEY;

let passed = 0;
async function check(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n`, err);
    process.exitCode = 1;
  }
}

const L = await import("../src/lib/accounting/ledger");
const S = await import("../src/lib/accounting/store");
const Y = await import("../src/lib/accounting/sync");
const B = await import("../src/lib/accounting/bank");
const T = await import("../src/lib/accounting/types");

const accounts = await S.listAccounts();
const line = (account: string, debit: number, credit: number) => ({ account, debit, credit });

await check("an entry must balance, be positive and use known accounts", () => {
  const ok = { date: "2026-12-01", memo: "x", lines: [line("1000", 500, 0), line("4000", 0, 500)] };
  L.validateEntry(ok, accounts, null);
  assert.throws(() => L.validateEntry({ ...ok, lines: [line("1000", 500, 0), line("4000", 0, 400)] }, accounts, null), /must match/);
  assert.throws(() => L.validateEntry({ ...ok, lines: [line("1000", 500, 0)] }, accounts, null), /two lines/);
  assert.throws(() => L.validateEntry({ ...ok, lines: [line("9999", 500, 0), line("4000", 0, 500)] }, accounts, null), /Unknown account/);
  assert.throws(() => L.validateEntry({ ...ok, lines: [line("1000", 5.5, 0), line("4000", 0, 5.5)] }, accounts, null), /whole cents/);
  assert.throws(() => L.validateEntry({ ...ok, lines: [line("1000", 0, 0), line("4000", 0, 0)] }, accounts, null), /debit or a credit/);
  assert.throws(() => L.validateEntry({ ...ok, memo: " " }, accounts, null), /description/);
  assert.throws(() => L.validateEntry({ ...ok, date: "2026-13-45" }, accounts, null), /valid date/);
  assert.throws(() => L.validateEntry(ok, accounts, "2026-12-01"), /closed through/);
});

await check("manual entry, reversal nets to zero, double reversal refused", async () => {
  const e = await S.addEntry({ date: "2026-12-02", memo: "Owner put in cash", kind: "manual", lines: [line("1000", 100_000, 0), line("3000", 0, 100_000)] });
  const r = await S.reverseEntry(e.id);
  assert.equal(r.reversalOf, e.id);
  await assert.rejects(() => S.reverseEntry(e.id), /already reversed/);
  await assert.rejects(() => S.reverseEntry(r.id), /reversal can't be reversed/);
  const tb = L.trialBalance(await S.listEntries(), accounts, "2026-12-31");
  assert.equal(tb.rows.filter((x) => x.code === "1000").reduce((s, x) => s + x.debit - x.credit, 0), 0);
});

await check("trial balance always balances; balance sheet balances", async () => {
  await S.addEntry({ date: "2026-12-03", memo: "Opening cash", kind: "opening", lines: [line("1000", 250_000, 0), line("3000", 0, 250_000)] });
  await S.addEntry({ date: "2026-12-04", memo: "Domain", kind: "manual", lines: [line("6000", 1_500, 0), line("1000", 0, 1_500)] });
  const entries = await S.listEntries();
  const tb = L.trialBalance(entries, accounts, "2026-12-31");
  assert.equal(tb.debit, tb.credit);
  const bs = L.balanceSheet(entries, accounts, "2026-12-31");
  assert.ok(bs.balanced);
  assert.equal(bs.totalAssets, 248_500);
  assert.equal(bs.earnings, -1_500);
});

await check("general ledger: opening balance, running balance, closing", async () => {
  const entries = await S.listEntries();
  const checking = accounts.find((a) => a.code === "1000")!;
  const gl = L.generalLedger(entries, checking, "2026-12-04", "2026-12-31");
  assert.equal(gl.opening, 250_000);
  assert.equal(gl.rows.at(-1)!.balance, 248_500);
  assert.equal(gl.closing, 248_500);
});

await check("period close blocks back-dated entries; reversal lands after the lock", async () => {
  await S.closePeriod("2026-12-04");
  await assert.rejects(() => S.addEntry({ date: "2026-12-04", memo: "late", kind: "manual", lines: [line("6000", 1, 0), line("1000", 0, 1)] }), /closed through/);
  await assert.rejects(() => S.closePeriod("2026-12-01"), /already closed/);
  const ent = (await S.listEntries()).find((e) => e.memo === "Domain")!;
  const r = await S.reverseEntry(ent.id);
  assert.equal(r.date, "2026-12-05");
});

await check("rules match by text and direction", () => {
  assert.ok(L.ruleMatches({ contains: "adobe", direction: "out" }, "ADOBE *CREATIVE CLOUD", -5499));
  assert.ok(!L.ruleMatches({ contains: "adobe", direction: "out" }, "ADOBE refund", 5499));
  assert.ok(L.ruleMatches({ contains: "stripe", direction: "any" }, "STRIPE TRANSFER", 12_000));
  assert.ok(!L.ruleMatches({ contains: "", direction: "any" }, "anything", 1));
});

/* ── the books run on the bank statement ── */
await check("bank-only: invoice, payment and Stripe entries (and their reversals) don't count; the deposit counts once", async () => {
  const before = L.profitLoss(L.bankBooks(await S.listEntries()), accounts, "2026-12-01", "2026-12-31", "accrual").totalIncome;
  await S.addEntry({ date: "2026-12-06", memo: "Invoice DH-1", kind: "invoice", accrualOnly: true, source: { type: "invoice", ref: "i1" }, lines: [line("1200", 107_500, 0), line("4000", 0, 107_500)] });
  const pay = await S.addEntry({ date: "2026-12-08", memo: "Payment on DH-1", kind: "payment", source: { type: "payment", ref: "p1" }, lines: [line("1100", 107_500, 0), line("1200", 0, 107_500)] });
  await S.addEntry({ date: "2026-12-08", memo: "Stripe charge", kind: "stripe", source: { type: "stripe", ref: "t1" }, lines: [line("1150", 20_000, 0), line("4100", 0, 20_000)] });
  await S.reverseEntry(pay.id);
  await S.addEntry({ date: "2026-12-09", memo: "ATM Deposit", kind: "bank", source: { type: "bank", ref: "b1" }, lines: [line("1000", 107_500, 0), line("4000", 0, 107_500)] });
  const all = await S.listEntries();
  const books = L.bankBooks(all);
  assert.equal(all.length - books.length, 4, "three imports and one reversal left out");
  assert.equal(L.profitLoss(books, accounts, "2026-12-01", "2026-12-31", "accrual").totalIncome - before, 107_500);
  const tb = L.trialBalance(books, accounts, "2026-12-31");
  assert.equal(tb.debit, tb.credit);
  assert.ok(!tb.rows.some((r) => ["1100", "1150", "1200"].includes(r.code)));
  assert.ok(L.balanceSheet(books, accounts, "2026-12-31").balanced);
});

await check("bank-only: payroll, manual entries and their reversals stay on the books", async () => {
  const wage = await S.addEntry({ date: "2026-12-10", memo: "Paycheck", kind: "payroll", source: { type: "payroll", ref: "w1" }, lines: [line("5110", 100, 0), line("2250", 0, 100)] });
  const rev = await S.reverseEntry(wage.id);
  const ids = new Set(L.bankBooks(await S.listEntries()).map((e) => e.id));
  assert.ok(ids.has(wage.id) && ids.has(rev.id));
});

await check("bank-only: import-only accounts are hidden until something on the books uses one", () => {
  const codes = (e: Parameters<typeof L.bankAccounts>[1]) => L.bankAccounts(accounts, e).map((a) => a.code);
  assert.ok(!["1100", "1150", "1200", "4900"].some((c) => codes([]).includes(c)));
  assert.equal(codes([]).length, accounts.length - 4);
  const e = { id: "x", date: "2026-12-10", memo: "x", kind: "manual" as const, createdAt: "", lines: [line("1100", 5, 0), line("4000", 0, 5)] };
  assert.ok(codes([e]).includes("1100"));
});

await check("localDate converts to Pacific time", () => {
  assert.equal(Y.localDate("2026-12-09T03:30:00Z"), "2026-12-08");
  assert.equal(Y.localDate("2026-12-09T20:00:00Z"), "2026-12-09");
});

await check("bank categorize: money in / out, splits, undo, rules, locked-date", async () => {
  await S.saveBankLink({ fcAccountId: "fca_test", institution: "Test CU", name: "Checking", last4: "1234", ledger: "1000", linkedAt: new Date().toISOString(), livemode: false });
  await S.saveBankTxns([
    { id: "fctxn_a", fcAccountId: "fca_test", date: "2026-12-10", description: "ADOBE *CREATIVE CLOUD", cents: -5_499, status: "posted", importedAt: new Date().toISOString() },
    { id: "fctxn_b", fcAccountId: "fca_test", date: "2026-12-10", description: "STRIPE TRANSFER", cents: 120_000, status: "posted", importedAt: new Date().toISOString() },
    { id: "fctxn_c", fcAccountId: "fca_test", date: "2026-12-10", description: "AMAZON", cents: -10_000, status: "posted", importedAt: new Date().toISOString() },
    { id: "fctxn_d", fcAccountId: "fca_test", date: "2026-12-10", description: "PENDING THING", cents: -100, status: "pending", importedAt: new Date().toISOString() },
  ]);
  await assert.rejects(() => B.categorizeTxn("fctxn_a", [{ account: "6000", cents: 5_499 }]), /confirm that money in and out/);
  await S.setDirection("fca_test", false);
  await B.categorizeTxn("fctxn_a", [{ account: "6000", cents: 5_499 }]);
  await assert.rejects(() => B.categorizeTxn("fctxn_a", [{ account: "6000", cents: 5_499 }]), /already booked/);
  await assert.rejects(() => B.categorizeTxn("fctxn_c", [{ account: "6400", cents: 4_000 }]), /add up to \$100\.00/);
  await assert.rejects(() => B.categorizeTxn("fctxn_d", [{ account: "6400", cents: 100 }]), /posted/);
  await B.categorizeTxn("fctxn_c", [{ account: "6400", cents: 4_000 }, { account: "6200", cents: 6_000 }]);
  await S.addRule({ contains: "stripe transfer", direction: "in", account: "1150" });
  assert.deepEqual(await B.applyRules(), { booked: 1 });
  assert.deepEqual(await B.applyRules(), { booked: 0 });
  const entries = await S.listEntries();
  const states = B.txnStates(await S.listBankTxns(), entries);
  assert.equal(states.filter((s) => s.entryId).length, 3);
  const bEntry = entries.find((e) => e.source?.ref === "fctxn_b")!;
  assert.equal(bEntry.lines.find((l) => l.account === "1000")!.debit, 120_000);
  assert.equal(bEntry.lines.find((l) => l.account === "1150")!.credit, 120_000);

  await B.uncategorizeTxn("fctxn_a");
  assert.equal(B.txnStates(await S.listBankTxns(), await S.listEntries()).find((s) => s.txn.id === "fctxn_a")!.entryId, null);
  await B.categorizeTxn("fctxn_a", [{ account: "6050", cents: 5_499 }]); // re-book after undo
  const tb = L.trialBalance(await S.listEntries(), accounts, "2026-12-31");
  assert.equal(tb.debit, tb.credit);
});

await check("same name: books the other unbooked lines alike, and nothing else", async () => {
  const { txnNameKey } = await import("../src/lib/accounting/txn-state");
  assert.equal(txnNameKey("VERCEL INC  #88213 12/03"), txnNameKey("Vercel Inc #99120 11/03"));
  assert.notEqual(txnNameKey("CHECK 1023"), txnNameKey("CHECK 1024"));
  assert.notEqual(txnNameKey("Withdrawal Transfer To 1111"), txnNameKey("Withdrawal Transfer To 2222"));
  assert.notEqual(txnNameKey("SQ *COFFEE BAR"), txnNameKey("SQ *PRINT SHOP"));
  const row = (id: string, description: string, cents: number, status: "posted" | "pending" = "posted") => ({ id, fcAccountId: "fca_test", date: "2026-12-12", description, cents, status, importedAt: new Date().toISOString() });
  await S.saveBankTxns([
    row("same_1", "FIGMA INC 88213", -1_500), row("same_2", "FIGMA INC 99120", -2_500), row("same_3", "Figma  Inc 77001", -3_500),
    row("same_booked", "FIGMA INC 11111", -900), row("same_refund", "FIGMA INC 22222", 700), row("same_pending", "FIGMA INC 33333", -800, "pending"),
    row("same_unasked", "FIGMA INC 44444", -600), row("same_not", "FIGMENT LLC", -400),
  ]);
  await B.categorizeTxn("same_booked", [{ account: "6400", cents: 900 }]);
  await B.categorizeTxn("same_1", [{ account: "6050", cents: 1_500 }]);
  const ids = ["same_1", "same_2", "same_3", "same_booked", "same_refund", "same_pending", "same_not"];
  assert.deepEqual(await B.categorizeSameName("same_1", "6050", ids), { booked: 2, failed: 0 });
  assert.deepEqual(await B.categorizeSameName("same_1", "6050", ids), { booked: 0, failed: 0 });
  const entries = await S.listEntries();
  const of = (id: string) => entries.filter((e) => e.source?.ref === id);
  assert.equal(of("same_2")[0].lines.find((l) => l.account === "6050")!.debit, 2_500);
  assert.equal(of("same_3")[0].lines.find((l) => l.account === "6050")!.debit, 3_500);
  assert.equal(of("same_booked").length, 1);
  assert.ok(of("same_booked")[0].lines.some((l) => l.account === "6400"));
  for (const id of ["same_refund", "same_pending", "same_unasked", "same_not"]) assert.equal(of(id).length, 0, id);
});

await check("direction flip: negates lines, and can't change once lines are booked", async () => {
  await S.saveBankLink({ fcAccountId: "fca_flip", institution: "Test CU", name: "Flipped", last4: null, ledger: "1000", linkedAt: new Date().toISOString(), livemode: false });
  await S.saveBankTxns([{ id: "fctxn_f", fcAccountId: "fca_flip", date: "2026-12-11", description: "WEIRD SIGN", cents: 7_000, status: "posted", importedAt: new Date().toISOString() }]);
  assert.equal((await S.listBankTxns()).find((t) => t.id === "fctxn_f")!.cents, 7_000);
  await S.setDirection("fca_flip", true);
  assert.equal((await S.listBankTxns()).find((t) => t.id === "fctxn_f")!.cents, -7_000);
  assert.equal((await S.listBankTxnsRaw()).find((t) => t.id === "fctxn_f")!.cents, 7_000, "stored lines stay raw");
  await B.categorizeTxn("fctxn_f", [{ account: "6400", cents: 7_000 }]);
  await assert.rejects(() => S.setDirection("fca_flip", false), /already booked/);
});

await check("csv history import: dedupes against the feed, idempotent, balances to the file", async () => {
  await S.saveBankLink({ fcAccountId: "fca_csv", institution: "Test CU", name: "Business", last4: "0000", ledger: "1000", linkedAt: new Date().toISOString(), livemode: false });
  await S.setDirection("fca_csv", false);
  // the feed already has the newest line, dated a day earlier than the bank's post date
  await S.saveBankTxns([{ id: "fctxn_csv1", fcAccountId: "fca_csv", date: "2026-12-07", description: "COFFEE", cents: -450, status: "posted", importedAt: new Date().toISOString() }]);
  const csv = [
    "Account Number,Post Date,Check,Description,Debit,Credit,Status,Balance",
    '"ND - 5781366-0000",12/8/2026,,"COFFEE   SHOP &amp; CO",4.50,,Posted,1095.50',
    '"ND - 5781366-0000",12/2/2026,,"Foreign Transaction Fee",.59,,Posted,1100.00',
    '"ND - 5781366-0000",5/8/2026,,"Deposit",,1100.59,Posted,1100.59',
  ].join("\r\n");
  const r1 = await B.importCsv(csv);
  assert.equal(r1.imported, 2);
  assert.equal(r1.alreadyHad, 1);
  assert.equal(r1.startCents, 0);
  assert.equal(r1.netCents, 109550);
  assert.equal(r1.csvEndCents, 109550);
  // two different lines, same day and amount, must both survive (and a re-import must not add them again)
  const extra = ['"ND - 5781366-0000",12/3/2026,,"VERCEL INC",20.00,,Posted,1075.50', '"ND - 5781366-0000",12/3/2026,,"REPLICATE",20.00,,Posted,1095.50'];
  const csv2 = [csv, ...extra].join(String.fromCharCode(13, 10));
  const rTwo = await B.importCsv(csv2);
  assert.equal(rTwo.imported, 2, "same day + same amount, different description: both are kept");
  assert.equal((await B.importCsv(csv2)).imported, 0);
  const r2 = await B.importCsv(csv);
  assert.equal(r2.imported, 0, "importing the same file again adds nothing");
  assert.equal(r2.alreadyHad, 3);
  const t = (await S.listBankTxns()).filter((x) => x.fcAccountId === "fca_csv");
  assert.equal(t.length, 5);
  assert.ok(t.some((x) => x.cents === -59 && x.description === "Foreign Transaction Fee"));
  await assert.rejects(() => B.importCsv("Foo,Bar\n1,2"), /account-history/);
});

await check("balance: stored value only, newest check wins", async () => {
  await S.saveBankBalance({ fcAccountId: "fca_bal", cents: 100, asOf: "2026-12-01T00:00:00.000Z" });
  await new Promise((r) => setTimeout(r, 5));
  await S.saveBankBalance({ fcAccountId: "fca_bal", cents: 250, asOf: "2026-12-02T00:00:00.000Z" });
  const m = await S.latestBankBalances();
  assert.equal(m.get("fca_bal")!.cents, 250);
  assert.equal(m.get("fca_nobody"), undefined);
});

console.log(`\n${passed} checks passed${process.exitCode ? " — WITH FAILURES" : ""}`);
