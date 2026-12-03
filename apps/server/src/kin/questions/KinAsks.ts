import {
  KIN_ASK_BLOCKS_VERSION,
  KIN_CHOICE_DISMISS_ACTION,
  KinAskBlocks,
  type KinAskId,
  KinChatError,
  KinChatId,
  KinChoiceCardState,
  KinMessageId,
  KinPersonId,
  type KinAgentId,
  type KinAskSubmit,
  type KinChoiceOutcome,
  type KinOrgId,
  type KinSendTry,
  type KinWakeupId,
  type KinWidget,
  type KinWidgetId,
  type ThreadId,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pure content fingerprint.
import * as NodeCrypto from "node:crypto";

import { KinChatHub } from "../chat/KinChatHub.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService, type ServiceError } from "../chat/KinChatService.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { markPrivate, privateTo } from "../connections/privateTurn.ts";
import { DAY_MS } from "../durations.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { hashedEventId } from "../lead/eventIds.ts";
import { mayReadChat, turnAsker } from "../lead/Audience.ts";
import { OUTSIDE_ASK, outsideStamp, stampEvent, storedStamp } from "../lead/OutsideContent.ts";
import { retell } from "../pulse/retell.ts";
import { answerFromWords } from "./answerFromWords.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { holdFor } from "../triggers/quietHold.ts";
import { hoursStartAfter } from "../triggers/quietHours.ts";
import {
  ASK_ACTIONS,
  isCompanyAskPlan,
  isStalePlan,
  staleRetell,
  planFor,
  sealPlans,
  CardPlan,
} from "../widgets/cardPlans.ts";
import { choiceCardState, choiceResumeText, type AskInput } from "../widgets/choiceCard.ts";
import { personClock, personOfChat } from "./openQuestions.ts";

type Recipient = KinPersonId | { readonly level: "owner" };
type Ending = "answered" | "withdrawn" | "replaced" | "expired" | "moot";
/**
 * How an ask ended, as its readers are told: a stored ending, or `stale`, a tap whose record
 * changed before it ran, so nothing was done. Stored as `moot`; told apart everywhere else.
 */
type Told = Ending | "stale";
const storedEnding = (ending: Told): Ending => (ending === "stale" ? "moot" : ending);
const STALE_WORDS = "nothing was done: it changed before the tap";
type CardContent = Pick<AskInput, "question" | "detail" | "options"> & {
  readonly blocks?: KinAskBlocks;
  readonly plans?: ReadonlyArray<
    { readonly plan: CardPlan; readonly label: string; readonly line: string } | undefined
  >;
  readonly extras?: Pick<
    AskInput,
    "image" | "send" | "askedBy" | "whileOpen" | "draft" | "draftDoc"
  >;
};
type AgentSource = {
  readonly source: "agent";
  readonly wakeupId: KinWakeupId;
  readonly toolInput?: unknown;
};
type Open = {
  readonly orgId: KinOrgId;
  /** The agent that asks, or, on a card Kin asks for itself, the agent whose chat it is in. */
  readonly agentId: KinAgentId;
  readonly to: Recipient;
  readonly about: ReadonlyArray<string>;
  /** Keys Kin adds from the turn's task; a confined turn replaces only its own chat's asks on them. */
  readonly taskKeys?: ReadonlyArray<string>;
  readonly dueAt?: number;
  readonly clientId: string;
} & (
  | (AgentSource & {
      readonly askerChatId: KinChatId;
      readonly render?: never;
    } & CardContent)
  | ({
      readonly source: "host";
      readonly wakeupId?: never;
      readonly toolInput?: never;
      /**
       * The chat an agent asked from. Without one Kin asks for itself: no agent asked, so none is
       * woken by the card and no agent's tools can find, replace, close or answer it.
       */
      readonly askerChatId?: KinChatId;
      /**
       * The outside stamp of the turn that raised the card, when one did: every turn the ask's
       * endings wake carries it, so its continuation runs as confined as that turn was.
       */
      readonly outside?: string;
      /** When it stops taking answers, if not due + 7 days: at most `HOST_LIFE_MAX_MS` from now. */
      readonly expiresAt?: number;
      /**
       * On a card Kin asks for itself: the one agent told when a person answers it, in the card's
       * home chat, as an agent's ask is answered. Never of due, expiry, moot or the host's close.
       */
      readonly tellOnAnswer?: KinAgentId;
      /** Trusted server renderer: no turn payload may be captured here. */
      readonly render: () => CardContent;
    } & { readonly [K in keyof CardContent]?: never })
);
type Answer = KinAskSubmit & {
  readonly orgId: KinOrgId;
  readonly askId: KinAskId;
  readonly personId: KinPersonId;
} & (
    | {
        readonly via: "tap";
        readonly revision: number;
        readonly clientActionId: string;
        readonly dismiss?: true;
        /** The one value the client checked before the tap (the sent-mail tick): its action's alone. */
        readonly checkedSent?: KinSendTry;
        readonly run: (
          plan: CardPlan,
          checkedSent: KinSendTry | undefined,
        ) => Effect.Effect<KinChoiceOutcome, ServiceError>;
      }
    | {
        readonly via: "words";
        readonly agentId: KinAgentId;
        readonly wakeupId: string;
        readonly words: string;
      }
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
  /** Who made it: an agent's tool, the host for an agent, or Kin for itself (`kin`). */
  source: "agent" | "host" | "kin" | "kin-told";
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
  askedAt: number;
  agentName: string;
  personName: string;
  chatName: string;
  buttons: string;
  protected: 0 | 1;
  ending: Ending | null;
  answer: string | null;
  clientActionId: string | null;
};
const columns = `org_id AS "orgId", json_extract(request_key, '$[0]') AS source, ask_id AS "askId", agent_id AS "agentId",
  asker_chat_id AS "askerChatId", person_id AS "personId", recipient, chat_id AS "chatId",
  widget_id AS "widgetId", question, due_at AS "dueAt", expires_at AS "expiresAt",
  asked_at AS "askedAt", agent_name AS "agentName", person_name AS "personName",
  chat_name AS "chatName", buttons_json AS buttons, protected, ending, answer_json AS answer,
  client_action_id AS "clientActionId"`;

const notFound = new KinChatError({
  reason: "not_found",
  message: "Avalon Flow record not found.",
});
const OUTSIDE_ESCALATION =
  "This came from a turn that read outside text, so it goes only to someone already in the chat it came from. Nothing was asked.";
const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
const notAllowed = new KinChatError({ reason: "not_allowed", message: "This ask is not for you." });
const changed = new KinChatError({
  reason: "widget_changed",
  message: "This card changed or was answered. Look at it again.",
});
const unavailable = new KinChatError({
  reason: "unavailable",
  message: "Avalon Flow is unavailable.",
});
/** A tap or revise from a revision the host has since replaced. */
const revisedSince = new KinChatError({
  reason: "widget_changed",
  message: "This card changed. Look again.",
});
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const day = (ms: number) => iso(ms).slice(0, 10);
const decodeCard = Schema.decodeUnknownEffect(KinChoiceCardState);
const decodeBlocks = Schema.decodeUnknownEffect(KinAskBlocks);
const StringList = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeButtons = Schema.decodeUnknownEffect(StringList);
const encodeStrings = Schema.encodeEffect(StringList);
const StoredAnswer = Schema.Struct({
  personId: KinPersonId,
  name: Schema.String,
  button: Schema.String,
  dismissed: Schema.optionalKey(Schema.Literal(true)),
  words: Schema.optionalKey(Schema.String),
  values: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  attachmentId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
});
const encodePlan = Schema.encodeEffect(CardPlan);
const AnswerJson = Schema.fromJsonString(StoredAnswer);
const encodeAnswer = Schema.encodeEffect(AnswerJson);
const decodeAnswer = Schema.decodeUnknownEffect(AnswerJson);
const privateStampKey = (key: string) => "ask-private:" + key;
/** Crockford's base32: no I, L, O or U to misread; 32 divides 256, so each byte maps evenly. */
const ID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_LENGTH = 5;
const CLOSE_TEXT_MAX = 200;
/** The longest a host-made ask may state it lives, from when it is asked. */
const HOST_LIFE_MAX_MS = 30 * DAY_MS;
/** The action catalogue imports much of Kin, so it is read at the call: at load it is a cycle. */
const catalogue = Effect.promise(() => import("../widgets/actionCatalogue.ts"));
type EntryFor = Effect.Success<typeof catalogue>["entryFor"];
const askStampKey = (askId: KinAskId) => `ask-source:${askId}`;
type Request = Pick<Open, "orgId" | "agentId" | "to" | "clientId"> & {
  readonly askerChatId: KinChatId;
};
type ToolRequest = Request & AgentSource & { readonly toolInput: unknown };
/** A card Kin asks for itself: the host made it from no asking chat. */
const kinOwn = (input: Open | ToolRequest) =>
  input.source === "host" && input.askerChatId === undefined;
/** Who made an ask: an agent's tool, the host for an agent, or Kin for itself. */
const makerOf = (input: Open | ToolRequest) =>
  kinOwn(input)
    ? "tellOnAnswer" in input && input.tellOnAnswer !== undefined
      ? ("kin-told" as const)
      : ("kin" as const)
    : input.source;
/** Asks an agent's context lists: its own and the host's for it, never Kin's own cards. */
const agentsOwn = `json_extract(request_key, '$[0]') IN ('agent', 'host')`;
/** Asks whose answer an agent may be woken with: its own, the host's for it, and Kin's that tell it. */
const tellsAgent = `json_extract(request_key, '$[0]') <> 'kin'`;
/** Asks an agent's tools may close or answer: only those its own tool made. */
const madeByAgent = `json_extract(request_key, '$[0]') = 'agent'`;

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

/**
 * What the agent is told of its ask: its card is posted, and whether its person was off, so it
 * posted quiet. No time, and never that they saw it.
 */
const opened = Effect.fn("KinAsks.opened")(function* (row: AskRow) {
  const off = yield* holdFor({
    orgId: row.orgId,
    personId: row.personId,
    chatId: row.chatId,
    unasked: true,
  });
  return {
    askId: row.askId,
    where: {
      chatName: row.chatName,
      personName: row.personName,
      ownerLevel: row.recipient === "owner_level",
    },
    state: off === undefined ? ("posted" as const) : ("posted_while_off" as const),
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

  const findRequest = Effect.fn("KinAsks.findRequest")(function* (
    input: Open | ToolRequest,
    card?: CardContent,
    about: ReadonlyArray<string> = [],
  ) {
    const recipient =
      typeof input.to === "string" ? ["person", input.to] : ["level", input.to?.level];
    // Tool retries use decoded arguments; card callers, the whole sealed plan, not its draw-time labels.
    const content =
      input.source === "agent" && "toolInput" in input
        ? ["tool", input.toolInput]
        : [
            "card",
            [...about].sort(),
            card?.question,
            card?.options.map(({ label }) => label),
            card?.detail,
            card?.blocks?.buttons.map(({ label }) => label),
            card === undefined || card.plans === undefined
              ? undefined
              : yield* Effect.forEach(card.plans, (one) =>
                  one === undefined
                    ? Effect.succeed(null)
                    : encodePlan(one.plan).pipe(Effect.orDie),
                ),
          ];
    const hash = NodeCrypto.createHash("sha256")
      .update(stableStringify([input.askerChatId ?? null, recipient, content]))
      .digest("hex");
    const lane = input.source === "agent" ? input.wakeupId : (input.askerChatId ?? "");
    const key = yield* encodeStrings([makerOf(input), lane, input.clientId, hash]);
    const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND request_key = ${key}`;
    return { key, row };
  });

  /** A public id that says nothing of how many asks there are; `serial` stays internal. */
  const freshId = Effect.fn("KinAsks.freshId")(function* (orgId: KinOrgId) {
    for (;;) {
      const bytes = NodeCrypto.randomBytes(ID_LENGTH);
      const askId = `ASK-${Array.from(bytes, (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("")}`;
      const [taken] =
        yield* sql`SELECT 1 FROM kin_asks WHERE org_id = ${orgId} AND ask_id = ${askId}`;
      if (taken === undefined) return askId;
    }
  });

  const agentSource = Effect.fn("KinAsks.agentSource")(function* (input: Request & AgentSource) {
    const { orgId, agentId, askerChatId, wakeupId } = input;
    if (typeof wakeupId !== "string") return yield* notAllowed;
    const running = yield* sql`SELECT 1 FROM kin_wakeups
      WHERE org_id = ${orgId} AND agent_id = ${agentId} AND wakeup_id = ${wakeupId}
        AND status = 'running'`;
    if (running.length === 0) return yield* notAllowed;
    const outside = yield* outsideStamp({ orgId, wakeupId });
    const privatePerson = yield* privateTo({ orgId, wakeupId });
    if (outside !== undefined || privatePerson !== null) {
      const asker = yield* turnAsker({ orgId, agentId, wakeupId });
      if (
        typeof input.to !== "string" ||
        asker !== input.to ||
        (privatePerson !== null && privatePerson !== asker) ||
        (yield* personOfChat(orgId, askerChatId)) !== asker
      )
        return yield* invalid(OUTSIDE_ASK);
    }
    return { outside, privatePerson };
  });

  const retry = Effect.fn("KinAsks.retry")(function* (input: ToolRequest) {
    yield* agentSource(input);
    const { row } = yield* findRequest(input);
    return row === undefined ? undefined : { ...(yield* opened(row)), retry: true as const };
  }, context);

  const outbox = Effect.fn("KinAsks.outbox")(function* (
    row: AskRow,
    ending: Told | "due",
    now: number,
    passive = false,
  ) {
    // No agent asked Kin's own card, so none is told of it. The one named exception is not the
    // ask's: an action its tap runs may change a record an agent holds, and that agent hears its
    // record changed (which record, by whom), as when a person changes it in Tasks; never the card.
    if (row.source === "kin" || (row.source === "kin-told" && ending !== "answered")) return;
    if (Option.isNone(queue)) return yield* unavailable;
    const { enqueue } = queue.value;
    const outside = yield* storedStamp(row.orgId, askStampKey(row.askId));
    const privatePerson = yield* storedStamp(row.orgId, privateStampKey(row.askId));
    // Each row may be claimed separately; mark the exact event that will reach its lane.
    const publish = Effect.fnUntraced(function* (
      chatId: KinChatId,
      receipt = false,
      quiet = receipt,
    ) {
      const dedupeKey = `ask:${row.askId}:${ending}${receipt ? ":receipt" : ""}`;
      const eventId = hashedEventId("ask", `${row.orgId}\0${dedupeKey}`);
      yield* stampEvent(row.orgId, eventId, outside);
      yield* stampEvent(row.orgId, privateStampKey(eventId), privatePerson);
      yield* enqueue({
        _tag: "deferral.due",
        eventId,
        orgId: row.orgId,
        agentId: row.agentId,
        receivedAt: DateTime.makeUnsafe(now),
        provenance: { _tag: "system" },
        dedupeKey,
        chatId,
        // `receipt` is the flag `passiveAsk` reads: this event never starts a turn.
        subject: { type: "ask", askId: row.askId, ending, ...(quiet ? { receipt: true } : {}) },
        lateByMs: 0,
      });
    });
    if (ending === "withdrawn" || ending === "replaced") {
      yield* publish(row.askerChatId);
    } else {
      yield* publish(row.chatId, false, passive);
      if (row.chatId !== row.askerChatId) yield* publish(row.askerChatId, true);
    }
  });

  const beginEnding = Effect.fn("KinAsks.beginEnding")(function* (row: AskRow, ending: Told) {
    const updated = yield* sql`UPDATE kin_asks SET ending = ${storedEnding(ending)}
      WHERE org_id = ${row.orgId} AND ask_id = ${row.askId} AND ending IS NULL RETURNING ask_id`;
    if (updated.length === 0) return yield* changed;
  });

  /** Who hears of an answer given outside the asking chat: that chat, or its agent in a 1:1. */
  const toldOf = Effect.fn("KinAsks.toldOf")(function* (row: AskRow) {
    const [chat] = yield* sql<{ kind: string; title: string | null }>`SELECT kind, title
      FROM kin_chats WHERE org_id = ${row.orgId} AND chat_id = ${row.askerChatId}`;
    if (chat === undefined) return undefined;
    return (chat.kind === "direct" ? null : chat.title)?.slice(0, 200) ?? row.agentName;
  });

  /** The asking chat's line says how the ask ended, never the answer. */
  const markRefEnded = Effect.fn("KinAsks.markRefEnded")(function* (
    row: AskRow,
    ending: Told,
    at: string,
  ) {
    const messageId = KinMessageId.make(`kin-ask-ref:${row.orgId}:${row.askId}`);
    // A stale tap keeps `moot` for clients that know only the stored endings, and says `stale`.
    const ended =
      ending === "stale"
        ? sql`json_object('ending', 'moot', 'at', ${at}, 'stale', json('true'))`
        : sql`json_object('ending', ${ending}, 'at', ${at})`;
    const marked = yield* sql`UPDATE kin_messages
      SET ask_ref_json = json_set(ask_ref_json, '$.ended', ${ended})
      WHERE org_id = ${row.orgId} AND chat_id = ${row.askerChatId} AND message_id = ${messageId}
        AND ask_ref_json IS NOT NULL RETURNING message_id`;
    if (marked.length === 0) return;
    const message = yield* repo.getMessage({ orgId: row.orgId, messageId });
    if (Option.isSome(message))
      yield* sql.afterCommit(
        hub.publish({ type: "message.changed", orgId: row.orgId, message: message.value }),
      );
  });

  const finishEnding = Effect.fn("KinAsks.finishEnding")(function* (
    row: AskRow,
    ending: Told,
    now: number,
    outcome: KinChoiceOutcome,
    extra?: {
      readonly answer?: {
        readonly saved: typeof StoredAnswer.Type;
        readonly button: string;
        readonly via: "tap" | "words";
        readonly clientActionId: string | null;
      };
      readonly replacedBy?: KinWidgetId;
      /** Ends it with no agent told: a retired agent's, or the host's own close. */
      readonly retiring?: true;
      /** Its event wakes no agent (`passiveAsk`): a Pulse pass offers what comes next. */
      readonly passive?: true;
    },
  ) {
    const answer = extra?.answer;
    const at = iso(now);
    const elsewhere = row.chatId !== row.askerChatId;
    const toldTo = answer === undefined || !elsewhere ? undefined : yield* toldOf(row);
    yield* sql`UPDATE kin_asks SET ended_at = ${now},
      answer_json = ${answer === undefined ? null : yield* encodeAnswer(answer.saved)},
      client_action_id = ${answer?.clientActionId ?? null}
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
                ...(toldTo === undefined ? {} : { toldTo }),
                ...(answer.saved.words === undefined
                  ? {}
                  : { answerWords: answer.saved.words.slice(0, 2000) }),
                decidedBy: {
                  personId: answer.saved.personId,
                  name: answer.saved.name.slice(0, 200),
                },
                ...(answer.via !== "tap"
                  ? {}
                  : {
                      answer: {
                        optionId: answer.button,
                        personId: answer.saved.personId,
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
    if (elsewhere) yield* markRefEnded(row, ending, ending === "expired" ? iso(row.expiresAt) : at);
    for (const item of yield* repo.waitingForWidget(row)) {
      const resolved = { ...item, resolution: storedEnding(ending), resolvedAt: at };
      if (yield* repo.resolveWaiting(resolved))
        yield* sql.afterCommit(
          hub.publish({ type: "waiting.updated", orgId: row.orgId, item: resolved }),
        );
    }
    if (!extra?.retiring) yield* outbox(row, ending, now, extra?.passive === true);
  });

  const end = Effect.fn("KinAsks.end")(function* (
    ...[row, ending, now, outcome, extra]: Parameters<typeof finishEnding>
  ) {
    yield* beginEnding(row, ending);
    yield* finishEnding(row, ending, now, outcome, extra);
  });

  /** The card as the person sees it; refused when its buttons and its actions disagree. */
  const draw = Effect.fn("KinAsks.draw")(function* (
    card: CardContent,
    where: {
      readonly orgId: KinOrgId;
      readonly chatId: KinChatId;
      readonly owner: boolean;
      readonly protectedAsk: boolean;
    },
  ) {
    const plans = card.plans ?? [];
    const state = choiceCardState({
      ...card.extras,
      question: card.question,
      options:
        card.options.length === 1
          ? [...card.options, { label: "Reply in words", kind: undefined }]
          : card.options,
      ...(card.detail === undefined ? {} : { detail: card.detail }),
      actions: plans,
      untilAnswered: true,
    });
    const blocks = yield* decodeBlocks({
      v: KIN_ASK_BLOCKS_VERSION,
      show: card.blocks?.show ?? [],
      ask: card.blocks?.ask ?? [],
      // Default and explicit buttons alike state the sealed action a tap runs, before the tap.
      buttons: (
        card.blocks?.buttons ??
        state.options.slice(0, card.options.length).map(({ optionId, label }) => ({
          id: optionId,
          label,
          does: "answer" as const,
        }))
      ).map((button, i) => {
        const sealed = plans[i];
        if (sealed === undefined) return button;
        const action = Object.entries(ASK_ACTIONS).find(([, kind]) => kind === sealed.plan.kind);
        return {
          ...button,
          ...(card.blocks === undefined && action !== undefined
            ? { does: { action: action[0] } }
            : {}),
          label: sealed.label,
          line: sealed.line.slice(0, 200),
          ...(where.protectedAsk ? { protected: true } : {}),
        };
      }),
      ...(where.owner ? { status: { text: "Owner or co-owner" } } : {}),
    });
    if (
      (card.blocks !== undefined &&
        (card.blocks.v !== blocks.v || blocks.buttons.length !== card.options.length)) ||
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
        attachment.value.orgId !== where.orgId ||
        attachment.value.chatId !== where.chatId
      )
        return yield* notFound;
    }
    return { state, blocks };
  });

  /**
   * The owners' decisions and a draft review are tapped by an owner or co-owner, never in words: as
   * is any action the catalogue marks protected or keeps to the owner level.
   */
  const protects = (card: CardContent, owner: boolean, entryFor: EntryFor) =>
    owner ||
    card.extras?.draft !== undefined ||
    card.extras?.draftDoc !== undefined ||
    (card.plans ?? []).some((one) => {
      if (one === undefined) return false;
      const entry = entryFor(one.plan);
      return (
        isCompanyAskPlan(one.plan) ||
        one.plan.kind === "create_list" ||
        entry?.protected === true ||
        entry?.tapper === "owner_level"
      );
    });
  /** A connection's Confirm card: only its host-sealed send plan carries what it sends. */
  const sendsMail = (card: CardContent) =>
    (card.plans ?? []).some((one) => one?.plan.kind === "mail_send");
  /**
   * Whether each action on the card may run from it. An agent's ask keeps its own drawn kinds; the
   * host may seal any catalogue action, with no draw, and one drawn only by this card's agent.
   */
  const plansFit = (
    card: CardContent,
    agentId: KinAgentId,
    by: "agent" | "host",
    entryFor: EntryFor,
  ) =>
    !(card.plans ?? []).some(
      (one, i) =>
        one !== undefined &&
        (i >= card.options.length ||
          (by === "agent"
            ? !(
                isCompanyAskPlan(one.plan) ||
                Object.values(ASK_ACTIONS).some((kind) => kind === one.plan.kind)
              ) ||
              !("draw" in one.plan) ||
              one.plan.draw.agentId !== agentId
            : entryFor(one.plan) === undefined ||
              ("draw" in one.plan && one.plan.draw.agentId !== agentId))),
    );

  const open = Effect.fn("KinAsks.open")(function* (input: Open) {
    const chat = yield* KinChatService;
    const { orgId, agentId } = input;
    const kin = kinOwn(input);
    if (input.source !== "agent" && (input.source !== "host" || typeof input.render !== "function"))
      return yield* notAllowed;
    // Only Kin's own card names an agent to tell, and only the one whose chat holds the card.
    const tell = "tellOnAnswer" in input ? input.tellOnAnswer : undefined;
    if (tell !== undefined && (!kin || tell !== agentId))
      return yield* invalid(
        "Only the agent whose chat holds Avalon Flow's own card is told its answer.",
      );
    const { outside, privatePerson } =
      input.source === "agent"
        ? yield* agentSource(input)
        : { outside: input.outside, privatePerson: null };
    const card = input.source === "agent" ? input : input.render();
    const keys = (list: ReadonlyArray<string>) =>
      list.map((key) => key.trim().toUpperCase()).filter(Boolean);
    const about = [...new Set([...keys(input.about), ...keys(input.taskKeys ?? [])])];
    const plans = card.plans ?? [];
    const { key: requestKey, row: previous } = yield* findRequest(input, card, about);
    if (previous !== undefined) return { ...(yield* opened(previous)), retry: true as const };
    if (Option.isNone(queue)) return yield* unavailable;

    const asked = input.askerChatId;
    const [agent] = yield* sql<{
      agentName: string;
      ownerPersonId: KinPersonId;
      threadId: ThreadId;
    }>`
      SELECT COALESCE(l.name, a.display_name) AS "agentName", a.owner_person_id AS "ownerPersonId",
        l.thread_id AS "threadId" FROM kin_leads l JOIN kin_agents a
        ON a.org_id = l.org_id AND a.agent_id = l.agent_id AND a.retired_at IS NULL
      WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId} AND l.thread_id IS NOT NULL
        ${
          asked === undefined
            ? sql``
            : sql`AND EXISTS (SELECT 1 FROM kin_chat_members m JOIN kin_chats c
                ON c.org_id = m.org_id AND c.chat_id = m.chat_id AND c.archived_at IS NULL
                WHERE m.org_id = a.org_id AND m.agent_id = a.agent_id AND m.chat_id = ${asked}
                  AND m.left_at IS NULL)`
        }`;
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
    const { entryFor } = yield* catalogue;
    const protectedAsk = protects(card, owner, entryFor);
    if (
      !plansFit(card, agentId, input.source, entryFor) ||
      // Only the host asks the owners without a company plan (a draft review, Kin's own card).
      (owner &&
        input.source === "agent" &&
        !plans.some((one) => one !== undefined && isCompanyAskPlan(one.plan))) ||
      (card.extras?.send !== undefined && !(input.source === "host" && sendsMail(card)))
    )
      return yield* invalid("This action can't run from an ask.");
    if (protectedAsk && !(yield* ownerLevel(orgId, personId))) return yield* notAllowed;

    const recipient = owner ? "owner_level" : "person";
    const personNameForCard = owner ? "the owners" : name;
    const now = yield* Clock.currentTimeMillis;
    // A confined turn learns nothing of asks in chats it can't read: it sees only its own chat's.
    const confined = outside !== undefined || privatePerson !== null;
    const seen = confined ? sql`AND chat_id = ${asked}` : sql``;
    // Kin's own cards never count against an agent's five, nor a connection's Confirm card.
    const counted = sql`AND ${sql.literal(agentsOwn)} AND NOT EXISTS (SELECT 1 FROM kin_card_plans p
      WHERE p.org_id = kin_asks.org_id AND p.widget_id = kin_asks.widget_id
        AND json_extract(p.plan_json, '$.kind') = 'mail_send')`;
    // An ask replaces only asks made the same way: no agent's ask replaces a host-made card.
    const sameMaker = kin
      ? sql`AND json_extract(request_key, '$[0]') IN ('kin', 'kin-told')`
      : sql`AND json_extract(request_key, '$[0]') = ${makerOf(input)}`;
    // Only a dismissal the caller may know of answers it: anything else is as if it never was.
    if (about.length > 0) {
      const [dismissed] = yield* sql<{ until: number }>`SELECT ended_at + ${7 * DAY_MS} AS until
        FROM kin_asks WHERE org_id = ${orgId} AND recipient = ${recipient} AND person_id = ${personId}
          AND agent_id = ${agentId} ${sameMaker} ${seen}
          AND ending = 'answered' AND json_extract(answer_json, '$.dismissed') = 1
          AND ended_at > ${now - 7 * DAY_MS}
          AND EXISTS (SELECT 1 FROM json_each(about_json) WHERE value IN ${sql.in(about)})
        ORDER BY ended_at DESC LIMIT 1`;
      if (dismissed !== undefined)
        return yield* invalid(
          `This ask was dismissed. Ask again on or after ${day(dismissed.until)}.`,
        );
    }
    const existing =
      kin || sendsMail(card)
        ? []
        : yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${orgId} AND agent_id = ${agentId} AND recipient = ${recipient}
        AND person_id = ${personId} ${seen} ${counted} AND ending IS NULL ORDER BY serial`;
    const openOn = (list: ReadonlyArray<string>) =>
      list.length === 0
        ? Effect.succeed([])
        : sql<AskRow>`SELECT ${sql.literal(columns)}
      FROM kin_asks WHERE org_id = ${orgId} AND agent_id = ${agentId} ${seen} ${sameMaker}
        AND ending IS NULL
        AND EXISTS (SELECT 1 FROM json_each(about_json) WHERE value IN ${sql.in(list)})
      ORDER BY serial`;
    const replacing = yield* openOn(about);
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
    const askerChatId = asked ?? home.chatId;
    if (input.source === "agent") {
      if ((outside !== undefined || privatePerson !== null) && home.chatId !== askerChatId)
        return yield* notAllowed;
    } else if (
      outside !== undefined &&
      // Kin's own card comes from no turn: a stamp on one has no chat it came from.
      (asked === undefined ||
        (home.chatId !== askerChatId &&
          (owner ||
            Option.isNone(
              yield* repo.activeMember({ orgId, chatId: askerChatId, principal: person }),
            ))))
    )
      // Text read outside reaches no one new: only someone already in the chat it came from.
      return yield* invalid(OUTSIDE_ESCALATION);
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
    const stated = "expiresAt" in input ? input.expiresAt : undefined;
    if (
      stated !== undefined &&
      (input.source !== "host" ||
        !Number.isSafeInteger(stated) ||
        stated <= now ||
        stated > now + HOST_LIFE_MAX_MS)
    )
      return yield* invalid("The ask needs an end in the next 30 days.");
    const expiresAt = stated ?? dueAt + 7 * DAY_MS;
    const [next] = yield* sql<{ serial: number }>`SELECT COALESCE(MAX(serial), 0) + 1 AS serial
      FROM kin_asks WHERE org_id = ${orgId}`;
    const serial = next!.serial;
    const askId = yield* freshId(orgId);
    yield* stampEvent(orgId, askStampKey(askId), outside);
    yield* stampEvent(orgId, privateStampKey(askId), privatePerson ?? undefined);
    const { state, blocks } = yield* draw(card, {
      orgId,
      chatId: home.chatId,
      owner,
      protectedAsk,
    });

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
        ...(kin ? { silent: true as const } : {}),
      },
    );
    const buttons = state.options.map((one) => one.label);
    const [row] = yield* sql<AskRow>`INSERT INTO kin_asks (org_id, ask_id, serial, agent_id,
      asker_chat_id, person_id, recipient, chat_id, widget_id, request_key, about_json, question,
      due_at, expires_at, asked_at, agent_name, person_name, chat_name, buttons_json, protected)
      VALUES (${orgId}, ${askId}, ${serial}, ${agentId}, ${askerChatId}, ${personId}, ${recipient},
        ${home.chatId}, ${widget.widgetId}, ${requestKey}, ${yield* encodeStrings(about)}, ${state.question},
        ${dueAt}, ${expiresAt}, ${now}, ${agent.agentName}, ${personNameForCard},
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
          ? `${agent.agentName} asked the owners a question.`
          : `${agent.agentName} asked ${name} a question. The card is in ${name}'s chat with ${agent.agentName}.`,
        askRef: owner ? { askId, personId, ownerLevel: true } : { askId, personId },
      });
    }
    return { ...(yield* opened(row!)), retry: false as const };
  }, transaction);

  /**
   * The host's new version of its own open card, in place: the same person and chat, what it shows
   * and what each tap runs changed together. A tap on an earlier revision then does nothing.
   */
  const revise = Effect.fn("KinAsks.revise")(function* (input: {
    readonly orgId: KinOrgId;
    readonly askId: KinAskId;
    /** The revision the host revised from; a newer one refuses this. */
    readonly expectedRevision?: number;
    /** Trusted server renderer, as on `open`. */
    readonly render: () => CardContent;
  }) {
    if (typeof input.render !== "function") return yield* notAllowed;
    const [row] = yield* byId(input.orgId, input.askId);
    if (row === undefined) return yield* notFound;
    if (row.source === "agent") return yield* notAllowed;
    if (row.ending !== null) return yield* changed;
    const widget = yield* required(yield* repo.getWidget(row));
    const now = yield* Clock.currentTimeMillis;
    if (widget.closedAt !== null || now >= row.expiresAt) return yield* changed;
    if (input.expectedRevision !== undefined && widget.revision !== input.expectedRevision)
      return yield* revisedSince;
    const before = yield* decodeCard(widget.state);
    const card = input.render();
    const owner = row.recipient === "owner_level";
    const { entryFor } = yield* catalogue;
    if (
      !plansFit(card, row.agentId, "host", entryFor) ||
      (card.extras?.send !== undefined && !sendsMail(card))
    )
      return yield* invalid("This action can't run from an ask.");
    if ((protects(card, owner, entryFor) ? 1 : 0) !== row.protected)
      return yield* invalid("A revised card keeps who may answer it.");
    const { state, blocks } = yield* draw(card, {
      orgId: row.orgId,
      chatId: row.chatId,
      owner,
      protectedAsk: row.protected === 1,
    });
    const at = iso(now);
    const updated = yield* repo.updateWidget({
      ...widget,
      audience: "chat",
      state: {
        ...state,
        askId: row.askId,
        blocks,
        ...(before.addressedTo === undefined ? {} : { addressedTo: before.addressedTo }),
      } satisfies KinChoiceCardState,
      expectedRevision: widget.revision,
      updatedAt: at,
    });
    const plans = card.plans ?? [];
    yield* sql`DELETE FROM kin_card_plans
      WHERE org_id = ${row.orgId} AND widget_id = ${row.widgetId}`;
    yield* sealPlans({
      orgId: row.orgId,
      chatId: row.chatId,
      widgetId: row.widgetId,
      now,
      plans: plans.flatMap((one, i) =>
        one === undefined ? [] : [{ optionId: state.options[i]!.optionId, plan: one.plan }],
      ),
    });
    yield* sql`UPDATE kin_asks SET question = ${state.question},
      buttons_json = ${yield* encodeStrings(state.options.map((one) => one.label))}
      WHERE org_id = ${row.orgId} AND ask_id = ${row.askId}`;
    yield* sql.afterCommit(
      hub.publish({ type: "widget.updated", orgId: row.orgId, widget: updated }),
    );
    return { askId: row.askId, revision: updated.revision };
  }, transaction);

  /**
   * The host ends one of its own open asks by id, in its own short line: Kin's own card, which no
   * agent asked, so no agent is told. An ask an agent asked, by its tool or through the host for it
   * (it is in that agent's lines and wakes it), is that agent's, never the host's to end.
   */
  const close = Effect.fn("KinAsks.close")(function* (input: {
    readonly orgId: KinOrgId;
    readonly askId: KinAskId;
    readonly text: string;
  }) {
    const text = input.text.trim();
    if (text === "" || text.length > CLOSE_TEXT_MAX)
      return yield* invalid(`Say why in one line of up to ${CLOSE_TEXT_MAX} characters.`);
    const [row] = yield* byId(input.orgId, input.askId);
    if (row === undefined) return yield* notFound;
    if (row.source !== "kin" && row.source !== "kin-told") return yield* notAllowed;
    yield* end(
      row,
      "withdrawn",
      yield* Clock.currentTimeMillis,
      { title: "Closed", text },
      {
        retiring: true,
      },
    );
  }, transaction);

  /**
   * An ask's card closed from outside the ask (its record closed, or a newer card replaced it):
   * the ask ends with it. Kin's own card tells no agent; an agent's own ask tells its agent, as
   * any other ending of that ask does.
   */
  const endWithCard = Effect.fn("KinAsks.endWithCard")(function* (input: {
    readonly orgId: KinOrgId;
    readonly askId: KinAskId;
    readonly outcome?: KinChoiceOutcome;
    readonly replacedBy?: KinWidgetId;
  }) {
    const [row] = yield* byId(input.orgId, input.askId);
    if (row === undefined || row.ending !== null) return;
    yield* end(
      row,
      input.outcome === undefined ? "replaced" : "moot",
      yield* Clock.currentTimeMillis,
      input.outcome ?? { title: "Replaced", text: "Replaced by a newer question." },
      {
        ...(row.source === "kin" || row.source === "kin-told" ? { retiring: true as const } : {}),
        ...(input.replacedBy === undefined ? {} : { replacedBy: input.replacedBy }),
      },
    );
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
      if (
        row.ending === null ||
        Option.isSome(yield* repo.activeMember({ ...row, principal: person }))
      )
        return { askId, chatId: row.chatId, widget };
      // Outside its chat an ended ask is a receipt: that it was answered, by whom and when, no more.
      const { answerWords: _, ...card } = yield* decodeCard(widget.state);
      const state = {
        ...card,
        answer: null,
        ...(row.ending === "answered"
          ? {
              outcome: {
                title: "Answered",
                text: `${card.decidedBy?.name ?? row.personName} answered it.`,
              },
            }
          : {}),
      } satisfies KinChoiceCardState;
      return { askId, chatId: row.chatId, widget: { ...widget, state } };
    }
    return yield* notFound;
  }, context);

  const ownerTap = Effect.fn("KinAsks.ownerTap")(function* (
    widget: KinWidget,
    personId: KinPersonId,
  ) {
    const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${widget.orgId} AND widget_id = ${widget.widgetId} AND recipient = 'owner_level'`;
    if (row === undefined) return false;
    if (!(yield* mayAnswer(row, personId))) return yield* notFound;
    return true;
  }, context);

  const answer = Effect.fn("KinAsks.answer")(function* (input: Answer) {
    const [row] = yield* byId(input.orgId, input.askId);
    if (row === undefined || !(yield* mayAnswer(row, input.personId))) return yield* notAllowed;
    if (row.ending !== null) {
      if (
        row.ending === "answered" &&
        input.via === "tap" &&
        row.clientActionId === input.clientActionId &&
        row.answer !== null &&
        (yield* decodeAnswer(row.answer)).personId === input.personId
      )
        return { replayed: true as const };
      return yield* changed;
    }
    const widget = yield* required(yield* repo.getWidget(row));
    const now = yield* Clock.currentTimeMillis;
    if (widget.closedAt !== null || now >= row.expiresAt) return yield* changed;
    if (input.via === "tap" && widget.revision !== input.revision) return yield* revisedSince;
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
      if (
        row.protected === 1 ||
        row.source !== "agent" ||
        row.agentId !== input.agentId ||
        sealed !== undefined
      )
        return yield* notAllowed;
      const [card] = yield* sql<{ seq: number }>`SELECT seq FROM kin_messages
        WHERE org_id = ${row.orgId} AND message_id = ${widget.messageId}`;
      if (card === undefined) return yield* notAllowed;
      const theirs = yield* answerFromWords({
        turn: { orgId: row.orgId, wakeupId: input.wakeupId },
        chatId: row.chatId,
        personId: input.personId,
        since: { messageId: widget.messageId, seq: card.seq },
      });
      if (theirs?.body !== input.words.trim()) return yield* notAllowed;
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
    if (input.via === "tap" && input.checkedSent !== undefined && sealed === undefined)
      return yield* invalid("Those answers aren't on this card.");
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
    // Hide this ask from a plan's own record-close moot hook. Roll back that reservation if stale,
    // keeping only the fact the card came from to tell again with the moot close.
    const plan = sealed?.plan;
    const ran =
      input.via === "tap" && plan !== undefined
        ? yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* beginEnding(row, "answered");
                const outcome = yield* input.run(plan, input.checkedSent);
                if (outcome.refused === true || isStalePlan(outcome)) {
                  const text = `This changed since the card was made: ${outcome.text}`.slice(
                    0,
                    600,
                  );
                  const fact = staleRetell(outcome);
                  return yield* Effect.fail({ _tag: "StaleAskAction" as const, text, fact });
                }
                return outcome;
              }),
            )
            .pipe(
              Effect.catchTags({
                StaleAskAction: ({ text, fact }) =>
                  Effect.succeed({
                    _tag: "Stale" as const,
                    error: new KinChatError({ reason: "widget_changed", message: text }),
                    fact,
                  }),
              }),
            )
        : undefined;
    if (ran !== undefined && "_tag" in ran) {
      if (ran.fact !== undefined) yield* retell(row.orgId, ran.fact);
      // Distinct from a moot: the card was asked, and its tap found its record changed.
      yield* end(
        row,
        "stale",
        now,
        { title: "Nothing was done", text: ran.error.message, refused: true },
        ran.fact === undefined ? undefined : { passive: true },
      );
      return ran.error;
    }
    if (ran === undefined) yield* beginEnding(row, "answered");
    const name = (yield* personName(row.orgId, input.personId)) ?? row.personName;
    const saved = {
      personId: input.personId,
      name,
      button: option.label,
      ...(dismissed ? { dismissed: true as const } : {}),
      ...(input.words === undefined ? {} : { words: input.words }),
      ...(values === undefined ? {} : { values }),
      ...(input.attachmentId === undefined ? {} : { attachmentId: input.attachmentId }),
      ...(ran === undefined ? {} : { outcome: ran.text }),
    };
    yield* finishEnding(row, "answered", now, ran ?? { title: "Answered", text: option.label }, {
      answer: {
        saved,
        button: option.optionId,
        via: input.via,
        clientActionId: input.via === "tap" ? input.clientActionId : null,
      },
    });
    const typed = input.words?.trim() || Object.values(values ?? {}).join(", ");
    return {
      replayed: false as const,
      said: typed === "" ? choiceResumeText(option.label, row.question) : typed,
    };
  }, transaction);

  const findOwn = Effect.fn("KinAsks.findOwn")(function* (input: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: KinWakeupId;
    readonly by: "id" | "about" | "text";
    readonly value: string;
    /** A confined turn's: only asks whose card is in this chat exist for it. */
    readonly inChat?: KinChatId | undefined;
  }) {
    const selector =
      input.by === "id"
        ? sql`ask_id = ${input.value.toUpperCase()}`
        : input.by === "about"
          ? sql`EXISTS (SELECT 1 FROM json_each(about_json) WHERE value = ${input.value.toUpperCase()})`
          : sql`question = ${input.value}`;
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND ${sql.literal(madeByAgent)}
        AND ${input.by === "id" ? sql`1 = 1` : sql`ending IS NULL`} AND ${selector}
        ${input.inChat === undefined ? sql`` : sql`AND chat_id = ${input.inChat}`} ORDER BY serial`;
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
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND ${sql.literal(madeByAgent)}
        AND ending IS NULL AND ${selector} ORDER BY serial`;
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
            : sql`chat_id = ${reason.chatId}`;
    const rows = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
      WHERE org_id = ${input.orgId} AND ending IS NULL AND (${match}) ORDER BY serial`;
    const now = yield* Clock.currentTimeMillis;
    for (const row of rows)
      yield* end(
        row,
        "moot",
        now,
        {
          title: "No longer needed",
          text:
            reason.kind === "record"
              ? `No longer needed: ${reason.key} is ${reason.state}.`
              : reason.kind === "person_removed"
                ? "The person no longer has access."
                : reason.kind === "agent_retired"
                  ? "The agent was retired."
                  : "The chat was cleared.",
        },
        reason.kind === "agent_retired" ? { retiring: true } : undefined,
      );
    if (reason.kind === "agent_retired")
      yield* sql`DELETE FROM kin_events WHERE org_id = ${input.orgId} AND agent_id = ${reason.agentId}
        AND state = 'queued' AND tag = 'deferral.due' AND json_extract(json, '$.subject.type') = 'ask'`;
    return rows.length;
  }, transaction);

  const waiting = Effect.fn("KinAsks.waiting")(function* (person: PersonIdentity) {
    const mine = yield* repo.listOpenWaiting(person);
    const others = yield* repo.listOwnersOpenWaiting(person);
    return [...mine, ...others.filter((row) => row.askId !== undefined)].filter(
      (row) => row.askId !== undefined,
    );
  });

  return {
    open,
    revise,
    close,
    endWithCard,
    retry,
    findOwn,
    read,
    ownerTap,
    answer,
    withdraw,
    due,
    expire,
    moot,
    waiting,
  };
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
    WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND ${sql.literal(agentsOwn)}
      AND ending IS NULL AND (asker_chat_id = ${input.chatId} OR chat_id = ${input.chatId})
    ORDER BY asked_at DESC, serial DESC LIMIT 8`;
  const lines = rows.map((row) =>
    row.personId === target && row.chatId === input.chatId
      ? `${row.askId}: "${row.question}" is waiting on ${row.personName}; expires ${day(row.expiresAt)}.`
      : `${row.askId}: asked ${row.personName} a question; the card is still open.`,
  );
  // In a co-owner's own chat, an ask to the owner level waits on her too, though its card is not here.
  if (target === undefined || !(yield* ownerLevel(input.orgId, target))) return lines;
  const owners = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
    WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND ending IS NULL
      AND ${sql.literal(agentsOwn)}
      AND recipient = 'owner_level' AND asker_chat_id <> ${input.chatId}
      AND chat_id <> ${input.chatId}
    ORDER BY asked_at DESC, serial DESC LIMIT 8`;
  const name = owners.length === 0 ? undefined : yield* personName(input.orgId, target);
  return [
    ...lines,
    ...owners.map(
      (row) =>
        `${row.askId}: "${row.question}" is waiting on ${name ?? row.personName}; expires ${day(row.expiresAt)}.`,
    ),
  ];
});

export const askTurnText = Effect.fn("KinAsks.turnText")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly askId: KinAskId;
  readonly chatId: KinChatId;
  readonly ending: Told | "due";
}) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<AskRow>`SELECT ${sql.literal(columns)} FROM kin_asks
    WHERE org_id = ${input.orgId} AND ask_id = ${input.askId} AND agent_id = ${input.agentId}
      AND ${sql.literal(tellsAgent)} AND (chat_id = ${input.chatId} OR asker_chat_id = ${input.chatId})
      AND EXISTS (SELECT 1 FROM kin_chats c JOIN kin_chat_members m
        ON c.org_id = m.org_id AND c.chat_id = m.chat_id
        WHERE c.org_id = ${input.orgId} AND c.chat_id = ${input.chatId}
          AND c.archived_at IS NULL AND m.agent_id = ${input.agentId} AND m.left_at IS NULL)`;
  if (row === undefined || (input.ending === "due" && row.ending !== null)) return undefined;
  // An outcome in a different chat is only a receipt for the reference line, not the answer.
  if (row.chatId !== input.chatId || (yield* personOfChat(row.orgId, row.chatId)) !== row.personId)
    return input.ending === "stale"
      ? `${row.askId}: the private ask ended: ${STALE_WORDS}.`
      : `${row.askId}: the private ask is ${input.ending === "due" ? "still waiting" : input.ending}.`;
  let raisedFrom: string | undefined;
  if (row.askerChatId !== row.chatId) {
    // A group is named; someone's own chat never is, to another person's lane.
    const [source] = yield* sql<{ title: string | null; kind: string }>`SELECT title, kind
      FROM kin_chats WHERE org_id = ${row.orgId} AND chat_id = ${row.askerChatId}`;
    raisedFrom = `Raised from: ${source?.kind === "direct" ? "another chat" : (source?.title ?? "another chat")}.`;
  }
  if (input.ending === "due")
    return [
      raisedFrom,
      `${row.personName} hasn't answered "${row.question}" (asked ${day(row.askedAt)}). Decide: wait (it ends ${day(row.expiresAt)}), ask again in other words, or close it.`,
    ]
      .filter(Boolean)
      .join("\n");
  if (input.ending === "expired" && raisedFrom !== undefined)
    return `${raisedFrom}\n${row.askId}: "${row.question}" ended: expired. Decide: ask again in other words, or leave it closed.`;
  const answer =
    input.ending === "answered" && row.answer !== null
      ? yield* decodeAnswer(row.answer)
      : undefined;
  if (answer === undefined)
    return [
      raisedFrom,
      `${row.askId}: "${row.question}" ended: ${input.ending === "stale" ? STALE_WORDS : input.ending}.`,
    ]
      .filter(Boolean)
      .join("\n");
  return [
    raisedFrom,
    `${answer.name} answered "${row.question}": ${answer.button}.`,
    answer.words,
    ...Object.entries(answer.values ?? {}).map(([key, value]) => `${key}: ${value}`),
    answer.attachmentId === undefined ? undefined : `Attachment: ${answer.attachmentId}`,
    answer.outcome,
  ]
    .filter(Boolean)
    .join("\n");
});
