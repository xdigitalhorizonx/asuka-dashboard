import Stripe from "stripe";

/** The Stripe client the bank feed (Financial Connections) uses. Card charges and invoices are not booked from here. */

const TZ = "America/Los_Angeles";

/** Pacific-time calendar date of an instant (ISO string or unix seconds). */
export function localDate(when: string | number): string {
  const d = typeof when === "number" ? new Date(when * 1000) : new Date(when);
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

export function stripeKey(): string {
  return process.env.STRIPE_SECRET_KEY || "";
}

let client: Stripe | null = null;
let clientKey = "";
export function stripeClient(): Stripe {
  const key = stripeKey();
  if (!key) throw new Error("Stripe isn't configured (STRIPE_SECRET_KEY).");
  if (!client || clientKey !== key) {
    client = new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: "Central Dogma accounting" } });
    clientKey = key;
  }
  return client;
}
