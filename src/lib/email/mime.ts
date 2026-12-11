/**
 * One RFC 5322 message per recipient, for the Gmail API's users.messages.send.
 * multipart/alternative: a text/plain twin first, the HTML second. With attachments, that
 * goes inside multipart/mixed followed by the files. Bodies are base64 so any HTML (long
 * lines, UTF-8, emoji) and any file survive transport untouched. Pure functions — no I/O.
 */

/** Strip anything that could start a new header line (header injection). */
function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, " ").trim();
}

function isAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}

/** RFC 2047 encoded-word for non-ASCII header text (subjects with emoji, names with accents). */
export function encodeHeaderText(s: string): string {
  const v = oneLine(s);
  if (isAscii(v)) return v;
  return `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

/** "Name" <addr>, quoting or encoding the display name as needed. */
export function formatAddress(name: string, email: string): string {
  const addr = oneLine(email);
  const n = oneLine(name).replace(/[<>]/g, "");
  if (!n) return addr;
  const shown = isAscii(n) ? `"${n.replace(/["\\]/g, "\\$&")}"` : encodeHeaderText(n);
  return `${shown} <${addr}>`;
}

function base64Lines(s: string | Buffer): string {
  const b64 = (typeof s === "string" ? Buffer.from(s, "utf8") : s).toString("base64");
  return (b64.match(/.{1,76}/g) || [""]).join("\r\n");
}

/** `filename="…"` for plain names; RFC 2231 `filename*=UTF-8''…` too when it has other characters. */
function fileNameParams(name: string): string {
  const v = oneLine(name).replace(/[\x00-\x1f]/g, "") || "attachment";
  const ascii = v.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return isAscii(v) && !/["\\]/.test(v) ? `filename="${ascii}"` : `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(v)}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™" };

/** A readable plain-text version of an HTML email (for the text/plain part and spam filters). */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, inner: string) => {
      const text = inner.replace(/<[^>]+>/g, "").trim();
      if (!text) return href;
      return text === href || href.startsWith("mailto:") ? text : `${text} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi, "\n\n")
    .replace(/<\/(td|th)\s*>/gi, "  ")
    .replace(/<[^>]+>/g, "");
  s = s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith("#") && k !== "#39") return String.fromCodePoint(parseInt(k.slice(1), 10));
    return ENTITIES[k] ?? m;
  });
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface OutgoingMessage {
  fromName: string;
  fromEmail: string;
  /** Exactly one recipient: every customer gets their own message, never a shared To/Cc. */
  to: string;
  subject: string;
  html: string;
  text: string;
  /** RFC 8058 one-click unsubscribe target; omitted for test sends to the owner. */
  unsubscribeUrl?: string;
  /** Files every recipient gets. */
  attachments?: MimeAttachment[];
}

export interface MimeAttachment {
  name: string;
  type: string;
  data: Buffer;
}

/** The full message, CRLF line endings. `boundary` is injectable for tests. */
export function buildMime(m: OutgoingMessage, boundary = `dh-${crypto.randomUUID()}`): string {
  if (/[\r\n,;]/.test(m.to)) throw new Error("one recipient per message");
  const headers = [
    `From: ${formatAddress(m.fromName, m.fromEmail)}`,
    `To: ${oneLine(m.to)}`,
    `Subject: ${encodeHeaderText(m.subject)}`,
    "MIME-Version: 1.0",
    ...(m.unsubscribeUrl
      ? [`List-Unsubscribe: <${oneLine(m.unsubscribeUrl)}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click"]
      : []),
  ];
  const files = m.attachments || [];
  const alt = files.length ? `${boundary}-alt` : boundary;
  const alternative = [
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(m.text),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(m.html),
    `--${alt}--`,
  ];
  if (!files.length) {
    return [...headers, `Content-Type: multipart/alternative; boundary="${boundary}"`, "", ...alternative, ""].join("\r\n");
  }
  const parts = files.flatMap((f) => {
    const type = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(f.type) ? f.type : "application/octet-stream";
    const params = fileNameParams(f.name);
    return [`--${boundary}`, `Content-Type: ${type}; ${params.replace("filename", "name")}`, `Content-Disposition: attachment; ${params}`, "Content-Transfer-Encoding: base64", "", base64Lines(f.data)];
  });
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    ...alternative,
    ...parts,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** The Gmail API's `raw` field: the message as unpadded base64url. */
export function gmailRaw(mime: string): string {
  return Buffer.from(mime, "utf8").toString("base64url");
}
