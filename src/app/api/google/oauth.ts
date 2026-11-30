import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MOUNT } from "@/lib/mount";

/** Shared bits of the connect / callback pair. */
export const OAUTH_STATE_COOKIE = "google_oauth_state";

/** How long a started consent may take before its state stops being accepted. */
const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * The redirect URI Google must send the browser back to. Behind Vercel the
 * public host arrives in x-forwarded-host; GOOGLE_REDIRECT_URI overrides it
 * (e.g. when the board is served from a custom domain).
 */
export function redirectUriFor(req: Request): string {
  const fixed = process.env.GOOGLE_REDIRECT_URI;
  if (fixed) return fixed;
  return `${requestOrigin(req)}/api/google/callback`;
}

/** The origin the browser used for this request, as far as the headers tell. */
export function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto") || url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || url.host;
  return `${proto}://${host}`;
}

/**
 * Where the browser lands after the flow, with a short status for the Reminders tab.
 * `origin` is the host the flow was started on (carried in the signed state); without
 * one, the host of this request.
 */
export function doneUrl(req: Request, status: string, origin?: string): URL {
  return new URL(`${origin || requestOrigin(req)}${MOUNT}?google=${encodeURIComponent(status)}#reminders`);
}

/** The key the state is signed with. Any server-only secret will do; null when there is none. */
function stateKey(): string | null {
  return process.env.ASUKA_SESSION_SECRET || process.env.ASUKA_DASHBOARD_PASSWORD || process.env.GOOGLE_CLIENT_SECRET || null;
}

function sign(payload: string, key: string): string {
  return createHmac("sha256", key).update(`google-oauth-state:${payload}`).digest("base64url");
}

/**
 * The `state` for a consent started from `origin`: a random value plus the origin and the
 * time, signed. The signature is what lets the callback trust it when the state cookie is
 * out of reach — the board is opened at digitalhorizon.dev/centraldogma, but Google returns
 * to the redirect URI registered on this deployment's own host, where that cookie isn't sent.
 * Only /api/google/connect mints one, and that route is behind the login.
 */
export function mintOauthState(origin: string): string {
  const key = stateKey();
  const nonce = randomBytes(24).toString("base64url");
  if (!key) return nonce; // nothing to sign with: the state cookie alone guards the flow, as before
  const payload = Buffer.from(JSON.stringify({ n: nonce, o: origin, t: Date.now() })).toString("base64url");
  return `${payload}.${sign(payload, key)}`;
}

/** The origin a state was minted for, when its signature holds and it is still fresh; otherwise null. */
export function openOauthState(state: string | null): { origin: string } | null {
  const key = stateKey();
  if (!state || !key) return null;
  const [payload, sig, ...rest] = state.split(".");
  if (!payload || !sig || rest.length) return null;
  const expected = Buffer.from(sign(payload, key));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const { o, t } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { o?: unknown; t?: unknown };
    if (typeof o !== "string" || typeof t !== "number") return null;
    if (Date.now() - t > STATE_TTL_MS || t > Date.now() + 60_000) return null;
    if (!/^https?:\/\/[^/\s]+$/.test(o)) return null;
    return { origin: o };
  } catch {
    return null;
  }
}
