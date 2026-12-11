/**
 * Customers → Email blasts, server side.
 *
 * Sending: Gmail API users.messages.send as the board's Google account
 * (brandon@digitalhorizon.dev), one message per recipient, with the gmail.send scope from the
 * in-app Connect (lib/google.ts → gmailAuthFor). Copies land in that mailbox's Sent folder and
 * replies come back to it.
 *
 * Storage (write-once objects, lib/blobstore.ts — never the board's JSON vault, which the
 * browser overwrites wholesale):
 *   email/optouts/<key>.json            one per unsubscribed address; <key> = first 32 hex of
 *                                       sha-256(address), so no address is stored at rest
 *   email/blasts/<id>/blast.json        what was sent and to whom (written when sending starts)
 *   email/blasts/<id>/lock-<n>.json     claimed before batch n goes out: a retried or doubled
 *                                       request can never send the same batch twice
 *   email/blasts/<id>/result-<n>.json   per-recipient outcome of batch n
 */
import { ObjectExistsError, ROOT, deleteObjects, listObjects, putObject, randomId, readObjectJson, type StoredObject } from "../blobstore";
import { GoogleApiError, accessToken, googleAccount, type GoogleAuth } from "../google";
import { MOUNT } from "../mount";
import { seller } from "../invoice/seller";
import { buildMime, htmlToText } from "./mime";
import { loadAttachments } from "./attachments";
import type { EmailAttachment } from "./attachments-shared";
import { BATCH_SIZE, emailHash, fillMergeTags, footerHtml, footerText, withFooter, type MergeVars } from "./shared";

const OPTOUTS = `${ROOT}/email/optouts/`;
const BLASTS = `${ROOT}/email/blasts/`;

// ───────────────────────── sender + footer ─────────────────────────

/** Who blasts come from. Always the connected Google account: Gmail refuses any other From. */
export function senderEmail(): string {
  return googleAccount();
}

export function defaultFromName(): string {
  return process.env.BLAST_FROM_NAME || seller().name;
}

/**
 * The mailing address in every blast's footer (CAN-SPAM wants a valid postal address:
 * street or PO box). BLAST_POSTAL_ADDRESS sets it; until then the footer carries the city
 * the invoices print, and `addressComplete` is false so the composer can say so.
 */
export function footerAddress(): { address: string; complete: boolean } {
  const env = (process.env.BLAST_POSTAL_ADDRESS || "").trim();
  return env ? { address: env, complete: true } : { address: seller().city, complete: false };
}

// ───────────────────────── unsubscribe links ─────────────────────────

function linkSecret(): string {
  const s = process.env.EMAIL_LINK_SECRET || process.env.ASUKA_SESSION_SECRET || process.env.ASUKA_DASHBOARD_PASSWORD || "";
  if (!s) throw new Error("Set ASUKA_SESSION_SECRET (or EMAIL_LINK_SECRET) so unsubscribe links can be signed");
  return s;
}

async function hmac(msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`email-unsubscribe:${linkSecret()}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg))).toString("base64url").slice(0, 22);
}

export async function optoutKey(email: string): Promise<string> {
  return (await emailHash(email)).slice(0, 32);
}

/** `<key>.<sig>` — identifies the address without containing it. */
export async function unsubscribeToken(email: string): Promise<string> {
  const key = await optoutKey(email);
  return `${key}.${await hmac(key)}`;
}

/** The opt-out key a token stands for, or null when it was not signed by this deployment. */
export async function verifyUnsubscribeToken(token: string | null): Promise<string | null> {
  const m = /^([0-9a-f]{32})\.([A-Za-z0-9_-]{22})$/.exec(token || "");
  if (!m) return null;
  const expected = await hmac(m[1]);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0 ? m[1] : null;
}

/**
 * Where unsubscribe links point. On production the board's public address
 * (BOARD_PUBLIC_ORIGIN = https://digitalhorizon.dev): the site forwards /centraldogma/api/* here,
 * so the link never shows this project's vercel.app host. Elsewhere (local, previews) this host.
 */
export function unsubscribeBase(requestOrigin: string): string {
  const pub = (process.env.BOARD_PUBLIC_ORIGIN || "").replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/.test(pub) ? `${pub}${MOUNT}/api/public/unsubscribe` : `${requestOrigin}/api/public/unsubscribe`;
}

// ───────────────────────── opt-outs ─────────────────────────

export async function listOptoutKeys(): Promise<Set<string>> {
  const objs = await listObjects(OPTOUTS);
  return new Set(objs.map((o) => o.pathname.slice(OPTOUTS.length).replace(/\.json$/, "")).filter((k) => /^[0-9a-f]{32}$/.test(k)));
}

/** Record an opt-out. Idempotent: unsubscribing twice is not an error. */
export async function addOptout(key: string, source: "link" | "one-click" | "board"): Promise<void> {
  if (!/^[0-9a-f]{32}$/.test(key)) throw new Error("bad opt-out key");
  try {
    await putObject(`${OPTOUTS}${key}.json`, JSON.stringify({ at: new Date().toISOString(), source }), { contentType: "application/json" });
  } catch (err) {
    if (!(err instanceof ObjectExistsError)) throw err;
  }
}

export async function removeOptout(key: string): Promise<boolean> {
  const objs = (await listObjects(`${OPTOUTS}${key}`)).filter((o) => o.pathname === `${OPTOUTS}${key}.json`);
  await deleteObjects(objs);
  return objs.length > 0;
}

// ───────────────────────── blasts ─────────────────────────

export interface BlastRecipient extends MergeVars {
  customerId?: string;
}

export interface Blast {
  id: string;
  createdAt: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  html: string;
  footerAddress: string;
  unsubscribeBase: string;
  recipients: BlastRecipient[];
  /** Left out when the blast was created, with why (unsubscribed, duplicate, invalid). */
  skipped: { email: string; reason: string }[];
  /** Files every recipient gets (absent on blasts from before attachments). */
  attachments?: EmailAttachment[];
  /** Recipients per send request; smaller when attachments are big. Absent = BATCH_SIZE. */
  batchSize?: number;
}

export interface RecipientResult {
  email: string;
  status: "sent" | "failed" | "unsubscribed";
  gmailId?: string;
  error?: string;
}

interface BatchResult {
  batch: number;
  at: string;
  results: RecipientResult[];
}

export interface BlastSummary {
  id: string;
  createdAt: string;
  subject: string;
  fromName: string;
  html: string;
  attachments: EmailAttachment[];
  batchSize: number;
  total: number;
  batches: number;
  sent: number;
  failed: number;
  unsubscribed: number;
  skipped: Blast["skipped"];
  /** Batches already claimed (sent or in flight) — the composer resumes from the first one not here. */
  claimed: number[];
  /** Batches with a written outcome. */
  done: number[];
  results: RecipientResult[];
}

const pad = (n: number) => String(n).padStart(4, "0");

export function batchSizeOf(b: Pick<Blast, "batchSize">): number {
  return b.batchSize && b.batchSize > 0 ? Math.floor(b.batchSize) : BATCH_SIZE;
}

export function batchCount(b: Pick<Blast, "recipients" | "batchSize">): number {
  return Math.ceil(b.recipients.length / batchSizeOf(b));
}

export async function createBlast(input: Omit<Blast, "id" | "createdAt">): Promise<Blast> {
  // Time-sortable id: newest last in a pathname listing.
  const blast: Blast = { ...input, id: `${Date.now().toString(36)}${randomId(10)}`, createdAt: new Date().toISOString() };
  await putObject(`${BLASTS}${blast.id}/blast.json`, JSON.stringify(blast), { contentType: "application/json" });
  return blast;
}

function groupBlasts(objs: StoredObject[]): Map<string, StoredObject[]> {
  const by = new Map<string, StoredObject[]>();
  for (const o of objs) {
    const id = o.pathname.slice(BLASTS.length).split("/")[0];
    if (!/^[A-Za-z0-9]+$/.test(id)) continue;
    by.set(id, [...(by.get(id) || []), o]);
  }
  return by;
}

async function summarize(id: string, objs: StoredObject[]): Promise<BlastSummary | null> {
  const metaObj = objs.find((o) => o.pathname.endsWith("/blast.json"));
  if (!metaObj) return null;
  const blast = await readObjectJson<Blast>(metaObj);
  if (!blast) return null;
  const claimed: number[] = [];
  const done: number[] = [];
  const results: RecipientResult[] = [];
  for (const o of objs) {
    const lock = /\/lock-(\d+)\.json$/.exec(o.pathname);
    if (lock) claimed.push(Number(lock[1]));
    const res = /\/result-(\d+)\.json$/.exec(o.pathname);
    if (res) {
      const r = await readObjectJson<BatchResult>(o);
      if (r) {
        done.push(Number(res[1]));
        results.push(...r.results);
      }
    }
  }
  return {
    id,
    createdAt: blast.createdAt,
    subject: blast.subject,
    fromName: blast.fromName,
    html: blast.html,
    attachments: blast.attachments || [],
    batchSize: batchSizeOf(blast),
    total: blast.recipients.length,
    batches: batchCount(blast),
    sent: results.filter((r) => r.status === "sent").length,
    failed: results.filter((r) => r.status === "failed").length,
    unsubscribed: results.filter((r) => r.status === "unsubscribed").length,
    skipped: blast.skipped,
    claimed: claimed.sort((a, b) => a - b),
    done: done.sort((a, b) => a - b),
    results,
  };
}

/** Newest first. */
export async function listBlasts(limit = 20): Promise<BlastSummary[]> {
  const by = groupBlasts(await listObjects(BLASTS));
  const ids = [...by.keys()].sort().reverse().slice(0, limit);
  const out = await Promise.all(ids.map((id) => summarize(id, by.get(id)!)));
  return out.filter((s): s is BlastSummary => !!s);
}

export async function readBlast(id: string): Promise<{ blast: Blast; summary: BlastSummary } | null> {
  if (!/^[A-Za-z0-9]+$/.test(id)) return null;
  const objs = await listObjects(`${BLASTS}${id}/`);
  const metaObj = objs.find((o) => o.pathname === `${BLASTS}${id}/blast.json`);
  if (!metaObj) return null;
  const blast = await readObjectJson<Blast>(metaObj);
  const summary = await summarize(id, objs);
  return blast && summary ? { blast, summary } : null;
}

export class BatchClaimedError extends Error {
  constructor(readonly batch: number) {
    super(`batch ${batch} was already sent`);
    this.name = "BatchClaimedError";
  }
}

/** The finished HTML + text one recipient gets: merge tags filled, footer with their own unsubscribe link. */
export async function renderFor(
  b: Pick<Blast, "subject" | "html" | "fromName" | "footerAddress" | "unsubscribeBase">,
  r: MergeVars,
  opts: { test?: boolean } = {}
): Promise<{ subject: string; html: string; text: string; unsubscribeUrl: string }> {
  const unsubscribeUrl = `${b.unsubscribeBase}?u=${await unsubscribeToken(r.email)}`;
  const footer = { sender: seller().name, address: b.footerAddress, unsubscribeUrl };
  const body = fillMergeTags(b.html, r, true);
  const subject = fillMergeTags(b.subject, r, false);
  return {
    subject: opts.test ? `[TEST] ${subject}` : subject,
    html: withFooter(body, footerHtml(footer)),
    text: htmlToText(body) + footerText(footer),
    unsubscribeUrl,
  };
}

/** The upload form of messages.send takes the raw message (up to 35 MB), so attachments fit. */
const GMAIL_SEND = () => process.env.GMAIL_SEND_URL || "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media";
/** Gmail allows ~2.5 sends/second per user; stay under it. */
const MIN_GAP_MS = 450;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One message out through Gmail. Retries once on rate limiting / a server hiccup, once on a stale token. */
export async function sendViaGmail(auth: GoogleAuth, mime: string): Promise<string> {
  const raw = Buffer.from(mime, "utf8");
  let forceToken = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response;
    try {
      res = await fetch(GMAIL_SEND(), {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessToken(auth, forceToken)}`, "Content-Type": "message/rfc822" },
        body: raw,
        cache: "no-store",
      });
    } catch (err) {
      if (err instanceof GoogleApiError) throw err;
      if (attempt < 2) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      throw new GoogleApiError("Couldn't reach Gmail (network error) — nothing was sent to this address");
    }
    if (res.ok) return ((await res.json()) as { id: string }).id;
    const detail = await res.text().catch(() => "");
    let msg = "";
    try {
      msg = (JSON.parse(detail) as { error?: { message?: string } }).error?.message || "";
    } catch {
      msg = detail.slice(0, 200);
    }
    if (res.status === 401 && !forceToken) {
      forceToken = true;
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    throw new GoogleApiError(`Gmail refused the message (HTTP ${res.status}${msg ? `: ${msg}` : ""})`, res.status);
  }
  throw new GoogleApiError("Gmail kept refusing the message");
}

/**
 * Send batch `n` of a blast. The lock object is written first, so the same batch can never go
 * out twice (double-click, retry, second tab). Opt-outs are re-checked at send time: someone
 * who unsubscribed after the blast was created is not mailed.
 */
export async function sendBatch(auth: GoogleAuth, blast: Blast, n: number): Promise<RecipientResult[]> {
  const size = batchSizeOf(blast);
  const slice = blast.recipients.slice(n * size, (n + 1) * size);
  if (!slice.length) throw new Error(`batch ${n} is out of range`);
  // Read the files before claiming the batch: a missing one fails the request, and the batch
  // stays unclaimed so Resume can send it once the problem is fixed.
  const attachments = await loadAttachments(blast.attachments);
  try {
    await putObject(`${BLASTS}${blast.id}/lock-${pad(n)}.json`, JSON.stringify({ at: new Date().toISOString() }), { contentType: "application/json" });
  } catch (err) {
    if (err instanceof ObjectExistsError) throw new BatchClaimedError(n);
    throw err;
  }
  const optouts = await listOptoutKeys();
  const results: RecipientResult[] = [];
  let last = 0;
  for (const r of slice) {
    if (optouts.has(await optoutKey(r.email))) {
      results.push({ email: r.email, status: "unsubscribed" });
      continue;
    }
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const m = await renderFor(blast, r);
      const mime = buildMime({ fromName: blast.fromName, fromEmail: blast.fromEmail, to: r.email, subject: m.subject, html: m.html, text: m.text, unsubscribeUrl: m.unsubscribeUrl, attachments });
      results.push({ email: r.email, status: "sent", gmailId: await sendViaGmail(auth, mime) });
    } catch (err) {
      results.push({ email: r.email, status: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }
  const out: BatchResult = { batch: n, at: new Date().toISOString(), results };
  await putObject(`${BLASTS}${blast.id}/result-${pad(n)}.json`, JSON.stringify(out), { contentType: "application/json" });
  return results;
}

/** The summary of a blast that was just created (nothing claimed or sent yet). */
export function summarizeNew(blast: Blast): BlastSummary {
  return {
    id: blast.id,
    createdAt: blast.createdAt,
    subject: blast.subject,
    fromName: blast.fromName,
    html: blast.html,
    attachments: blast.attachments || [],
    batchSize: batchSizeOf(blast),
    total: blast.recipients.length,
    batches: batchCount(blast),
    sent: 0,
    failed: 0,
    unsubscribed: 0,
    skipped: blast.skipped,
    claimed: [],
    done: [],
    results: [],
  };
}
