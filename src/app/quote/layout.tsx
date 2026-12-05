import type { Metadata, Viewport } from "next";
import { DH_FAVICON } from "@/lib/dh-favicon";

/**
 * Everything under /quote is seen by Digital Horizon's clients, like /i (the live
 * invoices): Digital Horizon's icon and name, never indexed, never sent as a referrer.
 * The icon is inline (lib/dh-favicon.ts) because these pages are served through
 * digitalhorizon.dev, which forwards /quote/* and the board's mount here and nothing else.
 */
export const metadata: Metadata = {
  title: "Proposal · Digital Horizon",
  applicationName: "Digital Horizon",
  icons: { icon: [{ url: DH_FAVICON, type: "image/svg+xml" }] },
  // Not the board's web-app manifest (the root layout links it): installing a client page
  // from it would open the board's login.
  manifest: null,
  appleWebApp: { title: "Digital Horizon", capable: false },
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export const viewport: Viewport = { themeColor: "#ffffff", colorScheme: "light" };

export default function QuoteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
