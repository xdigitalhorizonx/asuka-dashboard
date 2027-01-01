import { reversedIds } from "./ledger";
import {
  computePaycheck,
  employeeKey,
  laterPaycheck,
  paycheckLines,
  PayrollError,
  priorFor,
  validSettings,
  type Paycheck,
  type PayrollSettings,
} from "./payroll";
import {
  addEntry,
  DuplicateEntryError,
  listEntries,
  listPaychecks,
  newPaycheckId,
  nowIso,
  paycheckEntryId,
  payrollSettings,
  reverseEntry,
  savePaycheck,
  savePayrollSettings,
} from "./store";
import type { JournalEntry } from "./types";

/**
 * Payroll writes. A paycheck counts only while its journal entry exists and isn't reversed:
 * the record is written first and the entry second, so a failed booking leaves a record that
 * is simply ignored, never a liability with no paycheck behind it.
 */

export type PaycheckState = Paycheck & { voided: boolean };

/** Paychecks whose entry was booked, each marked voided when that entry has been reversed. */
export function paycheckStates(checks: Paycheck[], entries: JournalEntry[]): PaycheckState[] {
  const booked = new Set(entries.map((e) => e.id));
  const reversed = reversedIds(entries);
  return checks.filter((p) => booked.has(paycheckEntryId(p.id))).map((p) => ({ ...p, voided: reversed.has(paycheckEntryId(p.id)) }));
}

const live = (checks: Paycheck[], entries: JournalEntry[]) => paycheckStates(checks, entries).filter((p) => !p.voided);

export async function addPaycheck(input: { employee: string; payDate: string; grossCents: number; fedWithholdCents: number; officer: boolean }): Promise<{ paycheck: Paycheck; entry: JournalEntry }> {
  const employee = input.employee.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!employee) throw new PayrollError("Who was paid?");
  const [checks, entries, settings] = await Promise.all([listPaychecks(), listEntries(), payrollSettings()]);
  const current = live(checks, entries);
  const later = laterPaycheck(current, employee, input.payDate);
  if (later) {
    throw new PayrollError(`${later.employee} already has a paycheck dated ${later.payDate}. The yearly caps are worked out in date order, so void that one first, then enter them oldest first.`);
  }
  const calc = computePaycheck(input, priorFor(current, employee, input.payDate), settings);
  // Keep the spelling this person was first recorded under.
  const known = current.find((p) => employeeKey(p.employee) === employeeKey(employee));
  const paycheck: Paycheck = {
    id: newPaycheckId(),
    employee: known?.employee ?? employee,
    payDate: input.payDate,
    grossCents: input.grossCents,
    fedWithholdCents: input.fedWithholdCents,
    officer: input.officer,
    calc,
    settings,
    createdAt: nowIso(),
  };
  await savePaycheck(paycheck);
  try {
    const entry = await addEntry({
      id: paycheckEntryId(paycheck.id),
      date: paycheck.payDate,
      memo: `Paycheck: ${paycheck.employee}`,
      kind: "payroll",
      lines: paycheckLines(paycheck.grossCents, calc, input.officer),
      source: { type: "payroll", ref: paycheck.id },
    });
    return { paycheck, entry };
  } catch (e) {
    if (e instanceof DuplicateEntryError) throw new PayrollError("That paycheck was just recorded.");
    throw e;
  }
}

/** Cancel a paycheck by reversing its entry. Newest first per person, so no later cap math goes stale. */
export async function voidPaycheck(id: string): Promise<void> {
  const [checks, entries] = await Promise.all([listPaychecks(), listEntries()]);
  const current = live(checks, entries);
  const p = current.find((x) => x.id === id);
  if (!p) throw new PayrollError("That paycheck isn't on the books (it may already be voided).");
  const later = laterPaycheck(current, p.employee, p.payDate);
  if (later) throw new PayrollError(`Void ${p.employee}'s ${later.payDate} paycheck first: its caps were worked out with this one counted.`);
  await reverseEntry(paycheckEntryId(id));
}

/** New Nevada unemployment rate for paychecks recorded from now on. Earlier ones keep the rate they used. */
export async function setNvUiRate(nvUiRate: number): Promise<PayrollSettings> {
  const next = validSettings({ nvUiRate });
  await savePayrollSettings(next);
  return next;
}
