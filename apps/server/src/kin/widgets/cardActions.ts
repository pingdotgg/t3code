import {
  KinAgentId,
  KinChatError,
  KinChatId,
  KinChoiceCardState,
  KinDeferralCard,
  KinEventId,
  KinMemoryItemId,
  type KinOrgId,
  KinPersonId,
  KinWidgetId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { KinChatService } from "../chat/KinChatService.ts";
import { SHARED_REFUSAL } from "../lead/Audience.ts";
import { routeShown, runRoute } from "../lead/routeCard.ts";
import { recommendShown, runRecommend } from "../recommend/card.ts";
import { quietShown, runQuiet } from "../lead/quietRunCard.ts";
import { leaverShown, runLeaver } from "../people/leaver.ts";
import { factCardShown } from "../pulse/factCards.ts";
import { runFactCard } from "../pulse/factCardTaps.ts";
import { toolAdmitted } from "../lead/SharedTools.ts";
import * as Memory from "../memory/Memory.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { runTaken, takenFor, undoLine } from "../questions/defaultTaken.ts";
import {
  type QuestionRow,
  UNDO_ANSWER_LINE,
  answerCard,
  readQuestion,
  runAnswered,
} from "../questions/openQuestions.ts";
import {
  KinDeferralStopSwitch,
  deferralLead,
  deferralWidgetId,
  makeDeferralStarter,
} from "../triggers/deferrals.ts";
import * as BillSenders from "../work/billMail/billSenders.ts";
import { isHelperRefusal, KinRecords } from "../work/KinRecords.ts";
import { viewOf } from "../work/leadWork.ts";
import { repeatOf } from "../work/recordRows.ts";
import { teammatesIn } from "../chat/memberAccess.ts";
import { repaidLabel, repaidLine } from "../work/statements/repaidCard.ts";
import {
  type ActionTap as CatalogueTap,
  NOTHING_DONE,
  drawHolds,
  drawsHold,
  drawOf,
  entryFor,
  notAllowed,
  nothingDone,
  prepare,
  quoted,
  recordRow,
  refuse,
  runTap,
  teamMay,
} from "./actionCatalogue.ts";
import {
  ASK_ACTIONS,
  isMailPlan,
  type ActionName,
  type CardActionInput,
  type CardDraw,
  type CardPlan,
  type RunPlan,
  isAnswered,
  isQuiet,
  isFactCard,
  isTaken,
  plansOf,
  takesAsDefault,
} from "./cardPlans.ts";

/*
 * The fixed actions a `kin_ask` option may carry (`CARD_ACTIONS`): each is drawn (`draw`) in the
 * agent's turn and run (`run`) by a person's tap. Every action but `start` and `take_default` is
 * an entry of the action catalogue (`actionCatalogue.ts`), reached by its name; add one there.
 */

type DrawTurn = Parameters<typeof viewOf>[0];
type DrawLead = Pick<DrawTurn, "orgId" | "agentId" | "wakeupId">;
const notFound = (what: string) =>
  new KinChatError({ reason: "not_found", message: `No ${what}. Name one from this turn.` });
const PENDING_RUNS = ["heads_up", "asked", "grace"];
const decodeDeferralCard = Schema.decodeOption(Schema.fromJsonString(KinDeferralCard));
const decodeChoice = Schema.decodeUnknownOption(Schema.fromJsonString(KinChoiceCardState));
const decodeChoiceState = Schema.decodeUnknownOption(KinChoiceCardState);
const decodeAwaiting = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
/** The catalogue's name for a plan kind it runs. */
const NAME_OF = new Map(
  Object.entries(ASK_ACTIONS).map(([name, kind]) => [kind, name as ActionName] as const),
);
/** A sealed plan of the catalogue's: its own button and line. */
const catalogueShown = (plan: CardPlan) => {
  const entry = entryFor(plan);
  if (entry === undefined) throw new Error(`${plan.kind} is not in the action catalogue.`);
  return entry.shown(plan);
};

const LABEL_MAX = 80;
type PresentedPlan = Exclude<CardPlan, { kind: "undo_repaid" } | { readonly kind: "mail_rule" }>;
/** The option's button for a plan: the verb and its key, written by the server, never the agent. */
const labelOf = (plan: PresentedPlan): string => {
  switch (plan.kind) {
    case "done":
    case "drop":
    case "create_list":
    case "record_payment":
    case "apply_credit":
    case "mark_repaid":
    case "record_bill":
    case "mark_bill_paid":
    case "correct_payment":
    case "invoice_amount":
    case "mail_send":
    case "mail_cancel":
      return catalogueShown(plan).button;
    case "start":
      return "Start it now";
    case "take_default": {
      const label = `Take the default: ${plan.label}`;
      return label.length <= LABEL_MAX ? label : `${label.slice(0, LABEL_MAX - 1)}…`;
    }
    case "let_talk":
      return routeShown(plan).label;
    case "recommend":
      return recommendShown(plan).label;
    case "bill_sender":
      return BillSenders.decisionLabel(plan.state);
    case "leaver":
      return leaverShown(plan).label;
    case "quiet_keep":
    case "quiet_stop":
      return quietShown(plan).label;
    case "waited_answer":
    case "stall_answer":
    case "move_due":
    case "keep_due":
    case "notice_renew":
    case "invoice_choice":
      return factCardShown(plan).label;
    case "undo_default":
      return "Undo";
    case "keep_default":
    case "keep_answer":
      return "Keep it";
    case "undo_answer":
      return "Undo";
  }
};

/** The line a card shows under it: the real verb and target, with its title. */
const lineOf = (plan: PresentedPlan): string => {
  switch (plan.kind) {
    case "done":
    case "drop":
    case "create_list":
    case "record_payment":
    case "apply_credit":
    case "mark_repaid":
    case "record_bill":
    case "mark_bill_paid":
    case "correct_payment":
    case "invoice_amount":
    case "mail_send":
    case "mail_cancel":
      return catalogueShown(plan).line;
    case "start":
      return `Start ${quoted(plan.title)} now`;
    case "take_default": {
      const went = `Go with ${quoted(plan.label, 40)} on ${quoted(plan.question, 60)}`;
      return plan.final === null ? went : `${went}: ${lineOf(plan.final)}`;
    }
    case "let_talk":
      return routeShown(plan).line;
    case "recommend":
      return recommendShown(plan).line;
    case "bill_sender":
      return `${BillSenders.decisionLabel(plan.state)} · ${plan.address}`;
    case "leaver":
      return leaverShown(plan).line;
    case "quiet_keep":
    case "quiet_stop":
      return quietShown(plan).line;
    case "waited_answer":
    case "stall_answer":
    case "move_due":
    case "keep_due":
    case "notice_renew":
    case "invoice_choice":
      return factCardShown(plan).line;
    case "undo_default":
      return undoLine(plan);
    case "keep_default":
      return `Keep ${quoted(plan.label, 40)}`;
    case "undo_answer":
      return UNDO_ANSWER_LINE;
    case "keep_answer":
      return plan.answer === null ? "Keep it" : `Keep ${quoted(plan.answer, 40)}`;
  }
};

type DrawnTurn = {
  readonly drawn: CardDraw;
  readonly teammates: ReadonlyArray<KinPersonId>;
};
type RunInput = CardActionInput & { readonly kind: RunPlan["kind"] };

/** One action that runs by itself, drawn as this turn could do it for this card's readers. */
const drawRun = Effect.fn("KinCardActions.drawRun")(function* (
  lead: DrawLead,
  input: RunInput,
  { drawn, teammates }: DrawnTurn,
) {
  const orgId = lead.orgId;
  const ownerTier = Effect.fn("KinCardActions.ownerTier")(function* (tool: string) {
    if (
      drawn.ceiling !== "owner" ||
      teammates.length > 0 ||
      !(yield* toolAdmitted(lead, tool, input))
    )
      return yield* notAllowed(SHARED_REFUSAL);
  });
  const plan: RunPlan = yield* Effect.gen(function* () {
    switch (input.kind) {
      case "start": {
        yield* ownerTier("kin_defer");
        // The tap checks this again; a card never offers a start Kin can't make now.
        if (yield* (yield* KinDeferralStopSwitch).isStopped(orgId))
          return yield* refuse(
            "Avalon Flow's deferred work is stopped, so a card can't start it now.",
          );
        const sql = yield* SqlClient.SqlClient;
        const [run] = yield* sql<{ state: string; dueAt: number | null }>`SELECT state,
            due_at AS "dueAt" FROM kin_deferral_runs
          WHERE org_id = ${orgId} AND item_id = ${input.target}`;
        if (run === undefined) return yield* notFound(`deferral ${input.target.slice(0, 40)}`);
        if (!PENDING_RUNS.includes(run.state) || run.dueAt === null)
          return yield* refuse("That deferral isn't due, so it can't start now.");
        const memory = yield* Effect.serviceOption(Memory.Memory);
        const item = Option.isNone(memory)
          ? Option.none()
          : yield* memory.value
              .readItemQuietly(orgId, KinMemoryItemId.make(input.target), "triggers")
              .pipe(Effect.option);
        if (Option.isNone(item) || item.value.head.kind !== "deferral")
          return yield* notFound(`deferral ${input.target.slice(0, 40)}`);
        return {
          kind: "start",
          itemId: input.target,
          dueAt: run.dueAt,
          title: (yield* deferralCard(orgId, input.target))?.title ?? input.target,
          chat: item.value.head.chat ?? null,
          sourceEvent: item.value.head.source_event ?? null,
          draw: drawn,
        } as const;
      }
      default: {
        const name = NAME_OF.get(input.kind);
        if (name === undefined) return yield* refuse("That action can't be offered here.");
        const prepared = yield* prepare(
          name,
          { target: input.target },
          { by: "agent", lead, turn: { drawn, teammates } },
        );
        return prepared.plan as RunPlan;
      }
    }
  });
  return plan;
});

/** "Take the default" of an open question of this agent's, with that default's own action. */
const drawDefault = Effect.fn("KinCardActions.drawDefault")(function* (
  lead: DrawLead,
  target: string,
  turn: DrawnTurn,
) {
  const orgId = lead.orgId;
  const row = yield* readQuestion(orgId, target);
  if (row === undefined || row.agentId !== lead.agentId || row.state !== "open")
    return yield* notFound(`open question ${target.slice(0, 40)} of yours`);
  const option = row.options.find((one) => one.label === row.defaultLabel);
  if (option === undefined || row.defaultLabel === null)
    return yield* refuse("That question has no default to take.");
  if (turn.teammates.some((person) => person !== row.personId))
    return yield* notAllowed(SHARED_REFUSAL);
  const source = yield* defaultSource(orgId, row, option.optionId);
  if (source === undefined)
    return yield* refuse("That question's card is gone or answered, so there's no default.");
  const sealed = source.final;
  if (
    sealed?.kind === "let_talk" ||
    sealed?.kind === "recommend" ||
    sealed?.kind === "mail_rule" ||
    sealed?.kind === "bill_sender" ||
    sealed?.kind === "leaver" ||
    sealed?.kind === "undo_repaid" ||
    sealed?.kind === "correct_payment" ||
    sealed?.kind === "invoice_amount" ||
    (sealed !== undefined && (isFactCard(sealed) || isQuiet(sealed) || isMailPlan(sealed)))
  )
    return yield* refuse("That question has no default to take.");
  if (sealed?.kind === "take_default")
    return yield* refuse(
      `That question's default only takes another question's default. Offer what it runs directly${
        sealed.final === null ? "" : `: ${sealed.final.kind} ${actionOf(sealed.final).target}`
      }.`,
    );
  // Its action is drawn again for this turn and this card's readers; it may not differ.
  const final = sealed ?? null;
  if (final !== null) {
    const fresh = yield* drawRun(lead, actionOf(final), turn);
    const drawn =
      final.kind === "mark_repaid" && final.asExpense ? ordinaryExpenseOption(fresh)?.plan : fresh;
    if (drawn === undefined || !sameAction(final, drawn))
      return yield* refuse(`${lineOf(final)}: that changed since it was offered.`);
  }
  return {
    kind: "take_default",
    questionId: row.questionId,
    question: row.question,
    widgetId: source.widgetId,
    optionId: option.optionId,
    label: row.defaultLabel,
    final,
    draw: turn.drawn,
  } as const;
});

/**
 * Resolves an option's action in the agent's turn, as that turn could do it: refused here when
 * it couldn't. The plan names exactly what a tap runs; `label` and `line` are what the card shows.
 */
export const draw = Effect.fn("KinCardActions.draw")(function* (
  lead: DrawTurn,
  chatId: KinChatId,
  input: CardActionInput,
) {
  const turn = { drawn: yield* drawOf(lead), teammates: yield* teammatesIn(lead.orgId, chatId) };
  const plan =
    input.kind === "take_default"
      ? yield* drawDefault(lead, input.target, turn)
      : yield* drawRun(lead, { kind: input.kind, target: input.target }, turn);
  return { plan, label: labelOf(plan), line: lineOf(plan) };
});

export const ordinaryExpenseOption = (repayment: CardPlan) => {
  if (repayment.kind !== "mark_repaid" || repayment.expense === undefined || repayment.asExpense)
    return undefined;
  const plan = { ...repayment, asExpense: true as const };
  return { plan, label: repaidLabel(plan), line: repaidLine(plan) };
};

/** The action a sealed plan runs, as an agent names it. */
const actionOf = (plan: RunPlan): RunInput => ({
  kind: plan.kind,
  target:
    plan.kind === "start"
      ? plan.itemId
      : plan.kind === "create_list"
        ? plan.proposalId
        : plan.kind === "record_payment"
          ? [plan.bankKey, ...(plan.splits?.map((part) => part.key) ?? [plan.key])].join(" ")
          : plan.kind === "apply_credit"
            ? `${plan.receipt} ${plan.key}`
            : plan.key,
});
/** The same action on the same thing at the same revision, whoever drew it and whatever it's labelled. */
const sameAction = (a: CardPlan, b: CardPlan) =>
  JSON.stringify({ ...a, draw: null, heldMeeting: undefined }) ===
  JSON.stringify({ ...b, draw: null, heldMeeting: undefined });

/**
 * A question's card while it still offers its person the default option, by its sealed id, and
 * that option's own plan from the card it was asked on. Undefined once either card is gone.
 */
const defaultSource = Effect.fn("KinCardActions.defaultSource")(function* (
  orgId: KinOrgId,
  row: QuestionRow,
  optionId: string,
) {
  const asked = row.widgetId;
  const shown = row.raiseWidgetId ?? row.widgetId;
  if (asked === null || shown === null || row.defaultLabel === null) return undefined;
  const sql = yield* SqlClient.SqlClient;
  const cards = yield* sql<{
    widgetId: string;
    state: string;
    awaiting: string;
    closedAt: string | null;
  }>`SELECT widget_id AS "widgetId", state_json AS state, awaiting_json AS awaiting,
      closed_at AS "closedAt"
    FROM kin_widgets WHERE org_id = ${orgId} AND chat_id = ${row.chatId}
      AND type = 'choice' AND widget_id IN ${sql.in([...new Set([asked, shown])])}
    ORDER BY widget_id`;
  const live = cards.find((one) => one.widgetId === shown);
  if (live === undefined || live.closedAt !== null || !cards.some((one) => one.widgetId === asked))
    return undefined;
  const state = Option.getOrUndefined(decodeChoice(live.state));
  const awaiting = Option.getOrElse(decodeAwaiting(live.awaiting), (): ReadonlyArray<string> => []);
  if (
    state === undefined ||
    state.answer !== null ||
    !awaiting.includes(row.personId) ||
    !state.options.some((one) => one.optionId === optionId && one.label === row.defaultLabel)
  )
    return undefined;
  const final = (yield* plansOf(orgId, shown)).get(optionId);
  return {
    widgetId: shown,
    final: final === undefined || isTaken(final) || isAnswered(final) ? undefined : final,
  };
});

/**
 * A raised question's action option, drawn again as a new card's would be: for the people its
 * card was drawn for, the chat's readers now and the record as it is now. Undefined when that
 * draw no longer holds, so the raised card leaves the option off.
 */
const revOf = (plan: CardPlan) => {
  const record = plan.kind === "take_default" ? plan.final : plan;
  return record !== null && "rev" in record ? record.rev : undefined;
};

export const redraw = Effect.fn("KinCardActions.redraw")(function* (
  orgId: KinOrgId,
  chatId: KinChatId,
  sealed: CardPlan,
) {
  if (
    sealed.kind === "let_talk" ||
    sealed.kind === "recommend" ||
    sealed.kind === "mail_rule" ||
    sealed.kind === "bill_sender" ||
    sealed.kind === "leaver" ||
    sealed.kind === "undo_repaid" ||
    sealed.kind === "correct_payment" ||
    sealed.kind === "invoice_amount" ||
    isMailPlan(sealed) ||
    isFactCard(sealed) ||
    isTaken(sealed) ||
    isAnswered(sealed) ||
    isQuiet(sealed)
  )
    return undefined;
  const lead = {
    orgId,
    agentId: KinAgentId.make(sealed.draw.agentId),
    wakeupId: sealed.draw.wakeupId,
  };
  const turn = { drawn: sealed.draw, teammates: yield* teammatesIn(orgId, chatId) };
  const plan = yield* Effect.gen(function* () {
    const one =
      sealed.kind === "take_default"
        ? yield* drawDefault(lead, sealed.questionId, turn)
        : yield* drawRun(lead, actionOf(sealed), turn);
    return Option.some(one);
  }).pipe(Effect.catchTags({ KinChatError: () => Effect.succeed(Option.none<PresentedPlan>()) }));
  if (Option.isNone(plan)) return undefined;
  const one =
    sealed.kind === "mark_repaid" && sealed.asExpense
      ? ordinaryExpenseOption(plan.value)?.plan
      : plan.value;
  if (one === undefined) return undefined;
  if (
    sealed.kind === "mark_repaid" &&
    one.kind === "mark_repaid" &&
    sealed.expense?.recordId !== one.expense?.recordId
  )
    return undefined;
  if ("recordId" in one && "recordId" in sealed && one.recordId !== sealed.recordId)
    return undefined;
  // The question's own words were written about the record as it was: changed since, it is left off.
  if (revOf(one) !== revOf(sealed)) return undefined;
  return { plan: one, label: labelOf(one), line: lineOf(one) };
});

const deferralCard = Effect.fn("KinCardActions.deferralCard")(function* (
  orgId: KinOrgId,
  itemId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ state: string }>`SELECT state_json AS state FROM kin_widgets
    WHERE org_id = ${orgId} AND widget_id = ${deferralWidgetId(orgId, itemId)}`;
  return row === undefined ? undefined : Option.getOrUndefined(decodeDeferralCard(row.state));
});

export type ActionTap = CatalogueTap;
type RunDeps = {
  readonly records: KinRecords["Service"];
  readonly chat: Pick<
    KinChatService["Service"],
    "closeReplaced" | "reopenClosed" | "notice" | "setDocCardChangesFirst" | "setDocCardChanged"
  >;
};

/**
 * Runs a sealed plan for a person's tap, inside the tap's transaction. The tapper's own right to
 * do it now is required, and refuses the tap (the card stays open for someone who may); a change
 * since the draw, or a drawer who no longer could, closes the card with what was not done. A
 * failure after a write fails the tap, so its transaction leaves nothing behind.
 */
export const run = Effect.fn("KinCardActions.run")(function* (
  tap: ActionTap,
  plan: CardPlan,
  deps: RunDeps,
) {
  if (plan.kind === "let_talk") return yield* runRoute(tap, plan);
  if (plan.kind === "recommend") return yield* runRecommend(tap, plan);
  if (plan.kind === "mail_rule") return yield* notAllowed("Answer the mail rule on its own card.");
  if (plan.kind === "bill_sender") {
    yield* BillSenders.decide(
      tap.orgId,
      tap.personId,
      plan.address,
      plan.state,
      tap.widget.widgetId,
    );
    return BillSenders.decisionOutcome(plan.state, plan.address);
  }
  if (plan.kind === "leaver") return yield* runLeaver(tap, plan, deps.chat);
  if (plan.kind === "undo_repaid") return yield* runOne(tap, plan, deps, []);
  if (isFactCard(plan)) return yield* runFactCard(tap, plan, deps.records);
  if (isQuiet(plan)) return yield* runQuiet(tap, plan);
  if (isAnswered(plan)) return yield* runAnswered(tap, plan, deps.chat);
  if (isTaken(plan))
    return yield* runTaken(
      {
        orgId: tap.orgId,
        personId: tap.personId,
        chatId: tap.widget.chatId,
        widgetId: tap.widget.widgetId,
      },
      plan,
      deps.records,
    );
  if (plan.kind !== "take_default") return yield* runOne(tap, plan, deps, []);
  const row = yield* readQuestion(tap.orgId, plan.questionId);
  if (row !== undefined && row.personId !== tap.personId)
    return yield* notAllowed("Only the person it was asked of can answer this question.");
  if (
    row === undefined ||
    row.state !== "open" ||
    row.agentId !== plan.draw.agentId ||
    row.defaultLabel !== plan.label
  )
    return nothingDone(`${quoted(plan.question)} isn't open as it was`);
  if ((yield* defaultSource(tap.orgId, row, plan.optionId))?.widgetId !== plan.widgetId)
    return nothingDone(`the card that asked ${quoted(plan.question)} is gone or changed`);
  const why = yield* drawHolds(tap.orgId, plan.draw);
  if (why !== undefined) return nothingDone(why);
  // Both draws must still hold: the card that asked, and this one that takes its default.
  const done =
    plan.final === null
      ? undefined
      : yield* runOne(tap, plan.final, deps, [plan.draw], [plan.widgetId]);
  if (done?.title === NOTHING_DONE) return done;
  yield* answerCard(
    {
      orgId: tap.orgId,
      widgetId: plan.widgetId,
      personId: tap.personId,
      label: plan.label,
      now: tap.now,
    },
    deps.chat,
  );
  const went = { title: `Went with ${quoted(plan.label, 40)}`, text: "Answered on a later card." };
  for (const widgetId of new Set([row.widgetId, row.raiseWidgetId]))
    if (widgetId !== null && widgetId !== tap.widget.widgetId)
      yield* deps.chat.closeReplaced({
        orgId: tap.orgId,
        widgetId: KinWidgetId.make(widgetId),
        outcome: went,
      });
  return done ?? { title: went.title, text: `Answered ${quoted(plan.question)} with its default.` };
});

/** Why closing this task does more than Undo puts back: its next comes, or its hand-back clears. */
const outgrowsUndo = (row: {
  readonly repeat: string | null;
  readonly handedBack: number | null;
}) =>
  repeatOf(row.repeat) !== undefined
    ? ("repeats" as const)
    : row.handedBack !== null
      ? ("handed_back" as const)
      : undefined;

/** Why Kin won't take a done or drop as a question's default at its day, known when it is asked. */
export const untakenAtDay = Effect.fn("KinCardActions.untakenAtDay")(function* (
  orgId: KinOrgId,
  plan: CardPlan,
) {
  if (!takesAsDefault(plan)) return undefined;
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ repeat: string | null; handedBack: number | null }>`SELECT
      repeat_json AS repeat,
      CASE WHEN state IN ('done', 'dropped') THEN NULL ELSE handed_back_at END AS "handedBack"
    FROM kin_records
    WHERE org_id = ${orgId} AND record_id = ${plan.recordId}`;
  return row === undefined ? undefined : outgrowsUndo(row);
});

/**
 * A question's sealed done or drop, taken at its day as the asker, marked as its default
 * (`takenFor`), while the task is as offered and its drawer still could. False otherwise, or when
 * closing does more than Undo puts back: a repeating task's next (`KinRecords.spawnNext`), a
 * handed-back one's mark; or when putting it back would be refused.
 */
export const takeAtDay = Effect.fn("KinCardActions.takeAtDay")(function* (
  orgId: KinOrgId,
  plan: CardPlan,
  question: Pick<
    QuestionRow,
    "questionId" | "agentId" | "chatId" | "widgetId" | "raiseWidgetId" | "askedAt"
  >,
  records: KinRecords["Service"],
) {
  if (!takesAsDefault(plan) || plan.draw.agentId !== question.agentId) return false;
  const state = plan.kind === "done" ? "done" : "dropped";
  const row = yield* recordRow(orgId, { recordId: plan.recordId });
  if (row === undefined || row.rev !== plan.rev) return false;
  const sql = yield* SqlClient.SqlClient;
  const [more] = yield* sql<{
    repeat: string | null;
    handedBack: number | null;
    waitingKind: string | null;
    waitingId: string | null;
  }>`SELECT repeat_json AS repeat,
      CASE WHEN state IN ('done', 'dropped') THEN NULL ELSE handed_back_at END AS "handedBack",
      waiting_on_kind AS "waitingKind", waiting_on_id AS "waitingId" FROM kin_records
    WHERE org_id = ${orgId} AND record_id = ${row.recordId}`;
  if (more === undefined || outgrowsUndo(more) !== undefined) return false;
  // Undo writes back who it waited on, which `update` checks is still here to wait on.
  if (more.waitingKind !== null && more.waitingId !== null) {
    const waits =
      more.waitingKind === "agent"
        ? { _tag: "agent" as const, agentId: KinAgentId.make(more.waitingId) }
        : { _tag: "person" as const, personId: KinPersonId.make(more.waitingId) };
    const back = yield* records
      .principalExists(orgId, waits, "to wait on")
      .pipe(Effect.as(true), Effect.catchTags({ KinChatError: () => Effect.succeed(false) }));
    if (!back) return false;
  }
  if ((yield* drawHolds(orgId, plan.draw)) !== undefined) return false;
  if (!(yield* teamMay(orgId, plan.draw, row, state))) return false;
  // A person's change since it was asked, or since it was offered, waits for its person.
  return yield* records
    .update(
      orgId,
      {
        actor: { _tag: "agent", agentId: question.agentId },
        via: "lead",
        chatId: question.chatId,
        // Its own cards say what Kin went with, not that the task closed under them.
        answering: [question.widgetId, question.raiseWidgetId].filter((id) => id !== null),
        since: { at: question.askedAt, woke: [] },
      },
      row.key,
      { state },
      plan.rev,
      takenFor(question.questionId),
    )
    .pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason === "conflict" || isHelperRefusal(error),
        () => Effect.succeed(false),
      ),
    );
});

/** A start the queue refused after its run moved: the whole tap rolls back, and says so. */
const notStarted = (title: string) =>
  new KinChatError({
    reason: "conflict",
    message: `${quoted(title)} couldn't start just now, so nothing changed. Try again.`,
  });

/**
 * One sealed action, as this tap: a catalogue entry's check and run, or a deferral's start. The
 * draws it stands on are its own and those of any card it answers for.
 */
const runOne = Effect.fn("KinCardActions.runOne")(function* (
  tap: ActionTap,
  plan: Exclude<CardPlan, { readonly kind: "take_default" }>,
  deps: RunDeps,
  also: ReadonlyArray<CardDraw>,
  alsoAnswering: ReadonlyArray<string> = [],
) {
  const { orgId, personId } = tap;
  const ownerLevelAsk = Option.exists(
    decodeChoiceState(tap.widget.state),
    (card) => card.askId !== undefined && card.addressedTo?.kind === "owner_level",
  );
  const own =
    "draw" in plan ? [ownerLevelAsk ? { ...plan.draw, people: [personId] } : plan.draw] : [];
  const draws = [...own, ...also];
  const owner = yield* ownerLevel(orgId, personId);
  const entry = entryFor(plan);
  if (entry !== undefined)
    return yield* runTap(entry, plan, {
      tap,
      records: deps.records,
      chat: deps.chat,
      owner,
      draws,
      answering: [tap.widget.widgetId, ...alsoAnswering],
      values: tap.checkedSent === undefined ? {} : { checkedSent: tap.checkedSent },
    });
  switch (plan.kind) {
    case "start": {
      if (!owner || tap.memberId === undefined)
        return yield* notAllowed("Only an owner can start this.");
      const sql = yield* SqlClient.SqlClient;
      const [runRow] = yield* sql<{ state: string; dueAt: number | null }>`SELECT state,
          due_at AS "dueAt" FROM kin_deferral_runs
        WHERE org_id = ${orgId} AND item_id = ${plan.itemId}`;
      if (
        runRow === undefined ||
        !PENDING_RUNS.includes(runRow.state) ||
        runRow.dueAt !== plan.dueAt
      )
        return nothingDone(`${quoted(plan.title)} isn't waiting to start any more`);
      const why = yield* drawsHold(orgId, draws);
      if (why !== undefined) return nothingDone(why);
      if (yield* (yield* KinDeferralStopSwitch).isStopped(orgId))
        return nothingDone("Avalon Flow's deferred work is stopped");
      const card = yield* deferralCard(orgId, plan.itemId);
      if (card === undefined) return nothingDone(`${quoted(plan.title)} is no longer open`);
      const item = {
        ...(plan.chat === null ? {} : { chat: KinChatId.make(plan.chat) }),
        ...(plan.sourceEvent === null ? {} : { source_event: KinEventId.make(plan.sourceEvent) }),
      };
      if ((yield* deferralLead(sql, orgId, item)) === undefined)
        return nothingDone("no agent can take it now");
      // The same start a fire or a [Start now] makes: one `deferral.due`, keyed by the due fire.
      // It returns false only before it writes; a refusal after the run moved fails the tap.
      const started = yield* (yield* makeDeferralStarter)({
        orgId,
        itemId: KinMemoryItemId.make(plan.itemId),
        dueAt: plan.dueAt,
        card,
        provenance: { _tag: "human", personId, memberId: tap.memberId },
        at: tap.now,
        now: tap.now,
        from: runRow.state,
        item,
      }).pipe(
        Effect.catchTags({
          KinEventQueueConflict: () => Effect.fail(notStarted(plan.title)),
          KinEventQueueRetiredAgent: () => Effect.fail(notStarted(plan.title)),
          KinEventQueueUnknownAgent: () => Effect.fail(notStarted(plan.title)),
          KinEventQueueUnknownEvent: () => Effect.fail(notStarted(plan.title)),
        }),
      );
      if (!started) return nothingDone(`${quoted(plan.title)} couldn't start`);
      return { title: "Started", text: `Started ${quoted(plan.title)}.` };
    }
    default:
      return yield* notAllowed("That action can't run from a card.");
  }
});
