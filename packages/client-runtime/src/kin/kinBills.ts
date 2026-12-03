// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import {
  KIN_BILL_BATCH_CARD,
  KinBillBatchCard,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  formatKinMoney,
  formatKinWhen,
  kinCurrency,
  kinWhenFormat,
  parseKinMoney,
  type KinAttachment,
  type KinBillBatchSummary,
  type KinBillRead,
  type KinBillRow,
  type KinBillState,
  type KinBillsAddResult,
  type KinBillsKeepReadResult,
  type KinBillsListResult,
  type KinFileRef,
  type KinOrgId,
  type KinRecordKey,
  type KinSignedMoney,
  type KinWidget,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import { kinCategoryLabel, kinListSend, kinMoneyText } from "./kinLists.ts";
import { createKinPagedList, mapPage, type KinPagedListState } from "./kinWorkList.ts";

/**
 * Bills added in bulk, as both apps show them: the words, what each bill offers by its state, the
 * files an add takes, and the upload-then-add steps. The host reads, records and decides; this
 * only says it.
 */

export const KIN_BILLS = {
  add: "Scan bills",
  addDetail: "Photos or PDFs; Avalon Flow reads each one",
  title: "Scan bills",
  hint: "Each bill Avalon Flow reads becomes a suggested expense with its file. Nothing counts in Money until you keep it.",
  drop: "Drop photos or PDFs of bills here, or",
  choose: "choose them",
  /** The file picker's own name, and the list of what was chosen. */
  pick: "Photos or PDFs of bills",
  chosen: "Chosen bills",
  photoLibrary: "Photo library",
  files: "Files",
  takePhoto: "Take photo",
  cameraRefused:
    "Avalon Flow can't use the camera. Allow it in Settings to take a photo of a bill.",
  addN: (count: number) => (count === 1 ? "Scan 1 bill" : `Scan ${count} bills`),
  remove: "Remove",
  uploading: (done: number, total: number) => `Uploading ${done} of ${total}`,
  adding: "Adding…",
  notABill: "Only photos and PDFs are read as bills.",
  tooMany: `Up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} bills at a time.`,
  uploadFailed: "Couldn't upload this one.",
  noneUploaded: "None of them uploaded: what went wrong is beside each one.",
  upload: {
    waiting: "Ready",
    uploading: "Uploading…",
    uploaded: "Uploaded",
    added: "Added",
    already: "Already added before",
  },
  notAdded: (reason: string) =>
    reason.trim() === "" ? "Not added." : `Not added: ${reason.trim()}`,
  review: "Review",
  /** On Expenses: where bills added in bulk are, once there are any. */
  added: "Bills added",
  /** Money's own page of every scan: photos Kin reads, never money owed. */
  scanned: "Scanned bills",
  /** Below the batches when older ones are still on the host (web). */
  earlier: "Earlier bills",
  needsYou: "Needs you",
  theRest: "Kept, dropped or still reading",
  batchTitle: (addedAt: string, now: Date) =>
    `Bills added on ${kinBillDay(addedAt, now)}, ${timeOfDay.format(new Date(addedAt))}`,
  newest: (addedAt: string, now: Date) => `Newest on ${kinBillDay(addedAt, now)}`,
  state: {
    reading: "Reading…",
    read: "Read",
    kept: "Kept",
    keptToPay: "Kept · to pay",
    dropped: "Dropped",
    unreadable: "Couldn't read this one",
    /** Read cleanly, but its amount or date is the owner's to check. */
    check: "Check this one",
    checkAmount: "Check the amount",
    checkDate: "Check the date",
    /** Every other figure was read; the date was left blank. */
    needsDate: "Needs its date",
    duplicate: (key: string, title: string) => `Looks like ${key} ${title}`.trim(),
  } as const,
  field: {
    vendor: "Who was paid",
    date: "Date",
    amount: "Amount",
    tax: "Tax",
    category: "Category",
    number: "Bill number",
  },
  action: {
    keep: "Keep",
    edit: "Edit",
    drop: "Drop",
    addAnyway: "Add anyway",
    dismiss: "Dismiss",
    byHand: "Enter by hand",
    readAgain: "Read again",
    fix: "Fix and keep",
  },
  /** A bill not read cleanly, its read filled in for the person to finish and keep. */
  fix: {
    title: "Fix and keep",
    hint: "What Avalon Flow read is filled in. Fill in what's missing, and it's kept as an expense.",
    currency: "Currency",
    needed: "Needed",
    /** Each needed figure as the "Still needed" line names it. */
    need: { vendor: "who was paid", date: "date", amount: "amount" },
    keep: "Keep",
    problem: {
      vendor: "Enter who was paid.",
      date: "Enter the date.",
      amount: "Enter the amount.",
      tax: "The tax isn't a valid amount.",
    },
  },
  readUnreadAgain: (count: number) =>
    count === 1 ? "Read the unread one again" : `Read the ${count} unread again`,
  needsDate: "Every other figure was read: fix the date and keep it, or read it again.",
  open: (key: string) => `Open ${key}`,
  alreadyDropped: (name: string) => `${name} was added before, and its expense was dropped.`,
  keepAll: "Keep all that read cleanly",
  loadFailed: "Couldn't load these bills",
  none: {
    title: "No bills scanned yet",
    detail: "Add photos or PDFs of bills. Avalon Flow reads each one and suggests an expense.",
  },
  allDismissed: {
    title: "Nothing left here",
    detail: "Every bill added that day was dismissed.",
  },
  /** Above the batches when a link names one that isn't there. */
  noBatch: "That batch isn't here.",
  gone: {
    title: "These bills aren't here any more",
    detail: "Open Money to see the bills added since.",
  },
  onlyOwner: {
    title: "Bills are for the owners",
    detail: "Only the owner or a co-owner adds and keeps bills.",
  },
  more: "Show more",
  /** The card in Finance's chat; its sentence, totals and needs are the host's own. */
  card: {
    keep: (count: number) =>
      count === 1 ? "Keep 1 that read cleanly" : `Keep all ${count} that read cleanly`,
    more: (count: number) =>
      count === 1 ? "And 1 more in Review." : `And ${count} more in Review.`,
    stale: "These bills changed since this card was drawn: look again.",
  },
  /** What Money's Add › Bills readies in the chat with the agent that reads bills. */
  composer: "Bills to add",
  /** Under that chat's composer: a browser opens no file picker after the chat loads. */
  attachLine: "Attach the bills with the paperclip, then send.",
  /** A company with no live agent: no chat to add bills in. */
  noReader: "There's no agent to add bills with yet.",
  /** Beside a bill's figures when its currency was not printed and Kin took the company's. */
  currencyAssumed: (currency: string) => `No currency printed: read as ${currency}`,
  /** The host's own words on the expense a mailed bill becomes. */
  fromMail: (address: string, date: string) =>
    `Read by Avalon Flow from a mail from ${address}, received ${date}.`,
} as const;

const dayOfYear = kinWhenFormat("dateYear", { zone: "UTC" });
const dayInYear = kinWhenFormat("date");
const dayWithYear = kinWhenFormat("dateYear");
const timeOfDay = kinWhenFormat("time");

/** "24 Nov" this year, "24 Nov 2025" before it, in the reader's own zone. */
function kinBillDay(iso: string, now: Date) {
  const when = new Date(iso);
  return when.getFullYear() === now.getFullYear()
    ? dayInYear.format(when)
    : dayWithYear.format(when);
}

// What an add takes

const extensionOf = (name: string) => name.split(".").at(-1)?.toLowerCase() ?? "";

/** Null for a photo or a PDF, which Kin reads as bills; else why not, before anything uploads. */
export function kinBillFileRefusal(file: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  const mime = file.mimeType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (mime.startsWith("image/") || mime === "application/pdf") return null;
  // A picker can leave the type blank; the name still says what the file is.
  if (mime === "" || mime === "application/octet-stream")
    return ["pdf", "jpg", "jpeg", "png", "gif", "webp", "heic", "heif"].includes(
      extensionOf(file.name),
    )
      ? null
      : KIN_BILLS.notABill;
  return KIN_BILLS.notABill;
}

export const kinBillIsPdf = (file: { readonly name: string; readonly mimeType: string }) =>
  file.mimeType.toLowerCase().startsWith("application/pdf") || extensionOf(file.name) === "pdf";

/** Any file that is not a picture (a PDF, a mailed bill's text) shows as a file, never drawn. */
export const kinBillAsFile = (file: { readonly name: string; readonly mimeType: string }) =>
  kinBillIsPdf(file) || !file.mimeType.toLowerCase().startsWith("image/");

// One bill on the review list

export type KinBillAction =
  | "keep"
  | "edit"
  | "drop"
  | "addAnyway"
  | "dismiss"
  | "openDuplicate"
  | "byHand"
  | "readAgain"
  | "fix"
  | "openExpense";

export type KinBillTone = "muted" | "active" | "attention" | "done";

export interface KinBillField {
  readonly key: keyof typeof KIN_BILLS.field;
  readonly label: string;
  /** Null for a blank the reader left: shown empty, never filled in. */
  readonly value: string | null;
}

export interface KinBillRowView {
  readonly key: string;
  readonly row: KinBillRow;
  /** The original, which a tap opens. */
  readonly file: KinFileRef;
  /** What the list draws: the host's smaller copy when it has one. */
  readonly picture: KinFileRef;
  readonly pdf: boolean;
  /** Any file that is not a picture (a PDF, a mailed bill's text) shows as a file, never drawn. */
  readonly asFile: boolean;
  /** What its taps call it: vendor and amount once read, else its number in the batch. */
  readonly name: string;
  readonly label: string;
  readonly tone: KinBillTone;
  readonly fields: ReadonlyArray<KinBillField>;
  /** "No currency printed: read as INR" beside figures read in a currency Kin assumed. */
  readonly currencyNote: string | null;
  readonly problem: string | null;
  readonly actions: ReadonlyArray<KinBillAction>;
  /** The expense made for it, which Keep, Edit, Drop and its link act on. */
  readonly expense: { readonly key: KinRecordKey; readonly rev: number } | null;
  readonly duplicateOf: KinRecordKey | null;
  /** Why "Keep all" left it, in the host's words, until the list reads again. */
  readonly skipped: string | null;
  /** Who mailed it and when, for a bill that came by mail; never its subject or body. */
  readonly mailLine: string | null;
  readonly accessibilityLabel: string;
}

const TONE: Record<KinBillState, KinBillTone> = {
  reading: "muted",
  read: "active",
  kept: "done",
  dropped: "muted",
  duplicate: "attention",
  unreadable: "attention",
};

/** A printed amount in its own currency, never converted; as printed when it won't read as one. */
function kinBillAmountText(amount: string | undefined, currency: string | undefined) {
  if (amount === undefined || amount.trim() === "") return null;
  if (currency === undefined) return amount.trim();
  const read = parseKinMoney(amount, currency);
  return "money" in read && read.money.currency === currency
    ? kinMoneyText(read.money, true)
    : `${amount.trim()} ${currency}`;
}

// The host's own problem when it has no more to say: the label already says it.
const COULD_NOT_READ = "Avalon Flow could not read this one";
const LEGACY_COULD_NOT_READ = "Kin could not read this one";

const blank = (value: string | undefined) =>
  value === undefined || value.trim() === "" ? null : value.trim();

/** What the reader read off the bill, every field in its place, a blank left empty. */
function kinBillFields(
  read: KinBillRead,
  categoryLabel: (category: string) => string = (category) => kinCategoryLabel(category),
): ReadonlyArray<KinBillField> {
  const category = blank(read.category);
  const day = blank(read.date);
  return [
    { key: "vendor", label: KIN_BILLS.field.vendor, value: blank(read.vendor) },
    {
      key: "date",
      label: KIN_BILLS.field.date,
      value: day === null ? null : dayOfYear.format(new Date(`${day}T00:00:00Z`)),
    },
    {
      key: "amount",
      label: KIN_BILLS.field.amount,
      value: kinBillAmountText(read.amount, read.currency),
    },
    { key: "tax", label: KIN_BILLS.field.tax, value: kinBillAmountText(read.tax, read.currency) },
    {
      key: "category",
      label: KIN_BILLS.field.category,
      value: category === null ? null : categoryLabel(category),
    },
    { key: "number", label: KIN_BILLS.field.number, value: blank(read.number) },
  ];
}

function actionsOf(row: KinBillRow): ReadonlyArray<KinBillAction> {
  switch (row.state) {
    case "read":
      return row.expense === undefined ? [] : ["keep", "edit", "drop"];
    case "duplicate":
      return row.duplicateOf === undefined
        ? ["addAnyway", "dismiss"]
        : ["addAnyway", "dismiss", "openDuplicate"];
    case "unreadable": {
      // Anything read is finished in place; a blank read is entered by hand.
      const first = kinBillReadAny(row.read) ? "fix" : "byHand";
      // A clean read in question, or a photo Kin can't read, reads the same again.
      return row.readClean === true || row.wrongKind === true
        ? [first, "dismiss"]
        : [first, "readAgain", "dismiss"];
    }
    case "kept":
    case "dropped":
      return row.expense === undefined ? [] : ["openExpense"];
    case "reading":
      return [];
  }
}

const kinBillReadAny = (read: KinBillRead) =>
  [read.vendor, read.date, read.amount, read.tax, read.category, read.number].some(
    (value) => blank(value) !== null,
  );

// The host's own words for a bill whose date alone was left blank, alone or before the agent's.
const DATE_ONLY = /^Couldn't read: date(?:\.|$)/;

/** Not read cleanly, but only for its date: the host has no flag for it, only its sentence. */
const kinBillNeedsDate = (
  row: Pick<KinBillRow, "state" | "readClean" | "wrongKind" | "problem" | "read">,
) =>
  row.state === "unreadable" &&
  row.readClean !== true &&
  row.wrongKind !== true &&
  DATE_ONLY.test(row.problem ?? "") &&
  blank(row.read.date) === null &&
  blank(row.read.vendor) !== null &&
  blank(row.read.amount) !== null &&
  blank(row.read.currency) !== null;

function kinBillStateLabel(row: KinBillRow) {
  if (row.state === "kept" && row.mail !== undefined && row.expense?.state === "open")
    return KIN_BILLS.state.keptToPay;
  if (kinBillNeedsDate(row)) return KIN_BILLS.state.needsDate;
  if (row.state === "duplicate")
    return KIN_BILLS.state.duplicate(row.duplicateOf?.key ?? "", row.duplicateOf?.title ?? "");
  if (row.state !== "unreadable" || row.readClean !== true) return KIN_BILLS.state[row.state];
  return row.check === "amount"
    ? KIN_BILLS.state.checkAmount
    : row.check === "date"
      ? KIN_BILLS.state.checkDate
      : KIN_BILLS.state.check;
}

/** A kept or dropped bill is its expense now: that expense's figures, the bill's own number kept. */
function kinBillExpenseFields(
  row: KinBillRow,
  categoryLabel: (category: string) => string = (category) => kinCategoryLabel(category),
): ReadonlyArray<KinBillField> | null {
  const expense = row.expense;
  if ((row.state !== "kept" && row.state !== "dropped") || expense === undefined) return null;
  if (expense.amount === undefined && expense.date === undefined && expense.vendor === undefined)
    return null;
  const category = blank(expense.category);
  const day =
    expense.date ??
    (row.mail !== undefined && expense.state === "open" ? row.read.date : undefined);
  const money = (value: KinSignedMoney | undefined) =>
    value === undefined ? null : kinMoneyText(value, true);
  return [
    { key: "vendor", label: KIN_BILLS.field.vendor, value: blank(expense.vendor) },
    {
      key: "date",
      label: KIN_BILLS.field.date,
      value: day === undefined ? null : dayOfYear.format(new Date(`${day}T00:00:00Z`)),
    },
    { key: "amount", label: KIN_BILLS.field.amount, value: money(expense.amount) },
    { key: "tax", label: KIN_BILLS.field.tax, value: money(expense.tax) },
    {
      key: "category",
      label: KIN_BILLS.field.category,
      value: category === null ? null : categoryLabel(category),
    },
    { key: "number", label: KIN_BILLS.field.number, value: blank(row.read.number) },
  ];
}

export function kinBillRowView(
  row: KinBillRow,
  options: {
    readonly categoryLabel?: (category: string) => string;
    readonly skipped?: ReadonlyMap<string, string>;
    /** The reader's zone and locale; the device's when absent. */
    readonly zone?: string;
    readonly locale?: string;
    /** Its place in the batch from 1, which names a bill nothing was read off. */
    readonly position?: number;
  } = {},
): KinBillRowView {
  const label = kinBillStateLabel(row);
  const expenseFields = kinBillExpenseFields(row, options.categoryLabel);
  const fields = expenseFields ?? kinBillFields(row.read, options.categoryLabel);
  const currency = blank(row.read.currency);
  const currencyNote =
    expenseFields === null && row.read.currencyAssumed === true && currency !== null
      ? KIN_BILLS.currencyAssumed(currency)
      : null;
  const problem =
    row.state !== "unreadable" ||
    row.problem === COULD_NOT_READ ||
    row.problem === LEGACY_COULD_NOT_READ
      ? null
      : kinBillNeedsDate(row) && row.problem === "Couldn't read: date"
        ? KIN_BILLS.needsDate
        : (row.problem ?? null);
  const vendor = fields.find((field) => field.key === "vendor")?.value ?? null;
  const amount = fields.find((field) => field.key === "amount")?.value ?? null;
  const read = fields.flatMap((field) =>
    field.value === null ? [] : [`${field.label} ${field.value}`],
  );
  const mailLine =
    row.mail === undefined
      ? null
      : KIN_BILLS.fromMail(
          row.mail.from,
          formatKinWhen(new Date(row.mail.receivedAt), "date", {
            zone: options.zone,
            locale: options.locale,
          }),
        );
  return {
    key: row.sha256,
    row,
    file: row.file,
    picture: row.preview ?? row.file,
    pdf: kinBillIsPdf(row.file),
    asFile: kinBillAsFile(row.file),
    name:
      vendor !== null && amount !== null
        ? `${vendor}, ${amount}`
        : (row.name ??
          (options.position === undefined ? row.file.name : `Bill ${options.position}`)),
    label,
    tone: TONE[row.state],
    fields,
    currencyNote,
    problem,
    actions: actionsOf(row),
    expense: row.expense === undefined ? null : { key: row.expense.key, rev: row.expense.rev },
    duplicateOf: row.duplicateOf?.key ?? null,
    skipped: options.skipped?.get(row.sha256) ?? null,
    mailLine,
    accessibilityLabel: [
      kinBillName(row),
      label,
      ...read,
      ...(currencyNote === null ? [] : [currencyNote]),
      ...(problem === null ? [] : [problem]),
      ...(mailLine === null ? [] : [mailLine.slice(0, -1)]),
    ].join(". "),
  };
}

/** A batch's rows in order, each named apart from the others for its taps. */
export function kinBillRowViews(
  rows: ReadonlyArray<KinBillRow>,
  options: Omit<NonNullable<Parameters<typeof kinBillRowView>[1]>, "position"> = {},
): ReadonlyArray<KinBillRowView> {
  const views = rows.map((row, index) => kinBillRowView(row, { ...options, position: index + 1 }));
  const named = new Map<string, number>();
  for (const view of views) named.set(view.name, (named.get(view.name) ?? 0) + 1);
  return views.map((view, index) =>
    (named.get(view.name) ?? 0) > 1 ? { ...view, name: `${view.name}, bill ${index + 1}` } : view,
  );
}

// A batch: its counts, its sentence, and the way to it from Expenses

export type KinBillCounts = KinBillBatchSummary["states"] & {
  /** Of `unreadable`: every figure read but the date. The host doesn't count these apart. */
  readonly date?: number;
};

type KinBillCountRow = Pick<KinBillRow, "state" | "readClean" | "wrongKind" | "problem" | "read">;

const kinBillCounts = (rows: ReadonlyArray<KinBillCountRow>): KinBillCounts => {
  const count = (state: KinBillState) => rows.filter((row) => row.state === state).length;
  return {
    reading: count("reading"),
    read: count("read"),
    kept: count("kept"),
    dropped: count("dropped"),
    duplicate: count("duplicate"),
    unreadable: count("unreadable"),
    check: rows.filter((row) => row.state === "unreadable" && row.readClean === true).length,
    date: rows.filter(kinBillNeedsDate).length,
  };
};

/** A batch's list: the host's counts when it sent them, its bills missing only a date from the rows. */
export function kinBillReviewCounts(
  states: KinBillBatchSummary["states"] | null,
  rows: ReadonlyArray<KinBillCountRow>,
): KinBillCounts {
  if (states === null) return kinBillCounts(rows);
  const date = rows.filter(kinBillNeedsDate).length;
  return { ...states, date: Math.min(date, states.unreadable - (states.check ?? 0)) };
}

/**
 * "12 bills: 5 to keep, 1 looks like a duplicate, 3 kept." The host writes no line for this. Only
 * bills whose read has landed are counted as bills: a photo still being read may yet be cut into
 * several, so what is being read is said apart, and the count of bills never shrinks on its own.
 */
export function kinBillBatchSentence(counts: KinBillCounts, bills: number) {
  const check = counts.check ?? 0;
  const date = counts.date ?? 0;
  const parts = [
    counts.read === 0 ? null : `${counts.read} to keep`,
    counts.duplicate === 0
      ? null
      : `${counts.duplicate} ${counts.duplicate === 1 ? "looks like a duplicate" : "look like duplicates"}`,
    counts.unreadable - check - date <= 0
      ? null
      : `${counts.unreadable - check - date} couldn't be read`,
    check === 0 ? null : `${check} ${check === 1 ? "needs" : "need"} a check`,
    date <= 0 ? null : date === 1 ? "1 needs its date" : `${date} need their date`,
    counts.kept === 0 ? null : `${counts.kept} kept`,
    counts.dropped === 0 ? null : `${counts.dropped} dropped`,
  ].filter((part) => part !== null);
  const settled = Math.max(0, bills - counts.reading);
  if (counts.reading > 0 && settled === 0) return `${counts.reading} being read.`;
  const total = settled === 1 ? "1 bill" : `${settled} bills`;
  const line =
    parts.length === 0
      ? `${total}.`
      : `${total}${counts.reading > 0 ? " so far" : ""}: ${parts.join(", ")}.`;
  return counts.reading === 0 ? line : `${line} ${counts.reading} more being read.`;
}

/** A batch with a bill read and not kept, a duplicate, or one that couldn't be read. */
const kinBillBatchNeeds = (states: KinBillBatchSummary["states"]) =>
  states.read + states.duplicate + states.unreadable > 0;

export type KinBillBatchItem =
  | { readonly kind: "head"; readonly id: string; readonly label: string }
  | {
      readonly kind: "batch";
      readonly id: string;
      readonly batch: KinBillBatchSummary;
      readonly needs: boolean;
    };

/**
 * The batches as the host orders them, headed "Needs you" and then the rest when the ones that need
 * someone come first. An older host pages newest first only: then no headings, each row still marked.
 */
export function kinBillBatchItems(
  batches: ReadonlyArray<KinBillBatchSummary>,
): ReadonlyArray<KinBillBatchItem> {
  const rows = batches.map((batch): KinBillBatchItem => ({
    kind: "batch",
    id: batch.batchId,
    batch,
    needs: kinBillBatchNeeds(batch.states),
  }));
  const split = rows.findIndex((row) => row.kind === "batch" && !row.needs);
  const ordered =
    split === -1 || rows.slice(split).every((row) => row.kind === "batch" && !row.needs);
  if (!ordered || split === 0) return rows;
  const needs: KinBillBatchItem = { kind: "head", id: "head:needs", label: KIN_BILLS.needsYou };
  if (split === -1) return [needs, ...rows];
  const rest: KinBillBatchItem = { kind: "head", id: "head:rest", label: KIN_BILLS.theRest };
  return [needs, ...rows.slice(0, split), rest, ...rows.slice(split)];
}

/** A bill's name in its batch, as the host's card says it ("Photo 3 · bill 2 of 3"), else its file's. */
export const kinBillName = (row: Pick<KinBillRow, "name" | "file">) => row.name ?? row.file.name;

/** The bills "Read the unread again" asks for: each one whose own Read again is offered. */
export const kinBillsUnreadAgain = (views: ReadonlyArray<KinBillRowView>) =>
  views.filter((view) => view.actions.includes("readAgain"));

/** Keep all is offered while at least one bill was read cleanly and is still a suggestion. */
export const kinBillsCanKeepAll = (counts: KinBillCounts) => counts.read > 0;

const ALL_BATCHES = { text: "" };

/**
 * Every batch, newest first, on Work's pager: Earlier reads the host's next page. The host sends
 * no total or change number for batches, so `changes` stands in for the number and the rows held
 * are the total.
 */
export function createKinBillBatchesList(options: {
  readonly read: (
    cursor: number | undefined,
  ) => Promise<AtomCommandResult<KinBillsListResult, unknown>>;
  /** Rises whenever the batches may have changed. */
  readonly changes: () => number;
  readonly onChange: (state: KinPagedListState<typeof ALL_BATCHES, KinBillBatchSummary>) => void;
  readonly schedule: (run: () => void, ms: number) => () => void;
}) {
  return createKinPagedList<typeof ALL_BATCHES, KinBillBatchSummary>({
    initial: ALL_BATCHES,
    sameFilter: () => true,
    idOf: (batch) => batch.batchId,
    onChange: options.onChange,
    schedule: options.schedule,
    read: async (_filter, page) => {
      const seq = options.changes();
      return mapPage(
        await options.read(page.cursor === undefined ? undefined : Number(page.cursor)),
        (value) => ({
          rows: value.batches,
          total: value.batches.length,
          nextCursor: value.next === undefined ? null : String(value.next),
          seq,
        }),
      );
    },
  });
}

/**
 * Expenses' quiet way to bills added in bulk: before the first batch, the empty page for who may
 * scan and nothing for anyone else; one batch opens straight; several open their list, newest first.
 */
export function kinBillsEntry(
  batches: ReadonlyArray<KinBillBatchSummary>,
  now: Date,
  canScan = false,
) {
  const [newest] = batches;
  if (newest === undefined)
    return canScan
      ? { batchId: null, label: KIN_BILLS.scanned, detail: KIN_BILLS.none.title }
      : null;
  if (batches.length === 1)
    return {
      batchId: newest.batchId,
      label: KIN_BILLS.batchTitle(newest.addedAt, now),
      detail: kinBillBatchSentence(newest.states, newest.bills),
    };
  const toKeep = batches.reduce((sum, batch) => sum + batch.states.read, 0);
  return {
    batchId: null,
    label: KIN_BILLS.scanned,
    detail: [KIN_BILLS.newest(newest.addedAt, now), toKeep === 0 ? null : `${toKeep} to keep`]
      .filter((part) => part !== null)
      .join(" · "),
  };
}

/** After Keep all: how many were kept, and each skipped bill's reason by its file. */
export function kinBillsKeptAll(result: KinBillsKeepReadResult) {
  const kept = result.kept.length;
  const check = result.skipped.filter((one) => one.check === true).length;
  const other = result.skipped.length - check;
  const said =
    kept === 0 ? "None were kept." : kept === 1 ? "Kept 1 expense." : `Kept ${kept} expenses.`;
  const left = [
    check === 0 ? null : `${check} ${check === 1 ? "needs" : "need"} a check`,
    other === 0
      ? null
      : check === 0
        ? `${other === 1 ? "1 wasn't" : `${other} weren't`}`
        : `${other === 1 ? "1 other wasn't" : `${other} others weren't`}`,
  ].filter((part) => part !== null);
  return {
    said: left.length === 0 ? said : `${said} ${left.join(" and ")}: why is on each.`,
    skipped: new Map(result.skipped.map((one) => [one.sha256, one.why])),
  };
}

// The card in chat

export interface KinBillBatchCardView {
  readonly orgId: KinOrgId;
  readonly batchId: string;
  /** The host's own sentence, the same an older app shows. */
  readonly text: string;
  readonly reading: boolean;
  /** "12 of 50" while Kin reads; null once done, and while reading waits (`text` says so). */
  readonly progress: string | null;
  /** One line per currency, categories as the host named and ordered them. */
  readonly totals: ReadonlyArray<string>;
  /** "Photo 3, bill 2: no date printed.", at most five. */
  readonly needs: ReadonlyArray<string>;
  readonly needsMore: string | null;
  /** The clean set as the host drew it, sent back as is with Keep; null from an older host. */
  readonly keepable: { readonly count: number; readonly revision: string } | null;
}

const decodeCard = Schema.decodeUnknownOption(KinBillBatchCard);

/** A bare decimal the host added up, in its currency's own format; as sent when it won't read. */
function kinBillCardAmount(amount: string, currency: string) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  const { decimals } = kinCurrency(currency);
  const fraction = match?.[3] ?? "";
  if (match === null || fraction.length > decimals) return `${amount} ${currency}`;
  const minor = BigInt(`${match[2]}${fraction.padEnd(decimals, "0")}`);
  return formatKinMoney(match[1] === "-" ? -minor : minor, currency, { minus: "−" });
}

export function kinBillBatchCardView(widget: KinWidget): KinBillBatchCardView | null {
  if (widget.type !== KIN_BILL_BATCH_CARD) return null;
  const card = decodeCard(widget.state);
  if (Option.isNone(card)) return null;
  const { text, status, done, total, batchId, pausedUntil, totals, needs, needsMore, keepable } =
    card.value;
  return {
    orgId: widget.orgId,
    batchId,
    text,
    reading: status === "reading",
    progress:
      status === "reading" && pausedUntil === undefined
        ? `${Math.min(done, total)} of ${total}`
        : null,
    totals: (totals ?? []).flatMap((group) =>
      group.categories.length === 0
        ? []
        : [
            group.categories
              .map((one) => `${one.category} ${kinBillCardAmount(one.amount, group.currency)}`)
              .join(" · "),
          ],
    ),
    needs: (needs ?? []).map((one) => `${one.name}: ${one.reason}`),
    needsMore: needsMore === undefined || needsMore === 0 ? null : KIN_BILLS.card.more(needsMore),
    keepable:
      keepable === undefined ? null : { count: keepable.count, revision: keepable.revision },
  };
}

/**
 * The card's buttons for this viewer: Review for whoever reviews bills, Keep once reading is done
 * and the host drew a clean set. The host decides again on the tap.
 */
export function kinBillCardButtons(
  card: KinBillBatchCardView,
  viewer: {
    /** The owner or a co-owner; unknown counts as one, as Review always has. */
    readonly ownerLevel: boolean;
    /** This device may keep bills. */
    readonly canKeep: boolean;
  },
) {
  const count = card.keepable?.count ?? 0;
  return {
    keep:
      viewer.ownerLevel && viewer.canKeep && !card.reading && count > 0
        ? KIN_BILLS.card.keep(count)
        : null,
    review: viewer.ownerLevel,
  };
}

const keepReadChanged = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === "KinBillsKeepReadChanged";

/** One Keep tap from the card: kept, refused as stale by the host's tag, or failed in the usual words. */
export async function kinBillCardKeep(input: {
  readonly online: () => boolean;
  readonly send: () => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<
  { readonly _tag: "kept" } | { readonly _tag: "stale" | "failed"; readonly text: string }
> {
  let stale = false;
  const outcome = await kinListSend({
    online: input.online,
    send: async () => {
      const result = await input.send();
      // The tag is gone once the failure is put in words: read it first.
      if (AsyncResult.isFailure(result)) stale = keepReadChanged(squashAtomCommandFailure(result));
      return result;
    },
  });
  if (outcome.ok) return { _tag: "kept" };
  return stale
    ? { _tag: "stale", text: KIN_BILLS.card.stale }
    : { _tag: "failed", text: outcome.problem };
}

/**
 * The agent bills are added with, as the host's `billReader` picks it: the live Finance agent,
 * else the Chief of staff, else the first live agent.
 */
export function kinBillReader<Lead extends { readonly domain: string; readonly retired?: unknown }>(
  leads: ReadonlyArray<Lead>,
): Lead | null {
  const live = leads.filter((lead) => lead.retired === undefined);
  return (
    live.find((lead) => lead.domain === "finance") ??
    live.find((lead) => lead.domain === "chief-of-staff") ??
    live[0] ??
    null
  );
}

// Adding: choose, upload each, then one add

export type KinBillUpload =
  | { readonly _tag: "waiting" }
  | { readonly _tag: "uploading" }
  | { readonly _tag: "uploaded"; readonly attachment: KinAttachment }
  | { readonly _tag: "failed"; readonly problem: string }
  /** Sent in an add the host answered, and put in to be read. */
  | { readonly _tag: "added" }
  /** Sent, but the host had it as a bill already: in `batchId`, when the host says. */
  | { readonly _tag: "already"; readonly batchId: string | null }
  /** Not a photo or a PDF, or refused by the host on add. */
  | { readonly _tag: "refused"; readonly reason: string; readonly fromHost?: true };

export interface KinBillDraft<F> {
  readonly id: string;
  readonly name: string;
  readonly source: F;
  readonly upload: KinBillUpload;
}

export interface KinBillsAdding<F> {
  readonly files: ReadonlyArray<KinBillDraft<F>>;
  readonly phase: "choosing" | "uploading" | "adding";
  /** The add last sent: a retry of the same files sends the same `clientRequestId`. */
  readonly attempt: { readonly requestId: string; readonly sent: string } | null;
  readonly result: KinBillsAddResult | null;
  readonly problem: string | null;
}

export type KinBillsEvent<F> =
  | {
      readonly _tag: "chose";
      readonly files: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly mimeType: string;
        readonly source: F;
      }>;
    }
  | { readonly _tag: "removed"; readonly id: string }
  | { readonly _tag: "started" }
  | { readonly _tag: "uploaded"; readonly id: string; readonly attachment: KinAttachment }
  | { readonly _tag: "uploadFailed"; readonly id: string; readonly problem: string }
  | { readonly _tag: "adding"; readonly freshId: string }
  | { readonly _tag: "added"; readonly result: KinBillsAddResult }
  | { readonly _tag: "addFailed"; readonly problem: string };

export const kinBillsAddingStart = <F>(): KinBillsAdding<F> => ({
  files: [],
  phase: "choosing",
  attempt: null,
  result: null,
  problem: null,
});

const live = (upload: KinBillUpload) =>
  upload._tag !== "added" && upload._tag !== "already" && upload._tag !== "refused";
const sentKey = (attachments: ReadonlyArray<KinAttachment>) =>
  attachments.map((attachment) => attachment.id).join(",");

const kinBillsToUpload = <F>(state: KinBillsAdding<F>) =>
  state.files.filter((file) => file.upload._tag === "waiting" || file.upload._tag === "failed");

const kinBillsUploaded = <F>(state: KinBillsAdding<F>): ReadonlyArray<KinAttachment> =>
  state.files.flatMap((file) => (file.upload._tag === "uploaded" ? [file.upload.attachment] : []));

export function kinBillsStep<F>(state: KinBillsAdding<F>, event: KinBillsEvent<F>) {
  const set = (id: string, upload: KinBillUpload): KinBillsAdding<F> => ({
    ...state,
    files: state.files.map((file) => (file.id === id ? { ...file, upload } : file)),
  });
  switch (event._tag) {
    case "chose": {
      let room =
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - state.files.filter((f) => live(f.upload)).length;
      const added = event.files.map((file): KinBillDraft<F> => {
        const refusal = kinBillFileRefusal(file) ?? (room <= 0 ? KIN_BILLS.tooMany : null);
        if (refusal === null) room -= 1;
        return {
          id: file.id,
          name: file.name,
          source: file.source,
          upload: refusal === null ? { _tag: "waiting" } : { _tag: "refused", reason: refusal },
        };
      });
      return { ...state, files: [...state.files, ...added], problem: null };
    }
    case "removed":
      return { ...state, files: state.files.filter((file) => file.id !== event.id) };
    case "started":
      return {
        ...state,
        phase: "uploading" as const,
        problem: null,
        result: null,
        files: state.files.map((file) =>
          file.upload._tag === "waiting" || file.upload._tag === "failed"
            ? { ...file, upload: { _tag: "uploading" as const } }
            : file,
        ),
      };
    case "uploaded":
      return set(event.id, { _tag: "uploaded", attachment: event.attachment });
    case "uploadFailed":
      return set(event.id, { _tag: "failed", problem: event.problem });
    case "adding": {
      const sent = sentKey(kinBillsUploaded(state));
      // The same files again are the same request: the host answers it once.
      const requestId =
        state.attempt !== null && state.attempt.sent === sent
          ? state.attempt.requestId
          : event.freshId;
      return { ...state, phase: "adding" as const, attempt: { requestId, sent } };
    }
    case "added": {
      // Older hosts omit `attachmentId`: a file isn't matched by name (the host may shorten it).
      const already = new Map(
        event.result.already.flatMap((one) =>
          one.attachmentId === undefined ? [] : [[one.attachmentId, one.batchId ?? null] as const],
        ),
      );
      const refused = new Map(
        event.result.refused.flatMap((one) =>
          one.attachmentId === undefined ? [] : [[one.attachmentId, one.reason] as const],
        ),
      );
      const allRefused =
        refused.size === 0 &&
        event.result.refused.length > 0 &&
        event.result.added.length === 0 &&
        event.result.already.length === 0;
      const sharedReason =
        allRefused &&
        event.result.refused.every((one) => one.reason === event.result.refused[0]!.reason)
          ? event.result.refused[0]!.reason
          : "";
      return {
        ...state,
        phase: "choosing" as const,
        attempt: null,
        result: event.result,
        problem: null,
        files: state.files.map((file): KinBillDraft<F> => {
          if (file.upload._tag !== "uploaded") return file;
          const batchId = already.get(file.upload.attachment.id);
          if (batchId !== undefined) return { ...file, upload: { _tag: "already", batchId } };
          const why = refused.get(file.upload.attachment.id);
          if (why !== undefined)
            return { ...file, upload: { _tag: "refused", reason: why, fromHost: true } };
          if (allRefused)
            return {
              ...file,
              upload: { _tag: "refused", reason: sharedReason, fromHost: true },
            };
          return { ...file, upload: { _tag: "added" } };
        }),
      };
    }
    case "addFailed":
      return { ...state, phase: "choosing" as const, problem: event.problem };
  }
}

/** The one button: how many of the chosen files an add would take now. */
export function kinBillsButton<F>(state: KinBillsAdding<F>) {
  const count = state.files.filter((file) => live(file.upload)).length;
  return {
    count,
    label:
      state.phase === "adding"
        ? KIN_BILLS.adding
        : state.phase === "uploading"
          ? KIN_BILLS.uploading(
              state.files.filter((file) => file.upload._tag === "uploaded").length,
              count,
            )
          : KIN_BILLS.addN(count),
    disabled: count === 0 || state.phase !== "choosing",
  };
}

/** The batch a file already added before is in, to open from its line. */
export const kinBillUploadBatch = (upload: KinBillUpload) =>
  upload._tag === "already" ? upload.batchId : null;

export function kinBillUploadText(upload: KinBillUpload) {
  switch (upload._tag) {
    case "failed":
      return upload.problem;
    case "refused":
      return upload.fromHost === true ? KIN_BILLS.notAdded(upload.reason) : upload.reason;
    default:
      return KIN_BILLS.upload[upload._tag];
  }
}

/**
 * What the last add came to, from the host's own lists (its names may be cut short, so nothing is
 * matched back to a chosen file by name). It closes onto the batch's list only when every file
 * went in as a new bill; else it stays to say what didn't, with the list one tap away.
 */
export function kinBillsOutcome<F>(state: KinBillsAdding<F>) {
  const { result } = state;
  if (result === null) return null;
  const failed = state.files.some((file) => file.upload._tag === "failed");
  const dropped = result.already.flatMap((one) =>
    one.dropped === true && one.expense !== undefined
      ? [{ key: one.sha256, text: KIN_BILLS.alreadyDropped(one.name), expense: one.expense }]
      : [],
  );
  const already = result.already.filter((one) => !dropped.some((gone) => gone.key === one.sha256));
  const lines = [
    already.length === 0
      ? null
      : `Already added before: ${already.map((one) => one.name).join(", ")}.`,
    ...result.refused.map((one) => `${one.name}: ${one.reason}`),
  ].filter((line) => line !== null);
  const review = result.added.length === 0 ? null : result.batchId;
  return {
    review,
    close: review !== null && lines.length === 0 && dropped.length === 0 && !failed,
    lines,
    /** Added before, its expense dropped: restored on that expense's own page, never added again. */
    dropped,
  };
}

/**
 * Uploads every file still to go, a few at a time, then sends the one add. A file that fails
 * stays failed while the rest go on; the add takes the ones that uploaded.
 */
export async function kinBillsSend<F>(input: {
  readonly state: () => KinBillsAdding<F>;
  readonly dispatch: (event: KinBillsEvent<F>) => void;
  readonly upload: (source: F, name: string) => Promise<KinAttachment>;
  readonly add: (
    attachments: ReadonlyArray<KinAttachment>,
    clientRequestId: string,
  ) => Promise<
    | { readonly ok: true; readonly value: KinBillsAddResult }
    | { readonly ok: false; readonly problem: string }
  >;
  readonly newId: () => string;
  readonly at?: number;
}): Promise<KinBillsAddResult | null> {
  const queue = [...kinBillsToUpload(input.state())];
  input.dispatch({ _tag: "started" });
  const next = async (): Promise<void> => {
    const file = queue.shift();
    if (file === undefined) return;
    try {
      const attachment = await input.upload(file.source, file.name);
      input.dispatch({ _tag: "uploaded", id: file.id, attachment });
    } catch (cause) {
      const said = cause instanceof Error ? cause.message.trim() : "";
      input.dispatch({
        _tag: "uploadFailed",
        id: file.id,
        problem: said === "" ? KIN_BILLS.uploadFailed : said,
      });
    }
    return next();
  };
  await Promise.all(Array.from({ length: Math.max(1, input.at ?? 3) }, next));
  const attachments = kinBillsUploaded(input.state());
  if (attachments.length === 0) {
    input.dispatch({ _tag: "addFailed", problem: KIN_BILLS.noneUploaded });
    return null;
  }
  input.dispatch({ _tag: "adding", freshId: input.newId() });
  const { attempt } = input.state();
  const sent = await input.add(attachments, attempt?.requestId ?? input.newId());
  if (!sent.ok) {
    input.dispatch({ _tag: "addFailed", problem: sent.problem });
    return null;
  }
  input.dispatch({ _tag: "added", result: sent.value });
  return sent.value;
}

/**
 * "Enter by hand" on a bill Kin couldn't read: the new-expense form with the bill's file as its
 * receipt and what was read in its fields. An amount goes in only in the company's own currency,
 * which the form takes it in; a category only when it is one of the list's.
 */
export function kinBillExpenseStart(
  row: Pick<KinBillRow, "read" | "file">,
  home: string,
  categories: ReadonlyArray<string>,
) {
  const { read } = row;
  const category = categories.find(
    (one) => one.toLowerCase() === read.category?.trim().toLowerCase(),
  );
  const amount = blank(read.amount);
  const vendor = blank(read.vendor);
  return {
    receipt: row.file.attachmentId,
    ...(vendor === null ? {} : { title: vendor, vendor }),
    ...(blank(read.date) === null ? {} : { paidOn: blank(read.date) ?? "" }),
    ...(amount === null ? {} : { amount, currency: read.currency ?? home }),
    ...(category === undefined ? {} : { category }),
  };
}

// Fix and keep: a bill not read cleanly, finished by the person

export interface KinBillFixDraft {
  readonly vendor: string;
  /** `YYYY-MM-DD`, or empty. */
  readonly date: string;
  /** As typed: a code or symbol typed with it names its own currency. */
  readonly amount: string;
  readonly currency: string;
  readonly tax: string;
  /** One of the list's categories as stored, or empty. */
  readonly category: string;
  readonly number: string;
}

/** Every figure read in its place, a blank left empty; the currency read, else the company's. */
export function kinBillFixStart(
  row: Pick<KinBillRow, "read">,
  home: string,
  categories: ReadonlyArray<string>,
): KinBillFixDraft {
  const { read } = row;
  return {
    vendor: blank(read.vendor) ?? "",
    date: blank(read.date) ?? "",
    amount: blank(read.amount) ?? "",
    currency: blank(read.currency) ?? home,
    tax: blank(read.tax) ?? "",
    category:
      categories.find((one) => one.toLowerCase() === read.category?.trim().toLowerCase()) ?? "",
    number: blank(read.number) ?? "",
  };
}

const NEEDED = ["vendor", "date", "amount"] as const;

/** The figures a kept bill must have that are still empty, to mark as needed. */
export const kinBillFixNeeds = (draft: KinBillFixDraft) =>
  NEEDED.filter((key) => draft[key].trim() === "");

/** One line under the bill's picture naming what the reader left empty; null when nothing is. */
export function kinBillFixStillNeeded(needs: ReadonlyArray<(typeof NEEDED)[number]>) {
  const words = needs.map((key) => KIN_BILLS.fix.need[key]);
  if (words.length === 0) return null;
  const last = words.at(-1);
  const list = words.length === 1 ? last : `${words.slice(0, -1).join(", ")} and ${last}`;
  return `Still needed: ${list}.`;
}

/** The field the form opens on: the first one still needed, else none. */
export const kinBillFixFirstNeed = (draft: KinBillFixDraft) => kinBillFixNeeds(draft)[0] ?? null;

/** A field a refusal of the form is about, so it is shown beside that field. */
export type KinBillFixField = (typeof NEEDED)[number] | "tax";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A figure as the host reads one off a bill: a plain number in its currency. */
const plainFigure = (minor: number, currency: string) => {
  const { decimals } = kinCurrency(currency);
  if (decimals === 0) return String(minor);
  const whole = String(minor).padStart(decimals + 1, "0");
  return `${whole.slice(0, -decimals)}.${whole.slice(-decimals)}`;
};

/** The figures the host keeps the bill with, or the first one to fix. */
export function kinBillFixInput(
  draft: KinBillFixDraft,
):
  | { readonly ok: true; readonly entered: KinBillRead }
  | { readonly ok: false; readonly field: KinBillFixField; readonly problem: string } {
  const { problem } = KIN_BILLS.fix;
  const refuse = (field: KinBillFixField) => ({
    ok: false as const,
    field,
    problem: problem[field],
  });
  const vendor = draft.vendor.replace(/\s+/gu, " ").trim().slice(0, 200);
  if (vendor === "") return refuse("vendor");
  if (!DAY.test(draft.date.trim())) return refuse("date");
  const amount = parseKinMoney(draft.amount, draft.currency);
  if (!("money" in amount) || amount.money.minor <= 0) return refuse("amount");
  const { currency } = amount.money;
  const tax = draft.tax.trim() === "" ? null : parseKinMoney(draft.tax, currency);
  if (tax !== null && (!("money" in tax) || tax.money.currency !== currency || tax.money.minor < 0))
    return refuse("tax");
  const number = blank(draft.number);
  return {
    ok: true,
    entered: {
      vendor,
      date: draft.date.trim(),
      amount: plainFigure(amount.money.minor, currency),
      currency,
      ...(tax === null || !("money" in tax) ? {} : { tax: plainFigure(tax.money.minor, currency) }),
      ...(draft.category === "" ? {} : { category: draft.category }),
      ...(number === null ? {} : { number: number.slice(0, 200) }),
    },
  };
}

/** The currencies a bill's form offers: the company's, and the one read off the bill. */
export const kinBillCurrencies = (home: string, read?: string) =>
  read === undefined || read === "" || read === home ? [home] : [home, read];
