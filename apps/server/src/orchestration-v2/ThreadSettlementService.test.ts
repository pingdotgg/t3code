import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DEFAULT_SERVER_SETTINGS,
  GitManagerError,
  ProjectId,
  EventId,
  ProviderInstanceId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  MessageId,
  RuntimeRequestId,
  RunId,
  type OrchestrationV2Run,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type PullRequestSummary,
  type ServerSettings as ContractServerSettings,
  TextGenerationError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { buildCompletionVerdictPrompt } from "@t3tools/provider-core/server/textGenerationPrompts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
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
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { COMPLETION_MESSAGE_MAX_CHARS } from "./completionAutoSettle.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type AssistantMessageItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>;
type SettlementPullRequestInput = ThreadSettlementService.SettlementPullRequest["state"] | null;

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
            portChecked: true,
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

// regression: older versions saved another port's merge, and a merged link was never read again
it.each([
  { host: "example.test", port: "", portChecked: false, settles: false },
  { host: "example.test", port: ":8443", portChecked: false, settles: false },
  { host: "example.test", port: ":8443", portChecked: true, settles: true },
  { host: "github.com", port: "", portChecked: false, settles: true },
])(
  "a merge saved for $host $port, port checked: $portChecked, settles: $settles",
  ({ host, port, portChecked, settles }) => {
    const link = persistedLink("open", at(-DAY_MS));
    const { portChecked: _checked, ...snapshot } = link.snapshot!;
    const thread = shell({
      status: "completed",
      createdAt: at(-2 * DAY_MS),
      latestRunCompletedAt: at(-30_000),
      pullRequests: [
        {
          ...link,
          host,
          url: `https://${host}${port}/owner/repository/pull/42`,
          snapshot: {
            ...snapshot,
            state: "merged",
            mergedAt: DateTime.formatIso(at(-1)),
            ...(portChecked && { portChecked }),
          },
        },
      ],
    });
    const input = { thread, pullRequest: null, nowMs: NOW_MS };
    const expected = settles ? at(-30_000) : null;
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      }),
    ).toEqual(expected);
    expect(
      ThreadSettlementService.completionSettlementAt({ ...input, activeSinceMs: NOW_MS - 60_000 }),
    ).toEqual(expected);
  },
);

describe("completionSettlementAt", () => {
  const completed = {
    status: "completed",
    latestRunId: RunId.make("run-1"),
    latestUserMessageAt: at(-60_000),
    latestRunCompletedAt: at(-30_000),
  } satisfies Partial<SettlementShell>;

  it.each<[string, Partial<SettlementShell>, SettlementPullRequestInput, boolean]>([
    ["a completed run", {}, null, true],
    ["a merged pull request", {}, "merged", true],
    ["a failed run", { status: "failed" }, null, false],
    ["an interrupted run", { status: "interrupted" }, null, false],
    ["the per-thread opt-out", { autoSettleDisabledAt: at(-DAY_MS) }, null, false],
    ["an open pull request", {}, "open", false],
    ["an open link", { pullRequests: [persistedLink("open", at(-DAY_MS))] }, null, false],
    ["an unread link", { pullRequests: [persistedLink(null, at(-DAY_MS))] }, null, false],
    [
      "a dev server left running",
      { pendingBackgroundTasks: [{ taskId: "dev", kind: "command", description: "vp run dev" }] },
      null,
      false,
    ],
    ["a snoozed thread", { snoozedAt: at(-1), snoozedUntil: at(DAY_MS) }, null, false],
    ["a thread woken after the run", { snoozedUntil: at(-1) }, null, false],
    [
      "a run that ended before the rule was on",
      { latestUserMessageAt: at(-120_000), latestRunCompletedAt: at(-60_000) },
      null,
      false,
    ],
  ])("%s", (_name, overrides, state, settles) => {
    expect(
      ThreadSettlementService.completionSettlementAt({
        thread: shell({ ...completed, ...overrides }),
        pullRequest: state === null ? null : { state },
        nowMs: NOW_MS,
        activeSinceMs: NOW_MS - 60_000,
      }),
    ).toEqual(settles ? at(-30_000) : null);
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
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly unreadablePaths?: ReadonlyArray<string>;
  readonly onExists?: (path: string) => Effect.Effect<void>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult | void>;
  readonly onCloseIdle?: () => Effect.Effect<void>;
  readonly hasActiveSubprocess?: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
  /** Web address the published merge names; example.test's pull request 42 by default. */
  readonly mergeUrl?: string;
  /** Host the published merge went to; example.test by default. */
  readonly mergeHost?: string;
  /** Assistant messages of each thread's latest run, in order; a string is a completed one. */
  readonly lastMessages?: Readonly<
    Record<string, string | ReadonlyArray<Partial<AssistantMessageItem>>>
  >;
  /** Threads whose proposed plan waits for the user. */
  readonly activePlans?: ReadonlySet<ThreadId>;
  /** The model's answer about a closing message; "finished" unless a test says otherwise. */
  readonly completionVerdict?: TextGeneration.TextGeneration["Service"]["generateCompletionVerdict"];
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const messageReads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const judgedMessages = yield* Ref.make<ReadonlyArray<string>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const observedEvents = yield* Queue.unbounded<EventId>();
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
    updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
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
      ...(options.lastMessages === undefined
        ? {}
        : {
            getThreadRecords: (threadId, fields) =>
              (fields?.some((field) => field === "turnItems")
                ? Ref.update(messageReads, (reads) => [...reads, threadId])
                : Effect.void
              ).pipe(
                Effect.as({
                  thread: appThread(threadId, null),
                  turnItems: [options.lastMessages![threadId]!].flat().map((message) => ({
                    type: "assistant_message",
                    status: "completed",
                    streaming: false,
                    ...(typeof message === "string" ? { text: message } : message),
                  })),
                  plans: options.activePlans?.has(threadId)
                    ? [{ kind: "proposed_plan", status: "active" }]
                    : [],
                } as never),
              ),
          }),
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
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) =>
        Queue.offer(closedIdle, input).pipe(Effect.andThen(options.onCloseIdle?.() ?? Effect.void)),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.map((result) => result ?? ({ status: "no-script" } as const)),
        ),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateCompletionVerdict: (input) =>
        Ref.update(judgedMessages, (messages) => [...messages, input.message]).pipe(
          Effect.andThen(options.completionVerdict?.(input) ?? Effect.succeed({ finished: true })),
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
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: options.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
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

  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    messageReads,
    judgedMessages,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    closedIdle,
    scriptRuns,
    observedEvents,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      host: options.mergeHost ?? "example.test",
      repository: "owner/repository",
      number: 42,
      url: options.mergeUrl ?? "https://example.test/owner/repository/pull/42",
      mergedAt: NOW,
    }),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provideMerge(layerDependencies)),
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
              portChecked: true,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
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
          ...DEFAULT_SERVER_SETTINGS,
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

  it.effect("settles finished threads by their last message with only that setting on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const completedThread = (id: string, overrides: Partial<SettlementShell> = {}) =>
        makeThread(id, {
          status: "completed",
          latestRunId: RunId.make(`run:${id}`),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
          ...overrides,
        });
      const finished = completedThread("finished");
      const asks = completedThread("asks");
      const optedOut = completedThread("opted-out", {
        autoSettleDisabledAt: DateTime.makeUnsafe(NOW),
      });
      const commentary = completedThread("commentary");
      const asyncOnly = completedThread("async-only");
      const beforeAsync = completedThread("before-async");
      const planned = completedThread("planned");
      const beforeStart = completedThread("before-start", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:57:00.000Z"),
      });
      const branchWithNewPr = completedThread("branch-new", { branch: "new" });
      const branchWithoutPr = completedThread("branch-none", { branch: "none" });
      const branchWithOpenPr = completedThread("branch-open", { branch: "open" });
      const branchWithEarlierMerge = completedThread("branch-merged", { branch: "merged" });
      const branchLookupFailed = completedThread("branch-failed", { branch: "failed" });
      const projectOff = completedThread("project-off", {
        projectId: ProjectId.make("project-off"),
      });
      const threads = [
        finished,
        asks,
        optedOut,
        commentary,
        asyncOnly,
        beforeAsync,
        planned,
        beforeStart,
        branchWithNewPr,
        branchWithoutPr,
        branchWithOpenPr,
        branchWithEarlierMerge,
        branchLookupFailed,
        projectOff,
      ];
      const activePlans = new Set([planned.id]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        activePlans,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: true,
          projectSettingsOverrides: {
            [ProjectId.make("project-off")]: { sidebarAutoSettleOnCompletion: false },
          },
        },
        lastMessages: {
          ...Object.fromEntries(threads.map((thread) => [thread.id, "Done. Nothing is open."])),
          [asks.id]: "The key is in, all done. Want me to rotate the old one next?",
          [commentary.id]: [
            { text: "Done. Nothing is open.", phase: "final_answer" },
            { text: "Done.", phase: "commentary" },
          ],
          [asyncOnly.id]: [{ text: "Done.", delivery: "async" }],
          [beforeAsync.id]: [
            { text: "Done. Nothing is open." },
            { text: "The build started.", delivery: "async" },
          ],
        },
        branchPullRequest: ({ branch, cwd }, lookupOptions) =>
          branch === "new"
            ? // The cache still says "none" although the run just opened one.
              Effect.succeed(lookupOptions?.refresh === true ? makeBranchPullRequest("open") : null)
            : branch === "failed"
              ? Effect.fail(
                  new GitManagerError({ operation: "branchPullRequest", cwd, detail: "failed" }),
                )
              : Effect.succeed(
                  branch === "none"
                    ? null
                    : branch === "open"
                      ? makeBranchPullRequest("open")
                      : {
                          ...makeBranchPullRequest("merged"),
                          mergedAt: "2026-08-02T00:00:00.000Z",
                        },
                ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId).toSorted()).toEqual([
          beforeAsync.id,
          branchWithEarlierMerge.id,
          branchWithoutPr.id,
          finished.id,
        ]);
        expect(commands[0]?.settledAt).toEqual(finished.latestRunCompletedAt);

        // A message that kept its thread open is not read again until another run completes, but a
        // plan the user has answered since no longer holds its thread.
        activePlans.delete(planned.id);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        const reads = yield* Ref.get(fixture.messageReads);
        expect(reads.filter((threadId) => threadId === asks.id)).toHaveLength(1);
        const later = (yield* Ref.get(fixture.commands)).slice(commands.length);
        expect(later.map((command) => command.threadId)).toContain(planned.id);
        // The rules alone keep a message that asks something, so it never reaches the model.
        expect((yield* Ref.get(fixture.judgedMessages)).some((text) => text.includes("?"))).toBe(
          false,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each<{
    name: string;
    verdict: ReturnType<TextGeneration.TextGeneration["Service"]["generateCompletionVerdict"]>;
    settles: boolean;
  }>([
    { name: "says yes", verdict: Effect.succeed({ finished: true }), settles: true },
    { name: "says no", verdict: Effect.succeed({ finished: false }), settles: false },
    {
      name: "fails",
      verdict: Effect.fail(
        new TextGenerationError({ operation: "generateCompletionVerdict", detail: "offline" }),
      ),
      settles: false,
    },
    { name: "never answers", verdict: Effect.never, settles: false },
  ])("asks once about a finished run and settles only on yes: the model $name", (verdictCase) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const finished = makeThread("finished", {
        status: "completed",
        latestRunId: RunId.make("run:finished"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
      });
      const asked = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([finished]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: true,
        },
        lastMessages: { finished: "Both bugs are fixed. The first came from a stale cache key." },
        completionVerdict: () =>
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(verdictCase.verdict)),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* service.start();
        yield* Deferred.succeed(fixture.activation, undefined);
        yield* Deferred.await(asked);
        // Two more sweeps, during the call that never answers and after its timeout.
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust("2 minutes");
        yield* service.drain;
        expect(yield* Ref.get(fixture.judgedMessages)).toHaveLength(1);
        expect((yield* Ref.get(fixture.commands)).length > 0).toBe(verdictCase.settles);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  // regression: the prompt kept only a report's last 4,000 characters, so both reports read alike
  it.effect("judges a long report whole and keeps one that is too long to judge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const report = (opening: string, length: number) =>
        `${opening}\n${"The table lists the payroll totals. ".repeat(length / 36)}`;
      const reports = {
        missing: report("The payroll export is missing.", 8_000),
        included: report("The payroll export is included.", 8_000),
        "too-long": report("The payroll export is included.", COMPLETION_MESSAGE_MAX_CHARS + 36),
      };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          Object.keys(reports).map((id) =>
            makeThread(id, {
              status: "completed",
              latestRunId: RunId.make(`run:${id}`),
              latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
            }),
          ),
        ),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: true,
        },
        lastMessages: reports,
        // Answers from the prompt itself, so a cut report would lose its opening line here too.
        completionVerdict: (input) =>
          Effect.sync(() => ({
            finished: buildCompletionVerdictPrompt(input).prompt.includes("export is included."),
          })),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* TestClock.adjust("1 minute");
        yield* service.drain;
        expect((yield* Ref.get(fixture.judgedMessages)).toSorted()).toEqual(
          [reports.included, reports.missing].toSorted(),
        );
        const settled = new Set(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
        );
        expect([...settled]).toEqual(["included"]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a late failure about an earlier run does not reopen a later run's answer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const runOf = (run: string, completedAtMs: number) =>
        makeThread("thread", {
          status: "completed",
          latestRunId: RunId.make(`run:${run}`),
          latestRunCompletedAt: DateTime.makeUnsafe(completedAtMs),
        });
      const failure = new TextGenerationError({
        operation: "generateCompletionVerdict",
        detail: "offline",
      });
      const asked = yield* Queue.unbounded<string>();
      const answers = {
        "Earlier run.": yield* Deferred.make<never, TextGenerationError>(),
        "Later run.": yield* Deferred.make<never, TextGenerationError>(),
      };
      const lastMessages = { thread: "Earlier run." };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([runOf("earlier", Date.parse(NOW) - 60_000)]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: true,
        },
        lastMessages,
        completionVerdict: ({ message }) =>
          Queue.offer(asked, message).pipe(
            Effect.andThen(Deferred.await(answers[message as keyof typeof answers])),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* service.start();
        yield* Deferred.succeed(fixture.activation, undefined);
        expect(yield* Queue.take(asked)).toBe("Earlier run.");

        lastMessages.thread = "Later run.";
        yield* Ref.set(fixture.snapshots, makeSnapshot([runOf("later", Date.parse(NOW) - 30_000)]));
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(asked)).toBe("Later run.");
        yield* Deferred.fail(answers["Later run."], failure);
        yield* Effect.yieldNow;
        yield* Deferred.fail(answers["Earlier run."], failure);

        yield* TestClock.adjust("2 minutes");
        yield* service.drain;
        expect(yield* Ref.get(fixture.judgedMessages)).toEqual(["Earlier run.", "Later run."]);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "keeps a finished thread whose linked pull request opens during the branch lookup",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW) - 120_000);
        const lookupStarted = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();
        const openLink = persistedLink("open", DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"));
        const closedLink = {
          ...openLink,
          snapshot: {
            ...openLink.snapshot!,
            state: "closed" as const,
            closedAt: "2026-08-02T00:00:00.000Z",
          },
        };
        const finished = makeThread("finished", {
          status: "completed",
          branch: "other",
          pullRequests: [closedLink],
          latestRunId: RunId.make("run:finished"),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([finished]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
            sidebarAutoSettleOnCompletion: true,
          },
          lastMessages: { finished: "Done." },
          pullRequestSummary: (ref) =>
            Effect.succeed(makePullRequestSummary({ ...ref, state: "closed" })),
          branchPullRequest: () =>
            Deferred.succeed(lookupStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLookup)),
              Effect.as(null),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* service.start();
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* Deferred.await(lookupStarted);
          // A sync changes the link and leaves the thread's updatedAt as it was.
          yield* Ref.set(
            fixture.snapshots,
            makeSnapshot([{ ...finished, pullRequests: [openLink] }]),
          );
          yield* Deferred.succeed(releaseLookup, undefined);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([]);

          // Closed again: the same answer settles it, and the dispatch repeats the check.
          yield* Ref.set(fixture.snapshots, makeSnapshot([finished]));
          yield* TestClock.adjust("1 minute");
          yield* service.drain;
          expect((yield* Ref.get(fixture.commands))[0]).toMatchObject({
            requireFinishedPullRequests: true,
            requireNoActivePlan: true,
          });
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  const closedLink = persistedLink("open", DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"));
  const staleClosedLinks = {
    pullRequests: [
      {
        ...closedLink,
        snapshot: {
          ...closedLink.snapshot!,
          state: "closed" as const,
          closedAt: "2026-08-02T00:00:00.000Z",
        },
      },
    ],
  };
  it.effect.each<{ name: string; links: Partial<SettlementShell>; host: "open" | "unreadable" }>([
    {
      name: "reopened, on another branch",
      links: { ...staleClosedLinks, branch: "other" },
      host: "open",
    },
    { name: "reopened, without a thread branch", links: staleClosedLinks, host: "open" },
    { name: "unreadable", links: staleClosedLinks, host: "unreadable" },
    {
      name: "reopened behind a cached legacy reference",
      links: {
        linkedPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      },
      host: "open",
    },
  ])("keeps a finished thread whose closed pull request is $name", ({ links, host }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const hostState = yield* Ref.make<"open" | "closed" | "unreadable">(host);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("finished", {
            status: "completed",
            latestRunId: RunId.make("run:finished"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
            ...links,
          }),
        ]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: true,
        },
        lastMessages: { finished: "Done." },
        // Only a read past the cache reaches the host; the cache still says closed. So does the
        // pull request with this path and number on another host, which a read without a host gets.
        pullRequestSummary: (ref, readOptions) =>
          Effect.gen(function* () {
            const state =
              readOptions?.bypassCache === true && ref.host === "example.test"
                ? yield* Ref.get(hostState)
                : "closed";
            return state === "unreadable"
              ? yield* new PullRequestOperationError({ operation: "summary", detail: "offline" })
              : makePullRequestSummary({ ...ref, state });
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.judgedMessages)).toEqual(["Done."]);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);

        yield* Ref.set(hostState, "closed");
        yield* TestClock.adjust("6 minutes");
        yield* service.drain;
        expect((yield* Ref.get(fixture.commands))[0]?.threadId).toBe("finished");
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { otherHost: "other.test", route: "pull" },
    { otherHost: "example.test:8443", route: "pull" },
    { otherHost: "example.test:8443", route: "-/merge_requests" },
  ])(
    "keeps a finished thread apart from the same $route path on $otherHost",
    ({ otherHost, route }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW) - 120_000);
        const finishedOn = (id: string, host: string) =>
          makeThread(id, {
            status: "completed",
            latestRunId: RunId.make(`run:${id}`),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: `https://${host}/owner/repository/${route}/42`,
            },
          });
        const open = finishedOn("open", otherHost);
        const closed = finishedOn("closed", "example.test");
        const outcomes = yield* Queue.unbounded<"read" | "settled">();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([open, closed]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: true,
            sidebarAutoSettleOnCompletion: true,
          },
          lastMessages: { open: "Done.", closed: "Done." },
          mergeUrl: `https://example.test/owner/repository/${route}/42`,
          // Like the real lookup, a read without a host gets whichever host matches first.
          pullRequestSummary: (ref) =>
            ref.host === otherHost
              ? Queue.offer(outcomes, "read").pipe(
                  Effect.as(makePullRequestSummary({ ...ref, state: "open" })),
                )
              : Effect.succeed(makePullRequestSummary({ ...ref, state: "closed" })),
          onDispatch: (command) =>
            command.threadId === open.id ? Queue.offer(outcomes, "settled") : Effect.void,
        });
        const settledThreads = Ref.get(fixture.commands).pipe(
          Effect.map((commands) => [...new Set(commands.map((command) => command.threadId))]),
        );
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* settledThreads).toEqual([closed.id]);

          // The other host's merge is no answer about this one: it is read again instead.
          yield* Queue.clear(outcomes);
          yield* fixture.publishMerge;
          expect(yield* Queue.take(outcomes)).toBe("read");
          yield* service.drain;
          expect(yield* settledThreads).toEqual([closed.id]);
          expect(new Set((yield* Ref.get(fixture.summaryCalls)).map((call) => call.host))).toEqual(
            new Set([otherHost, "example.test"]),
          );
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each([
    { mergeHost: "example.test:8443", reported: "example.test", mergedOn: "example.test:8443" },
    // A project known by hostname alone can have merged on either server.
    { mergeHost: "example.test", reported: "example.test:8443", mergedOn: "example.test" },
    { mergeHost: "example.test", reported: "example.test:8443", mergedOn: "example.test:8443" },
  ])(
    "a merge sent to $mergeHost and reported on $reported settles by a read of $mergedOn",
    ({ mergeHost, reported, mergedOn }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const linkedOn = (host: string) =>
          makeThread(host, {
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: `https://${host}/owner/repository/pull/42`,
            },
          });
        const outcomes = yield* Queue.unbounded<string>();
        const merged = yield* Ref.make(false);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([linkedOn("example.test"), linkedOn("example.test:8443")]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          mergeHost,
          mergeUrl: `https://${reported}/owner/repository/pull/42`,
          pullRequestSummary: (ref) =>
            Queue.offer(outcomes, `read ${ref.host}`).pipe(
              Effect.andThen(Ref.get(merged)),
              Effect.map((isMerged) =>
                isMerged && ref.host === mergedOn
                  ? { ...makePullRequestSummary({ ...ref, state: "merged" }), mergedAt: NOW }
                  : makePullRequestSummary({ ...ref, state: "open" }),
              ),
            ),
          onDispatch: (command) => Queue.offer(outcomes, `settled ${command.threadId}`),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Queue.clear(outcomes);
          yield* Ref.set(merged, true);
          yield* fixture.publishMerge;
          expect((yield* Queue.takeN(outcomes, 3)).toSorted()).toEqual([
            "read example.test",
            "read example.test:8443",
            `settled ${mergedOn}`,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each([
    { linked: "https://example.test:8443", answeredBy: "https://example.test:8443", settles: true },
    { linked: "https://example.test:8443", answeredBy: "https://example.test", settles: false },
    { linked: "https://example.test:8443", answeredBy: "https://alias.test:8443", settles: true },
    { linked: "https://example.test:8443", answeredBy: "https://alias.test", settles: false },
    { linked: "https://example.test", answeredBy: "https://example.test:8443", settles: false },
    { linked: "https://example.test", answeredBy: "https://alias.test", settles: true },
    { linked: "https://example.test", answeredBy: "https://alias.test:8443", settles: false },
    { linked: "https://example.test", answeredBy: "an unreadable address", settles: false },
    // Neither URL spells its port, but plain HTTP is port 80 and HTTPS is 443.
    { linked: "http://example.test", answeredBy: "https://example.test", settles: false },
    { linked: "https://example.test", answeredBy: "http://example.test", settles: false },
    { linked: "http://example.test", answeredBy: "http://alias.test", settles: true },
    { linked: "http://example.test", answeredBy: "http://example.test:80", settles: true },
    // A public host is one server, which sends plain HTTP on to HTTPS.
    { linked: "http://gitlab.com", answeredBy: "https://gitlab.com", settles: true },
  ])(
    "a project known by hostname alone answers for $linked as $answeredBy",
    ({ linked, answeredBy, settles }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const path = "owner/repository/-/merge_requests/42";
        const { hostname } = new URL(linked);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("ported", {
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 42,
                url: `${linked}/${path}`,
              },
            }),
          ]),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          pullRequestSummary: (ref) =>
            ref.host === hostname
              ? Effect.succeed({
                  ...makePullRequestSummary({ ...ref, state: "merged" }),
                  url: `${answeredBy}/${path}`,
                  mergedAt: NOW,
                })
              : Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" })),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect((yield* Ref.get(fixture.summaryCalls)).at(-1)?.host).toBe(hostname);
          expect((yield* Ref.get(fixture.commands)).length).toBe(settles ? 1 : 0);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("settles only runs that finish after completion settlement is turned on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW) - 120_000);
      const finishedAt = (id: string, completedAtMs: number) =>
        makeThread(id, {
          status: "completed",
          latestRunId: RunId.make(`run:${id}`),
          latestRunCompletedAt: DateTime.makeUnsafe(completedAtMs),
        });
      const earlier = finishedAt("earlier", Date.parse(NOW) - 60_000);
      const projectId = ProjectId.make("project-off");
      const later = finishedAt("later", Date.parse(NOW) + 30_000);
      const whileProjectOff = { ...later, id: ThreadId.make("while-project-off"), projectId };
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([earlier]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          sidebarAutoSettleOnCompletion: false,
          projectSettingsOverrides: { [projectId]: { sidebarAutoSettleOnCompletion: false } },
        },
        lastMessages: { earlier: "Done.", "while-project-off": "Done.", later: "Done." },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* TestClock.setTime(Date.parse(NOW));
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        yield* fixture.updateSettings({ sidebarAutoSettleOnCompletion: true });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([]);

        yield* Ref.set(fixture.snapshots, makeSnapshot([earlier, later, whileProjectOff]));
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          later.id,
        ]);
        // Dropping the project's own "off" turns the rule on there, but not for what it held back.
        yield* fixture.updateSettings({ projectSettingsOverrides: { [projectId]: null } });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        expect(
          (yield* Ref.get(fixture.commands)).some(
            (command) => command.threadId === whileProjectOff.id,
          ),
        ).toBe(false);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { name: "off", patches: [{ sidebarAutoSettleOnCompletion: false }] },
    {
      name: "off for the project",
      patches: [
        { projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleOnCompletion: false } } },
      ],
    },
    {
      name: "off and on again",
      patches: [{ sidebarAutoSettleOnCompletion: false }, { sidebarAutoSettleOnCompletion: true }],
    },
  ] satisfies ReadonlyArray<{ name: string; patches: ReadonlyArray<ServerSettingsPatch> }>)(
    "keeps a finished thread when its rule is switched $name during the branch lookup",
    ({ patches }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW) - 120_000);
        const lookupStarted = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();
        const finished = makeThread("finished", {
          status: "completed",
          branch: "none",
          latestRunId: RunId.make("run:finished"),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:59:00.000Z"),
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([finished]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
            sidebarAutoSettleOnCompletion: true,
          },
          lastMessages: { finished: "Done." },
          branchPullRequest: (_input, lookupOptions) =>
            lookupOptions?.refresh === true
              ? Deferred.succeed(lookupStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseLookup)),
                  Effect.as(null),
                )
              : Effect.succeed(null),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* service.start();
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* Deferred.await(lookupStarted);
          yield* TestClock.setTime(Date.parse(NOW));
          for (const patch of patches) yield* fixture.updateSettings(patch);
          yield* Deferred.succeed(releaseLookup, undefined);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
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

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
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
            branchPullRequest: {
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
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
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
  it.effect.each(["re-engaged"] as const)(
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
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs the settle script in the thread's own worktree", () =>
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
