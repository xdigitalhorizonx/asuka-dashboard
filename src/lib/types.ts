export type ReminderPriority = "low" | "medium" | "high";
export type ReminderSource = "asuka" | "manual";
/** Where reminders live: Brandon's Google Tasks list, or the JSON vault when Google isn't configured. */
export type RemindersBackend = "google" | "vault";

export interface Reminder {
  id: string;
  title: string;
  notes: string;
  /** Local "YYYY-MM-DD", or "" for an undated task. */
  dueAt: string;
  time?: string;
  priority: ReminderPriority;
  done: boolean;
  createdAt: string;
  source: ReminderSource;
}

/**
 * Dashboard-side fields Google Tasks has no column for, keyed by Google task id.
 * Server-owned: never sent to, or accepted from, the browser.
 */
export interface ReminderMeta {
  priority: ReminderPriority;
  time?: string;
  source: ReminderSource;
  /** The id the reminder was first known by (Asuka's "r6", a manual uid) so re-syncs find the same task. */
  externalId?: string;
  createdAt: string;
}

/** The Google account link made by the in-app Connect flow. Server-owned; the browser never sees it. */
export interface GoogleLink {
  /** AES-GCM ciphertext of the refresh token (see lib/google.ts). */
  refreshTokenEnc: string;
  email: string;
  scopes: string[];
  connectedAt: string;
}

/** A Google Calendar event as shown on the board. */
export interface CalendarEvent {
  id: string;
  title: string;
  /** RFC 3339 for timed events, "YYYY-MM-DD" for all-day ones. */
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  link?: string;
}

/**
 * Day plans: for a local "YYYY-MM-DD", the reminder ids to work through, in order.
 * Lives in the vault for both backends (Google Tasks has no column for it) and
 * changes only through /api/reminders, never the whole-board post.
 */
export type DayPlans = Record<string, string[]>;

const PLAN_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isPlanDay = (v: unknown): v is string => typeof v === "string" && PLAN_DAY.test(v);

/** Keep only well-formed days and ids; drop duplicates and empty days. */
export function normalizeDayPlans(raw: unknown): DayPlans {
  const out: DayPlans = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [day, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPlanDay(day) || !Array.isArray(ids)) continue;
    const clean = [...new Set(ids.filter((i): i is string => typeof i === "string" && i.length > 0 && i.length <= 200))];
    if (clean.length) out[day] = clean;
  }
  return out;
}

export const REMINDER_PRIORITIES: ReminderPriority[] = ["low", "medium", "high"];

export function isReminderPriority(v: unknown): v is ReminderPriority {
  return v === "low" || v === "medium" || v === "high";
}

/** Coerce an incoming reminder (Asuka sync, browser) into the current shape. */
export function normalizeReminder(raw: Partial<Reminder> & { id: string; title: string }): Reminder {
  const now = new Date().toISOString();
  const dueAt = typeof raw.dueAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.dueAt) ? raw.dueAt : "";
  const time = typeof raw.time === "string" && /^\d{2}:\d{2}$/.test(raw.time) ? raw.time : undefined;
  return {
    id: raw.id,
    title: raw.title,
    notes: typeof raw.notes === "string" ? raw.notes : "",
    dueAt,
    ...(time ? { time } : {}),
    priority: isReminderPriority(raw.priority) ? raw.priority : "medium",
    done: raw.done === true,
    createdAt: raw.createdAt || now,
    source: raw.source === "asuka" ? "asuka" : "manual",
  };
}

export interface Note {
  id: string;
  title: string;
  /** Plain text — search, previews and Asuka read this. */
  body: string;
  /** Formatted copy of `body` (bold, colour, highlight…), when it has any. See lib/rich-text.ts. */
  html?: string;
  updatedAt: string;
  pinned: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  dataUrl: string;
  createdAt: string;
  linkedReminderId?: string;
}

export type CrmStage = "new_lead" | "appointment_set" | "proposal_sent" | "closed_won" | "lost";

/** One timestamped entry in a lead's running log (call, email, meeting, …). */
export interface LeadNote {
  id: string;
  /** Plain text — search, the Overview feed and Asuka read this. */
  body: string;
  /** Formatted copy of `body`, when it has any. See lib/rich-text.ts. */
  html?: string;
  createdAt: string;
  /** Set when the note was changed after it was logged. */
  editedAt?: string;
}

export interface Lead {
  id: string;
  name: string;
  company: string;
  email: string;
  phone: string;
  value: number;
  stage: CrmStage;
  /** Background / sourcing intel — one free-form block. */
  notes: string;
  /** Running timestamped log added from the dashboard. Newest first. */
  noteLog: LeadNote[];
  /** Local wall-clock "YYYY-MM-DDTHH:MM" (datetime-local). Used while stage === "appointment_set". */
  appointmentAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type PaymentMethod = "check" | "cash" | "card" | "ach" | "other";

export const PAYMENT_METHODS: { id: PaymentMethod; label: string }[] = [
  { id: "check", label: "Check" },
  { id: "cash", label: "Cash" },
  { id: "card", label: "Card" },
  { id: "ach", label: "ACH" },
  { id: "other", label: "Other" },
];

export interface Transaction {
  id: string;
  /** Dollars (not cents). */
  amount: number;
  method: PaymentMethod;
  /** Local "YYYY-MM-DD". */
  date: string;
  memo: string;
  createdAt: string;
  /** Stripe charge / payment-intent id when imported from Stripe. */
  stripeId?: string;
}

/** One phone number or email address, with an optional label ("Mobile", "Billing"). */
export interface ContactEntry {
  value: string;
  label: string;
}

export interface Customer {
  id: string;
  company: string;
  contact: string;
  address: string;
  /** Main phone — always phones[0] (invoices and Stripe use it). */
  phone: string;
  /** Main email — always emails[0] (invoices and Stripe use it). */
  email: string;
  /** Every phone, main first. */
  phones: ContactEntry[];
  /** Every email address, main first. */
  emails: ContactEntry[];
  website: string;
  notes: string;
  /** Newest first. */
  transactions: Transaction[];
  stripeCustomerId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppState {
  reminders: Reminder[];
  notes: Note[];
  attachments: Attachment[];
  leads: Lead[];
  customers: Customer[];
  /** Ordered reminder ids per day. Server-owned: set through /api/reminders only. */
  dayPlans?: DayPlans;
  /** Only present in the server vault while reminders are backed by Google Tasks. */
  reminderMeta?: Record<string, ReminderMeta>;
  /** Only present in the server vault after the in-app Google connect. */
  google?: GoogleLink;
}

export const CRM_STAGES: { id: CrmStage; label: string; hint: string }[] = [
  { id: "new_lead", label: "New Lead", hint: "Fresh inbound / Asuka flagged" },
  { id: "appointment_set", label: "Appointment Set", hint: "Meeting on the calendar" },
  { id: "proposal_sent", label: "Proposal Sent", hint: "Waiting on a decision" },
  { id: "closed_won", label: "Closed / Won", hint: "Signed and scheduled" },
  { id: "lost", label: "Lost", hint: "Parked or walked" },
];

export function isCrmStage(v: unknown): v is CrmStage {
  return typeof v === "string" && CRM_STAGES.some((s) => s.id === v);
}

function isLeadNote(v: unknown): v is LeadNote {
  if (!v || typeof v !== "object") return false;
  const n = v as Partial<LeadNote>;
  return typeof n.id === "string" && typeof n.body === "string" && typeof n.createdAt === "string";
}

/**
 * Coerce a stored or incoming lead into the current shape. Records written before
 * noteLog / appointmentAt existed come through with sane defaults; bad stages fall
 * back to "new_lead" instead of breaking the board.
 */
export function normalizeLead(raw: Partial<Lead> & { id: string; name: string }): Lead {
  const log = Array.isArray(raw.noteLog) ? raw.noteLog.filter(isLeadNote) : [];
  log.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  const appointmentAt =
    typeof raw.appointmentAt === "string" && raw.appointmentAt ? raw.appointmentAt : undefined;
  const now = new Date().toISOString();
  return {
    id: raw.id,
    name: raw.name,
    company: raw.company ?? "",
    email: raw.email ?? "",
    phone: raw.phone ?? "",
    value: Number(raw.value) || 0,
    stage: isCrmStage(raw.stage) ? raw.stage : "new_lead",
    notes: typeof raw.notes === "string" ? raw.notes : "",
    noteLog: log,
    ...(appointmentAt ? { appointmentAt } : {}),
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
  };
}

export function isPaymentMethod(v: unknown): v is PaymentMethod {
  return v === "check" || v === "cash" || v === "card" || v === "ach" || v === "other";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isTransaction(v: unknown): v is Transaction {
  if (!v || typeof v !== "object") return false;
  const t = v as Partial<Transaction>;
  return typeof t.id === "string" && Number.isFinite(Number(t.amount)) && isPaymentMethod(t.method) && typeof t.date === "string";
}

const MAX_CONTACTS = 20;
const emailKey = (v: string) => v.trim().toLowerCase();
/** Phones match on their digits, so "(775) 555-0100" and "775.555.0100" are one number. */
const phoneKey = (v: string) => v.replace(/\D/g, "") || v.trim().toLowerCase();

/**
 * The customer's list with `primary` first. Older records had only one
 * `email` (sometimes several, comma-separated) and one `phone`; those become the list.
 * A main value that isn't in the list yet (a Stripe or invoice fill-in) is added on top.
 */
function contactList(raw: unknown, primary: string, kind: "email" | "phone"): ContactEntry[] {
  const key = kind === "email" ? emailKey : phoneKey;
  const parts = primary.split(/[\s,;]+/).filter(Boolean);
  // "a@x.com, b@y.com" is two addresses; anything that isn't a clean list stays as typed.
  const fromPrimary = kind === "email" && parts.length > 1 && parts.every((p) => p.includes("@")) ? parts : [primary];
  const given = Array.isArray(raw)
    ? raw.filter((e): e is ContactEntry => !!e && typeof e === "object" && typeof (e as ContactEntry).value === "string")
    : [];
  const out: ContactEntry[] = [];
  const seen = new Set<string>();
  const add = (value: string, label: string) => {
    const v = value.trim().slice(0, 200);
    if (!v || out.length >= MAX_CONTACTS) return;
    const k = key(v);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ value: v, label: label.trim().slice(0, 40) });
  };
  for (const p of fromPrimary) add(p, str(given.find((e) => key(e.value) === key(p))?.label));
  for (const e of given) add(e.value, str(e.label));
  return out;
}

/** Every email address on a customer, main first. */
export function customerEmails(c: Pick<Customer, "emails" | "email">): string[] {
  return c.emails?.length ? c.emails.map((e) => e.value) : contactList(undefined, c.email || "", "email").map((e) => e.value);
}

/** Every phone number on a customer, main first. */
export function customerPhones(c: Pick<Customer, "phones" | "phone">): string[] {
  return c.phones?.length ? c.phones.map((e) => e.value) : c.phone ? [c.phone] : [];
}

export function normalizeCustomer(raw: Partial<Customer> & { id: string }): Customer {
  const now = new Date().toISOString();
  const tx = (Array.isArray(raw.transactions) ? raw.transactions.filter(isTransaction) : []).map((t) => ({
    id: t.id,
    amount: Math.round(Number(t.amount) * 100) / 100,
    method: t.method,
    date: t.date,
    memo: str(t.memo),
    createdAt: t.createdAt || now,
    ...(t.stripeId ? { stripeId: t.stripeId } : {}),
  }));
  tx.sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1));
  const phones = contactList(raw.phones, str(raw.phone), "phone");
  const emails = contactList(raw.emails, str(raw.email), "email");
  return {
    id: raw.id,
    company: str(raw.company),
    contact: str(raw.contact),
    address: str(raw.address),
    phone: phones[0]?.value ?? "",
    email: emails[0]?.value ?? "",
    phones,
    emails,
    website: str(raw.website),
    notes: str(raw.notes),
    transactions: tx,
    ...(raw.stripeCustomerId ? { stripeCustomerId: raw.stripeCustomerId } : {}),
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
  };
}

/**
 * A board tab opened before customers could hold several phones and emails posts
 * customers without those lists. Keep the stored lists for them (the posted main
 * phone/email still goes first), so an old tab can't wipe a customer's extras.
 */
export function keepContactLists(posted: unknown, current: Customer[]): unknown {
  if (!Array.isArray(posted)) return posted;
  const byId = new Map(current.map((c) => [c.id, c]));
  return posted.map((c) => {
    if (!c || typeof c !== "object") return c;
    const pc = c as Partial<Customer>;
    const stored = typeof pc.id === "string" ? byId.get(pc.id) : undefined;
    if (!stored) return c;
    return {
      ...pc,
      ...(Array.isArray(pc.phones) ? {} : { phones: stored.phones }),
      ...(Array.isArray(pc.emails) ? {} : { emails: stored.emails }),
    };
  });
}

export function normalizeCustomers(raw: unknown): Customer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is Partial<Customer> & { id: string } => !!c && typeof c === "object" && typeof (c as Customer).id === "string")
    .map(normalizeCustomer);
}

export function customerTotal(c: Customer): number {
  return Math.round(c.transactions.reduce((s, t) => s + t.amount, 0) * 100) / 100;
}

export function normalizeLeads(raw: unknown): Lead[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is Partial<Lead> & { id: string; name: string } =>
      !!l && typeof l === "object" && typeof (l as Lead).id === "string" && typeof (l as Lead).name === "string"
    )
    .map(normalizeLead);
}
