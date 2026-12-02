import { knownArguments } from "../mcp/knownArguments.ts";
import * as KinShell from "../shell/KinShell.ts";
import {
  KinChatError,
  KinCompanyBank,
  KinCompanyBrand,
  KinCompanyProfileSetInput,
  type KinDateRow,
  kinDateRowLate,
  KinDay,
  KinGstin,
  type KinMoney,
  KinWritableListFieldType,
  KinListId,
  type KinOrgId,
  KinRecordKey,
  KinChatId,
  KinRecordState,
  KinSacCode,
  KinWakeupId,
  KinWidgetId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { KinToolText } from "./leadSchemas.ts";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { takeLogo } from "../gendocs/brand.ts";
import {
  attachReceiptCard,
  cardLines,
  correctQuestion,
  dayText,
  proposeReceipt,
  type ReceiptRequest,
  samePayment,
  type Snapshot,
  snapshotOf,
  takeBackQuestion,
} from "../gendocs/receiptProposals.ts";
import { KinDocRenderer } from "../gendocs/render.ts";
import { turnChat } from "../lead/Audience.ts";
import { KinLevelGate } from "../lead/LevelGate.ts";
import * as CardActions from "../widgets/cardActions.ts";
import { sealPlans } from "../widgets/cardPlans.ts";
import { budgetsAnswer, budgetsView, setBudget } from "./budgets.ts";
import {
  agentProfile,
  attachChangeCard,
  changeLines,
  countryFirst,
  proposeChange,
  readProfile,
  replaceOlderChanges,
} from "./companyProfile.ts";
import { KinRecords, takeBackBlocked } from "./KinRecords.ts";
import {
  admitted,
  type Lead,
  leadTool,
  ownerAsked,
  Project,
  refOrNull,
  retryKey,
  sourceOf,
  viewOf,
  writerFor,
  countryWorded,
} from "./leadWork.ts";
import { cashAnswer, cashPosition, outlook, outlookAnswer } from "./moneyAnswers.ts";
import { partnersAnswer, partnersOwed, partnersUnsaid } from "./partnersOwed.ts";
import { BankAnswer, bankAnswer, bankKnown } from "./statements/bankKnown.ts";
import { BANK_CREDIT_ORIGIN } from "./statements/bankList.ts";
import { homeCurrency, notRegisteredFact } from "./companyProfile.ts";
import { dayIn, formatMinor, formatMoney, parseAmount, timeIn } from "./money.ts";
import { bankShowsPayment, rateMoney } from "./statements/invoiceCredits.ts";
import { parseFields } from "./lists.ts";
import { bankTextShown } from "./recordReads.ts";
import {
  dates,
  datesOnce,
  invoiceDays,
  isInvoice,
  moneySection,
  moneySummaryForAgent,
  ownerLevelStillToInvoice,
} from "./moneyViews.ts";
import { KIN_OWNER_LEVEL, viewerOfPeople } from "./teamView.ts";
import {
  amountOf,
  endOfDay,
  iso,
  isSuggestion,
  issuedNumber,
  notFound,
  ownerZone,
  stillSuggestion,
  suggestedStateLabel,
} from "./recordRows.ts";
import { SensitiveRefusal } from "./sensitiveReads.ts";
import { KIN_OWN_REFUSAL, refuseKinOwn } from "../people/KinAccess.ts";
import {
  attachCard,
  carryOut,
  checkText,
  type FieldDef,
  OWN_DATE,
  remindTarget,
  isUnissuedDraft,
  listDef,
  PRESET_IDS,
  propose,
  proposalFor,
  stateLabel,
  storedProposal,
  isRecipeList,
  listOrPreset,
  unknownList,
} from "./registers.ts";
import { TurnEvent } from "../lead/eventIds.ts";
import { DAY_MS } from "../durations.ts";
import { setAsideOverdue } from "../pulse/invoiceAsides.ts";
import { choiceExpired } from "../widgets/choiceCard.ts";

/** The lead tools for lists and money. Model-facing text lives in `mcp/tools.ts`. */

const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });

/** The most a choice card's detail holds (`KinChoiceCardState`). */
const CARD_DETAIL_MAX = 2000;
const tooLongForCard = (detail: string) =>
  detail.length <= CARD_DETAIL_MAX
    ? undefined
    : invalid(
        "The owner's card can't show all of this change, so nothing was stored or asked. Change fewer fields per request.",
      );

/**
 * A yes/no choice card Kin posts for a lead, so the owner's tap answers exactly the one thing it
 * was made for, bound to it by `bind` in the card's own commit. A retry with the same
 * `clientMessageId` finds the same card. Its detail is shown whole or not at all.
 */
/** The yes option's id on an `askOwner` card: it is listed first. */
const OWNER_CARD_YES = "option-1";

export const askOwner = Effect.fn("KinOwnerCards.ask")(function* (
  lead: Lead,
  input: {
    readonly chatId: string;
    readonly clientMessageId: string;
    readonly question: string;
    readonly detail: string;
    readonly yes: string;
    readonly no: string;
    readonly image?: { readonly attachmentId: string; readonly mimeType: string };
  },
  bind: (widgetId: string) => Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
) {
  const refused = tooLongForCard(input.detail);
  if (refused !== undefined) return yield* refused;
  const sql = yield* SqlClient.SqlClient;
  const widget = yield* (yield* KinLevelGate).ask(
    { ...lead, wakeupId: KinWakeupId.make(lead.wakeupId) },
    {
      chatId: KinChatId.make(input.chatId),
      clientMessageId: input.clientMessageId,
      question: input.question,
      detail: input.detail,
      options: [
        { label: input.yes, kind: "yes" },
        { label: input.no, kind: "no" },
      ],
      ...(input.image === undefined ? {} : { image: input.image }),
    },
    (card) => bind(card.widgetId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  );
  return widget.widgetId;
});

/**
 * Money an agent was told of, put to the owner on the receipt card, whose Confirm alone records
 * it (`receiptProposals.ts`). The same ask in the same turn is the same proposal and card.
 */
export const proposeMoney = Effect.fn("KinOwnerCards.proposeMoney")(function* (
  lead: Lead,
  request: ReceiptRequest,
  question: string,
  preparedSnapshot?: Snapshot,
) {
  const chat = yield* turnChat(lead);
  if (chat === undefined)
    return yield* new KinChatError({
      reason: "not_allowed",
      message: "This turn has no chat to ask the owner in.",
    });
  // Every new card names the payer and the invoice as the owner knows them.
  const asked: ReceiptRequest = { ...request, version: 2 };
  const snapshot = preparedSnapshot ?? (yield* snapshotOf(lead.orgId, asked));
  const now = yield* Clock.currentTimeMillis;
  const proposal = yield* proposeReceipt({
    orgId: lead.orgId,
    agentId: lead.agentId,
    wakeupId: lead.wakeupId,
    chatId: chat.chatId,
    request: asked,
    snapshot,
    now,
  });
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    state: string;
    snapshot: string;
    closed: number;
    updatedAt: string | null;
    untilAnswered: number | null;
    detail: string | null;
    noBankEvidence: number | null;
  }>`SELECT p.state, p.snapshot_json AS snapshot, w.closed_at IS NOT NULL AS closed,
      w.updated_at AS "updatedAt", json_extract(w.state_json, '$.untilAnswered') AS "untilAnswered",
      json_extract(w.state_json, '$.detail') AS detail,
      json_extract(p.request_json, '$.noBankEvidence') AS "noBankEvidence"
    FROM kin_receipt_proposals p
    LEFT JOIN kin_widgets w ON w.org_id = p.org_id AND w.widget_id = p.widget_id
    WHERE p.org_id = ${lead.orgId} AND p.proposal_id = ${proposal}`;
  if (request.received !== undefined && row !== undefined && row.state !== "open")
    return yield* new KinChatError({
      reason: "conflict",
      message:
        "The owner already answered the card for this same payment in this turn, so nothing more was recorded. Don't ask again unless they do.",
    });
  if (request.takeBack !== undefined && row !== undefined && row.state !== "open")
    return yield* new KinChatError({
      reason: "conflict",
      message:
        "The owner already answered the card for taking this payment back in this turn, so nothing more changed. Don't ask again unless they do.",
    });
  if (request.correct !== undefined && row !== undefined && row.state !== "open")
    return yield* new KinChatError({
      reason: "conflict",
      message:
        "The owner already answered this correction card in this turn, so nothing more changed. Don't ask again unless they do.",
    });
  // A card that closed or stopped taking taps is never put to the agent as there to confirm.
  if (
    row?.updatedAt != null &&
    (row.closed === 1 ||
      choiceExpired(
        {
          updatedAt: row.updatedAt,
          state: row.untilAnswered === 1 ? { untilAnswered: true } : {},
        },
        yield* Clock.currentTimeMillis,
      ))
  )
    return yield* new KinChatError({
      reason: "conflict",
      message:
        request.takeBack !== undefined
          ? "The owner's card for taking this payment back closed before they answered it, so nothing changed. Ask them to take it back themselves on the invoice in Money."
          : request.correct !== undefined
            ? "The owner's correction card closed before they answered it, so nothing changed. Ask them to correct it themselves in Money."
            : `The owner's card for this ${request.received === undefined ? "money" : "payment"} closed before they answered it, so nothing was recorded. Ask them to record it themselves in Money.`,
    });
  // Asked again, it is the card already drawn, as it was drawn: its first figures stand. One
  // never shown is drawn only while those first figures are still the records'.
  if (row !== undefined && row.detail === null && row.snapshot !== stableStringify(snapshot))
    return yield* new KinChatError({
      reason: "conflict",
      message:
        "The figures changed while Avalon Flow was asking the owner, so no card was shown and nothing changed. Ask them to do this themselves in Money.",
    });
  const noBankEvidence = row?.noBankEvidence === 1;
  const { noBankEvidence: _computedEvidence, ...firstAsk } = asked;
  const shown =
    row?.detail == null
      ? cardLines(
          snapshot,
          { ...firstAsk, ...(noBankEvidence ? { noBankEvidence: true } : {}) },
          firstAsk.correct === undefined
            ? ""
            : dayIn(now, yield* ownerZone(lead.orgId)).slice(0, 7),
        )
      : row.detail.split("\n");
  const card = yield* askOwner(
    lead,
    {
      chatId: chat.chatId,
      clientMessageId: `kin-receipt:${proposal}`,
      question,
      detail: shown.join("\n"),
      yes: "Confirm",
      no: "Cancel",
    },
    (widgetId) => attachReceiptCard({ orgId: lead.orgId, proposalId: proposal, widgetId }),
  ).pipe(
    Effect.catchTags({
      KinChatError: (error) =>
        Effect.logWarning("Kin couldn't show a receipt card", { reason: error.reason }).pipe(
          Effect.as(undefined),
        ),
    }),
  );
  return { proposal, shown, card, noBankEvidence };
});

const Label = KinToolText(60);
const FieldInput = knownArguments(
  "List field",
  Schema.Struct({
    label: Label,
    type: Schema.Literals([...KinWritableListFieldType.literals, "number", "yesno"]),
    choices: Schema.optional(Schema.Array(Label).check(Schema.isMaxLength(30))),
    link: Schema.optional(Schema.Literals(["clients", "projects"])),
    sensitive: Schema.optional(Schema.Boolean),
  }),
);
const StateNames = knownArguments(
  "List state names",
  Schema.Struct({
    open: Schema.optional(Label),
    doing: Schema.optional(Label),
    waiting: Schema.optional(Label),
    done: Schema.optional(Label),
    dropped: Schema.optional(Label),
  }),
);

export const DefineInput = Schema.Struct({
  sourceEventId: TurnEvent,
  proposal: Schema.optional(KinToolText(40)).annotate({
    description: "A proposal this tool returned in an earlier turn: creates exactly that.",
  }),
  template: Schema.optional(Schema.Literals(PRESET_IDS)).annotate({
    description: "Start from Avalon Flow's expenses, invoices, dates, receipts or quotes list.",
  }),
  list: Schema.optional(KinListId).annotate({
    description: "An existing defined list to add fields, choices or categories to.",
  }),
  name: Schema.optional(Label),
  noun: Schema.optional(Label).annotate({ description: 'One entry, such as "leave request".' }),
  prefix: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{0,5}$/))),
  fields: Schema.optional(Schema.Array(FieldInput).check(Schema.isMaxLength(20))),
  categories: Schema.optional(Schema.Array(Label).check(Schema.isMaxLength(30))),
  states: Schema.optional(Schema.Array(KinRecordState).check(Schema.isMinLength(1))),
  stateNames: Schema.optional(StateNames),
  amount: Schema.optional(Schema.Boolean).annotate({
    description: "Entries carry an amount (sums and totals come with it).",
  }),
  currency: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  sensitive: Schema.optional(Schema.Boolean),
  team: Schema.optional(Schema.Boolean).annotate({
    description: "The whole team sees and adds its entries.",
  }),
  dueLabel: Schema.optional(Label),
  dateLabel: Schema.optional(Label),
  section: Schema.optional(Schema.Boolean).annotate({
    description: "Also show the list as a section of its own.",
  }),
  dock: Schema.optional(Schema.Boolean).annotate({
    description: "With section: in the phone's dock too.",
  }),
  remindOn: Schema.optional(Schema.NullOr(Label)).annotate({
    description:
      "A date field, or the list's own date, that Avalon Flow reminds an entry's holder on; null stops.",
  }),
  check: Schema.optional(
    Schema.NullOr(
      knownArguments(
        "List check",
        Schema.Struct({
          field: Label,
          below: Schema.optional(Schema.Union([Label, Schema.Finite])),
          above: Schema.optional(Schema.Union([Label, Schema.Finite])),
        }),
      ),
    ),
  ).annotate({
    description:
      "Warn once per entry when a number field is below or above a number or field; null stops.",
  }),
});
const ShownField = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.String,
  choices: Schema.optional(Schema.Array(Schema.String)),
});
export const DefineResult = Schema.Struct({
  status: Schema.Literals(["proposed", "defined"]),
  proposal: Schema.optional(Schema.String),
  list: Schema.String,
  name: Schema.String,
  fields: Schema.Array(ShownField),
  categories: Schema.Array(Schema.String),
  states: Schema.Array(Schema.String),
  amount: Schema.Boolean,
  next: Schema.String,
});

const shownFields = (fields: ReadonlyArray<FieldDef>) =>
  fields
    .filter((one) => one.retired !== true)
    .map((one) => ({
      key: one.key,
      label: one.label,
      type: one.type,
      ...(one.choices === undefined ? {} : { choices: [...one.choices] }),
    }));

function fieldLine(field: (typeof ShownField)["Type"]) {
  const type =
    field.choices !== undefined
      ? `one of: ${field.choices.join(", ")}`
      : field.type === "money"
        ? "amount"
        : field.type === "yesno"
          ? "yes or no"
          : field.type
              .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
              .replace(/_/g, " ")
              .toLowerCase();
  return `${field.label} (${type})`;
}

const describeDefined = Effect.fn("KinWorkTools.describeDefined")(function* (
  lead: Lead,
  id: string,
) {
  const def = yield* listDef(lead.orgId, id);
  if (def === undefined) return yield* unknownList(id);
  return {
    list: def.id,
    name: def.name,
    fields: shownFields(def.fields),
    categories: [...def.categories],
    states: def.states.map((state) => `${state} (${stateLabel(def, state)})`),
    amount: def.amount,
  };
});

const runDefine = Effect.fnUntraced(function* (lead: Lead, input: typeof DefineInput.Type) {
  yield* admitted(lead, "list_define", input);
  yield* sourceOf(lead, input.sourceEventId);
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  if (input.proposal !== undefined) {
    const done = yield* sql.withTransaction(
      carryOut({
        orgId: lead.orgId,
        agentId: lead.agentId,
        wakeupId: lead.wakeupId,
        proposalId: input.proposal,
        now,
      }),
    );
    return {
      status: "defined" as const,
      proposal: input.proposal,
      ...(yield* describeDefined(lead, done.id)),
      next: "Created. Say so in one line, without listing the fields again.",
    };
  }
  // Only the template named: the preset as it ships, which a recipe already knows.
  const plainRecipe =
    input.template !== undefined &&
    isRecipeList(input.template) &&
    Object.entries(input).every(
      ([key, value]) => key === "sourceEventId" || key === "template" || value === undefined,
    );
  if (plainRecipe) {
    const def = yield* listOrPreset(lead.orgId, input.template!, now);
    if (def !== undefined) {
      const made: typeof DefineResult.Type = {
        status: "defined",
        ...(yield* describeDefined(lead, def.id)),
        next: "Avalon Flow's own list, made as it ships; no card needed. Go on with the quote or invoice.",
      };
      return made;
    }
  }
  const asked = yield* proposalFor(lead.orgId, input);
  const chat = yield* turnChat(lead);
  if (chat === undefined) return yield* invalid("This turn has no chat to propose a list in.");
  const proposalId = yield* propose({
    orgId: lead.orgId,
    agentId: lead.agentId,
    wakeupId: lead.wakeupId,
    chatId: chat.chatId,
    proposal: asked,
    now,
  });
  // An open proposal of this list is the one its card shows, so the turn reads that one.
  const proposal = (yield* storedProposal(lead.orgId, proposalId)) ?? asked;
  const shown =
    proposal._tag === "new"
      ? {
          list: proposal.id,
          name: proposal.name,
          fields: shownFields(proposal.definition.fields),
          categories: [...proposal.definition.categories],
          states: proposal.definition.states.map(
            (state) => `${state} (${proposal.definition.stateLabels[state] ?? state})`,
          ),
          amount: proposal.definition.amount,
        }
      : {
          ...(yield* describeDefined(lead, proposal.id)),
          fields: shownFields(proposal.fields),
          categories: [...proposal.categories],
        };
  // A new list's yes runs as the card's own action, so the tap makes it with no turn to wake;
  // a turn that couldn't make it here offers the plain card. A typed yes works without either.
  const chatId = KinChatId.make(chat.chatId);
  const create =
    proposal._tag === "new"
      ? yield* CardActions.draw(lead, chatId, { kind: "create_list", target: proposalId }).pipe(
          Effect.map((drawn) => drawn.plan),
          Effect.catchTags({ KinChatError: () => Effect.undefined }),
        )
      : undefined;
  const teamChange = proposal._tag === "new" ? proposal.definition.team : proposal.team;
  const had = proposal._tag === "new" ? undefined : yield* listDef(lead.orgId, proposal.id);
  const watched =
    proposal._tag === "new"
      ? proposal.definition
      : { ...proposal, fields: [...(had?.fields ?? []), ...proposal.fields] };
  const labels: {
    readonly dateLabel?: string | undefined;
    readonly dueLabel?: string | undefined;
  } = proposal._tag === "new" ? proposal.definition : (had ?? {});
  const label = (key: string) => watched.fields.find((one) => one.key === key)?.label ?? key;
  const onDue =
    typeof input.remindOn === "string" &&
    remindTarget(watched.fields, labels, input.remindOn) === "due";
  const reminder =
    watched.remindOn === OWN_DATE
      ? (labels.dateLabel ?? "date")
      : watched.remindOn !== undefined
        ? label(watched.remindOn)
        : onDue
          ? (labels.dueLabel ?? "due")
          : undefined;
  // The card is how a tap answers this proposal and no other; a typed yes still works without it.
  const card = yield* askOwner(
    lead,
    {
      chatId: chat.chatId,
      clientMessageId: `kin-list:${proposalId}`,
      question: `${proposal._tag === "new" ? "Create the list" : "Add to"} ${shown.name}?`,
      detail: [
        ...shown.fields.map(fieldLine),
        ...(shown.categories.length === 0 ? [] : [`Categories: ${shown.categories.join(", ")}`]),
        ...(teamChange === true
          ? ["The whole team will see and add entries."]
          : teamChange === false && proposal._tag === "extend"
            ? ["The team will no longer see this list."]
            : []),
        ...(proposal.section === true
          ? [
              `${shown.name} will show as a section of its own${proposal.dock === true ? ", and in the phone's dock" : ""}.`,
            ]
          : []),
        ...(watched.check === undefined
          ? []
          : [
              `Avalon Flow will warn about each entry whose ${checkText(watched.fields, watched.check)}.`,
            ]),
        ...(reminder === undefined
          ? []
          : [`Avalon Flow will remind whoever holds an entry on its ${reminder} day.`]),
        ...(proposal._tag === "extend" && proposal.unwatch?.includes("check") === true
          ? ["Avalon Flow will stop warning about its entries."]
          : []),
        ...(proposal._tag === "extend" && proposal.unwatch?.includes("remindOn") === true && !onDue
          ? ["Avalon Flow will stop reminding on its entries' date."]
          : []),
      ].join("\n"),
      yes: proposal._tag === "new" ? "Create it" : "Add them",
      no: "Not now",
    },
    (widgetId) =>
      Effect.gen(function* () {
        yield* attachCard({ orgId: lead.orgId, proposalId, widgetId });
        if (create !== undefined)
          yield* sealPlans({
            orgId: lead.orgId,
            chatId,
            widgetId: KinWidgetId.make(widgetId),
            plans: [{ optionId: OWNER_CARD_YES, plan: create }],
            now,
          });
      }),
  ).pipe(
    Effect.catchTags({
      KinChatError: (error) =>
        Effect.logWarning("Kin couldn't show a list proposal card", { reason: error.reason }).pipe(
          Effect.as(undefined),
        ),
    }),
  );
  return {
    status: "proposed" as const,
    proposal: proposalId,
    ...shown,
    next:
      card === undefined
        ? "Nothing is created yet. Put these fields to the owner in one short message and ask. Once they say yes, call list_define with this proposal in that later turn."
        : "Nothing is created yet. Avalon Flow has posted the card that asks the owner, with Create it and Not now: add no kin_ask or card of your own. Ask in one short line without listing the fields again. Once they tap yes or say yes, call list_define with this proposal in that later turn.",
  };
});
export const define = leadTool("KinWorkTools.define", runDefine);

export const PaymentInput = Schema.Struct({
  sourceEventId: TurnEvent,
  key: KinRecordKey.annotate({ description: "The invoice, such as INV-4." }),
  amount: Schema.optional(KinToolText(60)).annotate({
    description: "The cash that came in, as said, in the invoice's currency.",
  }),
  withheld: Schema.optional(KinToolText(60)).annotate({
    description:
      "Tax the client withheld, as said: it settles the invoice but is no cash received.",
  }),
  received: Schema.optional(KinToolText(60)).annotate({
    description:
      "Only for money in another currency than the invoice's: the sum as it came, with its code; amount is then what it settles.",
  }),
  paidOn: Schema.optional(KinDay).annotate({
    description: "The day it came, in the owner's time zone.",
  }),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  void: Schema.optional(KinToolText(60)).annotate({
    description: "A paymentId from record_get: put taking it back to the owner.",
  }),
  another: Schema.optional(Schema.Literal(true)).annotate({
    description:
      "Only once the owner said it is a second payment of the same amount on the same day.",
  }),
});
const PaymentRecorded = Schema.Struct({
  key: Schema.String,
  state: Schema.String,
  amount: Schema.String,
  /** Cash received only; TDS the client deducted is `tdsWithheld`. */
  received: Schema.String,
  tdsWithheld: Schema.optional(Schema.String),
  balance: Schema.String,
  paymentId: Schema.optional(Schema.String),
  tdsPaymentId: Schema.optional(Schema.String),
  sensitive: Schema.Literal(true),
});
const PaymentProposed = Schema.Struct({
  status: Schema.Literal("proposed"),
  key: Schema.String,
  proposal: Schema.String,
  /** What the owner's card shows, line by line. */
  shown: Schema.Array(Schema.String),
  next: Schema.String,
  sensitive: Schema.Literal(true),
});
/** The same payment is on the invoice already: no card until the owner says it is another. */
const PaymentAlreadyRecorded = Schema.Struct({
  status: Schema.Literal("already_recorded"),
  key: Schema.String,
  next: Schema.String,
  sensitive: Schema.Literal(true),
});
export const PaymentResult = Schema.Union([
  PaymentRecorded,
  PaymentProposed,
  PaymentAlreadyRecorded,
]);

const PAYMENT_PROPOSED_NEXT =
  "Nothing is recorded yet. Avalon Flow put this payment to the owner on a card. Say in one short line that it is there to check and confirm, and that nothing is recorded until they tap Confirm; a typed yes doesn't record it. Never say it is recorded, marked paid or done.";
export const paymentProposedNext = (noBankEvidence: boolean) =>
  noBankEvidence
    ? `${PAYMENT_PROPOSED_NEXT} The card tells the owner that no bank statement or alert shows this money yet.`
    : PAYMENT_PROPOSED_NEXT;

/** What an agent reads when the payment it was told of is already on the invoice. */
export const alreadyRecordedNext = (
  cash: KinMoney | undefined,
  tds: KinMoney | undefined,
  paidOn: string,
  name: string,
  came?: KinMoney,
) => {
  const parts = [
    ...(cash === undefined
      ? []
      : [
          came === undefined
            ? formatMoney(cash)
            : `${formatMoney(cash)} (${rateMoney(came)} received)`,
        ]),
    ...(tds === undefined ? [] : [`${formatMoney(tds)} of tax withheld`]),
  ].join(" and ");
  return `Nothing was recorded and no card was drawn: ${parts} on ${dayText(paidOn)} is already recorded on ${name}. Ask the owner in one line whether this is another payment; only if they say so, call payment_record again with another.`;
};

export const TAKE_BACK_PROPOSED_NEXT =
  "Nothing is taken back yet. Avalon Flow put this to the owner on a card. Say in one short line that it is there to check and confirm, and that the payment stays recorded until they tap Confirm. Never say it is taken back or done.";
const TAKE_BACK_NO_CARD_NEXT =
  "Nothing was taken back. Avalon Flow couldn't show the owner a card for it, so ask them to take the payment back themselves on the invoice in Money.";
const PAYMENT_NO_CARD_NEXT =
  "Nothing was recorded. Avalon Flow couldn't show the owner a card for this payment, so ask them to record it themselves in Money.";

const CORRECT_PROPOSED_NEXT =
  "Nothing is changed yet. Avalon Flow put the correction to the owner on one card. Say in one short line that it is there to check and confirm; the payment stays as it is until then.";
const CORRECT_NO_CARD_NEXT =
  "Nothing was changed. Avalon Flow couldn't show the owner a correction card, so ask them to correct the payment themselves in Money.";

/**
 * A recorded payment taken back or corrected, validated and read as its card would show it: the
 * receipt request and its figures, from one read. Shared by `payment_record` and the action
 * catalogue's `money.correct_payment`.
 */
export const paymentChange = Effect.fn("KinWorkTools.paymentChange")(function* (
  lead: Lead,
  input: Pick<
    typeof PaymentInput.Type,
    "key" | "amount" | "withheld" | "received" | "paidOn" | "note"
  >,
  paymentId: string,
) {
  const orgId = lead.orgId;
  const records = yield* KinRecords;
  const writer = yield* writerFor(lead);
  const sql = yield* SqlClient.SqlClient;
  // The figures sealed on the card must come from the same read as the correction's validation.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const target = yield* records.get(orgId, input.key);
      if (target === undefined) return yield* notFound(input.key);
      yield* refuseKinOwn(orgId, writer, KIN_OWN_REFUSAL.payment);
      const [held] = yield* sql<{
        recordId: string;
        voided: number;
        originKey: string;
        minor: number;
        currency: string;
        paidOn: string;
        note: string;
        withheld: number;
        receivedMinor: number | null;
        receivedCurrency: string | null;
      }>`SELECT record_id AS "recordId", voided_at IS NOT NULL AS voided, origin_key AS "originKey",
          amount_minor AS minor, currency, paid_on AS "paidOn", note, withheld,
          received_minor AS "receivedMinor", received_currency AS "receivedCurrency"
        FROM kin_record_payments WHERE org_id = ${orgId} AND payment_id = ${paymentId}`;
      const source =
        held === undefined
          ? undefined
          : held.recordId === target.recordId
            ? target
            : yield* records.getById(orgId, held.recordId);
      if (held === undefined || source === undefined)
        return yield* new KinChatError({
          reason: "not_found",
          message: `No payment ${paymentId.slice(0, 40)} on ${target.key}.`,
        });
      const blocked = yield* takeBackBlocked(orgId, source, {
        paymentId,
        originKey: held.originKey,
        voided: held.voided === 1,
      });
      if (blocked !== undefined) return yield* blocked;
      if (held.voided === 1)
        return yield* invalid("That payment was already taken back, so nothing changed.");

      const moving = source.recordId !== target.recordId;
      const from = { key: source.key, paymentId };
      const old = { minor: held.minor, currency: held.currency };
      const total = amountOf(target);
      // A tax-withheld row's figure is said as withheld, as the tool asks it to be recorded.
      if (held.withheld === 0 && input.withheld !== undefined)
        return yield* invalid(
          "Nothing was changed: this is a cash payment. Change amount, not withheld.",
        );
      const given = held.withheld === 1 ? (input.withheld ?? input.amount) : input.amount;
      const parsed =
        given === undefined ? undefined : parseAmount(given, total?.currency ?? old.currency);
      if (parsed !== undefined && "error" in parsed) return yield* parsed.error;
      const amount = parsed?.money ?? old;
      const paidOn = input.paidOn ?? held.paidOn;
      let request: ReceiptRequest = { takeBack: from };
      if (
        moving ||
        amount.minor !== old.minor ||
        amount.currency !== old.currency ||
        paidOn !== held.paidOn
      ) {
        if (
          source.registerId !== "invoices" ||
          target.registerId !== "invoices" ||
          target.takesPayments !== 1
        )
          return yield* invalid("Nothing was changed: a payment correction belongs on an invoice.");
        // Its take-back reopens the bank credit; a replacement would record that money unlinked.
        if (held.originKey.startsWith(BANK_CREDIT_ORIGIN))
          return yield* invalid(
            "Nothing was changed: this payment came from a bank credit. Take it back with void alone; the credit is then open to record against the right invoice.",
          );
        if (moving) {
          if (source.partyId === null || source.partyId !== target.partyId)
            return yield* invalid(
              `Nothing was changed: ${target.key} is another client's invoice. A payment moves only between one client's invoices.`,
            );
          const [issued] = yield* sql`SELECT 1 FROM kin_issued_numbers
            WHERE org_id = ${orgId} AND record_id = ${target.recordId} AND register_id = 'invoices'`;
          if (issued === undefined)
            return yield* invalid(
              `Nothing was changed: issue ${target.key} before moving a payment to it.`,
            );
        }
        if (isSuggestion(target)) return yield* invalid(stillSuggestion(target.key));
        if (target.state === "dropped")
          return yield* invalid(
            `${target.key} is void; it takes no payments. Nothing was changed.`,
          );
        if (total === undefined)
          return yield* invalid(
            `${target.key} has no amount yet; set it before correcting payments. Nothing was changed.`,
          );
        if (amount.currency !== total.currency)
          return yield* invalid(
            `${target.key} is in ${total.currency}; record the payment in ${total.currency}. Nothing was changed.`,
          );
        if (amount.minor <= 0)
          return yield* invalid("A payment is more than nothing. Nothing was changed.");
        const owed = total.minor - target.paid + (moving ? 0 : old.minor);
        if (amount.minor > owed)
          return yield* new SensitiveRefusal({
            reason: "invalid_state",
            message: `That is more than the ${formatMoney({ minor: owed, currency: total.currency })} still owed on ${target.key}.`,
          });

        let receivedAs =
          held.receivedMinor === null || held.receivedCurrency === null
            ? undefined
            : { minor: held.receivedMinor, currency: held.receivedCurrency };
        if (input.received !== undefined) {
          const received = parseAmount(input.received, total.currency);
          if ("error" in received) return yield* received.error;
          receivedAs = received.money;
        }
        if (
          receivedAs !== undefined &&
          (receivedAs.minor <= 0 || receivedAs.currency === total.currency || held.withheld === 1)
        )
          return yield* invalid(
            "Only a payment received in a different currency has a received amount and rate. Nothing was changed.",
          );
        request = {
          correct: {
            from,
            to: {
              key: target.key,
              ...(held.withheld === 1 ? { withheld: amount } : { amount }),
              paidOn,
              ...(receivedAs === undefined ? {} : { receivedAs }),
              note: input.note ?? held.note,
            },
          },
        };
      } else if (input.note !== undefined || input.received !== undefined) {
        return yield* invalid(
          "Nothing was changed: change the amount, payment day or invoice to correct it. To take it back, use void alone.",
        );
      }
      const snapshot = yield* snapshotOf(orgId, { ...request, version: 2 });
      return { request, snapshot, key: target.key };
    }),
  );
});

const proposePaymentChange = Effect.fn("KinWorkTools.proposePaymentChange")(function* (
  lead: Lead,
  input: typeof PaymentInput.Type,
  paymentId: string,
) {
  const { request, snapshot, key } = yield* paymentChange(lead, input, paymentId);
  const correcting = request.correct !== undefined;
  const question = correcting ? correctQuestion(snapshot) : takeBackQuestion(snapshot, key);
  const asked = yield* proposeMoney(lead, request, question, snapshot);
  return {
    status: "proposed" as const,
    key,
    proposal: asked.proposal,
    shown: asked.shown,
    next: correcting
      ? asked.card === undefined
        ? CORRECT_NO_CARD_NEXT
        : CORRECT_PROPOSED_NEXT
      : asked.card === undefined
        ? TAKE_BACK_NO_CARD_NEXT
        : TAKE_BACK_PROPOSED_NEXT,
    sensitive: true as const,
  };
});

const runPayment = Effect.fnUntraced(function* (lead: Lead, input: typeof PaymentInput.Type) {
  yield* admitted(lead, "payment_record", input);
  yield* sourceOf(lead, input.sourceEventId);
  if (input.void === undefined) {
    const records = yield* KinRecords;
    const writer = yield* writerFor(lead);
    const before = yield* records.get(lead.orgId, input.key);
    if (before === undefined) return yield* notFound(input.key);
    // A suggestion's refusal says who keeps it, which comes before issuing it.
    if (!isSuggestion(before) && (yield* isUnissuedDraft(lead.orgId, before)))
      return yield* invalid(
        `${before.key} is a draft, so nothing is owed on it yet. Issue it first with kin_issue, which takes its date as the issue day (else today; set date with record_update first if the owner gave another), then record the payment.`,
      );
    yield* refuseKinOwn(lead.orgId, writer, KIN_OWN_REFUSAL.payment);
    const paidOn = input.paidOn;
    if ((input.amount === undefined && input.withheld === undefined) || paidOn === undefined)
      return yield* invalid(
        "A payment needs amount (cash received), withheld (tax the client withheld) or both, and paidOn; or void to take one back.",
      );
    if (isSuggestion(before)) return yield* invalid(stillSuggestion(before.key));
    // Refused now as the tap's write would refuse it, rather than on a card nobody can confirm.
    if (before.takesPayments !== 1)
      return yield* invalid(
        `${before.key} is not an invoice or in a list paid over time; payments are recorded on those. Nothing was recorded.`,
      );
    if (before.state === "dropped")
      return yield* invalid(`${before.key} is void; it takes no payments. Nothing was recorded.`);
    if (before.amountMinor === null)
      return yield* invalid(
        `${before.key} has no amount yet; set it before recording payments. Nothing was recorded.`,
      );
    const fallback = before.currency ?? (yield* homeCurrency(lead.orgId));
    const parsed = (text: string | undefined) => {
      if (text === undefined) return Effect.undefined;
      const one = parseAmount(text, fallback);
      return "error" in one ? Effect.fail(one.error) : Effect.succeed(one.money);
    };
    // A part of nothing is no part, as the owner's own form takes tax alone with no cash.
    const part = (money: KinMoney | undefined) =>
      money === undefined || money.minor <= 0 ? undefined : money;
    const cash = part(yield* parsed(input.amount));
    const tds = part(yield* parsed(input.withheld));
    const came = part(yield* parsed(input.received));
    if (cash === undefined && tds === undefined)
      return yield* invalid("A payment is more than nothing. Nothing was recorded.");
    // Refused now, as the tap would refuse it, rather than on a card nobody can confirm.
    for (const money of [cash, tds])
      if (money !== undefined && money.currency !== fallback)
        return yield* invalid(
          `${before.key} is in ${fallback}; record the payment in ${fallback}. For money that came in another currency, pass it as received and what it settles, in ${fallback}, as amount. Nothing was recorded.`,
        );
    if (came !== undefined && came.currency === fallback)
      return yield* invalid(
        `received is only for money that came in another currency than ${fallback}; pass this as amount. Nothing was recorded.`,
      );
    if (came !== undefined && cash === undefined)
      return yield* invalid(
        `Money that came in ${came.currency} needs amount too: what it settles on ${before.key}, in ${fallback}. Nothing was recorded.`,
      );
    const name = issuedNumber(parseFields(before.fieldsJson).number).number ?? before.key;
    if (
      input.another !== true &&
      (yield* samePayment(lead.orgId, before.key, {
        amount: cash,
        withheld: tds,
        receivedAs: came,
        paidOn,
      }))
    ) {
      return {
        status: "already_recorded" as const,
        key: before.key,
        next: alreadyRecordedNext(cash, tds, paidOn, name, came),
        sensitive: true as const,
      };
    }
    const owed = before.amountMinor === null ? undefined : before.amountMinor - before.paid;
    if (owed !== undefined && (cash?.minor ?? 0) + (tds?.minor ?? 0) > owed)
      return yield* new SensitiveRefusal({
        reason: "invalid_state",
        message: `That is more than the ${formatMoney({ minor: owed, currency: fallback })} still owed on ${before.key}.`,
      });
    const bankShowsIt =
      cash !== undefined &&
      came === undefined &&
      (yield* bankShowsPayment(lead.orgId, before.recordId, cash));
    const asked = yield* proposeMoney(
      lead,
      {
        ...(bankShowsIt ? {} : { noBankEvidence: true }),
        received: {
          key: before.key,
          ...(cash === undefined ? {} : { amount: cash }),
          ...(tds === undefined ? {} : { withheld: tds }),
          paidOn,
          ...(came === undefined ? {} : { receivedAs: came }),
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.another === true ? { another: true as const } : {}),
        },
      },
      `Record this payment on ${name}?`,
    );
    return {
      status: "proposed" as const,
      key: before.key,
      proposal: asked.proposal,
      shown: asked.shown,
      next:
        asked.card === undefined ? PAYMENT_NO_CARD_NEXT : paymentProposedNext(asked.noBankEvidence),
      sensitive: true as const,
    };
  }
  return yield* proposePaymentChange(lead, input, input.void);
});
export const payment = leadTool("KinWorkTools.payment", runPayment);

/** An invoice's amount, what came in and what is left, exact, as payment_record answers. */
export const paymentSummary = Effect.fn("KinWorkTools.paymentSummary")(function* (
  orgId: KinOrgId,
  key: string,
) {
  const after = yield* (yield* KinRecords).get(orgId, key);
  if (after === undefined) return yield* notFound(key);
  const currency = after.currency ?? (yield* homeCurrency(orgId));
  const amount = after.amountMinor ?? 0;
  const tds = after.withheld - (after.credited ?? 0);
  return {
    key: after.key,
    state: after.state,
    amount: formatMoney({ minor: amount, currency }),
    received: formatMoney({ minor: after.paid - after.withheld, currency }),
    ...(tds === 0 ? {} : { tdsWithheld: formatMoney({ minor: tds, currency }) }),
    balance: formatMoney({ minor: Math.max(amount - after.paid, 0), currency }),
    sensitive: true as const,
  };
});

export const MoneyResult = Schema.Struct({
  asOf: Schema.String,
  summary: Schema.optional(Schema.Unknown),
  /** Per open project: what is agreed but not invoiced yet, beside what is owed on invoices. */
  stillToInvoice: Schema.optional(Schema.Unknown),
  nothing: Schema.optional(Schema.Literal(true)),
  bank: Schema.optional(BankAnswer),
  /** The company said it is not registered for its tax. */
  taxNote: Schema.optional(Schema.String),
  sensitive: Schema.Literal(true),
});
const runMoney = Effect.fnUntraced(function* (lead: Lead, _input: unknown) {
  const now = yield* Clock.currentTimeMillis;
  // In a turn others read: figures of only the money lines they all see, such as their project's.
  const team = yield* viewOf(lead);
  const viewer = team === undefined ? KIN_OWNER_LEVEL : viewerOfPeople(team.people);
  const shell = yield* KinShell.get(lead.orgId);
  const invoices = KinShell.sectionOn(shell, "invoices");
  const clientsOn = KinShell.sectionOn(shell, "clients");
  const summary = yield* moneySummaryForAgent(lead.orgId, now, viewer);
  const section = moneySection(
    summary,
    summary.timeZone,
    invoices ? yield* setAsideOverdue({ orgId: lead.orgId, now, viewer, clientsOn }) : [],
    clientsOn,
  );
  const toInvoice =
    team === undefined && invoices ? yield* ownerLevelStillToInvoice(lead.orgId) : [];
  const taxNote =
    team === undefined ? notRegisteredFact(yield* readProfile(lead.orgId)) : undefined;
  return {
    asOf: iso(now),
    ...(section === undefined && toInvoice.length === 0
      ? { nothing: true as const }
      : { summary: section }),
    ...(toInvoice.length === 0 ? {} : { stillToInvoice: toInvoice }),
    bank: bankAnswer(yield* bankKnown(lead.orgId)),
    ...(taxNote === undefined ? {} : { taxNote }),
    sensitive: true as const,
  };
});
export const money = leadTool("KinWorkTools.money", runMoney);

const Month = Schema.String.check(Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])$/));
export const MoneyQueryInput = Schema.Struct({
  view: Schema.Literals(["cash", "outlook", "budgets", "partners"]).annotate({
    description:
      "cash: balances from the bank statements Avalon Flow read. outlook: due in and out ahead, and runway. budgets: this month's spending against each limit. partners: what the company owes each partner back for expenses they paid themselves.",
  }),
  days: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(366)),
  ).annotate({
    description: "outlook only: one window this many days ahead instead of 30, 60 and 90.",
  }),
  month: Schema.optional(Month).annotate({
    description: "budgets only: another month, such as 2026-10.",
  }),
});
export const MoneyQueryResult = Schema.Struct({
  asOf: Schema.String,
  view: Schema.String,
  answer: Schema.Unknown,
  bank: Schema.optional(BankAnswer),
  sensitive: Schema.Literal(true),
});
const runMoneyQuery = Effect.fnUntraced(function* (lead: Lead, input: typeof MoneyQueryInput.Type) {
  yield* admitted(lead, "money_query", input);
  const now = yield* Clock.currentTimeMillis;
  const cash = input.view === "cash" ? yield* cashPosition(lead.orgId, now) : undefined;
  const answer =
    cash !== undefined
      ? cashAnswer(cash)
      : input.view === "outlook"
        ? outlookAnswer(yield* outlook(lead.orgId, now, input.days))
        : input.view === "partners"
          ? partnersAnswer(
              yield* partnersOwed(lead.orgId, yield* homeCurrency(lead.orgId)),
              yield* partnersUnsaid(lead.orgId, yield* homeCurrency(lead.orgId)),
              yield* ownerZone(lead.orgId),
            )
          : budgetsAnswer(yield* budgetsView(lead.orgId, now, input.month));
  const bank = bankAnswer(cash?.bank ?? (yield* bankKnown(lead.orgId)), cash !== undefined);
  return { asOf: iso(now), view: input.view, answer, bank, sensitive: true as const };
});
export const moneyQuery = leadTool("KinWorkTools.moneyQuery", runMoneyQuery);

export const BudgetInput = Schema.Struct({
  sourceEventId: TurnEvent,
  category: Schema.optional(Label).annotate({
    description: "One of the expenses list's categories.",
  }),
  project: Schema.optional(Project),
  limit: Schema.NullOr(KinToolText(60)).annotate({
    description: 'The monthly limit as said: "50k", "₹1,20,000". null removes the budget.',
  }),
  currency: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
});
export const BudgetResult = Schema.Struct({
  status: Schema.Literals(["set", "removed", "none"]),
  was: Schema.String,
  now: Schema.String,
  next: Schema.String,
  answer: Schema.Unknown,
  sensitive: Schema.Literal(true),
});
const runBudget = Effect.fnUntraced(function* (lead: Lead, input: typeof BudgetInput.Type) {
  yield* admitted(lead, "budget_set", input);
  yield* sourceOf(lead, input.sourceEventId);
  if (!(yield* ownerAsked(lead, input.sourceEventId)))
    return yield* new KinChatError({
      reason: "not_allowed",
      message:
        "A budget is set only from the owner's own message or tap; this turn wasn't one (a routine, schedule, hand-over or report). Nothing changed. Propose it to the owner instead: the budget, the limit and why.",
    });
  if (input.category === undefined && input.project === undefined)
    return yield* invalid("A budget is for a category, a project, or a category in a project.");
  if (input.limit !== null) yield* countryWorded(lead, true, countryFirst(lead.orgId));
  const expenses = yield* listDef(lead.orgId, "expenses");
  if (expenses === undefined)
    return yield* invalid("There is no expenses list yet: track expenses first.");
  const category =
    input.category === undefined
      ? null
      : expenses.categories.find((one) => one.toLowerCase() === input.category!.toLowerCase());
  if (category === undefined)
    return yield* invalid(
      `Expenses have no category ${input.category!.slice(0, 60)}. They have: ${expenses.categories.join(", ")}.`,
    );
  const projectId = (yield* refOrNull(lead, input.project, "projects")) ?? null;
  const parsed =
    input.limit === null
      ? undefined
      : parseAmount(input.limit, input.currency ?? expenses.currency);
  if (parsed !== undefined && "error" in parsed) return yield* parsed.error;
  const now = yield* Clock.currentTimeMillis;
  const done = yield* setBudget(
    lead.orgId,
    {
      category,
      projectId,
      currency: parsed?.money.currency ?? input.currency,
      limitMinor: parsed?.money.minor ?? null,
      sourceEventId: input.sourceEventId,
    },
    { kind: "agent", id: lead.agentId },
    now,
  );
  const amount = (minor: bigint | null) =>
    minor === null || done.currency === null ? "none" : formatMinor(minor, done.currency);
  const was = amount(done.was);
  const after = amount(parsed === undefined ? null : BigInt(parsed.money.minor));
  return {
    status: done.outcome,
    was,
    now: after,
    next:
      done.outcome === "none"
        ? "There was no such budget, so nothing was removed. Say so in one line."
        : `Tell the owner in one line that it was ${was} and is now ${after}.`,
    answer: budgetsAnswer(yield* budgetsView(lead.orgId, now)),
    sensitive: true as const,
  };
});
export const budget = leadTool("KinWorkTools.budget", runBudget);

export const DatesInput = Schema.Struct({
  from: KinDay,
  to: KinDay.annotate({ description: "The last day, included." }),
  lists: Schema.optional(Schema.Array(KinListId).check(Schema.isMaxLength(20))),
  open: Schema.optional(Schema.Boolean).annotate({
    description: "Default true: only what is neither done nor dropped.",
  }),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
  ),
});
export const DatesResult = Schema.Struct({
  asOf: Schema.String,
  total: Schema.Number,
  dates: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      title: Schema.String,
      list: Schema.String,
      state: Schema.String,
      /** What the day is and the day, for anything but an invoice. */
      what: Schema.optional(Schema.String),
      on: Schema.optional(Schema.String),
      /** An invoice's days in range, on one entry: issued (a suggestion's "date"), and due. */
      issued: Schema.optional(Schema.String),
      date: Schema.optional(Schema.String),
      due: Schema.optional(Schema.String),
      /** Its due day has passed. Nothing else is ever late. */
      late: Schema.optional(Schema.Literal(true)),
      amount: Schema.optional(Schema.String),
      sensitive: Schema.optional(Schema.Literal(true)),
    }),
  ),
});
const runDates = Effect.fnUntraced(function* (lead: Lead, input: typeof DatesInput.Type) {
  const zone = yield* ownerZone(lead.orgId);
  const from = endOfDay(input.from, zone) - DAY_MS + 1;
  const to = endOfDay(input.to, zone) + 1;
  if (to <= from) return yield* invalid("to is on or after from.");
  const now = yield* Clock.currentTimeMillis;
  const team = yield* viewOf(lead);
  const page = yield* dates(
    lead.orgId,
    {
      from,
      to,
      lists: input.lists,
      shell: yield* KinShell.get(lead.orgId),
      open: input.open ?? true,
      limit: input.limit ?? 30,
      viewer: team === undefined ? KIN_OWNER_LEVEL : viewerOfPeople(team.people),
    },
    now,
  );
  const entries = datesOnce(page.rows);
  yield* bankTextShown(
    lead,
    entries.map((entry) => entry[0]!.record.key),
  );
  const day = (row: KinDateRow) =>
    row.allDay ? dayIn(Date.parse(row.at), zone) : timeIn(Date.parse(row.at), zone);
  return {
    asOf: iso(now),
    // The total counts an invoice's two days twice wherever both are listed.
    total: page.total - (page.rows.length - entries.length),
    dates: entries.map((entry): (typeof DatesResult.Type)["dates"][number] => {
      const row = entry[0]!;
      const { record } = row;
      return {
        key: record.key,
        title: record.title,
        list: row.listName,
        state:
          record.confirmed || record.state === "dropped"
            ? row.stateLabel
            : suggestedStateLabel(record.list ?? "work", record.state),
        ...(isInvoice(entry)
          ? invoiceDays(entry, day)
          : {
              what: row.label,
              on: day(row),
              ...(kinDateRowLate(row) ? { late: true as const } : {}),
            }),
        ...(record.amount === undefined
          ? {}
          : { amount: formatMoney(record.amount), sensitive: true as const }),
        ...(record.sensitive || record.sensitiveInherited === true
          ? { sensitive: true as const }
          : {}),
      };
    }),
  };
});
export const datesQuery = leadTool("KinWorkTools.dates", runDates);

const ProfileText = Schema.NullOr(KinToolText(500));
export const ProfileInput = Schema.Struct({
  sourceEventId: Schema.optional(TrimmedNonEmptyString),
  set: Schema.optional(
    Schema.Struct({
      legalName: Schema.optional(ProfileText),
      tradeName: Schema.optional(ProfileText),
      address: Schema.optional(ProfileText),
      gstin: Schema.optional(Schema.NullOr(KinGstin)),
      pan: Schema.optional(
        Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Z]{5}\d{4}[A-Z]$/))),
      ),
      placeOfSupply: Schema.optional(ProfileText),
      sac: Schema.optional(Schema.NullOr(KinSacCode)),
      lutNumber: KinCompanyProfileSetInput.fields.lutNumber,
      lutDate: KinCompanyProfileSetInput.fields.lutDate,
      bank: Schema.optional(
        Schema.Struct({
          accountName: Schema.optional(KinCompanyBank.fields.accountName),
          accountNumber: Schema.optional(KinCompanyBank.fields.accountNumber),
          ifsc: Schema.optional(KinCompanyBank.fields.ifsc),
          bankName: Schema.optional(KinCompanyBank.fields.bankName),
          branch: Schema.optional(KinCompanyBank.fields.branch),
          upi: Schema.optional(KinCompanyBank.fields.upi),
        }),
      ),
      logo: Schema.optional(Schema.NullOr(KinToolText(128))),
      brand: Schema.optional(
        Schema.Struct({
          primaryColor: Schema.optional(KinCompanyBrand.fields.primaryColor),
          secondaryColor: Schema.optional(KinCompanyBrand.fields.secondaryColor),
          font: Schema.optional(KinCompanyBrand.fields.font),
          footer: Schema.optional(KinCompanyBrand.fields.footer),
        }),
      ),
    }),
  ),
});
export const ProfileResult = Schema.Struct({
  profile: Schema.Record(Schema.String, Schema.Unknown),
  rev: Schema.Number,
  /** What a set asked for, waiting on the owner's Confirm on the card Kin showed them. */
  proposed: Schema.optional(Schema.Array(Schema.String)),
  next: Schema.optional(Schema.String),
  /** The company said it is not registered for its tax. */
  taxNote: Schema.optional(Schema.String),
  /** A new company's country isn't chosen: Kin knows no currency or tax for it yet. */
  countryNeeded: Schema.optional(Schema.String),
  sensitive: Schema.Literal(true),
});
const runProfile = Effect.fnUntraced(function* (lead: Lead, input: typeof ProfileInput.Type) {
  yield* admitted(lead, "company_profile", input);
  const { profile: current, shown, countryNeeded } = yield* agentProfile(lead.orgId);
  const { rev, updatedAt: _updatedAt, bank, ...rest } = shown;
  let proposed: ReadonlyArray<string> | undefined;
  if (input.set !== undefined) {
    if (input.sourceEventId === undefined)
      return yield* invalid("Pass this turn's sourceEventId to change the profile.");
    yield* sourceOf(lead, input.sourceEventId);
    const { logo: logoId, ...fields } = input.set;
    // The logo is an image the owner sent in this chat, copied now so clearing the chat keeps it.
    const taken =
      typeof logoId === "string"
        ? yield* takeLogo(lead.orgId, (yield* writerFor(lead)).chatId, logoId)
        : undefined;
    // Drawn once as documents draw it, where Typst is here already, so the card shows a real logo.
    const renderer = yield* Effect.serviceOption(KinDocRenderer);
    const undrawable =
      taken === undefined || Option.isNone(renderer)
        ? undefined
        : yield* renderer.value.drawable({ bytes: taken.bytes, extension: taken.extension });
    if (undrawable !== undefined)
      return yield* invalid(
        `That logo can't be used: it didn't draw (${undrawable}). Send it again or as a PNG. Nothing changed.`,
      );
    const patch = {
      ...fields,
      ...(logoId === undefined ? {} : { logo: taken?.logo ?? null }),
    };
    const lines = changeLines(current, patch);
    const refused = tooLongForCard(lines.join("\n"));
    if (refused !== undefined) return yield* refused;
    if (lines.length > 0) {
      // Asked where the turn was asked: a co-owner's turn can't post in the owner's own chat.
      const chat = yield* turnChat(lead);
      if (chat === undefined) return yield* invalid("There is no owner chat to confirm this in.");
      const changeId = `pc_${retryKey(`${lead.orgId}|${lead.agentId}|${lead.wakeupId}|${rev}|${stableStringify(patch)}`)}`;
      yield* proposeChange({
        orgId: lead.orgId,
        changeId,
        agentId: lead.agentId,
        wakeupId: lead.wakeupId,
        patch,
        baseRev: rev,
        now: yield* Clock.currentTimeMillis,
      });
      // Bank details and tax ids go on invoices: they change only by the owner's own Confirm.
      yield* askOwner(
        lead,
        {
          chatId: chat.chatId,
          clientMessageId: `kin-profile:${changeId}`,
          question: "Change the company profile?",
          detail: lines.join("\n"),
          yes: "Confirm",
          no: "Cancel",
          ...(taken === undefined ? {} : { image: taken.shown }),
        },
        (widgetId) => attachChangeCard(lead.orgId, changeId, widgetId),
      );
      yield* (yield* KinLevelGate).closeReplaced(
        lead,
        yield* replaceOlderChanges(lead.orgId, changeId, yield* Clock.currentTimeMillis),
      );
      proposed = lines;
    }
  }
  const kept = (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).filter(([, one]) => one !== null));
  const shownBank = kept(bank);
  const taxNote = notRegisteredFact(current);
  return {
    profile: { ...kept(rest), ...(Object.keys(shownBank).length === 0 ? {} : { bank: shownBank }) },
    rev,
    ...(proposed === undefined
      ? {}
      : {
          proposed: [...proposed],
          next: "Nothing has changed yet. Avalon Flow showed this change on a card in this chat; it applies when they tap Confirm. Say so in one line.",
        }),
    ...(taxNote === undefined ? {} : { taxNote }),
    ...(countryNeeded === undefined ? {} : { countryNeeded }),
    sensitive: true as const,
  };
});
export const profile = leadTool("KinWorkTools.profile", runProfile);
