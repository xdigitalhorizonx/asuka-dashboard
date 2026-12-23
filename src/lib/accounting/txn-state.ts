import { reversedIds } from "./ledger";
import type { BankTxn, JournalEntry } from "./types";

export interface TxnState {
  txn: BankTxn;
  /** The live (un-reversed) entry that booked it, if any. */
  entryId: string | null;
}

/** Which bank lines are booked, by looking at live journal entries that cite them. */
export function txnStates(txns: BankTxn[], entries: JournalEntry[]): TxnState[] {
  const gone = reversedIds(entries);
  const byTxn = new Map<string, string>();
  for (const e of entries) {
    if (e.source?.type === "bank" && !e.reversalOf && !gone.has(e.id)) byTxn.set(e.source.ref, e.id);
  }
  return txns.map((t) => ({ txn: t, entryId: byTxn.get(t.id) ?? null }));
}

/** Words that say how money moved, not who it went to; on their own they don't name anyone. */
const GENERIC = new Set(
  "ach atm card check ck credit debit deposit draft external electronic from home banking internal mobile online payment pos purchase share to transfer visa withdrawal".split(" ")
);

/**
 * The name part of a bank description, for spotting other lines from the same place: case and
 * spacing are ignored, and so are reference numbers, dates and store numbers after the first word.
 * When nothing but generic words would be left ("CHECK 1023"), the whole description is the name,
 * so two different checks are never treated as the same payee.
 */
export function txnNameKey(description: string): string {
  const full = description.toLowerCase().replace(/\s+/g, " ").trim();
  const words = full.split(/[\s*#]+/).filter(Boolean);
  const kept = words.filter((w, i) => i === 0 || (w.match(/\d/g)?.length ?? 0) < 2);
  return kept.every((w) => GENERIC.has(w.replace(/[^a-z]/g, ""))) ? full : kept.join(" ");
}

/** Same name and same direction (money in / money out), so one category fits both. */
export function sameNameKey(t: Pick<BankTxn, "description" | "cents">): string {
  return `${t.cents > 0 ? "in" : "out"}|${txnNameKey(t.description)}`;
}
