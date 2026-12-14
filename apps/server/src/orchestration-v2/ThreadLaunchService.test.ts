import { setupMarkers } from "../../../../scripts/lib/worktree-setup-proof.ts";
// @effect-diagnostics nodeBuiltinImport:off - the dependency publisher takes a native Promise installer.
import * as NodeFSP from "node:fs/promises";
import { installWorktreeDependencies } from "../../../../scripts/lib/install-worktree-dependencies.ts";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { GitCommandError, TextGenerationError } from "@t3tools/contracts/git";
import { OrchestrationV2ThreadProjectionJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as DocumentText from "../provider/DocumentText.ts";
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
import { ownedQuotaRoute } from "./autoCoordinatorAccount.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { LaunchJournal, type LaunchMilestone } from "../scheduledTasks/LaunchJournal.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { originalDemandId } from "./demandId.ts";
import {
  HERE_ENVIRONMENT_ID,
  layerSharedTaskIdentities,
} from "../scheduledTasks/sharedTaskTestLayers.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { TextGenerationAttribution } from "../textGeneration/TextGenerationUsage.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";

const isAutoRouteUnavailableError = Schema.is(Orchestrator.OrchestratorAutoRouteUnavailableError);
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  writeMarkedWorktreeLayout,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import { layerNoTaskFolders, layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as WorkspaceGuard from "../workspace/WorkspaceGuard.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  GIT_REMOTE_TIMED_OUT_DETAIL,
  GIT_REMOTE_UNREACHABLE_DETAIL,
} from "../vcs/GitVcsDriverCore.ts";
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
  readonly accountRouting?: Layer.Layer<AccountRouting.AccountRouting>;
  readonly quotaRouting?: Layer.Layer<AutoQuotaRouting.AutoQuotaRouting>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = SqlitePersistence.layerMemory;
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
    Layer.provide(options.accountRouting ?? Layer.empty),
    Layer.provide(options.quotaRouting ?? Layer.empty),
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
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      getWithRepositoryIdentity: () => Effect.die("unused"),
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
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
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
    MemoryAdmission.layerTest(),
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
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
              dispatch: (command, recorder, arrivedAtMs) =>
                interceptDispatch(command, (next) => threads.dispatch(next, recorder, arrivedAtMs)),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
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
              orderKey: null,
              orderedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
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
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ),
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

// Advances the clock past the scheduler's tick and waits until the task shows `done`: the clock
// passing the tick does not mean its forked run has finished writing.
const tickUntil = (done: (task: ScheduledTask) => boolean) =>
  Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const shown = yield* tasks.subscribeList().pipe(
      Stream.map((list) => list.tasks[0]!),
      Stream.filter(done),
      Stream.runHead,
      Effect.forkChild,
    );
    yield* TestClock.adjust("6 seconds");
    const found = yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(shown), "10 seconds"));
    if (Option.isSome(found) && Option.isSome(found.value)) return found.value.value;
    return assert.fail(
      `The task never reached the awaited state: ${JSON.stringify((yield* tasks.list()).tasks[0])}`,
    );
  });

// Polls the scheduler at `time` until the task shows `done`. Closing the scheduler before its run
// finished writing would cut that run.
const pollScheduler = <E, R>(
  scheduler: Layer.Layer<ScheduledTasks.ScheduledTaskService, E, R>,
  time: number,
  done: (task: ScheduledTask) => boolean,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(time);
    return yield* tickUntil(done).pipe(Effect.provide(scheduler));
  });

/** No run in flight and the occurrence `due` names is used up, so a run it started has finished. */
const settledPast = (due: string) => (task: ScheduledTask) =>
  task.lastRunStatus !== "running" && task.nextRunAt !== due;

const replayScenarios = [
  "restart replay",
  "unknown",
  "unknown catch-up rewrite",
  "accepted unknown cursor",
  "accepted late retry",
  "failure before receipt",
  "failure before receipt, history write lost",
] as const;
it.effect.each(
  replayScenarios.flatMap((mode) =>
    (["existing", "new"] as const).map((target) => ({ mode, target })),
  ),
)("one durable scheduled dispatch after $mode in $target threads", ({ mode, target }) => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const sql = yield* SqlClient.SqlClient;
    const attempts: string[] = [];
    const held = mode === "accepted late retry";
    const old = mode.startsWith("accepted ");
    const unknown = mode.includes("unknown");
    const failsFirst = mode.startsWith("failure before receipt");
    const historyLost = mode.endsWith("history write lost");
    const scheduler = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          layerSharedTaskIdentities(),
          ManagedPolicy.layerTest(),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            ...threads,
            sendToThread: (input) =>
              Effect.suspend(() => {
                attempts.push(input.commandId);
                if (failsFirst && attempts.length === 1)
                  return Effect.die("transient failure before receipt");
                return threads.sendToThread(input);
              }),
          }),
          Layer.succeed(ThreadLaunch.ThreadLaunchService, {
            ...launches,
            launch: (input) =>
              Effect.suspend(() => {
                attempts.push(input.commandId);
                if (failsFirst && attempts.length === 1)
                  return Effect.die("transient failure before receipt");
                return launches.launch(input);
              }),
          }),
        ),
      ),
    );
    const due = DateTime.makeZonedUnsafe(
      { year: 1970, month: 1, day: 2, hour: 7 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    const slot = DateTime.toEpochMillis(due);
    const when = slot + (held ? 60 * 60_000 : unknown ? 25 * 60_000 : 0);
    const scheduledFor = DateTime.formatIso(DateTime.makeUnsafe(when));
    const id = ScheduledTaskId.make("daily-replay");
    yield* TestClock.setTime(slot - 60_000);
    const bound =
      target === "existing"
        ? (yield* launches.launch(launchInput({ command: "setup", thread: "thread:bound" })))
            .threadId
        : null;
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      yield* tasks.upsert(
        {
          id,
          title: "Daily",
          prompt: "Daily check",
          enabled: true,
          maxLiveRuns: 4,
          schedule: { type: "fixed_time", timeOfDay: "07:00" },
          projectId,
          threadId: bound,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
        },
        ScheduledTasks.CHANGED_IN_APP,
      );
    }).pipe(Effect.provide(scheduler));
    const firstSlot = DateTime.formatIso(DateTime.makeUnsafe(slot));
    const [row] = yield* sql<{
      incarnation_id: string;
    }>`SELECT incarnation_id FROM scheduled_tasks WHERE task_id = ${id}`;
    const demand = held
      ? originalDemandId(
          "scheduled-task",
          HERE_ENVIRONMENT_ID,
          id,
          row!.incarnation_id,
          "scheduled",
          firstSlot,
        )
      : null;
    const zone = DateTime.zoneMakeLocal().id;
    const evidence = held
      ? { at: firstSlot, timeZone: zone, schedule: { type: "fixed_time", timeOfDay: "07:00" } }
      : null;
    const cursor = () =>
      sql`UPDATE scheduled_tasks SET next_run_at = ${scheduledFor}, usage_hold_json = ${held || unknown ? JSON.stringify({ until: scheduledFor, heldOccurrence: evidence }) : null} WHERE task_id = ${id}`;
    const poll = (time: number) => pollScheduler(scheduler, time, settledPast(scheduledFor));
    yield* cursor();
    if (old) {
      const earlier = held ? slot + 25 * 60_000 : when;
      const earlierFor = DateTime.formatIso(DateTime.makeUnsafe(earlier));
      const key = `${id}:${earlier}:scheduled`;
      const commandId = CommandId.make(`scheduled-task:${key}`);
      const message = {
        messageId: MessageId.make(`scheduled-task-message:${key}`),
        demandId: demand,
        scheduledTaskId: id,
        text: "Daily check",
        attachments: [],
      };
      const threadId =
        bound ??
        (yield* launches.launch({
          ...launchInput({ command: commandId, thread: "thread:older" }),
          initialMessage: message,
        })).threadId;
      if (bound !== null)
        yield* threads.sendToThread({
          ...message,
          projectId,
          threadId,
          commandId,
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
      yield* sql`INSERT INTO scheduled_task_runs (run_id,task_id,trigger,scheduled_for,started_at,thread_id,outcome)
          VALUES (${key},${id},'scheduled',${earlierFor},${earlierFor},${threadId},'succeeded')`;
    } else {
      const first = yield* poll(when);
      assert.equal(first.lastRunStatus, failsFirst ? "failed" : "succeeded");
    }
    // Run history is best-effort: the retry's reopen of the failed run can be lost, and that run's
    // old result must not then stand in for the retry's own.
    if (historyLost)
      yield* sql`CREATE TRIGGER lose_run_reopen BEFORE UPDATE OF outcome ON scheduled_task_runs
        WHEN NEW.outcome = 'running' BEGIN SELECT RAISE(ABORT, 'history write lost'); END`;
    yield* cursor();
    const last = yield* poll(when + (mode === "unknown catch-up rewrite" ? 15 * 60_000 : 8000));
    const history =
      yield* sql`SELECT run_id,trigger,scheduled_for,outcome,thread_id FROM scheduled_task_runs WHERE task_id = ${id} ORDER BY rowid`;
    const receipts =
      yield* sql`SELECT command_id FROM orchestration_command_receipts WHERE command_id LIKE 'scheduled-task:%' AND command_type IN ('thread.create', 'message.dispatch') AND status = 'accepted'`;
    const shells = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    const projections = yield* Effect.forEach(shells, (shell) =>
      threads.getThreadProjection(shell.id),
    );
    const messages = projections.flatMap((p) => p.messages);
    assert.equal(last.lastRunStatus, "succeeded");
    assert.lengthOf(receipts, 1);
    assert.lengthOf(messages, 1);
    assert.lengthOf(shells, 1);
    assert.lengthOf(history, 1);
    assert.equal(history[0]?.outcome, historyLost ? "failed" : "succeeded");
    assert.equal(history[0]?.thread_id, historyLost ? null : shells[0]!.id);
    // A replay keeps the demand an older version delivered with. An occurrence the hold cannot
    // name, sent now, still serves a demand: the one its run record names.
    if (unknown)
      assert.deepEqual(
        projections.flatMap((p) => p.runs.map((r) => r.demandId)),
        [
          old
            ? null
            : originalDemandId(
                "scheduled-task",
                HERE_ENVIRONMENT_ID,
                id,
                String(history[0]?.run_id).replace(/:catch_up$/, ":scheduled"),
              ),
        ],
      );
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  "before the replay",
  "after the replay",
  "after a restart cut the replay",
] as const)(
  "the task keeps a delivered run's reported result when its chat reports %s",
  (order) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sql = yield* SqlClient.SqlClient;
      // While set, a launch never finishes, so closing the scheduler cuts the run as a restart does.
      let cutLaunch = false;
      const scheduler = ScheduledTasks.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Scheduler.layer,
            layerSharedTaskIdentities(),
            ManagedPolicy.layerTest(),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.succeed(ThreadLaunch.ThreadLaunchService, {
              ...launches,
              launch: (input) => (cutLaunch ? Effect.never : launches.launch(input)),
            }),
          ),
        ),
      );
      const report = (threadId: ThreadId, outcome: "completed" | "incomplete", summary: string) =>
        Effect.gen(function* () {
          const tasks = yield* ScheduledTasks.ScheduledTaskService;
          return yield* tasks.reportRunResult({ threadId, outcome, summary });
        }).pipe(Effect.provide(scheduler));
      const slot = DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe(
          { year: 1970, month: 1, day: 2, hour: 7 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      );
      const id = ScheduledTaskId.make("daily-reported");
      yield* TestClock.setTime(slot - 60_000);
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* tasks.upsert(
          {
            id,
            title: "Daily",
            prompt: "Daily check",
            enabled: true,
            maxLiveRuns: 4,
            schedule: { type: "fixed_time", timeOfDay: "07:00" },
            projectId,
            threadId: null,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          },
          ScheduledTasks.CHANGED_IN_APP,
        );
      }).pipe(Effect.provide(scheduler));
      const due = DateTime.formatIso(DateTime.makeUnsafe(slot));
      const cursor = () =>
        sql`UPDATE scheduled_tasks SET next_run_at = ${due} WHERE task_id = ${id}`;
      const poll = (time: number) => pollScheduler(scheduler, time, settledPast(due));
      const history = () =>
        sql<{
          outcome: string;
          thread_id: string | null;
          reported_outcome: string | null;
          reported_summary: string | null;
        }>`SELECT outcome, thread_id, reported_outcome, reported_summary FROM scheduled_task_runs WHERE task_id = ${id}`;
      yield* cursor();
      assert.equal((yield* poll(slot)).lastRunStatus, "succeeded");
      const [delivered] = yield* history();
      const chat = ThreadId.make(delivered!.thread_id!);
      const blocked = "Blocked: the market API was down.";
      if (order === "before the replay") yield* report(chat, "incomplete", blocked);
      // As a replay does: the cursor names the delivered occurrence again, so it dispatches under the same run id.
      yield* cursor();
      cutLaunch = order === "after a restart cut the replay";
      // A cut replay stays running: the poll waits for it to start, then closing the scheduler cuts it.
      let settled = yield* cutLaunch
        ? pollScheduler(scheduler, slot + 8000, (task) => task.lastRunStatus === "running")
        : poll(slot + 8000);
      cutLaunch = false;
      if (order !== "before the replay") {
        // The replay started after the delivered run; the task still names that run, and once a
        // restart recovers it, takes that run's result rather than the cut.
        const recovered = yield* poll(slot + 16000);
        assert.equal(recovered.lastRunStatus, "succeeded");
        assert.equal(recovered.lastRunError, null);
        yield* report(chat, "incomplete", blocked);
        settled = yield* poll(slot + 24000);
      }
      assert.equal(settled.lastRunStatus, "failed");
      assert.equal(settled.lastRunError, blocked);
      assert.deepEqual(yield* history(), [
        {
          outcome: "failed",
          thread_id: chat,
          reported_outcome: "incomplete",
          reported_summary: blocked,
        },
      ]);
      const shells = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      const projections = yield* Effect.forEach(shells, (shell) =>
        threads.getThreadProjection(shell.id),
      );
      assert.lengthOf(
        projections.flatMap((p) => p.messages),
        1,
      );
      const refused = yield* Effect.flip(report(chat, "completed", "Checked."));
      assert.equal(refused.message, "This run already reported its result.");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "a replay that cannot name its delivered run leaves the task on that run, still due",
  () => {
    const harness = makeHarness();
    const scheduler = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          layerSharedTaskIdentities(),
          ManagedPolicy.layerTest(),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const slot = DateTime.toEpochMillis(
        DateTime.makeZonedUnsafe(
          { year: 1970, month: 1, day: 2, hour: 7 },
          { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
        ),
      );
      const id = ScheduledTaskId.make("daily-named");
      yield* TestClock.setTime(slot - 60_000);
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        yield* tasks.upsert(
          {
            id,
            title: "Daily",
            prompt: "Daily check",
            enabled: true,
            maxLiveRuns: 4,
            schedule: { type: "fixed_time", timeOfDay: "07:00" },
            projectId,
            threadId: null,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          },
          ScheduledTasks.CHANGED_IN_APP,
        );
      }).pipe(Effect.provide(scheduler));
      const due = DateTime.formatIso(DateTime.makeUnsafe(slot));
      const cursor = () =>
        sql`UPDATE scheduled_tasks SET next_run_at = ${due} WHERE task_id = ${id}`;
      const history = () =>
        sql<{
          run_id: string;
          outcome: string;
          thread_id: string | null;
        }>`SELECT run_id, outcome, thread_id FROM scheduled_task_runs WHERE task_id = ${id}`;
      yield* cursor();
      assert.equal(
        (yield* pollScheduler(scheduler, slot, settledPast(due))).lastRunStatus,
        "succeeded",
      );
      const delivered = yield* history();
      // Stands in for a restart between marking the replay running and naming the run it delivered:
      // either way the naming is lost, and the mark must not outlive it.
      yield* sql`CREATE TRIGGER lose_run_naming BEFORE UPDATE OF last_run_id ON scheduled_tasks
      WHEN NEW.last_run_id IN (SELECT run_id FROM scheduled_task_runs WHERE thread_id IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'run naming lost'); END`;
      yield* cursor();
      yield* TestClock.setTime(slot + 8000);
      const afterLoss = yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        // The failed attempt's release announces a change, whether or not it found the task running.
        const announced = yield* tasks.subscribeList().pipe(
          Stream.drop(1),
          Stream.map((list) => list.tasks[0]!),
          Stream.filter((task) => task.lastRunStatus !== "running"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust("6 seconds");
        return Option.getOrThrow(
          Option.flatten(
            yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(announced), "10 seconds")),
          ),
        );
      }).pipe(Effect.provide(scheduler));
      assert.equal(afterLoss.lastRunStatus, "succeeded");
      assert.equal(afterLoss.lastRunError, null);
      assert.equal(afterLoss.nextRunAt, due);
      yield* sql`DROP TRIGGER lose_run_naming`;
      const replayed = yield* pollScheduler(scheduler, slot + 16000, settledPast(due));
      assert.equal(replayed.lastRunStatus, "succeeded");
      assert.deepEqual(yield* history(), delivered);
      const shells = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      const projections = yield* Effect.forEach(shells, (shell) =>
        threads.getThreadProjection(shell.id),
      );
      assert.lengthOf(
        projections.flatMap((p) => p.messages),
        1,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["existing", "new"] as const)(
  "replays fixed-time receipts only within the same task incarnation in %s threads",
  (target) => {
    const harness = makeHarness();
    const scheduler = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          layerSharedTaskIdentities(),
          ManagedPolicy.layerTest(),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sql = yield* SqlClient.SqlClient;
      const due = DateTime.makeZonedUnsafe(
        { year: 1970, month: 1, day: 2, hour: 7 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
      const at = DateTime.toEpochMillis(due);
      yield* TestClock.setTime(at - 1_000);
      const bound =
        target === "existing"
          ? (yield* launches.launch(
              launchInput({ command: "command:setup", thread: "thread:bound" }),
            )).threadId
          : null;
      const scheduledFor = DateTime.formatIso(DateTime.toUtc(due));
      const id = ScheduledTaskId.make("recreated");
      const expected: string[] = [];
      for (const replace of [false, true]) {
        yield* TestClock.setTime(at - 1_000);
        yield* Effect.gen(function* () {
          const tasks = yield* ScheduledTasks.ScheduledTaskService;
          if (replace) yield* tasks.delete({ id });
          yield* tasks.upsert(
            {
              id,
              title: "Daily",
              prompt: "Daily check",
              enabled: true,
              maxLiveRuns: 2,
              schedule: { type: "fixed_time", timeOfDay: "07:00" },
              projectId,
              threadId: bound,
              workspaceStrategy: { type: "root" },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
            },
            ScheduledTasks.CHANGED_IN_APP,
          );
          const [row] = yield* sql<{
            incarnation_id: string;
          }>`SELECT incarnation_id FROM scheduled_tasks WHERE task_id = ${id}`;
          const demandId = originalDemandId(
            "scheduled-task",
            HERE_ENVIRONMENT_ID,
            id,
            row!.incarnation_id,
            "scheduled",
            scheduledFor,
          );
          expected.push(demandId);
          if (!replace) {
            const oldRun = `${id}:${at}:scheduled`;
            const commandId = CommandId.make(`scheduled-task:${oldRun}`);
            const message = {
              messageId: MessageId.make(`scheduled-task-message:${oldRun}`),
              demandId,
              scheduledTaskId: id,
              text: "Daily check",
              attachments: [],
            };
            const threadId =
              bound ??
              (yield* launches.launch({
                ...launchInput({ command: commandId, thread: "thread:legacy" }),
                initialMessage: message,
              })).threadId;
            if (bound !== null)
              yield* threads.sendToThread({
                projectId,
                threadId,
                commandId,
                ...message,
                mode: "queue",
                createdBy: "user",
                creationSource: "web",
              });
            yield* sql`INSERT INTO scheduled_task_runs (run_id,task_id,trigger,scheduled_for,started_at,thread_id,outcome)
              VALUES (${oldRun}, ${id}, 'scheduled', ${scheduledFor}, ${scheduledFor}, ${threadId}, 'succeeded')`;
          }
          assert.equal((yield* tickUntil(settledPast(scheduledFor))).runCount, 1);
          // Replay the same occurrence at a different dispatch time, including after recreation.
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${scheduledFor} WHERE task_id = ${id}`;
          assert.equal((yield* tickUntil(settledPast(scheduledFor))).lastRunStatus, "succeeded");
          const [run] = (yield* tasks.listRuns({ id })).runs;
          assert.equal(run?.outcome, "succeeded");
          const shells = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
          const projections = yield* Effect.forEach(shells, (shell) =>
            threads.getThreadProjection(shell.id),
          );
          assert.sameMembers(
            projections.flatMap((p) => p.runs.map((r) => r.demandId)),
            expected,
          );
          assert.equal(projections.flatMap((p) => p.messages).length, expected.length);
          assert.equal(shells.length, bound === null ? expected.length : 1);
        }).pipe(Effect.provide(scheduler));
      }
      assert.notEqual(expected[0], expected[1]);
    }).pipe(Effect.provide(harness.layer));
  },
);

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
  (["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({ target, createdBy })),
  ),
)(
  "attributes $createdBy-configured automations in $target threads without changing their prompt",
  ({ target, createdBy }) => {
    const harness = makeHarness();
    const milestones: LaunchMilestone[] = [];
    const journal = Layer.succeed(LaunchJournal, {
      record: (entry) =>
        Effect.sync(() => {
          milestones.push(entry);
        }),
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          journal,
          NodeCrypto.layer,
          Scheduler.layer,
          layerSharedTaskIdentities(),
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
      const { task } = yield* tasks.upsert(
        {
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
        },
        ScheduledTasks.CHANGED_IN_APP,
      );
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
      assert.deepEqual(
        milestones.map((entry) => entry.milestone),
        target === "new"
          ? [
              "started",
              "prompt_ready",
              "launching",
              "chat_created",
              "prompt_sent",
              "launched",
              "finished",
            ]
          : ["started", "prompt_ready", "finished"],
      );
      assert.isTrue(milestones.every((entry) => entry.taskId === task.id));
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

it.effect(
  "returns no dispatched thread when sending an automation to a missing thread fails",
  () => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          layerSharedTaskIdentities(),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:missing", thread: "thread:missing" }),
      );
      const { task } = yield* tasks.upsert(
        {
          title: "Daily audit",
          prompt: "Audit performance and crashes.",
          enabled: false,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
        },
        ScheduledTasks.CHANGED_IN_APP,
      );
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:missing:delete"),
        threadId,
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isNull(result.threadId);
      assert.equal(result.task.threadId, threadId);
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

it.effect("records the first run's provider failover and ignores a stale second route", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch({
      ...launchInput({ command: "command:launch:failover", thread: "thread:launch:failover" }),
      modelSelection: claudeModelSelection,
    });
    const requested = { ...modelSelection, model: "gpt-5.4" };
    const dispatch = (
      ordinal: number,
      selection: typeof modelSelection | typeof claudeModelSelection,
      requestedModelSelection?: typeof requested,
    ) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:launch:failover:${ordinal}`),
        messageId: MessageId.make(`message:launch:failover:${ordinal}`),
        threadId,
        text: "Run a check.",
        attachments: [],
        modelSelection: selection,
        ...(ordinal === 4
          ? {
              autoRoute: {
                version: 1,
                workClass: "interactive",
                reason: "provider_rotation",
                inventory: "unknown",
                driver: claudeAdapter.driver,
                selection,
                entitlement: null,
                alternative: null,
                observedAt: null,
                resetsAt: null,
                decidedAt: "2026-11-26T00:00:00.000Z",
              } as const,
            }
          : {
              crossProviderFailoverFrom:
                ordinal === 1 ? claudeModelSelection.instanceId : modelSelection.instanceId,
            }),
        ...(requestedModelSelection === undefined ? {} : { requestedModelSelection }),
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* dispatch(1, modelSelection);
    yield* dispatch(2, claudeModelSelection);
    yield* dispatch(3, claudeModelSelection, requested);
    yield* dispatch(4, claudeModelSelection);
    const { runs } = yield* threads.getThreadProjection(threadId);
    assert.isUndefined(runs.at(-1)?.autoRoute);
    assert.deepEqual(
      runs.map((run) => [run.modelSelection, run.crossProviderFailoverFrom]),
      [
        [modelSelection, claudeModelSelection.instanceId],
        [modelSelection, undefined],
        [requested, undefined],
        [requested, undefined],
      ],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "keeps the original Auto decision across a restored turn until an explicit same-profile pin",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "owner:init", thread: "owner:thread" }),
      );
      const receipt = {
        version: 1,
        workClass: "interactive",
        reason: "provider_rotation",
        inventory: "unknown",
        driver: adapter.driver,
        selection: modelSelection,
        entitlement: null,
        accountBinding: "c492e77d831a21c4",
        alternative: null,
        observedAt: null,
        resetsAt: null,
        decidedAt: "2026-11-26T00:00:00.000Z",
      } as const;
      const dispatch = (id: string, fresh: boolean) =>
        threads.dispatch({
          type: "message.dispatch",
          threadId,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text: "Review the diff",
          attachments: [],
          modelSelection,
          ...(fresh ? { autoRoute: receipt } : {}),
          dispatchMode: { type: fresh ? "start_immediately" : "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* dispatch("owner:first", true);
      const initial = yield* threads.getThreadProjection(threadId);
      assert.deepEqual(initial.runs[0]?.autoRoute, receipt);
      const owner = initial.runs[0]!.id;
      assert.equal(initial.thread.autoRouteOwnerRunId, owner);
      yield* dispatch("owner:resume", false);
      const resumed = yield* threads.getThreadProjection(threadId);
      assert.equal((yield* threads.getThreadShell(threadId))?.autoRouteOwnerRunId, owner);
      assert.isUndefined(resumed.runs[1]?.autoRoute);
      assert.deepEqual(
        ownedQuotaRoute(resumed.thread.autoRouteOwnerRunId, resumed.runs[1]!, resumed.runs),
        receipt,
      );
      yield* threads.dispatch({
        type: "thread.model-selection.set",
        threadId,
        commandId: CommandId.make("owner:pin"),
        modelSelection,
      });
      assert.isUndefined((yield* threads.getThreadShell(threadId))?.autoRouteOwnerRunId);
      const pinned = yield* threads.getThreadProjection(threadId);
      assert.isNull(
        ownedQuotaRoute(pinned.thread.autoRouteOwnerRunId, pinned.runs[1]!, pinned.runs),
      );
      assert.deepEqual(pinned.runs[0]?.autoRoute, receipt);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        layerSharedTaskIdentities(),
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
    const { task } = yield* tasks.upsert(
      {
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
      },
      ScheduledTasks.CHANGED_IN_APP,
    );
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

it.effect("a run that was not asked for a result rejects a submission", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:no-output:launch",
        thread: "thread:no-output",
        message: "Just talk",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const rejected = yield* threads
      .submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make("command:no-output:submit"),
        json: "{}",
      })
      .pipe(Effect.flip);
    assert.include(rejected.message, "not asked for a result");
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
        layerSharedTaskIdentities(),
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

it.effect.each([
  { prefix: "my-prefix", collision: null, expected: /^my-prefix\/[0-9a-f]{8}$/ },
  { prefix: "my-prefix", collision: "my-prefix", expected: /^my-prefix-[0-9a-f]{8}$/ },
  { prefix: "team/topic", collision: "team", expected: /^team-topic-[0-9a-f]{8}$/ },
])("keeps prefix '$prefix' with collision '$collision' when naming fails", (scenario) =>
  Effect.gen(function* () {
    const namingAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      serverSettings: {
        branchNamePrefix: "global-prefix",
        projectSettingsOverrides: {
          [projectId]: { branchNamingMode: "static", branchNamePrefix: scenario.prefix },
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
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "starts a worktree with the default temporary name when settings secrets cannot be read",
  () => {
    const harness = makeHarness({
      getLaunchSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "/settings.json", operation: "read-secret" }),
      ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "settings-fallback",
          thread: "settings-fallback-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.match(projection.thread.branch!, /^t3\/[0-9a-f]{8}$/);
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  },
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

it.effect(
  "records the checkout's branch on an existing_worktree launch that names none and survives worktree removal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-existing-wt-branch-" }),
      );
      const workspaceRoot = path.join(root, "project");
      const worktreesDir = path.join(root, "worktrees");
      const stateDir = path.join(root, "state");
      const worktreePath = path.join(worktreesDir, "project", "feat-existing");
      const detachedPath = path.join(worktreesDir, "project", "detached-existing");
      const git = (cwd: string, args: string[]) =>
        driver.execute({ operation: "test.existingWorktreeBranch", cwd, args });

      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
      yield* git(workspaceRoot, ["init", "-b", "main"]);
      yield* git(workspaceRoot, ["config", "user.name", "Test"]);
      yield* git(workspaceRoot, ["config", "user.email", "test@example.test"]);
      yield* fs.writeFileString(path.join(workspaceRoot, "README.md"), "hello\n");
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "initial"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feat/existing-launch", worktreePath]);
      yield* git(workspaceRoot, ["worktree", "add", "--detach", detachedPath, "HEAD"]);

      const harness = makeHarness({
        git: { currentBranch: (cwd) => gitWorkflow.currentBranch(cwd) },
      });
      const restoreLayer = WorkspaceGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNoTaskFolders,
            Layer.succeed(FileSystem.FileSystem, fs),
            Layer.succeed(Path.Path, path),
            Layer.mock(ServerConfig.ServerConfig)({
              baseDir: root,
              worktreesDir,
              stateDir,
              dbPath: path.join(stateDir, "statev2.sqlite"),
            } as ServerConfig.ServerConfig["Service"]),
            ServerSettings.layerTest(),
            Layer.succeed(GitWorkflow.GitWorkflowService, gitWorkflow),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const worktreeRestore = yield* WorkspaceGuard.WorkspaceGuard;

        // Initial thread.create (no initialMessage) records the worktree's checked-out branch.
        const createdOnly = yield* launches.launch(
          launchInput({
            command: "command:launch:existing-wt-create",
            thread: "thread:launch:existing-wt-create",
            workspace: { type: "existing_worktree", worktreePath },
          }),
        );
        assert.equal(createdOnly.projection.thread.branch, "feat/existing-launch");

        // Prepared launch (with initialMessage) persists the branch and recovers after removal.
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:existing-wt-prepare",
            thread: "thread:launch:existing-wt-prepare",
            message: "Continue work",
            workspace: { type: "existing_worktree", worktreePath },
          }),
        );
        const prepared = yield* preparationSettled(launched.threadId);
        assert.equal(prepared.thread.branch, "feat/existing-launch");
        assert.equal(prepared.thread.worktreePath, worktreePath);

        // Removing the managed worktree and restoring on follow-up recreates the same branch.
        yield* git(workspaceRoot, ["worktree", "remove", "--force", worktreePath]);
        assert.isFalse(yield* fs.exists(worktreePath));
        yield* worktreeRestore.restore(prepared.thread);
        assert.isTrue(yield* fs.exists(worktreePath));
        assert.equal(
          (yield* git(worktreePath, ["symbolic-ref", "--short", "HEAD"])).stdout.trim(),
          "feat/existing-launch",
        );

        // Detached-HEAD existing worktree records null, and explicit branch is respected.
        const detached = yield* launches.launch(
          launchInput({
            command: "command:launch:existing-wt-detached",
            thread: "thread:launch:existing-wt-detached",
            workspace: { type: "existing_worktree", worktreePath: detachedPath },
          }),
        );
        assert.isNull(detached.projection.thread.branch);

        const explicit = yield* launches.launch(
          launchInput({
            command: "command:launch:existing-wt-explicit",
            thread: "thread:launch:existing-wt-explicit",
            workspace: {
              type: "existing_worktree",
              worktreePath: detachedPath,
              branch: "custom/explicit-branch",
            },
          }),
        );
        assert.equal(
          (yield* threads.getThreadProjection(explicit.threadId)).thread.branch,
          "custom/explicit-branch",
        );
      }).pipe(Effect.provide(Layer.mergeAll(harness.layer, restoreLayer)));
    }).pipe(Effect.provide(layerRealGit), Effect.scoped),
);

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    assert.isFalse(yield* launches.hasTaskFolder(projectId));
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

it.effect.each([true, false])(
  "stores a non-Git scheduled task at the root and keeps worktrees elsewhere (Scratch: %s)",
  (scratch) => {
    const harness = scratchHarness({ scratch });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const plain = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:plain-upsert", projectId),
        ScheduledTasks.CHANGED_IN_APP,
      );
      assert.deepEqual(plain.task.workspaceStrategy, { type: "root" });
      const git = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
        ScheduledTasks.CHANGED_IN_APP,
      );
      assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("runs a Scratch scheduled task saved with a worktree in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const { task } = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:scratch-stored", projectId),
      ScheduledTasks.CHANGED_IN_APP,
    );
    // Tasks saved before Scratch was coerced still hold a worktree strategy.
    yield* sql`
      UPDATE scheduled_tasks
      SET workspace_strategy_json = ${JSON.stringify(worktreeStrategy)}
      WHERE task_id = ${task.id}
    `;
    const ran = yield* tasks.runNow({ id: task.id });
    assert.equal(ran.task.lastRunStatus, "succeeded");
    const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.isDefined(thread);
    const projection = yield* preparationSettled(thread!.id);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.worktreePath, "/scratch/folder-1");
    assert.deepEqual(projection.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["stable", "upstream/release"])(
  "launches from %s with the fetched commit and remote PR base",
  (baseRef) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
      const cwd = path.join(directory, "repo");
      const remote = path.join(directory, "remote.git");
      const worktreePath = path.join(directory, "worktree");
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

      const setupStarted = yield* Deferred.make<void>();
      const harness = makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          listLocalBranchNames: () => git.listLocalBranchNames(cwd),
        },
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, options) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, options),
        runSetup: () =>
          Deferred.succeed(setupStarted, undefined).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = {
          type: "worktree" as const,
          baseRef,
          branch: "feature",
          startFromOrigin: true,
        };
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:remote-base",
            thread: "thread:launch:remote-base",
            workspace,
          }),
        );
        yield* Deferred.await(setupStarted);
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, worktreePath);
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
          remoteHead,
        );
        const preview = yield* git.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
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
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    // The dependency installer requires a canonical parent even when the temporary path is a symlink.
    const directory = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "launch-base-fallback-" }),
    );
    const cwd = path.join(directory, "repo");
    const worktreePath = path.join(directory, "worktree");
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

it.live(
  "publishes dependencies from the pinned delegated checkout while the parent stays put",
  () =>
    withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(cwd, ".gitignore"), ".t3/\nnode_modules/\n");
        yield* fs.writeFileString(path.join(cwd, "package.json"), "{}");
        yield* fs.writeFileString(path.join(cwd, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
        yield* fs.writeFileString(path.join(cwd, "pnpm-lock.yaml"), "# review inputs\n");
        yield* fs.makeDirectory(path.join(cwd, ".repos"));
        yield* fs.writeFileString(path.join(cwd, ".repos", "reference.ts"), "reference");
        yield* command(cwd, ["add", "."]);
        yield* command(cwd, ["commit", "-m", "Review this revision"]);
        const headAt = (at: string) =>
          command(at, ["rev-parse", "HEAD"]).pipe(Effect.map(({ stdout }) => stdout.trim()));
        const reviewed = yield* headAt(cwd);
        yield* fs.writeFileString(path.join(cwd, "pnpm-lock.yaml"), "# parent inputs\n");
        yield* command(cwd, ["commit", "-am", "Advance the parent"]);
        const parent = yield* headAt(cwd);
        let stagedReferences: boolean | undefined;
        const launchedHarness = harness({
          git: {
            resolveCommit: ({ cwd: at, revision }) =>
              command(at === worktreePath ? at : cwd, ["rev-parse", "--verify", revision]).pipe(
                Effect.map(({ stdout }) => ({ commitSha: stdout.trim() })),
              ),
          },
          runSetup: () =>
            Effect.gen(function* () {
              const markerDir = path.join(worktreePath, ".t3");
              yield* fs.makeDirectory(markerDir);
              const setupHead = yield* headAt(worktreePath);
              const install = async (stage: string) => {
                const input = await NodeFSP.readFile(path.join(stage, "pnpm-lock.yaml"), "utf8");
                const modules = path.join(stage, "node_modules");
                await NodeFSP.mkdir(modules);
                stagedReferences = (await NodeFSP.readdir(stage)).includes(".repos");
                await NodeFSP.writeFile(path.join(modules, ".modules.yaml"), "{}");
                await NodeFSP.writeFile(path.join(modules, "install-input"), input);
              };
              const published = yield* Effect.promise(() =>
                installWorktreeDependencies(
                  worktreePath,
                  setupHead,
                  path.join(markerDir, "setup-stage"),
                  `setup-owner-${process.pid}`,
                  install,
                ),
              );
              assert.isNotNull(published);
              return { status: "no-script" as const };
            }).pipe(Effect.orDie),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const launched = yield* launches.launch({
            ...launchInput({
              command: "command:launch:pinned-dependencies",
              thread: "thread:launch:pinned-dependencies",
              message: "Review this revision",
              workspace: {
                type: "worktree",
                baseRef: reviewed,
                exactCommit: true,
                branch: "review",
              },
            }),
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:linked"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
          });
          yield* tracker.stream(launched.threadId).pipe(
            Stream.filter((snapshot) => snapshot?.phase === "done" || snapshot?.phase === "failed"),
            Stream.runHead,
          );
          assert.equal(yield* headAt(cwd), parent);
          assert.equal(yield* headAt(worktreePath), reviewed);
          assert.isTrue(yield* fs.exists(path.join(worktreePath, ".repos", "reference.ts")));
          assert.isFalse(stagedReferences, "the private install copied vendored references");
          assert.equal(
            yield* fs.readFileString(path.join(worktreePath, "node_modules/install-input")),
            "# review inputs\n",
          );
          assert.isFalse(yield* fs.exists(path.join(worktreePath, ".t3/setup-failed")));
        }).pipe(Effect.provide(launchedHarness.layer));
      }),
    ),
);

it.live("refuses an unavailable exact worktree commit in a real repository", () =>
  withRealGitRepo(({ cwd, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "Available parent"]);
      const head = "b".repeat(40);
      const configured = harness({
        git: {
          resolveCommit: ({ revision }) =>
            command(cwd, ["rev-parse", "--verify", `${revision}^{commit}`]).pipe(
              Effect.map(({ stdout }) => ({ commitSha: stdout.trim() })),
            ),
          fetchCommit: () => Effect.succeed({ fetchedFrom: null, remoteNames: [] }),
        },
      });
      const result = yield* ThreadLaunch.ThreadLaunchService.pipe(
        Effect.flatMap((launches) =>
          launches.checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: head, exactCommit: true },
          }),
        ),
        Effect.result,
        Effect.provide(configured.layer),
      );
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure, { _tag: "ThreadLaunchBaseRefError", baseRef: head });
      }
      assert.equal(configured.createWorktree.mock.calls.length, 0);
    }),
  ),
);

it.effect("refuses a pinned worktree whose checkout returned a different HEAD before setup", () => {
  const head = "b".repeat(40);
  const harness = makeHarness({
    hasCommit: () => Effect.succeed(true),
    git: {
      resolveCommit: ({ revision }) =>
        Effect.succeed({ commitSha: revision === "HEAD" ? "a".repeat(40) : head }),
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:unexpected-worktree-head",
        thread: "thread:unexpected-worktree-head",
        message: "Review this revision",
        workspace: { type: "worktree", baseRef: head, exactCommit: true, branch: "review" },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" && ["starting", "failed"].includes(event.payload.status),
      ),
      Stream.runHead,
    );
    const settled = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(settled.runs[0]?.status, "failed");
    assert.equal(harness.runSetup.mock.calls.length, 0);
    assert.isTrue(
      settled.turnItems.some(
        (item) => item.type === "command_execution" && item.output?.includes(`expected ${head}`),
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

const launchFromBase = (harness: ReturnType<typeof makeHarness>, baseRef: string) =>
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
    assert.equal(projection.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));

it.effect("re-bases a stored base that no longer exists on the remote default branch", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "-u", "origin", "beta"]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "beta"])).stdout.trim();
      yield* command(cwd, ["checkout", "--detach"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);

      // Tasks saved before the base followed the default branch still record "main".
      yield* launchFromBase(harness(), "main");
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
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
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "stale point"]);
      const staleHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "current work"]);
      const betaHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(cwd, ["update-ref", "refs/remotes/origin/gone", staleHead]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);

      yield* launchFromBase(
        harness({
          // A completed fetch that found no branch, as when the branch was deleted.
          fetchWorktreeBaseCommit: () => Effect.succeed(null),
          git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
        }),
        "main",
      );
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), betaHead);
    }),
  ),
);

it.effect("fetches the origin base from the remote it already resolved", () => {
  let fetchInput: Deferred.Deferred<unknown> | null = null;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: (input) => Deferred.succeed(fetchInput!, input).pipe(Effect.as(null)),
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

it.effect.each([
  {
    name: "a remote that rejects its credentials",
    detail:
      "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.",
    failureClass: "validation_error",
  },
  // The network recovery worker retries these once the connection is back.
  {
    name: "a remote it cannot reach",
    detail: GIT_REMOTE_UNREACHABLE_DETAIL,
    failureClass: "transport_error",
  },
  {
    name: "a remote that does not answer in time",
    detail: GIT_REMOTE_TIMED_OUT_DETAIL,
    reason: "timed_out",
    failureClass: "transport_error",
  },
] as const)(
  "shows the fetch diagnosis when preparing a worktree from origin fails at $name",
  (testCase) => {
    const { detail, failureClass } = testCase;
    const diagnostics = "Phases: credential helper git-credential-test get 1.2 s; transfer 0.4 s.";
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Effect.fail(
          new GitCommandError({
            operation: "GitVcsDriver.fetchRemote",
            command: "git",
            cwd: project.workspaceRoot,
            detail,
            ...("reason" in testCase ? { reason: testCase.reason } : {}),
            diagnostics,
            exitCode: 128,
          }),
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
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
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
      const failure = projection.turnItems.find((item) => item.type === "error")?.failure;
      assert.include(failure?.message ?? "", detail);
      assert.include(failure?.message ?? "", diagnostics);
      assert.equal(failure?.class, failureClass);
      assert.equal(harness.createWorktree.mock.calls.length, 0);
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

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
          workspace: { type: "worktree", baseRef: "master", startFromOrigin: true },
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

it.effect("leaves a stopped failed preparation to the person", () => {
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
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:stopped-preparation-retry",
        thread: "thread:launch:stopped-preparation-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* preparationSettled(launched.threadId);
    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("command:launch:stopped-preparation-retry:stop"),
      threadId: launched.threadId,
    });
    const runId = launched.projection.runs[0]!.id;

    const automatic = yield* launches
      .retryPreparation({
        commandId: CommandId.make("command:launch:stopped-preparation-retry:automatic"),
        threadId: launched.threadId,
        runId,
        automatic: true,
      })
      .pipe(Effect.exit);
    assert.equal(automatic._tag, "Failure");
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
    assert.equal(fetchAttempts, 1);

    // Retry from the thread is the person's own choice, so the Stop does not block it.
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:launch:stopped-preparation-retry:manual"),
      threadId: launched.threadId,
      runId,
    });
    assert.equal(
      (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
      "preparing",
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an admitted automatic retry prepares while its failed attempt still holds the run", () =>
  Effect.gen(function* () {
    const firstFetchEntered = yield* Deferred.make<void>();
    let fetches = 0;
    const harness = makeHarness({
      // The failed attempt has reported its failure but has not let go of the run yet.
      fetchWorktreeBaseCommit: () =>
        fetches++ === 0
          ? Deferred.succeed(firstFetchEntered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:admitted-retry",
          thread: "thread:launch:admitted-retry",
          message: "Start from origin",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      yield* Deferred.await(firstFetchEntered);
      const threadId = launched.threadId;
      const runId = launched.projection.runs[0]!.id;
      yield* threads.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("command:launch:admitted-retry:fail"),
        threadId,
        runId,
        failure: {
          class: "transport_error",
          message: "Git could not reach the remote.",
          code: null,
          retryable: true,
        },
      });
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:admitted-retry:automatic"),
        threadId,
        runId,
        automatic: true,
      });
      const admit = CommandId.make("command:launch:admitted-retry:admit");
      yield* threads.dispatch({ type: "run.memory-admit", commandId: admit, threadId, runId });
      // The admission's workspace.prepare effect, as the effect worker runs it.
      yield* launches.prepareRun({ commandId: admit, threadId, runId });

      yield* threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter((stored) => stored.commandId === `${admit}:release`),
        Stream.runHead,
      );
      assert.equal(fetches, 2);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a launch sent again after an automatic retry leaves the run to its admission", () =>
  Effect.gen(function* () {
    const fetchEntered = yield* Deferred.make<void>();
    const allowFetch = yield* Deferred.make<void>();
    let fetches = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        fetches++ === 0
          ? Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            )
          : Deferred.succeed(fetchEntered, undefined).pipe(
              Effect.andThen(Deferred.await(allowFetch)),
              Effect.as({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
            ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:replayed-retry",
        thread: "thread:launch:replayed-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch(input);
      const threadId = launched.threadId;
      const runId = launched.projection.runs[0]!.id;
      yield* preparationSettled(threadId);
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:replayed-retry:automatic"),
        threadId,
        runId,
        automatic: true,
      });
      const admit = CommandId.make("command:launch:replayed-retry:admit");
      yield* threads.dispatch({ type: "run.memory-admit", commandId: admit, threadId, runId });
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      // The client sends the launch again before the admission's workspace.prepare effect runs.
      yield* launches.launch(input);
      yield* launches.prepareRun({ commandId: admit, threadId, runId });
      yield* Deferred.await(fetchEntered);
      yield* Deferred.succeed(allowFetch, undefined);

      const released = yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
        Stream.filter((stored) => stored.commandId?.endsWith(":release") === true),
        Stream.runHead,
      );
      // Only the admission prepares the run, so the first release is its own.
      assert.equal(Option.getOrUndefined(released)?.commandId, `${admit}:release`);
      assert.equal(fetches, 2);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("does not release a prepared run after the project disables its provider", () => {
  return Effect.gen(function* () {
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
      const settings = yield* ServerSettings.ServerSettingsService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:disable-during-preparation",
          thread: "thread:launch:disable-during-preparation",
          message: "Prepare a worktree",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });
      yield* Deferred.succeed(allowSetup, undefined);
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("command:launch:disable-during-preparation:release"),
      );
      assert.isFalse(
        effects.some(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === launched.projection.runs[0]?.id,
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  });
});

it.effect.each(["fails", "is interrupted"] as const)(
  "holds a message queued during setup when the workspace preparation %s",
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

        if (ending === "fails") {
          yield* launches.retryPreparation({
            commandId: CommandId.make("command:launch:queued-setup-retry"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
          const retried = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(retried.runs.at(-1)?.queueHeld, false);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("returns from prepareRun without retrying a scheduling failure", () =>
  Effect.gen(function* () {
    const rejected = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              rejectedWrites += 1;
              return Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(Effect.die("SQLITE_FULL: database or disk is full")),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.prepareRun({
        commandId: CommandId.make("command:prepare:missing-thread"),
        threadId: ThreadId.make("thread:prepare:missing-thread"),
        runId: RunId.make("run:prepare:missing-thread"),
      });
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 second");
      assert.equal(rejectedWrites, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("fails a run whose preparation failure could not be stored until storage recovers", () =>
  Effect.gen(function* () {
    const storageFull = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    let preparations = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Effect.sync(() => preparations++).pipe(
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
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              if (rejectedWrites >= 2) return dispatch(command);
              rejectedWrites += 1;
              return Deferred.succeed(storageFull, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("SQLITE_FULL: database or disk is full"),
                    }),
                  ),
                ),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:storage-full",
        thread: "thread:launch:storage-full",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(storageFull);
      yield* TestClock.adjust("0 seconds");
      yield* launches.launch(input);
      yield* TestClock.adjust("0 seconds");
      assert.equal(preparations, 1);
      yield* TestClock.adjust("1 second");
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      assert.equal(rejectedWrites, 2);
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

it.effect.each([false, true])("replays a server-allocated launch (given owner: %s)", (given) =>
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
      const demandId = given ? `demand:${"a".repeat(64)}` : undefined;
      const input =
        demandId !== undefined
          ? {
              ...rest,
              initialMessage: {
                ...rest.initialMessage!,
                demandId,
              },
            }
          : rest;
      const first = yield* launches.launch(input);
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
      const retry = yield* launches.launch(input);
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
      const settled = yield* launches.launch(input);
      assert.equal(settled.threadId, first.threadId);
      assert.isTrue(settled.resumed);
      assert.equal(settled.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(settled.projection.runs[0]?.id, first.projection.runs[0]?.id);
      const acceptedDemand = first.projection.runs[0]?.demandId;
      assert.isString(acceptedDemand);
      if (given) assert.equal(acceptedDemand, demandId);
      assert.equal(retry.projection.runs[0]?.demandId, acceptedDemand);
      assert.equal(settled.projection.runs[0]?.demandId, acceptedDemand);
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a replayed launch during a preparation retry joins it instead of preparing again", () =>
  Effect.gen(function* () {
    const retrySetupEntered = yield* Deferred.make<void>();
    const allowRetrySetup = yield* Deferred.make<void>();
    let setupRuns = 0;
    const harness = makeHarness({
      runSetup: () =>
        setupRuns++ === 0
          ? Effect.die("Setup failed.")
          : Deferred.succeed(retrySetupEntered, undefined).pipe(
              Effect.andThen(Deferred.await(allowRetrySetup)),
              Effect.as({ status: "no-script" as const }),
            ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:replay-during-retry",
        thread: "thread:launch:replay-during-retry",
        message: "Prepare once",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const first = yield* launches.launch(input);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:replay-during-retry:retry"),
        threadId: first.threadId,
        runId: first.projection.runs[0]!.id,
      });
      yield* Deferred.await(retrySetupEntered);

      const replayed = yield* launches.launch(input);

      assert.isTrue(replayed.resumed);
      // Let a second preparation, if the replay started one, run while the retry holds setup.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
      yield* Deferred.succeed(allowRetrySetup, undefined);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter((stored) => stored.commandId?.endsWith(":release") === true),
        Stream.runHead,
      );
      assert.notEqual(
        (yield* threads.getThreadProjection(first.threadId)).runs[0]?.status,
        "failed",
      );
      assert.equal(harness.createWorktree.mock.calls.length, 1);
      assert.equal(harness.runSetup.mock.calls.length, 2);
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

it.effect("rejects a server-allocated launch replay with a mismatching thread id", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:allocated-mismatch",
      thread: "unused",
      message: "Mismatch",
    });
    const first = yield* launches.launch(rest);
    const failed = yield* launches
      .launch({
        ...rest,
        threadId: ThreadId.make("thread:launch:allocated-mismatch"),
      })
      .pipe(Effect.flip);
    assert.notEqual(first.threadId, ThreadId.make("thread:launch:allocated-mismatch"));
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not treat an unrelated accepted command receipt as a launch", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make("thread:launch:unrelated-receipt");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:launch:unrelated-receipt:create"),
      threadId,
      projectId,
      title: "Existing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:launch:unrelated-receipt"),
      threadId,
      expectedEmpty: true,
    });
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:unrelated-receipt",
      thread: "unused",
      message: "Should not become a launch",
    });
    const failed = yield* launches.launch(rest).pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
    const projection = yield* threads.getThreadProjection(threadId);
    assert.equal(projection.messages.length, 0);
    assert.equal(projection.runs.length, 0);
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

it.effect("does not let a failing same-command caller strand a concurrent durable launch", () =>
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
      const command = "command:launch:failed-owner-race";
      const [failed, launched] = yield* Effect.all(
        [
          launches
            .launch({
              ...launchInput({
                command,
                thread: "thread:launch:failed-owner-race",
                message: "This invalid reuse fails",
                workspace: { type: "worktree", baseRef: "main" },
              }),
              reuseExistingThread: true,
            })
            .pipe(Effect.exit),
          launches.launch(
            launchInput({
              command,
              thread: "thread:launch:successful-peer",
              message: "This peer persists",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(launched.projection.runs[0]?.status, "preparing");
      const entered = yield* Deferred.await(setupEntered).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      assert.isTrue(Option.isSome(entered));
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports one concurrent same-command launch as new and the rest as resumed", () =>
  Effect.gen(function* () {
    // Both launches read no receipt before either one claims the thread.
    const arrived = yield* Ref.make(0);
    const bothRead = yield* Deferred.make<void>();
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () =>
          Ref.updateAndGet(arrived, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(bothRead)),
            Effect.as(Option.none()),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "command:launch:concurrent-resumed",
        thread: "thread:launch:concurrent-resumed",
      });
      const results = yield* Effect.all([launches.launch(input), launches.launch(input)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((result) => result.resumed).sort(), [false, true]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "does not report a retry as resumed when the earlier attempt only claimed the thread",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:claimed-only",
          thread: "thread:launch:claimed-only",
          message: "Counted once",
        });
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
        const retried = yield* launches.launch(input);
        assert.isFalse(retried.resumed);
        assert.isTrue((yield* launches.launch(input)).resumed);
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
        hasTaskFolder: launches.hasTaskFolder,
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
    const file: ChatAttachment = {
      type: "file",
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
    assert.equal((yield* claimedFiles).length, 4);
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
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect("cancels tracked setup before provider work is released", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const renamed = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renamed, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () =>
        Deferred.await(renamed).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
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
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.isNull(projection.thread.worktreePath);
      assert.deepEqual(harness.deleteLocalBranch.mock.calls[0]?.[0], {
        cwd: "/repo",
        refName: "generated-branch",
        force: true,
      });
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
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
    const create = yield* writeMarkedWorktreeLayout(tmp, ran);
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
          create,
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
        ran: fileSystem.readFileString(ran).pipe(
          Effect.map((content) => content.replaceAll("\r\n", "\n")),
          Effect.orElseSucceed(() => ""),
        ),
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
            workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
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
  "an agent's launch leaves the project's setup script unrun when its thread leaves Full access while the worktree is made",
  () => {
    let whileCreating: Effect.Effect<void> = Effect.void;
    const harness = makeHarness({
      createWorktree: (input) =>
        Effect.suspend(() => whileCreating).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const input = launchInput({
        command: "launch:lowered",
        thread: "thread:lowered",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
      });
      whileCreating = threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("launch:lowered:lower"),
          threadId: input.threadId,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.orDie);
      const launched = yield* launches.launch({
        ...input,
        createdBy: "agent",
        creationSource: "mcp",
      });

      yield* preparationSettled(launched.threadId);
      assert.equal(
        (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "setup-script")
          ?.status,
        "skipped",
      );
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "an agent's launch from a thread below Full access leaves the project's setup script unrun",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launch = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "approval-required",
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
        });
        yield* preparationSettled(launched.threadId);
        return (yield* tracker.get(launched.threadId))?.stages.find(
          (stage) => stage.id === "setup-script",
        )?.status;
      });

      assert.equal(yield* launch("supervised", "approval-required"), "skipped");
      assert.equal(harness.runSetup.mock.calls.length, 0);

      yield* launch("full", "full-access");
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
      assert.isTrue(yield* launches.hasTaskFolder(projectId));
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
          ["fetch", "skipped"],
          ["checkout", "done"],
          ["submodules", "skipped"],
          ["setup-script", "running"],
          ["agent", "pending"],
        ],
      );
      assert.match(stages[1]?.detail ?? "", /\(2 of 2\)$/);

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

it.effect("stops an in-flight branch rename when tracked setup is cancelled", () =>
  Effect.gen(function* () {
    const setupPhase = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const branchNameExit = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.await(allowBranchName).pipe(
          Effect.as({ branch: "generated-branch" }),
          Effect.onExit((exit) => Deferred.succeed(branchNameExit, exit)),
        ),
      dispatch: (command, dispatch) =>
        command.type === "prepared-run.progress" && command.phase === "setup"
          ? dispatch(command).pipe(Effect.tap(() => Deferred.succeed(setupPhase, undefined)))
          : dispatch(command),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-renaming",
          thread: "thread:cancel-renaming",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupPhase);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      yield* Deferred.succeed(allowBranchName, undefined);
      const nameExit = yield* Deferred.await(branchNameExit);
      assert.isTrue(
        Exit.isFailure(nameExit) && Cause.hasInterruptsOnly(nameExit.cause),
        "the cancelled setup's branch rename kept running",
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.equal(
        harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
        harness.createWorktree.mock.calls[0]?.[0].newRefName,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("deletes the renamed branch when tracked setup is cancelled while Git renames it", () =>
  Effect.gen(function* () {
    const renameEntered = yield* Deferred.make<void>();
    const allowRename = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renameEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowRename)),
          Effect.as({ branch: input.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-during-rename",
          thread: "thread:cancel-during-rename",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(renameEntered);
      const cancel = yield* tracker.cancel(launched.threadId).pipe(Effect.forkChild);
      // `git branch -m` cannot stop midway, so the cleanup has to wait to learn the branch's name.
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "cancelled"),
        Stream.runHead,
      );
      yield* Deferred.succeed(allowRename, undefined);
      assert.isTrue(yield* Fiber.join(cancel));
      assert.deepEqual(
        harness.deleteLocalBranch.mock.calls.map(([input]) => input.refName),
        ["generated-branch"],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "starts a new worktree thread's setup script and agent only after its branch is renamed",
  () =>
    Effect.gen(function* () {
      // `git branch -m` repoints HEAD last, so Git in a setup script started meanwhile finds no HEAD.
      const setupPhase = yield* Deferred.make<void>();
      const setupBeforeRename = yield* Deferred.make<boolean>();
      const releasedAtRename = yield* Deferred.make<boolean>();
      let renamed = false;
      let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
      const harness = makeHarness({
        generateBranchName: () =>
          Deferred.await(setupPhase).pipe(Effect.as({ branch: "generated-branch" })),
        dispatch: (command, dispatch) =>
          command.type === "prepared-run.progress" && command.phase === "setup"
            ? dispatch(command).pipe(Effect.tap(() => Deferred.succeed(setupPhase, undefined)))
            : dispatch(command),
        // Yields so the rename cannot finish on the launch's stack when the name arrives.
        renameBranch: (input) =>
          Effect.yieldNow.pipe(
            Effect.andThen(Effect.suspend(() => releaseEffects)),
            Effect.flatMap((effects) => Deferred.succeed(releasedAtRename, effects.length > 0)),
            Effect.andThen(
              Effect.sync(() => {
                renamed = true;
              }),
            ),
            Effect.as({ branch: input.newBranch }),
          ),
        runSetup: () =>
          Deferred.succeed(setupBeforeRename, !renamed).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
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
        yield* launches.launch(input);
        assert.isFalse(
          yield* Deferred.await(setupBeforeRename),
          "the setup script started while its branch was still being renamed",
        );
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

it.effect("tells the thread when its worktree branch could not be renamed", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateBranchName: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateBranchName",
            detail: "Failed to spawn Codex CLI process",
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-fails",
          thread: "thread:rename-fails",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.equal(notice?.type === "system_notice" ? notice.runId : null, projection.runs[0]?.id);
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Failed to spawn Codex CLI process`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent on the temporary branch when branch naming hangs", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      // A rate-limited provider retries until the CLI's own timeout, minutes later.
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(Effect.andThen(Effect.never)),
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

it.effect("attributes worktree branch name generation to the launch run's demand", () =>
  Effect.gen(function* () {
    const capturedAttribution = yield* Deferred.make<{
      readonly threadId: ThreadId | null;
      readonly demandId: string | null;
    }>();
    const harness = makeHarness({
      generateBranchName: () =>
        Effect.gen(function* () {
          const attribution = yield* TextGenerationAttribution;
          yield* Deferred.succeed(capturedAttribution, attribution);
          return { branch: "generated-branch" };
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:branch-demand-attribution",
          thread: "thread:branch-demand-attribution",
          message: "Attribute the branch name call",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const attribution = yield* Deferred.await(capturedAttribution);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.isString(projection.runs[0]?.demandId);
      assert.deepStrictEqual(attribution, {
        threadId: launched.threadId,
        demandId: projection.runs[0]!.demandId ?? null,
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  "finishes",
  "finishes after progress",
  "goes quiet after progress",
  "keeps printing",
  "is cancelled after progress",
  "fails after progress",
  "changes HEAD after progress",
  "hangs",
  "leaves a live marker",
  "has a shared deadline",
  "runs unpinned",
] as const)("bounds delegated setup without stopping the action when it %s", (scenario) =>
  Effect.gen(function* () {
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const entered = yield* Deferred.make<void>();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "delegated-setup-marker-" });
    const pinned = scenario !== "runs unpinned";
    const head = "b".repeat(40);
    let checkout = head;
    let actionInterrupted = false;
    if (scenario === "leaves a live marker" || scenario === "has a shared deadline") {
      yield* fs.makeDirectory(path.join(cwd, ".t3"));
      yield* fs.writeFileString(path.join(cwd, ".t3", setupMarkers.running), `${process.pid}\n`);
    }
    const harness = makeHarness({
      git: { resolveCommit: () => Effect.succeed({ commitSha: checkout }) },
      hasCommit: () => Effect.succeed(true),
      createWorktree: ({ newRefName }) =>
        Effect.succeed({ worktree: { path: cwd, refName: newRefName ?? "feature" } }),
      runSetup: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.as(
            scenario === "leaves a live marker"
              ? { status: "no-script" as const }
              : {
                  status: "started" as const,
                  async: true,
                  scriptId: "setup",
                  scriptName: "Setup",
                  scriptCommand: "vp install",
                  terminalId: "setup",
                  cwd,
                  completion: Deferred.await(completion).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        actionInterrupted = true;
                      }),
                    ),
                  ),
                },
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch({
        ...launchInput({
          command: "command:delegated-setup",
          thread: "thread:delegated-setup",
          message: "Review this worktree",
          workspace: pinned
            ? { type: "worktree", baseRef: head, exactCommit: true, branch: "review" }
            : { type: "worktree", baseRef: "main", branch: "review" },
        }),
        linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:linked"),
          threadId: ThreadId.make("thread:remote-parent"),
          title: "Remote parent",
        },
      });
      yield* Deferred.await(entered);
      yield* TestClock.adjust("1 second");
      const projection = () => threads.getThreadProjection(launched.threadId);
      if (scenario === "runs unpinned") {
        yield* TestClock.adjust("11 minutes");
        assert.isFalse(actionInterrupted, "timeout interrupted the action's completion observer");
        assert.equal((yield* projection()).runs[0]?.status, "starting");
        assert.equal(harness.closeTerminal.mock.calls.length, 0);
        yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
        return;
      }
      assert.equal((yield* projection()).runs[0]?.status, "preparing");
      const output = harness.runSetup.mock.calls[0]?.[0].observeCompletion?.onOutputLine;
      assert.isDefined(output);
      const succeeds = scenario === "finishes" || scenario === "finishes after progress";
      if (scenario.endsWith("after progress") || scenario === "keeps printing") {
        yield* TestClock.adjust("9 minutes");
        yield* output("Installing dependencies");
        yield* TestClock.adjust("3 minutes");
        assert.equal((yield* projection()).runs[0]?.status, "preparing");
        yield* output("Verifying dependencies");
        yield* TestClock.adjust("4 minutes");
        assert.equal((yield* projection()).runs[0]?.status, "preparing");
        assert.lengthOf(harness.runSetup.mock.calls, 1);
      }
      if (scenario === "is cancelled after progress") {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
        assert.isTrue(actionInterrupted);
      } else if (
        succeeds ||
        scenario === "fails after progress" ||
        scenario === "changes HEAD after progress"
      ) {
        if (scenario === "changes HEAD after progress") checkout = "c".repeat(40);
        yield* Deferred.succeed(completion, {
          exitCode: scenario === "fails after progress" ? 1 : 0,
          durationMs: 1,
        });
      } else {
        if (scenario === "has a shared deadline") {
          yield* TestClock.adjust("9 minutes");
          yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
          yield* TestClock.adjust("2 minutes");
        } else if (scenario === "goes quiet after progress") {
          yield* TestClock.adjust("7 minutes");
        } else if (scenario === "keeps printing") {
          yield* output("Checking files");
          yield* TestClock.adjust("8 minutes");
          assert.equal((yield* projection()).runs[0]?.status, "preparing");
          yield* output("Checking more files");
          yield* TestClock.adjust("7 minutes");
        } else {
          yield* TestClock.adjust("11 minutes");
        }
        assert.isFalse(actionInterrupted, "timeout interrupted the action's completion observer");
        assert.equal(harness.closeTerminal.mock.calls.length, 0);
        const failed = yield* preparationSettled(launched.threadId);
        assert.equal(failed.runs[0]?.status, "failed");
        const reason =
          scenario === "keeps printing" ? "30 minutes total" : "10 minutes without setup output";
        assert.isTrue(
          failed.turnItems.some(
            (item) =>
              item.type === "command_execution" &&
              item.output?.includes(`Worktree setup timed out after ${reason}`),
          ),
        );
        yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
      }
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.runs[0]?.status, succeeds ? "starting" : "failed");
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("command:delegated-setup:release"),
      );
      assert.lengthOf(
        effects.filter(({ request }) => request.type === "provider-turn.start"),
        succeeds ? 1 : 0,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(NodeServices.layer)),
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

it.effect("reports a cancelled launch's async setup as skipped, not failed", () =>
  Effect.gen(function* () {
    const head = "b".repeat(40);
    let setupStarted = false;
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      hasCommit: () => Effect.succeed(true),
      git: {
        // A pinned launch checks HEAD again after its async setup starts; hold it there.
        resolveCommit: ({ revision }) =>
          Effect.suspend(() =>
            revision === "HEAD" && setupStarted
              ? Effect.never
              : Effect.succeed({ commitSha: head }),
          ),
      },
      // Closing a running script's terminal ends its completion without an exit code.
      closeTerminal: () =>
        Deferred.succeed(completion, { exitCode: null, durationMs: 1 }).pipe(
          Effect.andThen(Effect.yieldNow),
        ),
      runSetup: () =>
        Effect.sync(() => {
          setupStarted = true;
        }).pipe(
          Effect.as({
            status: "started" as const,
            async: true,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup",
            cwd: "/repo-worktrees/feature",
            completion: Deferred.await(completion),
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-async-setup",
          thread: "thread:cancel-async-setup",
          message: "Start",
          workspace: { type: "worktree", baseRef: head, exactCommit: true, branch: "review" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some(
              (stage) => stage.id === "setup-script" && stage.status === "running",
            ) === true,
        ),
        Stream.runHead,
      );
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.equal(harness.closeTerminal.mock.calls.length, 1);
      // Lets a setup observer that outlived the launch record what it saw.
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
      const settled = yield* tracker.get(launched.threadId);
      assert.equal(settled?.phase, "cancelled");
      assert.deepInclude(
        settled?.stages.find((stage) => stage.id === "setup-script"),
        { status: "skipped", detail: null },
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shows an async setup as done while the agent still waits to start", () =>
  Effect.gen(function* () {
    const releaseStarted = yield* Deferred.make<void>();
    const allowRelease = yield* Deferred.make<void>();
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        command.type === "prepared-run.release"
          ? Deferred.succeed(releaseStarted, undefined).pipe(
              Effect.andThen(Deferred.await(allowRelease)),
              Effect.andThen(dispatch(command)),
            )
          : dispatch(command),
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:async-setup-before-release",
          thread: "thread:async-setup-before-release",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(releaseStarted);
      const snapshot = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (current) =>
            current?.stages.some(
              (stage) =>
                stage.id === "setup-script" &&
                (stage.status === "done" || stage.status === "failed"),
            ) === true,
        ),
        Stream.runHead,
      );
      const setupStage = Option.getOrUndefined(snapshot)?.stages.find(
        (stage) => stage.id === "setup-script",
      );
      assert.equal(setupStage?.status, "done");
      assert.isNotNull(setupStage?.endedAt ?? null);
    }).pipe(
      // The held release is uninterruptible, so teardown needs it let go even when this fails.
      Effect.ensuring(Deferred.succeed(allowRelease, undefined)),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect.each(["origin/master", ":/initial"])(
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

it.effect("leaves uncertain Git detection failures to workspace preparation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      git: {
        repositoryRoot: () =>
          Effect.fail(
            new GitCommandError({
              operation: "detect-repository",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Detection failed.",
            }),
          ),
      },
      hasCommit: () => Effect.succeed(true),
    });
    yield* ThreadLaunch.ThreadLaunchService.pipe(
      Effect.flatMap((launches) =>
        launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy }),
      ),
      Effect.provide(harness.layer),
    );
  }),
);

const missingSha = "0123456789abcdef0123456789abcdef01234567";
it.effect.each<{
  readonly name: string;
  readonly baseRef: string;
  readonly startFromOrigin: boolean;
  readonly remoteNames: ReadonlyArray<string>;
  readonly fetchedFrom?: string;
  readonly lookup: ThreadLaunch.ThreadLaunchBaseRefLookup;
  readonly message: string;
}>([
  {
    name: "is missing",
    baseRef: "t3/renamed",
    startFromOrigin: false,
    remoteNames: ["origin"],
    lookup: "checkout",
    message: `Base ref "t3/renamed" does not resolve to a commit in project "Project" (/repo).`,
  },
  {
    name: "has no remote to come from",
    baseRef: "t3/renamed",
    startFromOrigin: true,
    remoteNames: [],
    lookup: "no-remote",
    message: `Base ref "t3/renamed" is not in project "Project" (/repo), which has no Git remote to fetch it from.`,
  },
  {
    name: "was deleted on its remote",
    baseRef: "origin/development",
    startFromOrigin: true,
    remoteNames: ["origin"],
    lookup: "remotes-lack-commit",
    message:
      'Base ref "origin/development" is not in project "Project" (/repo), and none of its remotes (origin) has that commit.',
  },
  {
    name: "is a previous checkout there never was",
    baseRef: "-",
    startFromOrigin: false,
    remoteNames: ["origin"],
    lookup: "checkout",
    message: `Base ref "-" does not resolve to a commit in project "Project" (/repo).`,
  },
  {
    name: "is a commit none of its remotes has",
    baseRef: missingSha,
    startFromOrigin: true,
    remoteNames: ["origin", "upstream"],
    lookup: "remotes-lack-commit",
    message: `Base ref "${missingSha}" is not in project "Project" (/repo), and none of its remotes (origin, upstream) has that commit.`,
  },
  {
    name: "is a commit in a checkout with no remote",
    baseRef: missingSha,
    startFromOrigin: true,
    remoteNames: [],
    lookup: "no-remote",
    message: `Base ref "${missingSha}" is not in project "Project" (/repo), which has no Git remote to fetch it from.`,
  },
  // The fetch succeeds, yet the SHA names a tree or blob, which no worktree can start from.
  {
    name: "is an object a remote gives that is no commit",
    baseRef: "89abcdef0123456789abcdef0123456789abcdef",
    startFromOrigin: true,
    remoteNames: ["origin"],
    fetchedFrom: "origin",
    lookup: "not-a-commit",
    message: `Base ref "89abcdef0123456789abcdef0123456789abcdef" names an object from remote origin that is not a commit, in project "Project" (/repo).`,
  },
])("refuses a new worktree whose base ref $name, saying which lookup failed", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed(
            testCase.remoteNames.length > 0 ? { remoteName: "origin", branchName: "main" } : null,
          ),
        hasRefNamed: () => Effect.succeed(false),
        fetchCommit: () =>
          Effect.succeed({
            fetchedFrom: testCase.fetchedFrom ?? null,
            remoteNames: testCase.remoteNames,
          }),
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
        lookup: testCase.lookup,
      });
      assert.equal(error.message, testCase.message);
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

it.effect.each([
  { requested: "werkstatt/baseline", blocking: "werkstatt" },
  { requested: "foo", blocking: "foo/bar" },
])("refuses a new worktree branch $requested that collides with branch $blocking", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: () => Effect.succeed(true),
      git: { listLocalBranchNames: () => Effect.succeed(["main", "werkstatt", "foo/bar"]) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const workspace = { type: "worktree" as const, baseRef: "main", branch: testCase.requested };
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

it.effect("fetches a pushed commit SHA that the checkout does not have yet", () =>
  Effect.gen(function* () {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const fetched = yield* Ref.make<ReadonlyArray<string>>([]);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        Ref.get(fetched).pipe(Effect.map((names) => refName === "HEAD" || names.length > 0)),
      git: {
        hasRefNamed: () => Effect.succeed(false),
        fetchCommit: ({ commitSha }) =>
          Ref.update(fetched, (shas) => [...shas, commitSha]).pipe(
            Effect.as({ fetchedFrom: "origin", remoteNames: ["origin"] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.checkWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: sha, startFromOrigin: true },
      });
      assert.deepEqual(yield* Ref.get(fetched), [sha]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

// Preparation fetches the commit itself, and the setup panel shows that transfer as its fetch.
it.effect("marks the fetch stage done once preparation has fetched a commit SHA", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const fetched = { done: false };
  const harness = makeHarness({
    hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD" || fetched.done),
    git: {
      fetchCommit: () =>
        Effect.sync(() => {
          fetched.done = true;
          return { fetchedFrom: "origin", remoteNames: ["origin"] };
        }),
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetched-commit",
        thread: "thread:launch:fetched-commit",
        message: "Start from a fetched commit",
        workspace: { type: "worktree", baseRef: sha, startFromOrigin: true },
      }),
    );
    const settled = yield* tracker.stream(launched.threadId).pipe(
      Stream.filter(
        (snapshot) =>
          snapshot?.stages.some(
            (stage) => stage.id === "checkout" && stage.status !== "pending",
          ) === true,
      ),
      Stream.runHead,
    );
    assert.equal(
      Option.getOrUndefined(settled)?.stages.find((stage) => stage.id === "fetch")?.status,
      "done",
    );
    assert.equal(harness.createWorktree.mock.calls[0]?.[0].refName, sha);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("fails preparing a worktree from a commit no remote has, naming the commit", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const harness = makeHarness({
    hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
    git: { fetchCommit: () => Effect.succeed({ fetchedFrom: null, remoteNames: ["origin"] }) },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:unpushed-commit",
        thread: "thread:launch:unpushed-commit",
        message: "Start from a commit",
        workspace: { type: "worktree", baseRef: sha, startFromOrigin: true },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" && stored.event.payload.status === "failed",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const failure = projection.turnItems.find((item) => item.type === "error")?.failure;
    assert.include(
      failure?.message ?? "",
      `Base ref "${sha}" is not in project "Project" (/repo), and none of its remotes (origin) has that commit.`,
    );
    assert.equal(harness.createWorktree.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-retry-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const created = yield* launches.launch(
      launchInput({
        command: "command:send:retry-setup",
        thread: "thread:send:retry-after-disable",
      }),
    );

    const sendInput = {
      commandId: CommandId.make("command:send:retry-after-disable"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:send:retry-after-disable"),
      text: "Hello again",
      attachments: [],
      mode: "auto" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const first = yield* ThreadMessageIntake.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* ThreadMessageIntake.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* ThreadMessageIntake.sendToThread({
      ...sendInput,
      commandId: CommandId.make("command:send:fresh-after-disable"),
      messageId: MessageId.make("message:send:fresh-after-disable"),
    }).pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect(
  "commits quota-aware Auto launch atomically on the chosen provider and leaves no empty thread when unavailable",
  () => {
    let available = true;
    const dispatchedTypes: Array<string> = [];
    const chosenSelection = {
      instanceId: modelSelection.instanceId,
      model: modelSelection.model,
    };
    const harness = makeHarness({
      adapters: [adapter, claudeAdapter],
      dispatch: (command, next) => {
        dispatchedTypes.push(command.type);
        return next(command);
      },
      accountRouting: Layer.mock(AccountRouting.AccountRouting)({
        accountsWithRoom: () => Effect.succeed([]),
        scheduledRunBlock: () => Effect.succeed(null),
        releaseAllowedHolds: Effect.succeed(false),
        threadLimitStand: () => Effect.succeed(null),
        launchLimit: () => Effect.succeed(null),
        creditRefusal: () => Effect.succeed(null),
        creditAccess: () => Effect.succeed({ spent: new Map(), requesters: [] }),
      }),
      quotaRouting: Layer.mock(AutoQuotaRouting.AutoQuotaRouting)({
        withAdmission: (effect) => effect,
        select: () =>
          available
            ? Effect.succeed({
                version: 1,
                selection: chosenSelection,
                driver: adapter.driver,
                entitlement: "codex-plan",
                decidedAt: "2026-12-09T08:40:00.000Z",
                workClass: "interactive",
                reason: "provider_rotation",
                alternative: null,
                observedAt: "2026-12-09T08:39:00.000Z",
                resetsAt: null,
                inventory: "measured",
              })
            : Effect.fail(
                new AutoQuotaRouting.QuotaRouteUnavailable({
                  message: "Auto has no eligible route now.",
                }),
              ),
      }),
    });

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch({
        ...launchInput({
          command: "command:launch:auto-atomic",
          thread: "thread:launch:auto-atomic",
          message: "Start on available provider",
        }),
        modelSelection: { ...claudeModelSelection, quotaAwareAuto: true },
      });

      assert.deepEqual(dispatchedTypes, ["thread.create"]);
      assert.equal(launched.projection.thread.providerInstanceId, chosenSelection.instanceId);
      assert.deepEqual(launched.projection.thread.modelSelection, {
        ...chosenSelection,
        quotaAwareAuto: true,
      });
      assert.equal(launched.projection.messages.length, 1);
      assert.equal(launched.projection.runs.length, 1);
      assert.equal(launched.projection.thread.autoRouteOwnerRunId, launched.projection.runs[0]?.id);
      assert.deepEqual(launched.projection.runs[0]?.modelSelection, chosenSelection);
      assert.equal(launched.projection.runs[0]?.autoRoute?.driver, adapter.driver);

      available = false;
      const failedThreadId = ThreadId.make("thread:launch:auto-atomic-unavailable");
      const failure = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:auto-atomic-unavailable",
            thread: failedThreadId,
            message: "Do not orphan this thread",
          }),
          modelSelection: { ...claudeModelSelection, quotaAwareAuto: true },
        })
        .pipe(Effect.flip);

      if (failure._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${failure._tag}`);
      }
      assert.equal(failure.operation, "create-thread");
      assert.isTrue(isAutoRouteUnavailableError(failure.cause));
      assert.isNull(yield* threads.getThreadShell(failedThreadId));
    }).pipe(Effect.provide(harness.layer));
  },
);
