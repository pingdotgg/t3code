/**
 * Shared T3 threads, host side (team-relay docs/thread-share.md). A collaborator's kind 4010 runs
 * only after this server checks it against the newest relay-signed grant itself: the relay checks
 * too, but this is what stops a compromised relay from raising anyone's level here.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import { CommandId, MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TeamRelayError,
  TeamRelayIdentity,
  TeamRelayOrgSettings,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts/teamRelay";
import {
  TeamRelayThreadActivity,
  type TeamRelayThreadShareAction,
  type TeamRelayPeopleCandidates,
  type TeamRelayThreadSharing,
} from "@t3tools/contracts/teamRelayChat";
import { type BotWriteWindowChoice } from "@t3tools/contracts/bots";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { promoteIfBubble } from "../orchestration-v2/bubbleThreads.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  authorizeThreadAction,
  KIND,
  publicKeyOf,
  signEvent,
  tagValue,
  ThreadActionPayload,
  type NostrEvent,
} from "./nostr.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";
import { isPersonalSlackThreadOrAncestor } from "./personalSlackTaint.ts";
import { ACTIVITY_TOPIC, DELETED_TOPIC, HOST_TOPIC, TRANSCRIPT_TOPIC } from "./threadInvites.ts";

export class TeamRelayHost extends Context.Service<
  TeamRelayHost,
  {
    readonly sharing: (threadId: ThreadId) => Effect.Effect<TeamRelayThreadSharing, TeamRelayError>;
    /** The people this person can name, such as in a team bot's access list. */
    readonly peopleCandidates: Effect.Effect<TeamRelayPeopleCandidates, TeamRelayError>;
    readonly shareAction: (
      action: Extract<TeamRelayThreadShareAction, { readonly _tag: "share" | "unshare" }>,
    ) => Effect.Effect<void, TeamRelayError>;
    /** Connects the host when this server has shared threads, and keeps it connected. */
    readonly start: Effect.Effect<void>;
    /** One connect attempt, for `start` and tests. */
    readonly connect: Effect.Effect<void, TeamRelayError>;
    /** This host's key, registered under this server's person (bots run on a registered host). */
    readonly register: Effect.Effect<string, TeamRelayError>;
    /** The bot thread for a bot's conversation: a shared thread tagged with the bot's key. */
    readonly ensureBotThread: (
      threadId: ThreadId,
      botPubkey: string,
    ) => Effect.Effect<string, TeamRelayError>;
    /** One admin call signed by the host key, which may only `resolvekey` and `resolveperson`. */
    readonly callAsHost: (
      method: string,
      params: ReadonlyArray<unknown>,
    ) => Effect.Effect<unknown, TeamRelayError>;
    /** Who answers approvals in bot threads; Team Relay bots set it when they start. */
    readonly setBotThreads: (handler: BotThreadHandler) => Effect.Effect<void>;
    /** The thread's channel, created and mirrored on first use, with what the thread said before. */
    readonly ensureThread: (threadId: ThreadId) => Effect.Effect<string, TeamRelayError>;
    /** The thread's channel id, whether or not it exists yet. */
    readonly groupIdOf: (threadId: ThreadId) => Effect.Effect<string, TeamRelayError>;
    /** The local thread a channel of this host mirrors, if it is one. */
    readonly threadOf: (groupId: string) => Effect.Effect<ThreadId | undefined, TeamRelayError>;
    /** True when this host mirrors `threadId` on Team Relay (direct share or invite). */
    readonly isThreadShared: (threadId: ThreadId) => Effect.Effect<boolean, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayHost") {}

/**
 * Bot threads, as the bot adapter knows them. A collaborator's `answer_approval` there goes to the
 * adapter, which counts only the turn's asker; `prompt` may answer only while `live`. The same
 * action with `endWriteWindow` ends the sender's own write window on the bot.
 */
export interface BotThreadHandler {
  readonly state: (threadId: ThreadId) => Effect.Effect<"live" | "stopped" | undefined>;
  readonly answer: (input: {
    readonly threadId: ThreadId;
    readonly sender: string;
    readonly requestId: string;
    readonly decision: "accept" | "decline";
    readonly writeWindow?: BotWriteWindowChoice;
  }) => Effect.Effect<BotThreadActionOutcome>;
  readonly endWriteWindow: (input: {
    readonly threadId: ThreadId;
    readonly sender: string;
    readonly grantId: string;
  }) => Effect.Effect<BotThreadActionOutcome>;
}

type BotThreadActionOutcome = { readonly outcome: "done" | "refused"; readonly reason?: string };

const HOST_KEY_SECRET = "team-relay-host-key";
const HOST_NAME = "T3 Code";
/** Mirrored text is capped; collaborators read the rest on the owner's screen. */
const MIRROR_TEXT_LIMIT = 16 * 1024;
const TRANSCRIPT_PAGE = 100;
const HANDLED_LIMIT = 2048;
const PENDING_LIMIT = 256;
/** Stored actions from before a session are not asked for again; this covers clock skew. */
const REPLAY_SKEW_SECONDS = 60;
/** An action this old is refused even if the relay delivers it: its sender has moved on. */
const ACTION_MAX_AGE_SECONDS = 5 * 60;
/**
 * Liveness: each shared thread gets a heartbeat this often, saying the host is up for a while
 * longer. They're stored like all activity until the relay reports hosts itself.
 */
const HEARTBEAT_INTERVAL = "5 minutes";
const HEARTBEAT_VALID_SECONDS = 12 * 60;

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeHosts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ pubkey: Schema.String })),
);
const decodeShares = Schema.decodeUnknownEffect(
  Schema.Struct({
    shares: Schema.Array(
      Schema.Struct({
        subjectType: Schema.Literals(["person", "group", "channel"]),
        subjectId: Schema.String,
        level: Schema.Literals(["view", "comment", "suggest", "prompt", "full"]),
      }),
    ),
    people: Schema.Array(
      Schema.Struct({
        personId: Schema.String,
        level: Schema.Literals(["view", "comment", "suggest", "prompt", "full"]),
      }),
    ),
  }),
);
const decodeShareTargets = Schema.decodeUnknownEffect(
  Schema.Struct({
    people: Schema.Array(Schema.Struct({ id: Schema.String, displayName: Schema.String })),
    groups: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    channels: Schema.Array(
      Schema.Struct({ id: Schema.String, groupId: Schema.String, name: Schema.String }),
    ),
    caps: TeamRelayOrgSettings.fields.threadShareCaps,
  }),
);
const decodePayload = Schema.decodeOption(ThreadActionPayload);
const decodeResolved = Schema.decodeUnknownEffect(Schema.Struct({ personId: Schema.String }));
const encodeActivity = Schema.encodeSync(Schema.fromJsonString(TeamRelayThreadActivity));

const isTeamRelayError = Schema.is(TeamRelayError);

/** The thread's channel id: stable for this host and thread, and says nothing about the thread. */
export const threadGroupId = (hostPubkey: string, threadId: string) =>
  `t3-${bytesToHex(sha256(new TextEncoder().encode(`${hostPubkey}:${threadId}`))).slice(0, 40)}`;

interface HostSession {
  readonly key: string;
  readonly connection: RelayConnection;
  readonly scope: Scope.Closeable;
  readonly relayPubkey: string;
  readonly startedAt: number;
  open: boolean;
  readonly threads: Map<string, ThreadId>;
  readonly grants: Map<string, Array<NostrEvent>>;
  /** Actions that came before any grant for their sender, by event id. */
  readonly pending: Map<string, NostrEvent>;
  /** `groupId:messageId` of each message sent; forks repeat their source's message ids. */
  readonly mirrored: Set<string>;
  /** Threads whose deletion this session already announced. */
  readonly deleted: Set<string>;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let current: HostSession | null = null;
  let botThreads: BotThreadHandler | null = null;
  // Threads mid-share (before groupCreate/sharethread finish): closes the race with Slack reads.
  const sharingInFlight = new Map<ThreadId, number>();
  // Outlives sessions: a reconnect inside the skew window redelivers actions already run.
  const handled = new Set<string>();
  // Shared threads whose earlier messages aren't all sent; a new session picks them up again.
  const transcriptsDue = new Map<string, ThreadId>();
  const transcriptLock = yield* Semaphore.make(1);

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));
  const failed = (detail: string) => () => new TeamRelayError({ reason: "failed", detail });

  const hostKey = secrets
    .getOrCreateRandom(HOST_KEY_SECRET, 32)
    .pipe(Effect.mapError(failed("The host key could not be read.")));

  /** Registers the host key under this server's person, once (`teamrelay.registerhost`). */
  const ensureRegistered = Effect.fn("TeamRelayHost.ensureRegistered")(function* () {
    const key = yield* hostKey;
    const pubkey = publicKeyOf(key);
    const hosts = yield* relay
      .call("teamrelay.listhosts", [])
      .pipe(Effect.flatMap(decodeHosts), Effect.mapError(asRelayError("host list")));
    if (hosts.some((host) => host.pubkey === pubkey)) return pubkey;
    const identity = yield* relay
      .call("teamrelay.whoami", [])
      .pipe(Effect.flatMap(decodeIdentity), Effect.mapError(asRelayError("identity")));
    const proof = signEvent(key, {
      kind: KIND.httpAuth,
      created_at: yield* nowSeconds,
      tags: [["t3_host", identity.personId]],
      content: "",
    });
    yield* relay.call("teamrelay.registerhost", [pubkey, HOST_NAME, proof]);
    return pubkey;
  });

  const publishActivity = Effect.fn("TeamRelayHost.publishActivity")(function* (
    session: HostSession,
    groupId: string,
    activity: TeamRelayThreadActivity,
    options: { readonly topics?: ReadonlyArray<string>; readonly at?: number } = {},
  ) {
    const { topics = [ACTIVITY_TOPIC], at = yield* nowSeconds } = options;
    yield* session.connection.publish(
      signEvent(yield* hostKey, {
        kind: KIND.threadActivity,
        created_at: at,
        tags: [["h", groupId], ...topics.map((topic) => ["t", topic])],
        content: encodeActivity(activity),
      }),
    );
  });
  const report = (...args: Parameters<typeof publishActivity>) =>
    publishActivity(...args).pipe(Effect.ignore);

  const commandId = (label: string) =>
    CommandId.make(`server:team-relay:${label}:${bytesToHex(randomBytes(12))}`);

  /** Does what an allowed action asks; the level was checked before this runs. */
  const execute = Effect.fn("TeamRelayHost.execute")(function* (
    threadId: ThreadId,
    action: NonNullable<ReturnType<typeof authorizeThreadAction>["action"]>,
    event: NostrEvent,
  ) {
    const payload: typeof ThreadActionPayload.Type = Option.getOrElse(
      decodePayload(event.content),
      () => ({}),
    );
    switch (action) {
      case "view":
        if (payload.leave === true) return yield* leave(event);
        return { outcome: "done" as const };
      case "view_diffs":
      case "comment":
        return { outcome: "done" as const };
      case "send_prompt": {
        const text = payload.text?.trim();
        if (!text) return { outcome: "refused" as const, reason: "empty prompt" };
        // A turn here would run as the owner's; people talk to a bot where they asked it.
        if (botThreads !== null && (yield* botThreads.state(threadId)) !== undefined)
          return {
            outcome: "refused" as const,
            reason: "talk to the bot in the conversation where you asked it",
          };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "server",
          commandId: commandId("prompt"),
          threadId,
          messageId: MessageId.make(`team-relay:${event.id}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        return { outcome: "done" as const };
      }
      case "interrupt":
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: commandId("stop"),
          threadId,
          reason: "Stopped by a collaborator",
        });
        return { outcome: "done" as const };
      case "answer_approval": {
        const bot =
          botThreads !== null && (yield* botThreads.state(threadId)) !== undefined
            ? botThreads
            : null;
        if (bot !== null && payload.endWriteWindow)
          return yield* bot.endWriteWindow({
            threadId,
            sender: event.pubkey,
            grantId: payload.endWriteWindow,
          });
        if (!payload.requestId || !payload.decision)
          return { outcome: "refused" as const, reason: "name the request and a decision" };
        if (bot !== null)
          return yield* bot.answer({
            threadId,
            sender: event.pubkey,
            requestId: payload.requestId,
            decision: payload.decision,
            ...(payload.writeWindow === undefined ? {} : { writeWindow: payload.writeWindow }),
          });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: commandId("respond"),
          threadId,
          requestId: RuntimeRequestId.make(payload.requestId),
          decision: payload.decision,
        });
        return { outcome: "done" as const };
      }
      case "change_settings":
      case "manage_sharing":
        return { outcome: "unsupported" as const };
    }
  });

  /**
   * A collaborator leaving: ends their own person share. Shares through a group or channel they
   * are in stay, as they reach them through that membership.
   */
  const leave = Effect.fn("TeamRelayHost.leave")(function* (event: NostrEvent) {
    const groupId = tagValue(event, "h")!;
    const person = yield* relay
      .call("teamrelay.resolvekey", [event.pubkey], yield* hostKey)
      .pipe(Effect.flatMap(decodeResolved));
    yield* relay.call("teamrelay.unsharethread", [groupId, "person", person.personId]);
    return { outcome: "done" as const };
  });

  const markHandled = (id: string) => {
    handled.add(id);
    if (handled.size > HANDLED_LIMIT) handled.delete(handled.values().next().value!);
  };

  /**
   * Collaborator actions and the grants that cover them, in the order the relay sent them. An
   * action can arrive before its grant, so one with no grant yet waits for the next grant.
   */
  const onRelayEvent = (session: HostSession) => (event: NostrEvent) =>
    Effect.gen(function* () {
      const groupId = tagValue(event, "h");
      if (!groupId) return;
      const threadId = session.threads.get(groupId);
      if (event.kind === KIND.threadGrant) {
        const grants = session.grants.get(groupId) ?? [];
        grants.push(event);
        session.grants.set(groupId, grants);
        if (!threadId) return;
        // A snapshot: an action still without its grant is put back, and must not be revisited.
        for (const waiting of Array.from(session.pending.values())) {
          if (tagValue(waiting, "h") !== groupId) continue;
          session.pending.delete(waiting.id);
          yield* considerAction(session, groupId, threadId, waiting);
        }
        return;
      }
      if (event.kind !== KIND.threadAction) return;
      if (!threadId || handled.has(event.id) || session.pending.has(event.id)) return;
      yield* considerAction(session, groupId, threadId, event);
    });

  /** Decides in the reader fiber, so no grant can land between the verdict and the wait. */
  const considerAction = Effect.fn("TeamRelayHost.considerAction")(function* (
    session: HostSession,
    groupId: string,
    threadId: ThreadId,
    event: NostrEvent,
  ) {
    const now = yield* nowSeconds;
    if (event.created_at < now - ACTION_MAX_AGE_SECONDS) {
      markHandled(event.id);
      yield* Effect.logInfo("team relay: refused a stale thread action");
      return yield* report(session, groupId, {
        _tag: "actionResult",
        actionId: event.id,
        outcome: "refused",
        reason: "refused: this action is too old",
      }).pipe(Effect.forkIn(session.scope), Effect.asVoid);
    }
    const verdict = authorizeThreadAction({
      action: event,
      grants: session.grants.get(groupId) ?? [],
      relayPubkey: session.relayPubkey,
      threadId: groupId,
      now,
      botThread: botThreads !== null && (yield* botThreads.state(threadId)) === "live",
    });
    if (verdict.reason === "no_grant") {
      if (session.pending.size >= PENDING_LIMIT)
        session.pending.delete(session.pending.keys().next().value!);
      session.pending.set(event.id, event);
      return;
    }
    markHandled(event.id);
    // Answering waits for the relay's OK, which this reader fiber delivers: run it beside it.
    yield* handleAction(session, groupId, threadId, event, verdict).pipe(
      Effect.forkIn(session.scope),
    );
  });

  const handleAction = Effect.fn("TeamRelayHost.handleAction")(function* (
    session: HostSession,
    groupId: string,
    threadId: ThreadId,
    event: NostrEvent,
    verdict: ReturnType<typeof authorizeThreadAction>,
  ) {
    if (verdict.decision !== "allow" || verdict.action === undefined) {
      const reason =
        verdict.decision === "queued_for_owner"
          ? "suggestions aren't supported by this host yet"
          : `refused: ${verdict.reason ?? (verdict.level ? `a ${verdict.level} share can't do that` : "not allowed")}`;
      yield* Effect.logInfo("team relay: refused a thread action").pipe(
        Effect.annotateLogs({ reason: verdict.reason ?? verdict.decision }),
      );
      return yield* report(session, groupId, {
        _tag: "actionResult",
        actionId: event.id,
        outcome: verdict.decision === "queued_for_owner" ? "unsupported" : "refused",
        reason,
      });
    }
    const result = yield* execute(threadId, verdict.action, event).pipe(
      Effect.orElseSucceed(() => ({
        outcome: "refused" as const,
        reason: "the thread refused it",
      })),
    );
    yield* report(session, groupId, { _tag: "actionResult", actionId: event.id, ...result });
  });

  const resubscribe = (session: HostSession) =>
    session.threads.size === 0
      ? Effect.void
      : session.connection
          .subscribe(
            "actions",
            [
              { kinds: [KIND.threadGrant], "#h": [...session.threads.keys()] },
              {
                kinds: [KIND.threadAction],
                "#h": [...session.threads.keys()],
                since: session.startedAt - REPLAY_SKEW_SECONDS,
              },
            ],
            onRelayEvent(session),
          )
          .pipe(Scope.provide(session.scope));

  const mirroredMessage = (
    message: Pick<OrchestrationV2ConversationMessage, "id" | "role" | "text">,
  ): TeamRelayThreadActivity => ({
    _tag: "message",
    messageId: message.id,
    role: message.role,
    text: message.text.slice(0, MIRROR_TEXT_LIMIT),
    truncated: message.text.length > MIRROR_TEXT_LIMIT,
  });

  /** The parts of a thread collaborators see: finished messages, run states and requests. */
  const mirrorOf = (
    session: HostSession,
    groupId: string,
    stored: OrchestrationV2StoredEvent,
  ): TeamRelayThreadActivity | null => {
    const event = stored.event;
    switch (event.type) {
      case "message.updated": {
        const message = event.payload;
        const sent = `${groupId}:${message.id}`;
        if (message.streaming || session.mirrored.has(sent)) return null;
        session.mirrored.add(sent);
        return mirroredMessage(message);
      }
      case "run.updated":
        return { _tag: "run", runId: event.payload.id, status: event.payload.status };
      case "runtime-request.updated":
        return {
          _tag: "request",
          requestId: event.payload.id,
          kind: event.payload.kind,
          status: event.payload.status,
        };
      default:
        return null;
    }
  };

  const mirrorThread = Effect.fn("TeamRelayHost.mirror")(
    function* (session: HostSession, groupId: string, threadId: ThreadId) {
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
        Stream.map((stored) => mirrorOf(session, groupId, stored)),
        Stream.filter((activity): activity is TeamRelayThreadActivity => activity !== null),
        Stream.runForEach((activity) => report(session, groupId, activity)),
      );
    },
    (effect) => Effect.ignore(effect),
  );
  const mirror = (session: HostSession, groupId: string, threadId: ThreadId) =>
    mirrorThread(session, groupId, threadId).pipe(Effect.forkIn(session.scope), Effect.asVoid);

  /**
   * Sends what a thread said before it was shared, newest first so a long one is readable at once,
   * each message at its own time. The relay remembers a finished transcript; an unfinished one may
   * repeat a message, which readers drop by its id.
   */
  const sendTranscript = Effect.fn("TeamRelayHost.sendTranscript")(
    function* (session: HostSession, groupId: string, threadId: ThreadId) {
      const finished = yield* session.connection.query([
        {
          kinds: [KIND.threadActivity],
          "#h": [groupId],
          "#t": [TRANSCRIPT_TOPIC],
          limit: 1,
        },
      ]);
      const now = yield* nowSeconds;
      let before = Number.POSITIVE_INFINITY;
      // Strictly older than the message after it: readers order by time alone.
      let next = now + 1;
      while (finished.length === 0) {
        const page = yield* orchestrator.getTimelinePage(threadId, {
          view: "messages",
          beforePosition: before,
          limit: TRANSCRIPT_PAGE,
        });
        for (const { item } of page.items.toReversed()) {
          if (item.type !== "user_message" && item.type !== "assistant_message") continue;
          if (item.type === "assistant_message" && item.streaming) continue;
          if (item.text.trim() === "") continue;
          next = Math.min(
            next - 1,
            Math.floor(DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) / 1000),
          );
          const sent = `${groupId}:${item.messageId}`;
          if (session.mirrored.has(sent)) continue;
          session.mirrored.add(sent);
          yield* publishActivity(
            session,
            groupId,
            mirroredMessage({
              id: item.messageId,
              role: item.type === "user_message" ? "user" : "assistant",
              text: item.text,
            }),
            { at: next },
          );
        }
        const first = page.items[0];
        if (!page.hasEarlier || first === undefined) {
          yield* publishActivity(
            session,
            groupId,
            { _tag: "host", status: "online", until: now + HEARTBEAT_VALID_SECONDS },
            { topics: [HOST_TOPIC, TRANSCRIPT_TOPIC] },
          );
          break;
        }
        before = first.position;
      }
      transcriptsDue.delete(groupId);
    },
    (effect) =>
      effect.pipe(
        transcriptLock.withPermits(1),
        Effect.catch((error) =>
          Effect.logWarning("team relay: a shared thread's earlier messages were not all sent", {
            error,
          }),
        ),
      ),
  );
  const transcript = (session: HostSession, groupId: string, threadId: ThreadId) =>
    Effect.suspend(() => {
      transcriptsDue.set(groupId, threadId);
      return sendTranscript(session, groupId, threadId).pipe(
        Effect.forkIn(session.scope),
        Effect.asVoid,
      );
    });

  /**
   * Tells collaborators this host is up, per shared thread; a deleted thread gets one `deleted`
   * instead, and nothing after.
   */
  const heartbeat = Effect.fn("TeamRelayHost.heartbeat")(function* (session: HostSession) {
    const now = yield* nowSeconds;
    for (const [groupId, threadId] of session.threads) {
      if (session.deleted.has(groupId)) continue;
      const shell = yield* orchestrator
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (shell === undefined) continue;
      if (shell === null) {
        session.deleted.add(groupId);
        yield* report(
          session,
          groupId,
          { _tag: "host", status: "deleted" },
          { topics: [DELETED_TOPIC] },
        );
        continue;
      }
      yield* report(
        session,
        groupId,
        { _tag: "host", status: "online", until: now + HEARTBEAT_VALID_SECONDS },
        { topics: [HOST_TOPIC] },
      );
    }
  });

  const asRelayError = (what: string) => (error: unknown) =>
    isTeamRelayError(error)
      ? error
      : new TeamRelayError({ reason: "failed", detail: `The relay's ${what} was not understood.` });

  /** The host session, opening it when needed. Refused when the host key isn't registered. */
  const session = lock.withPermits(1)(
    Effect.gen(function* () {
      const credentials = yield* relay.credentials;
      const key = yield* hostKey;
      const sessionKey = `${credentials.url}|${publicKeyOf(key)}`;
      if (current && current.open && current.key === sessionKey) return current;
      if (current) yield* Scope.close(current.scope, Exit.void);
      current = null;
      const relayPubkey = yield* relay.relayPubkey;
      const scope = yield* Scope.fork(layerScope);
      const opened = yield* Effect.gen(function* () {
        const wire = yield* sockets.open(credentials.url);
        const connection = yield* openRelayConnection(wire, credentials.url, key);
        const created: HostSession = {
          key: sessionKey,
          connection,
          scope,
          relayPubkey,
          startedAt: yield* nowSeconds,
          open: true,
          threads: new Map(),
          grants: new Map(),
          pending: new Map(),
          mirrored: new Set(),
          deleted: new Set(),
        };
        yield* connection.closed.pipe(
          Effect.andThen(Effect.sync(() => (created.open = false))),
          Effect.forkScoped,
        );
        const creations = yield* connection.query([
          { kinds: [KIND.groupCreate], authors: [connection.pubkey] },
        ]);
        for (const creation of creations) {
          const groupId = tagValue(creation, "h");
          const threadId = tagValue(creation, "t3_thread_ref");
          if (groupId && threadId) created.threads.set(groupId, ThreadId.make(threadId));
        }
        yield* resubscribe(created);
        for (const [groupId, threadId] of created.threads)
          yield* mirror(created, groupId, threadId);
        for (const [groupId, threadId] of transcriptsDue)
          yield* sendTranscript(created, groupId, threadId).pipe(Effect.forkIn(scope));
        yield* heartbeat(created).pipe(
          Effect.repeat(Schedule.spaced(HEARTBEAT_INTERVAL)),
          Effect.forkScoped,
        );
        return created;
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      current = opened;
      return opened;
    }),
  );

  const assertNotPersonalSlackTainted = Effect.fn("TeamRelayHost.assertNotPersonalSlackTainted")(
    function* (threadId: ThreadId) {
      if (yield* isPersonalSlackThreadOrAncestor(sql, threadId)) {
        return yield* new TeamRelayError({
          reason: "refused",
          detail: "A thread that has read personal Slack cannot be shared in Ping.",
        });
      }
    },
  );

  const withShareInFlight = <A, E, R>(threadId: ThreadId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        sharingInFlight.set(threadId, (sharingInFlight.get(threadId) ?? 0) + 1);
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          const next = (sharingInFlight.get(threadId) ?? 1) - 1;
          if (next <= 0) sharingInFlight.delete(threadId);
          else sharingInFlight.set(threadId, next);
        }),
    );

  /** Creates the thread's channel on first share and starts mirroring it. */
  const ensureThread = Effect.fn("TeamRelayHost.ensureThread")(function* (
    threadId: ThreadId,
    botPubkey?: string,
  ) {
    return yield* withShareInFlight(
      threadId,
      Effect.gen(function* () {
        yield* assertNotPersonalSlackTainted(threadId);
        yield* ensureRegistered();
        const s = yield* session;
        const groupId = threadGroupId(s.connection.pubkey, threadId);
        if (s.threads.has(groupId)) return groupId;
        yield* promoteIfBubble(orchestrator, threadId).pipe(
          Effect.mapError(failed("The bubble could not be made a thread to share.")),
        );
        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("The thread could not be read.")));
        if (shell === null)
          return yield* new TeamRelayError({ reason: "failed", detail: "No such thread." });
        yield* assertNotPersonalSlackTainted(threadId);
        const key = yield* hostKey;
        yield* s.connection.publish(
          signEvent(key, {
            kind: KIND.groupCreate,
            created_at: yield* nowSeconds,
            tags: [
              ["h", groupId],
              ["name", shell.title.slice(0, 120) || "T3 thread"],
              ["t3_thread"],
              ["t3_thread_ref", threadId],
              ...(botPubkey === undefined ? [] : [["bot", botPubkey]]),
            ],
            content: "",
          }),
        );
        s.threads.set(groupId, threadId);
        yield* resubscribe(s);
        yield* mirror(s, groupId, threadId);
        yield* report(
          s,
          groupId,
          { _tag: "host", status: "online", until: (yield* nowSeconds) + HEARTBEAT_VALID_SECONDS },
          { topics: [HOST_TOPIC] },
        );
        return groupId;
      }),
    );
  });

  /** For people it's shared with, not bot threads: those open with the conversation they serve. */
  const shareTranscript = Effect.fn("TeamRelayHost.shareTranscript")(function* (
    threadId: ThreadId,
    groupId: string,
  ) {
    if (botThreads !== null && (yield* botThreads.state(threadId)) !== undefined) return;
    yield* transcript(yield* session, groupId, threadId);
  });

  const sharing = Effect.fn("TeamRelayHost.sharing")(function* (threadId: ThreadId) {
    const groupId = threadGroupId(publicKeyOf(yield* hostKey), threadId);
    const listed = yield* relay.call("teamrelay.listthreadshares", [groupId]).pipe(
      Effect.flatMap(decodeShares),
      Effect.asSome,
      Effect.catch((error) =>
        isTeamRelayError(error) && error.status === 404
          ? Effect.succeedNone
          : Effect.fail(asRelayError("share list")(error)),
      ),
    );
    // A thread isn't on the relay until its first share; without one the relay answers for
    // a new thread this person would own.
    const targets = yield* relay
      .call("teamrelay.sharetargets", Option.isSome(listed) ? [groupId] : [])
      .pipe(Effect.flatMap(decodeShareTargets), Effect.option);
    const candidates = Option.getOrElse(targets, () => ({
      people: [],
      groups: [],
      channels: [],
      caps: null,
    }));
    const names = new Map(candidates.people.map((p) => [p.id, p.displayName] as const));
    return {
      groupId: Option.isSome(listed) ? groupId : null,
      shares: Option.isSome(listed) ? listed.value.shares : [],
      people: Option.isSome(listed)
        ? listed.value.people.map((p) => ({ ...p, displayName: names.get(p.personId) ?? null }))
        : [],
      candidates: {
        people: candidates.people.map((p) => ({ id: p.id, displayName: p.displayName })),
        groups: candidates.groups,
        channels: candidates.channels.map((c) => ({ id: c.id, name: c.name || c.groupId })),
      },
      caps: candidates.caps,
    } satisfies TeamRelayThreadSharing;
  });

  const peopleCandidates = relay.call("teamrelay.sharetargets", []).pipe(
    Effect.flatMap(decodeShareTargets),
    Effect.map((targets): TeamRelayPeopleCandidates => ({
      people: targets.people.map((p) => ({ id: p.id, displayName: p.displayName })),
    })),
    Effect.mapError(asRelayError("people list")),
    Effect.withSpan("TeamRelayHost.peopleCandidates"),
  );

  const shareAction = Effect.fn("TeamRelayHost.shareAction")(function* (
    action: Extract<TeamRelayThreadShareAction, { readonly _tag: "share" | "unshare" }>,
  ) {
    if (action._tag === "share") {
      yield* withShareInFlight(
        action.threadId,
        Effect.gen(function* () {
          yield* assertNotPersonalSlackTainted(action.threadId);
          const groupId = yield* ensureThread(action.threadId);
          yield* assertNotPersonalSlackTainted(action.threadId);
          yield* relay.call("teamrelay.sharethread", [
            groupId,
            action.subjectType,
            action.subjectId,
            action.level satisfies TeamRelayThreadShareLevel,
          ]);
          if (yield* isPersonalSlackThreadOrAncestor(sql, action.threadId)) {
            const undone = yield* relay
              .call("teamrelay.unsharethread", [groupId, action.subjectType, action.subjectId])
              .pipe(Effect.result);
            if (undone._tag === "Failure") {
              yield* Effect.logWarning(
                "Could not undo Ping share after thread read personal Slack",
                {
                  threadId: action.threadId,
                  groupId,
                  subjectType: action.subjectType,
                  subjectId: action.subjectId,
                  error: undone.failure,
                },
              );
              const subject =
                action.subjectType === "person"
                  ? "That person"
                  : action.subjectType === "group"
                    ? "That group"
                    : "That channel";
              return yield* new TeamRelayError({
                reason: "failed",
                detail: `This thread read personal Slack while it was being shared, and undoing the share failed. ${subject} may still have access. Reopen Share in Ping and remove them once the relay is reachable.`,
              });
            }
            return yield* new TeamRelayError({
              reason: "refused",
              detail: "A thread that has read personal Slack cannot be shared in Ping.",
            });
          }
          yield* shareTranscript(action.threadId, groupId);
        }),
      );
      return;
    }
    const groupId = threadGroupId(publicKeyOf(yield* hostKey), action.threadId);
    yield* relay.call("teamrelay.unsharethread", [groupId, action.subjectType, action.subjectId]);
  });

  const connect = session.pipe(Effect.asVoid, Effect.withSpan("TeamRelayHost.connect"));

  /**
   * Keeps the host connected while a relay URL is set: reconnects after a drop, backing off up
   * to five minutes. A server that never shared a thread has an unregistered key, which the
   * relay refuses at sign-in, so it retries only at the slowest pace.
   */
  const start = Effect.gen(function* () {
    const enabled = settings.getSettings.pipe(
      Effect.map((s) => s.teamRelayUrl.trim() !== ""),
      Effect.orElseSucceed(() => false),
    );
    const attempt = Effect.gen(function* () {
      if (!(yield* enabled)) return yield* Effect.fail("off" as const);
      const s = yield* session;
      yield* s.connection.closed;
      return yield* Effect.fail("closed" as const);
    });
    yield* attempt.pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- the host reconnects for the life of the server while a relay URL is set; the capped backoff ends only when layerScope closes
      Effect.retry(
        Schedule.min([Schedule.exponential("30 seconds"), Schedule.spaced("5 minutes")]),
      ),
      Effect.ignore,
      Effect.forkIn(layerScope),
    );
  });

  return TeamRelayHost.of({
    sharing,
    peopleCandidates,
    shareAction,
    start,
    connect,
    register: ensureRegistered(),
    callAsHost: Effect.fn("TeamRelayHost.callAsHost")(function* (method, params) {
      return yield* relay.call(method, params, yield* hostKey);
    }),
    ensureBotThread: Effect.fn("TeamRelayHost.ensureBotThread")(function* (threadId, botPubkey) {
      return yield* ensureThread(threadId, botPubkey);
    }),
    setBotThreads: Effect.fn("TeamRelayHost.setBotThreads")((handler) =>
      Effect.sync(() => {
        botThreads = handler;
      }),
    ),
    ensureThread: Effect.fn("TeamRelayHost.ensureThreadPublic")(function* (threadId) {
      const groupId = yield* ensureThread(threadId);
      yield* shareTranscript(threadId, groupId);
      return groupId;
    }),
    groupIdOf: Effect.fn("TeamRelayHost.groupIdOf")(function* (threadId) {
      return threadGroupId(publicKeyOf(yield* hostKey), threadId);
    }),
    isThreadShared: Effect.fn("TeamRelayHost.isThreadShared")(function* (threadId) {
      if ((sharingInFlight.get(threadId) ?? 0) > 0) return true;
      const groupId = threadGroupId(publicKeyOf(yield* hostKey), threadId);
      if (current?.open && current.threads.has(groupId)) return true;
      return yield* relay.call("teamrelay.listthreadshares", [groupId]).pipe(
        Effect.timeout("2 seconds"),
        Effect.as(true),
        Effect.catch((error) =>
          isTeamRelayError(error) && error.status === 404
            ? Effect.succeed(false)
            : Effect.fail(
                isTeamRelayError(error)
                  ? error
                  : new TeamRelayError({
                      reason: "unreachable",
                      detail: "Team Relay did not answer in time.",
                    }),
              ),
        ),
      );
    }),
    threadOf: Effect.fn("TeamRelayHost.threadOf")(function* (groupId) {
      yield* ensureRegistered();
      return (yield* session).threads.get(groupId);
    }),
  });
});

export const layer = Layer.effect(TeamRelayHost, make);
