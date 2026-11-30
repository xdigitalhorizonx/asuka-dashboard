/**
 * Where the board lives in the browser's address bar.
 *
 * The board's public home is https://digitalhorizon.dev/centraldogma: the Digital
 * Horizon site forwards that path (and everything the board loads under it) to this
 * deployment, so nothing the browser asks for may assume the app sits at the root
 * of its host. Every URL the board's own pages request therefore goes through
 * `at()`, and `proxy.ts` maps `/centraldogma/<path>` back onto `/<path>`.
 *
 * Root paths keep working on this deployment's own host. Machines call them
 * directly (the Asuka bot's /api/sync, the Stripe and Dialpad webhooks, Vercel
 * Cron, Google's OAuth callback) and clients open their invoices at /i/<id>, so
 * none of those URLs changed when the board moved.
 *
 * Keep in step with `assetPrefix` in next.config.ts.
 */
export const MOUNT = "/centraldogma";

/**
 * Query flag on the redirect that sends a visitor from this deployment's own host to the
 * board's public address (BOARD_PUBLIC_ORIGIN, see proxy.ts). A request that carries it is
 * never redirected again, so the board can't end up in a redirect loop if the site in front
 * ever stops passing the visitor's host along. The board drops it from the address bar.
 */
export const MOVED_PARAM = "moved";

/** The address the browser should use for one of the board's own root paths. */
export function at(path: string): string {
  return path === "/" ? MOUNT : `${MOUNT}${path}`;
}

/**
 * The root path a request under the mount stands for, or null when the path is not
 * under it: "/centraldogma" → "/", "/centraldogma/api/state" → "/api/state".
 */
export function unmount(pathname: string): string | null {
  if (pathname === MOUNT) return "/";
  return pathname.startsWith(`${MOUNT}/`) ? pathname.slice(MOUNT.length) : null;
}
