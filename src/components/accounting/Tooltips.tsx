"use client";

import { useEffect, useRef, useState } from "react";

/**
 * One floating tooltip for the whole Accounting tab.
 *
 * Hover (or keyboard-focus) any title, tab, button, column or category and a short plain-language
 * explanation appears. Text comes from, in order:
 *   1. an element's own data-tip="…" (for dynamic text),
 *   2. an account code ("6000 · Software…") → ACCOUNT_TIPS,
 *   3. its visible label → GLOSSARY.
 * It is one fixed-position bubble, so nothing in a card with overflow:hidden can clip it.
 */

const ACCOUNT_TIPS: Record<string, string> = {
  "1000": "Your UFCU business checking account. Matches the bank balance once every bank line is booked.",
  "1100": "Checks or cash you have received but not yet deposited at the bank.",
  "1150": "Card money Stripe is holding for you. It moves to checking when Stripe pays out to the bank.",
  "1200": "Accounts receivable: invoices you have sent that customers haven't paid yet.",
  "1500": "Computers and other equipment you own and expect to use for more than a year.",
  "1590": "Equipment value used up over time. It is subtracted from Equipment & computers.",
  "2000": "Accounts payable: bills you owe suppliers but haven't paid yet.",
  "2100": "Money owed on a business credit card.",
  "2200": "Income tax you held back from paychecks, plus both halves of Social Security and Medicare. Owed to the IRS.",
  "2210": "Federal unemployment tax (FUTA) you owe. Only the first $7,000 of each person's yearly wages is taxed.",
  "2220": "Nevada unemployment tax and the small Career Enhancement Program tax. Paid to DETR each quarter.",
  "2230": "Nevada's Modified Business Tax. It only starts once wages pass $50,000 in a quarter.",
  "2250": "Take-home pay you have recorded but not yet matched to a bank line. Book the paycheck's bank line here.",
  "2300": "Money customers paid before the work was done. It is a debt until you deliver.",
  "2500": "Money you borrowed and still owe back.",
  "3000": "Money you put into the business from your own pocket.",
  "3100": "Money you took out of the business for yourself. It is not an expense.",
  "4000": "Income from websites and design work.",
  "4090": "Refunds and discounts you gave. Shown as a negative, so it reduces income.",
  "4100": "Income from monthly hosting, SEO and other recurring services.",
  "4200": "Income from software and custom builds.",
  "4800": "Any income that doesn't fit the other income accounts.",
  "4900": "The card fee customers pay on top of an invoice. It offsets what Stripe charges you.",
  "5000": "Money paid to freelancers or outside help for client work.",
  "5100": "Gross W-2 wages before anything is taken out, for everyone except owners.",
  "5110": "Your own gross W-2 wages as an owner who works in the company. The S corp return reports these on their own line. Recorded from the Payroll tab.",
  "5150": "The company's own payroll taxes on top of wages: Social Security, Medicare, FUTA and Nevada.",
  "6000": "Monthly or yearly tools: Google Workspace, GitHub, OpenAI, Replicate, Quo and similar.",
  "6050": "Servers, domains and hosting: Vercel and similar.",
  "6100": "What Stripe takes out of card payments.",
  "6200": "Ads and promotion: Google Ads, Facebook, printing.",
  "6300": "Accountants, lawyers and other professional services.",
  "6400": "Everyday office costs and small supplies.",
  "6500": "Fees and interest charged by the bank.",
  "6600": "Business travel and business meals.",
  "6700": "Business insurance.",
  "6800": "Business taxes, licenses and permits.",
  "6900": "The yearly cost of equipment wearing out.",
  "6990": "A holding spot for spending you haven't sorted yet. Aim to keep it at zero.",
};

/** What an account is for, by code (for rows that show the account name rather than its code). */
export function accountTip(code: string): string | undefined {
  return ACCOUNT_TIPS[code];
}

const G: Record<string, string> = {
  // sections
  accounting: "Your bookkeeping: invoices, bank lines, reports and the permanent record behind them.",
  close: "Closes this form without saving.",
  overview: "A summary of your money: cash, what you're owed, and this month's results.",
  bank: "Your linked bank account: review transactions and sort them into categories.",
  journal: "The permanent record of every money movement. Each one is balanced and can't be edited, only reversed.",
  reports: "Standard reports: profit and loss, balance sheet, trial balance, general ledger and A/R aging.",
  accounts: "The list of categories your money is sorted into, with their balances.",
  "sync now": "Books new invoices, payments, Stripe fees and bank lines. Free; it doesn't check your bank balance.",
  // overview
  "cash in books": "What the books say is in your bank account. It should match the bank once every line is booked.",
  "owed to you (a/r)": "Accounts receivable: money customers still owe you on open invoices.",
  "income this month": "Money earned this month under accrual: counted when invoiced, not when paid.",
  "net this month": "Income minus expenses this month. Positive means profit.",
  "needs attention": "Things worth a look. Green dot is fine, red dot needs checking.",
  "last 6 months": "Income and expenses for each of the last six months.",
  "start your books": "Three steps to get going.",
  review: "Open the Bank tab to sort the lines waiting for a category.",
  connect: "Open the Bank tab to link your bank.",
  "full re-sync": "Re-reads all Stripe history, not just the last 60 days. Slow; rarely needed.",
  // bank
  "bank accounts": "Accounts linked through Stripe. Your bank login goes to the bank and Stripe, never to this board.",
  "connect bank": "Opens Stripe's secure window to link your credit union.",
  "link another account": "Link one more bank account through Stripe's secure window.",
  "refresh from bank": "Pulls new transactions now. Transactions also arrive automatically each day.",
  "import csv": "Adds older history from a CSV downloaded from your credit union's website. Lines already here are skipped.",
  "check balance": "Asks the bank for its balance right now. Stripe charges a few cents per check, so it only runs when you press this.",
  unlink: "Stops importing from this account. Lines already booked stay in the books.",
  "to review": "Bank lines that still need a category.",
  booked: "Bank lines already sorted into a category.",
  pending: "Lines the bank hasn't finalised. They can't be booked until they post.",
  all: "Every imported bank line, booked or not, newest first.",
  "quick check before anything is booked": "A one-time safety check: make sure money in shows green and money out shows red before anything is booked.",
  "yes, that matches": "The signs are right: deposits are green, spending is red.",
  "no, it's backwards": "The signs are reversed, so flip them. Can't be changed once lines are booked.",
  book: "Books this line to the category you chose.",
  split: "Divide one bank line across several categories, for example a receipt covering supplies and software.",
  undo: "Cancels this booking and puts the line back in To review.",
  "always book lines containing": "Remembers a word from the description and books future matching lines to this category by itself.",
  "auto-book rules": "Rules that book recognisable bank lines for you, for example anything containing VERCEL.",
  "run rules now": "Applies your rules to bank lines still waiting for review.",
  delete: "Removes this rule. Lines already booked stay booked.",
  "show 200 more": "Shows the next 200 lines.",
  // journal
  "new entry": "Record something that didn't come from Stripe or the bank, such as an adjustment or opening balance.",
  reverse: "Cancels this entry with an exact mirror entry. The original stays for the audit trail.",
  "book entry": "Saves the entry permanently. Debits must equal credits.",
  "+ add line": "Adds another account line to this entry.",
  type: "What kind of entry this is.",
  date: "The day it happened; the books use this date.",
  description: "What it was and why.",
  account: "Which category the amount goes to.",
  debit: "The left side. It raises assets and expenses and lowers income, debts and equity.",
  credit: "The right side. It raises income, debts and equity and lowers assets and expenses.",
  adjustment: "A correction or accounting adjustment, such as depreciation.",
  manual: "An entry typed in by hand: cash, an expense or owner money.",
  "opening balance": "Starting balances when you begin using the books. Not needed if the history starts from zero.",
  invoice: "Created automatically when an invoice is sent.",
  payment: "Created automatically when an invoice payment arrives.",
  stripe: "Created automatically from Stripe: fees, refunds and other charges.",
  reversal: "A mirror entry that cancels an earlier one.",
  // reports
  "profit & loss": "Income minus expenses over a period: did you make money?",
  "balance sheet": "What you own, owe and are worth on one day. Assets equal liabilities plus equity.",
  "trial balance": "Every account's total; debits must equal credits, which proves the books are consistent.",
  "general ledger": "Every line for one account, with a running balance.",
  "a/r aging": "Unpaid invoices grouped by how late they are.",
  accrual: "Income counts when you invoice it and costs when incurred, even if the cash comes later.",
  cash: "Income counts only when the money is actually received.",
  "export csv": "Downloads this report as a spreadsheet file.",
  print: "Prints this report or saves it as a PDF.",
  assets: "Things you own: cash, money owed to you, equipment.",
  liabilities: "What you owe: cards, loans, unpaid bills.",
  equity: "What's left for you: money put in, taken out, and profit kept.",
  income: "Money earned from customers.",
  expenses: "Money spent running the business.",
  "not yet due": "Unpaid invoices whose due date hasn't passed.",
  "1-30 days": "Unpaid invoices that are 1 to 30 days late.",
  "31-60 days": "Unpaid invoices that are 31 to 60 days late.",
  "61-90 days": "Unpaid invoices that are 61 to 90 days late.",
  "90+ days": "Unpaid invoices more than 90 days late.",
  "days past due": "How many days past the due date this invoice is.",
  "as of": "Shows the report as it stood on this date.",
  // accounts
  "chart of accounts": "All the categories money can be sorted into, with current balances.",
  "add an account": "Create your own category, such as Domain registrations.",
  "add account": "Saves the new category.",
  "code (4 digits)": "A four-digit number: 1xxx assets, 2xxx debts, 3xxx equity, 4xxx income, 5xxx to 9xxx expenses.",
  name: "What you'll see in lists and reports.",
  "note (optional)": "A reminder of what belongs in this category.",
  "close the books": "Locks everything up to a date so past months can't change by accident.",
  "close period": "Locks every date up to the one you pick. It can't be undone from here.",
  custom: "A category you added yourself.",
};

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase().replace(/(?<=\D)\s*\d+$/, "");
}

const TAGS = new Set(["BUTTON", "H1", "H2", "H3", "TH", "LABEL", "SPAN", "DIV", "TD", "A"]);

/** Find the tooltip text for whatever the pointer is over (looking a few levels up). */
function tipFor(start: Element, root: Element): { el: Element; text: string } | null {
  let el: Element | null = start;
  for (let depth = 0; el && el !== root && depth < 5; depth++, el = el.parentElement) {
    const explicit = el.getAttribute("data-tip");
    if (explicit) return { el, text: explicit };
    if (!TAGS.has(el.tagName)) continue;
    const caption = el.tagName === "LABEL" ? el.querySelector(":scope > .label") : null;
    const own = caption ? caption.textContent ?? "" : el.childElementCount
      ? Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join(" ")
      : el.textContent ?? "";
    const label = norm(own || el.getAttribute("aria-label") || "");
    if (!label || label.length > 44) continue;
    const code = /^(\d{4})\b/.exec(label);
    if (code && ACCOUNT_TIPS[code[1]]) return { el, text: ACCOUNT_TIPS[code[1]] };
    if (G[label]) return { el, text: G[label] };
  }
  return null;
}

export function Tooltips() {
  const [tip, setTip] = useState<{ text: string; x: number; top: number; bottom: number; below: boolean } | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const current = useRef<Element | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const root = document.querySelector(".ac");
    if (!root) return;

    const show = (el: Element, text: string) => {
      const r = el.getBoundingClientRect();
      setTip({ text, x: r.left + r.width / 2, top: r.top, bottom: r.bottom, below: r.top < 110 });
      if (current.current !== el) current.current = el;
    };
    const hide = () => {
      window.clearTimeout(timer.current);
      current.current = null;
      setTip(null);
    };
    const over = (e: Event) => {
      const t = e.target as Element | null;
      if (!t || !root.contains(t)) return;
      const hit = tipFor(t, root);
      if (!hit) return hide();
      if (current.current === hit.el) return;
      window.clearTimeout(timer.current);
      current.current = hit.el;
      timer.current = window.setTimeout(() => show(hit.el, hit.text), e.type === "focusin" ? 0 : 350);
    };
    const out = (e: Event) => {
      const rel = (e as MouseEvent).relatedTarget as Element | null;
      if (rel && current.current && current.current.contains(rel)) return;
      hide();
    };
    root.addEventListener("pointerover", over);
    root.addEventListener("pointerout", out);
    root.addEventListener("focusin", over);
    root.addEventListener("focusout", hide);
    root.addEventListener("pointerdown", hide);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("keydown", hide);
    return () => {
      window.clearTimeout(timer.current);
      root.removeEventListener("pointerover", over);
      root.removeEventListener("pointerout", out);
      root.removeEventListener("focusin", over);
      root.removeEventListener("focusout", hide);
      root.removeEventListener("pointerdown", hide);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("keydown", hide);
    };
  }, []);

  if (!tip) return null;
  const w = 280;
  const left = Math.min(Math.max(tip.x - w / 2, 8), (typeof window === "undefined" ? 800 : window.innerWidth) - w - 8);
  return (
    <div
      ref={bubble}
      role="tooltip"
      className="ac-tip"
      style={{ left, width: w, ...(tip.below ? { top: tip.bottom + 8 } : { bottom: (typeof window === "undefined" ? 0 : window.innerHeight) - tip.top + 8 }) }}
    >
      {tip.text}
    </div>
  );
}
