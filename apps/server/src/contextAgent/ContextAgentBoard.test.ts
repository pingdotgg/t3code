import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { ContextAgentBoard, contextAgentBoardTarget, layer } from "./ContextAgentBoard.ts";

const at = DateTime.makeUnsafe(0);

const providerThread = (input: {
  readonly driver: string;
  readonly instance: string;
  readonly nativeId: string | null;
  readonly lastRunOrdinal: number | null;
}): OrchestrationV2ProviderThread => {
  const driver = ProviderDriverKind.make(input.driver);
  return {
    id: ProviderThreadId.make(`${input.instance}:${input.nativeId ?? "none"}`),
    driver,
    providerInstanceId: ProviderInstanceId.make(input.instance),
    providerSessionId: null,
    appThreadId: ThreadId.make("thread"),
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: input.nativeId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: input.lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
};

const instances = {
  [ProviderInstanceId.make("contextAgent")]: {
    driver: ProviderDriverKind.make("contextAgent"),
    config: { appUrl: "http://127.0.0.1:5190" },
  },
};

it("finds the engine conversation of the thread's latest context-agent provider thread", () => {
  const target = (threads: ReadonlyArray<OrchestrationV2ProviderThread>) =>
    Option.getOrNull(contextAgentBoardTarget(threads, instances));
  const claude = providerThread({
    driver: "claudeAgent",
    instance: "claudeAgent",
    nativeId: "claude-session",
    lastRunOrdinal: 9,
  });
  assert.isNull(target([claude]));
  // A session that has not started yet has no engine conversation.
  assert.isNull(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: null,
        lastRunOrdinal: null,
      }),
    ]),
  );
  assert.deepEqual(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: "earlier",
        lastRunOrdinal: 2,
      }),
      claude,
      providerThread({
        driver: "contextAgent",
        instance: "contextAgent",
        nativeId: "latest",
        lastRunOrdinal: 5,
      }),
    ]),
    { appUrl: "http://127.0.0.1:5190", sessionId: "latest" },
  );
  // An instance left at its defaults has no entry in the settings.
  assert.deepEqual(
    target([
      providerThread({
        driver: "contextAgent",
        instance: "contextAgentWork",
        nativeId: "session",
        lastRunOrdinal: 1,
      }),
    ]),
    { appUrl: "http://127.0.0.1:5173", sessionId: "session" },
  );
});

/** An app whose one decision moves to newer facts before the person's answer arrives. */
const factsMovingApp = Effect.gen(function* () {
  // Each event stream the board opens, as the way to send it a frame.
  const streams = yield* Queue.unbounded<(frame: string) => void>();
  const state = { factsSeq: 1, answers: [] as Array<unknown> };
  const encoder = new TextEncoder();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname.replace("/api/sessions/session-1", "");
      const answer = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (path === "/events") {
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start: (opened) => {
            controller = opened;
          },
        });
        yield* Queue.offer(streams, (frame) => controller?.enqueue(encoder.encode(frame)));
        return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
      }
      if (request.method === "POST" && path === "/decisions/r1") {
        const sent = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
        state.answers.push(JSON.parse(new TextDecoder().decode(sent)));
        // The board asked again with newer facts while the person looked at the old ones.
        state.factsSeq = 2;
        return answer({ error: "facts_changed" }, 409);
      }
      if (path === "/decisions") {
        return answer([
          {
            requestId: "r1",
            sessionId: "session-1",
            goalInstanceId: "goal-1",
            cardId: "c1",
            kind: { _tag: "RetryExhausted", attempts: 3 },
            factsSeq: state.factsSeq,
            factsChanged: state.factsSeq > 1,
            createdAt: 0,
            state: { _tag: "Pending" },
          },
        ]);
      }
      if (path === "/subagents/status") return answer([]);
      return answer({ error: "not_found" }, 404);
    }),
  );
  return { client, streams, state };
});

const threadId = ThreadId.make("thread");

// Live: the service waits a moment to gather a burst of the app's changes before reading.
it.live("reads a decision again when its answer was refused for older facts", () =>
  Effect.gen(function* () {
    const engine = yield* factsMovingApp;
    const boardLayer = layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              providerThreads: [
                providerThread({
                  driver: "contextAgent",
                  instance: "contextAgent",
                  nativeId: "session-1",
                  lastRunOrdinal: 1,
                }),
              ],
            } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: instances,
          }),
        }),
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, engine.client)),
    );
    yield* Effect.gen(function* () {
      const board = yield* ContextAgentBoard;
      const seen = yield* Queue.unbounded<number | undefined>();
      yield* board.subscribe(threadId).pipe(
        Stream.runForEach((update) => Queue.offer(seen, update?.decisions?.[0]?.factsSeq)),
        Effect.forkScoped,
      );
      (yield* Queue.take(engine.streams))('event: ready\ndata: {"revision":1}\n\n');
      // The agents come first; the decisions follow in the same read.
      assert.strictEqual(yield* Queue.take(seen), 1);

      const refused = yield* Effect.flip(
        board.command({
          threadId,
          command: {
            _tag: "AnswerDecision",
            requestId: "r1",
            goalInstanceId: "goal-1",
            cardId: "c1",
            factsSeq: 1,
            kind: "RetryExhausted",
            choice: "requeue",
          },
        }),
      );
      assert.strictEqual(refused.reason, "facts_changed");
      assert.deepEqual(engine.state.answers, [
        {
          goalInstanceId: "goal-1",
          cardId: "c1",
          factsSeq: 1,
          answer: { _tag: "RetryExhausted", choice: "requeue" },
        },
      ]);
      // Without any change from the app, the viewer now sees the newer facts to answer.
      assert.strictEqual(yield* Queue.take(seen), 2);
    }).pipe(Effect.provide(boardLayer), Effect.scoped);
  }),
);
