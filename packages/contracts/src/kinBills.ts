import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthKinChatScope, EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  KinAttachment,
  KinChatError,
  KinChatId,
  KinOrgId,
  KinPersonId,
  KinWidgetId,
} from "./kinChat.ts";
import { KIN_BILL_SENDER_RPC_SCOPES } from "./kinBillSenders.ts";
import { KinCurrency, KinDay, KinFileRef, KinSignedMoney } from "./kinMoney.ts";
import { KinRecordKey, KinRecordState } from "./kinWork.ts";

/**
 * Bills in bulk: an owner-level person's bill photos and PDFs, each read once in a quiet turn and
 * made one suggested expense with its file. Nothing counts in Money until kept; keeping, editing
 * and dropping one is `kin.work.confirm`, `update` and `decline` on its expense.
 */

export const KIN_BILL_BATCH_CARD = "bill_batch";
export const KIN_BILLS_PER_TURN = 12;

/** A rectangle on the upright original photo's 0–1000 grid. */
export const KinBillBox = Schema.Tuple([Schema.Int, Schema.Int, Schema.Int, Schema.Int]).check(
  Schema.makeFilter(
    ([x, y, w, h]) => x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1000 && y + h <= 1000,
  ),
);
/** Files one add takes, as one chat message does. */
const KIN_BILLS_MAX_FILES = 100;

const Text = Schema.String.check(Schema.isMaxLength(300));
const Label = Schema.String.check(Schema.isMaxLength(200));
const RequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

/** A bill's file, by the sha256 of its bytes as Kin stored them. */
export const KinBillSha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type KinBillSha256 = typeof KinBillSha256.Type;
export const KinBillBatchId = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
export type KinBillBatchId = typeof KinBillBatchId.Type;

/**
 * A bill as the owner sees it: still being read, read with its suggested expense waiting, that
 * expense kept or dropped, looking like an expense already recorded, or not read cleanly.
 */
export const KinBillState = Schema.Literals([
  "reading",
  "read",
  "kept",
  "dropped",
  "duplicate",
  "unreadable",
]);
export type KinBillState = typeof KinBillState.Type;

/** What the reading agent read off the bill, with the company's currency if none was printed. */
export const KinBillRead = Schema.Struct({
  /** Who was paid. */
  vendor: Schema.optional(Label),
  date: Schema.optional(KinDay),
  /** The printed figures as plain numbers (`1200.50`), never converted, in `currency`. */
  amount: Schema.optional(Label),
  currency: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  /** The printed currency symbol or word, when the bill did not print a code. */
  currencyMark: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  /** Set by Kin only when the bill did not print its currency. */
  currencyAssumed: Schema.optional(Schema.Literal(true)),
  tax: Schema.optional(Label),
  category: Schema.optional(Label),
  /** The bill's own printed number. */
  number: Schema.optional(Label),
});
export type KinBillRead = typeof KinBillRead.Type;

export const KinBillSaid = Schema.Struct({
  vendor: KinBillRead.fields.vendor,
  date: KinBillRead.fields.date,
  amount: KinBillRead.fields.amount,
  currency: Schema.optional(KinCurrency),
  tax: KinBillRead.fields.tax,
  category: KinBillRead.fields.category,
  number: KinBillRead.fields.number,
  paidBy: Schema.optional(KinPersonId),
});
export type KinBillSaid = typeof KinBillSaid.Type;
export const KinBillSaidBy = Schema.Struct({
  vendor: Schema.optional(KinPersonId),
  date: Schema.optional(KinPersonId),
  amount: Schema.optional(KinPersonId),
  currency: Schema.optional(KinPersonId),
  tax: Schema.optional(KinPersonId),
  category: Schema.optional(KinPersonId),
  number: Schema.optional(KinPersonId),
  paidBy: Schema.optional(KinPersonId),
});

const BatchCounts = Schema.Struct({
  read: NonNegativeInt,
  duplicate: NonNegativeInt,
  unreadable: NonNegativeInt,
  /** Of `unreadable`: read cleanly, with an amount or date the owner is to check. */
  check: Schema.optional(NonNegativeInt),
  /** Files whose bytes were already added before, in this company. */
  already: NonNegativeInt,
});

const Keepable = Schema.Struct({
  count: NonNegativeInt,
  revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{24}$/)),
});

/**
 * The batch's one card, in the adding person's direct chat with the reading agent, updated in
 * place while Kin reads and once at the end. `text` always says the whole of it in words.
 */
export const KinBillBatchCard = Schema.Struct({
  /** The card's fixed words: what older clients show, and all its push carries. */
  text: Text,
  batchId: KinBillBatchId,
  from: Schema.optional(Schema.Literal("mail")),
  status: Schema.Literals(["reading", "done"]),
  /** Every image or PDF the add took, the already-added ones included. */
  total: NonNegativeInt,
  /** Of `total`: read, duplicates, unreadable and already added so far. */
  done: NonNegativeInt,
  counts: BatchCounts,
  /** Files refused as neither an image nor a PDF; not in `total`. */
  refused: Schema.optional(NonNegativeInt),
  addedBy: KinPersonId,
  /**
   * While reading waits on the reading agent's daily limit: when it resumes. `text` says so too;
   * absent once reading goes on.
   */
  pausedUntil: Schema.optional(IsoDateTime),
  /** Exact unkept amounts, largest category first within each currency. */
  totals: Schema.optional(
    Schema.Array(
      Schema.Struct({
        currency: KinCurrency,
        categories: Schema.Array(
          Schema.Struct({
            category: Label,
            amount: Schema.String.check(Schema.isPattern(/^-?\d+(?:\.\d+)?$/)),
          }),
        ),
      }),
    ),
  ),
  needs: Schema.optional(
    Schema.Array(Schema.Struct({ name: Label, reason: Text })).check(Schema.isMaxLength(5)),
  ),
  needsMore: Schema.optional(NonNegativeInt),
  said: Schema.optional(Schema.Array(Text).check(Schema.isMaxLength(10))),
  saidMore: Schema.optional(Text),
  keepable: Schema.optional(Keepable),
});
export type KinBillBatchCard = typeof KinBillBatchCard.Type;

export const KinBillsAddInput = Schema.Struct({
  orgId: KinOrgId,
  /** New uploads made with `attachments.createUploadUrl`, as a chat message's are. */
  attachments: Schema.Array(KinAttachment).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(KIN_BILLS_MAX_FILES),
  ),
  clientRequestId: RequestId,
});
export type KinBillsAddInput = typeof KinBillsAddInput.Type;

const AddedFile = Schema.Struct({ name: Label, sha256: KinBillSha256 });
export const KinBillsAddResult = Schema.Struct({
  batchId: KinBillBatchId,
  /** Where the batch's card is; absent when nothing new was added, which posts no card. */
  chatId: Schema.optional(KinChatId),
  widgetId: Schema.optional(KinWidgetId),
  /** The bills this add put in to be read. */
  added: Schema.Array(AddedFile),
  /**
   * Files already added before: nothing new for them, with the expense made for one, if any. A
   * bill dismissed, or whose file a cleared chat took, is added again instead.
   */
  already: Schema.Array(
    Schema.Struct({
      name: Label,
      sha256: KinBillSha256,
      expense: Schema.optional(KinRecordKey),
      /** That expense was dropped: restoring it brings it back; this file makes no other. */
      dropped: Schema.optional(Schema.Boolean),
      /** The id this add sent the file under, so a client can tell which chosen file it is. */
      attachmentId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
      /** The batch the earlier bill is in. */
      batchId: Schema.optional(KinBillBatchId),
    }),
  ),
  /** Files that are neither an image nor a PDF, each with why. */
  refused: Schema.Array(
    Schema.Struct({
      name: Label,
      reason: Text,
      /** The id this add sent the file under, so a client can tell which chosen file it is. */
      attachmentId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    }),
  ),
});
export type KinBillsAddResult = typeof KinBillsAddResult.Type;

export const KinBillsListInput = Schema.Struct({
  orgId: KinOrgId,
  /** One batch's bills; left out, the batches, newest first. */
  batchId: Schema.optional(KinBillBatchId),
  /** The `next` of the page before. */
  cursor: Schema.optional(NonNegativeInt),
  /** The batches with a bill waiting on a person first, then the rest; each part newest first. */
  needsFirst: Schema.optional(Schema.Literal(true)),
});
export type KinBillsListInput = typeof KinBillsListInput.Type;

export const KinBillBatchSummary = Schema.Struct({
  batchId: KinBillBatchId,
  addedBy: KinPersonId,
  addedAt: IsoDateTime,
  chatId: KinChatId,
  widgetId: KinWidgetId,
  /** Bills in the batch, dismissed ones left out, by how the owner sees each. */
  bills: NonNegativeInt,
  states: Schema.Struct({
    reading: NonNegativeInt,
    read: NonNegativeInt,
    kept: NonNegativeInt,
    dropped: NonNegativeInt,
    duplicate: NonNegativeInt,
    unreadable: NonNegativeInt,
    /** Of `unreadable`: read cleanly, with an amount or date the owner is to check. */
    check: Schema.optional(NonNegativeInt),
  }),
});
export type KinBillBatchSummary = typeof KinBillBatchSummary.Type;

export const KinBillRow = Schema.Struct({
  sha256: KinBillSha256,
  batchId: KinBillBatchId,
  /** A batch-local name. The file keeps its own name. */
  name: Schema.optional(Label),
  /** Opened with `assets.createUrl`, as any file on an entry. */
  file: KinFileRef,
  mail: Schema.optional(
    Schema.Struct({
      from: TrimmedNonEmptyString.check(Schema.isMaxLength(254)),
      receivedAt: IsoDateTime,
    }),
  ),
  preview: Schema.optional(KinFileRef),
  state: KinBillState,
  read: KinBillRead,
  /** What a person supplied, over the reader's values. */
  said: Schema.optional(KinBillSaid),
  saidBy: Schema.optional(KinBillSaidBy),
  /** In plain words, what could not be read. */
  problem: Schema.optional(Text),
  /**
   * An unreadable bill read cleanly whose amount or date is the owner's to check: reading it
   * again reads the same.
   */
  readClean: Schema.optional(Schema.Boolean),
  /** An unreadable photo of a kind Kin can't read: reading it again reads the same. */
  wrongKind: Schema.optional(Schema.Boolean),
  /** With `readClean`: the figure the owner is to check. */
  check: Schema.optional(Schema.Literals(["amount", "date"])),
  /** The suggested expense made for it, as it stands now. */
  expense: Schema.optional(
    Schema.Struct({
      key: KinRecordKey,
      rev: NonNegativeInt,
      title: Schema.String,
      state: Schema.optional(KinRecordState),
      /** Its own figures, which a kept or dropped bill shows in place of what was read. */
      vendor: Schema.optional(Label),
      date: Schema.optional(KinDay),
      amount: Schema.optional(KinSignedMoney),
      tax: Schema.optional(KinSignedMoney),
      category: Schema.optional(Label),
    }),
  ),
  /** The expense it looks like, for a duplicate. */
  duplicateOf: Schema.optional(Schema.Struct({ key: KinRecordKey, title: Schema.String })),
  addedAt: IsoDateTime,
});
export type KinBillRow = typeof KinBillRow.Type;

export const KinBillsListResult = Schema.Struct({
  batches: Schema.Array(KinBillBatchSummary),
  bills: Schema.Array(KinBillRow),
  next: Schema.optional(NonNegativeInt),
});
export type KinBillsListResult = typeof KinBillsListResult.Type;

export const KinBillsKeepReadInput = Schema.Struct({
  orgId: KinOrgId,
  batchId: KinBillBatchId,
  clientRequestId: RequestId,
  /** If present, only the set drawn with this count and revision may be kept. */
  expect: Schema.optional(Keepable),
});
export type KinBillsKeepReadInput = typeof KinBillsKeepReadInput.Type;
export const KinBillsKeepReadResult = Schema.Struct({
  kept: Schema.Array(KinRecordKey),
  skipped: Schema.Array(
    Schema.Struct({
      sha256: KinBillSha256,
      key: Schema.optional(KinRecordKey),
      why: Text,
      /** Read cleanly, left for the owner to check its amount or date. */
      check: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type KinBillsKeepReadResult = typeof KinBillsKeepReadResult.Type;
export class KinBillsKeepReadChanged extends Schema.TaggedError<KinBillsKeepReadChanged>()(
  "KinBillsKeepReadChanged",
  { message: Schema.String },
) {}

export const KinBillsAddAnywayInput = Schema.Struct({
  orgId: KinOrgId,
  sha256: KinBillSha256,
  clientRequestId: RequestId,
});
export type KinBillsAddAnywayInput = typeof KinBillsAddAnywayInput.Type;
export const KinBillsAddAnywayResult = Schema.Struct({ expense: KinRecordKey });
export type KinBillsAddAnywayResult = typeof KinBillsAddAnywayResult.Type;

export const KinBillsKeepEnteredInput = Schema.Struct({
  ...KinBillsAddAnywayInput.fields,
  entered: KinBillRead,
});
export type KinBillsKeepEnteredInput = typeof KinBillsKeepEnteredInput.Type;
export const KinBillsKeepEnteredResult = Schema.Union([
  KinBillsAddAnywayResult,
  Schema.Struct({ duplicateOf: KinRecordKey }),
]);
export type KinBillsKeepEnteredResult = typeof KinBillsKeepEnteredResult.Type;

export const KinBillsDismissInput = Schema.Struct({ orgId: KinOrgId, sha256: KinBillSha256 });
export type KinBillsDismissInput = typeof KinBillsDismissInput.Type;
export const KinBillsDismissResult = Schema.Struct({ dismissed: Schema.Boolean });
export type KinBillsDismissResult = typeof KinBillsDismissResult.Type;

/** One bill, or every unreadable one of a batch. */
export const KinBillsReadAgainInput = Schema.Struct({
  orgId: KinOrgId,
  sha256: Schema.optional(KinBillSha256),
  batchId: Schema.optional(KinBillBatchId),
});
export type KinBillsReadAgainInput = typeof KinBillsReadAgainInput.Type;
export const KinBillsReadAgainResult = Schema.Struct({ queued: NonNegativeInt });
export type KinBillsReadAgainResult = typeof KinBillsReadAgainResult.Type;

const KIN_BILL_WS_METHODS = {
  add: "kin.bills.add",
  list: "kin.bills.list",
  keepRead: "kin.bills.keepRead",
  addAnyway: "kin.bills.addAnyway",
  keepEntered: "kin.bills.keepEntered",
  dismiss: "kin.bills.dismiss",
  readAgain: "kin.bills.readAgain",
} as const;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);
// Owner and co-owner only, on the server, as expenses typed by hand are.
export const KinBillRpcs = [
  Rpc.make(KIN_BILL_WS_METHODS.add, {
    payload: KinBillsAddInput,
    success: KinBillsAddResult,
    error,
  }),
  Rpc.make(KIN_BILL_WS_METHODS.list, {
    payload: KinBillsListInput,
    success: KinBillsListResult,
    error,
  }),
  Rpc.make(KIN_BILL_WS_METHODS.keepRead, {
    payload: KinBillsKeepReadInput,
    success: KinBillsKeepReadResult,
    error: Schema.Union([KinChatError, EnvironmentAuthorizationError, KinBillsKeepReadChanged]),
  }),
  Rpc.make(KIN_BILL_WS_METHODS.addAnyway, {
    payload: KinBillsAddAnywayInput,
    success: KinBillsAddAnywayResult,
    error,
  }),
  Rpc.make(KIN_BILL_WS_METHODS.keepEntered, {
    payload: KinBillsKeepEnteredInput,
    success: KinBillsKeepEnteredResult,
    error,
  }),
  Rpc.make(KIN_BILL_WS_METHODS.dismiss, {
    payload: KinBillsDismissInput,
    success: KinBillsDismissResult,
    error,
  }),
  Rpc.make(KIN_BILL_WS_METHODS.readAgain, {
    payload: KinBillsReadAgainInput,
    success: KinBillsReadAgainResult,
    error,
  }),
] as const;

export const KIN_BILL_RPC_SCOPES = {
  ...KIN_BILL_SENDER_RPC_SCOPES,
  [KIN_BILL_WS_METHODS.add]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.list]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.keepRead]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.addAnyway]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.keepEntered]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.dismiss]: AuthKinChatScope,
  [KIN_BILL_WS_METHODS.readAgain]: AuthKinChatScope,
} as const;
