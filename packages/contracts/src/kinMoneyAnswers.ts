import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthKinChatScope, EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { KinChatError, KinOrgId, KinPersonId, KinTrimmedText } from "./kinChat.ts";
import { KinSacCode } from "./kinFinance.ts";
import {
  KinBankKnown,
  KinCurrency,
  KinDay,
  KinListId,
  KinMoney,
  KinMoneyTotals,
  KinSignedMoney,
} from "./kinMoney.ts";
import { KinRecordKey } from "./kinWork.ts";

/**
 * What Money answers from the host's own sums: cash from confirmed statements, what is expected
 * in and out next, runway, budgets, and quotes turned into invoices. Owner only, on the server.
 */

/** Why a read statement gives no balance of record. */
export const KinStatementStanding = Schema.Literals([
  "not yet confirmed",
  "its totals don't check out",
  "its confirm was undone",
]);
export type KinStatementStanding = typeof KinStatementStanding.Type;

const AccountKind = Schema.Literals(["account", "card"]);
/** The available balance a bank alert mail printed, and when it was sent: the bank's figure then. */
export const KinCashAlert = Schema.Struct({ balance: KinSignedMoney, at: IsoDateTime });
export type KinCashAlert = typeof KinCashAlert.Type;
export const KinCashAccount = Schema.Struct({
  /** "HDFC Account ••1234". */
  label: Schema.String,
  kind: AccountKind,
  /** The bank's own closing balance on `on`. */
  balance: KinSignedMoney,
  on: KinDay,
  ageDays: NonNegativeInt,
  stale: Schema.Boolean,
  check: Schema.Literals(["adds_up", "off", "unchecked"]),
  /** Another confirmed statement has the same bank and last four digits, unlinked to this one. */
  cannotTellApart: Schema.Boolean,
  newerRead: Schema.NullOr(
    Schema.Struct({ balance: KinSignedMoney, on: KinDay, standing: KinStatementStanding }),
  ),
  /** A bank alert from after `on`: the balance shown. Absent from older hosts. */
  alert: Schema.optional(KinCashAlert),
});
export type KinCashAccount = typeof KinCashAccount.Type;

export const KinCashCurrency = Schema.Struct({
  currency: KinCurrency,
  accounts: NonNegativeInt,
  /** Null when two of its accounts can't be told apart. */
  total: Schema.NullOr(KinSignedMoney),
  /** The oldest balance's day: what is recorded after it counts as since. */
  since: KinDay,
  sameDay: Schema.Boolean,
  stale: Schema.Boolean,
  /** Recorded in Kin since, with no account known. */
  receivedSince: KinMoney,
  /** A refund lowers it. */
  spentSince: KinSignedMoney,
  /** Total plus received minus spent since, when every balance is from one day: an estimate. */
  estimate: Schema.NullOr(KinSignedMoney),
});
export type KinCashCurrency = typeof KinCashCurrency.Type;

/** Where a figure comes from: the bank's own figure, Kin's sum on top of one, or Kin's records. */
export const KinFigureBasis = Schema.Literals(["bank", "estimate", "recorded"]);
export type KinFigureBasis = typeof KinFigureBasis.Type;
/** One entry behind a figure in a person's words: what it was, its day, and its amount. */
export const KinFigureEntry = Schema.Struct({
  key: KinRecordKey,
  title: Schema.String,
  day: KinDay,
  /** Money out, and a refund a partner received, is negative. */
  money: KinSignedMoney,
});
export type KinFigureEntry = typeof KinFigureEntry.Type;
/** What a figure is made of: entries (the first ones, `more` counting the rest) or a whole list. */
export const KinFigureBehind = Schema.Union([
  Schema.TaggedStruct("entries", {
    keys: Schema.Array(KinRecordKey),
    more: NonNegativeInt,
    /** The first entries, one row each (an invoice paid twice is two). Absent from older hosts. */
    rows: Schema.optional(Schema.Array(KinFigureEntry)),
  }),
  Schema.TaggedStruct("list", { list: KinListId }),
]);
export type KinFigureBehind = typeof KinFigureBehind.Type;
/**
 * One figure the host computed and names, self-described so a client shows it without adding up:
 * "cash.balance", "cash.moved_since", "cash.estimate", "partners.owed" or "partners.holds".
 */
export const KinNamedFigure = Schema.Struct({
  name: Schema.String,
  /** The host's words: "HDFC Bank Account ••4821", a partner's name. */
  label: KinTrimmedText,
  /** The person behind a partner figure, on the owner-level cash read. */
  partnerPersonId: Schema.optional(KinPersonId),
  /** One per currency, never summed across currencies. */
  values: Schema.Array(KinSignedMoney),
  /** When the figure was true. */
  asOf: Schema.NullOr(IsoDateTime),
  basis: KinFigureBasis,
  /** "bank alert", "statement", "bank", "recorded in Kin". */
  source: Schema.optional(KinTrimmedText),
  /** "2 expenses they paid, since 2 Oct". */
  line: Schema.optional(KinTrimmedText),
  parts: Schema.optional(
    Schema.Array(Schema.Struct({ label: KinTrimmedText, values: Schema.Array(KinSignedMoney) })),
  ),
  behind: Schema.optional(KinFigureBehind),
  tone: Schema.optional(Schema.Literals(["late", "look"])),
});
export type KinNamedFigure = typeof KinNamedFigure.Type;

/** One of the bank's newest rows, or, with no bank rows, of the money Kin recorded. */
export const KinCashRecent = Schema.Struct({
  key: KinRecordKey,
  title: Schema.String,
  line: Schema.String,
  /** Money out is negative. */
  money: KinSignedMoney,
  day: KinDay,
  state: Schema.Literals(["unexplained", "explained", "ignored", "recorded"]),
  /** A bank row's way, by the list's rule (`kinBankDirection`); unknown is shown unsigned. */
  direction: Schema.optional(Schema.Literals(["debit", "credit", "unknown"])),
});
export type KinCashRecent = typeof KinCashRecent.Type;

export const KinCash = Schema.Struct({
  asOf: IsoDateTime,
  today: KinDay,
  timeZone: Schema.String,
  known: Schema.Boolean,
  accounts: Schema.Array(KinCashAccount),
  notOfRecord: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      kind: AccountKind,
      balance: KinSignedMoney,
      on: KinDay,
      standing: KinStatementStanding,
    }),
  ),
  byCurrency: Schema.Array(KinCashCurrency),
  /** Absent from older hosts. */
  bankKnown: Schema.optional(KinBankKnown),
  /** Accounts known only from bank alerts: "HDFC Bank ••4821". Absent from older hosts. */
  alertAccounts: Schema.optional(
    Schema.Array(Schema.Struct({ label: Schema.String, alert: KinCashAlert })),
  ),
  /** The host's named figures for cash and partners. Absent from older hosts. */
  figures: Schema.optional(Schema.Array(KinNamedFigure)),
  /** At most 5, newest first. Absent from older hosts, and when there are none. */
  recent: Schema.optional(Schema.Array(KinCashRecent)),
});
export type KinCash = typeof KinCash.Type;
export const KinCashInput = Schema.Struct({ orgId: KinOrgId });
export type KinCashInput = typeof KinCashInput.Type;

export const KinOutlookItem = Schema.Struct({
  key: KinRecordKey,
  title: Schema.String,
  list: Schema.String,
  on: KinDay,
  money: KinSignedMoney,
  repeats: Schema.Boolean,
});
export type KinOutlookItem = typeof KinOutlookItem.Type;

export const KinRunway = Schema.Struct({
  currency: KinCurrency,
  months: Schema.Array(
    Schema.Struct({
      /** `2026-08`. */
      month: Schema.String,
      received: KinMoney,
      spent: KinSignedMoney,
      net: KinSignedMoney,
    }),
  ),
  averageNet: KinSignedMoney,
  balance: Schema.NullOr(
    Schema.Struct({ money: KinSignedMoney, oldest: KinDay, stale: Schema.Boolean }),
  ),
  /** Its accounts can't be told apart, so there is no balance to divide. */
  withheld: Schema.Boolean,
  /** Kin's records in this currency reach back three complete months. */
  enoughHistory: Schema.Boolean,
  historySince: Schema.NullOr(KinDay),
  /** Months of runway in tenths, or null when there is none to give. */
  runwayTenths: Schema.NullOr(NonNegativeInt),
});
export type KinRunway = typeof KinRunway.Type;

/** One expense as the person saw it, so a match changes exactly what was shown. */
export const KinPartnerSeenEntry = Schema.Struct({ key: KinRecordKey, rev: NonNegativeInt });
export type KinPartnerSeenEntry = typeof KinPartnerSeenEntry.Type;

/**
 * What the company owes one partner back for Paid expenses they funded: a Kin person, or an
 * import's address that no person matches yet (`personId` null).
 */
export const KinPartnerOwed = Schema.Struct({
  personId: Schema.NullOr(KinPersonId),
  name: Schema.String,
  address: Schema.NullOr(Schema.String),
  owed: KinMoneyTotals,
  expenses: NonNegativeInt,
  oldest: KinDay,
  /** With no person yet: the expenses a match would name them on. Absent from older hosts. */
  entries: Schema.optional(Schema.Array(KinPartnerSeenEntry)),
});
export type KinPartnerOwed = typeof KinPartnerOwed.Type;

/** Paid expenses an import says an address paid personally, not counted as owed until said. */
export const KinPartnerUnsaid = Schema.Struct({
  address: Schema.String,
  expenses: NonNegativeInt,
  total: KinMoneyTotals,
  oldest: KinDay,
  /** The expenses a match would settle. Absent from older hosts. */
  entries: Schema.optional(Schema.Array(KinPartnerSeenEntry)),
});
export type KinPartnerUnsaid = typeof KinPartnerUnsaid.Type;

/** The next `days`: invoices due in, amounts owed and repeating bills out, and runway. */
export const KinOutlook = Schema.Struct({
  today: KinDay,
  days: PositiveInt,
  through: KinDay,
  expectedIn: KinMoneyTotals,
  expectedOut: KinMoneyTotals,
  net: Schema.Array(KinSignedMoney),
  /** The first of each, soonest first; `more*` counts the rest. */
  comingIn: Schema.Array(KinOutlookItem),
  moreComingIn: NonNegativeInt,
  goingOut: Schema.Array(KinOutlookItem),
  moreGoingOut: NonNegativeInt,
  /** Past-due amounts we owe: counted as going out. */
  pastDueOut: Schema.Array(KinOutlookItem),
  /** Overdue invoices: listed, never counted as coming in. */
  overdueIn: Schema.Array(KinOutlookItem),
  /**
   * What partners are owed back, per currency: a positive balance counts going out now, a negative
   * one (refunds they hold) coming in; never netted across partners. Absent from older hosts.
   */
  owedToPartners: Schema.optional(Schema.Array(KinPartnerOwed)),
  /** Imported partner addresses waiting for the owner's word; counted as before until then. */
  partnersUnsaid: Schema.optional(Schema.Array(KinPartnerUnsaid)),
  /** Keys of repeating entries that repeat more often than the host projects. */
  incomplete: Schema.Array(Schema.String),
  runway: Schema.Array(KinRunway),
});
export type KinOutlook = typeof KinOutlook.Type;
export const KinOutlookInput = Schema.Struct({ orgId: KinOrgId });
export type KinOutlookInput = typeof KinOutlookInput.Type;

const Month = Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])$/));
const BudgetCategory = KinTrimmedText.check(Schema.isMaxLength(80));
export const KinMoneyBudgetStatus = Schema.Literals(["ok", "near", "over"]);
export type KinMoneyBudgetStatus = typeof KinMoneyBudgetStatus.Type;
export const KinMoneyBudget = Schema.Struct({
  budgetId: Schema.String,
  category: Schema.NullOr(Schema.String),
  /** Null for a budget over every project; a removed project keeps its id and loses its key. */
  project: Schema.NullOr(
    Schema.Struct({ key: Schema.NullOr(KinRecordKey), title: Schema.NullOr(Schema.String) }),
  ),
  limit: KinMoney,
  spent: KinSignedMoney,
  expenses: NonNegativeInt,
  /** Over is past the limit; near is at it or past 80% of it. */
  status: KinMoneyBudgetStatus,
  /** Spending on the same target in other currencies, which `spent` leaves out; absent when none. */
  notCounted: Schema.optional(
    Schema.Array(Schema.Struct({ currency: KinCurrency, spent: KinSignedMoney })),
  ),
  /**
   * An estimate of all of it in the home currency. `rateDays` are only days the company was paid
   * at; `typedDays` the days of rates a person typed, and `referenceDays` of the host's reference
   * rates, each absent when none was used.
   */
  about: Schema.optional(
    Schema.Struct({
      total: KinSignedMoney,
      rateDays: Schema.Array(KinDay),
      typedDays: Schema.optional(Schema.Array(KinDay)),
      referenceDays: Schema.optional(Schema.Array(KinDay)),
    }),
  ),
});
export type KinMoneyBudget = typeof KinMoneyBudget.Type;
export const KinMoneyBudgets = Schema.Struct({
  month: Month,
  budgets: Schema.Array(KinMoneyBudget),
});
export type KinMoneyBudgets = typeof KinMoneyBudgets.Type;
export const KinMoneyBudgetsInput = Schema.Struct({ orgId: KinOrgId });
export type KinMoneyBudgetsInput = typeof KinMoneyBudgetsInput.Type;
/** Sets a monthly limit on paid expenses for a category, a project, or both; null removes it. */
export const KinMoneyBudgetSetInput = Schema.Struct({
  orgId: KinOrgId,
  category: Schema.NullOr(BudgetCategory),
  project: Schema.NullOr(KinRecordKey),
  currency: KinCurrency,
  limitMinor: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  ),
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type KinMoneyBudgetSetInput = typeof KinMoneyBudgetSetInput.Type;

/** One line an invoice or quote bills: quantity times rate, under its SAC or HSN code. */
export const KinDocumentLine = Schema.Struct({
  description: KinTrimmedText.check(Schema.isMaxLength(300)),
  sac: Schema.NullOr(KinSacCode),
  /** A decimal, such as `3` or `2.5`. */
  quantity: Schema.String.check(Schema.isPattern(/^\d{1,9}(\.\d{1,3})?$/)),
  unit: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(20)))),
  /** As said, such as "₹1,200": templates read amounts the way an agent gives them. */
  rate: Schema.String.check(Schema.isMaxLength(40)),
  taxRate: Schema.optional(
    Schema.NullOr(
      Schema.String.check(Schema.isPattern(/^(?:100|\d{1,2}(?:\.\d{1,3})?)$/)),
    ).annotate({
      description:
        "The line's tax percent, such as 5, only when the person gave this line its own rate; 0 for no tax. Left out, the invoice's usual rate applies.",
    }),
  ),
});
export type KinDocumentLine = typeof KinDocumentLine.Type;
export const KinEntryLinesInput = Schema.Struct({ orgId: KinOrgId, key: KinRecordKey });
export type KinEntryLinesInput = typeof KinEntryLinesInput.Type;
const InvoiceGstRate = Schema.String.check(Schema.isPattern(/^(?:100|\d{1,2}(?:\.\d{1,3})?)$/));

/** The lines and GST rate the entry's latest document was made with. */
export const KinEntryLines = Schema.Struct({
  lines: Schema.NullOr(Schema.Array(KinDocumentLine)),
  gstRate: Schema.optional(InvoiceGstRate),
});
export type KinEntryLines = typeof KinEntryLines.Type;

export const KinInvoiceFromQuoteInput = Schema.Struct({
  orgId: KinOrgId,
  key: KinRecordKey,
  /** The same id again returns what that request made. */
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type KinInvoiceFromQuoteInput = typeof KinInvoiceFromQuoteInput.Type;
/** The draft invoice, once per quote, and its document made with the quote's lines. */
export const KinInvoiceFromQuoteResult = Schema.Struct({
  invoice: KinRecordKey,
  documents: Schema.Array(Schema.Struct({ key: KinRecordKey, title: Schema.String })),
  /** Why its document couldn't be made; the draft stands. */
  problems: Schema.Array(Schema.String),
});
export type KinInvoiceFromQuoteResult = typeof KinInvoiceFromQuoteResult.Type;

/**
 * An invoice typed by hand: a draft for the client, never numbered or owed until it is issued,
 * and its document made with these lines, which set its amount and tax.
 */
export const KinNewInvoiceInput = Schema.Struct({
  orgId: KinOrgId,
  client: Schema.optional(KinRecordKey),
  billTo: Schema.optional(
    Schema.Struct({
      name: KinTrimmedText.check(Schema.isMaxLength(200)),
      address: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(500))),
      taxNumber: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(100))),
      place: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(100))),
      email: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(100))),
    }),
  ),
  title: KinTrimmedText.check(Schema.isMaxLength(280)),
  lines: Schema.Array(KinDocumentLine).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  /** GST percent, in India only; elsewhere the company's own tax applies. */
  gstRate: Schema.optional(InvoiceGstRate),
  dueOn: Schema.optional(KinDay),
  notes: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  project: Schema.optional(KinRecordKey),
  /**
   * A form that can ask sends false: an amount far above its list is refused with the error's
   * `farAbove` for the person to confirm, and true saves it. Left out, nothing is asked.
   */
  amountConfirmed: Schema.optional(Schema.Boolean),
  /** The same id with the same details returns what that request made. */
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type KinNewInvoiceInput = typeof KinNewInvoiceInput.Type;

/** An expense typed by hand; the company's Expenses list is made the first time. */
export const KinNewExpenseInput = Schema.Struct({
  orgId: KinOrgId,
  title: KinTrimmedText.check(Schema.isMaxLength(280)),
  amount: KinSignedMoney,
  paidOn: KinDay,
  /** Who was paid, as said. */
  vendor: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(200))),
  /** One of the Expenses list's own categories. */
  category: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(60))),
  /** One of its "Paid with" choices. */
  paidWith: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(60))),
  /** The partner who paid from their own money; left out, the company did. */
  fundedBy: Schema.optional(KinPersonId),
  /** Files already in the person's chats (`kin.work.files`). */
  receipt: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(Schema.isMaxLength(5)),
  ),
  /**
   * A form that can ask sends false: an amount far above its list is refused with the error's
   * `farAbove` for the person to confirm, and true saves it. Left out, nothing is asked.
   */
  amountConfirmed: Schema.optional(Schema.Boolean),
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type KinNewExpenseInput = typeof KinNewExpenseInput.Type;
export const KinNewExpenseResult = Schema.Struct({ expense: KinRecordKey });
export type KinNewExpenseResult = typeof KinNewExpenseResult.Type;

/**
 * The owner or a co-owner says which person an import's partner address is, and for its expenses
 * nobody has said yet, whether they are still owed or were already paid back. With no address, the
 * owed expenses that name no partner at all take them.
 */
export const KinMatchPartnerInput = Schema.Struct({
  orgId: KinOrgId,
  address: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  personId: KinPersonId,
  settled: Schema.optional(Schema.Literals(["owed", "repaid"])),
  /**
   * The expenses and per-currency totals the person saw (`entries` and the total of the row):
   * a host changes exactly those, or nothing when any moved. Older clients send none.
   */
  seen: Schema.optional(
    Schema.Struct({ entries: Schema.Array(KinPartnerSeenEntry), totals: KinMoneyTotals }),
  ),
});
export type KinMatchPartnerInput = typeof KinMatchPartnerInput.Type;
export const KinMatchPartnerResult = Schema.Struct({ matched: Schema.Array(KinRecordKey) });
export type KinMatchPartnerResult = typeof KinMatchPartnerResult.Type;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);
export const KinMoneyAnswerRpcs = [
  Rpc.make("kin.work.cash", { payload: KinCashInput, success: KinCash, error }),
  Rpc.make("kin.work.outlook", { payload: KinOutlookInput, success: KinOutlook, error }),
  Rpc.make("kin.work.budgets", {
    payload: KinMoneyBudgetsInput,
    success: KinMoneyBudgets,
    error,
  }),
  Rpc.make("kin.work.setBudget", {
    payload: KinMoneyBudgetSetInput,
    success: KinMoneyBudgets,
    error,
  }),
  Rpc.make("kin.work.entryLines", { payload: KinEntryLinesInput, success: KinEntryLines, error }),
  Rpc.make("kin.work.invoiceFromQuote", {
    payload: KinInvoiceFromQuoteInput,
    success: KinInvoiceFromQuoteResult,
    error,
  }),
  Rpc.make("kin.work.newInvoice", {
    payload: KinNewInvoiceInput,
    success: KinInvoiceFromQuoteResult,
    error,
  }),
  Rpc.make("kin.work.newExpense", {
    payload: KinNewExpenseInput,
    success: KinNewExpenseResult,
    error,
  }),
  Rpc.make("kin.work.matchPartner", {
    payload: KinMatchPartnerInput,
    success: KinMatchPartnerResult,
    error,
  }),
] as const;

export const KIN_MONEY_ANSWER_RPC_SCOPES = {
  "kin.work.cash": AuthKinChatScope,
  "kin.work.outlook": AuthKinChatScope,
  "kin.work.budgets": AuthKinChatScope,
  "kin.work.setBudget": AuthKinChatScope,
  "kin.work.entryLines": AuthKinChatScope,
  "kin.work.invoiceFromQuote": AuthKinChatScope,
  "kin.work.newInvoice": AuthKinChatScope,
  "kin.work.newExpense": AuthKinChatScope,
  "kin.work.matchPartner": AuthKinChatScope,
} as const;
