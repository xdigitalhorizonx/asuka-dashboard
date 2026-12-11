import { NextResponse } from "next/server";
import { readState } from "@/lib/server-state";
import { gmailAuthFor } from "@/lib/google";
import { createBlast, defaultFromName, footerAddress, listOptoutKeys, optoutKey, senderEmail, summarizeNew, unsubscribeBase, type BlastRecipient } from "@/lib/email/server";
import { MAX_RECIPIENTS, blastAddressesOf, isEmail, normalizeEmail } from "@/lib/email/shared";
import { AttachmentError, resolveAttachments } from "@/lib/email/attachments";
import { batchSizeFor } from "@/lib/email/attachments-shared";
import { requestOrigin } from "../../google/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/email/blasts { subject, html, fromName?, recipients: string[], attachments? } — freeze a blast:
 * the server de-duplicates the addresses, drops anyone who unsubscribed, looks each address up
 * on the Customers tab for the merge tags, and stores the result. Nothing is sent yet; the
 * board then sends it batch by batch through /api/email/blasts/<id>/send.
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { subject?: string; html?: string; fromName?: string; recipients?: unknown; attachments?: unknown };
    const subject = (body.subject || "").replace(/[\r\n]+/g, " ").trim();
    const html = body.html || "";
    if (!subject) return NextResponse.json({ error: "Add a subject" }, { status: 400 });
    if (!html.trim()) return NextResponse.json({ error: "Add the email's HTML" }, { status: 400 });
    if (!Array.isArray(body.recipients) || !body.recipients.length) return NextResponse.json({ error: "Add at least one recipient" }, { status: 400 });

    const state = await readState();
    if (!(await gmailAuthFor(state))) return NextResponse.json({ error: "Gmail sending isn't connected — use Connect Gmail first" }, { status: 409 });

    // Every address on every customer → that customer's details.
    const byEmail = new Map<string, BlastRecipient>();
    for (const c of state.customers) {
      for (const e of blastAddressesOf(c)) {
        if (!byEmail.has(e)) byEmail.set(e, { email: e, name: c.contact, company: c.company, customerId: c.id });
      }
    }

    const optouts = await listOptoutKeys();
    const recipients: BlastRecipient[] = [];
    const skipped: { email: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const raw of body.recipients) {
      const email = normalizeEmail(String(raw ?? ""));
      if (!email) continue;
      if (!isEmail(email)) {
        skipped.push({ email, reason: "not a valid address" });
        continue;
      }
      if (seen.has(email)) continue;
      seen.add(email);
      if (optouts.has(await optoutKey(email))) {
        skipped.push({ email, reason: "unsubscribed" });
        continue;
      }
      recipients.push(byEmail.get(email) || { email, name: "", company: "" });
    }
    if (!recipients.length) return NextResponse.json({ error: "Nobody left to send to", skipped }, { status: 400 });
    if (recipients.length > MAX_RECIPIENTS) {
      return NextResponse.json({ error: `That's ${recipients.length} recipients — Gmail allows about 2,000 a day, so send at most ${MAX_RECIPIENTS} per blast` }, { status: 400 });
    }

    let attachments;
    try {
      attachments = await resolveAttachments(body.attachments);
    } catch (err) {
      if (err instanceof AttachmentError) return NextResponse.json({ error: err.message }, { status: 400 });
      throw err;
    }

    const blast = await createBlast({
      fromName: (body.fromName || "").replace(/[\r\n]+/g, " ").trim() || defaultFromName(),
      fromEmail: senderEmail(),
      subject,
      html,
      footerAddress: footerAddress().address,
      unsubscribeBase: unsubscribeBase(requestOrigin(req)),
      recipients,
      skipped,
      ...(attachments.length ? { attachments, batchSize: batchSizeFor(attachments.reduce((s, a) => s + a.size, 0)) } : {}),
    });
    return NextResponse.json({ blast: summarizeNew(blast) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not create the blast" }, { status: 500 });
  }
}
