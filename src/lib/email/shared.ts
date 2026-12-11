/**
 * Customers → Email blasts: the pieces both the browser (preview) and the server (send) use,
 * so what the preview shows is exactly what each customer receives. No server-only imports.
 */

/** Simple, permissive address check (Gmail is the final judge; this only catches typos). */
const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[a-z]{2,}$/i;

export function normalizeEmail(raw: string): string {
  return raw.trim().replace(/^mailto:/i, "").toLowerCase();
}

export function isEmail(raw: string): boolean {
  return EMAIL_RE.test(normalizeEmail(raw));
}

/** Every address in a free-text field ("a@x.com, b@y.com; c@z.com"), normalized and de-duplicated. */
/** A customer's valid, normalized addresses for blasts — every email they have, main first. */
export function blastAddressesOf(c: { email: string; emails?: { value: string }[] }): string[] {
  return splitEmails(c.emails?.length ? c.emails.map((e) => e.value).join(" ") : c.email || "");
}

export function splitEmails(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const e = normalizeEmail(part.replace(/^<|>$/g, ""));
    if (e && isEmail(e) && !out.includes(e)) out.push(e);
  }
  return out;
}

/** What a merge tag can be filled with for one recipient. */
export interface MergeVars {
  name: string;
  company: string;
  email: string;
}

export const MERGE_TAGS: { tag: keyof MergeVars; hint: string }[] = [
  { tag: "name", hint: "Contact name (first name only with {{first_name}})" },
  { tag: "company", hint: "Company name" },
  { tag: "email", hint: "Their email address" },
];

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Fill {{name}}, {{first_name}}, {{company}}, {{email}} — each may carry a fallback for
 * recipients without that detail: {{first_name|there}}. Values are HTML-escaped in HTML
 * (escape = true) and left plain in the subject. Unknown tags are left as written.
 */
export function fillMergeTags(text: string, vars: MergeVars, escape: boolean): string {
  return text.replace(/\{\{\s*(first_name|name|company|email)\s*(?:\|([^}]*))?\}\}/gi, (_m, key: string, fallback?: string) => {
    const k = key.toLowerCase();
    const value = k === "first_name" ? vars.name.trim().split(/\s+/)[0] || "" : (vars[k as keyof MergeVars] || "").trim();
    const out = value || (fallback ?? "").trim();
    return escape ? escapeHtml(out) : out;
  });
}

/** True when the text uses any merge tag (so the composer can offer "Preview as …"). */
export function usesMergeTags(text: string): boolean {
  return /\{\{\s*(first_name|name|company|email)\s*(\|[^}]*)?\}\}/i.test(text);
}

/**
 * The footer every blast carries: who sent it, a mailing address, and the unsubscribe link
 * (CAN-SPAM). Inline styles only — email clients drop <style> blocks unpredictably.
 */
export function footerHtml(opts: { sender: string; address: string; unsubscribeUrl: string }): string {
  const line = [escapeHtml(opts.sender), escapeHtml(opts.address)].filter(Boolean).join(" · ");
  return (
    `<div style="margin:32px auto 0;padding:16px 12px 8px;max-width:600px;border-top:1px solid #e5e5ea;` +
    `font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#8a8a93;text-align:center;">` +
    `${line}<br>` +
    `Don't want these emails? <a href="${escapeHtml(opts.unsubscribeUrl)}" style="color:#8a8a93;text-decoration:underline;">Unsubscribe</a>` +
    `</div>`
  );
}

/** The plain-text twin of footerHtml, for the text/plain part. */
export function footerText(opts: { sender: string; address: string; unsubscribeUrl: string }): string {
  return `\n\n--\n${[opts.sender, opts.address].filter(Boolean).join(" · ")}\nUnsubscribe: ${opts.unsubscribeUrl}\n`;
}

/** Put the footer just inside </body> when the HTML is a full document, else after the content. */
export function withFooter(html: string, footer: string): string {
  const i = html.search(/<\/body\s*>/i);
  return i >= 0 ? html.slice(0, i) + footer + html.slice(i) : html + footer;
}

/** sha-256 of the normalized address, hex — how opt-outs are stored and matched (no address at rest). */
export async function emailHash(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizeEmail(email)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Recipients per send request: small enough to finish well inside a function's time limit. */
export const BATCH_SIZE = 10;
/** Most recipients in one blast — under Google Workspace's 2,000 messages/day sending limit. */
export const MAX_RECIPIENTS = 1500;
