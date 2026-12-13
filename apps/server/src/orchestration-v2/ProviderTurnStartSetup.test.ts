import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { makeLayerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const makeCapabilities = (
  providerCanRollbackConversation = true,
): OrchestrationV2ProviderCapabilities => ({
  ...CodexProviderCapabilitiesV2,
  checkpointing: {
    ...CodexProviderCapabilitiesV2.checkpointing,
    providerCanRollbackConversation,
  },
});

const makeRealRestoreLayer = (baseDir: string, customFs?: FileSystem.FileSystem) => {
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTaskFolders = TaskFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(TaskFolderStore.layer, LayoutCommandApprovals.layer)),
    Layer.provide(ManagedPolicy.layerTest()),
  );
  const layerConfig = ServerConfig.layerTest(baseDir, baseDir).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerRestore =
    customFs === undefined
      ? WorktreeRestore.layerThreadWorktreeRestore.pipe(Layer.provideMerge(layerConfig))
      : WorktreeRestore.layerThreadWorktreeRestore.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, customFs)),
          Layer.provideMerge(layerConfig),
        );
  return layerRestore.pipe(
    Layer.provide(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
    Layer.provide(layerTaskFolders),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provideMerge(makeLayerRealGit(true)),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
};

const setupRestoreContext = Effect.fn("ProviderTurnStartSetup.setupRestoreContext")(function* (
  options: {
    readonly failClearOnce?: boolean;
    readonly providerCanRollbackConversation?: boolean;
    readonly withWorktree?: boolean;
    readonly corruptPendingFile?: boolean;
    readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-setup-" }),
  );
  const stateDir = path.join(baseDir, "userdata");
  const worktreesDir = path.join(baseDir, "worktrees");
  const workspaceRoot = path.join(baseDir, "project");
  const worktreePath = path.join(worktreesDir, "project", "restore");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.makeDirectory(workspaceRoot, { recursive: true });
  if (options.withWorktree !== false) {
    yield* fs.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
  }
  const pendingFile = path.join(stateDir, "recreated-worktree-setup.json");
  if (options.corruptPendingFile) {
    yield* fs.writeFileString(pendingFile, "{bad");
  }

  const projectId = ProjectId.make("project-setup-test");
  let clearAttempts = 0;
  const restoreFs = FileSystem.FileSystem.of({
    ...fs,
    remove: (target, removeOptions) => {
      if (options.failClearOnce && target === pendingFile && clearAttempts === 0) {
        clearAttempts += 1;
        return Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: target,
          }),
        );
      }
      return fs.remove(target, removeOptions);
    },
  });

  const restoreRuntime = yield* Layer.build(makeRealRestoreLayer(baseDir, restoreFs));
  const restoreProjects = yield* ProjectStore.ProjectStoreV2.use(Effect.succeed).pipe(
    Effect.provide(restoreRuntime),
  );
  const realRestore = yield* WorktreeRestore.ThreadWorktreeRestore.use(Effect.succeed).pipe(
    Effect.provide(restoreRuntime),
  );
  const at = "2026-03-24T00:00:00.000Z";
  yield* restoreProjects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make(`project:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Setup Project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

  const takeCalls: Array<{
    readonly threadId: ThreadId;
    readonly action: string | undefined;
  }> = [];
  const openCalls: Array<ProviderAdapter.ProviderAdapterV2OpenSessionInput> = [];
  const ensureCalls: Array<ProviderAdapter.ProviderAdapterV2EnsureThreadInput> = [];
  const startTurnCalls: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];

  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const capabilities = makeCapabilities(options.providerCanRollbackConversation ?? true);
  let ensureSeq = 0;
  let turnSeq = 0;
  let currentSessionQueue:
    | Queue.Queue<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >
    | undefined;
  let lastTurnMeta:
    | {
        readonly providerThreadId: ProviderThreadId;
        readonly providerTurnId: ProviderTurnId;
        readonly runOrdinal: number;
        readonly attemptId: OrchestrationV2RunAttempt["id"];
      }
    | undefined;

  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: Effect.fn("TestAdapter.openSession")(function* (input) {
      openCalls.push(input);
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      currentSessionQueue = events;
      return {
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? workspaceRoot,
          model: input.modelSelection.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: (ensureInput) => {
          ensureCalls.push(ensureInput);
          const nativeId = `native:codex:${++ensureSeq}`;
          const existing = ensureInput.existingProviderThread;
          return Effect.succeed(
            existing !== undefined
              ? {
                  ...existing,
                  nativeThreadRef: { driver, nativeId, strength: "strong" as const },
                }
              : ({
                  id: ProviderThreadId.make(`provider-thread:${ensureInput.threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: ensureInput.threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId, strength: "strong" as const },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                } satisfies OrchestrationV2ProviderThread),
          );
        },
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) =>
          Effect.gen(function* () {
            startTurnCalls.push(turn);
            const providerTurnId = ProviderTurnId.make(`provider-turn:${++turnSeq}`);
            lastTurnMeta = {
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              attemptId: turn.attemptId,
            };
            const startedAt = yield* DateTime.now;
            if (currentSessionQueue !== undefined) {
              yield* Queue.offer(currentSessionQueue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native-turn:${turnSeq}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              });
            }
          }),
        compactThread: () => Effect.void,
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        stopSubagent: () => Effect.die("stopSubagent is not used in ProviderTurnStartSetup tests"),
        unloadThread: () => Effect.void,
        readThreadSnapshot: () =>
          Effect.die("readThreadSnapshot is not used in ProviderTurnStartSetup tests"),
        rollbackThread: ({ providerThread }) =>
          Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
        forkThread: () => Effect.die("forkThread is not used in ProviderTurnStartSetup tests"),
      };
    }),
  };

  const layerDatabase = SqlitePersistence.layerMemory;
  const harnessRuntime = yield* Layer.build(
    Layer.merge(
      layerDatabase,
      ProviderReplayHarness.layerWithRegistry(
        { name: "setup-tests" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          settings: {
            providerInstances: { [instanceId]: { driver, enabled: true } },
          },
          worktreeSetup: {
            takeRecreated: (threadId, action) => {
              takeCalls.push({ threadId, action: action?.action });
              return realRestore.takeRecreated(threadId, action);
            },
            ...(options.runSetup === undefined ? {} : { run: options.runSetup }),
          },
        },
      ),
    ),
  );

  const orchestrator = yield* Orchestrator.OrchestratorV2.use(Effect.succeed).pipe(
    Effect.provide(harnessRuntime),
  );
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2.use(Effect.succeed).pipe(
    Effect.provide(harnessRuntime),
  );
  const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
    Effect.succeed,
  ).pipe(Effect.provide(harnessRuntime));
  const eventSink = yield* EventSink.EventSinkV2.use(Effect.succeed).pipe(
    Effect.provide(harnessRuntime),
  );

  const recorded: Array<EventSink.EventSinkV2["Service"] extends never ? never : unknown> = [];
  let recordedSignal = Deferred.makeUnsafe<void>();
  const seenEvents: Array<{
    readonly sequence: number;
    readonly type: string;
    readonly threadId: ThreadId;
    readonly status?: string;
  }> = [];
  yield* eventSink.stream({ afterSequence: 0 }).pipe(
    Stream.runForEach((stored) =>
      Effect.sync(() => {
        recorded.push(stored);
        seenEvents.push({
          sequence: stored.sequence,
          type: stored.event.type,
          threadId: stored.event.threadId,
          ...(stored.event.type === "run.updated" ? { status: stored.event.payload.status } : {}),
        });
        Deferred.doneUnsafe(recordedSignal, Exit.void);
        recordedSignal = Deferred.makeUnsafe<void>();
      }),
    ),
    Effect.orDie,
    Effect.forkScoped,
  );

  const awaitRunStatus = Effect.fn("Setup.awaitRunStatus")(function* (
    afterSequence: number,
    threadId: ThreadId,
    status: string,
  ) {
    while (
      !seenEvents.some(
        (event) =>
          event.sequence > afterSequence &&
          event.type === "run.updated" &&
          event.threadId === threadId &&
          event.status === status,
      )
    ) {
      yield* Deferred.await(recordedSignal);
    }
  });

  let cmdSeq = 0;
  let msgSeq = 0;
  const modelSelection = { instanceId, model: "gpt-5.4" };

  const createThread = (threadId: ThreadId, worktree = options.withWorktree !== false) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`cmd:${++cmdSeq}`),
      threadId,
      projectId,
      title: "Setup Thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: worktree ? "feature/restore" : null,
      worktreePath: worktree ? worktreePath : null,
      createdBy: "user",
      creationSource: "web",
    });

  const send = (threadId: ThreadId, text: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:${++cmdSeq}`),
      threadId,
      messageId: MessageId.make(`msg:${++msgSeq}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

  const emitTurnCompleted = (threadId: ThreadId, assistantText?: string) =>
    Effect.gen(function* () {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs.at(-1)!;
      const meta = lastTurnMeta!;
      const now = yield* DateTime.now;
      if (currentSessionQueue === undefined) return;
      const afterSequence = yield* eventSink.latestSequence();
      if (assistantText !== undefined) {
        const messageId = MessageId.make(`assistant:${++msgSeq}`);
        yield* Queue.offer(currentSessionQueue, {
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: `item:${messageId}` as never,
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId!,
            providerThreadId: meta.providerThreadId,
            providerTurnId: meta.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100 + 1,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId,
            text: assistantText,
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* Queue.offer(currentSessionQueue, {
        type: "turn.terminal",
        driver,
        providerThreadId: meta.providerThreadId,
        providerTurnId: meta.providerTurnId,
        runOrdinal: meta.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* awaitRunStatus(afterSequence, threadId, "completed");
      yield* drainAll;
    });

  const drainAll = Effect.gen(function* () {
    let total = 0;
    for (;;) {
      const processed = yield* worker.drain();
      total += processed;
      if (processed === 0) break;
    }
    return total;
  });

  return {
    baseDir,
    worktreePath,
    projectId,
    realRestore,
    orchestrator,
    worker,
    recovery,
    createThread,
    send,
    emitTurnCompleted,
    drainAll,
    takeCalls,
    openCalls,
    ensureCalls,
    startTurnCalls,
    closeSession: () =>
      currentSessionQueue === undefined ? Effect.void : Queue.end(currentSessionQueue),
  };
});

describe("ProviderTurnStartSetup & Recovery", () => {
  it.effect.each([{ async: false }, { async: true }])(
    "does not repeat setup after interruption while the result is unknown (async=$async)",
    ({ async: isAsync }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const neverReady = yield* Deferred.make<boolean>();
        const neverFinish =
          yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
        let setupCalls = 0;

        const ctx = yield* setupRestoreContext({
          runSetup: ({ worktreePath }) => {
            setupCalls += 1;
            return Deferred.succeed(setupEntered, undefined).pipe(
              Effect.as({
                status: "started" as const,
                scriptId: "setup",
                scriptName: "Setup",
                scriptCommand: "setup",
                terminalId: "setup-restart-test",
                cwd: worktreePath,
                async: isAsync,
                commandWritten: Deferred.await(neverReady),
                completion: Deferred.await(neverFinish),
              }),
            );
          },
        });

        const threadId = ThreadId.make("thread-interrupted-setup");
        yield* ctx.createThread(threadId);
        yield* ctx.realRestore.takeRecreated(threadId, {
          action: "record",
          projectId: ctx.projectId,
          worktreePath: ctx.worktreePath,
        });
        yield* ctx.send(threadId, "Continue");

        const running = yield* ctx.worker
          .runOnce()
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(setupEntered);
        yield* Fiber.interrupt(running);
        assert.lengthOf(ctx.openCalls, 0);

        yield* ctx.recovery.reconcile("startup");
        yield* ctx.send(threadId, "Retry after restart");
        yield* ctx.drainAll;

        assert.equal(setupCalls, 1);
        assert.lengthOf(ctx.openCalls, 0);
        const projection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs.at(-1)?.status, "failed");
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "fails the current start attempt once when async setup commandWritten resolves false and retains pending setup for the next user start",
    () =>
      Effect.gen(function* () {
        let shouldWrite = false;
        let setupCalls = 0;
        const ctx = yield* setupRestoreContext({
          runSetup: ({ worktreePath }) => {
            setupCalls += 1;
            return Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup-unwritten",
              cwd: worktreePath,
              async: true,
              commandWritten: Effect.succeed(shouldWrite),
              completion: Effect.succeed({ exitCode: shouldWrite ? 0 : null, durationMs: 0 }),
            });
          },
        });

        const threadId = ThreadId.make("thread-unwritten-setup");
        yield* ctx.createThread(threadId);
        yield* ctx.realRestore.takeRecreated(threadId, {
          action: "record",
          projectId: ctx.projectId,
          worktreePath: ctx.worktreePath,
        });

        yield* ctx.send(threadId, "Continue");
        yield* ctx.drainAll;
        assert.equal(setupCalls, 1);
        assert.lengthOf(ctx.openCalls, 0);
        const firstProjection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.equal(firstProjection.runs.at(-1)?.status, "failed");
        const firstError = firstProjection.turnItems.findLast((item) => item.type === "error");
        assert.equal(firstError?.title, "Couldn't set up restored workspace");
        assert.equal(
          firstError?.failure?.message,
          `Could not write setup command to terminal in '${ctx.worktreePath}'.`,
        );

        // Pending setup was retained, so a subsequent explicit start runs setup again, clears it, and opens provider.
        shouldWrite = true;
        yield* ctx.send(threadId, "Retry setup");
        yield* ctx.drainAll;
        assert.equal(setupCalls, 2);
        assert.lengthOf(ctx.openCalls, 1);
        assert.lengthOf(ctx.startTurnCalls, 1);
        assert.equal(
          (yield* ctx.orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "running",
        );

        yield* ctx.emitTurnCompleted(threadId);
        yield* ctx.send(threadId, "Follow-up");
        yield* ctx.drainAll;
        assert.equal(setupCalls, 2);
        assert.lengthOf(ctx.startTurnCalls, 2);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "does not automatically retry a synchronous setup script that already ran and exited nonzero under EffectWorker",
    () =>
      Effect.gen(function* () {
        let setupCalls = 0;
        const ctx = yield* setupRestoreContext({
          runSetup: ({ worktreePath }) => {
            setupCalls += 1;
            return Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup-sync-fail",
              cwd: worktreePath,
              async: false,
              commandWritten: Effect.succeed(true),
              completion: Effect.succeed({ exitCode: 2, durationMs: 0 }),
            });
          },
        });

        const threadId = ThreadId.make("thread-sync-setup-once");
        yield* ctx.createThread(threadId);
        yield* ctx.realRestore.takeRecreated(threadId, {
          action: "record",
          projectId: ctx.projectId,
          worktreePath: ctx.worktreePath,
        });

        yield* ctx.send(threadId, "Continue");
        assert.equal(yield* ctx.worker.drain(), 1);
        yield* TestClock.adjust("1 second");
        assert.equal(yield* ctx.worker.drain(), 0);

        assert.equal(setupCalls, 1);
        assert.lengthOf(ctx.openCalls, 0);
        const projection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs.at(-1)?.status, "failed");
        const error = projection.turnItems.findLast((item) => item.type === "error");
        assert.equal(error?.title, "Couldn't set up restored workspace");
        assert.equal(
          error?.failure?.message,
          `Setup script exited with 2 in '${ctx.worktreePath}'.`,
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "automatically retries pre-execution setup operation errors under EffectWorker before running the script",
    () =>
      Effect.gen(function* () {
        let setupCalls = 0;
        const ctx = yield* setupRestoreContext({
          runSetup: ({ worktreePath }) => {
            setupCalls += 1;
            if (setupCalls === 1) {
              return Effect.fail(
                new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                  threadId: "thread-pre-setup-retry",
                  worktreePath,
                  operation: "readSettings",
                  cause: "transient read failure",
                }),
              );
            }
            return Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup-pre-retry",
              cwd: worktreePath,
              async: false,
              commandWritten: Effect.succeed(true),
              completion: Effect.succeed({ exitCode: 0, durationMs: 0 }),
            });
          },
        });

        const threadId = ThreadId.make("thread-pre-setup-retry");
        yield* ctx.createThread(threadId);
        yield* ctx.realRestore.takeRecreated(threadId, {
          action: "record",
          projectId: ctx.projectId,
          worktreePath: ctx.worktreePath,
        });

        yield* ctx.send(threadId, "Continue");
        assert.equal(yield* ctx.worker.drain(), 1);
        assert.equal(
          (yield* ctx.orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "starting",
        );

        yield* TestClock.adjust("100 millis");
        assert.equal(yield* ctx.worker.drain(), 1);
        assert.equal(setupCalls, 2);
        assert.lengthOf(ctx.openCalls, 1);
        assert.lengthOf(ctx.startTurnCalls, 1);
        assert.equal(
          (yield* ctx.orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
          "running",
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "does not re-run a succeeded setup script under EffectWorker when clearing pending setup fails",
    () =>
      Effect.gen(function* () {
        let setupCalls = 0;
        const ctx = yield* setupRestoreContext({
          failClearOnce: true,
          runSetup: ({ worktreePath }) => {
            setupCalls += 1;
            return Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup-clear-fail",
              cwd: worktreePath,
              async: false,
              commandWritten: Effect.succeed(true),
              completion: Effect.succeed({ exitCode: 0, durationMs: 0 }),
            });
          },
        });

        const threadId = ThreadId.make("thread-clear-fail-once");
        yield* ctx.createThread(threadId);
        yield* ctx.realRestore.takeRecreated(threadId, {
          action: "record",
          projectId: ctx.projectId,
          worktreePath: ctx.worktreePath,
        });

        yield* ctx.send(threadId, "Continue");
        assert.equal(yield* ctx.worker.drain(), 1);
        assert.equal(setupCalls, 1);
        assert.lengthOf(ctx.openCalls, 0);
        const firstProjection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.equal(firstProjection.runs.at(-1)?.status, "failed");
        assert.equal(
          firstProjection.turnItems.findLast((item) => item.type === "error")?.title,
          "Couldn't set up restored workspace",
        );

        yield* ctx.send(threadId, "Retry after fixing disk");
        yield* ctx.drainAll;

        assert.equal(setupCalls, 1);
        assert.lengthOf(ctx.openCalls, 1);
        assert.lengthOf(ctx.startTurnCalls, 1);
        const prompt = ctx.startTurnCalls[0]?.message.text ?? "";
        assert.include(prompt, "Continue");
        assert.include(prompt, "Retry after fixing disk");
        const finalProjection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          finalProjection.runs.map((run) => run.status),
          ["failed", "running"],
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("does not read recreated-worktree setup state for threads without a worktree", () =>
    Effect.gen(function* () {
      const ctx = yield* setupRestoreContext({
        withWorktree: false,
        corruptPendingFile: true,
      });

      const peekError = yield* Effect.flip(
        ctx.realRestore.takeRecreated(ThreadId.make("any"), { action: "peek" }),
      );
      assert.equal(peekError._tag, "WorktreeRecreateError");

      const threadId = ThreadId.make("thread-no-worktree");
      yield* ctx.createThread(threadId, false);
      yield* ctx.send(threadId, "Continue");
      yield* ctx.drainAll;

      assert.lengthOf(ctx.takeCalls, 0);
      assert.lengthOf(ctx.openCalls, 1);
      assert.lengthOf(ctx.startTurnCalls, 1);
      assert.equal(
        (yield* ctx.orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
        "running",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "replays kept history after a non-truncating rollback without spawning a second native session",
    () =>
      Effect.gen(function* () {
        const ctx = yield* setupRestoreContext({
          withWorktree: false,
          providerCanRollbackConversation: false,
        });

        const threadId = ThreadId.make("thread-non-truncating-rollback");
        yield* ctx.createThread(threadId, false);

        yield* ctx.send(threadId, "KEPT_PROMPT");
        yield* ctx.drainAll;
        yield* ctx.emitTurnCompleted(threadId, "KEPT_HISTORY");

        yield* ctx.send(threadId, "ROLLED_BACK_PROMPT");
        yield* ctx.drainAll;
        yield* ctx.emitTurnCompleted(threadId, "ROLLED_BACK_HISTORY");

        // Close the live session so rollback performs a cold reset (nativeThreadRef = null).
        yield* ctx.closeSession();
        yield* Effect.yieldNow;

        const beforeRollback = yield* ctx.orchestrator.getThreadProjection(threadId);
        const keptCheckpoint = beforeRollback.checkpoints.find(
          (candidate) => candidate.ordinalWithinScope === 1,
        )!;
        yield* ctx.orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("cmd:rollback"),
          threadId,
          scopeId: keptCheckpoint.scopeId,
          checkpointId: keptCheckpoint.id,
          restoreFiles: false,
        });
        yield* ctx.drainAll;

        const ensuresBeforeResume = ctx.ensureCalls.length;
        yield* ctx.send(threadId, "Continue");
        yield* ctx.drainAll;

        const ensuresAfterRollback = ctx.ensureCalls.slice(ensuresBeforeResume);
        assert.lengthOf(ensuresAfterRollback, 1);
        assert.isUndefined(ensuresAfterRollback[0]?.forceNewNativeThread);
        assert.lengthOf(ctx.startTurnCalls, 3);

        const resumedPrompt = ctx.startTurnCalls[2]?.message.text ?? "";
        assert.include(resumedPrompt, "KEPT_HISTORY");
        assert.include(resumedPrompt, "Continue");
        assert.notInclude(resumedPrompt, "ROLLED_BACK_HISTORY");

        const projection = yield* ctx.orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.providerThreads, 1);
        assert.lengthOf(projection.contextHandoffs, 1);
        assert.equal(projection.contextHandoffs[0]?.strategy, "full_thread_summary");
        assert.equal(projection.contextHandoffs[0]?.delivery?.status, "inline");
        assert.deepEqual(
          projection.runs.map((run) => run.status),
          ["completed", "rolled_back", "running"],
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
