import { DhMark } from "@/components/DhLogo";
import s from "../../i/invoice.module.css";
import q from "../quote.module.css";

export default function QuoteNotFound() {
  return (
    <div className={s.page}>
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
              Quote not found
            </h1>
            <p>
              This link isn&rsquo;t valid. If you were expecting a quote from Digital Horizon, reply to the email it came in and we&rsquo;ll send a fresh link.
            </p>
          </div>
        </main>
      </div>
    </div>
  );
}
