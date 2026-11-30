import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, bearerMatchesCron, bearerMatchesSync, gateEnabled, verifySession } from "@/lib/auth";
import { unmount } from "@/lib/mount";

/** Paths that stay reachable without a session: the login flow, the Asuka bot's
 *  bearer-protected sync API, the Stripe webhook (authenticated by its signature),
 *  the home-screen assets — iOS fetches the manifest and apple-touch-icon
 *  without cookies, so they must not redirect to /login — and the customer-facing
 *  live invoices (/i/<id> + /api/public/invoices/<id>/…), where the unguessable
 *  invoice id in the URL is the credential. Everything else stays behind the login. */
const OPEN = [
  "/login",
  "/i",
  "/api/public",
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

/** What the branded invoice-link host serves: the live invoices and the assets they load. */
const PAY_HOST_PATHS = ["/i", "/api/public", "/manifest.webmanifest", "/apple-touch-icon.png", "/icons"];

/**
 * The host of INVOICE_PUBLIC_ORIGIN (e.g. pay.digitalhorizon.dev) when it's a dedicated
 * client-facing domain. A *.vercel.app origin is the dashboard's own host, never restricted.
 */
function payHost(): string {
  try {
    const host = new URL(process.env.INVOICE_PUBLIC_ORIGIN || "").host.toLowerCase();
    return host.endsWith(".vercel.app") ? "" : host;
  } catch {
    return "";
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

  /** Hand the request to its route: untouched at the root, mapped onto the root path under the mount. */
  const pass = () => {
    if (!mounted) return NextResponse.next();
    const url = req.nextUrl.clone();
    url.pathname = pathname;
    return NextResponse.rewrite(url);
  };

  // Clients only ever see invoice pages on the branded link domain; everything else there
  // (the dashboard, its login) goes to the Digital Horizon site instead.
  const pay = payHost();
  if (pay && (req.headers.get("host") || req.nextUrl.host).toLowerCase() === pay) {
    if (PAY_HOST_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"))) return pass();
    return NextResponse.redirect("https://digitalhorizon.dev/", 307);
  }

  if (!gateEnabled()) return pass();
  if (OPEN.some((p) => pathname === p || pathname.startsWith(p + "/"))) return pass();

  if (await verifySession(req.cookies.get(SESSION_COOKIE)?.value)) return pass();

  if (pathname.startsWith("/api/")) {
    if (bearerMatchesSync(req)) return pass();
    if (pathname === "/api/stripe/sync" && bearerMatchesCron(req)) return pass();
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
    const res = NextResponse.rewrite(url);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
  url.search = pathname !== "/" ? `?next=${encodeURIComponent(pathname)}` : "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|centraldogma/_next/static|centraldogma/_next/image).*)"],
};
