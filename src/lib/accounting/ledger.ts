import { DATE_RE, type Account, type AccountType, type JournalEntry, type JournalLine } from "./types";

/** Pure ledger math — no storage, no network. Everything in integer cents. */

export type Basis = "accrual" | "cash";

export class EntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EntryError";
  }
}

export const isDebitNormal = (t: AccountType) => t === "asset" || t === "expense";

export function entryTotals(lines: JournalLine[]): { debit: number; credit: number } {
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    debit += l.debit;
    credit += l.credit;
  }
  return { debit, credit };
}

/** Throws EntryError with a plain-English reason when an entry can't be booked. */
export function validateEntry(
  e: Pick<JournalEntry, "date" | "memo" | "lines">,
  accounts: Account[],
  lockedThrough: string | null
): void {
  if (!DATE_RE.test(e.date) || Number.isNaN(new Date(`${e.date}T00:00:00Z`).getTime())) throw new EntryError("Pick a valid date.");
  if (lockedThrough && e.date <= lockedThrough) throw new EntryError(`That period is closed through ${lockedThrough}. Date the entry after it.`);
  if (!e.memo.trim()) throw new EntryError("Add a short description.");
  if (e.lines.length < 2) throw new EntryError("An entry needs at least two lines.");
  const known = new Set(accounts.map((a) => a.code));
  for (const l of e.lines) {
    if (!known.has(l.account)) throw new EntryError(`Unknown account ${l.account}.`);
    if (!Number.isInteger(l.debit) || !Number.isInteger(l.credit) || l.debit < 0 || l.credit < 0) throw new EntryError("Amounts must be whole cents, not negative.");
    if ((l.debit > 0) === (l.credit > 0)) throw new EntryError("Each line is either a debit or a credit, with an amount.");
    if (l.cash) {
      const side = l.debit || l.credit;
      if (l.cash.reduce((s, c) => s + c.cents, 0) !== side) throw new EntryError("Cash-basis split doesn't match the line.");
      for (const c of l.cash) if (!known.has(c.account) || !Number.isInteger(c.cents) || c.cents <= 0) throw new EntryError("Bad cash-basis split.");
    }
  }
  const { debit, credit } = entryTotals(e.lines);
  if (debit !== credit) throw new EntryError(`Debits ($${(debit / 100).toFixed(2)}) and credits ($${(credit / 100).toFixed(2)}) must match.`);
  if (debit === 0) throw new EntryError("An entry can't be zero.");
}

/** The lines of an entry as a report on `basis` sees them (null = the entry doesn't count). */
export function linesFor(e: JournalEntry, basis: Basis): JournalLine[] | null {
  if (basis === "accrual") return e.lines;
  if (e.accrualOnly) return null;
  const out: JournalLine[] = [];
  for (const l of e.lines) {
    if (!l.cash) {
      out.push(l);
      continue;
    }
    for (const c of l.cash) out.push({ account: c.account, debit: l.debit ? c.cents : 0, credit: l.credit ? c.cents : 0 });
  }
  return out;
}

/** Entries that have been cancelled by a reversal (the original ids). */
export function reversedIds(entries: JournalEntry[]): Set<string> {
  const s = new Set<string>();
  for (const e of entries) if (e.reversalOf) s.add(e.reversalOf);
  return s;
}

/** The entry that cancels `e` line for line, dated `date`. */
export function reversalOf(e: JournalEntry, id: string, date: string, now: string): JournalEntry {
  return {
    id,
    date,
    memo: `Reversal of: ${e.memo}`,
    kind: "reversal",
    lines: e.lines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit, memo: l.memo, cash: l.cash })),
    reversalOf: e.id,
    accrualOnly: e.accrualOnly,
    source: e.source ? { ...e.source } : undefined,
    createdAt: now,
  };
}

export interface Balance {
  debit: number;
  credit: number;
}

/** Sum of every line per account for entries inside [from, to] (either bound optional). */
export function sumByAccount(entries: JournalEntry[], basis: Basis, from: string | null, to: string | null): Map<string, Balance> {
  const m = new Map<string, Balance>();
  for (const e of entries) {
    if (from && e.date < from) continue;
    if (to && e.date > to) continue;
    const lines = linesFor(e, basis);
    if (!lines) continue;
    for (const l of lines) {
      const b = m.get(l.account) ?? { debit: 0, credit: 0 };
      b.debit += l.debit;
      b.credit += l.credit;
      m.set(l.account, b);
    }
  }
  return m;
}

/** An account's balance in its natural direction (assets/expenses: debit − credit; the rest: credit − debit). */
export function natural(a: Account, b: Balance | undefined): number {
  if (!b) return 0;
  return isDebitNormal(a.type) ? b.debit - b.credit : b.credit - b.debit;
}

export interface TrialRow {
  code: string;
  name: string;
  type: AccountType;
  debit: number;
  credit: number;
}

export function trialBalance(entries: JournalEntry[], accounts: Account[], asOf: string): { rows: TrialRow[]; debit: number; credit: number } {
  const sums = sumByAccount(entries, "accrual", null, asOf);
  const rows: TrialRow[] = [];
  let debit = 0;
  let credit = 0;
  for (const a of [...accounts].sort((x, y) => (x.code < y.code ? -1 : 1))) {
    const b = sums.get(a.code);
    if (!b) continue;
    const net = b.debit - b.credit;
    if (net === 0 && b.debit === 0) continue;
    const d = net > 0 ? net : 0;
    const c = net < 0 ? -net : 0;
    debit += d;
    credit += c;
    rows.push({ code: a.code, name: a.name, type: a.type, debit: d, credit: c });
  }
  return { rows, debit, credit };
}

export interface ReportRow {
  code: string;
  name: string;
  cents: number;
}

export interface ProfitLoss {
  from: string;
  to: string;
  basis: Basis;
  income: ReportRow[];
  expenses: ReportRow[];
  totalIncome: number;
  totalExpenses: number;
  netIncome: number;
}

export function profitLoss(entries: JournalEntry[], accounts: Account[], from: string, to: string, basis: Basis): ProfitLoss {
  const sums = sumByAccount(entries, basis, from, to);
  const rows = (t: AccountType): ReportRow[] =>
    accounts
      .filter((a) => a.type === t)
      .map((a) => ({ code: a.code, name: a.name, cents: natural(a, sums.get(a.code)) }))
      .filter((r) => r.cents !== 0)
      .sort((x, y) => (x.code < y.code ? -1 : 1));
  const income = rows("income");
  const expenses = rows("expense");
  const totalIncome = income.reduce((s, r) => s + r.cents, 0);
  const totalExpenses = expenses.reduce((s, r) => s + r.cents, 0);
  return { from, to, basis, income, expenses, totalIncome, totalExpenses, netIncome: totalIncome - totalExpenses };
}

export interface BalanceSheet {
  asOf: string;
  assets: ReportRow[];
  liabilities: ReportRow[];
  equity: ReportRow[];
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  /** All-time net income through `asOf` (shown inside equity as "Retained earnings + current year"). */
  earnings: number;
  balanced: boolean;
}

export function balanceSheet(entries: JournalEntry[], accounts: Account[], asOf: string): BalanceSheet {
  const sums = sumByAccount(entries, "accrual", null, asOf);
  const rows = (t: AccountType): ReportRow[] =>
    accounts
      .filter((a) => a.type === t)
      .map((a) => ({ code: a.code, name: a.name, cents: natural(a, sums.get(a.code)) }))
      .filter((r) => r.cents !== 0)
      .sort((x, y) => (x.code < y.code ? -1 : 1));
  const assets = rows("asset");
  const liabilities = rows("liability");
  const equity = rows("equity");
  const earnings = rows("income").reduce((s, r) => s + r.cents, 0) - rows("expense").reduce((s, r) => s + r.cents, 0);
  const totalAssets = assets.reduce((s, r) => s + r.cents, 0);
  const totalLiabilities = liabilities.reduce((s, r) => s + r.cents, 0);
  const totalEquity = equity.reduce((s, r) => s + r.cents, 0) + earnings;
  return { asOf, assets, liabilities, equity, totalAssets, totalLiabilities, totalEquity, earnings, balanced: totalAssets === totalLiabilities + totalEquity };
}

export interface LedgerRow {
  date: string;
  entryId: string;
  memo: string;
  debit: number;
  credit: number;
  balance: number;
}

/** One account's register: opening balance before `from`, then every line with a running balance. */
export function generalLedger(entries: JournalEntry[], account: Account, from: string, to: string): { opening: number; rows: LedgerRow[]; closing: number } {
  const dir = isDebitNormal(account.type) ? 1 : -1;
  let running = 0;
  const rows: LedgerRow[] = [];
  const sorted = [...entries].sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? -1 : 1) : a.date < b.date ? -1 : 1));
  let opening = 0;
  for (const e of sorted) {
    if (e.date > to) continue;
    for (const l of e.lines) {
      if (l.account !== account.code) continue;
      running += (l.debit - l.credit) * dir;
      if (e.date < from) {
        opening = running;
      } else {
        rows.push({ date: e.date, entryId: e.id, memo: l.memo ? `${e.memo} — ${l.memo}` : e.memo, debit: l.debit, credit: l.credit, balance: running });
      }
    }
  }
  return { opening, rows, closing: running };
}

export interface AgingInput {
  id: string;
  number: string;
  client: string;
  issueDate: string;
  dueDate: string;
  balanceCents: number;
}

export interface AgingRow extends AgingInput {
  daysPast: number;
  bucket: "current" | "1-30" | "31-60" | "61-90" | "90+";
}

export function arAging(invoices: AgingInput[], asOf: string): { rows: AgingRow[]; totals: Record<AgingRow["bucket"], number>; total: number } {
  const day = (d: string) => Math.floor(new Date(`${d}T00:00:00Z`).getTime() / 86_400_000);
  const totals: Record<AgingRow["bucket"], number> = { current: 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  const rows: AgingRow[] = [];
  for (const i of invoices) {
    if (i.balanceCents <= 0) continue;
    const due = i.dueDate || i.issueDate;
    const daysPast = day(asOf) - day(due);
    const bucket = daysPast <= 0 ? "current" : daysPast <= 30 ? "1-30" : daysPast <= 60 ? "31-60" : daysPast <= 90 ? "61-90" : "90+";
    totals[bucket] += i.balanceCents;
    rows.push({ ...i, daysPast, bucket });
  }
  rows.sort((a, b) => b.daysPast - a.daysPast);
  return { rows, totals, total: rows.reduce((s, r) => s + r.balanceCents, 0) };
}

/** Does this bank description match a rule? */
export function ruleMatches(rule: { contains: string; direction: "in" | "out" | "any" }, description: string, cents: number): boolean {
  const needle = rule.contains.trim().toLowerCase();
  if (!needle || !description.toLowerCase().includes(needle)) return false;
  return rule.direction === "any" || (rule.direction === "in" ? cents > 0 : cents < 0);
}
