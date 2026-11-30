import type { Metadata } from "next";
import { cache, type ReactNode } from "react";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { Inter, Nunito } from "next/font/google";
import { DhMark } from "@/components/DhLogo";
import { notifyQuotePaidCatchUp } from "@/lib/invoice/notify";
import { paymentsStatus, reconcileInvoice, stripePublishableKey } from "@/lib/invoice/payments";
import { seller } from "@/lib/invoice/seller";
import { getInvoiceWithIntents } from "@/lib/invoice/store";
import { cardFeeAllCards, defaultCardFeePercent, effectiveCardFeePercent } from "@/lib/invoice/validate";
import {
  addPeriod,
  cardFee,
  cardFeeWording,
  firstPeriods,
  fmtLongDate,
  fmtMoney,
  isCardPayment,
  localYmd,
  offlinePaymentLabel,
  recurringGroups,
  round2,
  savesCard,
  type Invoice,
  type InvoiceLine,
} from "@/lib/invoice/types";
import { at } from "@/lib/mount";
import { getQuote, isQuoteId, type StoredQuote } from "@/lib/quote/store";
import { quoteState, validThroughYmd, type QuoteState } from "@/lib/quote/types";
import { PayBox } from "../../i/[id]/PayBox";
import { ApproveBox } from "./ApproveBox";
import s from "../../i/invoice.module.css";
import q from "../quote.module.css";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const inter = Inter({ subsets: ["latin"], variable: "--font-inv", display: "swap" });
const nunito = Nunito({ subsets: ["latin"], weight: ["800"], variable: "--font-logo", display: "swap" });

type Props = { params: Promise<{ id: string }> };
type Loaded = StoredQuote & { invoice: Invoice | null; state: QuoteState };

/** One load per request, shared by generateMetadata and the page. */
const load = cache(async (id: string): Promise<Loaded | null> => {
  if (!isQuoteId(id)) return null;
  const found = await getQuote(id);
  if (!found) return null;
  let invoice: Invoice | null = null;
  if (found.approval) {
    const inv = await getInvoiceWithIntents(found.approval.invoiceId);
    if (inv) {
      invoice = inv.invoice;
      // Catch up on a payment Stripe finished but this page never heard about (closed tab, missed webhook).
      if (invoice.status === "open" && inv.pis.length > invoice.payments.filter(isCardPayment).length) {
        invoice = await reconcileInvoice(invoice, inv.pis).catch(() => inv.invoice);
      }
    }
  }
  return { ...found, invoice, state: quoteState(found.doc, found.approval, invoice) };
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const found = await load(id);
  const open = found && found.state !== "expired" && found.state !== "withdrawn";
  return {
    title: open ? `Proposal for ${found.doc.proposal.client} · Digital Horizon` : "Proposal · Digital Horizon",
    description: open ? `Service proposal for ${found.doc.proposal.client} from Digital Horizon.` : "Digital Horizon proposal",
  };
}

const PER = { month: "month", year: "year" } as const;
const tel = (phone: string) => `tel:${phone.replace(/[^\d+]/g, "")}`;

/** "**30% more leads** within six months" → the starred part in bold. */
function withBold(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) => (part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <strong key={i}>{part.slice(2, -2)}</strong> : part));
}

/** "the one-time items and the first month" — what the payment at approval covers. */
function coversText(lines: InvoiceLine[]): string {
  const oneTime = lines.some((l) => !(l.recurring && l.recurring.amount > 0) && l.amount > 0);
  const firsts = firstPeriods(lines).map((i) => `the first ${PER[i]}`);
  return [oneTime ? "the one-time items" : "", ...firsts].filter(Boolean).join(" and ") || "the items above";
}

function brandName(b?: string): string {
  const map: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", american_express: "American Express", discover: "Discover", diners: "Diners Club", jcb: "JCB", unionpay: "UnionPay" };
  return b ? map[b] ?? b.charAt(0).toUpperCase() + b.slice(1) : "Card";
}

/** An expired or withdrawn quote shows nothing of the proposal: one small card with who to ask. */
function Closed({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={`${s.page} ${inter.variable} ${nunito.variable}`}>
      <div className={`${s.shell} ${s.shellSolo}`} style={{ maxWidth: 560 }}>
        <main className={s.paper}>
          <div className={s.stripe} aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className={`${s.paperInner} ${q.closed}`}>
            <div style={{ display: "flex", justifyContent: "center" }}>
              <DhMark height={40} />
            </div>
            <h1 className={s.number} style={{ marginTop: 14 }}>
              {title}
            </h1>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

export default async function QuotePage({ params }: Props) {
  const { id } = await params;
  const found = await load(id);
  if (!found) notFound();

  const me = seller();
  const { doc, approval, invoice, state } = found;
  const p = doc.proposal;
  const validThrough = fmtLongDate(validThroughYmd(doc.expiresAt));
  const contact = (
    <>
      email <a href={`mailto:${me.email}`}>{me.email}</a> or call <a href={tel(me.phone)}>{me.phone}</a>
    </>
  );

  if (state === "expired") {
    return (
      <Closed title="This quote has expired">
        <p>
          It was valid through {validThrough}. For an updated quote, {contact}.
        </p>
      </Closed>
    );
  }
  if (state === "withdrawn") {
    return (
      <Closed title="This quote is no longer available">
        <p>For an updated quote, {contact}.</p>
      </Closed>
    );
  }

  const paid = state === "paid" && !!invoice;
  // A payment whose email to Digital Horizon didn't get out is retried when the client comes back.
  if (paid && invoice) after(() => notifyQuotePaidCatchUp(invoice));

  const pay = paymentsStatus();
  const billing = doc.billing;
  const canPay = doc.payOnline && !!billing && !paid;
  const approved = state === "approved" && !!invoice && !!approval;
  const pdfHref = found.pdf ? at(`/api/public/quotes/${doc.id}/pdf`) : "";
  const feeAllCards = cardFeeAllCards();

  // Before approval the figures come from the quote; after it, from the invoice it made.
  const feePct = approved && invoice ? effectiveCardFeePercent(invoice) : defaultCardFeePercent();
  const dueNow = approved && invoice ? invoice.dueNow : (billing?.total ?? 0);
  const feeCard = cardFee(dueNow, feePct);
  const feeNote = canPay && feePct > 0 ? cardFeeWording(feePct, feeAllCards).note(fmtMoney(feeCard)) : "";
  // Renewal dates are fixed here (Digital Horizon's calendar), not in the browser — see /i/[id]/page.tsx.
  const renewals = (lines: InvoiceLine[]) =>
    recurringGroups(lines).map((g) => ({ interval: g.interval, amount: g.amount, from: fmtLongDate(localYmd(addPeriod(new Date(), g.interval).toISOString())) }));
  const recurring = approved && invoice ? (savesCard(invoice) ? renewals(invoice.lines) : []) : billing ? renewals(billing.lines) : [];
  const recurringText = recurring.map((g) => `${fmtMoney(g.amount)}/${PER[g.interval]} from ${g.from}`).join(" and ");
  const twoCol = canPay;
  const cards = invoice?.payments.filter(isCardPayment) ?? [];
  const cardOnFile = cards.filter((c) => c.customerId).pop() ?? cards[cards.length - 1];

  return (
    <div className={`${s.page} ${inter.variable} ${nunito.variable}`}>
      <div className={twoCol ? s.topbar : `${s.topbar} ${s.topbarSolo}`}>
        <span className={s.brand}>
          <DhMark height={30} />
          <span className={s.wordmark}>Digital Horizon</span>
        </span>
        {pdfHref && (
          <div className={s.actions}>
            <a className={s.ghostBtn} href={pdfHref} download>
              ↓ Download PDF
            </a>
            <a className={s.ghostBtn} href={`${pdfHref}?inline=1`} target="_blank" rel="noopener">
              View PDF
            </a>
          </div>
        )}
      </div>

      <div className={twoCol ? s.shell : `${s.shell} ${s.shellSolo}`}>
        <main className={s.paper} aria-label={`Proposal for ${p.client}`}>
          <div className={s.stripe} aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className={s.paperInner}>
            <div className={s.head}>
              <div style={{ minWidth: 0 }}>
                <div className={s.eyebrow}>Service proposal</div>
                <h1 className={q.title}>Prepared for {p.client}</h1>
              </div>
              {paid && invoice ? (
                <span className={`${s.pill} ${s.pillPaid}`}>Approved &amp; paid{invoice.paidAt ? ` · ${fmtLongDate(localYmd(invoice.paidAt))}` : ""}</span>
              ) : approved ? (
                <span className={`${s.pill} ${s.pillPaid}`}>Approved</span>
              ) : (
                <span className={`${s.pill} ${s.pillOpen}`}>Valid through {validThrough}</span>
              )}
            </div>

            {paid && invoice && (
              <div className={`${s.stamp} ${q.stampWrap}`} role="status">
                <span className={s.stampBig}>✓ Approved &amp; paid</span>
                <span>Thank you — {fmtMoney(invoice.paid)} received. Nothing more is owed on this proposal today.</span>
              </div>
            )}

            {p.summary && <p className={q.summary}>{p.summary}</p>}

            <div className={s.meta}>
              <div>
                <div className={s.metaLabel}>Proposal date</div>
                <div className={s.metaLine}>{p.proposalDate}</div>
              </div>
              <div>
                <div className={s.metaLabel}>Client</div>
                <div className={`${s.metaLine} ${s.metaStrong}`}>{p.client}</div>
              </div>
              <div>
                <div className={s.metaLabel}>Prepared by</div>
                <div className={s.metaLine}>{me.name}</div>
                <div className={s.metaMuted}>{me.city}</div>
              </div>
            </div>

            <section className={s.section} aria-label="Primary proposal">
              <h2 className={s.sectionTitle}>Primary proposal</h2>
              <div className={s.items} role="table" aria-label="Services" style={{ marginTop: 0 }}>
                <div className={s.itemsHead} role="row">
                  <span role="columnheader">Service</span>
                  <span role="columnheader">Type</span>
                  <span role="columnheader" className={s.right}>
                    Price
                  </span>
                </div>
                {p.primaryServices.map((svc, i) => (
                  <div key={i} className={s.item} role="row">
                    <div role="cell">
                      <div className={s.itemName}>{svc.name}</div>
                      {svc.description && <div className={s.itemDesc}>{svc.description}</div>}
                    </div>
                    <div role="cell" className={s.itemType}>
                      {svc.type}
                    </div>
                    <div role="cell" className={q.priceCell}>
                      {!svc.price ? (
                        <div className={s.itemZero}>INCLUDED</div>
                      ) : /^free$/i.test(svc.price) ? (
                        <div className={s.itemZero}>FREE</div>
                      ) : (
                        <div className={q.price}>{svc.price}</div>
                      )}
                      {svc.priceNote && <div className={q.priceNote}>{svc.priceNote}</div>}
                    </div>
                  </div>
                ))}
              </div>

              <div className={q.tiles}>
                <div className={`${q.tile} ${q.tileBlue}`}>
                  <div className={q.tileLabel}>Total monthly</div>
                  <div className={q.tileValue}>{p.totals.monthly || "—"}</div>
                </div>
                <div className={`${q.tile} ${q.tileGreen}`}>
                  <div className={q.tileLabel}>Total one-time</div>
                  <div className={q.tileValue}>{p.totals.oneTime || "—"}</div>
                </div>
                <div className={`${q.tile} ${q.tilePink}`}>
                  <div className={q.tileLabel}>Initial investment</div>
                  <div className={q.tileValue}>{p.totals.initialInvestment || "—"}</div>
                </div>
              </div>
            </section>

            {canPay && feeNote && <p className={s.feeNote}>{feeNote}</p>}
            {canPay && recurringText && (
              <p className={s.feeNote}>
                The initial investment covers {coversText(approved && invoice ? invoice.lines : (billing?.lines ?? []))}. After that, {recurring.map((g) => `${fmtMoney(g.amount)}/${PER[g.interval]}`).join(" and ")}{" "}
                is charged automatically to the card you pay with — it&rsquo;s saved securely by Stripe for that. To change or cancel, email {me.email}.
              </p>
            )}

            {paid && invoice && (
              <>
                {invoice.subscriptions.length > 0 && (
                  <p className={s.feeNote}>
                    {invoice.subscriptions.map((sub) => `${fmtMoney(sub.amount)}/${PER[sub.interval]} starts ${fmtLongDate(localYmd(sub.startsAt))}`).join(" · ")}, charged automatically to{" "}
                    {cardOnFile ? `${brandName(cardOnFile.brand)} ••${cardOnFile.last4 || ""}` : "the card on file"}. To change or cancel, email {me.email}.
                  </p>
                )}
                <section className={s.section} aria-label="Payments">
                  <h2 className={s.sectionTitle}>Payments</h2>
                  {invoice.payments.map((pm) => (
                    <div key={pm.paymentIntentId} className={s.payment}>
                      <span>
                        {fmtLongDate(localYmd(pm.paidAt))} ·{" "}
                        {isCardPayment(pm) ? `${brandName(pm.brand)}${pm.funding && pm.funding !== "unknown" ? ` ${pm.funding}` : ""}${pm.last4 ? ` ••${pm.last4}` : ""}` : offlinePaymentLabel(pm)}
                      </span>
                      <strong>{fmtMoney(pm.amount)}</strong>
                      {pm.fee > 0 && <span className={s.metaMuted}>Includes {fmtMoney(pm.fee)} card fee</span>}
                      {pm.receiptUrl && (
                        <a href={pm.receiptUrl} target="_blank" rel="noopener noreferrer">
                          Receipt ↗
                        </a>
                      )}
                    </div>
                  ))}
                  <div className={s.payment}>
                    <span>Invoice {invoice.number}</span>
                    <a href={at(`/api/public/invoices/${invoice.id}/pdf`)} download>
                      Download invoice (PDF) ↓
                    </a>
                  </div>
                </section>
              </>
            )}

            {p.additionalServices.length > 0 && (
              <section className={s.section} aria-label="Additional services offered">
                <h2 className={s.sectionTitle}>Additional services offered</h2>
                <div className={q.addOns}>
                  {p.additionalServices.map((svc, i) => (
                    <div key={i} className={q.addOn}>
                      <span>{svc.name}</span>
                      <span>{svc.pricing}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {p.notes.length > 0 && (
              <section className={s.section} aria-label="Notes">
                <h2 className={s.sectionTitle}>Notes</h2>
                <div className={q.noteBlock}>
                  {p.notes.map((para, i) => (
                    <p key={i}>{withBold(para)}</p>
                  ))}
                </div>
              </section>
            )}

            <div className={q.next}>
              <h2 className={q.nextTitle}>{paid ? "What happens next" : "Ready to move forward?"}</h2>
              {p.callToActionNote && <p>{p.callToActionNote}</p>}
              <p className={q.nextContact}>
                <span>
                  Call <a href={tel(me.phone)}>{me.phone}</a>
                </span>
                <span>
                  Email <a href={`mailto:${me.email}`}>{me.email}</a>
                </span>
              </p>
            </div>

            <footer className={s.footer}>
              <span>
                {me.name} · {me.city} · {me.domain}
              </span>
              {!paid && <span>This link is valid through {validThrough}.</span>}
            </footer>

            {/* Phones/tablets only (CSS): follows the reader, then parks here above the pay box. */}
            {canPay && pay.ready && (
              <a className={s.stickyPay} href="#pay">
                {approved
                  ? feePct === 0 || feeAllCards
                    ? `Pay ${fmtMoney(round2(dueNow + (feePct > 0 ? feeCard : 0)))} by card`
                    : "Pay by card"
                  : `Approve & pay ${fmtMoney(dueNow)}`}
                <span aria-hidden="true">↓</span>
              </a>
            )}
          </div>
        </main>

        {canPay && (
          <aside id="pay" className={s.pay} aria-label={approved ? "Pay for this proposal" : "Approve and pay for this proposal"}>
            {!pay.ready ? (
              <div className={s.payInner}>
                <h2 className={s.payTitle}>Approve &amp; pay</h2>
                <p className={s.unavailable} style={{ marginTop: 10 }}>
                  Online card payment isn&rsquo;t switched on right now. To approve this proposal, email <a href={`mailto:${me.email}`}>{me.email}</a> or call{" "}
                  <a href={tel(me.phone)}>{me.phone}</a>.
                </p>
              </div>
            ) : approved && invoice && approval ? (
              <>
                <PayBox
                  invoiceId={invoice.id}
                  number={invoice.number}
                  balance={invoice.dueNow}
                  part={null}
                  later={0}
                  cardFeePercent={feePct}
                  cardFeeAllCards={feeAllCards}
                  publishableKey={stripePublishableKey()}
                  testMode={pay.mode === "test"}
                  email={invoice.client.email}
                  name={approval.name}
                  contactEmail={me.email}
                  recurring={recurring}
                  quote={{ id: doc.id, apiBase: at(`/api/public/invoices/${invoice.id}`) }}
                />
                <p className={q.approvedBy} style={{ margin: "0 22px 20px" }}>
                  ✓ Approved by {approval.name} on {fmtLongDate(localYmd(approval.approvedAt))}
                </p>
              </>
            ) : (
              <ApproveBox
                approveUrl={at(`/api/public/quotes/${doc.id}/approve`)}
                client={p.client}
                dueNow={fmtMoney(dueNow)}
                covers={coversText(billing?.lines ?? [])}
                thenRecurring={recurringText}
                feeNote={feeNote}
                contactEmail={me.email}
                testMode={pay.mode === "test"}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
