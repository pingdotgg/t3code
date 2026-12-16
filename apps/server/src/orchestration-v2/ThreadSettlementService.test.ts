import * as Cleanup from "./ResourceCleanupService.ts";
import * as Previews from "../preview/Manager.ts";
import * as Tasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerConfig from "../config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  ThreadWorkspaceRevision,
  type DeviceSession,
  DEFAULT_SERVER_SETTINGS,
  GitManagerError,
  ProjectId,
  EventId,
  ProviderInstanceId,
  MessageId,
  RuntimeRequestId,
  RunId,
  TurnItemId,
  type OrchestrationV2Run,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  PreviewStopLocalServerError,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type PullRequestSummary,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const decodeWorkspace = Schema.decodeUnknownEffect(ThreadWorkspaceRevision);

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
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
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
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

function persistedLink(
  state: "open" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink("open", at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // The open link outranks a merged lookup, so only inactivity can settle it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged") {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

// GitManager rereads git state on request, and by default whenever its
// remembered answer is merged or closed.
function readsFreshGitState(
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean {
  return (
    options?.refresh === true ||
    options?.freshGitState === true ||
    options?.confirmTerminal !== false
  );
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly settings?: Partial<ContractServerSettings>;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly unreadablePaths?: ReadonlyArray<string>;
  readonly onExists?: (path: string) => Effect.Effect<void>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult | void>;
  readonly deviceSessions?: ReadonlyArray<DeviceSession>;
  readonly servers?: ReadonlyArray<import("@t3tools/contracts").DiscoveredLocalServer>;
  readonly onCloseIdle?: (input: { readonly threadId: string }) => Effect.Effect<void>;
  readonly onStopServers?: PortScanner.PortDiscovery["Service"]["stopThreadServers"];
  readonly hasActiveSubprocess?: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
  const settings = yield* Ref.make({
    ...DEFAULT_SERVER_SETTINGS,
    sidebarAutoSettleOnMerge: true,
    ...options.settings,
  });
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const observedEvents = yield* Queue.unbounded<EventId>();
  const deviceSessions = yield* Ref.make(options.deviceSessions ?? []);
  const closedDevices = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const stoppedServers = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = (
    input,
    lookupOptions,
  ) =>
    Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
      Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
    );
  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      yield* Ref.update(summaryRecovery, (values) => [
        ...values,
        readOptions?.recoverTransientFailure,
      ]);
      return yield* (
        options.pullRequestSummary?.(input, readOptions) ??
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
          }),
        )
      );
    });

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.update(settingsReadCount, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(settings)),
    ),
    updateSettings,
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    validateProviderInstanceMutation: () => Effect.die("Unexpected provider validation"),
    updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    Layer.mock(Previews.PreviewManager)({}),
    Layer.mock(Tasks.ScheduledTaskService)({}),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve:
        options.resolveRepositoryIdentity ??
        (() =>
          Effect.succeed({
            canonicalKey: "example.test/owner/repository",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://example.test/owner/repository.git",
            },
            provider: SourceControlProviderKind.make("github"),
          })),
    }),
    ServerConfig.layerTest("/test", { prefix: "t3-settlement-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      getLimitRecoveryCandidates: () => Effect.succeed([]),
      hasRunInterruptRequest: () => Effect.succeed(false),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Ref.update(candidateReads, (reads) => [...reads, threadId]).pipe(
          Effect.andThen(Ref.updateAndGet(snapshotReadCount, (count) => count + 1)),
          Effect.tap((count) => Queue.offer(snapshotReads, count)),
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      getShellSnapshot: (readOptions) => {
        if (options.projections?.getShellSnapshot) {
          return options.projections.getShellSnapshot(readOptions);
        }
        const worktreePath = readOptions?.worktreePath;
        const worktreeKey =
          worktreePath === undefined ? undefined : normalizeProjectPathForComparison(worktreePath);
        const matching = (options.currentThreads ?? []).filter(
          (candidate) =>
            worktreeKey === undefined ||
            (candidate.worktreePath !== null &&
              normalizeProjectPathForComparison(candidate.worktreePath) === worktreeKey) ||
            (candidate.workspace?.resources.some(
              (resource) =>
                normalizeProjectPathForComparison(resource.checkoutRoot) === worktreeKey,
            ) ??
              false),
        );
        return Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: matching.filter((candidate) => candidate.archivedAt === null) as never,
          archivedThreads: matching.filter((candidate) => candidate.archivedAt !== null) as never,
        });
      },
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromPubSub(domainEvents).pipe(
        Stream.tap((event) => Queue.offer(observedEvents, event.id)),
      ),
      dispatch,
    }),
    Layer.mock(DeviceService.DeviceService)({
      state: Ref.get(deviceSessions).pipe(
        Effect.map((sessions) => ({
          sessions,
          hosts: [],
          hostStatus: "idle" as const,
          hostStatuses: {},
          devices: [],
          onboardingCompleted: true,
          agentAccessEnabled: true,
          hubBasePath: "/device",
          revision: 0,
        })),
      ),
      sessionsForThread: (threadId) =>
        Ref.get(deviceSessions).pipe(
          Effect.map((sessions) => sessions.filter((s) => s.threadId === threadId)),
        ),
      closeRetired: ({ threadId }, shouldClose) =>
        shouldClose.pipe(
          Effect.flatMap((allowed) =>
            allowed
              ? Ref.update(closedDevices, (ids) => [...ids, threadId]).pipe(
                  Effect.andThen(
                    Ref.update(deviceSessions, (sessions) =>
                      sessions.filter((session) => session.threadId !== threadId),
                    ),
                  ),
                )
              : Effect.void,
          ),
        ),
    }),
    Layer.mock(PortScanner.PortDiscovery)({
      scan: () => Effect.succeed(options.servers ?? []),
      trackAgent: () => () => undefined,
      stopThreadServers: ({ threadId, shouldStop }) =>
        shouldStop.pipe(
          Effect.flatMap((allowed) =>
            allowed
              ? Ref.update(stoppedServers, (ids) => [...ids, threadId]).pipe(
                  Effect.andThen(
                    options.onStopServers?.({ threadId, shouldStop, mode: "settled" }) ??
                      Effect.void,
                  ),
                )
              : Effect.void,
          ),
        ),
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) =>
        Queue.offer(closedIdle, { threadId: input.threadId }).pipe(
          Effect.andThen(options.onCloseIdle?.({ threadId: input.threadId }) ?? Effect.void),
        ),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.map((result) => result ?? ({ status: "no-script" } as const)),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest,
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: pullRequestSummary,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) =>
        options.unreadablePaths?.includes(path)
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: path,
              }),
            )
          : (options.onExists?.(path) ?? Effect.void).pipe(
              Effect.as(options.existingWorktreePaths?.includes(path) ?? false),
            ),
    }),
    Path.layer,
  ).pipe(
    // Reuse the test's database, so what a harness stores outlives it as across a restart.
    Layer.provideMerge(
      Layer.unwrap(
        Effect.serviceOption(SqlClient.SqlClient).pipe(
          Effect.map(
            Option.match({
              onNone: () => SqlitePersistence.layerMemory,
              onSome: (sql) => Layer.succeed(SqlClient.SqlClient, sql),
            }),
          ),
        ),
      ),
    ),
  );

  const persistedSettledAt = new Map<ThreadId, string>();
  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    closedIdle,
    closedDevices,
    stoppedServers,
    scriptRuns,
    observedEvents,
    publishEvent: (event: OrchestrationV2DomainEvent) =>
      Effect.gen(function* () {
        if (
          options.projections === undefined &&
          event.type === "thread.settled" &&
          (event.payload.workspace !== undefined
            ? event.payload.workspace.resources.some((resource) => resource.ownership === "managed")
            : event.payload.worktreePath !== null) &&
          event.payload.settledAt !== null
        ) {
          const iso = DateTime.formatIso(event.payload.settledAt);
          if (persistedSettledAt.get(event.threadId) !== iso) {
            persistedSettledAt.set(event.threadId, iso);
            const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
            if (Option.isSome(maybeSql)) {
              yield* maybeSql.value`
                INSERT INTO pending_settle_scripts (thread_id, settled_at)
                VALUES (${event.threadId}, ${iso})
                ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
              `.pipe(Effect.orDie);
            }
          }
        }
        return yield* PubSub.publish(domainEvents, event);
      }),
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
      baseBranch: "main",
      url: "https://example.test/owner/repository/pull/42",
    }),
    publishMergeEvent: (event: PullRequestService.PullRequestMergeEvent) =>
      PubSub.publish(mergedPullRequests, event),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provide(Cleanup.layer), Layer.provideMerge(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};
const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("settles a merged pull request stored only in the thread links", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("merged-link", {
        pullRequests: [
          {
            host: "example.test",
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
            source: "manual",
            linkedAt: "2026-08-20T00:00:00.000Z",
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { sidebarAutoSettleAfterDays: null },
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles an idle thread with an open persisted link on the inactivity sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("open-link", {
        pullRequests: [persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"))],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps idle unlinked branch threads with an open PR under retention", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const link = persistedLink("open", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"));
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [
          {
            ...link,
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: "2026-07-01T00:00:00.000Z" },
          },
        ],
      });
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, reused, reusedOwner, noPr, merged, failed]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, noPr.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not auto-settle a thread whose terminal has an active subprocess", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("active-terminal");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
        },
        hasActiveSubprocess: ({ threadId }) => Effect.succeed(threadId === thread.id),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([thread.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops settling the rest of a sweep once auto-settlement is turned off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Sweeps settle 8 threads at a time, so the ninth starts after a dispatch turned it off.
      const threads = Array.from({ length: 9 }, (_, index) => makeThread(`idle-${index}`));
      let disable: Effect.Effect<unknown> = Effect.void;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { sidebarAutoSettleAfterDays: 3 },
        onDispatch: () => disable,
      });
      disable = fixture.updateSettings({ sidebarAutoSettleAfterDays: null });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const settled = (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
        expect(settled).not.toContain(threads[8]!.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of a settled parent and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const child = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        const marker = appThread("marker", "settled");
        for (const thread of [
          parent,
          empty,
          recent,
          busy,
          marker,
          child("pinned", { pinnedAt: DateTime.makeUnsafe(NOW) }),
          child("opted-out", { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const run = (threadId: ThreadId, status: "running" | "completed"): OrchestrationV2Run => ({
          id: RunId.make(`run:${threadId}`),
          threadId,
          ordinal: 1,
          providerInstanceId: parent.providerInstanceId,
          modelSelection: parent.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: DateTime.makeUnsafe(NOW),
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        for (const payload of [run(recent.id, "completed"), run(busy.id, "running")]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual([
            empty.id,
            recent.id,
          ]);
          for (const command of commands) {
            expect(command.snapshotAt).toEqual(DateTime.makeUnsafe(NOW));
            expect(command.settledAt).toBeUndefined();
          }
          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make("busy:completed"),
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: run(busy.id, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          // Cleanup of the following event marks delivery of the run event before draining.
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            empty.id,
            recent.id,
            busy.id,
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a finished subagent whose pinned parent never settles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = { ...appThread("pinned-parent", null), pinnedAt: DateTime.makeUnsafe(NOW) };
      const child = {
        ...appThread("finished-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run: OrchestrationV2Run = {
        id: RunId.make(`run:${child.id}`),
        threadId: child.id,
        ordinal: 1,
        providerInstanceId: parent.providerInstanceId,
        modelSelection: parent.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${child.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: DateTime.makeUnsafe(NOW),
        startedAt: DateTime.makeUnsafe(NOW),
        completedAt: DateTime.makeUnsafe(NOW),
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: run,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "manual parent settlement drains hidden children with automatic settlement disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("manual-parent", null);
        const child = {
          ...appThread("manual-child", null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("marker", "settled");
        for (const thread of [parent, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          // Avoid a settings-change sweep: the parent event must trigger the child dispatch.
          yield* Ref.set(fixture.settings, {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          });
          const event = settledEvent({
            ...parent,
            settledOverride: "settled",
            settledAt: DateTime.makeUnsafe(NOW),
          });
          yield* store.apply(event);
          yield* fixture.publishEvent(event);
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: parent.id });
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: child.id,
              snapshotAt: child.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("skips auto-settling a failed delegated child armed for usage-limit auto-resume", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = appThread("armed-limit-parent", null);
      const runId = RunId.make("run:armed-limit-child");
      const resetAt = "2026-08-29T12:00:00.000Z";
      const child: OrchestrationV2AppThread = {
        ...appThread("armed-limit-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent",
        },
        limitRecovery: {
          runId,
          resetAt,
          autoResume: true,
          snooze: false,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const nowUtc = DateTime.makeUnsafe(NOW);
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: child.id,
        ordinal: 1,
        providerInstanceId: child.providerInstanceId,
        modelSelection: child.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${child.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "failed",
        requestedAt: nowUtc,
        startedAt: nowUtc,
        completedAt: nowUtc,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: nowUtc,
        payload: run,
      });
      yield* store.apply({
        type: "turn-item.updated",
        id: EventId.make(`error:${run.id}`),
        threadId: child.id,
        occurredAt: nowUtc,
        payload: {
          id: TurnItemId.make(`error:${run.id}`),
          type: "error",
          threadId: child.id,
          runId: run.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Usage limit reached",
          startedAt: nowUtc,
          completedAt: nowUtc,
          updatedAt: nowUtc,
          failure: {
            class: "usage_limit",
            message: "Plan limit reached.",
            code: "usageLimitExceeded",
            retryable: null,
            resetAt,
          },
        },
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, autoResumeLimitedThreads: false },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "skips auto-settling an unarmed usage-limit failed delegated child when auto-resume applies unless stopped",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("unarmed-limit-parent", null);
        const child: OrchestrationV2AppThread = {
          ...appThread("unarmed-limit-child", null),
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        };
        const marker = appThread("unarmed-limit-marker", "settled");
        for (const thread of [parent, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const nowUtc = DateTime.makeUnsafe(NOW);
        const run: OrchestrationV2Run = {
          id: RunId.make(`run:${child.id}`),
          threadId: child.id,
          ordinal: 1,
          providerInstanceId: child.providerInstanceId,
          modelSelection: child.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${child.id}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "failed",
          requestedAt: nowUtc,
          startedAt: nowUtc,
          completedAt: nowUtc,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* store.apply({
          type: "run.created",
          id: EventId.make(`created:${run.id}`),
          threadId: child.id,
          occurredAt: nowUtc,
          payload: run,
        });
        yield* store.apply({
          type: "turn-item.updated",
          id: EventId.make(`error:${run.id}`),
          threadId: child.id,
          occurredAt: nowUtc,
          payload: {
            id: TurnItemId.make(`error:${run.id}`),
            type: "error",
            threadId: child.id,
            runId: run.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: nowUtc,
            completedAt: nowUtc,
            updatedAt: nowUtc,
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              code: "usageLimitExceeded",
              retryable: null,
              resetAt: "2026-08-29T12:00:00.000Z",
            },
          },
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, autoResumeLimitedThreads: true },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([]);

          yield* store.apply({
            type: "turn-item.updated",
            id: EventId.make(`interrupt:${run.id}`),
            threadId: child.id,
            occurredAt: nowUtc,
            payload: {
              id: TurnItemId.make(`interrupt:${run.id}`),
              type: "run_interrupt_request",
              threadId: child.id,
              runId: run.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Stopping",
              message: "Stopping",
              startedAt: nowUtc,
              completedAt: nowUtc,
              updatedAt: nowUtc,
            },
          });
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("reevaluates immediately after a pull request merge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const mergedThreadSettled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "Owner/Repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("slow-periodic-lookup", {
            branch: "another-feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergedThreadSettled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "settles branch threads on a pull request merge without waiting for the next sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const mergedThreadSettled = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: () => Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), []);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedThreadSettled);

          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("branch-thread")],
          );
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), ["/workspace/project"]);
          yield* reactor.drain;
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("reads a quiet open branch pull request every 5 minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("active-branch", {
            branch: "feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        // An app merge the host completes later sends only a refresh; reads stay on the minute
        // cadence while the pull request still reads open.
        yield* fixture.publishRefresh;
        for (const expected of [3, 4]) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, expected);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("rereads a branch without a pull request less often the longer its thread idles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const recent = makeThread("recent-branch", {
        branch: "recent-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 30 * 60 * 1_000),
      });
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([recent, old]) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(yield* branches, ["old-feature", "recent-feature"]);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);

        // Work ending in the thread reads its branch at once.
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a sweep looks up a few branches without a pull request, not every one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 10 }, (_, index) =>
        makeThread(`idle-${index}`, {
          branch: `idle-${index}`,
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - (index + 10) * 60 * 1_000),
        }),
      );
      const fixture = yield* makeHarness({ snapshot: makeSnapshot(threads) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        // The most recently active first, then the rest in turn, each once.
        assert.deepStrictEqual(yield* branches, ["idle-0", "idle-1", "idle-2", "idle-3"]);
        for (let minute = 1; minute <= 5; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(
          yield* branches,
          threads.map((thread) => thread.branch),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merged branch PR that cannot settle its thread rereads no git state", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshReads = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("worked-after-merge", {
            branch: "merged-feature",
            latestResumingMessageAt: DateTime.makeUnsafe("2026-08-28T06:00:00.000Z"),
          }),
        ]),
        settings: { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: true },
        branchPullRequest: (_input, lookupOptions) =>
          Ref.update(
            freshReads,
            (count) => count + (readsFreshGitState(lookupOptions) ? 1 : 0),
          ).pipe(
            Effect.as({
              ...makeBranchPullRequest("merged"),
              mergedAt: "2026-08-27T00:00:00.000Z",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
        assert.strictEqual(yield* Ref.get(freshReads), 0);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: true },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle threads linked to an unrelated pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedThreadSettled = yield* Deferred.make<void>();
      const mergeLookupStarted = yield* Deferred.make<void>();
      const releaseMergeLookup = yield* Deferred.make<void>();
      const lookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("unrelated-linked", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 99,
              url: "https://example.test/owner/repository/pull/99",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Ref.updateAndGet(lookupCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3 ? Deferred.succeed(mergeLookupStarted, undefined) : Effect.void,
            ),
            Effect.tap((count) => (count === 3 ? Deferred.await(releaseMergeLookup) : Effect.void)),
            Effect.map(() => makePullRequestSummary({ ...input, state: "open" })),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergeLookupStarted);
        yield* Deferred.await(mergedThreadSettled);
        yield* Deferred.succeed(releaseMergeLookup, undefined);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((left, right) => left - right),
          [42, 99, 99],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "rechecks the checkout before settling a merged branch when its project shell has no repository identity",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([makeThread("https-checkout", { branch: "feature" })]),
          resolveRepositoryIdentity: () =>
            Effect.succeed({
              canonicalKey: "example.test/owner/repository",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://example.test/owner/repository.git",
              },
              provider: SourceControlProviderKind.make("gitlab"),
            }),
          branchPullRequest: () =>
            Effect.succeed({
              ...makeBranchPullRequest("merged"),
              url: "http://example.test/owner/repository/-/merge_requests/42",
            }),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each(["event", "sweep"] as const)(
    "settles a legacy Meituan Code browser link through its RPC origin on a %s",
    (trigger) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const target = {
          provider: SourceControlProviderKind.make("meituan"),
          origin: "https://git.sankuai.com",
        };
        const reference = {
          projectId: PROJECT_ID,
          repository: "sa/web",
          number: 22,
          url: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview?codeArea=mcode",
        };
        const thread = makeThread("legacy-meituan", { branch: null, linkedPullRequest: reference });
        const open = yield* Ref.make(true);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          pullRequestSummary: (input) =>
            Ref.get(open).pipe(
              Effect.map((isOpen) => ({
                ...makePullRequestSummary({ ...input, state: isOpen ? "open" : "merged" }),
                ...reference,
                provider: target.provider,
                ...(isOpen ? {} : { mergedAt: NOW }),
              })),
            ),
        });
        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([
            expect.objectContaining({ target }),
          ]);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          if (trigger === "event") {
            yield* fixture.publishMergeEvent({
              ...reference,
              target,
              mergedAt: NOW,
              baseBranch: "main",
            });
          } else {
            yield* Ref.set(open, false);
            yield* TestClock.adjust("1 minute");
          }
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            thread.id,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("does not settle from a saved branch PR on a previous Web origin", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const branchPullRequest = {
        projectId: PROJECT_ID,
        repository: "owner/repository",
        number: 42,
        url: "http://example.test/owner/repository/-/merge_requests/42",
      };
      const snapshot = makeSnapshot([
        makeThread("saved-branch", {
          branch: "feature",
          branchPullRequest,
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        }),
      ]);
      const fixture = yield* makeHarness({
        snapshot,
        settings: { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: true },
        branchPullRequest: () => Effect.succeed(null),
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            provider: SourceControlProviderKind.make("gitlab"),
            url: branchPullRequest.url,
            mergedAt: NOW,
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.summaryCalls)).toHaveLength(1);
        expect(yield* Ref.get(fixture.branchCalls)).toHaveLength(1);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("refines a self-hosted forge before settling a branch merge request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("self-hosted", { branch: "feature" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: true },
        resolveRepositoryIdentity: (_cwd, options) =>
          Effect.succeed({
            canonicalKey: "example.test/owner/repository",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://example.test/owner/repository.git",
            },
            provider: SourceControlProviderKind.make(options?.remoteOnly ? "unknown" : "gitlab"),
          }),
        branchPullRequest: () =>
          Effect.succeed({
            ...makeBranchPullRequest("merged"),
            url: "https://example.test/owner/repository/-/merge_requests/42",
          }),
      });
      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle the same numbered request on a different Web origin", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const relatedSettled = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          [
            "https://example.test/owner/repository/-/merge_requests/42",
            "http://example.test/owner/repository/-/merge_requests/42",
          ].map((url, index) =>
            makeThread(`request-${index}`, {
              branch: null,
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 42,
                url,
              },
            }),
          ),
        ),
        onDispatch: (command) =>
          command.threadId === ThreadId.make("request-0")
            ? Deferred.succeed(relatedSettled, undefined).pipe(Effect.asVoid)
            : Effect.void,
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMergeEvent({
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          mergedAt: NOW,
          baseBranch: "main",
          url: "https://example.test/owner/repository/-/merge_requests/42",
          target: {
            provider: SourceControlProviderKind.make("gitlab"),
            origin: "https://example.test",
          },
        });
        yield* Deferred.await(relatedSettled);
        yield* reactor.drain;
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          ThreadId.make("request-0"),
        ]);
        expect(yield* Ref.get(fixture.summaryCalls)).toContainEqual(
          expect.objectContaining({
            target: { provider: "gitlab", origin: "http://example.test" },
          }),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle a local thread on the branch of another thread's PR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedLink = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")).snapshot!,
          state: "merged" as const,
          mergedAt: NOW,
        },
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: cachedSibling.branchPullRequest,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling, legacyOwner, cachedSibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect(
    "keeps a thread whose reused branch has a new open pull request in its project's repository",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const identity = (owner: string) => ({
          canonicalKey: `example.test/${owner}/repository`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://example.test/${owner}/repository.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner,
          name: "repository",
        });
        const project = (id: ProjectId, workspaceRoot: string): OrchestrationProjectShell => ({
          ...makeProject(id, workspaceRoot),
          repositoryIdentity: null,
        });
        const sameProject = project(PROJECT_ID, "/workspace/same");
        const otherProject = project(ProjectId.make("other-project"), "/workspace/other");
        const unknownProject = project(ProjectId.make("unknown-project"), "/workspace/unknown");
        const reusedThread = (id: string, projectId: ProjectId, repository: string) =>
          makeThread(id, {
            projectId,
            branch: "feature",
            linkedPullRequest: {
              projectId,
              repository,
              number: 41,
              url: `https://example.test/${repository}/pull/41`,
            },
          });
        const sameThread = reusedThread("reused-same-repo", sameProject.id, "owner/repository");
        const otherThread = reusedThread("reused-other-repo", otherProject.id, "other/repository");
        const unknownThread = reusedThread(
          "reused-unknown-repo",
          unknownProject.id,
          "unknown/repository",
        );
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(
            [sameThread, otherThread, unknownThread],
            [sameProject, otherProject, unknownProject],
          ),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: true,
          },
          pullRequestSummary: (input) =>
            Effect.succeed({
              ...makePullRequestSummary({ ...input, state: "merged" }),
              mergedAt: NOW,
            }),
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("open")),
          resolveRepositoryIdentity: (cwd, options) => {
            if (options?.refresh !== true) {
              return Effect.succeed(cwd === sameProject.workspaceRoot ? identity("other") : null);
            }
            if (cwd === sameProject.workspaceRoot) return Effect.succeed(identity("owner"));
            if (cwd === otherProject.workspaceRoot) return Effect.succeed(identity("other"));
            return Effect.succeed(null);
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([otherThread.id]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect(
    "recovers service-only and device-only retired threads after restart without touching active threads",
    () =>
      Effect.gen(function* () {
        const settled = appThread("restored-settled", "settled");
        const active = appThread("restored-active", "active");
        const serviceOnly = appThread("restored-service", "settled");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [settled, active, serviceOnly],
          servers: [
            {
              host: "127.0.0.1",
              port: 4321,
              url: "http://127.0.0.1:4321",
              pid: 100,
              processName: "node",
              terminal: null,
              agent: { threadId: serviceOnly.id },
            },
          ],
          settings: { sidebarAutoSettleOnMerge: false, sidebarAutoSettleAfterDays: null },
          deviceSessions: [settled, active].map((thread) => ({
            threadId: thread.id,
            hostId: "local",
            deviceId: thread.id,
            platform: "android",
            openedAt: NOW,
          })),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.closedDevices), [settled.id]);
          assert.deepStrictEqual(yield* Ref.get(fixture.stoppedServers), [
            settled.id,
            serviceOnly.id,
          ]);
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: settled.id });
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips settlement actions for a thread %s before the event ran",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const current =
          state === "re-engaged"
            ? { ...settled, settledOverride: "active" as const }
            : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current, marker],
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          assert.isFalse((yield* Ref.get(fixture.closedDevices)).includes(settled.id));
          assert.isFalse((yield* Ref.get(fixture.stoppedServers)).includes(settled.id));
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each([false, true])(
    "runs settle scripts only in owned worktrees (shares primary: %s)",
    (sharesPrimary) =>
      Effect.scoped(
        Effect.gen(function* () {
          const shared = appThread("shared-checkout-thread", "settled");
          const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
          const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
          const parent = appThread("group-parent", "active", "/worktrees/frontend");
          const group = {
            ...appThread("group", "settled", "/worktrees/frontend"),
            ...(sharesPrimary
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    relationshipToParent: "fork" as const,
                    rootThreadId: parent.id,
                    sideChat: true,
                  },
                }
              : {}),
            workspace: yield* decodeWorkspace({
              id: "revision",
              projectId: "project-1",
              sourceProjectVersion: 1,
              previousRevisionId: null,
              primaryRootId: "frontend",
              mode: "isolated",
              createdAt: "2026-06-10T12:00:00.000Z",
              resources: ["frontend", "backend", "shared"].map((name) => ({
                id: name,
                storeId: name,
                name,
                checkoutRoot: `/worktrees/${name}`,
                identity: {
                  checkoutRoot: `/worktrees/${name}`,
                  gitDir: `/git/${name}`,
                  commonDir: `/git/${name}`,
                  gitDirIdentity: name,
                  commonDirIdentity: name,
                },
                ownership: name === "shared" ? "borrowed" : "managed",
                generation: 1,
              })),
              bindings: ["frontend", "backend", "shared"].map((name) => ({
                rootId: name,
                alias: name,
                description: "",
                accessIntent: "write",
                resourceId: name,
                relativeSubpath: "",
                sourcePathAtBind: `/source/${name}`,
                executionPath: `/worktrees/${name}`,
                launchBaseRef: null,
                launchBaseCommit: null,
                launchBranch: null,
              })),
            }),
          };
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([]),
            currentThreads: sharesPrimary
              ? [shared, missing, worktree, group, parent]
              : [shared, missing, worktree, group],
            existingWorktreePaths: [
              "/worktrees/thread",
              "/worktrees/frontend",
              "/worktrees/backend",
              "/worktrees/shared",
            ],
          });

          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            yield* fixture.publishEvent(settledEvent(shared));
            yield* fixture.publishEvent(settledEvent(missing));
            yield* fixture.publishEvent(settledEvent(group));
            yield* fixture.publishEvent(settledEvent(worktree));
            if (!sharesPrimary) {
              const frontend = yield* Queue.take(fixture.scriptRuns);
              assert.strictEqual(frontend.worktreePath, "/worktrees/frontend");
              assert.deepStrictEqual(frontend.repositoryRootIds?.map(String), ["frontend"]);
            }
            const backend = yield* Queue.take(fixture.scriptRuns);
            assert.strictEqual(backend.worktreePath, "/worktrees/backend");
            assert.deepStrictEqual(backend.repositoryRootIds?.map(String), ["backend"]);
            const run = yield* Queue.take(fixture.scriptRuns);
            assert.strictEqual(run.threadId, worktree.id);
            assert.strictEqual(run.worktreePath, "/worktrees/thread");
            assert.strictEqual(run.trigger, "settle");
            assert.deepStrictEqual(yield* Ref.get(fixture.closedDevices), []);
            assert.deepStrictEqual(yield* Ref.get(fixture.stoppedServers), [
              shared.id,
              missing.id,
              group.id,
              worktree.id,
            ]);
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect("warns when the settle script cannot run in the thread worktree", () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(JSON.stringify(message));
      });
      const shared = appThread("shared-checkout-thread", "settled");
      const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
      const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
      const scriptless = makeProject(ProjectId.make("scriptless-project"));
      const missingScriptless = {
        ...appThread("removed-worktree-scriptless-thread", "settled", "/worktrees/scriptless"),
        projectId: scriptless.id,
      };
      const teardown = {
        id: "teardown",
        name: "Teardown",
        command: "docker compose down",
        icon: "configure",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      } as const;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([], [{ ...makeProject(), scripts: [teardown] }, scriptless]),
        currentThreads: [shared, missing, missingScriptless, worktree],
        existingWorktreePaths: ["/worktrees/thread"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(missing));
        yield* fixture.publishEvent(settledEvent(missingScriptless));
        yield* fixture.publishEvent(settledEvent(worktree));
        const run = yield* Queue.take(fixture.scriptRuns);
        assert.strictEqual(run.threadId, worktree.id);
        assert.strictEqual(run.worktreePath, "/worktrees/thread");
        assert.strictEqual(run.trigger, "settle");
        // A removed worktree skips a configured settle script; the log is its only trace.
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0], missing.id);
        assert.include(warnings[0], "/worktrees/removed");
      }).pipe(
        Effect.provide(
          fixture.layer.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
    }),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips the settle script for a thread %s while its shells close",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const currentThreads = [settled, marker];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
          onCloseIdle: () =>
            Effect.sync(() => {
              currentThreads[0] =
                state === "re-engaged"
                  ? { ...settled, settledOverride: "active" }
                  : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          assert.isFalse((yield* Ref.get(fixture.closedDevices)).includes(settled.id));
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "releases the queued settle script when a thread is %s during cleanup",
    (state) =>
      Effect.gen(function* () {
        const changing = appThread("changing-thread", "settled", "/worktrees/changing");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const currentThreads = [changing, marker];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/changing", "/worktrees/marker"],
          onCloseIdle: () =>
            Effect.sync(() => {
              currentThreads[0] =
                state === "re-engaged"
                  ? { ...changing, settledOverride: "active" }
                  : { ...changing, deletedAt: DateTime.makeUnsafe(NOW) };
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          const pending = yield* PendingSettleScripts.PendingSettleScripts;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(changing));
          yield* fixture.publishEvent(settledEvent(marker));
          // The changed thread's script never runs, and its queue entry must not outlive it.
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          assert.isFalse(pending.has(changing.id));
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each(["re-engaged", "deleted", "archived"] as const)(
    "recovers a failed cleanup after the thread became %s before the retry",
    (state) =>
      Effect.gen(function* () {
        const changing = appThread("changing-thread", "settled", "/worktrees/changing");
        const currentThreads: OrchestrationV2AppThread[] = [changing];
        const attempts = yield* Ref.make(0);
        const allowCleanup = yield* Ref.make(false);
        const failedTwice = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/changing"],
          onStopServers: ({ threadId }) =>
            threadId !== changing.id
              ? Effect.void
              : Ref.updateAndGet(attempts, (count) => count + 1).pipe(
                  Effect.flatMap((count) =>
                    Effect.gen(function* () {
                      if (yield* Ref.get(allowCleanup)) return;
                      if (count === 2) yield* Deferred.succeed(failedTwice, undefined);
                      return yield* new PreviewStopLocalServerError({ reason: "signal-failed" });
                    }),
                  ),
                ),
          onCloseIdle: () => Effect.void,
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          const pending = yield* PendingSettleScripts.PendingSettleScripts;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(changing));
          // The failed settlement queues one recovery sweep, which fails again the same way.
          yield* Deferred.await(failedTwice);
          // A sweep reads candidates once, after its resource recovery; consume that marker.
          yield* Queue.take(fixture.snapshotReads);
          const stoppedBefore = (yield* Ref.get(fixture.stoppedServers)).length;

          currentThreads[0] =
            state === "re-engaged"
              ? { ...changing, settledOverride: "active" }
              : state === "deleted"
                ? { ...changing, deletedAt: DateTime.makeUnsafe(NOW) }
                : { ...changing, archivedAt: DateTime.makeUnsafe(NOW) };
          yield* Ref.set(allowCleanup, true);
          // Any archived thread triggers the full sweep that retries the failed cleanup.
          const trigger = {
            ...appThread("trigger-thread", "active"),
            archivedAt: DateTime.makeUnsafe(NOW),
          };
          yield* fixture.publishEvent({
            type: "thread.archived",
            id: EventId.make("event:archived:trigger"),
            threadId: trigger.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: trigger,
          });

          if (state === "archived") {
            // Its retirement now cleans as removed and still runs the queued settle script.
            assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, changing.id);
          }
          // The next candidate read marks the retry sweep done, so its cleanup queued nothing.
          yield* Queue.take(fixture.snapshotReads);
          // The settle script runs on its own fiber; let it release the queue before asserting.
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
          assert.isFalse(pending.has(changing.id));
          if (state === "deleted") {
            assert.isAbove((yield* Ref.get(fixture.stoppedServers)).length, stoppedBefore);
          }
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("skips the settle script for a thread re-engaged during the worktree check", () =>
    Effect.gen(function* () {
      const settled = appThread("stale-thread", "settled", "/worktrees/stale");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads = [settled, marker];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        onExists: (path) =>
          Effect.sync(() => {
            if (path === "/worktrees/stale") {
              currentThreads[0] = { ...settled, settledOverride: "active" };
            }
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(settled));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("skips the settle script for a subagent in its parent's worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", "settled", "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = subagent("subagent-shared", "/worktrees/parent");
      const own = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, own],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // Events run in order, so the first run belongs to the second event
        // only if the shared-worktree child was skipped. Both still close.
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(own));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: shared.id });
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: own.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("skips the settle script for a fork or side chat in its source's worktree", () =>
    Effect.gen(function* () {
      const source = appThread("fork-source", "active", "/worktrees/source");
      const child = (id: string, worktreePath: string, sideChat: boolean) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: source.id,
          relationshipToParent: "fork" as const,
          rootThreadId: source.id,
          ...(sideChat ? { sideChat: true } : {}),
        },
      });
      const fork = child("fork-shared", "/worktrees/source", false);
      const sideChat = child("side-chat-shared", "/worktrees/source", true);
      const own = child("fork-own", "/worktrees/own", false);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [source, fork, sideChat, own],
        existingWorktreePaths: ["/worktrees/source", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // The worktree belongs to the source, so only the fork with its own worktree runs it.
        yield* fixture.publishEvent(settledEvent(fork));
        yield* fixture.publishEvent(settledEvent(sideChat));
        yield* fixture.publishEvent(settledEvent(own));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([false, true])(
    "keeps the settle script running across repeated settlement and cleanup failure=%s",
    (failOnce) =>
      Effect.gen(function* () {
        const repeated = appThread("repeated-thread", "settled", "/worktrees/repeated");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const attempts = yield* Ref.make(0);
        const scriptRunning = yield* Ref.make(false);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [repeated, marker],
          existingWorktreePaths: ["/worktrees/repeated", "/worktrees/marker"],
          onStopServers: ({ threadId }) =>
            threadId !== repeated.id
              ? Effect.void
              : Ref.updateAndGet(attempts, (n) => n + 1).pipe(
                  Effect.flatMap((n) =>
                    failOnce && n === 1
                      ? Effect.fail(new PreviewStopLocalServerError({ reason: "signal-failed" }))
                      : Effect.void,
                  ),
                ),
          onCloseIdle: () => Effect.void,
          onScriptRun: ({ threadId }) =>
            threadId === repeated.id ? Ref.set(scriptRunning, true) : Effect.void,
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(repeated));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, repeated.id);
          yield* fixture.publishEvent(settledEvent(repeated));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          assert.isTrue(yield* Ref.get(scriptRunning));
          assert.isAtLeast(
            (yield* Ref.get(fixture.stoppedServers)).filter((id) => id === repeated.id).length,
            2,
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs one settle script at a time", () =>
    Effect.gen(function* () {
      const first = appThread("first-thread", "settled", "/worktrees/first");
      const second = appThread("second-thread", "settled", "/worktrees/second");
      const marker = appThread("marker-thread", "settled");
      const firstFinished = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [first, second, marker],
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: (input.threadId === first.id
              ? Deferred.await(firstFinished)
              : Effect.void
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          } as const),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(first));
        yield* fixture.publishEvent(settledEvent(second));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, first.id);
        // Events run in order, so the second thread's settlement was handled before the marker's.
        for (const thread of [first, second, marker]) {
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: thread.id });
        }
        // A long first script keeps the slot, and storage cleanup still sees the queued thread.
        yield* TestClock.adjust("4 minutes");
        assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        assert.isTrue(pending.has(second.id));
        // A script that never finishes stops holding back the queue after five minutes.
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, second.id);
        yield* Deferred.succeed(firstFinished, undefined);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs a queued teardown after the server restarts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const first = appThread("first-teardown", "settled", "/worktrees/first");
      const second = appThread("second-teardown", "settled", "/worktrees/second");
      const marker = appThread("settlement-marker", "settled");
      // Created already settled, as an imported agent session is, so it never queued a script.
      const imported = appThread("imported-session", "settled", "/worktrees/imported");
      for (const thread of [first, second, marker, imported]) {
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`create:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload:
            thread === imported ? thread : { ...thread, settledOverride: null, settledAt: null },
        });
      }
      const finishFirst = yield* Deferred.make<void>();
      const resourceRunning = yield* Ref.make(true);
      const options = {
        snapshot: makeSnapshot(
          [],
          [
            {
              ...makeProject(),
              scripts: [
                {
                  id: "teardown",
                  name: "Teardown",
                  command: "node teardown.cjs",
                  icon: "configure",
                  runOnWorktreeCreate: false,
                  runOnSettle: true,
                },
              ],
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second", "/worktrees/imported"],
        projections,
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "teardown",
            scriptName: "Teardown",
            scriptCommand: "node teardown.cjs",
            terminalId: `teardown:${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: (input.threadId === first.id
              ? Deferred.await(finishFirst)
              : Ref.set(resourceRunning, false)
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
      } satisfies HarnessOptions;
      const beforeRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, beforeRestart.activation, beforeRestart.snapshotReads);
        for (const thread of [first, second, marker]) {
          const event = settledEvent(thread);
          yield* projections.apply(event);
          yield* beforeRestart.publishEvent(event);
        }
        for (const thread of [first, second, marker]) {
          assert.equal((yield* Queue.take(beforeRestart.closedIdle)).threadId, thread.id);
        }
        assert.equal((yield* Queue.take(beforeRestart.scriptRuns)).threadId, first.id);
        assert.isTrue((yield* PendingSettleScripts.PendingSettleScripts).has(second.id));
      }).pipe(Effect.provide(beforeRestart.layer), Effect.scoped);
      yield* Deferred.succeed(finishFirst, undefined);

      const afterRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, afterRestart.activation, afterRestart.snapshotReads);
        yield* TestClock.adjust("0 seconds");
        assert.equal((yield* projections.getThread(second.id)).settledOverride, "settled");
        assert.isFalse(yield* Ref.get(resourceRunning));
        assert.deepEqual(
          (yield* Queue.takeAll(afterRestart.scriptRuns)).map((run) => run.threadId),
          [second.id],
        );
      }).pipe(Effect.provide(afterRestart.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("releases a settle script that fails to start", () =>
    Effect.gen(function* () {
      const failing = appThread("failing-start-thread", "settled", "/worktrees/failing");
      const next = appThread("next-thread", "settled", "/worktrees/next");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [failing, next],
        existingWorktreePaths: ["/worktrees/failing", "/worktrees/next"],
        onScriptRun: (input) =>
          input.threadId === failing.id ? Effect.die(new Error("unsupported shell")) : Effect.void,
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(failing));
        yield* fixture.publishEvent(settledEvent(next));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, failing.id);
        // Scripts run one at a time, so the failed one is handled once the next one starts.
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, next.id);
        assert.isFalse(pending.has(failing.id));
        assert.deepEqual(
          (yield* Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
            Effect.provide(PendingSettleScripts.layer),
          )).unstarted
            .map((script) => script.threadId)
            .filter((id) => id === failing.id),
          [],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "clears held settle scripts once covered and preserves unwritten multi-repo targets across holds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const frontendPath = "/worktrees/multi-frontend";
          const backendPath = "/worktrees/multi-backend";
          const retryFrontendPath = "/worktrees/retry-frontend";
          const retryBackendPath = "/worktrees/retry-backend";
          const makeWorkspace = (revisionId: string, primaryPath: string, secondaryPath: string) =>
            decodeWorkspace({
              id: revisionId,
              projectId: "project-1",
              sourceProjectVersion: 1,
              previousRevisionId: null,
              primaryRootId: "frontend",
              mode: "isolated",
              createdAt: "2026-06-10T12:00:00.000Z",
              resources: [
                { name: "frontend", checkoutRoot: primaryPath },
                { name: "backend", checkoutRoot: secondaryPath },
              ].map(({ name, checkoutRoot }) => ({
                id: name,
                storeId: name,
                name,
                checkoutRoot,
                identity: {
                  checkoutRoot,
                  gitDir: `/git/${name}`,
                  commonDir: `/git/${name}`,
                  gitDirIdentity: name,
                  commonDirIdentity: name,
                },
                ownership: "managed" as const,
                generation: 1,
              })),
              bindings: [
                { name: "frontend", checkoutRoot: primaryPath },
                { name: "backend", checkoutRoot: secondaryPath },
              ].map(({ name, checkoutRoot }) => ({
                rootId: name,
                alias: name,
                description: "",
                accessIntent: "write" as const,
                resourceId: name,
                relativeSubpath: "",
                sourcePathAtBind: `/source/${name}`,
                executionPath: checkoutRoot,
                launchBaseRef: null,
                launchBaseCommit: null,
                launchBranch: null,
              })),
            });
          const heldPeer = appThread("held-peer", "settled", frontendPath);
          const secondaryHolder = appThread("secondary-holder", "active", backendPath);
          const multiThread = {
            ...appThread("multi-owner", "settled", frontendPath),
            workspace: yield* makeWorkspace("multi-hold-revision", frontendPath, backendPath),
          };
          const retrySecondaryHolder = appThread(
            "retry-secondary-holder",
            "active",
            retryBackendPath,
          );
          const unwrittenMulti = {
            ...appThread("multi-unwritten", "settled", retryFrontendPath),
            workspace: yield* makeWorkspace(
              "multi-unwritten-revision",
              retryFrontendPath,
              retryBackendPath,
            ),
          };
          const currentThreads: OrchestrationV2AppThread[] = [
            heldPeer,
            { ...multiThread, settledOverride: "active", settledAt: null },
            secondaryHolder,
            unwrittenMulti,
            retrySecondaryHolder,
          ];
          let retryFrontendAttempts = 0;
          let frontendExistsChecks = 0;
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([]),
            currentThreads,
            existingWorktreePaths: [frontendPath, backendPath, retryFrontendPath, retryBackendPath],
            onExists: (targetPath) =>
              Effect.sync(() => {
                if (targetPath === frontendPath) frontendExistsChecks += 1;
              }),
            onScriptRun: (input) =>
              Effect.sync(() => {
                if (input.worktreePath === retryFrontendPath) {
                  retryFrontendAttempts += 1;
                  return {
                    status: "started" as const,
                    scriptId: "teardown",
                    scriptName: "Teardown",
                    scriptCommand: "echo teardown",
                    cwd: input.worktreePath,
                    async: false,
                    terminalId: `term-fe-${retryFrontendAttempts}`,
                    commandWritten: Effect.succeed(retryFrontendAttempts > 1),
                  };
                }
                return { status: "no-script" as const };
              }),
          });

          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
            const pending = yield* PendingSettleScripts.PendingSettleScripts;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);

            // heldPeer settles while multiThread is still open in frontendPath -> held.
            yield* fixture.publishEvent(settledEvent(heldPeer));
            yield* service.drain;
            assert.isTrue(pending.has(heldPeer.id));

            // multiThread settles: frontendPath runs & immediately covers heldPeer even though backendPath is held.
            currentThreads[1] = multiThread;
            yield* fixture.publishEvent(settledEvent(multiThread));
            const firstFrontend = yield* Queue.take(fixture.scriptRuns);
            assert.strictEqual(firstFrontend.threadId, multiThread.id);
            assert.strictEqual(firstFrontend.worktreePath, frontendPath);
            yield* service.drain;
            assert.isTrue(pending.has(multiThread.id));
            assert.isFalse(pending.has(heldPeer.id));

            // Subsequent metadata-updated must not resurrect covered heldPeer.
            const checksBefore = frontendExistsChecks;
            yield* fixture.publishEvent({
              type: "thread.metadata-updated",
              id: EventId.make("event:meta:after-cover"),
              threadId: multiThread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: { ...multiThread, title: "renamed" },
            });
            yield* service.drain;
            assert.strictEqual(frontendExistsChecks, checksBefore);

            // secondaryHolder settles -> backendPath runs (frontendPath is not re-run).
            currentThreads[2] = {
              ...secondaryHolder,
              settledOverride: "settled",
              settledAt: DateTime.makeUnsafe(NOW),
            };
            yield* fixture.publishEvent(settledEvent(currentThreads[2]));
            const backendRun = yield* Queue.take(fixture.scriptRuns);
            assert.strictEqual(backendRun.worktreePath, backendPath);
            yield* service.drain;
            assert.isFalse(pending.has(multiThread.id));

            // unwrittenMulti fails commandWritten on retryFrontendPath and is held on retryBackendPath;
            // retrying after retrySecondaryHolder settles must re-run retryFrontendPath and run retryBackendPath.
            yield* fixture.publishEvent(settledEvent(unwrittenMulti));
            const failedPrimary = yield* Queue.take(fixture.scriptRuns);
            assert.strictEqual(failedPrimary.threadId, unwrittenMulti.id);
            assert.strictEqual(failedPrimary.worktreePath, retryFrontendPath);
            yield* service.drain;
            assert.isTrue(pending.has(unwrittenMulti.id));

            currentThreads[4] = {
              ...retrySecondaryHolder,
              settledOverride: "settled",
              settledAt: DateTime.makeUnsafe(NOW),
            };
            yield* fixture.publishEvent(settledEvent(currentThreads[4]));
            const retriedRuns = [
              yield* Queue.take(fixture.scriptRuns),
              yield* Queue.take(fixture.scriptRuns),
            ];
            assert.deepStrictEqual(retriedRuns.map((run) => run.worktreePath).toSorted(), [
              retryBackendPath,
              retryFrontendPath,
            ]);
            yield* service.drain;
            assert.isFalse(pending.has(unwrittenMulti.id));
          }).pipe(Effect.provide(fixture.layer));
        }),
      ),
  );
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});
