"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { DhMark } from "@/components/DhLogo";
import s from "../../i/invoice.module.css";
import q from "../quote.module.css";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The first half of "approve and pay": the client names themselves, gives an email for the
 * receipt and approves. That makes the invoice; the page then reloads with the card form
 * (PayBox) in this box's place. Nothing is charged here.
 */
export function ApproveBox(props: {
  /** POST target, already under the board's mount. */
  approveUrl: string;
  client: string;
  /** "$1,535.00" */
  dueNow: string;
  /** "the one-time items and the first month" */
  covers: string;
  /** "$435.00/month from December 30, 2026", or "" when nothing repeats. */
  thenRecurring: string;
  /** The card-fee sentence, or "" when there is no fee. */
  feeNote: string;
  contactEmail: string;
  testMode: boolean;
}) {
  const { approveUrl, client, dueNow, covers, thenRecurring, feeNote, contactEmail, testMode } = props;
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [refreshing, startRefresh] = useTransition();

  const nameOk = name.trim().length >= 2;
  const emailOk = EMAIL_RE.test(email.trim());
  const working = busy || refreshing;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTouched(true);
    setError(null);
    if (!nameOk || !emailOk) return;
    if (!agreed) {
      setError("Tick the box to approve the proposal.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(approveUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), email: email.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error || "The proposal couldn't be approved just now. Please try again.");
        // 410: it expired (or was withdrawn) while this page was open — show that instead.
        if (res.status === 410) startRefresh(() => router.refresh());
        return;
      }
      // The page re-renders with the card form where this box was.
      startRefresh(() => router.refresh());
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {testMode && <div className={s.testBanner}>TEST MODE · NO REAL CHARGE</div>}
      <div className={s.payInner}>
        <div className={s.payHead}>
          <h2 className={s.payTitle}>Approve &amp; pay</h2>
          <span className={s.lock} title="Card details go straight to Stripe and never touch our servers">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            Secure
          </span>
        </div>

        <p className={s.payHint} style={{ margin: "10px 0 0", fontWeight: 700 }}>
          Due at approval
        </p>
        <div className={s.payAmount} style={{ marginTop: 2 }}>
          {dueNow}
        </div>
        <p className={s.payHint} style={{ marginBottom: thenRecurring || feeNote ? 6 : 14 }}>
          Covers {covers}.
        </p>
        {thenRecurring && (
          <p className={s.payHint} style={{ marginBottom: feeNote ? 6 : 14 }}>
            Then {thenRecurring}, charged automatically to the card you pay with. To change or cancel, email {contactEmail}.
          </p>
        )}
        {feeNote && <p className={s.payHint}>{feeNote}</p>}

        <form className={q.form} onSubmit={submit} noValidate>
          <div className={q.field}>
            <label htmlFor="approve-name">Your full name</label>
            <input
              id="approve-name"
              className={q.input}
              type="text"
              autoComplete="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              disabled={working}
              aria-invalid={touched && !nameOk}
              aria-describedby={touched && !nameOk ? "approve-name-err" : undefined}
              required
            />
            {touched && !nameOk && (
              <span id="approve-name-err" style={{ fontSize: 13, color: "var(--rose)", fontWeight: 600 }}>
                Enter your full name.
              </span>
            )}
          </div>
          <div className={q.field}>
            <label htmlFor="approve-email">Email for your receipt</label>
            <input
              id="approve-email"
              className={q.input}
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              maxLength={200}
              disabled={working}
              aria-invalid={touched && !emailOk}
              aria-describedby={touched && !emailOk ? "approve-email-err" : undefined}
              required
            />
            {touched && !emailOk && (
              <span id="approve-email-err" style={{ fontSize: 13, color: "var(--rose)", fontWeight: 600 }}>
                Enter a valid email address.
              </span>
            )}
          </div>
          <label className={q.check}>
            <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} disabled={working} />
            <span>
              I approve this proposal for <strong>{client}</strong> and the charges shown.
            </span>
          </label>

          {error && (
            <div className={s.error} role="alert" style={{ marginTop: 0 }}>
              {error}
            </div>
          )}

          <button type="submit" className={s.payBtn} style={{ marginTop: 2 }} disabled={working}>
            {working ? (
              <>
                <span className={s.spinner} aria-hidden="true" />
                Working…
              </>
            ) : (
              "Approve & continue to payment"
            )}
          </button>
        </form>

        <p className={s.fine}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, color: "var(--ink)" }}>
            <DhMark height={12} /> Digital Horizon
          </span>{" "}
          · Nothing is charged yet. Next you&rsquo;ll enter your card and see the exact total before you pay. Payments are processed securely by Stripe.
        </p>
      </div>
    </>
  );
}
