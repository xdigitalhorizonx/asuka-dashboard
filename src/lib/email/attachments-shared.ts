/**
 * Email blast attachments: naming and limits shared by the browser (which uploads) and the
 * server (which signs uploads only for these paths and reads the files back to send them).
 * No server-only imports.
 */
import { isFileId, newFileId, safeFileName } from "../files-shared";

export { newFileId, safeFileName };

export const ATTACH_PREFIX = "asuka-command-center/email/attachments/";
export const ATTACH_MAX_FILES = 10;
/** All attachments together. Gmail's limit is 25 MB after encoding (≈18 MB of files). */
export const ATTACH_MAX_TOTAL = 15 * 1024 * 1024;
/** Past this, many inboxes slow down or bounce — the composer suggests a link instead. */
export const ATTACH_WARN_TOTAL = 5 * 1024 * 1024;
/** Each send batch uploads at most about this much to Gmail, so it finishes well inside the time limit. */
const BATCH_UPLOAD_BUDGET = 25 * 1024 * 1024;

export interface EmailAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
}

const PATH_RE = /^asuka-command-center\/email\/attachments\/([A-Za-z0-9]{16})\/([^/]{1,120})$/;

export function attachPathname(id: string, name: string): string {
  return `${ATTACH_PREFIX}${id}/${safeFileName(name)}`;
}

/** null unless the pathname is exactly `<prefix><16-char id>/<safe name>`. */
export function parseAttachPathname(p: string): { id: string; name: string } | null {
  const m = PATH_RE.exec(p);
  if (!m || safeFileName(m[2]) !== m[2]) return null;
  return { id: m[1], name: m[2] };
}

export const isAttachId = isFileId;

/** Gmail refuses mail carrying these (executables and scripts), so stop them at upload. */
const BLOCKED = /\.(ade|adp|apk|appx|appxbundle|bat|cab|chm|cmd|com|cpl|dll|dmg|exe|hta|img|ins|iso|isp|jar|jnlp|js|jse|lib|lnk|mde|msc|msi|msix|msp|mst|nsh|pif|ps1|scr|sct|shb|sys|vb|vbe|vbs|vhd|vxd|wsc|wsf|wsh|xll)$/i;

export function blockedReason(name: string): string | null {
  return BLOCKED.test(name.trim()) ? "Gmail blocks programs and scripts, even zipped — share a link to it instead" : null;
}

const TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  txt: "text/plain",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  ics: "text/calendar",
};

/** A safe MIME type: the browser's if it looks valid, else one from the extension. */
export function attachmentType(name: string, given?: string): string {
  const g = (given || "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(g)) return g;
  const ext = name.toLowerCase().split(".").pop() || "";
  return TYPES[ext] || "application/octet-stream";
}

/** How many recipients one send request handles: 10 without attachments, fewer when they're big. */
export function batchSizeFor(attachmentBytes: number, base = 10): number {
  if (attachmentBytes <= 0) return base;
  return Math.max(1, Math.min(base, Math.floor(BATCH_UPLOAD_BUDGET / (attachmentBytes * 1.37))));
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
