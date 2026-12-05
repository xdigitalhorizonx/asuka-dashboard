import type { Metadata, Viewport } from "next";
import { DH_FAVICON } from "@/lib/dh-favicon";

/**
 * Everything under /i is seen by Digital Horizon's clients, not by the board's owner:
 * Digital Horizon's icon and name instead of the dashboard's (Central Dogma / Asuka),
 * never indexed, never sent as a referrer. Clients open these pages as
 * digitalhorizon.dev/invoice/<id> (see lib/invoice/origin.ts), so the icon is inline.
 */
export const metadata: Metadata = {
  title: "Invoice · Digital Horizon",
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

export default function InvoiceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
