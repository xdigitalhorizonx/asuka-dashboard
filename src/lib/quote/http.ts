/**
 * Where quote links point. Clients open them on the Digital Horizon site,
 * https://digitalhorizon.dev/quote/<id>, which forwards /quote/* to this app (the rewrite
 * is in the digital-horizon repo, lib/centraldogma/board.mjs) — so everything a quote page
 * requests from the browser goes through `at()` (lib/mount.ts), like the board's own pages.
 * QUOTE_PUBLIC_ORIGIN overrides the host (a local run, or a branded pay domain).
 */
export function quoteOrigin(req?: Request): string {
  const configured = (process.env.QUOTE_PUBLIC_ORIGIN || "").replace(/\/+$/, "");
  if (/^https?:\/\/[^/]+$/.test(configured)) return configured;
  if (process.env.NODE_ENV !== "production" && req) {
    const u = new URL(req.url);
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || u.host;
    const proto = req.headers.get("x-forwarded-proto") || u.protocol.replace(":", "");
    return `${proto}://${host}`;
  }
  return "https://digitalhorizon.dev";
}

export function quoteUrl(origin: string, id: string): string {
  return `${origin}/quote/${id}`;
}
