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
