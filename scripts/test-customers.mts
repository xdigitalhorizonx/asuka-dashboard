/**
 * Tests for customers holding several phones and emails (src/lib/types.ts): old one-value
 * records upgrade without losing anything, the main phone/email stays first (invoices and
 * Stripe use it), an old board tab can't wipe the extras, and every address is matched
 * for Stripe, invoices and email blasts.
 * Run:  npx tsx scripts/test-customers.mts
 */
import assert from "node:assert/strict";

const types = await import("../src/lib/types.ts");
const stripe = await import("../src/lib/stripe.ts");
const invoices = await import("../src/lib/invoice/customers.ts");
const shared = await import("../src/lib/email/shared.ts");
type Customer = import("../src/lib/types.ts").Customer;

let passed = 0;
const failed: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed.push(name);
    console.log(`  FAIL  ${name}`);
    console.log(String(err instanceof Error ? (err.stack ?? err.message) : err).replace(/^/gm, "        "));
  }
}

const base = { id: "c1", company: "Tahoe Tile", contact: "Ana", address: "", website: "", notes: "", transactions: [] };
const values = (l: { value: string }[]) => l.map((e) => e.value);

await test("an old one-phone, one-email customer becomes one-entry lists", () => {
  const c = types.normalizeCustomer({ ...base, phone: "775-555-0100", email: "ana@tahoe.test" });
  assert.deepEqual(c.phones, [{ value: "775-555-0100", label: "" }]);
  assert.deepEqual(c.emails, [{ value: "ana@tahoe.test", label: "" }]);
  assert.equal(c.phone, "775-555-0100");
  assert.equal(c.email, "ana@tahoe.test");
});

await test("an old comma-separated email field splits into separate addresses", () => {
  const c = types.normalizeCustomer({ ...base, phone: "", email: "ana@tahoe.test, Billing@Tahoe.test" });
  assert.deepEqual(values(c.emails), ["ana@tahoe.test", "Billing@Tahoe.test"]);
  assert.equal(c.email, "ana@tahoe.test", "main email is one address, so invoices accept it");
});

await test("a messy old email field is kept as typed, not chopped into words", () => {
  const c = types.normalizeCustomer({ ...base, phone: "", email: "ana at tahoe dot com" });
  assert.deepEqual(values(c.emails), ["ana at tahoe dot com"]);
});

await test("no phone or email → empty lists and blank main values", () => {
  const c = types.normalizeCustomer({ ...base });
  assert.deepEqual(c.phones, []);
  assert.deepEqual(c.emails, []);
  assert.equal(c.phone, "");
  assert.equal(c.email, "");
});

await test("several phones and emails keep their labels and order, main first", () => {
  const c = types.normalizeCustomer({
    ...base,
    phone: "775-555-0100",
    email: "ana@tahoe.test",
    phones: [{ value: "775-555-0100", label: "Mobile" }, { value: "775-555-0199", label: "Office" }],
    emails: [{ value: "ana@tahoe.test", label: "Work" }, { value: "billing@tahoe.test", label: "Billing" }],
  });
  assert.deepEqual(c.phones, [{ value: "775-555-0100", label: "Mobile" }, { value: "775-555-0199", label: "Office" }]);
  assert.deepEqual(c.emails, [{ value: "ana@tahoe.test", label: "Work" }, { value: "billing@tahoe.test", label: "Billing" }]);
});

await test("Make main: the board's new order sticks", () => {
  const c = types.normalizeCustomer({
    ...base,
    phone: "775-555-0199",
    email: "billing@tahoe.test",
    phones: [{ value: "775-555-0199", label: "Office" }, { value: "775-555-0100", label: "Mobile" }],
    emails: [{ value: "billing@tahoe.test", label: "" }, { value: "ana@tahoe.test", label: "" }],
  });
  assert.equal(c.phone, "775-555-0199");
  assert.equal(c.email, "billing@tahoe.test");
  assert.deepEqual(values(c.phones), ["775-555-0199", "775-555-0100"]);
});

await test("the same number or address twice is stored once (digits / case match)", () => {
  const c = types.normalizeCustomer({
    ...base,
    phone: "(775) 555-0100",
    email: "Ana@Tahoe.test",
    phones: [{ value: "(775) 555-0100", label: "Mobile" }, { value: "775.555.0100", label: "" }, { value: "  ", label: "x" }],
    emails: [{ value: "Ana@Tahoe.test", label: "" }, { value: "ana@tahoe.test", label: "dup" }],
  });
  assert.deepEqual(c.phones, [{ value: "(775) 555-0100", label: "Mobile" }]);
  assert.equal(c.emails.length, 1);
});

await test("a Stripe/invoice fill-in of the main email keeps the extras", () => {
  const before = types.normalizeCustomer({ ...base, phone: "", email: "", emails: [] });
  const filled = types.normalizeCustomer({ ...before, email: "ana@tahoe.test" });
  assert.deepEqual(values(filled.emails), ["ana@tahoe.test"]);
  const withTwo = types.normalizeCustomer({ ...base, phone: "", email: "a@t.test", emails: [{ value: "a@t.test", label: "" }, { value: "b@t.test", label: "" }] });
  const changed = types.normalizeCustomer({ ...withTwo, email: "c@t.test" });
  assert.deepEqual(values(changed.emails), ["c@t.test", "a@t.test", "b@t.test"], "nothing dropped");
});

await test("normalizing twice changes nothing", () => {
  const once = types.normalizeCustomer({ ...base, phone: "775-555-0100", email: "a@t.test, b@t.test", createdAt: "2026-01-01T00:00:00Z" });
  const twice = types.normalizeCustomer(once);
  assert.deepEqual(twice, once);
});

await test("an old board tab posting customers without lists can't wipe the extras", () => {
  const stored: Customer[] = [
    types.normalizeCustomer({ ...base, phone: "1", email: "a@t.test", phones: [{ value: "1", label: "" }, { value: "2", label: "Office" }], emails: [{ value: "a@t.test", label: "" }, { value: "b@t.test", label: "" }] }),
  ];
  const oldTabPost = [{ ...base, phone: "1", email: "a@t.test", notes: "edited in old tab" }];
  const merged = types.normalizeCustomers(types.keepContactLists(oldTabPost, stored));
  assert.deepEqual(values(merged[0].phones), ["1", "2"]);
  assert.deepEqual(values(merged[0].emails), ["a@t.test", "b@t.test"]);
  assert.equal(merged[0].notes, "edited in old tab", "the old tab's other edits still save");
});

await test("a new board tab can remove an extra (posted lists win)", () => {
  const stored: Customer[] = [
    types.normalizeCustomer({ ...base, phone: "1", email: "a@t.test", emails: [{ value: "a@t.test", label: "" }, { value: "b@t.test", label: "" }] }),
  ];
  const post = [{ ...stored[0], emails: [{ value: "a@t.test", label: "" }] }];
  const merged = types.normalizeCustomers(types.keepContactLists(post, stored));
  assert.deepEqual(values(merged[0].emails), ["a@t.test"]);
});

await test("email blasts get every valid address on a customer, normalized", () => {
  const c = types.normalizeCustomer({ ...base, phone: "", email: "Ana@Tahoe.test", emails: [{ value: "Ana@Tahoe.test", label: "" }, { value: "billing@tahoe.test", label: "" }, { value: "not-an-email", label: "" }] });
  assert.deepEqual(shared.blastAddressesOf(c), ["ana@tahoe.test", "billing@tahoe.test"]);
  assert.deepEqual(shared.blastAddressesOf({ email: "x@t.test, y@t.test" }), ["x@t.test", "y@t.test"], "old copies without lists still work");
});

await test("Stripe matches a customer by any of their emails", () => {
  const customers = [types.normalizeCustomer({ ...base, phone: "", email: "a@t.test", emails: [{ value: "a@t.test", label: "" }, { value: "billing@t.test", label: "" }] })];
  const ix = stripe.buildIndex(customers);
  const result = stripe.upsertStripeCustomer(
    customers,
    ix,
    { id: "cus_1", email: "Billing@t.test", name: null, phone: null, address: null, metadata: {}, description: null, created: 1700000000 } as unknown as Parameters<typeof stripe.upsertStripeCustomer>[2],
    "2026-12-11T00:00:00Z"
  );
  assert.equal(result, "updated");
  assert.equal(customers.length, 1, "no duplicate customer created");
  assert.equal(customers[0].stripeCustomerId, "cus_1");
  assert.deepEqual(values(customers[0].emails), ["a@t.test", "billing@t.test"]);
});

await test("an invoice paid by a customer's second email lands on that customer", () => {
  const customers = [types.normalizeCustomer({ ...base, company: "Tahoe Tile", phone: "", email: "a@t.test", emails: [{ value: "a@t.test", label: "" }, { value: "billing@t.test", label: "" }] })];
  const inv = { id: "inv123456789012", number: "1001", client: { name: "Someone Else", email: "BILLING@t.test", phone: "", address: "" } } as unknown as Parameters<typeof invoices.addInvoiceTransaction>[1];
  const pay = { paymentIntentId: "pi_1", chargeId: "ch_1", method: "card", amount: 100, fee: 0, paidAt: "2026-12-11T12:00:00Z" } as Parameters<typeof invoices.addInvoiceTransaction>[2];
  assert.equal(invoices.addInvoiceTransaction(customers, inv, pay), true);
  assert.equal(customers.length, 1, "no duplicate customer created");
  assert.equal(customers[0].transactions.length, 1);
});

console.log(`\n${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
