/**
 * One event stream per context-agent conversation, shared by all its viewers. A change refetches
 * only the reads its topic can affect, after a short wait that gathers a burst, and viewers get a
 * snapshot only when it differs from the last one.
 */
import type {
  ContextAgentBoardAgent,
  ContextAgentBoardSnapshot,
  ContextAgentBoardUpdate,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { normalizeAppUrl } from "../status.ts";
import {
  type EngineBoardAgent,
  type EngineRead,
  readActiveGoal,
  readBoardAgents,
  readCardTitles,
} from "./engineBoard.ts";

/** The app sends a heartbeat every 15 seconds, so a stream silent this long is gone. */
const SILENCE_LIMIT = Duration.seconds(45);
const RECONNECT_DELAY = Duration.seconds(5);
/** Long enough to gather a burst of changes from one engine step. */
const DEBOUNCE = Duration.millis(150);
/** Switching threads and back keeps the stream instead of reconnecting. */
const IDLE_TIME_TO_LIVE = Duration.seconds(5);

/** The conversation a board belongs to, and where its app answers. */
export interface ContextAgentBoardTarget {
  readonly appUrl: string;
  readonly sessionId: string;
}

export interface ContextAgentBoardFeedOptions {
  readonly debounce?: Duration.Input;
  readonly reconnectDelay?: Duration.Input;
  readonly idleTimeToLive?: Duration.Input;
}

/** The reads a board is built from. */
type BoardPart = "agents" | "goal" | "cards";
const ALL_PARTS: ReadonlyArray<BoardPart> = ["agents", "goal", "cards"];

/**
 * The reads a session topic can change. The board announces its cards and Goal as run state;
 * topics nothing here reads, such as relayed approvals, refetch nothing.
 */
const TOPIC_PARTS: Readonly<Record<string, ReadonlyArray<BoardPart>>> = {
  all: ALL_PARTS,
  subagents: ["agents"],
  "run-state": ["goal", "cards"],
};

const SessionChanged = Schema.fromJsonString(
  Schema.Struct({ scope: Schema.Literal("session"), topic: Schema.String }),
);
const decodeSessionChanged = Schema.decodeUnknownOption(SessionChanged);

/**
 * Reads a conversation's invalidation stream a line at a time; where a frame ends, the reads it
 * may have changed. `ready` opens every stream and changes them all: the board may have changed
 * while no stream was open.
 */
function sessionChangeReader() {
  let event = "";
  let data = "";
  return (line: string): ReadonlyArray<BoardPart> => {
    if (line === "") {
      const parts =
        event === "ready"
          ? ALL_PARTS
          : event === "changed"
            ? Option.match(decodeSessionChanged(data), {
                onNone: () => [],
                onSome: ({ topic }) =>
                  Object.hasOwn(TOPIC_PARTS, topic) ? (TOPIC_PARTS[topic] ?? []) : [],
              })
            : [];
      event = "";
      data = "";
      return parts;
    }
    if (line.startsWith(":")) return [];
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /u, "");
    if (field === "event") event = value;
    else if (field === "data") data = data === "" ? value : `${data}\n${value}`;
    return [];
  };
}

interface BoardReads {
  readonly agents: EngineRead<ReadonlyArray<EngineBoardAgent>>;
  readonly goal: EngineRead<string | null>;
  readonly cards: EngineRead<ReadonlyMap<string, string>>;
}

const UNREAD: EngineRead<never> = { _tag: "unread" };
const UNREAD_BOARD: BoardReads = { agents: UNREAD, goal: UNREAD, cards: UNREAD };

/** A read the app did not answer keeps the last answer. */
const latestRead = <A>(previous: EngineRead<A>, next: EngineRead<A>): EngineRead<A> =>
  next._tag === "unread" ? previous : next;

const isoTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const toBoardAgent = (
  agent: EngineBoardAgent,
  titles: ReadonlyMap<string, string>,
): ContextAgentBoardAgent => ({
  id: agent.id,
  name: agent.name,
  role: agent.role,
  cardId: agent.cardId,
  cardTitle: agent.cardId === null ? null : (titles.get(agent.cardId) ?? null),
  status: agent.status,
  startedAt: isoTime(agent.createdAt),
  endedAt: agent.status === "running" ? null : isoTime(agent.updatedAt),
});

/**
 * The board viewers see: null once the app no longer knows the conversation, none until its
 * agents were read. The agents are the running board's Goal's, or else the latest Goal's.
 */
function boardSnapshot(
  sessionId: string,
  reads: BoardReads,
): Option.Option<ContextAgentBoardUpdate> {
  if ([reads.agents, reads.goal, reads.cards].some((read) => read._tag === "unknownSession")) {
    return Option.some(null);
  }
  if (reads.agents._tag !== "read") return Option.none();
  const agents = reads.agents.value;
  const latestGoal = agents.reduce<EngineBoardAgent | undefined>(
    (latest, agent) =>
      latest === undefined || agent.createdAt >= latest.createdAt ? agent : latest,
    undefined,
  )?.goalInstanceId;
  const goalInstanceId = (reads.goal._tag === "read" ? reads.goal.value : null) ?? latestGoal;
  const titles = reads.cards._tag === "read" ? reads.cards.value : new Map<string, string>();
  return Option.some({
    sessionId,
    goalInstanceId: goalInstanceId ?? null,
    agents: agents
      .filter((agent) => agent.goalInstanceId === goalInstanceId)
      .map((agent) => toBoardAgent(agent, titles)),
  } satisfies ContextAgentBoardSnapshot);
}

/** Reads the conversation's change stream and reconnects after it ends; it never fails. */
const followSessionChanges = (
  httpClient: HttpClient.HttpClient,
  target: ContextAgentBoardTarget,
  onChange: (parts: ReadonlyArray<BoardPart>) => Effect.Effect<void>,
  reconnectDelay: Duration.Input,
): Effect.Effect<never> => {
  const connection = Effect.gen(function* () {
    const response = yield* httpClient.execute(
      HttpClientRequest.get(
        `${normalizeAppUrl(target.appUrl)}/api/sessions/${encodeURIComponent(target.sessionId)}/events`,
      ).pipe(HttpClientRequest.setHeaders({ accept: "text/event-stream" })),
    );
    if (response.status !== 200) return;
    yield* response.stream.pipe(
      Stream.timeoutOrElse({ duration: SILENCE_LIMIT, orElse: () => Stream.fail("silent") }),
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(sessionChangeReader()),
      Stream.runForEach(onChange),
    );
  }).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.scoped,
    Effect.ignore,
  );
  return Effect.forever(connection.pipe(Effect.andThen(Effect.sleep(reconnectDelay))));
};

/** One conversation's board, kept current while its scope is open. */
const followBoard = Effect.fn("ContextAgentBoardFeeds.follow")(function* (
  httpClient: HttpClient.HttpClient,
  target: ContextAgentBoardTarget,
  options: ContextAgentBoardFeedOptions,
): Effect.fn.Return<
  SubscriptionRef.SubscriptionRef<Option.Option<ContextAgentBoardUpdate>>,
  never,
  Scope.Scope
> {
  const latest = yield* SubscriptionRef.make(Option.none<ContextAgentBoardUpdate>());
  const reads = yield* Ref.make(UNREAD_BOARD);
  const stale = yield* Ref.make<ReadonlySet<BoardPart>>(new Set());
  // One pending wake is enough: the refresh it starts reads every stale part.
  const wake = yield* Queue.sliding<void>(1);
  const read = <A>(part: BoardPart, parts: ReadonlySet<BoardPart>, fetch: Effect.Effect<A>) =>
    parts.has(part) ? fetch : Effect.succeed(UNREAD);

  const refresh = Effect.gen(function* () {
    yield* Effect.sleep(options.debounce ?? DEBOUNCE);
    const parts = yield* Ref.getAndSet(stale, new Set());
    if (parts.size === 0) return;
    const { appUrl, sessionId } = target;
    const fetched = yield* Effect.all(
      {
        agents: read("agents", parts, readBoardAgents(httpClient, appUrl, sessionId)),
        goal: read("goal", parts, readActiveGoal(httpClient, appUrl, sessionId)),
        cards: read("cards", parts, readCardTitles(httpClient, appUrl, sessionId)),
      },
      { concurrency: "unbounded" },
    );
    const next = yield* Ref.updateAndGet(reads, (previous) => ({
      agents: latestRead(previous.agents, fetched.agents),
      goal: latestRead(previous.goal, fetched.goal),
      cards: latestRead(previous.cards, fetched.cards),
    }));
    const snapshot = boardSnapshot(sessionId, next);
    const current = yield* SubscriptionRef.get(latest);
    if (Option.isNone(snapshot) || Equal.equals(current, snapshot)) return;
    yield* SubscriptionRef.set(latest, snapshot);
  });
  yield* Effect.forever(Effect.andThen(Queue.take(wake), refresh)).pipe(Effect.forkScoped);

  const markStale = (parts: ReadonlyArray<BoardPart>) =>
    parts.length === 0
      ? Effect.void
      : Ref.update(stale, (current) => new Set([...current, ...parts])).pipe(
          Effect.andThen(Queue.offer(wake, undefined)),
          Effect.asVoid,
        );
  yield* followSessionChanges(
    httpClient,
    target,
    markStale,
    options.reconnectDelay ?? RECONNECT_DELAY,
  ).pipe(Effect.forkScoped);
  return latest;
});

export interface ContextAgentBoardFeeds {
  /** The conversation's board, now and after each change; null when the app does not know it. */
  readonly subscribe: (target: ContextAgentBoardTarget) => Stream.Stream<ContextAgentBoardUpdate>;
}

/** Board feeds shared by every viewer of a conversation; each closes when its last viewer leaves. */
export const makeContextAgentBoardFeeds = Effect.fn("makeContextAgentBoardFeeds")(function* (
  httpClient: HttpClient.HttpClient,
  options: ContextAgentBoardFeedOptions = {},
) {
  const feeds = yield* RcMap.make({
    lookup: (target: ContextAgentBoardTarget) => followBoard(httpClient, target, options),
    idleTimeToLive: options.idleTimeToLive ?? IDLE_TIME_TO_LIVE,
  });
  return {
    subscribe: (target) =>
      Stream.unwrap(
        Effect.map(
          RcMap.get(feeds, {
            appUrl: normalizeAppUrl(target.appUrl),
            sessionId: target.sessionId,
          }),
          (latest) =>
            SubscriptionRef.changes(latest).pipe(
              Stream.filter(Option.isSome),
              Stream.map((update) => update.value),
            ),
        ),
      ),
  } satisfies ContextAgentBoardFeeds;
});
