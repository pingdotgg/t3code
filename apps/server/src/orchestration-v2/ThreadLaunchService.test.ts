import * as DocumentText from "../provider/DocumentText.ts";
import * as WorkspaceProvisioner from "../workspace/WorkspaceProvisioner.ts";
import { workspaceFixture } from "./testkit/workspaceFixtures.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ChatAttachment,
  CommandId,
  EventId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GitCommandError,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RuntimeRequestId,
  OrchestrationV2ThreadProjectionJson,
  ScheduledTaskId,
  TextGenerationError,
  TaskFolderError,
  type ServerProvider,
  type ThreadWorkspaceRevision,
  ThreadId,
  RunId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

interface HarnessOptions {
  readonly workspace?: ThreadWorkspaceRevision;
  readonly prepareWorkspace?: WorkspaceProvisioner.WorkspaceProvisioner["Service"]["prepare"];
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerExternalServices = Layer.mergeAll(
    options.workspace === undefined
      ? Layer.empty
      : Layer.mock(WorkspaceProvisioner.WorkspaceProvisioner)({
          prepare:
            options.prepareWorkspace ??
            (() =>
              Effect.succeed({
                workspace: options.workspace!,
                completion: Effect.void,
                cancel: Effect.void,
              })),
        }),
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      inspectFolders: () => Effect.die("unused"),
      importFolders: () => Effect.die("unused"),
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      currentBranch: (cwd) =>
        Effect.succeed(
          options.workspace?.bindings.find((binding) => binding.executionPath === cwd)
            ?.launchBranch ??
            createWorktree.mock.calls.at(-1)?.[0].newRefName ??
            null,
        ),
      invalidateLocalStatus: () => Effect.void,
      prepareTaskBranch: () => Effect.succeed({ branch: null, created: false }),
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      resolveCommit: () => Effect.succeed({ commitSha: "parent-head-sha" }),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      pruneWorktrees: () => Effect.void,
      localStatus: () => Effect.succeed({ refName: null } as never),
      resolveRemoteTrackingCommit: () => Effect.succeed({ commitSha: "remote-main-sha" } as never),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({
        plan: () => Effect.succeed(null),
        find: () => Effect.succeed(null),
      }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternalServices,
        layerLaunchThreads,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        layerReceipts,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = Layer.fresh(ThreadTitleRegeneration.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ).pipe(Layer.provideMerge(NodeCrypto.layer)),
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

const forkSideChat = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sourceThreadId: ThreadId,
  suffix: string,
) => {
  const targetThreadId = ThreadId.make(`thread:side-chat:${suffix}`);
  return threads
    .dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`fork:side-chat:${suffix}`),
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.as(targetThreadId));
};

it.effect.each(
  [false, true].flatMap((fails) => [false, true].map((withMessage) => ({ fails, withMessage }))),
)(
  "continues a side chat without rebinding its shared checkout (checkout fails: $fails, initial message: $withMessage)",
  ({ fails, withMessage }) =>
    Effect.gen(function* () {
      const checkoutEntered = yield* Deferred.make<void>();
      const allowCheckout = yield* Deferred.make<void>();
      const harness = makeHarness({
        createWorktree: (input, options) =>
          Deferred.succeed(checkoutEntered, undefined).pipe(
            Effect.tap(() => Effect.sync(() => assert.isTrue(options?.childWorktree))),
            Effect.andThen(Deferred.await(allowCheckout)),
            Effect.andThen(
              fails
                ? Effect.fail(
                    new GitCommandError({
                      operation: "GitManager.createWorktree",
                      command: "git worktree add",
                      cwd: "/repo",
                      detail: "Checkout refused.",
                    }),
                  )
                : Effect.succeed({
                    worktree: {
                      path: "/repo-worktrees/feature",
                      refName: input.newRefName,
                      headSha: "abc",
                    },
                  } as never),
            ),
          ),
      });
      return yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* launches.launch({
          ...launchInput({ command: "parent", thread: "parent" }),
          interactionMode: "plan",
        });
        const sideChatId = ThreadId.make("side-chat");
        yield* threads.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("side-chat"),
          sourceThreadId: parent.threadId,
          targetThreadId: sideChatId,
          sideChat: true,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
        const runId = RunId.make("side-chat-run");
        const providerThreadId = ProviderThreadId.make("side-chat-provider-thread");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("side-chat-provider-thread"),
              threadId: sideChatId,
              type: "provider-thread.updated",
              occurredAt: now,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: modelSelection.instanceId,
                providerSessionId: null,
                appThreadId: sideChatId,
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
              id: EventId.make("side-chat-run"),
              threadId: sideChatId,
              type: "run.created",
              occurredAt: now,
              payload: {
                id: runId,
                threadId: sideChatId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make("question"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                queuePosition: null,
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const request = {
          ...launchInput({
            command: "continue-side-chat",
            thread: "isolated",
            workspace: { type: "worktree", baseRef: "feature/parent", startFromOrigin: false },
            ...(withMessage ? { message: "Implement the side chat plan" } : {}),
          }),
          forkFrom: { threadId: sideChatId, runId },
        };
        const pending = yield* launches.launch(request).pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(checkoutEntered);
        const preparing = yield* threads.getThreadProjection(ThreadId.make("isolated"));
        assert.isNull(preparing.thread.worktreePath);
        assert.equal(preparing.runs[0]?.status, withMessage ? "preparing" : undefined);
        assert.isEmpty(preparing.checkpointScopes);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.isEmpty(
          yield* outbox.listByCommandId(CommandId.make("continue-side-chat:initial-message")),
        );
        yield* Deferred.succeed(allowCheckout, undefined);
        const launched = yield* Fiber.join(pending);
        if (fails) {
          assert.isTrue(Result.isFailure(launched));
          if (Result.isFailure(launched)) {
            assert.equal(launched.failure._tag, "ThreadLaunchError");
            if (launched.failure._tag === "ThreadLaunchError") {
              assert.equal(launched.failure.operation, "provision-worktree");
            }
          }
          const failed = yield* threads.getThreadProjection(ThreadId.make("isolated"));
          assert.equal(failed.runs[0]?.status, withMessage ? "failed" : undefined);
          assert.equal(failed.thread.deletedAt !== null, !withMessage);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make("continue-side-chat:release")),
          );
          const source = yield* threads.getThreadProjection(sideChatId);
          assert.isTrue(source.thread.lineage.sideChat);
          assert.isNull(source.thread.worktreePath);
          return;
        }
        assert.isTrue(Result.isSuccess(launched));
        if (Result.isFailure(launched)) return;
        const result = launched.success;
        assert.equal(result.projection.thread.interactionMode, "default");
        yield* threads.streamStoredEventsFrom({ threadId: result.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.metadata-updated" &&
              stored.event.payload.worktreePath !== undefined,
          ),
          Stream.runHead,
        );
        if (withMessage) {
          yield* threads.streamStoredEventsFrom({ threadId: result.threadId }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "starting",
            ),
            Stream.runHead,
          );
          const ready = yield* threads.getThreadProjection(result.threadId);
          assert.equal(ready.checkpointScopes[0]?.cwd, "/repo-worktrees/feature");
          const released = yield* outbox.listByCommandId(
            CommandId.make("continue-side-chat:release"),
          );
          assert.equal(
            released.filter((effect) => effect.request.type === "provider-turn.start").length,
            1,
          );
        }
        const isolated = yield* threads.getThreadProjection(result.threadId);
        const source = yield* threads.getThreadProjection(sideChatId);
        assert.isTrue(source.thread.lineage.sideChat);
        assert.isNull(source.thread.worktreePath);
        assert.isUndefined(isolated.thread.lineage.sideChat);
        assert.equal(isolated.thread.worktreePath, "/repo-worktrees/feature");
        assert.deepEqual(isolated.thread.forkedFrom, { type: "run", threadId: sideChatId, runId });
        const retry = yield* launches.launch(request);
        assert.isTrue(retry.resumed);
        assert.equal(retry.threadId, result.threadId);
        assert.equal(harness.createWorktree.mock.calls.length, 1);
        const invalid = yield* launches
          .launch({
            ...request,
            commandId: CommandId.make("invalid"),
            threadId: ThreadId.make("invalid"),
            workspaceStrategy: { type: "root" },
          })
          .pipe(Effect.flip);
        assert.equal(invalid._tag, "ThreadLaunchError");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([false, true])(
  "forks a regular thread into a new isolated worktree carrying uncommitted changes (task folder: %s)",
  (tracked) => {
    const layerFolders: Layer.Layer<TaskFolders.TaskFolders> = Layer.mock(TaskFolders.TaskFolders)({
      plan: () =>
        Effect.succeed({
          projectId,
          projectRoot: "/repo",
          projectIsRepository: true,
          anchor: "/repo",
          repositories: [],
          trackedRepositories: [],
          laysOutFolder: false,
        }),
      create: (input) =>
        Effect.gen(function* () {
          const created = yield* harness
            .createWorktree(
              {
                cwd: input.plan.projectRoot,
                refName: input.projectStart.refName,
                newRefName: input.branch,
                baseRefName: input.projectStart.baseRefName,
                path: null,
              },
              {
                projectId: input.plan.projectId,
                ...(input.carryChangesFromCwd === undefined
                  ? {}
                  : { carryChangesFromCwd: input.carryChangesFromCwd }),
                ...(input.childWorktree === undefined
                  ? {}
                  : { childWorktree: input.childWorktree }),
              },
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new TaskFolderError({ operation: "create", detail: cause.detail, cause }),
              ),
            );
          return {
            taskFolder: {
              root: created.worktree.path,
              projectPath: created.worktree.path,
              projectId,
              projectRoot: "/repo",
              projectIsWorktree: true,
              anchor: "/repo",
              repositories: [],
            },
            branch: input.branch,
            laidOutByProject: false,
            repositoriesStartedFromOrigin: false,
            skippedRepositories: [],
          };
        }),
    });
    const harness = makeHarness({
      ...(tracked ? { taskFolders: layerFolders } : {}),
      hasCommit: () => Effect.succeed(true),
      git: { currentBranch: () => Effect.succeed("feature/renamed-parent") },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* launches.launch(
        launchInput({
          command: "parent-worktree",
          thread: "parent-worktree",
          workspace: { type: "existing_worktree", worktreePath: "/repo-worktrees/parent" },
        }),
      );
      const runId = RunId.make("parent-run-1");
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("parent-run-1"),
            threadId: parent.threadId,
            type: "run.created",
            occurredAt: now,
            payload: {
              id: runId,
              threadId: parent.threadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("parent-msg-1"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      const forked = yield* launches.launch({
        ...launchInput({
          command: "fork-to-worktree",
          thread: "forked-worktree",
          workspace: {
            type: "worktree",
            baseRef: "HEAD",
            startFromOrigin: false,
          },
        }),
        forkFrom: { threadId: parent.threadId, runId, carryChanges: true },
        modelSelection: { ...modelSelection, model: "gpt-5.4" },
        runtimeMode: "approval-required",
      });
      assert.equal(forked.projection.thread.worktreePath, "/repo-worktrees/feature");
      assert.deepEqual(forked.projection.thread.forkedFrom, {
        type: "run",
        threadId: parent.threadId,
        runId,
      });
      const createCall = harness.createWorktree.mock.calls.at(-1);
      assert.equal(createCall?.[0].refName, "parent-head-sha");
      assert.equal(createCall?.[0].baseRefName, "feature/renamed-parent");
      assert.equal(createCall?.[1]?.carryChangesFromCwd, "/repo-worktrees/parent");
      assert.equal(forked.projection.thread.modelSelection.model, "gpt-5.4");
      assert.equal(forked.projection.thread.runtimeMode, "approval-required");
      const inheritedFork = yield* launches.launch({
        ...launchInput({
          command: "inherited-fork",
          thread: "inherited-fork",
          workspace: {
            type: "worktree",
            baseRef: "removed-old-branch",
            startFromOrigin: false,
          },
        }),
        forkFrom: {
          threadId: parent.threadId,
          workspaceThreadId: forked.threadId,
          runId,
          carryChanges: true,
        },
      });
      assert.equal(inheritedFork.projection.thread.lineage.parentThreadId, forked.threadId);
      assert.equal(
        harness.createWorktree.mock.calls.at(-1)?.[1]?.carryChangesFromCwd,
        "/repo-worktrees/feature",
      );
      yield* launches.checkWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "removed-old-branch" },
        forkFrom: { threadId: parent.threadId, runId, carryChanges: true },
      });
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(
  (["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({ target, createdBy })),
  ),
)(
  "attributes $createdBy-configured automations in $target threads without changing their prompt",
  ({ target, createdBy }) => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const existing =
        target === "existing"
          ? yield* launches.launch(
              launchInput({ command: "command:existing", thread: "thread:existing" }),
            )
          : null;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:attribution"),
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: existing?.threadId ?? null,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "succeeded");
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      const thread =
        projectThreads.find((candidate) => candidate.id === existing?.threadId) ??
        projectThreads[0];
      assert.isDefined(thread);
      assert.equal(result.threadId, thread!.id);
      const projection = yield* threads.getThreadProjection(thread!.id);
      const wire = yield* encodeThreadProjection(projection);
      assert.equal(wire.messages[0]?.text, task.prompt);
      assert.equal(wire.messages[0]?.scheduledTaskId, task.id);
      assert.equal(wire.messages[0]?.createdBy, createdBy);
      const turnItem = wire.turnItems.find(
        (item): item is Extract<typeof item, { type: "user_message" }> =>
          item.type === "user_message",
      );
      assert.equal(turnItem?.text, task.prompt);
      assert.equal(turnItem?.scheduledTaskId, task.id);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect("leaves delegated tasks and workflow agent steps out of the top-level list", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launches.launch(
      launchInput({ command: "command:top-level", thread: "thread:top-level" }),
    );
    const delegated = yield* launches.launch({
      ...launchInput({ command: "command:delegated", thread: "thread:delegated" }),
      createdBy: "agent",
      creationSource: "mcp",
      linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent"),
        title: "Remote parent",
      },
    });
    const workflowStep = yield* launches.launch({
      ...launchInput({ command: "command:workflow-step", thread: "thread:workflow-step" }),
      createdBy: "system",
      creationSource: "server",
      workflowRun: {
        environmentId: EnvironmentId.make("environment:local"),
        runId: "run:1",
        workflow: "review",
        step: "agent",
      },
    });
    const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.deepEqual(
      listed.map((thread) => thread.id),
      [ThreadId.make("thread:top-level")],
    );
    const all = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
    assert.includeMembers(
      all.map((thread) => thread.id),
      [delegated.threadId, workflowStep.threadId],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:switched", thread: "thread:switched" }),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:switched"),
      title: "Hourly check",
      prompt: "Check on the delegated workers.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:switch-selection"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });

    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    const run = projection.runs.find((item) => item.id === message?.runId);
    assert.deepStrictEqual(run?.modelSelection, claudeModelSelection);
    assert.deepStrictEqual(projection.thread.modelSelection, claudeModelSelection);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
});

it.effect("retains automation and sender attribution while a message waits in the queue", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:automation:queue",
        thread: "thread:automation:queue",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:queued");
    const senderThreadId = ThreadId.make("thread:agent-sender");
    const queued = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued"),
      scheduledTaskId,
      senderThreadId,
      text: "Run the audit",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(queued.delivery, "queued");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.id === queued.message.id);
    assert.equal(message?.scheduledTaskId, scheduledTaskId);
    assert.equal(message?.senderThreadId, senderThreadId);
    assert.equal(message?.text, "Run the audit");
    // A fresh send queues instead of steering, so it needs no steerable run.
    const fresh = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued-fresh"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued-fresh"),
      text: "Start over",
      attachments: [],
      mode: "steer",
      freshContext: true,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(fresh.delivery, "queued");
    assert.isTrue(fresh.run.freshContext);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a run asked for a result stores what its agent submits once it fits the schema", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  const outputSchema = {
    type: "object",
    properties: { verdict: { enum: ["merge", "fix-first"] } },
    required: ["verdict"],
  };
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput({
      command: "command:output:launch",
      thread: "thread:output",
      message: "Review it",
      workspace: { type: "worktree", baseRef: "main" },
    });
    const launched = yield* launches.launch({
      ...input,
      initialMessage: { ...input.initialMessage!, outputSchema },
    });
    const submit = (command: string, json: string) =>
      threads.submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make(command),
        json,
      });

    const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
    assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
    // What did not fit is kept as the cause, for the agent that wrote it and nobody's logs.
    assert.equal(rejected.message, "The result does not match the schema.");
    assert.include(
      String((rejected as { cause?: { message?: string } }).cause?.message),
      "verdict",
    );
    const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
    assert.include(unparsed.message, "not valid JSON");

    const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
    const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
      (run) => run.id === accepted.runId,
    );
    assert.deepStrictEqual(stored?.outputSchema, outputSchema);
    // Kept as submitted, including what the schema does not name.
    assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

    // Asking for a result never joins the running turn, and a plain turn has nothing to submit to.
    const next = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:output:next"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:output:next"),
      text: "Review it again",
      attachments: [],
      mode: "steer",
      outputSchema,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(next.delivery, "queued");
    assert.deepStrictEqual(next.run.outputSchema, outputSchema);
    assert.isUndefined(next.run.output);
    const unusable = yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make("command:output:unusable"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:unusable"),
        text: "Review it again",
        attachments: [],
        mode: "queue",
        outputSchema: { $ref: "#/$defs/Missing" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(unusable));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("provisions independent launches concurrently instead of behind a global semaphore", () =>
  Effect.gen(function* () {
    const setupCount = yield* Ref.make(0);
    const bothEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Ref.updateAndGet(setupCount, (count) => count + 1).pipe(
          Effect.tap((count) =>
            count === 2 ? Deferred.succeed(bothEntered, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const results = yield* Effect.all(
        [
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-a",
              thread: "thread:launch:concurrent-a",
              message: "First",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-b",
              thread: "thread:launch:concurrent-b",
              message: "Second",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        results.map((result) => result.projection.runs[0]?.status),
        ["preparing", "preparing"],
      );
      yield* Deferred.await(bothEntered);
      assert.equal(yield* Ref.get(setupCount), 2);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("keeps an explicitly chosen launch title when dispatching the first message", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch({
      ...launchInput({
        command: "manual-launch-title",
        thread: "manual-launch-title-thread",
        message: "Fix the failing parser",
      }),
      title: "Parser follow-up",
      titleRenamed: true,
    });
    assert.equal(launched.projection.thread.title, "Parser follow-up");
    assert.isTrue(launched.projection.thread.titleRenamed);
    assert.isUndefined(launched.projection.thread.titleRegeneration);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([" /COMPACT "])(
  "uses the first conversation message for a title after %s",
  (nativeCommand) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const launched = yield* launches.launch({
          ...launchInput({
            command: "compact-title",
            thread: "compact-title-thread",
            message: nativeCommand,
          }),
          generateTitle: true,
        });
        assert.isUndefined(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration,
        );
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.lastVisitedAt);
        assert.isFalse(
          (yield* outbox.listByCommandId(CommandId.make("compact-title"))).some(
            (effect) => effect.request.type === "thread-title.generate",
          ),
        );
        const commandId = CommandId.make("compact-title-conversation");
        const messageId = MessageId.make("compact-title-conversation-message");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId,
          createdBy: "user",
          creationSource: "web",
          text: "Fix the failing parser",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration
            ?.requestId,
          commandId,
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId))
            .filter((effect) => effect.request.type === "thread-title.generate")
            .map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "initial", messageId } }],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps native maintenance commands out of steering and restart messages", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const scenario of [
        {
          name: "compact-steer",
          first: "Fix the parser",
          next: " /COMPACT ",
          mode: "steer_active",
        },
        {
          name: "compact-restart",
          first: "Fix the parser",
          next: "/compact",
          mode: "restart_active",
        },
        {
          name: "logout-steer",
          first: "Fix the parser",
          next: "/logout",
          mode: "steer_active",
        },
        {
          name: "logout-restart",
          first: "Fix the parser",
          next: "/logout",
          mode: "restart_active",
        },
        {
          name: "steer-logout",
          first: "/logout",
          next: "Continue with the parser",
          mode: "steer_active",
        },
        {
          name: "steer-compaction",
          first: "/compact",
          next: "Continue with the parser",
          mode: "steer_active",
        },
      ] as const) {
        const launched = yield* launches.launch(
          launchInput({
            command: `${scenario.name}:launch`,
            thread: scenario.name,
            message: scenario.first,
          }),
        );
        const before = yield* threads.getThreadProjection(launched.threadId);
        const targetRun = before.runs[0];
        if (targetRun === undefined) return yield* Effect.die("Launch must create a run");
        const commandId = CommandId.make(`${scenario.name}:message`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId: MessageId.make(`${scenario.name}:message`),
          createdBy: "user",
          creationSource: "web",
          text: scenario.next,
          attachments: [],
          dispatchMode: { type: scenario.mode, targetRunId: targetRun.id },
        });
        if (scenario.mode === "steer_active") {
          yield* dispatch;
          const queued = (yield* threads.getThreadProjection(launched.threadId)).runs[1];
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.userMessageId, MessageId.make(`${scenario.name}:message`));
          continue;
        }
        const failure = yield* dispatch.pipe(Effect.flip);
        assert.include(
          String(failure.cause).toLowerCase(),
          scenario.name.includes("logout") ? "sign" : "context compaction",
        );
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.thread.titleRegeneration, before.thread.titleRegeneration);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("arms durable title generation after accepting the first message", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateTitle: (input) =>
        Effect.succeed({
          title: input.previousTitle === undefined ? "Generated title" : "Regenerated title",
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const input = {
        ...launchInput({
          command: "command:launch:title-generation",
          thread: "thread:launch:title-generation",
          message: "Generate my title",
        }),
        title: "Generate my title",
        generateTitle: true,
      };
      const launched = yield* launches.launch(input);
      const generationCommandId = input.commandId;

      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.title, "Generate my title");
      assert.equal(projection.thread.titleRegeneration?.requestId, generationCommandId);
      assert.deepEqual(
        (yield* outbox.listByCommandId(generationCommandId)).map((effect) => effect.request),
        [
          {
            type: "thread-title.generate",
            kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
          },
        ],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: generationCommandId,
        kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
      });
      const generated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(generated.thread.title, "Generated title");
      assert.deepEqual(
        harness.generateThreadTitle.mock.calls[0]?.[0]?.modelSelection,
        DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      );

      const manualRequestId = CommandId.make("command:title-generation:manual");
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: manualRequestId,
        threadId: launched.threadId,
        regenerateTitle: true,
      });
      assert.deepEqual(
        (yield* outbox.listByCommandId(manualRequestId)).map((effect) => effect.request),
        [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: manualRequestId,
        kind: { type: "regenerate" },
      });
      const regenerated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(regenerated.thread.title, "Regenerated title");
      assert.equal(
        harness.generateThreadTitle.mock.calls[1]?.[0]?.previousTitle,
        "Generated title",
      );

      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:title-generation:user-rename"),
        threadId: launched.threadId,
        title: "Keep my title",
      });
      const renamed = yield* threads.getThreadProjection(launched.threadId);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* threads.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("command:title-generation:stale-completion"),
        threadId: launched.threadId,
        requestId: generationCommandId,
        title: "Stale generated title",
      });
      const afterStaleCompletion = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(afterStaleCompletion.thread.title, "Keep my title");
      assert.equal(
        DateTime.toEpochMillis(afterStaleCompletion.thread.updatedAt),
        DateTime.toEpochMillis(renamed.thread.updatedAt),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a rejected initial message leaves no title change and no new thread", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:launch:reused-title-failure");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:launch:reused-title-failure:create"),
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const commandId = CommandId.make("command:launch:reused-title-failure");
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: commandId,
            thread: threadId,
            message: "Generate a provisional title",
          }),
          reuseExistingThread: true,
          title: "Generate a provisional title",
          generateTitle: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("missing-provider"),
            model: "missing-model",
          },
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(failed));
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Original title");
      assert.isUndefined(projection.thread.titleRegeneration);
      assert.isEmpty(projection.messages);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${commandId}:initial-message`)));

      // The orchestrator refuses this goal command, after the launch's own checks pass.
      const newThreadId = ThreadId.make("thread:launch:rejected-new-thread");
      const rejected = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:rejected-new-thread",
            thread: newThreadId,
            message: "/goal pause",
          }),
          modelSelection: claudeModelSelection,
        })
        .pipe(Effect.flip);
      if (rejected._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${rejected._tag}`);
      }
      assert.equal(rejected.operation, "create-thread");
      assert.isNull(yield* threads.getThreadShell(newThreadId));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// Stands `projectId` in for a plain folder, not a Git repository, so Git fails
// there with the error a real one raises. It is the Scratch project unless
// `scratch` is false.
function scratchHarness({ scratch = true }: { readonly scratch?: boolean } = {}) {
  const claimed: Array<ThreadId> = [];
  const scratchRoot = project.workspaceRoot;
  const notARepository = (operation: string, cwd: string) =>
    new GitCommandError({
      operation,
      command: "vcs-route",
      cwd,
      detail: "Failed to resolve the VCS driver for this Git command.",
    });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
      folderForThread: (input) =>
        Effect.sync(() => {
          if (!scratch || input.projectId !== projectId) return Option.none();
          claimed.push(input.threadId);
          return Option.some(`/scratch/folder-${claimed.length}`);
        }),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === scratchRoot ? null : cwd) },
    // The other project is a repository Git cannot read, which must not count as none.
    isGitRepository: (cwd) =>
      cwd === scratchRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.probeWorkTree",
              command: "git rev-parse",
              cwd,
              exitCode: 128,
              detail: "fatal: bad config line 1",
            }),
          ),
    remoteExists: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.remoteExists", input.cwd))
        : Effect.succeed(true),
    createWorktree: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.createWorktree", input.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return {
    ...harness,
    claimed,
    layer: Layer.mergeAll(harness.layer, layerScheduledTasks),
  };
}

const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.effect.each([true, false])(
  "waits for local task branch preparation before releasing the run (success=%s)",
  (succeeds) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<
        { branch: string | null; created: boolean },
        GitCommandError
      >();
      const harness = makeHarness({ git: { prepareTaskBranch: () => Deferred.await(prepared) } });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:protected-main",
            thread: "thread:protected-main",
            message: "Implement search",
            workspace: { type: "root", branch: "main" },
          }),
        );
        assert.equal(launched.projection.runs[0]?.status, "preparing");
        if (succeeds)
          yield* Deferred.succeed(prepared, { branch: "feature/search", created: true });
        else
          yield* Deferred.fail(
            prepared,
            new GitCommandError({
              operation: "prepare",
              command: "git fetch",
              cwd: "/repo",
              detail: "Remote unavailable",
            }),
          );
        const projection = yield* preparationSettled(launched.threadId);
        assert.equal(projection.runs[0]?.status, succeeds ? "starting" : "failed");
        assert.equal(projection.thread.branch, succeeds ? "feature/search" : "main");
        assert.equal(projection.thread.worktreePath, null);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { mode: "static", prefix: "my-prefix", collision: null, expected: /^my-prefix\/[0-9a-f]{8}$/ },
  {
    mode: "static",
    prefix: "my-prefix",
    collision: "my-prefix",
    expected: /^my-prefix-[0-9a-f]{8}$/,
  },
  { mode: "custom", prefix: "my-prefix", collision: null, expected: /^[0-9a-f]{8}$/ },
] as const)(
  "names the temporary branch for $mode prefix '$prefix' (collision '$collision') when naming fails",
  (scenario) =>
    Effect.gen(function* () {
      const namingAttempted = yield* Deferred.make<void>();
      const harness = makeHarness({
        serverSettings: {
          branchNamePrefix: "global-prefix",
          projectSettingsOverrides: {
            [projectId]: { branchNamingMode: scenario.mode, branchNamePrefix: scenario.prefix },
          },
        },
        hasCommit: ({ refName }) => Effect.succeed(refName === `refs/heads/${scenario.collision}`),
        generateBranchName: () =>
          Deferred.succeed(namingAttempted, undefined).pipe(
            Effect.andThen(
              Effect.fail(
                new TextGenerationError({ operation: "generateBranchName", detail: "Unavailable" }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "prefix-launch",
            thread: "prefix-thread",
            message: "Fix the parser",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const projection = yield* preparationSettled(launched.threadId);
        assert.match(projection.thread.branch!, scenario.expected);
        yield* Deferred.await(namingAttempted);
        assert.equal(projection.runs[0]?.status, "starting");
        assert.equal(
          harness.createWorktree.mock.calls[0]?.[0]?.newRefName,
          projection.thread.branch,
        );
        assert.equal(harness.renameBranch.mock.calls.length, 0);
        assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("renames a temporary branch with a configured prefix when generation succeeds", () => {
  const harness = makeHarness({
    serverSettings: { branchNamingMode: "static", branchNamePrefix: "my-prefix" },
    generateBranchName: () => Effect.succeed({ branch: "my-prefix/fix-parser" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "prefix-rename",
        thread: "prefix-rename-thread",
        message: "Fix the parser",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "prefix-rename:branch-rename"),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.thread.branch, "my-prefix/fix-parser");
    assert.match(
      harness.renameBranch.mock.calls[0]?.[0]?.oldBranch ?? "",
      /^my-prefix\/[0-9a-f]{8}$/,
    );
  }).pipe(Effect.provide(harness.layer));
});

function scheduledTaskInput(id: string, targetProjectId: ProjectId) {
  return {
    id: ScheduledTaskId.make(id),
    title: "Daily summary",
    prompt: "Summarize the day.",
    enabled: false,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: targetProjectId,
    threadId: null,
    workspaceStrategy: worktreeStrategy,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };
}

it.effect("records the checkout's branch on a root launch that names none", () => {
  const harness = makeHarness({
    git: { currentBranch: () => Effect.succeed("fix/checkout-total") },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:launch:root-branch", thread: "thread:launch:root-branch" }),
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(thread.branch, "fix/checkout-total");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy });
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:scratch-worktree",
        thread: "thread:launch:scratch-worktree",
        message: "Tidy my notes",
        workspace: worktreeStrategy,
      }),
    );
    const scratch = yield* preparationSettled(launched.threadId);
    assert.equal(scratch.thread.worktreePath, "/scratch/folder-1");
    // Released past preparation; provider execution is disabled here.
    assert.equal(scratch.runs[0]?.status, "starting");
    assert.deepEqual(scratch.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);

    // A Git project still gets the worktree it asked for.
    const other = yield* launches.launch({
      ...launchInput({
        command: "command:launch:git-worktree",
        thread: "thread:launch:git-worktree",
        message: "Build the feature",
        workspace: worktreeStrategy,
      }),
      projectId: otherProjectId,
    });
    const git = yield* preparationSettled(other.threadId);
    assert.equal(git.runs[0]?.status, "starting");
    assert.equal(git.runs[0]?.workspacePreparation?.type, "worktree");
    assert.equal(git.thread.worktreePath, "/other-repo-worktrees/feature");
    assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.cwd, "/other-repo");
    assert.deepEqual(harness.claimed, [launched.threadId]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([false])(
  "stores a non-Git scheduled task at the root and keeps worktrees elsewhere (Scratch: %s)",
  (scratch) => {
    const harness = scratchHarness({ scratch });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const plain = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:plain-upsert", projectId),
      );
      assert.deepEqual(plain.task.workspaceStrategy, { type: "root" });
      const git = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
      );
      assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  {
    name: "an existing worktree",
    workspace: { type: "existing_worktree", worktreePath: "/wt/task" },
    expected: "task-branch",
  },
] as const)("a launch in $name that names no branch records branch $expected", (testCase) => {
  const harness = makeHarness({
    git: {
      currentBranch: (cwd) =>
        testCase.expected === null
          ? Effect.fail(
              new GitCommandError({
                operation: "GitWorkflowService.currentBranch",
                command: "git symbolic-ref",
                cwd,
                detail: "Failed to read the checked-out branch.",
              }),
            )
          : Effect.succeed(cwd === "/wt/task" ? "task-branch" : null),
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:checkout-branch",
        thread: "thread:launch:checkout-branch",
        message: "Adopt the task",
        workspace: testCase.workspace,
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.branch, testCase.expected);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rebuilds a cleaned managed worktree from its branch during preparation", () => {
  const harness = makeHarness({
    git: {
      listLocalBranchNames: () => Effect.succeed(["feature"]),
    },
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const worktreePath = path.join(config.worktreesDir, "repo", "feature");
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:rebuild-worktree",
        thread: "thread:launch:rebuild-worktree",
        message: "Continue in the cleaned worktree",
        workspace: { type: "existing_worktree", worktreePath, branch: "feature" },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.worktreePath, worktreePath);
    assert.equal(projection.thread.branch, "feature");
    const restored = harness.createWorktree.mock.calls.at(-1)?.[0];
    assert.equal(restored?.path, worktreePath);
    assert.equal(restored?.refName, "feature");
  }).pipe(Effect.provide(Layer.provideMerge(harness.layer, NodeServices.layer)));
});

it.effect("fails preparation when a cleaned worktree cannot be rebuilt", () => {
  const harness = makeHarness({
    git: {
      listLocalBranchNames: () => Effect.succeed([]),
      hasCommit: () => Effect.succeed(false),
    },
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const worktreePath = path.join(config.worktreesDir, "repo", "feature");
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:missing-worktree",
        thread: "thread:launch:missing-worktree",
        message: "Continue in the missing worktree",
        workspace: { type: "existing_worktree", worktreePath, branch: "feature" },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "failed");
    assert.include(
      projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
      "no permitted base branch is available",
    );
  }).pipe(Effect.provide(Layer.provideMerge(harness.layer, NodeServices.layer)));
});

it.effect.each(
  ["stable", "upstream/release"].flatMap((baseRef) =>
    (["manual", "generated", "failed"] as const).map((naming) => ({ baseRef, naming })),
  ),
)(
  "launches from $baseRef with the fetched commit and remote PR base ($naming naming)",
  ({ baseRef, naming }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
      const cwd = `${directory}/repo`;
      const remote = `${directory}/remote.git`;
      const automaticName = naming !== "manual";
      const expectedBranch =
        naming === "generated"
          ? "lg/import-folders"
          : naming === "failed"
            ? "t3/abcdef12"
            : "feature";
      const worktreePath = `${directory}/worktree`;
      yield* fs.makeDirectory(cwd);
      const command = (at: string, args: string[]) =>
        git.execute({ operation: "launch-test", cwd: at, args });
      yield* command(cwd, ["init", "-b", "stable"]);
      yield* command(cwd, ["config", "user.name", "Test"]);
      yield* command(cwd, ["config", "user.email", "test@example.test"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      const localHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "upstream", remote]);
      yield* command(cwd, ["push", "-u", "upstream", "stable:release"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "remote advance"]);
      yield* command(cwd, ["push", "upstream", "stable:release"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["reset", "--hard", localHead]);
      yield* command(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);

      const setupStarted = yield* Deferred.make<string>();
      const harness = makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, options) =>
          git.createWorktree(
            { ...input, cwd, path: automaticName ? null : worktreePath },
            { ...options, worktreesDirectory: `${directory}/worktrees` },
          ),
        renameBranch: (input) => git.renameBranch(input),
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          currentBranch: (at) => git.resolveBranchName(at, "HEAD"),
          listLocalBranchNames: () => git.listLocalBranchNames(cwd),
        },
        generateBranchName: () =>
          naming === "failed"
            ? Effect.fail(
                new TextGenerationError({ operation: "generateBranchName", detail: "Unavailable" }),
              )
            : Effect.succeed({ branch: "lg/import-folders" }),
        runSetup: (input) =>
          Deferred.succeed(setupStarted, input.worktreePath).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = {
          type: "worktree" as const,
          baseRef,
          ...(naming === "generated" ? {} : { branch: expectedBranch }),
          startFromOrigin: true,
        };
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:remote-base",
            thread: "thread:launch:remote-base",
            workspace,
            ...(automaticName ? { message: "Import folders" } : {}),
          }),
        );
        const setupCwd = yield* Deferred.await(setupStarted);
        if (!automaticName) assert.equal(setupCwd, worktreePath);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(
          (yield* command(setupCwd, ["branch", "--show-current"])).stdout.trim(),
          expectedBranch,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, setupCwd);
        assert.equal(projection.thread.branch, expectedBranch);
        assert.equal((yield* command(setupCwd, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
        const preview = yield* git.getReviewDiffPreview({ cwd: setupCwd });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          (yield* command(setupCwd, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
          remoteHead,
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-remote-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

const withRealGitRepo = <A, E, R>(
  run: (repo: {
    readonly directory: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly command: (
      at: string,
      args: string[],
    ) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>;
    readonly harness: (options?: HarnessOptions) => ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-base-fallback-" });
    const cwd = `${directory}/repo`;
    const worktreePath = `${directory}/worktree`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "beta"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    const harness = (options: HarnessOptions = {}) =>
      makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, progress) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, progress),
        ...options,
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          resolvePrimaryRemoteName: () => git.resolvePrimaryRemoteName(cwd),
          resolveDefaultBranchName: (_cwd, remoteName) =>
            git.resolveDefaultBranchName(cwd, remoteName),
          currentBranch: () =>
            command(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
              Effect.map((result) => result.stdout.trim() || null),
              Effect.orElseSucceed(() => null),
            ),
          hasRefNamed: () => Effect.succeed(false),
          ...options.git,
        },
      });
    return yield* run({ directory, cwd, worktreePath, command, harness });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-base-git-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const launchFromBase = (
  harness: ReturnType<typeof makeHarness>,
  baseRef: string,
  expectedStatus = "starting",
) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:base-fallback",
        thread: "thread:launch:base-fallback",
        message: "Build the feature",
        workspace: { type: "worktree", baseRef, branch: "feature", startFromOrigin: true },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, expectedStatus);
    return projection;
  }).pipe(Effect.provide(harness.layer));

it.effect("fails without silently changing a deleted remote base to the default branch", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "-u", "origin", "beta"]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      yield* command(cwd, ["checkout", "--detach"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);

      const projection = yield* launchFromBase(harness(), "main", "failed");
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        "remote base branch no longer exists",
      );
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(worktreePath));
    }),
  ),
);

it.effect("keeps a `:/` commit-search base instead of re-basing", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "searched base"]);
      const searchedHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "later work"]);

      yield* launchFromBase(harness(), ":/searched");
      assert.equal(
        (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
        searchedHead,
      );
    }),
  ),
);

it.effect("skips a stale tracking ref when the remote reports the base branch is gone", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "stale point"]);
      const staleHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "origin", "HEAD:gone"]);
      yield* command(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/gone"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "current work"]);
      const betaHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
      assert.equal(
        (yield* command(cwd, ["rev-parse", "refs/remotes/origin/gone"])).stdout.trim(),
        staleHead,
      );

      yield* launchFromBase(harness(), "HEAD~2");
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), betaHead);
    }),
  ),
);

it.effect("fetches the origin base from the remote it already resolved", () => {
  let fetchInput: Deferred.Deferred<unknown> | null = null;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: ({ onProgress, ...input }) =>
      Deferred.succeed(fetchInput!, input).pipe(
        Effect.andThen(
          onProgress?.({
            remoteRefName: "origin/main",
            attempt: 2,
            maxAttempts: 3,
            retryReason: "network",
          }) ?? Effect.void,
        ),
        Effect.as(null),
      ),
  });
  return Effect.gen(function* () {
    fetchInput = yield* Deferred.make<unknown>();
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.launch(
      launchInput({
        command: "command:launch:resolved-remote",
        thread: "thread:launch:resolved-remote",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    assert.deepEqual(yield* Deferred.await(fetchInput), {
      cwd: project.workspaceRoot,
      refName: "main",
      remote: { remoteName: "origin", branchName: "main" },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shows the fetch diagnosis when preparing a worktree from origin fails", () => {
  const detail =
    "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  const harness = makeHarness({
    fetchWorktreeBaseCommit: ({ onProgress }) =>
      (
        onProgress?.({
          remoteRefName: "origin/main",
          attempt: 3,
          maxAttempts: 3,
          retryReason: "network",
        }) ?? Effect.void
      ).pipe(
        Effect.andThen(
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail,
              exitCode: 128,
            }),
          ),
        ),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetch-failure",
        thread: "thread:launch:fetch-failure",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" && stored.event.payload.status === "failed",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.messages[0]?.text, "Start from origin");
    assert.equal(projection.runs[0]?.status, "failed");
    assert.equal(projection.thread.worktreePath, null);
    assert.equal(
      projection.turnItems.find((item) => item.type === "command_execution")?.status,
      "failed",
    );
    assert.equal(
      projection.turnItems.find((item) => item.type === "error")?.failure.message,
      detail,
    );
    assert.equal(harness.createWorktree.mock.calls.length, 0);
    assert.equal(harness.runSetup.mock.calls.length, 0);
    const setup = yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).get(launched.threadId);
    assert.equal(setup?.stages.find((stage) => stage.id === "fetch")?.fetchProgress?.attempt, 3);
    assert.equal(setup?.stages.find((stage) => stage.id === "fetch")?.status, "failed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("names the missing base branch when a worktree cannot be created from it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-missing-base-" });
    const cwd = `${directory}/repo`;
    const remote = `${directory}/remote.git`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "dev"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
    yield* command(cwd, ["init", "--bare", remote]);
    yield* command(cwd, ["remote", "add", "origin", remote]);
    yield* command(cwd, ["push", "-u", "origin", "dev"]);

    const harness = makeHarness({
      git: {
        resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
      },
      fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
      createWorktree: (input, options) =>
        git.createWorktree({ ...input, cwd, path: `${directory}/worktree` }, options),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:missing-base",
          thread: "thread:launch:missing-base",
          message: "Start from master",
          workspace: { type: "worktree", baseRef: "master", startFromOrigin: false },
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        `Base ref "master" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-missing-base-git-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("rejects a preparation retry after the project disables its provider", () => {
  let fetchAttempts = 0;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchAttempts++ === 0
        ? Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Git could not reach the remote.",
              exitCode: 128,
            }),
          )
        : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:disabled-preparation-retry",
        thread: "thread:launch:disabled-preparation-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* preparationSettled(launched.threadId);
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const error = yield* launches
      .retryPreparation({
        commandId: CommandId.make("command:launch:disabled-preparation-retry:retry"),
        threadId: launched.threadId,
        runId: launched.projection.runs[0]!.id,
      })
      .pipe(Effect.flip);

    assert.equal(error._tag, "ThreadManagementProviderInstanceDisabledError");
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
    assert.equal(fetchAttempts, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["fails", "is interrupted", "is stopped again during retry"] as const)(
  "holds the queue until retry when workspace preparation %s",
  (ending) =>
    Effect.gen(function* () {
      const fetchEntered = yield* Deferred.make<void>();
      const allowFetch = yield* Deferred.make<void>();
      let fetchFailures = 1;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- <= 0
            ? Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })
            : Deferred.succeed(fetchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowFetch)),
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.fetchRemote",
                      command: "git",
                      cwd: project.workspaceRoot,
                      detail: "Git could not reach the remote.",
                      exitCode: 128,
                    }),
                  ),
                ),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: `command:launch:queued-setup-${ending}`,
            thread: `thread:launch:queued-setup-${ending}`,
            message: "First message",
            workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
          }),
        );
        yield* Deferred.await(fetchEntered);
        const queued = yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make(`command:launch:queued-setup-${ending}:follow-up`),
          threadId: launched.threadId,
          messageId: MessageId.make(`message:launch:queued-setup-${ending}:follow-up`),
          text: "Sent during setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(queued.delivery, "queued");
        if (ending === "fails") {
          yield* Deferred.succeed(allowFetch, undefined);
        } else {
          yield* threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("command:launch:queued-setup-interrupt"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
        }

        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs.at(-1)?.status, "queued");
        assert.equal(projection.thread.worktreePath, null);

        const firstRunId = launched.projection.runs[0]!.id;
        if (ending === "is stopped again during retry") {
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const releaseCleanup = yield* tracker.holdWorkspace(launched.threadId);
          const retry = yield* launches
            .retryPreparation({
              commandId: CommandId.make("command:launch:queued-setup-stopped-retry"),
              threadId: launched.threadId,
              runId: firstRunId,
            })
            .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("command:launch:queued-setup-second-stop"),
            threadId: launched.threadId,
          });
          const rejected = yield* Fiber.join(retry);
          yield* releaseCleanup;
          assert.include(String(rejected.cause), "Workspace preparation retry was stopped");
          const stopped = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(stopped.runs[0]?.status, "interrupted");
          assert.isTrue(stopped.runs.at(-1)?.queueHeld);
        }
        yield* launches.retryPreparation({
          commandId: CommandId.make("command:launch:queued-setup-retry"),
          threadId: launched.threadId,
          runId: firstRunId,
        });
        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.commandId === "command:launch:queued-setup-retry:release" &&
              stored.event.type === "run.updated" &&
              stored.event.payload.id === firstRunId &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
        );
        const retried = yield* threads.getThreadProjection(launched.threadId);
        assert.isNotNull(retried.thread.worktreePath);
        assert.equal(retried.runs[0]?.id, firstRunId);
        assert.equal(retried.runs.at(-1)?.queueHeld, false);
        const shell = yield* threads.getShellSnapshot({ threadIds: [launched.threadId] });
        assert.isFalse(shell.threads[0]?.latestRunStopRequested);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["failed", "interrupted"] as const)(
  "holds every message that arrives after the setup %s without a worktree",
  (ending) => {
    let fetchEntered: Deferred.Deferred<void> | null = null;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        ending === "interrupted"
          ? Deferred.succeed(fetchEntered!, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
    });
    return Effect.gen(function* () {
      fetchEntered = yield* Deferred.make<void>();
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:late-queued-follow-up-${ending}`,
          thread: `thread:launch:late-queued-follow-up-${ending}`,
          message: "First message",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      if (ending === "interrupted") {
        yield* Deferred.await(fetchEntered);
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:launch:late-queued-follow-up:interrupt"),
          threadId: launched.threadId,
          runId: launched.projection.runs[0]!.id,
        });
      }
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) => stored.event.type === "run.updated" && stored.event.payload.status === ending,
        ),
        Stream.runHead,
      );

      const queued = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:send`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:send`),
        text: "Sent during setup",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(queued.delivery, "queued");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const held = projection.runs.at(-1)!;
      assert.equal(held.status, "queued");
      assert.equal(held.queueHeld, true);

      // A message sent fresh after the setup ended waits behind it too, rather
      // than starting in the project checkout with no worktree.
      const sentAfter = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:start`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:start`),
        text: "Sent after setup",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAfter.delivery, "queued");
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:wake`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:wake`),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const wake = (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)!;
      assert.equal(wake.status, "queued");
      assert.isTrue(wake.queueHeld);

      const sentAgain = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:again`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:again`),
        text: "Sent after that",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAgain.delivery, "queued");
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.isTrue(after.runs.find((run) => run.id === held.id)?.queueHeld);
      assert.deepStrictEqual(
        after.runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
        [
          ["queued", true],
          ["queued", true],
          ["queued", true],
          ["queued", true],
        ],
      );
      assert.equal(after.thread.worktreePath, null);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("queues the first message during blocking worktree setup and starts it on release", () =>
  Effect.gen(function* () {
    const setupStarted = yield* Deferred.make<void>();
    const finishSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: ({ worktreePath }) =>
        Effect.succeed({
          status: "started",
          scriptId: "prepare",
          scriptName: "Prepare",
          scriptCommand: "node setup.cjs",
          terminalId: "prepare-terminal",
          cwd: worktreePath,
          async: false,
          completion: Deferred.succeed(setupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishSetup)),
            Effect.as({ exitCode: 0, durationMs: 0 }),
          ),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch({
        ...launchInput({
          command: "command:launch:empty-worktree",
          thread: "thread:launch:empty-worktree",
          workspace: { type: "worktree", baseRef: "main" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* Deferred.await(setupStarted);
      const sent = yield* threads.sendToThread({
        commandId: CommandId.make("command:launch:empty-worktree:during-setup"),
        projectId,
        threadId,
        messageId: MessageId.make("message:launch:empty-worktree:during-setup"),
        text: "Use the files prepared by setup",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(sent.delivery, "queued");
      const queuedRun = (yield* threads.getThreadProjection(threadId)).runs[0];
      assert.equal(queuedRun?.status, "queued");

      const started = yield* threads
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queuedRun?.id &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkChild,
        );
      yield* Deferred.succeed(finishSetup, undefined);
      assert.isTrue(Option.isSome(yield* Fiber.join(started)));
      assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "starting");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("holds a message queued during empty worktree launch when blocking setup fails", () =>
  Effect.gen(function* () {
    const setupStarted = yield* Deferred.make<void>();
    const failSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: ({ worktreePath }) =>
        Effect.succeed({
          status: "started",
          scriptId: "prepare",
          scriptName: "Prepare",
          scriptCommand: "node setup.cjs",
          terminalId: "prepare-terminal",
          cwd: worktreePath,
          async: false,
          completion: Deferred.succeed(setupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(failSetup)),
            Effect.as({ exitCode: 1, durationMs: 0 }),
          ),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch({
        ...launchInput({
          command: "command:launch:empty-worktree-blocking-fail",
          thread: "thread:launch:empty-worktree-blocking-fail",
          workspace: { type: "worktree", baseRef: "main" },
        }),
        createdBy: "user",
        creationSource: "web",
      });
      yield* Deferred.await(setupStarted);
      const sent = yield* threads.sendToThread({
        commandId: CommandId.make("command:launch:empty-worktree-blocking-fail:send"),
        projectId,
        threadId,
        messageId: MessageId.make("message:launch:empty-worktree-blocking-fail:send"),
        text: "Wait for setup",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sent.delivery, "queued");
      const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;
      const held = yield* threads
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queuedRunId &&
              stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
      yield* Deferred.succeed(failSetup, undefined);
      assert.isTrue(Option.isSome(yield* Fiber.join(held)));
      const after = yield* threads.getThreadProjection(threadId);
      assert.equal(after.runs[0]?.status, "queued");
      assert.isTrue(after.runs[0]?.queueHeld);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("finishes an empty worktree launch retried after a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "empty-worktree-restart-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "statev2.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    const setupStarted = yield* Deferred.make<void>();
    const beforeRestart = makeHarness({
      databaseLayer,
      runSetup: ({ worktreePath }) =>
        Effect.succeed({
          status: "started",
          scriptId: "prepare",
          scriptName: "Prepare",
          scriptCommand: "node setup.cjs",
          terminalId: "prepare-terminal",
          cwd: worktreePath,
          async: false,
          completion: Deferred.succeed(setupStarted, undefined).pipe(Effect.andThen(Effect.never)),
        }),
    });
    const input = {
      ...launchInput({
        command: "command:launch:empty-worktree-restart",
        thread: "thread:launch:empty-worktree-restart",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/restart" },
      }),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(input);
      yield* Deferred.await(setupStarted);
    }).pipe(Effect.provide(beforeRestart.layer));

    const afterRestart = makeHarness({ databaseLayer });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const retry = yield* launches.launch(input);
      assert.equal(retry.threadId, input.threadId);
      yield* tracker.awaitWorkspaceRelease(retry.threadId);
      const { thread } = yield* threads.getThreadProjection(retry.threadId);
      assert.equal(thread.worktreePath, "/repo-worktrees/feature");
    }).pipe(Effect.provide(afterRestart.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not run a message in the project root after an empty worktree launch fails", () => {
  const harness = makeHarness({
    createWorktree: (input) =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: "fatal: could not create work tree dir",
          exitCode: 128,
        }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch({
      ...launchInput({
        command: "command:launch:empty-worktree-failure",
        thread: "thread:launch:empty-worktree-failure",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/failed" },
      }),
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* tracker.awaitWorkspaceRelease(threadId);
    const sent = yield* Effect.exit(
      threads.sendToThread({
        commandId: CommandId.make("command:send:empty-worktree-failure"),
        projectId,
        threadId,
        messageId: MessageId.make("message:empty-worktree-failure"),
        text: "Work on the feature",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    if (Exit.isFailure(sent)) return;
    const { thread, runs } = yield* threads.getThreadProjection(threadId);
    // The worktree was never made, so the message must not start in the project's own checkout.
    assert.isFalse(
      thread.worktreePath === null && runs.some((run) => run.status === "starting"),
      "the message starts in the project root although its worktree launch failed",
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("replays a server-allocated launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:allocated-retry",
        thread: "unused",
        message: "Only once",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const first = yield* launches.launch(rest);
      // One commit holds the thread and its first run, so no client sees the thread idle between.
      const launchCommits = yield* threads
        .streamStoredEventsFrom({ threadId: first.threadId })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.created" || stored.event.type === "run.created",
          ),
          Stream.take(2),
          Stream.runCollect,
        );
      assert.deepEqual(
        Array.from(launchCommits, (stored) => stored.commandId),
        [rest.commandId, rest.commandId],
      );
      yield* Deferred.await(setupEntered);
      const retry = yield* launches.launch(rest);
      assert.equal(first.threadId, retry.threadId);
      assert.isFalse(first.resumed);
      assert.isTrue(retry.resumed);
      // Clients drop their pending copy once the thread reaches the message's commit.
      assert.isNumber(first.sequence);
      assert.equal(retry.sequence, first.sequence);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(retry.projection.messages.length, 1);
      assert.equal(retry.projection.runs.length, 1);
      assert.equal(retry.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(retry.projection.runs[0]?.id, first.projection.runs[0]?.id);
      yield* Deferred.succeed(allowSetup, undefined);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.commandId === CommandId.make(`${rest.commandId}:release`) &&
            stored.event.type === "run.updated",
        ),
        Stream.runHead,
      );
      const settled = yield* launches.launch(rest);
      assert.equal(settled.threadId, first.threadId);
      assert.isTrue(settled.resumed);
      assert.equal(settled.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(settled.projection.runs[0]?.id, first.projection.runs[0]?.id);
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted launch after the project disables the instance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const input = launchInput({
      command: "command:launch:retry-after-disable",
      thread: "thread:launch:retry-after-disable",
      message: "Hello",
    });
    const first = yield* launches.launch(input);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* launches.launch(input);
    assert.equal(retry.threadId, first.threadId);
    assert.isTrue(retry.resumed);

    const fresh = yield* launches
      .launch(
        launchInput({
          command: "command:launch:fresh-after-disable",
          thread: "thread:launch:fresh-after-disable",
          message: "Hello",
        }),
      )
      .pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an agent's launch never starts work above the modes it asks for", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The first launch, at full access, creates the thread without a message.
    const created = yield* launches.launch(
      launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
    );
    // The same key comes back from a narrower agent, now carrying a message,
    // as a retry or a concurrent launch that lost the create would.
    const failed = yield* launches
      .launch({
        ...launchInput({
          command: "command:launch:narrowed-retry",
          thread: "thread:narrowed",
          message: "Run this",
        }),
        runtimeMode: "approval-required",
        interactionMode: "plan",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "dispatch-message");
    const projection = yield* threads.getThreadProjection(created.threadId);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.messages.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("bounds concurrent first launches to one thread per command", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:concurrent-allocated",
        thread: "unused",
        message: "Race me",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const results = yield* Effect.all(
        [launches.launch(rest).pipe(Effect.exit), launches.launch(rest).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const winner = results.find(Exit.isSuccess);
      assert.isDefined(winner);
      const threadId = winner!.value.threadId;
      for (const result of results) {
        if (Exit.isSuccess(result)) {
          assert.equal(result.value.threadId, threadId);
          continue;
        }
        const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
        if (error._tag !== "ThreadLaunchError") {
          assert.fail(`expected ThreadLaunchError, got ${error._tag}`);
        }
        assert.equal(error.operation, "create-thread");
        assert.include(String(error.cause), "cannot be replayed");
        const retried = yield* launches.launch(rest);
        assert.equal(retried.threadId, threadId);
      }
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      assert.equal(projectThreads.length, 1);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.messages.length, 1);
      assert.equal(projection.runs.length, 1);
      yield* Deferred.await(setupEntered);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "schedules an accepted preparing message exactly once, from its accepted worktree base",
  () =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fetched: Array<string> = [];
      const harness = makeHarness({
        fetchWorktreeBaseCommit: ({ refName }) =>
          Effect.sync(() => {
            fetched.push(refName);
            return null;
          }),
        hasCommit: ({ refName }) => Effect.succeed(refName === "main"),
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:accepted-before-fork",
          thread: "thread:launch:accepted-before-fork",
          message: "Resume preparation",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const messageId = MessageId.make("message:launch:accepted-before-fork");

        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:initial-message`),
          threadId: input.threadId,
          messageId,
          text: "Resume preparation",
          attachments: [],
          modelSelection: input.modelSelection,
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          },
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const preparing = yield* threads.getThreadProjection(input.threadId);
        assert.equal(preparing.runs[0]?.status, "preparing");

        const [first, second] = yield* Effect.all(
          [launches.launch(input), launches.launch(input)],
          {
            concurrency: "unbounded",
          },
        );
        yield* Deferred.await(setupEntered);
        assert.isTrue(first.resumed);
        assert.isTrue(second.resumed);
        assert.equal(harness.runSetup.mock.calls.length, 1);
        assert.deepEqual(fetched, ["main"]);
        yield* Deferred.succeed(allowSetup, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("prepares a launch whose caller goes away after its first message commits", () =>
  Effect.gen(function* () {
    const messageCommitted = yield* Deferred.make<void>();
    const finishDispatch = yield* Deferred.make<void>();
    const setupEntered = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(Effect.as({ status: "no-script" as const })),
      dispatch: (command, dispatch) =>
        dispatch(command).pipe(
          Effect.tap((result) =>
            result.storedEvents.some((stored) => stored.event.type === "run.created")
              ? Deferred.succeed(messageCommitted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishDispatch)),
                )
              : Effect.void,
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launch = yield* Effect.forkChild(
        launches.launch(
          launchInput({
            command: "command:launch:caller-gone",
            thread: "thread:launch:caller-gone",
            message: "Prepare without the caller",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        ),
      );
      yield* Deferred.await(messageCommitted);
      yield* Effect.sync(() => launch.interruptUnsafe());
      yield* Deferred.succeed(finishDispatch, undefined);
      yield* Fiber.await(launch);
      yield* Deferred.await(setupEntered);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("creates a strong provider-thread mapping for an imported native session", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = {
      ...launchInput({
        command: "command:launch:imported-native-session",
        thread: "thread:launch:imported-native-session",
      }),
      importedNativeThread: {
        ref: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-session-42",
          strength: "strong" as const,
        },
        metadata: {
          title: "Native session",
          updatedAt: "2026-08-23T00:00:00Z",
        },
      },
    };

    const launched = yield* launches.launch(input);

    assert.deepInclude(launched.projection.providerThreads[0], {
      id: IdAllocator.deriveProviderThread({
        driver: input.importedNativeThread.ref.driver,
        providerInstanceId: modelSelection.instanceId,
        nativeThreadId: input.importedNativeThread.ref.nativeId,
      }),
      driver: input.importedNativeThread.ref.driver,
      providerInstanceId: modelSelection.instanceId,
      appThreadId: input.threadId,
      nativeThreadRef: input.importedNativeThread.ref,
      status: "not_loaded",
      nativeMetadata: input.importedNativeThread.metadata,
    });
    assert.equal(
      launched.projection.thread.activeProviderThreadId,
      launched.projection.providerThreads[0]?.id,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shared intake preserves durable attachment bytes after a lost launch result", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-message-intake-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const input = {
      ...launchInput({ command: "intake-launch", thread: "intake-thread" }),
      initialMessage: {
        messageId: MessageId.make("intake-first"),
        text: "First [file](t3-context://v1/file/intake-file)",
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("intake-file"),
              kind: "file" as const,
              label: attachment.name,
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          ],
        },
        attachments: [attachment],
      },
    };
    const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        launch: (request) =>
          launches.launch(request).pipe(
            Effect.andThen(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: request.commandId,
                projectId,
                cause: "lost result after acceptance",
              }),
            ),
          ),
        checkWorktreeBase: launches.checkWorktreeBase,
        isNonGitProject: launches.isNonGitProject,
        childWorktreeRepositories: launches.childWorktreeRepositories,
        resolveClientWorkspaceStrategy: launches.resolveClientWorkspaceStrategy,
        retryPreparation: launches.retryPreparation,
        prepareRun: launches.prepareRun,
      }),
      Effect.flip,
    );
    assert.equal(failed._tag, "ThreadLaunchError");
    const accepted = yield* threads.getThreadProjection(input.threadId);
    const stored = accepted.messages.find(
      (message) => message.id === input.initialMessage.messageId,
    );
    assert.isDefined(stored);
    assert.notEqual(stored.attachments[0]?.id, attachment.id);
    const record = stored.context?.records[0];
    assert.isDefined(record);
    assert.equal((record as { attachmentId: string }).attachmentId, stored.attachments[0]?.id);
    const userItem = accepted.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === stored.id,
    );
    assert.ok(userItem?.type === "user_message");
    assert.deepEqual(userItem.context, stored.context);
    const storedPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: stored.attachments[0]!,
    });
    assert.isNotNull(storedPath);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const replayed = yield* ThreadMessageIntake.launchThread(input);
    assert.equal(replayed.projection.messages[0]?.id, stored.id);
    assert.deepEqual(replayed.projection.messages[0]?.attachments, stored.attachments);
    const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
      files.filter((name) => !name.startsWith("pending-")),
    );
    assert.equal((yield* claimedFiles).length, 1);

    const duplicate = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-duplicate-create"),
      initialMessage: { ...input.initialMessage, messageId: MessageId.make("intake-duplicate") },
    }).pipe(Effect.result);
    assert.ok(Result.isFailure(duplicate));
    assert.ok(duplicate.failure._tag === "ThreadLaunchError");
    assert.equal(duplicate.failure.operation, "create-thread");
    assert.propertyVal(duplicate.failure.cause, "_tag", "OrchestratorThreadAlreadyExistsError");
    assert.equal((yield* claimedFiles).length, 1);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const missingProject = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-no-project"),
      projectId: ProjectId.make("missing-project"),
    }).pipe(Effect.flip);
    assert.equal(missingProject._tag, "ThreadLaunchError");
    assert.equal((yield* claimedFiles).length, 1);
    const missingThread = yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-no-thread"),
      threadId: ThreadId.make("missing-thread"),
      messageId: MessageId.make("intake-missing"),
      text: "Missing",
      attachments: [attachment],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.equal(missingThread._tag, "OrchestratorProjectionError");
    assert.equal((yield* claimedFiles).length, 1);

    const dispatch = dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-dispatch"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-second"),
      text: "Second",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* dispatch;
    yield* dispatch;
    const queuedProjection = yield* threads.getThreadProjection(input.threadId);
    const queuedRun = queuedProjection.runs.find(
      (run) => run.userMessageId === MessageId.make("intake-second"),
    );
    assert.isDefined(queuedRun);
    assert.equal(queuedRun.status, "queued");
    const queuedMessage = queuedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(queuedMessage);
    const file = {
      type: "file" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId("pdf")),
      name: "queued.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4,
    };
    const filePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: file,
    });
    assert.isNotNull(filePath);
    yield* fs.writeFile(filePath, new Uint8Array([5, 6, 7, 8]));
    const edit = dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "Edited with a file",
      attachments: [...queuedMessage.attachments, file],
    });
    yield* edit;
    yield* edit;
    const editedProjection = yield* threads.getThreadProjection(input.threadId);
    const editedMessage = editedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(editedMessage);
    assert.equal(editedMessage.attachments.length, 2);
    assert.deepEqual(editedMessage.attachments[0], queuedMessage.attachments[0]);
    assert.notEqual(editedMessage.attachments[1]?.id, file.id);
    const durableFilePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: editedMessage.attachments[1]!,
    });
    assert.isNotNull(durableFilePath);
    assert.deepEqual(yield* fs.readFile(durableFilePath), new Uint8Array([5, 6, 7, 8]));
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const beforeRejectedEdit = (yield* claimedFiles).length;
    const rejectedEdit = yield* dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit-rejected"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "",
      attachments: [file],
    }).pipe(Effect.flip);
    assert.equal(rejectedEdit._tag, "OrchestratorCommandRejectedError");
    assert.equal((yield* claimedFiles).length, beforeRejectedEdit);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const send = ThreadMessageIntake.sendToThread({
      commandId: CommandId.make("intake-send"),
      projectId,
      threadId: input.threadId,
      messageId: MessageId.make("intake-third"),
      text: "Third",
      attachments: [attachment],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* send;
    yield* send;
    const acceptedFiles = yield* claimedFiles;
    assert.equal(acceptedFiles.length, 4);
    const final = yield* threads.getThreadProjection(input.threadId);
    assert.equal(final.messages.length, 3);
    for (const message of final.messages) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: message.attachments[0]!,
      });
      assert.isNotNull(path);
      assert.deepEqual(yield* fs.readFile(path), new Uint8Array([1, 2, 3, 4]));
    }

    // Another client can close a question or delete the thread while the file uploads.
    yield* dispatchIntakeCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("intake-late-answer"),
      threadId: input.threadId,
      requestId: RuntimeRequestId.make("closed-question"),
      answers: { q: ["See file"] },
      attachmentsByQuestionId: { q: [file] },
    }).pipe(Effect.flip);
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("intake-delete"),
      threadId: input.threadId,
    });
    yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-late-send"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-late"),
      text: "See file",
      attachments: [file],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.sameMembers(yield* claimedFiles, acceptedFiles);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect.each([false, true])(
  "cancels tracked setup before provider work is released (renamed: %s)",
  (renamedBeforeCancel) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const namingStarted = yield* Deferred.make<void>();
      const namingInterrupted = yield* Deferred.make<void>();
      const renamed = yield* Deferred.make<void>();
      const harness = makeHarness({
        runSetup: () =>
          (renamedBeforeCancel ? Deferred.await(renamed) : Effect.void).pipe(
            Effect.andThen(Deferred.succeed(entered, undefined)),
            Effect.andThen(Effect.never),
          ),
        ...(renamedBeforeCancel
          ? {
              renameBranch: (input: { newBranch: string }) =>
                Deferred.succeed(renamed, undefined).pipe(Effect.as({ branch: input.newBranch })),
            }
          : {
              generateBranchName: () =>
                Deferred.succeed(namingStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(namingInterrupted, undefined)),
                ),
            }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const input = launchInput({
          command: "launch:cancel-tracked",
          thread: "thread:cancel-tracked",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const launched = yield* launches.launch(input);
        yield* Deferred.await(entered);
        if (!renamedBeforeCancel) yield* Deferred.await(namingStarted);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        if (!renamedBeforeCancel) yield* Deferred.await(namingInterrupted);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs[0]?.status, "failed");
        assert.isNull(projection.thread.worktreePath);
        assert.deepEqual(harness.deleteLocalBranch.mock.calls[0]?.[0], {
          cwd: "/repo",
          refName: renamedBeforeCancel
            ? "generated-branch"
            : harness.createWorktree.mock.calls[0]![0].newRefName!,
          force: true,
        });
        assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([false, true])(
  "publishes the renamed branch after background naming (group=%s)",
  (group) =>
    Effect.gen(function* () {
      const branchNameStarted = yield* Deferred.make<void>();
      const allowBranchName = yield* Deferred.make<void>();
      const preparationStarted = yield* Deferred.make<void>();
      const allowPreparation = yield* Deferred.make<void>();
      const setupObserved = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const temporaryWorkspace = {
        ...workspace,
        bindings: workspace.bindings.map((binding) => ({
          ...binding,
          launchBranch: "t3-multi-c0f1607c-a0f5-4557-a8bc-beafe1132278",
        })),
      };
      const harness = makeHarness({
        serverSettings: { branchNamePrefix: "t3" },
        ...(group
          ? {
              workspace: temporaryWorkspace,
              prepareWorkspace: () =>
                Deferred.succeed(preparationStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(allowPreparation)),
                  Effect.as({
                    workspace: temporaryWorkspace,
                    completion: Deferred.succeed(setupObserved, undefined).pipe(Effect.asVoid),
                    cancel: Effect.void,
                  }),
                ),
            }
          : {}),
        generateBranchName: () =>
          Deferred.succeed(branchNameStarted, undefined).pipe(
            Effect.andThen(Deferred.await(allowBranchName)),
            Effect.as({ branch: "generated-branch" }),
          ),
      });
      yield* Effect.gen(function* () {
        if (group) {
          const store = yield* ProjectStore.make;
          yield* store.apply({
            sequence: 1,
            eventId: EventId.make("project:group"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: project.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: modelSelection,
              scripts: [],
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              workspaceConfig: {
                version: 1,
                primaryRootId: workspace.primaryRootId,
                roots: workspace.bindings.map((binding) => ({
                  id: binding.rootId,
                  alias: binding.alias,
                  description: binding.description,
                  sourcePath: binding.sourcePathAtBind,
                  accessIntent: binding.accessIntent,
                  defaultSelected: true,
                })),
              },
            },
          });
        }
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:cancel-renaming",
            thread: "thread:cancel-renaming",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        if (group) {
          yield* Deferred.await(preparationStarted);
          yield* Deferred.await(branchNameStarted);
          assert.equal(
            (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "naming")
              ?.status,
            "running",
          );
          assert.equal(harness.generateBranchName.mock.calls.length, 1);
          yield* Deferred.succeed(allowPreparation, undefined);
        } else {
          yield* Deferred.await(branchNameStarted);
          assert.equal(
            (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "naming")
              ?.status,
            "running",
          );
        }
        if (!group) {
          yield* tracker.stream(launched.threadId).pipe(
            Stream.filter(
              (snapshot) =>
                snapshot?.stages.some(
                  (stage) => stage.id === "setup-script" && stage.status === "skipped",
                ) === true,
            ),
            Stream.runHead,
          );
        } else
          yield* threads
            .streamStoredEventsFrom({
              threadId: launched.threadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" && stored.event.payload.status === "starting",
              ),
              Stream.runHead,
            );
        const before = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(harness.createWorktree.mock.calls.length, group ? 0 : 1);
        assert.equal(harness.runSetup.mock.calls.length, group ? 0 : 1);
        assert.match(before.thread.branch!, group ? /^t3-multi-/ : /^t3\//);
        if (group) {
          yield* Deferred.await(setupObserved);
          assert.equal(
            (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "naming")
              ?.status,
            "running",
          );
        }
        yield* Deferred.succeed(allowBranchName, undefined);
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "thread.metadata-updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "thread.metadata-updated" &&
                stored.event.payload.branch === "generated-branch",
            ),
            Stream.runHead,
          );
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(after.thread.branch, "generated-branch");
        assert.equal(after.thread.worktreePath, before.thread.worktreePath);
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(harness.renameBranch.mock.calls.length, group ? 2 : 1);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "releases the workspace hold for a workspace-group thread before async setup completes",
  () =>
    Effect.gen(function* () {
      const finishAsyncSetup = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const harness = makeHarness({
        workspace,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(finishAsyncSetup),
            cancel: Effect.void,
          }),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProjectStore.make;
        yield* store.apply({
          sequence: 1,
          eventId: EventId.make("project:group-async-release"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            workspaceConfig: {
              version: 1,
              primaryRootId: workspace.primaryRootId,
              roots: workspace.bindings.map((binding) => ({
                id: binding.rootId,
                alias: binding.alias,
                description: binding.description,
                sourcePath: binding.sourcePathAtBind,
                accessIntent: binding.accessIntent,
                defaultSelected: true,
              })),
            },
          },
        });
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-async-release",
            thread: "thread:group-async-release",
            message: "First turn",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* threads
          .streamStoredEventsFrom({
            threadId: launched.threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "starting",
            ),
            Stream.runHead,
          );
        yield* tracker.awaitWorkspaceRelease(launched.threadId);
        assert.isFalse(yield* tracker.workspaceIsHeld(launched.threadId));
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

        // Complete turn 1 while async setup is still pending, then send a follow-up turn.
        const sink = yield* EventSink.EventSinkV2;
        const turn1 = (yield* threads.getThreadProjection(launched.threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:group-async-release:complete-1"),
              threadId: launched.threadId,
              runId: turn1.id,
              ...(turn1.rootNodeId === null ? {} : { nodeId: turn1.rootNodeId }),
              providerInstanceId: turn1.providerInstanceId,
              type: "run.updated",
              occurredAt: now,
              payload: { ...turn1, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        const followUp = yield* threads.sendToThread({
          commandId: CommandId.make("command:group-async-release:follow-up"),
          projectId,
          threadId: launched.threadId,
          messageId: MessageId.make("message:group-async-release:follow-up"),
          text: "Follow up while async setup is still running",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(followUp.delivery, "started");
        const afterFollowUp = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(afterFollowUp.runs[1]?.status, "starting");

        yield* Deferred.succeed(finishAsyncSetup, undefined);
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "queues a message sent during empty workspace-group provisioning and drains it after binding",
  () =>
    Effect.gen(function* () {
      const prepareStarted = yield* Deferred.make<void>();
      const finishPrepare = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const harness = makeHarness({
        workspace,
        prepareWorkspace: () =>
          Deferred.succeed(prepareStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishPrepare)),
            Effect.as({
              workspace,
              completion: Effect.void,
              cancel: Effect.void,
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProjectStore.make;
        yield* store.apply({
          sequence: 1,
          eventId: EventId.make("project:group-empty-queue"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            workspaceConfig: {
              version: 1,
              primaryRootId: workspace.primaryRootId,
              roots: workspace.bindings.map((binding) => ({
                id: binding.rootId,
                alias: binding.alias,
                description: binding.description,
                sourcePath: binding.sourcePathAtBind,
                accessIntent: binding.accessIntent,
                defaultSelected: true,
              })),
            },
          },
        });
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch(
          launchInput({
            command: "launch:group-empty-queue",
            thread: "thread:group-empty-queue",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(prepareStarted);
        const sent = yield* threads.sendToThread({
          commandId: CommandId.make("command:group-empty-queue:send"),
          projectId,
          threadId,
          messageId: MessageId.make("message:group-empty-queue:send"),
          text: "Start once group workspace is bound",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(sent.delivery, "queued");
        const queuedRunId = (yield* threads.getThreadProjection(threadId)).runs[0]!.id;

        const started = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "run.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRunId &&
                stored.event.payload.status === "starting",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.succeed(finishPrepare, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(started)));

        const after = yield* threads.getThreadProjection(threadId);
        assert.equal(after.thread.workspace?.id, workspace.id);
        assert.equal(after.runs[0]?.status, "starting");
        assert.equal(after.runs[0]?.workspaceRevisionId, workspace.id);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("interrupts overlapping branch naming when workspace provisioning fails", () =>
  Effect.gen(function* () {
    const namingStarted = yield* Deferred.make<void>();
    const namingInterrupted = yield* Deferred.make<void>();
    const workspace = workspaceFixture({ projectId });
    const harness = makeHarness({
      serverSettings: { branchNamePrefix: "t3" },
      workspace,
      prepareWorkspace: () =>
        Deferred.await(namingStarted).pipe(
          Effect.andThen(
            Effect.fail(
              new GitCommandError({
                operation: "fetch",
                command: "git fetch origin",
                cwd: "/repo",
                detail: "network unreachable",
              }),
            ),
          ),
        ),
      generateBranchName: () =>
        Deferred.succeed(namingStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(namingInterrupted, undefined)),
        ),
    });
    yield* Effect.gen(function* () {
      const store = yield* ProjectStore.make;
      yield* store.apply({
        sequence: 1,
        eventId: EventId.make("project:group-fail"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          workspaceConfig: {
            version: 1,
            primaryRootId: workspace.primaryRootId,
            roots: workspace.bindings.map((binding) => ({
              id: binding.rootId,
              alias: binding.alias,
              description: binding.description,
              sourcePath: binding.sourcePathAtBind,
              accessIntent: binding.accessIntent,
              defaultSelected: true,
            })),
          },
        },
      });
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:group-fail",
          thread: "thread:group-fail",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(namingInterrupted);
      const settled = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "failed"),
        Stream.runHead,
      );
      assert.equal(Option.isSome(settled), true);
      assert.equal(
        Option.getOrNull(settled)?.stages.find((stage) => stage.id === "naming")?.status,
        "skipped",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("finishes active workspace-group branch rename when prepared-run release fails", () =>
  Effect.gen(function* () {
    const firstRenameStarted = yield* Deferred.make<void>();
    const releaseFailed = yield* Deferred.make<void>();
    const workspace = workspaceFixture({ projectId });
    const temporaryWorkspace = {
      ...workspace,
      bindings: workspace.bindings.map((binding) => ({
        ...binding,
        launchBranch: "t3-multi-c0f1607c-a0f5-4557-a8bc-beafe1132278",
      })),
    };
    let renameCalls = 0;
    const harness = makeHarness({
      serverSettings: { branchNamePrefix: "t3" },
      workspace: temporaryWorkspace,
      renameBranch: (input) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          return Deferred.succeed(firstRenameStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFailed)),
            Effect.as({ branch: input.newBranch }),
          );
        }
        return Effect.succeed({ branch: input.newBranch });
      },
      dispatch: (command, dispatch) =>
        command.type === "prepared-run.release"
          ? Deferred.await(firstRenameStarted).pipe(
              Effect.andThen(Deferred.succeed(releaseFailed, undefined)),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Provider does not support multiple roots.",
                  }),
                ),
              ),
            )
          : dispatch(command),
    });
    yield* Effect.gen(function* () {
      const store = yield* ProjectStore.make;
      yield* store.apply({
        sequence: 1,
        eventId: EventId.make("project:group-release-fail"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          workspaceConfig: {
            version: 1,
            primaryRootId: workspace.primaryRootId,
            roots: workspace.bindings.map((binding) => ({
              id: binding.rootId,
              alias: binding.alias,
              description: binding.description,
              sourcePath: binding.sourcePathAtBind,
              accessIntent: binding.accessIntent,
              defaultSelected: true,
            })),
          },
        },
      });
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:group-release-fail",
          thread: "thread:group-release-fail",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const settled = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "failed"),
        Stream.runHead,
      );
      assert.equal(Option.isSome(settled), true);
      const snapshot = Option.getOrNull(settled)!;
      assert.equal(snapshot.stages.find((stage) => stage.id === "naming")?.status, "done");
      assert.equal(snapshot.branch, "generated-branch");
      assert.equal(harness.renameBranch.mock.calls.length, 2);
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(after.thread.branch, "generated-branch");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "releases the workspace hold before workspace-group async setup completion finishes",
  () =>
    Effect.gen(function* () {
      const completionGate = yield* Deferred.make<void>();
      const workspace = workspaceFixture({ projectId });
      const harness = makeHarness({
        workspace,
        prepareWorkspace: () =>
          Effect.succeed({
            workspace,
            completion: Deferred.await(completionGate),
            cancel: Effect.void,
          }),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProjectStore.make;
        yield* store.apply({
          sequence: 1,
          eventId: EventId.make("project:group-async-completion"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            workspaceConfig: {
              version: 1,
              primaryRootId: workspace.primaryRootId,
              roots: workspace.bindings.map((binding) => ({
                id: binding.rootId,
                alias: binding.alias,
                description: binding.description,
                sourcePath: binding.sourcePathAtBind,
                accessIntent: binding.accessIntent,
                defaultSelected: true,
              })),
            },
          },
        });
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:group-async-completion",
            thread: "thread:group-async-completion",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
              true,
          ),
          Stream.runHead,
        );
        assert.equal(yield* tracker.workspaceIsHeld(launched.threadId), false);
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
          "starting",
        );
        yield* Deferred.succeed(completionGate, undefined);
        const settled = yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        assert.equal(Option.isSome(settled), true);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["success", "failure"] as const)(
  "passes the current thread model (without thread options) as session fallback for branch naming (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const threadSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "priority" },
        ],
      };
      const harness = makeHarness({
        serverSettings: {
          branchNamePrefix: "t3",
          textGenerationModelSelection: claudeModelSelection,
        },
        generateBranchName: () =>
          outcome === "success"
            ? Effect.succeed({ branch: "fallback-name" })
            : Effect.fail(
                new TextGenerationError({
                  operation: "generateBranchName",
                  detail: "Unsupported model",
                }),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch({
          ...launchInput({
            command: "launch:fallback",
            thread: "thread:fallback",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          modelSelection: threadSelection,
        });
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs[0]?.status, "starting");
        if (outcome === "success") assert.equal(projection.thread.branch, "fallback-name");
        else assert.match(projection.thread.branch!, /^t3\//);
        assert.deepEqual(
          harness.generateBranchName.mock.calls.map(([input]) => ({
            modelSelection: input.modelSelection,
            sessionModelSelection: input.sessionModelSelection,
          })),
          [{ modelSelection: claudeModelSelection, sessionModelSelection: modelSelection }],
        );
        assert.deepEqual(projection.thread.modelSelection, threadSelection);
      }).pipe(Effect.provide(harness.layer));
    }),
);

// A project whose approved layout command leaves a line in `ran` each time it runs.
const withLayoutProject = <A, E>(
  test: (context: {
    readonly ran: Effect.Effect<string>;
    readonly harness: ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
  options: Omit<HarnessOptions, "taskFolders"> = {},
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-layout-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    const ran = path.join(tmp, "ran");
    yield* fileSystem.makeDirectory(shop);
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "launch@example.test"],
      ["config", "user.name", "Launch"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd: shop, args });
    }
    yield* fileSystem.writeFileString(
      path.join(shop, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
        },
      }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const harness = makeHarness({
        ...options,
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fileSystem.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
        harness,
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerGit)), Effect.scoped);
};

it.live(
  "a thread started through a link below full access gets no worktree from a project's layout command",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = Effect.fnUntraced(function* (
          name: string,
          access: "full-access" | "auto-accept-edits",
        ) {
          const launched = yield* launches.launch({
            ...launchInput({
              command: `launch:${name}`,
              thread: `thread:${name}`,
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access },
          });
          return yield* preparationSettled(launched.threadId);
        });

        const limited = yield* launch("limited", "auto-accept-edits");
        assert.equal(limited.runs[0]?.status, "failed");
        assert.isNull(limited.thread.worktreePath);
        assert.equal(yield* ran, "");

        // Preparing the same run again reads the link from the thread, not from a request.
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:limited:retry"),
          threadId: limited.thread.id,
          runId: limited.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: limited.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A first message sent into an empty thread the link started names no link; the
        // thread's own link still decides.
        const emptyThreadId = ThreadId.make("thread:limited-empty");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("launch:limited-empty:create"),
          threadId: emptyThreadId,
          projectId,
          title: "Linked",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin: {
            sessionId: "mcp-session:linked",
            label: "Linked laptop",
            access: "auto-accept-edits",
          },
        });
        yield* launches.launch({
          ...launchInput({
            command: "launch:limited-empty",
            thread: emptyThreadId,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-empty" },
          }),
          reuseExistingThread: true,
        });
        const reused = yield* preparationSettled(emptyThreadId);
        assert.equal(reused.runs[0]?.status, "failed");
        assert.isNull(reused.thread.worktreePath);
        assert.equal(yield* ran, "");

        const full = yield* launch("full", "full-access");
        assert.equal(full.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live(
  "an agent's launch runs a project's approved layout command only when the thread that asked is in Full access",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const asker = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
        ) {
          const threadId = ThreadId.make(`thread:asker-${name}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`asker:${name}`),
            threadId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          return threadId;
        });
        const launch = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
          senderThreadId?: ThreadId,
        ) {
          const input = launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          });
          const launched = yield* launches.launch({
            ...input,
            runtimeMode,
            initialMessage: {
              ...input.initialMessage!,
              ...(senderThreadId === undefined ? {} : { senderThreadId }),
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
          return yield* preparationSettled(launched.threadId);
        });

        // No thread asked, so the new thread's own modes stand in for whoever did.
        const unnamed = yield* launch("unnamed", "auto");
        assert.equal(unnamed.runs[0]?.status, "failed");
        assert.isNull(unnamed.thread.worktreePath);
        assert.equal(yield* ran, "");

        // The thread that asked decides, whatever modes it gave the new one.
        const below = yield* launch("below", "full-access", yield* asker("below", "auto"));
        assert.equal(below.runs[0]?.status, "failed");
        assert.equal(yield* ran, "");

        // Preparing the run again is still that thread's request.
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:below:retry"),
          threadId: below.thread.id,
          runId: below.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: below.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A thread that asked and can no longer be read is not replaced by the new one.
        const gone = yield* launch("gone", "full-access", ThreadId.make("thread:asker-gone"));
        assert.equal(gone.runs[0]?.status, "failed");
        assert.equal(yield* ran, "");

        // A Full access thread may start a narrower one in a worktree.
        const above = yield* launch("above", "auto", yield* asker("above", "full-access"));
        assert.equal(above.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live("a repeated launch is prepared for the thread that asked for the accepted one", () =>
  withLayoutProject(({ ran }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const asker = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "auto",
      ) {
        const threadId = ThreadId.make(`thread:asker-${name}`);
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`asker:${name}`),
          threadId,
          projectId,
          title: "Asker",
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return threadId;
      });
      const below = yield* asker("below", "auto");
      const above = yield* asker("above", "full-access");
      const input = launchInput({
        command: "launch:repeated",
        thread: "thread:repeated",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/repeated" },
      });
      // The launch as it was accepted, its run still waiting to be prepared: what a
      // server that stopped before preparing it holds when it starts again.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/repeated",
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
        initialMessage: {
          ...input.initialMessage!,
          senderThreadId: below,
          workspaceStrategy: input.workspaceStrategy,
        },
      });

      const repeated = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, senderThreadId: above },
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.isTrue(repeated.resumed);

      const settled = yield* preparationSettled(repeated.threadId);
      assert.equal(settled.messages[0]?.senderThreadId, below);
      assert.equal(settled.runs[0]?.status, "failed");
      assert.isNull(settled.thread.worktreePath);
      assert.equal(yield* ran, "");
    }),
  ),
);

it.live(
  "an agent's launch leaves a project's layout command unrun when the thread that asked leaves Full access before the worktree is made",
  () => {
    // Runs once the launch is being prepared, before its worktree is made.
    let whilePreparing: Effect.Effect<void> = Effect.void;
    return withLayoutProject(
      ({ ran }) =>
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const askerId = ThreadId.make("thread:asker");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("asker:create"),
            threadId: askerId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          whilePreparing = threads
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("asker:lower"),
              threadId: askerId,
              runtimeMode: "auto",
            })
            .pipe(Effect.orDie);
          const input = launchInput({
            command: "launch:lowered",
            thread: "thread:lowered",
            message: "Start",
            // Use the local-base path so the fixture pauses at hasCommit instead of a fetch.
            workspace: {
              type: "worktree",
              baseRef: "main",
              branch: "feature/lowered",
              startFromOrigin: false,
            },
          });
          const launched = yield* launches.launch({
            ...input,
            initialMessage: { ...input.initialMessage!, senderThreadId: askerId },
            createdBy: "agent",
            creationSource: "mcp",
          });

          const settled = yield* preparationSettled(launched.threadId);
          assert.equal(settled.runs[0]?.status, "failed");
          assert.isNull(settled.thread.worktreePath);
          assert.equal(yield* ran, "");
        }),
      { hasCommit: () => Effect.suspend(() => whilePreparing).pipe(Effect.as(false)) },
    );
  },
);

it.effect(
  "a worktree launch runs the project's setup script only with project command permission",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launch = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "approval-required",
        access?: "auto-accept-edits" | "full-access",
      ) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          }),
          runtimeMode,
          createdBy: "agent",
          creationSource: "mcp",
          ...(access === undefined
            ? {}
            : { linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access } }),
        });
        yield* preparationSettled(launched.threadId);
        return (yield* tracker.get(launched.threadId))?.stages.find(
          (stage) => stage.id === "setup-script",
        )?.status;
      });

      assert.equal(yield* launch("supervised", "approval-required"), "skipped");
      assert.equal(yield* launch("limited-link", "full-access", "auto-accept-edits"), "skipped");
      assert.equal(harness.runSetup.mock.calls.length, 0);

      yield* launch("full", "full-access", "full-access");
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

const concurrentTaskFolderUses = [
  "side chat",
  "side chat without a run",
  "independent launch",
] as const;

it.live.each(concurrentTaskFolderUses)("cancels task folder setup with %s", (concurrent) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-folders-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "launch-test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    // A project folder that is not a repository, holding two that are.
    const shop = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
    );
    const repositories = [path.join(shop, "api"), path.join(shop, "web")];
    for (const folder of repositories) {
      yield* fileSystem.makeDirectory(folder);
      yield* run(folder, "init", "-b", "main");
      yield* run(folder, "config", "user.email", "launch@example.test");
      yield* run(folder, "config", "user.name", "Launch");
      yield* fileSystem.writeFileString(path.join(folder, "README.md"), "start\n");
      yield* run(folder, "add", ".");
      yield* run(folder, "commit", "-m", "initial");
    }
    state.workspaceRoot = shop;
    state.trackedFolders = repositories.map((folder) => ({
      path: folder,
      name: path.basename(folder),
    }));
    const entered = yield* Deferred.make<void>();
    const parentId = ThreadId.make("thread:task-folder");
    const harness = makeHarness({
      taskFolders: layerTaskFolders,
      runSetup: ({ threadId }) =>
        threadId === parentId
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ status: "no-script" }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:task-folder",
          thread: parentId,
          ...(concurrent === "side chat without a run" ? {} : { message: "Start" }),
          workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
        }),
      );
      yield* Deferred.await(entered);

      const { thread, runs } = yield* threads.getThreadProjection(launched.threadId);
      if (concurrent === "side chat without a run") {
        assert.isEmpty(runs);
      } else {
        assert.equal(runs[0]?.status, "preparing");
        assert.equal(runs[0]?.workspacePreparation?.type, "worktree");
      }
      const taskFolder = yield* taskFolders.find(thread.worktreePath!);
      assert.equal(thread.worktreePath, taskFolder?.projectPath);
      assert.equal(thread.branch, "feature/launch");
      assert.sameMembers(
        taskFolder!.repositories.map((repository) => repository.repositoryPath),
        repositories,
      );
      for (const repository of taskFolder!.repositories) {
        assert.equal(
          yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature/launch",
        );
      }
      const stages = (yield* tracker.get(launched.threadId))!.stages;
      assert.deepEqual(
        stages.map((stage) => [stage.id, stage.status]),
        [
          ["naming", "skipped"],
          ["fetch", "skipped"],
          ["checkout", "done"],
          ["submodules", "skipped"],
          ["setup-script", "running"],
          ["agent", "pending"],
        ],
      );
      assert.match(stages[2]?.detail ?? "", /\(2 of 2\)$/);

      if (concurrent === "independent launch") {
        const checkoutPath = taskFolder!.repositories[0]!.worktreePath;
        const sentinel = path.join(checkoutPath, "sentinel.txt");
        const shared = yield* launches.launch(
          launchInput({
            command: "launch:existing-checkout",
            thread: "thread:existing-checkout",
            workspace: { type: "existing_worktree", worktreePath: checkoutPath },
          }),
        );
        assert.equal(shared.projection.thread.worktreePath, checkoutPath);
        yield* fileSystem.writeFileString(sentinel, "edit");
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(yield* fileSystem.readFileString(sentinel), "edit");
        assert.equal((yield* taskFolders.find(taskFolder!.root))?.root, taskFolder!.root);
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath,
          taskFolder!.projectPath,
        );
        const sideChatId = yield* forkSideChat(threads, launched.threadId, "after-cancellation");
        assert.equal(
          (yield* threads.getThreadProjection(sideChatId)).thread.worktreePath,
          taskFolder!.projectPath,
        );
        return;
      }
      const refused = yield* forkSideChat(threads, launched.threadId, "during-setup").pipe(
        Effect.flip,
      );
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.isTrue(yield* tracker.cancel(launched.threadId));

      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.isNull(yield* taskFolders.find(taskFolder!.root));
      assert.isFalse(yield* fileSystem.exists(taskFolder!.root));
      for (const folder of repositories) {
        assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
        assert.notInclude(yield* run(folder, "worktree", "list", "--porcelain"), taskFolder!.root);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit), Effect.scoped);
});

it.effect(
  "deletes a claimed worktree's branch when setup is cancelled before checkout returns",
  () =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.make<void>();
      const harness = makeHarness({
        createWorktree: (_input, options) =>
          (options?.progress?.onWorktreeClaimed?.("/repo-worktrees/feature") ?? Effect.void).pipe(
            Effect.andThen(Deferred.succeed(claimed, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:cancel-claimed",
            thread: "thread:cancel-claimed",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(claimed);
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(harness.removeWorktree.mock.calls[0]?.[0].path, "/repo-worktrees/feature");
        assert.equal(
          harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
          harness.createWorktree.mock.calls[0]?.[0].newRefName,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("starts the agent of a new worktree thread only after its branch is renamed", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const releasedAtRename = yield* Deferred.make<boolean>();
    let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
      renameBranch: (input) =>
        Effect.suspend(() => releaseEffects).pipe(
          Effect.flatMap((effects) => Deferred.succeed(releasedAtRename, effects.length > 0)),
          Effect.as({ branch: input.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:release-after-rename",
        thread: "thread:release-after-rename",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      releaseEffects = outbox
        .listByCommandId(CommandId.make(`${input.commandId}:release`))
        .pipe(Effect.orDie);
      const launched = yield* launches.launch(input);
      yield* Deferred.await(branchNameStarted);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some(
              (stage) => stage.id === "setup-script" && stage.status === "skipped",
            ) === true,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(allowBranchName, undefined);
      assert.isFalse(
        yield* Deferred.await(releasedAtRename),
        "the agent's run was released while its branch still had the temporary name",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("names a new worktree thread's branch while its worktree is being created", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const renamedTo = yield* Deferred.make<string>();
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.as({ branch: "generated-branch" }),
        ),
      createWorktree: (input) =>
        Deferred.await(branchNameStarted).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
      renameBranch: (input) =>
        Deferred.succeed(renamedTo, input.newBranch).pipe(Effect.as({ branch: input.newBranch })),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(
        launchInput({
          command: "launch:name-during-checkout",
          thread: "thread:name-during-checkout",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      assert.equal(yield* Deferred.await(renamedTo), "generated-branch");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent on the temporary branch when branch naming hangs", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      // A rate-limited provider retries until the CLI's own timeout, minutes later.
      generateBranchName: (input) =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          TextGenerationOperations.timeoutResponse({
            operation: "generateBranchName",
            responseTimeout: input.responseTimeout,
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-hangs",
          thread: "thread:rename-hangs",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      yield* TestClock.adjust("20 seconds");
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Timed out after 20 seconds.`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports submodule downloads as their own setup step", () =>
  Effect.gen(function* () {
    const progressReady =
      yield* Deferred.make<
        NonNullable<
          NonNullable<
            Parameters<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>[1]
          >["progress"]
        >
      >();
    const release = yield* Deferred.make<void>();
    const harness = makeHarness({
      createWorktree: (input, options) =>
        Deferred.succeed(progressReady, options?.progress ?? {}).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:submodule-progress",
          thread: "thread:submodule-progress",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const stage = (id: string) =>
        tracker
          .get(launched.threadId)
          .pipe(Effect.map((snapshot) => snapshot?.stages.find((entry) => entry.id === id)));
      const progress = yield* Deferred.await(progressReady);
      const line = (text: string) => progress.onSubmoduleLine?.(text) ?? Effect.void;

      yield* progress.onSubmodulesStarted?.() ?? Effect.void;
      yield* line("Receiving objects:  20% (2/10), 4.00 MiB | 1.50 MiB/s");
      yield* line("Receiving objects:  30% (3/10), 6.00 MiB | 1.50 MiB/s");
      assert.equal((yield* stage("checkout"))?.status, "done");
      assert.deepInclude(yield* stage("submodules"), {
        status: "running",
        detail: "Receiving objects: 20% (2/10), 4.00 MiB | 1.50 MiB/s",
      });

      yield* TestClock.adjust("1 second");
      yield* line("Receiving objects:  60% (6/10), 12.00 MiB | 1.50 MiB/s");
      assert.equal(
        (yield* stage("submodules"))?.detail,
        "Receiving objects: 60% (6/10), 12.00 MiB | 1.50 MiB/s",
      );

      yield* line("Submodule path 'vendor/o'hare': checked out 'abc'");
      yield* progress.onSubmodulesFinished?.({ ok: true, detail: null }) ?? Effect.void;
      yield* Deferred.succeed(release, undefined);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase !== "running"),
        Stream.runHead,
      );
      assert.deepInclude(yield* stage("submodules"), {
        status: "done",
        detail: "vendor/o'hare",
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(
  [true, false].flatMap((namingFirst) => [0, 1].map((exitCode) => ({ namingFirst, exitCode }))),
)(
  "observes async setup independently of naming (namingFirst=$namingFirst, exit=$exitCode)",
  ({ namingFirst, exitCode }) =>
    Effect.gen(function* () {
      const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
      const allowNaming = yield* Deferred.make<void>();
      const harness = makeHarness({
        serverSettings: { branchNamePrefix: "t3" },
        generateBranchName: () =>
          Deferred.await(allowNaming).pipe(Effect.as({ branch: "generated-branch" })),
        runSetup: () =>
          Effect.succeed({
            status: "started" as const,
            async: true,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup",
            cwd: "/repo-worktrees/feature",
            completion: Deferred.await(completion),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: `command:launch:async-${exitCode}`,
            thread: `thread:launch:async-${exitCode}`,
            message: "Start during setup",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        if (namingFirst) yield* Deferred.succeed(allowNaming, undefined);
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some((stage) =>
                namingFirst
                  ? stage.id === "agent" && stage.status === "done"
                  : stage.id === "setup-script" && stage.status === "running",
              ) === true,
          ),
          Stream.runHead,
        );
        const running = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(running.runs[0]?.status, namingFirst ? "starting" : "preparing");
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
        yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.stages.some(
                (stage) =>
                  stage.id === "setup-script" &&
                  stage.status === (exitCode === 0 ? "done" : "failed"),
              ) === true,
          ),
          Stream.runHead,
        );
        if (!namingFirst) {
          assert.equal(
            (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "naming")
              ?.status,
            "running",
          );
          yield* Deferred.succeed(allowNaming, undefined);
        }
        yield* tracker.stream(launched.threadId).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        const settled = yield* tracker.get(launched.threadId);
        assert.equal(
          settled?.stages.find((stage) => stage.id === "setup-script")?.status,
          exitCode === 0 ? "done" : "failed",
        );
        assert.deepInclude(
          settled?.stages.find((stage) => stage.id === "submodules"),
          { status: "skipped", detail: "none" },
        );
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
          "starting",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([0, 1])("releases an async setup before its completion with exit %s", (exitCode) =>
  Effect.gen(function* () {
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Deferred.await(completion),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:async-${exitCode}`,
          thread: `thread:launch:async-${exitCode}`,
          message: "Start during setup",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
            true,
        ),
        Stream.runHead,
      );
      const running = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(running.runs[0]?.status, "starting");
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      const sideChatId = yield* forkSideChat(threads, launched.threadId, "released-async-setup");
      assert.equal(
        (yield* threads.getThreadProjection(sideChatId)).thread.worktreePath,
        running.thread.worktreePath,
      );
      yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const settled = yield* tracker.get(launched.threadId);
      assert.equal(
        settled?.stages.find((stage) => stage.id === "setup-script")?.status,
        exitCode === 0 ? "done" : "failed",
      );
      assert.deepInclude(
        settled?.stages.find((stage) => stage.id === "submodules"),
        { status: "skipped", detail: "none" },
      );
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "starting",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["origin/master"])(
  "refuses a worktree in a non-Git project before checking base %s",
  (baseRef) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        git: { repositoryRoot: () => Effect.succeed(null) },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const result = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true },
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, ThreadLaunch.ThreadLaunchNotRepositoryError);
          assert.deepInclude(result.failure, {
            projectId,
            projectTitle: project.title,
            workspaceRoot: project.workspaceRoot,
          });
        }
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: { type: "root" } });
        yield* launches.checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/existing-worktree" },
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("runs a person's worktree request in a plain folder with nothing to check out", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      isGitRepository: (cwd) => Effect.succeed(cwd !== project.workspaceRoot),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const worktree = { type: "worktree", baseRef: "HEAD" } as const;
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: worktree }),
        { type: "root" },
      );
      // A repository keeps its worktree, and naming repositories still goes through the checks.
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({
          projectId: otherProjectId,
          workspaceStrategy: worktree,
        }),
        worktree,
      );
      const chosen = { ...worktree, repositories: [{ path: "/repo/api" }] };
      assert.deepEqual(
        yield* launches.resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: chosen }),
        chosen,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { name: "is missing", baseRef: "t3/renamed", startFromOrigin: false, origin: true },
])("refuses a new worktree whose base ref $name", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed(testCase.origin ? { remoteName: "origin", branchName: "main" } : null),
        hasRefNamed: () => Effect.succeed(false),
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const error = yield* launches
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: testCase.baseRef,
            startFromOrigin: testCase.startFromOrigin,
          },
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBaseRefError",
        projectId,
        baseRef: testCase.baseRef,
      });
      assert.equal(
        error.message,
        `Base ref "${testCase.baseRef}" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("accepts a base ref only a selected repository inside a Git project folder has", () =>
  Effect.gen(function* () {
    const app = "/repo/app";
    const harness = makeHarness({
      hasCommit: ({ cwd, refName }) =>
        Effect.succeed(refName === "HEAD" || (cwd === app && refName === "origin/release")),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: { hasRefNamed: ({ cwd }) => Effect.succeed(cwd === app) },
      taskFolders: Layer.mock(TaskFolders.TaskFolders)({
        plan: () =>
          Effect.succeed({
            projectId,
            projectRoot: project.workspaceRoot,
            projectIsRepository: true,
            anchor: project.workspaceRoot,
            repositories: [{ path: app, name: "app" }],
            trackedRepositories: [app],
            laysOutFolder: false,
          }),
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.checkWorktreeBase({
        projectId,
        workspaceStrategy: {
          type: "worktree",
          baseRef: "origin/release",
          startFromOrigin: true,
          branch: "fix/example",
          repositories: [{ path: app }],
        },
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("refuses a new worktree whose explicit branch already exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-branch-exists-" });
    const cwd = `${directory}/repo`;
    const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
    yield* fs.makeDirectory(cwd);
    const command = (args: string[]) => git.execute({ operation: "launch-test", cwd, args });
    yield* command(["init", "-b", "main"]);
    yield* command(["config", "user.name", "Test"]);
    yield* command(["config", "user.email", "test@example.test"]);
    yield* command(["commit", "--allow-empty", "-m", "initial"]);
    yield* command(["branch", "feature/idle"]);
    yield* command(["branch", temporaryBranch]);
    // Resolves as `refs/heads/feature/tagged` although no such branch exists.
    yield* command(["tag", "refs/heads/feature/tagged"]);
    yield* command(["worktree", "add", "-b", "feature/taken", `${directory}/taken`]);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        command(["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: { listLocalBranchNames: () => git.listLocalBranchNames(cwd) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const check = (branch: string, baseRef = "main") =>
        launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (error) => [branch, error._tag],
            }),
          );
      assert.deepEqual(
        yield* Effect.forEach(
          ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
          (branch) => check(branch),
        ),
        [
          ["feature/idle", "ThreadLaunchBranchExistsError"],
          ["feature/taken", "ThreadLaunchBranchExistsError"],
          [temporaryBranch, "ThreadLaunchBranchExistsError"],
          ["feature/fresh", "accepted"],
          ["feature/tagged", "accepted"],
        ],
      );
      // A `:/text` base skips the base check but not the branch check.
      assert.deepEqual(yield* check("feature/taken", ":/initial"), [
        "feature/taken",
        "ThreadLaunchBranchExistsError",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-branch-exists-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([{ requested: "werkstatt/baseline", blocking: "werkstatt" }])(
  "refuses a new worktree branch $requested that collides with branch $blocking",
  (testCase) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        hasCommit: () => Effect.succeed(true),
        git: { listLocalBranchNames: () => Effect.succeed(["main", "werkstatt", "foo/bar"]) },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const workspace = {
          type: "worktree" as const,
          baseRef: "main",
          branch: testCase.requested,
        };
        const commandId = CommandId.make("launch:branch-conflict");
        const check = (branch: string) =>
          launches.checkWorktreeBase({
            commandId,
            projectId,
            workspaceStrategy: { ...workspace, branch },
          });
        yield* check("werkstatt-baseline");
        const error = yield* check(testCase.requested).pipe(Effect.flip);
        assert.deepInclude(error, {
          _tag: "ThreadLaunchBranchConflictError",
          branch: testCase.requested,
          conflictingBranch: testCase.blocking,
        });
        yield* launches.launch(
          launchInput({ command: commandId, thread: "thread:branch-conflict", workspace }),
        );
        yield* check(testCase.requested);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "rejects dispatches after an empty workspace-group launch fails with no run, then recovers on workspace move",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = workspaceFixture({ projectId });
        const harness = makeHarness({
          workspace,
          prepareWorkspace: () =>
            Effect.fail(
              new GitCommandError({
                operation: "worktreeAdd",
                command: "git worktree add",
                cwd: project.workspaceRoot,
                detail: "worktree setup failed",
              }),
            ),
        });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const movedWorktreePath = yield* fs.makeTempDirectoryScoped();
          const store = yield* ProjectStore.make;
          yield* store.apply({
            sequence: 1,
            eventId: EventId.make("project:group-empty-fail"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: project.createdAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: modelSelection,
              scripts: [],
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              workspaceConfig: {
                version: 1,
                primaryRootId: workspace.primaryRootId,
                roots: workspace.bindings.map((binding) => ({
                  id: binding.rootId,
                  alias: binding.alias,
                  description: binding.description,
                  sourcePath: binding.sourcePathAtBind,
                  accessIntent: binding.accessIntent,
                  defaultSelected: true,
                })),
              },
            },
          });
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const launched = yield* launches.launch(
            launchInput({
              command: "launch:group-empty-fail",
              thread: "thread:group-empty-fail",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          );
          yield* tracker.awaitWorkspaceRelease(launched.threadId);
          yield* tracker.stream(launched.threadId).pipe(
            Stream.filter((snapshot) => snapshot?.phase === "failed"),
            Stream.runHead,
          );
          assert.isNotNull(yield* tracker.workspaceFailure(launched.threadId));

          const sendFailure = yield* threads
            .sendToThread({
              commandId: CommandId.make("command:group-empty-fail:send-1"),
              projectId,
              threadId: launched.threadId,
              messageId: MessageId.make("message:group-empty-fail:send-1"),
              text: "Must be rejected",
              attachments: [],
              mode: "auto",
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.flip);
          assert.equal(sendFailure._tag, "OrchestratorCommandRejectedError");
          assert.match(String(sendFailure.cause), /worktree could not be created/i);
          assert.isEmpty((yield* threads.getThreadProjection(launched.threadId)).runs);

          const resumeFailure = yield* threads
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make("command:group-empty-fail:resume"),
              threadId: launched.threadId,
            })
            .pipe(Effect.flip);
          assert.equal(resumeFailure._tag, "OrchestratorDispatchError");
          assert.match(String(resumeFailure.cause), /Retry worktree setup or choose a workspace/);

          yield* threads.dispatch({
            type: "thread.workspace.move",
            commandId: CommandId.make("command:group-empty-fail:move"),
            threadId: launched.threadId,
            projectId,
            expectedProjectId: projectId,
            expectedWorktreePath: null,
            worktreePath: movedWorktreePath,
          });
          assert.isNull(yield* tracker.workspaceFailure(launched.threadId));

          const recovered = yield* threads.sendToThread({
            commandId: CommandId.make("command:group-empty-fail:send-2"),
            projectId,
            threadId: launched.threadId,
            messageId: MessageId.make("message:group-empty-fail:send-2"),
            text: "Start after move",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(recovered.delivery, "started");
          const after = yield* threads.getThreadProjection(launched.threadId);
          assert.lengthOf(after.runs, 1);
          assert.equal(after.runs[0]?.status, "starting");
        }).pipe(Effect.provide(Layer.mergeAll(harness.layer, NodeServices.layer)));
      }),
    ),
);

it.effect("keeps async worktree setup running when the released run is stopped", () =>
  Effect.gen(function* () {
    const finishGroupAsyncSetup = yield* Deferred.make<void>();
    const cancelGroupPrepare = vi.fn(() => Effect.void);
    const workspace = workspaceFixture({ projectId });
    const groupHarness = makeHarness({
      workspace,
      prepareWorkspace: () =>
        Effect.succeed({
          workspace,
          completion: Deferred.await(finishGroupAsyncSetup),
          cancel: Effect.suspend(() => cancelGroupPrepare()),
        }),
    });
    yield* Effect.gen(function* () {
      const store = yield* ProjectStore.make;
      yield* store.apply({
        sequence: 1,
        eventId: EventId.make("project:group-stop-after-release"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          workspaceConfig: {
            version: 1,
            primaryRootId: workspace.primaryRootId,
            roots: workspace.bindings.map((binding) => ({
              id: binding.rootId,
              alias: binding.alias,
              description: binding.description,
              sourcePath: binding.sourcePathAtBind,
              accessIntent: binding.accessIntent,
              defaultSelected: true,
            })),
          },
        },
      });
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:group-stop-after-release",
          thread: "thread:group-stop-after-release",
          message: "First turn",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* threads
        .streamStoredEventsFrom({
          threadId: launched.threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status === "starting",
          ),
          Stream.runHead,
        );
      yield* tracker.awaitWorkspaceRelease(launched.threadId);
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:group-stop-after-release"),
        threadId: launched.threadId,
      });
      yield* threads
        .streamStoredEventsFrom({
          threadId: launched.threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
      assert.equal(cancelGroupPrepare.mock.calls.length, 0);
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

      yield* Deferred.succeed(finishGroupAsyncSetup, undefined);
      const settled = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(Option.getOrNull(settled)?.phase, "done");
      assert.equal(cancelGroupPrepare.mock.calls.length, 0);
    }).pipe(Effect.provide(groupHarness.layer));

    const finishSingleAsyncSetup = yield* Deferred.make<{
      exitCode: number | null;
      durationMs: number;
    }>();
    const singleHarness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup-async-stop",
          cwd: "/repo-worktrees/feature",
          completion: Deferred.await(finishSingleAsyncSetup),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:single-stop-after-release",
          thread: "thread:single-stop-after-release",
          message: "Start during async setup",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
            true,
        ),
        Stream.runHead,
      );
      yield* tracker.awaitWorkspaceRelease(launched.threadId);
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:single-stop-after-release"),
        threadId: launched.threadId,
      });
      yield* threads
        .streamStoredEventsFrom({
          threadId: launched.threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.event.payload.status === "interrupted" ||
                stored.event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
      assert.equal(singleHarness.closeTerminal.mock.calls.length, 0);
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");

      yield* Deferred.succeed(finishSingleAsyncSetup, { exitCode: 0, durationMs: 1 });
      const settled = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(Option.getOrNull(settled)?.phase, "done");
      assert.equal(
        Option.getOrNull(settled)?.stages.find((stage) => stage.id === "setup-script")?.status,
        "done",
      );
      assert.equal(singleHarness.closeTerminal.mock.calls.length, 0);
    }).pipe(Effect.provide(singleHarness.layer));
  }),
);
