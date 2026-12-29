/**
 * Where clients open their invoices: <origin>/invoice/<id>.
 *
 * The origin is the Digital Horizon site (BOARD_PUBLIC_ORIGIN, https://digitalhorizon.dev),
 * which forwards /invoice/<id> to this app the same way it forwards live quotes; or
 * INVOICE_PUBLIC_ORIGIN when a dedicated pay domain is set. Never this project's own
 * vercel.app address: nothing a client is sent should carry it.
 *
 * /invoice/<id> is the same page as /i/<id> (a rewrite in next.config.ts). /i/<id> on this
 * host is the shape of the links sent before the move; proxy.ts forwards those to the
 * address above, so an old link still opens its invoice.
 *
 * No imports: proxy.ts uses this too.
 */
export const INVOICE_PATH = "/invoice";

function clean(value: string | undefined): string {
  const v = (value || "").replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/.test(v) ? v : "";
}

/** The configured origin for invoice links, or "" when neither variable is set (local runs, previews). */
export function configuredInvoiceOrigin(): string {
  return clean(process.env.INVOICE_PUBLIC_ORIGIN) || clean(process.env.BOARD_PUBLIC_ORIGIN);
}

export function invoiceUrl(origin: string, id: string): string {
  return `${origin}${INVOICE_PATH}/${id}`;
}

/** The invoice page asking only for a card for its monthly (or yearly) lines: ?card=monthly. */
export const CARD_PARAM = "card";
export const CARD_VALUE = "monthly";
export function monthlyCardUrl(origin: string, id: string): string {
  return `${invoiceUrl(origin, id)}?${CARD_PARAM}=${CARD_VALUE}`;
}
