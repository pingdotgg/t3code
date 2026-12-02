// @effect-diagnostics-next-line nodeBuiltinImport:off -- computes the old card fixture key.
import * as NodeCrypto from "node:crypto";
import { KinChatError, KinChoiceOption, KinTrimmedText, KinWakeupId } from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinServer } from "../KinServer.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { resolveLead } from "../lead/LeadMemory.ts";
import { KinLevelGate } from "../lead/LevelGate.ts";
import { wordOf } from "../pulse/holds.ts";
import { laneFor } from "../reply/replyLane.ts";
import * as CardActions from "../widgets/cardActions.ts";
import * as CardPlans from "../widgets/cardPlans.ts";
import * as ChoiceCard from "../widgets/choiceCard.ts";
import { askPerson, AskPersonInput } from "./askPerson.ts";
import { reopenAsked, turnTaskKeys } from "./cardTask.ts";
import * as Questions from "./openQuestions.ts";
import { normaliseAbout } from "./rules.ts";

const LegacyAskInput = Schema.Struct({
  ...ChoiceCard.AskInput.fields,
  options: Schema.Array(
    Schema.Struct({
      label: KinChoiceOption.fields.label,
      kind: KinChoiceOption.fields.kind,
      action: Schema.optional(CardPlans.CardActionInput),
    }),
    // Fewer than two is refused in the handler, with what to do instead (`FEWER_THAN_TWO`).
  ).check(Schema.isMaxLength(4)),
  default: KinTrimmedText.check(Schema.isMaxLength(80)),
  by: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(10))),
  about: Schema.optional(
    Schema.Array(KinTrimmedText.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(8)),
  ),
  intent: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(120))),
});
const LegacyCloseInput = Schema.Struct({
  question: KinTrimmedText.check(Schema.isMaxLength(40)),
  outcome: Schema.Literals(["answered", "withdrawn"]),
  answer: Schema.optional(KinTrimmedText.check(Schema.isMaxLength(200))),
});

const isKinChatError = Schema.is(KinChatError);
const decodeLegacyAsk = Schema.decodeUnknownEffect(LegacyAskInput);
const decodeLegacyClose = Schema.decodeUnknownEffect(LegacyCloseInput);
const decodeLegacyPersonAsk = Schema.decodeUnknownEffect(AskPersonInput);
const LegacyResult = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const encodeLegacyResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLegacyResult = Schema.decodeUnknownEffect(LegacyResult);

/** Draws a pre-upgrade card to exercise its original settlement path. Never registered as a tool. */
const makeLegacyAsk = Effect.fn("Test.legacyAsk")(function* (
  scope: McpInvocationScope,
  input: typeof LegacyAskInput.Type,
) {
  if (input.options.length < 2)
    return yield* new KinChatError({
      reason: "invalid_state",
      message: ChoiceCard.FEWER_THAN_TWO,
    });
  const lead = yield* resolveLead(scope);
  const wakeupId = KinWakeupId.make(lead.wakeupId);
  const lane = yield* laneFor({ orgId: lead.orgId, agentId: lead.agentId, wakeupId });
  if (Option.isNone(lane))
    return yield* new KinChatError({
      reason: "not_found",
      message: "Avalon Flow record not found.",
    });
  // An identical call in the same wake-up is a retry and returns the same card.
  const key = NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");
  const { default: chosen, by, about, intent, ...card } = input;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const chatId = lane.value.chatId;
  // Each action is checked as this turn could do it; its button and line are the server's own.
  const drawAll = Effect.forEach(card.options, (option) =>
    option.action === undefined ? Effect.undefined : CardActions.draw(lead, chatId, option.action),
  );
  const drawn = yield* drawAll;
  const alternatives = drawn.flatMap((one) => {
    const option = one === undefined ? undefined : CardActions.ordinaryExpenseOption(one.plan);
    return option === undefined ? [] : [option];
  });
  const offered = [...drawn, ...alternatives];
  const asked = {
    ...card,
    options: [...card.options, ...alternatives.map(({ label }) => ({ label }))],
    actions: offered,
  };
  const options = ChoiceCard.choiceCardState(asked).options;
  const room = ChoiceCard.detailRoom(options);
  if (card.detail !== undefined && card.detail.trim() !== "" && card.detail.length > room)
    return yield* new KinChatError({
      reason: "invalid_state",
      message: ChoiceCard.detailTooLong(card.detail.length, room),
    });
  const plans = options.flatMap((option, index) => {
    const one = offered[index];
    return one === undefined ? [] : [{ optionId: option.optionId, plan: one.plan }];
  });
  // The default may name an option by the agent's words or by the server's button; "none"
  // is read first, so no option's label can take it.
  const wanted = ChoiceCard.readAs(chosen);
  const none = wanted === "none";
  const names = (label: string) => ChoiceCard.readAs(label) === wanted;
  const named = none
    ? []
    : asked.options.flatMap((option, index) =>
        names(option.label) || names(options[index]!.label) ? [index] : [],
      );
  if (plans.length > 0) {
    const labels = options.map((option) => ChoiceCard.readAs(option.label));
    const twice = options.find((_, index) => labels.indexOf(labels[index]!) !== index);
    if (twice !== undefined)
      return yield* new KinChatError({
        reason: "invalid_state",
        message: `Two options would read “${twice.label}”. Avalon Flow labels an option with an action by what it does; give the others their own words.`,
      });
    if (named.length > 1)
      return yield* new KinChatError({
        reason: "invalid_state",
        message: `default “${chosen}” names more than one option. Give each option its own label.`,
      });
  }
  const at = named[0];
  const defaultPlan = at === undefined ? undefined : offered[at]?.plan;
  // A refused repeat posts nothing; an allowed one is stored in its card's own transaction.
  const planned = yield* Questions.planAsk({
    orgId: lead.orgId,
    agentId: lead.agentId,
    chatId,
    key: `${wakeupId}:${key}`,
    question: card.question,
    labels: options.map((option) => option.label),
    default: none ? "none" : at === undefined ? chosen : options[at]!.label,
    by,
    about,
    intent,
    now,
    acts: defaultPlan,
    held:
      defaultPlan === undefined
        ? undefined
        : yield* CardActions.untakenAtDay(lead.orgId, defaultPlan),
    ownerLevelAsked:
      (yield* wordOf({ orgId: lead.orgId, agentId: lead.agentId, wakeupId }))?.ownerLevel === true,
    wakeupId,
    detail: card.detail,
  });
  // Asked in a task's own turn, the card is about that task too: it can't close under it.
  const turn = { orgId: lead.orgId, agentId: lead.agentId, wakeupId };
  const plan =
    planned === undefined
      ? undefined
      : {
          ...planned,
          about: normaliseAbout([...planned.about, ...(yield* turnTaskKeys(turn))]),
        };
  // Drawn again inside the card's transaction: what was checked is what is stored.
  const recheck = drawAll.pipe(
    Effect.flatMap((again) =>
      again.every((one, index) => JSON.stringify(one?.plan) === JSON.stringify(drawn[index]?.plan))
        ? Effect.void
        : Effect.fail(
            new KinChatError({
              reason: "invalid_state",
              message: "What an option names changed while its card was made. Ask again.",
            }),
          ),
    ),
    Effect.mapError((error) =>
      isKinChatError(error)
        ? error
        : new KinChatError({ reason: "unavailable", message: "Avalon Flow is unavailable." }),
    ),
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const result = yield* (yield* KinLevelGate).ask(
    { ...lead, wakeupId },
    {
      ...asked,
      ...(plan === undefined ? {} : { untilAnswered: true as const }),
      ...(plans.length === 0 ? {} : { recheck }),
      chatId,
      clientMessageId: `kin-ask:${wakeupId}:${key.slice(0, 32)}`,
    },
    plan === undefined && plans.length === 0
      ? undefined
      : (widget) =>
          Effect.gen(function* () {
            if (plan !== undefined)
              yield* Questions.recordAsk(plan, { widgetId: widget.widgetId, options });
            yield* CardPlans.sealPlans({
              orgId: lead.orgId,
              chatId,
              widgetId: widget.widgetId,
              plans,
              now,
            });
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  );
  if (plan !== undefined)
    yield* reopenAsked({ ...turn, personId: plan.personId, about: plan.about });
  return plan === undefined
    ? {
        widgetId: result.widgetId,
        messageId: result.messageId,
        untaken: "group" as const,
        note: ChoiceCard.NOTHING_TIMED,
      }
    : {
        widgetId: result.widgetId,
        messageId: result.messageId,
        question: plan.questionId,
        by: DateTime.formatIso(DateTime.makeUnsafe(plan.dueAt)),
        ...(plan.untaken === undefined ? {} : { untaken: plan.untaken }),
        ...(plan.note === undefined ? {} : { note: plan.note }),
      };
});

const closeLegacyAsk = Effect.fn("Test.closeLegacyAsk")(function* (
  scope: McpInvocationScope,
  input: typeof LegacyCloseInput.Type,
) {
  const lead = yield* resolveLead(scope);
  const wakeupId = KinWakeupId.make(lead.wakeupId);
  const lane = yield* laneFor({ orgId: lead.orgId, agentId: lead.agentId, wakeupId });
  const row = yield* Questions.readQuestion(lead.orgId, input.question);
  const asked =
    row === undefined || Option.isNone(lane)
      ? undefined
      : yield* Questions.personOfChat(lead.orgId, lane.value.chatId);
  // Its asker, or a turn in a chat with its person, finds it; only its asker closes it.
  if (row === undefined || (row.agentId !== lead.agentId && asked !== row.personId))
    return yield* new KinChatError({
      reason: "not_found",
      message:
        "No such open question of yours; your seat lists them. A card that asks someone and isn't your question has its own Dismiss for them; a Confirm card has its own Cancel.",
    });
  const services = Option.getOrThrow((yield* KinServer).services);
  const closed = yield* (yield* SqlClient.SqlClient).withTransaction(
    Questions.closeQuestion(
      {
        orgId: lead.orgId,
        agentId: lead.agentId,
        wakeupId,
        questionId: row.questionId,
        outcome: input.outcome,
        answer: input.answer,
        now: yield* Clock.currentTimeMillis,
      },
      Context.get(services, KinChatService),
      Context.get(services, KinEventQueue),
    ),
  );
  return {
    question: closed.questionId,
    state: closed.state,
    ...(!closed.changed || closed.note === undefined ? {} : { note: closed.note }),
  };
});

const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.match(effect, {
    onSuccess: (value) => ({ ok: true, value: value as Record<string, unknown> }),
    onFailure: (value) => ({ ok: false, value: value as Record<string, unknown> }),
  });

export const legacyAskCall = Effect.fn("Test.legacyAskCall")(function* (
  scope: McpInvocationScope,
  name: string,
  args: unknown,
) {
  const legacy =
    name === "legacy_ask"
      ? capture(Effect.flatMap(decodeLegacyAsk(args), (input) => makeLegacyAsk(scope, input)))
      : name === "legacy_ask_close"
        ? capture(Effect.flatMap(decodeLegacyClose(args), (input) => closeLegacyAsk(scope, input)))
        : name === "legacy_ask_person"
          ? capture(
              Effect.gen(function* () {
                const lead = yield* resolveLead(scope);
                return yield* askPerson(
                  { ...lead, wakeupId: KinWakeupId.make(lead.wakeupId) },
                  yield* decodeLegacyPersonAsk(args),
                  { chat: yield* KinChatService, gate: yield* KinLevelGate },
                );
              }),
            )
          : undefined;
  if (legacy === undefined) return undefined;
  const result = yield* legacy;
  const text = yield* encodeLegacyResult(result.value).pipe(Effect.orDie);
  return { ok: result.ok, text, value: yield* decodeLegacyResult(text).pipe(Effect.orDie) };
});
