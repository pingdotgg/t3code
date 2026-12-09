/**
 * One event stream per context-agent conversation, shared by all its viewers: of its board, and of
 * each of its agents' conversations. A change refetches only the reads its topic can affect, after
 * a short wait that gathers a burst, and viewers get a snapshot only when it differs from the last
 * one.
 */
import type {
  ContextAgentBoardAgent,
  ContextAgentBoardSnapshot,
  ContextAgentBoardUpdate,
  ContextAgentCardAgentUpdate,
  ContextAgentDecision,
  ContextAgentGoalBoard,
  ContextAgentToolApproval,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Filter from "effect/Filter";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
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
import { followAgentRun, type LiveAgentRun } from "./agentRun.ts";
import {
  cutShort,
  type EngineAgentTranscript,
  type EngineBoard,
  type EngineBoardAgent,
  type EngineGoal,
  type EngineKanban,
  type EngineRead,
  readAgentTranscript,
  readBoard,
  readBoardAgents,
  readCardTitles,
  readDecisions,
  readGoal,
  readKanban,
  readToolApprovals,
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

/** One agent's conversation on a board, and how many of its newest messages a view shows. */
export interface ContextAgentCardAgentTarget extends ContextAgentBoardTarget {
  readonly subagentId: string;
  readonly limit: number;
}

export interface ContextAgentBoardFeedOptions {
  readonly debounce?: Duration.Input;
  readonly reconnectDelay?: Duration.Input;
  readonly idleTimeToLive?: Duration.Input;
  /** How long a followed run's events gather before its agent's view goes out again. */
  readonly runFlushEvery?: Duration.Input;
}

/** Every topic changed: the stream opened, and anything may have changed while none was open. */
const ALL_TOPICS = "all";

/**
 * The reads a board is built from: its agents, the kanban loop's view, the Plan's cards and
 * outcomes, the conversation's Goal, the cards' decisions, and the agents' tool calls that wait
 * for a person.
 */
type BoardPart = "agents" | "kanban" | "board" | "goal" | "decisions" | "approvals";
const ALL_PARTS: ReadonlyArray<BoardPart> = [
  "agents",
  "kanban",
  "board",
  "goal",
  "decisions",
  "approvals",
];

/**
 * The reads a session topic can change. The board announces its cards, its loop, its decisions
 * and the Goal as run state; tool calls waiting for a person as relayed approvals.
 */
const TOPIC_PARTS: Readonly<Record<string, ReadonlyArray<BoardPart>>> = {
  [ALL_TOPICS]: ALL_PARTS,
  subagents: ["agents"],
  "run-state": ["kanban", "board", "goal", "decisions"],
  "relayed-approvals": ["approvals"],
};

/** The reads one agent's view is built from. */
type AgentPart = "transcript" | "cards";
const ALL_AGENT_PARTS: ReadonlyArray<AgentPart> = ["transcript", "cards"];

/**
 * An agent's conversation changes as it saves steps (`subagent-progress`) and as it ends
 * (`subagents`); its card's title changes with the board.
 */
const AGENT_TOPIC_PARTS: Readonly<Record<string, ReadonlyArray<AgentPart>>> = {
  [ALL_TOPICS]: ALL_AGENT_PARTS,
  subagents: ["transcript"],
  "subagent-progress": ["transcript"],
  "run-state": ["cards"],
};

const partsOf = <P>(table: Readonly<Record<string, ReadonlyArray<P>>>, topic: string) =>
  Object.hasOwn(table, topic) ? (table[topic] ?? []) : [];

const SessionChanged = Schema.fromJsonString(
  Schema.Struct({ scope: Schema.Literal("session"), topic: Schema.String }),
);
const decodeSessionChanged = Schema.decodeUnknownOption(SessionChanged);

/**
 * Reads a conversation's invalidation stream a line at a time; where a frame ends, the topic it
 * changed. `ready` opens every stream and changes them all: the board may have changed while no
 * stream was open.
 */
function sessionChangeReader() {
  let event = "";
  let data = "";
  return (line: string): ReadonlyArray<string> => {
    if (line === "") {
      const topics =
        event === "ready"
          ? [ALL_TOPICS]
          : event === "changed"
            ? Option.match(decodeSessionChanged(data), {
                onNone: () => [],
                onSome: ({ topic }) => [topic],
              })
            : [];
      event = "";
      data = "";
      return topics;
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

/** A read the app did not answer keeps the last answer. */
const latestRead = <A>(previous: EngineRead<A>, next: EngineRead<A>): EngineRead<A> =>
  next._tag === "unread" ? previous : next;

const UNREAD: EngineRead<never> = { _tag: "unread" };

interface BoardReads {
  readonly agents: EngineRead<ReadonlyArray<EngineBoardAgent>>;
  readonly kanban: EngineRead<EngineKanban>;
  readonly board: EngineRead<EngineBoard>;
  readonly goal: EngineRead<EngineGoal | null>;
  readonly decisions: EngineRead<ReadonlyArray<ContextAgentDecision>>;
  readonly approvals: EngineRead<ReadonlyArray<ContextAgentToolApproval>>;
}

const UNREAD_BOARD: BoardReads = {
  agents: UNREAD,
  kanban: UNREAD,
  board: UNREAD,
  goal: UNREAD,
  decisions: UNREAD,
  approvals: UNREAD,
};

interface AgentReads {
  readonly transcript: EngineRead<EngineAgentTranscript | null>;
  readonly cards: EngineRead<ReadonlyMap<string, string>>;
}

const UNREAD_AGENT: AgentReads = { transcript: UNREAD, cards: UNREAD };

const isoTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const toBoardAgent = (
  agent: EngineBoardAgent,
  titles: ReadonlyMap<string, string>,
): ContextAgentBoardAgent => ({
  id: agent.id,
  name: agent.name,
  role: agent.role,
  cardId: agent.cardId,
  // The app's own title wins: a card of an earlier Goal may share its id with a current card.
  cardTitle:
    agent.cardTitle !== undefined
      ? agent.cardTitle
      : agent.cardId === null
        ? null
        : (titles.get(agent.cardId) ?? null),
  status: agent.status,
  startedAt: isoTime(agent.createdAt),
  endedAt: agent.status === "running" ? null : isoTime(agent.updatedAt),
});

const NOT_RUNNING: EngineKanban = {
  goalInstanceId: null,
  loop: "healthy",
  plannerStalled: false,
  paused: false,
  targetBranch: null,
  merge: null,
  cards: new Map(),
};

/**
 * The Goal and its Plan as a board, with what the kanban loop knows of each card; null while the
 * conversation has neither a Goal nor a Plan. A loop not read yet reads as not running.
 */
function goalBoard(
  board: EngineBoard,
  kanban: EngineKanban | null,
  goal: EngineGoal | null,
): ContextAgentGoalBoard | null {
  if (!board.hasPlan && goal === null) return null;
  const loop = kanban ?? NOT_RUNNING;
  return {
    goal,
    running: loop.goalInstanceId !== null,
    paused: loop.paused,
    loop: loop.loop,
    plannerStalled: loop.plannerStalled,
    targetBranch: loop.targetBranch,
    merge: loop.merge,
    outcomes: board.outcomes,
    cards: board.cards.map((card) => {
      const known = loop.cards.get(card.id);
      return { ...card, failures: known?.failures ?? 0, stop: known?.stop ?? null };
    }),
  };
}

const readValue = <A>(read: EngineRead<A>): A | null => (read._tag === "read" ? read.value : null);

/**
 * The board viewers see: null once the app no longer knows the conversation, none until its
 * agents were read. The agents are the running board's Goal's, or else the latest Goal's.
 */
function boardSnapshot(
  sessionId: string,
  reads: BoardReads,
): Option.Option<ContextAgentBoardUpdate> {
  if (Object.values(reads).some((read) => read._tag === "unknownSession")) {
    return Option.some(null);
  }
  if (reads.agents._tag !== "read") return Option.none();
  const agents = reads.agents.value;
  const latestGoal = agents.reduce<EngineBoardAgent | undefined>(
    (latest, agent) =>
      latest === undefined || agent.createdAt >= latest.createdAt ? agent : latest,
    undefined,
  )?.goalInstanceId;
  const kanban = readValue(reads.kanban);
  const goalInstanceId = kanban?.goalInstanceId ?? latestGoal;
  const board = readValue(reads.board);
  const titles = new Map(board?.cards.map((card) => [card.id, card.title]));
  const goalAgents = agents.filter((agent) => agent.goalInstanceId === goalInstanceId);
  const decisions = readValue(reads.decisions);
  const approvals = readValue(reads.approvals);
  // Only the Goal's own agents' calls: a chat's helpers ask inside the prompt that runs them.
  const agentIds = new Set(goalAgents.map((agent) => agent.id));
  return Option.some({
    sessionId,
    goalInstanceId: goalInstanceId ?? null,
    agents: goalAgents.map((agent) => toBoardAgent(agent, titles)),
    ...(board === null ? {} : { board: goalBoard(board, kanban, readValue(reads.goal)) }),
    ...(decisions === null ? {} : { decisions }),
    ...(approvals === null
      ? {}
      : { approvals: approvals.filter((approval) => agentIds.has(approval.subagentId)) }),
  } satisfies ContextAgentBoardSnapshot);
}

/** One agent's saved conversation as its view shows it, and its run still going, if any. */
interface AgentView {
  readonly update: ContextAgentCardAgentUpdate;
  readonly activeRunId: string | null;
}

const UNKNOWN_AGENT: AgentView = { update: null, activeRunId: null };

/**
 * One agent's view: null once the app does not know the conversation or the agent, or the agent
 * is not the board's; none until its conversation was read.
 */
function agentView(sessionId: string, reads: AgentReads): Option.Option<AgentView> {
  if (reads.transcript._tag === "unknownSession" || reads.cards._tag === "unknownSession") {
    return Option.some(UNKNOWN_AGENT);
  }
  if (reads.transcript._tag !== "read") return Option.none();
  const transcript = reads.transcript.value;
  if (transcript === null) return Option.some(UNKNOWN_AGENT);
  const titles = reads.cards._tag === "read" ? reads.cards.value : new Map<string, string>();
  return Option.some({
    update: {
      sessionId,
      agent: toBoardAgent(transcript.agent, titles),
      messages: transcript.messages,
      hasOlder: transcript.hasOlder,
    },
    activeRunId: transcript.activeRunId,
  });
}

/**
 * The view with the steps of its running run that are not saved yet after the saved messages. A
 * saved step has the id of the message the run wrote for it and replaces it; a step with neither
 * text nor calls yet shows nothing.
 */
function withLiveRun(
  view: AgentView,
  run: Option.Option<LiveAgentRun>,
  limit: number,
): ContextAgentCardAgentUpdate {
  const update = view.update;
  if (update === null || Option.isNone(run) || run.value.runId !== view.activeRunId) return update;
  const saved = new Set(update.messages.map((message) => message.id));
  const unsaved = run.value.messages
    .filter(
      (message) => !saved.has(message.id) && (message.text !== "" || message.tools.length > 0),
    )
    .map((message) => ({ ...message, text: cutShort(message.text) }));
  if (unsaved.length === 0) return update;
  const messages = [...update.messages, ...unsaved];
  const kept = messages.slice(-limit);
  return { ...update, messages: kept, hasOlder: update.hasOlder || kept.length < messages.length };
}

/** Reads the conversation's change stream and reconnects after it ends; it never fails. */
const followSessionChanges = (
  httpClient: HttpClient.HttpClient,
  target: ContextAgentBoardTarget,
  onChange: (topics: ReadonlyArray<string>) => Effect.Effect<void>,
  onEnd: Effect.Effect<void>,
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
    Effect.ensuring(onEnd),
  );
  return Effect.forever(connection.pipe(Effect.andThen(Effect.sleep(reconnectDelay))));
};

/**
 * One conversation's stream of changed topics, shared by its board and its agents' views.
 * `connected` says whether the stream is open now: a view that starts while it is, missed its
 * `ready`, and reads everything once by itself.
 */
interface SessionChanges {
  readonly topics: PubSub.PubSub<ReadonlyArray<string>>;
  readonly connected: Ref.Ref<boolean>;
}

const followSession = Effect.fn("ContextAgentBoardFeeds.followSession")(function* (
  httpClient: HttpClient.HttpClient,
  target: ContextAgentBoardTarget,
  options: ContextAgentBoardFeedOptions,
): Effect.fn.Return<SessionChanges, never, Scope.Scope> {
  const topics = yield* PubSub.unbounded<ReadonlyArray<string>>();
  const connected = yield* Ref.make(false);
  yield* followSessionChanges(
    httpClient,
    target,
    (changed) =>
      Effect.andThen(
        Effect.when(Ref.set(connected, true), Effect.succeed(changed.includes(ALL_TOPICS))),
        PubSub.publish(topics, changed),
      ),
    Ref.set(connected, false),
    options.reconnectDelay ?? RECONNECT_DELAY,
  ).pipe(Effect.forkScoped);
  return { topics, connected };
});

/** A view's latest snapshot, and a way to read some of its parts again outside any change. */
interface FollowedView<P, U> {
  readonly latest: SubscriptionRef.SubscriptionRef<Option.Option<U>>;
  readonly markStale: (parts: ReadonlyArray<P>) => Effect.Effect<void>;
}

/**
 * Keeps `latest` current while its scope is open: each change of `changes` marks the parts its
 * topics touch stale, and a refresh after a short wait reads every stale part once and stores the
 * snapshot `build` makes, when it changed.
 */
const followParts = <P, R, U>(view: {
  readonly parts: (topic: string) => ReadonlyArray<P>;
  readonly empty: R;
  readonly read: (stale: ReadonlySet<P>) => Effect.Effect<(previous: R) => R>;
  readonly build: (reads: R) => Option.Option<U>;
}) =>
  Effect.fn("ContextAgentBoardFeeds.followParts")(function* (
    changes: SessionChanges,
    options: ContextAgentBoardFeedOptions,
  ): Effect.fn.Return<FollowedView<P, U>, never, Scope.Scope> {
    const latest = yield* SubscriptionRef.make(Option.none<U>());
    const reads = yield* Ref.make(view.empty);
    const stale = yield* Ref.make<ReadonlySet<P>>(new Set());
    // One pending wake is enough: the refresh it starts reads every stale part.
    const wake = yield* Queue.sliding<void>(1);

    const refresh = Effect.gen(function* () {
      yield* Effect.sleep(options.debounce ?? DEBOUNCE);
      const parts = yield* Ref.getAndSet(stale, new Set());
      if (parts.size === 0) return;
      const next = yield* Effect.flatMap(view.read(parts), (merge) =>
        Ref.updateAndGet(reads, merge),
      );
      const snapshot = view.build(next);
      const current = yield* SubscriptionRef.get(latest);
      if (Option.isNone(snapshot) || Equal.equals(current, snapshot)) return;
      yield* SubscriptionRef.set(latest, snapshot);
    });
    yield* Effect.forever(Effect.andThen(Queue.take(wake), refresh)).pipe(Effect.forkScoped);

    const markStale = (parts: ReadonlyArray<P>): Effect.Effect<void> =>
      parts.length === 0
        ? Effect.void
        : Ref.update(stale, (current) => new Set([...current, ...parts])).pipe(
            Effect.andThen(Queue.offer(wake, undefined)),
            Effect.asVoid,
          );
    const subscription = yield* PubSub.subscribe(changes.topics);
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((topics) => markStale(topics.flatMap(view.parts))),
      Effect.forkScoped,
    );
    // The stream opened before this view did: its `ready` went by.
    yield* Effect.when(markStale(view.parts(ALL_TOPICS)), Ref.get(changes.connected));
    return { latest, markStale };
  });

const read = <P, A>(part: P, parts: ReadonlySet<P>, fetch: Effect.Effect<EngineRead<A>>) =>
  parts.has(part) ? fetch : Effect.succeed<EngineRead<A>>(UNREAD);

export interface ContextAgentBoardFeeds {
  /** The conversation's board, now and after each change; null when the app does not know it. */
  readonly subscribe: (target: ContextAgentBoardTarget) => Stream.Stream<ContextAgentBoardUpdate>;
  /**
   * Reads the board's decisions again for its viewers, as after a change: an answer refused for
   * older facts means the board shows old ones. Nothing happens while nobody views the board.
   */
  readonly refreshDecisions: (target: ContextAgentBoardTarget) => Effect.Effect<void>;
  /**
   * One board agent's newest messages, now and as it works; null when the app does not know the
   * conversation or the agent.
   */
  readonly subscribeAgent: (
    target: ContextAgentCardAgentTarget,
  ) => Stream.Stream<ContextAgentCardAgentUpdate>;
}

const latestValues = <P, U>({ latest }: FollowedView<P, U>) =>
  SubscriptionRef.changes(latest).pipe(
    Stream.filter(Option.isSome),
    Stream.map((update) => update.value),
  );

/**
 * Board and agent feeds shared by every viewer of a conversation; each closes when its last viewer
 * leaves, and the conversation's event stream when its last feed does.
 */
export const makeContextAgentBoardFeeds = Effect.fn("makeContextAgentBoardFeeds")(function* (
  httpClient: HttpClient.HttpClient,
  options: ContextAgentBoardFeedOptions = {},
) {
  const idleTimeToLive = options.idleTimeToLive ?? IDLE_TIME_TO_LIVE;
  const sessions = yield* RcMap.make({
    lookup: (target: ContextAgentBoardTarget) => followSession(httpClient, target, options),
    idleTimeToLive,
  });
  const boards = yield* RcMap.make({
    lookup: (target: ContextAgentBoardTarget) =>
      Effect.flatMap(RcMap.get(sessions, target), (changes) =>
        followParts({
          parts: (topic) => partsOf(TOPIC_PARTS, topic),
          empty: UNREAD_BOARD,
          read: (parts) =>
            Effect.map(
              Effect.all(
                {
                  agents: read(
                    "agents",
                    parts,
                    readBoardAgents(httpClient, target.appUrl, target.sessionId),
                  ),
                  kanban: read(
                    "kanban",
                    parts,
                    readKanban(httpClient, target.appUrl, target.sessionId),
                  ),
                  board: read(
                    "board",
                    parts,
                    readBoard(httpClient, target.appUrl, target.sessionId),
                  ),
                  goal: read("goal", parts, readGoal(httpClient, target.appUrl, target.sessionId)),
                  decisions: read(
                    "decisions",
                    parts,
                    readDecisions(httpClient, target.appUrl, target.sessionId),
                  ),
                  approvals: read(
                    "approvals",
                    parts,
                    readToolApprovals(httpClient, target.appUrl, target.sessionId),
                  ),
                },
                { concurrency: "unbounded" },
              ),
              (fetched) =>
                (previous: BoardReads): BoardReads => ({
                  agents: latestRead(previous.agents, fetched.agents),
                  kanban: latestRead(previous.kanban, fetched.kanban),
                  board: latestRead(previous.board, fetched.board),
                  goal: latestRead(previous.goal, fetched.goal),
                  decisions: latestRead(previous.decisions, fetched.decisions),
                  approvals: latestRead(previous.approvals, fetched.approvals),
                }),
            ),
          build: (reads) => boardSnapshot(target.sessionId, reads),
        })(changes, options),
      ),
    idleTimeToLive,
  });
  const agents = yield* RcMap.make({
    lookup: Effect.fn("ContextAgentBoardFeeds.followAgent")(function* (
      target: ContextAgentCardAgentTarget,
    ) {
      const changes = yield* RcMap.get(sessions, {
        appUrl: target.appUrl,
        sessionId: target.sessionId,
      });
      const view = yield* followParts({
        parts: (topic) => partsOf(AGENT_TOPIC_PARTS, topic),
        empty: UNREAD_AGENT,
        read: (parts) =>
          Effect.map(
            Effect.all(
              {
                transcript: read(
                  "transcript",
                  parts,
                  readAgentTranscript(httpClient, target.appUrl, target.sessionId, target),
                ),
                cards: read(
                  "cards",
                  parts,
                  readCardTitles(httpClient, target.appUrl, target.sessionId),
                ),
              },
              { concurrency: "unbounded" },
            ),
            (fetched) =>
              (previous: AgentReads): AgentReads => ({
                transcript: latestRead(previous.transcript, fetched.transcript),
                cards: latestRead(previous.cards, fetched.cards),
              }),
          ),
        build: (reads) => agentView(target.sessionId, reads),
      })(changes, options);
      // The run the saved conversation names as still going is followed while anyone views
      // the agent; a run that ended or gave way to another is dropped.
      const live = yield* SubscriptionRef.make(Option.none<LiveAgentRun>());
      const follower = yield* FiberHandle.make();
      const followRun = (runId: string | null) =>
        Effect.andThen(
          runId === null
            ? FiberHandle.clear(follower)
            : FiberHandle.run(
                follower,
                followAgentRun(
                  httpClient,
                  { ...target, runId },
                  {
                    ...(options.runFlushEvery === undefined
                      ? {}
                      : { flushEvery: options.runFlushEvery }),
                    ...(options.reconnectDelay === undefined
                      ? {}
                      : { reconnectDelay: options.reconnectDelay }),
                  },
                ).pipe(Stream.runForEach((run) => SubscriptionRef.set(live, Option.some(run)))),
              ),
          SubscriptionRef.set(live, Option.none()),
        );
      yield* SubscriptionRef.changes(view.latest).pipe(
        Stream.filterMap(
          Filter.fromPredicateOption((shown: Option.Option<AgentView>) =>
            Option.map(shown, ({ activeRunId }) => activeRunId),
          ),
        ),
        Stream.changes,
        Stream.runForEach(followRun),
        Effect.forkScoped,
      );
      return { view, live };
    }),
    idleTimeToLive,
  });
  const boardKey = (target: ContextAgentBoardTarget): ContextAgentBoardTarget => ({
    appUrl: normalizeAppUrl(target.appUrl),
    sessionId: target.sessionId,
  });
  return {
    subscribe: (target) =>
      Stream.unwrap(Effect.map(RcMap.get(boards, boardKey(target)), latestValues)),
    refreshDecisions: (target) =>
      Effect.scoped(
        Effect.flatMap(
          RcMap.getOption(boards, boardKey(target)),
          Option.match({
            onNone: () => Effect.void,
            onSome: (view) => view.markStale(["decisions"]),
          }),
        ),
      ),
    subscribeAgent: (target) =>
      Stream.unwrap(
        Effect.map(
          RcMap.get(agents, {
            appUrl: normalizeAppUrl(target.appUrl),
            sessionId: target.sessionId,
            subagentId: target.subagentId,
            limit: target.limit,
          }),
          ({ view, live }) =>
            Stream.zipLatestWith(latestValues(view), SubscriptionRef.changes(live), (shown, run) =>
              withLiveRun(shown, run, target.limit),
            ).pipe(Stream.changes),
        ),
      ),
  } satisfies ContextAgentBoardFeeds;
});
