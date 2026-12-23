/**
 * Accounting checks — ledger math, reports, reversals, period close and the invoice importer —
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
const inv = await import("../src/lib/invoice/store");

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

await check("allocate sums exactly", () => {
  for (const [t, w] of [[100, [1, 1, 1]], [1, [3, 3]], [10_001, [2000, 99]], [7, [0, 5]], [0, [1, 2]]] as [number, number[]][]) {
    const out = Y.allocate(t, w);
    assert.equal(out.reduce((s, v) => s + v, 0), t);
    assert.ok(out.every((v, i) => Number.isInteger(v) && v >= 0 && (w[i] > 0 || v === 0)));
  }
});

await check("rules match by text and direction", () => {
  assert.ok(L.ruleMatches({ contains: "adobe", direction: "out" }, "ADOBE *CREATIVE CLOUD", -5499));
  assert.ok(!L.ruleMatches({ contains: "adobe", direction: "out" }, "ADOBE refund", 5499));
  assert.ok(L.ruleMatches({ contains: "stripe", direction: "any" }, "STRIPE TRANSFER", 12_000));
  assert.ok(!L.ruleMatches({ contains: "", direction: "any" }, "anything", 1));
});

await check("A/R aging buckets", () => {
  const a = L.arAging(
    [
      { id: "a", number: "DH-1", client: "A", issueDate: "2026-10-01", dueDate: "2026-10-15", balanceCents: 10_000 },
      { id: "b", number: "DH-2", client: "B", issueDate: "2026-12-01", dueDate: "", balanceCents: 5_000 },
      { id: "c", number: "DH-3", client: "C", issueDate: "2026-12-05", dueDate: "2026-12-30", balanceCents: 7_000 },
      { id: "d", number: "DH-4", client: "D", issueDate: "2026-12-05", dueDate: "2026-12-30", balanceCents: 0 },
    ],
    "2026-12-10"
  );
  assert.equal(a.totals["31-60"], 10_000 + 0);
  assert.equal(a.totals["1-30"], 5_000);
  assert.equal(a.totals.current, 7_000);
  assert.equal(a.total, 22_000);
  assert.equal(a.rows.length, 3);
});

/* ── invoice importer, with cash vs accrual ── */
const lines = [
  { id: "l1", name: "Website build", description: "", type: "One-Time", recurring: null, amount: 2000, zeroLabel: "", note: "" },
  { id: "l2", name: "Hosting", description: "", type: "Monthly", recurring: { interval: "month" as const, amount: 100 }, amount: 100, zeroLabel: "", note: "" },
];
const base = {
  issueDate: "2026-12-06",
  dueDate: "",
  client: { name: "Test Co", email: "t@example.com", phone: "", address: "" },
  project: "",
  lines,
  cardFeePercent: 0,
  notes: "",
} as unknown as Parameters<typeof inv.createInvoice>[0];

await check("invoice → A/R + income; payment → clears A/R; cash basis moves income to payment date", async () => {
  const i = await inv.createInvoice(base);
  const r1 = await Y.syncInvoices();
  assert.equal(r1.invoicesBooked, 1);
  const r1b = await Y.syncInvoices();
  assert.equal(r1b.invoicesBooked + r1b.paymentsBooked + r1b.reversed, 0, "second sync books nothing");

  let entries = await S.listEntries();
  const accrual = L.profitLoss(entries, accounts, "2026-12-01", "2026-12-31", "accrual");
  const cash0 = L.profitLoss(entries, accounts, "2026-12-01", "2026-12-31", "cash");
  assert.equal(accrual.totalIncome, 210_000);
  assert.equal(cash0.totalIncome, 0, "nothing paid yet");
  assert.equal(accrual.income.find((r) => r.code === "4000")!.cents, 200_000);
  assert.equal(accrual.income.find((r) => r.code === "4100")!.cents, 10_000);

  await inv.recordPayment(i.id, { paymentIntentId: "off_test1", method: "check", reference: "1042", recordedAt: "2026-12-08T10:00:00Z", amount: 1_000, fee: 0, paidAt: "2026-12-08T10:00:00Z" });
  const r2 = await Y.syncInvoices();
  assert.equal(r2.paymentsBooked, 1);
  entries = await S.listEntries();
  const cash = L.profitLoss(entries, accounts, "2026-12-01", "2026-12-31", "cash");
  assert.equal(cash.totalIncome, 100_000, "$1,000 received");
  assert.equal(cash.income.find((r) => r.code === "4000")!.cents + cash.income.find((r) => r.code === "4100")!.cents, 100_000);
  const bs = L.balanceSheet(entries, accounts, "2026-12-31");
  assert.ok(bs.balanced);
  assert.equal(bs.assets.find((r) => r.code === "1200")!.cents, 110_000, "A/R = 2,100 − 1,000");
  assert.equal(bs.assets.find((r) => r.code === "1100")!.cents, 100_000, "undeposited funds");

  // delete the recorded payment → it is reversed, A/R is whole again
  await inv.deleteRecordedPayment(i.id, "off_test1");
  const r3 = await Y.syncInvoices();
  assert.equal(r3.reversed, 1);
  const bs2 = L.balanceSheet(await S.listEntries(), accounts, "2026-12-31");
  assert.equal(bs2.assets.find((r) => r.code === "1200")!.cents, 210_000);
  assert.ok(!bs2.assets.find((r) => r.code === "1100"));
});

await check("editing an invoice re-books it; voiding reverses it", async () => {
  const [cur] = (await inv.listInvoices()).filter((x) => x.client.name === "Test Co");
  const edited = await inv.saveVersion(cur, { lines: [{ ...lines[0], amount: 2500 }, lines[1]] }, cur.version);
  const r = await Y.syncInvoices();
  assert.equal(r.invoicesRebooked, 1);
  assert.equal(r.reversed, 1);
  let pl = L.profitLoss(await S.listEntries(), accounts, "2026-12-01", "2026-12-31", "accrual");
  assert.equal(pl.totalIncome, 260_000);
  await inv.saveVersion(edited, { voided: true }, edited.version);
  await Y.syncInvoices();
  pl = L.profitLoss(await S.listEntries(), accounts, "2026-12-01", "2026-12-31", "accrual");
  assert.equal(pl.totalIncome, 0);
});

process.env.STRIPE_SECRET_KEY = "sk_live_fake_for_test"; // live board: test-mode payments are ignored
await check("invoice with a card fee: surcharge is its own income, A/R clears at the invoice amount", async () => {
  const i = await inv.createInvoice({ ...base, issueDate: "2026-12-09", client: { ...base.client, name: "Card Co" } });
  await inv.recordPayment(i.id, { paymentIntentId: "pi_cardtest", method: "card", amount: 2163.9, fee: 63.9, paidAt: "2026-12-09T20:00:00Z", livemode: true, chargeId: "ch_x" });
  const i2 = await inv.createInvoice({ ...base, issueDate: "2026-12-09", client: { ...base.client, name: "Test-mode Co" } });
  await inv.recordPayment(i2.id, { paymentIntentId: "pi_testmode", method: "card", amount: 5, fee: 0, paidAt: "2026-12-09T20:00:00Z", livemode: false });
  const r = await Y.syncInvoices();
  assert.equal(r.paymentsBooked, 1, "test-mode payment is not booked");
  const entries = await S.listEntries();
  const pay = entries.find((e) => e.id === "pay_pi_cardtest")!;
  assert.equal(L.entryTotals(pay.lines).debit, 216_390);
  assert.equal(pay.lines.find((l) => l.account === "4900")!.credit, 6_390);
  assert.equal(pay.lines.find((l) => l.account === "1200")!.credit, 210_000);
  assert.equal(pay.lines.find((l) => l.account === "1150")!.debit, 216_390);
});

await check("on a test-key board, test-mode payments are booked so the books match the invoices", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake_for_test";
  const r = await Y.syncInvoices();
  assert.equal(r.paymentsBooked, 1);
  const ar = L.arAging((await inv.listInvoices()).filter((i) => i.status === "open").map((i) => ({ id: i.id, number: i.number, client: i.client.name, issueDate: i.issueDate, dueDate: i.dueDate, balanceCents: Math.round(i.balance * 100) })), "2026-12-31").total;
  const bs = L.balanceSheet(await S.listEntries(), accounts, "2026-12-31");
  assert.equal(bs.assets.find((x) => x.code === "1200")!.cents, ar, "A/R in the books equals open invoice balances");
  delete process.env.STRIPE_SECRET_KEY;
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
