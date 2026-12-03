import {
  formatKinWhen,
  KIN_TEXT_LOCALE,
  kinRateShown,
  type KinDocFile,
  type KinIssueResult,
  type KinListDefinition,
  type KinMakeReceiptInput,
  type KinMoney,
  type KinMakeReceiptResult,
  type KinOrgId,
  type KinPayment,
  type KinReceipt,
  type KinRecipe,
  type KinRecordDetail,
  type KinRecordKey,
  type KinShell,
} from "@t3tools/contracts";

import { kinBilledName } from "./kinBillTo.ts";
import { kinSectionNamed } from "./kinShell.ts";
import { kinWorkDayOfTime, kinWorkDueLabel, type KinWorkNames } from "./kinWork.ts";
import {
  kinDraftShowsNoBalance,
  kinInvoiceBankText,
  kinMoneyDraft,
  kinMoneyText,
  kinPaymentCheck,
  type KinPaymentDraft,
  kinParseMoney,
  kinPaymentSourceText,
  kinRecordName,
  kinSuggestion,
} from "./kinLists.ts";
import { kinRecordOwes } from "./kinOwes.ts";

/**
 * Invoices and receipts as the owner reads and handles them: an invoice's own number, what came
 * in against it and the receipt for each payment, the documents made for it, and Money's receipts.
 */

/**
 * The line a confirmation before issuing or sending money shows: "Total ₹1,18,000 to Lumen Grove."
 * A draft with no amount yet says only who it is to, never "0".
 */
export function kinConfirmTotal(
  amount: KinMoney | null | undefined,
  client: string | null | undefined,
): string | null {
  const total = amount == null || amount.minor === 0 ? null : kinMoneyText(amount);
  const to = client == null || client.trim() === "" ? null : client.trim();
  if (total === null) return to === null ? null : `To ${to}.`;
  return to === null ? `Total ${total}.` : `Total ${total} to ${to}.`;
}

const TEMPLATE_DOCUMENT: Readonly<Record<string, string>> = {
  invoices: "invoice",
  credit_notes: "credit note",
  quotes: "quote",
  receipts: "receipt",
};

export const KIN_INVOICES = {
  loadFailed: "Couldn't load invoices",
  number: "Invoice number",
  sentTo: (to: string, day: string) =>
    `Sent to ${to} ${/^(today|yesterday)$/.test(day) ? day : `on ${day}`}`,
  draft: "Draft",
  void: "Void",
  voidNote: "Kept with its number so the series stays complete. It counts for nothing.",
  total: "Total",
  received: "Received",
  credited: "Credited",
  tdsDeducted: "Tax withheld",
  balance: "Balance due",
  paidInFull: "Paid in full",
  creditOfferLine: (amount: string, day: string) => `Apply ${amount} credit from ${day}?`,
  applyCredit: "Apply",
  applyCreditTitle: (amount: string, day: string, invoice: string) =>
    `Set the ${amount} credit from ${day} against ${invoice}?`,
  applyCreditDetail: (owedAfter: string) => `${owedAfter} stays owed.`,
  unapply: "Un-apply",
  unapplyTitle: (amount: string) => `Un-apply the ${amount} credit?`,
  unapplyDetail: (client: string | null) =>
    client === null
      ? "It goes back to the client's credit."
      : `It goes back to ${client}'s credit.`,
  splitFrom: (bankKey: string) => `From ${bankKey} with other invoices`,
  undo: "Undo",
  undoSplitTitle: (bankKey: string) => `Undo everything ${bankKey} paid?`,
  undoSplitDetail: (bankKey: string) =>
    `Each invoice owes again, its credit goes, and ${bankKey} is Unexplained again.`,
  creditNoteRow: (number: string) => `Credit note ${number}`,
  creditNoteButton: "Credit note",
  documents: "Documents",
  noDocuments: "No PDF made yet.",
  makeInvoice: "Make invoice",
  template: "Template",
  preview: "Preview",
  previewing: "Making a preview…",
  previewFailed: "Avalon Flow couldn't make the preview.",
  file: "File it",
  /** Names the document made, which Docs holds and this entry lists under Documents. */
  filed: (documents: ReadonlyArray<{ readonly key: string }>) =>
    documents.length === 0
      ? "Filed in Docs."
      : `Filed as ${documents.map((doc) => doc.key).join(", ")} in Docs. This entry lists it under Documents.`,
  openFiled: (key: string) => `Open ${key}`,
  payAfterIssue: "A draft isn't owed yet. Issue it to give it its number, then record payments.",
  /** Names the document in hand: an invoice, a credit note, a quote, a receipt. */
  noTemplate: (list: string) => {
    const doc = TEMPLATE_DOCUMENT[list];
    const title = doc === undefined ? "No template for this list yet" : `No ${doc} template yet`;
    const detail = "Ask an agent to set one up.";
    return { title, detail, line: `${title}. ${detail}` };
  },
  issue: "Issue",
  issueTitle: "Issue this invoice?",
  issueDetail: (prefix: string | null) =>
    prefix === null
      ? "It gets the next number in its series, for good, and counts as owed."
      : `It gets the next ${prefix} number, for good, and counts as owed.`,
  issueNumber: (number: string) =>
    `It will be ${number}. The number is given when you issue, so if another invoice is issued first, this one gets the one after.`,
  missingClient: (client: string) =>
    `${client} has no GSTIN or state yet, so Avalon Flow can't tell which GST applies. Add one, then make the invoice.`,
  editClient: (client: string) => `Edit ${client}`,
  readingNumber: "Checking the next number…",
  issued: (number: string | null) => (number === null ? "Issued." : `Issued as ${number}.`),
  issuedProblems: "The number stands, but Avalon Flow couldn't make its PDF again:",
  voidAction: "Void",
  voidTitle: "Void this invoice?",
  voidDetail: "It stays in the list with its number and stops counting as owed. You can undo this.",
  unvoid: "Undo void",
  payments: "Payments",
  noPayments: "No payments yet.",
  receivedAs: (received: string, rate: string) => `${received} received, a rate of ${rate}`,
  takenBack: "Taken back",
  /** A payment from the client's credit, un-applied: the money is the client's credit again. */
  unappliedBack: "Un-applied, back in credit",
  makeReceipt: "Make receipt",
  makePdf: "Make its PDF",
  openPdf: "Open PDF",
  receiptMade: (number: string | null) =>
    number === null ? "Receipt made." : `Receipt ${number} made.`,
  receiptSet: (number: string | null, invoice: string) =>
    `${number === null ? "The receipt" : `Receipt ${number}`} is set against ${invoice}.`,
  receiptProblems: "The receipt and its number stand, but Avalon Flow couldn't make its PDF:",
  amountTitle: "Change an issued invoice?",
  amountDetail: (
    number: string,
    was: string,
    next: string,
    sent: boolean,
    shell?: KinShell | null,
  ) =>
    sent
      ? `${number} was issued and sent for ${was}. Change its total to ${next}? ${kinSectionNamed(shell, "Your client's copy still says")} ${was}. The change is kept in its history with your name.`
      : `${number} was issued for ${was}. Change its total to ${next}? Its number stays, and the change is kept in its history with your name.`,
  noAmount: "no amount",
  amountConfirm: "Change total",
};

export const KIN_RECEIPTS = {
  title: "Receipts",
  empty: "A receipt is the note you give a client for money received. None yet.",
  loadFailed: "Couldn't load receipts",
  advance: "Advance",
  against: (invoice: string) => `Set against ${invoice}`,
  unapplied: "Not set against an invoice yet",
  void: "Void",
  newReceipt: "New receipt",
  newDetail: "For money received before an invoice, such as an advance.",
  party: "Received from",
  noClient: "No client",
  amount: "Amount",
  day: "Received on",
  towards: "What it is for",
  mode: "How it was paid",
  noMode: "Not said",
  reference: "Payment reference",
  referencePlaceholder: "UTR or cheque number",
  save: "Make receipt",
  setAgainst: "Set against invoice",
  setAgainstDetail: "It is recorded as a payment on the invoice you pick.",
  noInvoices: "This client has no open invoice to set it against.",
  pickInvoice: "Pick an invoice",
};

/** The host's receipt modes; it refuses any other. */
const KIN_RECEIPT_MODES = [
  { value: "bank transfer", label: "Bank transfer" },
  { value: "upi", label: "UPI" },
  { value: "cheque", label: "Cheque" },
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "other", label: "Other" },
] as const;

/** India's form, UPI and a UTR, unless another country is chosen; no country was India's form before. */
const inIndia = (country: string | null | undefined) => country == null || country === "IN";
export const kinReceiptModes = (country: string | null | undefined) =>
  inIndia(country) ? KIN_RECEIPT_MODES : KIN_RECEIPT_MODES.filter((one) => one.value !== "upi");
export const kinReceiptReferencePlaceholder = (country: string | null | undefined) =>
  inIndia(country) ? KIN_RECEIPTS.referencePlaceholder : KIN_RECEIPTS.reference;

export const kinReceiptModeLabel = (mode: string) =>
  KIN_RECEIPT_MODES.find((one) => one.value === mode)?.label ?? KIN_RECEIPTS.noMode;

/** An invoice number at the start of a title: `QST/2026-27/008 · Website build`. */
const NUMBER_FIRST = /^([A-Z][A-Z0-9-]*(?:\/[A-Z0-9-]+)+)\s*(?:[·•|:–—]|-\s)\s*(.+)$/;

/**
 * An invoice's own number and the rest of its title, so the number is the heading and is never
 * shown twice: from its `number` field, else the number its title starts with.
 */
export function kinInvoiceTitle(
  title: string,
  numberField: string | null,
): { readonly number: string | null; readonly description: string | null } {
  const trimmed = title.trim();
  const field = numberField?.trim() || null;
  const found = NUMBER_FIRST.exec(trimmed);
  if (field !== null) {
    if (trimmed === field) return { number: field, description: null };
    if (found !== null && found[1] === field) return { number: field, description: found[2]! };
    return { number: field, description: trimmed };
  }
  return found === null
    ? { number: null, description: trimmed }
    : { number: found[1]!, description: found[2]! };
}

export const KIN_CREDIT_NOTES_LIST = "credit_notes" as const;

export const KIN_CREDIT_NOTES = {
  title: "Credit note",
  amount: "Amount",
  reason: "Reason",
  saveDraft: "Save draft",
  amountProblem: "Enter an amount above zero.",
  currencyProblem: (currency: string) => `Enter the amount in ${currency}.`,
  amountOver: (owed: string) => `That's more than the ${owed} still owed.`,
  reasonProblem: "Add the reason for this credit note.",
  states: {
    draft: "Draft",
    issued: "Issued",
    void: "Void",
  },
  takesOff: (amount: string, invoice: string) => `Takes ${amount} off ${invoice}`,
  issue: "Issue",
  issueTitle: (number: string) => `Issue ${number}?`,
  issueDetail: (amount: string, client: string | null, invoice: string) =>
    client === null
      ? `It takes ${amount} off what is owed on ${invoice}.`
      : `It takes ${amount} off what ${client} owes on ${invoice}.`,
  voidAction: "Void",
  voidTitle: (number: string) => `Void ${number}?`,
  voidDetail: (invoice: string, amount: string) =>
    `${invoice} owes the ${amount} again. Its number is kept.`,
  voidDraftDetail: "It stays in the list as void and takes nothing off the invoice.",
};

/** "4 Nov" for a `YYYY-MM-DD` day, invariant to device time zone and locale. */
const creditDay = (day: string) =>
  formatKinWhen(Date.parse(`${day}T12:00:00Z`), "date", { zone: "UTC", locale: KIN_TEXT_LOCALE });

export const kinIsCreditNote = (item: Pick<KinRecordDetail, "list">) =>
  item.list === KIN_CREDIT_NOTES_LIST;

export type KinCreditNoteState = "draft" | "issued" | "void";

export interface KinCreditNoteAsk {
  readonly title: string;
  readonly detail: string;
  readonly action: string;
  readonly destructive?: boolean;
}

export interface KinCreditNoteView {
  readonly state: KinCreditNoteState;
  readonly stateLabel: string;
  /** The issued number (`CN/26-27/001`), else null on a draft. */
  readonly number: string | null;
  readonly heading: string;
  /** "Takes $1,200.00 off INV/26-27/012"; null if amount or invoice is missing. */
  readonly takesOff: string | null;
  readonly invoiceKey: KinRecordKey | null;
  readonly invoiceName: string | null;
  readonly amount: string | null;
  readonly client: string | null;
  /** Newest first. */
  readonly documents: ReadonlyArray<{ readonly key: KinRecordKey; readonly title: string }>;
  readonly issueAsk: (nextNumber: string | null) => KinCreditNoteAsk;
  readonly voidAsk: KinCreditNoteAsk;
}

const DOC_KEY = /^D-\d+$/;

const linkedDocuments = (item: Pick<KinRecordDetail, "links">) => {
  const seen = new Set<string>();
  const documents = item.links.flatMap((link) => {
    const ref = link.record;
    if (link.kind !== "record" || ref === undefined || !DOC_KEY.test(ref.key) || seen.has(ref.key))
      return [];
    seen.add(ref.key);
    return [{ key: ref.key as KinRecordKey, title: ref.title }];
  });
  return documents.reverse();
};

/** A credit note as its page shows it: state, what it reduces, and Issue/Void confirms. */
export function kinCreditNoteView(item: KinRecordDetail): KinCreditNoteView {
  const number = numberFieldOf(item)?.trim() || null;
  const state: KinCreditNoteState =
    item.state === "dropped"
      ? "void"
      : item.state === "waiting" || number !== null
        ? "issued"
        : "draft";
  const invoiceField = item.fields?.invoice;
  const invoiceKey =
    typeof invoiceField === "string" && invoiceField.trim() !== ""
      ? (invoiceField.trim() as KinRecordKey)
      : null;
  const invoiceLink =
    invoiceKey === null
      ? null
      : (item.links.find((link) => link.kind === "record" && link.record?.key === invoiceKey) ??
        null);
  const invoiceName = invoiceKey === null ? null : kinRecordName(invoiceKey, invoiceLink?.number);
  const amount =
    item.amount === undefined || item.amount.minor <= 0 ? null : kinMoneyText(item.amount, true);
  const client = kinBilledName(item);
  const takesOff =
    state !== "void" && amount !== null && invoiceName !== null
      ? KIN_CREDIT_NOTES.takesOff(amount, invoiceName)
      : null;
  const label = number ?? item.key;
  return {
    state,
    stateLabel: KIN_CREDIT_NOTES.states[state],
    number,
    heading: number ?? item.title,
    takesOff,
    invoiceKey,
    invoiceName,
    amount,
    client,
    documents: linkedDocuments(item),
    issueAsk: (nextNumber) => ({
      title: KIN_CREDIT_NOTES.issueTitle(nextNumber ?? item.key),
      detail:
        amount !== null && invoiceName !== null
          ? KIN_CREDIT_NOTES.issueDetail(amount, client, invoiceName)
          : KIN_INVOICES.issueDetail(null),
      action: KIN_CREDIT_NOTES.issue,
    }),
    voidAsk: {
      title: KIN_CREDIT_NOTES.voidTitle(label),
      detail:
        state === "issued" && amount !== null && invoiceName !== null
          ? KIN_CREDIT_NOTES.voidDetail(invoiceName, amount)
          : KIN_CREDIT_NOTES.voidDraftDetail,
      action: KIN_CREDIT_NOTES.voidAction,
      destructive: true,
    },
  };
}

/** What the owner may do on a credit note now, by its state and device permission. */
export function kinCreditNoteActions(
  view: Pick<KinCreditNoteView, "state">,
  allowed: { readonly issue: boolean; readonly render: boolean },
) {
  return {
    issue: allowed.issue && view.state === "draft",
    void: allowed.issue && view.state !== "void",
    makePdf: allowed.render && view.state !== "void",
  };
}

/** Validates the invoice page's small credit-note form before drafting. */
export function kinCreditNoteDraftCheck(
  amountText: string,
  reasonText: string,
  owed: KinMoney,
):
  | { readonly ok: true; readonly amount: KinMoney; readonly reason: string }
  | { readonly ok: false; readonly problem: string } {
  const amount = kinParseMoney(amountText, owed.currency);
  if (amount === null || amount.minor <= 0)
    return { ok: false, problem: KIN_CREDIT_NOTES.amountProblem };
  if (amount.currency !== owed.currency)
    return { ok: false, problem: KIN_CREDIT_NOTES.currencyProblem(owed.currency) };
  if (amount.minor > owed.minor)
    return { ok: false, problem: KIN_CREDIT_NOTES.amountOver(kinMoneyText(owed, true)) };
  const reason = reasonText.trim();
  if (reason === "") return { ok: false, problem: KIN_CREDIT_NOTES.reasonProblem };
  return { ok: true, amount, reason };
}

export const kinIsInvoice = (item: Pick<KinRecordDetail, "list">) => item.list === "invoices";

/** The field an issued number is written to; the invoice heading shows it instead. */
export const KIN_INVOICE_NUMBER_FIELD = "number";

const numberFieldOf = (item: Pick<KinRecordDetail, "fields">) => {
  const value = item.fields?.[KIN_INVOICE_NUMBER_FIELD];
  return typeof value === "string" ? value : null;
};

/**
 * The question before an issued invoice's total changes, naming the old and new totals; null on a
 * draft, a void invoice, or when the total stays as it is.
 */
export function kinIssuedAmountQuestion(
  item: Pick<KinRecordDetail, "list" | "state" | "fields" | "amount" | "sent">,
  next: KinMoney | null,
  shell?: KinShell | null,
) {
  const number = numberFieldOf(item)?.trim() ?? "";
  if (!kinIsInvoice(item) || item.state === "dropped" || number === "") return null;
  const was = item.amount;
  if (was === undefined) return null;
  if (next !== null && next.minor === was.minor && next.currency === was.currency) return null;
  return {
    title: KIN_INVOICES.amountTitle,
    message: KIN_INVOICES.amountDetail(
      number,
      kinMoneyText(was, true),
      next === null ? KIN_INVOICES.noAmount : kinMoneyText(next, true),
      (item.sent?.length ?? 0) > 0,
      shell,
    ),
    confirm: KIN_INVOICES.amountConfirm,
  };
}

/** Where a payment's receipt is, and the one tap it takes next. */
export type KinPaymentReceiptView =
  | { readonly _tag: "none" }
  /** Only the number another system gave it, from its note: Kin can make the receipt itself. */
  | { readonly _tag: "noted"; readonly number: string }
  | { readonly _tag: "noPdf"; readonly key: KinRecordKey; readonly number: string | null }
  | { readonly _tag: "ready"; readonly number: string | null; readonly document: KinRecordKey };

export interface KinInvoiceCreditOfferView {
  readonly receipt: KinRecordKey;
  /** "Apply $1,200.00 credit from 4 Nov?" */
  readonly line: string;
  readonly title: string;
  readonly detail: string;
  readonly action: string;
}

export interface KinInvoicePaymentView {
  readonly paymentId: string;
  readonly amount: string;
  /** What reached the bank and at what rate for a cross-currency payment; null otherwise. */
  readonly received: string | null;
  readonly when: string;
  readonly note: string | null;
  readonly voided: boolean;
  /** How a voided payment went: "Taken back", or back into the client's credit; null otherwise. */
  readonly voidedLine: string | null;
  /** TDS the client deducted: it settles the invoice but is no money received. */
  readonly tds: boolean;
  /** Null on a voided payment or a TDS/credit-note line, which get no receipt. */
  readonly receipt: KinPaymentReceiptView | null;
  /** "from the bank statement", "recorded by Rhea"; null from an older host. */
  readonly source: string | null;
  /** A payment applied from a client's credit: offers Un-apply in place of Take back. */
  readonly appliedCredit: {
    readonly key: KinRecordKey;
    readonly title: string;
    readonly detail: string;
    readonly action: string;
  } | null;
  /** One part of a split bank credit: offers Undo in place of Take back. */
  readonly splitCredit: {
    readonly key: KinRecordKey;
    readonly line: string;
    readonly title: string;
    readonly detail: string;
    readonly action: string;
  } | null;
  /** A credit note's reduction: opens the credit note, never TDS or Take back. */
  readonly creditNote: {
    readonly key: KinRecordKey;
    readonly number: string;
    readonly label: string;
  } | null;
}

export interface KinInvoiceView {
  /** An agent's suggestion nobody kept: it gets no number until it is. */
  readonly suggested: boolean;
  /** The heading: its number, else its title. */
  readonly heading: string;
  /** The rest of the title, under the heading. */
  readonly description: string | null;
  readonly number: string | null;
  readonly void: boolean;
  readonly total: string | null;
  readonly received: string | null;
  /** Credit notes issued against this invoice, when there are any. */
  readonly credited: string | null;
  /** TDS the client deducted, when there is any: not part of what was received. */
  readonly tdsDeducted: string | null;
  /** Null where nothing is due: a void invoice, a Draft, a Paid invoice with a balance left. */
  readonly balance: string | null;
  readonly settled: boolean;
  /** Remaining balance on an issued open invoice, for the credit-note form; null otherwise. */
  readonly creditNoteMax: KinMoney | null;
  /** An unapplied credit of this client that fits this invoice, owner level only. */
  readonly creditOffer: KinInvoiceCreditOfferView | null;
  /** "Not recorded as paid. Bank known to 31 Oct." while some of it is owed; else null. */
  readonly bank: string | null;
  readonly payments: ReadonlyArray<KinInvoicePaymentView>;
  /** Newest first. */
  readonly documents: ReadonlyArray<{ readonly key: KinRecordKey; readonly title: string }>;
  /** The series prefix the next number comes from, for Issue's confirmation. */
  readonly prefix: string | null;
  /** Issue's confirmation line with the total and the client, from `kinConfirmTotal`. */
  readonly issueTotal: string | null;
  /** "Sent to ana@client.com on 15 Nov", newest first. */
  readonly sent: ReadonlyArray<string>;
}

const receiptOf = (payment: KinPayment): KinPaymentReceiptView => {
  const receipt = payment.receipt;
  if (receipt === undefined || receipt === null) return { _tag: "none" };
  if (receipt.key === null)
    return receipt.number === null ? { _tag: "none" } : { _tag: "noted", number: receipt.number };
  if (receipt.document === null)
    return { _tag: "noPdf", key: receipt.key as KinRecordKey, number: receipt.number };
  return { _tag: "ready", number: receipt.number, document: receipt.document as KinRecordKey };
};

/** An invoice as its page shows it. */
export function kinInvoiceView(
  item: KinRecordDetail,
  def: KinListDefinition | null,
  now: Date,
  names: Pick<KinWorkNames, "people" | "agents"> = { people: new Map(), agents: new Map() },
): KinInvoiceView {
  const { number, description } = kinInvoiceTitle(item.title, numberFieldOf(item));
  const isVoid = item.state === "dropped";
  const owesNothing = isVoid || kinDraftShowsNoBalance(item);
  // Older servers send no `received`: then everything that settled it came in.
  const received =
    item.received ??
    (item.amount === undefined || item.balance === undefined
      ? null
      : { minor: item.amount.minor - item.balance.minor, currency: item.amount.currency });
  const tds =
    item.tdsDeducted !== undefined && item.tdsDeducted.minor > 0 ? item.tdsDeducted : null;
  const credited = item.credited !== undefined && item.credited.minor > 0 ? item.credited : null;
  // A balance left on what owes nothing (a Draft, a Paid invoice) is not due; the raw one stays.
  const balance =
    owesNothing || item.balance === undefined || (item.balance.minor > 0 && !kinRecordOwes(item))
      ? null
      : kinMoneyText(item.balance, true);
  const suggested = kinSuggestion(item);
  const clientName = kinBilledName(item);
  const invoiceName = kinRecordName(item.key, number);
  const creditOffer: KinInvoiceCreditOfferView | null =
    isVoid || item.creditOffer === undefined || item.balance === undefined
      ? null
      : (() => {
          const amount = kinMoneyText(item.creditOffer.amount, true);
          const day = creditDay(item.creditOffer.receivedOn);
          const staysOwed = kinMoneyText(
            {
              minor: Math.max(0, item.balance.minor - item.creditOffer.amount.minor),
              currency: item.creditOffer.amount.currency,
            },
            true,
          );
          return {
            receipt: item.creditOffer.receipt,
            line: KIN_INVOICES.creditOfferLine(amount, day),
            title: KIN_INVOICES.applyCreditTitle(amount, day, invoiceName),
            detail: KIN_INVOICES.applyCreditDetail(staysOwed),
            action: KIN_INVOICES.applyCredit,
          };
        })();
  const creditNoteMax =
    !isVoid &&
    !suggested &&
    number !== null &&
    item.state === "waiting" &&
    item.balance !== undefined &&
    item.balance.minor > 0
      ? item.balance
      : null;
  return {
    suggested,
    heading: number ?? item.title,
    description: number === null ? null : description,
    number,
    void: isVoid,
    total: item.amount === undefined ? null : kinMoneyText(item.amount, true),
    // With no due figure beside it, nothing received is no row at all.
    received:
      received === null || owesNothing || (balance === null && received.minor === 0)
        ? null
        : kinMoneyText(received, true),
    credited: credited === null || owesNothing ? null : kinMoneyText(credited, true),
    tdsDeducted: tds === null ? null : kinMoneyText(tds, true),
    balance,
    settled: item.balance?.minor === 0,
    creditNoteMax,
    creditOffer,
    bank: isVoid ? null : kinInvoiceBankText(item, now),
    payments: (item.payments ?? []).map((payment) => {
      const withheld = payment.withheld === true;
      const creditNote =
        payment.creditNote === undefined
          ? null
          : {
              key: payment.creditNote.key as KinRecordKey,
              number: payment.creditNote.number,
              label: KIN_INVOICES.creditNoteRow(payment.creditNote.number),
            };
      const receipt = payment.voidedAt !== null || withheld ? null : receiptOf(payment);
      const amount = kinMoneyText(payment.amount, true);
      const note = payment.note.trim();
      const shown =
        (receipt !== null && "number" in receipt && receipt.number === note) ||
        (creditNote !== null && creditNote.number === note);
      return {
        paymentId: payment.paymentId,
        amount,
        received:
          payment.received !== undefined && payment.rate !== undefined
            ? KIN_INVOICES.receivedAs(
                kinMoneyText(payment.received, true),
                kinRateShown(payment.rate),
              )
            : null,
        when: kinWorkDueLabel(payment.paidOn, now),
        note: note === "" || shown ? null : note,
        voided: payment.voidedAt !== null,
        voidedLine:
          payment.voidedAt === null
            ? null
            : payment.fromCredit === true
              ? KIN_INVOICES.unappliedBack
              : KIN_INVOICES.takenBack,
        tds: withheld && creditNote === null,
        receipt,
        source: kinPaymentSourceText(payment.source, names),
        appliedCredit:
          payment.appliedCredit === undefined
            ? null
            : {
                key: payment.appliedCredit as KinRecordKey,
                title: KIN_INVOICES.unapplyTitle(amount),
                detail: KIN_INVOICES.unapplyDetail(clientName),
                action: KIN_INVOICES.unapply,
              },
        splitCredit:
          payment.splitCredit === undefined
            ? null
            : {
                key: payment.splitCredit as KinRecordKey,
                line: KIN_INVOICES.splitFrom(payment.splitCredit),
                title: KIN_INVOICES.undoSplitTitle(payment.splitCredit),
                detail: KIN_INVOICES.undoSplitDetail(payment.splitCredit),
                action: KIN_INVOICES.undo,
              },
        creditNote,
      };
    }),
    documents: linkedDocuments(item),
    prefix: def?.numbering?.prefix ?? null,
    issueTotal: kinConfirmTotal(item.amount, clientName),
    sent: (item.sent ?? []).map((mail) =>
      KIN_INVOICES.sentTo(
        mail.to.join(", "),
        kinWorkDayOfTime(mail.at, now) ?? mail.at.slice(0, 10),
      ),
    ),
  };
}

/** What the owner may do on an invoice now, by its state and what this device is allowed. */
export function kinInvoiceActions(
  view: Pick<KinInvoiceView, "void" | "number"> & {
    readonly suggested?: boolean;
    readonly settled?: boolean;
    readonly creditNoteMax?: KinMoney | null;
  },
  def: Pick<KinListDefinition, "numbering" | "states"> | null,
  allowed: {
    readonly render: boolean;
    readonly issue: boolean;
    readonly receipt: boolean;
    readonly creditNote?: boolean;
  },
) {
  const numbered = def?.numbering !== undefined;
  return {
    make: allowed.render && !view.void,
    issue: allowed.issue && numbered && !view.void && view.number === null && !view.suggested,
    void: allowed.issue && numbered && !view.void && def?.states.includes("dropped") === true,
    unvoid: allowed.issue && view.void,
    receipt: allowed.receipt && !view.void && view.suggested !== true,
    creditNote:
      allowed.creditNote === true &&
      (view.creditNoteMax !== undefined
        ? view.creditNoteMax !== null
        : !view.void && view.number !== null && view.suggested !== true && view.settled !== true),
  };
}

/**
 * When Make invoice failed for a detail the invoice's client is missing, which client to open:
 * the server says so in its reason, and the client is the invoice's own.
 */
export const kinInvoiceMissingClient = (
  problem: string | null,
  party: { readonly key: string; readonly title: string } | null | undefined,
) =>
  problem !== null && party != null && /the client has no place of supply/.test(problem)
    ? { key: party.key as KinRecordKey, name: party.title }
    : null;

/**
 * Why an invoice takes no payment yet: a draft of a numbered list isn't owed until it is issued,
 * and the host refuses a payment on one. Null when it can be paid.
 */
export function kinInvoiceDraftNote(
  item: Pick<KinRecordDetail, "state">,
  view: Pick<KinInvoiceView, "number" | "void"> | null,
  def: Pick<KinListDefinition, "numbering"> | null,
): string | null {
  if (view === null || view.void || view.number !== null || def?.numbering === undefined)
    return null;
  return item.state === "open" ? KIN_INVOICES.payAfterIssue : null;
}

/** An invoice's empty file slot shows the latest PDF Kin made for it, which lives in Docs. */
export function kinInvoiceFileDoc(
  field: { readonly key: string; readonly files: ReadonlyArray<unknown> },
  invoice: Pick<KinInvoiceView, "documents"> | null,
) {
  if (invoice === null || field.key !== "file" || field.files.length > 0) return null;
  return invoice.documents[0] ?? null;
}

/** The words of an invoice's own page: one main button, the rest under More. */
export const KIN_INVOICE_PAGE = {
  due: "due",
  dueLine: (due: string, late: boolean) => (late ? `Overdue · was due ${due}` : `Due ${due}`),
  receivedOf: (received: string, total: string) => `${received} received of ${total}`,
  more: "More",
  recordPayment: "Record payment",
  issue: "Issue invoice",
  issueLine: (prefix: string | null) =>
    prefix === null
      ? "Issuing gives it the next number in its series and makes it owed. Nothing is sent."
      : `Issuing gives it the next ${prefix} number and makes it owed. Nothing is sent.`,
  details: "Details",
  detailsLine: "Dates, client, files and who can see it",
  earlierPayments: (count: number) => `Earlier payments · ${count.toLocaleString()}`,
  hideEarlier: "Hide earlier payments",
  earlierHistory: (count: number) => `Earlier · ${count.toLocaleString()}`,
  hideHistory: "Hide earlier",
  recordReceived: (amount: string) => `Record ${amount} received`,
  payNoteFull: "The full balance. Change it for a part payment.",
  tdsNone: "None",
} as const;

/** Payments an invoice shows before "Earlier payments": the newest, which the host sends first. */
const KIN_INVOICE_PAYMENTS_SHOWN = 3;

/**
 * An invoice's page head: named by what it is for, with its number in one quiet line beside the
 * client, so the number never stands in for the title.
 */
export function kinInvoiceHead(
  invoice: Pick<KinInvoiceView, "heading" | "description" | "number">,
  client: string | null,
): { readonly title: string; readonly quiet: string | null } {
  const named = invoice.number !== null && invoice.description !== null;
  const parts = [named ? invoice.number : null, client].filter(
    (part): part is string => part !== null && part !== "",
  );
  return {
    title: named ? invoice.description! : invoice.heading,
    quiet: parts.length === 0 ? null : parts.join(" · "),
  };
}

/**
 * The figure an issued invoice leads with: what is still due, as the host sends it, with what came
 * in of the total beneath. Null on a draft, a void or a settled invoice, which lead with the total.
 */
export function kinInvoiceDue(
  item: Pick<KinRecordDetail, "received" | "amount" | "balance">,
  invoice: Pick<KinInvoiceView, "number" | "void" | "balance" | "settled" | "received" | "total">,
): { readonly figure: string; readonly line: string | null } | null {
  if (invoice.number === null || invoice.void || invoice.settled || invoice.balance === null)
    return null;
  const came =
    item.received !== undefined
      ? item.received.minor > 0
      : item.amount !== undefined &&
        item.balance !== undefined &&
        item.amount.minor > item.balance.minor;
  return {
    figure: invoice.balance,
    line:
      came && invoice.received !== null && invoice.total !== null
        ? KIN_INVOICE_PAGE.receivedOf(invoice.received, invoice.total)
        : null,
  };
}

const newestFold = <P>(
  items: ReadonlyArray<P>,
  open: boolean,
  words: { readonly earlier: (count: number) => string; readonly hide: string },
) => {
  const folds = items.length > KIN_INVOICE_PAYMENTS_SHOWN;
  return {
    shown: folds && !open ? items.slice(0, KIN_INVOICE_PAYMENTS_SHOWN) : items,
    earlier: folds && !open ? words.earlier(items.length - KIN_INVOICE_PAYMENTS_SHOWN) : null,
    hide: folds && open ? words.hide : null,
  };
};

/**
 * Which payments the page draws: the newest three, then one "Earlier payments · N" row that
 * opens the rest in place and closes from "Hide earlier payments".
 */
export const kinInvoicePaymentsFold = <P>(
  payments: ReadonlyArray<P>,
  open: boolean,
): {
  readonly shown: ReadonlyArray<P>;
  readonly earlier: string | null;
  readonly hide: string | null;
} =>
  newestFold(payments, open, {
    earlier: KIN_INVOICE_PAGE.earlierPayments,
    hide: KIN_INVOICE_PAGE.hideEarlier,
  });

/** An invoice's history, newest first, folds the same way: three, then "Earlier · N". */
export const kinInvoiceHistoryFold = <L>(
  lines: ReadonlyArray<L>,
  open: boolean,
): {
  readonly shown: ReadonlyArray<L>;
  readonly earlier: string | null;
  readonly hide: string | null;
} =>
  newestFold(lines, open, {
    earlier: KIN_INVOICE_PAGE.earlierHistory,
    hide: KIN_INVOICE_PAGE.hideHistory,
  });

/** Record payment starts at what is still owed; a part payment is typed over it. */
export const kinPaymentStart = (left: KinMoney, today: string): KinPaymentDraft => ({
  amount: kinMoneyDraft(left, left.currency),
  paidOn: today,
  note: "",
  tds: "",
});

/** Record payment's button names the amount typed ("Record ₹27,200.00 received") once it reads. */
export function kinPaymentSaveLabel(draft: KinPaymentDraft, left: KinMoney): string {
  const checked = kinPaymentCheck(draft, left);
  return checked.ok && checked.amount.minor > 0
    ? KIN_INVOICE_PAGE.recordReceived(kinMoneyText(checked.amount, true))
    : KIN_INVOICE_PAGE.recordPayment;
}

/** The templates that make documents for `list`. */
export const kinTemplatesFor = (recipes: ReadonlyArray<KinRecipe>, list: string) =>
  recipes.filter((recipe) => recipe.list === list);

// Receipts

export interface KinReceiptView {
  readonly key: KinRecordKey;
  /** Its number, else its key while it has none. */
  readonly heading: string;
  readonly amount: string | null;
  readonly when: string | null;
  readonly from: string | null;
  readonly towards: string | null;
  readonly void: boolean;
  readonly advance: boolean;
  /** "Set against INV/26-27/012" (its key while unnumbered), or that an advance isn't set against one yet; null otherwise. */
  readonly applied: string | null;
  readonly invoice: KinRecordKey | null;
  /** An advance not yet set against an invoice: the owner can. */
  /** Only an advance from a client: Kin sets one only against that client's own invoice. */
  readonly settable: { readonly party: KinRecordKey } | null;
  readonly document: KinRecordKey | null;
}

export function kinReceiptView(receipt: KinReceipt, now: Date): KinReceiptView {
  const isVoid = receipt.state === "dropped";
  const unapplied = receipt.advance && receipt.invoice === null && !isVoid;
  const towards = receipt.towards?.trim() || null;
  const against = receipt.invoiceNumber ?? receipt.invoice;
  return {
    key: receipt.key,
    heading: receipt.number ?? receipt.key,
    amount: receipt.amount === null ? null : kinMoneyText(receipt.amount, true),
    when: receipt.receivedOn === null ? null : kinWorkDueLabel(receipt.receivedOn, now),
    from: receipt.receivedFrom?.title ?? null,
    // "Invoice INV-6" says no more than "Set against INV-6" beside it.
    towards:
      towards === `Invoice ${receipt.invoice}` || towards === `Invoice ${against}` ? null : towards,
    void: isVoid,
    advance: receipt.advance,
    applied:
      against !== null ? KIN_RECEIPTS.against(against) : unapplied ? KIN_RECEIPTS.unapplied : null,
    invoice: receipt.invoice,
    settable:
      unapplied && receipt.receivedFrom !== null
        ? { party: receipt.receivedFrom.key as KinRecordKey }
        : null,
    document: (receipt.document?.key as KinRecordKey | undefined) ?? null,
  };
}

export interface KinAdvanceDraft {
  readonly party: KinRecordKey | null;
  readonly amount: string;
  /** `YYYY-MM-DD`. */
  readonly receivedOn: string;
  readonly towards: string;
  readonly mode: string;
  readonly reference: string;
}

export const kinAdvanceDraft = (today: string): KinAdvanceDraft => ({
  party: null,
  amount: "",
  receivedOn: today,
  towards: "",
  mode: "",
  reference: "",
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const optional = (key: "towards" | "mode" | "reference", text: string, max: number) => {
  const value = text.trim().replace(/\s+/g, " ");
  return value === "" ? {} : { [key]: value.slice(0, max) };
};

/** A new advance's receipt as the host takes it, or why it can't be made yet. */
export function kinAdvanceInput(
  orgId: KinOrgId,
  draft: KinAdvanceDraft,
  currency: string,
  clientRequestId: string,
):
  | { readonly ok: true; readonly input: KinMakeReceiptInput }
  | { readonly ok: false; readonly problem: string } {
  const amount = kinParseMoney(draft.amount, currency);
  if (amount === null) return { ok: false, problem: "Enter the amount received, like 25,000." };
  if (!DAY.test(draft.receivedOn)) return { ok: false, problem: "Pick the day it was received." };
  return {
    ok: true,
    input: {
      orgId,
      advance: {
        ...(draft.party === null ? {} : { client: draft.party }),
        amount,
        receivedOn: draft.receivedOn,
      },
      ...optional("towards", draft.towards, 300),
      ...optional("mode", draft.mode, 40),
      ...optional("reference", draft.reference, 120),
      clientRequestId,
    },
  };
}

/** A preview's file, sent as base64, as bytes a client can show or save. */
export function kinBase64Bytes(base64: string): Uint8Array {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** A made file's one line: "PDF · 2 pages · QST/2026-27/008", or "Draft" before its number. */
export function kinDocFileLine(file: KinDocFile): string {
  const kind =
    file.mimeType === "application/pdf"
      ? "PDF"
      : (file.name.split(".").at(-1) ?? "File").toUpperCase();
  return [
    kind,
    file.pages === null ? null : file.pages === 1 ? "1 page" : `${file.pages} pages`,
    file.draft ? "Draft" : file.number,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

const withProblems = (first: string, lead: string, problems: ReadonlyArray<string>) =>
  problems.length === 0 ? first : `${first} ${lead} ${problems.join(" ")}`;

/** What Issue did, in a line: the number it got, and any PDF it couldn't make again. */
export const kinIssueNotice = (result: Pick<KinIssueResult, "number" | "problems">) =>
  withProblems(KIN_INVOICES.issued(result.number), KIN_INVOICES.issuedProblems, result.problems);

/** What Make receipt did, in a line: its number, and why its PDF couldn't be made if it wasn't. */
export const kinReceiptNotice = (result: KinMakeReceiptResult) =>
  withProblems(
    result.receipt.advance && result.receipt.invoice !== null
      ? KIN_INVOICES.receiptSet(
          result.receipt.number,
          result.receipt.invoiceNumber ?? result.receipt.invoice,
        )
      : KIN_INVOICES.receiptMade(result.receipt.number),
    KIN_INVOICES.receiptProblems,
    result.problems,
  );
