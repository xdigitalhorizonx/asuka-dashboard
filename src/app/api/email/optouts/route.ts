import { NextResponse } from "next/server";
import { addOptout, optoutKey, removeOptout } from "@/lib/email/server";
import { isEmail } from "@/lib/email/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function keyFrom(req: Request): Promise<string | null> {
  const { email } = (await req.json().catch(() => ({}))) as { email?: string };
  return email && isEmail(email) ? optoutKey(email) : null;
}

/** POST /api/email/optouts { email } — mark an address do-not-email from the board (they asked by phone, say). */
export async function POST(req: Request) {
  const key = await keyFrom(req);
  if (!key) return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
  await addOptout(key, "board");
  return NextResponse.json({ ok: true, key });
}

/** DELETE /api/email/optouts { email } — put an unsubscribed address back on the list. */
export async function DELETE(req: Request) {
  const key = await keyFrom(req);
  if (!key) return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
  return NextResponse.json({ ok: true, key, removed: await removeOptout(key) });
}
