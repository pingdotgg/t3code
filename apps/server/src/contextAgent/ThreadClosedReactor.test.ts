import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as GoalStopStore from "./GoalStopStore.ts";
import * as ThreadClosedReactor from "./ThreadClosedReactor.ts";

const codex = ProviderInstanceId.make("codex");
const contextAgent = ProviderDriverKind.make("contextAgent");
const modelSelection = { instanceId: codex, model: "gpt-5.1-codex" };
const adapter = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed to close threads"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

interface Sent {
  readonly url: string;
  readonly body: unknown;
}

/** How the app answers a request: its status and JSON body. */
interface Answer {
  readonly status: number;
  readonly body: object;
}

/**
 * The context-agent app. While `up` it answers every request and `sent` receives each one; a Goal
 * stop answers with `stopAnswer`. While down, nothing answers.
 */
const engine = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<Sent>();
  const up = yield* Ref.make(true);
  const stopAnswer = yield* Ref.make<Answer>({ status: 200, body: {} });
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(up))) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "connection refused",
          }),
        });
      }
      const body: unknown =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : null;
      // Chosen before the request is seen: a test that changes it on seeing one changes the next.
      const answer: Answer =
        Predicate.hasProperty(body, "_tag") && body._tag === "Control"
          ? yield* Ref.get(stopAnswer)
          : { status: 200, body: {} };
      yield* Queue.offer(sent, { url: request.url, body });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(answer.body, { status: answer.status }),
      );
    }),
  );
  return { sent, up, stopAnswer, layer: Layer.succeed(HttpClient.HttpClient, client) };
});

const layerDatabase = SqlitePersistence.layerMemory;
const layerRuntime = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "context-agent-thread-closed" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
/**
 * The reactor over the server's services and the app. `layerReactor` is one server's reactor: each
 * provide starts another, which finds the stops the last one left in `saved`.
 */
const layerTest = Effect.gen(function* () {
  const { layer, ...app } = yield* engine;
  const saved = yield* Ref.make<ReadonlyArray<GoalStopStore.GoalStop>>([]);
  const layerServices = Layer.mergeAll(
    layerRuntime,
    CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("contextAgent")]: {
          driver: contextAgent,
          config: { appUrl: "http://engine.test/" },
        },
      },
    }),
    layer,
  );
  const layerReactor = ThreadClosedReactor.layer.pipe(
    Layer.provide(GoalStopStore.layerMemory(saved)),
  );
  return {
    ...app,
    saved,
    layerServices,
    layerReactor,
    layer: layerReactor.pipe(Layer.provideMerge(layerServices)),
  };
});

/** A thread that has run as engine conversation `nativeId` on context-agent, or never has. */
const makeThread = (name: string, nativeId: string | null) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId: ProjectId.make("project:closed"),
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    if (nativeId === null) return threadId;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderThreadId.make(`provider-thread:${name}`),
            driver: contextAgent,
            providerInstanceId: ProviderInstanceId.make("contextAgent"),
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: contextAgent, nativeId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    return threadId;
  });

type Closing = "archive" | "settle" | "auto-settle" | "delete";

/** A person's archive, settle or delete, or the server's own settle. */
const close = (threadId: ThreadId, closing: Closing) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const commandId = CommandId.make(`${closing}:${threadId}`);
    if (closing !== "auto-settle") {
      return yield* orchestrator.dispatch({
        type: `thread.${closing}`,
        commandId,
        threadId,
      });
    }
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.isNotNull(shell);
    return yield* orchestrator.dispatch({
      type: "thread.auto-settle",
      commandId,
      threadId,
      snapshotAt: shell!.updatedAt,
    });
  });

/** A person brings the thread back from archived or settled. */
const restore = (threadId: ThreadId, closing: "archive" | "settle") =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch(
      closing === "archive"
        ? { type: "thread.unarchive", commandId: CommandId.make(`unarchive:${threadId}`), threadId }
        : {
            type: "thread.unsettle",
            commandId: CommandId.make(`unsettle:${threadId}`),
            threadId,
            reason: "user",
          },
    ),
  );

/** The requests that stop the Goal of engine conversation `sessionId` and archive it. */
const stopped = (sessionId: string): ReadonlyArray<Sent> => [
  {
    url: `http://engine.test/api/sessions/${sessionId}`,
    body: { _tag: "Control", workflowAction: "stop" },
  },
  {
    url: `http://engine.test/api/sessions/${sessionId}`,
    body: { _tag: "Archive", archived: true },
  },
];

describe("ThreadClosedReactor", () => {
  it.effect("stops the Goal when a person puts the thread away, with no session open", () =>
    Effect.gen(function* () {
      const { sent, saved, layer } = yield* layerTest;
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
        const closedBy = (closing: Closing, nativeId: string | null) =>
          Effect.gen(function* () {
            const threadId = yield* makeThread(`${closing}-${nativeId ?? "codex"}`, nativeId);
            const { storedEvents } = yield* close(threadId, closing);
            yield* Effect.forEach(storedEvents, reactor.handle, { discard: true });
            return yield* Queue.clear(sent);
          });

        assert.deepEqual(yield* closedBy("archive", "engine-archive"), stopped("engine-archive"));
        assert.deepEqual(yield* closedBy("settle", "engine-settle"), stopped("engine-settle"));
        assert.deepEqual(yield* closedBy("delete", "engine-delete"), stopped("engine-delete"));
        // The server's own settle only tidies the thread list; the Goal keeps running.
        assert.deepEqual(yield* closedBy("auto-settle", "engine-auto"), []);
        // A thread that never ran on context-agent has no Goal there.
        assert.deepEqual(yield* closedBy("archive", null), []);
        // Every stop the app took is forgotten.
        assert.deepEqual(yield* Ref.get(saved), []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tries a stop again until the app is back, unless the thread came back first", () =>
    Effect.gen(function* () {
      const { sent, up, layer } = yield* layerTest;
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
        const closedWhileDown = (closing: Closing, name: string) =>
          Effect.gen(function* () {
            const threadId = yield* makeThread(name, `engine-${name}`);
            const { storedEvents } = yield* close(threadId, closing);
            yield* Effect.forEach(storedEvents, reactor.handle, { discard: true });
            return { threadId, storedEvents };
          });
        yield* Ref.set(up, false);
        yield* closedWhileDown("archive", "kept");
        const unarchived = yield* closedWhileDown("archive", "unarchived");
        const unsettled = yield* closedWhileDown("settle", "unsettled");
        // The same close seen again is still one stop.
        const twice = yield* closedWhileDown("delete", "twice");
        yield* Effect.forEach(twice.storedEvents, reactor.handle, { discard: true });
        yield* restore(unarchived.threadId, "archive");
        yield* restore(unsettled.threadId, "settle");
        assert.deepEqual(yield* Queue.clear(sent), []);

        yield* Ref.set(up, true);
        const drained = yield* Effect.forkChild(reactor.drain);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(drained);
        const requests = yield* Queue.clear(sent);
        const to = (sessionId: string) =>
          requests.filter((request) => request.url.endsWith(`/${sessionId}`));
        assert.deepEqual(to("engine-kept"), stopped("engine-kept"));
        assert.deepEqual(to("engine-twice"), stopped("engine-twice"));
        assert.strictEqual(requests.length, 4);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tries a stop the app did not take again, and archives once no Goal runs", () =>
    Effect.gen(function* () {
      const { sent, stopAnswer, layer } = yield* layerTest;
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
        const [stop, archive] = stopped("engine-refused");
        const threadId = yield* makeThread("refused", "engine-refused");
        yield* Ref.set(stopAnswer, { status: 500, body: {} });
        const { storedEvents } = yield* close(threadId, "archive");
        yield* Effect.forEach(storedEvents, reactor.handle, { discard: true });
        // The Goal may run on, so its conversation is not archived yet.
        assert.deepEqual(yield* Queue.clear(sent), [stop]);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* Queue.take(sent), stop);

        // The open session's own close stopped the Goal meanwhile: the stop is done.
        yield* Ref.set(stopAnswer, { status: 409, body: { error: "goal_terminal" } });
        const drained = yield* Effect.forkChild(reactor.drain);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(drained);
        assert.deepEqual(yield* Queue.clear(sent), [stop, archive]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("on start, tries again only the stops the last server left", () =>
    Effect.gen(function* () {
      const { sent, up, saved, layerServices, layerReactor } = yield* layerTest;
      yield* Effect.gen(function* () {
        // The first server: the app takes one stop and is down for the rest.
        const brought = yield* Effect.gen(function* () {
          const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
          const closed = (name: string, closing: Closing) =>
            Effect.gen(function* () {
              const threadId = yield* makeThread(name, `engine-${name}`);
              const { storedEvents } = yield* close(threadId, closing);
              yield* Effect.forEach(storedEvents, reactor.handle, { discard: true });
              return threadId;
            });
          yield* closed("taken", "archive");
          assert.deepEqual(yield* Queue.clear(sent), stopped("engine-taken"));
          yield* Ref.set(up, false);
          yield* closed("archived", "archive");
          yield* closed("settled", "settle");
          yield* closed("deleted", "delete");
          return yield* closed("brought", "archive");
        }).pipe(Effect.provide(layerReactor));
        assert.deepEqual(
          (yield* Ref.get(saved)).map((stop) => [stop.sessionId, stop.closing]),
          [
            ["engine-archived", "archived"],
            ["engine-settled", "settled"],
            ["engine-deleted", "deleted"],
            ["engine-brought", "archived"],
          ],
        );
        // While no server runs, a person brings a thread back.
        yield* restore(brought, "archive");
        yield* Ref.set(up, true);

        // The next server: a settled or deleted thread's stop goes on as an archived one's does, and
        // the Goal whose stop the app took is not stopped again, though the app may run it again.
        yield* Effect.gen(function* () {
          const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
          yield* reactor.start();
          yield* reactor.drain;
          const requests = yield* Queue.clear(sent);
          const to = (sessionId: string) =>
            requests.filter((request) => request.url.endsWith(`/${sessionId}`));
          assert.deepEqual(to("engine-archived"), stopped("engine-archived"));
          assert.deepEqual(to("engine-settled"), stopped("engine-settled"));
          assert.deepEqual(to("engine-deleted"), stopped("engine-deleted"));
          assert.strictEqual(requests.length, 6);
          assert.deepEqual(yield* Ref.get(saved), []);
        }).pipe(Effect.scoped, Effect.provide(layerReactor));
      }).pipe(Effect.provide(layerServices));
    }),
  );

  it.effect("follows the server's events once started", () =>
    Effect.gen(function* () {
      const { sent, layer } = yield* layerTest;
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadClosedReactor.ThreadClosedReactor;
        const threadId = yield* makeThread("followed", "engine-followed");
        yield* reactor.start();
        yield* close(threadId, "archive");
        assert.deepEqual(
          [yield* Queue.take(sent), yield* Queue.take(sent)],
          [...stopped("engine-followed")],
        );
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );
});

describe("settling a thread with an open session", () => {
  it.effect("tells the provider the thread closed only when a person settles it", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const detached = (closing: "settle" | "auto-settle") =>
        Effect.gen(function* () {
          const threadId = yield* makeThread(`open-${closing}`, null);
          const sessionId = ProviderSessionId.make(`session:${closing}`);
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make(`session:${closing}`),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver: adapter.driver,
              providerInstanceId: codex,
              status: "ready",
              cwd: "/repo",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
          yield* close(threadId, closing);
          return (yield* outbox.listByCommandId(CommandId.make(`${closing}:${threadId}`)))
            .map((effect) => effect.request)
            .filter((request) => request.type === "provider-session.detach");
        });

      assert.deepEqual(yield* detached("settle"), [
        {
          type: "provider-session.detach",
          providerSessionId: ProviderSessionId.make("session:settle"),
          threadClosed: "archived",
          detail: "Thread settled.",
        },
      ]);
      assert.deepEqual(yield* detached("auto-settle"), [
        {
          type: "provider-session.detach",
          providerSessionId: ProviderSessionId.make("session:auto-settle"),
          detail: "Thread settled.",
        },
      ]);
    }).pipe(Effect.provide(layerRuntime)),
  );
});
