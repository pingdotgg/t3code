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
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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

/** The context-agent app, which answers every request; `sent` receives each one. */
const engine = Effect.map(Queue.unbounded<Sent>(), (sent) => ({
  sent,
  layer: Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.as(
        Queue.offer(sent, {
          url: request.url,
          body: JSON.parse(
            new TextDecoder().decode(
              request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
            ),
          ),
        }),
        HttpClientResponse.fromWeb(request, Response.json({})),
      ),
    ),
  ),
}));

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
const layerTest = Effect.map(engine, ({ sent, layer }) => ({
  sent,
  layer: ThreadClosedReactor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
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
      ),
    ),
  ),
}));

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
      const { sent, layer } = yield* layerTest;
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
      }).pipe(Effect.provide(layer));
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
