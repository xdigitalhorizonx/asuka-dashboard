import { at } from "@/lib/mount";
import type { Account, BankLink, BankTxn, JournalEntry, Rule } from "@/lib/accounting/types";
import type { AgingInput } from "@/lib/accounting/ledger";
import type { Paycheck, PayrollSettings } from "@/lib/accounting/payroll";

export interface Snapshot {
  accounts: Account[];
  entries: JournalEntry[];
  links: (BankLink & { balance: { cents: number; asOf: string; checkedAt?: string } | null })[];
  txns: BankTxn[];
  rules: Rule[];
  lockedThrough: string | null;
  /** Every recorded paycheck, oldest first; `voided` ones no longer count. */
  paychecks: (Paycheck & { voided: boolean })[];
  payroll: PayrollSettings;
  invoices: AgingInput[];
  stripe: { configured: boolean; mode: "live" | "test" | "unknown"; publishable: boolean };
}

export class ApiError extends Error {}

export async function load(): Promise<Snapshot> {
  const r = await fetch(at("/api/accounting"), { cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError((j as { error?: string }).error || `Couldn't load the books (${r.status})`);
  return j as Snapshot;
}

export async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  const r = await fetch(at(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError((j as { error?: string }).error || `Request failed (${r.status})`);
  return j as T;
}

export const act = <T = Record<string, unknown>>(action: string, body: Record<string, unknown> = {}) => post<T>("/api/accounting", { action, ...body });

/** Integer cents → "$1,234.56" (negatives as "-$1,234.56"). */
export function usd(cents: number): string {
  const abs = Math.abs(cents);
  const s = `$${(abs / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return cents < 0 ? `-${s}` : s;
}

/** What the user typed → whole cents, or null when it isn't a clean amount. */
export function parseCents(raw: string): number | null {
  const t = raw.replace(/[$,\s]/g, "");
  if (!/^-?\d*\.?\d{0,2}$/.test(t) || t === "" || t === "." || t === "-") return null;
  return Math.round(Number(t) * 100);
}

export function fmtDate(d: string): string {
  const dt = new Date(`${d}T00:00:00`);
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function csv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\r\n");
}

export function download(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

export const PRESETS = ["This month", "Last month", "This quarter", "Year to date", "Last year", "All time"] as const;
export type Preset = (typeof PRESETS)[number];

/** [from, to] for a preset, relative to the local date `today`. */
export function presetRange(p: Preset, today: string): [string, string] {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const last = (yy: number, mm: number) => new Date(yy, mm, 0).getDate();
  if (p === "This month") return [ymd(y, m, 1), ymd(y, m, last(y, m))];
  if (p === "Last month") {
    const py = m === 1 ? y - 1 : y;
    const pm = m === 1 ? 12 : m - 1;
    return [ymd(py, pm, 1), ymd(py, pm, last(py, pm))];
  }
  if (p === "This quarter") {
    const q = Math.floor((m - 1) / 3) * 3 + 1;
    return [ymd(y, q, 1), ymd(y, q + 2, last(y, q + 2))];
  }
  if (p === "Year to date") return [ymd(y, 1, 1), today];
  if (p === "Last year") return [ymd(y - 1, 1, 1), ymd(y - 1, 12, 31)];
  return ["2000-01-01", today];
}
