// oxlint-disable-next-line effecttsgo/node-builtin-import -- the symlink race uses lutimesSync.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  CheckpointRef,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
} from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ProcessRunner from "./processRunner.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { storageCleanupPullRequestMerged, storageCleanupThreadIdle } from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { SCAN_CACHE_FILE_NAME } from "./usage/usageScanCache.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as CheckpointShadowRepo from "./vcs/checkpointShadowRepo.ts";
import { approveLayoutCommands, layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { withTurnStartLease } from "./workspace/workspaceLease.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running"] as const)("retains a worktree while its thread is %s", (status) => {
    expect(
      storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while background work is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while a runtime request is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: at(0),
          },
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
    ...(["missing", "expired"] as const).flatMap((providerReset) => [
      {
        name: `with the provider reset ${providerReset} and an armed retry`,
        providerReset,
        autoResume: true,
        resetIn: 120_000,
        idle: false,
      },
      {
        name: `with the provider reset ${providerReset} and a cancelled retry`,
        providerReset,
        resetIn: 120_000,
        idle: true,
      },
    ]),
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      providerReset,
      resetIn,
      idle,
    }: {
      autoResume?: boolean;
      snooze?: boolean;
      armed?: boolean;
      autoResumeSetting?: boolean;
      settled?: boolean;
      settingsOff?: boolean;
      providerReset?: "missing" | "expired";
      resetIn: number;
      idle: boolean;
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt:
              providerReset === "missing"
                ? null
                : providerReset === "expired"
                  ? DateTime.formatIso(at(-11 * DAY_MS))
                  : resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it("removes a squash-merged fork pull request T3 checked out under its own branch name", () => {
    expect(
      storageCleanupPullRequestMerged(pullRequest({ headRef: "contributor/fix" }), {
        ...squashed,
        branch: "t3code/pr-7/contributor/fix",
        checkedOut: true,
      }),
    ).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((stat) =>
      Option.getOrElse(
        Option.map(stat.blocks, (blocks) => Number(blocks) * 512),
        () => Number(stat.size),
      ),
    ),
  );

const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// GitCommandError keeps stderr out of its message; a setup step that fails names Git's reason.
const cleanupCommand =
  (git: GitVcsDriver.GitVcsDriver["Service"]) => (cwd: string, args: string[]) =>
    git.execute({ operation: "cleanup-test", cwd, args, allowNonZeroExit: true }).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) =>
          new GitCommandError({
            operation: "cleanup-test",
            command: `git ${args.join(" ")}`,
            cwd,
            detail: `exit ${result.exitCode}: ${result.stderr}`,
          }),
      ),
    );

// Each test copies only the initial commit. Worktrees and changes stay in its own repository.
let cleanupRepo: string;
beforeAll(() =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const command = cleanupCommand(yield* GitVcsDriver.GitVcsDriver);
    cleanupRepo = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-template-" });
    yield* command(cleanupRepo, ["init", "-b", "main", "--template="]);
    yield* command(cleanupRepo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(cleanupRepo, ["config", "user.name", "Cleanup test"]);
    yield* command(cleanupRepo, ["config", "maintenance.auto", "false"]);
    yield* fs.writeFileString(`${cleanupRepo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${cleanupRepo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(cleanupRepo, ["add", "."]);
    yield* command(cleanupRepo, ["commit", "-m", "initial"]);
  }).pipe(Effect.provide(cleanupTestLayer)),
);

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  sqlOverride?: SqlClient.SqlClient,
  // Moves the sweep's clock forward so freshly written files look idle. A
  // file's ctime cannot be backdated, only outwaited.
  clockOffsetMs = 0,
  dispatch?: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, unknown>,
  awaitSettled: (effectId: string) => Effect.Effect<void, string> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = cleanupCommand(git);
    yield* fs.copy(cleanupRepo, repo);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = `${config.worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    let settings: import("@t3tools/contracts/settings").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let openSessionCwd: string | null = null;
    let lateClaim: string | null = null;
    let onMidSweep: (() => void) | null = null;
    let worktreePathReads = 0;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let onSnapshotRead: Effect.Effect<void> = Effect.void;
    let checkpointRefQueries = 0;
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let duringPullRequestLookup: (cwd: string) => Effect.Effect<unknown> = () => Effect.void;
    let statusCommands = 0;
    let gitInspections = 0;
    const gitCwds: string[] = [];
    type GitHook = {
      readonly matches: (input: GitVcsDriver.ExecuteGitInput) => boolean;
      readonly run: Effect.Effect<void>;
    };
    let beforeGit: GitHook | null = null;
    let afterGit: GitHook | null = null;
    const worktreeListCalls: Array<{
      cwd: string;
      include: ((worktree: string) => boolean) | undefined;
    }> = [];
    let snapshotReads = 0;
    let terminals: TerminalSummary[] = [];
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const notices: Array<{ threadId: ThreadId; message: string }> = [];
    const threadCommands = yield* ThreadCommandExecutor.make;
    const activated = yield* Deferred.make<void>();
    const processRunner = yield* ProcessRunner.make();
    const baseClock = yield* Clock.Clock;
    // The base clock is a class, so its methods live on the prototype.
    const sweepClock: Clock.Clock = Object.assign(Object.create(baseClock) as Clock.Clock, {
      currentTimeMillis: Effect.map(
        baseClock.currentTimeMillis,
        (millis) => millis + clockOffsetMs,
      ),
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + clockOffsetMs,
    });
    const buildService = Layer.build(StorageCleanup.layer).pipe(
      Effect.provideService(Clock.Clock, sweepClock),
      Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            gitCwds.push(input.cwd);
            if (input.args[0] === "status") statusCommands++;
            // Inject the edit after cleanup's inspections, just before removal checks status.
            if (editBeforeRemoval && input.args.includes("--porcelain"))
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            const before = beforeGit;
            if (before !== null && before.matches(input)) {
              beforeGit = null;
              yield* before.run;
            }
            const result = yield* git.execute(input);
            const hook = afterGit;
            if (hook !== null && hook.matches(input)) {
              afterGit = null;
              yield* hook.run;
            }
            return result;
          }),
        listWorktreePaths: (cwd, include) => {
          worktreeListCalls.push({ cwd, include });
          return git.listWorktreePaths(cwd, include);
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const visible = threads.filter((thread) => thread.deletedAt === null);
            return {
              threads:
                input?.location === "archive"
                  ? []
                  : visible.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                input?.location === "active"
                  ? []
                  : visible.filter((thread) => thread.archivedAt !== null),
            };
          }).pipe(Effect.tap(() => Effect.suspend(() => onSnapshotRead))),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
        findThread: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.branch != null) {
              const branch = command.branch;
              threads = threads.map((thread) =>
                thread.id === command.threadId && thread.branch === command.expectedBranch
                  ? { ...thread, branch }
                  : thread,
              );
            }
            return { sequence: 0, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => result.stdout.trim() || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            return sessionLive;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(EffectOutbox.EffectOutboxV2, {
        awaitSettled,
      } as unknown as EffectOutbox.EffectOutboxV2["Service"]),
      Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      Effect.provideService(EventSink.EventSinkV2, {
        write: (input: { events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
          Effect.sync(() => {
            for (const event of input.events)
              if (event.type === "turn-item.updated" && event.payload.type === "system_notice")
                notices.push({ threadId: event.threadId, message: event.payload.message });
            return [];
          }),
      } as unknown as EventSink.EventSinkV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamReactorEvents: () => Stream.suspend(() => events),
        ...(dispatch === undefined ? {} : { dispatch }),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(
        SqlClient.SqlClient,
        sqlOverride ??
          (((strings: TemplateStringsArray) =>
            Effect.sync(() =>
              strings.join("").includes("retained_checkpoint_threads")
                ? []
                : openSessionCwd !== null &&
                    strings.join("").includes("projection_provider_sessions")
                  ? [
                      {
                        payload_json: JSON.stringify({
                          id: "session-1",
                          driver: "codex",
                          providerInstanceId: "codex",
                          status: "ready",
                          cwd: openSessionCwd,
                          model: null,
                          capabilities: CodexProviderCapabilities,
                          createdAt: "2026-06-01T12:00:00.000Z",
                          updatedAt: "2026-06-01T12:00:00.000Z",
                          lastError: null,
                        }),
                      },
                    ]
                  : strings.join("").includes("deleted_at IS NOT NULL")
                    ? deletedThreads.map((thread) => ({
                        payload_json: JSON.stringify(thread),
                        workspaceRoot: repo,
                      }))
                    : strings.join("").includes('AS "worktreePath"')
                      ? (() => {
                          const readIndex = ++worktreePathReads;
                          if (readIndex === 2) onMidSweep?.();
                          return [
                            ...threads.flatMap((thread) => thread.worktreePath ?? []),
                            ...storedWorktreePaths,
                            // Recorded after the sweep's first look at the threads.
                            ...(readIndex > 1 && lateClaim !== null ? [lateClaim] : []),
                          ].map((worktreePath) => ({ worktreePath }));
                        })()
                      : strings.join("").includes("scheduled_tasks")
                        ? scheduledThreadIds.map((threadId) => ({ threadId }))
                        : [],
            ).pipe(
              Effect.tap(() =>
                strings.join("").includes("retained_checkpoint_threads")
                  ? Effect.sync(() => checkpointRefQueries++)
                  : Effect.void,
              ),
            )) as unknown as SqlClient.SqlClient),
      ),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (input: { cwd: string; branch: string }) =>
          Effect.andThen(
            duringPullRequestLookup(input.cwd),
            Effect.sync(
              () =>
                branchPullRequests[`${input.cwd}#${input.branch}`] ??
                branchPullRequests[input.branch] ??
                null,
            ),
          ),
        commitPullRequest: (input: { commit: string }) =>
          Effect.sync(
            () =>
              Object.values(branchPullRequests).find(
                (pullRequest) => pullRequest.headSha === input.commit,
              ) ?? null,
          ),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.sync(() => terminals),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: (threadId) => pendingSettleThreadIds.includes(threadId),
        isQueued: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.succeed(false),
        settle: () => Effect.void,
        isPersisted: () => Effect.succeed(false),
      }),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, threadCommands),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    const context = yield* buildService;
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      restartService: () =>
        Effect.map(buildService, (restarted) =>
          Context.get(restarted, StorageCleanup.StorageCleanup),
        ),
      repo,
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      setPendingSettleScripts: (threadIds: ReadonlyArray<string>) => {
        pendingSettleThreadIds = threadIds;
      },
      fs,
      worktree,
      config,
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      advanceClock: (ms: number) => {
        clockOffsetMs += ms;
      },
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      setDuringPullRequestLookup: (next: typeof duringPullRequestLookup) => {
        duringPullRequestLookup = next;
      },
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setOnSnapshotRead: (hook: Effect.Effect<void>) => {
        onSnapshotRead = hook;
      },
      beforeGit: (
        matches: (input: GitVcsDriver.ExecuteGitInput) => boolean,
        run: Effect.Effect<void>,
      ) => {
        beforeGit = { matches, run };
      },
      afterGit: (
        matches: (input: GitVcsDriver.ExecuteGitInput) => boolean,
        run: Effect.Effect<void>,
      ) => {
        afterGit = { matches, run };
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      claimDuringSweep: (worktreePath: string) => {
        lateClaim = worktreePath;
      },
      onMidSweep: (hook: () => void) => {
        onMidSweep = hook;
      },
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        Effect.sync(() => {
          const terminal: TerminalSummary = {
            threadId: "thread-1",
            terminalId: "terminal-1",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
            ...paths,
          };
          terminals = [
            ...terminals.filter(
              (entry) =>
                entry.threadId !== terminal.threadId || entry.terminalId !== terminal.terminalId,
            ),
            terminal,
          ];
        }),
      notices: () => [...notices],
      gitInspections: () => gitInspections,
      gitCwds: () => gitCwds,
      worktreeListCalls: () => [...worktreeListCalls],
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      checkpointRefQueries: () => checkpointRefQueries,
      sessionLiveChecks: () => sessionLiveChecks,
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });
/** Files named big.bin count as 64 MB, so a folder holding one is worth deleting. */
const withBigFiles = (onWalk: () => Effect.Effect<unknown> = () => Effect.void) =>
  Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    const fs = yield* FileSystem.FileSystem;
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (target) =>
          target.endsWith("big.bin")
            ? onWalk().pipe(
                Effect.andThen(fs.lstat(target)),
                Effect.map((info) => ({ ...info, blocks: Option.some(131_072n) })),
              )
            : fs.lstat(target),
      }),
    );
  });
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* fixture.fs.symlink(adminDir.trim(), `${worktree}/.git`);
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | SecureRandom.SecureRandom
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
    | ChildProcessSpawner.ChildProcessSpawner
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* (
  rules: Partial<StorageCleanupSettings> = {},
  sqlOverride?: SqlClient.SqlClient,
) {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fixture = yield* cleanupFixture(
    { ...DEFAULT_SERVER_SETTINGS.storageCleanup, ...rules },
    sqlOverride ?? sql,
  );
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  const startedAt = yield* Clock.currentTimeMillis;
  const daysAgo = (days: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(startedAt - days * DAY_MS));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: {
      deleted?: boolean;
      archived?: boolean;
      source?: string;
      legacyOnly?: boolean;
      updatedDaysAgo?: number;
      settled?: boolean;
      pinned?: boolean;
      snoozedForDays?: number;
      running?: boolean;
      pendingEffect?: boolean;
    } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at:
        options.updatedDaysAgo === undefined ? timestamp : daysAgo(options.updatedDaysAgo),
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
        settledAt: options.settled ? daysAgo(40) : null,
        pinnedAt: options.pinned ? daysAgo(40) : null,
        snoozedUntil:
          options.snoozedForDays === undefined ? null : daysAgo(-options.snoozedForDays),
      }),
    })}`;
    if (options.running)
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: `run:${id}`,
        thread_id: id,
        ordinal: 1,
        provider: "codex",
        status: "running",
        requested_at: timestamp,
        payload_json: "{}",
      })}`;
    if (options.pendingEffect)
      yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
        effect_id: `effect:${id}`,
        command_id: `command:${id}`,
        thread_id: id,
        effect_type: "provider-runtime.continue",
        payload_json: "{}",
        status: "pending",
        available_at: timestamp,
        created_at: timestamp,
        updated_at: timestamp,
      })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 })}-start`,
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 3 })}-refused-start`,
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefsIn = (cwd: string, gitDirArgs: ReadonlyArray<string> = []) =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd,
        args: [...gitDirArgs, "for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 64 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  const digest = yield* Digest.Digest;
  const shadowStoreFor = Effect.fn("test.shadowStoreFor")(function* (commonDir: string) {
    const shadow = yield* CheckpointShadowRepo.shadowRepoFor(
      digest,
      path,
      config.checkpointReposDir,
      commonDir,
    );
    const gitDirArgs = CheckpointShadowRepo.gitDirArgs(shadow.repoDir);
    const addRefs = Effect.fn("test.addShadowRefs")(function* (refs: ReadonlyArray<string>) {
      if (!(yield* fixture.fs.exists(`${shadow.repoDir}/HEAD`))) {
        yield* command(config.checkpointReposDir, ["init", "--bare", "--quiet", shadow.repoDir]);
      }
      yield* command(shadow.repoDir, [...gitDirArgs, "fetch", "--quiet", commonDir, "HEAD"]);
      const head = (yield* command(commonDir, [
        `--git-dir=${commonDir}`,
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      for (const ref of refs)
        yield* command(shadow.repoDir, [...gitDirArgs, "update-ref", ref, head]);
    });
    return { shadow, addRefs, listRefs: () => listRefsIn(shadow.repoDir, gitDirArgs) };
  });
  const root = yield* shadowStoreFor(`${repo}/.git`);
  return {
    ...fixture,
    sql,
    shadow: root.shadow,
    addThread,
    addShadowRefs: root.addRefs,
    listRefs: () => listRefsIn(repo),
    listShadowRefs: root.listRefs,
    listRefsIn,
    shadowStoreFor,
  };
});

const subagentChatFixture = Effect.fn("test.subagentChatFixture")(function* (
  days: number | null = 3,
  rules: Partial<StorageCleanupSettings> = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const deletedAt = DateTime.formatIso(yield* DateTime.now);
  const events: string[] = [];
  let refuse = new Set<string>();
  let purgeSettles: (effectId: string) => Effect.Effect<void, string> = () => Effect.void;
  // Stands in for the orchestrator: a delete tombstones the row, as the real projection does,
  // and a refused command id stays refused, as the real receipt does.
  const rejected = new Set<string>();
  const dispatch = (command: OrchestrationV2ServerCommand) =>
    Effect.gen(function* () {
      dispatched.push(command);
      events.push(`dispatch:${command.commandId}`);
      if (command.type !== "thread.delete") return yield* Effect.die("unexpected command");
      if (rejected.has(command.commandId)) return yield* Effect.fail("previously rejected");
      if (refuse.has(command.threadId)) {
        rejected.add(command.commandId);
        return yield* Effect.fail("refused");
      }
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET deleted_at = ${deletedAt}
        WHERE thread_id = ${command.threadId}
      `;
      return { sequence: 1, storedEvents: [] };
    });
  const fixture = yield* cleanupFixture(
    { ...DEFAULT_SERVER_SETTINGS.storageCleanup, ...rules, subagentChatsAfterDays: days },
    sql,
    0,
    dispatch,
    (effectId) => {
      events.push(`purge:${effectId}`);
      return purgeSettles(effectId);
    },
  );
  const day = 24 * 60 * 60 * 1_000;
  const startedAt = yield* Clock.currentTimeMillis;
  const iso = (daysAgo: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(startedAt - daysAgo * day));
  const addThread = Effect.fn("test.addSubagentChatThread")(function* (
    id: string,
    options: {
      parent?: string;
      relationship?: "subagent" | "fork";
      settled?: boolean;
      updatedDaysAgo?: number;
      pinned?: boolean;
      snoozedForDays?: number;
      run?: "running" | "completed";
    } = {},
  ) {
    const settledAt = options.settled === false ? null : iso(10);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: iso(30),
      updated_at: iso(options.updatedDaysAgo ?? 10),
      archived_at: null,
      deleted_at: null,
      payload_json: JSON.stringify({
        lineage: {
          parentThreadId: options.parent ?? null,
          relationshipToParent:
            options.parent === undefined ? null : (options.relationship ?? "subagent"),
          rootThreadId: options.parent ?? id,
        },
        settledAt,
        pinnedAt: options.pinned ? iso(10) : null,
        snoozedUntil: options.snoozedForDays === undefined ? null : iso(-options.snoozedForDays),
      }),
    })}`;
    if (options.run !== undefined)
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: `run:${id}`,
        thread_id: id,
        ordinal: 1,
        provider: "codex",
        status: options.run,
        requested_at: iso(10),
        payload_json: "{}",
      })}`;
  });
  // A pass runs in its own fiber, so a sweep's report is final only once the pass has ended.
  const settle = () =>
    fixture.service.runNow.pipe(
      Effect.andThen(fixture.service.drain),
      Effect.andThen(fixture.service.latestReport),
      Effect.map((report) => report!),
    );
  const deletedIds = () =>
    sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NOT NULL ORDER BY thread_id
    `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));
  return {
    ...fixture,
    settle,
    addThread,
    dispatched,
    events,
    deletedIds,
    refuse: (...ids: string[]) => {
      refuse = new Set(ids);
    },
    onPurge: (next: (effectId: string) => Effect.Effect<void, string>) => {
      purgeSettles = next;
    },
  };
});

describe("subagent chat cleanup", () => {
  it.live("deletes an old finished subagent chat and keeps every chat that should stay", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, dispatched, deletedIds } = yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("old-child", { parent: "root" });
        yield* addThread("old-grandchild", { parent: "old-child" });
        yield* addThread("recent-child", { parent: "root", updatedDaysAgo: 1 });
        yield* addThread("pinned-child", { parent: "root", pinned: true });
        yield* addThread("snoozed-child", { parent: "root", snoozedForDays: 2 });
        yield* addThread("running-child", { parent: "root", run: "running" });
        yield* addThread("unsettled-child", { parent: "root", settled: false });
        yield* addThread("fork-child", { parent: "root", relationship: "fork" });
        yield* addThread("old-completed-run", { parent: "root", run: "completed" });
        yield* addThread("open-root", { settled: false });
        yield* addThread("child-of-open-root", { parent: "open-root" });
        yield* addThread("pinned-root", { pinned: true });
        yield* addThread("child-of-pinned-root", { parent: "pinned-root" });
        const report = yield* settle();
        expect(yield* deletedIds()).toEqual(["old-child", "old-completed-run", "old-grandchild"]);
        expect(
          dispatched.map((command) => command.commandId.split(":").slice(0, 3).join(":")).sort(),
        ).toEqual([
          "storage-cleanup:subagent-chat:old-child",
          "storage-cleanup:subagent-chat:old-completed-run",
          "storage-cleanup:subagent-chat:old-grandchild",
        ]);
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "subagent-chats",
            outcome: "removed",
            reason: "Deleted 3 finished subagent chats",
          }),
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("deletes nothing while the setting is off", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, dispatched, deletedIds } = yield* subagentChatFixture(null);
        yield* addThread("root");
        yield* addThread("old-child", { parent: "root" });
        const report = yield* settle();
        expect(dispatched).toEqual([]);
        expect(yield* deletedIds()).toEqual([]);
        expect(report.entries.some((entry) => entry.kind === "subagent-chats")).toBe(false);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("finds nothing to do the second time", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, dispatched } = yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("old-child", { parent: "root" });
        yield* settle();
        expect(dispatched).toHaveLength(1);
        const second = yield* settle();
        expect(dispatched).toHaveLength(1);
        expect(second.entries).toContainEqual(
          expect.objectContaining({ kind: "subagent-chats", outcome: "kept" }),
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("skips a delete the orchestrator refuses and still deletes the rest", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, deletedIds, refuse } = yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("a-refused", { parent: "root", updatedDaysAgo: 20 });
        yield* addThread("b-deleted", { parent: "root" });
        refuse("a-refused");
        const report = yield* settle();
        expect(yield* deletedIds()).toEqual(["b-deleted"]);
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "subagent-chats",
            outcome: "removed",
            reason: "Deleted 1 finished subagent chat; 1 could not be deleted",
          }),
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a subagent of a fork whose source chat is finished while the fork is live", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, deletedIds } = yield* subagentChatFixture();
        yield* addThread("source");
        yield* addThread("pinned-fork", { parent: "source", relationship: "fork", pinned: true });
        yield* addThread("sub-of-pinned-fork", { parent: "pinned-fork" });
        yield* addThread("running-fork", {
          parent: "source",
          relationship: "fork",
          settled: false,
          run: "running",
        });
        yield* addThread("sub-of-running-fork", { parent: "running-fork" });
        yield* addThread("snoozed-fork", {
          parent: "source",
          relationship: "fork",
          snoozedForDays: 2,
        });
        yield* addThread("sub-of-snoozed-fork", { parent: "snoozed-fork" });
        yield* addThread("deep-sub-of-pinned-fork", { parent: "sub-of-pinned-fork" });
        // A finished fork owns its subagents even when its source chat is still open.
        yield* addThread("open-source", { settled: false });
        yield* addThread("settled-fork", { parent: "open-source", relationship: "fork" });
        yield* addThread("sub-of-settled-fork", { parent: "settled-fork" });
        yield* settle();
        expect(yield* deletedIds()).toEqual(["sub-of-settled-fork"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("waits for each delete's purge before the next delete", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, events } = yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("a-child", { parent: "root", updatedDaysAgo: 20 });
        yield* addThread("b-child", { parent: "root", updatedDaysAgo: 15 });
        yield* settle();
        const commandIds = events.flatMap((event) =>
          event.startsWith("dispatch:") ? [event.slice("dispatch:".length)] : [],
        );
        expect(commandIds).toHaveLength(2);
        expect(events).toEqual([
          `dispatch:${commandIds[0]}`,
          `purge:effect:${commandIds[0]}:thread-content.purge`,
          `dispatch:${commandIds[1]}`,
          `purge:effect:${commandIds[1]}:thread-content.purge`,
        ]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("ends the pass when a purge cannot be watched and leaves the rest for the next one", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, deletedIds, onPurge, advanceClock } =
          yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("a-child", { parent: "root", updatedDaysAgo: 20 });
        yield* addThread("b-child", { parent: "root", updatedDaysAgo: 15 });
        onPurge(() => Effect.fail("outbox unavailable"));
        const stopped = yield* settle();
        expect(yield* deletedIds()).toEqual(["a-child"]);
        expect(stopped.entries).toContainEqual(
          expect.objectContaining({
            kind: "subagent-chats",
            reason: "Deleted 1 finished subagent chat; stopped early because a purge was slow",
          }),
        );
        onPurge(() => Effect.void);
        advanceClock(1_000);
        yield* settle();
        expect(yield* deletedIds()).toEqual(["a-child", "b-child"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("retries a delete the orchestrator refused on the next pass", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, deletedIds, refuse, advanceClock } =
          yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("child", { parent: "root" });
        refuse("child");
        yield* settle();
        expect(yield* deletedIds()).toEqual([]);
        refuse();
        advanceClock(1_000);
        yield* settle();
        expect(yield* deletedIds()).toEqual(["child"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("finishes the sweep's other rules while a subagent pass is still running", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, onPurge, events, deletedIds, fs, worktree } =
          yield* subagentChatFixture(3, { worktreeAfterDays: 8 });
        yield* addThread("root");
        yield* addThread("a-child", { parent: "root", updatedDaysAgo: 20 });
        yield* addThread("b-child", { parent: "root", updatedDaysAgo: 15 });
        const purgeStarted = yield* Deferred.make<void>();
        const purgeMayFinish = yield* Deferred.make<void>();
        onPurge(() =>
          Deferred.succeed(purgeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(purgeMayFinish)),
          ),
        );
        const report = yield* service.runNow;
        yield* Deferred.await(purgeStarted);
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(report.entries).toContainEqual(
          expect.objectContaining({ kind: "worktree", outcome: "removed" }),
        );
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "subagent-chats",
            reason: "Looking for finished subagent chats to delete",
          }),
        );
        // The pass is parked on its first purge.
        expect(events.filter((event) => event.startsWith("dispatch:"))).toHaveLength(1);
        yield* Deferred.succeed(purgeMayFinish, undefined);
        yield* service.drain;
        expect(yield* deletedIds()).toEqual(["a-child", "b-child"]);
        // The rule's last result replaces the in-progress line once the pass ends.
        expect((yield* service.latestReport)?.entries).toContainEqual(
          expect.objectContaining({
            kind: "subagent-chats",
            outcome: "removed",
            reason: "Deleted 2 finished subagent chats",
          }),
        );
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("does not start a second pass while one is running", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, onPurge, dispatched, deletedIds } =
          yield* subagentChatFixture();
        yield* addThread("root");
        yield* addThread("a-child", { parent: "root", updatedDaysAgo: 20 });
        yield* addThread("b-child", { parent: "root", updatedDaysAgo: 15 });
        const purgeStarted = yield* Deferred.make<void>();
        const purgeMayFinish = yield* Deferred.make<void>();
        onPurge(() =>
          Deferred.succeed(purgeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(purgeMayFinish)),
          ),
        );
        yield* service.runNow;
        yield* Deferred.await(purgeStarted);
        // A manual run and a settings-style request both arrive mid-pass.
        const again = yield* service.runNow;
        expect(again.entries).toContainEqual(
          expect.objectContaining({ kind: "subagent-chats", outcome: "removed" }),
        );
        expect(dispatched).toHaveLength(1);
        yield* Deferred.succeed(purgeMayFinish, undefined);
        yield* service.drain;
        // One pass handled both chats, once each, and nothing queued a repeat after it.
        expect(dispatched.map((command) => command.commandId.split(":")[2])).toEqual([
          "a-child",
          "b-child",
        ]);
        expect(yield* deletedIds()).toEqual(["a-child", "b-child"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("stops a running pass when the server shuts down", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fixture = yield* subagentChatFixture().pipe(Scope.provide(scope));
        yield* fixture.addThread("root");
        yield* fixture.addThread("a-child", { parent: "root", updatedDaysAgo: 20 });
        yield* fixture.addThread("b-child", { parent: "root", updatedDaysAgo: 15 });
        const purgeStarted = yield* Deferred.make<void>();
        fixture.onPurge(() =>
          Deferred.succeed(purgeStarted, undefined).pipe(Effect.andThen(Effect.never)),
        );
        yield* fixture.service.runNow;
        yield* Deferred.await(purgeStarted);
        yield* Scope.close(scope, Exit.void);
        expect(fixture.dispatched).toHaveLength(1);
        expect(yield* fixture.deletedIds()).toEqual(["a-child"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("pages past candidates it keeps and deletes at most 2,000 per pass", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { settle, addThread, dispatched, deletedIds } = yield* subagentChatFixture();
        yield* addThread("open-root", { settled: false });
        yield* addThread("root");
        // The oldest candidates sit under an open root, so the first page has nothing to delete.
        for (let i = 0; i < 520; i++)
          yield* addThread(`kept-${String(i).padStart(4, "0")}`, {
            parent: "open-root",
            updatedDaysAgo: 40,
          });
        for (let i = 0; i < 2_010; i++)
          yield* addThread(`gone-${String(i).padStart(4, "0")}`, { parent: "root" });
        yield* settle();
        expect(dispatched).toHaveLength(2_000);
        expect(yield* deletedIds()).toHaveLength(2_000);
        yield* settle();
        expect(dispatched).toHaveLength(2_010);
        expect(dispatched.some((command) => command.commandId.includes(":kept-"))).toBe(false);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

describe("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const active = yield* addThread("active");
        const retained = [
          ...active,
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        const fs = yield* FileSystem.FileSystem;
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        const hooks = `${repo}/.git/hooks`;
        yield* fs.makeDirectory(hooks, { recursive: true });
        yield* fs.writeFileString(
          `${hooks}/reference-transaction`,
          `#!/bin/sh\ntouch '${repo}/.git/hook-ran'\n`,
        );
        yield* fs.chmod(`${hooks}/reference-transaction`, 0o755);
        yield* command(repo, ["config", "core.hooksPath", hooks]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        expect(yield* fs.exists(`${repo}/.git/hook-ran`)).toBe(false);
        // A deleted thread's capture index goes with its refs; a live thread keeps its own.
        expect(yield* fs.exists(captureIndexOf(deleted.at(-1)!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active.at(-1)!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        // A damaged fork row no longer names its source, but its transfer does.
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers ${sql.insert({
          context_transfer_id: "transfer:intermediate",
          source_thread_id: "root",
          target_thread_id: "intermediate",
          type: "fork",
          status: "consumed",
          updated_at: DateTime.formatIso(at(0)),
          payload_json: "{}",
        })}`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = '!' || payload_json WHERE thread_id = 'intermediate'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = substr(payload_json, 2) WHERE thread_id = 'intermediate'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a deleted thread's checkpoint rows once its refs are gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread } = yield* checkpointCleanupFixture();
        const ids = ["deleted", "deleted-ancestor", "fork", "active"] as const;
        yield* addThread("deleted", { deleted: true });
        yield* addThread("deleted-ancestor", { deleted: true });
        yield* addThread("fork", { source: "deleted-ancestor" });
        yield* addThread("active");
        for (const id of ids) {
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
            checkpoint_id: `checkpoint:${id}`,
            thread_id: id,
            scope_id: `scope:${id}`,
            node_id: `node:${id}`,
            ordinal_within_scope: 0,
            status: "ready",
            captured_at: DateTime.formatIso(at(0)),
            payload_json: "{}",
          })}`;
        }
        yield* service.runNow;
        const remaining = (table: "checkpoints" | "checkpoint_scopes") =>
          sql<{ readonly threadId: string }>`
            SELECT DISTINCT thread_id AS "threadId"
            FROM ${sql(`orchestration_v2_projection_${table}`)}
            ORDER BY thread_id
          `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
        const kept = ["active", "deleted-ancestor", "fork"];
        expect(yield* remaining("checkpoints")).toEqual(kept);
        expect(yield* remaining("checkpoint_scopes")).toEqual(kept);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a deinitialized submodule's scope until its refs can be listed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-submodule-" });
        yield* command(source, ["clone", "--no-hardlinks", repo, "."]);
        const fileProtocol = ["-c", "protocol.file.allow=always"];
        yield* command(repo, [...fileProtocol, "submodule", "add", source, "nested"]);
        yield* command(repo, ["commit", "-m", "add submodule"]);
        const nested = `${repo}/nested`;
        const scopeId = CheckpointScopeId.make("scope:nested");
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 });
        yield* command(nested, ["update-ref", ref, "HEAD"]);
        yield* addThread("deleted", { deleted: true, legacyOnly: true });
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
          scope_id: scopeId,
          thread_id: "deleted",
          node_id: "node:nested",
          kind: "manual",
          ordinal_within_parent: 0,
          advances_app_run_count: 0,
          created_at: DateTime.formatIso(at(0)),
          payload_json: JSON.stringify({ cwd: nested, repositoryPath: nested }),
        })}`;
        const scopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
        `.pipe(Effect.map((rows) => rows.map((row) => row.scopeId)));
        // Git now answers from the parent repository, which holds none of the scope's refs.
        yield* command(repo, ["submodule", "deinit", "-f", "nested"]);
        yield* service.runNow;
        expect(yield* scopes).toEqual([scopeId]);
        yield* command(repo, [...fileProtocol, "submodule", "update", "--init", "nested"]);
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toContain(ref);
        yield* service.runNow;
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toBe("");
        expect(yield* scopes).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps checkpoint scopes while the ref listing is cut off", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        let cutOff = true;
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.map((result) => {
                  if (!cutOff || input.operation !== "StorageCleanup.listCheckpointRefs")
                    return result;
                  cutOff = false;
                  const firstLine = result.stdout.slice(0, result.stdout.indexOf("\n") + 1);
                  return { ...result, stdout: firstLine, stdoutTruncated: true };
                }),
              ),
          }),
        );
        const refs = yield* addThread("deleted", { deleted: true });
        const scopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
        `;
        yield* service.runNow;
        expect(yield* listRefs()).toHaveLength(refs.length - 1);
        expect(yield* scopes).toHaveLength(1);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
        expect(yield* scopes).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("plans the retained ancestry once and probes deleted threads by key", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture(
          {},
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
        );
        yield* addThread("root", { deleted: true });
        yield* addThread("intermediate", { deleted: true, source: "root" });
        yield* addThread("child", { source: "intermediate" });
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        expect(yield* listRefs()).not.toHaveLength(0);
        const planOf = (match: (text: string) => boolean) => {
          const statement = statements.find((candidate) => match(candidate.compile()[0]));
          expect(statement).toBeDefined();
          const [text, params] = statement!.compile();
          return sql
            .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
        };
        // A correlated CO-ROUTINE re-runs the recursive CTE once per deleted thread.
        const candidates = yield* planOf((text) => text.includes("retained_checkpoint_threads"));
        expect(candidates).not.toContain("CO-ROUTINE retained_checkpoint_threads");
        const batchDelete = yield* planOf((text) =>
          text.includes("DELETE FROM orchestration_v2_projection_checkpoint_scopes"),
        );
        expect(batchDelete).not.toMatch(/SCAN orchestration_v2_projection_threads/);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("reads only deleted threads that still have a worktree, by index", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread } = yield* checkpointCleanupFixture(
          { worktreeOnDelete: true },
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
        );
        yield* addThread("active");
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        const statement = statements.find((candidate) => {
          const text = candidate.compile()[0];
          return (
            text.includes('SELECT t.payload_json, p.workspace_root AS "workspaceRoot"') &&
            text.includes("t.deleted_at IS NOT NULL")
          );
        });
        expect(statement).toBeDefined();
        const [text, params] = statement!.compile();
        const plan = yield* sql
          .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));
        // A bare SCAN reads and decodes every live thread and worktree-less tombstone.
        expect(plan).not.toContain("SCAN t");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("cleans many deleted checkpoint scopes without removing live refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const retained = yield* addThread("active");
        // Each deleted thread has two owned ref prefixes; exceed the targeted query limit.
        for (let index = 0; index < 33; index++) {
          yield* addThread(`deleted-${index}`, { deleted: true });
        }
        // Live refs whose names alone exceed 16 MiB, as in a busy monorepo, and a deleted
        // thread that owns tens of thousands of refs.
        const live = Array.from(
          { length: 200_000 },
          (_, index) =>
            `refs/t3/orchestration-v2/checkpoints/${Base64Url.encode(`live-${index % 5_000}`.padEnd(32, "-"))}/ordinal/${Math.floor(index / 5_000)}`,
        );
        const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
        const packed = [
          ...live,
          ...Array.from({ length: 25_000 }, (_, turn) =>
            legacyCheckpointRef("deleted-0", turn + 1),
          ),
        ].toSorted();
        yield* fs.writeFileString(
          `${repo}/.git/packed-refs`,
          `# pack-refs with: peeled fully-peeled sorted \n${packed.map((ref) => `${head} ${ref}\n`).join("")}`,
        );
        yield* service.runNow;
        const liveRefs = new Set(live);
        const refs = yield* listRefs();
        expect(refs.filter((ref) => !liveRefs.has(ref))).toEqual(retained.toSorted());
        expect(refs.length).toBe(live.length + retained.length);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("pages past a full page of rejected refs to delete valid checkpoints behind them", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        yield* addThread("deleted-padded", { deleted: true, legacyOnly: true });
        const prefix = `refs/t3/checkpoints/${Base64Url.encode("deleted-padded")}/turn/`;
        // Zero-padded ordinals sort lexicographically before "1" and are rejected by the ordinal regex.
        const rejected = Array.from(
          { length: 10_005 },
          (_, index) => `${prefix}0${String(index).padStart(5, "0")}`,
        );
        const valid = [`${prefix}1`, `${prefix}2`];
        const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
        const packed = [...rejected, ...valid].toSorted();
        yield* fs.writeFileString(
          `${repo}/.git/packed-refs`,
          `# pack-refs with: peeled fully-peeled sorted \n${packed.map((ref) => `${head} ${ref}\n`).join("")}`,
        );
        yield* service.runNow;
        const remaining = yield* listRefs();
        expect(remaining).toEqual(rejected.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("prunes a deleted thread's refs and capture index from its shadow repository", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, shadow, addThread, addShadowRefs, listRefs, listShadowRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        const active = yield* addThread("active");
        yield* addShadowRefs([...deleted, ...active]);
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, shadow.repoDir);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted[0]!, active[0]!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(active.toSorted());
        expect(yield* listShadowRefs()).toEqual(active.toSorted());
        expect(yield* fs.exists(captureIndexOf(deleted[0]!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active[0]!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("prunes settled threads' checkpoints once checkpointRefsSettledAfterDays passes", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, addShadowRefs, listRefs, listShadowRefs } =
          yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const old = { updatedDaysAgo: 30 };
        const expired = [
          ...(yield* addThread("old-settled", { ...old, settled: true })),
          ...(yield* addThread("old-archived", { ...old, archived: true })),
        ];
        const kept = [
          ...(yield* addThread("recent-settled", { updatedDaysAgo: 1, settled: true })),
          ...(yield* addThread("old-unsettled", old)),
          ...(yield* addThread("old-pinned", { ...old, settled: true, pinned: true })),
          ...(yield* addThread("old-snoozed", { ...old, settled: true, snoozedForDays: 5 })),
          ...(yield* addThread("old-running", { ...old, settled: true, running: true })),
          ...(yield* addThread("old-source", { ...old, settled: true })),
          ...(yield* addThread("fork", { updatedDaysAgo: 1, source: "old-source" })),
        ];
        yield* addShadowRefs([...expired, ...kept]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(kept.toSorted());
        expect(yield* listShadowRefs()).toEqual(kept.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps settled threads' checkpoints while checkpointRefsSettledAfterDays is off", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
        const kept = [
          ...(yield* addThread("old-settled", { updatedDaysAgo: 30, settled: true })),
          ...(yield* addThread("old-archived", { updatedDaysAgo: 30, archived: true })),
        ];
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(kept.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each(["pendingEffect", "running"] as const)(
    "keeps every fork ancestor of a deleted thread while it has %s",
    (inUse) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
          const kept = [
            ...(yield* addThread("grandparent", { deleted: true })),
            ...(yield* addThread("parent", { deleted: true, source: "grandparent" })),
            ...(yield* addThread("leaf", { deleted: true, source: "parent", [inUse]: true })),
          ];
          yield* service.runNow;
          expect(yield* listRefs()).toEqual(kept.toSorted());
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("keeps the checkpoints of a thread unarchived after the sweep selected it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, afterGit, addThread, listRefs } = yield* checkpointCleanupFixture({
          checkpointRefsSettledAfterDays: 7,
        });
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        afterGit(
          (input) => input.operation === "StorageCleanup.checkpointRepository",
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(reopened.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps the checkpoints of a thread reopened after its refs were listed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, afterGit, addThread, addShadowRefs, listRefs, listShadowRefs } =
          yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        const expired = yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        yield* addShadowRefs([...reopened, ...expired]);
        afterGit(
          (input) => input.operation === "StorageCleanup.listCheckpointRefs",
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(reopened.toSorted());
        expect(yield* listShadowRefs()).toEqual(reopened.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("restores the checkpoints of a thread reopened while its refs were being deleted", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
        yield* addShadowRefs(reopened);
        const shadowGit = [`--git-dir=${shadow.repoDir}`];
        const commits = Effect.forEach(reopened, (ref) =>
          command(shadow.repoDir, [...shadowGit, "rev-parse", ref]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        );
        const before = yield* commits;
        fixture.beforeGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* fixture.listRefs()).toEqual([]);
        expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
        expect(yield* commits).toEqual(before);
        yield* command(shadow.repoDir, [...shadowGit, "fsck", "--full", "--no-dangling"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("restores every store's checkpoints of a thread reopened before its shadow delete", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        yield* addShadowRefs(reopened);
        const shadowGit = [`--git-dir=${shadow.repoDir}`];
        const commits = Effect.forEach(reopened, (ref) =>
          Effect.all([
            command(repo, ["rev-parse", ref]),
            command(shadow.repoDir, [...shadowGit, "rev-parse", ref]),
          ]).pipe(Effect.map((results) => results.map((result) => result.stdout.trim()))),
        );
        const before = yield* commits;
        fixture.beforeGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* fixture.listRefs()).toEqual(reopened.toSorted());
        expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
        expect(yield* commits).toEqual(before);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("restores the rest of a reopened thread's checkpoints when one was written again", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
        yield* addShadowRefs(reopened);
        const shadowGit = (args: string[]) =>
          command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
        const head = yield* shadowGit(["rev-parse", reopened[0]!]);
        const rewritten = yield* shadowGit([
          "commit-tree",
          `${head}^{tree}`,
          "-p",
          head,
          "-m",
          "new",
        ]);
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          Effect.all([
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
            shadowGit(["update-ref", reopened[1]!, rewritten]),
          ]).pipe(Effect.asVoid, Effect.orDie),
        );
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
        expect(yield* Effect.forEach(reopened, (ref) => shadowGit(["rev-parse", ref]))).toEqual([
          head,
          rewritten,
          head,
          head,
          head,
        ]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("restores a reopened checkpoint a held ref lock kept out, with no gc until then", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, fs, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
        yield* addShadowRefs(reopened);
        const shadowGit = (args: string[]) =>
          command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
        const listShadowHolds = () =>
          shadowGit(["for-each-ref", "--format=%(refname)", "refs/t3-hold/"]).pipe(
            Effect.map((out) => out.split("\n").filter(Boolean)),
          );
        const blocked = reopened[1]!;
        const head = yield* shadowGit(["rev-parse", blocked]);
        const only = yield* shadowGit(["commit-tree", `${head}^{tree}`, "-p", head, "-m", "only"]);
        yield* shadowGit(["update-ref", blocked, only]);
        const lock = `${shadow.repoDir}/${blocked}.lock`;
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          Effect.all([
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
            fs.makeDirectory(lock.slice(0, lock.lastIndexOf("/")), { recursive: true }),
            fs.writeFileString(lock, ""),
          ]).pipe(Effect.asVoid, Effect.orDie),
        );
        let gcRan = false;
        fixture.beforeGit(
          (input) => input.cwd === shadow.repoDir && input.args.includes("gc"),
          Effect.sync(() => {
            gcRan = true;
          }),
        );
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual(
          reopened.filter((ref) => ref !== blocked).toSorted(),
        );
        expect(gcRan).toBe(false);
        expect(yield* shadowGit(["cat-file", "-t", only])).toBe("commit");
        expect((yield* listShadowHolds()).length).toBe(1);

        yield* fs.remove(lock);
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
        expect(yield* shadowGit(["rev-parse", blocked])).toBe(only);
        expect(gcRan).toBe(true);
        expect(yield* listShadowHolds()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a pending restore for an expired thread through the final reopen check", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, fs, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
        for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
        yield* addShadowRefs(reopened);
        const shadowGit = (args: string[]) =>
          command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
        const listShadowHolds = () =>
          shadowGit(["for-each-ref", "--format=%(refname)", "refs/t3-hold/"]).pipe(
            Effect.map((out) => out.split("\n").filter(Boolean)),
          );
        const blocked = reopened[1]!;
        const head = yield* shadowGit(["rev-parse", blocked]);
        const only = yield* shadowGit(["commit-tree", `${head}^{tree}`, "-p", head, "-m", "only"]);
        yield* shadowGit(["update-ref", blocked, only]);
        const lock = `${shadow.repoDir}/${blocked}.lock`;
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          Effect.all([
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
            fs.makeDirectory(lock.slice(0, lock.lastIndexOf("/")), { recursive: true }),
            fs.writeFileString(lock, ""),
          ]).pipe(Effect.asVoid, Effect.orDie),
        );
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual(
          reopened.filter((ref) => ref !== blocked).toSorted(),
        );
        expect((yield* listShadowHolds()).length).toBe(1);

        yield* fs.remove(lock);
        const archivedAt = DateTime.formatIso(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 30 * 86_400_000),
        );
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${archivedAt} WHERE thread_id = 'reopened'`;
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
        expect(yield* shadowGit(["rev-parse", blocked])).toBe(only);
        expect(yield* listShadowHolds()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "recovers a locked restore across a service restart and does not resurrect it after rewind",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
          const {
            service,
            restartService,
            sql,
            fs,
            repo,
            command,
            shadow,
            addThread,
            addShadowRefs,
          } = fixture;
          const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
          for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
          yield* addShadowRefs(reopened);
          const shadowGit = (args: string[]) =>
            command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          const listShadowHolds = () =>
            shadowGit(["for-each-ref", "--format=%(refname)", "refs/t3-hold/"]).pipe(
              Effect.map((out) => out.split("\n").filter(Boolean)),
            );
          const blocked = reopened[1]!;
          const head = yield* shadowGit(["rev-parse", blocked]);
          const only = yield* shadowGit([
            "commit-tree",
            `${head}^{tree}`,
            "-p",
            head,
            "-m",
            "only",
          ]);
          yield* shadowGit(["update-ref", blocked, only]);
          const lock = `${shadow.repoDir}/${blocked}.lock`;
          fixture.afterGit(
            (input) =>
              input.operation === "StorageCleanup.deleteCheckpointRefs" &&
              input.cwd === shadow.repoDir,
            Effect.all([
              sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
              fs.makeDirectory(lock.slice(0, lock.lastIndexOf("/")), { recursive: true }),
              fs.writeFileString(lock, ""),
            ]).pipe(Effect.asVoid, Effect.orDie),
          );
          let gcRan = false;
          fixture.beforeGit(
            (input) => input.cwd === shadow.repoDir && input.args.includes("gc"),
            Effect.sync(() => {
              gcRan = true;
            }),
          );
          yield* service.runNow;
          expect(gcRan).toBe(false);
          expect((yield* listShadowHolds()).length).toBe(1);

          yield* fs.remove(lock);
          const restarted = yield* restartService();
          yield* restarted.runNow;
          expect(yield* fixture.listShadowRefs()).toEqual(reopened.toSorted());
          expect(yield* shadowGit(["rev-parse", blocked])).toBe(only);
          expect(yield* listShadowHolds()).toEqual([]);
          expect(gcRan).toBe(true);

          yield* shadowGit(["update-ref", "-d", blocked]);
          yield* restarted.runNow;
          expect(yield* fixture.listShadowRefs()).toEqual(
            reopened.filter((ref) => ref !== blocked).toSorted(),
          );
          expect(yield* listShadowHolds()).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live(
    "does not resurrect a checkpoint ref deleted concurrently when guarded delete fails",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
          const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
          const reopened = yield* addThread("reopened", { updatedDaysAgo: 30, archived: true });
          for (const ref of reopened) yield* command(repo, ["update-ref", "-d", ref]);
          yield* addShadowRefs(reopened);
          const discarded = reopened[2]!;
          fixture.beforeGit(
            (input) =>
              input.operation === "StorageCleanup.deleteCheckpointRefs" &&
              input.cwd === shadow.repoDir,
            Effect.all([
              sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
              command(shadow.repoDir, [
                `--git-dir=${shadow.repoDir}`,
                "update-ref",
                "-d",
                discarded,
              ]),
            ]).pipe(Effect.asVoid, Effect.orDie),
          );
          yield* service.runNow;
          expect(yield* fixture.listShadowRefs()).toEqual(
            reopened.filter((ref) => ref !== discarded).toSorted(),
          );
          const holds = (yield* command(shadow.repoDir, [
            `--git-dir=${shadow.repoDir}`,
            "for-each-ref",
            "--format=%(refname)",
            "refs/t3-hold/",
          ])).stdout.trim();
          expect(holds).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("ignores checkpoint hold refs owned by another home in a shared repository", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, repo, command, addThread } = fixture;
        yield* addThread("expired", { updatedDaysAgo: 30, archived: true });
        const foreignHold = `refs/t3-hold/0000000000000000/${Base64Url.encode("foreign")}/checkpoints/${Base64Url.encode("foreign")}/turn/0`;
        yield* command(repo, ["update-ref", foreignHold, "HEAD"]);
        yield* service.runNow;
        expect(
          (yield* command(repo, ["for-each-ref", "--format=%(refname)", "refs/t3-hold/"])).stdout
            .trim()
            .split("\n"),
        ).toEqual([foreignHold]);
        expect(yield* fixture.listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("recovers a locked legacy checkpoint restore after a service restart", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, restartService, sql, fs, repo, command, addThread } = fixture;
        const reopened = yield* addThread("reopened", {
          updatedDaysAgo: 30,
          archived: true,
          legacyOnly: true,
        });
        const blocked = reopened[0]!;
        const head = (yield* command(repo, ["rev-parse", blocked])).stdout.trim();
        const only = (yield* command(repo, [
          "commit-tree",
          `${head}^{tree}`,
          "-p",
          head,
          "-m",
          "only",
        ])).stdout.trim();
        yield* command(repo, ["update-ref", blocked, only]);
        const lock = `${repo}/.git/${blocked}.lock`;
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === `${repo}/.git`,
          Effect.all([
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
            fs.makeDirectory(lock.slice(0, lock.lastIndexOf("/")), { recursive: true }),
            fs.writeFileString(lock, ""),
          ]).pipe(Effect.asVoid, Effect.orDie),
        );
        yield* service.runNow;
        expect(yield* fixture.listRefs()).toEqual([]);

        yield* fs.remove(lock);
        const restarted = yield* restartService();
        yield* restarted.runNow;
        expect(yield* fixture.listRefs()).toEqual([blocked]);
        expect((yield* command(repo, ["rev-parse", blocked])).stdout.trim()).toBe(only);
        expect(
          (yield* command(repo, [
            "for-each-ref",
            "--format=%(refname)",
            "refs/t3-hold/",
          ])).stdout.trim(),
        ).toBe("");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "recovers a locked legacy checkpoint in a separate worktree repo after a service restart",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
          const { service, restartService, sql, fs, command, addThread } = fixture;
          const separateRepo = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "separate-worktree-repo-" }),
          );
          yield* command(separateRepo, ["init", "-b", "main"]);
          yield* command(separateRepo, ["config", "user.email", "cleanup@example.test"]);
          yield* command(separateRepo, ["config", "user.name", "Cleanup test"]);
          yield* fs.writeFileString(`${separateRepo}/file.txt`, "separate\n");
          yield* command(separateRepo, ["add", "."]);
          yield* command(separateRepo, ["commit", "-m", "initial"]);
          const reopened = yield* addThread("reopened", {
            updatedDaysAgo: 30,
            archived: true,
            legacyOnly: true,
          });
          yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${JSON.stringify({ worktreePath: separateRepo, forkedFrom: null, settledAt: null, pinnedAt: null, snoozedUntil: null })} WHERE thread_id = 'reopened'`;
          const blocked = reopened[0]!;
          const head = (yield* command(separateRepo, ["rev-parse", "HEAD"])).stdout.trim();
          const only = (yield* command(separateRepo, [
            "commit-tree",
            `${head}^{tree}`,
            "-p",
            head,
            "-m",
            "only",
          ])).stdout.trim();
          yield* command(separateRepo, ["update-ref", blocked, only]);
          const lock = `${separateRepo}/.git/${blocked}.lock`;
          fixture.afterGit(
            (input) =>
              input.operation === "StorageCleanup.deleteCheckpointRefs" &&
              input.cwd === `${separateRepo}/.git`,
            Effect.all([
              sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`,
              fs.makeDirectory(lock.slice(0, lock.lastIndexOf("/")), { recursive: true }),
              fs.writeFileString(lock, ""),
            ]).pipe(Effect.asVoid, Effect.orDie),
          );
          yield* service.runNow;
          expect(
            (yield* command(separateRepo, [
              "for-each-ref",
              "--format=%(refname)",
              "refs/t3/",
            ])).stdout.trim(),
          ).toBe("");

          yield* fs.remove(lock);
          const restarted = yield* restartService();
          yield* restarted.runNow;
          expect(
            (yield* command(separateRepo, [
              "for-each-ref",
              "--format=%(refname)",
              "refs/t3/",
            ])).stdout.trim(),
          ).toBe(blocked);
          expect((yield* command(separateRepo, ["rev-parse", blocked])).stdout.trim()).toBe(only);
          expect(
            (yield* command(separateRepo, [
              "for-each-ref",
              "--format=%(refname)",
              "refs/t3-hold/",
            ])).stdout.trim(),
          ).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live(
    "restores and drops symbolic checkpoint holds whose target checkpoints are staged too",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
          const { service, sql, fs, repo, command, shadow, addThread, addShadowRefs } = fixture;
          const reopened = yield* addThread("reopened", {
            updatedDaysAgo: 30,
            archived: true,
            legacyOnly: true,
          });
          const expired = yield* addThread("expired", {
            updatedDaysAgo: 30,
            archived: true,
            legacyOnly: true,
          });
          yield* command(repo, ["update-ref", "-d", expired[0]!]);
          const reopenedSym = legacyCheckpointRef("reopened", 1);
          const expiredSym = legacyCheckpointRef("expired", 1);
          yield* command(repo, ["symbolic-ref", reopenedSym, reopened[0]!]);
          yield* addShadowRefs(expired);
          const shadowGit = (args: string[]) =>
            command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          yield* shadowGit(["symbolic-ref", expiredSym, expired[0]!]);
          fixture.afterGit(
            (input) =>
              input.operation === "StorageCleanup.deleteCheckpointRefs" &&
              input.cwd === shadow.repoDir,
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
              Effect.asVoid,
              Effect.orDie,
            ),
          );
          yield* service.runNow;
          expect(yield* fixture.listRefs()).toEqual([reopened[0]!, reopenedSym].toSorted());
          expect((yield* command(repo, ["symbolic-ref", reopenedSym])).stdout.trim()).toBe(
            reopened[0]!,
          );
          expect(yield* fixture.listShadowRefs()).toEqual([]);
          const collectFiles = (dir: string): Effect.Effect<string[]> =>
            Effect.gen(function* () {
              const entries = yield* fs
                .readDirectory(dir)
                .pipe(Effect.orElseSucceed((): string[] => []));
              const found: string[] = [];
              for (const entry of entries) {
                const child = `${dir}/${entry}`;
                const info = yield* fs.stat(child).pipe(Effect.orElseSucceed(() => null));
                if (info?.type === "Directory") {
                  found.push(...(yield* collectFiles(child)));
                } else if (info !== null) {
                  found.push(child);
                }
              }
              return found;
            });
          expect(yield* collectFiles(`${repo}/.git/refs/t3-hold`)).toEqual([]);
          expect(yield* collectFiles(`${repo}/.git/refs/t3-hold-sym`)).toEqual([]);
          expect(yield* collectFiles(`${shadow.repoDir}/refs/t3-hold`)).toEqual([]);
          expect(yield* collectFiles(`${shadow.repoDir}/refs/t3-hold-sym`)).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("stages, restores, and expires symbolic checkpoints with long targets", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
        const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
        const expired = yield* addThread("expired", {
          updatedDaysAgo: 30,
          archived: true,
          legacyOnly: true,
        });
        const reopened = yield* addThread("reopened", {
          updatedDaysAgo: 30,
          archived: true,
          legacyOnly: true,
        });
        for (const ref of [...expired, ...reopened]) {
          yield* command(repo, ["update-ref", "-d", ref]);
        }
        yield* addShadowRefs([...expired, ...reopened]);
        const shadowGit = (args: string[]) =>
          command(shadow.repoDir, [`--git-dir=${shadow.repoDir}`, ...args]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
        const head = yield* shadowGit(["rev-parse", expired[0]!]);
        const longTarget = `refs/heads/${Array.from({ length: 20 }, () => "a".repeat(150)).join("/")}`;
        yield* shadowGit(["update-ref", longTarget, head]);
        const expiredSym = legacyCheckpointRef("expired", 1);
        const reopenedSym = legacyCheckpointRef("reopened", 1);
        yield* shadowGit(["symbolic-ref", expiredSym, longTarget]);
        yield* shadowGit(["symbolic-ref", reopenedSym, longTarget]);
        fixture.afterGit(
          (input) =>
            input.operation === "StorageCleanup.deleteCheckpointRefs" &&
            input.cwd === shadow.repoDir,
          sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'reopened'`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* service.runNow;
        expect(yield* fixture.listShadowRefs()).toEqual([reopened[0]!, reopenedSym].toSorted());
        expect(yield* shadowGit(["symbolic-ref", reopenedSym])).toBe(longTarget);
        expect(
          yield* shadowGit([
            "for-each-ref",
            "--format=%(refname)",
            "refs/t3-hold/",
            "refs/t3-hold-sym/",
          ]),
        ).toBe("");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "restores a deleted fork ancestor's checkpoints in every store when its fork reopens",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* checkpointCleanupFixture({ checkpointRefsSettledAfterDays: 7 });
          const { service, sql, repo, command, shadow, addThread, addShadowRefs } = fixture;
          const ancestor = [
            ...(yield* addThread("ancestor", { deleted: true, legacyOnly: true })),
            legacyCheckpointRef("ancestor", 1),
            legacyCheckpointRef("ancestor", 2),
          ];
          for (const ref of ancestor.slice(1)) yield* command(repo, ["update-ref", ref, "HEAD"]);
          const fork = yield* addThread("fork", {
            updatedDaysAgo: 30,
            archived: true,
            source: "ancestor",
          });
          yield* addShadowRefs(fork);
          fixture.beforeGit(
            (input) =>
              input.operation === "StorageCleanup.deleteCheckpointRefs" &&
              input.cwd === shadow.repoDir,
            sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'fork'`.pipe(
              Effect.asVoid,
              Effect.orDie,
            ),
          );
          yield* service.runNow;
          expect(yield* fixture.listRefs()).toEqual([...ancestor, ...fork].toSorted());
          expect(yield* fixture.listShadowRefs()).toEqual(fork.toSorted());
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live(
    "prunes a deleted thread's checkpoints from its submodule and the submodule's shadow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread, addShadowRefs, ...stores } =
            yield* checkpointCleanupFixture();
          const source = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
          yield* command(source, ["init", "-b", "main"]);
          yield* fs.writeFileString(`${source}/lib.txt`, "lib\n");
          yield* command(source, ["add", "."]);
          yield* command(source, [...identity, "commit", "-m", "lib"]);
          yield* command(repo, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            source,
            "sub",
          ]);
          yield* command(repo, [...identity, "commit", "-m", "add submodule"]);
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          const submodule = `${repo}/sub`;
          const submoduleShadow = yield* stores.shadowStoreFor(
            yield* fs.realPath(`${repo}/.git/modules/sub`),
          );
          for (const ref of [...deleted, ...active]) {
            yield* command(submodule, ["update-ref", ref, "HEAD"]);
          }
          yield* addShadowRefs([...deleted, ...active]);
          yield* submoduleShadow.addRefs([...deleted, ...active]);
          yield* service.runNow;
          const kept = active.toSorted();
          expect(yield* stores.listRefs()).toEqual(kept);
          expect(yield* stores.listShadowRefs()).toEqual(kept);
          expect(yield* stores.listRefsIn(submodule)).toEqual(kept);
          expect(yield* submoduleShadow.listRefs()).toEqual(kept);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live(
    "prunes a deleted thread's checkpoints from a submodule a linked worktree initialized",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread, ...stores } =
            yield* checkpointCleanupFixture();
          const sandbox = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const source = `${sandbox}/lib`;
          const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
          yield* command(sandbox, ["init", "-b", "main", source]);
          yield* fs.writeFileString(`${source}/lib.txt`, "lib\n");
          yield* command(source, ["add", "."]);
          yield* command(source, [...identity, "commit", "-m", "lib"]);
          yield* command(repo, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            source,
            "sub",
          ]);
          yield* command(repo, [...identity, "commit", "-m", "add submodule"]);
          const linked = `${sandbox}/linked-host`;
          yield* command(repo, ["worktree", "add", "--detach", linked]);
          yield* command(linked, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
          ]);
          const submodule = `${linked}/sub`;
          const gitDir = yield* fs.realPath(
            (yield* command(submodule, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ])).stdout.trim(),
          );
          expect(gitDir).toBe(yield* fs.realPath(`${repo}/.git/worktrees/linked-host/modules/sub`));
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          for (const ref of [...deleted, ...active]) {
            yield* command(submodule, ["update-ref", ref, "HEAD"]);
          }
          const submoduleShadow = yield* stores.shadowStoreFor(gitDir);
          yield* submoduleShadow.addRefs([...deleted, ...active]);
          yield* service.runNow;
          const kept = active.toSorted();
          expect(yield* stores.listRefsIn(submodule)).toEqual(kept);
          expect(yield* submoduleShadow.listRefs()).toEqual(kept);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live(
    "prunes a deleted thread's checkpoints from submodule shadows of a removed linked worktree",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread, shadowStoreFor } =
            yield* checkpointCleanupFixture();
          const sandbox = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
          const allowFile = ["-c", "protocol.file.allow=always"];
          const makeSource = Effect.fnUntraced(function* (name: string) {
            const source = `${sandbox}/${name}`;
            yield* command(sandbox, ["init", "-b", "main", source]);
            yield* fs.writeFileString(`${source}/${name}.txt`, `${name}\n`);
            yield* command(source, ["add", "."]);
            yield* command(source, [...identity, "commit", "-m", name]);
            return source;
          });
          const nested = yield* makeSource("nested");
          const lib = yield* makeSource("lib");
          yield* command(lib, [...allowFile, "submodule", "add", nested, "nested"]);
          yield* command(lib, [...identity, "commit", "-m", "add nested"]);
          yield* command(repo, [...allowFile, "submodule", "add", lib, "sub"]);
          yield* command(repo, [...identity, "commit", "-m", "add submodule"]);
          const linked = `${sandbox}/linked-host`;
          yield* command(repo, ["worktree", "add", "--detach", linked]);
          yield* command(linked, [...allowFile, "submodule", "update", "--init", "--recursive"]);
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          const shadows = yield* Effect.forEach([`${linked}/sub`, `${linked}/sub/nested`], (cwd) =>
            command(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
              Effect.flatMap((result) => fs.realPath(result.stdout.trim())),
              Effect.flatMap(shadowStoreFor),
            ),
          );
          for (const shadow of shadows) yield* shadow.addRefs([...deleted, ...active]);
          yield* fs.remove(linked, { recursive: true });
          yield* command(repo, ["worktree", "prune"]);
          expect(yield* fs.exists(`${repo}/.git/worktrees/linked-host`)).toBe(false);
          yield* service.runNow;
          for (const shadow of shadows) expect(yield* shadow.listRefs()).toEqual(active.toSorted());
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("packs the shadow repository of a shallow clone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, command, shadowStoreFor } = yield* checkpointCleanupFixture();
        const git = yield* GitVcsDriver.GitVcsDriver;
        const sandbox = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const source = `${sandbox}/source`;
        const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
        yield* command(sandbox, ["init", "-b", "main", source]);
        for (const turn of ["1", "2"]) {
          yield* fs.writeFileString(`${source}/file.txt`, `${turn}\n`);
          yield* command(source, ["add", "."]);
          yield* command(source, [...identity, "commit", "-m", turn]);
        }
        yield* command(sandbox, ["clone", "--quiet", "--depth", "1", `file://${source}`, "clone"]);
        const clone = `${sandbox}/clone`;
        const head = (yield* command(clone, ["rev-parse", "HEAD"])).stdout.trim();
        const store = yield* shadowStoreFor(`${clone}/.git`);
        const shadowGit = (args: ReadonlyArray<string>, stdin?: string) =>
          git
            .execute({
              operation: "cleanup-test",
              cwd: store.shadow.repoDir,
              args: [`--git-dir=${store.shadow.repoDir}`, ...args],
              ...(stdin === undefined ? {} : { stdin }),
            })
            .pipe(Effect.map((result) => result.stdout.trim()));
        const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
          Effect.provide(VcsProcess.layer),
        );
        const refs = ["refs/t3/checkpoints/shallow/0", "refs/t3/checkpoints/shallow/1"];
        for (const ref of refs) {
          yield* driver.checkpoints.captureHeadCheckpoint({
            cwd: clone,
            checkpointRef: CheckpointRef.make(ref),
            head,
          });
          yield* shadowGit(
            ["pack-objects", "-q", `${store.shadow.objectsDir}/pack/pack`],
            `${yield* shadowGit(["rev-parse", ref])}\n`,
          );
        }
        yield* shadowGit(["config", "gc.autoPackLimit", "1"]);
        const packs = fs
          .readDirectory(`${store.shadow.objectsDir}/pack`)
          .pipe(Effect.map((entries) => entries.filter((entry) => entry.endsWith(".pack")).length));
        expect(yield* packs).toBe(3);
        yield* service.runNow;
        expect(yield* packs).toBe(1);
        expect(yield* store.listRefs()).toEqual(refs);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "prunes many deleted threads' refs in a repository whose ref listing exceeds the output limit",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
          for (let i = 0; i < 33; i++) yield* addThread(`deleted-${i}`, { deleted: true });
          const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
          const livePrefix = (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make("scope:live"),
            ordinalWithinScope: 0,
          })).slice(0, -1);
          yield* command(repo, ["pack-refs", "--all"]);
          const packedRefs = `${repo}/.git/packed-refs`;
          const packed = (yield* fs.readFileString(packedRefs)).replace(/^#.*\n/, "");
          const live = Array.from({ length: 250_000 }, (_, n) => `${head} ${livePrefix}${n}\n`);
          yield* fs.writeFileString(packedRefs, packed + live.join(""));
          yield* service.runNow;
          // Every live ref is under refs/t3/orchestration-v2/, so only deleted threads' refs list here.
          const left = yield* command(repo, ["for-each-ref", "refs/t3/checkpoints/"]);
          expect(left.stdout).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("releases an emptied partial clone shadow's promisor packs once they are a day old", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, shadowStoreFor } = yield* checkpointCleanupFixture();
        const git = yield* GitVcsDriver.GitVcsDriver;
        const store = yield* shadowStoreFor(`${repo}/.git`);
        yield* store.addRefs([]);
        const shadowGit = (args: ReadonlyArray<string>, stdin?: string) =>
          git
            .execute({
              operation: "cleanup-test",
              cwd: store.shadow.repoDir,
              args: [`--git-dir=${store.shadow.repoDir}`, ...args],
              ...(stdin === undefined ? {} : { stdin }),
            })
            .pipe(Effect.map((result) => result.stdout.trim()));
        yield* shadowGit(["config", "core.repositoryformatversion", "1"]);
        yield* shadowGit(["config", "extensions.partialclone", "origin"]);
        const pack = `${store.shadow.objectsDir}/pack`;
        const objects = (yield* command(repo, ["rev-parse", "HEAD", "HEAD^{tree}"])).stdout
          .trim()
          .split("\n");
        const marks = yield* Effect.forEach(objects, (oid) =>
          shadowGit(["pack-objects", "-q", `${pack}/pack`], `${oid}\n`).pipe(
            Effect.map((name) => `${pack}/pack-${name}.promisor`),
            Effect.tap((mark) => fs.writeFileString(mark, "")),
          ),
        );
        const twoDaysAgo = DateTime.toDateUtc(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 2 * DAY_MS),
        );
        yield* fs.utimes(marks[0]!, twoDaysAgo, twoDaysAgo);
        yield* service.runNow;
        expect(yield* Effect.forEach(marks, (mark) => fs.exists(mark))).toEqual([false, true]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a shadow's temporary packs once they are an hour old", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, shadowStoreFor } = yield* checkpointCleanupFixture();
        const store = yield* shadowStoreFor(`${repo}/.git`);
        yield* store.addRefs([]);
        const objects = store.shadow.objectsDir;
        const stale = [
          `${objects}/pack/tmp_pack_stale`,
          `${objects}/pack/tmp_idx_stale`,
          `${objects}/.t3-pack-stale`,
        ];
        const fresh = [`${objects}/pack/tmp_pack_fresh`, `${objects}/.t3-pack-fresh`];
        for (const staging of [`${objects}/.t3-pack-stale`, `${objects}/.t3-pack-fresh`]) {
          yield* fs.makeDirectory(staging);
          yield* fs.writeFileString(`${staging}/tmp_pack_inner`, "half a pack");
          yield* fs.chmod(`${staging}/tmp_pack_inner`, 0o444);
        }
        for (const file of [...stale.slice(0, 2), fresh[0]!]) {
          yield* fs.writeFileString(file, "half a pack");
          yield* fs.chmod(file, 0o444);
        }
        const twoHoursAgo = DateTime.toDateUtc(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 2 * 60 * 60 * 1_000),
        );
        for (const target of stale) yield* fs.utimes(target, twoHoursAgo, twoHoursAgo);
        yield* service.runNow;
        expect(yield* Effect.forEach([...stale, ...fresh], (target) => fs.exists(target))).toEqual([
          false,
          false,
          false,
          true,
          true,
        ]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each(["threads", "checkpoint_scopes"] as const)(
    "cleans other deleted threads when a deleted thread's %s row is damaged",
    (table) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
          const damaged = yield* addThread("damaged", { deleted: true });
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          yield* sql`UPDATE ${sql(`orchestration_v2_projection_${table}`)}
            SET payload_json = '' WHERE thread_id = 'damaged'`;
          yield* service.runNow;
          // Whether the damaged thread's own refs go is left open.
          const left = (yield* listRefs()).filter((ref) => !damaged.includes(ref));
          expect(left.filter((ref) => deleted.includes(ref))).toEqual([]);
          expect(left).toEqual(active.toSorted());
          expect(
            yield* sql`SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = 'deleted'`,
          ).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("ages a shadow's temporary pack links by the link, not by what it names", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, shadowStoreFor } = yield* checkpointCleanupFixture();
        const store = yield* shadowStoreFor(`${repo}/.git`);
        yield* store.addRefs([]);
        const objects = store.shadow.objectsDir;
        const outside = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${outside}/external`, "outside data");
        const twoHoursAgo = DateTime.toDateUtc(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 2 * 60 * 60 * 1_000),
        );
        yield* fs.utimes(outside, twoHoursAgo, twoHoursAgo);
        const dangling = `${objects}/pack/tmp_pack_dangling`;
        const staleLink = `${objects}/.t3-pack-linked`;
        const freshLink = `${objects}/pack/tmp_idx_linked`;
        yield* fs.symlink(`${outside}/missing`, dangling);
        yield* fs.symlink(outside, staleLink);
        yield* fs.symlink(outside, freshLink);
        for (const link of [dangling, staleLink]) {
          yield* Effect.sync(() => NodeFS.lutimesSync(link, twoHoursAgo, twoHoursAgo));
        }
        yield* service.runNow;
        expect(
          yield* Effect.forEach([dangling, staleLink, freshLink], (link) =>
            fs.lstat(link).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          ),
        ).toEqual([false, false, true]);
        expect(yield* fs.readFileString(`${outside}/external`)).toBe("outside data");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

it.live("removes config sections of deleted branches and keeps live and unborn ones", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command } = yield* cleanupFixture(
        DEFAULT_SERVER_SETTINGS.storageCleanup,
      );
      const unbornWorktree = `${yield* fs.realPath(yield* fs.makeTempDirectoryScoped())}/unborn`;
      yield* command(repo, ["worktree", "add", "--detach", unbornWorktree]);
      yield* command(unbornWorktree, ["symbolic-ref", "HEAD", "refs/heads/unborn"]);
      for (const [key, value] of [
        ["branch.gone.t3-merge-base", "main"],
        ["branch.gone.pushRemote", "origin"],
        ["branch.feat.x.gh-merge-base", "main"],
        ["branch.feature.t3-merge-base", "main"],
        ["branch.main.remote", "origin"],
        ["branch.unborn.t3-merge-base", "main"],
        ["branch.autoSetupMerge", "always"],
      ] as const) {
        yield* command(repo, ["config", key, value]);
      }
      yield* service.runNow;
      const keys = yield* command(repo, [
        "config",
        "--local",
        "--name-only",
        "--get-regexp",
        "^branch\\.",
      ]);
      expect(keys.stdout.trim().split("\n").toSorted()).toEqual([
        "branch.autosetupmerge",
        "branch.feature.t3-merge-base",
        "branch.main.remote",
        "branch.unborn.t3-merge-base",
      ]);
    }),
  ),
);

it.live("packs a project's checkout with every worktree rule off", () => {
  const packed = Deferred.makeUnsafe<void>();
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      if (options.name === "GitVcsDriver.repackFetchedObjects" && options.kind === "internal") {
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          Deferred.doneUnsafe(packed, Effect.void);
        };
      }
      return span;
    },
  });
  return runCleanupTest(
    Effect.gen(function* () {
      const { service, repo, command } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: false,
        worktreeUnchanged: false,
        orphanWorktreeAfterDays: null,
      });
      const packs = command(repo, ["count-objects", "-v"]).pipe(
        Effect.map(({ stdout }) => Number(/^packs: (\d+)$/m.exec(stdout)?.[1])),
      );
      for (let index = 0; index < 51; index++) {
        yield* command(repo, ["commit", "-q", "--allow-empty", "-m", `pack ${index}`]);
        yield* command(repo, ["repack", "-d", "-q"]);
      }
      expect(yield* packs).toBeGreaterThan(50);
      yield* service.runNow;
      yield* Deferred.await(packed).pipe(Effect.timeout("20 seconds"));
      expect(yield* packs).toBeLessThan(5);
      yield* command(repo, ["fsck", "--strict"]);
    }),
  ).pipe(Effect.withTracer(tracer));
});

it.live.each(["created", "checked out unborn", "reconfigured"] as const)(
  "keeps the config of a branch %s after the sweep listed it as stale",
  (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, afterGit } = yield* cleanupFixture(
          DEFAULT_SERVER_SETTINGS.storageCleanup,
        );
        const unborn = `${yield* fs.realPath(yield* fs.makeTempDirectoryScoped())}/unborn`;
        yield* command(repo, ["config", "branch.gone.t3-merge-base", "main"]);
        afterGit(
          (input) =>
            input.operation === "StorageCleanup.staleBranchConfig" &&
            input.args[0] === "for-each-ref",
          Effect.gen(function* () {
            if (change === "created") yield* command(repo, ["branch", "gone"]);
            if (change === "checked out unborn") {
              yield* command(repo, ["worktree", "add", "--detach", unborn]);
              yield* command(unborn, ["symbolic-ref", "HEAD", "refs/heads/gone"]);
            }
            yield* command(repo, ["config", "branch.gone.pushRemote", "upstream"]);
          }).pipe(Effect.orDie),
        );
        yield* service.runNow;
        const kept = yield* command(repo, ["config", "--get-regexp", "^branch\\.gone\\."]);
        expect(kept.stdout.trim().split("\n").toSorted()).toEqual([
          "branch.gone.pushremote upstream",
          "branch.gone.t3-merge-base main",
        ]);
      }),
    ),
);

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("removes a clean worktree whose bare-repository fixture is tracked by the parent", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const fixture = `${repo}/test/data/gitdata`;
      yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
      yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
      yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
      yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
      yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
      yield* command(repo, ["add", "test"]);
      yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
      yield* command(worktree, ["merge", "--ff-only", "main"]);
      expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
    }),
  ),
);

it.live(
  "keeps a worktree whose tracked bare-repository fixture holds ignored refs and objects",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const fixture = `${repo}/test/data/gitdata`;
        yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
        yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
        yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
        yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
        yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
        yield* fs.writeFileString(`${fixture}/.gitignore`, "/objects/\n/refs/\n");
        yield* command(repo, ["add", "--force", "test"]);
        yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
        yield* command(worktree, ["merge", "--ff-only", "main"]);
        const local = `${worktree}/test/data/gitdata`;
        yield* fs.makeDirectory(`${local}/objects/ab`, { recursive: true });
        yield* fs.writeFileString(`${local}/objects/ab/cdef`, "only copy of a commit\n");
        yield* fs.writeFileString(`${local}/refs/heads/private`, "a".repeat(40) + "\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${local}/refs/heads/private`)).toBe("a".repeat(40) + "\n");
      }),
    ),
);

const submoduleCleanupFixture = () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads, setPolicy } =
        yield* cleanupFixture().pipe(withBigFiles());
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = `${repo}/dist/${name}`;
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
        yield* command(folder, ["add", "."]);
        yield* command(folder, ["commit", "-m", "initial"]);
        return { name, path: folder };
      });
      const api = yield* trackedRepository("api");
      const web = yield* trackedRepository("web");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [api, web],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      setTaskFolders(taskFolders);
      setThreads([
        shell({ branch: "task", worktreePath: root }),
        shell({
          id: ThreadId.make("thread-recent-checkout"),
          branch: "task",
          worktreePath: `${root}/dist/api`,
          lineage: {
            rootThreadId: ThreadId.make("thread-recent-checkout"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          createdAt: at(-DAY_MS),
          updatedAt: at(-DAY_MS),
        }),
      ]);
      const shared = yield* service.runNow;
      expect(shared.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "kept",
        reason: "Shared by 2 threads",
      });
      expect(yield* fs.exists(`${root}/dist/api/tracked.txt`)).toBe(true);

      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
      yield* fs.writeFileString(`${api.path}/.git/info/exclude`, "node_modules/\n");
      yield* fs.makeDirectory(`${root}/dist/api/node_modules`);
      yield* fs.writeFileString(`${root}/dist/api/node_modules/big.bin`, "package\n");
      yield* command(`${root}/dist/web`, ["switch", "-c", "feature/web"]);
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);

      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        {
          path: `${root}/dist/api`,
          outcome: "kept",
          reason: "Has uncommitted changes (1 file). Deleted node_modules to free disk space",
        },
        { path: `${root}/dist/web`, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(
        report.entries.find((entry) => entry.path === `${root}/dist/web`)?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
      expect(yield* fs.exists(`${root}/dist/api/node_modules`)).toBe(false);
      expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
      expect(
        (yield* command(web.path, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
      ).toMatch(/\/heads\/feature\/web\n$/);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      const checkout = `${root}/dist/api`;
      yield* command(checkout, ["checkout", "--", "tracked.txt"]);
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${checkout}/notes.txt`, "untracked\n");
      yield* command(api.path, ["worktree", "lock", checkout]);
      const locked = yield* service.runNow;
      expect(locked.entries.find((entry) => entry.path === checkout)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("locked working tree"),
      });
      expect(yield* fs.readFileString(`${checkout}/notes.txt`)).toBe("untracked\n");
      yield* command(api.path, ["worktree", "unlock", checkout]);

      // Git deletes the checkout, then fails on metadata it cannot delete.
      const adminDir = (yield* command(checkout, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const stuck = `${adminDir}/scratch`;
      yield* fs.makeDirectory(stuck);
      yield* fs.writeFileString(`${stuck}/f`, "x\n");
      yield* fs.chmod(stuck, 0o555);
      yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
      const second = yield* service.runNow;

      expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
        [`${root}/dist/api`, root].map((path) =>
          expect.objectContaining({ path, outcome: "kept" }),
        ),
      );
      expect(yield* fs.exists(`${root}/dist/api`)).toBe(false);
      // The checkout is gone, so the folder goes and only the record keeps the metadata in view.
      expect(
        (yield* service.runNow).entries.filter((entry) => entry.path?.startsWith(root)),
      ).toEqual(
        [
          { path: `${root}/dist/api`, outcome: "failed" },
          { path: root, outcome: "removed" },
        ].map((entry) => expect.objectContaining(entry)),
      );
      expect(yield* fs.exists(root)).toBe(false);
      yield* fs.chmod(stuck, 0o755);
      expect((yield* service.runNow).entries).toEqual([
        expect.objectContaining({ path: `${root}/dist/api`, outcome: "removed" }),
      ]);
      expect(yield* fs.exists(adminDir)).toBe(false);
      expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
    }),
  ),
);

it.live.each([
  {
    name: "removes a task folder whose thread's pull request was merged",
    trackedCommit: false,
    outcome: "removed",
  },
  {
    name: "keeps a merged task folder whose tracked checkout has an unpushed commit",
    trackedCommit: true,
    outcome: "kept",
  },
  {
    name: "removes a task folder detached at the head of a squash-merged pull request with its branch deleted",
    trackedCommit: false,
    detachedReview: true,
    outcome: "removed",
  },
] as const)("$name", ({ trackedCommit, outcome, ...row }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads, setBranchPullRequests } =
        yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
        }).pipe(withBigFiles());
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (trackedCommit) {
        const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
        yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unpushed\n");
        yield* command(trackedCheckout, ["commit", "-am", "unpushed"]);
        // Its work is not merged, so cleanup is not due there and its packages stay as well.
        yield* fs.writeFileString(`${folder}/.git/info/exclude`, "node_modules/\n");
        yield* fs.makeDirectory(`${trackedCheckout}/node_modules`);
        yield* fs.writeFileString(`${trackedCheckout}/node_modules/big.bin`, "package\n");
        yield* fs.writeFileString(`${trackedCheckout}/notes.txt`, "local\n");
      }
      // The project's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-am", "ship"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(repo, ["rev-parse", "task"])).stdout.trim();
      const detachedReview = "detachedReview" in row;
      if (detachedReview) {
        yield* command(projectCheckout, ["checkout", "--detach"]);
        yield* command(repo, ["merge", "--squash", "task"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["branch", "-D", "task"]);
        yield* command(repo, ["push", "origin", "--delete", "task"]);
      } else {
        yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      }
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: detachedReview ? "t3/review-task" : "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* service.runNow;

      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({ outcome });
      expect(yield* fs.exists(root)).toBe(outcome === "kept");
      if (trackedCommit)
        expect(yield* fs.exists(`${root}/dist/api/node_modules/big.bin`)).toBe(true);
    }),
  ),
);

it.live.each([
  {
    name: "removes a task folder whose pull request merged in a tracked repository",
    advances: false,
  },
  {
    name: "keeps a task folder whose tracked checkout gains a pushed commit during the lookup",
    advances: true,
  },
])("$name", ({ advances }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const {
        service,
        fs,
        repo,
        command,
        setTaskFolders,
        setThreads,
        setBranchPullRequests,
        setDuringPullRequestLookup,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeUnchanged: false,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const trackedRemote = yield* fs.makeTempDirectoryScoped({
        prefix: "cleanup-tracked-remote-",
      });
      yield* command(trackedRemote, ["init", "--bare", "-b", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      yield* command(folder, ["remote", "add", "origin", trackedRemote]);
      yield* command(folder, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
      // Only the tracked repository's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "shipped\n");
      yield* command(trackedCheckout, ["commit", "-am", "ship"]);
      yield* command(trackedCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(trackedCheckout, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(folder, ["fetch", "origin"]);
      yield* command(folder, ["merge", "--no-ff", "-m", "merge pull request", "origin/task"]);
      yield* command(folder, ["push", "origin", "main"]);
      yield* command(trackedCheckout, ["fetch", "origin"]);
      // The pull request lives in the tracked repository, so only its checkout finds it.
      setBranchPullRequests({
        [`${trackedCheckout}#task`]: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/api/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      // An outside Git client commits and pushes to the branch after the pull request merged.
      if (advances)
        setDuringPullRequestLookup((cwd) =>
          cwd === trackedCheckout
            ? Effect.gen(function* () {
                yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unmerged\n");
                yield* command(trackedCheckout, ["commit", "-am", "later"]);
                yield* command(trackedCheckout, ["push", "origin", "task"]);
              }).pipe(Effect.orDie)
            : Effect.void,
        );

      const report = yield* service.runNow;

      if (advances) {
        expect(report.entries.find((entry) => entry.path === trackedCheckout)).toMatchObject({
          outcome: "kept",
          reason: "Commit changed since check",
        });
        expect(yield* fs.exists(trackedCheckout)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  ),
);

const mergedTaskFolderWithNestedCheckout = (
  unregisteredGitlinkFiles: boolean,
  withTeardown?: "gitlink" | "ignored checkout",
  deleteWhileEdited = false,
) =>
  runCleanupTest(
    Effect.gen(function* () {
      const ignoredNestedCheckout = withTeardown === "ignored checkout";
      const {
        service,
        fs,
        repo,
        command,
        setTaskFolders,
        setThreads,
        setDeletedThreads,
        setBranchPullRequests,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        ...(ignoredNestedCheckout ? { worktreeKeepWhen: "tracked-changes" } : {}),
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      const folder = `${repo}/nested`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      if (ignoredNestedCheckout) yield* fs.writeFileString(`${folder}/.gitignore`, "/task-cache\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      if (ignoredNestedCheckout) {
        yield* fs.writeFileString(`${repo}/.gitignore`, "/nested/\n");
        yield* command(repo, ["add", ".gitignore"]);
      } else {
        // An embedded repository added without a .gitmodules entry is recorded as a gitlink.
        yield* command(repo, ["add", "nested"]);
      }
      if (unregisteredGitlinkFiles) {
        const commit = (yield* command(folder, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["update-index", "--add", "--cacheinfo", `160000,${commit},other`]);
      }
      if (withTeardown) {
        yield* fs.writeFileString(
          `${repo}/layout.cjs`,
          `const { execFileSync } = require("node:child_process");
const { statSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { T3_WORKTREE_PROJECT_PATH: project, T3_WORKTREE_BRANCH: branch } = process.env;
const nested = join(project, "nested");
const [operation, requiredFile] = process.argv.slice(2);
if (operation === "create") {
  execFileSync("git", ["worktree", "add", "-b", branch, project, "main"]);
  execFileSync("git", ["-C", "nested", "worktree", "add", "-b", branch, nested, "main"]);
  writeFileSync("task-cache", "");
} else {
  statSync(join(nested, requiredFile));
  unlinkSync("task-cache");
}`,
        );
        yield* fs.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({
            worktreeLayout: {
              create: "node layout.cjs create",
              remove: `node layout.cjs remove ${ignoredNestedCheckout ? "task-cache" : "tracked.txt"}`,
            },
          }),
        );
        yield* command(repo, ["add", "t3.json", "layout.cjs"]);
      }
      yield* command(repo, ["commit", "-m", "configure nested checkout"]);
      yield* command(repo, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "nested", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      if (withTeardown) yield* Effect.provideContext(approveLayoutCommands, context);
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(true);
      if (ignoredNestedCheckout)
        yield* fs.writeFileString(`${projectCheckout}/nested/task-cache`, "");
      // Git status cannot see files inside a gitlink directory without its own repository.
      if (unregisteredGitlinkFiles)
        yield* fs.writeFileString(`${projectCheckout}/other/precious.txt`, "local\n");
      if (deleteWhileEdited) {
        setTaskFolders(taskFolders);
        setThreads([]);
        setDeletedThreads([
          shell({ branch: "task", worktreePath: projectCheckout, deletedAt: at(-DAY_MS) }),
        ]);
        yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "uncommitted\n");
        yield* service.runNow;
        expect(yield* fs.readFileString(`${projectCheckout}/tracked.txt`)).toBe("uncommitted\n");
        expect(yield* fs.exists(`${projectCheckout}/nested`)).toBe(false);

        yield* command(projectCheckout, ["restore", "tracked.txt"]);
        yield* service.runNow;
        expect(yield* fs.exists(root)).toBe(false);
        return;
      }
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-m", "ship", "--", "tracked.txt"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha: (yield* command(repo, ["rev-parse", "task"])).stdout.trim(),
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* service.runNow;

      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(false);
      if (unregisteredGitlinkFiles) {
        expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
          outcome: "kept",
        });
        expect(yield* fs.exists(`${projectCheckout}/other/precious.txt`)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  );

it.live(
  "removes a merged task folder whose outer repository records a tracked folder as a gitlink",
  () => mergedTaskFolderWithNestedCheckout(false),
);

it.live(
  "keeps a merged task folder whose checkout has files inside another repository's gitlink",
  () => mergedTaskFolderWithNestedCheckout(true),
);

it.live.each(["gitlink", "ignored checkout"] as const)(
  "runs the approved layout teardown before removing a merged nested checkout (%s)",
  (layout) => mergedTaskFolderWithNestedCheckout(false, layout),
);

it.live("finishes deleting a task folder after edits in the outer checkout are reverted", () =>
  mergedTaskFolderWithNestedCheckout(false, undefined, true),
);

it.live.each(["with", "without"])(
  "keeps files inside an uninitialized gitlink %s .gitmodules",
  (declaration) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const commit = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (declaration === "with") {
          yield* fs.writeFileString(
            `${worktree}/.gitmodules`,
            '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n',
          );
          yield* command(worktree, ["add", ".gitmodules"]);
        }
        yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${commit},lib`]);
        yield* command(worktree, ["commit", "-m", "record gitlink"]);
        yield* fs.makeDirectory(`${worktree}/lib`);
        const notes = `${worktree}/lib/notes.txt`;
        yield* fs.writeFileString(notes, "local work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(notes)).toBe("local work\n");
        yield* fs.remove(notes);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
      yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("keeps nested submodule files protected by the current keep rule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      const pause = ["-c", "sequence.editor=echo break >", "rebase", "--autostash", "-i", "HEAD"];
      yield* command(child, pause);
      expect((yield* command(child, ["status", "--porcelain"])).stdout).toBe("");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("in progress") });
      yield* command(child, ["rebase", "--abort"]);
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      setPolicy("uncommitted-changes");
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "other-project",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        ...(scenario === "other-project" ? { projectId: ProjectId.make("project-2") } : {}),
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* fixture.service.runNow;
      const removed = ["child", "grandchild", "other-project", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a detached review worktree whose commit is the head of a squash-merged pull request with its branch deleted",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        // Someone else's pull request branch, with two commits so the squash has its own patch id.
        yield* command(repo, ["branch", "pr-branch", "main"]);
        yield* command(repo, ["checkout", "pr-branch"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "first\n");
        yield* command(repo, ["commit", "-am", "first"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "second\n");
        yield* command(repo, ["commit", "-am", "second"]);
        yield* command(repo, ["push", "origin", "pr-branch"]);
        const prHead = (yield* command(repo, ["rev-parse", "pr-branch"])).stdout.trim();
        // The review worktree checks out the pull request head detached.
        yield* command(worktree, ["checkout", "--detach", prHead]);
        yield* command(repo, ["checkout", "main"]);
        yield* command(repo, ["branch", "-D", "feature"]);
        yield* command(repo, ["merge", "--squash", "pr-branch"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["branch", "-D", "pr-branch"]);
        yield* command(repo, ["push", "origin", "--delete", "pr-branch"]);
        yield* command(repo, ["fetch", "--prune", "origin"]);
        fixture.setBranchPullRequests({
          "pr-branch": {
            number: 7,
            title: "Reviewed work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "pr-branch",
            headSha: prHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.setThreads([
          shell({
            branch: "t3/review-pr-branch",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("settled subagent worktrees", () => {
  const HOUR_MS = 60 * 60 * 1_000;
  const settledSubagentFixture = Effect.fnUntraced(function* (
    hours: number | null,
    settledAgoMs: number,
    sharedWithParent = false,
  ) {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture({
      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
      worktreeSettledAfterDays: 8,
      worktreeSubagentSettledAfterHours: hours,
    });
    const settled = { settledAt: at(-settledAgoMs), updatedAt: at(-settledAgoMs) };
    const parent = shell({
      ...settled,
      settledOverride: "settled",
      branch: sharedWithParent ? "feature" : null,
      worktreePath: sharedWithParent ? fixture.worktree : null,
    });
    const child = shell({
      ...settled,
      id: ThreadId.make("child"),
      branch: "feature",
      worktreePath: fixture.worktree,
      status: "completed",
      lineage: {
        parentThreadId: parent.id,
        rootThreadId: parent.id,
        relationshipToParent: "subagent",
      },
    });
    fixture.setThreads([child, parent]);
    return { ...fixture, parent, child };
  });

  it.effect.each([
    { hours: null, settledAgo: 3 * HOUR_MS, outcome: "kept", reason: "Settled for 0 of 8 days" },
    { hours: 0, settledAgo: 2 * 60_000, outcome: "removed", reason: "Settled for 0 hours" },
    { hours: 0, settledAgo: 30_000, outcome: "kept", reason: "Settled moments ago" },
    { hours: 2, settledAgo: HOUR_MS, outcome: "kept", reason: "Settled for 1 of 2 hours" },
    { hours: 2, settledAgo: 3 * HOUR_MS, outcome: "removed", reason: "Settled for 3 hours" },
  ] as const)(
    "with the rule at $hours hours, a subagent settled $settledAgo ms ago is $outcome",
    ({ hours, settledAgo, outcome, reason }) =>
      Effect.gen(function* () {
        const fixture = yield* settledSubagentFixture(hours, settledAgo);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ threadId: fixture.child.id, outcome, reason });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a worktree a top-level thread shares with its subagent", () =>
    Effect.gen(function* () {
      const fixture = yield* settledSubagentFixture(2, 3 * HOUR_MS, true);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: fixture.parent.id,
        outcome: "kept",
        reason: "Settled for 0 of 8 days",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a settled subagent's worktree with uncommitted changes", () =>
    Effect.gen(function* () {
      const fixture = yield* settledSubagentFixture(2, 3 * HOUR_MS);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "edited\n");
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: fixture.child.id,
        outcome: "kept",
        reason: "Has uncommitted changes (1 file)",
      });
      expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe("edited\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "reports not settled when only the subagent rule is active on an unsettled subagent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSubagentSettledAfterHours: 2,
        });
        const parent = shell({ branch: null, worktreePath: null });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          settledAt: null,
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          threadId: child.id,
          outcome: "kept",
          reason: "Not settled",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent", "a live thread in a subdirectory"] as const)(
    "cleans up a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        const shared = scenario === "a live thread in a subdirectory";
        if (shared) {
          const checkoutPath = `${fixture.worktree}/packages/app`;
          yield* fixture.fs.makeDirectory(checkoutPath, { recursive: true });
          yield* fixture.fs.writeFileString(`${checkoutPath}/app.txt`, "app\n");
          yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
          const id = ThreadId.make("subdirectory-thread");
          fixture.setThreads([
            shell({
              id,
              worktreePath: checkoutPath,
              lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            }),
          ]);
        } else {
          fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: shared ? "kept" : "removed",
          reason: shared ? "Shared by 2 threads" : "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("inspects a dirty worktree shared by deleted threads once per sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const owner = parent(fixture.worktree);
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner, subagent(owner, { deletedAt: at(-DAY_MS) })]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "uncommitted\n");

      const report = yield* fixture.service.runNow;
      expect(fixture.statusCommands()).toBe(1);
      expect(report.entries.filter((entry) => entry.path === fixture.worktree)).toMatchObject([
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
      ]);

      yield* fixture.command(fixture.worktree, ["restore", "tracked.txt"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilities,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted No project thread's scratch folder", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
        worktreeKeepWhen: "tracked-changes",
      });
      const scratchRoot = `${fixture.config.baseDir}/scratch`;
      const folder = `${scratchRoot}/quiet-otter`;
      yield* fixture.fs.makeDirectory(folder, { recursive: true });
      yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
      fixture.setProjectRoots([scratchRoot]);
      fixture.setStoredWorktreePaths([]);
      fixture.setThreads([]);
      fixture.setDeletedThreads([
        shell({ worktreePath: folder, branch: null, deletedAt: at(-DAY_MS) }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ path: folder, outcome: "removed" }),
      ]);
      expect(yield* fixture.fs.exists(folder)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("orphan worktree reports", () => {
  it.live("reports a linked worktree inside a plain folder and probes only those", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const nested = `${replay}/1376`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", nested]);
        for (const folder of [nested, replay]) yield* fixture.fs.utimes(folder, 1, 1);
        const { entries } = yield* fixture.service.runNow;
        expect(entries.map(({ path, reason }) => ({ path, reason }))).toEqual([
          { path: nested, reason: "No thread uses this worktree" },
        ]);
        const [call, ...rest] = fixture.worktreeListCalls();
        expect(rest).toEqual([]);
        expect(call?.include?.(nested)).toBe(true);
        expect(call?.include?.(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live("uses the worktree-path index and tolerates malformed payloads", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let query = "";
        const fixture = yield* cleanupFixture(
          undefined,
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const text = args[0].join("");
              if (text.includes("SELECT DISTINCT") && text.includes('AS "worktreePath"'))
                query = text;
              return Reflect.apply(target, thisArg, args);
            },
          }),
        );
        const timestamp = DateTime.formatIso(at(0));
        for (const [id, payload] of [
          ["referenced", JSON.stringify({ worktreePath: fixture.worktree })],
          ["malformed", "{not-json"],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, payload_json)
            VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                    ${timestamp}, ${timestamp}, ${timestamp}, ${payload})
          `;
        }
        fixture.setThreads([]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(
          report.entries
            .filter((entry) => entry.kind === "worktree" && entry.threadId === null)
            .map((entry) => entry.path),
        ).toEqual([orphan]);
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_idx",
        );
        expect(details).not.toContain("TEMP B-TREE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live.each([["win32", "cwd"]] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live("keeps a worktree while its thread's settle script is queued", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPendingSettleScripts([shell().id]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settle script is queued",
        });
        fixture.setPendingSettleScripts([]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
});

const threadDeleted = (thread: OrchestrationV2ThreadShell): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:thread:deleted:${thread.id}`),
  type: "thread.deleted",
  threadId: thread.id,
  occurredAt: at(0),
  payload: { ...thread, deletedAt: at(0), lastVisitedAt: null },
});

// Feeds hand-made domain events to the service after its startup sweep. `publish` returns once
// the listener handled the event and the sweep it requested, if any, finished; `publish.send`
// returns once the listener handled the event, so a sweep can send one without waiting on itself.
const startWithEvents = Effect.fn("StorageCleanupTest.startWithEvents")(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
) {
  const events = yield* Queue.unbounded<{
    readonly event: OrchestrationV2DomainEvent;
    readonly processed: Deferred.Deferred<void>;
  }>();
  yield* fixture.activate(
    Stream.fromQueue(events).pipe(
      Stream.flatMap(({ event, processed }) =>
        Stream.succeed(event).pipe(
          Stream.concat(
            // The next pull acknowledges that the listener handled this event.
            Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain),
          ),
        ),
      ),
    ),
  );
  yield* fixture.service.reports.pipe(
    Stream.filter((report) => report !== null),
    Stream.take(1),
    Stream.runDrain,
  );
  yield* fixture.service.drain;
  const send = Effect.fn("StorageCleanupTest.send")(function* (event: OrchestrationV2DomainEvent) {
    const processed = yield* Deferred.make<void>();
    yield* Queue.offer(events, { event, processed });
    yield* Deferred.await(processed);
  });
  return Object.assign(
    Effect.fn("StorageCleanupTest.publish")(function* (event: OrchestrationV2DomainEvent) {
      yield* send(event);
      yield* fixture.service.drain;
    }),
    { send },
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
          const publish = yield* startWithEvents(fixture);
          const startupReads = fixture.snapshotReads();
          const sessionUpdated = (
            status: "ready" | "error" | "stopped",
            text: string,
          ): OrchestrationV2DomainEvent => ({
            id: EventId.make(`event:session:${status}:${text}`),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("pi"),
              providerInstanceId: ProviderInstanceId.make("pi"),
              status,
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilities,
              extensionStatuses: text === "" ? [] : [{ key: "watch", text }],
              createdAt: at(-DAY_MS),
              updatedAt: at(0),
              lastError: status === "error" ? "Rate limited" : null,
            },
          });
          yield* publish(sessionUpdated("ready", "Watching"));
          expect(fixture.snapshotReads()).toBe(startupReads);
          expect(fixture.sessionLiveChecks()).toBe(0);
          for (let index = 0; index < 5; index++) {
            yield* publish(sessionUpdated("error", `Watching ${index} files`));
            expect(fixture.snapshotReads()).toBe(startupReads);
          }
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 5 : 0);

          // Release removes the live entry before publishing its final error update.
          fixture.setSessionLive(false);
          yield* publish(sessionUpdated("error", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          yield* publish(sessionUpdated("stopped", ""));
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);

          fixture.setSessionLive(true);
          yield* publish(threadDeleted(shell()));
          // A deletion sweeps only under worktreeOnDelete; its checkpoint refs wait for the hourly sweep.
          expect(fixture.snapshotReads()).toBe(startupReads + 3 * Number(worktreeOnDelete));
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
        }),
      ),
  );
  it.effect(
    "a deletion removes only the deleted thread's worktree and keeps the rest of the report",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const archivedWorktree = `${fixture.worktree}-archived`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "archived",
            archivedWorktree,
          ]);
          fixture.setStoredWorktreePaths([fixture.worktree, archivedWorktree]);
          const doomed = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            createdAt: at(0),
          });
          const archived = shell({
            id: ThreadId.make("thread-2"),
            branch: "archived",
            worktreePath: archivedWorktree,
            archivedAt: at(0),
            createdAt: at(0),
          });
          fixture.setThreads([doomed, archived]);
          const publish = yield* startWithEvents(fixture);
          expect(yield* fixture.service.latestReport).toMatchObject({
            counts: { removed: 0, kept: 2, failed: 0 },
          });

          // A month on, only a full sweep would remove the archived checkout.
          fixture.advanceClock(30 * DAY_MS);
          fixture.setThreads([archived]);
          fixture.setDeletedThreads([{ ...doomed, deletedAt: at(0) }]);
          yield* publish(threadDeleted(doomed));
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
          expect(yield* fixture.fs.exists(archivedWorktree)).toBe(true);
          expect(yield* fixture.service.latestReport).toMatchObject({
            trigger: "automatic",
            counts: { removed: 1, kept: 1, failed: 0 },
            entries: [
              { threadId: "thread-1", path: fixture.worktree, outcome: "removed" },
              {
                threadId: "thread-2",
                path: archivedWorktree,
                outcome: "kept",
                reason: "Inactive for 0 of 8 days",
              },
            ],
          });

          expect(yield* fixture.service.runNow).toMatchObject({
            counts: { removed: 1, kept: 0, failed: 0 },
            entries: [{ threadId: "thread-2", path: archivedWorktree, outcome: "removed" }],
          });
          expect(yield* fixture.fs.exists(archivedWorktree)).toBe(false);
        }),
      ),
  );
  it.effect("a deletion's git work does not grow with the number of live worktrees", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const storedPaths = [fixture.worktree];
        const addWorktree = Effect.fn("StorageCleanupTest.addWorktree")(function* (name: string) {
          const worktreePath = `${fixture.worktree}-${name}`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", name, worktreePath]);
          storedPaths.push(worktreePath);
          fixture.setStoredWorktreePaths(storedPaths);
          return worktreePath;
        });
        // Old and dirty: a full sweep inspects each one and keeps it.
        const addLiveThread = Effect.fn("StorageCleanupTest.addLiveThread")(function* (
          name: string,
        ) {
          const worktreePath = yield* addWorktree(name);
          yield* fixture.fs.writeFileString(`${worktreePath}/tracked.txt`, "edit\n");
          return shell({
            id: ThreadId.make(name),
            branch: name,
            worktreePath,
            archivedAt: at(-DAY_MS),
          });
        });
        const secondPath = yield* addWorktree("second");
        const first = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          createdAt: at(0),
        });
        const second = shell({
          id: ThreadId.make("second"),
          branch: "second",
          worktreePath: secondPath,
          createdAt: at(0),
        });
        const live = [yield* addLiveThread("live-0")];
        fixture.setThreads([first, second, ...live]);
        const publish = yield* startWithEvents(fixture);

        const deleteThread = Effect.fn("StorageCleanupTest.deleteThread")(function* (
          deleted: OrchestrationV2ThreadShell,
          worktreePath: string,
          remaining: ReadonlyArray<OrchestrationV2ThreadShell>,
        ) {
          fixture.setThreads([...remaining]);
          fixture.setDeletedThreads([{ ...deleted, deletedAt: at(0) }]);
          const before = fixture.gitInspections();
          yield* publish(threadDeleted(deleted));
          expect(yield* fixture.fs.exists(worktreePath)).toBe(false);
          return fixture.gitInspections() - before;
        });
        const withOneLive = yield* deleteThread(first, fixture.worktree, [second, ...live]);
        live.push(...(yield* Effect.forEach(["live-1", "live-2", "live-3"], addLiveThread)));
        const withFourLive = yield* deleteThread(second, secondPath, live);
        expect(withOneLive).toBeGreaterThan(0);
        expect(withFourLive).toBe(withOneLive);
      }),
    ),
  );
  it.effect("a deletion that removes nothing does not restate the last run's removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const freshWorktree = `${fixture.worktree}-fresh`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "fresh", freshWorktree]);
        fixture.setStoredWorktreePaths([fixture.worktree, freshWorktree]);
        const stale = shell({ branch: "feature", worktreePath: fixture.worktree });
        const fresh = shell({
          id: ThreadId.make("thread-2"),
          branch: "fresh",
          worktreePath: freshWorktree,
          createdAt: at(0),
        });
        fixture.setThreads([stale, fresh]);
        const publish = yield* startWithEvents(fixture);
        const startup = yield* fixture.service.latestReport;
        expect(startup).toMatchObject({ counts: { removed: 1, kept: 1, failed: 0 } });
        expect(startup?.bytesFreed).toBeGreaterThan(0);

        yield* publish(threadDeleted(shell({ id: ThreadId.make("thread-3") })));
        expect(yield* fixture.service.latestReport).toMatchObject({
          trigger: "automatic",
          counts: { removed: 0, kept: 1, failed: 0 },
          bytesFreed: 0,
          entries: [{ threadId: "thread-2", path: freshWorktree, outcome: "kept" }],
        });
      }),
    ),
  );
  it.effect("a deletion clears the kept row of a worktree that is already gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const thread = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          createdAt: at(0),
        });
        fixture.setThreads([thread]);
        const publish = yield* startWithEvents(fixture);
        expect(yield* fixture.service.latestReport).toMatchObject({
          counts: { removed: 0, kept: 1, failed: 0 },
          entries: [{ path: fixture.worktree, outcome: "kept" }],
        });

        yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
        fixture.setThreads([]);
        fixture.setDeletedThreads([{ ...thread, deletedAt: at(0) }]);
        yield* publish(threadDeleted(thread));
        expect(yield* fixture.service.latestReport).toMatchObject({
          counts: { removed: 0, kept: 0, failed: 0 },
          entries: [],
        });
      }),
    ),
  );
  it.effect("the hourly full sweep still runs while a deletion arrives during every sweep", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { send } = yield* startWithEvents(fixture);
        expect(fixture.checkpointRefQueries()).toBe(1);

        fixture.setOnSnapshotRead(send(threadDeleted(shell())));
        yield* send(threadDeleted(shell()));
        for (const hours of [1, 2, 3]) {
          yield* TestClock.adjust("1 hour");
          // The current report, then three more sweeps: the one running now and two behind it.
          yield* fixture.service.reports.pipe(Stream.take(4), Stream.runDrain);
          expect(fixture.checkpointRefQueries()).toBe(1 + hours);
        }
      }),
    ),
  );
  it.effect("automatically removes an eligible archived thread checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [
            {
              threadId: "thread-1",
              path: fixture.worktree,
              outcome: "removed",
              reason: "Inactive for 30 days",
            },
          ],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect(
    "keeps a worktree another thread reaches through a destination retargeted into it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const outside = `${fixture.worktree.slice(0, fixture.worktree.lastIndexOf("/", fixture.worktree.lastIndexOf("/") - 1))}/outside`;
          const destination = `${outside}/destination`;
          const alias = `${outside}/alias`;
          yield* fixture.fs.makeDirectory(destination, { recursive: true });
          yield* fixture.fs.symlink(destination, alias);
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/src`);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
            shell({
              id: ThreadId.make("thread-2"),
              lineage: {
                rootThreadId: ThreadId.make("thread-2"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              worktreePath: alias,
            }),
          ]);
          let retargeted = false;
          // After the sweep resolved the alias, its destination becomes a link into the worktree.
          fixture.setTaskFolders({
            find: () =>
              Effect.gen(function* () {
                if (!retargeted) {
                  retargeted = true;
                  yield* fixture.fs.rename(destination, `${outside}/moved`);
                  yield* fixture.fs.symlink(`${fixture.worktree}/src`, destination);
                }
                return null;
              }).pipe(Effect.orDie),
            remove: () => Effect.succeed({ removed: [], kept: [] }),
          });
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === "thread-1")).toMatchObject({
            outcome: "kept",
            reason: "Shared by 2 threads",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps a scratch folder when a project root symlink is retargeted into it before final removal",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          const nestedProject = `${folder}/project`;
          const outside = `${fixture.config.baseDir}/outside-project`;
          const projectLink = `${fixture.config.baseDir}/linked-project`;
          yield* fixture.fs.makeDirectory(nestedProject, { recursive: true });
          yield* fixture.fs.makeDirectory(outside, { recursive: true });
          yield* fixture.fs.symlink(outside, projectLink);
          fixture.setProjectRoots([scratchRoot, projectLink]);
          fixture.setStoredWorktreePaths([]);
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          fixture.setOpenSessionCwd(folder);
          fixture.setSessionLive(false);
          let retargeted = false;
          // Retarget after pre-lease screening cached `projectLink -> outside`, before the leased check.
          fixture.setOnLiveCheck(
            Effect.gen(function* () {
              if (retargeted) return;
              retargeted = true;
              yield* fixture.fs.remove(projectLink);
              yield* fixture.fs.symlink(nestedProject, projectLink);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Contains a project checkout",
            }),
          ]);
          expect(yield* fixture.fs.exists(nestedProject)).toBe(true);
        }),
      ),
  );
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
        fixture.setProjectRoots([scratchRoot]);
        fixture.setStoredWorktreePaths([]);
        // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: folder, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(folder)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        setPolicy("tracked-changes");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.live("never probes a WSL share", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
        const probed: Array<string> = [];
        const probe = <A>(target: string, result: A) =>
          Effect.sync(() => {
            probed.push(target);
            return result;
          });
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, sql).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target.includes("wsl.localhost") ? probe(target, false) : fs.exists(target),
            realPath: (target) =>
              target.includes("wsl.localhost") ? probe(target, target) : fs.realPath(target),
          }),
        );
        setProjectRoots([repo, wslRoot]);
        const timestamp = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-wsl",
          title: "app",
          workspace_root: wslRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-wsl",
          project_id: "project-wsl",
          title: "app",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify(
            shell({
              id: ThreadId.make("thread-wsl"),
              branch: "wsl-feature",
              worktreePath: `${wslRoot}-worktree`,
            }),
          ),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
          provider_session_id: "session-wsl",
          provider: "codex",
          status: "error",
          updated_at: timestamp,
          payload_json: JSON.stringify({
            id: "session-wsl",
            driver: "codex",
            providerInstanceId: "codex",
            status: "error",
            cwd: wslRoot,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError: null,
          }),
        })}`;
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(probed).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: 1, reason: "Inactive for 1 of 1 day" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitCwds().filter((cwd) => cwd !== fixture.repo)).toEqual([]);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withTurnStartLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes an eligible worktree whose ignored files take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const walking = yield* Deferred.make<void>();
        let slowPath: string | undefined;
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (target === slowPath) {
                  yield* Deferred.succeed(walking, undefined);
                  yield* Effect.sleep("31 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(`${fixture.worktree}/node_modules/pkg`, { recursive: true });
        yield* fs.writeFileString(`${fixture.worktree}/node_modules/pkg/index.js`, "export {};\n");
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(walking);
        yield* TestClock.adjust("31 seconds");
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("removes a worktree whose earlier removal was stopped while it moved files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const aside = `${worktree}.removing-abc123`;
        yield* fs.makeDirectory(aside);
        yield* fs.rename(`${worktree}/tracked.txt`, `${aside}/tracked.txt`);
        yield* fs.writeFileString(`${adminDir}/t3-removing`, aside);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.exists(aside)).toBe(false);
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a branch's merge autostash when git status is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["commit", "--allow-empty", "-m", "topic"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        // Picking a commit the branch already has stops with nothing to commit.
        yield* Effect.flip(command(worktree, ["cherry-pick", "main"]));
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["cherry-pick", "--abort"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        // Kept for a resume, which knows only the thread's branch.
        expect(
          (yield* command(repo, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
        ).toMatch(/\/detached\n$/);
      }),
    ),
  );
  it.live.each([
    ["broken", "missing"],
    ["repaired", "missing"],
    ["repaired", "file"],
    ["broken", "file ancestor"],
  ] as const)(
    "keeps a worktree with a %s Git link when its project folder was moved (%s)",
    ([link, replacement]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setProjectRoots } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeAfterDays: null,
          });
          const moved = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-moved-" })}/repo`;
          yield* fs.rename(repo, moved);
          if (link === "repaired") yield* command(moved, ["worktree", "repair", worktree]);
          if (replacement !== "missing") yield* fs.writeFileString(repo, "regular file");
          if (replacement === "file ancestor") setProjectRoots([`${repo}/project`]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "kept",
            reason: "Project folder is missing",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live("keeps a worktree whose branch ref was deleted instead of failing", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["update-ref", "-d", "refs/heads/feature"]);
        expect((yield* command(worktree, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(
          "refs/heads/feature",
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({
          kind: "worktree",
          outcome: "kept",
        });
      }),
    ),
  );
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "removed"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: outcome === "removed" ? bytes : null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(outcome === "removed" ? bytes : 0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.effect.each(["thread", "subagent"] as const)(
    "removes a settled %s worktree whose commits landed on the default branch by cherry-pick",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeUnchanged: true,
            worktreeAfterDays: null,
          });
          const { repo, worktree, command, fs } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${repo}/other.txt`, "someone else's work\n");
          yield* command(repo, ["add", "other.txt"]);
          yield* command(repo, ["commit", "-m", "other work"]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "landed work\n");
          yield* command(worktree, ["commit", "-am", "landed work"]);
          yield* command(repo, ["cherry-pick", "feature"]);
          yield* command(repo, ["push", "origin", "main"]);
          expect((yield* command(worktree, ["cherry", "origin/main", "HEAD"])).stdout).toMatch(
            /^- /,
          );
          const parent = shell({
            branch: "parent-branch",
            status: "completed",
            settledAt: at(-DAY_MS),
          });
          const thread = shell({
            id: ThreadId.make("landed"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            ...(kind === "subagent"
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    rootThreadId: parent.id,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });
          fixture.setThreads(kind === "subagent" ? [thread, parent] : [thread]);

          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === thread.id)).toMatchObject({
            outcome: "removed",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  it.live("keeps all files when a late tracked edit blocks removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
        expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("ignored\n");
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const screenshot = `${config.browserArtifactsDir}/one.png`;
        const video = `${config.browserArtifactsDir}/two.webm`;
        const currentLog = `${config.logsDir}/server.log`;
        const rotatedLog = `${currentLog}.1`;
        yield* fs.writeFileString(screenshot, "capture");
        yield* fs.writeFileString(video, "start");
        yield* fs.truncate(video, 1024 * 1024);
        yield* fs.writeFileString(currentLog, "current");
        yield* fs.writeFileString(rotatedLog, "log");
        yield* fs.link(currentLog, `${currentLog}.2`);
        for (const file of [screenshot, video, currentLog, rotatedLog]) {
          yield* fs.utimes(file, 1, 1);
        }
        const artifactBytes =
          (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
        const logBytes = yield* allocatedBytes(fs, rotatedLog);
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: artifactBytes,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: logBytes,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(artifactBytes + logBytes);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.readFileString(currentLog)).toBe("current");
        expect(yield* fs.exists(rotatedLog)).toBe(false);
        expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
  it.live(
    "removes a tracked-changes worktree even when listing untracked paths would exceed 1 MB",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          // A tracked sibling makes normal status list each untracked path individually.
          const deepDir = [
            "deep",
            "a".repeat(180),
            "b".repeat(180),
            "c".repeat(180),
            "d".repeat(180),
          ].join("/");
          yield* fs.makeDirectory(`${worktree}/${deepDir}`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/${deepDir}/keep.txt`, "tracked\n");
          yield* command(worktree, ["add", `${deepDir}/keep.txt`]);
          yield* command(worktree, ["commit", "-m", "add deep tracked dir"]);
          yield* Effect.forEach(
            Array.from({ length: 1_450 }, (_, index) => index),
            (index) =>
              fs.writeFileString(
                `${worktree}/${deepDir}/untracked-${String(index).padStart(4, "0")}.tmp`,
                "",
              ),
            { concurrency: 32 },
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "streams past 64 KB of ignored node_modules entries including quoted paths and still detects other ignored files",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("any-local-files");
          const base = ["pkgs", "a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/");
          const packageNames = [
            ...Array.from({ length: 130 }, (_, index) => `pkg-${String(index).padStart(3, "0")}`),
            ...(platform === "win32" ? [] : ['pkg-z"quoted"']),
          ];
          yield* Effect.forEach(
            packageNames,
            (name) =>
              Effect.gen(function* () {
                const pkgDir = `${worktree}/${base}/${name}`;
                yield* fs.makeDirectory(`${pkgDir}/node_modules`, { recursive: true });
                yield* fs.writeFileString(`${pkgDir}/keep.txt`, "tracked\n");
                yield* fs.writeFileString(`${pkgDir}/node_modules/index.js`, "export {};\n");
              }),
            { concurrency: 16 },
          );
          yield* command(worktree, ["add", "pkgs"]);
          yield* command(worktree, ["commit", "-m", "add workspace packages"]);

          const ignoredRelPath =
            platform === "win32" ? `${base}/pkg-129/.env` : `${base}/pkg-z"quoted"/.env`;
          yield* fs.writeFileString(`${worktree}/${ignoredRelPath}`, "SECRET=1\n");
          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Has ignored files (${ignoredRelPath})`,
          });

          yield* fs.remove(`${worktree}/${ignoredRelPath}`);
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "removes a clean worktree past the byte-count entry limit while still catching nested repositories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hugeCacheDir: string | undefined;
          const { service, worktree, command, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                directory === hugeCacheDir
                  ? Effect.succeed(Array.from({ length: 2_000_001 }, () => "entry"))
                  : fs.readDirectory(directory, options),
            }),
          );
          setPolicy("tracked-changes");
          const realWorktree = yield* fs.realPath(worktree);
          hugeCacheDir = `${realWorktree}/dist/cache`;
          yield* fs.makeDirectory(`${hugeCacheDir}/nested`, { recursive: true });
          yield* command(`${hugeCacheDir}/nested`, ["init", "-b", "main"]);

          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.exists(worktree)).toBe(true);

          yield* fs.remove(`${hugeCacheDir}/nested/.git`, { recursive: true });
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "reports submodule inspection truncation cleanly instead of throwing on output overflow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, worktree } = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                input.operation === "StorageCleanup.submodules" && input.args[0] === "submodule"
                  ? git.execute({
                      ...input,
                      args: [
                        "submodule",
                        "foreach",
                        "--recursive",
                        "--quiet",
                        `printf "%s%070000d\\0" "$toplevel/$sm_path" 0`,
                      ],
                    })
                  : git.execute(input),
            }),
          );
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Submodule inspection exceeded the limit",
          });
        }),
      ),
  );
});

describe("worktrees kept for local changes", () => {
  const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";
  /** A due worktree with local edits, an install in two folders and a tagged build folder. */
  const installedFixture = Effect.fnUntraced(function* (onWalk?: () => Effect.Effect<unknown>) {
    const fixture = yield* cleanupFixture().pipe(withBigFiles(onWalk));
    const { fs, worktree } = fixture;
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: worktree,
        latestRunId: RunId.make("run-1"),
      }),
    ]);
    yield* fs.writeFileString(
      `${worktree}/.gitignore`,
      "dist/\nnode_modules/\nfixtures/**/\n!fixtures/node_modules/\n.env\ntarget/\ncache/\nlinked\n",
    );
    for (const folder of ["node_modules", "packages/a/node_modules", "target"])
      yield* fs.makeDirectory(`${worktree}/${folder}`, { recursive: true });
    yield* fs.writeFileString(`${worktree}/node_modules/big.bin`, "package\n");
    yield* fs.writeFileString(`${worktree}/packages/a/node_modules/tool.js`, "tool\n");
    yield* fs.writeFileString(`${worktree}/target/CACHEDIR.TAG`, CACHE_TAG);
    yield* fs.writeFileString(`${worktree}/target/big.bin`, "build\n");
    return fixture;
  });
  const present = (fs: FileSystem.FileSystem, root: string, files: ReadonlyArray<string>) =>
    Effect.filter(files, (file) => fs.exists(`${root}/${file}`));

  it.live("frees only ignored installs and tagged caches, once", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let walks = 0;
        const { service, fs, repo, worktree, command, notices, activate } = yield* installedFixture(
          () => Effect.sync(() => walks++),
        );
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-outside-" });
        yield* fs.writeFileString(`${outside}/mine.txt`, "mine\n");
        yield* fs.symlink(outside, `${worktree}/node_modules/linked-package`);
        yield* fs.symlink(outside, `${worktree}/linked`);
        yield* fs.makeDirectory(`${worktree}/dist`);
        yield* fs.makeDirectory(`${worktree}/fixtures/node_modules`, { recursive: true });
        yield* fs.makeDirectory(`${worktree}/cache`);
        yield* command(repo, ["clone", "--no-hardlinks", repo, `${worktree}/cache/clone`]);
        const kept = [
          "tracked.txt",
          "notes.txt",
          ".env",
          "dist/big.bin",
          "fixtures/node_modules/.env",
          "vendor/node_modules/patched.js",
          "cache/CACHEDIR.TAG",
          "cache/big.bin",
          "cache/clone/.git/HEAD",
          "linked/mine.txt",
        ];
        yield* fs.makeDirectory(`${worktree}/vendor/node_modules`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/vendor/node_modules/patched.js`, "theirs\n");
        yield* command(worktree, ["add", "-f", "vendor"]);
        yield* command(worktree, ["commit", "-m", "vendor"]);
        yield* command(worktree, ["rm", "-r", "--cached", "vendor"]);
        for (const file of [...kept.slice(1, 6), "cache/big.bin"])
          yield* fs.writeFileString(`${worktree}/${file}`, "mine\n");
        yield* fs.writeFileString(`${worktree}/cache/CACHEDIR.TAG`, CACHE_TAG);

        const report = yield* service.runNow;

        const freed = ["node_modules", "packages/a/node_modules", "target"];
        expect(yield* present(fs, worktree, freed)).toEqual([]);
        expect(yield* present(fs, worktree, kept)).toEqual(kept);
        const entry = report.entries.find(({ path }) => path === worktree);
        expect(entry).toMatchObject({
          outcome: "kept",
          reason:
            "Has uncommitted changes (3 files). Deleted node_modules and target to free disk space",
          bytes: null,
        });
        expect(entry?.bytesFreed).toBeGreaterThanOrEqual(2 * 64 * 1024 * 1024);
        expect(report.bytesFreed).toBe(entry?.bytesFreed);
        expect(notices()).toEqual([
          { threadId: "thread-1", message: expect.stringContaining("node_modules and target") },
        ]);

        // What stays is remembered: the hourly sweep does not walk it again.
        walks = 0;
        yield* activate(Stream.empty);
        const [repeat] = yield* service.reports.pipe(
          Stream.filter((next) => next?.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
        );
        expect(repeat?.entries.find(({ path }) => path === worktree)).toEqual({
          ...entry,
          reason: "Has uncommitted changes (3 files)",
          bytesFreed: undefined,
        });
        expect(walks).toBe(0);
        expect(notices()).toHaveLength(1);

        // A delete that was cut short is finished, however little is left.
        yield* fs.makeDirectory(`${worktree}/node_modules/.removing-abc123`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/.removing-abc123/tool.js`, "tool\n");
        yield* service.runNow;
        expect(yield* present(fs, worktree, ["node_modules", ...kept])).toEqual(kept);
      }),
    ),
  );

  it.live.each([
    ["a terminal opens during the walk", "has uncommitted changes", ["node_modules", "target"]],
    ["every ignored file counts as local", "has uncommitted changes", ["target"]],
    ["the user locks it during the walk", "has uncommitted changes", ["node_modules", "target"]],
    ["a merge starts during the walk", "repository or branch changed", ["node_modules", "target"]],
    [
      "another branch is checked out during the walk",
      "repository or branch changed",
      ["node_modules", "target"],
    ],
    ["a repository appears in it during the walk", "could not delete", ["node_modules", "target"]],
    ["one install folder cannot be emptied", "could not delete", ["node_modules", "target"]],
  ] as const)("when %s, keeps what that protects", ([protection, reason, protectedFolders]) =>
    runCleanupTest(
      Effect.gen(function* () {
        let onWalk: Effect.Effect<unknown> = Effect.void;
        const fixture = yield* installedFixture(() => onWalk);
        const { service, fs, repo, worktree, command } = fixture;
        const readOnly = `${worktree}/packages/a/node_modules`;
        if (protection === "a terminal opens during the walk")
          onWalk = fixture.openTerminal({ cwd: worktree, worktreePath: null });
        else if (protection === "every ignored file counts as local")
          fixture.setPolicy("any-local-files");
        else if (protection === "the user locks it during the walk")
          onWalk = command(repo, ["worktree", "lock", worktree]).pipe(Effect.ignore);
        else if (protection === "a merge starts during the walk") {
          yield* command(repo, ["commit", "--allow-empty", "-m", "main moved"]);
          onWalk = command(worktree, ["merge", "--no-ff", "--no-commit", "main"]).pipe(
            Effect.ignore,
          );
        } else if (protection === "another branch is checked out during the walk")
          onWalk = command(worktree, ["switch", "-c", "other"]).pipe(Effect.ignore);
        else if (protection === "a repository appears in it during the walk")
          onWalk = fs
            .writeFileString(`${worktree}/node_modules/.git`, "gitdir: elsewhere\n")
            .pipe(Effect.ignore);
        else yield* fs.chmod(readOnly, 0o555);

        const report = yield* service.runNow.pipe(
          Effect.ensuring(fs.chmod(readOnly, 0o755).pipe(Effect.ignore)),
        );

        expect(report.entries[0]?.reason.toLowerCase()).toContain(reason);
        const files = ["node_modules/big.bin", "target/big.bin"];
        expect(yield* present(fs, worktree, files)).toEqual(
          protectedFolders.map((folder) => `${folder}/big.bin`),
        );
        expect(fixture.notices()).toHaveLength(protectedFolders.length === 1 ? 1 : 0);
      }),
    ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect.each([{ settledAt: null }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

it.effect("keeps saved usage data when removing a settled checkout", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeSettledAfterDays: 0 },
      });
      fixture.setThreads([
        shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
      ]);
      yield* fixture.fs.makeDirectory(fixture.config.stateDir, { recursive: true });
      const cachePath = `${fixture.config.stateDir}/${SCAN_CACHE_FILE_NAME}`;
      const savedUsage = JSON.stringify({ tokens: 12345, cost: 1.25 });
      yield* fixture.fs.writeFileString(cachePath, savedUsage);
      expect((yield* fixture.service.runNow).counts.removed).toBe(1);
      expect(yield* fixture.fs.readFileString(cachePath)).toBe(savedUsage);
    }),
  ),
);

describe("orphan worktree removal", () => {
  const OLD_DAYS = 30;
  // No thread rule is on, so only the orphan setting makes the sweep look at these.
  // The sweep's clock runs OLD_DAYS ahead, so a checkout made now already looks idle.
  const orphanFixture = (overrides: Partial<StorageCleanupSettings> = {}) =>
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(
        { ...DEFAULT_SERVER_SETTINGS.storageCleanup, orphanWorktreeAfterDays: 7, ...overrides },
        undefined,
        OLD_DAYS * DAY_MS,
      );
      fixture.setThreads([]);
      const orphan = `${fixture.config.worktreesDir}/agent-made`;
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "agent-made", orphan]);
      // Sets every mtime in the checkout, its folder included.
      const setModified = (target: string, offsetMs: number) =>
        Effect.gen(function* () {
          // utimes reads a number as seconds.
          const when = ((yield* Clock.currentTimeMillis) + offsetMs) / 1000;
          for (const name of yield* fixture.fs.readDirectory(target))
            yield* fixture.fs.utimes(`${target}/${name}`, when, when);
          yield* fixture.fs.utimes(target, when, when);
        });
      const entry = (report: { entries: ReadonlyArray<{ path: string | null }> }) =>
        report.entries.find((candidate) => candidate.path === orphan);
      return { ...fixture, orphan, setModified, entry };
    });

  it.live("removes an orphan linked worktree that has been idle past the limit", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, command, repo, orphan, entry } = yield* orphanFixture();
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "removed",
          reason: expect.stringContaining("nothing in it changed in the last 7 days"),
          threadId: null,
        });
        expect(report.counts.removed).toBe(1);
        expect(yield* fs.exists(orphan)).toBe(false);
        expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          "agent-made",
        );
        // The branch is not removed with its checkout.
        expect((yield* command(repo, ["branch", "--list", "agent-made"])).stdout).toContain(
          "agent-made",
        );
        expect(yield* fs.exists(`${repo}/tracked.txt`)).toBe(true);
      }),
    ),
  );

  it.live("keeps an orphan with a file modified inside the limit", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, orphan, entry } = yield* orphanFixture();
        // Ignored, so only its age separates this checkout from an idle one.
        yield* fs.makeDirectory(`${orphan}/dist`);
        yield* fs.writeFileString(`${orphan}/dist/build.log`, "built\n");
        const recent = ((yield* Clock.currentTimeMillis) + (OLD_DAYS - 1) * DAY_MS) / 1000;
        yield* fs.utimes(`${orphan}/dist/build.log`, recent, recent);
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: "No thread uses this worktree, but something in it changed in the last 7 days",
        });
        expect(report.counts.removed).toBe(0);
        expect(yield* fs.readFileString(`${orphan}/dist/build.log`)).toBe("built\n");
      }),
    ),
  );

  it.live("keeps an orphan whose old files were copied in recently", () =>
    runCleanupTest(
      Effect.gen(function* () {
        // Copies made with `rsync -a`, `tar x` or `cp -p` keep their old mtime but get a fresh
        // ctime. Here the clock reaches 30 days past that ctime, inside the 60-day limit.
        const { service, fs, orphan, setModified, entry } = yield* orphanFixture({
          orphanWorktreeAfterDays: 60,
        });
        yield* setModified(orphan, -100 * DAY_MS);
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("changed in the last 60 days"),
        });
        expect(yield* fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each([
    { keepWhen: "uncommitted-changes", file: "tracked.txt", reason: "has uncommitted changes" },
    { keepWhen: "any-local-files", file: ".env", reason: "has ignored files" },
  ] as const)("keeps an idle orphan when the $keepWhen rule protects it", (rule) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, orphan, entry, setPolicy } = yield* orphanFixture();
        setPolicy(rule.keepWhen);
        yield* fs.writeFileString(`${orphan}/${rule.file}`, "edited\n");
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining(rule.reason),
        });
        expect(yield* fs.readFileString(`${orphan}/${rule.file}`)).toBe("edited\n");
      }),
    ),
  );

  it.live("keeps an idle orphan whose detached head holds commits no branch has", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, orphan, command, entry } = yield* orphanFixture();
        yield* command(orphan, ["switch", "--detach"]);
        yield* command(orphan, ["commit", "--allow-empty", "-m", "stranded"]);
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("commits that are not on any branch"),
        });
        expect(yield* fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("keeps an idle orphan while a process runs inside it", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return context.skip();
        const { service, fs, orphan, entry } = yield* orphanFixture();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make("sleep", ["60"], { cwd: orphan }));
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("a running process"),
        });
        expect(yield* fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("keeps an idle orphan that a thread claims during the sweep", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, orphan, claimDuringSweep, entry } = yield* orphanFixture();
        claimDuringSweep(orphan);
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("a thread started using it"),
        });
        expect(report.counts.removed).toBe(0);
        expect(yield* fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  const leftoverFolder = (
    fixture: Effect.Success<ReturnType<typeof orphanFixture>>,
    kind: "plain" | "unregistered",
  ) =>
    Effect.gen(function* () {
      const folder = `${fixture.config.worktreesDir}/repository/leftover`;
      if (kind === "unregistered") {
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "leftover", folder]);
        // Git no longer knows it, as after a prune or an interrupted removal.
        yield* fixture.fs.remove(`${fixture.repo}/.git/worktrees/leftover`, { recursive: true });
      } else {
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
      }
      yield* fixture.fs.writeFileString(`${folder}/payload`, "leftover data");
      return folder;
    });

  it.live("lists an idle unregistered worktree without removing unverified contents", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture();
        const folder = yield* leftoverFolder(fixture, "unregistered");
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === folder)).toMatchObject({
          outcome: "kept",
          reason: "No thread uses this worktree, and Git no longer tracks it",
        });
        expect(yield* fixture.fs.readFileString(`${folder}/payload`)).toBe("leftover data");
      }),
    ),
  );

  it.live("lists an idle plain non-git folder without removing it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture();
        const folder = yield* leftoverFolder(fixture, "plain");
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === folder)).toMatchObject({
          outcome: "kept",
          reason: "No thread uses this folder, and it isn't a git worktree",
        });
        expect(yield* fixture.fs.readFileString(`${folder}/payload`)).toBe("leftover data");
      }),
    ),
  );

  it.live("does not descend into a bare repository inside the worktrees directory", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture();
        const topBare = `${fixture.config.worktreesDir}/backup.git`;
        const nestedBare = `${fixture.config.worktreesDir}/repository/backup.git`;
        yield* fixture.command(fixture.repo, ["clone", "--bare", fixture.repo, topBare]);
        yield* fixture.command(fixture.repo, ["clone", "--bare", fixture.repo, nestedBare]);
        const report = yield* fixture.service.runNow;
        expect(
          report.entries.filter(
            (entry) => entry.path?.startsWith(topBare) || entry.path?.startsWith(nestedBare),
          ),
        ).toEqual([]);
        expect(yield* fixture.fs.exists(`${topBare}/objects`)).toBe(true);
        expect(yield* fixture.fs.exists(`${nestedBare}/objects`)).toBe(true);
      }),
    ),
  );

  it.live("keeps a copied worktree with a foreign .git file untouched under tracked-changes", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture({ worktreeKeepWhen: "tracked-changes" });
        // Keep the original worktree live so its Git admin dir stays valid during the sweep.
        fixture.setThreads([shell({ branch: "agent-made", worktreePath: fixture.orphan })]);
        const copy = `${fixture.config.worktreesDir}/repository/copied`;
        yield* fixture.fs.copy(fixture.orphan, copy);
        yield* fixture.fs.writeFileString(`${copy}/.env`, "SECRET=keep\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === copy)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Git no longer tracks this worktree"),
        });
        expect(yield* fixture.fs.readFileString(`${copy}/.env`)).toBe("SECRET=keep\n");
      }),
    ),
  );

  it.live("skips registered worktrees nested inside hidden folders", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture();
        const nested = `${fixture.config.worktreesDir}/repository/replay/.t3-checkout-cache/cached`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested-hidden", nested]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === nested)).toBeUndefined();
        expect(yield* fixture.fs.exists(nested)).toBe(true);
      }),
    ),
  );

  it.live("keeps a linked orphan worktree if its parent becomes a symlink mid-sweep", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* orphanFixture();
        yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.orphan]);
        const folder = `${fixture.config.worktreesDir}/repository/linked`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "linked", folder]);
        const parent = `${fixture.config.worktreesDir}/repository`;
        const outside = `${fixture.config.baseDir}/outside-parent`;
        yield* fixture.fs.makeDirectory(`${outside}/linked`, { recursive: true });
        yield* fixture.fs.writeFileString(`${outside}/linked/keep.txt`, "external data");
        fixture.onMidSweep(() => {
          NodeFS.renameSync(parent, `${fixture.config.baseDir}/moved-parent`);
          NodeFS.symlinkSync(outside, parent);
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === folder)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("its path changed during cleanup"),
        });
        expect(yield* fixture.fs.readFileString(`${outside}/linked/keep.txt`)).toBe(
          "external data",
        );
      }),
    ),
  );

  it.live("leaves hidden folders in the worktrees folder alone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, orphan } = yield* orphanFixture();
        const hidden = [
          `${config.worktreesDir}/.t3-checkout-cache/entry`,
          `${config.worktreesDir}/repository/.hidden`,
        ];
        for (const folder of hidden) {
          yield* fs.makeDirectory(folder, { recursive: true });
          yield* fs.writeFileString(`${folder}/payload`, "cache");
        }
        const report = yield* service.runNow;
        expect(report.entries.map((entry) => entry.path)).toEqual([orphan]);
        for (const folder of hidden)
          expect(yield* fs.readFileString(`${folder}/payload`)).toBe("cache");
      }),
    ),
  );

  it.live("only reports an idle orphan when the setting is off", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, orphan, entry } = yield* orphanFixture({
          orphanWorktreeAfterDays: null,
          worktreeAfterDays: 8,
        });
        const report = yield* service.runNow;
        expect(entry(report)).toMatchObject({
          outcome: "kept",
          reason: "No thread uses this worktree",
        });
        expect(report.counts.removed).toBe(0);
        expect(yield* fs.exists(orphan)).toBe(true);
      }),
    ),
  );
});
