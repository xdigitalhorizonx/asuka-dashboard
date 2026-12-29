"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { rescueLocalAttachments, uploadDataUrls, type LegacyAttachment } from "./files-client";
import { at } from "./mount";
import {
  normalizeCustomers,
  normalizeDayPlans,
  normalizeLeads,
  type AppState,
  type CalendarEvent,
  type Customer,
  type DayPlans,
  type Lead,
  type Note,
  type Reminder,
  type RemindersBackend,
} from "./types";

const KEY = "asuka-command-center-v1";
const POLL_MS = 20_000;
/** After a local write, ignore polled server copies for this long so an edge-cached
 *  stale read cannot momentarily "undo" a note the user just typed. */
const WRITE_SETTLE_MS = 10_000;
/** Dispatched on `window` after something changed the vault server-side (e.g. a payment recorded on an
 *  invoice adds it to the Customers tab), so the board pulls now instead of on the next poll. */
export const PULL_EVENT = "asuka:pull";

const seed: AppState = {
  reminders: [],
  notes: [
    {
      id: "n1",
      title: "How this board works",
      body: "Asuka SMS sync is live. Reminders and CRM leads she logs by text show up here automatically.",
      updatedAt: new Date().toISOString(),
      pinned: true,
    },
  ],
  attachments: [],
  leads: [],
  customers: [],
};

/** The Google link as the server reports it (never the token). Mirrors googleStatus() in lib/google.ts. */
export interface GoogleStatus {
  /** GOOGLE_CLIENT_ID / SECRET exist on the deployment, so Connect can run. */
  configured: boolean;
  connected: boolean;
  /** The one account allowed to connect. */
  account: string;
  email?: string;
  via?: "env" | "vault";
  connectedAt?: string;
  tasks: boolean;
  calendar: boolean;
  /** The in-app link granted gmail.send, so Customers → Email blasts can send as this account. */
  gmail?: boolean;
}

const NO_GOOGLE: GoogleStatus = { configured: false, connected: false, account: "", tasks: false, calendar: false, gmail: false };

/** Where reminders are coming from, as reported by the server. */
export interface RemindersInfo {
  source: RemindersBackend;
  list?: string;
  error?: string;
  /** Pre-Google vault reminders waiting for a one-click move (or discard). */
  pending?: number;
}

type ServerPayload = Partial<AppState> & {
  remindersSource?: RemindersBackend;
  remindersList?: string;
  remindersError?: string;
  remindersPending?: number;
  google?: GoogleStatus;
};

type Remote = { state: AppState; info: RemindersInfo; google?: GoogleStatus };

/** Attachments are files in storage now (see files-client.ts); the board state never carries them. */
function normalize(parsed: Partial<AppState> | null | undefined): AppState {
  return {
    reminders: parsed?.reminders ?? [],
    dayPlans: normalizeDayPlans(parsed?.dayPlans),
    notes: parsed?.notes ?? [],
    attachments: [],
    leads: normalizeLeads(parsed?.leads),
    customers: normalizeCustomers(parsed?.customers),
  };
}

function infoOf(p: ServerPayload): RemindersInfo {
  return {
    source: p.remindersSource === "google" ? "google" : "vault",
    ...(p.remindersList ? { list: p.remindersList } : {}),
    ...(p.remindersError ? { error: p.remindersError } : {}),
    ...(p.remindersPending ? { pending: p.remindersPending } : {}),
  };
}

function loadLocal(): AppState {
  if (typeof window === "undefined") return seed;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return seed;
    return normalize(JSON.parse(raw) as AppState);
  } catch {
    return seed;
  }
}

/**
 * Attachments the old board kept only in this browser (base64 in localStorage) —
 * e.g. ones whose save to the server failed. Read before the first server copy
 * overwrites localStorage, so they can be uploaded as real files.
 */
function localLegacyAttachments(): LegacyAttachment[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<AppState>;
    return Array.isArray(parsed.attachments)
      ? parsed.attachments.filter((a) => !!a && typeof a.dataUrl === "string" && a.dataUrl.startsWith("data:"))
      : [];
  } catch {
    return [];
  }
}

/** localStorage is a convenience cache: a full or blocked store must never break the board. */
function saveLocal(state: AppState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // quota exceeded / storage disabled — the server copy is authoritative
  }
}

async function fetchServer(): Promise<Remote | null> {
  try {
    const res = await fetch(at("/api/state"), { cache: "no-store" });
    if (!res.ok) return null;
    const p = (await res.json()) as ServerPayload;
    return { state: normalize(p), info: infoOf(p), ...(p.google ? { google: p.google } : {}) };
  } catch {
    return null;
  }
}

/** Returns null on success, otherwise a short reason. */
async function persistServer(state: AppState): Promise<string | null> {
  try {
    const res = await fetch(at("/api/state"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state }),
    });
    if (res.ok) return null;
    let reason = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) reason = j.error;
    } catch {
      // non-JSON error body
    }
    return reason;
  } catch {
    return "offline";
  }
}

type ReminderAction =
  | { action: "upsert"; reminder: Reminder }
  | { action: "set_done"; id: string; done: boolean }
  | { action: "remove"; id: string }
  | { action: "set_plans"; plans: DayPlans }
  | { action: "migrate_vault" }
  | { action: "discard_vault" };

export function useAsukaStore() {
  const [state, setState] = useState<AppState>(seed);
  const [hydrated, setHydrated] = useState(false);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [remindersInfo, setRemindersInfo] = useState<RemindersInfo>({ source: "vault" });
  const [google, setGoogle] = useState<GoogleStatus>(NO_GOOGLE);
  const [remindersBusy, setRemindersBusy] = useState(false);
  const skipNextPersist = useRef(true);
  const lastLocalWrite = useRef(0);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const local = loadLocal();
      const stranded = localLegacyAttachments();
      if (!cancelled) setState(local);
      const remote = await fetchServer();
      if (!cancelled && remote) {
        setState(remote.state);
        setRemindersInfo(remote.info);
        if (remote.google) setGoogle(remote.google);
        setSyncedAt(new Date().toISOString());
        saveLocal(remote.state);
      }
      if (!cancelled) {
        skipNextPersist.current = true;
        setHydrated(true);
        // Only once the server copy exists (it migrates vault attachments on that read),
        // so files already stored are recognised and not uploaded twice.
        if (remote && stranded.length) void rescueLocalAttachments(stranded);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    saveLocal(state);
    if (skipNextPersist.current) {
      skipNextPersist.current = false;
      return;
    }
    lastLocalWrite.current = Date.now();
    const t = setTimeout(async () => {
      const err = await persistServer(state);
      lastLocalWrite.current = Date.now();
      setSyncError(err);
      if (!err) setSyncedAt(new Date().toISOString());
    }, 400);
    return () => clearTimeout(t);
  }, [state, hydrated]);

  const adoptRemote = useCallback((remote: Remote) => {
    skipNextPersist.current = true;
    setState(remote.state);
    setRemindersInfo(remote.info);
    if (remote.google) setGoogle(remote.google);
    setSyncedAt(new Date().toISOString());
    saveLocal(remote.state);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const pull = async () => {
      if (Date.now() - lastLocalWrite.current < WRITE_SETTLE_MS) return;
      const remote = await fetchServer();
      if (!remote) return;
      if (Date.now() - lastLocalWrite.current < WRITE_SETTLE_MS) return;
      const local = JSON.stringify(stateRef.current);
      const next = JSON.stringify(remote.state);
      if (local === next) {
        setRemindersInfo(remote.info);
        if (remote.google) setGoogle(remote.google);
        setSyncedAt(new Date().toISOString());
        return;
      }
      adoptRemote(remote);
    };
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void pull();
    }, POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") void pull();
    };
    const onPull = () => void pull();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener(PULL_EVENT, onPull);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener(PULL_EVENT, onPull);
    };
  }, [hydrated, adoptRemote]);

  /**
   * Reminders change through /api/reminders (Google Tasks or the vault, server's
   * choice), not by posting the whole board. Optimistic locally, then the server's
   * fresh list replaces ours; on failure we re-pull so the UI never shows a phantom.
   * /api/google/disconnect answers with the same payload shape, so it shares the path.
   */
  const serverCall = useCallback(
    async (url: string, body?: ReminderAction) => {
      setRemindersBusy(true);
      try {
        const res = await fetch(at(url), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const p = (await res.json().catch(() => ({}))) as ServerPayload & { error?: string };
        if (!res.ok) {
          setSyncError(p.error || `HTTP ${res.status}`);
          const remote = await fetchServer();
          if (remote) adoptRemote(remote);
          return;
        }
        skipNextPersist.current = true;
        lastLocalWrite.current = Date.now();
        setState((s) => ({ ...s, reminders: p.reminders ?? s.reminders, dayPlans: p.dayPlans ? normalizeDayPlans(p.dayPlans) : s.dayPlans }));
        setRemindersInfo(infoOf(p));
        if (p.google) setGoogle(p.google);
        setSyncError(null);
        setSyncedAt(new Date().toISOString());
      } catch {
        setSyncError("offline");
      } finally {
        setRemindersBusy(false);
      }
    },
    [adoptRemote]
  );
  const reminderCall = useCallback((body: ReminderAction) => serverCall("/api/reminders", body), [serverCall]);
  /** Revoke the in-app Google grant; reminders fall back to the vault and the calendar goes quiet. */
  const disconnectGoogle = useCallback(() => serverCall("/api/google/disconnect"), [serverCall]);

  const optimistic = useCallback((fn: (prev: Reminder[]) => Reminder[]) => {
    skipNextPersist.current = true;
    lastLocalWrite.current = Date.now();
    setState((s) => ({ ...s, reminders: fn(s.reminders) }));
  }, []);

  const addReminder = useCallback(
    (r: Reminder) => {
      optimistic((rs) => [r, ...rs]);
      void reminderCall({ action: "upsert", reminder: r });
    },
    [optimistic, reminderCall]
  );
  /** Edit a reminder in place: the same upsert the server already uses, so Google Tasks gets patched, not duplicated. */
  const updateReminder = useCallback(
    (id: string, patch: Pick<Reminder, "title" | "notes" | "dueAt" | "time" | "priority">) => {
      const cur = stateRef.current.reminders.find((r) => r.id === id);
      if (!cur) return;
      const next: Reminder = { ...cur, ...patch };
      if (!patch.time) delete next.time;
      optimistic((rs) => rs.map((r) => (r.id === id ? next : r)));
      void reminderCall({ action: "upsert", reminder: next });
    },
    [optimistic, reminderCall]
  );
  const toggleReminder = useCallback(
    (id: string) => {
      const cur = stateRef.current.reminders.find((r) => r.id === id);
      if (!cur) return;
      const done = !cur.done;
      optimistic((rs) => rs.map((r) => (r.id === id ? { ...r, done } : r)));
      void reminderCall({ action: "set_done", id, done });
    },
    [optimistic, reminderCall]
  );
  /**
   * Replace the ordered day plan for one or more days ([] clears a day). One call,
   * one server write, so moving items between days cannot half-apply.
   */
  const setDayPlans = useCallback(
    (plans: DayPlans) => {
      skipNextPersist.current = true;
      lastLocalWrite.current = Date.now();
      setState((s) => {
        const next: DayPlans = { ...(s.dayPlans ?? {}) };
        for (const [day, ids] of Object.entries(plans)) {
          if (ids.length) next[day] = [...new Set(ids)];
          else delete next[day];
        }
        return { ...s, dayPlans: next };
      });
      void reminderCall({ action: "set_plans", plans });
    },
    [reminderCall]
  );
  const removeReminder = useCallback(
    (id: string) => {
      optimistic((rs) => rs.filter((r) => r.id !== id));
      void reminderCall({ action: "remove", id });
    },
    [optimistic, reminderCall]
  );
  /** Move the pre-Google vault reminders into the Google list (server does the work, once). */
  const migrateVaultReminders = useCallback(() => void reminderCall({ action: "migrate_vault" }), [reminderCall]);
  const discardVaultReminders = useCallback(() => void reminderCall({ action: "discard_vault" }), [reminderCall]);

  const setNotes = useCallback(
    (fn: (prev: Note[]) => Note[]) => setState((s) => ({ ...s, notes: fn(s.notes) })),
    []
  );
  const setLeads = useCallback(
    (fn: (prev: Lead[]) => Lead[]) => setState((s) => ({ ...s, leads: fn(s.leads) })),
    []
  );
  const setCustomers = useCallback(
    (fn: (prev: Customer[]) => Customer[]) => setState((s) => ({ ...s, customers: fn(s.customers) })),
    []
  );
  /**
   * Adopt a state the server already persisted (e.g. after a Stripe sync) without
   * re-posting it. Routes that answer with the raw vault (Stripe sync) carry no
   * reminders view, so our current reminders are kept rather than replaced.
   */
  const adoptServerState = useCallback(
    (next: AppState) => {
      const p = next as ServerPayload;
      const base = normalize(next);
      const state = p.remindersSource ? base : { ...base, reminders: stateRef.current.reminders };
      adoptRemote({ state, info: p.remindersSource ? infoOf(p) : remindersInfo });
      lastLocalWrite.current = Date.now();
    },
    [adoptRemote, remindersInfo]
  );

  const exportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `central-dogma-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [state]);

  const importJson = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result)) as Partial<AppState>;
        setState(normalize(raw));
        // Backups made before file storage carry attachments as data URLs — re-upload them.
        const legacy = Array.isArray(raw.attachments)
          ? raw.attachments.filter((a) => !!a && typeof a.dataUrl === "string" && a.dataUrl.startsWith("data:"))
          : [];
        if (legacy.length) void uploadDataUrls(legacy);
      } catch {
        alert("Could not parse that JSON backup.");
      }
    };
    reader.readAsText(file);
  }, []);

  return {
    ...state,
    hydrated,
    syncedAt,
    syncError,
    remindersSource: remindersInfo.source,
    remindersList: remindersInfo.list,
    remindersError: remindersInfo.error,
    remindersPending: remindersInfo.pending ?? 0,
    remindersBusy,
    google,
    disconnectGoogle,
    addReminder,
    updateReminder,
    toggleReminder,
    removeReminder,
    setDayPlans,
    migrateVaultReminders,
    discardVaultReminders,
    setNotes,
    setLeads,
    setCustomers,
    adoptServerState,
    exportJson,
    importJson,
  };
}

export interface CalendarInfo {
  events: CalendarEvent[];
  /** false until the server confirms Google Calendar is linked with the calendar scope. */
  connected: boolean;
  error?: string;
}

const NO_CALENDAR: CalendarInfo = { events: [], connected: false };
const CALENDAR_POLL_MS = 120_000;

/**
 * Google Calendar events for a local date window (inclusive), refreshed on focus
 * and every couple of minutes while visible. Nothing is fetched while `enabled`
 * is false (Google not connected / calendar scope not granted).
 */
export function useCalendarEvents(from: string, to: string, enabled: boolean): CalendarInfo {
  const [info, setInfo] = useState<CalendarInfo>(NO_CALENDAR);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(at(`/api/calendar?from=${from}&to=${to}`), { cache: "no-store" });
        const p = (await res.json().catch(() => ({}))) as Partial<CalendarInfo> & { error?: string };
        if (cancelled) return;
        if (!res.ok) {
          setInfo({ events: [], connected: true, error: p.error || `HTTP ${res.status}` });
          return;
        }
        setInfo({ events: p.events ?? [], connected: !!p.connected, ...(p.error ? { error: p.error } : {}) });
      } catch {
        if (!cancelled) setInfo({ events: [], connected: true, error: "offline" });
      }
    };
    void load();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, CALENDAR_POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [from, to, enabled]);
  return enabled ? info : NO_CALENDAR;
}

export function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-4)}`;
}
