import { addOptout, verifyUnsubscribeToken } from "@/lib/email/server";
import { seller } from "@/lib/invoice/seller";
import { escapeHtml } from "@/lib/email/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The unsubscribe link in every blast's footer: /api/public/unsubscribe?u=<key>.<sig>
 * (on production reached as digitalhorizon.dev/centraldogma/api/public/unsubscribe — the site
 * forwards /centraldogma/api/*). Public: the signed token is the credential, and it names the
 * address only by hash.
 *
 *   GET   a page with one "Unsubscribe" button. Opening the link alone changes nothing,
 *         because mail scanners open links in messages.
 *   POST  records the opt-out: the page's button, or a mail client's RFC 8058 one-click
 *         request (List-Unsubscribe-Post). Idempotent.
 */

function page(title: string, body: string, status = 200): Response {
  const name = escapeHtml(seller().name);
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · ${name}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #3b2346;
    background: radial-gradient(900px 500px at 15% 0%, #fde4ee 0%, transparent 60%), radial-gradient(900px 500px at 100% 100%, #e0ecff 0%, transparent 55%), #fff; }
  main { max-width: 440px; width: 100%; background: #fff; border: 1px solid #efe6f2; border-radius: 22px; padding: 32px 28px;
    box-shadow: 0 1px 2px rgba(59,35,70,.05), 0 18px 40px -18px rgba(59,35,70,.22); text-align: center; }
  .brand { font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: #9b7aa8; font-weight: 600; }
  h1 { font-size: 22px; margin: 12px 0 8px; }
  p { margin: 0 0 18px; line-height: 1.55; color: #6b5576; }
  button { font: inherit; font-weight: 600; font-size: 15px; padding: 12px 22px; border-radius: 999px; border: 0; cursor: pointer;
    color: #fff; background: linear-gradient(135deg, #b76e9c, #6f86d6); min-height: 44px; }
  button:focus-visible { outline: 3px solid #c9d7ff; outline-offset: 2px; }
</style></head><body><main><div class="brand">${name}</div>${body}</main></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

const invalid = () =>
  page("Link not recognised", `<h1>This link isn't valid</h1><p>It may have been cut off by your email app. Reply to any of our emails and we'll take you off the list.</p>`, 400);

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("u");
  if (!(await verifyUnsubscribeToken(token))) return invalid();
  return page(
    "Unsubscribe",
    `<h1>Unsubscribe from our emails?</h1><p>You'll stop getting email updates from ${escapeHtml(seller().name)}. Invoices and replies to your own messages still reach you.</p>
<form method="post"><button type="submit">Unsubscribe</button></form>`
  );
}

export async function POST(req: Request) {
  const token = new URL(req.url).searchParams.get("u");
  const key = await verifyUnsubscribeToken(token);
  if (!key) return invalid();
  const form = await req.text().catch(() => "");
  const oneClick = /List-Unsubscribe=One-Click/i.test(form);
  try {
    await addOptout(key, oneClick ? "one-click" : "link");
  } catch (err) {
    console.error("unsubscribe failed:", err);
    return page("Something went wrong", `<h1>That didn't go through</h1><p>Please try again in a minute, or reply to the email and we'll remove you by hand.</p>`, 500);
  }
  return page("Unsubscribed", `<h1>You're unsubscribed</h1><p>You won't get any more email updates from ${escapeHtml(seller().name)}. Changed your mind? Just reply to one of our emails.</p>`);
}
