import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeContextAgentBoardFeeds } from "./boardFeed.ts";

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
  readonly cancelled: Deferred.Deferred<void>;
}

/** An app with one conversation; each read is counted, each event stream handed to the test. */
const makeEngine = Effect.gen(function* () {
  const state = {
    agents: [cardAgent("running"), agent("helper", "completed", null)] as ReadonlyArray<object>,
    known: true,
    /** The card agent's conversation, as its transcript page answers it. */
    messages: [taskMessage] as ReadonlyArray<object>,
  };
  const reads = yield* Ref.make<Record<string, number>>({});
  const streams = yield* Queue.unbounded<EventStream>();
  const encoder = new TextEncoder();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname.replace(`/api/sessions/${SESSION}/`, "");
      yield* Ref.update(reads, (counts) => ({ ...counts, [path]: (counts[path] ?? 0) + 1 }));
      if (path === "events") {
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
        yield* Queue.offer(streams, {
          send: (frame) => controller?.enqueue(encoder.encode(frame)),
          end: () => controller?.close(),
          cancelled,
        });
        return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
      }
      const answer = (body: object, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (!state.known) return answer({ error: "session_not_found" }, 404);
      switch (path) {
        case "subagents":
          return answer(state.agents);
        case "kanban":
          return answer({ active: true, goalInstanceId: "goal-1", cards: [] });
        case "board":
          return answer({ cards: [{ card: { id: "c1", title: "Write the parser" } }] });
        case "subagents/card-c1-g1":
          return answer({
            subagent: state.agents[0],
            messages: state.messages,
            older: state.messages.length > 2 ? "cursor" : null,
          });
        case "subagents/no-such-agent":
          return answer({ error: "subagent_not_found" }, 404);
        default:
          return answer({ error: "not_found" }, 404);
      }
    }),
  );
  return { state, reads, streams, client };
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

const options = { debounce: 0, reconnectDelay: 0, idleTimeToLive: 0 };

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
        subagents: 3,
        kanban: 2,
        board: 2,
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
        subagents: 2,
        kanban: 2,
        board: 2,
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
        subagents: 1,
        kanban: 1,
        board: 2,
        "subagents/card-c1-g1": 2,
      });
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
