import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type LaunchFenceHold,
  type OrchestrationV2DomainEvent,
  type ServerLifecycleStreamEvent,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Keybindings from "../keybindings.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandPolicy from "../orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSwitchService from "../orchestration-v2/ProviderSwitchService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FenceReleaseRecovery from "./FenceReleaseRecovery.ts";
import { LaunchFence, refuseLaunch } from "./LaunchFence.ts";

const record = {
  v: 1,
  account: "scratch",
  id: "update",
  operator: "operator",
  reason: "update in progress",
  closed_at: "2026-12-10T12:00:00Z",
  expires_at: "2026-12-10T13:00:00Z",
} as const;
const closed = { state: "closed", record } satisfies LaunchFenceHold;
const stale = { state: "stale", record } satisfies LaunchFenceHold;
const unreadable = {
  state: "unreadable",
  reason: "the file is not valid JSON",
} satisfies LaunchFenceHold;

const fixture = Effect.gen(function* () {
  const hold = yield* Ref.make<LaunchFenceHold | null>(null);
  const firstRead = yield* Deferred.make<void>();
  const activation = yield* Deferred.make<void>();
  const passes = yield* Ref.make(0);
  const fence = {
    enforced: false,
    read: Ref.get(hold).pipe(Effect.tap(() => Deferred.succeed(firstRead, undefined))),
  };
  const start = (initiallyHeld: boolean, recover = Ref.update(passes, (count) => count + 1)) =>
    FenceReleaseRecovery.start({ initiallyHeld, recover }).pipe(
      Effect.provideService(LaunchFence, fence),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
  return { hold, firstRead, activation, passes, fence, start };
});

it.effect("leaves recovery idle when the account has never had a fence record", () =>
  Effect.gen(function* () {
    const { firstRead, activation, passes, start } = yield* fixture;
    yield* start(false);
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);
    yield* TestClock.adjust("20 seconds");
    assert.equal(yield* Ref.get(passes), 0);
  }),
);

it.effect.each([closed, stale, unreadable])(
  "leaves recovery idle while a $state fence stays held",
  (held) =>
    Effect.gen(function* () {
      const { hold, firstRead, activation, passes, start } = yield* fixture;
      yield* Ref.set(hold, held);
      yield* start(true);
      yield* Deferred.succeed(activation, undefined);
      yield* Deferred.await(firstRead);
      yield* TestClock.adjust("20 seconds");
      assert.equal(yield* Ref.get(passes), 0);
    }),
);

it.effect("runs recovery once at each observed release on the five-second boundary", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, passes, start } = yield* fixture;
    yield* start(false);
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);
    yield* Ref.set(hold, closed);
    yield* TestClock.adjust("5 seconds");
    yield* Ref.set(hold, stale);
    yield* TestClock.adjust("5 seconds");
    yield* Ref.set(hold, unreadable);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Ref.get(passes), 0);

    yield* Ref.set(hold, null);
    yield* TestClock.adjust("4999 millis");
    assert.equal(yield* Ref.get(passes), 0);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* Ref.get(passes), 1);
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Ref.get(passes), 1);

    yield* Ref.set(hold, closed);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Ref.get(passes), 1);
    yield* Ref.set(hold, null);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Ref.get(passes), 2);
  }),
);

it.effect("recovers once when a launch is refused between two open samples", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, passes, fence, start } = yield* fixture;
    yield* start(false);
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);

    yield* Ref.set(hold, closed);
    const refusal = yield* refuseLaunch.pipe(
      Effect.provideService(LaunchFence, fence),
      Effect.flip,
    );
    assert.equal(refusal._tag, "LaunchFenceHeldError");
    yield* Ref.set(hold, null);

    yield* TestClock.adjust("4999 millis");
    assert.equal(yield* Ref.get(passes), 0);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* Ref.get(passes), 1);
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Ref.get(passes), 1);
  }),
);

it.effect("recovers a boot hold released before activation once the server activates", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, passes, start } = yield* fixture;
    const recovered = yield* Deferred.make<void>();
    yield* Ref.set(hold, closed);
    yield* start(
      true,
      Ref.update(passes, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(recovered, undefined)),
        Effect.asVoid,
      ),
    );
    yield* Ref.set(hold, null);
    yield* TestClock.adjust("10 seconds");
    assert.isFalse(yield* Deferred.isDone(firstRead));
    assert.equal(yield* Ref.get(passes), 0);
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(recovered);
    assert.equal(yield* Ref.get(passes), 1);
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Ref.get(passes), 1);
  }),
);

it.effect("allows only one release pass at a time", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, passes, start } = yield* fixture;
    const finishRecovery = yield* Deferred.make<void>();
    yield* Ref.set(hold, closed);
    yield* start(
      true,
      Ref.update(passes, (count) => count + 1).pipe(Effect.andThen(Deferred.await(finishRecovery))),
    );
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);
    yield* Ref.set(hold, null);
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Ref.get(passes), 1);
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Ref.get(passes), 1);
    yield* Deferred.succeed(finishRecovery, undefined);
  }),
);

const startupLayer = (
  activation: Deferred.Deferred<void>,
  ready: Deferred.Deferred<void>,
  processLossPasses: Ref.Ref<number>,
) => {
  const summary = {
    terminalizedRuns: 0,
    stoppedSessions: 0,
    closedRequests: 0,
    retiredEffects: 0,
    requeuedEffects: 0,
  };
  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    NodePath.layer,
    Layer.effect(
      ServerConfig.ServerConfig,
      ServerConfig.ServerConfig.pipe(
        Effect.map((config) => ({ ...config, mode: "desktop" as const, noBrowser: true })),
      ),
    ).pipe(
      Layer.provide(ServerConfig.layerTest("/scratch", { prefix: "t3-fence-startup-" })),
      Layer.provide(NodeServices.layer),
    ),
    Layer.mock(Keybindings.Keybindings)({ start: Effect.void }),
    Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
      pendingThreadCount: Effect.succeed(0),
      reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      importPendingTranscripts: Effect.succeed({
        importedThreadCount: 0,
        importedMessageCount: 0,
      }),
    }),
    Layer.mock(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)({
      recover: Ref.update(processLossPasses, (count) => count + 1).pipe(Effect.as(summary)),
      prepareForShutdown: Effect.void,
      reconcile: () => Effect.succeed(summary),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ shutdown: Effect.void }),
    Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ start: () => Effect.void }),
    Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
    Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
      publish: (event) =>
        (event.type === "ready" ? Deferred.succeed(ready, undefined) : Effect.void).pipe(
          Effect.as({ ...event, sequence: 1 } as ServerLifecycleStreamEvent),
        ),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      start: Effect.void,
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("scratch"),
        label: "Scratch",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      }),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
    Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
      managed: false,
      protocol: undefined,
      prepareTrial: () => Effect.undefined,
    }),
    Layer.mock(ProjectService.ProjectService)({
      snapshot: Effect.succeed({ projects: [], updatedAt: "2026-12-10T12:00:00Z" }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      countThreads: () => Effect.succeed(0),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(AnalyticsService.AnalyticsService)({
      record: () => Effect.succeed(false),
      recordOwners: () => Effect.void,
    }),
    Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(false) }),
    Layer.mock(HttpServer.HttpServer)({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    }),
  );
  return ServerRuntimeStartup.layerWithOptions({
    activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
  }).pipe(Layer.provideMerge(dependencies));
};

it.effect(
  "starts and serves reads with a held fence while delegated and steer recovery waits",
  () =>
    Effect.gen(function* () {
      const { hold, activation, fence } = yield* fixture;
      yield* Ref.set(hold, closed);
      const ready = yield* Deferred.make<void>();
      const recovered = yield* Deferred.make<void>();
      const processLossPasses = yield* Ref.make(0);
      const orchestrationPasses = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
        yield* Deferred.await(ready);
        const projects = yield* startup.awaitCommandReady.pipe(
          Effect.andThen((yield* ProjectStore.ProjectStoreV2).listShells()),
        );
        assert.deepEqual(projects, []);
        assert.equal(yield* Ref.get(orchestrationPasses), 0);
        assert.equal(yield* Ref.get(processLossPasses), 1);

        yield* Ref.set(hold, null);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(recovered);
        assert.equal(yield* Ref.get(orchestrationPasses), 1);
        assert.equal(yield* Ref.get(processLossPasses), 1);
      }).pipe(
        Effect.provide(
          startupLayer(activation, ready, processLossPasses).pipe(
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                recoverDelegatedTasks: Ref.update(orchestrationPasses, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(recovered, undefined)),
                  Effect.asVoid,
                ),
                resumeQueuedRuns: Effect.succeed(0),
              }),
            ),
          ),
        ),
        Effect.provideService(LaunchFence, fence),
        Effect.provideService(ServerActivation, Deferred.await(activation)),
      );
    }),
);

const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Recovery should enqueue work without opening a provider session"),
} satisfies ProviderAdapter.ProviderAdapterV2["Service"];
const layerRecovery = Layer.merge(Orchestrator.layer, ProviderRuntimeRecovery.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      EffectOutbox.layer,
      ProjectionStore.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      IdAllocator.layer,
      CommandReceiptStore.layerFromApplicationReceipts.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      CommandPolicy.layer,
      ThreadForkService.layer,
      ProviderAdapterRegistry.layerSingle(adapter),
      ProviderContinuationRequests.layer,
      ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      Layer.mock(CheckpointService.CheckpointServiceV2)({
        prepareRootRunScope: ({ threadId, runId, rootNodeId, providerThreadId, cwd, createdAt }) =>
          Effect.succeed({
            id: CheckpointScopeId.make(`scope:${runId}`),
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd,
            createdAt,
          }),
      }),
      Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      Layer.mock(ProviderSwitchService.ProviderSwitchServiceV2)({}),
      Layer.mock(RuntimePolicy.RuntimePolicyV2)({
        resolve: ({ thread }) =>
          Effect.succeed({
            cwd: "/scratch",
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          }),
      }),
    ),
  ),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const createThread = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("fence-release-project"),
      title: "Recovery thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

it.effect.each(["observed", "unobserved"] as const)(
  "starts a prepared run queued during an %s fence closure through the startup watcher",
  (closure) =>
    Effect.gen(function* () {
      const { hold, activation, fence } = yield* fixture;
      const ready = yield* Deferred.make<void>();
      const processLossPasses = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("prepared-behind-fence");
        yield* createThread(threadId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("prepare-prompt"),
          threadId,
          messageId: MessageId.make("prepare-prompt"),
          text: "Prepare this run",
          attachments: [],
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: {
              type: "existing_worktree",
              worktreePath: "/scratch",
              branch: "feature",
            },
          },
          createdBy: "user",
          creationSource: "web",
        });
        const runs = orchestrator
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map((projection) => projection.runs));
        const [run] = yield* runs;
        assert.isDefined(run);

        yield* Effect.gen(function* () {
          const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
          yield* startup.markHttpListening;
          yield* Deferred.await(ready);
          yield* TestClock.adjust("5 seconds");

          yield* Ref.set(hold, closed);
          yield* orchestrator.dispatch({
            type: "prepared-run.release",
            commandId: CommandId.make("preparation-complete"),
            threadId,
            runId: run.id,
          });
          if (closure === "observed") yield* TestClock.adjust("5 seconds");
          assert.equal((yield* runs)[0]?.status, "queued");
          const startId = CommandId.make(`command:system:start-queued:${run.id}`);
          assert.deepEqual(yield* outbox.listByCommandId(startId), []);

          yield* Ref.set(hold, null);
          yield* TestClock.adjust("5 seconds");
          assert.equal((yield* runs)[0]?.status, "starting");
          assert.deepEqual(
            (yield* outbox.listByCommandId(startId)).map(({ request }) => request),
            [{ type: "provider-turn.start", runId: run.id }],
          );
        }).pipe(Effect.provide(startupLayer(activation, ready, processLossPasses)));
      }).pipe(
        Effect.provide(layerRecovery),
        Effect.provideService(LaunchFence, fence),
        Effect.provideService(ServerActivation, Deferred.await(activation)),
      );
    }),
);

it.effect("offers an owed delegated completion only after the fence is released", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, start } = yield* fixture;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("delegated-parent");
    const runId = RunId.make("delegating-run");
    const providerThreadId = ProviderThreadId.make("delegated-parent-provider-thread");
    const taskId = NodeId.make("completed-task");
    const wakeMessageId = MessageId.make("deliver-task-completion");
    yield* createThread(threadId);
    yield* sink.write({
      events: [
        {
          id: EventId.make("delegated-parent-provider-thread"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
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
        {
          id: EventId.make("delegating-run"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("delegating-prompt"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
            },
          },
        },
      ],
    });
    yield* Ref.set(hold, closed);
    const recovered = yield* Deferred.make<void>();
    yield* start(
      true,
      orchestrator.recoverDelegatedTasks.pipe(
        Effect.tap(() => Deferred.succeed(recovered, undefined)),
      ),
    );
    const offered = yield* Ref.make<ProviderContinuationRequests.ProviderContinuationRequest[]>([]);
    yield* requests.take.pipe(
      Effect.flatMap((request) => Ref.update(offered, (all) => [...all, request])),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Ref.get(offered), []);

    yield* Ref.set(hold, null);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(recovered);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* Ref.get(offered), [
      {
        threadId,
        providerThreadId,
        driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: { parentRunId: runId, generation: 1, messageId: wakeMessageId },
      },
    ]);
  }).pipe(Effect.provide(layerRecovery)),
);

it.effect("requeues a persisted unread steer after release", () =>
  Effect.gen(function* () {
    const { hold, firstRead, activation, start } = yield* fixture;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("unread-steer-thread");
    const messageId = MessageId.make("unread-steer");
    yield* createThread(threadId);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("original-prompt"),
      threadId,
      messageId: MessageId.make("original-prompt"),
      text: "Original prompt",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    assert.isDefined(run);
    const runId = run.id;
    // Load the previous process's projection without replaying its live run-end reaction.
    yield* Effect.forEach(
      [
        {
          id: EventId.make("ended-before-reading"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", startedAt: now, completedAt: now },
        },
        {
          id: EventId.make("unread-steer-message"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text: "Remember the unread follow-up",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("unread-steer-item"),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: ids.derive.userTurnItem({ messageId }),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "pending",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: now,
            type: "user_message",
            inputIntent: "steer",
            messageId,
            createdBy: "user",
            creationSource: "web",
            text: "Remember the unread follow-up",
            attachments: [],
          },
        },
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
      (event) => projections.apply(event),
      { discard: true },
    );
    assert.deepEqual(yield* projections.getRecoveryThreadIds("unread-steers"), [threadId]);
    yield* Ref.set(hold, closed);
    const recovered = yield* Deferred.make<void>();
    yield* start(
      true,
      orchestrator.recoverDelegatedTasks.pipe(
        Effect.tap(() => Deferred.succeed(recovered, undefined)),
      ),
    );
    yield* Deferred.succeed(activation, undefined);
    yield* Deferred.await(firstRead);
    yield* TestClock.adjust("5 seconds");
    const followUps = orchestrator
      .getThreadProjection(threadId)
      .pipe(
        Effect.map((projection) =>
          projection.runs.filter((entry) => entry.userMessageId === messageId),
        ),
      );
    assert.deepEqual(yield* followUps, []);

    yield* Ref.set(hold, null);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(recovered);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(
      (yield* followUps).map((entry) => [entry.userMessageId, entry.status, entry.queueHeld]),
      [[messageId, "queued", true]],
    );
  }).pipe(Effect.provide(layerRecovery)),
);

it.effect(
  "reconciles an unstarted unattended run at boot, starts nothing while closed and leaves a durable start for release",
  () =>
    Effect.gen(function* () {
      const { hold, fence } = yield* fixture;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("unstarted-thread");
      const commandId = CommandId.make("unstarted-command");
      const messageId = MessageId.make("unstarted-message");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: "An agent asked for this before the old server stopped",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const [run] = projection.runs;
      assert.equal(run?.status, "starting");
      assert.equal(run?.startedAt, null);

      yield* Ref.set(hold, closed);
      yield* recovery.recover.pipe(Effect.provideService(LaunchFence, fence));
      const resendEffects = outbox.listByCommandId(
        CommandId.make(`command:restart-resend:${run!.id}`),
      );
      assert.deepEqual(
        (yield* resendEffects).map(({ status, request, attemptCount }) => [
          status,
          request,
          attemptCount,
        ]),
        [["pending", { type: "provider-turn.start", runId: run!.id }, 0]],
      );

      const starts = yield* Ref.make<EffectOutbox.OrchestrationEffectV2[]>([]);
      const drain = EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain()).pipe(
        Effect.provide(
          EffectWorker.layer.pipe(
            Layer.provide(Layer.succeed(LaunchFence, fence)),
            Layer.provide(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox)),
            Layer.provide(
              Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({
                execute: (effect) =>
                  effect.request.type === "provider-turn.start"
                    ? Ref.update(starts, (all) => [...all, effect])
                    : Effect.void,
              }),
            ),
          ),
        ),
      );
      yield* drain;
      assert.deepEqual(yield* Ref.get(starts), []);
      assert.equal((yield* resendEffects)[0]?.status, "pending");

      yield* Ref.set(hold, null);
      yield* TestClock.adjust("5 seconds");
      yield* drain;
      assert.deepEqual(
        (yield* Ref.get(starts)).map(({ threadId, request }) => [threadId, request]),
        [[threadId, { type: "provider-turn.start", runId: run!.id }]],
      );
    }).pipe(Effect.provide(layerRecovery)),
);
