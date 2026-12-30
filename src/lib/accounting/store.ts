import {
  deleteObjects,
  listObjects,
  ObjectExistsError,
  putObject,
  randomId,
  readObjectJson,
  ROOT,
  type StoredObject,
} from "../blobstore";
import { reversalOf, reversedIds, validateEntry } from "./ledger";
import { DEFAULT_PAYROLL_SETTINGS, type Paycheck, type PayrollSettings } from "./payroll";
import { DEFAULT_ACCOUNTS, type Account, type BankLink, type BankTxn, type JournalEntry, type PeriodLock, type Rule } from "./types";

/**
 * Accounting storage on Vercel Blob. Nothing is ever overwritten:
 *   accounting/journal/<id>.json     one balanced entry (a fix is a NEW reversing entry)
 *   accounting/accounts/<code>.json  accounts the owner added to the chart
 *   accounting/bank/link-<fca>.json  a linked bank account (removed only by "unlink")
 *   accounting/bank/txns-<ts>-<r>.json  a batch of imported bank transactions (deduped by id on read)
 *   accounting/bank/holder.json      the Stripe customer the bank link belongs to
 *   accounting/rules/<id>.json       auto-categorize rules (deletable)
 *   accounting/locks/<through>.json  period closes; the latest date wins
 *   accounting/payroll/check-<id>.json     one recorded paycheck (voided by reversing its entry)
 *   accounting/payroll/settings-<ts>.json  payroll rates; the latest wins
 *
 * Writing a journal id that already exists fails (allowOverwrite is off), which is what
 * makes the importers idempotent: the same invoice / charge / bank line can't be booked twice.
 */

const P = `${ROOT}/accounting/`;
const JOURNAL = `${P}journal/`;
const ACCOUNTS = `${P}accounts/`;
const BANK = `${P}bank/`;
const RULES = `${P}rules/`;
const LOCKS = `${P}locks/`;
const PAYROLL = `${P}payroll/`;

const jsonType = { contentType: "application/json" };
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** Immutable objects never change once written, so each server instance can cache them forever. */
const cache = new Map<string, unknown>();
async function readCached<T>(o: StoredObject): Promise<T | null> {
  if (cache.has(o.pathname)) return cache.get(o.pathname) as T;
  const v = await readObjectJson<T>(o);
  if (v !== null) {
    if (cache.size > 20_000) cache.clear();
    cache.set(o.pathname, v);
  }
  return v;
}

async function readAll<T>(prefix: string): Promise<T[]> {
  const objs = (await listObjects(prefix)).filter((o) => o.pathname.endsWith(".json"));
  const out: T[] = [];
  // Small batches so a few hundred entries don't open hundreds of sockets at once.
  for (let i = 0; i < objs.length; i += 20) {
    const part = await Promise.all(objs.slice(i, i + 20).map((o) => readCached<T>(o)));
    for (const v of part) if (v) out.push(v);
  }
  return out;
}

const newId = (prefix: string) => `${prefix}_${randomId(14)}`;
export const nowIso = () => new Date().toISOString();

/* ───────── chart of accounts ───────── */

export async function listAccounts(): Promise<Account[]> {
  const custom = await readAll<Account>(ACCOUNTS);
  const byCode = new Map<string, Account>(DEFAULT_ACCOUNTS.map((a) => [a.code, a]));
  for (const a of custom) byCode.set(a.code, { ...a, custom: true });
  return [...byCode.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
}

export async function addAccount(a: Pick<Account, "code" | "name" | "type" | "note">): Promise<Account> {
  if (!/^\d{4}$/.test(a.code)) throw new Error("Account codes are four digits.");
  if (!a.name.trim()) throw new Error("Give the account a name.");
  const want: Record<Account["type"], RegExp> = { asset: /^1/, liability: /^2/, equity: /^3/, income: /^4/, expense: /^[5-9]/ };
  if (!want[a.type].test(a.code)) throw new Error(`A ${a.type} account's code should start with ${a.type === "expense" ? "5–9" : { asset: "1", liability: "2", equity: "3", income: "4" }[a.type as "asset"]}.`);
  if ((await listAccounts()).some((x) => x.code === a.code)) throw new Error(`Account ${a.code} already exists.`);
  const acct: Account = { code: a.code, name: a.name.trim(), type: a.type, note: a.note?.trim() || undefined, custom: true };
  try {
    await putObject(`${ACCOUNTS}${a.code}.json`, JSON.stringify(acct), jsonType);
  } catch (e) {
    if (e instanceof ObjectExistsError) throw new Error(`Account ${a.code} already exists.`);
    throw e;
  }
  return acct;
}

/* ───────── period locks ───────── */

export async function lockedThrough(): Promise<string | null> {
  const locks = await readAll<PeriodLock>(LOCKS);
  return locks.map((l) => l.through).sort().pop() ?? null;
}

export async function closePeriod(through: string): Promise<PeriodLock> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through)) throw new Error("Pick a valid date.");
  const cur = await lockedThrough();
  if (cur && through <= cur) throw new Error(`Books are already closed through ${cur}.`);
  const lock: PeriodLock = { through, lockedAt: nowIso() };
  await putObject(`${LOCKS}${through}.json`, JSON.stringify(lock), jsonType);
  return lock;
}

/* ───────── journal ───────── */

export async function listEntries(): Promise<JournalEntry[]> {
  const all = await readAll<JournalEntry>(JOURNAL);
  return all.sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? -1 : 1) : a.date < b.date ? -1 : 1));
}

export class DuplicateEntryError extends Error {
  constructor(id: string) {
    super(`entry ${id} already exists`);
    this.name = "DuplicateEntryError";
  }
}

export type NewEntry = Omit<JournalEntry, "id" | "createdAt"> & { id?: string };

/**
 * Book one entry. A caller-supplied `id` makes the write idempotent (a second attempt throws
 * DuplicateEntryError). `ignoreLock` is for the importers' own back-dated sources only when
 * the owner explicitly asks; normal use respects the closed period.
 */
export async function addEntry(input: NewEntry, ctx?: { accounts?: Account[]; locked?: string | null }): Promise<JournalEntry> {
  const accounts = ctx?.accounts ?? (await listAccounts());
  const locked = ctx && "locked" in ctx ? ctx.locked ?? null : await lockedThrough();
  const entry: JournalEntry = { ...input, id: input.id ?? newId("je"), createdAt: nowIso() };
  if (!ID_RE.test(entry.id)) throw new Error("bad entry id");
  validateEntry(entry, accounts, locked);
  try {
    await putObject(`${JOURNAL}${entry.id}.json`, JSON.stringify(entry), jsonType);
  } catch (e) {
    if (e instanceof ObjectExistsError) throw new DuplicateEntryError(entry.id);
    throw e;
  }
  cache.set(`${JOURNAL}${entry.id}.json`, entry);
  return entry;
}

/** Cancel an entry with a mirror-image entry dated `date` (default: the original's date, or the day after the lock). */
export async function reverseEntry(id: string, date?: string): Promise<JournalEntry> {
  const entries = await listEntries();
  const orig = entries.find((e) => e.id === id);
  if (!orig) throw new Error("Entry not found.");
  if (orig.reversalOf) throw new Error("A reversal can't be reversed — book a new entry instead.");
  if (reversedIds(entries).has(id)) throw new Error("That entry is already reversed.");
  const locked = await lockedThrough();
  let when = date || orig.date;
  if (locked && when <= locked) when = nextDay(locked);
  const rev = reversalOf(orig, `rev_${id}`, when, nowIso());
  try {
    return await addEntry(rev, { locked: null });
  } catch (e) {
    if (e instanceof DuplicateEntryError) throw new Error("That entry is already reversed.");
    throw e;
  }
}

export function nextDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/* ───────── bank ───────── */

interface DirectionRecord {
  fcAccountId: string;
  flip: boolean;
  at: string;
}

/** Latest direction decision per bank account (flip = the bank's sign is the opposite of ours). */
async function directions(): Promise<Map<string, DirectionRecord>> {
  const m = new Map<string, DirectionRecord>();
  for (const d of (await readAll<DirectionRecord>(BANK + "dir-")).sort((a, b) => (a.at < b.at ? -1 : 1))) m.set(d.fcAccountId, d);
  return m;
}

export async function setDirection(fcAccountId: string, flip: boolean): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(fcAccountId)) throw new Error("bad bank account id");
  if (!(await listBankLinks()).some((l) => l.fcAccountId === fcAccountId)) throw new Error("That bank account isn't linked.");
  const booked = (await listEntries()).some((e) => e.source?.type === "bank");
  const had = (await directions()).get(fcAccountId);
  if (booked && had && had.flip !== flip) throw new Error("Bank lines are already booked with the current direction. Undo them first, then change it.");
  await putObject(`${BANK}dir-${fcAccountId}-${Date.now()}.json`, JSON.stringify({ fcAccountId, flip, at: nowIso() } satisfies DirectionRecord), jsonType);
}

export interface StoredBalance {
  fcAccountId: string;
  cents: number;
  /** When the bank says the balance was true. */
  asOf: string;
  /** When we asked. */
  checkedAt: string;
}

/** Remember a balance check. Balances are only ever fetched when someone presses "Check balance". */
export async function saveBankBalance(b: Omit<StoredBalance, "checkedAt">): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(b.fcAccountId)) throw new Error("bad bank account id");
  await putObject(`${BANK}bal-${b.fcAccountId}-${Date.now()}.json`, JSON.stringify({ ...b, checkedAt: nowIso() } satisfies StoredBalance), jsonType);
}

/** The last balance we checked for each account (no call to Stripe). */
export async function latestBankBalances(): Promise<Map<string, StoredBalance>> {
  const m = new Map<string, StoredBalance>();
  for (const b of (await readAll<StoredBalance>(BANK + "bal-")).sort((a, c) => (a.checkedAt < c.checkedAt ? -1 : 1))) m.set(b.fcAccountId, b);
  return m;
}

/** True when this account's stored signs are the opposite of ours (decided at the direction check). */
export async function isFlipped(fcAccountId: string): Promise<boolean> {
  return (await directions()).get(fcAccountId)?.flip === true;
}

export async function listBankLinks(): Promise<BankLink[]> {
  const [links, dirs] = await Promise.all([readAll<BankLink>(BANK + "link-"), directions()]);
  return links.map((l) => ({ ...l, directionConfirmed: dirs.has(l.fcAccountId) })).sort((a, b) => (a.linkedAt < b.linkedAt ? -1 : 1));
}

export async function saveBankLink(link: BankLink): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(link.fcAccountId)) throw new Error("bad bank account id");
  try {
    await putObject(`${BANK}link-${link.fcAccountId}.json`, JSON.stringify(link), jsonType);
  } catch (e) {
    if (!(e instanceof ObjectExistsError)) throw e; // already linked: keep the first mapping
  }
}

export async function unlinkBank(fcAccountId: string): Promise<void> {
  const objs = (await listObjects(`${BANK}link-${fcAccountId}`)).filter((o) => o.pathname === `${BANK}link-${fcAccountId}.json`);
  await deleteObjects(objs);
  for (const o of objs) cache.delete(o.pathname);
}

export async function getHolder(): Promise<{ customerId: string; livemode: boolean } | null> {
  const o = (await listObjects(`${BANK}holder`)).find((x) => x.pathname === `${BANK}holder.json`);
  return o ? readObjectJson(o) : null;
}

export async function saveHolder(h: { customerId: string; livemode: boolean }): Promise<void> {
  try {
    await putObject(`${BANK}holder.json`, JSON.stringify(h), jsonType);
  } catch (e) {
    if (!(e instanceof ObjectExistsError)) throw e;
  }
}

/** Stored lines exactly as the bank sent them (no direction flip) — for the importer's change check. */
export async function listBankTxnsRaw(): Promise<BankTxn[]> {
  const batches = await readAll<BankTxn[]>(BANK + "txns-");
  const byId = new Map<string, BankTxn>();
  // Later batches win: a pending line becomes posted (or void) in a newer batch.
  for (const b of batches.flat()) {
    const prev = byId.get(b.id);
    if (!prev || b.importedAt >= prev.importedAt) byId.set(b.id, b);
  }
  return [...byId.values()];
}

/** Bank lines with money-in positive, after applying each account's confirmed direction. Newest first. */
export async function listBankTxns(): Promise<BankTxn[]> {
  const [raw, dirs] = await Promise.all([listBankTxnsRaw(), directions()]);
  return raw
    .map((t) => (dirs.get(t.fcAccountId)?.flip ? { ...t, cents: -t.cents } : t))
    .sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1));
}

export async function saveBankTxns(txns: BankTxn[]): Promise<void> {
  if (!txns.length) return;
  await putObject(`${BANK}txns-${Date.now()}-${randomId(6)}.json`, JSON.stringify(txns), jsonType);
}

/* ───────── rules ───────── */

export async function listRules(): Promise<Rule[]> {
  return (await readAll<Rule>(RULES)).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

export async function addRule(r: Pick<Rule, "contains" | "direction" | "account">): Promise<Rule> {
  const contains = r.contains.trim();
  if (contains.length < 3) throw new Error("A rule needs at least 3 characters to match.");
  const accounts = await listAccounts();
  if (!accounts.some((a) => a.code === r.account)) throw new Error("Unknown account.");
  const rule: Rule = { id: newId("rule"), contains, direction: r.direction, account: r.account, createdAt: nowIso() };
  await putObject(`${RULES}${rule.id}.json`, JSON.stringify(rule), jsonType);
  return rule;
}

export async function deleteRule(id: string): Promise<void> {
  if (!ID_RE.test(id)) throw new Error("bad rule id");
  const objs = (await listObjects(`${RULES}${id}`)).filter((o) => o.pathname === `${RULES}${id}.json`);
  await deleteObjects(objs);
  for (const o of objs) cache.delete(o.pathname);
}

/* ───────── payroll ───────── */

/** Every paycheck ever recorded, oldest first. A voided one is still here: its entry is reversed. */
export async function listPaychecks(): Promise<Paycheck[]> {
  return (await readAll<Paycheck>(PAYROLL + "check-")).sort((a, b) => (a.payDate === b.payDate ? (a.createdAt < b.createdAt ? -1 : 1) : a.payDate < b.payDate ? -1 : 1));
}

export const newPaycheckId = () => randomId(14);
/** The journal entry a paycheck books. One paycheck, one entry, so it can't be booked twice. */
export const paycheckEntryId = (id: string) => `pay_${id}`;

export async function savePaycheck(p: Paycheck): Promise<void> {
  if (!ID_RE.test(p.id)) throw new Error("bad paycheck id");
  await putObject(`${PAYROLL}check-${p.id}.json`, JSON.stringify(p), jsonType);
}

interface SettingsRecord extends PayrollSettings {
  at: string;
}

export async function payrollSettings(): Promise<PayrollSettings> {
  const latest = (await readAll<SettingsRecord>(PAYROLL + "settings-")).sort((a, b) => (a.at < b.at ? -1 : 1)).pop();
  return latest ? { nvUiRate: latest.nvUiRate } : DEFAULT_PAYROLL_SETTINGS;
}

export async function savePayrollSettings(s: PayrollSettings): Promise<void> {
  await putObject(`${PAYROLL}settings-${Date.now()}.json`, JSON.stringify({ ...s, at: nowIso() } satisfies SettingsRecord), jsonType);
}
