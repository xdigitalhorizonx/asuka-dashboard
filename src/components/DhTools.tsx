"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { tint } from "@/lib/crm";
import { haptic } from "@/lib/haptics";
import { at } from "@/lib/mount";

/**
 * DH Tools — the proposal, audit and flyer engines from Central Dogma on digitalhorizon.dev,
 * and the NAP tool.
 *
 * Each run goes through /api/dh-tools/<engine>, which relays to the real engine there, so the
 * output (streamed JSON draft → branded PDF in the DH archive → optional email) is identical to
 * the console's. As on the console, every engine stays mounted: switching the dropdown — or
 * another dock section, see Dashboard — only hides a pane, so a run keeps streaming meanwhile.
 *
 * A proposal is also published as a live quote: a page at digitalhorizon.dev/quote/<id> that
 * the client can open for seven days, then it expires. Tick "Let the client approve and pay
 * from the quote" and that page also takes the proposal's initial investment by card (see
 * src/app/quote and src/lib/quote); leave it unticked and the page only shows the quote.
 *
 * The NAP tool takes a company name and its Google Business Profile link or industry instead of
 * a recipient and a prompt. It audits the business, builds a listings checklist for its industry
 * and area, and publishes it as that client's own encrypted logins page at
 * digitalhorizon.dev/<company>.
 */

type EngineKey = "proposal" | "audit" | "flyer" | "nap";
type Phase =
  | "idle"
  | "fetching"
  | "analyzing"
  | "researching"
  | "drafting"
  | "parsing"
  | "checking"
  | "rendering"
  | "uploading"
  | "publishing"
  | "emailing"
  | "done"
  | "error";
type Email = { sent: boolean; reason?: string; to?: string };
/** What a finished run shows: a headline, how it went, the thing it made, and any notes. */
type Result = {
  headline: string;
  ok: boolean;
  status: string;
  url: string;
  urlLabel: string;
  notes: string[];
  /** A proposal's live quote: its own row of buttons above the PDF's. */
  quote?: { url: string; line: string; ok: boolean };
};
/** What the proposal engine reports about the live quote it published (or why it couldn't). */
type QuoteInfo = {
  url?: string;
  validThrough?: string;
  payRequested?: boolean;
  payOnline?: boolean;
  payOffReason?: string;
  dueAtApproval?: string;
  thenRecurring?: string;
  pdfAttached?: boolean;
  error?: string;
};
type NapResult = {
  clientName?: string;
  industry?: string;
  location?: string;
  summary?: string;
  leftOut?: string;
  siteCount?: number;
  dropped?: string[];
  replaced?: boolean;
  webSearch?: boolean;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_RE = /^(?:https?:\/\/)?[\w.-]+\.[a-z]{2,}/i;

/**
 * The page address a company name turns into: letters and digits only, so "Acme Plumbing & Heating"
 * is digitalhorizon.dev/acmeplumbingandheating. Mirrors slugFor() in the digital-horizon repo
 * (app/napchecklist/slug.ts), which has the final say; this copy only previews it.
 */
function napSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 60);
}

const PHASE_LABEL: Record<Phase, string> = {
  idle: "Ready",
  fetching: "Fetching site",
  analyzing: "Analyzing signals",
  researching: "Researching",
  drafting: "Drafting",
  parsing: "Parsing",
  checking: "Checking links",
  rendering: "Rendering PDF",
  uploading: "Archiving",
  publishing: "Publishing",
  emailing: "Emailing",
  done: "Complete",
  error: "Error",
};

interface EngineDef {
  key: EngineKey;
  label: string;
  steps: Phase[];
  hint: string;
  /** Run in the background — what the dropdown says while this engine is busy and hidden. */
  busyLabel: string;
  /** Where this engine's output ends up, shown beside the dropdown. */
  lands: string;
}

const ENGINES: EngineDef[] = [
  {
    key: "proposal",
    label: "Proposal engine",
    steps: ["drafting", "parsing", "publishing", "rendering", "uploading", "emailing"],
    hint: "Describe the client and the engagement. Example: “Generate a proposal for Tahoe Luxury, a luxury rental company in Lake Tahoe. Standard web + SEO bundle.” You get the PDF and a live quote link that works for 7 days.",
    busyLabel: "Proposal — running",
    lands: "you get a PDF and a live quote link (7 days)",
  },
  {
    key: "audit",
    label: "Audit engine",
    steps: ["fetching", "analyzing", "parsing", "rendering", "uploading", "emailing"],
    hint: "Paste a URL. The site gets fetched, scored and emailed to the recipient as a 5-page branded PDF.",
    busyLabel: "Audit — running",
    lands: "PDFs land in the Central Dogma archive",
  },
  {
    key: "flyer",
    label: "Flyer engine",
    steps: ["drafting", "parsing", "rendering", "uploading", "emailing"],
    hint: "Describe the audience or offer. Example: “One-sheet flyer for Carson City home-service businesses. Lead with our 7-day launch timeline.”",
    busyLabel: "Flyer — running",
    lands: "PDFs land in the Central Dogma archive",
  },
  {
    key: "nap",
    label: "NAP Tool",
    steps: ["researching", "drafting", "checking", "publishing"],
    hint: "Enter the company name, then paste its Google Business Profile link or type its industry. The business gets audited, a listings checklist is built for its industry and area, and it is published as the client's own encrypted logins page at digitalhorizon.dev/company-name.",
    busyLabel: "NAP Tool — running",
    lands: "the checklist is published at digitalhorizon.dev/company-name",
  },
];

const isWorking = (p: Phase) => p !== "idle" && p !== "done" && p !== "error";

export function DhTools() {
  const [engine, setEngine] = useState<EngineKey>("proposal");
  const [busy, setBusy] = useState<Record<EngineKey, boolean>>({ proposal: false, audit: false, flyer: false, nap: false });
  const onBusy = useCallback((k: EngineKey, b: boolean) => setBusy((cur) => (cur[k] === b ? cur : { ...cur, [k]: b })), []);

  return (
    <section className="card" style={{ padding: 18, display: "grid", gap: 16, boxShadow: `inset 0 2px 0 0 ${tint("var(--color-blue)", 70)}, var(--shadow-card)` }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: "1 1 260px" }}>
          <span className="label">Engine</span>
          <select className="input" aria-label="Engine" value={engine} onChange={(e) => { setEngine(e.target.value as EngineKey); haptic("tap"); }} style={{ maxWidth: 280, cursor: "pointer" }}>
            {ENGINES.map((e) => (
              <option key={e.key} value={e.key}>
                {busy[e.key] && e.key !== engine ? e.busyLabel : e.label}
              </option>
            ))}
          </select>
        </label>
        <span style={{ fontSize: 12, color: "var(--color-muted)" }}>
          Runs on digitalhorizon.dev · {ENGINES.find((e) => e.key === engine)?.lands}
        </span>
      </div>

      {ENGINES.map((def) => (
        <div key={def.key} hidden={def.key !== engine}>
          <EnginePane def={def} onBusy={onBusy} />
        </div>
      ))}
    </section>
  );
}

function EnginePane({ def, onBusy }: { def: EngineDef; onBusy: (k: EngineKey, busy: boolean) => void }) {
  const [prompt, setPrompt] = useState("");
  const [company, setCompany] = useState("");
  const [url, setUrl] = useState("");
  const [recipient, setRecipient] = useState("");
  const [instructions, setInstructions] = useState("");
  /** Proposal engine only: the live quote also takes payment. Off unless ticked for this run. */
  const [payOnline, setPayOnline] = useState(false);
  const [draft, setDraft] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [reached, setReached] = useState<Phase[]>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outRef = useRef<HTMLDivElement>(null);
  const audit = def.key === "audit";
  const nap = def.key === "nap";
  const proposal = def.key === "proposal";
  const working = isWorking(phase);

  useEffect(() => onBusy(def.key, working), [def.key, working, onBusy]);
  useEffect(() => {
    // Follow the draft as it streams; when it clears for the result card, start that at its top.
    if (outRef.current) outRef.current.scrollTop = draft ? outRef.current.scrollHeight : 0;
  }, [draft]);

  // Same rules as the console: audits need a URL and a recipient; proposals and flyers need a
  // prompt, and an empty recipient falls back to the engine's default inbox. The NAP tool needs
  // a company name (it becomes the page address) and the profile link or industry.
  const r = recipient.trim();
  const recipientValid = nap || (audit ? EMAIL_RE.test(r) : r === "" || EMAIL_RE.test(r));
  const urlValid = URL_RE.test(url.trim());
  const name = company.replace(/\s+/g, " ").trim();
  const slug = napSlug(name);
  const companyValid = name.length > 0 && name.length <= 80 && slug.length >= 2;
  const canSubmit = !working && recipientValid && (audit ? urlValid : prompt.trim().length > 0) && (!nap || companyValid);
  const problem = nap
    ? name && !companyValid
      ? name.length > 80
        ? "That company name is too long."
        : "The company name needs letters or numbers."
      : null
    : audit && url.trim() && !urlValid
      ? "That URL doesn't look right."
      : r && !EMAIL_RE.test(r)
        ? "That email doesn't look right."
        : null;
  const hint = nap
    ? !name
      ? "A company name is required"
      : !prompt.trim()
        ? "Add the profile link or the industry"
        : "Ctrl / ⌘ + Enter runs it"
    : audit && !r
      ? "Audits need a recipient"
      : "Ctrl / ⌘ + Enter runs it";

  function advance(next: Phase) {
    setPhase(next);
    if (def.steps.includes(next)) setReached((cur) => (cur.includes(next) ? cur : [...cur, next]));
  }

  async function submit() {
    if (!canSubmit) return;
    haptic("tap");
    setDraft("");
    setResult(null);
    setError(null);
    setReached([]);
    advance(def.steps[0]);

    const body = nap
      ? { company: name, source: prompt.trim() }
      : audit
        ? { url: url.trim(), recipient: r, instructions: instructions.trim() || null }
        : { prompt: prompt.trim(), recipient: r || null, ...(proposal ? { payOnline } : {}) };

    let finished = false;
    const handle = (event: string, data: Record<string, unknown>) => {
      if (event === "delta") setDraft((d) => d + (typeof data.text === "string" ? data.text : ""));
      else if (event === "status" && typeof data.phase === "string" && data.phase in PHASE_LABEL) advance(data.phase as Phase);
      else if (event === "done") {
        finished = true;
        if (nap) {
          const n = (data.nap ?? {}) as NapResult;
          const pageUrl = String(data.pageUrl ?? "");
          const facts = [`${n.siteCount ?? "?"} sites`, n.industry, n.location].filter(Boolean).join(" · ");
          const notes = [n.summary, n.leftOut && `Left off: ${n.leftOut}`].filter((x): x is string => !!x);
          if (n.dropped?.length) notes.push(`Not listed, their address didn't check out: ${n.dropped.join(", ")}.`);
          if (n.webSearch === false) notes.push("Web research wasn't available for this run, so the list comes from what the model knows about the industry and area.");
          setResult({
            headline: `NAP checklist for ${n.clientName ?? name}`,
            ok: true,
            status: `${n.replaced ? "Replaced the page at" : "Published at"} ${pageUrl.replace(/^https?:\/\//, "")} · ${facts}`,
            url: pageUrl,
            urlLabel: "Open page ↗",
            notes,
          });
        } else {
          const email = (data.email ?? { sent: false, reason: "no email result" }) as Email;
          const a = data.audit as { clientName?: string; grade?: string } | undefined;
          const p = (data.proposal ?? data.flyer) as { client?: string } | undefined;
          const headline = audit
            ? `${a?.clientName ?? "Site"} — grade ${a?.grade ?? "?"}`
            : `${def.key === "proposal" ? "Proposal" : "Flyer"} for ${p?.client ?? "client"}`;
          // Proposals: the live quote link, when it expires, and whether it takes payment.
          const qi = proposal ? ((data.quote ?? { error: "the engine didn't report a live quote" }) as QuoteInfo) : null;
          const notes: string[] = [];
          let quote: Result["quote"];
          if (qi?.url) {
            const pays = qi.payOnline
              ? `The client can approve and pay ${qi.dueAtApproval ?? "the initial investment"} by card on it${qi.thenRecurring ? `, then ${qi.thenRecurring} bills automatically` : ""}.`
              : qi.payRequested
                ? "Online payment is OFF on it."
                : "View only: no online payment (the box wasn't ticked).";
            quote = { url: qi.url, ok: !qi.payRequested || !!qi.payOnline, line: `Live quote · works through ${qi.validThrough ?? "7 days from now"}, then the link expires. ${pays}` };
            if (qi.payRequested && !qi.payOnline) {
              notes.push(`Online payment was left off: ${qi.payOffReason ?? "the prices couldn't be billed as written."} Fix the prices in the prompt and generate again, or bill it from the Invoices tab.`);
            }
            if (qi.pdfAttached === false) notes.push("The quote page has no Download PDF button: the PDF couldn't be attached to it. The PDF below and the emailed copy are fine.");
          } else if (qi) {
            notes.push(`No live quote link this time: ${qi.error ?? "unknown reason"}. The PDF was still made.`);
          }
          setResult({
            headline,
            ok: email.sent,
            status: email.sent ? `Emailed to ${email.to ?? "the recipient"}` : `Not emailed — ${email.reason ?? "unknown reason"}`,
            url: String(data.pdfUrl ?? ""),
            urlLabel: "Open PDF ↗",
            notes,
            ...(quote ? { quote } : {}),
          });
        }
        advance("done");
        haptic("save");
        // Ready for the next one; the result card (with its link) stays until the next run.
        setPrompt("");
        setCompany("");
        setUrl("");
        setDraft("");
        // Each proposal decides this for itself: the next one starts with the box unticked.
        setPayOnline(false);
      } else if (event === "error") {
        finished = true;
        setError(typeof data.message === "string" ? data.message : "Unknown error");
        setPhase("error");
      }
    };

    try {
      const res = await fetch(at(`/api/dh-tools/${def.key}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        let msg = text;
        try {
          const j = JSON.parse(text) as { error?: string };
          if (j.error) msg = j.error;
        } catch {}
        if (res.status === 401) msg = "Signed out — reload the board and log in again.";
        setError(`${msg || res.statusText} (HTTP ${res.status})`);
        setPhase("error");
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Server-sent events: blocks separated by a blank line, `event:` + `data:` lines inside.
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = "message";
          let data = "";
          for (const line of chunk.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (!data) continue;
          try {
            handle(event, JSON.parse(data));
          } catch {}
        }
      }
      if (!finished) {
        setError(
          nap
            ? "The engine stopped before it finished (it may have timed out). Open the page address to see whether it was published before running it again."
            : "The engine stopped before it finished (it may have timed out). Check the archive and inbox before running it again.",
        );
        setPhase("error");
      }
    } catch (err) {
      setError((err as Error).message || "Connection lost");
      setPhase("error");
    }
  }

  function clear() {
    setPrompt("");
    setCompany("");
    setUrl("");
    setInstructions("");
    setPayOnline(false);
    setDraft("");
    setResult(null);
    setError(null);
    setReached([]);
    setPhase("idle");
  }

  const onCmdEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  };
  const id = (f: string) => `dh-${def.key}-${f}`;

  return (
    <div className="split split-left" style={{ ["--split-w" as string]: "360px" } as CSSProperties}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        style={{ display: "grid", gap: 12 }}
      >
        {nap ? (
          <>
            <Field label="Company name" hint={slug.length >= 2 ? `digitalhorizon.dev/${slug}` : "required"} htmlFor={id("company")}>
              <input id={id("company")} className="input" type="text" value={company} onChange={(e) => setCompany(e.target.value)} onKeyDown={onCmdEnter} disabled={working} required maxLength={80} placeholder="Acme Plumbing" autoComplete="off" spellCheck={false} data-1p-ignore="true" data-lpignore="true" />
            </Field>
            <Field label="Google Business Profile link or industry" htmlFor={id("prompt")}>
              <textarea id={id("prompt")} className="input" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder="Paste the Google Business Profile link, or type the industry: “plumber in Reno, NV”" style={{ resize: "vertical" }} />
            </Field>
          </>
        ) : audit ? (
          <>
            <Field label="Website" htmlFor={id("url")}>
              <input id={id("url")} className="input" type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder="example.com" autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Send to" htmlFor={id("to")}>
              <input id={id("to")} className="input" type="email" value={recipient} onChange={(e) => setRecipient(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder="client@business.com" autoComplete="off" spellCheck={false} data-1p-ignore="true" data-lpignore="true" />
            </Field>
            <Field label="Format tweaks" hint="optional" htmlFor={id("notes")}>
              <textarea id={id("notes")} className="input" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder="e.g. skip the timeline · casual tone · critical action items only" style={{ resize: "vertical" }} />
            </Field>
          </>
        ) : (
          <>
            <Field label="Send to" hint="optional" htmlFor={id("to")}>
              <input id={id("to")} className="input" type="email" value={recipient} onChange={(e) => setRecipient(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder="Blank = the engine's default inbox" autoComplete="off" spellCheck={false} data-1p-ignore="true" data-lpignore="true" />
            </Field>
            <Field label="Prompt" htmlFor={id("prompt")}>
              <textarea id={id("prompt")} className="input" rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={onCmdEnter} disabled={working} placeholder={def.key === "proposal" ? "Who's the client, and what are we proposing?" : "Who's it for, and what's the offer?"} style={{ resize: "vertical" }} />
            </Field>
            {proposal && (
              <label htmlFor={id("pay")} style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: 10, alignItems: "start", minHeight: 44, cursor: working ? "default" : "pointer" }}>
                <input
                  id={id("pay")}
                  type="checkbox"
                  checked={payOnline}
                  onChange={(e) => {
                    setPayOnline(e.target.checked);
                    haptic("tap");
                  }}
                  disabled={working}
                  aria-describedby={id("pay-help")}
                  style={{ width: 20, height: 20, margin: "2px 0 0", accentColor: "var(--color-primary)", cursor: "inherit" }}
                />
                <span style={{ display: "grid", gap: 2 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: "var(--color-text)" }}>Let the client approve and pay from the quote</span>
                  <span id={id("pay-help")} style={{ fontSize: 12.5, lineHeight: 1.45, color: "var(--color-muted)" }}>
                    {payOnline
                      ? "The live quote gets an Approve & pay box: the client pays the initial investment by card, monthly items then bill automatically, and the paid invoice is emailed to you."
                      : "Off: the live quote only shows the proposal. Nothing on it takes payment."}
                  </span>
                </span>
              </label>
            )}
          </>
        )}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <span role={problem ? "alert" : undefined} style={{ fontSize: 12, color: problem ? "var(--color-danger)" : "var(--color-muted)" }}>
            {problem ?? hint}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            {(phase === "done" || phase === "error") && (
              <button type="button" className="btn btn-ghost" onClick={clear}>
                Clear
              </button>
            )}
            <button type="submit" className="btn btn-primary" disabled={!canSubmit} style={{ minWidth: 112 }}>
              {working ? "Working…" : "Generate"}
            </button>
          </div>
        </div>
      </form>

      <div style={{ display: "grid", gap: 12, minWidth: 0, alignContent: "start" }}>
        <Steps def={def} phase={phase} reached={reached} />
        <div
          ref={outRef}
          aria-label="Engine output"
          style={{
            minHeight: 220,
            maxHeight: 360,
            overflowY: "auto",
            padding: 14,
            borderRadius: 14,
            border: "1px solid var(--color-border)",
            background: "color-mix(in srgb, var(--color-blue) 3%, var(--color-bg))",
            fontSize: 12.5,
            lineHeight: 1.55,
          }}
        >
          {!draft && !result && !error && <p style={{ margin: 0, color: "var(--color-muted)" }}>{working ? "Waiting for the first words…" : def.hint}</p>}
          {draft && <pre style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "inherit" }}>{draft}</pre>}
          {error && (
            <p role="alert" style={{ margin: draft ? "10px 0 0" : 0, color: "var(--color-danger)", fontWeight: 500 }}>
              {error}
            </p>
          )}
          {result && <ResultCard result={result} />}
        </div>
      </div>
    </div>
  );
}

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor: string; children: ReactNode }) {
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <label className="label" htmlFor={htmlFor}>
        {label}
        {hint && <span style={{ textTransform: "none", letterSpacing: 0, fontWeight: 400 }}> · {hint}</span>}
      </label>
      {children}
    </div>
  );
}

/** The engine's pipeline as a row of chips: done ✓, the live step pulses, the rest wait. */
function Steps({ def, phase, reached }: { def: EngineDef; phase: Phase; reached: Phase[] }) {
  const failedAt = phase === "error" ? reached[reached.length - 1] : undefined;
  return (
    <div>
      <ol aria-label="Progress" style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", margin: 0, padding: 0, listStyle: "none" }}>
        {def.steps.map((s) => {
          const current = phase === s;
          const failed = failedAt === s;
          const done = !failed && (phase === "done" || (reached.includes(s) && !current));
          const hue = failed ? "var(--color-danger)" : done ? "var(--color-green)" : current ? "var(--color-blue)" : "var(--color-muted)";
          return (
            <li
              key={s}
              aria-current={current ? "step" : undefined}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 10px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 500,
                color: done || current || failed ? hue : "var(--color-muted)",
                background: done || current || failed ? tint(hue, 10) : "transparent",
                border: `1px solid ${done || current || failed ? tint(hue, 30) : "var(--color-border)"}`,
              }}
            >
              <span aria-hidden className={current ? "dh-pulse" : undefined} style={{ width: 7, height: 7, borderRadius: "50%", background: done || current || failed ? hue : "var(--color-border-strong)" }} />
              {PHASE_LABEL[s]}
              {done && <span className="sr-only"> (done)</span>}
              {failed && <span className="sr-only"> (failed)</span>}
            </li>
          );
        })}
      </ol>
      <span role="status" aria-live="polite" className="sr-only">
        {PHASE_LABEL[phase]}
      </span>
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        } catch {}
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

function ResultCard({ result }: { result: Result }) {
  return (
    <div style={{ display: "grid", gap: 10, padding: 14, borderRadius: 12, background: "var(--color-card)", border: `1px solid ${tint("var(--color-green)", 30)}` }}>
      <div style={{ fontWeight: 600, fontSize: 15, color: "var(--color-text)" }}>
        <span style={{ color: "var(--color-green)" }}>✓</span> {result.headline}
      </div>
      <div style={{ fontSize: 13, color: result.ok ? "var(--color-green)" : "var(--color-amber)", overflowWrap: "anywhere" }}>{result.status}</div>
      {result.notes.map((note) => (
        <p key={note} style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55, color: "var(--color-muted)" }}>
          {note}
        </p>
      ))}
      {result.quote && (
        <div style={{ display: "grid", gap: 8, padding: 12, borderRadius: 10, background: tint("var(--color-blue)", 6), border: `1px solid ${tint("var(--color-blue)", 22)}` }}>
          <div style={{ fontSize: 13, lineHeight: 1.5, color: result.quote.ok ? "var(--color-text)" : "var(--color-amber)" }}>{result.quote.line}</div>
          <div style={{ fontSize: 12.5, color: "var(--color-blue)", overflowWrap: "anywhere" }}>{result.quote.url.replace(/^https?:\/\//, "")}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <a className="btn btn-primary" href={result.quote.url} target="_blank" rel="noreferrer">
              Open live quote ↗
            </a>
            <CopyButton text={result.quote.url} label="Copy quote link" />
          </div>
        </div>
      )}
      {result.url && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <a className={result.quote ? "btn" : "btn btn-primary"} href={result.url} target="_blank" rel="noreferrer">
            {result.urlLabel}
          </a>
          <CopyButton text={result.url} label={result.quote ? "Copy PDF link" : "Copy link"} />
        </div>
      )}
    </div>
  );
}
