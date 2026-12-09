import { assert, describe, it } from "@effect/vitest";
import type { ContextAgentGoalBoard } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import { makeContextAgentBoardFeeds } from "./boardFeed.ts";
import recordedBoard from "./fixtures/board.json" with { type: "json" };
import recordedKanban from "./fixtures/kanban.json" with { type: "json" };
import recordedSession from "./fixtures/session.json" with { type: "json" };

const SESSION = "session-1";
const target = { appUrl: "http://engine.test/", sessionId: SESSION };

const agent = (id: string, status: string, board: object | null) => ({
  id,
  name: id,
  status,
  lastTask: "a long task",
  lastAnswer: null,
  error: null,
  createdAt: Date.UTC(2026, 11, 6, 10),
  updatedAt: Date.UTC(2026, 11, 6, 11),
  board,
});
const cardAgent = (status: string) =>
  agent("card-c1-g1", status, { goalInstanceId: "goal-1", cardId: "c1", role: "card" });

/** A Plan step as the board reads it, with the fields a card always has. */
const planCard = (card: {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly hold?: object;
  readonly approval?: object;
}) => ({
  description: "",
  dependsOn: [],
  acceptanceCriteria: [],
  ruleRefs: [],
  outcomes: [],
  evidence: [],
  ...card,
});

const goalArtifact = (statement: string, status = "active") => ({
  version: 1,
  statement,
  outcomes: [],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status,
  updatedAt: "2026-12-06T10:00:00.000Z",
});

/** The board part the default app answers: one card in progress, the Goal running. */
const parserBoard: ContextAgentGoalBoard = {
  goal: { statement: "Ship the parser", status: "active" },
  running: true,
  paused: false,
  loop: "healthy",
  plannerStalled: false,
  targetBranch: null,
  merge: null,
  outcomes: [],
  cards: [
    {
      id: "c1",
      number: 1,
      title: "Write the parser",
      status: "in_progress",
      held: false,
      approval: null,
      outcomes: [],
      dependsOn: [],
      failures: 0,
      stop: null,
    },
  ],
};

const taskMessage = {
  id: "u1",
  role: "user",
  parts: [{ type: "text", content: "Card c1: Write the parser" }],
};
/** A step of the agent: its words, a tool call that returned and one that failed. */
const stepMessage = {
  id: "a1",
  role: "assistant",
  parts: [
    { type: "thinking", content: "Which file first?" },
    { type: "text", content: "Reading the grammar." },
    { type: "tool-call", id: "t1", name: "read_file", arguments: "{}", state: "complete" },
    { type: "tool-result", toolCallId: "t1", content: "grammar", state: "complete" },
    { type: "tool-call", id: "t2", name: "run_command", arguments: "{}", state: "complete" },
    { type: "tool-result", toolCallId: "t2", content: "exit 1", state: "error" },
  ],
};

interface EventStream {
  readonly send: (frame: string) => void;
  readonly end: () => void;
  /** Drops the connection as a network failure would. */
  readonly drop: () => void;
  readonly cancelled: Deferred.Deferred<void>;
  /** The offset the reader asked to read after. */
  readonly after: string | null;
}

/** An app with one conversation; each read is counted, each event stream handed to the test. */
const makeEngine = Effect.gen(function* () {
  const state = {
    agents: [cardAgent("running"), agent("helper", "completed", null)] as ReadonlyArray<object>,
    known: true,
    /** The card agent's conversation, as its transcript page answers it. */
    messages: [taskMessage] as ReadonlyArray<object>,
    /** The card agent's run still going; left out, the app answers as one older than runs. */
    activeRun: undefined as { readonly runId: string } | null | undefined,
    /** What the board, kanban and conversation reads answer. */
    board: {
      plan: { version: 1, status: "executing", summary: "Parse it" },
      cards: [{ card: planCard({ id: "c1", title: "Write the parser", status: "in_progress" }) }],
      outcomes: [],
      history: [],
      pendingChanges: [],
    } as object,
    kanban: { active: true, goalInstanceId: "goal-1", cards: [] } as object,
    session: { workflow: { phase: "running", goal: goalArtifact("Ship the parser") } } as object,
    /** Left out, the app answers as one older than decisions and approvals on the board. */
    decisions: undefined as ReadonlyArray<object> | undefined,
    approvals: undefined as ReadonlyArray<object> | undefined,
  };
  const reads = yield* Ref.make<Record<string, number>>({});
  const streams = yield* Queue.unbounded<EventStream>();
  const runStreams = yield* Queue.unbounded<EventStream>();
  const encoder = new TextEncoder();
  /** An SSE response whose frames the test sends, handed over on `queue`. */
  const eventStream = (
    request: HttpClientRequest.HttpClientRequest,
    queue: Queue.Queue<EventStream>,
  ) =>
    Effect.gen(function* () {
      const cancelled = Deferred.makeUnsafe<void>();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start: (opened) => {
          controller = opened;
        },
        cancel: () => {
          Deferred.doneUnsafe(cancelled, Exit.void);
        },
      });
      yield* Queue.offer(queue, {
        send: (frame) => controller?.enqueue(encoder.encode(frame)),
        end: () => controller?.close(),
        drop: () => controller?.error(new Error("connection dropped")),
        cancelled,
        after: Option.getOrNull(UrlParams.getFirst(request.urlParams, "after")),
      });
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    });
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      // The conversation's own read is counted as `session`.
      const path =
        new URL(request.url).pathname.replace(`/api/sessions/${SESSION}`, "").slice(1) || "session";
      yield* Ref.update(reads, (counts) => ({ ...counts, [path]: (counts[path] ?? 0) + 1 }));
      if (path === "events") return yield* eventStream(request, streams);
      if (path === "subagents/card-c1-g1/runs/run-1/events") {
        return yield* eventStream(request, runStreams);
      }
      const answer = (body: object, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (!state.known) return answer({ error: "session_not_found" }, 404);
      switch (path) {
        case "subagents/status":
          return answer(state.agents);
        case "session":
          return answer(state.session);
        case "kanban":
          return answer(state.kanban);
        case "board":
          return answer(state.board);
        case "decisions":
          return state.decisions === undefined
            ? answer({ error: "not_found" }, 404)
            : answer(state.decisions);
        case "approvals":
          return state.approvals === undefined
            ? answer({ error: "not_found" }, 404)
            : answer(state.approvals);
        case "subagents/card-c1-g1":
          return answer({
            subagent: state.agents[0],
            messages: state.messages,
            older: state.messages.length > 2 ? "cursor" : null,
            ...(state.activeRun === undefined ? {} : { activeRun: state.activeRun }),
          });
        case "subagents/no-such-agent":
          return answer({ error: "subagent_not_found" }, 404);
        default:
          return answer({ error: "not_found" }, 404);
      }
    }),
  );
  return { state, reads, streams, runStreams, client };
});

const ready = 'event: ready\ndata: {"revision":1}\n\n';
const changed = (topic: string) =>
  `event: changed\ndata: {"scope":"session","projectId":"p","sessionId":"${SESSION}","topic":"${topic}","revision":2}\n\n`;

/** A viewer whose snapshots arrive on a queue until its scope closes. */
const watch = <A>(subscribe: Stream.Stream<A>, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const seen = yield* Queue.unbounded<A>();
    yield* subscribe.pipe(
      Stream.runForEach((update) => Queue.offer(seen, update)),
      Effect.forkIn(scope),
    );
    return seen;
  });

const options = { debounce: 0, reconnectDelay: 0, idleTimeToLive: 0, runFlushEvery: 5 };

/** One event of a followed run, as the app's run log streams it. */
const runEvent = (seq: number, event: object) =>
  `id: memory:v1:run-1:${seq}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`;

/** Takes snapshots until one passes `check`; a burst of events may show in fewer snapshots. */
const takeUntil = <A>(seen: Queue.Queue<A>, check: (update: A) => boolean): Effect.Effect<A> =>
  Effect.gen(function* () {
    const update = yield* Queue.take(seen);
    if (check(update)) return update;
    return yield* takeUntil(seen, check);
  });

describe("context-agent board feed", () => {
  it.effect("shares one stream and refetches only what each change touches", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const first = yield* watch(feeds.subscribe(target), scope);
      const second = yield* watch(feeds.subscribe(target), scope);
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);

      const opened = yield* Queue.take(first);
      assert.deepEqual(opened, {
        sessionId: SESSION,
        goalInstanceId: "goal-1",
        agents: [
          {
            id: "card-c1-g1",
            name: "card-c1-g1",
            role: "card",
            cardId: "c1",
            cardTitle: "Write the parser",
            status: "running",
            startedAt: "2026-12-06T10:00:00.000Z",
            endedAt: null,
          },
        ],
        board: parserBoard,
      });
      assert.deepEqual(yield* Queue.take(second), opened);

      engine.state.agents = [cardAgent("completed")];
      stream.send(changed("subagents"));
      assert.strictEqual(
        (yield* Queue.take(first))?.agents[0]?.endedAt,
        "2026-12-06T11:00:00.000Z",
      );

      // The board's own change reads the same snapshot, which no viewer is sent again.
      stream.send(changed("run-state"));
      stream.send(changed("relayed-approvals"));
      engine.state.agents = [cardAgent("failed")];
      stream.send(changed("subagents"));
      assert.strictEqual((yield* Queue.take(first))?.agents[0]?.status, "failed");
      assert.deepEqual(yield* Ref.get(engine.reads), {
        events: 1,
        "subagents/status": 3,
        kanban: 2,
        board: 2,
        session: 2,
        decisions: 2,
        approvals: 2,
      });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("reads everything again after reconnecting, and ends when its viewers leave", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const firstViewer = yield* Scope.make();
      const secondViewer = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), firstViewer);
      const staying = yield* watch(feeds.subscribe(target), secondViewer);
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);
      yield* Queue.take(seen);
      yield* Queue.take(staying);

      engine.state.agents = [cardAgent("completed")];
      stream.end();
      const reconnected = yield* Queue.take(engine.streams);
      reconnected.send(ready);
      assert.strictEqual((yield* Queue.take(seen))?.agents[0]?.status, "completed");
      assert.strictEqual((yield* Queue.take(staying))?.agents[0]?.status, "completed");
      assert.deepEqual(yield* Ref.get(engine.reads), {
        events: 2,
        "subagents/status": 2,
        kanban: 2,
        board: 2,
        session: 2,
        decisions: 2,
        approvals: 2,
      });

      // One viewer leaving keeps the stream for the other.
      yield* Scope.close(firstViewer, Exit.void);
      engine.state.agents = [cardAgent("failed")];
      reconnected.send(changed("subagents"));
      assert.strictEqual((yield* Queue.take(staying))?.agents[0]?.status, "failed");
      yield* Scope.close(secondViewer, Exit.void);
      yield* Deferred.await(reconnected.cancelled);
    }),
  );

  it.effect("follows one agent's conversation on the board's stream as it saves steps", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const board = yield* watch(feeds.subscribe(target), scope);
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);
      yield* Queue.take(board);

      // The stream was open before this view: it reads at once, on the same stream.
      const opened = yield* watch(
        feeds.subscribeAgent({ ...target, subagentId: "card-c1-g1", limit: 50 }),
        scope,
      );
      const first = yield* Queue.take(opened);
      assert.deepEqual(first, {
        sessionId: SESSION,
        agent: {
          id: "card-c1-g1",
          name: "card-c1-g1",
          role: "card",
          cardId: "c1",
          cardTitle: "Write the parser",
          status: "running",
          startedAt: "2026-12-06T10:00:00.000Z",
          endedAt: null,
        },
        messages: [{ id: "u1", role: "user", text: "Card c1: Write the parser", tools: [] }],
        hasOlder: false,
      });

      // A saved step rereads the conversation only; the board's list is not read again.
      engine.state.messages = [taskMessage, stepMessage, taskMessage];
      stream.send(changed("subagent-progress"));
      const stepped = yield* Queue.take(opened);
      assert.deepEqual(stepped?.messages[1], {
        id: "a1",
        role: "assistant",
        text: "Reading the grammar.",
        tools: [
          { id: "t1", name: "read_file", state: "done" },
          { id: "t2", name: "run_command", state: "failed" },
        ],
      });
      assert.isTrue(stepped?.hasOlder);
      assert.deepEqual(yield* Ref.get(engine.reads), {
        events: 1,
        "subagents/status": 1,
        kanban: 1,
        board: 2,
        session: 1,
        decisions: 1,
        approvals: 1,
        "subagents/card-c1-g1": 2,
      });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  // On the real clock: a followed run's events gather for a moment before its view goes out.
  it.live("follows an agent's running run, so a step shows before it is saved", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      engine.state.activeRun = { runId: "run-1" };
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const opened = yield* watch(
        feeds.subscribeAgent({ ...target, subagentId: "card-c1-g1", limit: 50 }),
        scope,
      );
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);
      assert.deepEqual((yield* Queue.take(opened))?.messages, [
        { id: "u1", role: "user", text: "Card c1: Write the parser", tools: [] },
      ]);

      // The run is read from its start; its step shows with its call running.
      const run = yield* Queue.take(engine.runStreams);
      assert.strictEqual(run.after, "-1");
      run.send(
        runEvent(1, { type: "CUSTOM", name: "run.accepted", value: {} }) +
          runEvent(2, { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" }) +
          runEvent(3, { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "Running " }) +
          runEvent(4, { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "the tests." }) +
          runEvent(5, {
            type: "TOOL_CALL_START",
            toolCallId: "t3",
            toolCallName: "run_command",
            parentMessageId: "a2",
          }),
      );
      const running = yield* takeUntil(opened, (update) => update?.messages[1]?.tools.length === 1);
      assert.deepEqual(running?.messages[1], {
        id: "a2",
        role: "assistant",
        text: "Running the tests.",
        tools: [{ id: "t3", name: "run_command", state: "running" }],
      });

      // A dropped connection reads on after the last event it read.
      run.drop();
      const again = yield* Queue.take(engine.runStreams);
      assert.strictEqual(again.after, "memory:v1:run-1:5");
      again.send(
        runEvent(6, {
          type: "TOOL_CALL_RESULT",
          messageId: "r1",
          toolCallId: "t3",
          content: JSON.stringify({ error: "exit_code", cause: "Failed", detail: "exit 1" }),
          role: "tool",
        }),
      );
      const failed = yield* takeUntil(
        opened,
        (update) => update?.messages[1]?.tools[0]?.state === "failed",
      );
      assert.lengthOf(failed?.messages ?? [], 2);

      // Saved, the step is the app's message under the same id, not a second one.
      engine.state.messages = [
        taskMessage,
        {
          id: "a2",
          role: "assistant",
          parts: [
            { type: "text", content: "Running the tests." },
            { type: "tool-call", id: "t3", name: "run_command", arguments: "{}", state: "error" },
            { type: "tool-result", toolCallId: "t3", content: "exit 1", state: "error" },
          ],
        },
      ];
      engine.state.activeRun = null;
      again.end();
      stream.send(changed("subagents"));
      const saved = yield* takeUntil(opened, (update) => update?.messages.length === 2);
      assert.deepEqual(saved?.messages[1], {
        id: "a2",
        role: "assistant",
        text: "Running the tests.",
        tools: [{ id: "t3", name: "run_command", state: "failed" }],
      });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("shows the cards' decisions and the Goal's agents' calls, each read on its topic", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      const decision = (factsSeq: number) => ({
        requestId: "r1",
        sessionId: SESSION,
        goalInstanceId: "goal-1",
        cardId: "c1",
        kind: { _tag: "IntegrationConflict", files: ["src/parser.ts"] },
        factsSeq,
        factsChanged: factsSeq > 1,
        createdAt: Date.UTC(2026, 11, 6, 12),
        state: { _tag: "Pending" },
      });
      const call = (id: string, subagentId: string) => ({
        id,
        requester: { _tag: "subagent", subagentId, name: subagentId },
        toolName: "run_command",
        argumentsJson: JSON.stringify({ command: "rm -rf dist" }),
        reason: "Deletes files.",
        askedBy: "review",
        createdAt: Date.UTC(2026, 11, 6, 12),
      });
      engine.state.decisions = [decision(1)];
      // The helper is a chat's subagent: the prompt that runs it asks for its calls.
      engine.state.approvals = [call("a1", "card-c1-g1"), call("a2", "helper")];
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      // Nobody views the board yet: there is nothing to read again.
      yield* feeds.refreshDecisions(target);
      assert.deepEqual(yield* Ref.get(engine.reads), {});

      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);
      const opened = yield* Queue.take(seen);
      assert.deepEqual(opened?.decisions, [
        {
          requestId: "r1",
          goalInstanceId: "goal-1",
          cardId: "c1",
          factsSeq: 1,
          factsChanged: false,
          question: { _tag: "IntegrationConflict", files: ["src/parser.ts"] },
          choices: ["resolved", "rework", "stop"],
          askedAt: "2026-12-06T12:00:00.000Z",
        },
      ]);
      assert.deepEqual(opened?.approvals, [
        {
          id: "a1",
          subagentId: "card-c1-g1",
          toolName: "run_command",
          detail: "rm -rf dist",
          reason: "Deletes files.",
          askedBy: "review",
          askedAt: "2026-12-06T12:00:00.000Z",
        },
      ]);

      engine.state.approvals = [];
      stream.send(changed("relayed-approvals"));
      assert.deepEqual((yield* Queue.take(seen))?.approvals, []);

      // An answer refused for older facts reads the decisions again, outside any change.
      engine.state.decisions = [decision(2)];
      yield* feeds.refreshDecisions(target);
      assert.strictEqual((yield* Queue.take(seen))?.decisions?.[0]?.factsSeq, 2);
      assert.deepEqual(yield* Ref.get(engine.reads), {
        events: 1,
        "subagents/status": 1,
        kanban: 1,
        board: 1,
        session: 1,
        decisions: 2,
        approvals: 2,
      });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("names an agent's card as the app's status list does, before the Plan's", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      // An earlier Goal's agent shares the card id c1 with the current Plan's card.
      engine.state.agents = [
        agent("card-c1-g1", "running", {
          goalInstanceId: "goal-1",
          cardId: "c1",
          role: "card",
          cardTitle: "Named by the app",
        }),
        agent("card-c1-g0", "completed", {
          goalInstanceId: "goal-1",
          cardId: "c1",
          role: "card",
          cardTitle: null,
        }),
      ];
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      (yield* Queue.take(engine.streams)).send(ready);
      const opened = yield* Queue.take(seen);
      assert.deepEqual(
        opened?.agents.map((shown) => [shown.id, shown.cardTitle]),
        [
          ["card-c1-g1", "Named by the app"],
          ["card-c1-g0", null],
        ],
      );
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("answers null for an agent the app does not have", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(
        feeds.subscribeAgent({ ...target, subagentId: "no-such-agent", limit: 50 }),
        scope,
      );
      (yield* Queue.take(engine.streams)).send(ready);
      assert.isNull(yield* Queue.take(seen));
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("builds the Goal board from the app's recorded board, kanban and Goal", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      engine.state.board = recordedBoard;
      engine.state.kanban = recordedKanban;
      engine.state.session = recordedSession;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      (yield* Queue.take(engine.streams)).send(ready);
      const board = (yield* Queue.take(seen))?.board;
      if (board == null) return assert.fail("the board was not read");

      assert.strictEqual(board.goal?.status, "active");
      assert.match(board.goal?.statement ?? "", /^shadcn→ui-sdk 전환 2단계/);
      assert.deepEqual(
        {
          running: board.running,
          paused: board.paused,
          loop: board.loop,
          plannerStalled: board.plannerStalled,
          targetBranch: board.targetBranch,
          merge: board.merge,
        },
        {
          running: true,
          paused: false,
          loop: "healthy",
          plannerStalled: false,
          targetBranch: "main",
          merge: null,
        },
      );
      assert.deepEqual(
        board.outcomes.map((outcome) => [outcome.id, outcome.state, outcome.summary]),
        [
          ["o1", "in_progress", null],
          ["o2", "in_progress", null],
          ["o3", "in_progress", null],
          ["o4", "in_progress", null],
        ],
      );
      // Numbers are the Plan's order, as the engine's `/board` command counts them.
      assert.deepEqual(
        board.cards.map((card) => [card.number, card.id, card.status, card.failures]),
        [
          [1, "card-field-tests", "done", 0],
          [2, "s0", "done", 0],
          [3, "s1", "done", 0],
          [4, "s3", "done", 0],
          [5, "s5", "done", 0],
          [6, "s6", "human_decision", 3],
          [7, "s7", "backlog", 0],
          [8, "card-c0a6b45c", "done", 0],
          [9, "card-e9d863fc", "done", 0],
          [10, "card-31f77b2a", "done", 0],
          [11, "card-8b19f9c6", "done", 0],
          [12, "card-1cd9f793", "done", 0],
          [13, "sheet-redo", "done", 0],
          [14, "s10", "done", 0],
        ],
      );
      assert.deepEqual(board.cards[5], {
        id: "s6",
        number: 6,
        title: "커맨드·콤보 교체 — command(cmdk 제거)·combobox",
        status: "human_decision",
        held: false,
        approval: null,
        outcomes: ["o1", "o2", "o3", "o4"],
        dependsOn: ["s0", "s1", "card-8b19f9c6", "card-1cd9f793", "sheet-redo"],
        failures: 3,
        stop: { reason: "repeated_failure", failure: "agent", note: null },
      });
      // The checker's own words come along, cut short.
      const regressed = board.cards[2]?.stop;
      assert.strictEqual(regressed?.reason, "upstream_regressed");
      assert.match(regressed?.note ?? "", /^Two things must be fixed in the card's own files\./);
      assert.strictEqual(regressed?.note?.length, 800);
      assert.isTrue(regressed?.note?.endsWith("…"));
      // The cards' long tasks stay behind: the snapshot is under a third of what the app answered.
      assert.isBelow(JSON.stringify(board).length, JSON.stringify(recordedBoard).length / 3);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("reads holds, approvals, the merge and a stopped loop, and skips unknown cards", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      engine.state.board = {
        plan: { version: 3, status: "executing", summary: "Parse it" },
        cards: [
          {
            card: planCard({
              id: "a",
              title: "Write the lexer",
              status: "backlog",
              hold: { by: { _tag: "User" }, at: "2026-12-06T10:00:00.000Z" },
            }),
          },
          { card: planCard({ id: "b", title: "A newer column", status: "archived" }) },
          {
            card: planCard({
              id: "c",
              title: "Rewrite billing",
              status: "backlog",
              approval: {
                requestedBy: { _tag: "Orchestrator", runId: "run-1" },
                at: "2026-12-06T10:00:00.000Z",
                review: { decision: "block", reason: "It touches billing." },
              },
            }),
          },
        ],
        outcomes: [
          { id: "O1", text: "The parser ships", status: { _tag: "Met", summary: "Tests pass." } },
          { id: "O2", text: "A newer state", status: { _tag: "Rechecking" } },
        ],
        history: [],
        pendingChanges: [],
      };
      engine.state.kanban = {
        active: true,
        goalInstanceId: "goal-1",
        mode: "worktree",
        goalChange: null,
        cards: [
          {
            cardId: "a",
            status: "backlog",
            reason: { _tag: "MergeConflict", files: ["src/lexer.ts", "src/token.ts"] },
            failures: 1,
            replans: 0,
            conflictRounds: 1,
          },
        ],
        schedule: {
          targetBranch: "main",
          dependsOn: [],
          waitingOn: [],
          merge: { _tag: "PullRequestCreated", url: "https://forge.test/pr/7" },
          upstreamPending: false,
          otherGoals: [],
        },
        loop: { _tag: "Exhausted", error: "KanbanStorageFailed" },
        plannerStalled: true,
        goalPaused: true,
        unjudgedOutcomes: [],
      };
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      (yield* Queue.take(engine.streams)).send(ready);
      const board = (yield* Queue.take(seen))?.board;

      assert.deepEqual(board?.cards, [
        {
          id: "a",
          number: 1,
          title: "Write the lexer",
          status: "backlog",
          held: true,
          approval: null,
          outcomes: [],
          dependsOn: [],
          failures: 1,
          stop: { reason: "merge_conflict", failure: null, note: "src/lexer.ts, src/token.ts" },
        },
        {
          id: "c",
          number: 3,
          title: "Rewrite billing",
          status: "backlog",
          held: false,
          approval: { review: { decision: "block", reason: "It touches billing." } },
          outcomes: [],
          dependsOn: [],
          failures: 0,
          stop: null,
        },
      ]);
      assert.deepEqual(board?.outcomes, [
        { id: "O1", text: "The parser ships", state: "met", summary: "Tests pass." },
      ]);
      assert.deepEqual(board?.merge, {
        state: "pull_request_created",
        url: "https://forge.test/pr/7",
        note: null,
      });
      assert.strictEqual(board?.loop, "stopped");
      assert.isTrue(board?.paused);
      assert.isTrue(board?.plannerStalled);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("has no board in Chat mode without a Plan, and none running without a loop", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      engine.state.board = { plan: null, cards: [], outcomes: [], history: [], pendingChanges: [] };
      engine.state.kanban = { active: false };
      engine.state.session = { workflow: { phase: "chat", goal: goalArtifact("Old Goal") } };
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      const stream = yield* Queue.take(engine.streams);
      stream.send(ready);
      assert.isNull((yield* Queue.take(seen))?.board);

      // A Goal being shaped has a board before it has cards.
      engine.state.session = { workflow: { phase: "shaping", goal: goalArtifact("New Goal") } };
      stream.send(changed("run-state"));
      assert.deepEqual((yield* Queue.take(seen))?.board, {
        goal: { statement: "New Goal", status: "active" },
        running: false,
        paused: false,
        loop: "healthy",
        plannerStalled: false,
        targetBranch: null,
        merge: null,
        outcomes: [],
        cards: [],
      });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("answers null once the app does not know the conversation", () =>
    Effect.gen(function* () {
      const engine = yield* makeEngine;
      engine.state.known = false;
      const feeds = yield* makeContextAgentBoardFeeds(engine.client, options);
      const scope = yield* Scope.make();
      const seen = yield* watch(feeds.subscribe(target), scope);
      (yield* Queue.take(engine.streams)).send(ready);
      assert.isNull(yield* Queue.take(seen));
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
