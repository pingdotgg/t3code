import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  SourceControlProviderKind,
  ThreadId,
  ThreadWorkspaceRevision,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Previews from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as Tasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Cleanup from "./ResourceCleanupService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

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

const decodeWorkspace = Schema.decodeUnknownEffect(ThreadWorkspaceRevision);

const stubAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("unused"),
};

const makeRealSettlementEnv = Effect.fn("makeRealSettlementEnv")(function* (options: {
  readonly name: string;
  readonly settings?: Partial<ServerSettingsValue>;
  readonly fileExists?: (targetPath: string) => boolean;
  readonly runSetupScript?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
}) {
  const activation = yield* Deferred.make<void>();
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Queue.unbounded<{
    readonly threadId: ThreadId | undefined;
    readonly options: { readonly delegatedOnly?: boolean } | undefined;
  }>();
  const dispatchedAutoSettles: Array<ThreadId> = [];
  const settings: Partial<ServerSettingsValue> = {
    sidebarAutoSettleOnMerge: false,
    sidebarAutoSettleAfterDays: null,
    ...options.settings,
  };

  const layerDb = SqlitePersistence.layerMemory;
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerServerSettings = ServerSettings.layerTest(settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: options.name },
    ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getSettlementCandidates: (tid, readOptions) =>
          store
            .getSettlementCandidates(tid, readOptions)
            .pipe(
              Effect.tap(() =>
                Queue.offer(candidateReads, { threadId: tid, options: readOptions }),
              ),
            ),
        getShellSnapshot: (readOptions) =>
          store
            .getShellSnapshot(readOptions)
            .pipe(Effect.tap((snap) => Queue.offer(snapshotReads, snap.threads.length))),
      }),
      settings,
    },
  );
  const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDb));
  const layerPending = PendingSettleScripts.layer.pipe(Layer.provide(layerDb));
  const layerExternal = Layer.mergeAll(
    layerServerSettings,
    ServerConfig.layerTest("/test", { prefix: "t3-settlement-" }).pipe(Layer.provide(layerNode)),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    FileSystem.layerNoop({
      exists: (targetPath) => Effect.sync(() => options.fileExists?.(targetPath) ?? false),
    }),
    Path.layer,
    Layer.succeed(Previews.PreviewManager, {
      stopForThread: () => Effect.void,
    } as unknown as Previews.PreviewManager["Service"]),
    Layer.succeed(Tasks.ScheduledTaskService, {
      list: () => Effect.succeed([]),
      cancel: () => Effect.void,
    } as unknown as Tasks.ScheduledTaskService["Service"]),
    Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())).pipe(
      Layer.provide(Layer.mergeAll(layerNode, layerServerSettings)),
    ),
    Layer.effect(
      PortScanner.PortDiscovery,
      Effect.map(PortScanner.PortDiscovery, (scanner) => ({
        ...scanner,
        scan: () => Effect.succeed([]),
      })),
    ).pipe(Layer.provide(PortScanner.layerTest)),
    Layer.succeed(TerminalManager.TerminalManager, {
      closeOnSettle: () => Effect.void,
      hasActiveSubprocess: () => Effect.succeed(false),
      listMetadata: Effect.succeed([]),
      subscribeMetadata: ((listener: (event: unknown) => Effect.Effect<void>) =>
        listener({ type: "snapshot", terminals: [] }).pipe(
          Effect.as(() => {}),
        )) as unknown as TerminalManager.TerminalManager["Service"]["subscribeMetadata"],
    } as unknown as TerminalManager.TerminalManager["Service"]),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: options.runSetupScript ?? (() => Effect.succeed({ status: "no-script" })),
    }),
    Layer.succeed(GitManager.GitManager, {
      branchPullRequest: () => Effect.succeed(null),
      invalidateStatus: () => Effect.void,
    } as unknown as GitManager.GitManager["Service"]),
    Layer.succeed(PullRequestService.PullRequestService, {
      summary: () => Effect.die("unused"),
      subscribeMerges: Effect.succeed(Stream.empty),
      subscribeRefreshes: Stream.empty,
    } as unknown as PullRequestService.PullRequestService["Service"]),
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: () =>
        Effect.succeed({
          canonicalKey: "example.test/owner/repository",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://example.test/owner/repository.git",
          },
          provider: SourceControlProviderKind.make("github"),
        }),
    }),
  );
  const layerObservedCore = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.map(Orchestrator.OrchestratorV2, (real) => ({
      ...real,
      dispatch: (command) => {
        if (command.type === "thread.auto-settle") {
          dispatchedAutoSettles.push(command.threadId);
        }
        return real.dispatch(command);
      },
    })),
  ).pipe(Layer.provideMerge(layerCore));
  const layerCleanup = Cleanup.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerObservedCore, layerExternal, layerProjects, layerPending).pipe(
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerTest = Layer.mergeAll(
    layerObservedCore,
    layerProjects,
    layerPending,
    layerCleanup,
    layerExternal,
  ).pipe(Layer.provideMerge(layerNode));

  return { layer: layerTest, activation, snapshotReads, candidateReads, dispatchedAutoSettles };
});

it.effect(
  "clears held settle scripts once covered and preserves unwritten multi-repo targets across holds",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-1");
        const frontendPath = "/worktrees/multi-frontend";
        const backendPath = "/worktrees/multi-backend";
        const retryFrontendPath = "/worktrees/retry-frontend";
        const retryBackendPath = "/worktrees/retry-backend";
        const existingPaths = new Set([
          frontendPath,
          backendPath,
          retryFrontendPath,
          retryBackendPath,
        ]);
        const makeWorkspace = (revisionId: string, primaryPath: string, secondaryPath: string) =>
          decodeWorkspace({
            id: revisionId,
            projectId,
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

        const scriptRuns =
          yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();
        let retryFrontendAttempts = 0;
        let frontendExistsChecks = 0;

        const {
          layer: layerTest,
          activation,
          snapshotReads,
        } = yield* makeRealSettlementEnv({
          name: "settlement-multi-repo",
          fileExists: (targetPath) => {
            if (targetPath === frontendPath) frontendExistsChecks += 1;
            return existingPaths.has(targetPath);
          },
          runSetupScript: (input) =>
            Queue.offer(scriptRuns, input).pipe(
              Effect.map(() => {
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
            ),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectStore = yield* ProjectStore.ProjectStoreV2;
          const pending = yield* PendingSettleScripts.PendingSettleScripts;

          yield* projectStore.apply({
            sequence: 1,
            eventId: EventId.make("event:project:create"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: "2026-06-10T12:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Project",
              workspaceRoot: "/workspace/project",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-06-10T12:00:00.000Z",
              updatedAt: "2026-06-10T12:00:00.000Z",
            },
          });

          const createThread = (
            id: string,
            worktreePath: string,
            workspace?: ThreadWorkspaceRevision,
          ) =>
            Effect.gen(function* () {
              const threadId = ThreadId.make(id);
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${id}`),
                threadId,
                projectId,
                title: id,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                createdBy: "user",
                creationSource: "web",
              });
              if (workspace !== undefined) {
                const current = (yield* orchestrator.getThreadProjection(threadId)).thread;
                yield* eventSink.write({
                  events: [
                    {
                      type: "thread.metadata-updated",
                      id: EventId.make(`bind-workspace:${id}`),
                      threadId,
                      occurredAt: DateTime.makeUnsafe(NOW_MS),
                      payload: { ...current, workspace },
                    },
                  ],
                });
              }
            });

          const settleThread = (id: string, eventId: string) =>
            Effect.gen(function* () {
              const threadId = ThreadId.make(id);
              const current = (yield* orchestrator.getThreadProjection(threadId)).thread;
              const settledAt = DateTime.makeUnsafe(NOW_MS);
              yield* eventSink.write({
                events: [
                  {
                    type: "thread.settled",
                    id: EventId.make(eventId),
                    threadId,
                    occurredAt: settledAt,
                    payload: {
                      ...current,
                      settledOverride: "settled",
                      settledAt,
                      updatedAt: settledAt,
                    },
                  },
                ],
              });
            });

          const multiWorkspace = yield* makeWorkspace(
            "multi-hold-revision",
            frontendPath,
            backendPath,
          );
          const unwrittenWorkspace = yield* makeWorkspace(
            "multi-unwritten-revision",
            retryFrontendPath,
            retryBackendPath,
          );

          yield* createThread("held-peer", frontendPath);
          yield* createThread("multi-owner", frontendPath, multiWorkspace);
          yield* createThread("secondary-holder", backendPath);
          yield* createThread("multi-unwritten", retryFrontendPath, unwrittenWorkspace);
          yield* createThread("retry-secondary-holder", retryBackendPath);

          const service = yield* ThreadSettlementService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          // Let startup fibers subscribe to orchestrator.streamDomainEvents before emitting events.
          yield* Effect.yieldNow;
          yield* service.drain;

          // heldPeer settles while multiOwner is still open in frontendPath -> held.
          yield* settleThread("held-peer", "event:held-peer:settled");
          yield* Queue.take(snapshotReads);
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.isTrue(pending.has(ThreadId.make("held-peer")));

          // multiOwner settles: frontendPath runs & immediately covers heldPeer even though backendPath is held.
          yield* settleThread("multi-owner", "event:multi-owner:settled");
          const firstFrontend = yield* Queue.take(scriptRuns);
          assert.strictEqual(firstFrontend.threadId, ThreadId.make("multi-owner"));
          assert.strictEqual(firstFrontend.worktreePath, frontendPath);
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.isTrue(pending.has(ThreadId.make("multi-owner")));
          assert.isFalse(pending.has(ThreadId.make("held-peer")));

          // Subsequent metadata-updated must not resurrect covered heldPeer.
          const checksBefore = frontendExistsChecks;
          const currentMulti = (yield* orchestrator.getThreadProjection(
            ThreadId.make("multi-owner"),
          )).thread;
          const metaAt = DateTime.makeUnsafe(NOW_MS + 1_000);
          yield* eventSink.write({
            events: [
              {
                type: "thread.metadata-updated",
                id: EventId.make("event:meta:after-cover"),
                threadId: currentMulti.id,
                occurredAt: metaAt,
                payload: { ...currentMulti, title: "renamed", updatedAt: metaAt },
              } satisfies OrchestrationV2DomainEvent,
            ],
          });
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.strictEqual(frontendExistsChecks, checksBefore);

          // secondaryHolder settles -> backendPath runs (frontendPath is not re-run).
          yield* settleThread("secondary-holder", "event:secondary-holder:settled");
          const backendRun = yield* Queue.take(scriptRuns);
          assert.strictEqual(backendRun.worktreePath, backendPath);
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.isFalse(pending.has(ThreadId.make("multi-owner")));

          // unwrittenMulti fails commandWritten on retryFrontendPath and is held on retryBackendPath;
          // retrying after retrySecondaryHolder settles must re-run retryFrontendPath and run retryBackendPath.
          yield* settleThread("multi-unwritten", "event:multi-unwritten:settled");
          const failedPrimary = yield* Queue.take(scriptRuns);
          assert.strictEqual(failedPrimary.threadId, ThreadId.make("multi-unwritten"));
          assert.strictEqual(failedPrimary.worktreePath, retryFrontendPath);
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.isTrue(pending.has(ThreadId.make("multi-unwritten")));

          yield* settleThread("retry-secondary-holder", "event:retry-secondary-holder:settled");
          const retriedRuns = [yield* Queue.take(scriptRuns), yield* Queue.take(scriptRuns)];
          assert.deepStrictEqual(retriedRuns.map((run) => run.worktreePath).toSorted(), [
            retryBackendPath,
            retryFrontendPath,
          ]);
          yield* Effect.yieldNow;
          yield* service.drain;
          assert.isFalse(pending.has(ThreadId.make("multi-unwritten")));
        }).pipe(Effect.provide(layerTest));
      }),
    ),
);

function seedUsageLimitChild(input: {
  readonly id: string;
  readonly parentId: string;
  readonly now: DateTime.Utc;
  readonly resetAt: string;
  readonly armed: boolean;
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projectId = ProjectId.make("project-1");
    const parentId = ThreadId.make(input.parentId);
    const childId = ThreadId.make(input.id);
    const runId = RunId.make(`run:${input.id}`);
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const makeAppThread = (
      id: ThreadId,
      lineage: OrchestrationV2AppThread["lineage"],
      limitRecovery?: OrchestrationV2AppThread["limitRecovery"],
    ): OrchestrationV2AppThread => ({
      id,
      projectId,
      title: id,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage,
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(limitRecovery !== undefined ? { limitRecovery } : {}),
    });
    const parent = makeAppThread(parentId, {
      rootThreadId: parentId,
      parentThreadId: null,
      relationshipToParent: null,
    });
    const child = makeAppThread(
      childId,
      {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      input.armed
        ? {
            runId,
            resetAt: input.resetAt,
            autoResume: true,
            snooze: false,
          }
        : undefined,
    );
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: childId,
      ordinal: 1,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${input.id}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: input.now,
      startedAt: input.now,
      completedAt: input.now,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* eventSink.write({
      events: [
        {
          type: "thread.created",
          id: EventId.make(`created:${parentId}`),
          threadId: parentId,
          occurredAt: input.now,
          payload: parent,
        },
        {
          type: "thread.created",
          id: EventId.make(`created:${childId}`),
          threadId: childId,
          occurredAt: input.now,
          payload: child,
        },
        {
          type: "run.created",
          id: EventId.make(`created:${runId}`),
          threadId: childId,
          occurredAt: input.now,
          payload: run,
        },
        {
          type: "turn-item.updated",
          id: EventId.make(`error:${runId}`),
          threadId: childId,
          occurredAt: input.now,
          payload: {
            id: TurnItemId.make(`error:${runId}`),
            type: "error",
            threadId: childId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              code: "usageLimitExceeded",
              retryable: null,
              resetAt: input.resetAt,
            },
          },
        },
      ],
    });
    return { parentId, childId, runId };
  });
}

it.effect("skips auto-settling a failed delegated child armed for usage-limit auto-resume", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nowIso = "2026-08-28T12:00:00.000Z";
      const nowUtc = DateTime.makeUnsafe(nowIso);
      yield* TestClock.setTime(Date.parse(nowIso));
      const {
        layer: layerTest,
        activation,
        candidateReads,
        dispatchedAutoSettles,
      } = yield* makeRealSettlementEnv({
        name: "settlement-armed-usage-limit",
        settings: { autoResumeLimitedThreads: false },
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { childId } = yield* seedUsageLimitChild({
          id: "armed-limit-child",
          parentId: "armed-limit-parent",
          now: nowUtc,
          resetAt: "2026-08-29T12:00:00.000Z",
          armed: true,
        });
        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);
        yield* Queue.take(candidateReads);
        yield* service.drain;
        assert.deepStrictEqual(dispatchedAutoSettles, []);
        assert.isNull((yield* orchestrator.getThreadProjection(childId)).thread.settledOverride);
      }).pipe(Effect.provide(layerTest));
    }),
  ),
);

it.effect(
  "skips auto-settling an unarmed usage-limit failed delegated child when auto-resume applies unless stopped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nowIso = "2026-08-28T12:00:00.000Z";
        const nowUtc = DateTime.makeUnsafe(nowIso);
        yield* TestClock.setTime(Date.parse(nowIso));
        const {
          layer: layerTest,
          activation,
          candidateReads,
          dispatchedAutoSettles,
        } = yield* makeRealSettlementEnv({
          name: "settlement-unarmed-usage-limit",
          settings: { autoResumeLimitedThreads: true },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const { childId, runId } = yield* seedUsageLimitChild({
            id: "unarmed-limit-child",
            parentId: "unarmed-limit-parent",
            now: nowUtc,
            resetAt: "2026-08-29T12:00:00.000Z",
            armed: false,
          });
          const markerId = ThreadId.make("unarmed-limit-marker");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:marker"),
            threadId: markerId,
            projectId: ProjectId.make("project-1"),
            title: "marker",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          const service = yield* ThreadSettlementService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(candidateReads);
          yield* service.drain;
          assert.deepStrictEqual(dispatchedAutoSettles, []);
          assert.isNull((yield* orchestrator.getThreadProjection(childId)).thread.settledOverride);

          yield* eventSink.write({
            events: [
              {
                type: "turn-item.updated",
                id: EventId.make(`interrupt:${runId}`),
                threadId: childId,
                occurredAt: nowUtc,
                payload: {
                  id: TurnItemId.make(`interrupt:${runId}`),
                  type: "run_interrupt_request",
                  threadId: childId,
                  runId,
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
              },
            ],
          });
          const settledFiber = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter((event) => event.type === "thread.settled" && event.threadId === childId),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          const markerThread = (yield* orchestrator.getThreadProjection(markerId)).thread;
          yield* eventSink.write({
            events: [
              {
                type: "thread.settled",
                id: EventId.make("event:marker:settled"),
                threadId: markerId,
                occurredAt: nowUtc,
                payload: {
                  ...markerThread,
                  settledOverride: "settled",
                  settledAt: nowUtc,
                  updatedAt: nowUtc,
                },
              },
            ],
          });
          yield* Fiber.join(settledFiber);
          yield* service.drain;
          assert.deepStrictEqual(dispatchedAutoSettles, [childId]);
          assert.equal(
            (yield* orchestrator.getThreadProjection(childId)).thread.settledOverride,
            "settled",
          );
        }).pipe(Effect.provide(layerTest));
      }),
    ),
);

it.effect("passes delegatedOnly on full sweeps only when automatic settlement is disabled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nowIso = "2026-08-28T12:00:00.000Z";
      const nowUtc = DateTime.makeUnsafe(nowIso);
      yield* TestClock.setTime(Date.parse(nowIso));
      const {
        layer: layerTest,
        activation,
        candidateReads,
        dispatchedAutoSettles,
      } = yield* makeRealSettlementEnv({
        name: "settlement-delegated-only",
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const projectId = ProjectId.make("project-1");
        const normalId = ThreadId.make("delegated-only-normal");
        const delegatedId = ThreadId.make("delegated-only-remote");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        const makeThread = (
          id: ThreadId,
          delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"],
        ): OrchestrationV2AppThread => ({
          id,
          projectId,
          title: id,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: nowUtc,
          updatedAt: nowUtc,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
          ...(delegatedFrom !== undefined ? { delegatedFrom } : {}),
        });
        yield* eventSink.write({
          events: [
            {
              type: "thread.created",
              id: EventId.make(`created:${normalId}`),
              threadId: normalId,
              occurredAt: nowUtc,
              payload: makeThread(normalId),
            },
            {
              type: "thread.created",
              id: EventId.make(`created:${delegatedId}`),
              threadId: delegatedId,
              occurredAt: nowUtc,
              payload: makeThread(delegatedId, {
                environmentId: EnvironmentId.make("env:remote"),
                threadId: ThreadId.make("thread:remote"),
                title: "Remote task",
              }),
            },
          ],
        });

        const service = yield* ThreadSettlementService.make;
        yield* service.start();
        yield* Deferred.succeed(activation, undefined);

        assert.deepStrictEqual(yield* Queue.take(candidateReads), {
          threadId: undefined,
          options: { delegatedOnly: true },
        });
        yield* service.drain;
        assert.deepStrictEqual(dispatchedAutoSettles, [delegatedId]);
        assert.equal(
          (yield* orchestrator.getThreadProjection(delegatedId)).thread.settledOverride,
          "settled",
        );
        assert.isNull((yield* orchestrator.getThreadProjection(normalId)).thread.settledOverride);
        // Settling delegatedId emits thread.settled, which triggers one follow-up full sweep.
        assert.deepStrictEqual(yield* Queue.take(candidateReads), {
          threadId: undefined,
          options: { delegatedOnly: true },
        });
        yield* service.drain;

        const runId = RunId.make("run:delegated-only-normal");
        yield* eventSink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make(`updated:${runId}`),
              threadId: normalId,
              occurredAt: nowUtc,
              payload: {
                id: runId,
                threadId: normalId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message:${runId}`),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: nowUtc,
                startedAt: nowUtc,
                completedAt: nowUtc,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        assert.deepStrictEqual(yield* Queue.take(candidateReads), {
          threadId: normalId,
          options: undefined,
        });
        yield* service.drain;

        yield* settingsService.updateSettings({ sidebarAutoSettleAfterDays: 7 });
        assert.deepStrictEqual(yield* Queue.take(candidateReads), {
          threadId: undefined,
          options: undefined,
        });
        yield* service.drain;
      }).pipe(Effect.provide(layerTest));
    }),
  ),
);

it.effect(
  "unsettles a settled thread on a scheduled-task run, re-settles if quiet, and keeps it active when it replies",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nowIso = "2026-08-28T12:00:00.000Z";
        yield* TestClock.setTime(Date.parse(nowIso));
        const {
          layer: layerTest,
          activation,
          candidateReads,
          dispatchedAutoSettles,
        } = yield* makeRealSettlementEnv({
          name: "settlement-scheduled-task-quiet-vs-reply",
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectId = ProjectId.make("project-1");
          const threadId = ThreadId.make("scheduled-settled-thread");
          const taskId = ScheduledTaskId.make("scheduled-task:settled-loop");
          const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:scheduled-settled"),
            threadId,
            projectId,
            title: "Scheduled settled thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("settle:scheduled-settled"),
            threadId,
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
            "settled",
          );

          const service = yield* ThreadSettlementService.make;
          yield* service.start();
          yield* Deferred.succeed(activation, undefined);
          yield* Queue.take(candidateReads);
          yield* service.drain;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch:scheduled-quiet"),
            threadId,
            messageId: MessageId.make("message:scheduled-quiet"),
            text: "Check for issues",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: taskId,
          });
          const afterQuietDispatch = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterQuietDispatch.thread.settledOverride);
          const quietRun = afterQuietDispatch.runs[0]!;
          assert.deepStrictEqual(yield* Queue.take(candidateReads), {
            threadId,
            options: undefined,
          });
          yield* service.drain;

          const reSettledFiber = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "thread.settled" && event.threadId === threadId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          const quietDoneAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                type: "run.updated",
                id: EventId.make("completed:scheduled-quiet"),
                threadId,
                occurredAt: quietDoneAt,
                payload: {
                  ...quietRun,
                  status: "completed",
                  startedAt: quietDoneAt,
                  completedAt: quietDoneAt,
                },
              },
            ],
          });
          assert.deepStrictEqual(yield* Queue.take(candidateReads), {
            threadId,
            options: undefined,
          });
          yield* Fiber.join(reSettledFiber);
          // Settling emits thread.settled, which triggers one follow-up full sweep.
          assert.deepStrictEqual(yield* Queue.take(candidateReads), {
            threadId: undefined,
            options: { delegatedOnly: true },
          });
          yield* service.drain;
          assert.deepStrictEqual(dispatchedAutoSettles, [threadId]);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride,
            "settled",
          );

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch:scheduled-reply"),
            threadId,
            messageId: MessageId.make("message:scheduled-reply"),
            text: "Check for issues",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: taskId,
          });
          const afterReplyDispatch = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterReplyDispatch.thread.settledOverride);
          const replyRun = afterReplyDispatch.runs.find((run) => run.ordinal === 2)!;
          assert.deepStrictEqual(yield* Queue.take(candidateReads), {
            threadId,
            options: undefined,
          });
          yield* service.drain;

          const replyDoneAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                type: "message.updated",
                id: EventId.make("assistant:scheduled-reply"),
                threadId,
                occurredAt: replyDoneAt,
                payload: {
                  id: MessageId.make("message:scheduled-reply-assistant"),
                  threadId,
                  runId: replyRun.id,
                  nodeId: null,
                  role: "assistant",
                  text: "Found 2 failing checks.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: replyDoneAt,
                  updatedAt: replyDoneAt,
                },
              },
              {
                type: "run.updated",
                id: EventId.make("completed:scheduled-reply"),
                threadId,
                occurredAt: replyDoneAt,
                payload: {
                  ...replyRun,
                  status: "completed",
                  startedAt: replyDoneAt,
                  completedAt: replyDoneAt,
                },
              },
            ],
          });
          assert.deepStrictEqual(yield* Queue.take(candidateReads), {
            threadId,
            options: undefined,
          });
          yield* service.drain;
          assert.deepStrictEqual(dispatchedAutoSettles, [threadId]);
          assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride);
        }).pipe(Effect.provide(layerTest));
      }),
    ),
);
