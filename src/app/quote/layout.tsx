import type { Metadata, Viewport } from "next";

/**
 * Everything under /quote is seen by Digital Horizon's clients, like /i (the live
 * invoices): Digital Horizon's icon and name, never indexed, never sent as a referrer.
 * The icon is inline because these pages are also served through digitalhorizon.dev,
 * which forwards /quote/* and the board's mount here and nothing else.
 */
const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#FFFFFF"/><line x1="9" y1="15" x2="39" y2="15" stroke="#F28CB4" stroke-width="6.5" stroke-linecap="round"/><line x1="15.5" y1="24" x2="32.5" y2="24" stroke="#5EA9EA" stroke-width="6.5" stroke-linecap="round"/><line x1="20" y1="33" x2="28" y2="33" stroke="#7ECF97" stroke-width="6.5" stroke-linecap="round"/></svg>'
  );

export const metadata: Metadata = {
  title: "Proposal · Digital Horizon",
  applicationName: "Digital Horizon",
  icons: { icon: [{ url: ICON, type: "image/svg+xml" }] },
  appleWebApp: { title: "Digital Horizon", capable: false },
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export const viewport: Viewport = { themeColor: "#ffffff", colorScheme: "light" };

export default function QuoteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
