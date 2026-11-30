import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import { CodexProviderCapabilitiesV2 as capabilities } from "./Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

it.effect.each(["publication", "persistence"] as const)("release during attachment %s", (pauseAt) =>
  Effect.gen(function* () {
    const attaching = yield* Deferred.make<void>();
    const persistAttachment = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const driver = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.4" };
    const registry = ProviderAdapterRegistry.layerSingle(
      ProviderAdapter.ProviderAdapterV2.of({
        driver,
        instanceId,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: ({ providerSessionId }) =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
            const now = yield* DateTime.now;
            const unused = () => Effect.die("No turn is started in this test");
            return {
              driver,
              instanceId,
              providerSessionId,
              providerSession: {
                id: providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: process.cwd(),
                model: modelSelection.model,
                capabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              ensureThread: unused,
              resumeThread: unused,
              startTurn: unused,
              steerTurn: unused,
              interruptTurn: unused,
              respondToRuntimeRequest: unused,
              readThreadSnapshot: unused,
              rollbackThread: unused,
              forkThread: unused,
            };
          }),
      }),
    );
    const stores = Layer.merge(EventStore.layer, ProjectionStore.layer);
    const sink = Layer.effect(
      EventSink.EventSinkV2,
      EventSink.EventSinkV2.use((delegate) =>
        Effect.succeed(
          EventSink.EventSinkV2.of({
            ...delegate,
            write: (input) =>
              Effect.gen(function* () {
                if (input.events.some((event) => event.type === "provider-session.attached")) {
                  yield* Deferred.succeed(attaching, undefined);
                  yield* Deferred.await(persistAttachment);
                }
                return yield* delegate.write(input);
              }),
          }),
        ),
      ),
    ).pipe(Layer.provide(EventSink.layer));
    const services = Layer.mergeAll(
      sink,
      registry,
      IdAllocator.layer,
      McpProviderSessions.layer,
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({}),
      Layer.mock(CommandOutputHub.CommandOutputHub)({}),
      Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({}),
      ProviderInstallationGate.layer,
    ).pipe(
      Layer.provideMerge(stores),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const layer = ProviderSessionManager.layerWithOptions({ configureMcp: false }).pipe(
      Layer.provideMerge(services),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread:release-during-attachment");
      const providerSessionId = yield* ids.allocate.providerSession({
        threadId,
        providerInstanceId: instanceId,
      });
      const now = yield* DateTime.now;
      const runtimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      } as const;
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("project:release-during-attachment"),
              createdBy: "user",
              creationSource: "web",
              title: "Release during attachment",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: runtimePolicy.runtimeMode,
              interactionMode: runtimePolicy.interactionMode,
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
        ],
      });
      const openSession = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const openSteps = yield* Queue.unbounded<() => void>();
      let stepping = true;
      const continueOpen = Effect.gen(function* () {
        stepping = false;
        for (const step of yield* Queue.clear(openSteps)) step();
      });
      const stepScheduler = new Scheduler.MixedScheduler("async", (task) => {
        if (stepping) {
          Queue.offerUnsafe(openSteps, task);
          return () => {};
        }
        const handle = setImmediate(task);
        return () => clearImmediate(handle);
      });
      const open = yield* (
        pauseAt === "publication"
          ? openSession.pipe(
              Effect.provideService(Scheduler.Scheduler, stepScheduler),
              Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
            )
          : openSession
      ).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => continueOpen);
      if (pauseAt === "publication") {
        // Stop stepping at the first yield after release can see the runtime.
        while (!(yield* manager.isLive(providerSessionId))) {
          const step = yield* Queue.take(openSteps);
          yield* Effect.sync(step);
        }
        stepping = false;
      } else {
        yield* Deferred.await(attaching);
      }
      const release = yield* manager
        .release({ providerSessionId, reason: "manual_shutdown" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(closed);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(persistAttachment, undefined);
      yield* continueOpen;
      yield* Fiber.join(open);
      yield* Fiber.join(release);

      const thread = yield* projection.getThreadProjection(threadId);
      assert.equal(
        thread.providerSessions.find((session) => session.id === providerSessionId)?.status,
        "stopped",
      );
    }).pipe(Effect.provide(layer));
  }),
);
