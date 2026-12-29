"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { loadStripe, type Stripe, type StripeElements } from "@stripe/stripe-js";
import { DhMark } from "@/components/DhLogo";
import { at } from "@/lib/mount";
import { cardAppearance, INTER_FONT, money, post } from "./PayBox";
import s from "../invoice.module.css";

type Phase = "loading" | "entering" | "saving" | "processing" | "unavailable";
type Result = { status: "succeeded" | "processing" | "requires_action" | "failed"; clientSecret?: string; setupIntentId?: string; message?: string };
/** `from` is the first charge date, formatted by the server; "" = charged as the card is added. */
type Term = { interval: "month" | "year"; amount: number; from: string };

/**
 * The monthly card link (/invoice/<id>?card=monthly): takes a card for the invoice's
 * recurring lines only. Nothing on the invoice itself is charged here.
 */
export function CardBox(props: {
  invoiceId: string;
  terms: Term[];
  /** The server's key for those terms, sent back so a stale page can't agree to new ones. */
  termsKey: string;
  /** Set once billing is running: what the finished box says. */
  active: string;
  publishableKey: string;
  testMode: boolean;
  email: string;
  name: string;
  contactEmail: string;
}) {
  const { invoiceId, terms, termsKey, active, publishableKey, testMode, email, name, contactEmail } = props;
  const router = useRouter();
  const mountRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<Stripe | null>(null);
  const elementsRef = useRef<StripeElements | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api = at(`/api/public/invoices/${invoiceId}/card`);
  const done = !!active;

  /** Returns with the page either refreshed into its finished state or showing what went wrong. */
  const settle = useCallback(
    async (r: Awaited<ReturnType<typeof post<Result>>>) => {
      if (r.ok && r.data.status === "succeeded") {
        // Stay on the spinner: the refreshed page arrives with `active` set.
        router.refresh();
      } else if (r.ok && r.data.status === "processing") {
        setPhase("processing");
      } else {
        setError(r.data.message || r.data.error || "The card couldn't be saved. Please try again.");
        setPhase("entering");
        router.refresh();
      }
    },
    [router]
  );

  useEffect(() => {
    if (done) return;
    let cancelled = false;
    (async () => {
      try {
        const stripe = await loadStripe(publishableKey);
        if (cancelled) return;
        if (!stripe) throw new Error("Stripe failed to load");
        stripeRef.current = stripe;

        // Back from a bank redirect (3-D Secure fallback): finish that card first.
        const url = new URL(window.location.href);
        const returning = url.searchParams.get("setup_intent");
        if (returning) {
          for (const k of ["setup_intent", "setup_intent_client_secret", "redirect_status"]) url.searchParams.delete(k);
          window.history.replaceState(null, "", url.pathname + url.search);
          setPhase("saving");
          await settle(await post<Result>(api, { setupIntentId: returning }));
          if (cancelled) return;
        }

        const elements = stripe.elements({
          mode: "setup",
          currency: "usd",
          paymentMethodTypes: ["card"],
          setupFutureUsage: "off_session",
          appearance: cardAppearance(),
          fonts: INTER_FONT,
        });
        elementsRef.current = elements;
        const card = elements.create("payment", {
          layout: "tabs",
          wallets: { link: "never" },
          // The box says exactly what will be charged and when, above the button.
          terms: { card: "never" },
          defaultValues: { billingDetails: { ...(email ? { email } : {}), ...(name ? { name } : {}) } },
        });
        card.on("ready", () => !cancelled && setReady(true));
        card.on("change", () => !cancelled && setError(null));
        if (mountRef.current) card.mount(mountRef.current);
        setPhase((p) => (p === "loading" ? "entering" : p));
      } catch {
        if (!cancelled) setPhase("unavailable");
      }
    })();
    return () => {
      cancelled = true;
      elementsRef.current?.getElement("payment")?.destroy();
      elementsRef.current = null;
    };
  }, [publishableKey, email, name, api, settle, done]);

  async function save() {
    const stripe = stripeRef.current;
    const elements = elementsRef.current;
    if (!stripe || !elements) return;
    setError(null);
    setPhase("saving");
    const fail = (message: string) => {
      setError(message);
      setPhase("entering");
    };
    try {
      const submitted = await elements.submit();
      if (submitted.error) return fail(submitted.error.message || "Please check the card details.");
      const { error: ctErr, confirmationToken } = await stripe.createConfirmationToken({
        elements,
        params: { return_url: window.location.href },
      });
      if (ctErr || !confirmationToken) return fail(ctErr?.message || "The card details couldn't be read. Please try again.");
      const r = await post<Result>(api, { confirmationTokenId: confirmationToken.id, terms: termsKey });
      if (r.ok && r.data.status === "requires_action" && r.data.clientSecret && r.data.setupIntentId) {
        const next = await stripe.handleNextAction({ clientSecret: r.data.clientSecret });
        if (next.error) return fail(next.error.message || "Your bank couldn't verify the card. Please try again or use another card.");
        await settle(await post<Result>(api, { setupIntentId: r.data.setupIntentId }));
        return;
      }
      await settle(r);
    } catch {
      fail("The connection dropped. Refresh the page to see whether the card was saved.");
    }
  }

  const busy = phase === "saving";
  const later = terms.filter((t) => t.from);
  const now = terms.filter((t) => !t.from);
  const nowTotal = now.reduce((sum, t) => sum + t.amount, 0);

  return (
    <>
      {testMode && <div className={s.testBanner}>TEST MODE · NO REAL CHARGE</div>}
      <div className={s.payInner}>
        <div className={s.payHead}>
          <h2 className={s.payTitle}>Automatic billing</h2>
          <span className={s.lock} title="Card details go straight to Stripe and never touch our servers">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            Secure
          </span>
        </div>

        {done ? (
          <div className={s.success} role="status" aria-live="polite">
            <div className={s.successMark}>✓</div>
            <p style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>Your card is set up</p>
            <p className={s.payHint} style={{ margin: "6px 0 0" }}>
              {active} To change or cancel, email {contactEmail}.
            </p>
          </div>
        ) : phase === "processing" ? (
          <div className={s.success} role="status" aria-live="polite">
            <p style={{ fontSize: 17, fontWeight: 800, margin: 0 }}>Still checking with your bank</p>
            <p className={s.payHint} style={{ margin: "6px 0 0" }}>
              Refresh this page in a minute to see whether the card was saved.
            </p>
          </div>
        ) : phase === "unavailable" ? (
          <p className={s.unavailable} style={{ marginTop: 10 }}>
            The card form couldn&rsquo;t load. Refresh the page, or email <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
          </p>
        ) : (
          <>
            {terms.map((t) => (
              <div key={t.interval} className={s.payAmount}>
                {money(t.amount)}
                <span style={{ fontSize: 16, fontWeight: 600 }}>/{t.interval}</span>
              </div>
            ))}
            <p className={s.payHint} data-testid="card-terms">
              {now.length > 0 && `${money(nowTotal)} is charged today, then every ${now.map((t) => t.interval).join(" and ")}. `}
              {later.length > 0 &&
                `${now.length ? "" : "Nothing is charged today. "}${later.map((t) => `First ${money(t.amount)} charge ${t.from}, then every ${t.interval}`).join("; ")}. `}
              To change or cancel, email {contactEmail}.
            </p>

            <div ref={mountRef} className={s.element} aria-busy={!ready} />
            {!ready && <p className={s.payHint}>Loading secure card form…</p>}

            {error && (
              <div className={s.error} role="alert">
                {error}
              </div>
            )}

            <button type="button" className={s.payBtn} onClick={save} disabled={!ready || busy}>
              {busy ? (
                <>
                  <span className={s.spinner} aria-hidden="true" />
                  Working…
                </>
              ) : now.length ? (
                `Save card and pay ${money(nowTotal)}`
              ) : (
                "Save card"
              )}
            </button>
            <p className={s.payHint} style={{ margin: "10px 0 0" }}>
              By saving your card you allow Digital Horizon to charge it {terms.map((t) => `${money(t.amount)} every ${t.interval}`).join(" and ")} until you cancel.
            </p>
          </>
        )}

        <p className={s.fine}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, color: "var(--ink)" }}>
            <DhMark height={12} /> Digital Horizon
          </span>{" "}
          · Cards saved securely by Stripe. Your card number never touches our servers.
        </p>
      </div>
    </>
  );
}
