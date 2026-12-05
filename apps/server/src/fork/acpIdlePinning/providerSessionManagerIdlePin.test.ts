import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const INSTANCE_ID = ProviderInstanceId.make("antigravity-idle-pin-test");
const MODEL_SELECTION: ModelSelection = {
  instanceId: INSTANCE_ID,
  model: "gemini-2.5-pro",
};
const RUNTIME_POLICY: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
};

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43124),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-idle-pin-test")),
  getDescriptor: Effect.die("unused"),
});

function makeTestLayer(options: {
  readonly idleTimeoutMs: number;
  readonly maxIdlePinMs: number;
  readonly idlePinState?: Effect.Effect<ProviderAdapter.ProviderAdapterV2IdlePinState>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly accountChanged?: Effect.Effect<boolean>;
  readonly counters: Ref.Ref<{ readonly opens: number; readonly closes: number }>;
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDatabase),
  );
  const layerEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  );
  const layerAdapter = ProviderAdapterRegistry.layerSingle(
    ProviderAdapter.ProviderAdapterV2.of({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (openInput) =>
        Effect.gen(function* () {
          yield* Ref.update(options.counters, (c) => ({ ...c, opens: c.opens + 1 }));
          const now = yield* DateTime.now;
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* Effect.addFinalizer(() =>
            Ref.update(options.counters, (c) => ({ ...c, closes: c.closes + 1 })).pipe(
              Effect.andThen(Queue.shutdown(eventQueue)),
            ),
          );
          const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            providerSessionId: openInput.providerSessionId,
            providerSession: {
              id: openInput.providerSessionId,
              driver: DRIVER,
              providerInstanceId: INSTANCE_ID,
              status: "ready",
              cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
              model: MODEL_SELECTION.model,
              capabilities: CodexProviderCapabilitiesV2,
              lastError: null,
              createdAt: now,
              updatedAt: now,
            },
            events: Stream.fromQueue(eventQueue),
            ...(options.idlePinState === undefined ? {} : { idlePinState: options.idlePinState }),
            ...(options.hasPendingBackgroundWork === undefined
              ? {}
              : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
            ...(options.accountChanged === undefined
              ? {}
              : { accountChanged: options.accountChanged }),
            ensureThread: () => Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
          return runtime;
        }),
    }),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    layerStores,
    layerEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    IdAllocator.layer,
    layerMcpRegistry,
    McpProviderSessions.layer,
    ProviderSessionManager.layerWithOptions({
      idleTimeoutMs: options.idleTimeoutMs,
      maxIdlePinMs: options.maxIdlePinMs,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerAdapter,
          McpProviderSessions.layer,
          CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
          layerEventSink,
          IdAllocator.layer,
          layerIngestor,
          layerMcpRegistry,
          layerStores,
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const seedThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project-idle-pin"),
    title: "Idle pin thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: idAllocator.derive.providerThread({
      driver: DRIVER,
      nativeThreadId: `native-${threadId}`,
    }),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      } satisfies OrchestrationV2DomainEvent,
    ],
  });
});

it.effect(
  "defers idle release while idlePinState is active and expires after maxIdlePinMs of silence",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const pinState = yield* Ref.make<ProviderAdapter.ProviderAdapterV2IdlePinState>({
        active: true,
        lastActivityAtMs: 0,
      });

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-silent-expiry");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // First check at 1_000ms starts pinnedSinceMs = 1_000; silent cap is 1_000 + 3_000 = 4_000ms.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(counters)).closes, 1);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 3_000,
            idlePinState: Ref.get(pinState),
            counters,
          }),
        ),
      );
    }),
);

it.effect(
  "renews the maxIdlePinMs silence budget when idlePinState.lastActivityAtMs advances",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const pinState = yield* Ref.make<ProviderAdapter.ProviderAdapterV2IdlePinState>({
        active: true,
        lastActivityAtMs: 0,
      });

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-renewal");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // T=1_000ms: first deferral pins at 1_000ms.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=3_000ms: daemon reports progress at 2_500ms, renewing pinnedSinceMs to 2_500ms.
        yield* Ref.set(pinState, { active: true, lastActivityAtMs: 2_500 });
        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=5_000ms: past original 4_000ms deadline, still inside 2_500 + 3_000 = 5_500ms.
        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=6_000ms: past 5_500ms with no newer progress -> expires and releases.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(counters)).closes, 1);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 3_000,
            idlePinState: Ref.get(pinState),
            counters,
          }),
        ),
      );
    }),
);

it.effect(
  "probes idlePinState before hasPendingBackgroundWork and degrades probe failures safely",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const probeOrder = yield* Ref.make<ReadonlyArray<string>>([]);
      const shouldFailProbe = yield* Ref.make(false);

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-probe-order");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.deepEqual(yield* Ref.get(probeOrder), ["idlePinState", "hasPendingBackgroundWork"]);

        // A failing idlePinState probe degrades to inactive rather than keeping the session pinned.
        yield* Ref.set(shouldFailProbe, true);
        yield* Ref.set(probeOrder, []);
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(yield* Ref.get(probeOrder), ["idlePinState", "hasPendingBackgroundWork"]);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 5_000,
            idlePinState: Effect.gen(function* () {
              yield* Ref.update(probeOrder, (log) => [...log, "idlePinState"]);
              if (yield* Ref.get(shouldFailProbe)) {
                return yield* Effect.die("boom");
              }
              return { active: false };
            }),
            hasPendingBackgroundWork: Effect.gen(function* () {
              yield* Ref.update(probeOrder, (log) => [...log, "hasPendingBackgroundWork"]);
              return !(yield* Ref.get(shouldFailProbe));
            }),
            counters,
          }),
        ),
      );
    }),
);

it.effect("does not block releaseIfAccountChanged when only idlePinState is active", () =>
  Effect.gen(function* () {
    const counters = yield* Ref.make({ opens: 0, closes: 0 });
    const accountChanged = yield* Ref.make(false);

    const program = Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadA = ThreadId.make("thread-idle-pin-acct-a");
      const threadB = ThreadId.make("thread-idle-pin-acct-b");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: INSTANCE_ID,
      });
      yield* seedThread(threadA);
      yield* seedThread(threadB);
      yield* manager.open({
        threadId: threadA,
        providerSessionId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });

      yield* Ref.set(accountChanged, true);
      yield* manager.open({
        threadId: threadB,
        providerSessionId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });
      const counts = yield* Ref.get(counters);
      assert.equal(counts.opens, 2);
      assert.equal(counts.closes, 1);
    });

    yield* program.pipe(
      Effect.provide(
        makeTestLayer({
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 60_000,
          idlePinState: Effect.succeed({ active: true, lastActivityAtMs: 0 }),
          hasPendingBackgroundWork: Effect.succeed(false),
          accountChanged: Ref.get(accountChanged),
          counters,
        }),
      ),
    );
  }),
);
