import {
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type StorageCleanupSettings,
  type WorktreeKeepWhen,
} from "@t3tools/contracts/settings";
import type { TerminalMetadataStreamEvent, TerminalSummary } from "@t3tools/contracts/terminal";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercises the real setup script in a linked Git checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Link identity requires native lstat, including dangling links.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fixture paths must match the host-normalized ones the service reports, outside any Effect layer.
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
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
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { SCAN_CACHE_DIRECTORY_NAME } from "./usage/usageScanCache.ts";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { isDarwinHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { linkDirectory, symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { compactLegacyIdsInJson } from "@t3tools/provider-core/server/compactId";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "./config.ts";
import { countSpans } from "./observability/spanCounts.testkit.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { observeWorkspaceStarts, withWorkspaceProcessStart } from "./workspace/workspaceLease.ts";
import * as ParkedWork from "./orchestration-v2/ParkedWork.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import {
  queueWorktreeRelease,
  readWorktreeReleaseQueueHealth,
  recoverInterruptedWorktree,
} from "./workspace/worktreeRelease.ts";
import {
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  decodeReleaseRequest,
  encodeRequest,
  releaseDigest,
  layer as worktreeOwnershipStoreLayer,
} from "./workspace/WorktreeOwnershipStore.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { DEFAULT_MAX_OUTPUT_BYTES } from "./vcs/VcsProcess.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import {
  prepareLinkedWorktreeRemoval,
  windowsRemovalPlanName,
  windowsRemovalStage,
} from "./vcs/worktreeRemoval.ts";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  writeSetupProof,
} from "../../../scripts/lib/worktree-setup-proof.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { resultFingerprint } from "./orchestration-v2/taskResultReadEvidence.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { writeLegacySetupProof } from "./workspace/legacySetupProof.testkit.ts";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  storageCleanupActivityAt,
  storageCleanupPullRequestMerged,
  storageCleanupThreadIdle,
} from "./storageCleanup.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
// Above what one sweep repeats for its own steps, so only a span per row can reach it.
const PER_ROW_PROBE = 200;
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

  it.each(["running", "starting", "preparing", "waiting", "queued"] as const)(
    "retains a worktree while its thread is %s",
    (status) => {
      expect(
        storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while background work is pending",
    (status) => {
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
    },
  );

  it.each(["completed", "interrupted", "cancelled", "rolled_back"] as const)(
    "retains %s while a runtime request is pending",
    (status) => {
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
    },
  );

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

  it("uses V2 run activity instead of metadata refreshes for retention", () => {
    const thread = candidate();
    const runTime = at(-3 * DAY_MS);
    expect(
      storageCleanupActivityAt({ ...thread, latestRunCompletedAt: runTime, updatedAt: at(0) }),
    ).toBe(DateTime.toEpochMillis(runTime));
  });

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

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["was merged into its stack parent", { baseRef: "stack-parent" }],
    ["was merged without a reported head commit", { headSha: null }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
    ["was closed without merging", { state: "closed" }],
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
  Effect.gen(function* () {
    const isWindows = yield* HostProcess.isWindows;
    const stat = yield* fs.stat(file);
    return Option.getOrElse(
      Option.map(stat.blocks, (blocks) =>
        isWindows && blocks === 0n ? Number(stat.size) : Number(blocks) * 512,
      ),
      () => Number(stat.size),
    );
  });

// Git hides `.git` on Windows, and opening a hidden file for plain write fails with EPERM.
const overwriteGitFile = (fs: FileSystem.FileSystem, file: string, content: string) =>
  fs.truncate(file).pipe(Effect.andThen(fs.writeFileString(file, content, { flag: "r+" })));

const underWorktrees = (
  fixture: { readonly config: { readonly worktreesDir: string } },
  relative: string,
) => NodePath.resolve(fixture.config.worktreesDir, relative);

const cleanupTemplateRepos = new Map<
  boolean,
  { readonly root: string; readonly repo: string; readonly worktree: string }
>();

const toGitMetadataPath = (filePath: string) => filePath.replaceAll("\\", "/");

afterAll(async () => {
  for (const template of cleanupTemplateRepos.values()) {
    await NodeFSP.rm(template.root, { recursive: true, force: true, maxRetries: 3 });
  }
  cleanupTemplateRepos.clear();
});

const getCleanupTemplateRepo = (
  fs: FileSystem.FileSystem,
  command: (
    cwd: string,
    args: string[],
    env?: Record<string, string>,
  ) => Effect.Effect<{ readonly stdout: string }, GitCommandError>,
  managedLayout: boolean,
) =>
  Effect.gen(function* () {
    const existing = cleanupTemplateRepos.get(managedLayout);
    if (
      existing !== undefined &&
      (yield* fs.exists(existing.repo)) &&
      (yield* fs.exists(existing.worktree))
    ) {
      return existing;
    }
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "cleanup-repo-template-" }),
    );
    const templateRepo = NodePath.join(root, "repo");
    const templateWorktree = NodePath.join(root, "feature");
    yield* fs.makeDirectory(templateRepo, { recursive: true });
    // The oversized checkpoint fixture writes packed-refs directly.
    yield* command(templateRepo, ["init", "-b", "main"], { GIT_DEFAULT_REF_FORMAT: "files" });
    yield* command(templateRepo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(templateRepo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${templateRepo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${templateRepo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(templateRepo, ["add", "."]);
    yield* command(templateRepo, ["commit", "-m", "initial"]);
    if (managedLayout) {
      const base = (yield* command(templateRepo, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(templateRepo, [
        "update-index",
        "--add",
        "--cacheinfo",
        "160000," + base + ",vendor/empty",
      ]);
      yield* command(templateRepo, ["commit", "-m", "Record an uninitialized gitlink"]);
    }
    yield* command(templateRepo, ["worktree", "add", "-b", "feature", templateWorktree]);
    const template = { root, repo: templateRepo, worktree: templateWorktree };
    cleanupTemplateRepos.set(managedLayout, template);
    return template;
  });

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  managedLayout = false,
  sqlOverride?: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const ownershipStore = yield* WorktreeOwnershipStore;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = (cwd: string, args: string[], env?: Record<string, string>) =>
      git.execute({ operation: "cleanup-test", cwd, args, ...(env === undefined ? {} : { env }) });
    const template = yield* getCleanupTemplateRepo(fs, command, managedLayout);
    yield* fs.copy(template.repo, repo, { overwrite: true });
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = NodePath.resolve(
      config.worktreesDir,
      ...(managedLayout ? ["project", "feature"] : ["feature"]),
    );
    yield* fs.makeDirectory(NodePath.dirname(worktree), { recursive: true });
    yield* fs.copy(template.worktree, worktree, { overwrite: true });
    const realWorktree = yield* fs.realPath(worktree);
    yield* overwriteGitFile(
      fs,
      NodePath.join(worktree, ".git"),
      `gitdir: ${toGitMetadataPath(NodePath.join(repo, ".git", "worktrees", "feature"))}\n`,
    );
    yield* fs.writeFileString(
      NodePath.join(repo, ".git", "worktrees", "feature", "gitdir"),
      `${toGitMetadataPath(NodePath.join(realWorktree, ".git"))}\n`,
    );
    let settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let closedSideChats: ReadonlySet<ThreadId> = new Set();
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let beforeRemoval: Effect.Effect<void> = Effect.void;
    let onStatus: Effect.Effect<void> = Effect.void;
    let onIndexRefreshWait: (gitDir: string) => Effect.Effect<boolean> = () =>
      Effect.succeed(false);
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let sessionLiveChecks = 0;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let outboxStatus: string | null = null;
    const sqlReads: Array<{ readonly query: string; readonly background: boolean }> = [];
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let gitInspections = 0;
    let trackingBranchFetches = 0;
    let failUnmergedCount = false;
    let snapshotReads = 0;
    let terminalListener: ((event: TerminalMetadataStreamEvent) => Effect.Effect<void>) | undefined;
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const activated = yield* Deferred.make<void>();
    const provideFixtureSql = (fallback: SqlClient.SqlClient) =>
      Effect.provideService(SqlClient.SqlClient, sqlOverride ?? fallback);
    const context = yield* Layer.build(
      Layer.merge(StorageCleanup.layer, ThreadCommandExecutor.layer),
    ).pipe(
      Effect.provideService(WorktreeOwnershipStore, ownershipStore),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        fetchRemoteTrackingBranch: (input) =>
          Effect.suspend(() => {
            trackingBranchFetches++;
            return git.fetchRemoteTrackingBranch(input);
          }),
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            if (input.args[0] === "status") {
              statusCommands++;
              yield* onStatus;
            }
            // Before Git's own clean check: inside `git worktree remove`, or on
            // Windows the same status check the removal makes before deleting.
            if (input.args.includes("remove") || input.args.includes("--porcelain"))
              yield* beforeRemoval;
            if (
              editBeforeRemoval &&
              (input.args.includes("remove") || input.args.includes("--porcelain"))
            )
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            return yield* git.execute(input);
          }),
        countUnmergedCommits: (input) =>
          failUnmergedCount
            ? Effect.fail(
                new GitCommandError({
                  operation: "test.countUnmergedCommits",
                  command: "git",
                  cwd: input.cwd,
                  detail: "branch is unreadable",
                }),
              )
            : git.countUnmergedCommits(input),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
        awaitWorktreeIndexRefresh: (gitDir) =>
          Effect.zipWith(
            onIndexRefreshWait(gitDir),
            git.awaitWorktreeIndexRefresh(gitDir),
            (stub, real) => stub || real,
          ),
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
          }),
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
        occupiedWorkspaces: Effect.succeed([]),
        isLive: () =>
          Effect.sync(() => {
            sessionLiveChecks++;
            return sessionLive;
          }).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.suspend(() => events),
        delegatedTaskResultPending: () => Effect.succeed(false),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      provideFixtureSql(((strings: TemplateStringsArray) =>
        Effect.sync(() =>
          strings.join("").includes("retained_checkpoint_threads")
            ? []
            : strings.join("").includes('AS "deletedWorktree"')
              ? deletedThreads.map((thread) => ({
                  deletedWorktree: thread.worktreePath,
                  unused: closedSideChats.has(thread.id) ? JSON.stringify(thread) : null,
                }))
              : openSessionCwd !== null && strings.join("").includes("projection_provider_sessions")
                ? [
                    {
                      payload_json: JSON.stringify({
                        id: "session-1",
                        driver: "codex",
                        providerInstanceId: "codex",
                        status: "ready",
                        cwd: openSessionCwd,
                        model: null,
                        capabilities: CodexProviderCapabilitiesV2,
                        createdAt: "2026-06-01T12:00:00.000Z",
                        updatedAt: "2026-06-01T12:00:00.000Z",
                        lastError: null,
                      }),
                    },
                  ]
                : outboxStatus !== null &&
                    strings.join("").includes("orchestration_v2_effect_outbox")
                  ? [{ status: outboxStatus }]
                  : strings.join("").includes("deleted_at IS NOT NULL")
                    ? deletedThreads.map((thread) => ({
                        payload_json: JSON.stringify(thread),
                        workspaceRoot: repo,
                      }))
                    : strings.join("").includes('AS "worktreePath"')
                      ? [
                          ...threads.flatMap((thread) => thread.worktreePath ?? []),
                          ...storedWorktreePaths,
                        ].map((worktreePath) => ({ worktreePath }))
                      : strings.join("").includes("scheduled_tasks")
                        ? scheduledThreadIds.map((threadId) => ({ threadId }))
                        : [],
        ).pipe(
          Effect.tap(() =>
            Effect.map(NodeSqliteClient.Background, (background) => {
              sqlReads.push({ query: strings.join(""), background });
            }),
          ),
        )) as unknown as SqlClient.SqlClient),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (input: { branch: string }) =>
          Effect.sync(() => branchPullRequests[input.branch] ?? null),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        subscribeMetadata: (
          listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
        ) =>
          Effect.sync(() => {
            terminalListener = listener;
            return () => {};
          }),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      threadCommands: Context.get(context, ThreadCommandExecutor.ThreadCommandExecutor),
      ownershipStore,
      repo,
      trackingBranchFetches: () => trackingBranchFetches,
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      setTerminals: (terminals: TerminalSummary[]) =>
        terminalListener?.({ type: "snapshot", terminals }) ?? Effect.void,
      setBeforeRemoval: (hook: Effect.Effect<void>) => {
        beforeRemoval = hook;
      },
      // The first status check runs between cleanup's first and second reads of a chat.
      setOnStatus: (hook: Effect.Effect<void>) => {
        onStatus = hook;
      },
      // Stands in for the driver's own background refresh of a new checkout's index.
      setOnIndexRefreshWait: (hook: (gitDir: string) => Effect.Effect<boolean>) => {
        onIndexRefreshWait = hook;
      },
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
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
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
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
      setDeletedThreads: (next: OrchestrationV2ThreadShell[], finishedUnused: ThreadId[] = []) => {
        deletedThreads = next;
        closedSideChats = new Set(finishedUnused);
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
      sqlReads: () => sqlReads,
      openTerminal: (paths: {
        threadId?: string;
        terminalId?: string;
        cwd: string;
        worktreePath: string | null;
      }) =>
        terminalListener?.({
          type: "upsert",
          terminal: {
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
          },
        }) ?? Effect.void,
      gitInspections: () => gitInspections,
      closeTerminal: (target: { threadId: string; terminalId: string }) =>
        terminalListener?.({
          type: "remove",
          threadId: target.threadId,
          terminalId: target.terminalId,
        }) ?? Effect.void,
      fullStatusCalls: () => fullStatusCalls,
      failUnmergedCount: (fail: boolean) => {
        failUnmergedCount = fail;
      },
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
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
const sqliteWithOwnershipLayer = worktreeOwnershipStoreLayer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const cleanupTestLayer = Layer.mergeAll(GitVcsDriver.layer, sqliteWithOwnershipLayer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  if (isWindowsHost) {
    // Windows resolves ".." before crossing a junction.
    const commonDir = (yield* fixture.command(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).stdout.trim();
    yield* fixture.fs.writeFileString(
      NodePath.join(adminDir.trim(), "commondir"),
      commonDir + "\n",
    );
  }
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* linkDirectory(adminDir.trim(), NodePath.join(worktree, ".git"));
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | WorktreeOwnershipStore
    | SqlClient.SqlClient
    | Path.Path
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, false, sql);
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
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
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
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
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
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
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
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("waits for a deleted thread's pending checkpoint effects", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("capturing", { deleted: true });
        yield* sql`INSERT INTO orchestration_v2_effect_outbox ${sql.insert({
          effect_id: "capture",
          command_id: "capture",
          thread_id: "capturing",
          effect_type: "checkpoint.capture",
          payload_json: "{}",
          status: "running",
          available_at: "2026-01-01T00:00:00Z",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        })}`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(refs.toSorted());
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("deletes a symbolic checkpoint ref without its target or neighbouring refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, command, addThread, listRefs } = yield* checkpointCleanupFixture();
        const refs = yield* addThread("deleted", { deleted: true });
        yield* command(repo, ["symbolic-ref", refs[0]!, "refs/heads/main"]);
        const retained = [
          "refs/t3/unrelated/0",
          `${refs[1]}-other`,
          refs[1]!.replace(/1$/, "2/nested"),
        ];
        for (const ref of retained) yield* command(repo, ["update-ref", ref, "HEAD"]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        yield* command(repo, ["show-ref", "--verify", "refs/heads/main"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  const recordCheckpointRefDeletions = (batches: string[][]) =>
    Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({
        ...git,
        execute: (input: Parameters<typeof git.execute>[0]) => {
          if (input.args.join(" ") === "update-ref --no-deref -z --stdin") {
            batches.push(
              (input.stdin ?? "")
                .split("\0\0")
                .filter(Boolean)
                .map((line) => line.replace(/^delete /, "")),
            );
          }
          return git.execute(input);
        },
      })),
    );
  // Packed in one write: thousands of loose ref locks would dominate the test.
  const addEligibleBacklog = Effect.fn("test.addEligibleBacklog")(function* (
    fixture: Effect.Success<ReturnType<typeof checkpointCleanupFixture>>,
    owned: string[],
    unrelated: string[],
  ) {
    const scopeRef = owned[0]!;
    const backlog = Array.from(
      { length: StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE * 2 - 1 },
      (_, index) => scopeRef.replace(/0$/, String(index + 2)),
    );
    const head = (yield* fixture.command(fixture.repo, ["rev-parse", "HEAD"])).stdout.trim();
    yield* fixture.command(fixture.repo, ["pack-refs", "--all"]);
    const packedRefsPath = NodePath.join(fixture.repo, ".git", "packed-refs");
    const existing = (yield* fixture.fs.readFileString(packedRefsPath)).replace(/^#.*\n/, "");
    yield* fixture.fs.writeFileString(
      packedRefsPath,
      existing + [...backlog, ...unrelated].map((ref) => `${head} ${ref}\n`).join(""),
    );
    return [...owned, ...backlog].sort();
  });

  it.live("deletes a large eligible backlog in bounded update-ref batches", () => {
    const batches: string[][] = [];
    return runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture();
        const { service, repo, command, addThread, listRefs } = fixture;
        const owned = yield* addThread("backlog", { deleted: true });
        const unrelated = [
          owned[0]!.replace(/\/0$/, "/notanordinal"),
          legacyCheckpointRef("unknown-owner", 0),
          "refs/t3/unrelated/0",
        ];
        const eligible = yield* addEligibleBacklog(fixture, owned, unrelated);
        yield* command(repo, ["symbolic-ref", owned[0]!, "refs/heads/main"]);
        yield* command(repo, ["symbolic-ref", "refs/t3/unrelated-symbolic", "refs/heads/main"]);
        yield* service.runNow;
        const size = StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE;
        expect(batches.map((batch) => batch.length)).toEqual([size, size, 2]);
        expect(batches.flat()).toEqual(eligible);
        expect(yield* listRefs()).toEqual([...unrelated, "refs/t3/unrelated-symbolic"].sort());
        expect(
          (yield* command(repo, ["symbolic-ref", "refs/t3/unrelated-symbolic"])).stdout.trim(),
        ).toBe("refs/heads/main");
        yield* command(repo, ["show-ref", "--verify", "refs/heads/main"]);
      }).pipe(
        Effect.provide(Layer.merge(recordCheckpointRefDeletions(batches), Sqlite.layerMemory)),
      ),
    );
  });

  it.live("keeps the progress of earlier batches when a later batch fails, then retries", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* checkpointCleanupFixture();
        const { service, fs, repo, addThread, listRefs } = fixture;
        const owned = yield* addThread("backlog", { deleted: true });
        const unrelated = ["refs/t3/unrelated/0"];
        const eligible = yield* addEligibleBacklog(fixture, owned, unrelated);
        const size = StorageCleanup.CHECKPOINT_REF_DELETE_BATCH_SIZE;
        // Another writer's lock on one ref fails that batch's whole transaction.
        const lockPath = NodePath.join(repo, ".git", `${eligible[size]!}.lock`);
        yield* fs.makeDirectory(NodePath.dirname(lockPath), { recursive: true });
        yield* fs.writeFileString(lockPath, "");
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...eligible.slice(size), ...unrelated].sort());
        yield* fs.remove(lockPath);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(unrelated);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("cleans checkpoint refs listed past Git's default output cap", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const ownedRefs = yield* addThread("many-checkpoints", { deleted: true });
        // Pack the filler in one write to avoid thousands of loose ref locks. Its encoded
        // legacy ref names sort before all owned refs, including the owned legacy ref.
        const unrelatedRefs = Array.from({ length: 12_283 }, (_, ordinal) =>
          legacyCheckpointRef("Unrelated-checkpoint-output-regression-scope", ordinal),
        ).sort();
        const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["pack-refs", "--all"]);
        const packedRefsPath = NodePath.join(repo, ".git", "packed-refs");
        const existingRefs = (yield* fs.readFileString(packedRefsPath)).replace(/^#.*\n/, "");
        yield* fs.writeFileString(
          packedRefsPath,
          existingRefs + unrelatedRefs.map((ref) => `${head} ${ref}\n`).join(""),
        );
        const listing = Buffer.from(`${(yield* listRefs()).join("\n")}\n`);
        for (const ref of ownedRefs) {
          expect(listing.indexOf(`${ref}\n`), ref).toBeGreaterThanOrEqual(DEFAULT_MAX_OUTPUT_BYTES);
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(unrelatedRefs);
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

describe.skipIf(isWindowsHost)("physical links in ignored dependency trees", () => {
  it.live("preserves directory, file, dangling and external symlinks and holds a replacement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("delivered");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const modules = NodePath.join(fixture.worktree, "node_modules");
        yield* fixture.fs.makeDirectory(modules);
        const external = NodePath.join(fixture.repo, "external-file");
        yield* fixture.fs.writeFileString(external, "outside");
        const targets = ["../vendor", "../tracked.txt", "../absent", external];
        for (let i = 0; i < 1024; i++)
          yield* fixture.fs.symlink(
            targets[i % targets.length]!,
            NodePath.join(modules, String(i)),
          );
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        yield* queueWorktreeRelease(input);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/local data/i);
        const { savedFiles } = yield* queueWorktreeRelease({ ...input, saveIgnored: true });
        for (const [i, target] of targets.entries()) {
          const saved = NodePath.join(savedFiles!, "node_modules", String(i));
          const original = yield* Effect.promise(() =>
            NodeFSP.lstat(NodePath.join(modules, String(i)), { bigint: true }),
          );
          const copy = yield* Effect.promise(() => NodeFSP.lstat(saved, { bigint: true }));
          expect([copy.isSymbolicLink(), copy.dev, copy.ino]).toEqual([
            true,
            original.dev,
            original.ino,
          ]);
          expect(yield* fixture.fs.readLink(saved)).toBe(target);
        }
        const replaced = NodePath.join(modules, "0");
        yield* fixture.fs.remove(replaced);
        yield* fixture.fs.symlink(targets[0]!, replaced);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toMatch(/changed or lack/);
        yield* fixture.fs.remove(replaced);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fixture.fs.readFileString(external)).toBe("outside");
      }),
    ),
  );
});

it.live("disposes partial capture after a sibling directory fails inspection", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      const modules = NodePath.join(fixture.worktree, "node_modules");
      const nested = NodePath.join(modules, "local", ".git");
      yield* fixture.fs.makeDirectory(nested, { recursive: true });
      for (let i = 0; i < 128; i++)
        yield* fixture.fs.writeFileString(NodePath.join(modules, String(i)), "installed");
      const result = yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: "owner",
        runId: "run",
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
        saveIgnored: true,
      }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(
        yield* fixture.fs.readDirectory(
          NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
        ),
      ).toEqual([]);
      expect(yield* fixture.fs.readFileString(NodePath.join(modules, "0"))).toBe("installed");
      expect(yield* fixture.fs.exists(nested)).toBe(true);
    }),
  ),
);

it.live.each(["redundant", "unique", "published"] as const)(
  "disposes only unpublished redundant backup links after a %s staging failure",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        const source = NodePath.join(fixture.worktree, ".env");
        yield* fixture.fs.writeFileString(source, "accepted");
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: "owner",
          runId: "run",
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        };
        const accepted = yield* queueWorktreeRelease(input);
        yield* fixture.fs.remove(source);
        yield* fixture.fs.writeFileString(source, "second");
        const second = yield* queueWorktreeRelease(input).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...fixture.ownershipStore,
            queueRelease: (queueInput) =>
              Effect.gen(function* () {
                if (kind === "published")
                  return yield* fixture.ownershipStore.queueRelease(queueInput);
                if (kind === "unique") yield* fixture.fs.remove(source);
                return yield* new WorktreeOwnershipError({
                  operation: "queueRelease",
                  worktreePath: queueInput.request.worktreePath,
                  detail: "simulated staging failure",
                });
              }),
          }),
          Effect.result,
        );
        expect(second._tag).toBe(kind === "published" ? "Success" : "Failure");
        expect(yield* fixture.fs.readFileString(NodePath.join(accepted.savedFiles!, ".env"))).toBe(
          "accepted",
        );
        const dir = NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const names = yield* fixture.fs.readDirectory(dir);
        const acceptedName = NodePath.basename(accepted.savedFiles!);
        const backups = names.filter(
          (name) => name.startsWith("saved-") && !name.endsWith(".json"),
        );
        const other = backups.filter((name) => name !== acceptedName);
        expect(other).toHaveLength(kind === "redundant" ? 0 : 1);
        expect(names.filter((name) => name.endsWith(".json"))).toEqual([]);
        if (other.length)
          expect(yield* fixture.fs.readFileString(NodePath.join(dir, other[0]!, ".env"))).toBe(
            "second",
          );
        const row = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
        expect(JSON.parse(row!.requestJson!).savedFiles).toBe(
          kind === "published" ? NodePath.join(dir, other[0]!) : accepted.savedFiles,
        );
      }),
    ),
);

it.live.each(["lock acquired", "staged", "pointer removed"] as const)(
  "finishes an interrupted Windows release after %s and permits the next release",
  (stop) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let stage: string | undefined;
        let stopped = false;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              Effect.gen(function* () {
                if (!stopped && to === stage && stop === "lock acquired") {
                  stopped = true;
                  return yield* fs.remove(NodePath.join(from, "injected-stop"));
                }
                yield* fs.rename(from, to);
                if (!stopped && to === stage && stop === "staged") {
                  stopped = true;
                  yield* fs.remove(NodePath.join(to, "injected-stop"));
                }
              }),
            remove: (target, options) =>
              fs.remove(target, options).pipe(
                Effect.andThen(() => {
                  if (
                    stopped ||
                    !stage ||
                    target !== NodePath.join(stage, ".git") ||
                    stop !== "pointer removed"
                  )
                    return Effect.void;
                  stopped = true;
                  return fs.remove(NodePath.join(stage, "injected-stop"));
                }),
              ),
          }),
        );
        fixture.disable();
        stage = windowsRemovalStage(fixture.worktree);
        const runId = RunId.make("finished-windows");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const queue = () =>
          queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: fixture.worktree,
            durableRef: "refs/heads/main",
          });
        yield* queue();
        const first = yield* fixture.service.runNow;
        expect(stopped, first.entries[0]?.reason).toBe(true);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
        });
        expect(yield* fs.exists(fixture.worktree)).toBe(stop === "lock acquired");
        expect(yield* fs.exists(stage)).toBe(stop !== "lock acquired");

        yield* fixture.command(fixture.repo, ["worktree", "prune", "--expire", "now"]);
        if (stop === "lock acquired") {
          const listing = yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"]);
          expect(listing.stdout).toContain("locked ");
        } else if (stop === "staged") {
          const listing = yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"]);
          expect(listing.stdout).toContain("branch refs/heads/feature");
          expect(yield* fs.readFileString(NodePath.join(stage, "tracked.txt"))).toBe("original\n");
        } else expect(yield* fs.readDirectory(stage)).toEqual([]);

        const recovered = yield* fixture.service.runNow;
        expect(
          yield* fixture.ownershipStore.getWorkspace(fixture.worktree),
          recovered.entries[0]?.reason,
        ).toMatchObject({ state: "released", releaseStage: "released" });
        expect(yield* fs.exists(stage)).toBe(false);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "active",
          releaseStage: null,
          requestJson: null,
          holdReason: null,
        });
        yield* fixture.command(fixture.repo, [
          "worktree",
          "add",
          "--",
          fixture.worktree,
          "feature",
        ]);
        yield* queue();
        const next = yield* fixture.service.runNow;
        expect(next.entries[0]?.outcome, next.entries[0]?.reason).toBe("removed");
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
);

it.live("preserves a Windows checkout switched during the final removal status", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let switched = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git.execute(input).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (
                    switched ||
                    input.operation !== "StorageCleanup.cleanupGit" ||
                    !input.args.includes("--porcelain") ||
                    !input.args.includes("--ignore-submodules=none")
                  )
                    return;
                  yield* git.execute({
                    operation: "test.switchBranch",
                    cwd: input.cwd,
                    args: ["switch", "-c", "replacement"],
                  });
                  switched = true;
                }),
              ),
            ),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished-windows");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      const cleanup = fixture.service.runNow;
      const entry = (yield* cleanup).entries[0];
      expect(switched, entry?.reason).toBe(true);
      expect(entry?.outcome, entry?.reason).toBe("kept");
      expect(
        (yield* fixture.command(fixture.worktree, ["symbolic-ref", "HEAD"])).stdout.trim(),
      ).toBe("refs/heads/replacement");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: receipt,
      });
      yield* fixture.command(fixture.worktree, ["switch", "feature"]);
      expect((yield* cleanup).entries[0]?.outcome).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live("gives the worktree admin dir lookup the same bound as the other cleanup git calls", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const bounds = new Map<string, number | null | undefined>();
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) => {
            bounds.set(input.operation, input.timeoutMs);
            return git.execute(input);
          },
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished-admin-dir");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const entry = (yield* fixture.service.runNow).entries[0];
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(bounds.get("StorageCleanup.worktreeAdminDir")).toBe(
        bounds.get("StorageCleanup.cleanupGit"),
      );
      expect(bounds.get("StorageCleanup.cleanupGit")).toBeGreaterThan(30_000);
    }),
  ),
);

const withLockedWindowsFile = <A, E, R>(target: string, whileLocked: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "powershell.exe",
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:T3_LOCKED_FILE,'Open','Read','Read'); [Console]::Out.WriteLine('locked'); [Console]::In.ReadLine() > $null; $f.Dispose()",
              ],
              {
                env: { ...process.env, T3_LOCKED_FILE: target },
                stdio: ["pipe", "pipe", "pipe"],
              },
            );
            child.on("error", reject);
            child.once("exit", () =>
              reject(new Error("Windows file lock exited before acquisition")),
            );
            child.stdout.once("data", (data) =>
              String(data).includes("locked")
                ? resolve(child)
                : reject(new Error("Could not acquire Windows file lock")),
            );
          }),
      ),
      (child) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve();
              child.once("exit", () => resolve());
              child.stdin?.end("\n");
            }),
        ),
    );
    return yield* whileLocked;
  }).pipe(Effect.scoped);

const removeLockedWindowsFile = (
  fs: FileSystem.FileSystem,
  target: string,
  options?: Parameters<FileSystem.FileSystem["remove"]>[1],
) => withLockedWindowsFile(target, fs.remove(target, options));

const withBlockedGitMetadata = <A, E, R>(
  fs: FileSystem.FileSystem,
  directory: string,
  file: string,
  whileBlocked: Effect.Effect<A, E, R>,
) =>
  isWindowsHost
    ? withLockedWindowsFile(file, whileBlocked)
    : Effect.acquireUseRelease(
        fs.chmod(directory, 0o555),
        () => whileBlocked,
        () => fs.chmod(directory, 0o755).pipe(Effect.ignore),
      );

it.live("recovers the original Windows checkout after a file blocks receipt removal", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let checkout = "";
      let inject = true;
      let partial = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            Effect.gen(function* () {
              const stage = windowsRemovalStage(checkout);
              if (inject && target === NodePath.join(stage, "tracked.txt")) {
                partial = !(yield* fs.exists(NodePath.join(stage, ".gitignore")));
                yield* fs.writeFileString(NodePath.join(stage, "late-note"), "owner data");
                if (isWindowsHost) return yield* removeLockedWindowsFile(fs, target, options);
                return yield* fs.remove(NodePath.join(target, "locked"));
              }
              return yield* fs.remove(target, options);
            }),
        }),
      );
      checkout = fixture.worktree;
      fixture.disable();
      const runId = RunId.make("locked-windows-release");
      const owner = shell({
        branch: "feature",
        worktreePath: checkout,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      const localSetup = NodePath.join(checkout, ".env");
      yield* fs.writeFileString(localSetup, "retained setup value");
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
        saveIgnored: true,
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!;
      const request = yield* decodeReleaseRequest(contents);
      const failed = (yield* fixture.service.runNow).entries[0];
      inject = false;
      expect(failed?.outcome, failed?.reason).toBe("failed");
      expect(partial).toBe(true);
      const pointer = yield* Effect.promise(() =>
        NodeFSP.lstat(NodePath.join(checkout, ".git"), { bigint: true }),
      );
      expect(["v2", pointer.ino, pointer.birthtimeNs, pointer.ctimeNs].join("/")).toBe(
        request.identity,
      );
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
        requestJson: contents,
      });
      expect(yield* fs.readFileString(NodePath.join(checkout, ".gitignore"))).toBe(
        yield* fs.readFileString(NodePath.join(fixture.repo, ".gitignore")),
      );
      expect(yield* fs.readFileString(NodePath.join(checkout, "late-note"))).toBe("owner data");
      expect(yield* fs.readFileString(localSetup)).toBe("retained setup value");
      yield* recoverInterruptedWorktree(checkout, fixture.repo, "feature", {
        original: {
          ...request,
          backupDirectory: NodePath.join(
            fixture.config.stateDir,
            ServerConfig.WORKTREE_RELEASE_DIRECTORY,
          ),
        },
      });
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      yield* fs.remove(NodePath.join(checkout, "late-note"));
      const retry = (yield* fixture.service.runNow).entries[0];
      expect(retry?.outcome, retry?.reason).toBe("removed");
      expect(yield* fs.exists(checkout)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      expect(
        (yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"])).stdout,
      ).not.toContain("refs/heads/feature");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each([
  "locked root",
  "interrupted after the directory rename",
  "interrupted during file removal",
  "interrupted after Git unregisters the checkout",
] as const)("retries the Windows receipt when removal stops at the final directory (%s)", (stop) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let checkout = "";
      let stage = "";
      let inject = true;
      const duringRemoval = stop === "interrupted during file removal";
      const afterUnregister = stop === "interrupted after Git unregisters the checkout";
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (target, options) =>
            Effect.gen(function* () {
              if (inject && afterUnregister && target === NodePath.join(stage, ".git"))
                return yield* Effect.die("interrupted after unregistering");
              yield* fs.remove(target, options);
              if (
                inject &&
                duringRemoval &&
                target === NodePath.join(stage || checkout, ".gitignore")
              )
                return yield* Effect.die("interrupted removal");
            }),
          rename: (from, to) =>
            Effect.gen(function* () {
              if (!inject || from !== checkout) return yield* fs.rename(from, to);
              stage = to;
              if (duringRemoval || afterUnregister) return yield* fs.rename(from, to);
              if (stop === "interrupted after the directory rename") yield* fs.rename(from, to);
              return yield* fs.remove(NodePath.join(to, "simulated-failure"));
            }),
        }),
      );
      checkout = fixture.worktree;
      fixture.disable();
      const run = RunId.make("blocked-directory");
      const owner = shell({
        branch: "feature",
        worktreePath: checkout,
        status: "completed",
        latestRunId: run,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId: run,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!;
      const request = yield* decodeReleaseRequest(contents);
      if (duringRemoval || afterUnregister)
        expect(Exit.isFailure(yield* Effect.exit(fixture.service.runNow))).toBe(true);
      else expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("failed");
      inject = false;
      const original = stop === "locked root";
      expect(yield* fs.exists(checkout)).toBe(original);
      const pointer = yield* Effect.promise(() =>
        NodeFSP.lstat(NodePath.join(original ? checkout : stage, ".git"), { bigint: true }),
      );
      expect(["v2", pointer.ino, pointer.birthtimeNs, pointer.ctimeNs].join("/")).toBe(
        request.identity,
      );
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
        requestJson: contents,
      });
      if (!original) {
        const late = NodePath.join(stage, "unexpected");
        yield* fs.writeFileString(late, "preserve me");
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        expect(yield* fs.readFileString(late)).toBe("preserve me");
        yield* fs.remove(late);
      }
      const retry = (yield* fixture.service.runNow).entries[0];
      if (afterUnregister) expect(retry).toBeUndefined();
      else expect(retry?.outcome, retry?.reason).toBe("removed");
      expect(yield* fs.exists(stage)).toBe(false);
      expect(yield* fs.exists(checkout)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(checkout)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: contents,
      });
      expect(
        (yield* fixture.command(fixture.repo, [
          "rev-parse",
          "--verify",
          "refs/heads/feature",
        ])).stdout.trim(),
      ).toBe(request.head);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each(["direct land", "no change"] as const)(
  "releases only the owner's completed run after delivery and teardown (%s)",
  (delivery) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        if (delivery === "direct land") {
          yield* fixture.fs.writeFileString(
            NodePath.join(fixture.worktree, "tracked.txt"),
            "delivered\n",
          );
          yield* fixture.command(fixture.worktree, ["commit", "-am", "delivered"]);
          yield* fixture.command(fixture.repo, ["merge", "--ff-only", "feature"]);
        }
        const runId = RunId.make("run-1");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        const outputs = [
          ".t3/setup-done",
          "node_modules/example/index.js",
          ".vite-hooks/_/pre-commit",
          "apps/server/tsconfig.tsbuildinfo",
          "apps/marketing/.astro/content.d.ts",
          "apps/mobile/.generated/app.json",
        ];
        yield* fixture.fs.writeFileString(
          NodePath.join(fixture.repo, ".git/info/exclude"),
          ".t3/\n.vite-hooks/_/\n*.tsbuildinfo\n.astro/\n.generated/\n",
        );
        for (const output of outputs) {
          const target = NodePath.join(fixture.worktree, output);
          yield* fixture.fs.makeDirectory(NodePath.dirname(target), { recursive: true });
          yield* fixture.fs.writeFileString(target, output);
        }
        const { savedFiles } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        });
        fixture.setOpenSessionCwd(fixture.worktree);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Provider session is still open",
        );
        fixture.setOpenSessionCwd(null);
        fixture.setOutboxStatus("pending");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        fixture.setOutboxStatus(null);
        yield* fixture.fs.writeFileString(NodePath.join(fixture.worktree, ".env"), "keep");
        yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".env"));
        if (isWindowsHost) {
          const refs = (yield* fixture.command(fixture.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const refDir = NodePath.join(refs, "refs");
          const privateFile = NodePath.join(refDir, "owner.txt");
          yield* fixture.fs.makeDirectory(refDir, { recursive: true });
          yield* fixture.fs.writeFileString(privateFile, "preserve");
          expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
            "Worktree has private refs",
          );
          expect(yield* fixture.fs.readFileString(privateFile)).toBe("preserve");
          yield* fixture.fs.remove(privateFile);
        }
        const insideGitlink = NodePath.join(fixture.worktree, "vendor", "empty", ".env");
        yield* fixture.fs.writeFileString(insideGitlink, "local");
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Gitlink contains local data",
        );
        yield* fixture.fs.remove(insideGitlink);
        const alias = NodePath.join(fixture.repo, "alias");
        yield* linkDirectory(NodePath.join(fixture.worktree, "vendor"), alias);
        const admitted = yield* Deferred.make<void>();
        const finishStart = yield* Deferred.make<void>();
        const admission = yield* withWorkspaceProcessStart(
          Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(finishStart))),
          [alias],
        ).pipe(Effect.forkChild);
        yield* Deferred.await(admitted);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "A workspace process is starting",
        );
        yield* Deferred.succeed(finishStart, undefined);
        yield* Fiber.join(admission);
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          withWorkspaceProcessStart(
            Effect.sync(() => fixture.setOnLiveCheck(Effect.void)),
            [alias],
          ),
        );
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "A workspace process started during inspection",
        );
        fixture.setOpenSessionCwd(null);
        const released = yield* fixture.service.runNow;
        expect(released.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "Owner released the completed run",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(
          (yield* fixture.fs.readDirectory(
            NodePath.join(fixture.config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
          )).filter((name) => name.endsWith(".json")),
        ).toEqual([]);
        for (const output of outputs)
          expect(yield* fixture.fs.readFileString(NodePath.join(savedFiles!, output))).toBe(output);
      }),
    ),
);

it.live.skipIf(isWindowsHost)("releases a pre-reboot POSIX setup proof and queued receipt", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const { fs, command, repo } = fixture;
      const checkout = yield* fs.realPath(fixture.worktree);
      yield* fs.writeFileString(NodePath.join(repo, ".gitignore"), ".env\nnode_modules/\n.t3/\n");
      yield* command(repo, ["commit", "-am", "Ignore setup output"]);
      yield* command(checkout, ["merge", "--ff-only", "main"]);
      const admin = (yield* command(checkout, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const head = (yield* command(checkout, ["rev-parse", "HEAD"])).stdout.trim();
      const { identity, installed } = yield* Effect.promise(() =>
        writeLegacySetupProof(checkout, repo, admin, head),
      );
      const runId = RunId.make("finished-before-reboot");
      const owner = shell({
        worktreePath: checkout,
        branch: "feature",
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: checkout,
        durableRef: "refs/heads/main",
      });
      const queued = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(checkout))!.requestJson!,
      );
      expect(queued.requiresSetupProof).toBe(true);
      yield* fixture.ownershipStore.queueRelease({ request: { ...queued, identity } });

      yield* fs.writeFileString(installed, "B");
      yield* Effect.promise(() => NodeFSP.utimes(installed, 1, 1));
      const held = (yield* fixture.service.runNow).entries[0];
      expect(held).toMatchObject({
        outcome: "kept",
        reason: "Standard setup output changed or could not be verified",
      });
      expect(yield* fs.readFileString(installed)).toBe("B");
      yield* fs.writeFileString(installed, "A");
      yield* Effect.promise(() => NodeFSP.utimes(installed, 1, 1));
      const released = (yield* fixture.service.runNow).entries[0];
      expect(released).toMatchObject({
        outcome: "removed",
        reason: "Owner released the completed run",
      });
      expect(yield* fs.exists(checkout)).toBe(false);
      expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
        checkout,
      );
    }),
  ),
);

describe("owned setup output", () => {
  const scenarios = [
    "standard setup only",
    "a locked installed file during release",
    "an added dependency file",
    "an edited dependency file",
    "a replaced done marker",
    "a changed proof",
    "a legacy done marker",
    "a real dotenv file",
    "a missing dotenv source",
    "a retargeted dependency symlink",
    "a dependency added during setup",
    "a dirty install input",
    "a dead setup owner",
    "a reused setup owner pid",
    "an unpublished success marker",
    "a prior proof without dependencies",
    "an unknown proof directory with saved ignored files",
    "an external junction",
    "a private file stream",
    "a private directory stream",
    "unverifiable staged setup output",
    "a custom dependency ACL",
    "an existing stage junction",
    "a tracked stream on repeat",
    "a crashed setup publication",
    "a staged pnpmfile outside the checkout",
    "a dirty lock on repeat",
    "a dirty manifest on repeat",
    "an ignored override on repeat",
    "a committed lock change",
    "two in-place reruns",
    "an interrupted install followed by two reruns",
    "an unrelated source edit on repeat",
    "a build cache added after setup",
  ] as const;
  const checkSetups = (
    title: string,
    run: (scenario: (typeof scenarios)[number]) => Effect.Effect<void, unknown, Scope.Scope>,
  ) => {
    const windowsOnly = [
      "an external junction",
      "a private file stream",
      "a private directory stream",
      "unverifiable staged setup output",
      "a custom dependency ACL",
      "an existing stage junction",
      "a tracked stream on repeat",
      "a crashed setup publication",
      "a staged pnpmfile outside the checkout",
      "a dirty lock on repeat",
      "a dirty manifest on repeat",
      "an ignored override on repeat",
      "a committed lock change",
      "two in-place reruns",
      "an interrupted install followed by two reruns",
      "an unrelated source edit on repeat",
    ];
    const windowsWithPosix = [
      "standard setup only",
      "a locked installed file during release",
      "an edited dependency file",
      "a dirty install input",
      "a build cache added after setup",
      "a reused setup owner pid",
    ];
    describe.skipIf(isWindowsHost)("POSIX", () => {
      it.live.each(scenarios.filter((name) => !windowsOnly.includes(name)))(title, run);
    });
    describe.runIf(isWindowsHost)("Windows", () => {
      it.live.each(
        scenarios.filter((name) => windowsOnly.includes(name) || windowsWithPosix.includes(name)),
      )(title, run);
    });
  };

  checkSetups(
    "releases an ordinary completed worktree only with unchanged setup output (%s)",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const localFs = yield* FileSystem.FileSystem;
          let stage = "";
          let markerRemoved = false;
          let injectLocked = scenario === "a locked installed file during release";
          const fixture = yield* cleanupFixture(undefined, true).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...localFs,
              remove: (target, options) =>
                Effect.gen(function* () {
                  if (
                    injectLocked &&
                    target === NodePath.join(stage, "node_modules/shared-dependency.js")
                  ) {
                    markerRemoved = !(yield* localFs.exists(
                      NodePath.join(stage, ".t3/setup-done"),
                    ));
                    if (isWindowsHost)
                      return yield* removeLockedWindowsFile(localFs, target, options);
                    return yield* localFs.remove(NodePath.join(target, "locked"));
                  }
                  yield* localFs.remove(target, options);
                }),
            }),
          );
          fixture.disable();
          const { fs, repo, command } = fixture;
          const worktree = yield* fs.realPath(fixture.worktree);
          stage = windowsRemovalStage(worktree);
          yield* fs.writeFileString(
            NodePath.join(repo, ".gitignore"),
            ".env\n.npmrc\nnode_modules/\n.t3/\n",
          );
          yield* fs.makeDirectory(NodePath.join(repo, "scripts/lib"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "packages/shared/src"), { recursive: true });
          yield* fs.makeDirectory(NodePath.join(repo, "apps/server"), { recursive: true });
          yield* fs.writeFileString(NodePath.join(repo, "apps/server/package.json"), "{}");
          yield* fs.writeFileString(
            NodePath.join(repo, "apps/server/local-source.txt"),
            "linked package source",
          );
          yield* fs.writeFileString(
            NodePath.join(repo, "pnpm-workspace.yaml"),
            "packages:\n  - apps/*\n",
          );
          yield* fs.writeFileString(NodePath.join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
          for (const file of [
            "t3.json",
            "scripts/setup-worktree.ts",
            "scripts/lib/install-worktree-dependencies.ts",
            "scripts/lib/worktree-setup-proof.ts",
            "scripts/lib/worktree-identity.ts",
            "scripts/lib/posix-worktree-metadata.ts",
            "scripts/lib/windows-worktree-files.ts",
            "packages/shared/src/processProbe.ts",
            "packages/shared/src/processStartTime.ts",
            "packages/shared/src/windowsSystem.ts",
          ]) {
            yield* fs.copyFile(
              NodePath.resolve(import.meta.dirname, "../../../", file),
              NodePath.join(repo, file),
            );
          }
          yield* command(repo, ["add", "."]);
          yield* command(repo, ["commit", "-m", "Configure standard setup"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const mainEnv = NodePath.join(repo, ".env");
          const worktreeEnv = NodePath.join(worktree, ".env");
          const sentinel = NodePath.join(repo, "sentinel.txt");
          const existingStage = scenario === "an existing stage junction";
          if (existingStage) {
            yield* fs.writeFileString(sentinel, "keep");
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3"));
            yield* Effect.promise(() =>
              NodeFSP.symlink(repo, NodePath.join(worktree, ".t3/setup-stage"), "junction"),
            );
          }
          if (!isWindowsHost) yield* fs.writeFileString(mainEnv, "example-main-value");
          if (scenario === "a real dotenv file")
            yield* fs.writeFileString(worktreeEnv, "local-value");
          if (scenario === "a dirty install input" || scenario === "two in-place reruns")
            yield* fs.writeFileString(
              NodePath.join(worktree, ".pnpmfile.cjs"),
              "use live checkout",
            );
          const fixturePackageManager = yield* fs.makeTempDirectoryScoped({ prefix: "setup-vp-" });
          yield* fs.writeFileString(
            NodePath.join(fixturePackageManager, "install.mjs"),
            String.raw`import * as fs from "node:fs";
import * as path from "node:path";
if (process.env.T3_TEST_REJECT_INSTALL) throw new Error("unexpected repeat install");
const inWindowsStage = process.platform === "win32" && process.cwd().includes(path.sep + "setup-stage" + path.sep);
fs.appendFileSync(process.env.T3_TEST_INSTALL_LOG, (inWindowsStage ? "stage" : "install") + "\n");
if (inWindowsStage && process.env.T3_TEST_SETUP_PID) {
  fs.writeFileSync("owner-sentinel.txt", "keep");
  process.kill(Number(process.env.T3_TEST_SETUP_PID), "SIGKILL");
  process.exit(1);
}
const withWindowsAliases = (value) =>
  inWindowsStage ? value[0].toLowerCase() + value.slice(1).split(path.sep).join("/") : value;
fs.mkdirSync("node_modules/.pnpm/example/node_modules/example", { recursive: true });
fs.mkdirSync("apps/server/node_modules", { recursive: true });
fs.writeFileSync("apps/server/node_modules/helper.js", "module");
if (!fs.existsSync("apps/server/node_modules/hardlinked.txt")) {
  fs.linkSync("apps/server/local-source.txt", "apps/server/node_modules/hardlinked.txt");
}
if (process.env.T3_TEST_CONCURRENT_WORKTREE) {
  const added = path.join(process.env.T3_TEST_CONCURRENT_WORKTREE, "apps/server/node_modules");
  fs.mkdirSync(added, { recursive: true });
  fs.writeFileSync(path.join(added, "local.js"), "added during setup");
}

fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js", "module");
fs.writeFileSync("node_modules/shared-dependency.js", "other installed module");

if (!fs.existsSync("node_modules/example")) {
  const target = ".pnpm/example/node_modules/example";
  fs.symlinkSync(process.platform === "win32" ? withWindowsAliases(path.resolve("node_modules", target)) : target,
    "node_modules/example", process.platform === "win32" ? "junction" : "dir");
}
if (process.env.T3_TEST_STORE && !fs.existsSync("node_modules/shared.js")) {
  fs.linkSync(path.join(process.env.T3_TEST_STORE, "shared.js"), "node_modules/shared.js");
}
if (process.env.T3_TEST_STAGE_STREAM && inWindowsStage) {
  fs.writeFileSync("node_modules/.pnpm/example/node_modules/example/index.js:private", "keep");
}
fs.writeFileSync("node_modules/.modules.yaml", JSON.stringify({ storeDir: process.env.T3_TEST_VP }));
const cwd = process.cwd();
fs.writeFileSync("node_modules/.pnpm-workspace-state-v1.json", JSON.stringify({
  projects: { [withWindowsAliases(cwd)]: {}, [withWindowsAliases(path.join(cwd, "apps/server"))]: {} },
  pnpmfiles: [
    inWindowsStage && process.env.T3_TEST_OUTSIDE_PNPMFILE ||
    withWindowsAliases(path.join(cwd, ".pnpmfile.cjs"))
  ],
}));
if (fs.existsSync(".pnpmfile.cjs")) {
  fs.copyFileSync(".pnpmfile.cjs", "node_modules/seen-input.cjs");
}
fs.writeFileSync("node_modules/seen-inputs.json", JSON.stringify(Object.fromEntries(
  ["pnpm-lock.yaml", "pnpm-workspace.yaml", "apps/server/package.json", ".npmrc"]
    .filter((name) => fs.existsSync(name))
    .map((name) => [name, fs.readFileSync(name, "utf8")])
)));
`,
          );
          for (const [name, body] of [
            ["vp", '#!/bin/sh\nexec "$T3_TEST_NODE" "$T3_TEST_VP/install.mjs"\n'],
            ["vp.cmd", '@"%T3_TEST_NODE%" "%T3_TEST_VP%\\install.mjs"\r\n'],
          ] as const) {
            yield* fs.writeFileString(NodePath.join(fixturePackageManager, name), body, {
              mode: 0o755,
            });
          }
          yield* fs.writeFileString(NodePath.join(fixturePackageManager, "shared.js"), "shared");
          const race = scenario === "a dependency added during setup";
          const stageStream = scenario === "unverifiable staged setup output";
          const outsidePnpmfile = scenario === "a staged pnpmfile outside the checkout";
          const outsideConfig = NodePath.join(fixturePackageManager, "outside.cjs");
          const installLog = NodePath.join(fixturePackageManager, "install.log");
          if (outsidePnpmfile) yield* fs.writeFileString(outsideConfig, "preserve");
          const hostEnvEntries = Object.entries(process.env);
          const hostPath =
            hostEnvEntries.find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
          const env = {
            ...Object.fromEntries(hostEnvEntries.filter(([name]) => name.toUpperCase() !== "PATH")),
            T3_TEST_CONCURRENT_WORKTREE: race ? worktree : "",
            T3_TEST_NODE: process.execPath,
            T3_TEST_INSTALL_LOG: installLog,
            T3_TEST_OUTSIDE_PNPMFILE: outsidePnpmfile ? outsideConfig : "",
            T3_TEST_STAGE_STREAM: stageStream ? "1" : "",
            T3_TEST_VP: fixturePackageManager,
            T3_TEST_STORE: isWindowsHost ? fixturePackageManager : "",
            T3CODE_PROJECT_ROOT: repo,
            PATH: fixturePackageManager + NodePath.delimiter + hostPath,
          };
          const setupCommand = (
            JSON.parse(yield* fs.readFileString(NodePath.join(worktree, "t3.json"))) as {
              scripts: Array<{ command: string; runOnWorktreeCreate?: boolean }>;
            }
          ).scripts.find((script) => script.runOnWorktreeCreate)?.command!;
          expect(setupCommand).toBe("node scripts/setup-worktree.ts");
          const runSetup = (repeat = false, cwd = worktree, attempt?: "interrupt") =>
            Effect.promise(
              () =>
                new Promise<{ success: boolean; output: string }>((resolve) => {
                  NodeChildProcess.execFile(
                    process.execPath,
                    attempt === "interrupt"
                      ? [
                          "--input-type=module",
                          "-e",
                          'process.env.T3_TEST_SETUP_PID = String(process.pid); await import("./scripts/setup-worktree.ts");',
                        ]
                      : setupCommand.split(" ").slice(1),
                    {
                      cwd,
                      env: {
                        ...env,
                        T3_TEST_REJECT_INSTALL: repeat ? "1" : "",
                      },
                    },
                    (error, stdout, stderr) =>
                      resolve({ success: !error, output: stdout + stderr }),
                  );
                }),
            );
          if (scenario === "a dead setup owner") {
            const child = yield* Effect.acquireRelease(
              Effect.promise(
                () =>
                  new Promise<NodeChildProcess.ChildProcess>((resolve, reject) => {
                    const running = NodeChildProcess.spawn(
                      process.execPath,
                      [
                        "-e",
                        `
                  const fs = require("node:fs");
                  fs.mkdirSync(".t3", { recursive: true });
                  fs.mkdirSync(".t3/setup-owner-" + process.pid, { mode: 0o700 });
                  fs.writeFileSync(".t3/setup-running", process.pid + "\\n");
                  console.log("ready");
                  process.stdin.resume();
                `,
                      ],
                      { cwd: worktree, stdio: ["pipe", "pipe", "inherit"] },
                    );
                    running.stdout.once("data", () => resolve(running));
                    running.once("error", reject);
                    running.once("exit", () =>
                      reject(new Error("Setup owner quit before it was ready")),
                    );
                  }),
              ),
              (running) =>
                Effect.sync(() => {
                  running.stdin?.end();
                }),
            );
            const blocked = yield* runSetup();
            expect(blocked.success).toBe(false);
            expect(blocked.output).toContain("Another worktree setup");
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${child.pid}`);
            expect(blocked.output).toContain(claim);
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  child.once("exit", () => resolve());
                  child.kill("SIGKILL");
                }),
            );
            const proof = NodePath.join(claim, "proof");
            const unknown = NodePath.join(claim, "unknown");
            yield* fs.writeFileString(proof, "pending publication");
            yield* fs.writeFileString(unknown, "keep");
            const refused = yield* runSetup();
            expect(refused.success).toBe(false);
            expect(refused.output).toContain(unknown);
            expect(yield* fs.readFileString(proof)).toBe("pending publication");
            expect(yield* fs.readFileString(unknown)).toBe("keep");
            yield* fs.remove(unknown);
          }
          if (scenario === "a reused setup owner pid") {
            // This live process stands for one that took the pid after the dead owner wrote.
            const claim = NodePath.join(worktree, ".t3", `setup-owner-${process.pid}`);
            const running = NodePath.join(worktree, ".t3/setup-running");
            yield* fs.makeDirectory(claim, { recursive: true });
            yield* fs.chmod(claim, 0o700);
            yield* fs.writeFileString(running, `${process.pid}\n`);
            const written = 946_684_800; // 2000-01-01, before this process started
            yield* Effect.promise(async () => {
              await NodeFSP.utimes(claim, written, written);
              await NodeFSP.utimes(running, written, written);
            });
          }
          const done = NodePath.join(worktree, ".t3/setup-done");
          const failed = NodePath.join(worktree, ".t3/setup-failed");
          const proof = (yield* command(worktree, [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "t3-setup-proof-v1",
          ])).stdout.trim();
          const interruptedInstall = scenario === "an interrupted install followed by two reruns";
          const preservedStage = NodePath.join(worktree, ".t3/setup-stage/repo/owner-sentinel.txt");
          const claimStream = NodePath.join(worktree, ".t3/setup-owner-2147483647:private");
          let deadClaim: string | undefined;
          if (interruptedInstall) {
            const interrupted = yield* runSetup(false, worktree, "interrupt");
            expect(interrupted.success).toBe(false);
            expect(yield* fs.readFileString(preservedStage)).toBe("keep");
            expect(yield* fs.exists(done)).toBe(false);
            expect(yield* fs.exists(proof)).toBe(false);
            const pid = (yield* fs.readFileString(
              NodePath.join(worktree, ".t3/setup-running"),
            )).trim();
            deadClaim = NodePath.join(worktree, ".t3", "setup-owner-" + pid);
            expect(yield* fs.exists(deadClaim)).toBe(true);
            yield* fs.makeDirectory(NodePath.join(worktree, ".t3/setup-owner-2147483647"));
            yield* Effect.promise(() => NodeFSP.writeFile(claimStream, "preserve"));
          }
          const setup = yield* runSetup();
          expect(setup.success, setup.output).toBe(!race);
          if (existingStage || interruptedInstall)
            expect(setup.output).toContain(
              NodePath.join(".t3", "setup-stage") + ". Attempting an in-place install.",
            );
          if (race) expect(setup.output).toContain("setup destinations changed");
          if (stageStream) {
            expect(setup.output).toContain("Windows worktree inspection failed (private-stream)");
            expect(setup.output).not.toContain("-EncodedCommand");
          }
          expect(yield* fs.exists(done)).toBe(!race);
          const inPlace =
            existingStage ||
            outsidePnpmfile ||
            stageStream ||
            interruptedInstall ||
            scenario === "two in-place reruns" ||
            scenario === "a real dotenv file" ||
            scenario === "a dirty install input";
          expect(yield* fs.exists(proof)).toBe(!race && (!inPlace || isWindowsHost));
          const expectLocalReceipt = () =>
            Effect.gen(function* () {
              const receipt = JSON.parse(yield* fs.readFileString(proof));
              expect(receipt.inPlace).toBe(true);
              expect(yield* fs.readFileString(done)).toBe(receipt.marker);
              expect(yield* fs.exists(failed)).toBe(false);
            });
          if (isWindowsHost && inPlace) yield* expectLocalReceipt();
          if (!race) {
            const state = JSON.parse(
              yield* fs.readFileString(
                NodePath.join(worktree, "node_modules/.pnpm-workspace-state-v1.json"),
              ),
            );
            expect(Object.keys(state.projects)).toEqual([
              worktree,
              NodePath.join(worktree, "apps/server"),
            ]);
            expect(state.pnpmfiles).toEqual([NodePath.join(worktree, ".pnpmfile.cjs")]);
          }
          if (scenario === "a dirty install input")
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/seen-input.cjs")),
            ).toBe("use live checkout");
          if (!race && !isWindowsHost)
            expect(yield* fs.readFileString(worktreeEnv)).toBe(
              scenario === "a real dotenv file" ? "local-value" : "example-main-value",
            );
          const dependency = NodePath.join(
            worktree,
            "node_modules/.pnpm/example/node_modules/example",
          );
          const sibling = NodePath.join(NodePath.dirname(worktree), "other");
          const abandonedClaim = NodePath.join(worktree, ".t3/setup-owner-2147483647");
          const privateStream = NodePath.join(
            worktree,
            scenario === "a private directory stream"
              ? "node_modules:private"
              : scenario === "a tracked stream on repeat"
                ? "tracked.txt:Zone.Identifier"
                : "tracked.txt:private",
          );
          const dependencyAcl = (...args: string[]) =>
            Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  NodeChildProcess.execFile(
                    NodePath.join(process.env.SystemRoot!, "System32", "icacls.exe"),
                    [NodePath.join(dependency, "index.js"), ...args],
                    { windowsHide: true },
                    (error, stdout) => {
                      if (error) reject(new Error(`Fixture ACL command failed (${error.code})`));
                      else resolve(stdout);
                    },
                  );
                }),
            );
          let customAcl: string | undefined;
          let refreshedInputs = false;
          switch (scenario) {
            case "a dirty lock on repeat":
            case "a dirty manifest on repeat":
            case "an ignored override on repeat":
            case "a committed lock change": {
              const [name, contents] =
                scenario === "a dirty manifest on repeat"
                  ? ["pnpm-workspace.yaml", "packages:\n  - apps/*\n\n# update\n"]
                  : scenario === "an ignored override on repeat"
                    ? [".npmrc", "node-linker=isolated\n"]
                    : ["pnpm-lock.yaml", "lockfileVersion: 9\n# update\n"];
              yield* fs.writeFileString(NodePath.join(worktree, name), contents);
              if (scenario === "a committed lock change") {
                yield* command(worktree, ["add", "--", name]);
                yield* command(worktree, ["commit", "-m", "Change the lockfile"]);
                yield* command(repo, ["merge", "--ff-only", "feature"]);
              }
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\ninstall\n");
              expect(
                JSON.parse(
                  yield* fs.readFileString(
                    NodePath.join(worktree, "node_modules/seen-inputs.json"),
                  ),
                )[name],
              ).toBe(contents);
              yield* expectLocalReceipt();
              refreshedInputs = true;
              break;
            }
            case "two in-place reruns":
            case "an interrupted install followed by two reruns": {
              const priorInstalls = interruptedInstall ? "stage\ninstall\n" : "install\n";
              const reruns = interruptedInstall ? 1 : 2;
              for (let i = 0; i < reruns; i++) {
                const repeated = yield* runSetup();
                expect(repeated.success, repeated.output).toBe(true);
                yield* expectLocalReceipt();
              }
              expect(yield* fs.readFileString(installLog)).toBe(
                priorInstalls + "install\n".repeat(reruns),
              );
              if (deadClaim) expect(yield* fs.exists(deadClaim)).toBe(false);
              if (interruptedInstall) expect(yield* fs.readFileString(preservedStage)).toBe("keep");
              if (interruptedInstall)
                expect(yield* Effect.promise(() => NodeFSP.readFile(claimStream, "utf8"))).toBe(
                  "preserve",
                );
              break;
            }
            case "an unrelated source edit on repeat": {
              yield* fs.writeFileString(NodePath.join(worktree, "tracked.txt"), "preserve\n");
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.readFileString(installLog)).toBe("stage\n");
              expect(yield* fs.readFileString(NodePath.join(worktree, "tracked.txt"))).toBe(
                "preserve\n",
              );
              break;
            }
            case "a tracked stream on repeat": {
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a crashed setup publication": {
              yield* fs.makeDirectory(abandonedClaim);
              yield* fs.writeFileString(
                NodePath.join(abandonedClaim, "proof"),
                "unrecognized data",
              );
              yield* Effect.promise(() =>
                NodeFSP.link(done, NodePath.join(abandonedClaim, "done")),
              );
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              break;
            }
            case "a custom dependency ACL": {
              const inheritedAcl = yield* dependencyAcl();
              yield* dependencyAcl("/grant", "*S-1-1-0:(RX)");
              customAcl = yield* dependencyAcl();
              expect(customAcl !== inheritedAcl).toBe(true);
              break;
            }
            case "an external junction":
              yield* fs.writeFileString(sentinel, "keep");
              yield* Effect.promise(() =>
                NodeFSP.symlink(
                  repo,
                  NodePath.join(worktree, "node_modules", "external"),
                  "junction",
                ),
              );
              break;
            case "a private file stream":
            case "a private directory stream":
              yield* Effect.promise(() => NodeFSP.writeFile(privateStream, "keep"));
              break;
            case "a build cache added after setup": {
              const cache = NodePath.join(worktree, "node_modules/.vite-temp");
              yield* fs.makeDirectory(cache);
              yield* fs.writeFileString(NodePath.join(cache, "bundle.txt"), "built after setup");
              break;
            }
            case "standard setup only":
            case "an unpublished success marker": {
              if (isWindowsHost && scenario === "standard setup only") {
                yield* command(repo, ["worktree", "add", "-b", "other", sibling]);
                const second = yield* runSetup(false, sibling);
                expect(second.success, second.output).toBe(true);
                const shared = (checkout: string) =>
                  Effect.promise(() =>
                    NodeFSP.stat(NodePath.join(checkout, "node_modules/shared.js")),
                  );
                const firstFile = yield* shared(worktree);
                expect(firstFile.nlink).toBeGreaterThanOrEqual(3);
                expect((yield* shared(sibling)).ino).toBe(firstFile.ino);
              }
              if (scenario === "an unpublished success marker") yield* fs.remove(done);
              const repeated = yield* runSetup(true);
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(done)).toBe(true);
              break;
            }
            case "a prior proof without dependencies": {
              for (const name of ["node_modules", "apps/server/node_modules", ".env"])
                yield* fs.remove(NodePath.join(worktree, name), { recursive: true });
              const repeated = yield* runSetup();
              expect(repeated.success, repeated.output).toBe(true);
              expect(yield* fs.exists(proof)).toBe(true);
              break;
            }
            case "an unknown proof directory with saved ignored files":
              yield* fs.remove(proof);
              yield* fs.makeDirectory(proof);
              yield* fs.writeFileString(NodePath.join(proof, "owner.txt"), "preserve this");
              break;
            case "an added dependency file": {
              yield* fs.writeFileString(NodePath.join(dependency, "local.js"), "added");
              const repeated = yield* runSetup(true);
              expect(repeated.success).toBe(false);
              expect(repeated.output).toContain("Installed files changed");
              break;
            }
            case "an edited dependency file": {
              const file = NodePath.join(dependency, "index.js");
              const original = yield* fs.stat(file);
              yield* fs.writeFileString(file, "edited");
              if (Option.isSome(original.atime) && Option.isSome(original.mtime))
                yield* fs.utimes(file, original.atime.value, original.mtime.value);
              break;
            }
            case "a replaced done marker":
              yield* fs.remove(done);
              yield* fs.writeFileString(done, "");
              break;
            case "a changed proof":
              yield* fs.writeFileString(proof, "{}");
              break;
            case "a legacy done marker":
              yield* fs.remove(proof);
              break;
            case "a missing dotenv source":
              yield* fs.remove(mainEnv);
              break;
            case "a retargeted dependency symlink": {
              const link = NodePath.join(worktree, "node_modules/example");
              yield* fs.remove(link);
              yield* fs.symlink("missing-target", link);
              break;
            }
          }
          const ignoredDirectories = ["apps/server/node_modules/"];
          if (!race) ignoredDirectories.push("node_modules/");
          for (const directory of ignoredDirectories)
            expect(yield* fs.exists(NodePath.join(worktree, directory))).toBe(true);
          // The release path performs the full status scan itself.
          const { stdout } = yield* command(worktree, [
            "check-ignore",
            "--",
            ...ignoredDirectories,
          ]);
          expect(stdout.trim().split(/\r?\n/)).toEqual(ignoredDirectories);
          const runId = RunId.make("finished-setup");
          const owner = shell({
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(0),
          });
          fixture.setThreads([owner]);
          const { savedFiles } = yield* queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: owner.id,
            runId,
            worktreePath: worktree,
            durableRef: "refs/heads/main",
            ...(scenario === "an unknown proof directory with saved ignored files"
              ? { saveIgnored: true }
              : {}),
          });
          if (scenario === "a locked installed file during release") {
            const receipt = (yield* fixture.ownershipStore.getWorkspace(worktree))!.requestJson!;
            expect((yield* decodeReleaseRequest(receipt)).requiresSetupProof).toBe(true);
            const cleanup = fixture.service.runNow;
            const stopped = (yield* cleanup).entries[0];
            expect(
              markerRemoved,
              `Lock must interrupt removal after the setup marker: ${stopped?.reason}`,
            ).toBe(true);
            expect(stopped?.outcome, stopped?.reason).toBe("failed");
            injectLocked = false;
            const remaining = (yield* fs.exists(stage)) ? stage : worktree;
            const late = NodePath.join(remaining, "node_modules", "new-owner-file.txt");
            yield* fs.writeFileString(late, "keep user data");
            yield* cleanup;
            expect(yield* fs.readFileString(late)).toBe("keep user data");
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "quarantined",
              releaseStage: "releasing",
              requestJson: receipt,
            });
            yield* fs.remove(late);
            const retried = yield* cleanup;
            expect(
              yield* fs.exists(worktree),
              `Retry must finish the interrupted release: ${retried.entries[0]?.reason}`,
            ).toBe(false);
            expect(yield* fixture.ownershipStore.getWorkspace(worktree)).toMatchObject({
              state: "released",
              releaseStage: "released",
              requestJson: receipt,
            });
            return;
          }
          const released =
            scenario === "standard setup only" ||
            scenario === "a dead setup owner" ||
            scenario === "a reused setup owner pid" ||
            scenario === "a build cache added after setup" ||
            scenario === "an unpublished success marker" ||
            scenario === "a prior proof without dependencies";
          const result = (yield* fixture.service.runNow).entries[0];
          expect(result).toMatchObject(
            released
              ? { outcome: "removed", reason: "Owner released the completed run" }
              : {
                  outcome: "kept",
                  reason:
                    stageStream || existingStage || interruptedInstall
                      ? "Worktree has a preserved setup stage"
                      : race ||
                          inPlace ||
                          refreshedInputs ||
                          scenario === "a legacy done marker" ||
                          scenario === "an unrelated source edit on repeat"
                        ? "Worktree contains tracked, untracked or ignored local data"
                        : scenario === "a changed proof" ||
                            scenario === "an unknown proof directory with saved ignored files"
                          ? "Worktree setup metadata requires its owner (Unrecognized setup proof)"
                          : scenario === "a private file stream" ||
                              scenario === "a private directory stream" ||
                              scenario === "a tracked stream on repeat"
                            ? "Windows worktree contains data or filesystem entries that could not be verified (private-stream)"
                            : scenario === "a custom dependency ACL"
                              ? "Windows worktree contains data or filesystem entries that could not be verified (explicit-ace)"
                              : scenario === "an external junction"
                                ? "Standard setup output changed or could not be verified (Dependency links outside the worktree)"
                                : "Standard setup output changed or could not be verified",
                },
          );
          expect(yield* fs.exists(worktree)).toBe(!released);
          expect(
            (yield* fixture.ownershipStore.getWorkspace(worktree))?.releaseStage === "released",
          ).toBe(released);
          const registrations = (yield* command(repo, ["worktree", "list", "--porcelain"])).stdout;
          expect(registrations.includes(worktree.split(NodePath.sep).join("/"))).toBe(!released);
          if (!isWindowsHost && scenario !== "a missing dotenv source") {
            expect(yield* fs.readFileString(mainEnv)).toBe("example-main-value");
          }
          if (scenario === "a build cache added after setup")
            expect(
              yield* fs.readFileString(
                NodePath.join(savedFiles!, "node_modules/.vite-temp/bundle.txt"),
              ),
            ).toBe("built after setup");
          if (
            scenario === "standard setup only" ||
            scenario === "a build cache added after setup"
          ) {
            yield* command(repo, ["worktree", "add", worktree, "feature"]);
            const followUp = yield* runSetup();
            expect(followUp.success, followUp.output).toBe(true);
            expect(
              yield* fs.readFileString(NodePath.join(worktree, "node_modules/example/index.js")),
            ).toBe("module");
            if (isWindowsHost && scenario === "standard setup only")
              expect(
                yield* fs.readFileString(NodePath.join(sibling, "node_modules/example/index.js")),
              ).toBe("module");
          }
          if (scenario === "an external junction" || existingStage)
            expect(yield* fs.readFileString(sentinel)).toBe("keep");
          if (outsidePnpmfile) expect(yield* fs.readFileString(outsideConfig)).toBe("preserve");
          if (existingStage)
            expect(yield* fs.realPath(NodePath.join(worktree, ".t3/setup-stage"))).toBe(repo);
          if (scenario === "a crashed setup publication") {
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "proof"))).toBe(
              "unrecognized data",
            );
            expect(yield* fs.readFileString(NodePath.join(abandonedClaim, "done"))).toBe(
              yield* fs.readFileString(done),
            );
          }
          if (customAcl !== undefined) {
            expect((yield* dependencyAcl()) === customAcl).toBe(true);
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("module");
          }
          if (stageStream)
            expect(
              yield* Effect.promise(() =>
                NodeFSP.readFile(
                  NodePath.join(
                    worktree,
                    ".t3/setup-stage/repo/node_modules/.pnpm/example/node_modules/example/index.js:private",
                  ),
                  "utf8",
                ),
              ),
            ).toBe("keep");
          if (
            scenario === "a private file stream" ||
            scenario === "a private directory stream" ||
            scenario === "a tracked stream on repeat"
          )
            expect(yield* Effect.promise(() => NodeFSP.readFile(privateStream, "utf8"))).toBe(
              "keep",
            );
          if (scenario === "an unknown proof directory with saved ignored files")
            expect(yield* fs.readFileString(NodePath.join(proof, "owner.txt"))).toBe(
              "preserve this",
            );
          if (scenario === "an added dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "local.js"))).toBe("added");
          if (scenario === "an edited dependency file")
            expect(yield* fs.readFileString(NodePath.join(dependency, "index.js"))).toBe("edited");
          if (race)
            expect(
              yield* fs.readFileString(
                NodePath.join(worktree, "apps/server/node_modules/local.js"),
              ),
            ).toBe("added during setup");
        }).pipe(
          Effect.provideServiceEffect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({
              ...git,
              execute: (input) =>
                input.operation === "cleanup-test" &&
                input.args[0] === "status" &&
                input.args.includes("--ignored=matching")
                  ? Effect.die(new Error("The setup fixture ran a redundant ignored-file scan."))
                  : git.execute(input),
            })),
          ),
          Effect.provideService(
            HostProcess.Platform,
            scenario === "a locked installed file during release"
              ? "win32"
              : HostProcess.Platform.defaultValue(),
          ),
        ),
      ),
  );
});

const AUTO_MERGE_KINDS = [
  "HEAD tree",
  "different tree",
  "commit",
  "symbolic ref",
  "newline-less tree",
  "symlink",
  "oversized",
  "active merge",
] as const;

const inspectsAutoMerge = (kind: (typeof AUTO_MERGE_KINDS)[number]) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const { fs, repo, worktree, command } = fixture;
      const marker = (yield* command(worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "AUTO_MERGE",
      ])).stdout.trim();
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      const tree = (yield* command(worktree, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
      if (kind === "active merge") {
        yield* fs.writeFileString(NodePath.join(repo, "merge.txt"), "incoming");
        yield* command(repo, ["add", "merge.txt"]);
        yield* command(repo, ["commit", "-m", "Incoming commit"]);
        yield* command(worktree, ["merge", "--no-ff", "--no-commit", "main"]);
      }
      switch (kind) {
        case "newline-less tree":
          yield* fs.writeFileString(marker, tree);
          break;
        case "symbolic ref":
          yield* fs.writeFileString(marker, "ref: refs/heads/main\n");
          break;
        case "symlink": {
          const target = NodePath.join(repo, ".git", "auto-merge-target");
          yield* fs.writeFileString(target, tree + "\n");
          yield* fs.symlink(target, marker);
          break;
        }
        case "oversized":
          yield* fs.writeFileString(marker, tree.padEnd(66, " "));
          break;
        case "different tree": {
          const other = (yield* command(repo, ["rev-parse", "HEAD~1^{tree}"])).stdout.trim();
          expect(other).not.toBe(tree);
          yield* command(worktree, ["update-ref", "AUTO_MERGE", other]);
          break;
        }
        default:
          yield* command(worktree, ["update-ref", "AUTO_MERGE", kind === "commit" ? head : tree]);
      }
      const runId = RunId.make("finished-integration");
      const owner = shell({
        branch: "feature",
        worktreePath: worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: worktree,
        durableRef: "refs/heads/main",
      });
      const result = (yield* fixture.service.runNow).entries[0];
      if (kind === "HEAD tree") {
        expect(result).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        return;
      }
      expect(result?.outcome).toBe("kept");
      if (kind === "active merge") {
        expect(result?.reason).toMatch(
          /^Worktree metadata MERGE_(HEAD|MODE|MSG) requires its owner$/,
        );
      } else {
        expect(result?.reason).toBe(
          kind === "symlink" && isWindowsHost
            ? "Worktree metadata requires its owner (reparse-point)"
            : kind === "symlink" || kind === "oversized"
              ? "Worktree metadata requires its owner"
              : "Worktree has an unpreserved auto-merge tree",
        );
      }
      expect(yield* fs.exists(marker)).toBe(true);
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  );

it.live.each(AUTO_MERGE_KINDS.filter((kind) => kind !== "symlink"))(
  "inspects a worktree with AUTO_MERGE metadata (%s)",
  inspectsAutoMerge,
);

it.live.skipIf(!symlinksSupported)("inspects a worktree with AUTO_MERGE metadata (symlink)", () =>
  inspectsAutoMerge("symlink"),
);

it.live(
  "unrelated process starts proceed during inspection and removal of a different worktree",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ownershipStore = yield* WorktreeOwnershipStore;
        const removing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            claimRelease: (input) =>
              Effect.gen(function* () {
                // All hosts claim the release after closing admission and before moving the checkout.
                if (input.stage === "releasing") {
                  yield* Deferred.succeed(removing, undefined);
                  yield* Deferred.await(finish);
                }
                return yield* ownershipStore.claimRelease(input);
              }),
          }),
        );
        fixture.disable();
        const sibling = fixture.worktree + "-sibling";
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "sibling", sibling]);
        const alias = NodePath.join(fixture.repo, "directory-alias");
        yield* linkDirectory(NodePath.join(fixture.worktree, "vendor"), alias);
        const runId = RunId.make("delivered");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          withWorkspaceProcessStart(
            Effect.sync(() => fixture.setOnLiveCheck(Effect.void)),
            [sibling],
          ),
        );
        const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
        expect(
          yield* Effect.raceFirst(
            Deferred.await(removing).pipe(Effect.as("removing")),
            Fiber.join(sweep).pipe(Effect.map((r) => r.entries[0]?.reason)),
          ),
        ).toBe("removing");
        const conflictingPath = (yield* HostProcess.isWindows)
          ? NodePath.toNamespacedPath(alias.toUpperCase())
          : alias;
        expect(yield* fs.realPath(conflictingPath)).toBe(
          yield* fs.realPath(NodePath.join(fixture.worktree, "vendor")),
        );
        const conflicting = yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), [
          conflictingPath,
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        const unknown = yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), [
          null,
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        for (const [caller, paths] of Object.entries({
          command: [sibling, fixture.repo],
          terminal: [sibling, NodePath.join(sibling, "vendor")],
          provider: [sibling],
        })) {
          expect(
            yield* withWorkspaceProcessStart(fixture.fs.exists(fixture.worktree), paths),
            caller,
          ).toBe(true);
        }
        yield* Deferred.succeed(finish, undefined);
        const entry = (yield* Fiber.join(sweep)).entries[0];
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* Fiber.join(conflicting)).toBe(false);
        expect(yield* Fiber.join(unknown)).toBe(false);
      }),
    ),
);

it.live.each(["truncated", "incompatible", "mismatched"] as const)(
  "isolates a %s release request from other worktrees and ordinary cleanup",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        const sibling = fixture.worktree + "-other";
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "other", sibling]);
        const runId = RunId.make("completed");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        const alias = NodePath.join(fixture.repo, "worktrees-alias");
        yield* linkDirectory(NodePath.dirname(sibling), alias);
        const other = shell({
          id: ThreadId.make("other"),
          branch: "other",
          worktreePath: NodePath.join(alias, NodePath.basename(sibling)),
        });
        fixture.setThreads([other, owner]);
        const queue = (thread: typeof owner) =>
          queueWorktreeRelease({
            stateDir: fixture.config.stateDir,
            threadId: thread.id,
            runId,
            worktreePath: thread.worktreePath!,
            durableRef: "refs/heads/main",
          });
        yield* queue(owner);
        yield* queue(other);
        const validJson = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const damagedJson = (yield* fixture.ownershipStore.getWorkspace(sibling))!.requestJson!;
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: sibling,
          state: "active",
          releaseStage: "queued",
          requestJson:
            kind === "truncated"
              ? "{"
              : kind === "mismatched"
                ? validJson
                : JSON.stringify({
                    ...JSON.parse(damagedJson),
                    version: 99,
                  }),
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((e) => e.path === fixture.worktree)?.outcome).toBe("removed");
        expect(report.entries.find((e) => e.path === other.worktreePath)?.reason).toMatch(
          /release request/i,
        );
        expect(yield* fixture.fs.exists(sibling)).toBe(true);
        expect((yield* fixture.ownershipStore.getWorkspace(sibling))?.releaseStage).toBe("queued");
      }),
    ),
);

const seedDelegateResult = (
  sql: SqlClient.SqlClient,
  input: {
    readonly childId: ThreadId;
    readonly childRunId: RunId;
    readonly parentId: ThreadId;
    readonly observerRunId: RunId;
  },
) =>
  Effect.gen(function* () {
    const { childId, childRunId, parentId, observerRunId } = input;
    const taskId = NodeId.make("node:delegated-task:release-result");
    const spawnedAt = DateTime.formatIso(at(-3 * DAY_MS));
    const reportedAt = DateTime.formatIso(at(-2 * DAY_MS));
    const observedAt = DateTime.formatIso(at(-DAY_MS));
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES
        ('spawner', ${parentId}, 1, 'codex', 'completed', ${spawnedAt}, ${spawnedAt}, '{}'),
        (${childRunId}, ${childId}, 1, 'codex', 'completed', ${spawnedAt}, ${reportedAt},
          ${JSON.stringify({ delegatedTaskId: taskId })}),
        (${observerRunId}, ${parentId}, 2, 'codex', 'completed', ${reportedAt}, ${observedAt}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId}, ${parentId}, 'spawner', 'root', 'codex', ${childId}, 'app_owned',
        'completed', ${reportedAt}, ${reportedAt},
        ${JSON.stringify({
          result: "Finished delegated work",
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        })}, 'acknowledged')`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status,
       updated_at, payload_json)
      VALUES ('transfer', ${childId}, ${parentId}, 'spawner', 'subagent_result', 'consumed',
        ${reportedAt}, ${JSON.stringify({ sourcePoint: { runId: childRunId } })})`;
    return sql`UPDATE orchestration_v2_projection_subagents
      SET payload_json = json_set(payload_json, '$.completionDelivery.observedByRunId', ${observerRunId},
        '$.completionDelivery.observedAt', ${observedAt}, '$.completionDelivery.resultFingerprint', ${resultFingerprint("Finished delegated work")}),
        updated_at = ${observedAt}
      WHERE subagent_id = ${taskId}`;
  });

it.effect(
  "replays an owner-qualified delegated checkout release after its parent receives the result",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("delegate-run");
        const parentId = ThreadId.make("parent");
        const thread = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledAt: at(-DAY_MS),
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([thread]);
        const recordParentRead = yield* seedDelegateResult(sql, {
          childId: thread.id,
          childRunId: runId,
          parentId,
          observerRunId: RunId.make("reader"),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: thread.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Parent has not received this delegate's result",
        );
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        yield* recordParentRead;
        yield* fixture.activate(Stream.empty);
        yield* fixture.service.reports.pipe(
          Stream.filter((report) => report?.counts.removed === 1),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect("requires the approved child's result and a completed parent run that received it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:fixture");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
    });
    const run = RunId.make("child-run");
    const consumed = () => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const now = DateTime.formatIso(at(0));
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${run}, 'child', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('spawner', 'parent', 1, 'test', 'completed', ${now}, ${now}, '{}'),
        ('reader', 'parent', 2, 'test', 'completed', ${now}, ${now}, '{"userMessageId":"wake"}'),
        ('stranger', 'elsewhere', 1, 'test', 'completed', ${now}, ${now}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','test','child','app_owned','completed',${now},${now},
        '{"result":"Done","completionDelivery":{"state":"acknowledged","observedByRunId":"reader"}}','acknowledged')`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
      VALUES ('transfer','child','parent','spawner','subagent_result','consumed',${now},'{"sourcePoint":{"runId":"previous"}}')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers
      SET payload_json = json_set(payload_json, '$.sourcePoint.runId', ${run})`;
    // A later write can carry an observer that acknowledged the task before it published its result.
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ runId: "reader", at: now, verified: true })}))`;
    expect(yield* consumed()).toBe(false);
    const historical = {
      id: taskId,
      status: "completed",
      result: "Done",
      updatedAt: now,
      completionDelivery: { state: "acknowledged", observedByRunId: "reader" },
    };
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
      command_id,actor_kind,payload_json,metadata_json,application_event_version)
      VALUES ('observation','thread','parent',1,'subagent.updated',${now},'read-result','server',${JSON.stringify(historical)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,
      accepted_at,result_sequence,status) VALUES ('read-result','thread','parent',
        'delegated_task.completion-delivery.acknowledge',${now},1,'accepted')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_command_receipts SET command_type='delegated_task.completion-delivery.observe-disposed' WHERE command_id='read-result'`;
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.completionDelivery.state','disposed','$.result','Old result') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.result','Done') WHERE event_id='observation'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`DELETE FROM orchestration_events WHERE event_id='observation'`;

    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json, '$.terminalResultObservation')`;
    const later = DateTime.formatIso(at(DAY_MS));
    yield* sql`UPDATE orchestration_v2_projection_subagents SET updated_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedAt', ${now})`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.resultFingerprint', ${resultFingerprint("Done")})`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${later}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at = ${now}, updated_at = ${now}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"delegatedTaskId":"other-task"}' WHERE run_id = ${run}`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.delegatedTaskId', ${taskId}) WHERE run_id = ${run}`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json =
      json_set(payload_json, '$.completionDelivery.observedByRunId', 'stranger')`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'delivered'`;
    const fullText = `Delegated task ${taskId} [completed]:\nDone`;
    const wake = {
      createdBy: "agent",
      creationSource: "server",
      text: fullText,
      delegatedCompletion: { parentRunId: "spawner", taskIds: [taskId] },
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('wake','parent','reader','user',0,${now},${now},${JSON.stringify(wake)})`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', payload_json = '{"userMessageId":"started-earlier"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'elsewhere'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET target_thread_id = 'parent'`;
    // Older notifications can retain a display ID from before the structured task was remapped.
    const historicText =
      "Delegated task node:delegated-task:command%253Afixture (Build) [completed]:\nDone";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.title', 'Build') WHERE subagent_id = ${taskId}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    const setWake = (message: typeof wake) =>
      sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify(message)} WHERE message_id = 'wake'`;
    for (const changed of [
      { ...wake, text: historicText.replace("command%253Afixture", "command%253Aother") },
      { ...wake, text: historicText.replace("(Build)", "(Different task)") },
      { ...wake, text: historicText + " later" },
      { ...wake, text: historicText.slice(0, -1) },
      { ...wake, text: historicText, creationSource: "client" },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "spawner", taskIds: [NodeId.make("other")] },
      },
      {
        ...wake,
        text: historicText,
        delegatedCompletion: { parentRunId: "other", taskIds: [taskId] },
      },
    ]) {
      yield* setWake(changed);
      expect(yield* consumed()).toBe(false);
    }
    yield* setWake({ ...wake, text: historicText });
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"wake"}' WHERE run_id = 'reader'`;
    expect(yield* consumed()).toBe(true);
    const oversizedResult = "é".repeat(8_000);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json, '$.result', ${oversizedResult}) WHERE subagent_id = ${taskId}`;
    yield* setWake({ ...wake, text: historicText.replace("Done", oversizedResult) });
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(json_set(payload_json, '$.result', 'Done'), '$.title') WHERE subagent_id = ${taskId}`;
    // A sibling can quote the full result even when the budget omitted this task's own report.
    const sibling = fullText.padStart(15_970, "x");
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('s','parent','spawner','root','test','app_owned','completed',${now},${JSON.stringify({ result: sibling })})`;
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify({
      ...wake,
      delegatedCompletion: { parentRunId: "spawner", taskIds: ["s", taskId] },
      text: `Delegated task s [completed]:\n${sibling}\n\nDelegated task ${taskId} [completed]. Use task_status with taskId ${taskId} to read the result.`,
    })}`;
    expect(yield* consumed()).toBe(false);
    // A Stop closes the spawning run's delivery, which ends a wake already delivered.
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json,
      '$.delegatedCompletion', json('{"disposition":"stopped","nextGeneration":2,"delivery":null}'))
      WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state = 'disposed',
      payload_json = json_set(payload_json, '$.completionDelivery', json('{"state":"disposed","observedByRunId":null}'))
      WHERE subagent_id = ${taskId}`;
    expect(yield* consumed()).toBe(true);
    // A result whose spawning run is gone was dropped without anyone deciding to.
    yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
    expect(yield* consumed()).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("binds explicit reads and inline wakes to the saved child's published result", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parent = ThreadId.make("parent");
    const task = NodeId.make("node:delegated-task:release-result");
    const original = RunId.make("original");
    const continuation = RunId.make("continuation");
    const reader = RunId.make("reader");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: task },
    });
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    const first = DateTime.formatIso(at(-2 * DAY_MS));
    const published = DateTime.formatIso(at(-DAY_MS - 1000));
    const observed = DateTime.formatIso(at(-DAY_MS));
    const recordRead = yield* seedDelegateResult(sql, {
      childId: child.id,
      childRunId: original,
      parentId: parent,
      observerRunId: reader,
    });
    yield* recordRead;
    // The older transfer lacks timestamps. There is only one possible publisher.
    expect(yield* consumed(original)).toBe(true);
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${continuation},${child.id},2,'codex','completed',${first},${published},'{}')`;
    expect(yield* consumed(original)).toBe(false);

    const result = "A different result from the continuation.";
    yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at=${published},
      payload_json=json_set(payload_json,'$.completedAt',${published},'$.result',${result},
        '$.completionDelivery.resultFingerprint',${resultFingerprint(result)}) WHERE subagent_id=${task}`;
    yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
      (context_transfer_id,source_thread_id,target_thread_id,target_run_id,type,status,updated_at,payload_json)
      VALUES ('publication',${child.id},${parent},'spawner','subagent_result','consumed',${published},
        ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: continuation }, createdAt: published, consumedAt: published })})`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);

    yield* sql`UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='delivered',
      payload_json=json_set(payload_json,'$.completionDelivery',json('{"state":"delivered","observedByRunId":null}'))
      WHERE subagent_id=${task}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{"userMessageId":"wake"}' WHERE run_id=${reader}`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES ('wake',${parent},${reader},'user',0,${first},${first},${JSON.stringify({
        createdBy: "agent",
        creationSource: "server",
        text: `Delegated task ${task} [completed]:\n${result}`,
        delegatedCompletion: { parentRunId: "spawner", taskIds: [task] },
      })})`;
    expect(yield* consumed(continuation)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_messages SET created_at=${observed}, updated_at=${observed} WHERE message_id='wake'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(true);
    // An independent read cannot identify either publisher when both transfers claim the same instant.
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET payload_json=json_set(payload_json,
      '$.sourcePoint.threadId',${child.id},'$.createdAt',${published},'$.consumedAt',${published}) WHERE context_transfer_id='transfer'`;
    expect(yield* consumed(original)).toBe(false);
    expect(yield* consumed(continuation)).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("requires the native delegate response for the exact approved child run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const taskId = NodeId.make("node:delegated-task:command:native-read");
    const approved = RunId.make("approved-child-run");
    const previous = RunId.make("previous-child-run");
    const child = shell({
      id: ThreadId.make("child"),
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        rootThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
      latestRunId: approved,
      status: "completed",
      settledAt: at(5000),
    });
    const summary = "Finished reviewing the checkout.\nThe files are recoverable.";
    const started = DateTime.formatIso(at(0));
    const earlier = DateTime.formatIso(at(1000));
    const reported = DateTime.formatIso(at(2000));
    const acknowledged = DateTime.formatIso(at(3000));
    const returned = DateTime.formatIso(at(4000));
    const completed = DateTime.formatIso(at(5000));
    const task: OrchestrationV2Subagent = {
      id: taskId,
      threadId: ThreadId.make("parent"),
      origin: "app_owned",
      runId: RunId.make("spawner"),
      parentNodeId: NodeId.make("root"),
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: null,
      childThreadId: child.id,
      nativeTaskRef: null,
      prompt: "Review the checkout",
      title: null,
      model: null,
      status: "completed",
      startedAt: at(0),
      completedAt: at(2000),
      result: summary,
      updatedAt: at(3000),
      completionDelivery: { state: "acknowledged", observedByRunId: RunId.make("spawner") },
    };

    // Historical child runs can identify their task only through the child thread's original fork.
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${child.id}, 'project', 'Child', 'claudeAgent', 'full-access', 'default', ${started}, ${completed}, ${JSON.stringify(child)})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES ('spawner','parent',1,'claudeAgent','provider-thread','completed',${started},${completed},'{}'),
        (${previous},${child.id},1,'claudeAgent','child-provider','completed',${started},${earlier},'{}'),
        (${approved},${child.id},2,'claudeAgent','child-provider','completed',${reported},${reported},'{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
       status, completed_at, updated_at, payload_json, completion_delivery_state)
      VALUES (${taskId},'parent','spawner','root','claudeAgent',${child.id},'app_owned',
        'completed',${reported},${acknowledged},${JSON.stringify(task)},'acknowledged')`;
    for (const run of [previous, approved]) {
      const published = run === previous ? earlier : reported;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
        VALUES (${"transfer-" + run},${child.id},'parent','spawner','subagent_result','consumed',${published},
          ${JSON.stringify({ sourcePoint: { threadId: child.id, runId: run }, createdAt: published, consumedAt: published })})`;
    }
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
      VALUES ('attempt','parent','spawner',1,'root','claudeAgent','provider-thread','turn','completed',
        ${JSON.stringify({ startedAt: started, completedAt: completed })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
      VALUES ('turn','parent','provider-thread','root','attempt',1,'completed',${started},${completed},'{}')`;
    yield* sql`INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('ack','thread','parent',1,'subagent.updated',${acknowledged},'read-result','server',${JSON.stringify(task)},'{}',2)`;
    yield* sql`INSERT INTO orchestration_command_receipts(command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status)
      VALUES ('read-result','thread','parent','delegated_task.completion-delivery.acknowledge',${acknowledged},1,'accepted')`;
    const consumed = (run: RunId) => StorageCleanup.familyDelegateResultConsumed(sql, child, run);
    expect(yield* consumed(approved)).toBe(false);

    // readTask returns the original run and its transfer even after a continuation publishes
    // the same summary. The latest terminal fields identify the continuation's publication.
    const responseFor = (
      latestTerminalRunId: RunId | undefined,
      transferIds?: {
        resultContextTransferId?: string | null;
        latestTerminalResultContextTransferId?: string | null;
      },
    ) => {
      const response = {
        taskId,
        childThreadId: child.id,
        childRunId: previous,
        childNodeId: taskId,
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
        options: [],
        summary,
        latestTerminalRunId,
        latestTerminalStatus: latestTerminalRunId === undefined ? undefined : "completed",
        latestTerminalSummary: latestTerminalRunId === undefined ? undefined : null,
        latestTerminalResultContextTransferId: latestTerminalRunId === undefined ? undefined : null,
        hasPendingQuestion: false,
        pendingApproval: null,
        waitTimedOut: false,
        ...transferIds,
      };
      return JSON.stringify({
        nativeItemRef: { driver: "claudeAgent", nativeId: "toolu_delegate", strength: "strong" },
        toolName: "mcp__t3-code__delegate_task",
        input: { task: "Review the checkout", mode: "wait" },
        startedAt: started,
        completedAt: returned,
        output: { structuredContent: response, content: JSON.stringify(response) },
      });
    };
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('call','parent','spawner','root','provider-thread','turn',1,'dynamic_tool','completed',${returned},${responseFor(approved)})`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const transfers = {
      resultContextTransferId: "transfer-" + previous,
      latestTerminalResultContextTransferId: "transfer-" + approved,
    };
    const updateResponse = (payload: string) =>
      sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload} WHERE turn_item_id = 'call'`;
    yield* updateResponse(responseFor(previous));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(previous, { resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(undefined));
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = ${previous}`;
    expect(yield* consumed(approved)).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${previous}`;
    yield* updateResponse(
      responseFor(approved, {
        resultContextTransferId: null,
        latestTerminalResultContextTransferId: "unrelated",
      }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, { ...transfers, resultContextTransferId: null }));
    expect(yield* consumed(approved)).toBe(true);
    yield* updateResponse(responseFor(previous, transfers));
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(
      responseFor(approved, { ...transfers, latestTerminalResultContextTransferId: "unrelated" }),
    );
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // Migration 091 rewrote the structured result while its embedded JSON text retained the original IDs.
    const migratedCall = compactLegacyIdsInJson(
      responseFor(approved, transfers).replaceAll(
        taskId,
        "node:delegated-task:command%253Anative-read",
      ),
    );
    yield* updateResponse(migratedCall);
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    const store = yield* ProjectionStore.ProjectionStoreV2;
    const historical = yield* store.firstProvenTaskResultRead(task);
    expect(historical).toMatchObject({
      runId: "spawner",
      at: at(4000),
      sourceChildRunId: approved,
      proofVersion: 2,
    });
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation', json(${JSON.stringify({ ...historical, resultFingerprint: resultFingerprint(summary) })}))
      WHERE subagent_id = ${taskId}`;
    // Prove the versioned projected read alone still identifies which child's identical summary was returned.
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_remove(payload_json, '$.output') WHERE turn_item_id = 'call'`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(true);

    // An unversioned cached inferred observation (from the parent revision's looser SQL) must not
    // authorize release once raw tool output is gone.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_remove(payload_json,
      '$.terminalResultObservation.proofVersion') WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.proofVersion', 2) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(approved)).toBe(true);

    // A projected observation inherited from the old original-run inference must not
    // release that earlier checkout, including after the original tool output was pruned.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = json_set(payload_json,
      '$.terminalResultObservation.sourceChildRunId', ${previous}) WHERE subagent_id = ${taskId}`;
    expect(yield* consumed(previous)).toBe(false);
    expect(yield* consumed(approved)).toBe(false);
    yield* updateResponse(responseFor(approved, transfers));
    expect(yield* consumed(approved)).toBe(true);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect.each(["private delegate", "background command", "foreign background command"] as const)(
  "requires a completed result consumer to release the %s checkout",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const spans = yield* countSpans;
        const fixture = yield* cleanupFixture(undefined, true, sql).pipe(spans.trace);
        for (let row = 0; row < PER_ROW_PROBE; row++) {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${`unrelated-${row}`}, 'unrelated-thread', 'unrelated-run', 'echo hi',
              ${NodePath.join(fixture.config.stateDir, `unrelated-${row}`)}, ${fixture.config.stateDir},
              'exited', 0, ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(DAY_MS))},
              ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(0))})`;
        }
        fixture.disable();
        const child = kind === "private delegate";
        const foreign = kind === "foreign background command";
        const ownerId = ThreadId.make("thread-1");
        const parentId = child
          ? ThreadId.make("parent")
          : foreign
            ? ThreadId.make("foreign")
            : ownerId;
        const taskId = NodeId.make("node:delegated-task:result-consumer");
        const childRun = RunId.make("child-run");
        const laterRun = RunId.make("later-run");
        const ownerRun = child ? childRun : foreign ? RunId.make("owner-finished") : laterRun;
        const result = "Final task result";
        const cwd = foreign
          ? NodePath.join(fixture.config.stateDir, "command-alias")
          : fixture.worktree;
        if (foreign) {
          yield* Effect.promise(() =>
            NodeFSP.symlink(fixture.worktree, cwd, isWindowsHost ? "junction" : "dir"),
          );
        }
        const command = {
          command: "echo result",
          cwd,
          logPath: "command.log",
          timeoutMinutes: 1,
        };
        const reportedAt = DateTime.formatIso(at(-3 * DAY_MS));
        const failedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const laterAt = DateTime.formatIso(at(-DAY_MS));
        // Only work recorded after the checkout's Git pointer was written can concern it.
        const checkoutBorn = DateTime.formatIso(
          DateTime.makeUnsafe(
            Number(
              (yield* Effect.promise(() =>
                NodeFSP.stat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
              )).birthtimeNs / 1_000_000n,
            ),
          ),
        );
        const insertCommandRun = () => sql`INSERT INTO command_runs
          (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
          VALUES (${taskId}, ${parentId}, 'spawner', ${command.command}, ${cwd},
            ${fixture.config.stateDir}, 'exited', 0, ${reportedAt}, ${failedAt}, ${reportedAt}, ${reportedAt})`;
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRun,
          latestRunCompletedAt: child ? at(-3 * DAY_MS) : at(-DAY_MS),
          ...(child && {
            forkedFrom: { type: "node" as const, nodeId: taskId },
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent" as const,
            },
          }),
        });
        fixture.setThreads([owner]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${parentId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt}, '{}'),
            ('failed-reader', ${parentId}, 2, 'test', 'failed', ${reportedAt}, ${failedAt}, '{"userMessageId":"wake"}'),
            (${laterRun}, ${parentId}, 3, 'test', 'completed', ${failedAt}, ${laterAt}, '{"userMessageId":"unrelated"}'),
            ('foreign-reader', 'another-parent', 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
        if (child) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES (${childRun}, ${ownerId}, 1, 'test', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ delegatedTaskId: taskId })})`;
          yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
            (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json)
            VALUES ('transfer', ${ownerId}, ${parentId}, 'spawner', 'subagent_result', 'consumed', ${reportedAt},
              ${JSON.stringify({ sourcePoint: { runId: childRun } })})`;
        } else {
          if (foreign) {
            yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
              VALUES (${ownerRun}, ${ownerId}, 1, 'test', 'completed', ${failedAt}, ${laterAt}, '{}')`;
          }
          yield* insertCommandRun();
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${parentId}, 'spawner', 'root', 'test', ${child ? ownerId : null},
            'app_owned', 'completed', ${reportedAt}, ${foreign ? checkoutBorn : reportedAt},
            ${JSON.stringify({ result, ...(child ? {} : { command }), completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        const wake = {
          createdBy: "agent",
          creationSource: "server",
          text: `${child ? "Delegated task" : "Command"} ${taskId} [completed]:\n${result}`,
          delegatedCompletion: { parentRunId: "spawner", generation: 1, taskIds: [taskId] },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('wake', ${parentId}, 'failed-reader', 'user', 0, ${reportedAt}, ${reportedAt}, ${JSON.stringify(wake)}),
            ('unrelated', ${parentId}, ${laterRun}, 'user', 0, ${failedAt}, ${failedAt}, '{"text":"Unrelated work"}')`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const expectKept = (evidence: string) =>
          Effect.gen(function* () {
            const entry = (yield* fixture.service.runNow).entries.find(
              (row) => row.threadId === ownerId,
            );
            expect(entry?.outcome, `${evidence}: ${entry?.reason}`).toBe("kept");
            expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
              state: "active",
              releaseStage: "queued",
              requestJson: receipt,
            });
            expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          });
        const recordDelivery = (
          state: "acknowledged" | "disposed",
          observedByRunId: string | null,
        ) => sql`
          UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = ${state},
            payload_json = json_set(payload_json, '$.completionDelivery',
              json(${JSON.stringify({ state, observedByRunId })}))
          WHERE subagent_id = ${taskId}`;

        yield* expectKept("failed wake followed by an unrelated completed run");
        if (foreign) {
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* expectKept("foreign unread command in an aliased cwd after command-run pruning");
          yield* insertCommandRun();
        }
        yield* recordDelivery("acknowledged", null);
        yield* expectKept("acknowledgement without an observer");
        yield* recordDelivery("acknowledged", "failed-reader");
        yield* expectKept("acknowledgement from a failed observer");
        // Only a result whose spawning run is gone still needs a reader once its delivery is disposed.
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = 'gone' WHERE run_id = 'spawner'`;
        yield* recordDelivery("disposed", null);
        yield* expectKept("completion delivery disposed without being read");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'failed-reader'`;
        yield* expectKept("disposed result in an otherwise valid wake");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'failed-reader'`;
        yield* recordDelivery("acknowledged", laterRun);
        yield* sql`UPDATE orchestration_v2_projection_subagents
          SET completion_delivery_state = 'disposed' WHERE subagent_id = ${taskId}`;
        yield* expectKept("disposed delivery column without a matching payload state");
        yield* recordDelivery("disposed", "foreign-reader");
        yield* expectKept("disposed result with an observer on another thread");
        yield* recordDelivery("disposed", "failed-reader");
        yield* expectKept("disposed result with a failed observer");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE run_id = ${laterRun}`;
        yield* recordDelivery("disposed", laterRun);
        yield* expectKept("disposed result read by a parent run that is still running");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${laterAt} WHERE run_id = ${laterRun}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id = ${parentId} WHERE run_id = 'spawner'`;
        if (!child) {
          yield* sql`UPDATE command_runs SET run_id = 'wrong-spawner' WHERE task_id = ${taskId}`;
          yield* expectKept("command belongs to a different run than its projected task");
          yield* sql`UPDATE command_runs SET run_id = 'spawner' WHERE task_id = ${taskId}`;
        }
        if (foreign) {
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${fixture.repo})
            WHERE subagent_id = ${taskId}`;
          yield* expectKept("command cwd disagrees with its projected task");
          yield* sql`UPDATE orchestration_v2_projection_subagents
            SET payload_json = json_set(payload_json, '$.command.cwd', ${cwd})
            WHERE subagent_id = ${taskId}`;
          yield* sql`DELETE FROM command_runs WHERE task_id = ${taskId}`;
          yield* sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
             completed_at, updated_at, payload_json, completion_delivery_state)
            VALUES ('node:delegated-task:earlier-checkout', ${parentId}, 'earlier-spawner', 'root', 'test',
              NULL, 'app_owned', 'completed', ${reportedAt}, ${reportedAt},
              ${JSON.stringify({ result, command, completionDelivery: { state: "delivered", observedByRunId: null } })}, 'delivered')`;
        }
        const entry = (yield* fixture.service.runNow.pipe(spans.trace)).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        // A span per command row once filled the whole server trace ring.
        expect(spans.repeated(PER_ROW_PROBE)).toEqual([]);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.effect.each(
  (["command", "delegate"] as const).flatMap((kind) =>
    (
      [
        ["cancelled", "Cancelled.", "disposed", "disposed", "open", "removed"],
        ["cancelled", null, "disposed", "disposed", "open", "removed"],
        ["completed", "Final output", "disposed", "disposed", "open", "removed"],
        ["failed", "Exited with 1", "disposed", "disposed", "open", "removed"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "stopped", "removed"],
        ["completed", "Final output", "disposed", "disposed", "archived", "removed"],
        ["completed", "Final output", "delivered", "delivered", "stopped", "removed"],
        ["completed", "Final output", "delivered", "delivered", "open", "kept"],
        ["cancelled", "Cancelled.", "disposed", "delivered", "open", "kept"],
        ["completed", "Final output", "disposed", "disposed", "missing", "kept"],
        ["interrupted", "Stopped with its parent.", "disposed", "disposed", "missing", "kept"],
      ] as const
    ).map(([status, result, delivery, payloadState, spawner, outcome]) => ({
      kind,
      status,
      result,
      delivery,
      payloadState,
      spawner,
      outcome,
    })),
  ),
)(
  "a $status $kind result with delivery $delivery ($payloadState in its payload) whose spawning run is $spawner leaves its owner $outcome",
  ({ kind, status, result, delivery, payloadState, spawner, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerId = ThreadId.make("thread-1");
        const ownerRun = RunId.make("owner-run");
        const taskId = NodeId.make("node:delegated-task:disposed");
        const stoppedAt = DateTime.formatIso(at(-2 * DAY_MS));
        const finishedAt = DateTime.formatIso(at(-DAY_MS));
        const command = {
          command: "sleep 600",
          cwd: fixture.worktree,
          logPath: "command.log",
          timeoutMinutes: 10,
        };
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            status: "completed",
            latestRunId: ownerRun,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
          VALUES ('spawner', ${spawner === "missing" ? "gone" : ownerId}, 1, 'test', 'cancelled',
              ${stoppedAt}, ${stoppedAt}, ${JSON.stringify(
                spawner === "stopped" || spawner === "archived"
                  ? {
                      delegatedCompletion: {
                        disposition: spawner === "stopped" ? "stopped" : "disposed",
                        nextGeneration: 2,
                        delivery: null,
                      },
                    }
                  : {},
              )}),
            (${ownerRun}, ${ownerId}, 2, 'test', 'completed', ${stoppedAt}, ${finishedAt}, '{}')`;
        if (kind === "command") {
          yield* sql`INSERT INTO command_runs
            (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES (${taskId}, ${ownerId}, 'spawner', ${command.command}, ${command.cwd},
              ${fixture.config.stateDir}, 'stopped', NULL, ${stoppedAt}, ${finishedAt}, ${stoppedAt}, ${stoppedAt})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
           completed_at, updated_at, payload_json, completion_delivery_state)
          VALUES (${taskId}, ${ownerId}, 'spawner', 'root', 'test',
            ${kind === "delegate" ? "child-thread" : null}, 'app_owned', ${status}, ${stoppedAt}, ${stoppedAt},
            ${JSON.stringify({
              ...(result === null ? {} : { result }),
              ...(kind === "command" ? { command } : {}),
              completionDelivery: { state: payloadState, observedByRunId: null },
            })}, ${delivery})`;
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: ownerId,
          runId: ownerRun,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const entry = (yield* fixture.service.runNow).entries.find(
          (row) => row.threadId === ownerId,
        );
        expect(entry?.outcome, entry?.reason).toBe(outcome);
        if (outcome === "kept") {
          expect(entry?.reason).toContain("has no verified consumer in a completed run");
        }
        expect(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage ===
            "released",
        ).toBe(outcome === "removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(outcome === "kept");
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.live("releases the bound family only after every member settles and delivers", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fixture = yield* cleanupFixture(undefined, true, sql);
      fixture.disable();
      const ownerRunId = RunId.make("root-run");
      const childRunId = RunId.make("child-run");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: ownerRunId,
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      const child = {
        ...owner,
        id: ThreadId.make("child"),
        latestRunId: childRunId,
        latestRunCompletedAt: at(-2 * DAY_MS),
        lineage: {
          ...owner.lineage,
          parentThreadId: owner.id,
          relationshipToParent: "subagent" as const,
        },
      };
      fixture.setThreads([child, owner]);
      const recordParentRead = yield* seedDelegateResult(sql, {
        childId: child.id,
        childRunId,
        parentId: owner.id,
        observerRunId: ownerRunId,
      });
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId: ownerRunId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      const baseRequest = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const request = {
        ...baseRequest,
        family: [child, owner].map((member) => ({
          threadId: member.id,
          runId: member.latestRunId!,
          projectId: member.projectId,
          lineage: member.lineage,
        })),
      };
      yield* fixture.ownershipStore.queueRelease({ request });
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Parent has not received this delegate's result",
      );
      yield* recordParentRead;
      for (const changed of [
        { ...child, status: "failed" as const },
        { ...child, latestRunId: RunId.make("another-run"), latestUserMessageAt: at(0) },
        { ...child, settledAt: null },
      ]) {
        fixture.setThreads([owner, changed]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      }
      fixture.setThreads([owner, { ...child, latestRunId: RunId.make("another-run") }]);
      expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: "Withdrew release request superseded by finished run another-run",
      });
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        null,
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      yield* fixture.ownershipStore.queueRelease({ request });
      fixture.setThreads([
        owner,
        child,
        shell({ id: ThreadId.make("other"), worktreePath: fixture.worktree }),
      ]);
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      const staleParent = NodePath.join(fixture.repo, "former-worktree-parent");
      yield* fixture.fs.writeFileString(staleParent, "replacement");
      const historical = shell({
        id: ThreadId.make("historical"),
        worktreePath: NodePath.join(staleParent, NodePath.basename(fixture.worktree)),
        archivedAt: at(-DAY_MS),
      });
      fixture.setThreads([child, owner, historical]);
      const waiting = yield* Deferred.make<void>();
      const withLock = fixture.threadCommands.withLock;
      const tracked = NodePath.join(fixture.worktree, "tracked.txt");
      const localData = isWindowsHost
        ? tracked + ":owner-data"
        : NodePath.join(fixture.repo, "tracked-alias");
      const sweep = yield* withLock(
        child.id,
        Effect.gen(function* () {
          using _lock = vi
            .spyOn(fixture.threadCommands, "withLock")
            .mockImplementation(
              <A, E, R>(id: ThreadId, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
                (id === child.id ? Deferred.succeed(waiting, undefined) : Effect.void).pipe(
                  Effect.andThen(withLock(id, effect)),
                ),
            );
          const checking = yield* fixture.service.runNow.pipe(Effect.forkChild);
          expect(
            yield* Effect.raceFirst(
              Deferred.await(waiting).pipe(Effect.as("waiting")),
              Fiber.join(checking).pipe(Effect.map((r) => r.entries[0]?.reason)),
            ),
          ).toBe("waiting");
          if (isWindowsHost)
            yield* Effect.promise(() => NodeFSP.writeFile(localData, "owner data"));
          else yield* fixture.fs.link(tracked, localData);
          return checking;
        }),
      );
      const held = (yield* Fiber.join(sweep)).entries.find((item) => item.threadId === owner.id);
      expect(held?.outcome, held?.reason).toBe("kept");
      expect(held?.reason).toContain(
        isWindowsHost ? "private-stream" : 'unverified hard links at "tracked.txt"',
      );
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
      });
      if (isWindowsHost)
        expect(yield* Effect.promise(() => NodeFSP.readFile(localData, "utf8"))).toBe("owner data");
      yield* Effect.promise(() => NodeFSP.unlink(localData));
      const report = yield* fixture.service.runNow;
      const entry = report.entries.find((item) => item.threadId === owner.id);
      expect(report.entries.some((item) => item.threadId === historical.id)).toBe(false);
      expect(entry?.outcome, entry?.reason).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(
        (yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"])).stdout,
      ).not.toContain(fixture.worktree);
    }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
  ),
);

const insertNativeSubagent = (
  sql: SqlClient.SqlClient,
  row: {
    id: string;
    parentThreadId: ThreadId;
    runId: string | null;
    childThreadId: ThreadId;
    status: string;
    at: DateTime.Utc;
  },
) => {
  const time = DateTime.formatIso(row.at);
  return sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
      status, started_at, completed_at, updated_at, payload_json
    ) VALUES (
      ${row.id}, ${row.parentThreadId}, ${row.runId}, 'node:parent', 'antigravity',
      ${row.childThreadId}, 'provider_native', ${row.status}, ${time}, ${time}, ${time}, '{}'
    )
  `;
};

it.live(
  "removes a released family with finished provider-native subagents and holds while one runs or is superseded",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerRunId = RunId.make("root-run");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRunId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const nativeChild = {
          ...owner,
          id: ThreadId.make("thread:subagent:native-1"),
          status: "idle" as const,
          latestRunId: null,
          latestRunCompletedAt: null,
          settledAt: at(-2 * DAY_MS),
          settledOverride: "settled" as const,
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            ...owner.lineage,
            parentThreadId: owner.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([nativeChild, owner]);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
          ) VALUES (
            ${ownerRunId}, ${owner.id}, 1, 'antigravity', 'completed', ${DateTime.formatIso(at(-2 * DAY_MS))},
            ${DateTime.formatIso(at(-DAY_MS))}, '{}'
          )
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:native-1",
          parentThreadId: owner.id,
          runId: ownerRunId,
          childThreadId: nativeChild.id,
          status: "idle",
          at: at(-2 * DAY_MS),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const baseRequest = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...baseRequest,
            family: [
              {
                threadId: owner.id,
                runId: ownerRunId,
                projectId: owner.projectId,
                lineage: owner.lineage,
              },
              {
                threadId: nativeChild.id,
                runId: ownerRunId,
                projectId: nativeChild.projectId,
                lineage: nativeChild.lineage,
              },
            ],
          },
        });

        // While running, the checkout stays held.
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'running', completed_at = NULL
          WHERE subagent_id = 'node:native-1'
        `;
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        // A newer native subagent invocation on another run holds the approved release.
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'idle', completed_at = ${DateTime.formatIso(at(-2 * DAY_MS))}
          WHERE subagent_id = 'node:native-1'
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:native-2",
          parentThreadId: owner.id,
          runId: "root-run-2",
          childThreadId: nativeChild.id,
          status: "completed",
          at: at(-DAY_MS),
        });
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        // Once only the approved finished native subagent remains, cleanup removes the worktree.
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'node:native-2'`;
        const report = yield* fixture.service.runNow;
        const entry = report.entries.find((item) => item.threadId === owner.id);
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.live(
  "removes a released family with a finished nested provider-native subagent under its ancestor's run and holds while it runs",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const ownerRunId = RunId.make("root-run");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: ownerRunId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const nativeSubagent = (id: string, parentThreadId: ThreadId) => ({
          ...owner,
          id: ThreadId.make(id),
          status: "idle" as const,
          latestRunId: null,
          latestRunCompletedAt: null,
          settledAt: at(-2 * DAY_MS),
          settledOverride: "settled" as const,
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            ...owner.lineage,
            parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        });
        const workflow = nativeSubagent("thread:subagent:workflow", owner.id);
        const critic = nativeSubagent("thread:subagent:critic", workflow.id);
        fixture.setThreads([critic, workflow, owner]);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
          ) VALUES (
            ${ownerRunId}, ${owner.id}, 1, 'antigravity', 'completed', ${DateTime.formatIso(at(-2 * DAY_MS))},
            ${DateTime.formatIso(at(-DAY_MS))}, '{}'
          )
        `;
        yield* insertNativeSubagent(sql, {
          id: "node:workflow",
          parentThreadId: owner.id,
          runId: ownerRunId,
          childThreadId: workflow.id,
          status: "completed",
          at: at(-2 * DAY_MS),
        });
        yield* insertNativeSubagent(sql, {
          id: "node:critic",
          parentThreadId: workflow.id,
          runId: null,
          childThreadId: critic.id,
          status: "running",
          at: at(-2 * DAY_MS),
        });
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: ownerRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const baseRequest = yield* decodeReleaseRequest(
          (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
        );
        yield* fixture.ownershipStore.queueRelease({
          request: {
            ...baseRequest,
            family: [owner, workflow, critic].map((member) => ({
              threadId: member.id,
              runId: ownerRunId,
              projectId: member.projectId,
              lineage: member.lineage,
            })),
          },
        });

        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");

        yield* sql`
          UPDATE orchestration_v2_projection_subagents SET status = 'completed'
          WHERE subagent_id = 'node:critic'
        `;
        const report = yield* fixture.service.runNow;
        const entry = report.entries.find((item) => item.threadId === owner.id);
        expect(entry?.outcome, entry?.reason).toBe("removed");
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
    ),
);

it.live("releases a settled family through ancestor aliases and rechecks new alias owners", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const parent = NodePath.dirname(fixture.worktree);
      const ownerAlias = NodePath.join(fixture.repo, "owner-worktrees");
      const otherAlias = NodePath.join(fixture.repo, "other-worktrees");
      const linkedCheckout = NodePath.join(fixture.repo, "checkout-link");
      for (const [target, alias] of [
        [parent, ownerAlias],
        [parent, otherAlias],
        [fixture.worktree, linkedCheckout],
      ] as const)
        yield* Effect.promise(() =>
          NodeFSP.symlink(target, alias, isWindowsHost ? "junction" : "dir"),
        );
      const root = shell({
        branch: "feature",
        worktreePath: NodePath.join(ownerAlias, NodePath.basename(fixture.worktree)),
        status: "completed",
        latestRunId: RunId.make("finished-root"),
        latestRunCompletedAt: at(-3 * DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      const side = shell({
        id: ThreadId.make("side"),
        latestRunId: RunId.make("finished-side"),
        latestRunCompletedAt: at(-2 * DAY_MS),
        status: "completed",
        branch: root.branch,
        worktreePath: fixture.worktree,
        lineage: {
          rootThreadId: root.id,
          parentThreadId: root.id,
          relationshipToParent: "fork",
          sideChat: true,
        },
      });
      fixture.setThreads([root, side]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: root.id,
        runId: root.latestRunId!,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const baseRequest = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const request = {
        ...baseRequest,
        family: [root, side].map((member) => ({
          threadId: member.id,
          projectId: member.projectId,
          runId: member.latestRunId!,
          lineage: member.lineage,
        })),
      };
      yield* fixture.ownershipStore.queueRelease({ request });
      for (const changes of [
        { worktreePath: linkedCheckout },
        { settledOverride: "active" as const },
        { autoSettleDisabledAt: at(-DAY_MS) },
        { latestRunCompletedAt: at(0) },
        { updatedAt: at(0) },
        { snoozedUntil: at(DAY_MS) },
      ]) {
        fixture.setThreads([root, { ...side, ...changes }]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
      }
      fixture.setThreads([root, side]);
      const unrelated = shell({
        id: ThreadId.make("unrelated-alias"),
        branch: root.branch,
        worktreePath: NodePath.join(otherAlias, NodePath.basename(fixture.worktree)),
      });
      fixture.setOpenSessionCwd(fixture.worktree);
      fixture.setSessionLive(false);
      fixture.setOnLiveCheck(Effect.sync(() => fixture.setThreads([root, side, unrelated])));
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Checkout is shared by another thread",
      );
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        "queued",
      );
      fixture.setOnLiveCheck(Effect.void);
      fixture.setThreads([root, side]);
      fixture.setDeletedThreads([{ ...unrelated, deletedAt: at(0) }]);
      expect(
        (yield* fixture.service.runNow).entries.find((entry) => entry.threadId === root.id)?.reason,
      ).toBe("Checkout still has a deleted owner");
      fixture.setDeletedThreads([]);
      {
        const receipt = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const switchBranch = fixture
          .command(fixture.worktree, ["switch", "-c", "replacement"])
          .pipe(
            Effect.asVoid,
            Effect.orDie,
            Effect.tap(() => Effect.sync(() => fixture.setOnLiveCheck(Effect.void))),
          );
        // Change only the branch, during the last session lookup with both family locks held.
        const withLock = fixture.threadCommands.withLock;
        using _lock = vi
          .spyOn(fixture.threadCommands, "withLock")
          .mockImplementation(
            <A, E, R>(id: ThreadId, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
              withLock(
                id,
                id === side.id
                  ? Effect.sync(() => fixture.setOnLiveCheck(switchBranch)).pipe(
                      Effect.andThen(effect),
                    )
                  : effect,
              ),
          );
        const held = (yield* fixture.service.runNow).entries[0];
        expect(held?.outcome, held?.reason).toBe("kept");
        expect(
          (yield* fixture.command(fixture.worktree, ["branch", "--show-current"])).stdout.trim(),
        ).toBe("replacement");
        expect(
          (yield* fixture.command(fixture.worktree, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(request.head);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: receipt,
        });
        yield* fixture.command(fixture.worktree, ["switch", "feature"]);
      }
      const result = (yield* fixture.service.runNow).entries[0];
      expect(result?.outcome, result?.reason).toBe("removed");
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
    }),
  ),
);

it.live(
  "rechecks deleted owners and ignores only a finished unused side chat from this checkout family",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const root = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: RunId.make("finished-root"),
          latestRunCompletedAt: at(-2 * DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        const closed = shell({
          id: ThreadId.make("closed-side"),
          branch: root.branch,
          worktreePath: root.worktreePath,
          deletedAt: at(-DAY_MS),
          lineage: {
            rootThreadId: root.id,
            parentThreadId: root.id,
            relationshipToParent: "fork",
            sideChat: true,
          },
        });
        fixture.setThreads([root]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: root.id,
          runId: root.latestRunId!,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        fixture.setDeletedThreads([closed]);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Checkout still has a deleted owner",
        );
        fixture.setDeletedThreads([{ ...closed, projectId: ProjectId.make("other") }], [closed.id]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.setDeletedThreads(
          [{ ...closed, lineage: { ...closed.lineage, parentThreadId: ThreadId.make("missing") } }],
          [closed.id],
        );
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.setDeletedThreads([closed], [closed.id]);
        // A different deleted owner appears after the first ownership check.
        fixture.setOpenSessionCwd(fixture.worktree);
        fixture.setSessionLive(false);
        fixture.setOnLiveCheck(
          Effect.sync(() =>
            fixture.setDeletedThreads(
              [closed, { ...closed, id: ThreadId.make("another-owner") }],
              [closed.id],
            ),
          ),
        );
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Checkout still has a deleted owner",
        );
        fixture.setOnLiveCheck(Effect.void);
        fixture.setDeletedThreads([closed], [closed.id]);
        const result = (yield* fixture.service.runNow).entries[0];
        expect(result?.outcome, result?.reason).toBe("removed");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
      }),
    ),
);

it.live.skipIf(!isWindowsHost)(
  "keeps a tracked NTFS stream written after the owner queues an ordinary release",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(0),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const queued = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        const stream = NodePath.join(fixture.worktree, "tracked.txt:private");
        yield* Effect.promise(() => NodeFSP.writeFile(stream, "owner data"));

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "kept",
          reason:
            "Windows worktree contains data or filesystem entries that could not be verified (private-stream)",
        });
        expect(yield* Effect.promise(() => NodeFSP.readFile(stream, "utf8"))).toBe("owner data");
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: queued,
        });
        const { stdout } = yield* fixture.command(fixture.repo, [
          "worktree",
          "list",
          "--porcelain",
        ]);
        expect(stdout.split(/\r?\n/)).toContain("branch refs/heads/feature");
      }),
    ),
);

it.live("retains worktree-only history and rejects a release overtaken by a follow-up", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(0),
      });
      fixture.setThreads([owner]);
      yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "private"]);
      const unique = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      yield* fixture.command(fixture.worktree, ["reset", "--hard", "main"]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const messageFile = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "COMMIT_EDITMSG",
      ])).stdout.trim();
      yield* fixture.fs.remove(messageFile);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Worktree has commits outside the durable ref",
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      const archive = "refs/archive/worktree-handoff/private";
      yield* fixture.command(fixture.repo, ["update-ref", archive, unique]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
        alsoDurable: [archive],
      });
      fixture.setThreads([
        {
          ...owner,
          latestRunId: RunId.make("follow-up"),
          status: "running",
          latestRunCompletedAt: null,
        },
      ]);
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Thread is running or has pending work",
      );
      fixture.setThreads([owner]);
      const privateRef = "refs/worktree/review";
      yield* fixture.command(fixture.worktree, ["update-ref", privateRef, unique]);
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe("Worktree has private refs");
      yield* fixture.command(fixture.worktree, ["update-ref", "-d", privateRef]);
      const admin = (yield* fixture.command(fixture.worktree, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      yield* fixture.fs.makeDirectory(`${admin}/logs/refs/worktree`, { recursive: true });
      yield* fixture.fs.writeFileString(`${admin}/logs/refs/worktree/review`, "");
      expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
        "Worktree has private reflogs",
      );
      // Deleting a worktree-only ref and its reflog leaves their emptied folders.
      yield* fixture.command(fixture.worktree, [
        "update-ref",
        "--create-reflog",
        privateRef,
        unique,
      ]);
      yield* fixture.command(fixture.worktree, ["update-ref", "-d", privateRef]);
      yield* fixture.fs.makeDirectory(`${admin}/refs/worktree`, { recursive: true });
      yield* fixture.fs.makeDirectory(`${admin}/logs/refs/worktree`, { recursive: true });
      if (!isWindowsHost) {
        const logs = NodePath.join(admin, "logs");
        const savedLogs = NodePath.join(fixture.repo, "saved-worktree-logs");
        const emptyDirectory = yield* fixture.fs.makeTempDirectoryScoped();
        yield* fixture.fs.rename(logs, savedLogs);
        yield* fixture.fs.symlink(emptyDirectory, logs);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Worktree has private reflogs",
        );
        yield* fixture.fs.remove(logs);
        yield* fixture.fs.rename(savedLogs, logs);
      }
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
    }),
  ),
);

it.live.each([
  { policy: "tracked-changes", kind: "worktree" },
  { policy: "tracked-changes", kind: "repository" },
  { policy: "tracked-changes", kind: "uppercase" },
  { policy: "tracked-changes", kind: "bare" },
  { policy: "uncommitted-changes", kind: "worktree" },
  { policy: "uncommitted-changes", kind: "repository" },
  { policy: "uncommitted-changes", kind: "uppercase" },
  { policy: "uncommitted-changes", kind: "bare" },
] as const)("keeps an ignored nested $policy / $kind", ({ policy, kind }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy(policy);
      const nested = `${worktree}/dist/nested`;
      if (kind === "worktree" || kind === "uppercase") {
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

it.live.each(["repository", "worktree"] as const)(
  "inspects a %s in a pnpm store excluded from reclaimed bytes",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const storeDir = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-store-" });
        const nested = `${worktree}/node_modules/.pnpm/nested`;
        yield* command(
          repo,
          kind === "worktree"
            ? ["worktree", "add", "-b", "nested", nested]
            : ["clone", "--no-hardlinks", repo, nested],
        );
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

describe.skipIf(!isDarwinHost)("automatic cleanup on macOS", () => {
  it.live.each(["checkout", "nested submodule"] as const)(
    "keeps a tracked resource fork in the %s",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          let lateWrite: { root: string; child: string; fork: string } | undefined;
          let childChecked = false;
          const fixture = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                git.execute(input).pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if (input.operation !== "StorageCleanup.localChanges" || !lateWrite) return;
                      if (input.cwd === lateWrite.child) childChecked = true;
                      if (childChecked && input.cwd === lateWrite.root) {
                        const { fork } = lateWrite;
                        yield* Effect.promise(() => NodeFSP.writeFile(fork, "owner data"));
                        lateWrite = undefined;
                      }
                    }),
                  ),
                ),
            }),
          );
          const cwd = location === "checkout" ? fixture.worktree : fixture.child;
          const fork = `${cwd}/tracked.txt/..namedfork/rsrc`;
          fixture.setPolicy("tracked-changes");
          lateWrite = { root: fixture.worktree, child: fixture.child, fork };
          yield* fixture.fs.writeFileString(`${fixture.worktree}/.env`, "keep while held");
          expect((yield* fixture.command(cwd, ["status", "--porcelain"])).stdout).toBe("");
          const report = yield* fixture.service.runNow;
          const entry = report.entries.find((item) => item.path === fixture.worktree);
          expect(entry?.outcome, entry?.reason).toBe("kept");
          expect(entry?.reason).toMatch(/tracked POSIX metadata/i);
          expect(yield* fixture.fs.readFileString(fork)).toBe("owner data");
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/.env`)).toBe(
            "keep while held",
          );
        }),
      ),
  );
});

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

it.live("keeps a task folder while a process is starting in a checkout beside its project", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads } = yield* cleanupFixture();
      const web = NodePath.join(repo, "..", `${NodePath.basename(repo)}-web`);
      yield* fs.makeDirectory(web, { recursive: true });
      yield* command(web, ["init", "-b", "main"]);
      yield* command(web, ["config", "user.email", "cleanup@example.test"]);
      yield* command(web, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(NodePath.join(web, "tracked.txt"), "original\n");
      yield* command(web, ["add", "."]);
      yield* command(web, ["commit", "-m", "initial"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          workspaceRoot: repo,
          trackedFolders: [{ name: "web", path: web }],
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
      const sibling = taskFolder.repositories[0]!.worktreePath;
      expect(sibling.startsWith(`${taskFolder.projectPath}${NodePath.sep}`)).toBe(false);
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: taskFolder.projectPath })]);

      yield* withWorkspaceProcessStart(service.runNow, [sibling]);

      expect(yield* fs.exists(sibling)).toBe(true);
      expect(yield* fs.exists(taskFolder.projectPath)).toBe(true);
    }),
  ),
);

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads } = yield* cleanupFixture();
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = NodePath.join(repo, "dist", name);
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(NodePath.join(folder, "tracked.txt"), "original\n");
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
      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(NodePath.join(root, "dist", "api", "tracked.txt"), "uncommitted\n");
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
          path: NodePath.join(root, "dist", "api"),
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        },
        {
          path: NodePath.join(root, "dist", "web"),
          outcome: "removed",
          reason: expect.any(String),
        },
      ]);
      expect(
        report.entries.find((entry) => entry.path === NodePath.join(root, "dist", "web"))?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(NodePath.join(root, "dist", "api", "tracked.txt"))).toBe(
        "uncommitted\n",
      );
      expect(yield* fs.exists(NodePath.join(root, "dist", "web"))).toBe(false);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      yield* command(NodePath.join(root, "dist", "api"), ["checkout", "--", "tracked.txt"]);
      // Git deletes the checkout, then fails on metadata it cannot delete.
      const adminDir = (yield* command(NodePath.join(root, "dist", "api"), [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const stuck = NodePath.join(adminDir, "scratch");
      yield* fs.makeDirectory(stuck);
      yield* fs.writeFileString(NodePath.join(stuck, "f"), "x\n");
      yield* withBlockedGitMetadata(
        fs,
        stuck,
        NodePath.join(stuck, "f"),
        Effect.gen(function* () {
          const second = yield* service.runNow;

          expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
            [NodePath.join(root, "dist", "api"), root].map((path) =>
              expect.objectContaining({ path, outcome: "kept" }),
            ),
          );
          expect(yield* fs.exists(NodePath.join(root, "dist", "api"))).toBe(false);
          // The checkout is gone, so the folder goes and only the record keeps the metadata in view.
          expect(
            (yield* service.runNow).entries.filter((entry) => entry.path?.startsWith(root)),
          ).toEqual(
            [
              { path: NodePath.join(root, "dist", "api"), outcome: "failed" },
              { path: root, outcome: "removed" },
            ].map((entry) => expect.objectContaining(entry)),
          );
          expect(yield* fs.exists(root)).toBe(false);
        }),
      );
      expect((yield* service.runNow).entries).toEqual([
        expect.objectContaining({ path: NodePath.join(root, "dist", "api"), outcome: "removed" }),
      ]);
      expect(yield* fs.exists(adminDir)).toBe(false);
      expect(yield* fs.readFileString(NodePath.join(api.path, "tracked.txt"))).toBe("original\n");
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

it.live.each(["exclude rules", "configuration", "hook"] as const)(
  "keeps an old-form submodule whose embedded repository has local %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const legacy = `${worktree}/legacy`;
        yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
        yield* command(worktree, ["submodule", "add", repo, "legacy"]);
        yield* command(worktree, ["commit", "-am", "record legacy"]);
        expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
        const local =
          kind === "exclude rules"
            ? `${legacy}/.git/info/exclude`
            : kind === "hook"
              ? `${legacy}/.git/hooks/pre-commit`
              : `${legacy}/.git/config`;
        if (kind === "configuration") yield* command(legacy, ["config", "local.only", "keep me"]);
        else yield* fs.writeFileString(local, "# local\nlocal-only.txt\n");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("local"),
        });
        expect(yield* fs.exists(local)).toBe(true);
      }),
    ),
);

it.live("keeps submodules when stored repository metadata is malformed", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
      yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("inspected") });
      expect(yield* fs.exists(worktree)).toBe(true);
      expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
      expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
        "keep while the worktree stays\n",
      );
    }),
  ),
);

it.live("preserves late tracked edits when submodules were never initialized", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture();
      const { service, fs, worktree, command } = fixture;
      const head = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      yield* fs.writeFileString(
        `${worktree}/.gitmodules`,
        '[submodule "module"]\n\tpath = module\n\turl = /unused\n',
      );
      yield* command(worktree, ["add", ".gitmodules"]);
      yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${head},module`]);
      yield* command(worktree, ["commit", "-m", "record uninitialized module"]);
      yield* fs.makeDirectory(`${worktree}/module`);
      fixture.editBeforeRemoval();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "failed" });
      expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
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
    "parked",
    "parking",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
        ...(scenario === "parked" ? { settledReason: "parked" as const } : {}),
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
      const report = yield* scenario === "parking"
        ? Effect.scoped(
            observeWorkspaceStarts(fixture.worktree, { operation: "park" }).pipe(
              Effect.andThen(fixture.service.runNow),
            ),
          )
        : fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "parked"
            ? "Work is parked"
            : scenario === "parking"
              ? "Parking is using this checkout"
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

  it.effect(
    "keeps a parked chat's untracked, ignored and staged files through cleanup and un-settle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
          worktreeAfterDays: 8,
        });
        const { worktree, command, fs } = fixture;
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
        const exclude = (yield* command(worktree, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ])).stdout.trim();
        yield* fs.makeDirectory(NodePath.dirname(exclude), { recursive: true });
        yield* fs.writeFileString(exclude, "secret.env\n");
        yield* fs.writeFileString(`${worktree}/secret.env`, "ignored\n");
        const state = Effect.gen(function* () {
          return {
            status: (yield* command(worktree, ["status", "--porcelain=v1", "--ignored"])).stdout,
            staged: (yield* command(worktree, ["show", ":tracked.txt"])).stdout,
            untracked: yield* fs.readFileString(`${worktree}/draft.txt`),
            ignored: yield* fs.readFileString(`${worktree}/secret.env`),
          };
        });
        const before = yield* state;

        const parked = yield* ParkedWork.ParkedWork.pipe(
          Effect.provide(ParkedWork.layer.pipe(Layer.provide(VcsProcess.layer))),
        );
        const result = yield* parked.park({
          threadId: "child",
          title: "Parked",
          worktreePath: worktree,
          branch: "feature",
          activityAtMs: NOW_MS,
          handoffCommand: null,
          stillIdle: Effect.succeed(true),
        });
        expect(result.status).toBe("parked");

        const chat = (overrides: Parameters<typeof shell>[0]) =>
          shell({
            id: ThreadId.make("child"),
            branch: "feature",
            worktreePath: worktree,
            updatedAt: at(-20 * DAY_MS),
            ...overrides,
          });
        for (const thread of [
          chat({
            settledOverride: "settled",
            settledReason: "parked",
            settledAt: at(-20 * DAY_MS),
          }),
          // Un-settled: back under the rules for open chats, which keep unlanded work.
          chat({ settledOverride: "active", settledAt: null }),
        ]) {
          fixture.setThreads([thread]);
          yield* fixture.service.runNow;
          expect(yield* state).toEqual(before);
        }
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a reopened chat's untracked and ignored files until it runs again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 0,
        worktreeAfterDays: 8,
        worktreeKeepWhen: "tracked-changes",
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      // Un-settled from parked: no settled reason is left, and nothing ran since.
      fixture.setThreads([
        shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          updatedAt: at(-DAY_MS),
          latestRunRequestedAt: at(-20 * DAY_MS),
          latestUserMessageAt: at(-20 * DAY_MS),
          settledOverride: "active",
          settledAt: null,
          unsettledAt: at(-DAY_MS),
        }),
      ]);
      yield* fixture.service.runNow;
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps files when a chat is parked and un-settled while cleanup checks it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
        worktreeKeepWhen: "tracked-changes",
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      const open = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: worktree,
        updatedAt: at(-20 * DAY_MS),
        latestRunRequestedAt: at(-20 * DAY_MS),
        latestUserMessageAt: at(-20 * DAY_MS),
      });
      fixture.setThreads([open]);
      fixture.setOnStatus(
        Effect.sync(() =>
          fixture.setThreads([
            { ...open, settledOverride: "active", unsettledAt: at(0), updatedAt: at(0) },
          ]),
        ),
      );
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        outcome: "kept",
        reason: "Reopened and not run since",
      });
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps an idle subagent checkout whose parent is parked while cleanup checks it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 8,
        worktreeKeepWhen: "tracked-changes",
      });
      const { worktree, fs } = fixture;
      yield* fs.writeFileString(`${worktree}/draft.txt`, "untracked\n");
      const idle = {
        updatedAt: at(-20 * DAY_MS),
        latestRunRequestedAt: at(-20 * DAY_MS),
        latestUserMessageAt: at(-20 * DAY_MS),
      };
      // The parent is open at first, so the child's first settlement chain is empty.
      const parent = shell({ ...idle });
      const child = shell({
        ...idle,
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: worktree,
        lineage: {
          parentThreadId: parent.id,
          rootThreadId: parent.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, parent]);
      fixture.setOnStatus(
        Effect.sync(() =>
          fixture.setThreads([
            child,
            { ...parent, settledOverride: "settled", settledReason: "parked", settledAt: at(0) },
          ]),
        ),
      );
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({ outcome: "kept", reason: "Work is parked" });
      expect(yield* fs.readFileString(`${worktree}/draft.txt`)).toBe("untracked\n");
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

  it.effect("keeps a checkout two top-level threads store through a symlinked parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      });
      const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
      yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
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

  it.effect("keeps a checkout two top-level threads store in different case on Windows", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({
          ...settled,
          id: ThreadId.make("other"),
          worktreePath: fixture.worktree.toUpperCase(),
        }),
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

  it.effect.each(["no subagents", "native subagent"] as const)(
    "removes a deleted thread's worktree with %s",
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
        fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          threadId: owner.id,
          outcome: "removed",
          reason: "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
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
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
          capabilities: CodexProviderCapabilitiesV2,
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
      // These rechecks hold the workspace lease a turn start waits for.
      const recheckLanes = fixture
        .sqlReads()
        .filter((read) => /projection_provider_sessions|effect_outbox/.test(read.query))
        .map((read) => read.background);
      expect(new Set(recheckLanes)).toEqual(new Set([false]));
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        fixture.setThreads([]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
        const reads = yield* stopSessionAfterStartupSweep(
          fixture,
          owner.id,
          Effect.gen(function* () {
            expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
              threadId: owner.id,
              outcome: "kept",
              reason: "Has uncommitted changes (1 file)",
            });
            yield* fixture.fs
              .writeFileString(`${fixture.worktree}/tracked.txt`, "original\n")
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
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "agent edit\n");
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
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
            capabilities: CodexProviderCapabilitiesV2,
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
  it.live("keeps orphan results visible when thread results fill the report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads(
          Array.from({ length: 205 }, (_, index) =>
            shell({
              id: ThreadId.make(`busy-${index}`),
              branch: "busy",
              worktreePath: underWorktrees(fixture, `busy-${index}`),
              status: "running",
            }),
          ),
        );
        for (let index = 0; index < 205; index++) {
          yield* fixture.fs.makeDirectory(underWorktrees(fixture, `busy-${index}`));
        }
        const orphans = ["one", "two"].map((name) => underWorktrees(fixture, `repository/${name}`));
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

  it.live.each(["canonical", "win32", "linux"] as const)(
    "skips an ancestor of a referenced thread worktree (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform === "win32" ? "win32" : "linux"),
          );
          fixture.setThreads([]);
          const ancestor = underWorktrees(fixture, `repository/stack`);
          const worktree = `${ancestor}/feature`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
          const alias = `${fixture.repo}/alias`;
          if (platform === "canonical") yield* linkDirectory(worktree, alias);
          fixture.setStoredWorktreePaths([
            platform === "canonical"
              ? alias
              : platform === "win32"
                ? worktree.toUpperCase()
                : worktree,
          ]);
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
        yield* linkDirectory(loop, loop);
        fixture.setProjectRoots([fixture.repo, loop]);
        const orphan = underWorktrees(fixture, `repository/orphan`);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept", bytes: 0 }),
        ]);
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
          const orphan = underWorktrees(
            fixture,
            `${location === "nested" ? "repository/" : ""}orphan`,
          );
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
          yield* linkDirectory(outside, `${orphan}/linked-directory`);
          yield* linkDirectory(`${outside}/missing`, `${orphan}/dangling-link`);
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

  it.live.each(["active", "outside-active-snapshot"] as const)(
    "does not report a folder referenced by a thread (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const worktreePath = underWorktrees(fixture, `repository/referenced`);
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            "referenced",
            worktreePath,
          ]);
          fixture.setThreads(
            location === "active"
              ? [shell({ branch: "referenced", worktreePath, status: "running" })]
              : [],
          );
          if (location !== "active")
            fixture.setStoredWorktreePaths([fixture.worktree, worktreePath]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries.filter((entry) => entry.threadId === null)).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "nested", "symlink"] as const)(
    "does not report a folder containing a project checkout (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const worktreePath = underWorktrees(fixture, `repository/project-checkout`);
          yield* fixture.fs.makeDirectory(`${worktreePath}/nested`, { recursive: true });
          const alias = `${fixture.repo}/alias`;
          if (location === "symlink") yield* linkDirectory(`${worktreePath}/nested`, alias);
          fixture.setProjectRoots([
            fixture.repo,
            location === "exact"
              ? worktreePath
              : location === "nested"
                ? `${worktreePath}/nested`
                : alias,
          ]);
          yield* fixture.fs.utimes(worktreePath, 1, 1);
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(worktreePath)).toBe(true);
        }),
      ),
  );

  it.live.each(["exact", "contains", "symlink"] as const)(
    "does not report project internals under a custom managed root (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const source = `${fixture.repo}/src`;
          yield* fixture.fs.makeDirectory(`${source}/nested/deep`, { recursive: true });
          const alias = underWorktrees(fixture, `project-alias`);
          if (location === "symlink") {
            yield* linkDirectory(fixture.repo, alias);
            fixture.setProjectRoots([alias]);
          }
          if (location === "contains") fixture.setProjectRoots([fixture.repo, `${source}/nested`]);
          fixture.setSettings({
            worktreesDirectory: location === "contains" ? source : fixture.repo,
          });
          expect((yield* fixture.service.runNow).entries).toEqual([]);
          expect(yield* fixture.fs.exists(`${source}/nested/deep`)).toBe(true);
        }),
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
          const realWorktree = NodePath.join(customFolder, "seeded");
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
        yield* fixture.fs.makeDirectory(NodePath.join(outside, "checkout"));
        const projectDirectory = underWorktrees(fixture, `repository`);
        yield* fixture.fs.makeDirectory(projectDirectory);
        yield* linkDirectory(outside, underWorktrees(fixture, `linked-project`));
        yield* linkDirectory(
          NodePath.join(outside, "checkout"),
          NodePath.join(projectDirectory, "linked-checkout"),
        );
        yield* linkDirectory(
          NodePath.join(outside, "missing"),
          NodePath.join(projectDirectory, "dangling-link"),
        );
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        const orphan = NodePath.join(projectDirectory, "orphan");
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
        const folder = underWorktrees(fixture, `repository/leftover`);
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(folder, "payload"), "leftover data");
        yield* fixture.fs.utimes(folder, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: folder,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(folder, "payload")),
            reason: "No thread uses this folder, and it isn't a git worktree",
          }),
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fixture.fs.readFileString(NodePath.join(folder, "payload"))).toBe(
          "leftover data",
        );
      }),
    ),
  );

  it.live("reports linked worktrees nested deeper inside a plain folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const deep = NodePath.join(fixture.config.worktreesDir, "repository", "deep");
        const worktrees = [NodePath.join(deep, "a", "b"), NodePath.join(replay, "1376")];
        for (const [index, worktree] of worktrees.entries()) {
          yield* fixture.command(fixture.repo, [
            "worktree",
            "add",
            "-b",
            `nested-${index}`,
            worktree,
          ]);
        }
        for (const folder of [...worktrees, NodePath.join(deep, "a"), deep, replay]) {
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
        const replay = NodePath.join(fixture.config.worktreesDir, "repository", "replay");
        const worktree = NodePath.join(replay, "1376");
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "locked", worktree]);
        yield* fixture.command(fixture.repo, ["worktree", "lock", worktree]);
        yield* fixture.fs.rename(worktree, NodePath.join(replay, "moved"));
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
        const project = NodePath.join(
          fixture.config.worktreesDir,
          "repository",
          "replay",
          "project",
        );
        const worktree = NodePath.join(project, "nested");
        yield* fixture.fs.makeDirectory(project, { recursive: true });
        fixture.setProjectRoots([fixture.repo, project]);
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", worktree]);
        for (const folder of [worktree, project]) yield* fixture.fs.utimes(folder, 1, 1);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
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
          parent = NodePath.join(fixture.config.worktreesDir, "repository");
          const cached = NodePath.join(parent, "a-cached");
          const later = NodePath.join(parent, "b-cached");
          const discovered = NodePath.join(parent, "c-discovered");
          for (const directory of [cached, later]) {
            yield* fs.makeDirectory(NodePath.join(directory, "build"), { recursive: true });
            yield* fs.utimes(directory, 1, 1);
          }
          const bundle = NodePath.join(later, "build", "bundle.js");
          yield* fs.writeFileString(bundle, "x".repeat(64 * 1024));
          const size = yield* allocatedBytes(fs, bundle);
          const first = yield* fixture.service.runNow;
          expect(first.entries.find((entry) => entry.path === later)?.bytes).toBe(size);

          slowDirectory = NodePath.join(cached, "build");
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
                directory === unreadable
                  ? NodePath.join(directory, "missing-directory")
                  : directory,
                options,
              ),
          }),
        );
        fixture.setThreads([]);
        const orphan = NodePath.join(fixture.config.worktreesDir, "repository", "orphan");
        const build = NodePath.join(orphan, "build");
        const bundle = NodePath.join(build, "bundle.js");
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
        const blocked = underWorktrees(fixture, `a-inaccessible`);
        const orphan = underWorktrees(fixture, `z-repository/orphan`);
        yield* fixture.fs.makeDirectory(blocked);
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(orphan, "file"), "x");
        yield* fixture.fs.chmod(blocked, 0);
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow.pipe(
          Effect.ensuring(fixture.fs.chmod(blocked, 0o700).pipe(Effect.orDie)),
        );
        expect(report.entries).toEqual([
          expect.objectContaining({
            path: orphan,
            outcome: "kept",
            bytes: yield* allocatedBytes(fixture.fs, NodePath.join(orphan, "file")),
          }),
        ]);
        expect(yield* fixture.fs.exists(orphan)).toBe(true);
      }),
    ),
  );

  it.live.each(["win32", "linux"] as const)(
    "compares thread paths with host casing rules and excludes existing projects (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          fixture.setThreads([]);
          const parent = underWorktrees(fixture, `repository`);
          const referenced = NodePath.join(parent, "Referenced");
          const project = `${parent}/Project`;
          const nested = `${parent}/Nested`;
          for (const folder of [referenced, project, nested]) {
            yield* fixture.fs.makeDirectory(`${folder}/child`, { recursive: true });
            yield* fixture.fs.utimes(folder, 1, 1);
          }
          caseVariant = NodePath.join(parent, "REFERENCED");
          fixture.setStoredWorktreePaths([fixture.worktree, caseVariant]);
          fixture.setProjectRoots([fixture.repo, project, `${nested}/child`]);
          const report = yield* fixture.service.runNow;
          expect(report.entries.map((entry) => entry.path).sort()).toEqual(
            platform === "win32" ? [] : [referenced],
          );
        }),
      ),
  );

  it.live.each([
    ["win32", "cwd"],
    ["win32", "worktreePath"],
    ["linux", "cwd"],
    ["linux", "worktreePath"],
  ] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: caseVariant, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: caseVariant },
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

  it.live.each(["win32", "linux"] as const)(
    "matches a provider session at the worktree root with host casing rules (%s)",
    (platform) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let caseVariant: string | undefined;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              // A case-sensitive filesystem would not resolve this spelling to the real path.
              realPath: (target) =>
                platform === "linux" && target === caseVariant
                  ? Effect.succeed(target)
                  : fs.realPath(target),
            }),
          );
          caseVariant = NodePath.join(NodePath.dirname(fixture.worktree), "FEATURE");
          fixture.setOpenSessionCwd(caseVariant);
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Provider session is still open" }
              : { outcome: "removed" },
          );
        }),
      ),
  );
});

it.live.each(["new receipt", "legacy receipt"] as const)(
  "keeps a queued checkout when its pull request base is set later (%s), then releases after requeue",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
          settledOverride: "settled",
        });
        fixture.setThreads([owner]);
        const input = {
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        };
        yield* queueWorktreeRelease(input);
        if (kind === "legacy receipt") {
          const request = yield* decodeReleaseRequest(
            (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
          );
          const { branchBase, ...legacy } = request;
          void branchBase;
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "active",
            releaseStage: "queued",
            requestJson: yield* encodeRequest(legacy),
          });
        }
        yield* fixture.command(fixture.repo, [
          "config",
          "--local",
          "branch.feature.t3-merge-base",
          "main",
        ]);
        const held = yield* fixture.service.runNow;
        expect(held.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "kept",
          reason:
            kind === "legacy receipt"
              ? "The release receipt predates base recording; queue the release again"
              : "The recorded pull request base changed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        yield* queueWorktreeRelease(input);
        const released = yield* fixture.service.runNow;
        expect(released.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
);

it.live.each([
  "queued",
  "claimed",
  "published",
  "duplicate next to claim",
  "duplicate next to receipt",
  "later run retry with saved ignored files",
  "deleted owner",
  "rebound owner",
  "recreated from claim",
  "missing claim inside a task folder",
  "missing request beside a sibling checkout",
] as const)("records a queued release when Git already removed the checkout (%s)", (stage) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      let expectedContents = contents;
      let taskFolderRemovals = 0;
      const sibling = NodePath.join(NodePath.dirname(fixture.worktree), "sibling");
      let savedFile: string | undefined;
      if (stage === "later run retry with saved ignored files") {
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
        });
        const laterRunId = RunId.make("later-run");
        fixture.setThreads([{ ...owner, latestRunId: laterRunId }]);
        const ignored = NodePath.join(fixture.worktree, "node_modules");
        yield* fixture.fs.makeDirectory(ignored);
        yield* fixture.fs.writeFileString(NodePath.join(ignored, "retained.txt"), "keep");
        const retry = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId: laterRunId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
          saveIgnored: true,
        });
        savedFile = NodePath.join(retry.savedFiles!, "node_modules", "retained.txt");
        expectedContents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        expect(expectedContents).not.toBe(contents);
      }
      yield* fixture.command(fixture.repo, [
        "worktree",
        "remove",
        ...(savedFile ? ["--force"] : []),
        "--",
        fixture.worktree,
      ]);
      if (
        [
          "claimed",
          "recreated from claim",
          "rebound owner",
          "missing claim inside a task folder",
        ].includes(stage)
      )
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "active",
          releaseStage: "reconciling",
        });
      if (stage === "missing request beside a sibling checkout")
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "sibling", sibling]);
      if (
        stage === "missing claim inside a task folder" ||
        stage === "missing request beside a sibling checkout"
      )
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: NodePath.dirname(fixture.worktree),
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: () =>
            Effect.sync(() => {
              taskFolderRemovals++;
              return { removed: [], kept: [] };
            }),
        });
      if (stage === "published" || stage === "duplicate next to receipt")
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
        });
      if (stage === "duplicate next to claim")
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
      if (stage === "deleted owner") {
        fixture.setDeletedThreads([{ ...owner, deletedAt: at(0) }]);
        fixture.setThreads([]);
      }
      if (stage === "rebound owner")
        fixture.setThreads([{ ...owner, worktreePath: fixture.worktree + "-replacement" }]);
      if (stage === "recreated from claim") yield* fixture.fs.makeDirectory(fixture.worktree);
      if (stage === "duplicate next to claim") yield* fixture.service.runNow;
      const report = yield* fixture.service.runNow;
      if (stage === "missing request beside a sibling checkout") {
        expect(taskFolderRemovals).toBe(0);
        expect(yield* fixture.fs.exists(sibling)).toBe(true);
      }
      if (stage === "rebound owner")
        expect(report.entries).toContainEqual(
          expect.objectContaining({
            outcome: "kept",
            reason:
              "Withdrew release request because the checkout path is gone and no thread owns it",
          }),
        );
      const workspace = yield* fixture.ownershipStore.getWorkspace(fixture.worktree);
      if (stage === "recreated from claim") {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "active",
          releaseStage: "reconciling",
          requestJson: contents,
        });
      } else if (stage === "deleted owner" || stage === "rebound owner") {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
      } else {
        expect(workspace, report.entries[0]?.reason).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: expectedContents,
        });
      }
      if (savedFile) expect(yield* fixture.fs.readFileString(savedFile)).toBe("keep");
    }),
  ),
);

it.live.each([
  "publisher replaces receipt",
  "publisher replaces receipt twice",
  "interrupted withdrawing claim",
  "interrupted withdrawing claim with newer receipt",
  "publisher repeats the exact receipt",
] as const)("keeps the newest release request actionable (%s)", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ownershipStore = yield* WorktreeOwnershipStore;
      let nextRequest: Parameters<typeof ownershipStore.queueRelease>[0] | undefined;
      let successorRequest: Parameters<typeof ownershipStore.queueRelease>[0] | undefined;
      let published = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              if (nextRequest !== undefined && !published) {
                published = true;
                yield* ownershipStore.queueRelease(nextRequest);
                if (successorRequest !== undefined) {
                  yield* ownershipStore.queueRelease(successorRequest);
                }
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const firstRow = (yield* ownershipStore.getWorkspace(fixture.worktree))!;
      const first = firstRow.requestJson!;
      const request = yield* decodeReleaseRequest(first);
      yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      const newer = {
        ...request,
        runId: RunId.make("newer-run"),
        identity: "v2/2/3/4",
      };
      const next = yield* encodeRequest(newer);
      const newest = {
        ...request,
        runId: RunId.make("newest-run"),
        identity: "v2/5/6/7",
      };
      const successor = yield* encodeRequest(newest);
      if (scenario.startsWith("interrupted withdrawing claim")) {
        yield* sql`
          UPDATE workspaces
          SET state = 'releasing', release_stage = 'withdrawing', release_epoch = 'stale-boot-epoch'
          WHERE canonical_path = ${firstRow.canonicalPath}
        `;
        const reconciled = yield* ownershipStore.reconcileStaleReleasing();
        expect(reconciled.reconciledCount).toBe(1);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
        if (scenario === "interrupted withdrawing claim with newer receipt") {
          yield* ownershipStore.queueRelease({ request: newest, requestJson: successor });
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: successor,
          });
          expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toHaveLength(1);
        } else {
          expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        }
        return;
      }
      nextRequest =
        scenario === "publisher repeats the exact receipt"
          ? { request, requestJson: first }
          : { request: newer, requestJson: next };
      if (scenario === "publisher replaces receipt twice") {
        successorRequest = { request: newest, requestJson: successor };
      }
      const raced = yield* fixture.service.runNow;
      expect(published).toBe(true);
      if (scenario === "publisher repeats the exact receipt") {
        expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: first,
        });
        return;
      }
      expect(raced.entries[0]?.reason).toBe("Owner withdrew or replaced the release request");
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: scenario === "publisher replaces receipt twice" ? successor : next,
      });
    }),
  ),
);

it.live.each([false, true])(
  "recovers an interrupted release claim (concurrent publisher: %s)",
  (concurrentPublisher) =>
    runCleanupTest(
      Effect.gen(function* () {
        const ownershipStore = yield* WorktreeOwnershipStore;
        let publish: Effect.Effect<void, WorktreeOwnershipError> = Effect.void;
        let published = false;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            claimRelease: (input) =>
              Effect.gen(function* () {
                if (concurrentPublisher && !published) {
                  published = true;
                  yield* publish;
                }
                return yield* ownershipStore.claimRelease(input);
              }),
          }),
        );
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const original = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        const request = yield* decodeReleaseRequest(original);
        const nextRunId = RunId.make("next-run");
        const replacementRequest = { ...request, runId: nextRunId };
        const replacement = yield* encodeRequest(replacementRequest);
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        if (!concurrentPublisher) {
          yield* ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "quarantined",
            releaseStage: "releasing",
          });
        }
        publish = ownershipStore
          .queueRelease({ request: replacementRequest, requestJson: replacement })
          .pipe(
            Effect.asVoid,
            Effect.tap(() =>
              Effect.sync(() =>
                fixture.setThreads([
                  {
                    ...owner,
                    status: "running",
                    latestRunId: nextRunId,
                    latestRunCompletedAt: null,
                  },
                ]),
              ),
            ),
          );
        const report = yield* fixture.service.runNow;
        if (concurrentPublisher) {
          expect(published).toBe(true);
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: replacement,
          });
          yield* fixture.service.runNow;
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: "queued",
            requestJson: replacement,
          });
        } else {
          expect(
            yield* ownershipStore.getWorkspace(fixture.worktree),
            report.entries[0]?.reason,
          ).toMatchObject({
            state: "released",
            releaseStage: "released",
            requestJson: original,
          });
        }
      }),
    ),
);

it.live.each(["reconciling", "releasing"] as const)(
  "resumes a %s claim beside an unrelated legacy partial file",
  (stage) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        const { file } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        if (stage === "reconciling")
          yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: stage === "reconciling" ? "active" : "quarantined",
          releaseStage: stage,
        });
        const legacyPartial = NodePath.join(
          fixture.config.stateDir,
          ServerConfig.WORKTREE_RELEASE_DIRECTORY,
          file,
        );
        const partial = contents.slice(0, 25);
        yield* fixture.fs.writeFileString(legacyPartial, partial);
        const report = yield* fixture.service.runNow;
        expect(yield* fixture.fs.exists(fixture.worktree), report.entries[0]?.reason).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: contents,
        });
        expect(yield* fixture.fs.readFileString(legacyPartial)).toBe(partial);
        expect(yield* fixture.fs.exists(legacyPartial + ".released")).toBe(false);
      }),
    ),
);

it.live.each([
  ["reconciling", "changed"],
  ["reconciling", "identical"],
  ["releasing", "changed"],
  ["releasing", "identical"],
] as const)("gives a fresh publication precedence over %s (%s)", ([stage, publication]) =>
  runCleanupTest(
    Effect.gen(function* () {
      const ownershipStore = yield* WorktreeOwnershipStore;
      let publish: Effect.Effect<void, WorktreeOwnershipError> = Effect.void;
      let published = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              if (!published && input.stage === stage) {
                published = true;
                yield* publish;
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const original = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
      const request = yield* decodeReleaseRequest(original);
      const replacementRequest =
        publication === "identical"
          ? request
          : { ...request, durableRef: "refs/heads/retry-anchor" };
      const replacement =
        publication === "identical" ? original : yield* encodeRequest(replacementRequest);
      if (stage === "reconciling")
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      publish = ownershipStore
        .queueRelease({ request: replacementRequest, requestJson: replacement })
        .pipe(Effect.asVoid);

      const report = yield* fixture.service.runNow;
      expect(published, report.entries[0]?.reason ?? "No worktree report").toBe(true);
      if (publication === "identical") {
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: original,
        });
        return;
      }
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(stage === "releasing");
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: replacement,
      });

      yield* fixture.service.runNow;
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
        requestJson: replacement,
      });
      yield* fixture.command(fixture.repo, ["update-ref", "refs/heads/retry-anchor", "main"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
        requestJson: replacement,
      });
    }),
  ),
);

it.live("records the durable ref hold and stale age for a missing checkout", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      const sql = yield* SqlClient.SqlClient;
      const ref = "refs/remotes/review/feature";
      yield* fixture.command(fixture.repo, ["update-ref", ref, "feature"]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: ref,
      });
      const queuedRow = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!;
      const oldIso = DateTime.formatIso(at(-2 * DAY_MS));
      yield* sql`
        UPDATE workspaces SET queued_at = ${oldIso} WHERE canonical_path = ${queuedRow.canonicalPath}
      `;
      yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      yield* fixture.command(fixture.repo, ["update-ref", "-d", ref]);
      const held = yield* fixture.service.runNow;
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "active",
        releaseStage: "queued",
      });
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toMatchObject([
        { worktreePath: fixture.worktree, reason: "Durable ref is unavailable", stale: true },
      ]);
      expect(held.worktreeReleaseQueue).toMatchObject({ pendingCount: 1, staleCount: 1 });
      expect(held.worktreeReleaseQueue?.oldestPendingAgeMs).toBeGreaterThanOrEqual(DAY_MS);
      yield* fixture.command(fixture.repo, ["update-ref", ref, "feature"]);
      const recovered = yield* fixture.service.runNow;
      expect(
        yield* fixture.ownershipStore.getWorkspace(fixture.worktree),
        recovered.entries[0]?.reason,
      ).toMatchObject({ state: "released", releaseStage: "released" });
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
    }),
  ),
);

it.live.each([
  "branch changed",
  "run superseded",
  "checkout recreated",
  "replacement published during claim",
  "receipt exists",
  "deletion cleanup disabled",
] as const)("holds a missing checkout release when its %s", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ownershipStore = yield* WorktreeOwnershipStore;
      let checkout: string | undefined;
      let replacementRequest:
        | Parameters<typeof ownershipStore.queueRelease>[0]["request"]
        | undefined;
      let replacement: string | undefined;
      let intercepted = false;
      const fixture = yield* cleanupFixture(undefined, true).pipe(
        Effect.provideService(WorktreeOwnershipStore, {
          ...ownershipStore,
          claimRelease: (input) =>
            Effect.gen(function* () {
              const cwd = checkout;
              if (!intercepted && input.stage === "reconciling" && cwd) {
                if (replacementRequest !== undefined && replacement !== undefined) {
                  intercepted = true;
                  yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
                  yield* ownershipStore.queueRelease({
                    request: replacementRequest,
                    requestJson: replacement,
                  });
                } else if (scenario === "checkout recreated") {
                  intercepted = true;
                  const result = yield* ownershipStore.claimRelease(input);
                  yield* fs.makeDirectory(cwd).pipe(Effect.orDie);
                  return result;
                }
              }
              return yield* ownershipStore.claimRelease(input);
            }),
        }),
      );
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      if (scenario === "deletion cleanup disabled") {
        fixture.setDeletedThreads([{ ...owner, deletedAt: at(0) }]);
        fixture.setThreads([]);
      } else {
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
      }
      checkout = fixture.worktree;
      const current = yield* decodeReleaseRequest(
        (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      if (scenario === "replacement published during claim") {
        replacementRequest = { ...current, runId: RunId.make("publisher-retry") };
        replacement = yield* encodeRequest(replacementRequest);
      }
      const olderReceipt = yield* encodeRequest({
        ...current,
        identity: "v2/2/3/4",
      });
      if (scenario === "receipt exists") {
        yield* ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "released",
          releaseStage: "released",
          requestJson: olderReceipt,
        });
      }
      if (scenario === "branch changed") fixture.setThreads([{ ...owner, branch: "renamed" }]);
      if (scenario === "run superseded")
        fixture.setThreads([{ ...owner, latestRunId: RunId.make("later-run") }]);
      const report = yield* fixture.service.runNow;
      if (scenario === "replacement published during claim") {
        expect(report.entries[0]?.reason).toBe("Owner withdrew or replaced the release request");
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: "queued",
          requestJson: replacement,
        });
        return;
      }
      if (scenario === "run superseded") {
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Withdrew release request superseded by finished run later-run",
        });
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "active",
          releaseStage: null,
          requestJson: null,
        });
        return;
      }
      if (scenario === "receipt exists") {
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
          requestJson: olderReceipt,
        });
        expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toEqual([]);
        return;
      }
      expect((yield* ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe("queued");
      const reason = {
        "branch changed": "Checkout does not have the requested sole owner",
        "checkout recreated": "Checkout path reappeared during removal",
        "deletion cleanup disabled": "Worktree cleanup on thread deletion is disabled",
      }[scenario];
      expect(yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir)).toMatchObject([
        { reason },
      ]);
    }),
  ),
);

it.live.each([
  "unmatched present",
  "unmatched missing project",
  "live missing project",
  "shared checkout",
] as const)("reports an actionable worktree release hold (%s)", (scenario) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const root = shell({
        title: "Root owner",
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
      });
      const child = {
        ...root,
        id: ThreadId.make("child-release"),
        title: "Child owner",
        lineage: {
          ...root.lineage,
          parentThreadId: root.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const owner = scenario === "shared checkout" ? child : root;
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      if (scenario === "shared checkout") fixture.setThreads([root, child]);
      if (scenario.startsWith("unmatched"))
        fixture.setThreads([{ ...owner, worktreePath: fixture.worktree + "-replacement" }]);
      if (scenario.endsWith("missing project")) {
        yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
        fixture.setProjectRoots([]);
      }
      yield* fixture.service.runNow;
      const [pending] = yield* readWorktreeReleaseQueueHealth(fixture.config.stateDir);
      const expected = {
        "unmatched present": "Checkout still exists without a matching owner",
        "unmatched missing project":
          "Cannot verify Git registration because the project is unavailable",
        "live missing project": "Project is unavailable",
        "shared checkout": "Root owner (thread-1), Child owner (child-release)",
      }[scenario];
      expect(pending?.reason).toContain(expected);
      if (scenario === "shared checkout")
        expect(pending?.reason).toContain("Re-release from the root thread with its family");
      expect((yield* fixture.ownershipStore.getWorkspace(fixture.worktree))?.releaseStage).toBe(
        "queued",
      );
    }),
  ),
);

it.live("reports pending releases before the first cleanup sweep", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const oldIso = DateTime.formatIso(DateTime.makeUnsafe(1_000));
      yield* sql`
        INSERT INTO workspaces (
          id, canonical_path, folded_path, workspace_kind, state, release_stage,
          request_json, queued_at, created_at, updated_at
        ) VALUES (
          ${"0".repeat(64)}, '/tmp/stale-worktree', '/tmp/stale-worktree', 'worktree',
          'active', 'queued', '{}', ${oldIso}, ${oldIso}, ${oldIso}
        )
      `;
      const fixture = yield* cleanupFixture();
      expect(yield* fixture.service.latestReport).toMatchObject({
        queueOnly: true,
        worktreeReleaseQueue: { pendingCount: 1, staleCount: 1 },
      });
    }),
  ),
);

it.live("releases a legacy receipt when no pull request base exists", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("finished");
      const owner = shell({
        branch: "feature",
        worktreePath: fixture.worktree,
        status: "completed",
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
        settledOverride: "settled",
      });
      fixture.setThreads([owner]);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const request = yield* decodeReleaseRequest(
        (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!.requestJson!,
      );
      const { branchBase, ...legacy } = request;
      void branchBase;
      yield* fixture.ownershipStore.setReleaseStage({
        worktreePath: fixture.worktree,
        state: "active",
        releaseStage: "queued",
        requestJson: yield* encodeRequest(legacy),
      });
      expect(
        (yield* fixture.service.runNow).entries.find((entry) => entry.threadId === owner.id),
      ).toMatchObject({ outcome: "removed" });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }),
  ),
);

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
              capabilities: CodexProviderCapabilitiesV2,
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
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
        const folder = NodePath.join(scratchRoot, "quiet-otter");
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(NodePath.join(folder, "notes.md"), "scratch\n");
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
    {
      name: "a Git repository of its own",
      policy: "tracked-changes",
      repository: ".git",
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
          const scratchRoot = NodePath.join(fixture.config.baseDir, "scratch");
          const folder = NodePath.join(scratchRoot, "quiet-otter");
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(NodePath.join(folder, "notes.md"), "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = NodePath.join(scratchRoot, "leftover");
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
          expect(yield* fixture.fs.exists(NodePath.join(folder, "notes.md"))).toBe(true);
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
        yield* fixture.fs.remove(NodePath.join(fixture.worktree, ".git"));
        yield* fixture.fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"));
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(NodePath.join(fixture.worktree, "node_modules"))).toBe(
          true,
        );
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
        yield* withBlockedGitMetadata(
          fixture.fs,
          stuck,
          NodePath.join(stuck, "f"),
          Effect.gen(function* () {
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
          }),
        );
        expect((yield* fixture.service.runNow).entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(adminDir)).toBe(false);
        expect((yield* fixture.service.runNow).entries).toEqual([]);
        // An unreadable record may still name leftovers, so it is reported and kept as it is.
        const record = NodePath.join(fixture.config.stateDir, "storage-cleanup-leftovers.json");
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
        yield* withBlockedGitMetadata(
          fixture.fs,
          stuck,
          NodePath.join(stuck, "f"),
          fixture.service.runNow,
        );
        // The user repairs and prunes the leftover, then the thread resumes under the same name.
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
  it.live("skips a stored worktree path whose parent is a regular file", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const legacyRoot = underWorktrees(fixture, `legacy-root`);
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
    "replaced parent",
    "registration remains",
    "branch moved",
    "removed by Git",
    "empty sibling owned outside cleanup",
    "missing parent",
    "withdrawn before receipt read",
    "withdrawn before receipt rename",
  ] as const)("reconciles a claimed release after interruption (%s)", (state) =>
    runCleanupTest(
      Effect.gen(function* () {
        const ownershipStore = yield* WorktreeOwnershipStore;
        const fixture = yield* cleanupFixture(undefined, true).pipe(
          Effect.provideService(WorktreeOwnershipStore, {
            ...ownershipStore,
            completeRelease: (input) =>
              state === "withdrawn before receipt rename"
                ? ownershipStore
                    .setReleaseStage({
                      worktreePath: input.worktreePath,
                      state: "active",
                      releaseStage: null,
                      requestJson: null,
                      holdReason: null,
                    })
                    .pipe(Effect.andThen(ownershipStore.completeRelease(input)))
                : ownershipStore.completeRelease(input),
          }),
        );
        fixture.disable();
        const runId = RunId.make("finished");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* ownershipStore.getWorkspace(fixture.worktree))!.requestJson!;
        yield* ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const parent = NodePath.dirname(fixture.worktree);
        const moved = NodePath.join(fixture.repo, "original-checkout");
        const stage = windowsRemovalStage(fixture.worktree);
        if (state === "replaced parent") {
          yield* fixture.fs.rename(parent, NodePath.join(fixture.repo, "original-checkout-parent"));
          yield* fixture.fs.writeFileString(parent, "replacement");
        } else if (state === "registration remains") {
          yield* fixture.fs.rename(fixture.worktree, moved);
        } else if (state === "branch moved") {
          yield* fixture.command(fixture.repo, ["worktree", "move", "--", fixture.worktree, moved]);
        } else {
          yield* fixture.command(fixture.repo, ["worktree", "remove", "--", fixture.worktree]);
          if (state === "missing parent") yield* Effect.promise(() => NodeFSP.rmdir(parent));
          if (state === "empty sibling owned outside cleanup")
            yield* fixture.fs.makeDirectory(stage);
        }
        if (state === "withdrawn before receipt read")
          fixture.setBeforeRemoval(
            ownershipStore
              .setReleaseStage({
                worktreePath: fixture.worktree,
                state: "active",
                releaseStage: null,
                requestJson: null,
                holdReason: null,
              })
              .pipe(Effect.asVoid, Effect.orDie),
          );

        const emptySibling = state === "empty sibling owned outside cleanup";
        const report = yield* emptySibling
          ? fixture.service.runNow.pipe(Effect.provideService(HostProcess.Platform, "win32"))
          : fixture.service.runNow;
        if (state === "removed by Git" || state === "missing parent" || emptySibling) {
          if (emptySibling) expect(yield* fixture.fs.readDirectory(stage)).toEqual([]);
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "released",
            releaseStage: "released",
            requestJson: contents,
          });
          expect(report.entries).toEqual([]);
          expect(report.counts).toEqual({ removed: 0, kept: 0, failed: 0 });
          return;
        }
        if (
          state === "withdrawn before receipt read" ||
          state === "withdrawn before receipt rename"
        ) {
          expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "active",
            releaseStage: null,
          });
          expect(report.entries).toMatchObject([
            {
              outcome: "kept",
              reason: "Owner withdrew or replaced the release request",
            },
          ]);
          return;
        }
        expect(yield* ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
          requestJson: contents,
        });
        if (state === "replaced parent")
          expect(yield* fixture.fs.readFileString(parent)).toBe("replacement");
        if (state === "branch moved") {
          expect((yield* fixture.command(moved, ["branch", "--show-current"])).stdout.trim()).toBe(
            "feature",
          );
          expect(yield* fixture.fs.readFileString(NodePath.join(moved, "tracked.txt"))).toBe(
            "original\n",
          );
        }
        expect(report.entries).toMatchObject([
          {
            threadId: owner.id,
            outcome: "kept",
            reason:
              state === "replaced parent"
                ? "Cannot resolve checkout for release request"
                : state === "branch moved"
                  ? "Git lists the requested branch under a different path spelling. Check git worktree list --porcelain for a moved checkout or path alias"
                  : "Git still lists the missing checkout path. Inspect its registration with git worktree list --porcelain",
          },
        ]);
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
            yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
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

  it.live.skipIf(!symlinksSupported)(
    "reports allocated bytes of single-link files without following symlinks",
    () =>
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
          yield* linkDirectory(outside, `${worktree}/node_modules/directory-link`);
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
          const nodeModules = NodePath.join(worktree, "node_modules");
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
          expect(
            statted.includes(NodePath.join(nodeModules, ".pnpm", "pkg@1.0.0", "index.js")),
          ).toBe(store !== "same-device");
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
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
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
        yield* withWorkspaceLease(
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
  it.live("removes a worktree whose .git file git-annex replaced with a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, fs } = fixture;
        yield* annexWorktree(fixture, worktree);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
  );
  it.effect.each(["progressing", "stalled"] as const)(
    "bounds a %s inspection by its filesystem progress",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const resume = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
          const directories: string[] = [];
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                Effect.gen(function* () {
                  const index = directories.indexOf(directory);
                  if (index >= 0) {
                    yield* Deferred.succeed(entered[index]!, undefined);
                    yield* Deferred.await(resume[index]!);
                  }
                  return yield* fs.readDirectory(directory, options);
                }),
            }),
          );
          directories.push(fixture.worktree, NodePath.join(fixture.worktree, "nested"));
          yield* fs.makeDirectory(directories[1]!);
          yield* TestClock.setTime(NOW_MS);
          const sweep = yield* fixture.service.runNow.pipe(Effect.forkChild);
          for (const index of [0, 1]) {
            yield* Deferred.await(entered[index]!);
            yield* TestClock.adjust(
              index === 1 && scenario === "stalled" ? "31 seconds" : "18 seconds",
            );
            yield* Deferred.succeed(resume[index]!, undefined);
          }
          expect((yield* Fiber.join(sweep)).entries[0]?.outcome).toBe(
            scenario === "stalled" ? "kept" : "removed",
          );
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
        const entered = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
        const slowPaths: string[] = [];
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files:
        // total walk exceeds 30 seconds while each filesystem step finishes within the stall bound.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                const index = slowPaths.indexOf(target);
                if (index >= 0) {
                  yield* Deferred.succeed(entered[index]!, undefined);
                  yield* Effect.sleep("18 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules", "pkg"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "node_modules", "pkg", "index.js"),
          "export {};\n",
        );
        const realWorktree = yield* fs.realPath(fixture.worktree);
        slowPaths.push(
          NodePath.join(realWorktree, "node_modules"),
          NodePath.join(realWorktree, "node_modules", "pkg"),
        );
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        for (const index of [0, 1]) {
          yield* Deferred.await(entered[index]!);
          yield* TestClock.adjust("18 seconds");
        }
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect("removes a worktree owned by a repository other than the project root", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { fs, command, config } = fixture;
        const oldRepo = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-old-repo-" }),
        );
        yield* command(oldRepo, ["init", "-b", "main"]);
        yield* command(oldRepo, ["config", "user.email", "cleanup@example.test"]);
        yield* command(oldRepo, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(NodePath.join(oldRepo, "tracked.txt"), "original\n");
        yield* command(oldRepo, ["add", "."]);
        yield* command(oldRepo, ["commit", "-m", "initial"]);
        yield* fs.makeDirectory(NodePath.join(config.worktreesDir, "old-repo"), {
          recursive: true,
        });
        const oldWorktree = NodePath.join(config.worktreesDir, "old-repo", "feature");
        yield* command(oldRepo, ["worktree", "add", "-b", "feature", oldWorktree]);
        fixture.setThreads([shell({ branch: "feature", worktreePath: oldWorktree })]);
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.path === oldWorktree)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(oldWorktree)).toBe(false);
        expect((yield* command(oldRepo, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          toGitMetadataPath(oldWorktree),
        );
      }),
    ),
  );
  it.effect.each([
    [
      "its owner's branch is cleared",
      (worktree: string) => [shell({ branch: null, worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its owner's branch changes",
      (worktree: string) => [shell({ branch: "other", worktreePath: worktree, updatedAt: at(0) })],
    ],
    [
      "its thread starts",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree, status: "running" }),
      ],
    ],
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
    [
      "an archived thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({
          id: ThreadId.make("thread-2"),
          branch: "feature",
          worktreePath: worktree,
          archivedAt: at(-DAY_MS),
        }),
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
  it.live("keeps a worktree for a live session in a missing folder under its stored alias", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
        yield* linkDirectory(fixture.config.worktreesDir, linkedParent);
        fixture.setThreads([shell({ branch: "feature", worktreePath: `${linkedParent}/feature` })]);
        fixture.setOpenSessionCwd(`${linkedParent}/feature/removed-folder`);
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("waits out the server's own index refresh before calling the index locked", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command, setOnIndexRefreshWait } = yield* cleanupFixture();
        // Git for Windows prints forward slashes; cleanup passes native paths.
        const adminDir = NodePath.resolve(
          (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim(),
        );
        const lock = NodePath.join(adminDir, "index.lock");
        // A new checkout's background refresh swaps its index in under index.lock.
        yield* fs.writeFileString(lock, "");
        const waited: string[] = [];
        setOnIndexRefreshWait((gitDir) =>
          Effect.gen(function* () {
            waited.push(gitDir);
            const refreshing = yield* fs.exists(lock);
            if (refreshing) yield* fs.remove(lock);
            return refreshing;
          }).pipe(Effect.orDie),
        );

        const report = yield* service.runNow;

        expect(report.entries[0]).toMatchObject({ path: worktree, outcome: "removed" });
        expect(new Set(waited)).toEqual(new Set([adminDir]));
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, fullStatusCalls, threadBranches } =
          yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        yield* command(worktree, ["switch", "--orphan", "other"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        yield* command(worktree, ["switch", "feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        yield* overwriteGitFile(fs, `${worktree}/.git`, "gitdir: /missing-git-directory\n");
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        yield* overwriteGitFile(fs, `${worktree}/.git`, gitFile);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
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
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "removed"],
    ["tracked-changes", ".env", "removed"],
    ["any-local-files", "notes.txt", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["any-local-files", "tracked.txt", "kept"],
    ["uncommitted-changes", "tracked.txt", "kept"],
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
    ["Unicode project branch", "kept", "Has commits beyond the project branch"],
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
        const projectBranch = state === "Unicode project branch" ? "main\u00a0" : "trunk";
        yield* command(repo, ["branch", "-m", "main", projectBranch]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged" || state === "Unicode project branch") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
          if (state === "Unicode project branch")
            yield* command(repo, ["branch", "main", "feature"]);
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
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
            reason: "Its changes are on the default branch",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live.each([
    ["cherry-picked", "removed", "Its changes are on the default branch"],
    ["cherry-picked with an extra commit", "kept", "Has commits beyond the default branch"],
  ] as const)(
    "a worktree whose commit reached the default branch by %s is %s",
    ([state, outcome, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
          });
          setThreads([
            shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) }),
          ]);
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
          yield* command(worktree, ["commit", "-am", "shipped work"]);
          const shipped = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          // -x changes the message: a pick in the same second as its commit would get the same SHA.
          yield* command(repo, ["cherry-pick", "-x", shipped]);
          expect((yield* command(repo, ["rev-parse", "main"])).stdout.trim()).not.toBe(shipped);
          yield* command(repo, ["push", "origin", "main:main"]);
          yield* command(repo, ["fetch", "origin"]);
          yield* command(repo, ["remote", "set-head", "origin", "main"]);
          if (state !== "cherry-picked") {
            yield* fs.writeFileString(`${worktree}/extra.txt`, "extra\n");
            yield* command(worktree, ["add", "extra.txt"]);
            yield* command(worktree, ["commit", "-m", "extra"]);
          }

          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome, reason });
          expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live(
    "keeps worktree commits present on nondefault main but absent from advertised trunk",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
  it.live("keeps the worktree and reports the failure when the unmerged-commit count fails", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeUnchanged: true,
        });
        const { service, fs, repo, worktree, command, setThreads } = fixture;
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "shipped work\n");
        yield* command(worktree, ["commit", "-am", "shipped work"]);
        yield* command(repo, ["push", "origin", "main:main"]);
        yield* command(repo, ["fetch", "origin"]);
        yield* command(repo, ["remote", "set-head", "origin", "main"]);
        fixture.failUnmergedCount(true);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("branch is unreadable");
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );

  it.live("fetches a failing default branch once per sweep and names the broken local ref", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          worktree,
          command,
          setThreads,
          setStoredWorktreePaths,
          trackingBranchFetches,
        } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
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
        const report = yield* service.runNow;
        expect(trackingBranchFetches()).toBe(1);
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
  it.live("preserves tracked edits written after the final status check", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPolicy("tracked-changes");
        fixture.editBeforeRemoval();
        yield* fixture.fs.writeFileString(`${fixture.worktree}/notes.txt`, "untracked\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
          "late edit\n",
        );
        expect(yield* fixture.fs.exists(`${fixture.worktree}/notes.txt`)).toBe(false);
      }),
    ),
  );
  it.live("caps entries while preserving totals and prioritizing removals", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture();
        const threads = [];
        for (let i = 0; i < 205; i++) {
          const worktreePath = `${worktree}-${i}`;
          yield* fs.makeDirectory(worktreePath);
          threads.push(
            shell({
              id: ThreadId.make(`thread-${i + 2}`),
              branch: "feature",
              worktreePath,
              status: "running",
            }),
          );
        }
        threads.push(shell({ branch: "feature", worktreePath: worktree }));
        setThreads(threads);
        const report = yield* service.runNow;
        expect(report.entries).toHaveLength(200);
        expect(report.omittedCount).toBe(6);
        expect(report.counts).toEqual({ removed: 1, kept: 205, failed: 0 });
        expect(report.entries[0]?.outcome).toBe("removed");
        expect(report.entries[0]?.bytes).toBeGreaterThan(0);
        expect(report.bytesFreed).toBe(report.entries[0]?.bytes);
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
  // macOS and Windows file systems reject names that are not valid UTF-8.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps hidden edits to files whose names are not valid UTF-8",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const git = yield* GitVcsDriver.GitVcsDriver;
          // Git unquotes C-quoted paths on stdin, which reaches a name a JS string cannot.
          const quoted = '"bad-\\377.txt"';
          const stdin = (args: string[], input: string) =>
            git.execute({ operation: "cleanup-test", cwd: worktree, args, stdin: input });
          const blob = (content: string) =>
            stdin(["hash-object", "-w", "--stdin"], content).pipe(
              Effect.map((result) => result.stdout.trim()),
            );
          const original = yield* blob("original\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${original}\t${quoted}\n`);
          yield* stdin(["checkout-index", "--stdin"], `${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "bad name"]);
          // The committed content moves on while the file on disk keeps the other version.
          const edited = yield* blob("edited\n");
          yield* stdin(["update-index", "--index-info"], `100644 ${edited}\t${quoted}\n`);
          yield* command(worktree, ["commit", "-m", "edit"]);
          yield* stdin(["update-index", "--assume-unchanged", "--stdin"], `${quoted}\n`);
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect((yield* fs.readDirectory(worktree)).some((name) => name.startsWith("bad-"))).toBe(
            true,
          );
        }),
      ),
  );
  it.live("removes worktrees whose flagged files are unchanged or outside a sparse checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["update-index", "--skip-worktree", "tracked.txt"]);
        yield* fs.remove(`${worktree}/tracked.txt`);
        yield* command(worktree, ["update-index", "--assume-unchanged", ".gitignore"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live.each([
    ["missing", "symlink"],
    ["tracked.txt", "symlink"],
    ["missing", "file"],
    ["tracked.txt", "file"],
  ] as const)("compares flagged tracked symlinks by target (%s as a %s)", ([target, kind]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const link = NodePath.join(worktree, "link");
        const usesJunction = isWindowsHost && kind === "symlink";
        const targetRoot = usesJunction ? yield* fs.makeTempDirectoryScoped() : null;
        const expectedTarget = targetRoot === null ? "tracked.txt" : yield* fs.realPath(targetRoot);
        const actualTarget =
          target === "tracked.txt"
            ? expectedTarget
            : targetRoot === null
              ? target
              : NodePath.join(expectedTarget, target);
        // Seed the index directly so this also exercises Git's plain-file link checkout.
        const { stdout } = yield* git.execute({
          operation: "cleanup-test.hash-link-target",
          cwd: worktree,
          args: ["hash-object", "-w", "--stdin"],
          stdin: expectedTarget,
        });
        yield* command(worktree, [
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${stdout.trim()},link`,
        ]);
        yield* command(worktree, ["commit", "-m", "link"]);
        yield* command(worktree, ["update-index", "--assume-unchanged", "link"]);
        // Without core.symlinks, Git checks a link out as a regular file holding its target.
        if (kind === "file") {
          yield* command(worktree, ["config", "core.symlinks", "false"]);
          yield* fs.writeFileString(link, actualTarget);
        } else if (usesJunction) {
          yield* linkDirectory(actualTarget, link);
        } else {
          yield* fs.symlink(actualTarget, link);
        }
        expect((yield* service.runNow).entries[0]).toMatchObject(
          target === "missing"
            ? { outcome: "kept", reason: expect.stringContaining("(link)") }
            : { outcome: "removed" },
        );
      }),
    ),
  );
  it.live.each([
    ["any-local-files", "untracked", "Local changes exceed the inspection limit"],
    ["uncommitted-changes", "untracked", "Local changes exceed the inspection limit"],
    ["any-local-files", "ignored", "Ignored files exceed the inspection limit"],
  ] as const)(
    "keeps a worktree under %s when its %s file listing exceeds the inspection limit",
    ([policy, kind, reason]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
          setPolicy(policy);
          const files = Array.from({ length: 3000 }, (_, i) =>
            kind === "untracked"
              ? `${worktree}/many/untracked-file-with-a-long-name-${i}.txt`
              : `${worktree}/many/ignored-directory-with-a-long-name-${i}/.env`,
          );
          yield* fs.makeDirectory(`${worktree}/many`);
          yield* Effect.forEach(
            files,
            (file) =>
              Effect.gen(function* () {
                if (kind === "ignored") yield* fs.makeDirectory(file.slice(0, -"/.env".length));
                yield* fs.writeFileString(file, "local\n");
              }),
            { concurrency: 64, discard: true },
          );
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept", reason });
          expect(yield* fs.exists(files[0]!)).toBe(true);
        }),
      ),
  );
  it.live("serializes concurrent requests and returns each run's report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service } = yield* cleanupFixture();
        const reports = yield* Effect.all([service.runNow, service.runNow], {
          concurrency: "unbounded",
        });
        yield* service.drain;
        expect(
          reports.flatMap((report) => report.entries).filter((entry) => entry.kind === "worktree"),
        ).toMatchObject([{ outcome: "removed" }]);
        expect(yield* service.latestReport).toEqual(reports[1]);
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
        for (const name of ["one.png", "two.webm"]) {
          const file = config.browserArtifactsDir + "/" + name;
          yield* fs.writeFileString(file, "capture");
          yield* fs.utimes(file, 1, 1);
        }
        for (const name of ["server.log.1", "server.log.2", "server.log"]) {
          const file = config.logsDir + "/" + name;
          yield* fs.writeFileString(file, "log");
          yield* fs.utimes(file, 1, 1);
        }
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: 14,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: 6,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(20);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.exists(config.logsDir + "/server.log")).toBe(true);
        expect(yield* fs.exists(config.logsDir + "/server.log.1")).toBe(false);
        expect(yield* fs.exists(config.logsDir + "/server.log.2")).toBe(false);
      }),
    ),
  );
  it.live.each([
    { kind: "logs", name: "server.log.1", label: "rotated logs" },
    { kind: "browser-artifacts", name: "capture.png", label: "browser artifacts" },
  ] as const)("skips dangling symlinks during $kind cleanup", ({ kind, name, label }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        const directory = kind === "logs" ? `${config.logsDir}/nested` : config.browserArtifactsDir;
        yield* fs.makeDirectory(directory, { recursive: true });
        const expired = `${directory}/${name}`;
        const dangling = `${directory}/00-dangling-${name}`;
        const linked = `${directory}/01-linked-${name}`;
        yield* linkDirectory(NodePath.join(directory, "missing"), dangling);
        yield* linkDirectory(directory, linked);
        yield* fs.writeFileString(expired, "expired");
        yield* fs.utimes(expired, 1, 1);

        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind === kind)).toMatchObject([
          { outcome: "removed", reason: `Removed 1 ${label}`, files: 1, bytes: 7 },
        ]);
        expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
          `00-dangling-${name}`,
          `01-linked-${name}`,
        ]);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated logs" },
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
            yield* linkDirectory(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* linkDirectory(`${disk}/real/logs`, `${disk}/home/logs`);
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
  it.live("keeps external rotated logs when a scanned directory is replaced by a symlink", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const nested = `${yield* fs.realPath(config.logsDir)}/nested`;
        const outside = yield* fs.makeTempDirectoryScoped();
        const expired = `${outside}/server.log.1`;
        yield* fs.makeDirectory(nested);
        yield* fs.writeFileString(expired, "external log");
        yield* fs.utimes(expired, 1, 1);

        const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (directory === nested) {
                  yield* fs.rename(nested, `${nested}-original`);
                  yield* fs.symlink(outside, nested);
                }
                return yield* fs.readDirectory(directory, options);
              }),
          }),
        );
        disable();
        enableFiles();
        const report = yield* service.runNow;
        expect(yield* fs.exists(expired)).toBe(true);
        expect(report.entries.find((entry) => entry.kind === "logs")).toMatchObject({
          outcome: "kept",
          reason: "No expired files",
        });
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
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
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
  it.effect("keeps a task folder when settings change after its checks began", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Effect.sync(() => {
              fixture.setSettings({ autoResumeLimitedThreads: true });
              return {
                root: fixture.worktree,
                projectId: ProjectId.make("project-1"),
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath: fixture.worktree,
                projectIsWorktree: true,
                repositories: [],
              };
            }),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect("keeps a task folder's checkout when settings change while it is measured", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: (input) =>
            Effect.gen(function* () {
              const verdict = yield* input.inspect!({
                worktreePath: fixture.worktree,
                repositoryPath: fixture.repo,
              });
              return {
                removed: [],
                kept:
                  verdict.keep === null ? [] : [{ path: fixture.worktree, reason: verdict.keep }],
              };
            }),
        });
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setSettings({ autoResumeLimitedThreads: true });
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
      }),
    ),
  );
  it.effect.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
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
      const storeDir = `${fixture.config.stateDir}/${SCAN_CACHE_DIRECTORY_NAME}`;
      yield* fixture.fs.makeDirectory(storeDir, { recursive: true });
      const cachePath = `${storeDir}/00000000-0000-4000-8000-000000000000-1.json`;
      const savedUsage = JSON.stringify({ tokens: 12345, cost: 1.25 });
      yield* fixture.fs.writeFileString(cachePath, savedUsage);
      expect((yield* fixture.service.runNow).counts.removed).toBe(1);
      expect(yield* fixture.fs.readFileString(cachePath)).toBe(savedUsage);
    }),
  ),
);

it.live.each([
  "backup deleted",
  "legacy plan missing saved",
  "backup intact",
  "legacy plan after remount",
  "legacy plan with a foreign device",
] as const)(
  "verifies saved user file backup links before unlinking during interrupted Windows setup removal (%s)",
  (mode) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* cleanupFixture(undefined, true);
        fixture.disable();
        const runId = RunId.make("saved-setup-resume");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* fs.writeFileString(
          NodePath.join(fixture.repo, ".gitignore"),
          ".t3/\nnode_modules/\nprivate.txt\n..env\n",
        );
        yield* fixture.command(fixture.repo, ["add", ".gitignore"]);
        yield* fixture.command(fixture.repo, ["commit", "-m", "ignore setup and private"]);
        yield* fixture.command(fixture.worktree, ["merge", "--ff-only", "main"]);
        const marker = "83c3b572-0640-4e21-bdc7-c24f84a7830c\n";
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, ".t3"));
        yield* fs.writeFileString(NodePath.join(fixture.worktree, ".t3", "setup-done"), marker);
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"));
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "node_modules", "installed.js"),
          "module",
        );
        const admin = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const head = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "HEAD",
        ])).stdout.trim();
        yield* Effect.promise(async (signal) =>
          writeSetupProof(admin, NodePath.join(admin, "pending-setup"), {
            root: await NodeFSP.realpath(fixture.repo),
            checkout: setupFileStamp(
              await NodeFSP.lstat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
            ),
            head,
            marker,
            ...(await sealSetupTrees(fixture.worktree, ["node_modules"], signal)),
            markerMetadataV1: await sealSetupMarkers(fixture.worktree, "setup-done", signal),
            links: [],
          }),
        );
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "private.txt"),
          "irreplaceable user data",
        );
        yield* fs.writeFileString(NodePath.join(fixture.worktree, "..env"), "SECRET=1");
        const { savedFiles } = yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        expect(savedFiles).toBeDefined();
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const request = yield* decodeReleaseRequest(contents);
        expect(request.savedSetupExtras).toBe(true);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const stage = windowsRemovalStage(fixture.worktree);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const operation = "test.savedSetupInterrupted";
        const prepared = yield* prepareLinkedWorktreeRemoval({
          operation,
          cwd: fixture.repo,
          worktreePath: fixture.worktree,
          force: false,
          release: { ...request, setupReceiptHash: releaseDigest(contents) },
          execute: driver.execute,
          awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
          run: (args) => driver.execute({ operation, cwd: fixture.repo, args }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === NodePath.join(stage, "private.txt")
                ? fs.remove(NodePath.join(target, "locked"))
                : fs.remove(target, options),
          }),
        );
        yield* Effect.flip(prepared);
        expect(yield* fs.exists(NodePath.join(stage, "private.txt"))).toBe(true);
        let resumeStage = stage;
        if (mode === "backup deleted") {
          yield* fs.remove(NodePath.join(savedFiles!, "private.txt"));
        } else if (mode === "legacy plan missing saved") {
          const planPath = NodePath.join(admin, windowsRemovalPlanName);
          const parsed = JSON.parse(yield* fs.readFileString(planPath));
          delete parsed.saved;
          yield* fs.writeFileString(planPath, JSON.stringify(parsed));
        } else if (
          mode === "legacy plan after remount" ||
          mode === "legacy plan with a foreign device"
        ) {
          const current = yield* Effect.promise(() => NodeFSP.lstat(stage, { bigint: true }));
          const oldDevice = current.dev + 1n;
          const legacyStamp = (stamp: string, device = oldDevice) =>
            stamp.replace(/^(linked\/)?(?:v2|\d+)\//, (_, linked = "") => `${linked}${device}/`);
          const identity = legacyStamp(request.identity);
          const requestJson = yield* encodeRequest({
            ...request,
            identity,
            directoryIdentity: legacyStamp(request.directoryIdentity!),
          });
          const planPath = NodePath.join(admin, windowsRemovalPlanName);
          const plan = JSON.parse(yield* fs.readFileString(planPath)) as {
            root: string;
            checkout: Record<string, string>;
            admin: Record<string, string>;
            receiptHash: string;
          };
          plan.root = legacyStamp(plan.root);
          for (const entries of [plan.checkout, plan.admin]) {
            for (const [name, stamp] of Object.entries(entries)) entries[name] = legacyStamp(stamp);
          }
          if (mode === "legacy plan with a foreign device")
            plan.checkout["private.txt"] = legacyStamp(plan.checkout["private.txt"]!, current.dev);
          plan.receiptHash = releaseDigest(requestJson);
          yield* fs.writeFileString(planPath, JSON.stringify(plan));
          yield* fixture.ownershipStore.setReleaseStage({
            worktreePath: fixture.worktree,
            state: "quarantined",
            releaseStage: "releasing",
            requestJson,
          });
          resumeStage = windowsRemovalStage(fixture.worktree, identity);
          yield* fs.rename(stage, resumeStage);
        }

        const report = yield* fixture.service.runNow;
        if (mode === "backup intact" || mode === "legacy plan after remount") {
          expect(report.entries).toEqual([]);
          expect(yield* fs.exists(resumeStage)).toBe(false);
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "released",
            releaseStage: "released",
          });
          expect(yield* fs.readFileString(NodePath.join(savedFiles!, "private.txt"))).toBe(
            "irreplaceable user data",
          );
          expect(yield* fs.readFileString(NodePath.join(savedFiles!, "..env"))).toBe("SECRET=1");
        } else {
          expect(yield* fs.readFileString(NodePath.join(resumeStage, "private.txt"))).toBe(
            "irreplaceable user data",
          );
          expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
            state: "quarantined",
            releaseStage: "releasing",
          });
          expect(report.entries[0]?.outcome).toBe("failed");
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    ),
);

it.live("releases a second checkout past an unidentified empty legacy Windows stage", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* cleanupFixture(undefined, true);
      fixture.disable();
      const runId = RunId.make("second-release");
      const owner = shell({
        status: "completed",
        branch: "feature",
        worktreePath: fixture.worktree,
        latestRunId: runId,
        latestRunCompletedAt: at(-DAY_MS),
        settledAt: at(-DAY_MS),
      });
      fixture.setThreads([owner]);
      const legacyStage = windowsRemovalStage(fixture.worktree);
      yield* fs.makeDirectory(legacyStage);
      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: owner.id,
        runId,
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      });
      const report = yield* fixture.service.runNow;
      expect(report.counts.removed).toBe(1);
      expect(yield* fs.exists(fixture.worktree)).toBe(false);
      expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "released",
        releaseStage: "released",
      });
      // The unidentified empty legacy stage directory must remain untouched.
      expect(yield* fs.readDirectory(legacyStage)).toEqual([]);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  ),
);

it.live.each(["terminal", "command", "process start"] as const)(
  "blocks interrupted Windows staged deletion when %s is active inside the stage",
  (blocker) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, true, sql);
        fixture.disable();
        const runId = RunId.make("staged-admission");
        const owner = shell({
          status: "completed",
          branch: "feature",
          worktreePath: fixture.worktree,
          latestRunId: runId,
          latestRunCompletedAt: at(-DAY_MS),
          settledAt: at(-DAY_MS),
        });
        fixture.setThreads([owner]);
        yield* fs.writeFileString(
          NodePath.join(fixture.repo, ".gitignore"),
          ".t3/\nnode_modules/\n",
        );
        yield* fixture.command(fixture.repo, ["add", ".gitignore"]);
        yield* fixture.command(fixture.repo, ["commit", "-m", "ignore setup"]);
        yield* fixture.command(fixture.worktree, ["merge", "--ff-only", "main"]);
        const marker = "83c3b572-0640-4e21-bdc7-c24f84a7830c\n";
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, ".t3"));
        yield* fs.writeFileString(NodePath.join(fixture.worktree, ".t3", "setup-done"), marker);
        yield* fs.makeDirectory(NodePath.join(fixture.worktree, "node_modules"));
        yield* fs.writeFileString(
          NodePath.join(fixture.worktree, "node_modules", "installed.js"),
          "module",
        );
        const admin = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const head = (yield* fixture.command(fixture.worktree, [
          "rev-parse",
          "HEAD",
        ])).stdout.trim();
        yield* Effect.promise(async (signal) =>
          writeSetupProof(admin, NodePath.join(admin, "pending-setup"), {
            root: await NodeFSP.realpath(fixture.repo),
            checkout: setupFileStamp(
              await NodeFSP.lstat(NodePath.join(fixture.worktree, ".git"), { bigint: true }),
            ),
            head,
            marker,
            ...(await sealSetupTrees(fixture.worktree, ["node_modules"], signal)),
            markerMetadataV1: await sealSetupMarkers(fixture.worktree, "setup-done", signal),
            links: [],
          }),
        );
        yield* queueWorktreeRelease({
          stateDir: fixture.config.stateDir,
          threadId: owner.id,
          runId,
          worktreePath: fixture.worktree,
          durableRef: "refs/heads/main",
        });
        const contents = (yield* fixture.ownershipStore.getWorkspace(fixture.worktree))!
          .requestJson!;
        const request = yield* decodeReleaseRequest(contents);
        yield* fixture.ownershipStore.setReleaseStage({
          worktreePath: fixture.worktree,
          state: "quarantined",
          releaseStage: "releasing",
        });
        const stage = windowsRemovalStage(fixture.worktree);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const operation = "test.stagedAdmission";
        const prepared = yield* prepareLinkedWorktreeRemoval({
          operation,
          cwd: fixture.repo,
          worktreePath: fixture.worktree,
          force: false,
          release: { ...request, setupReceiptHash: releaseDigest(contents) },
          execute: driver.execute,
          awaitIndexRefresh: driver.awaitWorktreeIndexRefresh,
          run: (args) => driver.execute({ operation, cwd: fixture.repo, args }),
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (target, options) =>
              target === NodePath.join(stage, "node_modules", "installed.js")
                ? fs.remove(NodePath.join(target, "locked"))
                : fs.remove(target, options),
          }),
        );
        yield* Effect.flip(prepared);
        expect(yield* fs.exists(NodePath.join(stage, "node_modules", "installed.js"))).toBe(true);

        let openedTerminal: { threadId: string; terminalId: string } | null = null;
        if (blocker === "terminal") {
          openedTerminal = { threadId: "other-thread", terminalId: "term-stage" };
          yield* fixture.openTerminal({
            threadId: openedTerminal.threadId,
            terminalId: openedTerminal.terminalId,
            cwd: NodePath.join(stage, "node_modules"),
            worktreePath: null,
          });
        } else if (blocker === "command") {
          yield* sql`
            INSERT INTO command_runs
              (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at, delivered_at)
            VALUES ('cmd-stage', 'other-thread', 'other-run', 'echo hi', ${NodePath.join(stage, "node_modules")}, ${fixture.config.stateDir}, 'running', NULL, ${DateTime.formatIso(at(0))}, ${DateTime.formatIso(at(DAY_MS))}, NULL, NULL)
          `;
        }

        const runCleanup = fixture.service.runNow;
        const report =
          blocker === "process start"
            ? yield* Effect.scoped(
                Effect.gen(function* () {
                  const started = yield* Deferred.make<void>();
                  const done = yield* Deferred.make<void>();
                  const fiber = yield* withWorkspaceProcessStart(
                    Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(done))),
                    [NodePath.join(stage, "node_modules")],
                  ).pipe(Effect.forkScoped);
                  yield* Deferred.await(started);
                  const result = yield* runCleanup;
                  yield* Deferred.succeed(done, undefined);
                  yield* Fiber.join(fiber);
                  return result;
                }),
              )
            : yield* runCleanup;

        expect(report.counts.kept).toBe(1);
        expect(report.entries[0]?.reason).toBe(
          blocker === "terminal"
            ? "Open terminal"
            : blocker === "command"
              ? "Command or command delivery is pending"
              : "A workspace process is starting",
        );
        expect(yield* fs.exists(NodePath.join(stage, "node_modules", "installed.js"))).toBe(true);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "quarantined",
          releaseStage: "releasing",
        });

        // Once the active blocker clears, the next cleanup pass finishes removing the stage.
        if (openedTerminal) {
          yield* fixture.closeTerminal(openedTerminal);
        } else if (blocker === "command") {
          yield* sql`DELETE FROM command_runs WHERE task_id = 'cmd-stage'`;
        }
        const cleared = yield* runCleanup;
        expect(cleared.entries).toEqual([]);
        expect(yield* fs.exists(stage)).toBe(false);
        expect(yield* fixture.ownershipStore.getWorkspace(fixture.worktree)).toMatchObject({
          state: "released",
          releaseStage: "released",
        });
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(sqliteWithOwnershipLayer),
      ),
    ),
);

it.live("fails closed without deleting a quarantined worktree when listPendingReleases fails", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseStore = yield* WorktreeOwnershipStore;
      let failPendingRead = false;
      const failingStore = {
        ...baseStore,
        listPendingReleases: () =>
          failPendingRead
            ? Effect.fail(
                new WorktreeOwnershipError({
                  operation: "listPendingReleases",
                  detail: "simulated SQLite read failure",
                }),
              )
            : baseStore.listPendingReleases(),
      };
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: 0,
      }).pipe(Effect.provideService(WorktreeOwnershipStore, failingStore));

      yield* queueWorktreeRelease({
        stateDir: fixture.config.stateDir,
        threadId: "thread-1",
        runId: "run-quarantined",
        worktreePath: fixture.worktree,
        durableRef: "refs/heads/main",
      }).pipe(Effect.provideService(WorktreeOwnershipStore, failingStore));
      yield* failingStore.setReleaseStage({
        worktreePath: fixture.worktree,
        state: "quarantined",
        releaseStage: "releasing",
        holdReason: "Interrupted removal requires recovery",
      });

      failPendingRead = true;
      const report = yield* fixture.service.runNow;
      expect(report.counts.removed).toBe(0);
      expect(report.counts.failed).toBe(1);
      expect(report.entries[0]?.outcome).toBe("failed");
      expect(report.entries[0]?.reason).toContain("simulated SQLite read failure");
      expect(yield* fs.exists(fixture.worktree)).toBe(true);
      expect(yield* baseStore.getWorkspace(fixture.worktree)).toMatchObject({
        state: "quarantined",
        releaseStage: "releasing",
      });
    }).pipe(Effect.provide(sqliteWithOwnershipLayer)),
  ),
);
