import {
  KIN_ASK_BLOCKS_VERSION,
  KIN_CHOICE_DISMISS_ACTION,
  KinAskBlocks,
  type KinAskId,
  KinChatError,
  KinChatId,
  KinChoiceCardState,
  KinEventId,
  KinMessageId,
  KinPersonId,
  type KinAgentId,
  type KinAskSubmit,
  type KinChoiceOutcome,
  type KinOrgId,
  type KinWakeupId,
  type KinWidget,
  type KinWidgetId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { KinChatHub } from "../chat/KinChatHub.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService, type ServiceError } from "../chat/KinChatService.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { markPrivate, privateTo } from "../connections/privateTurn.ts";
import { DAY_MS } from "../durations.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { mayReadChat, turnAsker } from "../lead/Audience.ts";
import { outsideStamp, stampEvent, storedStamp } from "../lead/OutsideContent.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { hoursStartAfter } from "../triggers/quietHours.ts";
import {
  ASK_ACTIONS,
  isCompanyAskPlan,
  isStalePlan,
  planFor,
  sealPlans,
  type CardPlan,
} from "../widgets/cardPlans.ts";
import { choiceCardState, type AskInput } from "../widgets/choiceCard.ts";
import { personClock, personOfChat } from "./openQuestions.ts";

type Recipient = KinPersonId | { readonly level: "owner" };
type Ending = "answered" | "withdrawn" | "replaced" | "expired" | "moot";
type Open = Pick<AskInput, "question" | "detail" | "options"> & {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly askerChatId: KinChatId;
  readonly to: Recipient;
  readonly blocks?: KinAskBlocks;
  readonly plans?: ReadonlyArray<
    { readonly plan: CardPlan; readonly label: string; readonly line: string } | undefined
  >;
  readonly about: ReadonlyArray<string>;
  readonly dueAt?: number;
  readonly clientId: string;
  readonly wakeupId?: KinWakeupId;
  readonly extras?: Pick<
    AskInput,
    "image" | "send" | "askedBy" | "whileOpen" | "draft" | "draftDoc"
  >;
};
type Answer = KinAskSubmit & {
  readonly orgId: KinOrgId;
  readonly askId: KinAskId;
  readonly personId: KinPersonId;
} & (
    | {
        readonly via: "tap";
        readonly revision: number;
        readonly dismiss?: true;
        readonly run: (plan: CardPlan) => Effect.Effect<KinChoiceOutcome, ServiceError>;
      }
    | { readonly via: "words"; readonly agentId: KinAgentId; readonly words: string }
  );
export type MootInput = {
  readonly orgId: KinOrgId;
  readonly reason:
    | { readonly kind: "record"; readonly key: string; readonly state: string }
    | { readonly kind: "person_removed"; readonly personId: KinPersonId }
    | { readonly kind: "agent_retired"; readonly agentId: KinAgentId }
    | { readonly kind: "chat_cleared"; readonly chatId: KinChatId };
};
type AskRow = {
  orgId: KinOrgId;
  askId: KinAskId;
  agentId: KinAgentId;
  askerChatId: KinChatId;
  personId: KinPersonId;
  recipient: "person" | "owner_level";
  chatId: KinChatId;
  widgetId: KinWidgetId;
  question: string;
  dueAt: number;
  expiresAt: number;
  toldAt: number;
  askedAt: number;
  agentName: string;
  personName: string;
  chatName: string;
  buttons: string;
  protected: 0 | 1;
  ending: Ending | null;
  answer: string | null;
};
const columns = `org_id AS "orgId", ask_id AS "askId", agent_id AS "agentId",
  asker_chat_id AS "askerChatId", person_id AS "personId", recipient, chat_id AS "chatId",
  widget_id AS "widgetId", question, due_at AS "dueAt", expires_at AS "expiresAt",
  told_at AS "toldAt", asked_at AS "askedAt", agent_name AS "agentName", person_name AS "personName",
  chat_name AS "chatName", buttons_json AS buttons, protected, ending, answer_json AS answer`;

const notFound = new KinChatError({ reason: "not_found", message: "Kin record not found." });
const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
const notAllowed = new KinChatError({ reason: "not_allowed", message: "This ask is not for you." });
const changed = new KinChatError({
  reason: "widget_changed",
  message: "This card changed or was answered. Look at it again.",
});
const unavailable = new KinChatError({ reason: "unavailable", message: "Kin is unavailable." });
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const day = (ms: number) => iso(ms).slice(0, 10);
const decodeCard = Schema.decodeUnknownEffect(KinChoiceCardState);
const decodeBlocks = Schema.decodeUnknownEffect(KinAskBlocks);
const StringList = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeButtons = Schema.decodeUnknownEffect(StringList);
const encodeStrings = Schema.encodeEffect(StringList);
const StoredAnswer = Schema.Struct({
  name: Schema.String,
  button: Schema.String,
  dismissed: Schema.optionalKey(Schema.Literal(true)),
  words: Schema.optionalKey(Schema.String),
  values: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  attachmentId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
});
const AnswerJson = Schema.fromJsonString(StoredAnswer);
const encodeAnswer = Schema.encodeEffect(AnswerJson);
const decodeAnswer = Schema.decodeUnknownEffect(AnswerJson);
const privateStampKey = (key: string) => "ask-private:" + key;
const askStampKey = (askId: KinAskId) => `ask-source:${askId}`;
type Request = Pick<Open, "orgId" | "agentId" | "wakeupId" | "clientId">;

const personName = Effect.fn("KinAsks.personName")(function* (
  orgId: KinOrgId,
  personId: KinPersonId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [person] = yield* sql<{ name: string }>`SELECT display_name AS name FROM kin_people
    WHERE org_id = ${orgId} AND person_id = ${personId} AND removed_at IS NULL`;
  return person?.name;
});

const mayAnswer = Effect.fn("KinAsks.mayAnswer")(function* (ask: AskRow, personId: KinPersonId) {
  if (ask.recipient === "person" && ask.personId !== personId) return false;
  if ((yield* personName(ask.orgId, personId)) === undefined) return false;
  return ask.protected === 0 && ask.recipient === "person"
    ? true
    : yield* ownerLevel(ask.orgId, personId);
});

const opened = Effect.fn("KinAsks.opened")(function* (row: AskRow) {
  return {
    askId: row.askId,
    where: {
      chatName: row.chatName,
      personName: row.personName,
      ownerLevel: row.recipient === "owner_level",
    },
    toldAt: iso(row.toldAt),
    buttons: yield* decodeButtons(row.buttons),
  };
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const queue = yield* Effect.serviceOption(KinEventQueue);
  const clock = yield* Clock.Clock;
  const context = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(Clock.Clock, clock),
    );
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    context(sql.withTransaction(effect));
  const required = <A>(value: Option.Option<A>) =>
    Effect.fromOption(value).pipe(Effect.mapError(() => notFound));

  const byId = (orgId: KinOrgId, askId: KinAskId) =>
    sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks WHERE org_id = ${orgId} AND ask_id = ${askId}`;

  const findRequest = Effect.fn("KinAsks.findRequest")(function* (input: Request) {
    const key = yield* encodeStrings([input.wakeupId ?? "", input.clientId]);
    const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND request_key = ${key}`;
    return { key, row };
  });

  const retry = Effect.fn("KinAsks.retry")(function* (input: Request) {
    const { row } = yield* findRequest(input);
    return row === undefined ? undefined : { ...(yield* opened(row)), retry: true as const };
  }, context);

  const outbox = Effect.fn("KinAsks.outbox")(function* (
    row: AskRow,
    ending: Ending | "due",
    now: number,
  ) {
    if (Option.isNone(queue)) return yield* unavailable;
    const dedupeKey = `ask:${row.askId}:${ending}`;
    const eventId = KinEventId.make(`${row.orgId}:${dedupeKey}`);
    yield* stampEvent(row.orgId, eventId, yield* storedStamp(row.orgId, askStampKey(row.askId)));
    yield* stampEvent(
      row.orgId,
      privateStampKey(eventId),
      yield* storedStamp(row.orgId, privateStampKey(row.askId)),
    );
    yield* queue.value.enqueue({
      _tag: "deferral.due",
      eventId,
      orgId: row.orgId,
      agentId: row.agentId,
      receivedAt: DateTime.makeUnsafe(now),
      provenance: { _tag: "system" },
      dedupeKey,
      chatId: row.askerChatId,
      subject: { type: "ask", askId: row.askId, ending },
      lateByMs: 0,
    });
  });

  const end = Effect.fn("KinAsks.end")(function* (
    row: AskRow,
    ending: Ending,
    now: number,
    outcome: KinChoiceOutcome,
    extra?: {
      readonly answer?: {
        readonly saved: typeof StoredAnswer.Type;
        readonly personId: KinPersonId;
        readonly button: string;
        readonly via: "tap" | "words";
      };
      readonly replacedBy?: KinWidgetId;
    },
  ) {
    const answer = extra?.answer;
    const at = iso(now);
    yield* sql`UPDATE kin_asks SET ending = ${ending}, ended_at = ${now},
      answer_json = ${answer === undefined ? null : yield* encodeAnswer(answer.saved)}
      WHERE org_id = ${row.orgId} AND ask_id = ${row.askId}`;
    const stored = yield* repo.getWidget(row);
    if (Option.isSome(stored) && stored.value.closedAt === null) {
      const widget = stored.value;
      const card = yield* decodeCard(widget.state);
      const updated = yield* repo.updateWidget({
        ...widget,
        audience: "chat",
        state: {
          ...card,
          outcome,
          ...(outcome.alone === true ? { detail: null } : {}),
          ...(extra?.replacedBy === undefined
            ? {}
            : { replaced: true, replacedBy: { widgetId: extra.replacedBy } }),
          ...(answer === undefined
            ? {}
            : {
                decidedBy: { personId: answer.personId, name: answer.saved.name.slice(0, 200) },
                ...(answer.via !== "tap"
                  ? {}
                  : {
                      answer: {
                        optionId: answer.button,
                        personId: answer.personId,
                        via: "tap",
                        emoji: null,
                        answeredAt: at,
                      },
                    }),
              }),
        } satisfies KinChoiceCardState,
        awaiting: [],
        expectedRevision: widget.revision,
        closedAt: at,
        updatedAt: at,
      });
      yield* sql.afterCommit(
        hub.publish({ type: "widget.updated", orgId: row.orgId, widget: updated }),
      );
    }
    for (const item of yield* repo.waitingForWidget(row)) {
      const resolved = { ...item, resolution: ending, resolvedAt: at };
      if (yield* repo.resolveWaiting(resolved))
        yield* sql.afterCommit(
          hub.publish({ type: "waiting.updated", orgId: row.orgId, item: resolved }),
        );
    }
    yield* outbox(row, ending, now);
  });

  const open = Effect.fn("KinAsks.open")(function* (input: Open) {
    const chat = yield* KinChatService;
    const { orgId, agentId, askerChatId } = input;
    const { key: requestKey, row: previous } = yield* findRequest(input);
    if (previous !== undefined) return { ...(yield* opened(previous)), retry: true as const };
    if (Option.isNone(queue)) return yield* unavailable;
    let source: string | undefined;
    let privatePerson: string | null = null;
    if (input.wakeupId !== undefined) {
      const running = yield* sql`SELECT 1 FROM kin_wakeups
        WHERE org_id = ${orgId} AND agent_id = ${agentId} AND wakeup_id = ${input.wakeupId}
          AND status = 'running'`;
      if (running.length === 0) return yield* notAllowed;
      source = yield* outsideStamp({ orgId, wakeupId: input.wakeupId });
      privatePerson = yield* privateTo({ orgId, wakeupId: input.wakeupId });
      if (source !== undefined || privatePerson !== null) {
        const asker = yield* turnAsker({ orgId, agentId, wakeupId: input.wakeupId });
        if (
          typeof input.to !== "string" ||
          asker !== input.to ||
          (privatePerson !== null && privatePerson !== asker) ||
          (yield* personOfChat(orgId, askerChatId)) !== asker
        )
          return yield* invalid("An ask can't carry information from outside the company.");
      }
    }

    const [agent] = yield* sql<{
      agentName: string;
      ownerPersonId: KinPersonId;
      threadId: ThreadId;
    }>`
      SELECT COALESCE(l.name, a.display_name) AS "agentName", a.owner_person_id AS "ownerPersonId",
        l.thread_id AS "threadId" FROM kin_leads l JOIN kin_agents a
        ON a.org_id = l.org_id AND a.agent_id = l.agent_id AND a.retired_at IS NULL
      JOIN kin_chat_members m ON m.org_id = a.org_id AND m.agent_id = a.agent_id
        AND m.chat_id = ${askerChatId} AND m.left_at IS NULL
      JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id AND c.archived_at IS NULL
      WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId} AND l.thread_id IS NOT NULL`;
    if (agent === undefined) return yield* notFound;
    const notAPerson =
      "That's a question for the group: write it in the chat. A card asks one person.";
    if (typeof input.to !== "string" && input.to?.level !== "owner")
      return yield* invalid(notAPerson);
    const owner = typeof input.to !== "string";
    const personId = owner ? agent.ownerPersonId : input.to;
    const name = yield* personName(orgId, personId);
    if (name === undefined) return yield* invalid(notAPerson);
    const person = { _tag: "person", orgId, personId } as const;
    const plans = input.plans ?? [];
    const protectedAsk = plans.some(
      (one) => one !== undefined && (isCompanyAskPlan(one.plan) || one.plan.kind === "create_list"),
    );
    const supportedPlan = (plan: CardPlan) =>
      isCompanyAskPlan(plan) || Object.values(ASK_ACTIONS).some((kind) => kind === plan.kind);
    if (
      plans.some(
        (one, i) =>
          one !== undefined &&
          (i >= input.options.length ||
            !supportedPlan(one.plan) ||
            !("draw" in one.plan) ||
            one.plan.draw.agentId !== agentId),
      ) ||
      (owner && !plans.some((one) => one !== undefined && isCompanyAskPlan(one.plan))) ||
      input.extras?.send !== undefined
    )
      return yield* invalid("This action can't run from an ask.");
    if (protectedAsk && !(yield* ownerLevel(orgId, personId))) return yield* notAllowed;

    const recipient = owner ? "owner_level" : "person";
    const personNameForCard = owner ? "the owners" : name;
    const about = [...new Set(input.about.map((key) => key.trim().toUpperCase()).filter(Boolean))];
    const now = yield* Clock.currentTimeMillis;
    if (about.length > 0) {
      const [dismissed] = yield* sql<{ until: number }>`SELECT ended_at + ${7 * DAY_MS} AS until
        FROM kin_asks WHERE org_id = ${orgId} AND recipient = ${recipient} AND person_id = ${personId}
          AND ending = 'answered' AND json_extract(answer_json, '$.dismissed') = 1
          AND ended_at > ${now - 7 * DAY_MS}
          AND EXISTS (SELECT 1 FROM json_each(about_json) WHERE value IN ${sql.in(about)})
        ORDER BY ended_at DESC LIMIT 1`;
      if (dismissed !== undefined)
        return yield* invalid(
          `This ask was dismissed. Ask again on or after ${day(dismissed.until)}.`,
        );
    }
    const existing = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${orgId} AND agent_id = ${agentId} AND recipient = ${recipient}
        AND person_id = ${personId} AND ending IS NULL ORDER BY serial`;
    const replacing =
      about.length === 0
        ? []
        : yield* sql<AskRow>`SELECT ${sql.literal(columns)}
      FROM kin_asks WHERE org_id = ${orgId} AND agent_id = ${agentId}
        AND ending IS NULL
        AND EXISTS (SELECT 1 FROM json_each(about_json) WHERE value IN ${sql.in(about)})
      ORDER BY serial`;
    if (
      existing.length -
        replacing.filter((row) => row.personId === personId && row.recipient === recipient)
          .length >=
      5
    )
      return yield* invalid(
        `${personNameForCard} already has 5 open questions from you: close one first (its id is in Waiting).`,
      );

    const home = yield* chat.createDirect(person, { orgId, agentId });
    if ((yield* personOfChat(orgId, home.chatId)) !== personId) return yield* notFound;
    if ((source !== undefined || privatePerson !== null) && home.chatId !== askerChatId)
      return yield* notAllowed;
    const { zone, work } = yield* personClock(orgId, personId);
    const zoned = DateTime.makeZonedUnsafe(now, { timeZone: zone });
    const today = DateTime.setParts(zoned, {
      hour: 23,
      minute: 59,
      second: 59,
      millisecond: 999,
    });
    const dueAt =
      input.dueAt ??
      hoursStartAfter(
        { start: "09:00", end: "17:00", days: work?.days ?? [1, 2, 3, 4, 5] },
        zone,
        DateTime.toEpochMillis(today),
      );
    if (dueAt === undefined || !Number.isSafeInteger(dueAt) || dueAt <= now)
      return yield* invalid("The ask needs a due date in the future.");
    const expiresAt = dueAt + 7 * DAY_MS;
    const [next] = yield* sql<{ serial: number }>`SELECT COALESCE(MAX(serial), 0) + 1 AS serial
      FROM kin_asks WHERE org_id = ${orgId}`;
    const serial = next!.serial;
    const askId = `ASK-${serial}`;
    yield* stampEvent(orgId, askStampKey(askId), source);
    yield* stampEvent(orgId, privateStampKey(askId), privatePerson ?? undefined);
    const state = choiceCardState({
      ...input.extras,
      question: input.question,
      options:
        input.options.length === 1
          ? [...input.options, { label: "Reply in words", kind: undefined }]
          : input.options,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      actions: plans,
      untilAnswered: true,
    });
    const blocks = yield* decodeBlocks({
      v: KIN_ASK_BLOCKS_VERSION,
      show: input.blocks?.show ?? [],
      ask: input.blocks?.ask ?? [],
      buttons:
        input.blocks?.buttons.map((button, i) => ({
          ...button,
          ...(plans[i] === undefined
            ? {}
            : {
                label: plans[i].label,
                line: plans[i].line.slice(0, 200),
                ...(protectedAsk ? { protected: true } : {}),
              }),
        })) ??
        state.options.slice(0, input.options.length).map(({ optionId, label }) => ({
          id: optionId,
          label,
          does: "answer" as const,
        })),
      ...(owner ? { status: { text: "Owner or co-owner" } } : {}),
    });
    if (
      (input.blocks !== undefined &&
        (input.blocks.v !== blocks.v || blocks.buttons.length !== input.options.length)) ||
      new Set(blocks.buttons.map((one) => one.id)).size !== blocks.buttons.length ||
      blocks.buttons.some(
        ({ id, does }, i) =>
          state.options.some((option, j) => option.optionId === id && i !== j) ||
          (typeof does === "object" &&
            (!Object.hasOwn(ASK_ACTIONS, does.action) ||
              ASK_ACTIONS[does.action as keyof typeof ASK_ACTIONS] !== plans[i]?.plan.kind)) ||
          (does === "submit" && plans[i] !== undefined),
      )
    )
      return yield* invalid("The ask buttons don't match the actions on the card.");
    for (const attachmentId of [
      ...blocks.show.flatMap((one) => ("attachmentId" in one ? [one.attachmentId] : [])),
      ...(state.image === undefined ? [] : [state.image.attachmentId]),
    ]) {
      const attachment = yield* repo.attachmentChat(attachmentId);
      if (
        Option.isNone(attachment) ||
        attachment.value.orgId !== orgId ||
        attachment.value.chatId !== home.chatId
      )
        return yield* notFound;
    }

    const widget = yield* chat.postAsk(
      { ...agent, _tag: "agent", orgId, agentId, hostPosted: true },
      {
        chatId: home.chatId,
        personId,
        state: {
          ...state,
          askId,
          blocks,
          addressedTo: owner ? { kind: "owner_level" } : { kind: "person", personId },
        },
        clientMessageId: `kin-ask:${askId}`,
      },
    );
    const buttons = state.options.map((one) => one.label);
    const [row] = yield* sql<AskRow>`INSERT INTO kin_asks (org_id, ask_id, serial, agent_id,
      asker_chat_id, person_id, recipient, chat_id, widget_id, request_key, about_json, question,
      due_at, expires_at, told_at, asked_at, agent_name, person_name, chat_name, buttons_json, protected)
      VALUES (${orgId}, ${askId}, ${serial}, ${agentId}, ${askerChatId}, ${personId}, ${recipient},
        ${home.chatId}, ${widget.widgetId}, ${requestKey}, ${yield* encodeStrings(about)}, ${state.question},
        ${dueAt}, ${expiresAt}, ${now}, ${now}, ${agent.agentName}, ${personNameForCard},
        ${home.title ?? agent.agentName}, ${yield* encodeStrings(buttons)}, ${protectedAsk ? 1 : 0})
      RETURNING ${sql.literal(columns)}`;
    yield* sealPlans({
      orgId,
      chatId: home.chatId,
      widgetId: widget.widgetId,
      now,
      plans: plans.flatMap((one, i) =>
        one === undefined ? [] : [{ optionId: state.options[i]!.optionId, plan: one.plan }],
      ),
    });
    yield* chat.addWaiting(person, {
      chatId: home.chatId,
      personId,
      widgetId: widget.widgetId,
      messageId: widget.messageId,
      reason: "question",
    });
    for (const older of replacing)
      yield* end(
        older,
        "replaced",
        now,
        { title: "Replaced", text: "Replaced by a newer question." },
        older.chatId === home.chatId && older.recipient === recipient
          ? { replacedBy: widget.widgetId }
          : undefined,
      );
    if (home.chatId !== askerChatId) {
      yield* chat.notice({
        orgId,
        chatId: askerChatId,
        from: agentId,
        audience: "chat",
        messageId: KinMessageId.make(`kin-ask-ref:${orgId}:${askId}`),
        body: owner
          ? `${agent.agentName} asked the owners a question. The card is in Waiting on you.`
          : `${agent.agentName} asked ${name} a question. The card is in ${name}'s chat with ${agent.agentName}.`,
        askRef: owner ? { askId, personId, ownerLevel: true } : { askId, personId },
      });
    }
    return { ...(yield* opened(row!)), retry: false as const };
  }, transaction);

  const read = Effect.fn("KinAsks.read")(function* (
    askId: KinAskId,
    caller: ReadonlyArray<PersonIdentity>,
  ) {
    for (const person of caller) {
      const [row] = yield* byId(person.orgId, askId);
      if (row === undefined || !(yield* mayAnswer(row, person.personId))) continue;
      if (
        row.recipient === "person" &&
        ((yield* personOfChat(row.orgId, row.chatId)) !== person.personId ||
          Option.isNone(yield* repo.activeMember({ ...row, principal: person })))
      )
        continue;
      const widget = yield* required(yield* repo.getWidget(row));
      return { askId, chatId: row.chatId, widget };
    }
    return yield* notFound;
  }, transaction);

  const ownerTap = Effect.fn("KinAsks.ownerTap")(function* (
    widget: KinWidget,
    personId: KinPersonId,
  ) {
    const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${widget.orgId} AND widget_id = ${widget.widgetId} AND recipient = 'owner_level'`;
    if (row === undefined) return undefined;
    if (!(yield* mayAnswer(row, personId))) return yield* notFound;
    return row.agentId;
  }, context);

  const answer = Effect.fn("KinAsks.answer")(function* (input: Answer) {
    const [row] = yield* byId(input.orgId, input.askId);
    if (row === undefined || !(yield* mayAnswer(row, input.personId))) return yield* notAllowed;
    if (row.ending !== null) return yield* changed;
    const widget = yield* required(yield* repo.getWidget(row));
    const now = yield* Clock.currentTimeMillis;
    if (
      widget.closedAt !== null ||
      now >= row.expiresAt ||
      (input.via === "tap" && widget.revision !== input.revision)
    )
      return yield* changed;
    const card = yield* decodeCard(widget.state);
    if (card.askId !== row.askId || card.answer !== null) return yield* changed;
    const blocks = yield* decodeBlocks(card.blocks);
    const index = blocks.buttons.findIndex((button) => button.id === input.button);
    const dismissed = input.via === "tap" && input.dismiss === true;
    const option =
      input.via === "words" && input.button === "words"
        ? { optionId: "words", label: "Replied in words" }
        : dismissed
          ? { optionId: KIN_CHOICE_DISMISS_ACTION, label: "Dismissed" }
          : ((index < 0 ? undefined : card.options[index]) ??
            card.options.find((candidate) => candidate.optionId === input.button));
    if (option === undefined) return yield* invalid("Unknown option.");
    const sealed = yield* planFor({ ...row, optionId: option.optionId });
    if (input.via === "words") {
      if (row.protected === 1 || row.agentId !== input.agentId || sealed !== undefined)
        return yield* notAllowed;
      const proof = yield* sql`SELECT 1 FROM kin_messages m JOIN kin_messages anchor
        ON anchor.org_id = m.org_id AND anchor.message_id = ${widget.messageId}
        WHERE m.org_id = ${row.orgId} AND m.chat_id = ${row.chatId}
          AND m.author_kind = 'human' AND m.author_person_id = ${input.personId}
          AND m.kind = 'text' AND m.status = 'posted' AND m.origin_json IS NULL
          AND m.seq > anchor.seq AND m.body = ${input.words.trim()} LIMIT 1`;
      if (proof.length === 0) return yield* notAllowed;
    } else if (
      Object.keys(input.values ?? {}).some(
        (key) => !blocks.ask.some((one) => one.type === "value" && "id" in one && one.id === key),
      ) ||
      (input.words !== undefined && !blocks.ask.some((one) => one.type === "words")) ||
      (input.attachmentId !== undefined && !blocks.ask.some((one) => one.type === "attach"))
    )
      return yield* invalid("Those answers aren't on this card.");
    if (input.attachmentId !== undefined) {
      const attachment = yield* repo.attachmentChat(input.attachmentId);
      if (
        input.via !== "tap" ||
        Option.isNone(attachment) ||
        attachment.value.orgId !== row.orgId ||
        attachment.value.chatId !== row.chatId
      )
        return yield* notFound;
    }
    if (
      sealed !== undefined &&
      (input.via !== "tap" || sealed.plan === undefined || sealed.ran !== null)
    )
      return yield* notAllowed;
    let values = input.values;
    if (input.via === "tap" && index >= 0 && blocks.buttons[index]?.does === "submit") {
      const fields = blocks.ask.flatMap((block) =>
        block.type === "value" && "id" in block ? [block] : [],
      );
      if (fields.length > 0 && values === undefined) {
        if (fields.some((field) => field.value === undefined))
          return yield* invalid("Fill in the fields, or reply in this chat.");
        values = Object.fromEntries(fields.map(({ id, value }) => [id, value!]));
      }
    }
    // A plan can close a record this ask refers to. Its publication must not moot its own tap.
    yield* sql`UPDATE kin_asks SET ending = 'answered' WHERE org_id = ${row.orgId} AND ask_id = ${row.askId}`;
    const ran =
      input.via === "tap" && sealed?.plan !== undefined ? yield* input.run(sealed.plan) : undefined;
    if (ran !== undefined && (ran.refused === true || isStalePlan(ran))) {
      const text = `This changed since the card was made: ${ran.text}`.slice(0, 600);
      yield* end(row, "moot", now, { title: "No longer needed", text });
      return new KinChatError({ reason: "widget_changed", message: text });
    }
    const name = (yield* personName(row.orgId, input.personId)) ?? row.personName;
    const saved = {
      name,
      button: option.label,
      ...(dismissed ? { dismissed: true as const } : {}),
      ...(input.words === undefined ? {} : { words: input.words }),
      ...(values === undefined ? {} : { values }),
      ...(input.attachmentId === undefined ? {} : { attachmentId: input.attachmentId }),
      ...(ran === undefined ? {} : { outcome: ran.text }),
    };
    yield* end(row, "answered", now, ran ?? { title: "Answered", text: option.label }, {
      answer: { saved, personId: input.personId, button: option.optionId, via: input.via },
    });
  }, transaction);

  const findOwn = Effect.fn("KinAsks.findOwn")(function* (input: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: KinWakeupId;
    readonly by: "id" | "about" | "text";
    readonly value: string;
  }) {
    const selector =
      input.by === "id"
        ? sql`ask_id = ${input.value.toUpperCase()}`
        : input.by === "about"
          ? sql`EXISTS (SELECT 1 FROM json_each(about_json) WHERE value = ${input.value.toUpperCase()})`
          : sql`question = ${input.value}`;
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId}
        AND ${input.by === "id" ? sql`1 = 1` : sql`ending IS NULL`} AND ${selector} ORDER BY serial`;
    return yield* Effect.filter(rows, (row) =>
      input.by === "text"
        ? mayReadChat(input, row.chatId)
        : Effect.flatMap(mayReadChat(input, row.askerChatId), (ok) =>
            ok ? Effect.succeed(true) : mayReadChat(input, row.chatId),
          ),
    );
  }, context);

  const withdraw = Effect.fn("KinAsks.withdraw")(function* (
    input: {
      readonly orgId: KinOrgId;
      readonly agentId: KinAgentId;
    } & ({ readonly askId: KinAskId } | { readonly about: string }),
  ) {
    const selector =
      "askId" in input
        ? sql`ask_id = ${input.askId}`
        : sql`EXISTS (SELECT 1 FROM json_each(about_json) WHERE value = ${input.about.trim().toUpperCase()})`;
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND ending IS NULL AND ${selector} ORDER BY serial`;
    const now = yield* Clock.currentTimeMillis;
    for (const row of rows)
      yield* end(row, "withdrawn", now, {
        title: "Withdrawn",
        text: `Withdrawn by ${row.agentName}.`,
      });
    return rows.length;
  }, transaction);

  const due = Effect.fn("KinAsks.due")(function* (orgId: KinOrgId, now: number) {
    const rows = yield* sql<AskRow>`UPDATE kin_asks SET due_woken_at = ${now}
      WHERE org_id = ${orgId} AND ending IS NULL AND due_woken_at IS NULL
        AND due_at <= ${now} AND expires_at > ${now} RETURNING ${sql.literal(columns)}`;
    for (const row of rows) {
      yield* outbox(row, "due", now);
      for (const item of yield* repo.waitingForWidget(row))
        yield* sql.afterCommit(hub.publish({ type: "waiting.updated", orgId, item }));
    }
    return rows.length;
  }, transaction);

  const expire = Effect.fn("KinAsks.expire")(function* (orgId: KinOrgId, now: number) {
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${orgId} AND ending IS NULL AND expires_at <= ${now} ORDER BY serial`;
    for (const row of rows)
      yield* end(row, "expired", now, {
        title: "Expired",
        text: `No answer by ${day(row.expiresAt)}.`,
      });
    return rows.length;
  }, transaction);

  const moot = Effect.fn("KinAsks.moot")(function* (input: MootInput) {
    const reason = input.reason;
    const match =
      reason.kind === "record"
        ? sql`EXISTS (SELECT 1 FROM json_each(about_json) WHERE value = ${reason.key.toUpperCase()})`
        : reason.kind === "person_removed"
          ? sql`recipient = 'person' AND person_id = ${reason.personId}`
          : reason.kind === "agent_retired"
            ? sql`agent_id = ${reason.agentId}`
            : sql`chat_id = ${reason.chatId} OR asker_chat_id = ${reason.chatId}`;
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND ending IS NULL AND (${match}) ORDER BY serial`;
    const now = yield* Clock.currentTimeMillis;
    for (const row of rows)
      yield* end(row, "moot", now, {
        title: "No longer needed",
        text:
          reason.kind === "record"
            ? `No longer needed: ${reason.key} is ${reason.state}.`
            : reason.kind === "person_removed"
              ? "The person no longer has access."
              : reason.kind === "agent_retired"
                ? "The agent was retired."
                : "The chat was cleared.",
      });
    return rows.length;
  }, transaction);

  const waiting = Effect.fn("KinAsks.waiting")(function* (person: PersonIdentity) {
    const mine = yield* repo.listOpenWaiting(person);
    const others = yield* repo.listOwnersOpenWaiting(person);
    return [...mine, ...others.filter((row) => row.askId !== undefined)].filter(
      (row) => row.askId !== undefined,
    );
  });

  return { open, retry, findOwn, read, ownerTap, answer, withdraw, due, expire, moot, waiting };
});

export class KinAsks extends Context.Service<KinAsks, Effect.Success<typeof make>>()(
  "t3/kin/questions/KinAsks",
) {}
export const layer = Layer.effect(KinAsks, make);

export const inheritAskPrivacy = Effect.fn("KinAsks.inheritPrivacy")(function* (
  turn: { readonly orgId: KinOrgId; readonly wakeupId: KinWakeupId },
  eventIds: ReadonlyArray<string>,
) {
  for (const eventId of eventIds) {
    const person = yield* storedStamp(turn.orgId, privateStampKey(eventId));
    if (person !== undefined) {
      yield* markPrivate(turn, person);
      return;
    }
  }
});

export const openAskLines = Effect.fn("KinAsks.openLines")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly chatId: KinChatId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const target = yield* personOfChat(input.orgId, input.chatId);
  const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
    WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId}
      AND ending IS NULL AND (asker_chat_id = ${input.chatId} OR chat_id = ${input.chatId})
    ORDER BY asked_at DESC, serial DESC LIMIT 8`;
  return rows.map((row) =>
    row.personId === target && row.chatId === input.chatId
      ? `${row.askId}: "${row.question}" is waiting on ${row.personName}; expires ${day(row.expiresAt)}.`
      : `${row.askId}: asked ${row.personName} a question; the card is still open.`,
  );
});

export const askTurnText = Effect.fn("KinAsks.turnText")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly askId: KinAskId;
  readonly chatId: KinChatId;
  readonly ending: Ending | "due";
}) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
    WHERE org_id = ${input.orgId} AND ask_id = ${input.askId} AND agent_id = ${input.agentId}
      AND asker_chat_id = ${input.chatId}
      AND EXISTS (SELECT 1 FROM kin_chats c JOIN kin_chat_members m
        ON c.org_id = m.org_id AND c.chat_id = m.chat_id
        WHERE c.org_id = ${input.orgId} AND c.chat_id = ${input.chatId}
          AND c.archived_at IS NULL AND m.agent_id = ${input.agentId} AND m.left_at IS NULL)`;
  if (row === undefined || (input.ending === "due" && row.ending !== null)) return undefined;
  // An outcome in a different chat is only a receipt for the reference line, not the answer.
  if (row.chatId !== input.chatId || (yield* personOfChat(row.orgId, row.chatId)) !== row.personId)
    return `${row.askId}: the private ask is ${input.ending === "due" ? "still waiting" : input.ending}.`;
  if (input.ending === "due")
    return `${row.personName} hasn't answered "${row.question}" (asked ${day(row.askedAt)}). Decide: wait (it ends ${day(row.expiresAt)}), ask again in other words, or close it.`;
  const answer = row.answer === null ? undefined : yield* decodeAnswer(row.answer);
  if (input.ending !== "answered" || answer === undefined)
    return `${row.askId}: "${row.question}" ended: ${input.ending}.`;
  return [
    `${answer.name} answered "${row.question}": ${answer.button}.`,
    answer.words,
    ...Object.entries(answer.values ?? {}).map(([key, value]) => `${key}: ${value}`),
    answer.attachmentId === undefined ? undefined : `Attachment: ${answer.attachmentId}`,
    answer.outcome,
  ]
    .filter(Boolean)
    .join("\n");
});
