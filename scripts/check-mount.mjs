#!/usr/bin/env node
/**
 * Checks that a deployment serves the board both ways it has to:
 *  - under /centraldogma (how https://digitalhorizon.dev/centraldogma reaches it), and
 *  - at the root paths machines and clients use on the project's own host.
 *
 *   node scripts/check-mount.mjs <origin> [--mount-only] [--moved-to=<public origin>]
 *
 *   <origin>       e.g. https://asuka-dashboard-jet.vercel.app, https://digitalhorizon.dev,
 *                  http://localhost:3000
 *   --mount-only   the origin forwards only /centraldogma/… (the Digital Horizon site): skip the
 *                  root-path checks
 *   --moved-to=…   the origin is the project's own host and BOARD_PUBLIC_ORIGIN is set there
 *                  (e.g. --moved-to=https://digitalhorizon.dev): the board and its login must
 *                  redirect to that address, while everything else keeps answering here
 *   BOARD_PASSWORD when set, also signs in and checks the board and its API behind the login
 *   BYPASS         optional "x-vercel-protection-bypass" value for a protected preview
 *   COOKIE         optional cookie sent with every request (e.g. a preview's "_vercel_jwt=…")
 *
 * Read-only apart from the sign-in itself: it never writes board data.
 */
const args = process.argv.slice(2);
const origin = (args.find((a) => !a.startsWith("--")) || "").replace(/\/+$/, "");
const mountOnly = args.includes("--mount-only");
const movedTo = (args.find((a) => a.startsWith("--moved-to="))?.slice("--moved-to=".length) || "").replace(/\/+$/, "");
/** Where the board's page is asked for: with the redirect on, only the flagged URL is served on this host. */
const BOARD_PAGE = movedTo ? "/centraldogma?moved=1" : "/centraldogma";
if (!origin) {
  console.error("usage: node scripts/check-mount.mjs <origin> [--mount-only] [--moved-to=<public origin>]");
  process.exit(2);
}
const MOUNT = "/centraldogma";
const password = process.env.BOARD_PASSWORD || "";
const baseHeaders = process.env.BYPASS ? { "x-vercel-protection-bypass": process.env.BYPASS } : {};
const extraCookie = process.env.COOKIE || "";

let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
const get = (path, init = {}) => {
  const headers = { ...baseHeaders, ...(init.headers || {}) };
  const cookie = [extraCookie, headers.Cookie].filter(Boolean).join("; ");
  if (cookie) headers.Cookie = cookie;
  return fetch(origin + path, { redirect: "manual", ...init, headers });
};

// ── the old address hands people to the public one ──────────────────────────
if (movedTo) {
  for (const path of [MOUNT, `${MOUNT}/login`, ...(mountOnly ? [] : ["/", "/login"])]) {
    const res = await get(path);
    const loc = res.headers.get("location") || "";
    check(`moved: ${path} redirects to the public address`, res.status === 307 && loc.startsWith(`${movedTo}${MOUNT}?`) && loc.includes("moved=1"), `HTTP ${res.status} ${loc}`);
  }
  const carried = await get("/?google=connected");
  if (!mountOnly) check("moved: the redirect keeps the query", (carried.headers.get("location") || "").includes("google=connected"), carried.headers.get("location") || "");
}

// ── signed out, under the mount ──────────────────────────────────────────────
{
  const res = await get(BOARD_PAGE);
  const html = await res.text();
  const gated = html.includes('type="password"');
  check("mount: signed out, the login shows in place", res.status === 200 && gated, `HTTP ${res.status}`);
  check("mount: the login posts under the mount", !gated || html.includes(`action="${MOUNT}/api/login"`));

  const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u.startsWith("/"));
  const outside = assets.filter((u) => u !== MOUNT && !u.startsWith(`${MOUNT}/`));
  check("mount: every URL in the page is under the mount", outside.length === 0, outside.slice(0, 4).join(" "));

  const builds = assets.filter((u) => u.startsWith(`${MOUNT}/_next/`)).slice(0, 12);
  const statuses = await Promise.all(builds.map(async (u) => (await get(u)).status));
  check(`mount: ${builds.length} build assets load`, builds.length > 0 && statuses.every((s) => s === 200), statuses.join(","));

  const cc = res.headers.get("cache-control") || "";
  // `next dev` answers "no-cache, must-revalidate"; a build answers "private, no-store".
  check("mount: the signed-out page is never served from a cache", /no-store|private|no-cache/.test(cc), cc);
}
{
  const res = await get(`${MOUNT}/api/state`);
  check("mount: API refuses without a session", res.status === 401, `HTTP ${res.status}`);
}
{
  const res = await get(`${MOUNT}/manifest.webmanifest`);
  const m = res.ok ? await res.json().catch(() => null) : null;
  check("mount: manifest is open and starts under the mount", !!m && m.start_url === MOUNT && String(m.icons?.[0]?.src).startsWith(`${MOUNT}/`), `HTTP ${res.status}`);
  for (const p of ["/icons/icon-192.png", "/apple-touch-icon.png"]) {
    const r = await get(MOUNT + p);
    check(`mount: ${p} is open`, r.status === 200 && (r.headers.get("content-type") || "").startsWith("image/"), `HTTP ${r.status}`);
  }
}
{
  const res = await get(`${MOUNT}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "not-the-password", next: MOUNT }),
  });
  const loc = res.headers.get("location") || "";
  check("mount: a wrong password returns to the login with a relative Location", res.status === 303 && loc.startsWith(`${MOUNT}/login?e=1`), `HTTP ${res.status} ${loc}`);
  check("mount: a wrong password sets no session", !(res.headers.get("set-cookie") || "").includes("asuka_session="));
}
{
  const res = await get(`${MOUNT}/api/google/callback?error=access_denied`);
  const loc = res.headers.get("location") || "";
  check("mount: Google callback returns to the board under the mount", res.status === 302 && new URL(loc, origin).pathname === MOUNT, loc);
  console.log(`      (the callback would send the browser to: ${loc})`);
}

// ── what clients open: /invoice/<id> and /quote/<id>, wherever the board is reached ──
for (const [kind, path] of [["invoice", "/invoice/000000000000000000000000"], ["quote", "/quote/000000000000000000000000"]]) {
  const res = await get(path);
  const html = await res.text();
  // The app's own not-found page, not the login and not some other site's 404.
  check(`client pages: an unknown ${kind} is this app's 404 page`, res.status === 404 && html.includes(`${MOUNT}/_next/`) && !html.includes('type="password"'), `HTTP ${res.status}`);
  check(`client pages: ${kind} pages are noindex and send no referrer`, (res.headers.get("x-robots-tag") || "").includes("noindex") && /no-referrer/.test(res.headers.get("referrer-policy") || ""), `${res.headers.get("x-robots-tag") || "-"} / ${res.headers.get("referrer-policy") || "-"}`);
  const outside = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]).filter((u) => !u.startsWith(`${MOUNT}/`));
  check(`client pages: the ${kind} page asks for nothing outside the mount`, outside.length === 0, outside.slice(0, 3).join(" "));
  check(`client pages: the ${kind} page does not link the board's app manifest`, !/rel="manifest"/.test(html));
}
const invoicePdf = await get(`${MOUNT}/api/public/invoices/000000000000000000000000/pdf`);
check("client pages: an invoice PDF is reached through the mount", invoicePdf.status === 404, `HTTP ${invoicePdf.status}`);

// ── signed out, at the root of the project's own host ───────────────────────
if (!mountOnly) {
  if (!movedTo) {
    const page = await get("/");
    check("root: signed out, / redirects to /login", page.status === 307 && (page.headers.get("location") || "").endsWith("/login"), `HTTP ${page.status} ${page.headers.get("location") || ""}`);
  }
  check("root: API refuses without a session", (await get("/api/state")).status === 401);
  const sync = await get("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"action":"ping"}' });
  check("root: /api/sync is reachable and wants its bearer", sync.status === 401, `HTTP ${sync.status}`);
  const hook = await get("/api/stripe/webhook", { method: "POST", body: "{}" });
  check("root: /api/stripe/webhook reaches the route (not the login)", [400, 401, 503].includes(hook.status), `HTTP ${hook.status}`);
  const sms = await get("/api/dialpad/inbound", { method: "POST", body: "{}" });
  check("root: /api/dialpad/inbound reaches the route (not the login)", [400, 401, 403, 503].includes(sms.status), `HTTP ${sms.status}`);
  const cron = await get("/api/stripe/sync");
  check("root: /api/stripe/sync refuses without a session or the cron secret", cron.status === 401, `HTTP ${cron.status}`);
  // /i/<id> is the shape of the invoice links sent before the move. With the public address
  // set it forwards to <public>/invoice/<id>, query and all; without, it is the page itself.
  if (movedTo) {
    const old = await get("/i/000000000000000000000000?payment_intent=pi_check");
    const loc = old.headers.get("location") || "";
    check("root: an old /i/<id> invoice link forwards to the public address", old.status === 307 && loc === `${movedTo}/invoice/000000000000000000000000?payment_intent=pi_check`, `HTTP ${old.status} ${loc}`);
  }
  const inv = await get(movedTo ? "/invoice/000000000000000000000000" : "/i/000000000000000000000000");
  const invHtml = await inv.text();
  check("root: an unknown invoice is a 404 page, not the login", inv.status === 404 && !invHtml.includes('type="password"'), `HTTP ${inv.status}`);
  const invAssets = [...invHtml.matchAll(/(?:src|href)="(\/[^"]*_next\/[^"]+)"/g)].map((m) => m[1]).slice(0, 8);
  const invStatuses = await Promise.all(invAssets.map(async (u) => (await get(u)).status));
  check(`root: the invoice page's ${invAssets.length} build assets load`, invAssets.length > 0 && invStatuses.every((s) => s === 200), invStatuses.join(","));
  check("root: invoice pages are noindex", (inv.headers.get("x-robots-tag") || "").includes("noindex"));
  const pdf = await get("/api/public/invoices/000000000000000000000000/pdf");
  check("root: an unknown invoice PDF is a 404", pdf.status === 404, `HTTP ${pdf.status}`);
  const cb = await get("/api/google/callback?error=access_denied");
  check("root: Google callback is open", cb.status === 302, `HTTP ${cb.status}`);
}

// ── signed in (only when a password was given) ──────────────────────────────
if (password) {
  const login = await get(`${MOUNT}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password, next: MOUNT }),
  });
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  check("signed in: the password is accepted", login.status === 303 && login.headers.get("location") === MOUNT && cookie.startsWith("asuka_session="), `HTTP ${login.status} ${login.headers.get("location") || ""}`);
  const auth = { headers: { Cookie: cookie } };

  const board = await get(BOARD_PAGE, auth);
  const html = await board.text();
  check("signed in: the board loads at the mount", board.status === 200 && !html.includes('type="password"') && html.includes("Central Dogma"), `HTTP ${board.status}`);

  const state = await get(`${MOUNT}/api/state`, auth);
  const s = state.ok ? await state.json() : null;
  check("signed in: board state loads", !!s && Array.isArray(s.reminders) && Array.isArray(s.notes), `HTTP ${state.status}`);
  if (s) console.log(`      reminders ${s.reminders.length} (${s.remindersSource ?? "?"}), notes ${s.notes.length}, leads ${s.leads?.length ?? "?"}, customers ${s.customers?.length ?? "?"}, google connected: ${s.google?.connected}`);

  const files = await get(`${MOUNT}/api/files`, auth);
  const f = files.ok ? await files.json() : null;
  check("signed in: attachments list loads", !!f && Array.isArray(f.files), `HTTP ${files.status}`);
  if (f) console.log(`      attachments ${f.files.length}, storage ${f.mode}`);

  const invoices = await get(`${MOUNT}/api/invoices`, auth);
  const i = invoices.ok ? await invoices.json() : null;
  check("signed in: invoices load", !!i && Array.isArray(i.invoices), `HTTP ${invoices.status}`);
  if (i) {
    console.log(`      invoices ${i.invoices.length}, share links use ${i.origin}`);
    const probe = await fetch(`${i.origin}/i/000000000000000000000000`, { redirect: "manual", headers: baseHeaders }).catch(() => null);
    check("signed in: the invoice share-link host serves /i/…", !!probe && probe.status === 404, probe ? `HTTP ${probe.status}` : "unreachable");
  }

  const packages = await get(`${MOUNT}/api/invoices/packages`, auth);
  check("signed in: invoice packages load", packages.status === 200, `HTTP ${packages.status}`);
  const today = new Date().toISOString().slice(0, 10);
  const cal = await get(`${MOUNT}/api/calendar?from=${today}&to=${today}`, auth);
  check("signed in: calendar answers", [200, 409, 502, 503].includes(cal.status), `HTTP ${cal.status}`);
  const td = await get(`${MOUNT}/api/tokendrop`, auth);
  check("signed in: Token Drop answers", td.status === 200, `HTTP ${td.status}`);

  const connect = await get(`${MOUNT}/api/google/connect`, auth);
  const to = connect.headers.get("location") || "";
  if (connect.status === 302) {
    const u = new URL(to);
    check("signed in: Connect Google goes to Google with the registered redirect URI", /google\.com$/.test(u.hostname) && !!u.searchParams.get("redirect_uri"), u.searchParams.get("redirect_uri") || "");
  } else check("signed in: Connect Google answers", connect.status === 503, `HTTP ${connect.status} (Google not configured on this deployment)`);

  const out = await get(`${MOUNT}/api/logout`, { method: "POST", ...auth });
  check("signed in: logout returns to the login under the mount", out.status === 303 && out.headers.get("location") === `${MOUNT}/login`, `HTTP ${out.status} ${out.headers.get("location") || ""}`);
} else {
  console.log("      (BOARD_PASSWORD not set: signed-in checks skipped)");
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
