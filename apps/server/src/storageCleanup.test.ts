import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import { SCAN_CACHE_FILE_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  WorkspaceRevisionId,
  type ManagedWorktreeGroup,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
  type TerminalSummary,
  type TerminalMetadataStreamEvent,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { approveLayoutCommands, layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import * as GitManager from "./git/GitManager.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ServerActivation } from "./serverActivation.ts";
import {
  withGitWorktreeRegistrationLeases,
  withTurnStartLease,
  withWorkspaceLease,
} from "./workspace/workspaceLease.ts";
import * as ManagedWorktrees from "./workspace/ManagedWorktrees.ts";
import * as WorkspaceRepositoryResolver from "./workspace/WorkspaceRepositoryResolver.ts";
import { workspaceFixture } from "../testkit/workspaceFixtures.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type PullRequestListResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { storageCleanupPullRequestMerged, storageCleanupThreadIdle } from "./storageCleanup.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";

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
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      resetIn,
      idle,
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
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

const disabledCleanup: StorageCleanupSettings = {
  worktreeKeepWhen: "uncommitted-changes",
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeSubagentSettledAfterDays: null,
  worktreeOnMerge: false,
  worktreeOnDelete: false,
  worktreeUnchanged: false,
  browserArtifactsAfterDays: null,
  logsAfterDays: null,
};

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...disabledCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  settingsOverrides: Partial<import("@t3tools/contracts").ServerSettings> = {},
  sqlOverride?: SqlClient.SqlClient,
  startupDelay: Duration.Duration = Duration.zero,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = (cwd: string, args: string[]) =>
      git.execute({ operation: "cleanup-test", cwd, args });
    yield* command(repo, ["init", "-b", "main"]);
    yield* command(repo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(repo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${repo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${repo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(repo, ["add", "."]);
    yield* command(repo, ["commit", "-m", "initial"]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = `${config.worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    let settings: import("@t3tools/contracts").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoDeleteMergedBranches: false,
      storageCleanup,
      ...settingsOverrides,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let workspaceReferences: Array<{
      workspacePath: string | null;
      commonDir: string | null;
      branch: string | null;
    }> = [];
    let workspaceReferenceQueries = 0;
    let beforeGitExecute:
      | ((input: GitVcsDriver.ExecuteGitInput) => Effect.Effect<void>)
      | undefined;
    let afterGitExecute: ((input: GitVcsDriver.ExecuteGitInput) => Effect.Effect<void>) | undefined;
    // The real query only returns references owned by unarchived, undeleted threads.
    let workspaceReferencesOwnedByActiveThreads = true;
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let outboxStatus: string | null = null;
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    const branchPullRequestCalls: Array<{
      readonly branch: string;
      readonly options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1];
    }> = [];
    const commitPullRequestCalls: Array<{
      readonly cwd: string;
      readonly commit: string;
      readonly options: Parameters<GitManager.GitManager["Service"]["commitPullRequest"]>[1];
    }> = [];
    const backgroundGitWorkFlags: Array<boolean> = [];
    const backgroundVcsProcessFlags: Array<boolean> = [];
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let gitInspections = 0;
    let remoteListCalls = 0;
    let primaryRemoteCalls = 0;
    const resolveCommitCalls: Array<{ readonly cwd: string; readonly revision: string }> = [];
    let integratedBranchChecks = 0;
    let branchChangedChecks = 0;
    let localChangesChecks = 0;
    const worktreeListCalls: Array<string> = [];
    const worktreeListMatchPaths: Array<((path: string) => boolean) | undefined> = [];
    let snapshotReads = 0;
    let worktreePathReads = 0;
    let onSnapshotRead: Effect.Effect<void> = Effect.void;
    let terminalListener: ((event: TerminalMetadataStreamEvent) => Effect.Effect<void>) | undefined;
    let terminals: TerminalSummary[] = [];
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    let merges: Stream.Stream<PullRequestService.PullRequestMergeEvent> = Stream.empty;
    // Undefined keeps a mock without `list`: branch cleanup falls back to per-branch lookups.
    let pullRequestListResult: PullRequestListResult | undefined;
    let pullRequestListCalls = 0;
    let onPullRequestList: Effect.Effect<void> = Effect.void;
    let moveBranchBeforeDelete = false;
    let fetchCalls = 0;
    let workspaceRemovals = 0;
    let workspaceListCalls = 0;
    let workspaceListInputs: ManagedWorktrees.ManagedWorktreesListOptions[] = [];
    let workspaceGroupOverride:
      | { readonly status: ManagedWorktreeGroup["status"]; readonly reason: string | null }
      | undefined;
    let beforeWorkspaceRemoval: Effect.Effect<void> = Effect.void;
    const activated = yield* Deferred.make<void>();
    const context = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provideService(StorageCleanup.StorageCleanupStartupDelay, startupDelay),
      Effect.provideService(
        ManagedWorktrees.ManagedWorktrees,
        ManagedWorktrees.ManagedWorktrees.of({
          listResiduals: Effect.succeed({ directories: [], results: [] }),
          removeResiduals: () => Effect.succeed([]),
          list: (input) => {
            workspaceListCalls += 1;
            workspaceListInputs.push(input);
            return Effect.forEach(
              threads.filter((thread) => thread.workspace),
              (thread) =>
                Effect.gen(function* () {
                  const resources = yield* Effect.forEach(thread.workspace!.resources, (resource) =>
                    Effect.gen(function* () {
                      return {
                        path: yield* fs.realPath(resource.checkoutRoot),
                        name: resource.name,
                        branch: yield* git.resolveBranchName(resource.checkoutRoot, "HEAD"),
                        present: true,
                        ignoredFiles: false,
                        inspection: "linked" as const,
                      };
                    }),
                  );
                  return {
                    id: thread.workspace!.id,
                    fingerprint: "inspected",
                    projectId: thread.projectId,
                    projectTitle: "Project",
                    title: thread.title,
                    threads: threads
                      .filter((member) =>
                        resources.some((resource) => resource.path === member.worktreePath),
                      )
                      .map(({ id, title }) => ({ id, title })),
                    resources,
                    status: workspaceGroupOverride?.status ?? ("ready" as const),
                    recoveryPending: false,
                    reason: workspaceGroupOverride?.reason ?? null,
                  };
                }),
            ).pipe(Effect.orDie);
          },
          remove: (_input, options) =>
            Effect.gen(function* () {
              yield* beforeWorkspaceRemoval;
              if (options) yield* options.beforeRemove;
              workspaceRemovals++;
              return [{ id: "workspace:1", outcome: "removed" as const, detail: "removed" }];
            }),
          restore: () => Effect.void,
        }),
      ),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        fetchRemoteTrackingBranch: (input) => {
          fetchCalls++;
          return git.fetchRemoteTrackingBranch(input);
        },
        deleteLocalBranch: (input) =>
          Effect.gen(function* () {
            if (moveBranchBeforeDelete) {
              moveBranchBeforeDelete = false;
              const commit = yield* git.execute({
                operation: "cleanup-test",
                cwd: repo,
                args: ["commit-tree", "feature^{tree}", "-p", "feature", "-m", "late commit"],
              });
              yield* git.execute({
                operation: "cleanup-test",
                cwd: repo,
                args: ["update-ref", "refs/heads/feature", commit.stdout.trim()],
              });
            }
            return yield* git.deleteLocalBranch(input);
          }),
        resolvePrimaryRemoteName: (cwd: string) =>
          Effect.sync(() => {
            primaryRemoteCalls++;
          }).pipe(Effect.andThen(git.resolvePrimaryRemoteName(cwd))),
        resolveCommit: (input) => {
          resolveCommitCalls.push(input);
          return git.resolveCommit(input);
        },
        execute: (input) =>
          Effect.gen(function* () {
            backgroundGitWorkFlags.push(yield* GitVcsDriver.BackgroundGitWork);
            gitInspections++;
            if (input.operation === "StorageCleanup.listRemotes") remoteListCalls++;
            if (input.operation === "StorageCleanup.integratedBranch") integratedBranchChecks++;
            if (input.operation === "StorageCleanup.branchChanged" && input.args[0] === "rev-parse")
              branchChangedChecks++;
            if (input.operation === "StorageCleanup.localChanges") localChangesChecks++;
            if (input.args[0] === "status") statusCommands++;
            // Inject the edit after cleanup's inspections, just before removal checks status.
            if (editBeforeRemoval && input.args.includes("--porcelain"))
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            if (beforeGitExecute !== undefined) yield* beforeGitExecute(input);
            const result = yield* git.execute(input);
            if (afterGitExecute !== undefined) yield* afterGitExecute(input);
            return result;
          }),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
        listWorktreePaths: (cwd, options) => {
          worktreeListCalls.push(cwd);
          worktreeListMatchPaths.push(options?.matchPath);
          return git.listWorktreePaths(cwd, options);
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
          Effect.gen(function* () {
            snapshotReads++;
            yield* onSnapshotRead;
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
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() => {
            worktreePathReads++;
            return threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            );
          }),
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
        releaseIfIdle: () => Effect.succeed(false),
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            return sessionLive;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.suspend(() => events),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(PullRequestService.PullRequestService, {
        subscribeMerges: Effect.succeed(Stream.suspend(() => merges)),
        // An unavailable listing keeps the per-branch fallback for fixtures that do not set one.
        list: () =>
          Effect.gen(function* () {
            backgroundVcsProcessFlags.push(yield* VcsProcess.Background);
            pullRequestListCalls += 1;
            yield* Effect.suspend(() => onPullRequestList);
            return (
              pullRequestListResult ?? {
                viewers: {},
                providers: [],
                entries: [],
                errors: [
                  {
                    projectId: ProjectId.make("project-1"),
                    projectTitle: "Project",
                    message: "unavailable",
                  },
                ],
                truncated: false,
                nextCursors: {},
              }
            );
          }),
      } as unknown as PullRequestService.PullRequestService["Service"]),
      Effect.provideService(
        SqlClient.SqlClient,
        sqlOverride ??
          (((strings: TemplateStringsArray) =>
            Effect.sync(() =>
              strings.join("").includes("retained_checkpoint_threads")
                ? []
                : strings.join("").includes('AS "workspacePath"')
                  ? ((workspaceReferenceQueries += 1),
                    workspaceReferencesOwnedByActiveThreads ? workspaceReferences : [])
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
                    : outboxStatus !== null &&
                        strings.join("").includes("orchestration_v2_effect_outbox")
                      ? [{ status: outboxStatus }]
                      : strings.join("").includes("deleted_at IS NOT NULL AS deleted") ||
                          strings.join("").includes('AS "threadId", 0 AS deleted')
                        ? [
                            ...threads.map((thread) => ({ threadId: thread.id, deleted: 0 })),
                            ...deletedThreads.map((thread) => ({
                              threadId: thread.id,
                              deleted: 1,
                            })),
                          ]
                        : strings.join("").includes("deleted_at IS NOT NULL")
                          ? deletedThreads.map((thread) => ({
                              payload_json: JSON.stringify(thread),
                              workspaceRoot: projectRoots[0]!,
                            }))
                          : strings.join("").includes('AS "worktreePath"')
                            ? [
                                ...threads.flatMap((thread) => thread.worktreePath ?? []),
                                ...storedWorktreePaths,
                              ].map((worktreePath) => ({ worktreePath }))
                            : strings.join("").includes("scheduled_tasks")
                              ? scheduledThreadIds.map((threadId) => ({ threadId }))
                              : [],
            )) as unknown as SqlClient.SqlClient),
      ),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (
          input: { branch: string },
          options?: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
        ) =>
          Effect.gen(function* () {
            backgroundVcsProcessFlags.push(yield* VcsProcess.Background);
            branchPullRequestCalls.push({ branch: input.branch, options });
            return branchPullRequests[input.branch] ?? null;
          }),
        commitPullRequest: (
          input: { readonly cwd: string; readonly commit: string },
          options?: Parameters<GitManager.GitManager["Service"]["commitPullRequest"]>[1],
        ) =>
          Effect.sync(() => {
            commitPullRequestCalls.push({ cwd: input.cwd, commit: input.commit, options });
            return (
              Object.values(branchPullRequests).find(
                (pullRequest) => pullRequest.headSha === input.commit,
              ) ?? null
            );
          }),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.sync(() => terminals),
        subscribeMetadata: (
          listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
        ) =>
          Effect.sync(() => {
            terminalListener = listener;
            return () => {
              terminalListener = undefined;
            };
          }).pipe(Effect.tap(() => listener({ type: "snapshot", terminals }))),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: (threadId) => pendingSettleThreadIds.includes(threadId),
        isQueued: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.succeed(false),
        settle: () => Effect.void,
        dequeue: () => Effect.void,
        isPersisted: () => Effect.succeed(false),
      }),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      workspaceRemovals: () => workspaceRemovals,
      workspaceListCalls: () => workspaceListCalls,
      workspaceListInputs: () => [...workspaceListInputs],
      setWorkspaceGroupOverride: (next: typeof workspaceGroupOverride) => {
        workspaceGroupOverride = next;
      },
      beforeWorkspaceRemoval: (effect: Effect.Effect<void>) => {
        beforeWorkspaceRemoval = effect;
      },
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      setTerminals: (next: TerminalSummary[]) =>
        Effect.sync(() => {
          terminals = next;
        }).pipe(
          Effect.andThen(
            Effect.suspend(
              () => terminalListener?.({ type: "snapshot", terminals: next }) ?? Effect.void,
            ),
          ),
        ),
      closeTerminal: (threadId: ThreadId, terminalId: string) =>
        Effect.sync(() => {
          terminals = terminals.filter(
            (terminal) => !(terminal.threadId === threadId && terminal.terminalId === terminalId),
          );
        }).pipe(
          Effect.andThen(
            Effect.suspend(
              () => terminalListener?.({ type: "remove", threadId, terminalId }) ?? Effect.void,
            ),
          ),
        ),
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
      setPullRequest: (next: GitManager.GitBranchPullRequest) => {
        branchPullRequests[next.headRef!] = next;
      },
      moveBranchBeforeDelete: () => {
        moveBranchBeforeDelete = true;
      },
      sessionLiveChecks: () => sessionLiveChecks,
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      branchPullRequestCalls: () => [...branchPullRequestCalls],
      clearBranchPullRequestCalls: () => {
        branchPullRequestCalls.length = 0;
      },
      commitPullRequestCalls: () => [...commitPullRequestCalls],
      clearCommitPullRequestCalls: () => {
        commitPullRequestCalls.length = 0;
      },
      setPullRequestListResult: (next: PullRequestListResult) => {
        pullRequestListResult = next;
      },
      setOnPullRequestList: (hook: Effect.Effect<void>) => {
        onPullRequestList = hook;
      },
      pullRequestListCalls: () => pullRequestListCalls,
      backgroundGitWorkFlags: () => [...backgroundGitWorkFlags],
      clearBackgroundGitWorkFlags: () => {
        backgroundGitWorkFlags.length = 0;
      },
      backgroundVcsProcessFlags: () => [...backgroundVcsProcessFlags],
      clearBackgroundVcsProcessFlags: () => {
        backgroundVcsProcessFlags.length = 0;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setOutboxStatus: (status: string | null) => {
        outboxStatus = status;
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
      setWorkspaceReferences: (references: typeof workspaceReferences) => {
        workspaceReferences = references;
      },
      workspaceReferenceQueries: () => workspaceReferenceQueries,
      setWorkspaceReferencesOwnedByActiveThreads: (owned: boolean) => {
        workspaceReferencesOwnedByActiveThreads = owned;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setBeforeGitExecute: (
        hook: ((input: GitVcsDriver.ExecuteGitInput) => Effect.Effect<void>) | undefined,
      ) => {
        beforeGitExecute = hook;
      },
      setAfterGitExecute: (
        hook: ((input: GitVcsDriver.ExecuteGitInput) => Effect.Effect<void>) | undefined,
      ) => {
        afterGitExecute = hook;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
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
      gitInspections: () => gitInspections,
      remoteListCalls: () => remoteListCalls,
      primaryRemoteCalls: () => primaryRemoteCalls,
      resolveCommitCalls: () => [...resolveCommitCalls],
      integratedBranchChecks: () => integratedBranchChecks,
      branchChangedChecks: () => branchChangedChecks,
      localChangesChecks: () => localChangesChecks,
      worktreeListCalls: () => [...worktreeListCalls],
      worktreeListMatchPaths: () => [...worktreeListMatchPaths],
      fullStatusCalls: () => fullStatusCalls,
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      worktreePathReads: () => worktreePathReads,
      setOnSnapshotRead: (hook: Effect.Effect<void>) => {
        onSnapshotRead = hook;
      },
      fetchCalls: () => fetchCalls,
      activate: (
        domainEvents: Stream.Stream<OrchestrationV2DomainEvent>,
        mergeEvents: Stream.Stream<PullRequestService.PullRequestMergeEvent> = Stream.empty,
      ) => {
        events = domainEvents;
        merges = mergeEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
it.live.each([
  "unchanged",
  "unsettled",
  "merged",
  "settled",
  "inactive",
  "disabled",
  "pending",
  "changed-resource",
  "unmerged-resource",
  "shared-busy",
  "new-activity",
  "renamed",
  "subdirectory",
  "inherited-settlement",
  "pinned-during-check",
  "ancestor-active-during-check",
] as const)("applies automatic cleanup to complete workspace groups: %s", (scenario) =>
  Effect.gen(function* () {
    const policy = {
      ...disabledCleanup,
      worktreeUnchanged: [
        "unchanged",
        "unsettled",
        "pending",
        "changed-resource",
        "unmerged-resource",
        "shared-busy",
        "new-activity",
        "renamed",
        "subdirectory",
      ].includes(scenario),
      worktreeOnMerge: scenario === "merged",
      worktreeSettledAfterDays: [
        "settled",
        "inherited-settlement",
        "pinned-during-check",
        "ancestor-active-during-check",
      ].includes(scenario)
        ? 0
        : null,
      worktreeAfterDays: scenario === "inactive" ? 8 : null,
    };
    const unchangedSettlement =
      policy.worktreeUnchanged && scenario !== "unsettled" ? at(-2 * DAY_MS) : null;
    const fixture = yield* cleanupFixture(policy);
    const second = `${fixture.config.worktreesDir}/second`;
    yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
    const base = workspaceFixture();
    const workspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        checkoutRoot: index === 0 ? fixture.worktree : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        relativeSubpath: scenario === "subdirectory" ? "src" : "",
        sourcePathAtBind: scenario === "subdirectory" ? `${fixture.repo}/src` : fixture.repo,
        executionPath: `${index === 0 ? fixture.worktree : second}${scenario === "subdirectory" ? "/src" : ""}`,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    };
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        workspace,
        settledAt: scenario === "settled" ? at(-2 * DAY_MS) : unchangedSettlement,
        status: scenario === "pending" ? "waiting" : "completed",
      }),
    ]);
    if (scenario === "merged") {
      yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
      const head = yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"]);
      for (const branch of ["feature", "second"])
        fixture.setPullRequest({
          number: 1,
          url: "https://github.com/test/repo/pull/1",
          state: "merged",
          headRef: branch,
          baseRef: "main",
          headSha: head.stdout.trim(),
          title: "Merged",
        } as GitManager.GitBranchPullRequest);
    }
    if (scenario === "changed-resource") {
      yield* fixture.fs.writeFileString(`${second}/tracked.txt`, "keep this edit");
    }
    if (scenario === "renamed") {
      yield* fixture.command(fixture.worktree, ["branch", "-m", "generated-feature"]);
      yield* fixture.command(second, ["branch", "-m", "generated-second"]);
      fixture.setThreads([
        shell({
          branch: "generated-feature",
          worktreePath: fixture.worktree,
          workspace,
          settledAt: unchangedSettlement,
        }),
      ]);
    }
    if (scenario === "subdirectory") {
      for (const directory of [fixture.repo, fixture.worktree, second])
        yield* fixture.fs.makeDirectory(`${directory}/src`);
    }
    if (
      ["inherited-settlement", "pinned-during-check", "ancestor-active-during-check"].includes(
        scenario,
      )
    ) {
      const rootId = ThreadId.make("root");
      const parentId = ThreadId.make("parent");
      const child = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        workspace,
        lineage: {
          rootThreadId: rootId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
      });
      const parent = shell({
        id: parentId,
        lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "subagent" },
      });
      const root = shell({
        id: rootId,
        settledAt: at(-2 * DAY_MS),
        lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
      });
      fixture.setThreads([child, parent, root]);
      if (scenario !== "inherited-settlement")
        fixture.beforeWorkspaceRemoval(
          Effect.sync(() =>
            fixture.setThreads([
              scenario === "pinned-during-check"
                ? { ...child, pinnedAt: at(0), updatedAt: at(0) }
                : child,
              scenario === "ancestor-active-during-check"
                ? { ...parent, status: "running", activeRunId: RunId.make("new-run") }
                : parent,
              root,
            ]),
          ),
        );
    }
    if (scenario === "unmerged-resource") {
      yield* fixture.fs.writeFileString(`${second}/tracked.txt`, "unmerged work");
      yield* fixture.command(second, ["commit", "-am", "unmerged"]);
    }
    if (scenario === "shared-busy") {
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          settledAt: unchangedSettlement,
        }),
        shell({
          id: ThreadId.make("shared"),
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "running",
        }),
      ]);
    }
    if (scenario === "new-activity") {
      fixture.beforeWorkspaceRemoval(
        Effect.sync(() =>
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              workspace,
              latestUserMessageAt: at(0),
            }),
          ]),
        ),
      );
    }
    const report = yield* fixture.service.runNow;
    const expected = [
      "unchanged",
      "merged",
      "settled",
      "inactive",
      "renamed",
      "subdirectory",
      "inherited-settlement",
    ].includes(scenario);
    expect(fixture.workspaceRemovals()).toBe(expected ? 1 : 0);
    if (expected) expect(report.entries.some((entry) => entry.outcome === "removed")).toBe(true);
  }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
);

it.effect("resolves one primary remote for every worktree of a repository per sweep", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture({
      ...disabledCleanup,
      worktreeUnchanged: true,
      worktreeOnDelete: true,
    });
    const second = `${fixture.config.worktreesDir}/second`;
    yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
    yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
    const base = workspaceFixture();
    const workspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        checkoutRoot: index === 0 ? fixture.worktree : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        sourcePathAtBind: fixture.repo,
        executionPath: index === 0 ? fixture.worktree : second,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    };
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        workspace,
        status: "completed",
        settledAt: at(-2 * DAY_MS),
      }),
    ]);
    const report = yield* fixture.service.runNow;
    expect(fixture.workspaceRemovals()).toBe(1);
    expect(report.entries.some((entry) => entry.outcome === "removed")).toBe(true);
    // Both worktrees were checked at HEAD === base (short-circuiting merge-base) and share one primary remote.
    const headChecks = fixture
      .resolveCommitCalls()
      .filter((call) => call.revision === "HEAD")
      .map((call) => call.cwd);
    expect(headChecks).toContain(yield* fixture.fs.realPath(fixture.worktree));
    expect(headChecks).toContain(yield* fixture.fs.realPath(second));
    expect(fixture.integratedBranchChecks()).toBe(0);
    expect(fixture.remoteListCalls()).toBe(1);
    expect(fixture.primaryRemoteCalls()).toBe(1);
  }).pipe(Effect.provide(cleanupTestLayer)),
);

it.effect("keeps a managed workspace while a member's settle script is queued", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture({
      ...disabledCleanup,
      worktreeUnchanged: true,
    });
    const second = `${fixture.config.worktreesDir}/second`;
    yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
    const base = workspaceFixture();
    const workspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        ownership: "managed" as const,
        checkoutRoot: index === 0 ? fixture.worktree : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        sourcePathAtBind: fixture.repo,
        executionPath: index === 0 ? fixture.worktree : second,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    };
    const thread = shell({
      branch: "feature",
      worktreePath: fixture.worktree,
      workspace,
      status: "completed",
      settledAt: at(-2 * DAY_MS),
    });
    fixture.setThreads([thread]);
    fixture.setPendingSettleScripts([thread.id]);
    const report = yield* fixture.service.runNow;
    expect(fixture.workspaceRemovals()).toBe(0);
    expect(report.entries).toContainEqual(
      expect.objectContaining({
        kind: "worktree",
        outcome: "kept",
        reason: "Settle script is queued",
      }),
    );
    expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
  }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
);

it.effect("keeps a workspace checkout that lost its worktree metadata", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeUnchanged: true });
    const second = `${fixture.config.worktreesDir}/second`;
    yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
    // A checkout that git still resolves to the parent repository, but which is not a
    // linked worktree of its own, used to turn `git status` into a `not_a_repository` failure.
    const nested = `${fixture.worktree}/nested`;
    yield* fixture.fs.makeDirectory(nested);
    const base = workspaceFixture();
    const workspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        checkoutRoot: index === 0 ? nested : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        sourcePathAtBind: fixture.repo,
        executionPath: index === 0 ? nested : second,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    };
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: nested,
        workspace,
        status: "completed",
        settledAt: at(-2 * DAY_MS),
      }),
    ]);
    const report = yield* fixture.service.runNow;
    expect(fixture.workspaceRemovals()).toBe(0);
    expect(report.counts.failed).toBe(0);
    expect(report.entries).toContainEqual(
      expect.objectContaining({
        kind: "worktree",
        path: nested,
        outcome: "kept",
        reason: "Worktree metadata is missing; files were retained",
      }),
    );
    expect(yield* fixture.fs.exists(nested)).toBe(true);
  }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
);

it.effect("reports a busy workspace thread without inspecting its worktrees", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture();
    const second = `${fixture.config.worktreesDir}/second`;
    yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
    const base = workspaceFixture();
    const workspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        checkoutRoot: index === 0 ? fixture.worktree : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        sourcePathAtBind: fixture.repo,
        executionPath: index === 0 ? fixture.worktree : second,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    };
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        workspace,
        status: "running",
      }),
    ]);
    const report = yield* fixture.service.runNow;
    expect(report.entries).toContainEqual(
      expect.objectContaining({
        kind: "worktree",
        outcome: "kept",
        path: fixture.worktree,
        threadId: ThreadId.make("thread-1"),
        reason: "Thread is running or has pending work",
      }),
    );
    // Listing would inspect every group with git; a busy thread defers that work.
    expect(fixture.workspaceListCalls()).toBe(0);
    expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
  }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
);

it.effect(
  "passes resolveKeepWhen and skips duplicate local/integration checks when managedWorktrees.list blocks on local changes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeUnchanged: true,
        worktreeKeepWhen: "uncommitted-changes",
      });
      const second = `${fixture.config.worktreesDir}/second`;
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
      const base = workspaceFixture();
      const workspace = {
        ...base,
        projectId: ProjectId.make("project-1"),
        resources: base.resources.map((resource, index) => ({
          ...resource,
          checkoutRoot: index === 0 ? fixture.worktree : second,
        })),
        bindings: base.bindings.map((binding, index) => ({
          ...binding,
          sourcePathAtBind: fixture.repo,
          executionPath: index === 0 ? fixture.worktree : second,
          launchBranch: index === 0 ? "feature" : "second",
        })),
      };
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          status: "completed",
          settledAt: at(-2 * DAY_MS),
        }),
      ]);
      fixture.setWorkspaceGroupOverride({
        status: "blocked",
        reason: "This worktree has local changes or untracked files.",
      });
      const report = yield* fixture.service.runNow;
      expect(fixture.workspaceListInputs()).toHaveLength(1);
      const listInput = fixture.workspaceListInputs()[0]!;
      expect(listInput.skipBlockedInspection).toBe(true);
      expect(listInput.resolveKeepWhen?.(ProjectId.make("project-1"))).toBe("uncommitted-changes");
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          kind: "worktree",
          outcome: "kept",
          reason: "This worktree has local changes or untracked files.",
        }),
      );
      expect(fixture.workspaceRemovals()).toBe(0);
      expect(fixture.localChangesChecks()).toBe(0);
      expect(fixture.integratedBranchChecks()).toBe(0);
      expect(fixture.statusCommands()).toBe(0);
      expect(fixture.branchChangedChecks()).toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
);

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
const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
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
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* (
  sqlOverride?: SqlClient.SqlClient,
  storageCleanup: StorageCleanupSettings = DEFAULT_SERVER_SETTINGS.storageCleanup,
) {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(storageCleanup, {}, sqlOverride ?? sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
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
      workspace?: ReturnType<typeof workspaceFixture>;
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
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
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
        payload_json: JSON.stringify({
          cwd: worktree,
          ...(options.workspace ? { workspace: options.workspace } : {}),
        }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    for (const resource of options.workspace?.resources ?? []) {
      const ref = yield* checkpointRefForScopeOrdinal({
        scopeId: CheckpointScopeId.make(`${scopeId}:resource:${resource.id}`),
        ordinalWithinScope: 0,
      });
      yield* command(resource.checkoutRoot, ["update-ref", ref, "HEAD"]);
    }
    return refs;
  });
  const listRefs = (cwd = repo) =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe("checkpoint ref cleanup", () => {
  it.live.each([false, true])(
    "prunes refs owned by deleted threads after their worktree is removed (multi-repository: %s)",
    (multiRepository) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, repo, worktree, command, addThread, listRefs } =
            yield* checkpointCleanupFixture();
          const fs = yield* FileSystem.FileSystem;
          const secondary = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-secondary-" });
          yield* command(repo, ["clone", "--no-hardlinks", repo, secondary]);
          const workspace = workspaceFixture();
          const resources = workspace.resources.map((resource, index) => ({
            ...resource,
            checkoutRoot: index === 0 ? worktree : secondary,
            identity: { ...resource.identity, commonDir: `${index === 0 ? repo : secondary}/.git` },
          }));
          const deleted = yield* addThread("deleted", {
            deleted: true,
            ...(multiRepository ? { workspace: { ...workspace, resources } } : {}),
          });
          yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
          const active = yield* addThread("active");
          const retained = [
            ...active,
            ...(yield* addThread("archived", { archived: true })),
            legacyCheckpointRef("unknown-owner", 0),
          ];
          const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
          const captureIndexOf = (ref: string) =>
            `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
          for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
            yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
          }
          yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
          yield* command(repo, ["pack-refs", "--all"]);
          yield* command(repo, ["worktree", "remove", worktree]);
          yield* service.runNow;
          expect(yield* listRefs()).toEqual(retained.sort());
          expect(yield* listRefs(secondary)).toEqual([]);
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

  it.live("cleans multi-repository checkpoint rows only after every resource repo finishes", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        let cutOffSecondary = true;
        const secondary = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-multi-secondary-" });
        const nonGitProjectRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "cleanup-multi-root-",
        });
        const { service, sql, repo, worktree, command, listRefs } =
          yield* checkpointCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                git.execute(input).pipe(
                  Effect.map((result) => {
                    if (
                      !cutOffSecondary ||
                      input.operation !== "StorageCleanup.listCheckpointRefs" ||
                      !input.cwd.includes(secondary)
                    ) {
                      return result;
                    }
                    cutOffSecondary = false;
                    return { ...result, stdout: "", stdoutTruncated: true };
                  }),
                ),
            }),
          );
        yield* command(repo, ["clone", "--no-hardlinks", repo, secondary]);
        const workspace = workspaceFixture();
        const resources = workspace.resources.map((resource, index) => ({
          ...resource,
          checkoutRoot: index === 0 ? worktree : secondary,
          identity: {
            ...resource.identity,
            commonDir: `${index === 0 ? repo : secondary}/.git`,
          },
        }));
        const id = "deleted-multi-rows";
        const scopeId = CheckpointScopeId.make(`scope:${id}`);
        const timestamp = DateTime.formatIso(at(0));
        // Project root is not a Git repository, and multi-repository scopes write only `:resource:` refs.
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-multi",
          title: "Multi",
          workspace_root: nonGitProjectRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: id,
          project_id: "project-multi",
          title: id,
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify({ worktreePath: null }),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
          scope_id: scopeId,
          thread_id: id,
          node_id: `node:${id}`,
          kind: "root_run",
          ordinal_within_parent: 0,
          advances_app_run_count: 1,
          created_at: timestamp,
          payload_json: JSON.stringify({
            cwd: `${worktree}/subdir`,
            workspace: { ...workspace, resources },
          }),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
          checkpoint_id: `checkpoint:${id}`,
          thread_id: id,
          scope_id: scopeId,
          node_id: `node:${id}`,
          ordinal_within_scope: 0,
          status: "ready",
          captured_at: timestamp,
          payload_json: "{}",
        })}`;
        for (const resource of resources) {
          const ref = yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(`${scopeId}:resource:${resource.id}`),
            ordinalWithinScope: 0,
          });
          yield* command(resource.checkoutRoot, ["update-ref", ref, "HEAD"]);
        }
        yield* command(repo, ["worktree", "remove", worktree]);

        const remainingScopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
          WHERE scope_id = ${scopeId}
        `;
        const remainingCheckpoints = sql<{ readonly id: string }>`
          SELECT checkpoint_id AS id FROM orchestration_v2_projection_checkpoints
          WHERE scope_id = ${scopeId}
        `;
        // First sweep cleans primary repo but secondary listing is cut off: rows stay until next sweep.
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
        expect(yield* remainingScopes).toHaveLength(1);
        expect(yield* remainingCheckpoints).toHaveLength(1);

        // Second sweep finishes secondary repo and deletes both SQLite rows even without bare scopeId refs.
        yield* service.runNow;
        expect(yield* listRefs(secondary)).toEqual([]);
        expect(yield* remainingScopes).toEqual([]);
        expect(yield* remainingCheckpoints).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("reads only deleted threads that still have a worktree, by index", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
          { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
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
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
        const retained = yield* addThread("active");
        // Each deleted thread has two owned ref prefixes; exceed the targeted query limit.
        for (let index = 0; index < 33; index++) {
          yield* addThread(`deleted-${index}`, { deleted: true });
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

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

describe("post-merge local base synchronization", () => {
  it.effect.each([false, true])(
    "coalesces a merge burst without losing manual completion (queued=%s)",
    (queueManual) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scanning = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        fixture.setOnSnapshotRead(
          Deferred.succeed(scanning, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        );
        const merges = Array.from({ length: 10 }, (_, index) => ({
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: index + 1,
          url: `https://github.com/acme/web/pull/${index + 1}`,
          baseBranch: "main",
          mergedAt: DateTime.formatIso(at(0)),
        }));
        yield* fixture.activate(
          Stream.empty,
          Stream.fromEffect(Deferred.await(scanning)).pipe(
            Stream.flatMap(() => Stream.fromIterable(merges)),
            Stream.ensuring(Deferred.succeed(delivered, undefined)),
          ),
        );
        yield* Deferred.await(delivered);
        const manual = queueManual
          ? yield* fixture.service.runNow.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
        yield* Deferred.succeed(resume, undefined);
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(queueManual ? 3 : 2);
        const report = yield* manual === undefined ? fixture.service.runNow : Fiber.join(manual);
        expect(report.trigger).toBe("manual");
        expect(fixture.snapshotReads()).toBe(3);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    { base: "main", checkout: "root", source: "domain", protection: "none" },
    { base: "master", checkout: "root", source: "merge", protection: "none" },
    { base: "main", checkout: "other", source: "domain", protection: "none" },
    { base: "main", checkout: "none", source: "domain", protection: "none" },
    ...[
      "dirty",
      "untracked",
      "ignored",
      "locked",
      "diverged",
      "ahead",
      "busy",
      "session",
      "foreign",
      "upstream-branch",
      "missing",
      "fetch-failure",
      "queued",
    ].map((protection) => ({ base: "main", checkout: "root", source: "domain", protection })),
    { base: "release", checkout: "root", source: "domain", protection: "non-main" },
  ])(
    "synchronizes $base ($checkout checkout, $source event, $protection) with cleanup disabled",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.disable();
          if (scenario.base !== "main")
            yield* fixture.command(fixture.repo, ["branch", "-m", "main", scenario.base]);
          const remote = yield* fixture.fs.makeTempDirectoryScoped({
            prefix: "post-merge-remote-",
          });
          yield* fixture.command(fixture.repo, ["init", "--bare", remote]);
          const url = "https://github.com/acme/web.git";
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", url]);
          yield* fixture.command(fixture.repo, ["config", `url.${remote}.insteadOf`, url]);
          yield* fixture.command(fixture.repo, ["push", "origin", scenario.base]);
          yield* fixture.command(fixture.repo, [
            "config",
            `branch.${scenario.base}.remote`,
            "origin",
          ]);
          yield* fixture.command(fixture.repo, [
            "config",
            `branch.${scenario.base}.merge`,
            `refs/heads/${scenario.base}`,
          ]);
          if (scenario.checkout !== "root")
            yield* fixture.command(fixture.repo, ["switch", "-c", "working"]);
          const checkout =
            scenario.checkout === "other" ? `${fixture.config.worktreesDir}/base` : fixture.repo;
          if (scenario.checkout === "other")
            yield* fixture.command(fixture.repo, ["worktree", "add", checkout, scenario.base]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "remote merge\n");
          if (scenario.protection === "ignored") {
            yield* fixture.fs.writeFileString(`${fixture.worktree}/.env`, "remote tracked file\n");
            yield* fixture.command(fixture.worktree, ["add", "-f", ".env"]);
          }
          yield* fixture.command(fixture.worktree, ["commit", "-am", "remote merge"]);
          const merged = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.worktree, [
            "push",
            "origin",
            `feature:refs/heads/${scenario.base}`,
          ]);
          if (scenario.protection === "dirty")
            yield* fixture.fs.writeFileString(`${checkout}/tracked.txt`, "keep local edit\n");
          if (scenario.protection === "untracked")
            yield* fixture.fs.writeFileString(`${checkout}/local.txt`, "keep local file\n");
          if (scenario.protection === "ignored")
            yield* fixture.fs.writeFileString(`${checkout}/.env`, "keep ignored file\n");
          if (scenario.protection === "locked") {
            yield* fixture.command(fixture.repo, ["switch", "-c", "working"]);
            const locked = `${fixture.config.worktreesDir}/locked-base`;
            yield* fixture.command(fixture.repo, ["worktree", "add", locked, scenario.base]);
            yield* fixture.command(fixture.repo, ["worktree", "lock", locked]);
          }
          if (scenario.protection === "ahead")
            yield* fixture.command(fixture.repo, ["merge", "--ff-only", "feature"]);
          if (scenario.protection === "diverged" || scenario.protection === "ahead") {
            yield* fixture.fs.writeFileString(`${checkout}/tracked.txt`, "keep local commit\n");
            yield* fixture.command(checkout, ["commit", "-am", "local commit"]);
          }
          if (scenario.protection === "busy")
            fixture.setThreads([
              shell({
                branch: scenario.base,
                worktreePath: null,
                status: "running",
                activeRunId: RunId.make("active"),
              }),
            ]);
          if (scenario.protection === "session") fixture.setOpenSessionCwd(checkout);
          if (scenario.protection === "upstream-branch")
            yield* fixture.command(fixture.repo, [
              "config",
              `branch.${scenario.base}.merge`,
              "refs/heads/release",
            ]);
          if (scenario.protection === "fetch-failure") {
            yield* fixture.command(fixture.repo, ["config", "--unset", `url.${remote}.insteadOf`]);
            yield* fixture.command(fixture.repo, [
              "config",
              `url.${remote}/missing.insteadOf`,
              url,
            ]);
          }
          const localBefore = (yield* fixture.command(fixture.repo, [
            "rev-parse",
            scenario.base,
          ])).stdout.trim();
          if (scenario.protection === "missing") {
            yield* fixture.command(fixture.repo, ["switch", "-c", "working"]);
            yield* fixture.command(fixture.repo, ["branch", "-D", scenario.base]);
          }
          const delivered = yield* Deferred.make<void>();
          const merge = {
            projectId: ProjectId.make("project-1"),
            repository: "acme/web",
            number: 1,
            url:
              scenario.protection === "foreign"
                ? "https://github.com/other/web/pull/1"
                : "https://github.com/acme/web/pull/1",
            baseBranch: scenario.base,
            mergedAt: DateTime.formatIso(at(0)),
          };
          const domain: OrchestrationV2DomainEvent = {
            id: EventId.make("merged"),
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            type: "thread.pull-request-link-updated",
            payload: {
              host: "github.com",
              repository: "acme/web",
              number: 1,
              url: merge.url,
              source: "manual",
              linkedAt: merge.mergedAt,
              stack: null,
              snapshot: {
                state: scenario.protection === "queued" ? "open" : "merged",
                title: "Merged",
                headBranch: "feature",
                baseBranch: scenario.base,
                isDraft: false,
                updatedAt: merge.mergedAt,
                syncedAt: merge.mergedAt,
                mergedAt: merge.mergedAt,
              },
            },
          };
          const acknowledge = Stream.ensuring(Deferred.succeed(delivered, undefined));
          yield* fixture.activate(
            scenario.source === "domain"
              ? Stream.make(domain, domain).pipe(acknowledge)
              : Stream.empty,
            scenario.source === "merge" ? Stream.make(merge).pipe(acknowledge) : Stream.empty,
          );
          yield* Deferred.await(delivered);
          yield* fixture.service.drain;
          if (scenario.protection === "missing")
            expect(
              (yield* fixture.command(fixture.repo, [
                "branch",
                "--list",
                scenario.base,
              ])).stdout.trim(),
            ).toBe("");
          else
            expect(
              (yield* fixture.command(fixture.repo, ["rev-parse", scenario.base])).stdout.trim(),
            ).toBe(scenario.protection === "none" ? merged : localBefore);
          if (scenario.checkout !== "none" && scenario.protection === "none")
            expect(yield* fixture.fs.readFileString(`${checkout}/tracked.txt`)).toBe(
              "remote merge\n",
            );
          if (scenario.checkout !== "root")
            expect(
              (yield* fixture.command(fixture.repo, ["branch", "--show-current"])).stdout.trim(),
            ).toBe("working");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          if (scenario.protection === "dirty")
            expect(yield* fixture.fs.readFileString(`${checkout}/tracked.txt`)).toBe(
              "keep local edit\n",
            );
          if (scenario.protection === "untracked")
            expect(yield* fixture.fs.readFileString(`${checkout}/local.txt`)).toBe(
              "keep local file\n",
            );
          if (scenario.protection === "ignored")
            expect(yield* fixture.fs.readFileString(`${checkout}/.env`)).toBe(
              "keep ignored file\n",
            );
          if (scenario.protection === "diverged" || scenario.protection === "ahead")
            expect(yield* fixture.fs.readFileString(`${checkout}/tracked.txt`)).toBe(
              "keep local commit\n",
            );
          if (scenario.protection === "none") expect(fixture.fetchCalls()).toBe(1);
          if (scenario.protection === "locked")
            yield* fixture.command(fixture.repo, [
              "worktree",
              "unlock",
              `${fixture.config.worktreesDir}/locked-base`,
            ]);
        }),
      ),
  );
});

describe("merged local branch cleanup", () => {
  it.live.each(["active", "archived", "deleted", "unrelated", "missing"] as const)(
    "protects only active workspace references in SQLite (%s)",
    (owner) =>
      runCleanupTest(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          let workspaceReferencesQuery = "";
          const fixture = yield* cleanupFixture(
            undefined,
            {},
            new Proxy(sql, {
              apply(target, thisArg, args) {
                const text = args[0].join("");
                if (
                  text.includes("FROM orchestration_v2_projection_workspace_revisions w") &&
                  text.includes('AS "workspacePath"')
                )
                  workspaceReferencesQuery = text;
                return Reflect.apply(target, thisArg, args);
              },
            }),
          );
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          fixture.setThreads([]);
          yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
          const timestamp = DateTime.formatIso(at(0));
          for (const id of ["owner", "without-workspace", "malformed"]) {
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: id,
              project_id: "project-1",
              title: id,
              default_provider: "codex",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: timestamp,
              updated_at: timestamp,
              archived_at: owner === "archived" ? timestamp : null,
              deleted_at: owner === "deleted" ? timestamp : null,
              payload_json:
                id === "malformed"
                  ? "{not-json"
                  : JSON.stringify(
                      id === "without-workspace" || owner === "missing"
                        ? {}
                        : { workspace: { id: owner === "unrelated" ? "other" : "workspace" } },
                    ),
            })}`;
          }
          const payload = JSON.stringify({
            id: "workspace",
            resources: [
              {
                id: "repository",
                checkoutRoot: `${fixture.repo}/old-checkout`,
                identity: { commonDir: `${fixture.repo}/.git` },
              },
            ],
            bindings: [{ resourceId: "repository", launchBranch: "feature" }],
          });
          yield* sql`INSERT INTO orchestration_v2_projection_workspace_revisions VALUES ('workspace', ${payload})`;
          yield* sql`INSERT INTO orchestration_v2_projection_workspace_revisions VALUES ('historical', '{not-json')`;
          const report = yield* fixture.service.runNow;
          expect(report.counts.failed).toBe(0);
          const branch = (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"]))
            .stdout;
          if (owner === "active") {
            expect(branch).toContain("feature");
            expect(report.entries).toContainEqual(
              expect.objectContaining({
                kind: "branch",
                outcome: "kept",
                reason: "Branch is retained by a multi-repository workspace",
              }),
            );
            expect(workspaceReferencesQuery).not.toBe("");
            const plan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${workspaceReferencesQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            const workspaceRevisionsPlan = plan.split("\nRIGHT\n")[0] ?? "";
            expect(workspaceRevisionsPlan).toContain(
              "SEARCH w USING INDEX sqlite_autoindex_orchestration_v2_projection_workspace_revisions_1 (revision_id=?)",
            );
            expect(workspaceRevisionsPlan).not.toMatch(/\bSCAN w\b/);
          } else expect(branch).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.effect("skips remote inspection when there are no candidate branches", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        fixture.setThreads([]);
        yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
        yield* fixture.command(fixture.repo, ["branch", "-d", "feature"]);
        yield* fixture.command(fixture.repo, [
          "remote",
          "add",
          "origin",
          `${fixture.repo}/missing`,
        ]);

        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(fixture.fetchCalls()).toBe(0);
        yield* fixture.command(fixture.repo, ["branch", "new-candidate"]);
        expect((yield* fixture.service.runNow).counts.failed).toBe(1);
      }),
    ),
  );

  it.effect("reads workspace references once for many protected merged branches", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        fixture.setThreads([]);
        for (const name of ["one", "two", "three"]) {
          const worktree = `${fixture.config.worktreesDir}/${name}`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", name, worktree]);
          yield* fixture.fs.writeFileString(`${worktree}/local.txt`, "local work\n");
          yield* fixture.command(fixture.repo, ["merge", "--no-ff", name, "-m", `merge ${name}`]);
        }

        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(fixture.workspaceReferenceQueries()).toBe(1);
        for (const name of ["one", "two", "three"])
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", name])).stdout,
          ).toContain(name);
      }),
    ),
  );

  it.effect(
    "skips thread snapshot reads when no merged branches exist and caches one read during protection",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture(disabledCleanup, {
            autoDeleteMergedBranches: true,
          });
          yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "unmerged work\n");
          yield* fixture.command(fixture.worktree, ["add", "."]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "feature work"]);

          const unmergedReport = yield* fixture.service.runNow;
          expect(unmergedReport.counts.failed).toBe(0);
          expect(fixture.snapshotReads()).toBe(0);

          yield* fixture.command(fixture.repo, [
            "merge",
            "--no-ff",
            "feature",
            "-m",
            "merge feature",
          ]);
          yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
          yield* fixture.command(fixture.repo, ["branch", "merged-unused"]);
          fixture.setThreads([shell({ branch: "feature", status: "running" })]);

          const mergedReport = yield* fixture.service.runNow;
          expect(mergedReport.counts.failed).toBe(0);
          expect(fixture.snapshotReads()).toBe(1);
          expect(fixture.worktreePathReads()).toBe(0);
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
          ).toContain("feature");
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "merged-unused"])).stdout,
          ).toBe("");
          expect(mergedReport.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "kept",
              path: "feature",
              reason: "Thread is running or has pending work",
            }),
          );
          expect(mergedReport.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "removed",
              path: "merged-unused",
            }),
          );
        }),
      ),
  );

  it.effect(
    "keeps deterministic repository order and one workspace reference query across concurrent repos",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          fixture.setThreads([]);
          const repo1 = fixture.repo;
          const worktree1 = `${fixture.config.worktreesDir}/merged-a-wt`;
          yield* fixture.command(repo1, ["worktree", "add", "-b", "merged-a", worktree1]);
          yield* fixture.fs.writeFileString(`${worktree1}/local.txt`, "local work\n");

          const repo2 = yield* fixture.fs.realPath(
            yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-two-" }),
          );
          yield* fixture.command(repo2, ["init", "-b", "main"]);
          yield* fixture.command(repo2, ["config", "user.email", "cleanup@example.test"]);
          yield* fixture.command(repo2, ["config", "user.name", "Cleanup test"]);
          yield* fixture.fs.writeFileString(`${repo2}/tracked.txt`, "original\n");
          yield* fixture.command(repo2, ["add", "."]);
          yield* fixture.command(repo2, ["commit", "-m", "initial"]);
          const worktree2 = `${fixture.config.worktreesDir}/merged-b-wt`;
          yield* fixture.command(repo2, ["worktree", "add", "-b", "merged-b", worktree2]);
          yield* fixture.fs.writeFileString(`${worktree2}/local.txt`, "local work\n");
          fixture.setProjectRoots([repo1, repo2]);

          const repo1InspectionStarted = yield* Deferred.make<void>();
          const releaseRepo1Inspection = yield* Deferred.make<void>();
          const repo2BranchKept = yield* Deferred.make<void>();
          fixture.setBeforeGitExecute((input) =>
            input.cwd === repo1 && input.operation === "StorageCleanup.readLocalBranches"
              ? Deferred.succeed(repo1InspectionStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRepo1Inspection)),
                )
              : Effect.void,
          );
          fixture.setAfterGitExecute((input) =>
            input.cwd === worktree2 && input.operation === "StorageCleanup.localChanges"
              ? Deferred.succeed(repo2BranchKept, undefined)
              : Effect.void,
          );

          const running = yield* fixture.service.runNow.pipe(Effect.forkChild());
          yield* Deferred.await(repo1InspectionStarted);
          yield* Deferred.await(repo2BranchKept);
          yield* Deferred.succeed(releaseRepo1Inspection, undefined);
          const report = yield* Fiber.join(running);

          expect(report.counts.failed).toBe(0);
          expect(
            report.entries
              .filter(
                (entry) =>
                  entry.kind === "branch" &&
                  (entry.path === "merged-a" || entry.path === "merged-b"),
              )
              .map((entry) => [entry.path, entry.projectPath, entry.outcome]),
          ).toEqual([
            ["merged-a", repo1, "kept"],
            ["merged-b", repo2, "kept"],
          ]);
          expect(fixture.workspaceReferenceQueries()).toBe(1);
        }),
      ),
  );

  it.effect.each([
    { base: "main", orphan: false },
    { base: "master", orphan: false },
    { base: "main", orphan: true },
  ])("removes merged worktrees and branches targeting $base (orphan=$orphan)", ({ base, orphan }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        if (base === "master")
          yield* fixture.command(fixture.repo, ["branch", "-m", "main", "master"]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "merged work\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "feature work"]);
        yield* fixture.command(fixture.repo, [
          "merge",
          "--no-ff",
          "feature",
          "-m",
          "merge feature",
        ]);
        if (orphan) {
          fixture.setThreads([]);
          yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        }
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const report = yield* fixture.service.runNow.pipe(Effect.withTracer(tracer));
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect((yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout).toBe(
          "",
        );
        expect((yield* fixture.command(fixture.repo, ["branch", "--list", base])).stdout).toContain(
          base,
        );
        expect(report.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: "branch", outcome: "removed" })]),
        );
        expect((yield* fixture.service.runNow).counts.failed).toBe(0);
        expect(
          spans.filter(
            (span) =>
              span.name === "resolveCommit" &&
              span.status._tag === "Ended" &&
              Exit.isFailure(span.status.exit),
          ),
        ).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    "disabled",
    "dirty",
    "untracked",
    "busy",
    "unmerged",
    "qualified-local-main",
    "qualified-local-remote-main",
    "locked",
    "session",
    "shared",
    "project",
    "project-disabled",
    "project-cleanup-off",
    "machine-cleanup-off",
    "new-orphan",
    "zero-commit",
    "zero-commit-base-advanced",
    "workspace-checkout",
    "workspace-branch",
    "outside",
    "metadata-missing",
    "ordinary",
  ])("keeps %s worktrees and their branch", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        if (scenario !== "disabled") fixture.setSettings({ autoDeleteMergedBranches: true });
        if (scenario === "locked" || scenario === "ordinary")
          fixture.setSettings({
            storageCleanup: { ...disabledCleanup, worktreeOnMerge: true },
          });
        let retainedPath = fixture.worktree;
        if (scenario === "outside") {
          retainedPath = `${fixture.repo}/external`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "move",
            fixture.worktree,
            retainedPath,
          ]);
          fixture.setThreads([shell({ branch: "feature", worktreePath: retainedPath })]);
        }
        if (scenario === "ordinary") {
          retainedPath = `${fixture.repo}/notes`;
          yield* fixture.fs.makeDirectory(retainedPath);
          fixture.setThreads([shell({ branch: null, worktreePath: retainedPath })]);
        }
        if (scenario === "metadata-missing")
          yield* fixture.fs.rename(`${fixture.worktree}/.git`, `${fixture.worktree}/.git.saved`);
        if (scenario === "zero-commit" || scenario === "zero-commit-base-advanced") {
          const base = (yield* fixture.command(fixture.repo, ["rev-parse", "main"])).stdout.trim();
          yield* fixture.command(fixture.repo, [
            "config",
            "branch.feature.t3-worktree-start-sha",
            base,
          ]);
          // The branch head stays at its start commit while the base moves on.
          if (scenario === "zero-commit-base-advanced")
            yield* fixture.command(fixture.repo, ["commit", "--allow-empty", "-m", "advance"]);
        }
        if (scenario === "dirty")
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edits\n");
        if (scenario === "untracked")
          yield* fixture.fs.writeFileString(`${fixture.worktree}/local.txt`, "local work\n");
        if (
          scenario === "unmerged" ||
          scenario === "qualified-local-main" ||
          scenario === "qualified-local-remote-main"
        ) {
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "unmerged\n");
          yield* fixture.command(fixture.worktree, ["commit", "-am", "unmerged commit"]);
          if (scenario !== "unmerged")
            yield* fixture.command(fixture.repo, [
              "branch",
              scenario === "qualified-local-main" ? "refs/heads/main" : "refs/remotes/origin/main",
              "feature",
            ]);
        }
        if (scenario === "busy")
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "running",
              activeRunId: RunId.make("run-active"),
            }),
          ]);
        if (scenario === "locked")
          yield* fixture.command(fixture.repo, ["worktree", "lock", fixture.worktree]);
        if (scenario === "session") fixture.setOpenSessionCwd(fixture.worktree);
        if (scenario === "new-orphan") fixture.setThreads([]);
        if (scenario === "workspace-checkout" || scenario === "workspace-branch") {
          fixture.setThreads([]);
          yield* fixture.fs.utimes(fixture.worktree, 1, 1);
          fixture.setWorkspaceReferences([
            {
              workspacePath: null,
              commonDir: null,
              branch: null,
            },
            {
              workspacePath: `${fixture.repo}/unrelated-task`,
              commonDir: null,
              branch: null,
            },
            {
              workspacePath:
                scenario === "workspace-checkout" ? fixture.worktree : `${fixture.repo}/old-task`,
              commonDir: `${fixture.repo}/.git`,
              branch: scenario === "workspace-branch" ? "feature" : null,
            },
          ]);
        }
        if (scenario === "shared")
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("independent"),
              branch: "feature",
              worktreePath: fixture.worktree,
            }),
          ]);
        if (scenario === "project") fixture.setProjectRoots([fixture.repo, fixture.worktree]);
        if (scenario === "project-disabled")
          fixture.setSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: { autoDeleteMergedBranches: false },
            },
          });
        if (scenario === "project-cleanup-off")
          fixture.setSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: { worktreeCleanup: { mode: "off" } },
            },
          });
        if (scenario === "machine-cleanup-off")
          fixture.setSettings({ worktreeCleanup: { mode: "off" } });
        const report = yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(retainedPath)).toBe(true);
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
        ).toContain("feature");
        if (scenario === "metadata-missing" || scenario === "locked")
          expect(report.counts.failed).toBe(0);
        if (scenario === "ordinary")
          expect(report.entries.some((entry) => entry.path === retainedPath)).toBe(false);
        if (scenario === "workspace-checkout") {
          expect(report.counts.failed).toBe(0);
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "kept",
              reason: "Worktree belongs to a multi-repository workspace",
            }),
          );
        }
        if (scenario === "workspace-branch") {
          expect(report.counts.failed).toBe(0);
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "kept",
              reason: "Branch is retained by a multi-repository workspace",
            }),
          );
        }
        if (scenario === "zero-commit" || scenario === "zero-commit-base-advanced") {
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "kept",
              reason: "Branch has no commits of its own",
            }),
          );
        }
        if (scenario === "locked") {
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "kept",
              reason: "Worktree is locked",
            }),
          );
          yield* fixture.command(fixture.repo, ["worktree", "unlock", fixture.worktree]);
        }
      }),
    ),
  );

  it.effect("removes a zero-commit branch once its thread is archived", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        const base = (yield* fixture.command(fixture.repo, ["rev-parse", "main"])).stdout.trim();
        yield* fixture.command(fixture.repo, [
          "config",
          "branch.feature.t3-worktree-start-sha",
          base,
        ]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);

        yield* fixture.service.runNow;

        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect((yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout).toBe(
          "",
        );
      }),
    ),
  );

  it.effect("removes a merged branch whose checkout is already gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "merged work\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "feature work"]);
        yield* fixture.command(fixture.repo, [
          "merge",
          "--no-ff",
          "feature",
          "-m",
          "merge feature",
        ]);
        fixture.setThreads([]);
        yield* fixture.fs.remove(fixture.worktree, { recursive: true });

        const report = yield* fixture.service.runNow;

        expect((yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout).toBe(
          "",
        );
        expect(report.entries).toContainEqual(
          expect.objectContaining({ kind: "branch", outcome: "removed", path: "feature" }),
        );
      }),
    ),
  );

  it.effect("keeps a merged branch whose checkout is gone while a thread still uses it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "merged work\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "feature work"]);
        yield* fixture.command(fixture.repo, [
          "merge",
          "--no-ff",
          "feature",
          "-m",
          "merge feature",
        ]);
        yield* fixture.fs.remove(fixture.worktree, { recursive: true });

        const report = yield* fixture.service.runNow;

        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
        ).toContain("feature");
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "branch",
            outcome: "kept",
            reason: "Worktree path is missing",
          }),
        );
      }),
    ),
  );

  it.effect("removes a merged branch retained only by an archived workspace", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "merged work\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "feature work"]);
        yield* fixture.command(fixture.repo, [
          "merge",
          "--no-ff",
          "feature",
          "-m",
          "merge feature",
        ]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        fixture.setWorkspaceReferences([
          {
            workspacePath: fixture.worktree,
            commonDir: `${fixture.repo}/.git`,
            branch: "feature",
          },
        ]);
        // The real query drops references owned only by archived or deleted threads.
        fixture.setWorkspaceReferencesOwnedByActiveThreads(false);

        yield* fixture.service.runNow;

        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect((yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout).toBe(
          "",
        );
      }),
    ),
  );

  it.effect.each(["exact", "later-commit", "other-base"])(
    "uses exact squash-merge evidence: %s",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          // A merged pull request implies the branch was pushed, so give the repo a remote;
          // cleanup now skips pull request lookups entirely for remote-less repositories.
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "squashed work\n");
          yield* fixture.command(fixture.worktree, ["add", "."]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "feature"]);
          const head = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.repo, ["merge", "--squash", "feature"]);
          yield* fixture.command(fixture.repo, ["commit", "-m", "squash merge"]);
          fixture.setPullRequest({
            number: 1,
            title: "Feature",
            url: "https://example.test/pull/1",
            headRef: "feature",
            baseRef: scenario === "other-base" ? "release" : "main",
            headSha: head,
            state: "merged",
            repositoryKey: null,
            updatedAt: null,
          });
          if (scenario === "later-commit")
            yield* fixture.command(fixture.worktree, [
              "commit",
              "--allow-empty",
              "-m",
              "later work",
            ]);
          yield* fixture.service.runNow;
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(scenario !== "exact");
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout.includes(
              "feature",
            ),
          ).toBe(scenario !== "exact");
        }),
      ),
  );

  it.effect.each(["available", "unreachable", "remote-only"])(
    "refreshes merge evidence from an %s remote",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* fixture.command(remote, ["init", "--bare"]);
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
          yield* fixture.command(fixture.repo, ["push", "-u", "origin", "main"]);
          if (scenario === "remote-only")
            yield* fixture.command(fixture.repo, ["branch", "-m", "main", "develop"]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "remote merge\n");
          yield* fixture.command(fixture.worktree, ["add", "."]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "feature"]);
          yield* fixture.command(fixture.repo, ["push", "origin", "feature"]);
          const head = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.repo, [
            "--git-dir",
            remote,
            "update-ref",
            "refs/heads/main",
            head,
          ]);
          if (scenario === "unreachable") {
            yield* fixture.command(fixture.repo, ["fetch", "origin"]);
            yield* fixture.command(fixture.repo, [
              "remote",
              "set-url",
              "origin",
              `${remote}/missing`,
            ]);
          }
          yield* fixture.service.runNow;
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(scenario === "unreachable");
          expect(
            (yield* fixture.command(fixture.repo, [
              "--git-dir",
              remote,
              "show-ref",
              "--verify",
              "refs/heads/feature",
            ])).stdout,
          ).toContain(head);
        }),
      ),
  );

  it.effect("preserves a branch moved during compare-and-delete", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["worktree", "remove", fixture.worktree]);
        // Nothing uses the checkout any more; its branch is what the sweep should now delete.
        fixture.setThreads([]);
        const before = (yield* fixture.command(fixture.repo, ["rev-parse", "feature"])).stdout;
        fixture.moveBranchBeforeDelete();
        const report = yield* fixture.service.runNow;
        expect((yield* fixture.command(fixture.repo, ["rev-parse", "feature"])).stdout).not.toBe(
          before,
        );
        expect(report.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "branch", path: "feature", outcome: "failed" }),
          ]),
        );
      }),
    ),
  );

  it.effect("removes merged branches without worktrees while keeping checked-out branches", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["branch", "merged-local"]);
        yield* fixture.command(fixture.repo, ["checkout", "-b", "current-local"]);
        yield* fixture.service.runNow;
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "merged-local"])).stdout,
        ).toBe("");
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "current-local"])).stdout,
        ).toContain("current-local");
      }),
    ),
  );

  it.effect("skips missing and non-directory project roots when cleaning merged branches", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        const tempParent = yield* fixture.fs.makeTempDirectoryScoped({
          prefix: "cleanup-project-roots-",
        });
        const missingRoot = `${tempParent}/deleted-project`;
        const fileRoot = `${tempParent}/regular-file`;
        yield* fixture.fs.writeFileString(fileRoot, "not a directory\n");
        yield* fixture.command(fixture.repo, ["branch", "merged-local"]);
        fixture.setProjectRoots([missingRoot, fileRoot, fixture.repo]);
        const inspectedRoots: string[] = [];
        fixture.setBeforeGitExecute((input) =>
          Effect.sync(() => {
            if (input.operation === "StorageCleanup.inspectRepository") {
              inspectedRoots.push(input.cwd);
            }
          }),
        );

        const report = yield* fixture.service.runNow;

        expect(report.counts.failed).toBe(0);
        expect(report.entries.filter((entry) => entry.outcome === "failed")).toEqual([]);
        expect(inspectedRoots).toEqual([fixture.repo]);
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "merged-local"])).stdout,
        ).toBe("");
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "branch",
            outcome: "removed",
            path: "merged-local",
            projectPath: fixture.repo,
          }),
        );
      }),
    ),
  );

  it.effect(
    "combines repository inspection, skips non-git and bare roots, and reuses local main SHA",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          const tempParent = yield* fixture.fs.makeTempDirectoryScoped({
            prefix: "cleanup-branch-probe-",
          });
          const nonGitDir = `${tempParent}/non-git`;
          const bareRepo = `${tempParent}/bare.git`;
          yield* fixture.fs.makeDirectory(nonGitDir, { recursive: true });
          yield* fixture.fs.makeDirectory(bareRepo, { recursive: true });
          yield* fixture.command(bareRepo, ["init", "--bare", "-b", "main"]);
          yield* fixture.command(fixture.repo, ["branch", "merged-local"]);
          fixture.setProjectRoots([nonGitDir, bareRepo, fixture.repo]);
          const gitOperations: Array<{ readonly operation: string; readonly cwd: string }> = [];
          fixture.setBeforeGitExecute((input) =>
            Effect.sync(() => {
              gitOperations.push({ operation: input.operation, cwd: input.cwd });
            }),
          );

          const report = yield* fixture.service.runNow;

          expect(report.counts.failed).toBe(0);
          expect(
            gitOperations.some((entry) => entry.operation === "StorageCleanup.repository"),
          ).toBe(false);
          const inspectedRoots = gitOperations
            .filter((entry) => entry.operation === "StorageCleanup.inspectRepository")
            .map((entry) => entry.cwd);
          expect(inspectedRoots).toHaveLength(3);
          expect(inspectedRoots).toEqual(
            expect.arrayContaining([nonGitDir, bareRepo, fixture.repo]),
          );
          expect(
            fixture
              .resolveCommitCalls()
              .some((call) => call.cwd === fixture.repo && call.revision === "refs/heads/main"),
          ).toBe(false);
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "merged-local"])).stdout,
          ).toBe("");
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              kind: "branch",
              outcome: "removed",
              path: "merged-local",
              projectPath: fixture.repo,
            }),
          );
          expect(
            report.entries.some(
              (entry) => entry.projectPath === nonGitDir || entry.projectPath === bareRepo,
            ),
          ).toBe(false);
        }),
      ),
  );

  it.effect(
    "skips remote tracking branch fetch when local tracking ref already matches remote",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.disable();
          fixture.setSettings({ autoDeleteMergedBranches: true });
          const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* fixture.command(remote, ["init", "--bare", "-b", "main"]);
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
          yield* fixture.command(fixture.repo, ["push", "-u", "origin", "main"]);
          yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "remote merge\n");
          yield* fixture.command(fixture.worktree, ["add", "."]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "feature"]);
          yield* fixture.command(fixture.repo, ["push", "origin", "feature"]);

          const first = yield* fixture.service.runNow;
          expect(first.counts.failed).toBe(0);
          expect(fixture.fetchCalls()).toBe(0);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
          ).toContain("feature");

          const head = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "HEAD",
          ])).stdout.trim();
          yield* fixture.command(fixture.repo, [
            "--git-dir",
            remote,
            "update-ref",
            "refs/heads/main",
            head,
          ]);

          const second = yield* fixture.service.runNow;
          expect(second.counts.failed).toBe(0);
          expect(fixture.fetchCalls()).toBe(1);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
          expect(
            (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
          ).toBe("");
        }),
      ),
  );

  it.effect(
    "reuses default remote tracking ref refreshes across merged-branch and worktree cleanup within one sweep",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture(
            { ...disabledCleanup, worktreeOnMerge: true, worktreeUnchanged: true },
            { autoDeleteMergedBranches: true },
          );
          const remote = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* fixture.command(remote, ["init", "--bare", "-b", "main"]);
          yield* fixture.command(fixture.repo, ["remote", "add", "origin", remote]);
          yield* fixture.command(fixture.repo, ["push", "-u", "origin", "main"]);

          const projectTwo = yield* fixture.fs.realPath(
            yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-project-two-" }),
          );
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "project-two-root",
            projectTwo,
          ]);
          const worktreeTwo = `${fixture.config.worktreesDir}/feature-two`;
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "feature-two",
            worktreeTwo,
          ]);

          for (const [index, worktreePath] of [fixture.worktree, worktreeTwo].entries()) {
            yield* fixture.fs.writeFileString(
              `${worktreePath}/unmerged-${index}.txt`,
              "unmerged\n",
            );
            yield* fixture.command(worktreePath, ["add", "."]);
            yield* fixture.command(worktreePath, ["commit", "-m", `unmerged ${index}`]);
          }

          fixture.setProjectRoots([fixture.repo, projectTwo]);
          fixture.setThreads([
            shell({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              branch: "feature",
              worktreePath: fixture.worktree,
              settledAt: at(-2 * DAY_MS),
            }),
            shell({
              id: ThreadId.make("thread-2"),
              projectId: ProjectId.make("project-2"),
              branch: "feature-two",
              worktreePath: worktreeTwo,
              settledAt: at(-2 * DAY_MS),
            }),
          ]);

          const first = yield* fixture.service.runNow;
          expect(first.counts.failed).toBe(0);
          expect(fixture.integratedBranchChecks()).toBe(2);
          expect(fixture.fetchCalls()).toBe(0);

          const advanceRemoteMain = (message: string) =>
            Effect.gen(function* () {
              const commit = (yield* fixture.command(fixture.repo, [
                "--git-dir",
                remote,
                "-c",
                "user.name=Cleanup test",
                "-c",
                "user.email=cleanup@example.test",
                "commit-tree",
                "refs/heads/main^{tree}",
                "-p",
                "refs/heads/main",
                "-m",
                message,
              ])).stdout.trim();
              yield* fixture.command(fixture.repo, [
                "--git-dir",
                remote,
                "update-ref",
                "refs/heads/main",
                commit,
              ]);
            });

          yield* advanceRemoteMain("remote advance 1");
          const second = yield* fixture.service.runNow;
          expect(second.counts.failed).toBe(0);
          expect(fixture.integratedBranchChecks()).toBe(4);
          expect(fixture.fetchCalls()).toBe(1);

          yield* advanceRemoteMain("remote advance 2");
          const third = yield* fixture.service.runNow;
          expect(third.counts.failed).toBe(0);
          expect(fixture.integratedBranchChecks()).toBe(6);
          expect(fixture.fetchCalls()).toBe(2);
        }),
      ),
  );
});

it.live("removes a worktree whose ignored folder holds a gitfile pointing nowhere", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
      yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: ../.git/modules/x\n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry?.reason).not.toBe("Contains a nested Git repository");
      expect(entry).toMatchObject({ outcome: "removed" });
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

it.live("keeps a worktree whose gitfile target exists only with its trailing space", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree } = yield* cleanupFixture();
      yield* fs.makeDirectory(`${worktree}/dist/suite/git `, { recursive: true });
      yield* fs.writeFileString(`${worktree}/dist/suite/.git`, "gitdir: git \n");
      const [entry] = (yield* service.runNow).entries;
      expect(entry).toMatchObject({ outcome: "kept", reason: "Contains a nested Git repository" });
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

it.live("inspects a pnpm store excluded from reclaimed bytes for nested repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
      const nested = `${worktree}/node_modules/.pnpm/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      yield* fs.writeFileString(
        `${worktree}/node_modules/.modules.yaml`,
        JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
      );
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live("keeps an ignored repository inside a registered submodule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, submodule, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const nested = `${submodule}/dist/nested`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, nested]);
      yield* fs.writeFileString(`${nested}/uncommitted.txt`, "keep me");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains a nested Git repository",
      });
      expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("keep me");
    }),
  ),
);

it.live.each([false, true])(
  "removes a task folder without losing local work (deleted: %s)",
  (deleted) =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          command,
          setTaskFolders,
          setThreads,
          setDeletedThreads,
          setPolicy,
        } = yield* cleanupFixture();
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
        const owner = shell({ branch: "task", worktreePath: root });
        if (deleted) {
          setPolicy("tracked-changes");
          setThreads([]);
          setDeletedThreads([{ ...owner, deletedAt: at(-DAY_MS) }]);
          yield* fs.writeFileString(`${root}/dist/api/notes.txt`, "local work\n");
          yield* command(`${root}/dist/api`, ["config", "core.excludesFile", `${repo}/.gitignore`]);
          yield* fs.writeFileString(`${root}/dist/api/.env`, "LOCAL_TEST=1\n");
        } else {
          // A nested worktree's uncommitted work must survive its thread's cleanup.
          yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
          setThreads([owner]);
        }

        const report = yield* service.runNow;
        if (deleted) {
          expect(yield* fs.readFileString(`${root}/dist/api/notes.txt`)).toBe("local work\n");
          expect(yield* fs.readFileString(`${root}/dist/api/.env`)).toBe("LOCAL_TEST=1\n");
          expect(report.entries.find((entry) => entry.path === `${root}/dist/api`)).toMatchObject({
            outcome: "kept",
            reason: expect.any(String),
          });
          return;
        }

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
            reason: "Has uncommitted changes (1 file)",
          },
          { path: `${root}/dist/web`, outcome: "removed", reason: expect.any(String) },
        ]);
        expect(
          report.entries.find((entry) => entry.path === `${root}/dist/web`)?.bytes,
        ).toBeGreaterThan(0);
        expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
        expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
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
        });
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

it.live("keeps local files in an uninitialized submodule when deleting a thread", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setThreads, setDeletedThreads } =
        yield* cleanupFixture();
      const subRepo = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-subrepo-" });
      yield* command(subRepo, ["init", "-b", "main"]);
      yield* command(subRepo, ["config", "user.email", "cleanup@example.test"]);
      yield* command(subRepo, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${subRepo}/sub.txt`, "sub\n");
      yield* command(subRepo, ["add", "."]);
      yield* command(subRepo, ["commit", "-m", "initial sub"]);

      yield* command(repo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subRepo,
        "module",
      ]);
      yield* command(repo, ["commit", "-am", "add submodule"]);
      yield* command(worktree, ["merge", "main"]);

      yield* fs.writeFileString(`${worktree}/module/local.txt`, "untracked local work\n");
      setThreads([]);
      setDeletedThreads([
        shell({ branch: "feature", worktreePath: worktree, deletedAt: at(-DAY_MS) }),
      ]);

      const kept = yield* service.runNow;
      expect(kept.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
      });
      expect(yield* fs.readFileString(`${worktree}/module/local.txt`)).toBe(
        "untracked local work\n",
      );

      yield* fs.remove(`${worktree}/module/local.txt`);
      const removed = yield* service.runNow;
      expect(removed.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(worktree)).toBe(false);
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
        ...disabledCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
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
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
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
          worktreeSettledAfterDays: null,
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

  it.effect(
    "reuses repositoryCwd and refreshes commitPullRequest once per repository across detached worktrees",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
          worktreeSettledAfterDays: null,
        });
        const { repo, worktree, command, fs } = fixture;
        const path = yield* Path.Path;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        const worktreeTwo = `${fixture.config.worktreesDir}/worktree-two`;
        yield* command(repo, ["worktree", "add", "--detach", worktreeTwo, "main"]);

        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "detached one\n");
        yield* command(worktree, ["commit", "-am", "detached one"]);
        const firstHead = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(worktreeTwo, ["checkout", "--detach", firstHead]);

        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            branch: "t3/review-pr-1",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
          shell({
            id: ThreadId.make("thread-2"),
            branch: "t3/review-pr-2",
            worktreePath: worktreeTwo,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const sameCommitReport = yield* fixture.service.runNow;
        expect(
          sameCommitReport.entries.filter(
            (entry) => entry.kind === "worktree" && entry.outcome === "kept",
          ),
        ).toHaveLength(2);
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: firstHead, options: { refresh: true } },
        ]);

        yield* fs.writeFileString(`${worktreeTwo}/tracked.txt`, "detached two\n");
        yield* command(worktreeTwo, ["commit", "-am", "detached two"]);
        const secondHead = (yield* command(worktreeTwo, ["rev-parse", "HEAD"])).stdout.trim();
        fixture.setBranchPullRequests({
          "pr-1": {
            number: 11,
            title: "Reviewed work 1",
            url: "https://github.com/example/repo/pull/11",
            baseRef: "main",
            headRef: "pr-1",
            headSha: firstHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
          "pr-2": {
            number: 12,
            title: "Reviewed work 2",
            url: "https://github.com/example/repo/pull/12",
            baseRef: "main",
            headRef: "pr-2",
            headSha: secondHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.clearCommitPullRequestCalls();

        const distinctCommitReport = yield* fixture.service.runNow;
        expect(
          distinctCommitReport.entries.filter(
            (entry) => entry.kind === "worktree" && entry.outcome === "removed",
          ),
        ).toHaveLength(2);
        const calls = fixture.commitPullRequestCalls();
        expect(calls.every((call) => call.cwd === path.resolve(repo))).toBe(true);
        expect(calls.map((call) => call.options)).toEqual([{ refresh: true }, undefined]);
        expect(new Set(calls.map((call) => call.commit))).toEqual(new Set([firstHead, secondHead]));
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
          ...disabledCleanup,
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
          ...disabledCleanup,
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

  it.effect("counts nested thread bindings but excludes sibling paths with the same prefix", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeSettledAfterDays: 8 });
      fixture.setThreads([
        shell({ branch: "feature", settledAt: at(-20 * DAY_MS), worktreePath: fixture.worktree }),
        ...["/src/lib", "/src/lib", "-other"].map((suffix, index) =>
          shell({ id: ThreadId.make(`other-${index}`), worktreePath: fixture.worktree + suffix }),
        ),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toContainEqual(
        expect.objectContaining({ path: fixture.worktree, reason: "Shared by 3 threads" }),
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store through a symlinked parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeSettledAfterDays: 8,
      });
      const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
      yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({ ...settled, id: ThreadId.make("other"), worktreePath: `${linkedParent}/feature` }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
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

  it.effect.each([
    "no subagents",
    "native subagent",
    "any-local-files",
    "uncommitted-changes",
    "tracked-changes",
    "missing metadata",
    "empty scratch",
    "scratch",
    "locked",
    "locked missing metadata",
    "shared",
    "project checkout",
    "moved project",
    "locked missing metadata moved project",
  ] as const)("applies deletion cleanup without losing local work: %s", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
        ...(["any-local-files", "uncommitted-changes", "tracked-changes"].includes(scenario)
          ? { worktreeKeepWhen: scenario as StorageCleanupSettings["worktreeKeepWhen"] }
          : {}),
      });
      const scratch = scenario === "scratch" || scenario === "empty scratch";
      const retain = [
        "missing metadata",
        "scratch",
        "locked",
        "locked missing metadata",
        "locked missing metadata moved project",
        "shared",
        "project checkout",
      ].includes(scenario);
      const writeLocalFiles =
        retain || ["any-local-files", "uncommitted-changes", "tracked-changes"].includes(scenario);
      let worktree = fixture.worktree;
      if (scratch) {
        const config = yield* ServerConfig.ServerConfig;
        worktree = `${config.baseDir}/scratch/deleted`;
        yield* fixture.fs.makeDirectory(worktree, { recursive: true });
      }
      const owner = {
        ...parent(worktree),
        ...(scratch ? { branch: null } : {}),
        ...(scenario === "locked missing metadata moved project"
          ? { projectWorkspaceRoot: fixture.repo }
          : {}),
      };
      if (writeLocalFiles) {
        yield* fixture.fs.writeFileString(`${worktree}/notes.txt`, "local work\n");
        yield* fixture.fs.writeFileString(`${worktree}/.env`, "LOCAL_TEST=1\n");
        if (!scratch) yield* fixture.fs.writeFileString(`${worktree}/tracked.txt`, "edited\n");
      }
      if (
        scenario === "locked" ||
        scenario === "locked missing metadata" ||
        scenario === "locked missing metadata moved project"
      )
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
      if (
        scenario === "missing metadata" ||
        scenario === "locked missing metadata" ||
        scenario === "locked missing metadata moved project"
      )
        yield* fixture.fs.remove(`${worktree}/.git`);
      if (scenario === "project checkout") fixture.setProjectRoots([worktree]);
      if (scenario === "moved project" || scenario === "locked missing metadata moved project") {
        const moved = yield* fixture.fs.makeTempDirectoryScoped({
          prefix: "cleanup-moved-project-",
        });
        yield* fixture.command(moved, ["init", "-b", "main"]);
        fixture.setProjectRoots([moved]);
      }
      fixture.setDeletedThreads([owner]);
      fixture.setThreads(
        scenario === "native subagent"
          ? [subagent(owner)]
          : scenario === "shared"
            ? [
                shell({
                  id: ThreadId.make("independent"),
                  branch: "feature",
                  worktreePath: worktree,
                }),
              ]
            : [],
      );
      const report = yield* fixture.service.runNow;
      if (retain) {
        expect(yield* fixture.fs.readFileString(`${worktree}/notes.txt`)).toBe("local work\n");
        expect(yield* fixture.fs.readFileString(`${worktree}/.env`)).toBe("LOCAL_TEST=1\n");
        if (!scratch)
          expect(yield* fixture.fs.readFileString(`${worktree}/tracked.txt`)).toBe("edited\n");
        expect(report.entries.some((entry) => entry.outcome === "removed")).toBe(false);
        return;
      }
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "removed",
        reason: "Thread was deleted",
      });
      expect(yield* fixture.fs.exists(worktree)).toBe(false);
      const branchCheck = yield* fixture.command(fixture.repo, ["rev-parse", "feature"]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (scenario === "native subagent" || scenario === "empty scratch") {
        expect(branchCheck).toBe(true);
      } else {
        expect(branchCheck).toBe(false);
      }
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["borrowed", "missing"] as const)(
    "skips a deleted workspace group it cannot remove: %s",
    (scenario) => {
      // A failed `WorkspaceCleanup.remove` would report the same kept outcome, so install the
      // tracer before constructing the worker to observe spans inside the sweep fiber itself.
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const second = `${fixture.config.worktreesDir}/second`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
        const gone = `${fixture.config.worktreesDir}/gone-0`;
        const base = workspaceFixture();
        const workspace = {
          ...base,
          projectId: ProjectId.make("project-1"),
          resources: base.resources.map((resource, index) => ({
            ...resource,
            ownership:
              scenario === "borrowed" && index === 0 ? ("borrowed" as const) : ("managed" as const),
            checkoutRoot: scenario === "missing" ? gone : index === 0 ? fixture.worktree : second,
          })),
          bindings: base.bindings.map((binding, index) => ({
            ...binding,
            sourcePathAtBind: fixture.repo,
            executionPath: index === 0 ? fixture.worktree : second,
            launchBranch: index === 0 ? "feature" : "second",
          })),
        };
        const owner = shell({
          branch: "feature",
          worktreePath: scenario === "missing" ? gone : fixture.worktree,
          workspace,
          deletedAt: at(-DAY_MS),
        });
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        const report = yield* fixture.service.runNow;
        expect(spans.some((span) => span.name === "StorageCleanup.sweep")).toBe(true);
        expect(spans.filter((span) => span.name === "WorkspaceCleanup.remove")).toHaveLength(0);
        expect(report.counts.failed).toBe(0);
        if (scenario === "borrowed") {
          expect(report.entries).toContainEqual(
            expect.objectContaining({
              threadId: owner.id,
              outcome: "kept",
              reason: "Borrowed repositories cannot be removed.",
            }),
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        } else {
          expect(report.entries.some((entry) => entry.threadId === owner.id)).toBe(false);
        }
      }).pipe(Effect.withTracer(tracer), Effect.provide(cleanupTestLayer));
    },
  );

  it.effect("keeps sweeping after a deleted workspace precheck fails on a broken worktree", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const broken = `${fixture.config.worktreesDir}/broken`;
      const third = `${fixture.config.worktreesDir}/third`;
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "broken", broken]);
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "third", third]);
      // A corrupt gitdir pointer turns the precheck's `git status` into a GitCommandError.
      yield* fixture.fs.writeFileString(`${broken}/.git`, "not a gitdir\n");
      const base = workspaceFixture();
      const workspace = {
        ...base,
        projectId: ProjectId.make("project-1"),
        resources: base.resources.map((resource, index) => ({
          ...resource,
          checkoutRoot: index === 0 ? fixture.worktree : broken,
        })),
        bindings: base.bindings.map((binding, index) => ({
          ...binding,
          sourcePathAtBind: fixture.repo,
          executionPath: index === 0 ? fixture.worktree : broken,
          launchBranch: index === 0 ? "feature" : "broken",
        })),
      };
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        workspace,
        deletedAt: at(-DAY_MS),
      });
      const next = shell({
        id: ThreadId.make("thread-2"),
        branch: "third",
        worktreePath: third,
        deletedAt: at(-DAY_MS),
      });
      fixture.setDeletedThreads([owner, next]);
      fixture.setThreads([]);

      const report = yield* fixture.service.runNow;

      expect(report.counts.failed).toBe(0);
      // The broken precheck is reported instead of aborting the sweep.
      expect(report.entries).toContainEqual(
        expect.objectContaining({ threadId: owner.id, kind: "worktree" }),
      );
      // The next deleted worktree is still removed.
      expect(report.entries).toContainEqual(
        expect.objectContaining({ threadId: next.id, outcome: "removed" }),
      );
      expect(yield* fixture.fs.exists(third)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("leaves a deleted owner's subagent on the owner's saved branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner)]);
      yield* fixture.command(fixture.worktree, ["switch", "-c", "renamed"]);
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Repository or branch changed",
      });
      // The deleted owner cannot follow, so moving its subagent would split their records.
      expect(fixture.threadBranches()).toEqual(["feature"]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("applies the remaining subagent's rules when deletion cleanup is off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeAfterDays: 8,
        worktreeOnDelete: false,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: "removed",
        reason: "Inactive for 30 days",
      });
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

  it.effect("keeps local files in a deleted No project thread's scratch folder", () =>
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
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          path: folder,
          outcome: "kept",
          reason: "Has local files (notes.md)",
        }),
      );
      expect(yield* fixture.fs.exists(folder)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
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

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        child.id,
        Effect.gen(function* () {
          expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
            threadId: owner.id,
            outcome: "kept",
            reason: "Provider session is still open",
          });
          fixture.setSessionLive(false);
        }),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree once its terminal closes and its session stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.setTerminals([
          {
            threadId: owner.id,
            terminalId: "terminal-1",
            cwd: fixture.worktree,
            worktreePath: fixture.worktree,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: DateTime.formatIso(at(0)),
          },
        ]);
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Open terminal",
            });
            yield* fixture.setTerminals([]);
          }),
          fixture.repo,
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "retries a deleted thread's worktree kept for another reason when a session in it stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", fixture.worktree]);
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Worktree is locked",
            });
            yield* fixture
              .command(fixture.repo, ["worktree", "unlock", fixture.worktree])
              .pipe(Effect.orDie);
          }),
        );
        expect(reads).toBeGreaterThan(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("does not sweep for a kept deleted worktree when a session elsewhere stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
      yield* fixture.command(fixture.repo, ["worktree", "lock", fixture.worktree]);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        ThreadId.make("thread-elsewhere"),
        Effect.void,
        fixture.repo,
      );
      expect(reads).toBe(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "does not sweep for a deleted thread whose cleanup effect failed when a session elsewhere stops",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        fixture.setOutboxStatus("failed");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          ThreadId.make("thread-elsewhere"),
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Thread deletion is still pending",
            });
          }),
          fixture.repo,
        );
        expect(reads).toBe(0);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a deleted thread's worktree when its session stops during the deletion's sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setThreads([]);
        const startupSwept = yield* Deferred.make<void>();
        const sessionChecked = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const deleted = {
          id: EventId.make("event:thread-deleted"),
          type: "thread.deleted",
          threadId: owner.id,
          occurredAt: at(0),
          payload: owner,
        } as unknown as OrchestrationV2DomainEvent;
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:session-stopped"),
          type: "provider-session.updated",
          threadId: owner.id,
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(startupSwept)).pipe(
            Stream.flatMap(() => Stream.make(deleted)),
            Stream.concat(Stream.fromEffect(Deferred.await(sessionChecked)).pipe(Stream.drain)),
            Stream.concat(Stream.make(stopped)),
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
        fixture.setDeletedThreads([owner]);
        fixture.setOpenSessionCwd(fixture.worktree);
        // The deletion's sweep sees the session live; it stops before that sweep publishes its result.
        fixture.setOnLiveCheck(
          Effect.gen(function* () {
            fixture.setOnLiveCheck(Effect.void);
            yield* Deferred.succeed(sessionChecked, undefined);
            yield* Deferred.await(delivered);
            fixture.setSessionLive(false);
          }),
        );
        yield* Deferred.succeed(startupSwept, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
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

describe("automatic sweep cooldown", () => {
  const SLOW_SWEEP_MS = 5_000;
  const deletedEvent = (id: string): OrchestrationV2DomainEvent =>
    ({
      id: EventId.make(`event:${id}`),
      type: "thread.deleted",
      threadId: ThreadId.make(`thread-${id}`),
      occurredAt: at(0),
      payload: shell({ id: ThreadId.make(`thread-${id}`) }),
    }) as unknown as OrchestrationV2DomainEvent;

  it.effect("delays the next automatic sweep after a slow one and coalesces triggers", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      const sendFirst = yield* Deferred.make<void>();
      const sendRest = yield* Deferred.make<void>();
      const firstDelivered = yield* Deferred.make<void>();
      const restDelivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(sendFirst)).pipe(
          Stream.flatMap(() => Stream.make(deletedEvent("first"))),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(firstDelivered, undefined)).pipe(Stream.drain),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.await(sendRest)).pipe(
              Stream.flatMap(() => Stream.make(deletedEvent("second"), deletedEvent("third"))),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(restDelivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      // Let the startup sweep finish before any sweep is slowed.
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);

      // The next automatic sweep takes five seconds, so it arms a five second cooldown.
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + SLOW_SWEEP_MS);
        }),
      );
      yield* Deferred.succeed(sendFirst, undefined);
      yield* Deferred.await(firstDelivered);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(2);

      // Two triggers during the cooldown coalesce into one sweep that waits it out.
      yield* Deferred.succeed(sendRest, undefined);
      yield* Deferred.await(restDelivered);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(2);
      yield* TestClock.setTime(NOW_MS + SLOW_SWEEP_MS * 2 - 1);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(2);
      yield* TestClock.setTime(NOW_MS + SLOW_SWEEP_MS * 2);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(3);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("arms a cooldown longer than one minute for a slow automatic sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      const sendFirst = yield* Deferred.make<void>();
      const firstDelivered = yield* Deferred.make<void>();
      const sendRest = yield* Deferred.make<void>();
      const restDelivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(sendFirst)).pipe(
          Stream.flatMap(() => Stream.make(deletedEvent("slow-first"))),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(firstDelivered, undefined)).pipe(Stream.drain),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.await(sendRest)).pipe(
              Stream.flatMap(() => Stream.make(deletedEvent("slow-rest"))),
            ),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(restDelivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);

      // A 70 second automatic sweep used to be capped at a 60 second cooldown.
      const slowMs = 70_000;
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + slowMs);
        }),
      );
      yield* Deferred.succeed(sendFirst, undefined);
      yield* Deferred.await(firstDelivered);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(2);

      // A trigger during the cooldown waits until the full sweep time has passed.
      yield* Deferred.succeed(sendRest, undefined);
      yield* Deferred.await(restDelivered);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(2);
      yield* TestClock.setTime(NOW_MS + slowMs + 60_000);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(2);
      yield* TestClock.setTime(NOW_MS + slowMs * 2);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(3);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("caps a slow automatic sweep's cooldown at ten minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      const twentyMinutes = 20 * 60_000;
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + twentyMinutes);
        }),
      );
      const send = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(send)).pipe(
          Stream.flatMap(() => Stream.make(deletedEvent("capped"))),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      // The startup sweep takes twenty minutes but may only defer the next sweep by ten.
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);

      yield* Deferred.succeed(send, undefined);
      yield* Deferred.await(delivered);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(1);
      yield* TestClock.setTime(NOW_MS + twentyMinutes + 10 * 60_000 - 1);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(1);
      yield* TestClock.setTime(NOW_MS + twentyMinutes + 10 * 60_000);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(2);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps the automatic cooldown after the wall clock steps backwards", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + SLOW_SWEEP_MS);
        }),
      );
      const send = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(send)).pipe(
          Stream.flatMap(() => Stream.make(deletedEvent("rollback"))),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      // The startup automatic sweep is slow and arms a five-second monotonic cooldown.
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);

      // The wall clock steps an hour backwards after the deadline was set. The delay a later
      // trigger computes must still come from the monotonic deadline, not an hour of wall time.
      yield* TestClock.setTime(NOW_MS - 60 * 60_000);
      yield* Deferred.succeed(send, undefined);
      yield* Deferred.await(delivered);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(1);

      // Five seconds of monotonic time (and wall time here) release the queued sweep.
      yield* TestClock.setTime(NOW_MS - 60 * 60_000 + SLOW_SWEEP_MS);
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(2);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("runs a manual sweep immediately during the cooldown", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + SLOW_SWEEP_MS);
        }),
      );
      yield* fixture.activate(Stream.empty);
      // The startup automatic sweep is slow and arms the cooldown.
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);
      // Manual sweeps ignore the cooldown and run at the current virtual time.
      const report = yield* fixture.service.runNow;
      expect(report.trigger).toBe("manual");
      expect(fixture.snapshotReads()).toBe(2);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps the worker free for a manual sweep while an automatic one waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setThreads([]);
      let slowed = false;
      fixture.setOnSnapshotRead(
        Effect.suspend(() => {
          if (slowed) return Effect.void;
          slowed = true;
          return TestClock.setTime(NOW_MS + SLOW_SWEEP_MS);
        }),
      );
      const send = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(send)).pipe(
          Stream.flatMap(() => Stream.make(deletedEvent("cooldown"))),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      // The startup automatic sweep is slow and arms the cooldown.
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(1);

      // A deletion during the cooldown only schedules the next automatic sweep.
      yield* Deferred.succeed(send, undefined);
      yield* Deferred.await(delivered);
      yield* Effect.yieldNow;
      expect(fixture.snapshotReads()).toBe(1);

      // The manual sweep runs now instead of queueing behind the parked automatic one.
      const report = yield* fixture.service.runNow;
      expect(report.trigger).toBe("manual");
      expect(fixture.snapshotReads()).toBe(2);

      // The automatic sweep still runs once the cooldown ends.
      yield* TestClock.setTime(NOW_MS + SLOW_SWEEP_MS * 2);
      yield* Effect.yieldNow;
      yield* fixture.service.drain;
      expect(fixture.snapshotReads()).toBe(3);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("orphan worktree reports", () => {
  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: `${fixture.config.worktreesDir}/busy-${index}`,
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(`${fixture.config.worktreesDir}/busy-${index}`);
        }
        const orphans = ["one", "two"].map(
          (name) => `${fixture.config.worktreesDir}/repository/${name}`,
        );
        for (const orphan of orphans) {
          yield* fixture.fs.makeDirectory(orphan, { recursive: true });
          yield* fixture.fs.utimes(orphan, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(
          report.entries
            .slice(0, 2)
            .map((entry) => entry.path)
            .sort(),
        ).toEqual(orphans);
        expect(report.counts).toEqual({ removed: 0, kept: 207, failed: 0 });
        expect(report.omittedCount).toBe(7);
      }),
    ),
  );

  it.live.each(["canonical", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          fixture.setThreads([]);
          const ancestor = `${fixture.config.worktreesDir}/repository/stack`;
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* fixture.fs.symlink(worktree, alias);
          fixture.setStoredWorktreePaths([platform === "canonical" ? alias : worktree]);
          yield* fixture.fs.utimes(ancestor, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktree)).toBe(true);
        }),
      ),
  );

  it.live("continues reporting when a project root cannot be probed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const loop = `${fixture.repo}/loop`;
        yield* fixture.fs.symlink(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
      }),
    ),
  );

  it.live(
    "prunes stale empty workspace container directories while preserving recent or non-empty ones",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          let cutOffRegistrations = true;
          const sawTruncationMarker: Array<boolean | undefined> = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                git.execute(input).pipe(
                  Effect.map((result) => {
                    if (input.operation !== "StorageCleanup.listWorktreeRegistrations")
                      return result;
                    sawTruncationMarker.push(input.appendTruncationMarker);
                    if (!cutOffRegistrations) return result;
                    cutOffRegistrations = false;
                    return { ...result, stdout: "", stdoutTruncated: true };
                  }),
                ),
            }),
          );
          fixture.setThreads([]);
          const staleEmpty = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000001`;
          const recentEmpty = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000002`;
          const nonEmpty = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000003`;
          yield* fixture.fs.makeDirectory(staleEmpty, { recursive: true });
          yield* fixture.fs.makeDirectory(recentEmpty, { recursive: true });
          yield* fixture.fs.makeDirectory(nonEmpty, { recursive: true });
          const locked = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000004`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "--detach", locked]);
          yield* fixture.command(fixture.repo, ["worktree", "lock", locked]);
          yield* fixture.fs.rename(locked, `${fixture.repo}/offline-checkout`);
          yield* fixture.fs.makeDirectory(locked);
          yield* fixture.fs.utimes(locked, 1, 1);
          const personal = `${fixture.config.worktreesDir}/workspace-personal`;
          yield* fixture.fs.makeDirectory(personal);
          yield* fixture.fs.utimes(personal, 1, 1);
          const configuredRoot = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000005`;
          yield* fixture.fs.makeDirectory(configuredRoot);
          yield* fixture.fs.utimes(configuredRoot, 1, 1);
          fixture.setSettings({ previousWorktreesDirectories: [configuredRoot] });
          yield* fixture.fs.writeFileString(`${nonEmpty}/keep.txt`, "keep");
          yield* fixture.fs.utimes(staleEmpty, 1, 1);
          yield* fixture.fs.utimes(nonEmpty, 1, 1);

          yield* fixture.service.runNow;
          expect(yield* fixture.fs.exists(staleEmpty)).toBe(true);
          expect(sawTruncationMarker).toEqual([true]);

          yield* fixture.service.runNow;

          expect(fixture.worktreeListCalls()).toEqual([]);
          expect(yield* fixture.fs.exists(staleEmpty)).toBe(false);
          expect(yield* fixture.fs.exists(recentEmpty)).toBe(true);
          expect(yield* fixture.fs.exists(configuredRoot)).toBe(true);
          expect(yield* fixture.fs.exists(personal)).toBe(true);
          expect(yield* fixture.fs.exists(locked)).toBe(true);
          expect(yield* fixture.fs.exists(nonEmpty)).toBe(true);
        }),
      ),
  );

  it.live(
    "prunes a removed checkout's empty container only after preparation and recovery finish",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fixture = yield* cleanupFixture(undefined, {}, sql);
          const { fs, service } = fixture;
          fixture.setThreads([]);
          const parent = `${fixture.config.worktreesDir}/workspace-00000000-0000-4000-8000-000000000006`;
          const checkout = `${parent}/1-repo`;
          yield* fs.makeDirectory(parent);
          yield* fs.utimes(parent, 1, 1);
          const saved = JSON.stringify({
            threads: [{ id: "owner" }],
            resources: [{ removed: true, identity: { checkoutRoot: checkout } }],
          });
          yield* sql`INSERT INTO managed_worktree_snapshots VALUES ('group', ${saved})`;
          const preparation = (ready: boolean) =>
            JSON.stringify({ resources: [{ path: checkout, ready }] });
          yield* sql`INSERT INTO workspace_preparations VALUES ('owner', ${preparation(false)})`;
          yield* service.runNow;
          expect(yield* fs.exists(parent)).toBe(true);
          yield* sql`UPDATE workspace_preparations SET payload_json = ${preparation(true)}`;
          yield* sql`INSERT INTO workspace_restores VALUES ('owner', 'recovering-binding', '{}')`;
          yield* service.runNow;
          expect(yield* fs.exists(parent)).toBe(true);
          yield* sql`UPDATE workspace_restores SET stage = 'complete'`;
          yield* service.runNow;
          expect(yield* fs.exists(parent)).toBe(false);
          expect(yield* sql`SELECT group_id FROM managed_worktree_snapshots`).toHaveLength(1);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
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
          {},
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

  it.live(
    "materializes thread projections instead of rescanning threads for each cleanup query",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const queries: string[] = [];
          const fixture = yield* cleanupFixture(
            undefined,
            {},
            new Proxy(sql, {
              apply(target, thisArg, args) {
                const text = args[0].join("");
                if (text.includes("thread_rows") || text.includes("live_threads"))
                  queries.push(text);
                return Reflect.apply(target, thisArg, args);
              },
            }),
          );
          fixture.setThreads([]);
          const report = yield* fixture.service.runNow;
          expect(report.counts.failed).toBe(0);
          const orphanQuery = queries.find((query) => query.includes("thread_rows"));
          expect(orphanQuery).toBeDefined();
          expect(orphanQuery).toContain("AS MATERIALIZED");
          const orphanPlan = (yield* sql.unsafe<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${orphanQuery}`,
          ))
            .map((row) => row.detail)
            .join("\n");
          expect(orphanPlan).toContain("MATERIALIZE thread_rows");
          expect(orphanPlan.match(/^SCAN t$/gm)?.length ?? 0).toBe(1);
          const artifactQuery = queries.find((query) => query.includes("live_threads"));
          expect(artifactQuery).toBeDefined();
          const artifactPlan = (yield* sql.unsafe<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${artifactQuery}`,
          ))
            .map((row) => row.detail)
            .join("\n");
          expect(artifactPlan).toContain("MATERIALIZE live_threads");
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

  it.live("skips symbolic links at both directory levels and disabled cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const outside = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.makeDirectory(`${outside}/checkout`);
        const projectDirectory = `${fixture.config.worktreesDir}/repository`;
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* fixture.fs.symlink(outside, `${fixture.config.worktreesDir}/linked-project`);
        yield* fixture.fs.symlink(`${outside}/checkout`, `${projectDirectory}/linked-checkout`);
        yield* fixture.fs.symlink(`${outside}/missing`, `${projectDirectory}/dangling-link`);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = `${projectDirectory}/orphan`;
        yield* fixture.fs.makeDirectory(orphan);
        fixture.disable();
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live("reports ordinary folders with an honest reason and keeps their files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const folder = `${fixture.config.worktreesDir}/repository/leftover`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/payload`, "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, `${folder}/payload`),
            reason: "No thread uses this folder, and it isn't a git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(`${folder}/payload`)).toBe("leftover data");
      }),
    ),
  );

  it.live("reports linked worktrees nested deeper inside a plain folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const deep = `${fixture.config.worktreesDir}/repository/deep`;
        const worktrees = [`${deep}/a/b`, `${replay}/1376`];
        for (const [index, worktree] of worktrees.entries()) {
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            `nested-${index}`,
            worktree,
          ]);
        }
        for (const folder of [...worktrees, `${deep}/a`, deep, replay]) {
          yield* fixture.fs.utimes(folder, 1, 1);
        }
        const report = yield* fixture.service.runNow;
        expect(
          report.entries
            .map((entry) => ({ path: entry.path, reason: entry.reason }))
            .sort((left, right) => String(left.path).localeCompare(String(right.path))),
        ).toEqual(worktrees.map((path) => ({ path, reason: "No thread uses this worktree" })));
      }),
    ),
  );

  it.live("still reports a plain folder whose nested worktree registration is stale", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const worktree = `${replay}/1376`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "locked", worktree]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
        yield* fixture.fs.rename(worktree, `${replay}/moved`);
        yield* fixture.fs.makeDirectory(worktree);
        yield* fixture.fs.utimes(replay, 1, 1);
        expect((yield* fixture.service.runNow).entries.map((entry) => entry.path)).toEqual([
          replay,
        ]);
      }),
    ),
  );

  it.live("does not report nested worktrees inside a project checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const project = `${fixture.config.worktreesDir}/repository/replay/project`;
        const worktree = `${project}/nested`;
        yield* fixture.fs.makeDirectory(project, { recursive: true });
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
        for (const folder of [worktree, project]) yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
      }),
    ),
  );

  it.live("lists worktrees once per enclosing repository and skips non-Git project roots", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const nonGitRoot = yield* fixture.fs.realPath(
          yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-non-git-" }),
        );
        const repoSubdir = path.join(fixture.repo, "packages", "app");
        yield* fixture.fs.makeDirectory(repoSubdir, { recursive: true });
        const symlinkParent = yield* fixture.fs.realPath(
          yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-symlink-" }),
        );
        const repoSymlink = path.join(symlinkParent, "repo-link");
        yield* fixture.fs.symlink(fixture.repo, repoSymlink);

        const replay = path.join(fixture.config.worktreesDir, "repository", "replay");
        const repoWorktree = path.join(replay, "repo-wt");
        const activeReplay = path.join(fixture.config.worktreesDir, "repository", "active-replay");
        const activeWorktree = path.join(activeReplay, "active-wt");
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", repoWorktree]);
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "-b",
          "active-nested",
          activeWorktree,
        ]);
        for (const folder of [repoWorktree, replay, activeWorktree, activeReplay]) {
          yield* fixture.fs.utimes(folder, 1, 1);
        }

        fixture.setThreads([]);
        fixture.setStoredWorktreePaths([fixture.worktree, activeWorktree]);
        fixture.setProjectRoots([nonGitRoot, repoSubdir, repoSymlink]);

        const report = yield* fixture.service.runNow;
        expect(fixture.worktreeListCalls().map((called) => path.resolve(called))).toEqual([
          path.resolve(repoSubdir),
        ]);
        const [matchPath] = fixture.worktreeListMatchPaths();
        expect(matchPath?.(yield* fixture.fs.realPath(fixture.repo))).toBe(false);
        expect(matchPath?.(yield* fixture.fs.realPath(fixture.worktree))).toBe(false);
        expect(matchPath?.(yield* fixture.fs.realPath(activeWorktree))).toBe(false);
        expect(matchPath?.(yield* fixture.fs.realPath(activeReplay))).toBe(false);
        expect(matchPath?.(yield* fixture.fs.realPath(repoWorktree))).toBe(true);
        expect(
          report.entries.map((entry) => ({
            path: entry.path === null ? null : path.resolve(entry.path),
            reason: entry.reason,
          })),
        ).toEqual([{ path: path.resolve(repoWorktree), reason: "No thread uses this worktree" }]);
      }),
    ),
  );

  it.effect(
    "measures new orphans first and rotates cached refreshes when the budget runs out, not counting discovery",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const clock = yield* Clock.Clock;
          let now = NOW_MS;
          let parent: string | undefined;
          let slowDirectory: string | undefined;
          let slowDiscovery: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              currentTimeMillis: Effect.sync(() => now),
            }),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                fs.readDirectory(directory, options).pipe(
                  Effect.map((names) => {
                    if (directory === slowDirectory || directory === slowDiscovery) now += 30_000;
                    return directory === parent ? names.sort() : names;
                  }),
                ),
            }),
          );
          fixture.setThreads([]);
          parent = `${fixture.config.worktreesDir}/repository`;
          const cached = `${parent}/a-cached`;
          const later = `${parent}/b-cached`;
          const discovered = `${parent}/c-discovered`;
          for (const directory of [cached, later]) {
            yield* fs.makeDirectory(`${directory}/build`, { recursive: true });
            yield* fs.utimes(directory, 1, 1);
          }
          const bundle = `${later}/build/bundle.js`;
          yield* fs.writeFileString(bundle, "x".repeat(64 * 1024));
          const size = yield* allocatedBytes(fs, bundle);
          const first = yield* fixture.service.runNow;
          expect(first.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDirectory = `${cached}/build`;
          yield* fs.remove(bundle);
          yield* fs.makeDirectory(discovered);
          yield* fs.utimes(discovered, 1, 1);
          const second = yield* fixture.service.runNow;
          expect(second.entries.find((entry) => entry.path === discovered)?.bytes).toBe(0);
          expect(second.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDiscovery = parent;
          const third = yield* fixture.service.runNow;
          expect(third.entries.find((entry) => entry.path === later)?.bytes).toBe(0);
        }),
      ),
  );

  it.live("retains the last orphan size on a failed refresh and can refresh it later", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let unreadable: string | undefined;
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              fs.readDirectory(
                directory === unreadable ? `${directory}/missing-directory` : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        const build = `${orphan}/build`;
        const bundle = `${build}/bundle.js`;
        yield* fs.makeDirectory(build, { recursive: true });
        yield* fs.writeFileString(bundle, "build output");
        yield* fs.utimes(orphan, 1, 1);
        const size = yield* allocatedBytes(fs, bundle);
        const orphanBytes = Effect.map(
          fixture.service.runNow,
          (report) => report.entries.find((entry) => entry.path === orphan)?.bytes,
        );
        expect(yield* orphanBytes).toBe(size);
        yield* fs.remove(bundle);
        unreadable = build;
        expect(yield* orphanBytes).toBe(size);
        unreadable = undefined;
        expect(yield* orphanBytes).toBe(0);
      }),
    ),
  );

  it.live("continues after an inaccessible directory's git probe", (context) =>
    runCleanupTest(
      Effect.gen(function* () {
        if ((yield* HostProcess.isWindows) || (yield* HostProcess.UserId) === 0)
          return context.skip();
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const blocked = `${fixture.config.worktreesDir}/a-inaccessible`;
        const orphan = `${fixture.config.worktreesDir}/z-repository/orphan`;
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(`${orphan}/file`, "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, `${orphan}/file`),
          }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          fixture.setThreads([]);
          const parent = `${fixture.config.worktreesDir}/repository`;
          const referenced = `${parent}/Referenced`;
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          fixture.setStoredWorktreePaths([fixture.worktree, referenced.toUpperCase()]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual([referenced]);
        }),
      ),
  );

  it.live.each([
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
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
          expect(report.entries[0]).toMatchObject({ outcome: "removed" });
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

  it.live.each(["linux"] as const)(
    "matches a provider session at the worktree root with host casing rules (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          fixture.setOpenSessionCwd(fixture.worktree.toUpperCase());
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed" });
        }),
      ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect.each([true, false])(
    "sweeps on runtime retirement rather than live error metadata, worktreeOnDelete=%s",
    (worktreeOnDelete) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture({
            ...disabledCleanup,
            worktreeAfterDays: 8,
            worktreeOnDelete,
          });
          fixture.setThreads([]);
          fixture.setDeletedThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, deletedAt: at(0) }),
          ]);
          fixture.setOutboxStatus("failed");
          yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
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
          const startupReads = fixture.snapshotReads();
          const publish = Effect.fn("StorageCleanupTest.publish")(function* (
            event: OrchestrationV2DomainEvent,
          ) {
            const processed = yield* Deferred.make<void>();
            yield* Queue.offer(events, { event, processed });
            yield* Deferred.await(processed);
            yield* fixture.service.drain;
          });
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
          yield* publish({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: { ...shell({ deletedAt: at(0) }), lastVisitedAt: null },
          });
          // Deletion always sweeps so the deleted thread's checkpoint refs are pruned.
          expect(fixture.snapshotReads()).toBe(startupReads + 2 * Number(worktreeOnDelete) + 1);
          expect(fixture.sessionLiveChecks()).toBe(worktreeOnDelete ? 6 : 0);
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
    "rechecks merged branches when a provider session stops with deletion cleanup disabled",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture(
            {
              ...disabledCleanup,
              worktreeAfterDays: null,
              worktreeOnDelete: false,
            },
            { autoDeleteMergedBranches: true },
          );
          fixture.setOpenSessionCwd(fixture.worktree);
          const release = yield* Deferred.make<void>();
          const event: OrchestrationV2DomainEvent = {
            id: EventId.make("session-stopped"),
            type: "provider-session.updated",
            threadId: ThreadId.make("thread-1"),
            occurredAt: at(0),
            payload: {
              id: ProviderSessionId.make("session-1"),
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              status: "stopped",
              cwd: fixture.worktree,
              model: null,
              capabilities: CodexProviderCapabilities,
              createdAt: at(0),
              updatedAt: at(0),
              lastError: null,
            },
          };
          yield* fixture.activate(
            Stream.fromEffect(Deferred.await(release)).pipe(Stream.map(() => event)),
          );
          const [initialReport] = yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          fixture.setSessionLive(false);
          yield* Deferred.succeed(release, undefined);
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null && report !== initialReport),
            Stream.take(1),
            Stream.runCollect,
          );
          yield* fixture.service.drain;
          expect((yield* fixture.service.latestReport)?.entries).toContainEqual(
            expect.objectContaining({ outcome: "removed" }),
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
          expect(yield* fixture.service.latestReport).toMatchObject({
            trigger: "automatic",
            counts: { failed: 0 },
          });
        }),
      ),
  );

  it.effect("removes an archived checkout whose branch ends in Unicode whitespace", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const git = yield* GitVcsDriver.GitVcsDriver;
        const branch = "feature　";
        yield* git.execute({
          operation: "cleanup-test",
          cwd: fixture.worktree,
          args: ["branch", "-m", branch],
        });
        fixture.setThreads([
          shell({ branch, worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [{ path: fixture.worktree, outcome: "removed" }],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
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
  it.live("keeps reporting a worktree whose git metadata cannot be deleted", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const adminDir = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        // Stands in for root-owned files a container wrote into the worktree's git dir.
        const stuck = `${adminDir}/scratch/fanal`;
        yield* fixture.fs.makeDirectory(stuck, { recursive: true });
        yield* fixture.fs.writeFileString(`${stuck}/f`, "x\n");
        yield* fixture.fs.chmod(stuck, 0o555);
        yield* Effect.addFinalizer(() => fixture.fs.chmod(stuck, 0o755).pipe(Effect.ignore));
        yield* fixture.service.runNow;
        // Git may delete these before it reaches the folder it cannot, and then stops listing
        // the worktree.
        yield* fixture.fs.remove(`${adminDir}/gitdir`, { force: true });
        yield* fixture.fs.remove(`${adminDir}/HEAD`, { force: true });
        const later = yield* fixture.service.runNow;
        expect(later.entries).toEqual([
          expect.objectContaining({
            path: fixture.worktree,
            outcome: expect.stringMatching(/^(kept|failed)$/),
          }),
        ]);
        expect((yield* fixture.service.runNow).entries).toEqual(later.entries);
        expect(yield* fixture.fs.exists(stuck)).toBe(true);
        yield* fixture.fs.chmod(stuck, 0o755);
        const gitFile = `${adminDir}/gitdir`;
        yield* fixture.fs.makeDirectory(gitFile);
        expect((yield* fixture.service.runNow).entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, outcome: "failed" }),
        );
        expect(yield* fixture.fs.exists(stuck)).toBe(true);
        yield* fixture.fs.remove(gitFile, { recursive: true });
        yield* fixture.fs.writeFileString(`${adminDir}/locked`, "offline checkout");
        expect((yield* fixture.service.runNow).entries).toContainEqual(
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        );
        expect(yield* fixture.fs.exists(stuck)).toBe(true);
        yield* fixture.fs.remove(`${adminDir}/locked`);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(adminDir)).toBe(false);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        // An unreadable record may still name leftovers, so it is reported and kept as it is.
        const record = `${fixture.config.stateDir}/storage-cleanup-leftovers.json`;
        yield* fixture.fs.writeFileString(record, "{");
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: record, outcome: "failed" }),
        ]);
        expect(yield* fixture.fs.readFileString(record)).toBe("{");
      }),
    ),
  );
  it.live("leaves git metadata that a recreated worktree took over from a failed removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const adminDir = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const stuck = `${adminDir}/scratch`;
        yield* fixture.fs.makeDirectory(stuck);
        yield* fixture.fs.writeFileString(`${stuck}/f`, "x\n");
        yield* fixture.fs.chmod(stuck, 0o555);
        yield* Effect.addFinalizer(() => fixture.fs.chmod(stuck, 0o755).pipe(Effect.ignore));
        yield* fixture.service.runNow;
        // The user repairs and prunes the leftover, then the thread resumes under the same name.
        yield* fixture.fs.chmod(stuck, 0o755);
        yield* fixture.command(fixture.repo, ["worktree", "prune"]);
        yield* fixture.command(fixture.repo, ["worktree", "add", fixture.worktree, "feature"]);
        // Only the cleanup rules remove it now: its metadata is no longer a leftover.
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({
            path: fixture.worktree,
            outcome: "removed",
            reason: expect.stringMatching(/^Inactive for/),
          }),
        ]);
      }),
    ),
  );
  it.live.each(["single", "multi", "same-repository"] as const)(
    "rechecks leftover metadata after a concurrent %s restoration releases the worktree",
    (mode) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const recordRead = yield* Deferred.make<void>();
          const restored = yield* Deferred.make<void>();
          let recordPath: string | undefined;
          let gitFile: string | undefined;
          let checkedBeforeRestore = false;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: (file, encoding) =>
                fs.readFileString(file, encoding).pipe(
                  Effect.tap(() => {
                    if (file === recordPath) return Deferred.succeed(recordRead, undefined);
                    if (file !== gitFile) return Effect.void;
                    return Deferred.isDone(restored).pipe(
                      Effect.flatMap((done) => {
                        checkedBeforeRestore ||= !done;
                        return Deferred.await(restored);
                      }),
                    );
                  }),
                ),
            }),
          );
          const adminDir = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          recordPath = `${fixture.config.stateDir}/storage-cleanup-leftovers.json`;
          gitFile = `${adminDir}/gitdir`;
          const leasePath = mode === "multi" ? `${fixture.worktree}-primary` : fixture.worktree;
          yield* fixture.fs.remove(fixture.worktree, { recursive: true });
          yield* fixture.fs.writeFileString(
            recordPath,
            JSON.stringify([
              {
                adminDir,
                ...(mode === "multi" ? { leasePath } : {}),
                entry: {
                  kind: "worktree",
                  outcome: "failed",
                  reason: "Removal did not finish",
                  path: fixture.worktree,
                  projectPath: fixture.repo,
                  threadId: null,
                  threadTitle: null,
                  bytes: null,
                  files: null,
                },
              },
            ]),
          );
          fixture.setThreads([]);
          const source = mode === "same-repository" ? `${fixture.repo}-linked` : fixture.repo;
          const replacement =
            mode === "same-repository"
              ? `${fixture.config.worktreesDir}/alternate/feature`
              : fixture.worktree;
          if (mode === "same-repository") {
            yield* fixture.command(fixture.repo, [
              "worktree",
              "add",
              "-b",
              "recovery-source",
              source,
            ]);
            yield* fixture.fs.makeDirectory(`${fixture.config.worktreesDir}/alternate`, {
              recursive: true,
            });
          }
          const recover = Effect.gen(function* () {
            const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
            yield* Deferred.await(recordRead);
            yield* fixture.command(source, ["worktree", "prune"]);
            yield* fixture.command(source, ["worktree", "add", replacement, "feature"]);
            yield* Deferred.succeed(restored, undefined);
            return cleanup;
          });
          const commonDir = yield* fixture.fs.realPath(`${fixture.repo}/.git`);
          const sweep = yield* mode === "same-repository"
            ? withGitWorktreeRegistrationLeases([commonDir], recover)
            : withWorkspaceLease(leasePath, recover);
          yield* Fiber.join(sweep);
          expect(checkedBeforeRestore).toBe(false);
          expect(yield* fixture.fs.exists(adminDir)).toBe(true);
          expect(yield* fixture.fs.exists(recordPath)).toBe(false);
        }),
      ),
  );
  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = `${fixture.config.worktreesDir}/legacy-root`;
        yield* fixture.fs.writeFileString(legacyRoot, "");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: `${legacyRoot}/stored-workspace` }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([]);
        expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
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

  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = `${fixture.config.worktreesDir}/legacy-root`;
        yield* fixture.fs.writeFileString(legacyRoot, "");
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: `${legacyRoot}/stored-workspace` }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([]);
        expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
      }),
    ),
  );

  it.live("reports allocated bytes of single-link files without following symlinks", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const outside = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${outside}/external`, "must not count");
        yield* fs.writeFileString(`${outside}/store-file`, "shared ".repeat(10_000));
        yield* fs.makeDirectory(`${worktree}/node_modules/nested`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/nested/file`, "count me");
        sizes.push(yield* allocatedBytes(fs, `${worktree}/node_modules/nested/file`));
        yield* fs.link(`${outside}/store-file`, `${worktree}/node_modules/hardlinked`);
        yield* fs.symlink(outside, `${worktree}/node_modules/directory-link`);
        yield* fs.symlink(`${outside}/external`, `${worktree}/node_modules/file-link`);
        yield* fs.symlink(`${outside}/missing`, `${worktree}/node_modules/dangling-link`);
        const report = yield* service.runNow;
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes, files: null });
        expect(report.bytesFreed).toBe(bytes);
        expect(yield* fs.readFileString(`${outside}/external`)).toBe("must not count");
        expect(yield* fs.readFileString(`${outside}/store-file`)).toBe("shared ".repeat(10_000));
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.live.each(["same-device", "other-device", "no-manifest"] as const)(
    "counts the pnpm virtual store only when its store forces copies (%s)",
    (store) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "pnpm-store-" });
          const statted: string[] = [];
          const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (target) => {
                statted.push(target);
                return fs.lstat(target);
              },
              stat: (target) =>
                fs
                  .stat(target)
                  .pipe(
                    Effect.map((info) =>
                      store === "other-device" && target === storeDir
                        ? { ...info, dev: info.dev + 1n }
                        : info,
                    ),
                  ),
            }),
          );
          setPolicy("tracked-changes");
          const nodeModules = `${worktree}/node_modules`;
          yield* fs.makeDirectory(`${nodeModules}/.pnpm/pkg@1.0.0`, { recursive: true });
          yield* fs.makeDirectory(`${nodeModules}/.vite`);
          yield* fs.writeFileString(
            `${nodeModules}/.pnpm/pkg@1.0.0/index.js`,
            "clone ".repeat(10_000),
          );
          yield* fs.writeFileString(`${nodeModules}/.vite/deps.js`, "cache");
          if (store !== "no-manifest")
            yield* fs.writeFileString(
              `${nodeModules}/.modules.yaml`,
              JSON.stringify({ storeDir, virtualStoreDir: ".pnpm" }),
            );
          const counted = [
            ...(yield* fs.readDirectory(worktree)).flatMap((name) =>
              name === "node_modules" ? [] : [`${worktree}/${name}`],
            ),
            `${nodeModules}/.vite/deps.js`,
            ...(store === "no-manifest" ? [] : [`${nodeModules}/.modules.yaml`]),
            ...(store === "same-device" ? [] : [`${nodeModules}/.pnpm/pkg@1.0.0/index.js`]),
          ];
          const bytes = (yield* Effect.forEach(counted, (file) => allocatedBytes(fs, file))).reduce(
            (sum, size) => sum + size,
            0,
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed", bytes });
          expect(statted.includes(`${nodeModules}/.pnpm/pkg@1.0.0/index.js`)).toBe(
            store !== "same-device",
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
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, {}, sql).pipe(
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
          ...disabledCleanup,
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
        expect(fixture.gitInspections()).toBe(0);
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
        const { service, fs, worktree, command } = yield* cleanupFixture();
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
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live(
    "reads HEAD directly for normal branches and detached HEAD while falling back to git symbolic-ref for reftable",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const branchChangedCommands: Array<ReadonlyArray<string>> = [];
          let simulateReftableHead = false;
          const { service, worktree, command, threadBranches } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: (filePath, encoding) =>
                simulateReftableHead && path.basename(filePath) === "HEAD"
                  ? Effect.succeed("ref: refs/heads/.invalid\n")
                  : fs.readFileString(filePath, encoding),
            }),
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) => {
                if (input.operation === "StorageCleanup.branchChanged") {
                  branchChangedCommands.push(input.args);
                }
                return git.execute(input);
              },
            }),
          );

          // Switched branch: avoids symbolic-ref and keeps the worktree while reconciling branch.
          yield* command(worktree, ["switch", "-c", "renamed"]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Repository or branch changed",
          });
          expect(threadBranches()).toEqual(["renamed"]);
          expect(branchChangedCommands.some((args) => args[0] === "symbolic-ref")).toBe(false);
          expect(branchChangedCommands.some((args) => args.includes("HEAD"))).toBe(true);

          // Reftable sentinel in HEAD: falls back to symbolic-ref and still detects branch change.
          branchChangedCommands.length = 0;
          simulateReftableHead = true;
          yield* command(worktree, ["switch", "-c", "reftable-branch"]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Repository or branch changed",
          });
          expect(threadBranches()).toEqual(["reftable-branch"]);
          expect(branchChangedCommands).toContainEqual(["symbolic-ref", "--quiet", "HEAD"]);

          // Detached HEAD: avoids symbolic-ref, protects unreachable commits, and removes reachable ones.
          simulateReftableHead = false;
          branchChangedCommands.length = 0;
          yield* command(worktree, ["checkout", "--detach"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "detached unpushed\n");
          yield* command(worktree, ["commit", "-am", "detached unpushed"]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Repository or branch changed",
          });
          expect(branchChangedCommands.some((args) => args[0] === "symbolic-ref")).toBe(false);
          expect(branchChangedCommands.some((args) => args[0] === "rev-list")).toBe(true);

          branchChangedCommands.length = 0;
          yield* command(worktree, ["checkout", "--detach", "main"]);
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
          expect(branchChangedCommands.some((args) => args[0] === "symbolic-ref")).toBe(false);
          expect(branchChangedCommands.some((args) => args[0] === "rev-list")).toBe(true);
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
            ...disabledCleanup,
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
  it.live(
    "discovers trunk without a remote HEAD or tracking ref and removes an integrated worktree",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...disabledCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* command(repo, ["update-ref", "-d", "refs/remotes/origin/trunk"]);
          expect((yield* command(repo, ["for-each-ref", "refs/remotes/origin"])).stdout).toBe("");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "removed",
            reason: "No commits beyond the default branch",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "keeps worktree commits present on nondefault main but absent from advertised trunk",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...disabledCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "trunk"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* command(repo, ["push", "origin", "main:trunk"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          yield* command(repo, ["push", "origin", "feature:main"]);
          expect(
            (yield* command(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]).pipe(Effect.exit))
              ._tag,
          ).toBe("Failure");

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has commits beyond the default branch",
          });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("unmerged work\n");
        }),
      ),
  );
  it.live("keeps the worktree when the remote default is unavailable even if main exists", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeUnchanged: true,
        });
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "trunk"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        // The remote HEAD names an unborn trunk; main exists but is not its default.
        yield* command(repo, ["push", "origin", "main"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Default branch is unavailable",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live("fetches a failing default branch once per sweep and names the broken local ref", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setThreads, setStoredWorktreePaths } =
          yield* cleanupFixture({
            ...disabledCleanup,
            worktreeUnchanged: true,
          });
        const second = `${worktree}-2`;
        yield* command(repo, ["worktree", "add", "-b", "feature-2", second]);
        setStoredWorktreePaths([worktree, second]);
        setThreads([
          shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          shell({
            id: ThreadId.make("thread-2"),
            branch: "feature-2",
            worktreePath: second,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "remote only"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["reset", "--hard", "HEAD~1"]);
        yield* command(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        const trackingRef = yield* fs.readFileString(`${repo}/.git/refs/remotes/origin/main`);
        yield* fs.writeFileString(`${repo}/.git/refs/remotes/origin/main 2`, trackingRef);
        const fetchLog = `${remote}/fetches.log`;
        const uploadPack = `${remote}/upload-pack.sh`;
        yield* fs.writeFileString(
          uploadPack,
          `#!/bin/sh\necho fetch >> '${fetchLog}'\nexec git-upload-pack "$@"\n`,
        );
        yield* fs.chmod(uploadPack, 0o755);
        yield* command(repo, ["config", "remote.origin.uploadpack", uploadPack]);

        const report = yield* service.runNow;
        expect((yield* fs.readFileString(fetchLog)).trim().split("\n")).toHaveLength(1);
        expect(report.entries).toHaveLength(2);
        for (const entry of report.entries) {
          expect(entry.outcome).not.toBe("removed");
          expect(entry.reason).toContain("broken local ref");
        }
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.exists(second)).toBe(true);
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
  it.effect("removes expired terminal logs of deleted threads only", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const {
          service,
          fs,
          config,
          enableFiles,
          disable,
          setThreads,
          setDeletedThreads,
          setTerminals,
        } = yield* cleanupFixture();
        disable();
        enableFiles();
        const liveThread = shell({ id: ThreadId.make("live-thread") });
        // Base64Url of "abcdp?1" extends that of "abcdp", so the deleted id must not shadow it.
        const lookalikeLive = shell({ id: ThreadId.make("abcdp?1") });
        const deletedThread = shell({
          id: ThreadId.make("deleted-thread"),
          deletedAt: at(-DAY_MS),
        });
        const lookalikeDeleted = shell({
          id: ThreadId.make("abcdp"),
          deletedAt: at(-DAY_MS),
        });
        setThreads([liveThread, lookalikeLive]);
        const openThread = shell({
          id: ThreadId.make("deleted-but-open"),
          deletedAt: at(-DAY_MS),
        });
        setDeletedThreads([deletedThread, openThread, lookalikeDeleted]);
        const livePart = `terminal_${Base64Url.encode(liveThread.id)}`;
        const deletedPart = `terminal_${Base64Url.encode(deletedThread.id)}`;
        const protectedPart = `terminal_${Base64Url.encode(openThread.id)}`;
        const lookalikeLivePart = `terminal_${Base64Url.encode(lookalikeLive.id)}`;
        yield* setTerminals([
          {
            threadId: openThread.id,
            terminalId: "term-2",
            cwd: config.logsDir,
            worktreePath: null,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
          },
        ]);
        const dir = config.terminalLogsDir;
        yield* fs.makeDirectory(dir, { recursive: true });
        const files = {
          expiredDeleted: `${dir}/${deletedPart}_${Base64Url.encode("term-2")}.log`,
          freshDeleted: `${dir}/${deletedPart}_${Base64Url.encode("term-3")}.log`,
          expiredLive: `${dir}/${livePart}_${Base64Url.encode("term-2")}.log`,
          expiredOpen: `${dir}/${protectedPart}_${Base64Url.encode("term-2")}.log`,
          expiredLookalike: `${dir}/${lookalikeLivePart}.log`,
        };
        for (const [name, file] of Object.entries(files)) {
          yield* fs.writeFileString(file, name);
          const timestamp = name === "freshDeleted" ? NOW_MS / 1000 : 1;
          yield* fs.utimes(file, timestamp, timestamp);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
          { outcome: "removed", reason: "Removed 1 rotated log", files: 1 },
        ]);
        expect(yield* fs.exists(files.expiredDeleted)).toBe(false);
        expect(yield* fs.exists(files.freshDeleted)).toBe(true);
        expect(yield* fs.exists(files.expiredLive)).toBe(true);
        expect(yield* fs.exists(files.expiredOpen)).toBe(true);
        expect(yield* fs.exists(files.expiredLookalike)).toBe(true);
      }),
    ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles, fs } = yield* cleanupFixture();
        enableFiles();
        const index = (yield* command(worktree, [
          "rev-parse",
          "--git-path",
          "index",
        ])).stdout.trim();
        yield* fs.writeFileString(index, "invalid index");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git:");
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
              ...disabledCleanup,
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
        storageCleanup: { ...disabledCleanup, worktreeSettledAfterDays: 0 },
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

it.effect(
  "gates periodic sweeps on BackgroundPolicy host constraints while allowing manual runNow",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        let allowHostWork = false;
        const hostPolicy = {
          shouldRunHostWork: Effect.sync(() => allowHostWork),
        } as unknown as BackgroundPolicy.BackgroundPolicy["Service"];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(BackgroundPolicy.BackgroundPolicy, hostPolicy),
        );
        fixture.setSettings({
          storageCleanup: { ...disabledCleanup, worktreeSettledAfterDays: 0 },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        expect(Duration.toMillis(StorageCleanup.PERIODIC_SWEEP_INTERVAL)).toBe(30 * 60_000);
        yield* fixture.activate(Stream.empty);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("35 minutes");
        yield* fixture.service.drain;
        expect(yield* fixture.service.latestReport).toBeNull();
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);

        allowHostWork = true;
        yield* TestClock.adjust("30 minutes");
        yield* fixture.service.drain;
        const report = yield* fixture.service.latestReport;
        expect(report?.trigger).toBe("automatic");
        expect(report?.counts.removed).toBe(1);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);

it.effect(
  "does not re-sweep on unrelated session stops or terminal exits when nothing is waiting",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(
          { ...disabledCleanup, worktreeOnMerge: true, worktreeUnchanged: true },
          { autoDeleteMergedBranches: true },
        );
        // Pull request lookups only run for repositories with a remote.
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/unmerged.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "unmerged.txt"]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "unmerged"]);
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(-DAY_MS) }),
        ]);

        const release = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:unrelated-session-stop"),
          type: "provider-session.updated",
          threadId: ThreadId.make("thread-1"),
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(release)).pipe(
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

        expect(fixture.backgroundGitWorkFlags().length).toBeGreaterThan(0);
        expect(fixture.backgroundGitWorkFlags().every(Boolean)).toBe(true);
        expect(fixture.backgroundVcsProcessFlags().length).toBeGreaterThan(0);
        expect(fixture.backgroundVcsProcessFlags().every(Boolean)).toBe(true);
        expect(
          fixture.branchPullRequestCalls().every((call) => call.options?.refresh !== true),
        ).toBe(true);

        const readsAfterStartup = fixture.snapshotReads();
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(readsAfterStartup);

        yield* fixture.setTerminals([
          {
            threadId: ThreadId.make("thread-1"),
            terminalId: "term-unrelated",
            cwd: fixture.repo,
            worktreePath: null,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: DateTime.formatIso(at(0)),
          },
        ]);
        yield* fixture.closeTerminal(ThreadId.make("thread-1"), "term-unrelated");
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(readsAfterStartup);

        fixture.clearBranchPullRequestCalls();
        fixture.clearBackgroundGitWorkFlags();
        fixture.clearBackgroundVcsProcessFlags();
        yield* fixture.service.runNow;
        expect(fixture.backgroundGitWorkFlags().some((flag) => !flag)).toBe(true);
        expect(fixture.backgroundVcsProcessFlags().length).toBeGreaterThan(0);
        expect(fixture.backgroundVcsProcessFlags().some((flag) => !flag)).toBe(true);
        expect(fixture.branchPullRequestCalls().some((call) => call.options?.freshGitState)).toBe(
          true,
        );
      }),
    ),
);

it.effect(
  "does not re-sweep on unrelated session stops after a repository-level merged-branch git failure",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(disabledCleanup, { autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, [
          "remote",
          "add",
          "origin",
          `${fixture.repo}/missing-remote`,
        ]);

        const release = yield* Deferred.make<void>();
        const delivered = yield* Deferred.make<void>();
        const stopped: OrchestrationV2DomainEvent = {
          id: EventId.make("event:repo-failure-unrelated-session-stop"),
          type: "provider-session.updated",
          threadId: ThreadId.make("thread-1"),
          occurredAt: at(0),
          payload: {
            id: ProviderSessionId.make("session-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "stopped",
            cwd: fixture.worktree,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: at(-DAY_MS),
            updatedAt: at(0),
            lastError: null,
          },
        };

        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(release)).pipe(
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

        const initialReport = yield* fixture.service.latestReport;
        expect(initialReport?.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "branch",
              outcome: "failed",
              path: null,
              projectPath: fixture.repo,
            }),
          ]),
        );

        const readsAfterStartup = fixture.snapshotReads();
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(delivered);
        yield* fixture.service.drain;
        expect(fixture.snapshotReads()).toBe(readsAfterStartup);
      }),
    ),
);

it.effect("skips local status inspection for unmerged workspace checkouts", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeOnMerge: true,
        worktreeUnchanged: true,
      });
      yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/unmerged.txt`, "wip\n");
      yield* fixture.command(fixture.worktree, ["add", "unmerged.txt"]);
      yield* fixture.command(fixture.worktree, ["commit", "-m", "unmerged"]);
      const second = `${fixture.config.worktreesDir}/second`;
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
      const base = workspaceFixture();
      const workspace = {
        ...base,
        projectId: ProjectId.make("project-1"),
        resources: base.resources.map((resource, index) => ({
          ...resource,
          checkoutRoot: index === 0 ? fixture.worktree : second,
        })),
        bindings: base.bindings.map((binding, index) => ({
          ...binding,
          sourcePathAtBind: fixture.repo,
          executionPath: index === 0 ? fixture.worktree : second,
          launchBranch: index === 0 ? "feature" : "second",
        })),
      };
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          status: "completed",
          settledAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* fixture.service.runNow;
      expect(report.counts.removed).toBe(0);
      expect(fixture.statusCommands()).toBe(0);
    }),
  ),
);

it.effect("retries an occupancy-blocked workspace group when its terminal closes", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeSettledAfterDays: 1,
      });
      const second = `${fixture.config.worktreesDir}/second`;
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
      const base = workspaceFixture();
      const workspace = {
        ...base,
        projectId: ProjectId.make("project-1"),
        resources: base.resources.map((resource, index) => ({
          ...resource,
          checkoutRoot: index === 0 ? fixture.worktree : second,
        })),
        bindings: base.bindings.map((binding, index) => ({
          ...binding,
          sourcePathAtBind: fixture.repo,
          executionPath: index === 0 ? fixture.worktree : second,
          launchBranch: index === 0 ? "feature" : "second",
        })),
      };
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          status: "completed",
          settledAt: at(-2 * DAY_MS),
        }),
      ]);
      yield* fixture.setTerminals([
        {
          threadId: ThreadId.make("thread-1"),
          terminalId: "term-workspace",
          cwd: second,
          worktreePath: second,
          status: "running",
          pid: 1,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "Terminal",
          updatedAt: DateTime.formatIso(at(0)),
        },
      ]);
      yield* fixture.activate(Stream.empty);
      const [initial] = yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runCollect,
      );
      yield* fixture.service.drain;
      expect(initial?.counts.removed).toBe(0);
      expect(fixture.workspaceRemovals()).toBe(0);

      // Closing the blocking terminal immediately schedules a retry sweep that removes the group.
      yield* fixture.closeTerminal(ThreadId.make("thread-1"), "term-workspace");
      yield* fixture.service.drain;
      expect(fixture.workspaceRemovals()).toBe(1);
    }),
  ),
);

/** A complete managed workspace whose checkouts point at the fixture's two worktrees. */
const workspaceOnFixture = (fixture: {
  repo: string;
  worktree: string;
  config: { worktreesDir: string };
}) => {
  const base = workspaceFixture();
  const second = `${fixture.config.worktreesDir}/second`;
  return {
    second,
    workspace: {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: base.resources.map((resource, index) => ({
        ...resource,
        checkoutRoot: index === 0 ? fixture.worktree : second,
      })),
      bindings: base.bindings.map((binding, index) => ({
        ...binding,
        sourcePathAtBind: fixture.repo,
        executionPath: index === 0 ? fixture.worktree : second,
        launchBranch: index === 0 ? "feature" : "second",
      })),
    },
    base,
  };
};

it.effect("skips worktree inventory when no automatic cleanup rule is due", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeAfterDays: 8 });
      const { second, workspace } = workspaceOnFixture(fixture);
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          status: "completed",
          createdAt: at(-DAY_MS),
        }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(fixture.workspaceListCalls()).toBe(0);
      expect(fixture.workspaceRemovals()).toBe(0);
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          kind: "worktree",
          outcome: "kept",
          reason: "No cleanup rule is due",
        }),
      );
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect("skips worktree inventory for borrowed workspace checkouts", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeUnchanged: true });
      const { second, workspace } = workspaceOnFixture(fixture);
      yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace: {
            ...workspace,
            resources: workspace.resources.map((resource) => ({
              ...resource,
              ownership: "borrowed" as const,
            })),
          },
          status: "completed",
          settledAt: at(-2 * DAY_MS),
        }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(fixture.workspaceListCalls()).toBe(0);
      expect(fixture.workspaceRemovals()).toBe(0);
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          kind: "worktree",
          outcome: "kept",
          reason: "Borrowed repositories cannot be removed.",
        }),
      );
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect(
  "skips worktree inventory while a terminal holds the workspace and retries after it closes",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeUnchanged: true });
        const { second, workspace } = workspaceOnFixture(fixture);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            workspace,
            status: "completed",
            settledAt: at(-2 * DAY_MS),
          }),
        ]);
        yield* fixture.setTerminals([
          {
            threadId: ThreadId.make("thread-1"),
            terminalId: "term-workspace",
            cwd: fixture.worktree,
            worktreePath: fixture.worktree,
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: DateTime.formatIso(at(0)),
          },
        ]);
        const first = yield* fixture.service.runNow;
        expect(fixture.workspaceListCalls()).toBe(0);
        expect(first.entries).toContainEqual(
          expect.objectContaining({ kind: "worktree", outcome: "kept", reason: "Open terminal" }),
        );
        // Closing the terminal schedules a retry sweep; no extra manual sweep should be needed.
        yield* fixture.closeTerminal(ThreadId.make("thread-1"), "term-workspace");
        yield* fixture.service.drain;
        expect(fixture.workspaceRemovals()).toBe(1);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect("skips worktree inventory when every workspace checkout is missing", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({ ...disabledCleanup, worktreeUnchanged: true });
      const base = workspaceFixture();
      fixture.setThreads([
        shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace: {
            ...base,
            projectId: ProjectId.make("project-1"),
            resources: base.resources.map((resource) => ({
              ...resource,
              checkoutRoot: `${fixture.config.worktreesDir}/missing-${resource.name}`,
            })),
          },
          status: "completed",
          settledAt: at(-2 * DAY_MS),
        }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(fixture.workspaceListCalls()).toBe(0);
      expect(fixture.workspaceRemovals()).toBe(0);
      expect(report.entries.some((entry) => entry.threadId === ThreadId.make("thread-1"))).toBe(
        false,
      );
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

const mergedPullRequestList = (
  entries: ReadonlyArray<{ headBranch: string }>,
  truncated = false,
): PullRequestListResult =>
  ({
    viewers: {},
    providers: [
      {
        host: "github.com",
        kind: "github",
        searchesOnHost: true,
        projectCount: 1,
        configured: true,
        detail: null,
      },
    ],
    entries: entries.map((entry, index) => ({
      provider: "github",
      host: "github.com",
      projectId: ProjectId.make("project-1"),
      projectTitle: "Project",
      repository: "owner/repo",
      number: index + 1,
      title: "Merged",
      url: `https://github.com/owner/repo/pull/${index + 1}`,
      author: null,
      headBranch: entry.headBranch,
      baseBranch: "main",
      state: "merged",
      isDraft: false,
      mergeability: "mergeable",
      additions: 0,
      deletions: 0,
      createdAt: DateTime.formatIso(at(-DAY_MS)),
      updatedAt: DateTime.formatIso(at(-DAY_MS)),
      viewerReviewRequested: false,
      labels: [],
    })),
    errors: [],
    truncated,
    nextCursors: {},
  }) as unknown as PullRequestListResult;

it.effect("retains deferred branches and rotates automatic PR checks across sweeps", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture(disabledCleanup, { autoDeleteMergedBranches: true });
      yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
      yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "unmerged"]);
      for (let index = 0; index < 34; index++)
        yield* fixture.command(fixture.repo, ["branch", `pending-${index}`, "feature"]);
      fixture.setPullRequestListResult(mergedPullRequestList([], true));
      yield* fixture.activate(Stream.empty);
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      const first = fixture.branchPullRequestCalls().map((call) => call.branch);
      expect(first).toHaveLength(32);
      const deferred = (yield* fixture.service.latestReport)?.entries.filter(
        (entry) => entry.reason === "Remote merge verification budget exhausted",
      );
      expect(deferred).toHaveLength(3);
      expect(deferred?.every((entry) => entry.outcome === "kept")).toBe(true);
      fixture.clearBranchPullRequestCalls();
      yield* TestClock.adjust(StorageCleanup.PERIODIC_SWEEP_INTERVAL);
      yield* fixture.service.drain;
      expect(fixture.branchPullRequestCalls().map((call) => call.branch)).toEqual(
        deferred?.map((entry) => entry.path),
      );
      fixture.clearBranchPullRequestCalls();
      yield* fixture.service.runNow;
      expect(fixture.branchPullRequestCalls()).toHaveLength(35);
      expect(
        (yield* fixture.command(fixture.repo, ["branch", "--list", "pending-*"])).stdout
          .trim()
          .split("\n"),
      ).toHaveLength(34);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect("skips per-branch pull request lookups for branches absent from the merged list", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.disable();
      fixture.setSettings({ autoDeleteMergedBranches: true });
      yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
      yield* fixture.command(fixture.worktree, ["add", "."]);
      yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
      fixture.setPullRequestListResult(mergedPullRequestList([]));
      yield* fixture.service.runNow;
      expect(fixture.pullRequestListCalls()).toBe(1);
      expect(fixture.branchPullRequestCalls()).toHaveLength(0);
      expect(
        (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
      ).toContain("feature");
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect("skips branch pull request lookups for repositories without a remote", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.disable();
      fixture.setSettings({ autoDeleteMergedBranches: true });
      yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
      yield* fixture.command(fixture.worktree, ["add", "."]);
      yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
      // Even a listing that names the branch cannot make a remote-less repo delete it.
      fixture.setPullRequestListResult(mergedPullRequestList([{ headBranch: "feature" }]));
      yield* fixture.service.runNow;
      expect(fixture.pullRequestListCalls()).toBe(0);
      expect(fixture.branchPullRequestCalls()).toHaveLength(0);
      expect(
        (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
      ).toContain("feature");
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect(
  "reuses unmerged branch pull request lookups across automatic sweeps until manual refresh",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
        // Truncated list without "feature" caches the unmerged check across sweeps, then bypasses
        // immediately once "feature" appears in the merged PR list.
        fixture.setPullRequestListResult({
          ...mergedPullRequestList([{ headBranch: "other" }]),
          truncated: true,
        });
        const triggerSecondSweep = yield* Deferred.make<void>();
        const secondDelivered = yield* Deferred.make<void>();
        const triggerThirdSweep = yield* Deferred.make<void>();
        const thirdDelivered = yield* Deferred.make<void>();
        const deleted = (id: string) =>
          ({
            id: EventId.make(id),
            type: "thread.deleted",
            threadId: ThreadId.make(id),
            occurredAt: at(1_000),
            payload: shell({ id: ThreadId.make(id) }),
          }) as unknown as OrchestrationV2DomainEvent;
        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(triggerSecondSweep)).pipe(
            Stream.flatMap(() => Stream.make(deleted("event:cache-second-sweep"))),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(secondDelivered, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(
              Stream.fromEffect(Deferred.await(triggerThirdSweep)).pipe(
                Stream.flatMap(() => Stream.make(deleted("event:cache-third-sweep"))),
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(thirdDelivered, undefined)).pipe(Stream.drain),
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
        expect(fixture.branchPullRequestCalls()).toHaveLength(1);

        fixture.clearBranchPullRequestCalls();
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerSecondSweep, undefined);
        yield* Deferred.await(secondDelivered);
        yield* fixture.service.drain;
        expect(fixture.branchPullRequestCalls()).toHaveLength(0);

        fixture.setPullRequestListResult(mergedPullRequestList([{ headBranch: "feature" }]));
        // Advance past the 15-minute mergedPrBranchesCache TTL while remaining inside the 6-hour
        // unmergedBranchPrCache TTL so the refreshed merged PR list triggers an immediate recheck.
        yield* TestClock.adjust("15 minutes");
        yield* Deferred.succeed(triggerThirdSweep, undefined);
        yield* Deferred.await(thirdDelivered);
        yield* fixture.service.drain;
        expect(fixture.branchPullRequestCalls()).toHaveLength(1);

        fixture.clearBranchPullRequestCalls();
        yield* fixture.service.runNow;
        expect(fixture.branchPullRequestCalls()).toHaveLength(1);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect("skips post-merge base synchronization for non-git project roots without failing", () => {
  const warnings: string[] = [];
  const captureWarnings = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn" || logLevel === "Error") {
        warnings.push(String(message));
      }
    }),
  ]);
  return runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.disable();
      const nonGitRoot = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-non-git-" });
      fixture.setProjectRoots([nonGitRoot]);
      yield* fixture.activate(
        Stream.empty,
        Stream.make({
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/99",
          number: 99,
          baseBranch: "main",
          mergedAt: DateTime.formatIso(at(0)),
        }),
      );
      yield* fixture.service.drain;
      expect(warnings).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(cleanupTestLayer, captureWarnings)), Effect.scoped),
  );
});

it.effect("reclaims the oldest provider logs above the total quota while keeping recent ones", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.disable();
      fixture.enableFiles();
      const directory = fixture.config.providerLogsDir;
      yield* fixture.fs.makeDirectory(directory, { recursive: true });
      const mebibyte = 1024 * 1024;
      const writes = [
        { name: "events.old.log", ageDays: 3 },
        { name: "events.mid.log", ageDays: 2 },
        { name: "events.recent.log", ageDays: 0 },
      ];
      for (const { name, ageDays } of writes) {
        const file = `${directory}/${name}`;
        yield* fixture.fs.writeFileString(file, "");
        // Sparse files keep the 50 MiB sizes instant to create.
        yield* fixture.fs.truncate(file, 50 * mebibyte);
        const seconds = NOW_MS / 1000 - (ageDays * DAY_MS) / 1000 - 60;
        yield* fixture.fs.utimes(file, seconds, seconds);
      }
      const report = yield* fixture.service.runNow;
      // 150 MiB is above the 128 MiB quota, so only the oldest file goes.
      expect(yield* fixture.fs.exists(`${directory}/events.old.log`)).toBe(false);
      expect(yield* fixture.fs.exists(`${directory}/events.mid.log`)).toBe(true);
      expect(yield* fixture.fs.exists(`${directory}/events.recent.log`)).toBe(true);
      expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
        { outcome: "removed", files: 1 },
      ]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.live(
  "prunes completed workspace_preparations rows while retaining in-progress preparations",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, {}, sql);
        fixture.setThreads([]);
        const boundId = ThreadId.make("bound-thread");
        const deletedId = ThreadId.make("deleted-thread");
        const pendingId = ThreadId.make("pending-thread");
        const unboundReadyId = ThreadId.make("unbound-ready-thread");
        const staleAsyncSetupId = ThreadId.make("stale-async-setup-thread");
        const insertThread = (id: ThreadId, deletedAt: string | null, workspace: unknown) =>
          sql`INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, deleted_at, payload_json)
              VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                      '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', ${deletedAt}, ${JSON.stringify({ id, workspace })})`;
        yield* insertThread(boundId, null, { id: "rev-1", resources: [] });
        yield* insertThread(deletedId, "2026-06-02T00:00:00Z", null);
        yield* insertThread(pendingId, null, null);
        yield* insertThread(unboundReadyId, null, null);
        yield* insertThread(staleAsyncSetupId, null, { id: "rev-2", resources: [] });
        const prep = (ready: boolean, setup: string) =>
          JSON.stringify({ resources: [{ path: "/tmp/wt", ready, setup }] });
        yield* sql`INSERT INTO workspace_preparations VALUES (${boundId}, ${prep(true, "done")})`;
        yield* sql`INSERT INTO workspace_preparations VALUES (${deletedId}, ${prep(true, "done")})`;
        yield* sql`INSERT INTO workspace_preparations VALUES (${pendingId}, ${prep(false, "pending")})`;
        yield* sql`INSERT INTO workspace_preparations VALUES (${unboundReadyId}, ${prep(true, "done")})`;
        yield* sql`INSERT INTO workspace_preparations VALUES (${staleAsyncSetupId}, ${prep(true, "running")})`;
        yield* fixture.service.runNow;
        const remaining = (yield* sql<{
          thread_id: string;
        }>`SELECT thread_id FROM workspace_preparations ORDER BY thread_id`).map(
          (row) => row.thread_id,
        );
        expect(remaining).toEqual([pendingId, unboundReadyId]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
);

it.live(
  "exempts setup markers, .vite-hooks, tool caches, and symlinked .env under any-local-files while preserving real local files",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeKeepWhen: "any-local-files",
          worktreeAfterDays: 1,
        });
        const { fs, repo, worktree, command, service } = fixture;
        yield* fs.writeFileString(
          `${repo}/.gitignore`,
          ".t3/\n.vite-hooks/\n.env\n.generated/\n.expo/\n.astro/\n*.tsbuildinfo\n.DS_Store\n",
        );
        for (const pkg of ["apps/mobile", "apps/marketing", "apps/web"]) {
          yield* fs.makeDirectory(`${repo}/${pkg}`, { recursive: true });
          yield* fs.writeFileString(`${repo}/${pkg}/README.md`, `${pkg}\n`);
        }
        yield* command(repo, ["add", ".gitignore", "apps"]);
        yield* command(repo, ["commit", "-m", "ignore tooling"]);
        yield* command(worktree, ["merge", "main"]);
        yield* fs.writeFileString(`${repo}/.env`, "MAIN_ENV=1\n");
        yield* fs.makeDirectory(`${worktree}/.t3`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/.t3/setup-done`, "");
        yield* fs.makeDirectory(`${worktree}/.vite-hooks/_`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/.vite-hooks/_/hook`, "");
        yield* fs.makeDirectory(`${worktree}/apps/mobile/.generated`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/apps/mobile/.generated/bundle.js`, "gen");
        yield* fs.makeDirectory(`${worktree}/apps/mobile/.expo`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/apps/mobile/.expo/types.d.ts`, "expo");
        yield* fs.makeDirectory(`${worktree}/apps/marketing/.astro`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/apps/marketing/.astro/types.d.ts`, "astro");
        yield* fs.makeDirectory(`${worktree}/apps/web`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/apps/web/tsconfig.tsbuildinfo`, "{}");
        yield* fs.writeFileString(`${worktree}/.DS_Store`, "finder");
        yield* fs.symlink(`${repo}/.env`, `${worktree}/.env`);

        // A worktree with custom data inside .t3/ must still be retained under any-local-files.
        yield* fs.makeDirectory(`${worktree}/.t3/userdata`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/.t3/userdata/state.sqlite`, "db");
        const kept = yield* service.runNow;
        expect(kept.entries.find((entry) => entry.kind === "worktree")).toMatchObject({
          outcome: "kept",
          reason: "Has ignored files (.t3/)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);

        // Once only setup markers, tool caches, and symlinked .env remain, cleanup removes it.
        yield* fs.remove(`${worktree}/.t3/userdata`, { recursive: true });
        const removed = yield* service.runNow;
        expect(removed.entries.find((entry) => entry.kind === "worktree")).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.readFileString(`${repo}/.env`)).toBe("MAIN_ENV=1\n");
      }),
    ),
);

it.effect(
  "reclaims a settled isolated subagent worktree after worktreeSubagentSettledAfterDays only once its parent settles",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeSettledAfterDays: 7,
        worktreeSubagentSettledAfterDays: 1,
      });
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "subagent commit\n");
      yield* fixture.command(fixture.worktree, ["commit", "-am", "subagent commit"]);
      const parent = shell({
        branch: "parent-branch",
        settledAt: null,
        status: "completed",
      });
      const child = shell({
        id: ThreadId.make("subagent-thread"),
        branch: "feature",
        worktreePath: fixture.worktree,
        settledAt: at(-2 * DAY_MS),
        updatedAt: at(-2 * DAY_MS),
        status: "completed",
        lineage: {
          parentThreadId: parent.id,
          rootThreadId: parent.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, parent]);

      // Parent is still unsettled: keep the subagent worktree.
      const whileParentActive = yield* fixture.service.runNow;
      expect(whileParentActive.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
        outcome: "kept",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);

      // Pinned archived root or freshly archived root must also keep the subagent worktree.
      fixture.setThreads([
        child,
        {
          ...parent,
          archivedAt: at(-2 * DAY_MS),
          pinnedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        },
      ]);
      const whileRootPinned = yield* fixture.service.runNow;
      expect(whileRootPinned.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
        outcome: "kept",
      });

      fixture.setThreads([
        child,
        { ...parent, archivedAt: at(-10 * 60 * 1_000), updatedAt: at(-10 * 60 * 1_000) },
      ]);
      const whileRootFreshlyArchived = yield* fixture.service.runNow;
      expect(
        whileRootFreshlyArchived.entries.find((entry) => entry.threadId === child.id),
      ).toMatchObject({
        outcome: "kept",
      });

      // A pinned nested sibling sharing the same worktree also prevents removal.
      const nestedPinned = shell({
        id: ThreadId.make("nested-subagent-thread"),
        branch: "feature",
        worktreePath: fixture.worktree,
        settledAt: at(-2 * DAY_MS),
        pinnedAt: at(-2 * DAY_MS),
        updatedAt: at(-2 * DAY_MS),
        status: "completed",
        lineage: {
          parentThreadId: child.id,
          rootThreadId: parent.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([
        child,
        nestedPinned,
        { ...parent, settledAt: at(-2 * DAY_MS), updatedAt: at(-2 * DAY_MS) },
      ]);
      const whileSiblingPinned = yield* fixture.service.runNow;
      expect(whileSiblingPinned.entries.find((entry) => entry.threadId === child.id)).toMatchObject(
        {
          outcome: "kept",
        },
      );

      // Once the parent also settled >= 1 day ago, remove the subagent worktree (branch stays).
      fixture.setThreads([
        child,
        { ...parent, settledAt: at(-2 * DAY_MS), updatedAt: at(-2 * DAY_MS) },
      ]);
      const afterParentSettled = yield* fixture.service.runNow;
      expect(afterParentSettled.entries.find((entry) => entry.threadId === child.id)).toMatchObject(
        {
          outcome: "removed",
          reason: "Subagent settled for 2 days",
        },
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(
        (yield* fixture.command(fixture.repo, ["rev-parse", "feature"])).stdout.trim(),
      ).not.toBe("");
    }).pipe(Effect.provide(cleanupTestLayer)),
);

it.effect(
  "reclaims a workspace-group isolated subagent after worktreeSubagentSettledAfterDays once its root settles",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeSettledAfterDays: 7,
          worktreeSubagentSettledAfterDays: 1,
        });
        const { second, workspace } = workspaceOnFixture(fixture);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
        const parent = shell({
          branch: "parent-branch",
          settledAt: null,
          status: "completed",
        });
        const subagent = shell({
          id: ThreadId.make("workspace-subagent-thread"),
          branch: "feature",
          worktreePath: fixture.worktree,
          workspace,
          settledAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          status: "completed",
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([subagent, parent]);

        const whileParentActive = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(0);
        expect(
          whileParentActive.entries.find((entry) => entry.threadId === subagent.id),
        ).toMatchObject({
          outcome: "kept",
        });

        fixture.setThreads([
          subagent,
          { ...parent, settledAt: at(-2 * DAY_MS), updatedAt: at(-2 * DAY_MS) },
        ]);
        const afterRootSettled = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(
          afterRootSettled.entries.find((entry) => entry.threadId === subagent.id),
        ).toMatchObject({
          outcome: "removed",
        });
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "removes an isolated subagent worktree whose commit was cherry-picked onto its parent's squash-merged pull request",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...disabledCleanup,
        worktreeOnMerge: true,
        worktreeSettledAfterDays: 7,
      });
      const { repo, worktree, command, fs } = fixture;
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      yield* fs.writeFileString(`${worktree}/tracked.txt`, "cherry-picked subagent work\n");
      yield* command(worktree, ["commit", "-am", "subagent work"]);
      // Parent cherry-picks the subagent commit (rewriting SHA) and squash-merges its PR.
      yield* command(repo, ["branch", "parent-branch", "main"]);
      yield* command(repo, ["checkout", "parent-branch"]);
      yield* fs.writeFileString(`${repo}/parent-extra.txt`, "parent work\n");
      yield* command(repo, ["add", "parent-extra.txt"]);
      yield* command(repo, ["commit", "-m", "parent commit"]);
      yield* command(repo, ["cherry-pick", "feature"]);
      const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
      yield* command(repo, ["checkout", "main"]);
      yield* command(repo, ["merge", "--squash", "parent-branch"]);
      yield* command(repo, ["commit", "-m", "squash parent PR"]);
      yield* command(repo, ["push", "origin", "main"]);
      fixture.setBranchPullRequests({
        "parent-branch": {
          number: 99,
          title: "Parent PR",
          url: "https://github.com/example/repo/pull/99",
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
        settledAt: at(-2 * 60 * 60 * 1_000),
        updatedAt: at(-2 * 60 * 60 * 1_000),
      });
      const child = shell({
        id: ThreadId.make("child-cherry"),
        branch: "feature",
        worktreePath: worktree,
        status: "completed",
        settledAt: at(-2 * 60 * 60 * 1_000),
        updatedAt: at(-2 * 60 * 60 * 1_000),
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
        reason: "Parent's pull request was merged",
      });
      expect(yield* fs.exists(worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
);

it.effect(
  "cleans detached HEAD managed workspaces safely while protecting unreachable commits and in-progress operations",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
          worktreeSettledAfterDays: 7,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        const { second, workspace } = workspaceOnFixture(fixture);
        yield* command(repo, ["worktree", "add", "-b", "second", second]);
        const settledThread = shell({
          branch: "feature",
          worktreePath: worktree,
          workspace,
          status: "completed",
          settledAt: at(-2 * 60 * 60 * 1_000),
          updatedAt: at(-2 * 60 * 60 * 1_000),
        });
        fixture.setThreads([settledThread]);

        // Unreachable detached commit without a merged PR must be kept even when settled past retention.
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "detached unpushed\n");
        yield* command(worktree, ["commit", "-am", "detached unpushed"]);
        const detachedSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        fixture.setThreads([
          { ...settledThread, settledAt: at(-10 * DAY_MS), updatedAt: at(-10 * DAY_MS) },
        ]);
        const keptUnreachable = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(0);
        expect(
          keptUnreachable.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });

        // Once a merged PR matches that exact detached commit, worktreeOnMerge allows cleanup.
        fixture.setBranchPullRequests({
          "detached-pr": {
            number: 101,
            title: "Detached PR",
            url: "https://github.com/example/repo/pull/101",
            baseRef: "main",
            headRef: "detached-pr",
            headSha: detachedSha,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const removedMergedDetached = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(
          removedMergedDetached.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({ outcome: "removed" });

        // Reachable detached checkout on main: unsettled top-level thread stays kept even if main matches a merged PR.
        yield* command(worktree, ["checkout", "--detach", "main"]);
        const mainSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        fixture.setBranchPullRequests({
          "main-pr": {
            number: 102,
            title: "Main PR",
            url: "https://github.com/example/repo/pull/102",
            baseRef: "main",
            headRef: "main-pr",
            headSha: mainSha,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.setThreads([{ ...settledThread, settledAt: null, updatedAt: at(-60 * 1_000) }]);
        const keptUnsettled = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(
          keptUnsettled.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({ outcome: "kept" });

        // Active bisect or a bisect started before removal must keep the detached checkout.
        fixture.setThreads([settledThread]);
        yield* command(worktree, ["bisect", "start"]);
        const keptBisect = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(
          keptBisect.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        yield* command(worktree, ["bisect", "reset"]);

        fixture.beforeWorkspaceRemoval(
          command(worktree, ["bisect", "start"]).pipe(Effect.orDie, Effect.asVoid),
        );
        const racedBisect = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(
          racedBisect.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({
          outcome: "failed",
          reason: "Detached worktree state changed since inspection.",
        });
        yield* command(worktree, ["bisect", "reset"]);
        fixture.beforeWorkspaceRemoval(Effect.void);

        // Clean reachable detached checkout on settled thread is removed under worktreeUnchanged.
        const removedReachable = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(2);
        expect(
          removedReachable.entries.find((entry) => entry.threadId === settledThread.id),
        ).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the default branch",
        });
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

const detachedSharedWorkspaceFixture = () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const fixture = yield* cleanupFixture({
      ...disabledCleanup,
      worktreeUnchanged: true,
      worktreeSettledAfterDays: 7,
    });
    yield* fixture.command(fixture.worktree, ["checkout", "--detach", "main"]);
    const realWorktree = yield* fixture.fs.realPath(fixture.worktree);
    const base = workspaceFixture();
    const sharedWorkspace = {
      ...base,
      projectId: ProjectId.make("project-1"),
      resources: [{ ...base.resources[0]!, checkoutRoot: realWorktree }],
      bindings: [
        {
          ...base.bindings[0]!,
          sourcePathAtBind: fixture.repo,
          executionPath: realWorktree,
          launchBranch: null,
        },
      ],
    };
    return { fixture, realWorktree, sharedWorkspace };
  });

it.effect(
  "deduplicates Git checks across multiple idle threads sharing a detached-HEAD workspace group",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fixture, realWorktree, sharedWorkspace } = yield* detachedSharedWorkspaceFixture();
        const settledAt = at(-2 * 60 * 60 * 1_000);
        fixture.setThreads(
          [1, 2, 3, 4].map((index) =>
            shell({
              id: ThreadId.make(`shared-detached-${index}`),
              branch: null,
              worktreePath: realWorktree,
              workspace: sharedWorkspace,
              status: "completed",
              settledAt,
              updatedAt: settledAt,
            }),
          ),
        );

        const report = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(1);
        expect(report.entries.some((entry) => entry.outcome === "removed")).toBe(true);
        // One cached inspection across all four members plus one pre-removal check for detached HEAD.
        expect(fixture.branchChangedChecks()).toBe(2);
        expect(fixture.localChangesChecks()).toBe(1);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "skips Git checks for a detached-HEAD workspace group when any member thread is running",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { fixture, realWorktree, sharedWorkspace } = yield* detachedSharedWorkspaceFixture();
        const settledAt = at(-2 * 60 * 60 * 1_000);
        fixture.setThreads([
          shell({
            id: ThreadId.make("shared-detached-idle-1"),
            branch: null,
            worktreePath: realWorktree,
            workspace: sharedWorkspace,
            status: "completed",
            settledAt,
            updatedAt: settledAt,
          }),
          shell({
            id: ThreadId.make("shared-detached-idle-2"),
            branch: null,
            worktreePath: realWorktree,
            workspace: sharedWorkspace,
            status: "completed",
            settledAt,
            updatedAt: settledAt,
          }),
          shell({
            id: ThreadId.make("shared-detached-running"),
            branch: null,
            worktreePath: realWorktree,
            status: "running",
          }),
        ]);

        const report = yield* fixture.service.runNow;
        expect(fixture.workspaceRemovals()).toBe(0);
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            kind: "worktree",
            outcome: "kept",
            reason: "Thread is running or has pending work",
          }),
        );
        expect(fixture.branchChangedChecks()).toBe(0);
        expect(fixture.localChangesChecks()).toBe(0);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.live(
  "removes deleted threads' detached worktrees, leftover branches, empty containers, and Git refs while protecting live thread state",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(
          {
            ...disabledCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: true,
          },
          {},
          sql,
        );
        const { fs, repo, command, service } = fixture;
        const worktreesDir = yield* fs.realPath(fixture.config.worktreesDir);
        const projectId = ProjectId.make("project-1");
        yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Project', ${repo}, '[]', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')
        `;

        // 1. Deleted detached-HEAD workspace thread with local changes inside a workspace-<uuid> container + .DS_Store.
        const detachedContainer = `${worktreesDir}/workspace-11111111-1111-4111-8111-111111111111`;
        const detachedCheckout = `${detachedContainer}/repo`;
        yield* fs.makeDirectory(detachedContainer, { recursive: true });
        yield* command(repo, ["worktree", "add", "--detach", detachedCheckout]);
        yield* fs.writeFileString(`${detachedCheckout}/tracked.txt`, "dirty deleted edit\n");
        yield* fs.writeFileString(`${detachedContainer}/.DS_Store`, "finder");
        const detachedIdentity =
          yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver.pipe(
            Effect.flatMap((resolver) => resolver.inspect(detachedCheckout)),
            Effect.provide(WorkspaceRepositoryResolver.layer.pipe(Layer.provide(cleanupTestLayer))),
          );
        const commonDir = detachedIdentity.commonDir;
        const detachedRevisionId = WorkspaceRevisionId.make("rev-deleted-detached");
        const detachedWorkspace = {
          ...workspaceFixture(),
          id: detachedRevisionId,
          projectId,
          resources: [
            {
              ...workspaceFixture().resources[0]!,
              checkoutRoot: detachedCheckout,
              ownership: "managed" as const,
              identity: detachedIdentity,
            },
          ],
          bindings: [
            {
              ...workspaceFixture().bindings[0]!,
              sourcePathAtBind: repo,
              executionPath: detachedCheckout,
              launchBranch: null,
            },
          ],
        };
        const deletedDetachedThread = shell({
          id: ThreadId.make("deleted-detached"),
          projectId,
          branch: null,
          worktreePath: detachedCheckout,
          workspace: detachedWorkspace,
          deletedAt: at(-DAY_MS),
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${deletedDetachedThread.id}, ${projectId}, 'Detached deleted', 'codex', 'full-access', 'default',
            '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z',
            ${JSON.stringify(deletedDetachedThread)}
          )
        `;
        yield* command(repo, [
          "update-ref",
          `refs/t3/workspace-baselines/${detachedRevisionId}/0`,
          "HEAD",
        ]);

        // 2. Previously deleted thread whose worktree is already gone, leaving an orphaned local branch,
        //    empty container, snapshot row, and cleanup ref.
        const emptyContainer = `${worktreesDir}/workspace-22222222-2222-4222-8222-222222222222`;
        const goneCheckout = `${emptyContainer}/repo`;
        yield* fs.makeDirectory(emptyContainer, { recursive: true });
        yield* fs.writeFileString(`${emptyContainer}/.DS_Store`, "finder");
        yield* fs.utimes(emptyContainer, 1, 1);
        yield* command(repo, ["branch", "deleted-leftover-branch", "main"]);
        yield* command(repo, ["branch", "shared-live-branch", "main"]);
        const deletedGoneThread = shell({
          id: ThreadId.make("deleted-gone"),
          projectId,
          branch: "deleted-leftover-branch",
          worktreePath: goneCheckout,
          deletedAt: at(-DAY_MS),
        });
        const liveThread = shell({
          id: ThreadId.make("live-thread"),
          projectId,
          branch: "shared-live-branch",
          worktreePath: `${worktreesDir}/live-thread-wt`,
        });
        const deletedSharingLiveBranch = shell({
          id: ThreadId.make("deleted-sharing-live"),
          projectId,
          branch: "shared-live-branch",
          worktreePath: `${worktreesDir}/deleted-sharing-wt`,
          deletedAt: at(-DAY_MS),
        });
        for (const row of [deletedGoneThread, deletedSharingLiveBranch]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              ${row.id}, ${projectId}, ${row.title}, 'codex', 'full-access', 'default',
              '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z',
              ${JSON.stringify(row)}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${liveThread.id}, ${projectId}, ${liveThread.title}, 'codex', 'full-access', 'default',
            '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', NULL,
            ${JSON.stringify(liveThread)}
          )
        `;
        const deadCleanupRef = "refs/t3/worktree-cleanup/dead-group/0";
        const liveCleanupRef = "refs/t3/worktree-cleanup/live-group/0";
        yield* command(repo, ["update-ref", deadCleanupRef, "HEAD"]);
        yield* command(repo, ["update-ref", liveCleanupRef, "HEAD"]);
        yield* sql`
          INSERT INTO managed_worktree_snapshots VALUES (
            'dead-group',
            ${JSON.stringify({
              id: "dead-group",
              threads: [{ id: deletedGoneThread.id }],
              resources: [
                {
                  removed: true,
                  branch: "deleted-leftover-branch",
                  ref: deadCleanupRef,
                  identity: {
                    checkoutRoot: goneCheckout,
                    gitDir: `${commonDir}/wt/dead`,
                    commonDir,
                  },
                },
              ],
            })}
          )
        `;
        yield* sql`
          INSERT INTO managed_worktree_snapshots VALUES (
            'live-group',
            ${JSON.stringify({
              id: "live-group",
              threads: [{ id: liveThread.id }],
              resources: [
                {
                  removed: true,
                  branch: "shared-live-branch",
                  ref: liveCleanupRef,
                  identity: {
                    checkoutRoot: liveThread.worktreePath,
                    gitDir: `${commonDir}/wt/live`,
                    commonDir,
                  },
                },
              ],
            })}
          )
        `;

        // 3. Multi-hop deleted fork ancestry keeps workspace baseline refs alive.
        const forkRootRevisionId = WorkspaceRevisionId.make("rev-fork-root");
        const forkRootThread = shell({
          id: ThreadId.make("fork-root"),
          projectId,
          workspace: {
            ...workspaceFixture(),
            id: forkRootRevisionId,
            projectId,
            resources: [
              {
                ...workspaceFixture().resources[0]!,
                checkoutRoot: `${worktreesDir}/fork-root-wt`,
                ownership: "managed",
                identity: { ...detachedIdentity, checkoutRoot: `${worktreesDir}/fork-root-wt` },
              },
            ],
            bindings: [
              {
                ...workspaceFixture().bindings[0]!,
                sourcePathAtBind: repo,
                executionPath: `${worktreesDir}/fork-root-wt`,
                launchBranch: null,
              },
            ],
          },
          deletedAt: at(-DAY_MS),
        });
        const forkIntermediateThread = shell({
          id: ThreadId.make("fork-intermediate"),
          projectId,
          forkedFrom: { type: "run", threadId: forkRootThread.id, runId: RunId.make("run-fork-1") },
          deletedAt: at(-DAY_MS),
        });
        const forkChildThread = shell({
          id: ThreadId.make("fork-child"),
          projectId,
          forkedFrom: {
            type: "run",
            threadId: forkIntermediateThread.id,
            runId: RunId.make("run-fork-2"),
          },
        });
        for (const row of [forkRootThread, forkIntermediateThread]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              ${row.id}, ${projectId}, ${row.title}, 'codex', 'full-access', 'default',
              '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z',
              ${JSON.stringify(row)}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${forkChildThread.id}, ${projectId}, ${forkChildThread.title}, 'codex', 'full-access', 'default',
            '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', NULL,
            ${JSON.stringify(forkChildThread)}
          )
        `;
        yield* command(repo, [
          "update-ref",
          `refs/t3/workspace-baselines/${forkRootRevisionId}/0`,
          "HEAD",
        ]);

        fixture.setThreads([liveThread, forkChildThread]);
        const report = yield* service.runNow;

        expect(yield* fs.exists(detachedCheckout)).toBe(false);
        expect(yield* fs.exists(detachedContainer)).toBe(false);
        expect(yield* fs.exists(emptyContainer)).toBe(false);
        expect(
          report.entries.some(
            (entry) =>
              entry.kind === "branch" &&
              entry.path === "deleted-leftover-branch" &&
              entry.outcome === "removed",
          ),
        ).toBe(true);
        const refExists = (refName: string) =>
          command(repo, ["show-ref", "--verify", refName]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        expect(yield* refExists("refs/heads/deleted-leftover-branch")).toBe(false);
        expect(yield* refExists("refs/heads/shared-live-branch")).toBe(true);
        expect(yield* refExists("refs/heads/main")).toBe(true);
        expect(yield* refExists(`refs/t3/workspace-baselines/${detachedRevisionId}/0`)).toBe(false);
        expect(yield* refExists(`refs/t3/workspace-baselines/${forkRootRevisionId}/0`)).toBe(true);
        expect(yield* refExists(deadCleanupRef)).toBe(false);
        expect(yield* refExists(liveCleanupRef)).toBe(true);
        expect(yield* sql`SELECT group_id FROM managed_worktree_snapshots`).toEqual([
          { group_id: "live-group" },
        ]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
);

it.live("deduplicates protected SQL rows and skips tracing on resolveCommonDir cache hits", () => {
  // Install the tracer before constructing the worker to observe spans inside the sweep fiber.
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let liveRevisionBranchesQuery = "";
      const fixture = yield* cleanupFixture(
        {
          ...disabledCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        },
        {},
        new Proxy(sql, {
          apply(target, thisArg, args) {
            const text = args[0].join("");
            if (
              text.includes("FROM orchestration_v2_projection_workspace_revisions w") &&
              text.includes("SELECT DISTINCT")
            )
              liveRevisionBranchesQuery = text;
            return Reflect.apply(target, thisArg, args);
          },
        }),
      );
      const { fs, repo, command, service } = fixture;
      const worktreesDir = yield* fs.realPath(fixture.config.worktreesDir);
      const projectId = ProjectId.make("project-1");
      yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Project', ${repo}, '[]', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')
        `;
      const commonDir = `${repo}/.git`;

      yield* command(repo, ["branch", "protected-live-branch", "main"]);
      yield* command(repo, ["branch", "protected-revision-branch", "main"]);
      yield* command(repo, ["branch", "protected-prep-branch", "main"]);
      yield* command(repo, ["branch", "deleted-stale-branch-a", "main"]);
      yield* command(repo, ["branch", "deleted-stale-branch-b", "main"]);

      const liveRevisionId = WorkspaceRevisionId.make("rev-live-shared");
      const baseWorkspace = workspaceFixture();
      const liveWorkspace = {
        ...baseWorkspace,
        id: liveRevisionId,
        projectId,
        resources: [
          {
            ...baseWorkspace.resources[0]!,
            checkoutRoot: `${worktreesDir}/live-wt-shared`,
            ownership: "managed" as const,
            identity: {
              ...baseWorkspace.resources[0]!.identity,
              checkoutRoot: `${worktreesDir}/live-wt-shared`,
              gitDir: `${commonDir}/worktrees/live-wt-shared`,
              commonDir,
            },
          },
        ],
        bindings: [
          {
            ...baseWorkspace.bindings[0]!,
            sourcePathAtBind: repo,
            executionPath: `${worktreesDir}/live-wt-shared`,
            launchBranch: "protected-live-branch",
          },
        ],
      };

      const liveThreads: OrchestrationV2ThreadShell[] = [];
      for (let index = 0; index < 5; index += 1) {
        const liveThread = shell({
          id: ThreadId.make(`live-thread-${index}`),
          projectId,
          branch: "protected-live-branch",
          worktreePath: `${worktreesDir}/live-wt-${index}`,
          workspace: {
            ...liveWorkspace,
            id: WorkspaceRevisionId.make(`rev-row-${index % 4}`),
          },
        });
        liveThreads.push(liveThread);
        yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              ${liveThread.id}, ${projectId}, ${liveThread.title}, 'codex', 'full-access', 'default',
              '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', NULL,
              ${JSON.stringify(liveThread)}
            )
          `;
      }

      for (let index = 0; index < 4; index += 1) {
        const revisionId = WorkspaceRevisionId.make(`rev-row-${index}`);
        const revisionPayload = JSON.stringify({
          id: revisionId,
          resources: [
            {
              id: baseWorkspace.resources[0]!.id,
              checkoutRoot: `${worktreesDir}/live-wt-shared`,
              identity: { commonDir },
            },
          ],
          bindings: [
            {
              resourceId: baseWorkspace.bindings[0]!.resourceId,
              launchBranch: "protected-revision-branch",
            },
            {
              resourceId: baseWorkspace.bindings[0]!.resourceId,
              launchBranch: null,
            },
          ],
        });
        yield* sql`
            INSERT INTO orchestration_v2_projection_workspace_revisions (revision_id, payload_json)
            VALUES (${revisionId}, ${revisionPayload})
          `;
      }
      yield* sql`
          INSERT INTO orchestration_v2_projection_workspace_revisions (revision_id, payload_json)
          VALUES (
            'rev-historical',
            ${JSON.stringify({
              id: "rev-historical",
              resources: [
                {
                  id: baseWorkspace.resources[0]!.id,
                  checkoutRoot: `${worktreesDir}/historical-wt`,
                  identity: { commonDir },
                },
              ],
              bindings: [
                {
                  resourceId: baseWorkspace.bindings[0]!.resourceId,
                  launchBranch: "deleted-stale-branch-a",
                },
              ],
            })}
          )
        `;
      yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            'malformed-live-thread', ${projectId}, 'malformed', 'codex', 'full-access', 'default',
            '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', NULL,
            '{not-json'
          )
        `;
      yield* sql`
          INSERT INTO workspace_preparations (thread_id, payload_json)
          VALUES (
            ${liveThreads[0]!.id},
            ${JSON.stringify({
              resources: [
                { source: { identity: { commonDir } }, branch: "protected-prep-branch" },
                { source: { identity: { commonDir } }, branch: "protected-prep-branch" },
                { source: { identity: { commonDir } }, branch: null },
              ],
            })}
          )
        `;

      const deletedBranches = [
        "deleted-stale-branch-a",
        "deleted-stale-branch-b",
        "protected-live-branch",
        "protected-revision-branch",
        "protected-prep-branch",
      ];
      for (const [index, branch] of deletedBranches.entries()) {
        const deletedThread = shell({
          id: ThreadId.make(`deleted-thread-${index}`),
          projectId,
          branch,
          worktreePath: `${worktreesDir}/deleted-wt-${index}`,
          deletedAt: at(-DAY_MS),
        });
        yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, deleted_at, payload_json
            ) VALUES (
              ${deletedThread.id}, ${projectId}, ${deletedThread.title}, 'codex', 'full-access', 'default',
              '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z',
              ${JSON.stringify(deletedThread)}
            )
          `;
      }

      fixture.setThreads(liveThreads);
      const report = yield* service.runNow;

      expect(report.counts.failed).toBe(0);
      const refExists = (refName: string) =>
        command(repo, ["show-ref", "--verify", refName]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      expect(yield* refExists("refs/heads/protected-live-branch")).toBe(true);
      expect(yield* refExists("refs/heads/protected-revision-branch")).toBe(true);
      expect(yield* refExists("refs/heads/protected-prep-branch")).toBe(true);
      expect(yield* refExists("refs/heads/deleted-stale-branch-a")).toBe(false);
      expect(yield* refExists("refs/heads/deleted-stale-branch-b")).toBe(false);

      const resolveSpans = spans.filter(
        (span) => span.name === "StorageCleanup.resolveDeletedBranchRepository",
      );
      expect(spans.some((span) => span.name === "StorageCleanup.sweep")).toBe(true);
      expect(resolveSpans.length).toBeGreaterThan(0);
      expect(resolveSpans.length).toBeLessThanOrEqual(2);
      expect(liveRevisionBranchesQuery).not.toBe("");
      const liveRevisionPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${liveRevisionBranchesQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      expect(liveRevisionPlan).toContain(
        "SEARCH w USING INDEX sqlite_autoindex_orchestration_v2_projection_workspace_revisions_1 (revision_id=?)",
      );
      expect(liveRevisionPlan).not.toMatch(/\bSCAN w\b/);
    }).pipe(Effect.withTracer(tracer), Effect.provide(Sqlite.layerMemory)),
  );
});

it.effect("invalidates only the merged repository in unmergedBranchPrCache on merge events", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.disable();
      fixture.setSettings({ autoDeleteMergedBranches: true });
      yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
      yield* fixture.command(fixture.worktree, ["add", "."]);
      yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);

      const repoB = yield* fixture.fs.realPath(
        yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-b-" }),
      );
      yield* fixture.command(repoB, ["init", "-b", "main"]);
      yield* fixture.command(repoB, ["config", "user.email", "cleanup@example.test"]);
      yield* fixture.command(repoB, ["config", "user.name", "Cleanup test"]);
      yield* fixture.fs.writeFileString(`${repoB}/tracked.txt`, "original\n");
      yield* fixture.command(repoB, ["add", "."]);
      yield* fixture.command(repoB, ["commit", "-m", "initial"]);
      yield* fixture.command(repoB, ["remote", "add", "origin", repoB]);
      const worktreeB = `${fixture.config.worktreesDir}/feature-b`;
      yield* fixture.command(repoB, ["worktree", "add", "-b", "feature-b", worktreeB]);
      yield* fixture.fs.writeFileString(`${worktreeB}/feature-b.txt`, "wip\n");
      yield* fixture.command(worktreeB, ["add", "."]);
      yield* fixture.command(worktreeB, ["commit", "-m", "wip"]);

      fixture.setProjectRoots([fixture.repo, repoB]);
      fixture.setThreads([
        shell({
          id: ThreadId.make("thread-1"),
          projectId: ProjectId.make("project-1"),
          branch: "feature",
          worktreePath: fixture.worktree,
        }),
        shell({
          id: ThreadId.make("thread-2"),
          projectId: ProjectId.make("project-2"),
          branch: "feature-b",
          worktreePath: worktreeB,
        }),
      ]);
      fixture.setPullRequestListResult({
        ...mergedPullRequestList([{ headBranch: "other" }]),
        truncated: true,
      });

      const triggerMerge = yield* Deferred.make<void>();
      const mergeDelivered = yield* Deferred.make<void>();
      yield* fixture.activate(
        Stream.empty,
        Stream.fromEffect(Deferred.await(triggerMerge)).pipe(
          Stream.map(() => ({
            projectId: ProjectId.make("project-1"),
            repository: "owner/repo",
            url: "https://github.com/owner/repo/pull/99",
            number: 99,
            baseBranch: "main",
            mergedAt: DateTime.formatIso(at(0)),
          })),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(mergeDelivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      expect(
        fixture
          .branchPullRequestCalls()
          .map((call) => call.branch)
          .sort(),
      ).toEqual(["feature", "feature-b"]);

      const queriedRepositories = new Set<string>();
      fixture.setBeforeGitExecute((input) =>
        Effect.sync(() => {
          if (input.operation === "StorageCleanup.mainBranches") queriedRepositories.add(input.cwd);
        }),
      );
      fixture.clearBranchPullRequestCalls();
      yield* TestClock.adjust("1 minute");
      yield* Deferred.succeed(triggerMerge, undefined);
      yield* Deferred.await(mergeDelivered);
      yield* fixture.service.drain;
      expect(queriedRepositories).toEqual(new Set([fixture.repo]));
      expect(fixture.branchPullRequestCalls().map((call) => call.branch)).toEqual(["feature"]);

      queriedRepositories.clear();
      fixture.clearBranchPullRequestCalls();
      yield* fixture.service.runNow;
      expect(queriedRepositories).toEqual(new Set([fixture.repo, repoB]));
      expect(
        fixture
          .branchPullRequestCalls()
          .map((call) => call.branch)
          .sort(),
      ).toEqual(["feature", "feature-b"]);
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect.each(["merge", "domain"] as const)(
  "invalidates only the merged branch in unmergedBranchPrCache when headBranch is known (%s)",
  (source) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);

        const worktreeOther = `${fixture.config.worktreesDir}/feature-other`;
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "-b",
          "feature-other",
          worktreeOther,
        ]);
        yield* fixture.fs.writeFileString(`${worktreeOther}/feature-other.txt`, "wip\n");
        yield* fixture.command(worktreeOther, ["add", "."]);
        yield* fixture.command(worktreeOther, ["commit", "-m", "wip"]);

        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            branch: "feature",
            worktreePath: fixture.worktree,
          }),
          shell({
            id: ThreadId.make("thread-2"),
            projectId: ProjectId.make("project-1"),
            branch: "feature-other",
            worktreePath: worktreeOther,
          }),
        ]);
        fixture.setPullRequestListResult({
          ...mergedPullRequestList([{ headBranch: "other" }]),
          truncated: true,
        });

        const triggerMerge = yield* Deferred.make<void>();
        const mergeDelivered = yield* Deferred.make<void>();
        const mergedAt = DateTime.formatIso(at(0));
        const mergeEvent: PullRequestService.PullRequestMergeEvent = {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/99",
          number: 99,
          baseBranch: "main",
          headBranch: "feature",
          mergedAt,
        };
        const domainEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("merged-feature"),
          threadId: ThreadId.make("thread-1"),
          occurredAt: at(0),
          type: "thread.pull-request-link-updated",
          payload: {
            host: "github.com",
            repository: "owner/repo",
            number: 99,
            url: mergeEvent.url,
            source: "manual",
            linkedAt: mergedAt,
            stack: null,
            snapshot: {
              state: "merged",
              title: "Merged",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: mergedAt,
              syncedAt: mergedAt,
              mergedAt,
            },
          },
        };
        const gatedStream = <A>(event: A) =>
          Stream.fromEffect(Deferred.await(triggerMerge)).pipe(
            Stream.map(() => event),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(mergeDelivered, undefined)).pipe(Stream.drain),
            ),
          );
        yield* fixture.activate(
          source === "domain" ? gatedStream(domainEvent) : Stream.empty,
          source === "merge" ? gatedStream(mergeEvent) : Stream.empty,
        );
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        expect(
          fixture
            .branchPullRequestCalls()
            .map((call) => call.branch)
            .sort(),
        ).toEqual(["feature", "feature-other"]);

        fixture.clearBranchPullRequestCalls();
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerMerge, undefined);
        yield* Deferred.await(mergeDelivered);
        yield* fixture.service.drain;
        expect(fixture.branchPullRequestCalls().map((call) => call.branch)).toEqual(["feature"]);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "reuses unmergedCommitPrCache across automatic sweeps until TTL, clock rollback, or manual refresh",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        let allowPeriodicSweep = true;
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
          worktreeSettledAfterDays: null,
        }).pipe(
          Effect.provideService(BackgroundPolicy.BackgroundPolicy, {
            shouldRunHostWork: Effect.sync(() => allowPeriodicSweep),
          } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]),
        );
        const { repo, worktree, command, fs } = fixture;
        const path = yield* Path.Path;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);

        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "detached work\n");
        yield* command(worktree, ["commit", "-am", "detached work"]);
        const headSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();

        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            branch: "t3/review-pr-1",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const sweepQueue = yield* Queue.unbounded<{
          readonly event: OrchestrationV2DomainEvent;
          readonly delivered: Deferred.Deferred<void>;
        }>();
        let sweepCounter = 0;
        const triggerAutomaticSweep = Effect.gen(function* () {
          sweepCounter += 1;
          const delivered = yield* Deferred.make<void>();
          const id = `event:commit-pr-cache-${sweepCounter}`;
          yield* Queue.offer(sweepQueue, {
            event: {
              id: EventId.make(id),
              type: "thread.deleted",
              threadId: ThreadId.make(id),
              occurredAt: at(0),
              payload: shell({ id: ThreadId.make(id) }),
            } as unknown as OrchestrationV2DomainEvent,
            delivered,
          });
          yield* Deferred.await(delivered);
          yield* fixture.service.drain;
        });

        yield* fixture.activate(
          Stream.fromQueue(sweepQueue).pipe(
            Stream.flatMap(({ event, delivered }) =>
              Stream.make(event).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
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
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: undefined },
        ]);

        // Second consecutive periodic sweep reuses the cached null lookup.
        fixture.clearCommitPullRequestCalls();
        yield* TestClock.adjust("30 minutes");
        yield* fixture.service.drain;
        expect(fixture.commitPullRequestCalls()).toHaveLength(0);

        // Disable further periodic timer sweeps so large clock jumps below stay single-sweep.
        allowPeriodicSweep = false;

        // pullRequest === null stays cached for 6 hours across automatic sweeps.
        yield* TestClock.setTime(NOW_MS + 5 * 60 * 60_000);
        yield* triggerAutomaticSweep;
        expect(fixture.commitPullRequestCalls()).toHaveLength(0);

        // Expires once 6 hours have elapsed.
        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000);
        yield* triggerAutomaticSweep;
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: undefined },
        ]);

        // A backwards wall-clock jump invalidates the entry cached at +6h.
        fixture.clearCommitPullRequestCalls();
        yield* TestClock.setTime(NOW_MS + 5 * 60 * 60_000);
        yield* triggerAutomaticSweep;
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: undefined },
        ]);

        // Manual runNow clears the cache and probes with { refresh: true }; an open PR is cached for 15 minutes.
        const openAtMs = NOW_MS + 5 * 60 * 60_000 + 60_000;
        yield* TestClock.setTime(openAtMs);
        fixture.setBranchPullRequests({
          "pr-open": {
            number: 42,
            title: "Open PR",
            url: "https://github.com/example/repo/pull/42",
            baseRef: "main",
            headRef: "pr-open",
            headSha,
            state: "open",
            repositoryKey: null,
            updatedAt: "2026-06-10T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.clearCommitPullRequestCalls();
        yield* fixture.service.runNow;
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: { refresh: true } },
        ]);

        fixture.clearCommitPullRequestCalls();
        yield* TestClock.setTime(openAtMs + 10 * 60_000);
        yield* triggerAutomaticSweep;
        expect(fixture.commitPullRequestCalls()).toHaveLength(0);

        yield* TestClock.setTime(openAtMs + 15 * 60_000);
        yield* triggerAutomaticSweep;
        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: undefined },
        ]);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "clears unmergedCommitPrCache on merge events and cleans up merged detached worktrees",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
          worktreeSettledAfterDays: null,
        });
        const { repo, worktree, command, fs } = fixture;
        const path = yield* Path.Path;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);

        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "detached work\n");
        yield* command(worktree, ["commit", "-am", "detached work"]);
        const headSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();

        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            branch: "t3/review-pr-1",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const triggerMerge = yield* Deferred.make<void>();
        const mergeDelivered = yield* Deferred.make<void>();
        yield* fixture.activate(
          Stream.empty,
          Stream.fromEffect(Deferred.await(triggerMerge)).pipe(
            Stream.map(() => ({
              projectId: ProjectId.make("project-1"),
              repository: "owner/repo",
              url: "https://github.com/owner/repo/pull/99",
              number: 99,
              baseBranch: "main",
              mergedAt: DateTime.formatIso(at(0)),
            })),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(mergeDelivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        expect(fixture.commitPullRequestCalls()).toHaveLength(1);
        expect(yield* fs.exists(worktree)).toBe(true);

        fixture.setBranchPullRequests({
          "pr-merged": {
            number: 99,
            title: "Merged PR",
            url: "https://github.com/owner/repo/pull/99",
            baseRef: "main",
            headRef: "pr-merged",
            headSha,
            state: "merged",
            repositoryKey: null,
            updatedAt: DateTime.formatIso(at(0)),
          } as GitManager.GitBranchPullRequest,
        });
        fixture.clearCommitPullRequestCalls();
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerMerge, undefined);
        yield* Deferred.await(mergeDelivered);
        yield* fixture.service.drain;

        expect(fixture.commitPullRequestCalls()).toEqual([
          { cwd: path.resolve(repo), commit: headSha, options: undefined },
        ]);
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect("reads the thread snapshot once per sweep across branch and worktree cleanup", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({ autoDeleteMergedBranches: true });
      yield* fixture.command(fixture.repo, ["branch", "merged-unused"]);
      const report = yield* fixture.service.runNow;
      expect(report.counts.failed).toBe(0);
      expect(fixture.snapshotReads()).toBe(1);
    }).pipe(Effect.provide(cleanupTestLayer)),
  ),
);

it.effect("delays the first automatic sweep after startup while manual sweeps still run", () =>
  runCleanupTest(
    Effect.gen(function* () {
      yield* TestClock.setTime(
        NOW_MS - Duration.toMillis(StorageCleanup.AUTOMATIC_SWEEP_STARTUP_DELAY),
      );
      const fixture = yield* cleanupFixture(
        disabledCleanup,
        {},
        undefined,
        StorageCleanup.AUTOMATIC_SWEEP_STARTUP_DELAY,
      );
      fixture.disable();
      fixture.setThreads([]);
      yield* fixture.activate(Stream.empty);
      yield* TestClock.adjust("74 seconds");
      yield* Effect.yieldNow;
      expect(yield* fixture.service.latestReport).toBeNull();

      const manual = yield* fixture.service.runNow;
      expect(manual.trigger).toBe("manual");
      yield* TestClock.adjust("1 second");
      yield* fixture.service.drain;
      expect((yield* fixture.service.latestReport)?.trigger).toBe("automatic");
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  ),
);

it.effect(
  "reuses mergedPrBranchesCache across automatic sweeps until manual refresh, TTL expiry, or merge",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
        // Non-truncated empty listing leaves unmergedBranchPrCache empty while populating mergedPrBranchesCache.
        fixture.setPullRequestListResult(mergedPullRequestList([]));

        const triggerSecondSweep = yield* Deferred.make<void>();
        const secondDelivered = yield* Deferred.make<void>();
        const triggerTtlSweep = yield* Deferred.make<void>();
        const ttlDelivered = yield* Deferred.make<void>();
        const triggerPostManualSweep = yield* Deferred.make<void>();
        const postManualDelivered = yield* Deferred.make<void>();
        const triggerMerge = yield* Deferred.make<void>();
        const mergeDelivered = yield* Deferred.make<void>();
        const deleted = (id: string) =>
          ({
            id: EventId.make(id),
            type: "thread.deleted",
            threadId: ThreadId.make(id),
            occurredAt: at(1_000),
            payload: shell({ id: ThreadId.make(id) }),
          }) as unknown as OrchestrationV2DomainEvent;
        const mergeEvent: PullRequestService.PullRequestMergeEvent = {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/99",
          number: 99,
          baseBranch: "main",
          headBranch: "feature",
          mergedAt: DateTime.formatIso(at(0)),
        };

        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(triggerSecondSweep)).pipe(
            Stream.flatMap(() => Stream.make(deleted("event:merged-cache-2"))),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(secondDelivered, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(
              Stream.fromEffect(Deferred.await(triggerTtlSweep)).pipe(
                Stream.flatMap(() => Stream.make(deleted("event:merged-cache-ttl"))),
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(ttlDelivered, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
            Stream.concat(
              Stream.fromEffect(Deferred.await(triggerPostManualSweep)).pipe(
                Stream.flatMap(() => Stream.make(deleted("event:merged-cache-post-manual"))),
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(postManualDelivered, undefined)).pipe(
                    Stream.drain,
                  ),
                ),
              ),
            ),
          ),
          Stream.fromEffect(Deferred.await(triggerMerge)).pipe(
            Stream.map(() => mergeEvent),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(mergeDelivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );

        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(1);
        expect(fixture.branchPullRequestCalls()).toHaveLength(0);

        // Consecutive automatic sweep within TTL reuses mergedPrBranchesCache.
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerSecondSweep, undefined);
        yield* Deferred.await(secondDelivered);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(1);

        // Merge event invalidates mergedPrBranchesCache even when unmergedBranchPrCache is empty.
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerMerge, undefined);
        yield* Deferred.await(mergeDelivered);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(2);

        // TTL expiry (15 minutes) invalidates mergedPrBranchesCache on the next automatic sweep.
        yield* TestClock.adjust("15 minutes");
        yield* Deferred.succeed(triggerTtlSweep, undefined);
        yield* Deferred.await(ttlDelivered);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(3);

        // Manual runNow() clears mergedPrBranchesCache and queries pullRequests.list directly.
        yield* fixture.service.runNow;
        expect(fixture.pullRequestListCalls()).toBe(4);

        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggerPostManualSweep, undefined);
        yield* Deferred.await(postManualDelivered);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(5);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "does not cache pullRequests.list results with errors or no configured provider in mergedPrBranchesCache",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);

        // Leave pullRequestListResult unset initially so list() returns errors.
        const triggers = yield* Effect.forEach([1, 2, 3, 4, 5], () => Deferred.make<void>());
        const delivered = yield* Effect.forEach([1, 2, 3, 4, 5], () => Deferred.make<void>());
        const deleted = (id: string) =>
          ({
            id: EventId.make(id),
            type: "thread.deleted",
            threadId: ThreadId.make(id),
            occurredAt: at(1_000),
            payload: shell({ id: ThreadId.make(id) }),
          }) as unknown as OrchestrationV2DomainEvent;

        let eventStream: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
        for (let i = 0; i < triggers.length; i += 1) {
          const trigger = triggers[i]!;
          const ack = delivered[i]!;
          eventStream = Stream.concat(
            eventStream,
            Stream.fromEffect(Deferred.await(trigger)).pipe(
              Stream.flatMap(() => Stream.make(deleted(`event:uncached-${i}`))),
              Stream.concat(Stream.fromEffect(Deferred.succeed(ack, undefined)).pipe(Stream.drain)),
            ),
          );
        }

        yield* fixture.activate(eventStream);
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(1);

        // Errors are not cached.
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggers[0]!, undefined);
        yield* Deferred.await(delivered[0]!);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(2);

        // Unconfigured provider results are not cached.
        const base = mergedPullRequestList([]);
        fixture.setPullRequestListResult({
          ...base,
          providers: base.providers.map((provider) => ({ ...provider, configured: false })),
        } as unknown as PullRequestListResult);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggers[1]!, undefined);
        yield* Deferred.await(delivered[1]!);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(3);

        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggers[2]!, undefined);
        yield* Deferred.await(delivered[2]!);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(4);

        // Once configured and error-free, the next sweep populates mergedPrBranchesCache.
        fixture.setPullRequestListResult(mergedPullRequestList([]));
        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggers[3]!, undefined);
        yield* Deferred.await(delivered[3]!);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(5);

        yield* TestClock.adjust("1 minute");
        yield* Deferred.succeed(triggers[4]!, undefined);
        yield* Deferred.await(delivered[4]!);
        yield* fixture.service.drain;
        expect(fixture.pullRequestListCalls()).toBe(5);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "reuses sweepMergedCommitsByBase across branch and worktree cleanup and short-circuits head === base",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeUnchanged: true,
          worktreeOnMerge: true,
          worktreeSettledAfterDays: null,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);

        // Worktree 1 (`feature`): sits at `main` (head === base).
        // Worktrees 2..4 (`merged-1..3`): distinct commits merged via --no-ff so head !== base.
        const merged1 = `${fixture.config.worktreesDir}/merged-1`;
        const merged2 = `${fixture.config.worktreesDir}/merged-2`;
        const merged3 = `${fixture.config.worktreesDir}/merged-3`;
        const detachedMerged = `${fixture.config.worktreesDir}/detached-merged`;
        const unmerged = `${fixture.config.worktreesDir}/unmerged`;

        yield* command(repo, ["worktree", "add", "-b", "merged-1", merged1]);
        yield* fs.writeFileString(`${merged1}/m1a.txt`, "m1a\n");
        yield* command(merged1, ["add", "."]);
        yield* command(merged1, ["commit", "-m", "merged 1a"]);
        const detachedMergedSha = (yield* command(merged1, ["rev-parse", "HEAD"])).stdout.trim();
        yield* fs.writeFileString(`${merged1}/m1b.txt`, "m1b\n");
        yield* command(merged1, ["add", "."]);
        yield* command(merged1, ["commit", "-m", "merged 1b"]);

        yield* command(repo, ["worktree", "add", "-b", "merged-2", merged2]);
        yield* fs.writeFileString(`${merged2}/m2.txt`, "m2\n");
        yield* command(merged2, ["add", "."]);
        yield* command(merged2, ["commit", "-m", "merged 2"]);

        yield* command(repo, ["worktree", "add", "-b", "merged-3", merged3]);
        yield* fs.writeFileString(`${merged3}/m3.txt`, "m3\n");
        yield* command(merged3, ["add", "."]);
        yield* command(merged3, ["commit", "-m", "merged 3"]);

        yield* command(repo, ["merge", "--no-ff", "merged-1", "-m", "merge merged-1"]);
        yield* command(repo, ["merge", "--no-ff", "merged-2", "-m", "merge merged-2"]);
        yield* command(repo, ["merge", "--no-ff", "merged-3", "-m", "merge merged-3"]);
        yield* command(repo, ["push", "-u", "origin", "main"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);

        // Detached at an intermediate commit of `merged-1`: merged into `main`, not in `refs/heads/*`.
        yield* command(repo, ["worktree", "add", "--detach", detachedMerged, detachedMergedSha]);

        yield* command(repo, ["worktree", "add", "-b", "unmerged", unmerged]);
        yield* fs.writeFileString(`${unmerged}/u.txt`, "unmerged\n");
        yield* command(unmerged, ["add", "."]);
        yield* command(unmerged, ["commit", "-m", "unmerged"]);

        const threadSpecs = [
          { id: "thread-same", branch: "feature", worktreePath: worktree },
          { id: "thread-m1", branch: "merged-1", worktreePath: merged1 },
          { id: "thread-m2", branch: "merged-2", worktreePath: merged2 },
          { id: "thread-m3", branch: "merged-3", worktreePath: merged3 },
          { id: "thread-detached", branch: "detached-merged", worktreePath: detachedMerged },
          { id: "thread-unmerged", branch: "unmerged", worktreePath: unmerged },
        ] as const;

        fixture.setThreads(
          threadSpecs.map((spec) =>
            shell({
              id: ThreadId.make(spec.id),
              branch: spec.branch,
              worktreePath: spec.worktreePath,
              status: "completed",
              settledAt: at(-2 * DAY_MS),
            }),
          ),
        );

        let mergedWorktreeCommitsCalls = 0;
        let mergedBranchesCalls = 0;
        let integratedBranchCalls = 0;
        fixture.setBeforeGitExecute((input) =>
          Effect.sync(() => {
            if (input.operation === "StorageCleanup.mergedWorktreeCommits") {
              mergedWorktreeCommitsCalls += 1;
            }
            if (input.operation === "StorageCleanup.mergedBranches") {
              mergedBranchesCalls += 1;
            }
            if (input.operation === "StorageCleanup.integratedBranch") {
              integratedBranchCalls += 1;
            }
          }),
        );

        // Phase 1: cleanWorktrees-only lazy batch prefetch after >= 2 non-trivial ancestor checks.
        const lazyReport = yield* fixture.service.runNow;
        expect(lazyReport.counts.failed).toBe(0);
        expect(mergedBranchesCalls).toBe(0);
        expect(mergedWorktreeCommitsCalls).toBe(1);
        // `head === base` skips merge-base and at least 2 of the 3 merged branches reuse the batch set.
        expect(integratedBranchCalls).toBeLessThanOrEqual(3);
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.exists(merged1)).toBe(false);
        expect(yield* fs.exists(merged2)).toBe(false);
        expect(yield* fs.exists(merged3)).toBe(false);
        expect(yield* fs.exists(detachedMerged)).toBe(false);
        expect(yield* fs.exists(unmerged)).toBe(true);

        // Phase 2: recreate merged worktrees and enable cleanMergedBranches so cleanWorktrees reuses
        // `sweepMergedCommitsByBase` from `cleanMergedBranches` with zero extra `for-each-ref` or
        // `merge-base` calls for merged branch worktrees.
        const mergedA = `${fixture.config.worktreesDir}/merged-a`;
        const mergedB = `${fixture.config.worktreesDir}/merged-b`;
        yield* command(repo, ["worktree", "add", "-B", "merged-1", mergedA, "merged-1"]);
        yield* command(repo, ["worktree", "add", "-B", "merged-2", mergedB, "merged-2"]);
        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-ma"),
            branch: "merged-1",
            worktreePath: mergedA,
            status: "completed",
            settledAt: at(-2 * DAY_MS),
          }),
          shell({
            id: ThreadId.make("thread-mb"),
            branch: "merged-2",
            worktreePath: mergedB,
            status: "completed",
            settledAt: at(-2 * DAY_MS),
          }),
          shell({
            id: ThreadId.make("thread-unmerged"),
            branch: "unmerged",
            worktreePath: unmerged,
            status: "completed",
            settledAt: at(-2 * DAY_MS),
          }),
        ]);
        fixture.setSettings({ autoDeleteMergedBranches: true });
        mergedWorktreeCommitsCalls = 0;
        mergedBranchesCalls = 0;
        integratedBranchCalls = 0;

        const sharedReport = yield* fixture.service.runNow;
        expect(sharedReport.counts.failed).toBe(0);
        expect(mergedBranchesCalls).toBeGreaterThanOrEqual(1);
        expect(mergedWorktreeCommitsCalls).toBe(0);
        // Only the unmerged worktree falls back to `StorageCleanup.integratedBranch`.
        expect(integratedBranchCalls).toBe(1);
        expect(yield* fs.exists(mergedA)).toBe(false);
        expect(yield* fs.exists(mergedB)).toBe(false);
        expect(yield* fs.exists(unmerged)).toBe(true);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "reuses remoteDefaultBranchCache across automatic sweeps until TTL expiry or manual runNow",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        let allowPeriodicSweep = true;
        const fixture = yield* cleanupFixture({
          ...disabledCleanup,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
          worktreeSettledAfterDays: null,
        }).pipe(
          Effect.provideService(BackgroundPolicy.BackgroundPolicy, {
            shouldRunHostWork: Effect.sync(() => allowPeriodicSweep),
          } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]),
        );
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        // Push without `remote set-head` so `refs/remotes/origin/HEAD` stays absent.
        yield* command(repo, ["push", "origin", "main"]);

        yield* fs.writeFileString(`${worktree}/wip.txt`, "unmerged\n");
        yield* command(worktree, ["add", "."]);
        yield* command(worktree, ["commit", "-m", "unmerged wip"]);

        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-2 * DAY_MS),
          }),
        ]);

        let resolveDefaultBranchCalls = 0;
        fixture.setBeforeGitExecute((input) =>
          Effect.sync(() => {
            if (input.operation === "StorageCleanup.resolveDefaultBranch") {
              resolveDefaultBranchCalls += 1;
            }
          }),
        );

        const sweepQueue = yield* Queue.unbounded<{
          readonly event: OrchestrationV2DomainEvent;
          readonly delivered: Deferred.Deferred<void>;
        }>();
        let sweepCounter = 0;
        const triggerAutomaticSweep = Effect.gen(function* () {
          sweepCounter += 1;
          const delivered = yield* Deferred.make<void>();
          const id = `event:remote-default-cache-${sweepCounter}`;
          yield* Queue.offer(sweepQueue, {
            event: {
              id: EventId.make(id),
              type: "thread.deleted",
              threadId: ThreadId.make(id),
              occurredAt: at(0),
              payload: shell({ id: ThreadId.make(id) }),
            } as unknown as OrchestrationV2DomainEvent,
            delivered,
          });
          yield* Deferred.await(delivered);
          yield* fixture.service.drain;
        });

        yield* fixture.activate(
          Stream.fromQueue(sweepQueue).pipe(
            Stream.flatMap(({ event, delivered }) =>
              Stream.make(event).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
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
        expect(resolveDefaultBranchCalls).toBe(1);

        // Consecutive periodic automatic sweep reuses `remoteDefaultBranchCache`.
        yield* TestClock.adjust("30 minutes");
        yield* fixture.service.drain;
        expect(resolveDefaultBranchCalls).toBe(1);

        // Prevent timer sweeps so jumping across the 6h TTL exercises one automatic sweep.
        allowPeriodicSweep = false;
        yield* TestClock.setTime(NOW_MS + 5 * 60 * 60_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(1);

        // Expired entry re-probes `ls-remote --symref`.
        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(2);

        // Manual runNow clears and bypasses `remoteDefaultBranchCache` without populating it.
        yield* fixture.service.runNow;
        expect(resolveDefaultBranchCalls).toBe(3);

        // Next automatic sweep repopulates the cache, then a subsequent automatic sweep hits it.
        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000 + 60_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(4);

        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000 + 120_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(4);

        // If the remote renames its default branch, a failed fetch evicts the stale cache entry so
        // the next automatic sweep re-probes `ls-remote --symref` instead of failing for the full TTL.
        yield* command(repo, ["push", "origin", "main:trunk"]);
        yield* fs.writeFileString(`${remote}/HEAD`, "ref: refs/heads/trunk\n");
        yield* command(repo, ["push", "origin", ":main"]);
        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000 + 180_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(4);

        yield* TestClock.setTime(NOW_MS + 6 * 60 * 60_000 + 240_000);
        yield* triggerAutomaticSweep;
        expect(resolveDefaultBranchCalls).toBe(5);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "reuses remoteMainHeadsCache across automatic sweeps until TTL expiry, clock rollback, merge, or manual runNow",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
        fixture.setPullRequestListResult(mergedPullRequestList([]));

        let mainBranchesCalls = 0;
        fixture.setBeforeGitExecute((input) =>
          Effect.sync(() => {
            if (input.operation === "StorageCleanup.mainBranches") {
              mainBranchesCalls += 1;
            }
          }),
        );

        const sweepQueue = yield* Queue.unbounded<{
          readonly event: OrchestrationV2DomainEvent;
          readonly delivered: Deferred.Deferred<void>;
        }>();
        const mergeQueue = yield* Queue.unbounded<{
          readonly event: PullRequestService.PullRequestMergeEvent;
          readonly delivered: Deferred.Deferred<void>;
        }>();
        let sweepCounter = 0;
        const triggerAutomaticSweep = Effect.gen(function* () {
          sweepCounter += 1;
          const delivered = yield* Deferred.make<void>();
          const id = `event:remote-main-heads-${sweepCounter}`;
          yield* Queue.offer(sweepQueue, {
            event: {
              id: EventId.make(id),
              type: "thread.deleted",
              threadId: ThreadId.make(id),
              occurredAt: at(0),
              payload: shell({ id: ThreadId.make(id) }),
            } as unknown as OrchestrationV2DomainEvent,
            delivered,
          });
          yield* Deferred.await(delivered);
          yield* fixture.service.drain;
        });

        yield* fixture.activate(
          Stream.fromQueue(sweepQueue).pipe(
            Stream.flatMap(({ event, delivered }) =>
              Stream.make(event).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
          Stream.fromQueue(mergeQueue).pipe(
            Stream.flatMap(({ event, delivered }) =>
              Stream.make(event).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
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
        expect(mainBranchesCalls).toBe(1);

        // Consecutive automatic sweep within the 2-minute TTL reuses remoteMainHeadsCache.
        yield* TestClock.adjust("1 minute");
        yield* triggerAutomaticSweep;
        expect(mainBranchesCalls).toBe(1);

        // TTL expiry (2 minutes) invalidates remoteMainHeadsCache on the next automatic sweep.
        yield* TestClock.adjust("2 minutes");
        yield* triggerAutomaticSweep;
        expect(mainBranchesCalls).toBe(2);

        // Backwards wall-clock jump invalidates remoteMainHeadsCache even within 2 minutes.
        yield* TestClock.setTime(NOW_MS + 2 * 60_000);
        yield* triggerAutomaticSweep;
        expect(mainBranchesCalls).toBe(3);

        // Merge event invalidates remoteMainHeadsCache for the repository.
        const mergeDelivered = yield* Deferred.make<void>();
        yield* TestClock.setTime(NOW_MS + 2 * 60_000 + 30_000);
        yield* Queue.offer(mergeQueue, {
          event: {
            projectId: ProjectId.make("project-1"),
            repository: "owner/repo",
            url: "https://github.com/owner/repo/pull/101",
            number: 101,
            baseBranch: "main",
            headBranch: "feature",
            mergedAt: DateTime.formatIso(at(0)),
          },
          delivered: mergeDelivered,
        });
        yield* Deferred.await(mergeDelivered);
        yield* fixture.service.drain;
        expect(mainBranchesCalls).toBe(4);

        // Manual runNow clears and bypasses remoteMainHeadsCache without populating it.
        yield* fixture.service.runNow;
        expect(mainBranchesCalls).toBe(5);

        yield* TestClock.setTime(NOW_MS + 3 * 60_000);
        yield* triggerAutomaticSweep;
        expect(mainBranchesCalls).toBe(6);

        // Automatic sweep above populated remoteMainHeadsCache; next automatic sweep reuses it.
        yield* TestClock.setTime(NOW_MS + 3 * 60_000 + 30_000);
        yield* triggerAutomaticSweep;
        expect(mainBranchesCalls).toBe(6);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "deduplicates matching merge notifications from subscribeMerges and thread.pull-request-link-updated",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
        fixture.setThreads([
          shell({
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            branch: "feature",
            worktreePath: fixture.worktree,
          }),
        ]);
        fixture.setPullRequestListResult(mergedPullRequestList([]));

        let mainBranchesCalls = 0;
        fixture.setBeforeGitExecute((input) =>
          Effect.sync(() => {
            if (input.operation === "StorageCleanup.mainBranches") {
              mainBranchesCalls += 1;
            }
          }),
        );

        const triggerMerge = yield* Deferred.make<void>();
        const triggerDomain = yield* Deferred.make<void>();
        const mergeDelivered = yield* Deferred.make<void>();
        const domainDelivered = yield* Deferred.make<void>();
        const mergedAt = DateTime.formatIso(at(0));
        const mergeEvent: PullRequestService.PullRequestMergeEvent = {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/99",
          number: 99,
          baseBranch: "main",
          headBranch: "feature",
          mergedAt,
        };
        const domainEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("merged-pr-duplicate"),
          threadId: ThreadId.make("thread-1"),
          occurredAt: at(0),
          type: "thread.pull-request-link-updated",
          payload: {
            host: "github.com",
            repository: "owner/repo",
            number: 99,
            url: mergeEvent.url,
            source: "manual",
            linkedAt: mergedAt,
            stack: null,
            snapshot: {
              state: "merged",
              title: "Merged",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: mergedAt,
              syncedAt: mergedAt,
              mergedAt,
            },
          },
        };

        yield* fixture.activate(
          Stream.fromEffect(Deferred.await(triggerDomain)).pipe(
            Stream.map(() => domainEvent),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(domainDelivered, undefined)).pipe(Stream.drain),
            ),
          ),
          Stream.fromEffect(Deferred.await(triggerMerge)).pipe(
            Stream.map(() => mergeEvent),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(mergeDelivered, undefined)).pipe(Stream.drain),
            ),
          ),
        );

        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* fixture.service.drain;
        expect(mainBranchesCalls).toBe(1);
        expect(fixture.pullRequestListCalls()).toBe(1);

        yield* TestClock.adjust("30 seconds");
        yield* Deferred.succeed(triggerMerge, undefined);
        yield* Deferred.await(mergeDelivered);
        yield* fixture.service.drain;
        expect(mainBranchesCalls).toBe(2);
        expect(fixture.pullRequestListCalls()).toBe(2);

        // A later duplicate thread PR link update for the same PR must not re-invalidate or resweep.
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.succeed(triggerDomain, undefined);
        yield* Deferred.await(domainDelivered);
        yield* fixture.service.drain;
        expect(mainBranchesCalls).toBe(2);
        expect(fixture.pullRequestListCalls()).toBe(2);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);

it.effect(
  "overlaps remote main-branch discovery with merged-PR listing when unmerged local candidates exist and skips PR listing when all branches are merged locally",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const mainBranchesStarted = yield* Deferred.make<void>();
        const prListStarted = yield* Deferred.make<void>();
        const fixture = yield* cleanupFixture();
        fixture.disable();
        fixture.setSettings({ autoDeleteMergedBranches: true });
        yield* fixture.command(fixture.repo, ["remote", "add", "origin", fixture.repo]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/feature.txt`, "wip\n");
        yield* fixture.command(fixture.worktree, ["add", "."]);
        yield* fixture.command(fixture.worktree, ["commit", "-m", "wip"]);
        fixture.setPullRequestListResult(mergedPullRequestList([]));
        fixture.setBeforeGitExecute((input) =>
          input.operation === "StorageCleanup.mainBranches"
            ? Deferred.succeed(mainBranchesStarted, undefined).pipe(
                Effect.andThen(Deferred.await(prListStarted)),
              )
            : Effect.void,
        );
        fixture.setOnPullRequestList(
          Deferred.succeed(prListStarted, undefined).pipe(
            Effect.andThen(Deferred.await(mainBranchesStarted)),
          ),
        );

        yield* fixture.service.runNow;
        expect(fixture.pullRequestListCalls()).toBe(1);

        // Once all candidate branches are merged into local main, branch cleanup skips pullRequests.list.
        fixture.setBeforeGitExecute(undefined);
        fixture.setOnPullRequestList(Effect.void);
        yield* fixture.command(fixture.repo, ["merge", "--ff-only", "feature"]);
        yield* fixture.service.runNow;
        expect(fixture.pullRequestListCalls()).toBe(1);

        // An unmerged branch checked out in the project root must not trigger speculative PR listing.
        yield* fixture.command(fixture.repo, ["checkout", "-b", "project-root-wip"]);
        yield* fixture.fs.writeFileString(`${fixture.repo}/root-wip.txt`, "wip\n");
        yield* fixture.command(fixture.repo, ["add", "."]);
        yield* fixture.command(fixture.repo, ["commit", "-m", "root wip"]);
        yield* fixture.service.runNow;
        expect(fixture.pullRequestListCalls()).toBe(1);

        // A repository without main or master must not trigger speculative PR listing either.
        yield* fixture.command(fixture.repo, ["branch", "-m", "main", "develop"]);
        yield* fixture.command(fixture.repo, ["branch", "unmerged-only", "HEAD"]);
        yield* fixture.service.runNow;
        expect(fixture.pullRequestListCalls()).toBe(1);
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
    ),
);
