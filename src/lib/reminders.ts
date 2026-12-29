/**
 * Reminders provider. When Google is connected, Brandon's Google Tasks list is
 * the source of truth for title / notes / due date / done, and the vault keeps a
 * small sidecar (`reminderMeta`) for the fields Google can't hold: priority,
 * time, source and the id Asuka knows the reminder by. Without Google, reminders
 * live in the vault exactly as before.
 *
 * Every mutation returns the vault state to persist; callers `writeState()` it.
 */
import { googleAuthFor, googleConnected, type GoogleAuth } from "./google";
import {
  deleteTask,
  getTaskList,
  insertTask,
  listTasks,
  patchTask,
  taskListId,
  type GoogleTask,
  type GoogleTaskPatch,
} from "./google-tasks";
import { isPlanDay, normalizeDayPlans, type AppState, type DayPlans, type Reminder, type ReminderMeta, type RemindersBackend } from "./types";

export interface RemindersView {
  reminders: Reminder[];
  source: RemindersBackend;
  /** Title of the Google list (falls back to its id). */
  list?: string;
  /** Google was connected but unreachable; the rest of the board still works. */
  error?: string;
  /** Reminders still sitting in the vault from before Google was connected — moved only on request. */
  pendingVault?: number;
}

export function remindersBackend(state: Pick<AppState, "google">): RemindersBackend {
  return googleConnected(state) ? "google" : "vault";
}

/** Error text for the UI; Node's bare "fetch failed" gets its cause appended (e.g. ECONNREFUSED). */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : "";
  return cause && !err.message.includes(cause) ? `${err.message}: ${cause}` : err.message;
}

async function requireAuth(state: AppState): Promise<GoogleAuth> {
  const auth = await googleAuthFor(state);
  if (!auth) throw new Error("Google is not connected");
  return auth;
}

const dueOf = (t: GoogleTask): string => (t.due ? t.due.slice(0, 10) : "");
const toGoogleDue = (dueAt: string): string | null => (/^\d{4}-\d{2}-\d{2}$/.test(dueAt) ? `${dueAt}T00:00:00.000Z` : null);

function fromTask(t: GoogleTask, meta: ReminderMeta | undefined): Reminder {
  return {
    id: t.id,
    title: t.title || "(untitled)",
    notes: t.notes || "",
    dueAt: dueOf(t),
    ...(meta?.time ? { time: meta.time } : {}),
    priority: meta?.priority ?? "medium",
    done: t.status === "completed",
    createdAt: meta?.createdAt ?? t.updated,
    source: meta?.source ?? "manual",
  };
}

/** Open first, soonest first, undated last; done at the bottom. */
function sortReminders(rs: Reminder[]): Reminder[] {
  return rs.slice().sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const ad = a.dueAt || "9999-99-99";
    const bd = b.dueAt || "9999-99-99";
    if (ad !== bd) return ad < bd ? -1 : 1;
    const at = a.time || "99:99";
    const bt = b.time || "99:99";
    if (at !== bt) return at < bt ? -1 : 1;
    return a.createdAt < b.createdAt ? 1 : -1;
  });
}

/** Resolve an incoming id (Google id, Asuka id, or manual uid) to the Google task id we already know. */
function googleIdFor(meta: Record<string, ReminderMeta>, id: string): string | null {
  if (meta[id]) return id;
  for (const [gid, m] of Object.entries(meta)) if (m.externalId === id) return gid;
  return null;
}

async function upsertGoogle(
  auth: GoogleAuth,
  state: AppState,
  r: Reminder,
  known?: GoogleTask[]
): Promise<{ state: AppState; reminder: Reminder }> {
  const meta = { ...(state.reminderMeta ?? {}) };
  let gid = googleIdFor(meta, r.id);
  if (!gid && known?.some((t) => t.id === r.id)) gid = r.id;

  const base: GoogleTaskPatch = { title: r.title, notes: r.notes || "", status: r.done ? "completed" : "needsAction" };
  const due = toGoogleDue(r.dueAt);
  const task = gid
    ? await patchTask(auth, gid, { ...base, due, ...(r.done ? {} : { completed: null }) })
    : await insertTask(auth, { ...base, ...(due ? { due } : {}) });

  const prev = meta[task.id];
  const externalId = r.id !== task.id ? r.id : prev?.externalId;
  meta[task.id] = {
    priority: r.priority,
    ...(r.time ? { time: r.time } : {}),
    source: r.source,
    ...(externalId ? { externalId } : {}),
    createdAt: prev?.createdAt ?? r.createdAt ?? new Date().toISOString(),
  };
  return { state: { ...state, reminderMeta: meta }, reminder: fromTask(task, meta[task.id]) };
}

/**
 * Explicit, one-click move of the reminders that were in the vault before Google
 * was connected. Never runs on a read: two concurrent first loads would otherwise
 * both insert. Idempotent per reminder — the old id becomes the task's externalId,
 * so a retry after a partial failure patches instead of duplicating.
 */
export async function migrateVaultReminders(state: AppState): Promise<AppState> {
  if (!googleConnected(state)) return state;
  const auth = await requireAuth(state);
  let next = state;
  for (const r of state.reminders) next = (await upsertGoogle(auth, next, r)).state;
  return { ...next, reminders: [] };
}

/** Drop the pre-Google vault reminders without touching Google. */
export function discardVaultReminders(state: AppState): AppState {
  return { ...state, reminders: [] };
}

/** Read-only: what the reminders backend currently holds. Never mutates anything. */
export async function listReminders(state: AppState): Promise<RemindersView> {
  if (!googleConnected(state)) return { reminders: state.reminders, source: "vault" };
  const pending = state.reminders.length ? { pendingVault: state.reminders.length } : {};
  try {
    const auth = await requireAuth(state);
    const meta = state.reminderMeta ?? {};
    const [tasks, list] = await Promise.all([listTasks(auth), getTaskList(auth).catch(() => null)]);
    const reminders = sortReminders(tasks.map((t) => fromTask(t, meta[t.id])));
    return { reminders, source: "google", list: list?.title ?? taskListId(), ...pending };
  } catch (err) {
    return { reminders: [], source: "google", list: taskListId(), error: errorMessage(err), ...pending };
  }
}

export async function upsertReminder(state: AppState, r: Reminder): Promise<{ state: AppState; reminder: Reminder }> {
  if (!googleConnected(state)) {
    // an edit keeps its place in the list; only a new reminder goes on top
    const exists = state.reminders.some((x) => x.id === r.id);
    const reminders = exists ? state.reminders.map((x) => (x.id === r.id ? r : x)) : [r, ...state.reminders];
    return { state: { ...state, reminders }, reminder: r };
  }
  return upsertGoogle(await requireAuth(state), state, r);
}

export async function setReminderDone(state: AppState, id: string, done: boolean): Promise<AppState> {
  if (!googleConnected(state)) {
    return { ...state, reminders: state.reminders.map((r) => (r.id === id ? { ...r, done } : r)) };
  }
  const auth = await requireAuth(state);
  const gid = googleIdFor(state.reminderMeta ?? {}, id) ?? id;
  await patchTask(auth, gid, done ? { status: "completed" } : { status: "needsAction", completed: null });
  return state;
}

/** Plans older than this are dropped the next time any plan is saved. */
const PLAN_KEEP_DAYS = 60;

/** A removed reminder leaves every day plan it was on. */
function dropFromPlans(plans: DayPlans | undefined, ids: string[]): DayPlans | undefined {
  if (!plans) return plans;
  const gone = new Set(ids);
  return normalizeDayPlans(Object.fromEntries(Object.entries(plans).map(([d, list]) => [d, list.filter((i) => !gone.has(i))])));
}

/**
 * Replace the ordered list for one or more days in a single write (moving items
 * between days is one call, so two saves can never interleave). An empty list
 * clears that day. Ids the Google sidecar knows by an older name are stored as
 * the Google task id, the id every later read uses.
 */
export function setDayPlans(state: AppState, patch: Record<string, unknown>): AppState {
  const meta = state.reminderMeta ?? {};
  const google = googleConnected(state);
  const incoming = normalizeDayPlans(patch);
  const next: DayPlans = { ...(state.dayPlans ?? {}) };
  for (const day of Object.keys(patch)) {
    if (!isPlanDay(day)) continue;
    const ids = (incoming[day] ?? []).map((id) => (google ? (googleIdFor(meta, id) ?? id) : id));
    if (ids.length) next[day] = [...new Set(ids)];
    else delete next[day];
  }
  const cutoff = new Date(Date.now() - PLAN_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const day of Object.keys(next)) if (day < cutoff) delete next[day];
  return { ...state, dayPlans: next };
}

export async function removeReminder(state: AppState, id: string): Promise<AppState> {
  if (!googleConnected(state)) {
    return { ...state, reminders: state.reminders.filter((r) => r.id !== id), dayPlans: dropFromPlans(state.dayPlans, [id]) };
  }
  const auth = await requireAuth(state);
  const meta = { ...(state.reminderMeta ?? {}) };
  const gid = googleIdFor(meta, id) ?? id;
  await deleteTask(auth, gid);
  delete meta[gid];
  return { ...state, reminderMeta: meta, dayPlans: dropFromPlans(state.dayPlans, [id, gid]) };
}

/**
 * Asuka's "full sync". In the vault it is a plain replace (as it always was).
 * In Google it upserts everything she sends and removes only the tasks she created
 * earlier and no longer sends — tasks Brandon made himself are never touched.
 */
export async function replaceReminders(state: AppState, incoming: Reminder[]): Promise<AppState> {
  if (!googleConnected(state)) return { ...state, reminders: incoming };
  const auth = await requireAuth(state);
  const known = await listTasks(auth);
  let next = state;
  for (const r of incoming) next = (await upsertGoogle(auth, next, r, known)).state;
  const keep = new Set(incoming.map((r) => r.id));
  const meta = { ...(next.reminderMeta ?? {}) };
  for (const [gid, m] of Object.entries(meta)) {
    if (m.source === "asuka" && m.externalId && !keep.has(m.externalId) && !keep.has(gid)) {
      await deleteTask(auth, gid);
      delete meta[gid];
    }
  }
  return { ...next, reminderMeta: meta };
}

/** What the browser and the Asuka bot receive: vault content plus the live reminders. Never the sidecar or the token. */
export function clientPayload(state: AppState, view: RemindersView, extra: Record<string, unknown> = {}) {
  return {
    reminders: view.reminders,
    dayPlans: state.dayPlans ?? {},
    notes: state.notes,
    // Attachments live in file storage now (/api/files), never in this payload.
    attachments: [],
    leads: state.leads,
    customers: state.customers,
    remindersSource: view.source,
    ...(view.list ? { remindersList: view.list } : {}),
    ...(view.error ? { remindersError: view.error } : {}),
    ...(view.pendingVault ? { remindersPending: view.pendingVault } : {}),
    ...extra,
  };
}
