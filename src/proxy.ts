import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, bearerMatchesCron, bearerMatchesSync, gateEnabled, verifySession } from "@/lib/auth";
import { configuredInvoiceOrigin, invoiceUrl } from "@/lib/invoice/origin";
import { MOUNT, MOVED_PARAM, unmount } from "@/lib/mount";

/** Paths that stay reachable without a session: the login flow, the Asuka bot's
 *  bearer-protected sync API, the Stripe webhook (authenticated by its signature),
 *  the home-screen assets — iOS fetches the manifest and apple-touch-icon
 *  without cookies, so they must not redirect to /login — and the customer-facing
 *  live invoices (/i/<id> + /api/public/invoices/<id>/…), where the unguessable
 *  invoice id in the URL is the credential, and the live quotes (/quote/<id> +
 *  /api/public/quotes/<id>/…) the same way. /api/service is the Digital Horizon site's
 *  proposal engine publishing a quote; each route there checks the DH_TOOLS_TOKEN bearer.
 *  Everything else stays behind the login. */
const OPEN = [
  "/login",
  "/i",
  "/invoice", // the same page as /i/<id>, at the address clients are sent (lib/invoice/origin.ts)
  "/quote",
  "/api/public",
  "/api/service",
  "/api/login",
  "/api/logout",
  "/api/sync",
  "/api/dialpad/inbound", // Dialpad webhook; HS256 signature checked in the route
  "/api/stripe/webhook",
  "/api/google/callback", // Google's redirect carries no session; guarded by its own state cookie
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/icons",
];

/** What the branded invoice-link host serves: the live invoices and quotes, and the assets they load. */
const PAY_HOST_PATHS = ["/i", "/invoice", "/quote", "/api/public", "/manifest.webmanifest", "/apple-touch-icon.png", "/icons"];

/**
 * The host of INVOICE_PUBLIC_ORIGIN (e.g. pay.digitalhorizon.dev) when it's a dedicated
 * client-facing domain. A *.vercel.app origin is the dashboard's own host, never restricted,
 * and neither is the board's public address: the board itself is served there.
 */
function payHost(): string {
  try {
    const host = new URL(process.env.INVOICE_PUBLIC_ORIGIN || "").host.toLowerCase();
    return host.endsWith(".vercel.app") || host === publicHome()?.host ? "" : host;
  } catch {
    return "";
  }
}

/** Request header this function sets on its own rewrites (see rewriteTo). */
const HANDLED = "x-board-handled";

/**
 * The board's public address, BOARD_PUBLIC_ORIGIN (e.g. https://digitalhorizon.dev), or null
 * when it isn't set — previews and local runs, where the board is used on its own host.
 */
function publicHome(): URL | null {
  try {
    const u = new URL(process.env.BOARD_PUBLIC_ORIGIN || "");
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

export async function proxy(req: NextRequest) {
  // The board's public home is digitalhorizon.dev/centraldogma (see lib/mount.ts): a path
  // under the mount stands for the same path at the root, and every rule below is applied
  // to that root path. Requests that arrive at the root itself are handled as they always were.
  const mountedAs = unmount(req.nextUrl.pathname);
  const mounted = mountedAs !== null;
  const pathname = mountedAs ?? req.nextUrl.pathname;

  // Next serves its own build output under the asset prefix; nothing to gate or map there.
  if (mounted && pathname.startsWith("/_next/")) return NextResponse.next();

  /**
   * Rewrite to one of this app's own routes, marking the request as already handled. Where a
   * rewrite is carried out as a fresh request to this server (`next dev` and `next start` do
   * that when the hostnames differ, e.g. 127.0.0.1 vs localhost), this function runs a second
   * time on the rewritten path; the mark keeps the old-address redirect below from firing on it.
   */
  const rewriteTo = (url: URL) => {
    const headers = new Headers(req.headers);
    headers.set(HANDLED, "1");
    return NextResponse.rewrite(url, { request: { headers } });
  };

  /** Hand the request to its route: untouched at the root, mapped onto the root path under the mount. */
  const pass = () => {
    if (!mounted) return NextResponse.next();
    const url = req.nextUrl.clone();
    url.pathname = pathname;
    return rewriteTo(url);
  };

  // Clients only ever see invoice pages on the branded link domain; everything else there
  // (the dashboard, its login) goes to the Digital Horizon site instead.
  const pay = payHost();
  if (pay && (req.headers.get("host") || req.nextUrl.host).toLowerCase() === pay) {
    if (PAY_HOST_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"))) return pass();
    return NextResponse.redirect("https://digitalhorizon.dev/", 307);
  }

  // One address for people: with BOARD_PUBLIC_ORIGIN set (https://digitalhorizon.dev), the
  // board and its login opened on any other host — this project's own vercel.app address —
  // go to the public address instead. Only those two pages move. The API, the webhooks,
  // Google's callback, client invoices (/i/…) and build assets keep answering here, because
  // machines and clients' saved links call this host directly.
  //
  // Not a security boundary: whichever host answers, the login gate below still applies.
  const home = publicHome();
  const isBoardPage = pathname === "/" || pathname === "/login";
  if (home && isBoardPage && (req.method === "GET" || req.method === "HEAD") && !req.headers.has(HANDLED)) {
    const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host).toLowerCase();
    if (host !== home.host && !req.nextUrl.searchParams.has(MOVED_PARAM)) {
      const to = new URL(MOUNT, home);
      if (pathname === "/") to.search = req.nextUrl.search; // e.g. ?google=connected from the OAuth callback
      to.searchParams.set(MOVED_PARAM, "1");
      return NextResponse.redirect(to, 307);
    }
  }

  // Invoices sent before the move are links to /i/<id> on this project's own host. Forward
  // them to where invoices are opened now (lib/invoice/origin.ts), so no client is left on
  // this address. Only that old shape moves: /invoice/<id> is what the site forwards here,
  // and it is never redirected, so the two can't chase each other.
  const oldInvoiceId = !mounted && pathname.startsWith("/i/") && !pathname.slice(3).includes("/") ? pathname.slice(3) : "";
  const invoiceHome = configuredInvoiceOrigin();
  if (home && invoiceHome && oldInvoiceId && (req.method === "GET" || req.method === "HEAD") && !req.headers.has(HANDLED)) {
    const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host).toLowerCase();
    const to = new URL(invoiceUrl(invoiceHome, oldInvoiceId));
    if (host !== to.host) {
      to.search = req.nextUrl.search; // a bank redirect returns with the payment in the query
      return NextResponse.redirect(to, 307);
    }
  }

  if (!gateEnabled()) return pass();
  if (OPEN.some((p) => pathname === p || pathname.startsWith(p + "/"))) return pass();

  if (await verifySession(req.cookies.get(SESSION_COOKIE)?.value)) return pass();

  if (pathname.startsWith("/api/")) {
    // The bot's sync bearer must never reach the books; only a session or the daily cron may.
    // Nor may it send customer email (Customers → Email blasts) or charge a client's card.
    if (!pathname.startsWith("/api/accounting") && !pathname.startsWith("/api/email") && !pathname.endsWith("/charge-now") && bearerMatchesSync(req)) return pass();
    if ((pathname === "/api/stripe/sync" || pathname === "/api/accounting/sync") && bearerMatchesCron(req)) return pass();
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = req.nextUrl.clone();
  url.pathname = "/login";
  if (mounted) {
    // Show the login in place rather than redirecting to it. A redirect needs an absolute
    // URL, and behind the Digital Horizon site this deployment can't be sure which host the
    // browser is on; the form posts back with `next`, and /api/login answers with a relative
    // Location, so the browser stays where it is.
    url.search = `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
    const res = rewriteTo(url);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
  url.search = pathname !== "/" ? `?next=${encodeURIComponent(pathname)}` : "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|centraldogma/_next/static|centraldogma/_next/image).*)"],
};
