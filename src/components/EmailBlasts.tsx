"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./email.css";
import type { Customer } from "@/lib/types";
import type { BlastSummary, RecipientResult } from "@/lib/email/server";
import { BATCH_SIZE, MAX_RECIPIENTS, blastAddressesOf, emailHash, fillMergeTags, footerHtml, isEmail, normalizeEmail, usesMergeTags, withFooter, type MergeVars } from "@/lib/email/shared";
import { at } from "@/lib/mount";
import { ATTACH_MAX_FILES, ATTACH_MAX_TOTAL, ATTACH_WARN_TOTAL, blockedReason, fmtBytes, isAttachId, type EmailAttachment } from "@/lib/email/attachments-shared";
import { uploadAttachment } from "@/lib/email/attachments-client";
import { haptic } from "@/lib/haptics";
import { tint } from "@/lib/crm";

/** What GET /api/email answers. */
export interface EmailInfo {
  gmail: { configured: boolean; ready: boolean; account: string };
  fromEmail: string;
  fromName: string;
  sender: string;
  footer: { address: string; complete: boolean };
  optouts: string[];
  blasts: BlastSummary[];
  storage: "vercel" | "local" | "none";
}

/** Board-wide email info (Gmail link, opt-outs, history). Shared by the Customers list and the composer. */
export function useEmailInfo() {
  const [info, setInfo] = useState<EmailInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const res = await fetch(at("/api/email"), { cache: "no-store" });
      const j = (await res.json()) as EmailInfo & { error?: string };
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      setInfo(j);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load email settings");
    }
  }, []);
  useEffect(() => {
    // Loading on mount is the point of this hook; the state updates land after the fetch.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);
  return { info, error, reload };
}

/** email → opt-out key (first 32 hex of sha-256) for every customer address, computed in the browser. */
export function useOptoutKeys(customers: Customer[]): Map<string, string> {
  const [keys, setKeys] = useState<Map<string, string>>(new Map());
  const emails = useMemo(() => [...new Set(customers.flatMap((c) => blastAddressesOf(c)))].sort().join("\n"), [customers]);
  useEffect(() => {
    let live = true;
    const list = emails ? emails.split("\n") : [];
    void Promise.all(list.map(async (e) => [e, (await emailHash(e)).slice(0, 32)] as const)).then((pairs) => {
      if (live) setKeys(new Map(pairs));
    });
    return () => {
      live = false;
    };
  }, [emails]);
  return keys;
}

const DRAFT_KEY = "asuka-email-draft-v1";
interface Draft {
  fromName: string;
  subject: string;
  html: string;
  to: string[];
  attachments: EmailAttachment[];
}
const EMPTY_DRAFT: Draft = { fromName: "", subject: "", html: "", to: [], attachments: [] };

function cleanAttachments(raw: unknown): EmailAttachment[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a): a is EmailAttachment => !!a && typeof a === "object" && isAttachId(String((a as EmailAttachment).id)) && typeof (a as EmailAttachment).name === "string")
    .map((a) => ({ id: a.id, name: a.name, size: Number(a.size) || 0, type: String(a.type || "application/octet-stream") }))
    .slice(0, ATTACH_MAX_FILES);
}

/** A short badge for a file's kind, shown on attachment chips and in the preview. */
function fileKind(name: string): { tag: string; hue: string } {
  const ext = name.toLowerCase().split(".").pop() || "";
  if (ext === "pdf") return { tag: "PDF", hue: "var(--color-danger)" };
  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"].includes(ext)) return { tag: "IMG", hue: "var(--color-accent)" };
  if (["doc", "docx", "rtf", "txt", "odt"].includes(ext)) return { tag: "DOC", hue: "var(--color-sky)" };
  if (["xls", "xlsx", "csv", "ods"].includes(ext)) return { tag: "XLS", hue: "var(--color-green)" };
  if (["ppt", "pptx", "key", "odp"].includes(ext)) return { tag: "PPT", hue: "var(--color-amber)" };
  if (["zip", "rar", "7z"].includes(ext)) return { tag: "ZIP", hue: "var(--color-muted)" };
  return { tag: ext.slice(0, 4).toUpperCase() || "FILE", hue: "var(--color-muted)" };
}

type Upload = { key: string; name: string; size: number; progress: number };

function loadDraft(): Draft {
  if (typeof window === "undefined") return EMPTY_DRAFT;
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null") as Partial<Draft> | null;
    if (!d) return EMPTY_DRAFT;
    return { fromName: String(d.fromName || ""), subject: String(d.subject || ""), html: String(d.html || ""), to: Array.isArray(d.to) ? d.to.map(String).filter(isEmail) : [], attachments: cleanAttachments(d.attachments) };
  } catch {
    return EMPTY_DRAFT;
  }
}

/** Gmail clips a message's body past ~102 KB ("[Message clipped] View entire message"). */
const GMAIL_CLIP_BYTES = 102 * 1024;
const CHIPS_SHOWN = 40;

function fmtWhen(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString([], { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric", hour: "numeric", minute: "2-digit" });
}

type Sending = { blastId: string; subject: string; total: number; batches: number; batchSize: number; doneBatches: number; results: RecipientResult[]; error?: string };

export function EmailBlasts({ customers, email }: { customers: Customer[]; email: ReturnType<typeof useEmailInfo> }) {
  const { info, error: loadError, reload } = email;
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [typed, setTyped] = useState("");
  const [toNote, setToNote] = useState<{ text: string; error: boolean } | null>(null);
  const [showAllChips, setShowAllChips] = useState(false);
  const [device, setDevice] = useState<"desktop" | "phone">("desktop");
  const [previewAs, setPreviewAs] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState<Sending | null>(null);
  const [busy, setBusy] = useState<"test" | "create" | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [openBlast, setOpenBlast] = useState<string | null>(null);
  const [frameH, setFrameH] = useState(560);
  const htmlRef = useRef<HTMLTextAreaElement>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLInputElement>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dropping, setDropping] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      // storage full or blocked — the draft just won't survive a reload
    }
  }, [draft]);

  // Closing the tab mid-send would strand the rest of the batches (they can be resumed, but warn).
  useEffect(() => {
    if (!sending || sending.doneBatches >= sending.batches || sending.error) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [sending]);

  const optoutSet = useMemo(() => new Set(info?.optouts || []), [info]);
  const keys = useOptoutKeys(customers);

  /** Every customer address → who it belongs to (for chips, merge tags and the preview). */
  const directory = useMemo(() => {
    const m = new Map<string, MergeVars & { customerId: string }>();
    for (const c of customers) for (const e of blastAddressesOf(c)) if (!m.has(e)) m.set(e, { email: e, name: c.contact, company: c.company, customerId: c.id });
    return m;
  }, [customers]);

  const allCustomerEmails = useMemo(() => [...directory.keys()], [directory]);
  const subscribed = allCustomerEmails.filter((e) => {
    const k = keys.get(e);
    return !k || !optoutSet.has(k);
  });
  const unsubscribedCount = allCustomerEmails.length - subscribed.length;
  const noEmailCount = customers.filter((c) => !blastAddressesOf(c).length).length;

  const setTo = (fn: (to: string[]) => string[]) => setDraft((d) => ({ ...d, to: fn(d.to) }));

  function commitTyped(raw = typed): boolean {
    const parts = raw.split(/[\s,;]+/).map((p) => p.replace(/^<|>$/g, "").trim()).filter(Boolean);
    if (!parts.length) return true;
    const bad = parts.filter((p) => !isEmail(p));
    const good = parts.filter((p) => isEmail(p)).map(normalizeEmail);
    if (good.length) setTo((to) => [...to, ...good.filter((g) => !to.includes(g))]);
    setTyped(bad.join(" "));
    setToNote(bad.length ? { text: `${bad.length === 1 ? `“${bad[0]}” isn't` : `${bad.length} entries aren't`} a valid email address`, error: true } : null);
    return !bad.length;
  }

  function addAllCustomers() {
    const before = draft.to.length;
    const merged = [...draft.to, ...subscribed.filter((e) => !draft.to.includes(e))];
    setTo(() => merged);
    const added = merged.length - before;
    const bits = [`Added ${added} customer address${added === 1 ? "" : "es"}`];
    if (unsubscribedCount) bits.push(`${unsubscribedCount} unsubscribed left out`);
    if (noEmailCount) bits.push(`${noEmailCount} customer${noEmailCount === 1 ? " has" : "s have"} no email`);
    setToNote({ text: bits.join(" · "), error: false });
    haptic("tap");
  }

  function insertAtCursor(snippet: string) {
    const el = htmlRef.current;
    if (!el) return;
    const s = el.selectionStart ?? draft.html.length;
    const e = el.selectionEnd ?? s;
    const next = draft.html.slice(0, s) + snippet + draft.html.slice(e);
    setDraft((d) => ({ ...d, html: next }));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(s + snippet.length, s + snippet.length);
    });
  }

  async function openFile(f: File | undefined) {
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) {
      setNotice({ text: "That file is over 2 MB — far too big for an email.", tone: "err" });
      return;
    }
    const text = await f.text();
    setDraft((d) => ({ ...d, html: text, subject: d.subject || (/<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() ?? "") }));
    setNotice({ text: `Loaded ${f.name}.`, tone: "ok" });
  }

  // ── attachments ──
  async function addFiles(list: File[]) {
    if (!list.length) return;
    const problems: string[] = [];
    let count = draft.attachments.length + uploads.length;
    let total = attachBytes + uploads.reduce((t, u) => t + u.size, 0);
    const accepted: { file: File; key: string }[] = [];
    for (const f of list) {
      const blocked = blockedReason(f.name);
      if (blocked) problems.push(`“${f.name}”: ${blocked}.`);
      else if (!f.size) problems.push(`“${f.name}” is empty.`);
      else if (count >= ATTACH_MAX_FILES) problems.push(`“${f.name}”: at most ${ATTACH_MAX_FILES} attachments.`);
      else if (total + f.size > ATTACH_MAX_TOTAL) problems.push(`“${f.name}” (${fmtBytes(f.size)}) would go past the ${fmtBytes(ATTACH_MAX_TOTAL)} limit — share a link to big files instead.`);
      else {
        count++;
        total += f.size;
        accepted.push({ file: f, key: `${Date.now()}-${Math.random().toString(36).slice(2)}` });
      }
    }
    if (problems.length) setNotice({ text: problems.join(" "), tone: "err" });
    if (!accepted.length) return;
    setUploads((u) => [...u, ...accepted.map(({ file, key }) => ({ key, name: file.name, size: file.size, progress: 0 }))]);
    const failures: string[] = [];
    await Promise.all(
      accepted.map(async ({ file, key }) => {
        try {
          const a = await uploadAttachment(file, info?.storage || "none", (progress) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, progress } : x))));
          setDraft((d) => ({ ...d, attachments: [...d.attachments, a] }));
        } catch (err) {
          failures.push(`“${file.name}” didn't upload: ${err instanceof Error ? err.message : "error"}.`);
        } finally {
          setUploads((u) => u.filter((x) => x.key !== key));
        }
      })
    );
    if (failures.length) setNotice({ text: [...problems, ...failures].join(" "), tone: "err" });
    else haptic("save");
  }

  const removeAttachment = (id: string) => setDraft((d) => ({ ...d, attachments: d.attachments.filter((a) => a.id !== id) }));

  // ── preview ──
  const previewTarget = previewAs && draft.to.includes(previewAs) ? previewAs : draft.to[0] || "";
  const fallbackEmail = previewTarget || info?.fromEmail || "";
  const vars: MergeVars = useMemo(() => directory.get(previewTarget) || { email: fallbackEmail, name: "", company: "" }, [directory, previewTarget, fallbackEmail]);
  const fromName = draft.fromName.trim() || info?.fromName || "Digital Horizon";
  const footer = footerHtml({ sender: info?.sender || "Digital Horizon", address: info?.footer.address || "", unsubscribeUrl: "#unsubscribe" });
  const srcDoc = useMemo(() => {
    const body = fillMergeTags(draft.html, vars, true);
    // No scripts run in the frame (sandbox), and links can't navigate it away.
    const head = `<base target="_blank"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0}body{padding:16px;font-family:Arial,Helvetica,sans-serif}</style>`;
    const doc = draft.html.trim() ? withFooter(body, footer) : `<p style="color:#8a8a93;font-family:Arial,sans-serif;text-align:center;margin-top:48px">Your email will show here as you write it.</p>${footer}`;
    return /<head[^>]*>/i.test(doc) ? doc.replace(/<head[^>]*>/i, (m) => m + head) : `<!DOCTYPE html><html><head>${head}</head><body>${doc}</body></html>`;
  }, [draft.html, vars, footer]);
  const subjectShown = fillMergeTags(draft.subject, vars, false);
  const merge = usesMergeTags(draft.html) || usesMergeTags(draft.subject);

  const bytes = useMemo(() => new TextEncoder().encode(draft.html).length, [draft.html]);
  const warnings: string[] = [];
  if (bytes > GMAIL_CLIP_BYTES - 4000) warnings.push(`This HTML is ${(bytes / 1024).toFixed(0)} KB — Gmail cuts emails off around 102 KB and hides the rest (including the unsubscribe link) behind “View entire message”.`);
  if (/src\s*=\s*["']data:image/i.test(draft.html)) warnings.push("Embedded data: images are blocked by Gmail and Outlook — host the images on the web and link them with https:// URLs.");
  if (/<script\b/i.test(draft.html)) warnings.push("Email apps strip <script> — anything that relies on JavaScript won't work.");
  if (/src\s*=\s*["']http:\/\//i.test(draft.html)) warnings.push("Some images use http:// — many email apps only load https:// images.");

  const gmailReady = !!info?.gmail.ready;
  const attachBytes = draft.attachments.reduce((t, a) => t + a.size, 0);
  const uploading = uploads.length > 0;
  const canSend = gmailReady && !!draft.subject.trim() && !!draft.html.trim() && draft.to.length > 0 && !uploading;
  const inFlight = !!sending && sending.doneBatches < sending.batches && !sending.error;

  // ── send ──
  async function runBatches(b: Pick<BlastSummary, "id" | "subject" | "total" | "batches" | "batchSize">, todo: number[], prior: RecipientResult[] = []) {
    const { id: blastId, subject, total, batches } = b;
    const st: Sending = { blastId, subject, total, batches, batchSize: b.batchSize || BATCH_SIZE, doneBatches: batches - todo.length, results: [...prior] };
    setSending({ ...st });
    for (const n of todo) {
      try {
        const res = await fetch(at(`/api/email/blasts/${blastId}/send`), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ batch: n }) });
        const j = (await res.json()) as { results?: RecipientResult[]; error?: string; alreadySent?: boolean };
        if (res.status === 409 && j.alreadySent) {
          st.doneBatches++;
        } else if (!res.ok || !j.results) {
          st.error = j.error || `Batch ${n + 1} failed (HTTP ${res.status})`;
          setSending({ ...st });
          break;
        } else {
          st.results.push(...j.results);
          st.doneBatches++;
        }
      } catch {
        st.error = `Lost the connection at batch ${n + 1} of ${batches}. Use Resume in Sent blasts to finish — nobody gets it twice.`;
        setSending({ ...st });
        break;
      }
      setSending({ ...st, results: [...st.results] });
    }
    await reload();
    return st;
  }

  async function sendBlast() {
    if (typed.trim() && !commitTyped()) return;
    setConfirming(false);
    setNotice(null);
    setBusy("create");
    try {
      const res = await fetch(at("/api/email/blasts"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject: draft.subject, html: draft.html, fromName: draft.fromName, recipients: draft.to, attachments: draft.attachments }),
      });
      const j = (await res.json()) as { blast?: BlastSummary; error?: string };
      if (!res.ok || !j.blast) {
        setNotice({ text: j.error || `Couldn't start the blast (HTTP ${res.status})`, tone: "err" });
        return;
      }
      setBusy(null);
      const b = j.blast;
      const st = await runBatches(b, Array.from({ length: b.batches }, (_, i) => i));
      if (!st.error) {
        const sent = st.results.filter((r) => r.status === "sent").length;
        const failed = st.results.filter((r) => r.status === "failed").length;
        setNotice({
          text: `Sent “${b.subject}” to ${sent} ${sent === 1 ? "person" : "people"}${failed ? ` · ${failed} failed (see Sent blasts)` : ""}${b.skipped.length ? ` · ${b.skipped.length} skipped` : ""}.`,
          tone: failed ? "err" : "ok",
        });
        if (!failed) {
          setDraft({ ...EMPTY_DRAFT, fromName: draft.fromName });
          setToNote(null);
          setShowAllChips(false);
        }
        setOpenBlast(b.id);
        haptic("save");
      }
    } catch {
      setNotice({ text: "Couldn't reach the board — are you offline?", tone: "err" });
    } finally {
      setBusy(null);
    }
  }

  async function resume(b: BlastSummary) {
    const todo = Array.from({ length: b.batches }, (_, i) => i).filter((i) => !b.claimed.includes(i));
    if (!todo.length) return;
    setNotice(null);
    const st = await runBatches(b, todo, b.results);
    if (!st.error) setNotice({ text: `Finished “${b.subject}”.`, tone: "ok" });
  }

  async function sendTest() {
    setBusy("test");
    setNotice(null);
    try {
      const res = await fetch(at("/api/email/test"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject: draft.subject, html: draft.html, fromName: draft.fromName, as: previewTarget ? vars : undefined, attachments: draft.attachments }),
      });
      const j = (await res.json()) as { to?: string; error?: string };
      setNotice(res.ok ? { text: `Test sent to ${j.to}${previewTarget ? `, filled in as ${previewTarget}` : ""}. Check that inbox.`, tone: "ok" } : { text: j.error || `Test failed (HTTP ${res.status})`, tone: "err" });
      if (res.ok) haptic("save");
    } catch {
      setNotice({ text: "Couldn't reach the board — are you offline?", tone: "err" });
    } finally {
      setBusy(null);
    }
  }

  function reuse(b: BlastSummary, recipients?: string[]) {
    setDraft({ fromName: b.fromName === info?.fromName ? "" : b.fromName, subject: b.subject, html: b.html, to: recipients ?? draft.to, attachments: b.attachments || [] });
    setNotice({ text: recipients ? `Loaded “${b.subject}” with the ${recipients.length} address${recipients.length === 1 ? "" : "es"} that failed.` : `Loaded “${b.subject}” into the composer.`, tone: "ok" });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const chips = showAllChips ? draft.to : draft.to.slice(0, CHIPS_SHOWN);
  const labelCount = new Map<string, number>();
  for (const e of draft.to) {
    const who = directory.get(e);
    const name = who ? who.name || who.company : "";
    if (name) labelCount.set(name, (labelCount.get(name) || 0) + 1);
  }
  /** In the To list but unsubscribed (known for customer addresses; typed ones are checked on send). */
  const isOff = (e: string) => optoutSet.has(keys.get(e) || "");
  const offInTo = draft.to.filter(isOff).length;
  const progress = sending ? Math.round((sending.doneBatches / Math.max(1, sending.batches)) * 100) : 0;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {loadError && <p className="eb-warn eb-err" role="alert">Couldn&apos;t load email settings: {loadError}</p>}

      {info && !info.gmail.ready && (
        <div className="card" style={{ padding: 18, display: "flex", gap: 14, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", boxShadow: `inset 0 2px 0 0 ${tint("var(--color-primary)", 60)}, var(--shadow-card)` }}>
          <div style={{ minWidth: 0, flex: "1 1 320px" }}>
            <h2 className="card-title" style={{ margin: 0 }}>Connect Gmail to send</h2>
            <p style={{ margin: "6px 0 0", color: "var(--color-muted)", lineHeight: 1.5 }}>
              {info.gmail.configured
                ? <>Blasts go out from <strong style={{ color: "var(--color-text)" }}>{info.gmail.account}</strong> through Gmail. Google will ask to let the board <em>send email on your behalf</em> (send only — it can&apos;t read your mail). Sign in as {info.gmail.account}. You can write and preview now; sending unlocks once it&apos;s connected.</>
                : <>Google isn&apos;t set up on this deployment (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are missing), so the board can&apos;t send through Gmail yet. You can still write and preview.</>}
            </p>
          </div>
          {info.gmail.configured && (
            <a className="btn btn-primary" href={at("/api/google/connect")} style={{ textDecoration: "none" }} onClick={() => haptic("tap")}>Connect Gmail</a>
          )}
        </div>
      )}

      {notice && (
        <p className={`eb-warn ${notice.tone === "ok" ? "eb-ok" : "eb-err"}`} role={notice.tone === "ok" ? "status" : "alert"} style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
          <span>{notice.text}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setNotice(null)} aria-label="Dismiss" style={{ minHeight: 30, padding: "2px 8px" }}>✕</button>
        </p>
      )}

      {sending && (
        <div className="card" style={{ padding: 16, display: "grid", gap: 10 }} aria-live="polite">
          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "baseline" }}>
            <strong style={{ minWidth: 0, overflowWrap: "anywhere" }}>{inFlight ? "Sending" : sending.error ? "Paused" : "Sent"} “{sending.subject}”</strong>
            <span className="label">
              {sending.results.filter((r) => r.status === "sent").length} sent · {sending.results.filter((r) => r.status === "failed").length} failed · {Math.min(sending.total, sending.doneBatches * sending.batchSize)}/{sending.total}
            </span>
          </div>
          <div className="eb-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><div style={{ width: `${progress}%` }} /></div>
          {sending.error && <p className="eb-warn eb-err" role="alert">{sending.error}</p>}
          {!inFlight && (
            <div><button type="button" className="btn btn-ghost" onClick={() => setSending(null)}>Close</button></div>
          )}
        </div>
      )}

      <div className="eb-grid">
        {/* ───────── composer ───────── */}
        <section
          className={`card${dropping ? " eb-dropping" : ""}`}
          style={{ padding: "6px 18px 18px" }}
          aria-label="Compose email blast"
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer.types).includes("Files")) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (!dropping) setDropping(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            setDropping(false);
            void addFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <div className="eb-row">
            <span className="label">From</span>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
              <input className="input" style={{ flex: "1 1 160px", minWidth: 0 }} value={draft.fromName} placeholder={info?.fromName || "Digital Horizon"} onChange={(e) => setDraft({ ...draft, fromName: e.target.value })} aria-label="From name" title="The name people see in their inbox" />
              <span style={{ color: "var(--color-muted)", fontSize: 14, overflowWrap: "anywhere" }}>&lt;{info?.fromEmail || "…"}&gt;</span>
            </div>
          </div>

          <div className="eb-row">
            <span className="label"><label htmlFor="eb-to-input">To</label></span>
            <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
              <div className="eb-to" onClick={() => toInput.current?.focus()}>
                {chips.map((e) => {
                  const who = directory.get(e);
                  const name = who ? who.name || who.company : "";
                  // Same person, several addresses: say which one.
                  const label = !name ? e : labelCount.get(name)! > 1 ? `${name} · ${e}` : name;
                  const off = isOff(e);
                  return (
                    <span key={e} className={`eb-chip${off ? " is-off" : ""}`} title={`${off ? "Unsubscribed — won't be sent. " : ""}${who ? `${[who.name, who.company].filter(Boolean).join(" · ")} — ` : ""}${e}`}>
                      <span>{label}</span>
                      <button type="button" aria-label={`Remove ${e}`} onClick={(ev) => { ev.stopPropagation(); setTo((to) => to.filter((x) => x !== e)); }}>×</button>
                    </span>
                  );
                })}
                {!showAllChips && draft.to.length > CHIPS_SHOWN && (
                  <button type="button" className="eb-chip is-more" onClick={(ev) => { ev.stopPropagation(); setShowAllChips(true); }}>+{draft.to.length - CHIPS_SHOWN} more</button>
                )}
                <input
                  id="eb-to-input"
                  ref={toInput}
                  type="text"
                  inputMode="email"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={typed}
                  placeholder={draft.to.length ? "Add another…" : "Type an email and press Enter"}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (/[,;\s]$/.test(v)) commitTyped(v);
                    else setTyped(v);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitTyped();
                    } else if (e.key === "Backspace" && !typed && draft.to.length) {
                      setTo((to) => to.slice(0, -1));
                    }
                  }}
                  onPaste={(e) => {
                    const text = e.clipboardData.getData("text");
                    if (/[\s,;]/.test(text.trim())) {
                      e.preventDefault();
                      commitTyped(`${typed} ${text}`);
                    }
                  }}
                  onBlur={() => typed.trim() && commitTyped()}
                />
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn"
                  onClick={addAllCustomers}
                  disabled={!subscribed.length || subscribed.every((e) => draft.to.includes(e))}
                  style={{ color: "var(--color-green)", borderColor: tint("var(--color-mint)", 45) }}
                  title="Every customer on the Customers tab with an email, except anyone who unsubscribed. New customers are included automatically."
                >
                  + All customers ({subscribed.length})
                </button>
                {draft.to.length > 0 && (
                  <button type="button" className="btn btn-ghost" onClick={() => { setTo(() => []); setToNote(null); setShowAllChips(false); }}>Clear</button>
                )}
                <span className="label" style={{ marginLeft: "auto" }} aria-live="polite">
                  {draft.to.length} recipient{draft.to.length === 1 ? "" : "s"}
                </span>
              </div>
              {offInTo > 0 && (
                <p style={{ margin: 0, fontSize: 13, color: "var(--color-danger)" }}>
                  {offInTo} {offInTo === 1 ? "address has" : "addresses have"} unsubscribed and won&apos;t be sent to.{" "}
                  <button type="button" className="btn btn-ghost" style={{ minHeight: 26, padding: "0 6px", fontSize: 12 }} onClick={() => setTo((to) => to.filter((x) => !isOff(x)))}>Remove {offInTo === 1 ? "it" : "them"}</button>
                </p>
              )}
              {toNote && <p style={{ margin: 0, fontSize: 13, color: toNote.error ? "var(--color-danger)" : "var(--color-muted)" }} role={toNote.error ? "alert" : "status"}>{toNote.text}</p>}
              {draft.to.length > MAX_RECIPIENTS && <p className="eb-warn eb-err">Gmail allows about 2,000 emails a day — send at most {MAX_RECIPIENTS} per blast.</p>}
            </div>
          </div>

          <div className="eb-row">
            <span className="label"><label htmlFor="eb-subject">Subject</label></span>
            <input id="eb-subject" className="input" value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} placeholder="What's this email about?" maxLength={200} />
          </div>

          <div style={{ display: "grid", gap: 8, paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <label className="label" htmlFor="eb-html">HTML</label>
              <div className="eb-tools">
                <button type="button" className="eb-tag" onClick={() => insertAtCursor("{{first_name|there}}")} title="First name, or “there” when we don't have one">{"{{first_name}}"}</button>
                <button type="button" className="eb-tag" onClick={() => insertAtCursor("{{company}}")} title="Company name">{"{{company}}"}</button>
                <button type="button" className="btn" style={{ minHeight: 30, padding: "4px 10px", fontSize: 13 }} onClick={() => fileRef.current?.click()}>Open .html file</button>
                <input ref={fileRef} type="file" accept=".html,.htm,text/html" hidden onChange={(e) => { void openFile(e.target.files?.[0]); e.target.value = ""; }} />
              </div>
            </div>
            <textarea
              id="eb-html"
              ref={htmlRef}
              className="input eb-code"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              value={draft.html}
              onChange={(e) => setDraft({ ...draft, html: e.target.value })}
              placeholder={"Paste or write your email's HTML here — a full <html> document or just a fragment.\nThe preview updates as you type. Merge tags like {{first_name|there}} are filled in per person."}
              onKeyDown={(e) => {
                if (e.key === "Tab" && !e.shiftKey) {
                  e.preventDefault();
                  insertAtCursor("  ");
                }
              }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 12, color: "var(--color-muted)" }}>
              <span>Every email gets a footer with your address and an unsubscribe link — see the preview.</span>
              <span>{(bytes / 1024).toFixed(1)} KB</span>
            </div>
            {warnings.map((w) => <p key={w} className="eb-warn">{w}</p>)}
            {info && !info.footer.complete && (
              <p className="eb-warn">
                The footer only says “{info.footer.address}”. US law (CAN-SPAM) asks for a full postal address — a street address or PO box. Set <code>BLAST_POSTAL_ADDRESS</code> on the Vercel project to fix it.
              </p>
            )}
          </div>

          <div className="eb-row">
            <span className="label">Attach</span>
            <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
              {(draft.attachments.length > 0 || uploads.length > 0) && (
                <div className="eb-files">
                  {draft.attachments.map((a) => {
                    const k = fileKind(a.name);
                    return (
                      <span key={a.id} className="eb-file" title={`${a.name} · ${fmtBytes(a.size)}`}>
                        <span className="eb-kind" style={{ color: k.hue, background: tint(k.hue, 10) }}>{k.tag}</span>
                        <a href={at(`/api/email/attachments/${a.id}`)} className="eb-file-name" download>{a.name}</a>
                        <span className="eb-file-size">{fmtBytes(a.size)}</span>
                        <button type="button" aria-label={`Remove ${a.name}`} onClick={() => removeAttachment(a.id)} disabled={inFlight}>×</button>
                      </span>
                    );
                  })}
                  {uploads.map((u) => (
                    <span key={u.key} className="eb-file is-up" aria-live="polite">
                      <span className="eb-kind" style={{ color: "var(--color-muted)" }}>{u.progress}%</span>
                      <span className="eb-file-name">{u.name}</span>
                      <span className="eb-file-bar"><span style={{ width: `${Math.max(4, u.progress)}%` }} /></span>
                    </span>
                  ))}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <button type="button" className="btn" onClick={() => attachRef.current?.click()} disabled={inFlight || info?.storage === "none" || draft.attachments.length + uploads.length >= ATTACH_MAX_FILES}>
                  📎 Attach files
                </button>
                <input ref={attachRef} type="file" multiple hidden onChange={(e) => { void addFiles(Array.from(e.target.files || [])); e.target.value = ""; }} />
                <span style={{ fontSize: 13, color: "var(--color-muted)" }}>
                  {info?.storage === "none" ? "File storage isn't set up on this deployment." : "or drop files anywhere on this card"}
                </span>
                {draft.attachments.length > 0 && (
                  <span className="label" style={{ marginLeft: "auto" }}>{fmtBytes(attachBytes)} of {fmtBytes(ATTACH_MAX_TOTAL)}</span>
                )}
              </div>
              {attachBytes > ATTACH_WARN_TOTAL && (
                <p className="eb-warn">{fmtBytes(attachBytes)} of attachments goes to every person. Big emails send slower, fill inboxes and are likelier to bounce — for large files, a link is kinder.</p>
              )}
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 16, alignItems: "center" }}>
            <button type="button" className="btn" disabled={!gmailReady || !draft.subject.trim() || !draft.html.trim() || busy !== null || inFlight || uploading} onClick={sendTest} aria-busy={busy === "test"} title={`Send one copy, marked [TEST], to ${info?.fromEmail || "yourself"}`}>
              {busy === "test" ? "Sending test…" : "Send test to me"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ marginLeft: "auto" }}
              disabled={!canSend || busy !== null || inFlight || draft.to.length > MAX_RECIPIENTS || draft.to.length === offInTo}
              onClick={() => { if (typed.trim() && !commitTyped()) return; setConfirming(true); }}
              aria-expanded={confirming}
            >
              {busy === "create" ? "Starting…" : `Send to ${draft.to.length - offInTo || "…"}`}
            </button>
          </div>

          {confirming && (
            <div className="eb-confirm" role="dialog" aria-label="Confirm send" style={{ marginTop: 12 }}>
              <strong>Send “{draft.subject.trim()}” to {draft.to.length - offInTo} {draft.to.length - offInTo === 1 ? "person" : "people"}?</strong>
              <span style={{ color: "var(--color-muted)", lineHeight: 1.5, fontSize: 14 }}>
                From {fromName} &lt;{info?.fromEmail}&gt;. Each person gets their own email, addressed only to them — nobody sees anyone else&apos;s address.
                {draft.attachments.length > 0 && ` Each email carries ${draft.attachments.length === 1 ? `“${draft.attachments[0].name}”` : `${draft.attachments.length} attachments`} (${fmtBytes(attachBytes)}).`}
                {offInTo > 0 && ` ${offInTo} unsubscribed ${offInTo === 1 ? "address is" : "addresses are"} skipped.`} This can&apos;t be undone.
              </span>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
                <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>Cancel</button>
                <button type="button" className="btn btn-primary" onClick={sendBlast} autoFocus>Yes, send {draft.to.length - offInTo}</button>
              </div>
            </div>
          )}
        </section>

        {/* ───────── preview ───────── */}
        <section className="card eb-preview" style={{ overflow: "hidden" }} aria-label="Preview">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "12px 16px", borderBottom: "1px solid var(--color-border)", flexWrap: "wrap" }}>
            <span className="label">Preview</span>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {merge && draft.to.length > 0 && (
                <select className="input" style={{ minHeight: 34, padding: "4px 8px", fontSize: 13, maxWidth: 220 }} value={previewTarget} onChange={(e) => setPreviewAs(e.target.value)} aria-label="Preview as recipient">
                  {draft.to.slice(0, 300).map((e) => {
                    const who = directory.get(e);
                    return <option key={e} value={e}>{who?.name || who?.company ? `${who.name || who.company} · ${e}` : e}</option>;
                  })}
                </select>
              )}
              <div className="eb-seg" role="group" aria-label="Preview width">
                <button type="button" aria-pressed={device === "desktop"} onClick={() => setDevice("desktop")}>Desktop</button>
                <button type="button" aria-pressed={device === "phone"} onClick={() => setDevice("phone")}>Phone</button>
              </div>
            </div>
          </div>
          <div className="eb-subject">{subjectShown.trim() || <span style={{ color: "var(--color-placeholder)" }}>(no subject)</span>}</div>
          <div className="eb-inbox">
            <div className="eb-avatar" aria-hidden="true">{fromName.trim().charAt(0).toUpperCase() || "D"}</div>
            <div style={{ minWidth: 0, fontSize: 14 }}>
              <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}><strong>{fromName}</strong> <span style={{ color: "var(--color-muted)" }}>&lt;{info?.fromEmail}&gt;</span></div>
              <div style={{ color: "var(--color-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>to {previewTarget || "each recipient"}</div>
            </div>
          </div>
          <div className="eb-stage">
            <iframe
              title="Email preview"
              className="eb-frame"
              sandbox="allow-same-origin allow-popups"
              srcDoc={srcDoc}
              style={{ maxWidth: device === "phone" ? 375 : "100%", height: frameH }}
              onLoad={(e) => {
                const doc = e.currentTarget.contentDocument;
                if (doc) setFrameH(Math.min(1400, Math.max(420, doc.documentElement.scrollHeight + 4)));
              }}
            />
            {draft.attachments.length > 0 && (
              <div className="eb-attach-preview" style={{ maxWidth: device === "phone" ? 375 : "100%" }} aria-label="Attachments in this email">
                <div className="label" style={{ fontSize: 11 }}>{draft.attachments.length} attachment{draft.attachments.length === 1 ? "" : "s"}</div>
                <div className="eb-attach-cards">
                  {draft.attachments.map((a) => {
                    const k = fileKind(a.name);
                    return (
                      <div key={a.id} className="eb-attach-card">
                        <span className="eb-kind" style={{ color: k.hue, background: tint(k.hue, 10) }}>{k.tag}</span>
                        <span style={{ minWidth: 0 }}>
                          <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13, fontWeight: 500 }}>{a.name}</span>
                          <span style={{ fontSize: 12, color: "var(--color-muted)" }}>{fmtBytes(a.size)}</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* ───────── history ───────── */}
      <section className="card" style={{ padding: 18 }} aria-label="Sent blasts">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
          <h2 className="card-title" style={{ margin: 0 }}>Sent blasts</h2>
          <span style={{ fontSize: 13, color: "var(--color-muted)" }}>Copies are also in the Sent folder of {info?.fromEmail || "the sending account"}.</span>
        </div>
        {!info ? (
          <p style={{ color: "var(--color-muted)", margin: "12px 0 0" }}>{loadError ? "—" : "Loading…"}</p>
        ) : info.blasts.length === 0 ? (
          <p style={{ color: "var(--color-muted)", margin: "12px 0 0" }}>No blasts sent yet.</p>
        ) : (
          <div className="eb-hist" style={{ marginTop: 8 }}>
            {info.blasts.map((b) => {
              const open = openBlast === b.id;
              const unfinished = b.claimed.length < b.batches;
              const stuck = b.claimed.filter((n) => !b.done.includes(n)).length;
              const failed = b.results.filter((r) => r.status === "failed").map((r) => r.email);
              const busyHere = sending?.blastId === b.id && inFlight;
              return (
                <div key={b.id}>
                  <div className="eb-hist-row">
                    <button type="button" onClick={() => setOpenBlast(open ? null : b.id)} aria-expanded={open} style={{ all: "unset", cursor: "pointer", minWidth: 0, display: "grid", gap: 4 }}>
                      <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.subject}</span>
                      <span style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", fontSize: 13, color: "var(--color-muted)" }}>
                        {fmtWhen(b.createdAt)}
                        <span className="eb-stat" style={{ color: "var(--color-green)", background: tint("var(--color-green)", 9) }}>{b.sent} sent</span>
                        {b.failed > 0 && <span className="eb-stat" style={{ color: "var(--color-danger)", background: tint("var(--color-danger)", 9) }}>{b.failed} failed</span>}
                        {b.unsubscribed + b.skipped.length > 0 && <span className="eb-stat" style={{ color: "var(--color-muted)", background: tint("var(--color-muted)", 9) }}>{b.unsubscribed + b.skipped.length} skipped</span>}
                        {unfinished && <span className="eb-stat" style={{ color: "var(--color-amber)", background: tint("var(--color-amber)", 10) }}>{b.total - Math.min(b.total, b.claimed.length * (b.batchSize || BATCH_SIZE))} not sent yet</span>}
                        {(b.attachments || []).length > 0 && <span className="eb-stat" style={{ color: "var(--color-accent)", background: tint("var(--color-accent)", 9) }} title={(b.attachments || []).map((a) => a.name).join(", ")}>📎 {(b.attachments || []).length}</span>}
                      </span>
                    </button>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                      {unfinished && <button type="button" className="btn btn-primary" disabled={inFlight || !gmailReady} onClick={() => void resume(b)}>{busyHere ? "Sending…" : "Resume"}</button>}
                      {failed.length > 0 && <button type="button" className="btn" onClick={() => reuse(b, failed)} disabled={inFlight}>Retry {failed.length} failed</button>}
                      <button type="button" className="btn btn-ghost" onClick={() => reuse(b)} disabled={inFlight}>Reuse</button>
                    </div>
                  </div>
                  {open && (
                    <div style={{ paddingBottom: 12 }}>
                      <p style={{ margin: "0 0 6px", fontSize: 13, color: "var(--color-muted)" }}>
                        From {b.fromName} · {b.total} recipient{b.total === 1 ? "" : "s"}
                        {(b.attachments || []).length > 0 && ` · attached: ${(b.attachments || []).map((a) => a.name).join(", ")}`}
                        {stuck > 0 && ` · ${stuck * (b.batchSize || BATCH_SIZE) > b.total ? "some" : `up to ${stuck * (b.batchSize || BATCH_SIZE)}`} were being sent when the connection dropped — check the Sent folder for those`}
                      </p>
                      <div className="eb-results">
                        {b.results.map((r, i) => (
                          <div key={`${r.email}-${i}`}>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.error || r.email}>{r.email}{r.error ? <span style={{ color: "var(--color-danger)" }}> — {r.error}</span> : null}</span>
                            <span className="eb-stat" style={{ color: r.status === "sent" ? "var(--color-green)" : r.status === "failed" ? "var(--color-danger)" : "var(--color-muted)" }}>{r.status}</span>
                          </div>
                        ))}
                        {b.skipped.map((s) => (
                          <div key={`skip-${s.email}`}>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.email}</span>
                            <span className="eb-stat" style={{ color: "var(--color-muted)" }}>skipped · {s.reason}</span>
                          </div>
                        ))}
                        {!b.results.length && !b.skipped.length && <p style={{ margin: 0, color: "var(--color-muted)" }}>Nothing sent yet.</p>}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
