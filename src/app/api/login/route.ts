import { SESSION_COOKIE, SESSION_MAX_AGE, gateEnabled, mintSession, passwordMatches, safeNext, seeOther } from "@/lib/auth";
import { MOUNT, at } from "@/lib/mount";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Set-Cookie for the session; an empty value clears it. */
function sessionCookie(value: string, maxAge: number, secure: boolean): string {
  return [`${SESSION_COOKIE}=${value}`, "Path=/", `Max-Age=${maxAge}`, "HttpOnly", "SameSite=Lax", ...(secure ? ["Secure"] : [])].join("; ");
}

export async function POST(req: Request) {
  if (!gateEnabled()) return seeOther(MOUNT);

  const form = await req.formData();
  const password = String(form.get("password") ?? "");
  // Without a usable `next` the board itself is the destination; "/" would be the
  // Digital Horizon homepage when the board is opened at digitalhorizon.dev/centraldogma.
  const next = safeNext(form.get("next")?.toString(), MOUNT);

  if (!passwordMatches(password)) {
    await new Promise((r) => setTimeout(r, 600)); // blunt brute-force attempts
    const back = new URLSearchParams({ e: "1" });
    if (next !== MOUNT) back.set("next", next);
    return seeOther(`${at("/login")}?${back}`);
  }

  const res = seeOther(next);
  const secure = new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
  res.headers.append("Set-Cookie", sessionCookie(await mintSession(), SESSION_MAX_AGE, secure));
  return res;
}
