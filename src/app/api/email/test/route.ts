import { NextResponse } from "next/server";
import { readState } from "@/lib/server-state";
import { gmailAuthFor } from "@/lib/google";
import { buildMime } from "@/lib/email/mime";
import { defaultFromName, footerAddress, renderFor, sendViaGmail, senderEmail, unsubscribeBase } from "@/lib/email/server";
import { AttachmentError, loadAttachments, resolveAttachments } from "@/lib/email/attachments";
import { requestOrigin } from "../../google/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/email/test { subject, html, fromName?, as?: {name, company, email} } — send the draft
 * once, marked [TEST], to the sending account itself (never anyone else), filled in as the
 * recipient being previewed. It carries the real footer; its unsubscribe link names the
 * previewed address, so don't click it unless you mean it.
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { subject?: string; html?: string; fromName?: string; as?: { name?: string; company?: string; email?: string }; attachments?: unknown };
    const subject = (body.subject || "").trim();
    const html = body.html || "";
    if (!subject || !html.trim()) return NextResponse.json({ error: "Add a subject and some HTML first" }, { status: 400 });
    const auth = await gmailAuthFor(await readState());
    if (!auth) return NextResponse.json({ error: "Gmail sending isn't connected — use Connect Gmail first" }, { status: 409 });
    const to = senderEmail();
    const vars = { name: body.as?.name || "", company: body.as?.company || "", email: body.as?.email || to };
    const fromName = (body.fromName || "").trim() || defaultFromName();
    const m = await renderFor({ subject, html, fromName, footerAddress: footerAddress().address, unsubscribeBase: unsubscribeBase(requestOrigin(req)) }, vars, { test: true });
    let files;
    try {
      files = await loadAttachments(await resolveAttachments(body.attachments));
    } catch (err) {
      if (err instanceof AttachmentError) return NextResponse.json({ error: err.message }, { status: 400 });
      throw err;
    }
    const id = await sendViaGmail(auth, buildMime({ fromName, fromEmail: to, to, subject: m.subject, html: m.html, text: m.text, attachments: files }));
    return NextResponse.json({ ok: true, to, gmailId: id });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Test send failed" }, { status: 502 });
  }
}
