import { MOUNT, at } from "@/lib/mount";

export const dynamic = "force-static";

/**
 * Web app manifest. Safari on iOS reads short_name / icons as a fallback to the
 * apple-* tags in layout.tsx; Android and desktop Chrome use it for the install
 * prompt. Kept open in proxy.ts — the manifest is fetched without cookies, so it
 * can't sit behind the login.
 *
 * A route handler rather than app/manifest.ts: that file convention always links
 * /manifest.webmanifest at the root of the host, which on digitalhorizon.dev is the
 * Digital Horizon site, not the board. layout.tsx links this one under the mount.
 */
export function GET() {
  const manifest = {
    name: "Central Dogma",
    short_name: "Central Dogma",
    description: "Asuka Langley's ops board — reminders, calendar, notes, CRM, customers.",
    start_url: MOUNT,
    scope: MOUNT,
    display: "standalone",
    background_color: "#fcf8fb",
    theme_color: "#fcf8fb",
    icons: [
      { src: at("/icons/icon-192.png"), sizes: "192x192", type: "image/png" },
      { src: at("/icons/icon-512.png"), sizes: "512x512", type: "image/png" },
      { src: at("/icons/icon-512-maskable.png"), sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}
