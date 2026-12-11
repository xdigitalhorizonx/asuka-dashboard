/**
 * Tests for Customers → Email blasts (src/lib/email): address parsing, merge tags, the footer,
 * the MIME each recipient gets, signed unsubscribe links, opt-outs, and batch sending — that a
 * batch goes out once, one message per person, and skips anyone who unsubscribed.
 *
 * Sending is exercised against a stand-in for Google's token + Gmail endpoints on 127.0.0.1
 * (the GOOGLE_OAUTH_TOKEN_URL / GMAIL_SEND_URL seams), with storage in a temp local dir.
 * Run:  npx tsx scripts/test-email.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Isolated storage + secrets before the modules read them.
const home = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "email-test-"));
process.chdir(tmp);
delete process.env.BLOB_READ_WRITE_TOKEN;
process.env.ASUKA_SESSION_SECRET = "test-secret-for-email-links";
process.env.GOOGLE_CLIENT_ID = "cid";
process.env.GOOGLE_CLIENT_SECRET = "csecret";
delete process.env.BOARD_PUBLIC_ORIGIN;

const shared = await import("../src/lib/email/shared.ts");
const mime = await import("../src/lib/email/mime.ts");
const server = await import("../src/lib/email/server.ts");
const attach = await import("../src/lib/email/attachments.ts");
const attachShared = await import("../src/lib/email/attachments-shared.ts");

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

/** Decode one base64 body part of a built message. */
function part(raw: string, type: string): string {
  const i = raw.indexOf(`Content-Type: ${type}`);
  assert.ok(i >= 0, `no ${type} part`);
  const body = raw.slice(raw.indexOf("\r\n\r\n", i) + 4, raw.indexOf("\r\n--", i));
  return Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8");
}

console.log("addresses + merge tags");
await test("splitEmails normalizes, de-duplicates and drops junk", () => {
  assert.deepEqual(shared.splitEmails(" A@X.com, b@y.co;  a@x.com <c@z.org> nope mailto:D@w.io "), ["a@x.com", "b@y.co", "c@z.org", "d@w.io"]);
  assert.equal(shared.isEmail("no@tld"), false);
  assert.equal(shared.isEmail("first.last+tag@sub.example.com"), true);
});
await test("merge tags fill per person, with fallbacks, escaped in HTML only", () => {
  const v = { name: "Ana <B> Ruiz", company: "Tahoe & Co", email: "ana@x.com" };
  assert.equal(shared.fillMergeTags("Hi {{first_name|there}} at {{ company }}", v, true), "Hi Ana at Tahoe &amp; Co");
  assert.equal(shared.fillMergeTags("{{name}}", v, true), "Ana &lt;B&gt; Ruiz");
  assert.equal(shared.fillMergeTags("Hi {{first_name|there}}, {{company}}", { name: "", company: "", email: "" }, false), "Hi there, ");
  assert.equal(shared.fillMergeTags("{{unknown}}", v, false), "{{unknown}}");
  assert.equal(shared.usesMergeTags("x {{FIRST_NAME}}"), true);
  assert.equal(shared.usesMergeTags("x {{other}}"), false);
});
await test("footer goes inside </body> of a full document, after a fragment", () => {
  assert.equal(shared.withFooter("<html><body><p>x</p></body></html>", "<F>"), "<html><body><p>x</p><F></body></html>");
  assert.equal(shared.withFooter("<p>x</p>", "<F>"), "<p>x</p><F>");
  const f = shared.footerHtml({ sender: "Digital Horizon", address: "Carson City, NV", unsubscribeUrl: "https://e.x/u?u=a&b" });
  assert.match(f, /Digital Horizon · Carson City, NV/);
  assert.match(f, /href="https:\/\/e\.x\/u\?u=a&amp;b"/);
});

console.log("MIME");
await test("one recipient, encoded headers, one-click unsubscribe, both parts", () => {
  const raw = mime.buildMime(
    { fromName: "Digital Horizon", fromEmail: "brandon@digitalhorizon.dev", to: "ana@x.com", subject: "Winter promo ❄️", html: "<p>Hi Ana — <a href='https://dh.dev'>see</a></p>", text: "Hi Ana", unsubscribeUrl: "https://dh.dev/u?u=k.s" },
    "BOUND"
  );
  assert.match(raw, /^From: "Digital Horizon" <brandon@digitalhorizon\.dev>\r\n/);
  assert.match(raw, /\r\nTo: ana@x\.com\r\n/);
  assert.match(raw, /\r\nSubject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/);
  assert.equal(Buffer.from(/Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(raw)![1], "base64").toString("utf8"), "Winter promo ❄️");
  assert.match(raw, /\r\nList-Unsubscribe: <https:\/\/dh\.dev\/u\?u=k\.s>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/);
  assert.match(raw, /Content-Type: multipart\/alternative; boundary="BOUND"/);
  assert.equal(part(raw, "text/plain"), "Hi Ana");
  assert.equal(part(raw, "text/html"), "<p>Hi Ana — <a href='https://dh.dev'>see</a></p>");
  assert.ok(raw.endsWith("--BOUND--\r\n"));
  assert.ok(!/\r\n(Cc|Bcc):/i.test(raw));
});
await test("header injection is neutralized; several recipients are refused", () => {
  const raw = mime.buildMime({ fromName: "X\r\nBcc: evil@x.com", fromEmail: "a@b.co", to: "ana@x.com", subject: "Hi\r\nBcc: evil@x.com", html: "", text: "" }, "B");
  assert.ok(!/\r\nBcc:/i.test(raw));
  assert.throws(() => mime.buildMime({ fromName: "", fromEmail: "a@b.co", to: "a@x.com, b@x.com", subject: "s", html: "", text: "" }));
});
await test("htmlToText keeps words, links and line breaks; drops styles", () => {
  const t = mime.htmlToText(`<html><head><style>p{color:red}</style><title>T</title></head><body><h1>Big&nbsp;news</h1><p>Line one<br>Line two</p><ul><li>A</li><li>B</li></ul><a href="https://dh.dev/x">Book now</a> &amp; save &#8212; &rsquo;</body></html>`);
  assert.equal(t, "Big news\n\nLine one\nLine two\n\n• A\n• B\n\nBook now (https://dh.dev/x) & save — ’");
});

console.log("unsubscribe links + opt-outs");
await test("tokens verify, carry no address, and reject tampering", async () => {
  const tok = await server.unsubscribeToken("Ana@X.com ");
  assert.match(tok, /^[0-9a-f]{32}\.[A-Za-z0-9_-]{22}$/);
  assert.ok(!tok.includes("ana"));
  assert.equal(await server.verifyUnsubscribeToken(tok), await server.optoutKey("ana@x.com"));
  const [k, s] = tok.split(".");
  assert.equal(await server.verifyUnsubscribeToken(`${k}.${s.slice(0, -1)}${s.endsWith("A") ? "B" : "A"}`), null);
  assert.equal(await server.verifyUnsubscribeToken(`${"0".repeat(32)}.${s}`), null);
  assert.equal(await server.verifyUnsubscribeToken(null), null);
});
await test("opt-outs are idempotent and reversible", async () => {
  const key = await server.optoutKey("ana@x.com");
  await server.addOptout(key, "link");
  await server.addOptout(key, "one-click");
  assert.ok((await server.listOptoutKeys()).has(key));
  assert.equal(await server.removeOptout(key), true);
  assert.ok(!(await server.listOptoutKeys()).has(key));
  assert.equal(await server.removeOptout(key), false);
});
await test("unsubscribe links use the public address when BOARD_PUBLIC_ORIGIN is set", () => {
  assert.equal(server.unsubscribeBase("http://localhost:3000"), "http://localhost:3000/api/public/unsubscribe");
  process.env.BOARD_PUBLIC_ORIGIN = "https://digitalhorizon.dev/";
  assert.equal(server.unsubscribeBase("http://whatever"), "https://digitalhorizon.dev/centraldogma/api/public/unsubscribe");
  delete process.env.BOARD_PUBLIC_ORIGIN;
});

console.log("attachments");
await test("a message with attachments: mixed wraps alternative, files intact, names encoded", () => {
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10, 0x80]);
  const raw = mime.buildMime(
    { fromName: "DH", fromEmail: "brandon@digitalhorizon.dev", to: "ana@x.com", subject: "Flyer", html: "<p>Hi</p>", text: "Hi", attachments: [{ name: "Winter flyer.pdf", type: "application/pdf", data: pdf }, { name: "Año nuevo.txt", type: "text/plain", data: Buffer.from("hola") }] },
    "BOUND"
  );
  assert.match(raw, /\r\nContent-Type: multipart\/mixed; boundary="BOUND"\r\n/);
  assert.match(raw, /\r\n--BOUND\r\nContent-Type: multipart\/alternative; boundary="BOUND-alt"\r\n/);
  assert.equal(part(raw, "text/plain; charset"), "Hi");
  assert.equal(part(raw, "text/html"), "<p>Hi</p>");
  assert.match(raw, /Content-Type: application\/pdf; name="Winter flyer\.pdf"\r\nContent-Disposition: attachment; filename="Winter flyer\.pdf"\r\n/);
  assert.match(raw, /Content-Disposition: attachment; filename="A_o nuevo\.txt"; filename\*=UTF-8''A%C3%B1o%20nuevo\.txt\r\n/);
  const pdfB64 = /filename="Winter flyer\.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n([^-]+)\r\n--/.exec(raw)![1];
  assert.deepEqual(Buffer.from(pdfB64.replace(/\r\n/g, ""), "base64"), pdf, "binary bytes survive");
  assert.ok(raw.endsWith("\r\n--BOUND--\r\n"));
  assert.equal((raw.match(/--BOUND-alt--/g) || []).length, 1);
});
await test("no attachments → the same plain multipart/alternative message as before", () => {
  const raw = mime.buildMime({ fromName: "DH", fromEmail: "a@b.co", to: "ana@x.com", subject: "s", html: "<p>x</p>", text: "x", attachments: [] }, "B");
  assert.match(raw, /Content-Type: multipart\/alternative; boundary="B"/);
  assert.ok(!raw.includes("multipart/mixed"));
});
await test("attachments are checked against storage: exists, allowed, within the limit", async () => {
  const a = await attach.saveAttachment("AAAAAAAAAAAAAAA1", "Price list.pdf", Buffer.from("pdf bytes"), "application/pdf");
  assert.deepEqual(a, { id: "AAAAAAAAAAAAAAA1", name: "Price list.pdf", size: 9, type: "application/pdf" });
  // the browser's claimed size and name are ignored; storage is the truth
  const [r] = await attach.resolveAttachments([{ id: a.id, name: "evil.exe", size: 1, type: "application/pdf" }]);
  assert.equal(r.name, "Price list.pdf");
  assert.equal(r.size, 9);
  await assert.rejects(attach.resolveAttachments([{ id: "ZZZZZZZZZZZZZZZZ", name: "gone.pdf" }]), /isn't in storage/);
  await assert.rejects(attach.resolveAttachments([{ id: "../../etc/passwd" }]), /invalid/);
  await attach.saveAttachment("AAAAAAAAAAAAAAA2", "setup.exe", Buffer.from("MZ"), "");
  await assert.rejects(attach.resolveAttachments([{ id: "AAAAAAAAAAAAAAA2" }]), /Gmail blocks/);
  await attach.saveAttachment("AAAAAAAAAAAAAAA3", "big.bin", Buffer.alloc(attachShared.ATTACH_MAX_TOTAL), "");
  await assert.rejects(attach.resolveAttachments([{ id: a.id }, { id: "AAAAAAAAAAAAAAA3" }]), /the limit is/);
  assert.deepEqual(await attach.resolveAttachments(undefined), []);
});
await test("big attachments mean smaller send batches", () => {
  assert.equal(attachShared.batchSizeFor(0), 10);
  assert.equal(attachShared.batchSizeFor(100 * 1024), 10);
  assert.equal(attachShared.batchSizeFor(5 * 1024 * 1024), 3);
  assert.equal(attachShared.batchSizeFor(15 * 1024 * 1024), 1);
});

console.log("sending (stand-in Gmail on 127.0.0.1)");
const sent: { auth: string; raw: string; type: string }[] = [];
let tokenCalls = 0;
let failNext = 0;
const stub = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/token") {
      tokenCalls++;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "at-1", expires_in: 3600 }));
      return;
    }
    if (failNext > 0) {
      failNext--;
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Invalid To header" } }));
      return;
    }
    // The upload form of messages.send: the raw RFC 822 message is the request body.
    sent.push({ auth: String(req.headers.authorization), raw: body, type: String(req.headers["content-type"]) });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: `g${sent.length}` }));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const port = (stub.address() as { port: number }).port;
process.env.GOOGLE_OAUTH_TOKEN_URL = `http://127.0.0.1:${port}/token`;
process.env.GMAIL_SEND_URL = `http://127.0.0.1:${port}/send`;
const auth = { refreshToken: "rt", scopes: [], via: "vault" as const };

const people = Array.from({ length: 12 }, (_, i) => ({ email: `p${i}@example.com`, name: i === 0 ? "Ana Ruiz" : "", company: i === 0 ? "Tahoe Co" : "" }));
let blastId = "";
await test("a 12-person blast sends 10 + 2, one message per person, personalized", async () => {
  const b = await server.createBlast({ fromName: "Digital Horizon", fromEmail: "brandon@digitalhorizon.dev", subject: "Hi {{first_name|there}}", html: "<p>Hello {{first_name|there}} from {{company|us}}</p>", footerAddress: "Carson City, NV", unsubscribeBase: "https://dh.dev/u", recipients: people, skipped: [] });
  blastId = b.id;
  assert.equal(server.batchCount(b), 2);
  // p3 unsubscribes after the blast was created: must still be skipped.
  await server.addOptout(await server.optoutKey("p3@example.com"), "link");
  const r0 = await server.sendBatch(auth, b, 0);
  const r1 = await server.sendBatch(auth, b, 1);
  assert.equal(r0.length, 10);
  assert.equal(r1.length, 2);
  assert.equal(r0.find((r) => r.email === "p3@example.com")?.status, "unsubscribed");
  assert.equal(sent.length, 11);
  for (const m of sent) {
    assert.equal(m.auth, "Bearer at-1");
    assert.equal(m.type, "message/rfc822");
    assert.equal((m.raw.match(/\r\nTo: /g) || []).length, 1);
  }
  assert.ok(!sent.some((m) => m.raw.includes("To: p3@example.com")));
  const ana = sent.find((m) => m.raw.includes("To: p0@example.com"))!.raw;
  assert.match(ana, /Subject: Hi Ana\r\n/);
  assert.match(part(ana, "text/html"), /Hello Ana from Tahoe Co/);
  const other = sent.find((m) => m.raw.includes("To: p5@example.com"))!.raw;
  assert.match(other, /Subject: Hi there\r\n/);
  assert.match(part(other, "text/html"), /Hello there from us/);
  // each person's unsubscribe link is their own, and it verifies
  const link = /List-Unsubscribe: <([^>]+)>/.exec(other)![1];
  assert.equal(await server.verifyUnsubscribeToken(new URL(link).searchParams.get("u")), await server.optoutKey("p5@example.com"));
  assert.match(part(other, "text/plain"), /Unsubscribe: https:\/\/dh\.dev\/u\?u=/);
  assert.equal(tokenCalls, 1);
});
await test("a batch can never be sent twice", async () => {
  const found = await server.readBlast(blastId);
  await assert.rejects(server.sendBatch(auth, found!.blast, 0), server.BatchClaimedError);
  assert.equal(sent.length, 11);
});
await test("history records sent, skipped and claimed batches", async () => {
  const [s] = await server.listBlasts();
  assert.equal(s.id, blastId);
  assert.equal(s.total, 12);
  assert.equal(s.sent, 11);
  assert.equal(s.unsubscribed, 1);
  assert.deepEqual(s.claimed, [0, 1]);
  assert.deepEqual(s.done, [0, 1]);
});
await test("a Gmail refusal is recorded per person and the rest still go", async () => {
  const b = await server.createBlast({ fromName: "DH", fromEmail: "brandon@digitalhorizon.dev", subject: "s", html: "<p>x</p>", footerAddress: "", unsubscribeBase: "https://dh.dev/u", recipients: people.slice(4, 7), skipped: [] });
  failNext = 1;
  const r = await server.sendBatch(auth, b, 0);
  assert.equal(r[0].status, "failed");
  assert.match(r[0].error!, /Invalid To header/);
  assert.deepEqual(r.slice(1).map((x) => x.status), ["sent", "sent"]);
});

await test("a blast with an attachment: every person gets the file; batch size follows its size", async () => {
  const before = sent.length;
  const file = await attach.saveAttachment("BBBBBBBBBBBBBBB1", "Spring flyer.pdf", Buffer.from("%PDF-1.7 flyer"), "application/pdf");
  const b = await server.createBlast({ fromName: "DH", fromEmail: "brandon@digitalhorizon.dev", subject: "Flyer", html: "<p>See attached</p>", footerAddress: "", unsubscribeBase: "https://dh.dev/u", recipients: people.slice(8, 11), skipped: [], attachments: [file], batchSize: 2 });
  assert.equal(server.batchCount(b), 2);
  const s0 = await server.sendBatch(auth, b, 0);
  const s1 = await server.sendBatch(auth, b, 1);
  assert.deepEqual([...s0, ...s1].map((x) => x.status), ["sent", "sent", "sent"]);
  const mine = sent.slice(before);
  assert.equal(mine.length, 3);
  for (const m of mine) {
    assert.match(m.raw, /Content-Disposition: attachment; filename="Spring flyer\.pdf"/);
    assert.ok(m.raw.includes(Buffer.from("%PDF-1.7 flyer").toString("base64")));
    assert.equal((m.raw.match(/\r\nTo: /g) || []).length, 1);
  }
  const summary = (await server.readBlast(b.id))!.summary;
  assert.equal(summary.batchSize, 2);
  assert.deepEqual(summary.attachments.map((a) => a.name), ["Spring flyer.pdf"]);
});
await test("a missing attachment stops the batch before it is claimed, so it can be resumed", async () => {
  const b = await server.createBlast({ fromName: "DH", fromEmail: "brandon@digitalhorizon.dev", subject: "s", html: "<p>x</p>", footerAddress: "", unsubscribeBase: "https://dh.dev/u", recipients: people.slice(0, 1), skipped: [], attachments: [{ id: "CCCCCCCCCCCCCCC1", name: "lost.pdf", size: 3, type: "application/pdf" }] });
  const before = sent.length;
  await assert.rejects(server.sendBatch(auth, b, 0), /missing from storage/);
  assert.equal(sent.length, before, "nothing sent");
  assert.deepEqual((await server.readBlast(b.id))!.summary.claimed, [], "batch not claimed");
});

stub.close();
process.chdir(home);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch {
  // Windows can hold a handle briefly; a leftover temp dir isn't a test failure
}
console.log(`\n${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
