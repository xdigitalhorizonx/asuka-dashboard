import { deleteObjects, listObjects, ObjectExistsError, putObject } from "../blobstore";
import { configuredInvoiceOrigin, invoiceUrl } from "./origin";
import { invoicePdfFileName, paymentMethodLabel, renderInvoicePdf } from "./pdf";
import { seller } from "./seller";
import { getInvoice, INVOICES_PREFIX } from "./store";
import { fmtLongDate, fmtMoney, isCardPayment, localYmd, type Invoice, type InvoicePayment } from "./types";

/**
 * "A client approved a quote and paid it" → email Brandon the paid invoice.
 *
 * Only invoices a client made by approving a live quote (`invoice.quote`) send this: those
 * are the ones that get paid with nobody at Digital Horizon involved. Invoices Brandon
 * creates and sends himself are unchanged.
 *
 * The board holds no mail credentials. It hands the message to the Digital Horizon site
 * (POST /api/centraldogma/owner-mail, bearer DH_TOOLS_TOKEN — the same shared secret the DH
 * Tools relay uses), which sends it through the site's Resend account to the owner's inbox
 * and nowhere else.
 *
 * Sent once per payment: `invoices/<id>/mail-<payment>.json` is claimed before sending and
 * released if the send fails, so the page, the Stripe webhook and a reload can all call
 * this and a failed send is retried by whichever comes next. A failure never fails the
 * payment that triggered it.
 */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function origin(env: string | undefined, fallback: string): string {
  const v = (env || "").replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/.test(v) ? v : fallback;
}

const markerPath = (invoiceId: string, paymentId: string) => `${INVOICES_PREFIX}${invoiceId}/mail-${paymentId}.json`;

/** The message for one payment on a quote invoice. Exported for the tests. */
export function quotePaidMessage(inv: Invoice, payment: InvoicePayment): { subject: string; html: string; text: string } {
  const me = seller();
  const q = inv.quote;
  const invoiceLink = invoiceUrl(configuredInvoiceOrigin() || "https://digitalhorizon.dev", inv.id);
  const quoteLink = q ? `${origin(process.env.QUOTE_PUBLIC_ORIGIN, "https://digitalhorizon.dev")}/quote/${q.id}` : "";
  const paidOn = fmtLongDate(localYmd(payment.paidAt));
  const method = paymentMethodLabel(payment);
  const fee = payment.fee > 0 ? ` (includes ${fmtMoney(payment.fee)} card fee)` : "";
  const per = (i: "month" | "year") => (i === "month" ? "mo" : "yr");
  const monthly = inv.subscriptions.length
    ? inv.subscriptions.map((s) => `${fmtMoney(s.amount)}/${per(s.interval)} from ${fmtLongDate(localYmd(s.startsAt))}`).join(" and ")
    : "";
  const status = inv.status === "paid" ? "Paid in full" : `${fmtMoney(inv.balance)} still due`;

  const rows: [string, string][] = [
    ["Client", inv.client.name],
    ...(q ? ([["Approved by", `${q.approvedBy}${inv.client.email ? ` (${inv.client.email})` : ""} on ${fmtLongDate(localYmd(q.approvedAt))}`]] as [string, string][]) : []),
    ["Paid", `${fmtMoney(payment.amount)}${fee} on ${paidOn}`],
    ["Method", method],
    ["Invoice", `${inv.number} · ${status}`],
    ...(monthly ? ([["Recurring", `${monthly}, billed automatically to the card on file`]] as [string, string][]) : []),
  ];

  const subject = `Paid: ${inv.number} · ${inv.client.name} · ${fmtMoney(payment.amount)} (quote approved)`;
  const text = [
    `${inv.client.name} approved their quote and paid online.`,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    `Invoice: ${invoiceLink}`,
    ...(quoteLink ? [`Quote: ${quoteLink}`] : []),
    ...(payment.receiptUrl ? [`Stripe receipt: ${payment.receiptUrl}`] : []),
    "",
    "The paid invoice is attached as a PDF.",
    `${me.name} · ${me.city}`,
  ].join("\n");

  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#3A2A36;line-height:1.5;max-width:560px">
  <div style="height:4px;border-radius:4px;background:linear-gradient(90deg,#F28CB4 0 33.3%,#5EA9EA 33.3% 66.6%,#7ECF97 66.6% 100%)"></div>
  <p style="margin:18px 0 2px;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#BF3672">Quote approved and paid</p>
  <h2 style="margin:0 0 6px;font-size:22px;color:#3A2A36">${esc(inv.client.name)} paid ${esc(fmtMoney(payment.amount))}</h2>
  <p style="margin:0 0 16px;color:#5C5563">They approved the quote and paid from its live link. The paid invoice is attached.</p>
  <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;background:#FBF1F7;border-radius:10px">
    ${rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:8px 14px;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5C5563;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:8px 14px;font-size:14px;color:#3A2A36">${esc(v)}</td></tr>`
      )
      .join("")}
  </table>
  <p style="margin:18px 0 0;font-size:14px">
    <a href="${esc(invoiceLink)}" style="color:#2F6BAD;font-weight:700">Open the invoice</a>
    ${quoteLink ? ` &nbsp;·&nbsp; <a href="${esc(quoteLink)}" style="color:#2F6BAD;font-weight:700">Open the quote</a>` : ""}
    ${payment.receiptUrl ? ` &nbsp;·&nbsp; <a href="${esc(payment.receiptUrl)}" style="color:#2F6BAD;font-weight:700">Stripe receipt</a>` : ""}
  </p>
  <p style="margin:18px 0 0;font-size:12px;color:#8A7F8C">${esc(me.name)} · ${esc(me.city)} · sent by Central Dogma when a client pays from a live quote.</p>
</div>`;
  return { subject, html, text };
}

async function send(inv: Invoice, payment: InvoicePayment): Promise<void> {
  const token = process.env.DH_TOOLS_TOKEN || "";
  if (!token) throw new Error("DH_TOOLS_TOKEN is not set, so the paid-invoice email can't be handed to digitalhorizon.dev");
  const site = origin(process.env.DH_TOOLS_ORIGIN, "https://digitalhorizon.dev");
  const pdf = await renderInvoicePdf(inv, { seller: seller() });
  const res = await fetch(`${site}/api/centraldogma/owner-mail`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      ...quotePaidMessage(inv, payment),
      attachments: [{ filename: invoicePdfFileName(inv), contentBase64: Buffer.from(pdf).toString("base64") }],
    }),
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`owner-mail answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
}

/** Email Brandon about one card payment on a quote invoice, once. Never throws. */
export async function notifyQuotePaid(invoiceId: string, payment: InvoicePayment): Promise<void> {
  try {
    if (!isCardPayment(payment)) return;
    const inv = await getInvoice(invoiceId);
    if (!inv?.quote) return;
    const marker = markerPath(invoiceId, payment.paymentIntentId);
    try {
      await putObject(marker, JSON.stringify({ claimedAt: new Date().toISOString() }), { contentType: "application/json" });
    } catch (err) {
      if (err instanceof ObjectExistsError) return; // already sent, or being sent right now
      throw err;
    }
    try {
      await send(inv, payment);
    } catch (err) {
      await deleteObjects((await listObjects(`${INVOICES_PREFIX}${invoiceId}/mail-`)).filter((o) => o.pathname === marker)).catch(() => undefined);
      throw err;
    }
  } catch (err) {
    console.error(`invoice ${invoiceId}: paid-invoice email not sent`, err);
  }
}

/** Send any paid-invoice email an earlier attempt didn't get out (called when the paid quote is opened). */
export async function notifyQuotePaidCatchUp(inv: Invoice): Promise<void> {
  if (!inv.quote) return;
  for (const p of inv.payments) await notifyQuotePaid(inv.id, p);
}
