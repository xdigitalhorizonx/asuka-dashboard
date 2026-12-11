import { listObjects, putObject, readObjectBytes } from "../blobstore";
import {
  ATTACH_MAX_FILES,
  ATTACH_MAX_TOTAL,
  ATTACH_PREFIX,
  attachPathname,
  attachmentType,
  blockedReason,
  fmtBytes,
  isAttachId,
  parseAttachPathname,
  type EmailAttachment,
} from "./attachments-shared";
import type { MimeAttachment } from "./mime";

/**
 * Blast attachments live at `asuka-command-center/email/attachments/<id>/<name>`, written once.
 * A blast records which ones it carries; every batch reads them back from storage, so Resume and
 * Retry send exactly the same files. Sizes and names always come from storage, never the browser.
 */

export class AttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentError";
  }
}

export async function saveAttachment(id: string, name: string, bytes: Buffer, type: string): Promise<EmailAttachment> {
  const obj = await putObject(attachPathname(id, name), bytes, { contentType: attachmentType(name, type) });
  return { id, name: parseAttachPathname(obj.pathname)!.name, size: obj.size, type: attachmentType(name, type) };
}

async function findOne(id: string) {
  const objs = await listObjects(`${ATTACH_PREFIX}${id}/`);
  for (const obj of objs) {
    const p = parseAttachPathname(obj.pathname);
    if (p && p.id === id) return { obj, name: p.name };
  }
  return null;
}

/** The attachments a draft names, checked against storage: they exist, they're allowed, they fit. */
export async function resolveAttachments(raw: unknown): Promise<EmailAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AttachmentError("Attachments must be a list");
  if (raw.length > ATTACH_MAX_FILES) throw new AttachmentError(`At most ${ATTACH_MAX_FILES} attachments`);
  const out: EmailAttachment[] = [];
  for (const r of raw) {
    const ref = (r && typeof r === "object" ? r : {}) as Partial<EmailAttachment>;
    const id = String(ref.id || "");
    if (!isAttachId(id)) throw new AttachmentError("An attachment reference is invalid — remove it and attach it again");
    if (out.some((a) => a.id === id)) continue;
    const hit = await findOne(id);
    if (!hit) throw new AttachmentError(`“${ref.name || id}” isn't in storage any more — remove it and attach it again`);
    const blocked = blockedReason(hit.name);
    if (blocked) throw new AttachmentError(`“${hit.name}”: ${blocked}`);
    out.push({ id, name: hit.name, size: hit.obj.size, type: attachmentType(hit.name, ref.type) });
  }
  const total = out.reduce((s, a) => s + a.size, 0);
  if (total > ATTACH_MAX_TOTAL) throw new AttachmentError(`Attachments total ${fmtBytes(total)} — the limit is ${fmtBytes(ATTACH_MAX_TOTAL)}`);
  return out;
}

/** The bytes of each attachment, for the MIME builder. Throws if one went missing. */
export async function loadAttachments(list: EmailAttachment[] | undefined): Promise<MimeAttachment[]> {
  const out: MimeAttachment[] = [];
  for (const a of list || []) {
    const hit = await findOne(a.id);
    const data = hit ? await readObjectBytes(hit.obj) : null;
    if (!data) throw new AttachmentError(`Attachment “${a.name}” is missing from storage — nothing in this batch was sent`);
    out.push({ name: a.name, type: a.type, data });
  }
  return out;
}

export async function openAttachment(id: string) {
  return isAttachId(id) ? findOne(id) : null;
}
