/**
 * Slack as a bot channel (docs/bots.md, "Slack"): one Socket Mode app per team bot. Askers are
 * resolved by email to relay people; only the asker's Yes/No counts; secrets link to T3.
 * Every message the app hears also goes to the bot's Slack routines. With `botsSlackTruSphereInbox`
 * and a `trusphereBotId`, events TruSphere receives over HTTP take the same path (SlackInbox.ts).
 */
import { RuntimeRequestId, type BotId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type Bot, type BotAsker, type BotChannelId } from "@t3tools/contracts/bots";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { BotChannelError, type BotChannel } from "../bots/BotChannel.ts";
import type { BotService } from "../bots/BotService.ts";
import type { RoutineEventRouter } from "../routineTriggers/RoutineEventRouter.ts";
import { RoutineOutputError, RoutineOutputTargets } from "../routineTriggers/RoutineOutputs.ts";
import * as TeamRelayHost from "../teamRelay/TeamRelayHost.ts";
import * as SlackApiLive from "./SlackApi.ts";
import { SlackApi, type SlackClient, type SlackEnvelope } from "./SlackApi.ts";
import * as SlackInboxLive from "./SlackInbox.ts";
import { SlackInbox, type SlackReceiver } from "./SlackInbox.ts";

const SLACK_BOT_CHANNEL: BotChannelId = "slack";
const APPROVAL_ACTION = "t3_approval";
const HOPS_EVENT = "t3_routine";
/** Slack refuses text blocks over 3000 characters; the T3 thread has the whole answer. */
const SECTION_LIMIT = 2_900;
const RECONCILE_EVERY = "2 minutes";
const INBOX_EVERY = "5 seconds";

export type BotWaker = Pick<BotService["Service"], "wake" | "answerApproval" | "list">;

/** One team bot's Slack app. Kept in the server secret store, never in settings or logs. */
export const SlackBotConfig = Schema.Struct({
  botToken: Schema.String.check(Schema.isPattern(/^xoxb-/)),
  appToken: Schema.String.check(Schema.isPattern(/^xapp-/)),
  /** Where people open T3 Code, such as https://t3.example.com. Without it, links are paths. */
  linkBaseUrl: Schema.optional(Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/))),
  /** Slack user id → email, for people whose Slack profile hides or lacks one. */
  people: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The bot's id on TruSphere, whose Slack app TruSphere adopted or installed. */
  trusphereBotId: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))),
});
export type SlackBotConfig = typeof SlackBotConfig.Type;
const ConfigJson = Schema.fromJsonString(SlackBotConfig);
const decodeConfig = Schema.decodeUnknownEffect(ConfigJson);
const encodeConfig = Schema.encodeEffect(ConfigJson);

export class SlackConfigError extends Schema.TaggedError<SlackConfigError>()("SlackConfigError", {
  botId: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Slack askers become relay people by email (teamrelay.resolveperson, or a test fake). */
export class SlackPeople extends Context.Service<
  SlackPeople,
  {
    readonly resolve: (
      email: string,
    ) => Effect.Effect<{ readonly personId: string; readonly displayName: string } | undefined>;
  }
>()("t3/slack/SlackBots/SlackPeople") {}

export interface StartInput {
  readonly bots: BotWaker;
  readonly router: RoutineEventRouter["Service"];
  /** T3 Code's own path to a thread, which Slack links make absolute. */
  readonly t3Link: (threadId: ThreadId) => string;
}

export class SlackBots extends Context.Service<
  SlackBots,
  {
    readonly channel: BotChannel;
    readonly configure: (
      botId: BotId,
      config: SlackBotConfig,
    ) => Effect.Effect<void, SlackConfigError>;
    readonly unconfigure: (botId: BotId) => Effect.Effect<void, SlackConfigError>;
    /**
     * The kill switch's Slack step: revokes the bot's token at Slack, then forgets the app so
     * nothing reconnects it. A drill checks the token still works and leaves it in place.
     */
    readonly revoke: (
      botId: BotId,
      options: { readonly drill: boolean },
    ) => Effect.Effect<"revoked" | "checked" | "not-connected", SlackConfigError>;
    /** Connects every configured team bot and keeps them in line with BotService. */
    readonly start: (input: StartInput) => Effect.Effect<void>;
  }
>()("t3/slack/SlackBots") {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const slackSecretName = (botId: string) =>
  `slack-bot-${bytesToHex(sha256(encoder.encode(botId))).slice(0, 32)}`;

/** The bot's stored Slack app; undefined when there is none or it doesn't read. */
export const readSlackBotConfig = Effect.fn("SlackBots.readConfig")(function* (botId: string) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* secrets.get(slackSecretName(botId)).pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(stored)) return undefined;
  return yield* decodeConfig(decoder.decode(stored.value)).pipe(
    Effect.orElseSucceed(() => undefined),
  );
});

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Slack mrkdwn treats &, < and > as markup. */
const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const conversationKeyOf = (channel: string, rootTs: string) => `slack:${channel}:${rootTs}`;
const parseConversationKey = (key: string) => {
  const match = /^slack:([^:]+):(.+)$/u.exec(key);
  return match === null ? undefined : { channel: match[1]!, threadTs: match[2]! };
};

interface Session {
  readonly botId: BotId;
  config: SlackBotConfig;
  readonly client: SlackClient;
  readonly self: { readonly userId: string; readonly botId: string };
  readonly scope: Scope.Closeable;
  /** Socket Mode; closed once TruSphere's cutover is `completed`. Posts keep the session. */
  listener: Scope.Closeable | undefined;
  /** TruSphere's last answer; undefined while the bot doesn't use TruSphere's inbox. */
  receiver: SlackReceiver | undefined;
}

/** TruSphere receives the app's events: drain its inbox. */
const drainsInbox = (session: Session) => session.receiver?.receiver === "trusphere_http";

/** Remembers `key`; false when it was already there. */
const remember = (set: Set<string>, key: string) => {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > 2_000) for (const old of [...set].slice(0, 1_000)) set.delete(old);
  return true;
};

const make = Effect.gen(function* () {
  const api = yield* SlackApi;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const outputs = yield* RoutineOutputTargets;
  const people = yield* SlackPeople;
  const inbox = yield* SlackInbox;
  const sql = yield* SqlClient.SqlClient;
  const layerScope = yield* Effect.scope;
  const sessions = new Map<BotId, Session>();
  const bots = new Map<BotId, Bot>();
  /** channel:ts already handled: Slack sends a mention as both message and app_mention. */
  const seen = new Set<string>();
  /** botId|event_id already handled: Socket Mode and TruSphere's inbox overlap during a cutover. */
  const seenEvents = new Set<string>();
  let waker: BotWaker | null = null;
  let router: RoutineEventRouter["Service"] | null = null;
  let t3Link: (threadId: ThreadId) => string = (threadId) => `/${threadId}`;

  const readConfig = (botId: BotId) =>
    readSlackBotConfig(botId).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );

  const link = (config: SlackBotConfig | undefined, threadId: string) => {
    const path = t3Link(threadId as ThreadId);
    return config?.linkBaseUrl === undefined
      ? path
      : `${config.linkBaseUrl.replace(/\/$/u, "")}${path}`;
  };

  const watermark = (onBehalfOf: string | undefined, url: string) => ({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `posted by AI bot${onBehalfOf === undefined ? "" : ` · on behalf of ${escape(onBehalfOf)}`} · <${url}|Open in T3 Code>`,
      },
    ],
  });

  const section = (text: string) => ({
    type: "section",
    text: {
      type: "mrkdwn",
      text: text.length > SECTION_LIMIT ? `${text.slice(0, SECTION_LIMIT)}…` : text,
    },
  });

  const disconnect = Effect.fn("SlackBots.disconnect")(function* (botId: BotId) {
    const session = sessions.get(botId);
    if (session === undefined) return;
    sessions.delete(botId);
    yield* Scope.close(session.scope, Exit.void);
  });

  const resolveAsker = Effect.fn("SlackBots.resolveAsker")(function* (
    session: Session,
    userId: string,
  ) {
    const info = yield* session.client.userInfo(userId).pipe(Effect.option);
    const email = session.config.people?.[userId] ?? Option.getOrUndefined(info)?.email;
    if (email === undefined) return undefined;
    const person = yield* people.resolve(email);
    const asker: BotAsker = {
      channel: SLACK_BOT_CHANNEL,
      id: person?.personId ?? `email:${email.toLowerCase()}`,
      email,
      displayName:
        person?.displayName.trim() || Option.getOrUndefined(info)?.displayName.trim() || email,
    };
    return asker;
  });

  const hasConversation = (botId: BotId, key: string) =>
    sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM bot_conversation
      WHERE bot_id = ${botId} AND channel = ${SLACK_BOT_CHANNEL} AND conversation_key = ${key}
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const onMessage = Effect.fn("SlackBots.onMessage")(function* (
    session: Session,
    event: Record<string, unknown>,
  ) {
    const channel = str(event.channel);
    const ts = str(event.ts);
    const subtype = str(event.subtype);
    if (channel === undefined || ts === undefined) return;
    if (
      subtype !== undefined &&
      !["bot_message", "thread_broadcast", "file_share"].includes(subtype)
    )
      return;
    if (!remember(seen, `${session.botId}|${channel}|${ts}`)) return;

    const user = str(event.user);
    const text = str(event.text) ?? "";
    const threadTs = str(event.thread_ts);
    const fromSelf = user === session.self.userId || str(event.bot_id) === session.self.botId;
    const fromBot = fromSelf || str(event.bot_id) !== undefined || subtype === "bot_message";
    const mention = `<@${session.self.userId}>`;
    const mentionsBot = str(event.type) === "app_mention" || text.includes(mention);
    const metadata = record(event.metadata);
    const hopsValue = record(metadata.event_payload).hops;
    const hops =
      str(metadata.event_type) === HOPS_EVENT && typeof hopsValue === "number"
        ? hopsValue
        : undefined;

    if (router !== null)
      yield* router.slackMessage(session.botId, {
        channel,
        user,
        text,
        ts,
        ...(threadTs === undefined ? {} : { threadTs }),
        mentionsBot,
        fromSelf,
        fromBot,
        ...(hops === undefined ? {} : { hops }),
      });

    const bot = bots.get(session.botId);
    if (waker === null || bot === undefined || !bot.enabled || fromBot || user === undefined)
      return;
    const isDm = str(event.channel_type) === "im";
    const key = conversationKeyOf(channel, threadTs ?? ts);
    const wakes =
      (isDm && bot.wake.directMessages) ||
      (mentionsBot && bot.wake.mentions) ||
      (threadTs !== undefined && (yield* hasConversation(session.botId, key)));
    if (!wakes) return;
    const asker = yield* resolveAsker(session, user);
    if (asker === undefined) {
      return yield* session.client
        .postEphemeral({
          channel,
          user,
          ...(threadTs === undefined ? {} : { threadTs }),
          text: "I can only help people whose Slack account has an email address I can match to the team.",
        })
        .pipe(Effect.ignore);
    }
    yield* waker
      .wake({
        botId: session.botId,
        channel: SLACK_BOT_CHANNEL,
        conversationKey: key,
        asker,
        text: text.split(mention).join("").trim(),
        wakeId: `slack:${channel}:${ts}`,
      })
      .pipe(
        Effect.catch((error) =>
          session.client
            .postEphemeral({ channel, user, threadTs: threadTs ?? ts, text: error.message })
            .pipe(Effect.ignore),
        ),
      );
  });

  const ApprovalValue = Schema.fromJsonString(
    Schema.Struct({ t: Schema.String, r: Schema.String, d: Schema.Literals(["yes", "no"]) }),
  );
  const decodeApproval = Schema.decodeUnknownOption(ApprovalValue);
  const encodeApproval = Schema.encodeEffect(ApprovalValue);

  const onInteraction = Effect.fn("SlackBots.onInteraction")(function* (
    session: Session,
    payload: Record<string, unknown>,
  ) {
    if (str(payload.type) !== "block_actions" || waker === null) return;
    const user = str(record(payload.user).id);
    const channel = str(record(payload.channel).id);
    const message = record(payload.message);
    const threadTs = str(message.thread_ts) ?? str(message.ts);
    const action = (Array.isArray(payload.actions) ? payload.actions : [])
      .map(record)
      .find((candidate) => str(candidate.action_id) === APPROVAL_ACTION);
    if (user === undefined || channel === undefined || action === undefined) return;
    const value = decodeApproval(str(action.value) ?? "");
    if (Option.isNone(value)) return;
    const refuse = (text: string) =>
      session.client
        .postEphemeral({ channel, user, ...(threadTs === undefined ? {} : { threadTs }), text })
        .pipe(Effect.ignore);
    const asker = yield* resolveAsker(session, user);
    if (asker === undefined) return yield* refuse("Only the person who asked can answer.");
    yield* waker
      .answerApproval({
        threadId: value.value.t as ThreadId,
        requestId: RuntimeRequestId.make(value.value.r),
        asker,
        decision: value.value.d === "yes" ? "accept" : "decline",
      })
      .pipe(Effect.catch((error) => refuse(error.message)));
  });

  const onEnvelope = (session: Session) => (envelope: SlackEnvelope) => {
    const payload = record(envelope.payload);
    const eventId = str(payload.event_id);
    const handled =
      eventId !== undefined && !remember(seenEvents, `${session.botId}|${eventId}`)
        ? Effect.void
        : envelope.type === "events_api"
          ? (() => {
              const event = record(payload.event);
              const type = str(event.type);
              return type === "message" || type === "app_mention"
                ? onMessage(session, event)
                : Effect.void;
            })()
          : envelope.type === "interactive"
            ? onInteraction(session, payload)
            : Effect.void;
    return handled.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("slack: handling an event failed", { botId: session.botId, cause }),
      ),
    );
  };

  const connect = Effect.fn("SlackBots.connect")(function* (botId: BotId, config: SlackBotConfig) {
    yield* disconnect(botId);
    const client = api.client({ botToken: config.botToken, appToken: config.appToken });
    const self = yield* client.authTest;
    const scope = yield* Scope.fork(layerScope);
    sessions.set(botId, {
      botId,
      config,
      client,
      self,
      scope,
      listener: undefined,
      receiver: undefined,
    });
  });

  /** None when TruSphere didn't answer: the last answer stands, so an outage doesn't undo a cutover. */
  const receiverOf = Effect.fn("SlackBots.receiverOf")(function* (config: SlackBotConfig) {
    if (config.trusphereBotId === undefined || !(yield* inbox.enabled))
      return Option.some(undefined);
    return yield* inbox.receiver(config.trusphereBotId);
  });

  /**
   * TruSphere's inbox drains whenever TruSphere receives the app's events, which a cutover needs
   * before it can complete; Socket Mode stays on until the cutover is `completed`.
   */
  const route = Effect.fn("SlackBots.route")(function* (botId: BotId) {
    const config = sessions.get(botId)?.config;
    if (config === undefined) return;
    const answer = yield* receiverOf(config);
    const session = sessions.get(botId);
    if (session === undefined) return;
    if (Option.isSome(answer)) session.receiver = answer.value;
    const socket = !(drainsInbox(session) && session.receiver?.cutover === "completed");
    if (socket && session.listener === undefined) {
      const listener = yield* Scope.fork(session.scope);
      // Another sync opened one meanwhile.
      if (session.listener !== undefined) return yield* Scope.close(listener, Exit.void);
      session.listener = listener;
      yield* session.client.listen(onEnvelope(session)).pipe(Scope.provide(listener));
    } else if (!socket && session.listener !== undefined) {
      const listener = session.listener;
      session.listener = undefined;
      yield* Scope.close(listener, Exit.void);
    }
  });

  const drainInboxes = Effect.gen(function* () {
    for (const session of sessions.values()) {
      const trusphereBotId = session.config.trusphereBotId;
      if (!drainsInbox(session) || trusphereBotId === undefined) continue;
      for (const envelope of yield* inbox.drain(trusphereBotId))
        yield* onEnvelope(session)(envelope);
    }
  });

  /** Team bots that are on and have a Slack app connect; the rest disconnect. */
  const reconcileBot = Effect.fn("SlackBots.reconcileBot")(function* (botId: BotId) {
    const bot = bots.get(botId);
    const config = bot?.kind === "team" && bot.enabled ? yield* readConfig(botId) : undefined;
    if (config === undefined) return yield* disconnect(botId);
    const current = sessions.get(botId);
    if (
      current !== undefined &&
      current.config.botToken === config.botToken &&
      current.config.appToken === config.appToken
    ) {
      current.config = config;
    } else {
      const connected = yield* connect(botId, config).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("slack: a bot's app did not connect", { botId, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (!connected) return;
    }
    yield* route(botId);
  });

  const reconcileAll = Effect.gen(function* () {
    if (waker === null) return;
    const { bots: listed } = yield* waker.list();
    bots.clear();
    for (const bot of listed) bots.set(bot.id, bot);
    for (const botId of new Set([...bots.keys(), ...sessions.keys()])) yield* reconcileBot(botId);
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("slack: bots failed to sync", { cause })));

  const channelError = (operation: "reply" | "askApproval") => (cause: unknown) =>
    new BotChannelError({ channel: SLACK_BOT_CHANNEL, operation, cause });

  const conversation = Effect.fn("SlackBots.conversation")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly conversation_key: string; readonly asker_json: string }>`
      SELECT conversation_key, asker_json FROM bot_conversation
      WHERE thread_id = ${threadId} AND channel = ${SLACK_BOT_CHANNEL}
    `;
    const row = rows[0];
    if (row === undefined) return undefined;
    const asker = record(
      (() => {
        try {
          return JSON.parse(row.asker_json);
        } catch {
          return undefined;
        }
      })(),
    );
    return { key: row.conversation_key, askerName: str(asker.displayName) };
  });

  const sessionFor = (botId: BotId) =>
    Effect.suspend(() => {
      const session = sessions.get(botId);
      return session === undefined
        ? Effect.fail(
            new SlackConfigError({ botId, detail: "The bot's Slack app is not connected." }),
          )
        : Effect.succeed(session);
    });

  const reply: BotChannel["reply"] = Effect.fn("SlackBots.reply")(
    function* (input) {
      const session = yield* sessionFor(input.botId);
      const target = parseConversationKey(input.conversationKey);
      if (target === undefined)
        return yield* new SlackConfigError({
          botId: input.botId,
          detail: "Not a Slack conversation.",
        });
      const asked = yield* conversation(input.threadId);
      yield* session.client.postMessage({
        channel: target.channel,
        threadTs: target.threadTs,
        text: input.text,
        blocks: [
          section(input.text),
          watermark(asked?.askerName, link(session.config, input.threadId)),
        ],
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Slack Web API call, not window.postMessage.
      });
    },
    (effect) => effect.pipe(Effect.mapError(channelError("reply"))),
  );

  const askApproval: BotChannel["askApproval"] = Effect.fn("SlackBots.askApproval")(
    function* (input) {
      const session = yield* sessionFor(input.botId);
      const asked = yield* conversation(input.threadId);
      const target = asked === undefined ? undefined : parseConversationKey(asked.key);
      if (target === undefined)
        return yield* new SlackConfigError({
          botId: input.botId,
          detail: "No Slack conversation.",
        });
      const url = link(session.config, input.threadId);
      // A secret or other input can't be typed into Slack; the T3 card takes it.
      const needsT3 = input.request.kind === "user_input" || input.request.kind === "auth_refresh";
      const question = needsT3
        ? `${escape(input.asker.displayName)}, I need something only you can enter. <${url}|Open the card in T3 Code>; Slack never sees it.`
        : `${escape(input.asker.displayName)}, may I go ahead ${
            input.summary === undefined
              ? `(${input.request.kind})`
              : `with ${escape(input.summary)}`
          }? Only you can answer; no answer in 10 minutes is No.`;
      const button = (label: "Yes" | "No", value: string) => ({
        type: "button",
        action_id: APPROVAL_ACTION,
        text: { type: "plain_text", text: label },
        ...(label === "Yes" ? { style: "primary" } : {}),
        value,
      });
      const yes = yield* encodeApproval({ t: input.threadId, r: input.request.id, d: "yes" });
      const no = yield* encodeApproval({ t: input.threadId, r: input.request.id, d: "no" });
      yield* session.client.postMessage({
        channel: target.channel,
        threadTs: target.threadTs,
        text: question,
        blocks: [
          section(question),
          ...(needsT3
            ? []
            : [{ type: "actions", elements: [button("Yes", yes), button("No", no)] }]),
          watermark(input.asker.displayName, url),
        ],
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Slack Web API call, not window.postMessage.
      });
    },
    (effect) => effect.pipe(Effect.mapError(channelError("askApproval"))),
  );

  const linkToThread: BotChannel["linkToThread"] = (threadId) => link(undefined, threadId);

  const botChanged: NonNullable<BotChannel["botChanged"]> = (change) => {
    if (change._tag === "saved") bots.set(change.bot.id, change.bot);
    else bots.delete(change.id);
    return reconcileBot(change._tag === "saved" ? change.bot.id : change.id).pipe(
      Effect.catchCause((cause) => Effect.logWarning("slack: a bot change failed", { cause })),
    );
  };

  yield* outputs.register({
    slackPost: Effect.fn("SlackBots.routinePost")(
      function* (input) {
        const session = yield* sessionFor(input.botId as BotId);
        yield* session.client.postMessage({
          channel: input.channel,
          ...(input.threadTs === undefined ? {} : { threadTs: input.threadTs }),
          text: input.text,
          blocks: [section(input.text), watermark(undefined, link(session.config, input.threadId))],
          metadata: { event_type: HOPS_EVENT, event_payload: { hops: input.hops } },
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Slack Web API call, not window.postMessage.
        });
      },
      (effect) =>
        effect.pipe(Effect.mapError((error) => new RoutineOutputError({ detail: error.message }))),
    ),
  });

  const configure = Effect.fn("SlackBots.configure")(
    function* (botId: BotId, config: SlackBotConfig) {
      const json = yield* encodeConfig(config);
      yield* secrets.set(slackSecretName(botId), encoder.encode(json));
      yield* reconcileBot(botId);
    },
    (effect, botId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlackConfigError({ botId, detail: "Could not store the bot's Slack app.", cause }),
        ),
      ),
  );

  const unconfigure = Effect.fn("SlackBots.unconfigure")(
    function* (botId: BotId) {
      yield* disconnect(botId);
      yield* secrets.remove(slackSecretName(botId));
    },
    (effect, botId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlackConfigError({ botId, detail: "Could not remove the bot's Slack app.", cause }),
        ),
      ),
  );

  const revoke = Effect.fn("SlackBots.revoke")(
    function* (botId: BotId, options: { readonly drill: boolean }) {
      const config = yield* readConfig(botId);
      if (config === undefined) return "not-connected" as const;
      // Built from the stored app, not the session: turning the bot off has already closed that.
      const client = api.client({ botToken: config.botToken, appToken: config.appToken });
      if (options.drill) {
        yield* client.authTest;
        return "checked" as const;
      }
      yield* client.revoke.pipe(
        // A token Slack already refuses is as revoked as this makes it.
        Effect.catchIf(
          (error) => error.code === "invalid_auth" || error.code === "token_revoked",
          () => Effect.void,
        ),
      );
      yield* disconnect(botId);
      yield* secrets.remove(slackSecretName(botId));
      return "revoked" as const;
    },
    (effect, botId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SlackConfigError({ botId, detail: "Slack did not revoke the bot's token.", cause }),
        ),
      ),
  );

  const start = Effect.fn("SlackBots.start")(function* (input: StartInput) {
    waker = input.bots;
    router = input.router;
    t3Link = input.t3Link;
    yield* reconcileAll;
    yield* reconcileAll.pipe(
      Effect.delay(RECONCILE_EVERY),
      Effect.repeat(Schedule.spaced(RECONCILE_EVERY)),
      Effect.forkIn(layerScope),
    );
    yield* drainInboxes.pipe(
      Effect.catchCause((cause) => Effect.logWarning("slack: draining an inbox failed", { cause })),
      Effect.delay(INBOX_EVERY),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
  });

  return SlackBots.of({
    channel: { id: SLACK_BOT_CHANNEL, reply, askApproval, linkToThread, botChanged },
    configure,
    unconfigure,
    revoke,
    start,
  });
});

export const layer = Layer.effect(SlackBots, make);

const ResolvedPerson = Schema.Struct({ personId: Schema.String, displayName: Schema.String });
const decodeResolvedPerson = Schema.decodeUnknownEffect(ResolvedPerson);

/** Slack askers become relay people through the host's teamrelay.resolveperson. */
const layerPeopleFromTeamRelay = Layer.effect(
  SlackPeople,
  Effect.gen(function* () {
    const host = yield* TeamRelayHost.TeamRelayHost;
    return SlackPeople.of({
      resolve: Effect.fn("SlackPeople.resolve")((email: string) =>
        host.callAsHost("teamrelay.resolveperson", [email]).pipe(
          Effect.flatMap(decodeResolvedPerson),
          Effect.map((person): { personId: string; displayName: string } | undefined => person),
          Effect.catchCause((cause) =>
            Effect.logDebug("slack: no relay person for an asker", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        ),
      ),
    });
  }),
);

/** The live adapter: Slack over HTTPS and Socket Mode, askers through Team Relay. */
export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(SlackApiLive.layer, layerPeopleFromTeamRelay, SlackInboxLive.layerLive),
  ),
);
