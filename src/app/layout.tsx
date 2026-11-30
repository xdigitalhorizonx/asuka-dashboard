import type { Metadata, Viewport } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import "./globals.css";
import { at } from "@/lib/mount";

const jakarta = Plus_Jakarta_Sans({
  variable: "--font-jakarta",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
});

const APP_NAME = "Central Dogma";

export const metadata: Metadata = {
  title: APP_NAME,
  applicationName: APP_NAME,
  description:
    "Reminders, calendar, notes, attachments, and CRM for conversations with Asuka Langley.",
  // iOS "Add to Home Screen" reads these: the label under the icon comes from
  // apple-mobile-web-app-title, the icon from apple-touch-icon.
  appleWebApp: {
    title: APP_NAME,
    capable: true,
    statusBarStyle: "default",
  },
  // Under the mount, like everything else the board's pages load (lib/mount.ts).
  manifest: at("/manifest.webmanifest"),
  icons: {
    icon: [
      { url: at("/icons/icon-32.png"), sizes: "32x32", type: "image/png" },
      { url: at("/icons/icon-192.png"), sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: at("/apple-touch-icon.png"), sizes: "180x180", type: "image/png" }],
  },
  // A private board: it now sits on the Digital Horizon site's own domain, so keep it out
  // of search results there (the invoice pages under /i set their own robots).
  robots: { index: false, follow: false, nocache: true },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#fcf8fb",
  colorScheme: "light",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${jakarta.variable} h-full`}>
      <body className="min-h-full antialiased">{children}</body>
    </html>
  );
}
