import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { withCheckpointRestoreReservation } from "../workspace/workspaceLease.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

const makeRunExecutionLayer = (options: {
  readonly baseDir: string;
  readonly appContext?: Effect.Effect<
    ReadonlyArray<McpAppModelContext.McpAppModelContextEntry>,
    McpAppModelContext.McpAppModelContextError
  >;
  readonly onRealPath?: (target: string) => Effect.Effect<void>;
}) => {
  const layerNodeBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerFileSystem =
    options.onRealPath === undefined
      ? layerNodeBase
      : Layer.merge(
          layerNodeBase,
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (real) => ({
              ...real,
              realPath: (target) =>
                options.onRealPath!(target).pipe(Effect.andThen(real.realPath(target))),
            })),
          ).pipe(Layer.provide(layerNodeBase)),
        );

  const layerPlatform = Layer.mergeAll(
    ServerConfig.layerTest(options.baseDir, options.baseDir),
    ServerSettings.layerTest(),
    ManagedPolicy.layerTest(),
    ProviderInstanceRegistry.layerEmpty,
  ).pipe(Layer.provideMerge(layerFileSystem));

  const layerPersistence = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerPlatform));
  const layerEventInfra = RuntimeLayer.layerEventInfrastructure.pipe(
    Layer.provideMerge(layerPersistence),
  );
  const layerVcs = Layer.mergeAll(VcsDriverRegistry.layer, GitVcsDriver.layer).pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(VcsProjectConfig.layer),
    Layer.provideMerge(layerPlatform),
  );
  const layerCoreStores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    TaskFolderStore.layer,
    TurnItemPositionStore.layer,
    PreviewAgentActivity.layer,
  ).pipe(Layer.provideMerge(layerEventInfra));
  const layerStores = RuntimeLayer.layerEventSink.pipe(Layer.provideMerge(layerCoreStores));
  const layerWorkspace = Layer.mergeAll(
    WorkspaceRepositoryResolver.layer,
    WorkspaceFolders.layer,
    LayoutCommandApprovals.layer,
    CheckpointStore.layer,
  ).pipe(Layer.provideMerge(layerVcs), Layer.provideMerge(layerStores));
  const layerCheckpoints = CheckpointService.layer.pipe(Layer.provideMerge(layerWorkspace));
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(layerVcs),
    Layer.provideMerge(layerStores),
  );
  const layerMcpContext =
    options.appContext === undefined
      ? McpAppModelContext.layerEmpty.pipe(Layer.provide(layerPersistence))
      : Layer.succeed(
          McpAppModelContext.McpAppModelContext,
          McpAppModelContext.McpAppModelContext.of({
            set: () => Effect.void,
            forThread: () => options.appContext!,
          }),
        );

  return RunExecutionService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerPlatform,
        layerStores,
        layerCheckpoints,
        layerIngestor,
        layerMcpContext,
        DelegateLaunches.layer.pipe(Layer.provide(layerPlatform)),
        ThreadViewers.layer,
      ),
    ),
  );
};

const startStartupWithExtraRoot = Effect.fn("startStartupWithExtraRoot")(function* (input: {
  readonly key: string;
  readonly root: string;
  readonly onPrompt: () => void;
  readonly onSubscriptionClose: Effect.Effect<void>;
}) {
  const now = yield* DateTime.now;
  const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
  const threadId = ThreadId.make(`thread:${input.key}`);
  const runId = RunId.make(`run:${input.key}`);
  const attemptId = RunAttemptId.make(`attempt:${input.key}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.key}`);
  const providerSessionId = ProviderSessionId.make(`provider-session:${input.key}`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:${input.key}`);
  const rootNodeId = NodeId.make(`node:${input.key}`);
  const scopeId = CheckpointScopeId.make(`checkpoint-scope:${input.key}`);

  const appThread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make(`project:${input.key}`),
    title: "Repository restore cancellation",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const providerThread: OrchestrationV2ProviderThread = {
    id: providerThreadId,
    driver,
    providerInstanceId: instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message:${input.key}`),
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  const rootNode: OrchestrationV2ExecutionNode = {
    id: rootNodeId,
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId,
    kind: "root_turn",
    status: "running",
    countsForRun: true,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: scopeId,
    startedAt: now,
    completedAt: null,
  };

  const checkpointScope: OrchestrationV2CheckpointScope = {
    id: scopeId,
    threadId,
    runId,
    nodeId: rootNodeId,
    parentScopeId: null,
    providerThreadId,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: input.root,
    createdAt: now,
  };

  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId,
    providerInstanceId: instanceId,
    providerThreadId,
    providerTurnId,
    reason: "initial",
    status: "running",
    startedAt: now,
    completedAt: null,
  };

  const session: ProviderAdapter.ProviderAdapterSessionRuntime = {
    instanceId,
    driver,
    providerSessionId,
    providerSession: {
      id: providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.root,
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    events: Stream.never,
    subscribeEvents: () =>
      Effect.succeed({
        events: Stream.never,
        close: input.onSubscriptionClose,
      }),
    ensureThread: () => Effect.succeed(providerThread),
    resumeThread: () => Effect.succeed(providerThread),
    startTurn: () => Effect.sync(input.onPrompt),
    compactThread: () => Effect.sync(input.onPrompt),
    steerTurn: () => Effect.void,
    interruptTurn: () => Effect.void,
    respondToRuntimeRequest: () => Effect.void,
    readThreadSnapshot: () => Effect.die("unused"),
    rollbackThread: () => Effect.die("unused"),
    forkThread: () => Effect.die("unused"),
  };

  return yield* runExecution.startRootRun({
    commandId: CommandId.make(`command:${input.key}`),
    appThread,
    providerSessionId,
    session,
    run,
    rootNode,
    checkpointScope,
    providerThread,
    attempt,
    attemptId,
    providerTurnOrdinal: 1,
    shouldFinalizeRun: () => Effect.succeed(true),
    message: {
      messageId: MessageId.make(`message:${input.key}`),
      text: "start turn",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: input.root,
      workspaceFolders: { folders: [], extraRoots: [input.root] },
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    },
  });
});

it.effect(
  "cancels a startup waiting for a repository restore without prompting or leaking its subscription",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-run-restore-wait-" }),
      );
      const root = path.join(baseDir, "extra-root");
      yield* fileSystem.makeDirectory(root, { recursive: true });

      const restoreHeld = yield* Deferred.make<void>();
      const releaseRestore = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();

      const restore = yield* withCheckpointRestoreReservation(
        fileSystem,
        path,
        root,
        Deferred.succeed(restoreHeld, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreHeld);

      let prompted = false;
      const layer = makeRunExecutionLayer({
        baseDir,
        onRealPath: (target) =>
          target === root ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void,
      });

      const startup = yield* startStartupWithExtraRoot({
        key: "repository-startup-cancel",
        root,
        onPrompt: () => {
          prompted = true;
        },
        onSubscriptionClose: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.provide(layer), Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(waiting);
      assert.isFalse(prompted);
      yield* Fiber.interrupt(startup);
      yield* Deferred.await(closed);
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* withCheckpointRestoreReservation(fileSystem, path, root, Effect.void);
      assert.isFalse(prompted);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("releases a repository reservation when startup is cancelled after acquisition", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-run-reservation-cancel-" }),
    );
    const root = path.join(baseDir, "extra-root");
    yield* fileSystem.makeDirectory(root, { recursive: true });

    const contextRead = yield* Deferred.make<void>();
    const contextRelease = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    let prompted = false;

    const layer = makeRunExecutionLayer({
      baseDir,
      appContext: Deferred.succeed(contextRead, undefined).pipe(
        Effect.andThen(Deferred.await(contextRelease)),
        Effect.as([]),
      ),
    });

    const startup = yield* startStartupWithExtraRoot({
      key: "repository-startup-context-cancel",
      root,
      onPrompt: () => {
        prompted = true;
      },
      onSubscriptionClose: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
    }).pipe(Effect.provide(layer), Effect.forkChild({ startImmediately: true }));

    yield* Deferred.await(contextRead);
    assert.isFalse(prompted);
    yield* Fiber.interrupt(startup);
    assert.isTrue(yield* Deferred.isDone(closed));
    yield* withCheckpointRestoreReservation(fileSystem, path, root, Effect.void);
    assert.isFalse(prompted);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
