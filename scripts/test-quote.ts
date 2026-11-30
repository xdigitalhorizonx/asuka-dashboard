/**
 * Tests for live quotes (src/lib/quote): when a link expires, where a quote stands, what the
 * engine's proposal JSON must look like, and — the part that takes money with nobody looking —
 * when a quote may be paid online and exactly what that charges.
 * Run:  npx tsx scripts/test-quote.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { quotePaidMessage } from "@/lib/invoice/notify";
import { deriveInvoice, type Invoice, type InvoiceDoc, type InvoicePayment } from "@/lib/invoice/types";
import { quoteBilling } from "@/lib/quote/billing";
import { QUOTE_DAYS, quoteExpiry, quoteState, validateQuoteProposal, validThroughYmd, QuoteInputError, type QuoteApproval, type QuoteDoc, type QuoteProposal } from "@/lib/quote/types";

let passed = 0;
const failed: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed.push(name);
    console.log(`  FAIL  ${name}`);
    console.log(String(err instanceof Error ? (err.stack ?? err.message) : err).replace(/^/gm, "        "));
  }
}

/** The system prompt's base offer, as the proposal engine emits it (and as the PDF fixtures use it). */
const baseOffer = (): QuoteProposal =>
  validateQuoteProposal(JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "proposals", "base-offer", "proposal.json"), "utf8")));
const fixture = (name: string): QuoteProposal => validateQuoteProposal(JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "proposals", name, "proposal.json"), "utf8")));

console.log("Expiry: seven full days, to the end of the day in Carson City");
test("a quote made mid-afternoon lasts through the 7th day after it", () => {
  // Nov 30, 2026 3:00 pm PST
  const exp = quoteExpiry(new Date("2026-11-30T23:00:00Z"));
  assert.equal(exp.toISOString(), "2026-12-08T08:00:00.000Z"); // midnight PST ending Dec 7
  assert.equal(validThroughYmd(exp.toISOString()), "2026-12-07");
});
test("the Pacific date is used, not the UTC date (an evening quote isn't a day short or long)", () => {
  // Nov 30, 2026 9:30 pm PST = Dec 1 05:30 UTC
  const exp = quoteExpiry(new Date("2026-12-01T05:30:00Z"));
  assert.equal(validThroughYmd(exp.toISOString()), "2026-12-07");
  // Just after midnight Pacific on Dec 1
  assert.equal(validThroughYmd(quoteExpiry(new Date("2026-12-01T08:00:01Z")).toISOString()), "2026-12-08");
});
test("every quote lives at least 7 days and less than 8", () => {
  for (const iso of ["2026-11-30T08:00:00Z", "2026-11-30T23:00:00Z", "2026-12-01T07:59:59Z", "2027-03-10T20:00:00Z", "2027-11-03T20:00:00Z", "2028-02-27T12:00:00Z"]) {
    const made = new Date(iso);
    const days = (quoteExpiry(made).getTime() - made.getTime()) / 86_400_000;
    assert.ok(days >= QUOTE_DAYS && days < QUOTE_DAYS + 1.05, `${iso}: ${days} days`);
  }
});
test("daylight-saving changes inside the week still end at local midnight", () => {
  // Spring forward is Mar 14, 2027: made Mar 10 (PST), expires end of Mar 17 (PDT, UTC-7).
  assert.equal(quoteExpiry(new Date("2027-03-10T20:00:00Z")).toISOString(), "2027-03-18T07:00:00.000Z");
  // Fall back is Nov 7, 2027: made Nov 3 (PDT), expires end of Nov 10 (PST, UTC-8).
  assert.equal(quoteExpiry(new Date("2027-11-03T20:00:00Z")).toISOString(), "2027-11-11T08:00:00.000Z");
});

console.log("Where a quote stands");
const doc = (over: Partial<QuoteDoc> = {}): QuoteDoc => ({
  id: "Q".repeat(24),
  createdAt: "2026-11-30T23:00:00.000Z",
  expiresAt: "2026-12-08T08:00:00.000Z",
  proposal: baseOffer(),
  payOnline: true,
  ...over,
});
const approval: QuoteApproval = { invoiceId: "I".repeat(24), name: "Jamie Baker", email: "jamie@example.test", approvedAt: "2026-12-01T18:00:00.000Z" };
function invoice(payments: InvoicePayment[] = [], voided = false): Invoice {
  const b = quoteBilling(baseOffer());
  assert.ok(b.ok);
  const d: InvoiceDoc = {
    id: approval.invoiceId,
    number: "DH-1042",
    version: 1,
    voided,
    issueDate: "2026-12-01",
    dueDate: "",
    client: { name: "Example Bakery Co.", email: approval.email, phone: "", address: "" },
    project: "",
    lines: b.billing.lines,
    total: b.billing.total,
    cardFeePercent: 0,
    notes: b.billing.notes,
    quote: { id: "Q".repeat(24), approvedBy: approval.name, approvedAt: approval.approvedAt },
    createdAt: approval.approvedAt,
    updatedAt: approval.approvedAt,
  };
  return deriveInvoice(d, payments, []);
}
const card = (amount: number): InvoicePayment => ({ paymentIntentId: "pi_1", chargeId: "ch_1", amount, fee: 0, brand: "visa", last4: "4242", funding: "credit", paidAt: "2026-12-01T18:05:00.000Z" });
const before = new Date("2026-12-07T23:00:00Z");
const after = new Date("2026-12-08T08:00:00Z");
test("open until the expiry instant, expired from it", () => {
  assert.equal(quoteState(doc(), null, null, before), "open");
  assert.equal(quoteState(doc(), null, null, new Date("2026-12-08T07:59:59Z")), "open");
  assert.equal(quoteState(doc(), null, null, after), "expired");
});
test("approved but unpaid still expires", () => {
  assert.equal(quoteState(doc(), approval, invoice(), before), "approved");
  assert.equal(quoteState(doc(), approval, invoice(), after), "expired");
});
test("a paid quote never expires", () => {
  assert.equal(quoteState(doc(), approval, invoice([card(1535)]), new Date("2027-06-01T00:00:00Z")), "paid");
});
test("a quote with a payment on it doesn't expire under the client (part-paid)", () => {
  assert.equal(quoteState(doc(), approval, invoice([card(500)]), after), "approved");
});
test("voiding the invoice withdraws the quote", () => {
  assert.equal(quoteState(doc(), approval, invoice([], true), before), "withdrawn");
});
test("an approval whose invoice is missing reads as open, so approving again can finish it", () => {
  assert.equal(quoteState(doc(), approval, null, before), "open");
});

console.log("What approving charges");
test("base offer: the initial investment, with the monthly line set to repeat", () => {
  const b = quoteBilling(baseOffer());
  assert.ok(b.ok, !b.ok ? b.reason : "");
  assert.equal(b.billing.total, 1535);
  assert.deepEqual(
    b.billing.lines.map((l) => [l.amount, l.recurring?.interval ?? null, l.recurring?.amount ?? null, l.zeroLabel]),
    [
      [1100, null, null, ""],
      [435, "month", 435, ""],
      [0, null, null, "Included"],
      [0, null, null, "FREE"],
      [0, null, null, "FREE"],
      [0, null, null, "FREE"],
    ]
  );
  assert.match(b.billing.notes, /continues at \$435\.00\/mo after the first month/);
});
test("the PDF fixtures that bill cleanly are accepted, with the totals their expected.json carries", () => {
  for (const name of ["base-offer", "long-names", "overflow-14", "free-monthly", "long-client", "totals-page-two", "totals-split-geist", "totals-split-helvetica"]) {
    const expected = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "proposals", name, "expected.json"), "utf8")) as { draft: { total: number; warnings: string[] } };
    const b = quoteBilling(fixture(name));
    if (expected.draft.warnings.length) {
      assert.equal(b.ok, false, `${name}: a draft with warnings must not be payable online`);
    } else {
      assert.ok(b.ok, `${name}: ${!b.ok ? b.reason : ""}`);
      assert.equal(b.billing.total, expected.draft.total, name);
    }
  }
});
test("a price that isn't one amount turns online payment off, and says which line", () => {
  const p = baseOffer();
  p.primaryServices[1].price = "10% of ad spend";
  const b = quoteBilling(p);
  assert.equal(b.ok, false);
  assert.equal(!b.ok ? b.reason : "", "“SEO / GEO & Backlink Overhaul + Maintenance” is priced “10% of ad spend”, which isn't a single amount that can be charged.");
});
test("totals that don't add up turn online payment off", () => {
  const wrong = quoteBilling(fixture("wrong-totals"));
  assert.equal(wrong.ok, false);
  const p = baseOffer();
  p.totals.initialInvestment = "$1,600";
  const b = quoteBilling(p);
  assert.equal(b.ok, false);
  assert.match(!b.ok ? b.reason : "", /charge \$1,535\.00 at approval, but the quote's INITIAL INVESTMENT says \$1,600\.00/);
});
test("an initial investment that can't be read turns online payment off", () => {
  const p = baseOffer();
  p.totals.initialInvestment = "TBD";
  assert.equal(quoteBilling(p).ok, false);
  p.totals.initialInvestment = "";
  assert.equal(quoteBilling(p).ok, false);
});
test("a price whose cadence disagrees with its TYPE is not guessed at", () => {
  const p = baseOffer();
  p.primaryServices[0] = { ...p.primaryServices[0], type: "One-Time", price: "$1,100 / mo" };
  assert.equal(quoteBilling(p).ok, false);
  const q2 = baseOffer();
  q2.primaryServices[1] = { ...q2.primaryServices[1], type: "Quarterly", price: "$435" };
  assert.equal(quoteBilling(q2).ok, false);
});
test("nothing due at approval, or a credit line: no online payment", () => {
  const free = baseOffer();
  free.primaryServices = free.primaryServices.slice(3);
  free.totals = { monthly: "FREE", oneTime: "FREE", initialInvestment: "FREE" };
  assert.equal(quoteBilling(free).ok, false);
  const credit = baseOffer();
  credit.primaryServices.push({ name: "Loyalty credit", description: "", type: "One-Time", price: "-$100", priceNote: "" });
  credit.totals = { monthly: "$435", oneTime: "$1,000", initialInvestment: "$1,435" };
  assert.equal(quoteBilling(credit).ok, false);
});
test("one-time only: charged once, nothing repeats", () => {
  const p = baseOffer();
  p.primaryServices = [p.primaryServices[0], p.primaryServices[5]];
  p.totals = { monthly: "FREE", oneTime: "$1,100", initialInvestment: "$1,100" };
  const b = quoteBilling(p);
  assert.ok(b.ok, !b.ok ? b.reason : "");
  assert.equal(b.billing.total, 1100);
  assert.equal(b.billing.lines.some((l) => l.recurring), false);
  assert.equal(b.billing.notes, "");
});

console.log("What the engine may send");
test("text is trimmed and capped; optional fields default", () => {
  const p = validateQuoteProposal({
    client: "  Acme   Plumbing ",
    proposalDate: "November 30, 2026",
    summary: "x".repeat(5000),
    primaryServices: [{ name: "Site", type: "One-Time", price: "$500", description: null, priceNote: undefined }],
    totals: { monthly: "FREE", oneTime: "$500", initialInvestment: "$500" },
    notes: ["one", "", 7],
    callToActionNote: "Go.",
  });
  assert.equal(p.client, "Acme Plumbing");
  assert.equal(p.summary.length, 2000);
  assert.deepEqual(p.primaryServices[0], { name: "Site", description: "", type: "One-Time", price: "$500", priceNote: "" });
  assert.deepEqual(p.additionalServices, []);
  assert.deepEqual(p.notes, ["one"]);
});
test("no client or no services is refused", () => {
  assert.throws(() => validateQuoteProposal({ primaryServices: [{ name: "x" }] }), QuoteInputError);
  assert.throws(() => validateQuoteProposal({ client: "Acme", primaryServices: [] }), QuoteInputError);
  assert.throws(() => validateQuoteProposal({ client: "Acme", primaryServices: [{ name: "" }] }), QuoteInputError);
  assert.throws(() => validateQuoteProposal(null), QuoteInputError);
});

console.log("The paid-invoice email");
test("it names the client, who approved, what was paid and what repeats, and escapes what the client typed", () => {
  const inv = invoice([{ ...card(1581.05), fee: 46.05 }]);
  inv.quote = { ...inv.quote!, approvedBy: "Jamie <b>Baker</b>" };
  inv.subscriptions = [{ subscriptionId: "sub_1", customerId: "cus_1", interval: "month", amount: 435, startsAt: "2027-01-01T18:05:00.000Z", createdAt: "2026-12-01T18:05:10.000Z" }];
  const m = quotePaidMessage(inv, inv.payments[0]);
  assert.equal(m.subject, "Paid: DH-1042 · Example Bakery Co. · $1,581.05 (quote approved)");
  assert.match(m.text, /Paid: \$1,581\.05 \(includes \$46\.05 card fee\) on December 1, 2026/);
  assert.match(m.text, /Method: Visa credit ••4242/);
  assert.match(m.text, /Invoice: DH-1042 · Paid in full/);
  assert.match(m.text, /Recurring: \$435\.00\/mo from January 1, 2027/);
  assert.match(m.text, /\/quote\/Q{24}/);
  assert.ok(m.html.includes("Jamie &lt;b&gt;Baker&lt;/b&gt;"));
  assert.ok(!m.html.includes("<b>Baker</b>"));
});

console.log(failed.length ? `\nFAIL — ${failed.length} failed: ${failed.join("; ")}` : `\nPASS — ${passed} of ${passed} passed`);
process.exit(failed.length ? 1 : 0);
