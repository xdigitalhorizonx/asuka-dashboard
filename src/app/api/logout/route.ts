import { SESSION_COOKIE, gateEnabled, seeOther } from "@/lib/auth";
import { MOUNT, at } from "@/lib/mount";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  const res = seeOther(gateEnabled() ? at("/login") : MOUNT);
  res.headers.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0`);
  return res;
}
