import type { NextConfig } from "next";

/** Customer-facing invoice pages must never be indexed or leak their tokenised URL as a referrer. */
const privatePublicHeaders = [
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
];

/** The board's public home, https://digitalhorizon.dev/centraldogma. Keep in step with MOUNT in src/lib/mount.ts. */
const MOUNT = "/centraldogma";

const nextConfig: NextConfig = {
  // The Digital Horizon site forwards /centraldogma/* to this deployment, and only that
  // path: scripts, styles and fonts have to be requested under it too, or the browser
  // would ask digitalhorizon.dev/_next/… — the site's own build, not this one. Next
  // serves the build output at <assetPrefix>/_next/… as well as at /_next/….
  assetPrefix: MOUNT,
  async rewrites() {
    // A client's invoice is opened as <site>/invoice/<id> (lib/invoice/origin.ts). Same page
    // as /i/<id>, the shape of the links sent before the board moved to digitalhorizon.dev.
    return [{ source: "/invoice/:id", destination: "/i/:id" }];
  },
  async headers() {
    return [
      { source: "/i/:path*", headers: [...privatePublicHeaders, { key: "X-Frame-Options", value: "DENY" }] },
      { source: "/invoice/:path*", headers: [...privatePublicHeaders, { key: "X-Frame-Options", value: "DENY" }] },
      // Live quotes: also reached as digitalhorizon.dev/quote/<id>, which forwards here.
      { source: "/quote/:path*", headers: [...privatePublicHeaders, { key: "X-Frame-Options", value: "DENY" }] },
      { source: "/api/public/:path*", headers: privatePublicHeaders },
      // The board links invoice PDFs through the mount; same rules as at the root.
      { source: `${MOUNT}/api/public/:path*`, headers: privatePublicHeaders },
    ];
  },
};

export default nextConfig;
