import { listObjects, ObjectExistsError, putObject, randomId, readObjectBytes, readObjectJson, ROOT, type StoredObject } from "../blobstore";
import { quoteExpiry, type QuoteApproval, type QuoteBilling, type QuoteDoc, type QuoteProposal } from "./types";

/**
 * Quote storage, write-once like invoices (see lib/invoice/store.ts):
 *   quotes/<id>/doc.json       the quote as published
 *   quotes/<id>/proposal.pdf   the proposal PDF the engine rendered for it
 *   quotes/<id>/approval.json  the client's approval, naming the invoice it made
 * The 24-character id is the only thing guarding a quote link, so nothing here is listed
 * by a guessable name.
 */

const QUOTES_PREFIX = `${ROOT}/quotes/`;
const ID_RE = /^[A-Za-z0-9]{24}$/;
const MAX_PDF_BYTES = 4 * 1024 * 1024;

export function isQuoteId(id: string): boolean {
  return ID_RE.test(id);
}

export interface StoredQuote {
  doc: QuoteDoc;
  approval: QuoteApproval | null;
  pdf: StoredObject | null;
}

const dir = (id: string) => `${QUOTES_PREFIX}${id}/`;

/** These objects never change once written, so an instance can keep them. */
const jsonCache = new Map<string, unknown>();
async function readCached<T>(obj: StoredObject): Promise<T | null> {
  if (jsonCache.has(obj.pathname)) return jsonCache.get(obj.pathname) as T;
  const v = await readObjectJson<T>(obj);
  if (v !== null) {
    if (jsonCache.size > 500) jsonCache.clear();
    jsonCache.set(obj.pathname, v);
  }
  return v;
}

export async function createQuote(input: { proposal: QuoteProposal; payOnline: boolean; payOffReason?: string; billing?: QuoteBilling }, now: Date = new Date()): Promise<QuoteDoc> {
  const id = randomId(24);
  const doc: QuoteDoc = {
    id,
    createdAt: now.toISOString(),
    expiresAt: quoteExpiry(now).toISOString(),
    proposal: input.proposal,
    payOnline: input.payOnline,
    ...(input.payOffReason ? { payOffReason: input.payOffReason } : {}),
    ...(input.payOnline && input.billing ? { billing: input.billing } : {}),
  };
  const path = `${dir(id)}doc.json`;
  await putObject(path, JSON.stringify(doc), { contentType: "application/json" });
  jsonCache.set(path, doc);
  return doc;
}

export async function getQuote(id: string): Promise<StoredQuote | null> {
  if (!isQuoteId(id)) return null;
  const objs = await listObjects(dir(id));
  const find = (name: string) => objs.find((o) => o.pathname === `${dir(id)}${name}`) ?? null;
  const docObj = find("doc.json");
  if (!docObj) return null;
  const doc = await readCached<QuoteDoc>(docObj);
  if (!doc) return null;
  const approvalObj = find("approval.json");
  return { doc, approval: approvalObj ? await readCached<QuoteApproval>(approvalObj) : null, pdf: find("proposal.pdf") };
}

export class QuotePdfError extends Error {}

/** Keep the engine's PDF with the quote. False when one is already there (it is never replaced). */
export async function attachQuotePdf(id: string, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength < 100 || bytes.byteLength > MAX_PDF_BYTES) throw new QuotePdfError("That file is empty or too large to be a proposal.");
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new QuotePdfError("That file isn't a PDF.");
  try {
    await putObject(`${dir(id)}proposal.pdf`, bytes, { contentType: "application/pdf" });
    return true;
  } catch (err) {
    if (err instanceof ObjectExistsError) return false;
    throw err;
  }
}

export async function readQuotePdf(q: StoredQuote): Promise<Buffer | null> {
  return q.pdf ? readObjectBytes(q.pdf) : null;
}

/**
 * Record the client's approval. The first approval wins and is returned to every later
 * caller, so two clicks (or two people on the same link) end up on one invoice.
 */
export async function claimApproval(id: string, wanted: Omit<QuoteApproval, "invoiceId">): Promise<QuoteApproval> {
  const path = `${dir(id)}approval.json`;
  const approval: QuoteApproval = { invoiceId: randomId(24), ...wanted };
  try {
    await putObject(path, JSON.stringify(approval), { contentType: "application/json" });
    jsonCache.set(path, approval);
    return approval;
  } catch (err) {
    if (!(err instanceof ObjectExistsError)) throw err;
  }
  const existing = (await getQuote(id))?.approval;
  if (!existing) throw new Error("the quote's approval could not be read back");
  return existing;
}
