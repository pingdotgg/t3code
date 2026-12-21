import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  backgroundTasksForBanner,
  delegatedThreads,
  coordinatorAttachTitleUpdate,
  coordinatorRowRuntime,
  coordinatorTerminalWorktreeLabel,
  buildCoordinatorThreadTitle,
  classifyWorkerKanbanColumn,
  deriveProjectWorkerCards,
  formatWatchdogSilentMinutes,
  groupWorkerCardsByColumn,
  isCoordinatorProviderEntry,
  isHardReadOnlyCoordinatorProvider,
  isServerEligibleCoordinatorThread,
  resolveCoordinatorBindingForEntry,
  resolveCoordinatorHubRouteForThread,
  resolveCoordinatorLibraryFilePreviewTarget,
  resolveCoordinatorProviderCandidate,
  resolveCoordinatorShellTarget,
  resolveCoordinatorTerminalCapability,
  resolveCoordinatorThreadStatusDot,
  resolveCoordinatorThreadsStatusDot,
  resolveDelegatedCoordinatorDestination,
  resolveProjectCoordinatorThread,
  resolveShellWatchdogAlert,
  selectAttachableCoordinatorRootThreads,
  sidebarCoordinators,
  stripCoordinatorTitlePrefix,
} from "./coordinatorHub.logic";
import {
  clearCoordinatorDrillInHistoryState,
  coordinatorDrillInFallbackMode,
  coordinatorRightPaneModeKey,
  hasCoordinatorDrillIn,
  isCoordinatorDrillInMode,
  nextCoordinatorRightPaneHistoryState,
  parseCoordinatorRightPaneMode,
  serializeCoordinatorRightPaneMode,
  shouldPushCoordinatorRightPaneMode,
  validateCoordinatorHubSearch,
  type CoordinatorDrillInHistoryState,
  type CoordinatorRightPaneMode,
} from "./coordinatorNavigation";

const ENV = EnvironmentId.make("env-local");
const PROJ = ProjectId.make("proj-1");

function makeShell(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id"> & { id: string },
): EnvironmentThreadShell {
  const { id: rawId, ...rest } = overrides;
  const id = ThreadId.make(rawId);
  return {
    environmentId: ENV,
    id,
    projectId: PROJ,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: null,
    source: {
      latestVisibleMessage: null,
    } as unknown as EnvironmentThreadShell["source"],
    ...rest,
  };
}

describe("sidebar coordinators", () => {
  const group = {
    projectKey: "demo",
    archived: false,
    memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
  };
  it("keeps workers and ordinary rows, and surfaces older coordinator requests beside the latest lead", () => {
    const old = makeShell({ id: "lead", title: "Custom", hasPendingApprovals: true });
    const latest = makeShell({
      id: "new",
      title: "[Coordinator] Demo",
      updatedAt: "2026-12-12T11:00:00.000Z",
    });
    const child = makeShell({
      id: "child",
      title: latest.title,
      lineage: {
        parentThreadId: old.id,
        rootThreadId: old.id,
        relationshipToParent: "subagent",
      },
    });
    const ordinary = makeShell({ id: "normal" });
    const result = sidebarCoordinators(
      [group],
      [old, child, ordinary, latest],
      {
        demo: { environmentId: ENV, threadId: old.id },
      },
      new Map(),
    );
    expect(result.listed).toEqual([child, ordinary]);
    expect(result.hidden).toEqual([old, latest]);
    expect(result.byProject.get("demo")).toEqual({
      latest,
      threads: [old, latest],
    });
    expect(resolveCoordinatorThreadsStatusDot(result.byProject.get("demo")?.threads ?? [])).toBe(
      "attention",
    );
  });
  it("only enables an empty project with a binding or an enabled coordinator provider", () => {
    const entry = {
      instanceId: ProviderInstanceId.make("lead"),
      displayName: "Coordinator",
      enabled: true,
    };
    const providers = new Map([[ENV, new Map([[entry.instanceId, entry]])]]);
    expect(sidebarCoordinators([group], [], {}, new Map()).byProject.size).toBe(0);
    expect(
      sidebarCoordinators([group], [], {}, providers).byProject.get("demo")?.latest,
    ).toBeNull();
    const lead = makeShell({
      id: "lead",
      modelSelection: { instanceId: entry.instanceId, model: "model" },
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: entry.instanceId,
        providerName: null,
        lastError: "Failed",
        updatedAt: "2026-12-12T10:00:00.000Z",
      },
    });
    expect(
      resolveCoordinatorThreadsStatusDot(
        sidebarCoordinators([group], [lead], {}, providers).byProject.get("demo")?.threads ?? [],
      ),
    ).toBe("failed");
    expect(
      resolveCoordinatorThreadsStatusDot(
        sidebarCoordinators(
          [group],
          [{ ...lead, hasPendingUserInput: true }],
          {},
          providers,
        ).byProject.get("demo")?.threads ?? [],
      ),
    ).toBe("attention");
  });

  it("derives unread, working, failed, and attention (including plan_ready) with priority and read-watermark rules", () => {
    const completedRun = {
      runId: RunId.make("run-1"),
      status: "completed" as const,
      requestedAt: null,
      startedAt: "2026-12-12T10:00:00.000Z",
      completedAt: "2026-12-12T10:05:00.000Z",
      assistantMessageId: null,
    };
    const unreadCoordinator = makeShell({
      id: "coord-unread",
      title: "[Coordinator] Demo",
      updatedAt: "2026-12-12T10:05:00.000Z",
      lastVisitedAt: "2026-12-12T10:00:00.000Z",
      latestRun: completedRun,
    });
    expect(resolveCoordinatorThreadStatusDot(unreadCoordinator)).toBe("unread");

    // Once visited at or after completion, unread clears.
    expect(
      resolveCoordinatorThreadStatusDot({
        ...unreadCoordinator,
        lastVisitedAt: "2026-12-12T10:05:00.000Z",
      }),
    ).toBeNull();

    // Older server without server lastVisitedAt falls back to localLastVisitedAtById.
    const legacyKey = `${ENV}:coord-unread`;
    const { lastVisitedAt: _omitted, ...legacyCoordinator } = unreadCoordinator;
    expect(
      resolveCoordinatorThreadStatusDot(legacyCoordinator, {
        localLastVisitedAtById: { [legacyKey]: "2026-12-12T10:00:00.000Z" },
      }),
    ).toBe("unread");
    expect(
      resolveCoordinatorThreadStatusDot(legacyCoordinator, {
        localLastVisitedAtById: { [legacyKey]: "2026-12-12T10:06:00.000Z" },
      }),
    ).toBeNull();

    // Server lastVisitedAt overrides stale local watermark (including mark-unread rewind).
    expect(
      resolveCoordinatorThreadStatusDot(unreadCoordinator, {
        localLastVisitedAtById: { [legacyKey]: "2026-12-12T10:10:00.000Z" },
      }),
    ).toBe("unread");

    // Currently active Coordinator Hub suppresses unread for that thread only.
    expect(
      resolveCoordinatorThreadStatusDot(unreadCoordinator, {
        activeCoordinatorThreadKey: legacyKey,
      }),
    ).toBeNull();
    expect(
      resolveCoordinatorThreadStatusDot(unreadCoordinator, {
        activeCoordinatorThreadKey: `${ENV}:other-coord`,
      }),
    ).toBe("unread");

    // Idle coordinator waiting only on delegated subagents resolves via coordinatorRowRuntime to unread/null (not working).
    const idleWithSubagent = makeShell({
      id: "coord-idle-subagent",
      title: "[Coordinator] Demo",
      updatedAt: "2026-12-12T10:05:00.000Z",
      lastVisitedAt: "2026-12-12T10:00:00.000Z",
      latestRun: completedRun,
      pendingBackgroundTasks: [{ kind: "subagent", taskId: "worker-1" }],
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-12T10:05:00.000Z",
      },
    });
    expect(resolveCoordinatorThreadStatusDot(idleWithSubagent)).toBe("unread");
    expect(
      resolveCoordinatorThreadStatusDot({
        ...idleWithSubagent,
        lastVisitedAt: "2026-12-12T10:05:00.000Z",
      }),
    ).toBeNull();

    // Working state takes priority over unread and stays visible even when active.
    const workingCoordinator = makeShell({
      id: "coord-working",
      title: "[Coordinator] Demo",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-2"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-12T10:06:00.000Z",
      },
    });
    expect(
      resolveCoordinatorThreadStatusDot(workingCoordinator, {
        activeCoordinatorThreadKey: `${ENV}:coord-working`,
      }),
    ).toBe("working");

    // Plan ready (settled plan mode turn with actionable proposed plan) resolves to attention.
    const planReadyCoordinator = makeShell({
      id: "coord-plan",
      title: "[Coordinator] Demo",
      interactionMode: "plan",
      hasActionableProposedPlan: true,
      latestRun: completedRun,
      lastVisitedAt: "2026-12-12T10:05:00.000Z",
    });
    expect(resolveCoordinatorThreadStatusDot(planReadyCoordinator)).toBe("attention");

    // Failed unseen run resolves to failed, and settles to null once visited.
    const failedCoordinator = makeShell({
      id: "coord-failed",
      title: "[Coordinator] Demo",
      lastVisitedAt: "2026-12-12T10:00:00.000Z",
      latestRun: { ...completedRun, status: "failed" },
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "boom",
        updatedAt: "2026-12-12T10:05:00.000Z",
      },
    });
    expect(resolveCoordinatorThreadStatusDot(failedCoordinator)).toBe("failed");
    expect(
      resolveCoordinatorThreadStatusDot({
        ...failedCoordinator,
        lastVisitedAt: "2026-12-12T10:05:00.000Z",
      }),
    ).toBeNull();

    // Multi-environment aggregation preserves strict attention > failed > working > unread priority.
    const remoteEnv = EnvironmentId.make("env-remote");
    const remoteProj = ProjectId.make("proj-remote");
    const multiEnvGroup = {
      projectKey: "demo",
      archived: false,
      memberProjectRefs: [
        { environmentId: ENV, projectId: PROJ },
        { environmentId: remoteEnv, projectId: remoteProj },
      ],
    };
    const remoteWorking = makeShell({
      id: "coord-remote-working",
      environmentId: remoteEnv,
      projectId: remoteProj,
      title: "[Coordinator] Demo",
      runtime: workingCoordinator.runtime,
    });
    expect(resolveCoordinatorThreadsStatusDot([unreadCoordinator, remoteWorking])).toBe("working");
    expect(
      resolveCoordinatorThreadsStatusDot([unreadCoordinator, remoteWorking, failedCoordinator]),
    ).toBe("failed");
    expect(
      resolveCoordinatorThreadsStatusDot([
        unreadCoordinator,
        remoteWorking,
        failedCoordinator,
        planReadyCoordinator,
      ]),
    ).toBe("attention");
    const multiEnvCoordinator = sidebarCoordinators(
      [multiEnvGroup],
      [unreadCoordinator, remoteWorking],
      {},
      new Map(),
    ).byProject.get("demo");
    expect(multiEnvCoordinator).toMatchObject({
      threads: [unreadCoordinator, remoteWorking],
    });
    expect(resolveCoordinatorThreadsStatusDot(multiEnvCoordinator?.threads ?? [])).toBe("working");
  });
});

describe("coordinator background work", () => {
  const tasks = [{ kind: "subagent", taskId: "child" }] as const;

  it("keeps controls for tasks without a usable pill, including mixed background work", () => {
    const parent = { environmentId: ENV, threadId: ThreadId.make("lead") };
    const task = {
      origin: "app_owned",
      threadId: parent.threadId,
      id: NodeId.make("child"),
      status: "running",
      childThreadId: ThreadId.make("worker"),
    } as OrchestrationV2Subagent;
    const mixed = [
      ...tasks,
      { kind: "command", taskId: "build", awaited: true },
      { kind: "subagent", taskId: "unknown" },
    ] as const;
    const represented = delegatedThreads(parent, [task]);
    expect(backgroundTasksForBanner(tasks, represented)).toEqual([]);
    expect(backgroundTasksForBanner(mixed, represented)).toEqual(mixed.slice(1));
    for (const other of [
      { ...task, childThreadId: null },
      { ...task, origin: "provider_native" as const },
      { ...task, status: "completed" as const },
    ]) {
      expect(backgroundTasksForBanner(tasks, delegatedThreads(parent, [other]))).toEqual(tasks);
    }
  });

  it("keeps ordinary waits and active coordinator waits", () => {
    const thread = makeShell({
      id: "parent",
      pendingBackgroundTasks: tasks,
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-12T10:00:00.000Z",
      },
    });
    expect(coordinatorRowRuntime(thread, false, undefined)).toBe(thread.runtime);
    expect(coordinatorRowRuntime(thread, true, undefined)).toBeNull();
    const named = { ...thread, title: buildCoordinatorThreadTitle("Project") };
    expect(coordinatorRowRuntime(named, false, undefined)).toBeNull();
    const running = { ...thread.runtime!, status: "running" as const };
    expect(coordinatorRowRuntime({ ...named, runtime: running }, false, undefined)).toBe(running);
  });
});

describe("resolveCoordinatorProviderCandidate", () => {
  const instanceId = ProviderInstanceId.make("antigravity_anticoordinator");
  const saved = { instanceId, model: "project-model", options: [{ id: "effort", value: "high" }] };
  const input = {
    projectId: PROJ,
    preferredInstanceId: "codex",
    settings: {
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        codex: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: { [PROJ]: { defaultModelSelection: saved } },
    },
    providers: [instanceId, ProviderInstanceId.make("codex")].map((id) => ({
      instanceId: id,
      driver: ProviderDriverKind.make(id === instanceId ? "antigravity" : "codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: ["base", "project-model"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {},
      })),
      slashCommands: [],
      skills: [],
    })),
  };

  it("keeps the project model and options ahead of the last used instance", () => {
    expect(resolveCoordinatorProviderCandidate(input).defaultModelSelection).toEqual(saved);
  });

  it("prefers a ready hard read-only Coordinator over a regular non-Coordinator project default", () => {
    const regularAntigravity = ProviderInstanceId.make("antigravity");
    const result = resolveCoordinatorProviderCandidate({
      projectId: PROJ,
      preferredInstanceId: null,
      settings: {
        providerInstances: {
          [regularAntigravity]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            displayName: "Antigravity Coordinator",
            enabled: true,
          },
        },
        projectSettingsOverrides: {
          [PROJ]: { defaultModelSelection: { instanceId: regularAntigravity, model: "base" } },
        },
      },
      providers: [regularAntigravity, instanceId].map((id) => ({
        instanceId: id,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: "base",
            name: "base",
            isCustom: false,
            capabilities: {},
          },
        ],
        slashCommands: [],
        skills: [],
      })),
    });
    expect(result.selectedEntry?.instanceId).toBe(instanceId);
    expect(result.isHardReadOnly).toBe(true);
  });

  it("honors a manual choice and falls back when the project instance is absent", () => {
    for (const override of [
      { explicitInstanceId: "codex" },
      { providers: input.providers.slice(1) },
      { projectId: ProjectId.make("other") },
    ]) {
      expect(
        resolveCoordinatorProviderCandidate({ ...input, ...override }).defaultModelSelection,
      ).toEqual({ instanceId: "codex", model: "base" });
    }
  });
});

describe("coordinatorHub.logic", () => {
  it("treats single-instance Antigravity, Claude, and Codex plus legacy Coordinator instances as hard read-only", () => {
    const antigravityCoordinator = {
      instanceId: ProviderInstanceId.make("antigravity-coordinator"),
      displayName: "Antigravity Coordinator",
      driverKind: ProviderDriverKind.make("antigravity"),
    } as const;
    const regularAntigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      displayName: "Antigravity",
      driverKind: ProviderDriverKind.make("antigravity"),
    } as const;
    const claudeCoordinator = {
      instanceId: ProviderInstanceId.make("claude-coordinator"),
      displayName: "Claude Coordinator",
      driverKind: ProviderDriverKind.make("claudeAgent"),
    } as const;
    const regularClaude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      driverKind: ProviderDriverKind.make("claudeAgent"),
    } as const;
    const regularCodex = {
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      driverKind: ProviderDriverKind.make("codex"),
    } as const;
    const regularCursor = {
      instanceId: ProviderInstanceId.make("cursor"),
      displayName: "Cursor",
      driverKind: ProviderDriverKind.make("cursor"),
    } as const;

    expect(isCoordinatorProviderEntry(antigravityCoordinator)).toBe(true);
    expect(isCoordinatorProviderEntry(regularAntigravity)).toBe(false);
    expect(isHardReadOnlyCoordinatorProvider(antigravityCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularAntigravity)).toBe(true);
    expect(isCoordinatorProviderEntry(claudeCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(claudeCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularClaude)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularCodex)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularCursor)).toBe(false);
    expect(buildCoordinatorThreadTitle("Project FOC")).toBe("[Coordinator] Project FOC");
    expect(stripCoordinatorTitlePrefix("[Coordinator] Project FOC")).toBe("Project FOC");
    expect(stripCoordinatorTitlePrefix("Custom topic")).toBe("Custom topic");
  });

  it("enables empty-project Coordinator entry and hard read-only selection on a single Antigravity instance", () => {
    const singleAntigravity = ProviderInstanceId.make("antigravity");
    const result = resolveCoordinatorProviderCandidate({
      projectId: PROJ,
      preferredInstanceId: null,
      settings: {
        providerInstances: {
          [singleAntigravity]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
        projectSettingsOverrides: {},
      },
      providers: [
        {
          instanceId: singleAntigravity,
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [
            { slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false, capabilities: {} },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
    });
    expect(result.selectedEntry?.instanceId).toBe(singleAntigravity);
    expect(result.isHardReadOnly).toBe(true);

    const providers = new Map([
      [
        ENV as string,
        new Map([
          [
            singleAntigravity as string,
            {
              instanceId: singleAntigravity,
              displayName: "Antigravity",
              enabled: true,
              driverKind: ProviderDriverKind.make("antigravity"),
            },
          ],
        ]),
      ],
    ]);
    const emptyGroup = {
      projectKey: "single-env-demo",
      memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
      archived: false,
    };
    expect(
      sidebarCoordinators([emptyGroup], [], {}, providers).byProject.get("single-env-demo"),
    ).toEqual({ latest: null, threads: [] });
  });

  it("prefers explicit binding over auto-detected coordinator threads", () => {
    const bound = makeShell({
      id: "t-bound",
      title: "Custom Lead",
      updatedAt: "2026-12-12T08:00:00.000Z",
    });
    const titled = makeShell({
      id: "t-title",
      title: "[Coordinator] Demo",
      updatedAt: "2026-12-12T12:00:00.000Z",
    });

    const resolvedBound = resolveProjectCoordinatorThread({
      projectThreads: [bound, titled],
      storedBinding: { environmentId: ENV, threadId: bound.id },
      providerEntriesByEnvironment: new Map(),
    });
    expect(resolvedBound?.id).toBe(bound.id);

    const resolvedAuto = resolveProjectCoordinatorThread({
      projectThreads: [bound, titled],
      storedBinding: null,
      providerEntriesByEnvironment: new Map(),
    });
    expect(resolvedAuto?.id).toBe(titled.id);
  });

  it("auto-detects coordinator thread by coordinator provider instance", () => {
    const worker = makeShell({ id: "t-worker", title: "Implement UI" });
    const coord = makeShell({
      id: "t-coord",
      title: "Project planning",
      providerInstanceId: ProviderInstanceId.make("claude-coordinator"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude-coordinator"),
        model: "claude-opus-5-5",
      },
    });
    const entry = {
      instanceId: ProviderInstanceId.make("claude-coordinator"),
      displayName: "Claude Coordinator",
      driverKind: "claudeAgent",
    } as unknown as ProviderInstanceEntry;
    const providersByEnv = new Map([[ENV as string, new Map([["claude-coordinator", entry]])]]);

    const resolved = resolveProjectCoordinatorThread({
      projectThreads: [worker, coord],
      storedBinding: null,
      providerEntriesByEnvironment: providersByEnv,
    });
    expect(resolved?.id).toBe(coord.id);
  });

  it("classifies worker kanban columns and filters coordinator vs project scope", () => {
    expect(
      classifyWorkerKanbanColumn({ status: "running", active: true, attentionKind: "approval" }),
    ).toBe("needs_attention");
    expect(
      classifyWorkerKanbanColumn({ status: "running", active: true, attentionKind: null }),
    ).toBe("running");
    expect(
      classifyWorkerKanbanColumn({ status: "failed", active: false, attentionKind: null }),
    ).toBe("failed");
    expect(
      classifyWorkerKanbanColumn({ status: "completed", active: false, attentionKind: null }),
    ).toBe("completed");

    const coord = makeShell({ id: "t-coord", title: "[Coordinator] Demo" });
    const childWaiting = makeShell({
      id: "t-child-1",
      title: "Fix CAN framing",
      lineage: {
        rootThreadId: coord.id,
        parentThreadId: coord.id,
        relationshipToParent: "subagent",
      },
      hasPendingApprovals: true,
      branch: "feat/can-fix",
      updatedAt: "2026-12-12T11:00:00.000Z",
    });
    const unrelatedDone = makeShell({
      id: "t-other",
      title: "Old cleanup",
      latestRun: {
        runId: "run-1" as never,
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-12-12T09:00:00.000Z",
        assistantMessageId: null,
      },
      updatedAt: "2026-12-12T09:00:00.000Z",
    });

    const allMap = new Map([
      [`${ENV}:${coord.id}`, coord],
      [`${ENV}:${childWaiting.id}`, childWaiting],
      [`${ENV}:${unrelatedDone.id}`, unrelatedDone],
    ]);

    const dispatchedOnly = deriveProjectWorkerCards({
      scope: "coordinator",
      coordinatorThread: coord,
      coordinatorProjection: null,
      descendantSubagents: [],
      projectThreads: [coord, childWaiting, unrelatedDone],
      allThreadShellByKey: allMap,
    });
    expect(dispatchedOnly.map((card) => card.title)).toEqual(["Fix CAN framing"]);

    const projectAll = deriveProjectWorkerCards({
      scope: "project",
      coordinatorThread: coord,
      coordinatorProjection: null,
      descendantSubagents: [],
      projectThreads: [coord, childWaiting, unrelatedDone],
      allThreadShellByKey: allMap,
    });
    expect(projectAll.map((card) => card.title)).toEqual(["Fix CAN framing", "Old cleanup"]);

    const grouped = groupWorkerCardsByColumn(projectAll);
    expect(grouped.needs_attention).toHaveLength(1);
    expect(grouped.completed).toHaveLength(1);
  });

  it("attributes cross-project remote workers to their Coordinator across connected, linked, and offline states", () => {
    const remoteEnv = EnvironmentId.make("env-gcp-devbox");
    const remoteProj = ProjectId.make("proj-remote-other");
    const coord = makeShell({ id: "t-coord", title: "[Coordinator] Demo" });

    const remoteShell = makeShell({
      id: "t-remote-1",
      environmentId: remoteEnv,
      projectId: remoteProj,
      title: "Build firmware on GCP",
      hasPendingUserInput: true,
      delegatedFrom: {
        environmentId: ENV,
        threadId: coord.id,
        projectId: PROJ,
        title: coord.title,
      },
      source: {
        latestVisibleMessage: { role: "assistant", text: "Need board revision before flashing." },
      } as unknown as EnvironmentThreadShell["source"],
      updatedAt: "2026-12-12T12:00:00.000Z",
    });

    const olderCompletedSubagent = {
      id: NodeId.make("node:sub-1"),
      threadId: coord.id,
      runId: RunId.make("run:1"),
      parentNodeId: NodeId.make("node:root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("remote"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: null,
      remoteChild: {
        environmentId: remoteEnv,
        threadId: remoteShell.id,
        label: "GCP-DevBox",
        title: "Build firmware on GCP",
      },
      nativeTaskRef: null,
      prompt: "Build firmware",
      title: "Build firmware on GCP",
      model: "gpt-6.3-astra",
      status: "completed",
      result: "First pass done.",
      startedAt: DateTime.makeUnsafe("2026-12-12T11:00:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-12T11:10:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-12T11:10:00.000Z"),
    } as unknown as OrchestrationV2Subagent;

    const runningFollowUpSubagent = {
      ...olderCompletedSubagent,
      id: NodeId.make("node:sub-2"),
      status: "running",
      result: null,
      startedAt: DateTime.makeUnsafe("2026-12-12T11:55:00.000Z"),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-12T11:55:00.000Z"),
    } as unknown as OrchestrationV2Subagent;

    const offlineEnv = EnvironmentId.make("env-offline-box");
    const offlineSubagent = {
      ...olderCompletedSubagent,
      id: NodeId.make("node:sub-offline"),
      remoteChild: {
        environmentId: offlineEnv,
        threadId: ThreadId.make("t-offline-worker"),
        label: "Lab-Box",
        title: "Run bench test",
      },
      title: "Run bench test",
      status: "completed",
      result: "Bench passed with 0 errors.",
    } as unknown as OrchestrationV2Subagent;

    const projection = {
      subagents: [olderCompletedSubagent, runningFollowUpSubagent, offlineSubagent],
    } as unknown as ThreadStructure;

    const allMap = new Map([
      [`${ENV}:${coord.id}`, coord],
      [`${remoteEnv}:${remoteShell.id}`, remoteShell],
    ]);

    // Connected remote env + offline env: both show up, follow-up wins, offline stays visible.
    const cards = deriveProjectWorkerCards({
      scope: "coordinator",
      coordinatorThread: coord,
      coordinatorProjection: projection,
      descendantSubagents: [],
      projectThreads: [coord], // remoteShell lives in another project on remoteEnv!
      allThreadShellByKey: allMap,
      hostEnvironmentId: ENV,
      ownEnvironmentsById: new Map([
        [ENV, { label: "Laptop", connected: true }],
        [remoteEnv, { label: "GCP-DevBox", connected: true }],
        [offlineEnv, { label: "Lab-Box", connected: false }],
      ]),
      linkedEnvironmentLabels: new Map([[remoteEnv, "GCP-DevBox"]]),
    });

    expect(cards).toHaveLength(2);
    const liveCard = cards.find((card) => card.threadRef?.threadId === remoteShell.id)!;
    expect(liveCard.isRemote).toBe(true);
    expect(liveCard.remoteEnvironmentLabel).toBe("GCP-DevBox");
    expect(liveCard.remoteConnectionState).toBe("connected");
    expect(liveCard.column).toBe("needs_attention");
    expect(liveCard.attentionKind).toBe("user_input");
    expect(liveCard.hasDiffTarget).toBe(true);
    expect(liveCard.subagent?.id).toBe(runningFollowUpSubagent.id);
    expect(liveCard.summary).toContain("Need board revision");

    const offlineCard = cards.find((card) => card.remoteEnvironmentLabel === "Lab-Box")!;
    expect(offlineCard.isRemote).toBe(true);
    expect(offlineCard.remoteConnectionState).toBe("offline");
    expect(offlineCard.hasDiffTarget).toBe(false);
    expect(offlineCard.summary).toContain("Bench passed");

    // Even before coordinatorProjection loads, connected remote worker matched via delegatedFrom.
    const beforeProjection = deriveProjectWorkerCards({
      scope: "coordinator",
      coordinatorThread: coord,
      coordinatorProjection: null,
      descendantSubagents: [],
      projectThreads: [coord],
      allThreadShellByKey: allMap,
      hostEnvironmentId: ENV,
      ownEnvironmentsById: new Map([
        [ENV, { label: "Laptop", connected: true }],
        [remoteEnv, { label: "GCP-DevBox", connected: true }],
      ]),
    });
    expect(beforeProjection).toHaveLength(1);
    expect(beforeProjection[0]?.threadRef?.threadId).toBe(remoteShell.id);
    expect(beforeProjection[0]?.remoteEnvironmentLabel).toBe("GCP-DevBox");
    expect(beforeProjection[0]?.column).toBe("needs_attention");

    // Peer-linked only (not directly paired in ownEnvironmentsById): state is "linked" and Diff disabled.
    const linkedOnly = deriveProjectWorkerCards({
      scope: "coordinator",
      coordinatorThread: coord,
      coordinatorProjection: { subagents: [runningFollowUpSubagent] } as unknown as ThreadStructure,
      descendantSubagents: [],
      projectThreads: [coord],
      allThreadShellByKey: new Map([[`${ENV}:${coord.id}`, coord]]),
      hostEnvironmentId: ENV,
      ownEnvironmentsById: new Map([[ENV, { label: "Laptop", connected: true }]]),
      linkedEnvironmentLabels: new Map([[remoteEnv, "GCP-DevBox"]]),
    });
    expect(linkedOnly).toHaveLength(1);
    expect(linkedOnly[0]?.remoteConnectionState).toBe("linked");
    expect(linkedOnly[0]?.hasDiffTarget).toBe(false);
  });

  it("resolves initiating remote Coordinator destination for remote-side jump-back", () => {
    const remoteEnv = EnvironmentId.make("env-gcp-devbox");
    const destination = resolveDelegatedCoordinatorDestination({
      delegatedFrom: {
        environmentId: ENV,
        threadId: ThreadId.make("t-coord"),
        projectId: PROJ,
        title: "[Coordinator] Demo",
      },
      currentEnvironmentId: remoteEnv,
      ownEnvironmentsById: new Map([[ENV, { label: "Laptop", connected: true }]]),
      projectGroups: [
        {
          projectKey: "demo-key",
          memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
        },
      ],
    });
    expect(destination).toEqual({
      environmentId: ENV,
      threadId: ThreadId.make("t-coord"),
      title: "[Coordinator] Demo",
      environmentLabel: "Laptop",
      hubProjectKey: "demo-key",
      isCoordinator: true,
    });

    const nonCoordinator = resolveDelegatedCoordinatorDestination({
      delegatedFrom: {
        environmentId: ENV,
        threadId: ThreadId.make("t-regular"),
        projectId: PROJ,
        title: "Regular thread",
      },
      currentEnvironmentId: remoteEnv,
      ownEnvironmentsById: new Map([[ENV, { label: "Laptop", connected: true }]]),
      projectGroups: [
        {
          projectKey: "demo-key",
          memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
        },
      ],
    });
    expect(nonCoordinator?.isCoordinator).toBe(false);
    expect(nonCoordinator?.hubProjectKey).toBe("demo-key");
  });
});

describe("resolveCoordinatorHubRouteForThread", () => {
  const projectGroups = [
    {
      projectKey: "demo-key",
      memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
    },
  ];

  it("matches exact coordinator bindings even without a Coordinator title prefix", () => {
    const parent = makeShell({ id: "t-bound", title: "Custom lead thread" });
    const match = resolveCoordinatorHubRouteForThread({
      threadRef: { environmentId: ENV, threadId: parent.id },
      threadShell: parent,
      projectGroups,
      bindings: { "demo-key": { environmentId: ENV, threadId: parent.id } },
    });
    expect(match).toEqual({
      projectKey: "demo-key",
      threadRef: { environmentId: ENV, threadId: parent.id },
    });
  });

  it("matches local parent by Coordinator title or hard read-only Coordinator provider without pre-existing binding", () => {
    const titled = makeShell({ id: "t-titled", title: "[Coordinator] Demo" });
    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: { environmentId: ENV, threadId: titled.id },
        threadShell: titled,
        projectGroups,
        bindings: {},
      }),
    ).toEqual({
      projectKey: "demo-key",
      threadRef: { environmentId: ENV, threadId: titled.id },
    });

    const hardCoordInstanceId = ProviderInstanceId.make("antigravity-coordinator");
    const providerMatched = makeShell({
      id: "t-hard",
      title: "Architecture lead",
      modelSelection: { instanceId: hardCoordInstanceId, model: "gemini-4-neon" },
    });
    const providers = new Map([
      [
        ENV,
        new Map([
          [
            hardCoordInstanceId,
            {
              instanceId: hardCoordInstanceId,
              displayName: "Antigravity Coordinator",
              driverKind: ProviderDriverKind.make("antigravity"),
            },
          ],
        ]),
      ],
    ]);
    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: { environmentId: ENV, threadId: providerMatched.id },
        threadShell: providerMatched,
        providerEntriesByEnvironment: providers,
        projectGroups,
        bindings: {},
      }),
    ).toEqual({
      projectKey: "demo-key",
      threadRef: { environmentId: ENV, threadId: providerMatched.id },
    });
  });

  it("matches remote delegatedFrom Coordinator with or without pre-existing binding", () => {
    const remoteCoordRef = { environmentId: ENV, threadId: ThreadId.make("t-remote-coord") };
    const delegatedFrom = {
      environmentId: ENV,
      threadId: remoteCoordRef.threadId,
      projectId: PROJ,
      title: "[Coordinator] Demo",
    };

    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: remoteCoordRef,
        delegatedFrom,
        projectGroups,
        bindings: {},
      }),
    ).toEqual({ projectKey: "demo-key", threadRef: remoteCoordRef });

    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: remoteCoordRef,
        delegatedFrom: { ...delegatedFrom, title: "Lead without prefix", projectId: undefined },
        projectGroups,
        bindings: { "demo-key": remoteCoordRef },
      }),
    ).toEqual({ projectKey: "demo-key", threadRef: remoteCoordRef });
  });

  it("returns null for non-coordinator parents and non-root or deleted threads", () => {
    const regular = makeShell({ id: "t-regular", title: "Normal parent thread" });
    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: { environmentId: ENV, threadId: regular.id },
        threadShell: regular,
        projectGroups,
        bindings: {},
      }),
    ).toBeNull();

    const childWithCoordinatorTitle = makeShell({
      id: "t-child",
      title: "[Coordinator] Child",
      lineage: {
        rootThreadId: ThreadId.make("t-root"),
        parentThreadId: ThreadId.make("t-root"),
        relationshipToParent: "subagent",
      },
    });
    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: { environmentId: ENV, threadId: childWithCoordinatorTitle.id },
        threadShell: childWithCoordinatorTitle,
        projectGroups,
        bindings: {},
      }),
    ).toBeNull();

    const deletedCoord = makeShell({
      id: "t-deleted",
      title: "[Coordinator] Demo",
      deletedAt: "2026-12-12T12:00:00.000Z",
    });
    expect(
      resolveCoordinatorHubRouteForThread({
        threadRef: { environmentId: ENV, threadId: deletedCoord.id },
        threadShell: deletedCoord,
        projectGroups,
        bindings: { "demo-key": { environmentId: ENV, threadId: deletedCoord.id } },
      }),
    ).toBeNull();
  });
});

describe("resolveCoordinatorBindingForEntry", () => {
  const group = {
    projectKey: "demo-key",
    memberProjectRefs: [{ environmentId: ENV, projectId: PROJ }],
  };

  it("preserves an existing live binding instead of overwriting with a newer coordinator", () => {
    const pinned = makeShell({ id: "t-pinned", title: "Pinned lead" });
    const latest = makeShell({
      id: "t-latest",
      title: "[Coordinator] Demo",
      updatedAt: "2026-12-13T10:00:00.000Z",
    });
    expect(
      resolveCoordinatorBindingForEntry({
        group,
        threads: [pinned, latest],
        existingBinding: { environmentId: ENV, threadId: pinned.id },
        latestCoordinator: latest,
      }),
    ).toEqual({ action: "preserve" });
  });

  it("falls back to binding latest when the stored binding is missing, archived, or deleted", () => {
    const latest = makeShell({ id: "t-latest", title: "[Coordinator] Demo" });
    const archived = makeShell({
      id: "t-archived",
      archivedAt: "2026-12-13T09:00:00.000Z",
    });
    const deleted = makeShell({
      id: "t-deleted",
      deletedAt: "2026-12-13T09:00:00.000Z",
    });

    for (const existingBinding of [
      undefined,
      { environmentId: ENV, threadId: archived.id },
      { environmentId: ENV, threadId: deleted.id },
      { environmentId: ENV, threadId: ThreadId.make("t-missing") },
    ]) {
      expect(
        resolveCoordinatorBindingForEntry({
          group,
          threads: [archived, deleted, latest],
          existingBinding,
          latestCoordinator: latest,
        }),
      ).toEqual({
        action: "bind",
        threadRef: { environmentId: ENV, threadId: latest.id },
      });
    }

    expect(
      resolveCoordinatorBindingForEntry({
        group,
        threads: [],
        existingBinding: undefined,
        latestCoordinator: null,
      }),
    ).toEqual({ action: "create_or_empty" });
  });
});

describe("coordinatorNavigation right-pane URL and drill-in history", () => {
  function createHistoryHarness(projectKey: string, initialMode: CoordinatorRightPaneMode) {
    type Entry = { mode: CoordinatorRightPaneMode; state: CoordinatorDrillInHistoryState };
    const stack: Entry[] = [{ mode: initialMode, state: { __TSR_index: 0 } }];
    let cursor = 0;

    const current = (): Entry => {
      const entry = stack[cursor];
      if (!entry) throw new Error("Empty history stack");
      return entry;
    };

    return {
      get mode() {
        return current().mode;
      },
      get index() {
        return cursor;
      },
      get length() {
        return stack.length;
      },
      navigate(nextMode: CoordinatorRightPaneMode) {
        const entry = current();
        const shouldPush = shouldPushCoordinatorRightPaneMode(entry.mode, nextMode);
        if (shouldPush) {
          stack.splice(cursor + 1);
          cursor += 1;
          stack.push({
            mode: nextMode,
            state: {
              __TSR_index: cursor,
              coordinatorDrillIn: {
                projectKey,
                modeKey: coordinatorRightPaneModeKey(nextMode),
              },
            },
          });
        } else {
          stack[cursor] = {
            mode: nextMode,
            state: {
              ...nextCoordinatorRightPaneHistoryState(entry.state, {
                projectKey,
                currentMode: entry.mode,
                nextMode,
              }),
              __TSR_index: cursor,
            },
          };
        }
        return shouldPush;
      },
      inPageBack(): "history.back" | "replace" | "noop" {
        const entry = current();
        if (!isCoordinatorDrillInMode(entry.mode)) return "noop";
        if (hasCoordinatorDrillIn(entry.state, projectKey, entry.mode)) {
          cursor -= 1;
          return "history.back";
        }
        const fallback = coordinatorDrillInFallbackMode(entry.mode);
        stack[cursor] = {
          mode: fallback,
          state: {
            ...clearCoordinatorDrillInHistoryState(entry.state),
            __TSR_index: cursor,
          },
        };
        return "replace";
      },
      browserBack() {
        if (cursor > 0) cursor -= 1;
      },
      browserForward() {
        if (cursor < stack.length - 1) cursor += 1;
      },
    };
  }

  it("round-trips right-pane modes cleanly through search params", () => {
    const workerRef = { environmentId: ENV, threadId: ThreadId.make("t-worker") };
    const modes: ReadonlyArray<CoordinatorRightPaneMode> = [
      { kind: "board" },
      { kind: "library" },
      { kind: "context" },
      { kind: "diff", workerRef },
      { kind: "diff", workerRef, returnPane: "thread" },
      { kind: "diff", workerRef, returnPane: "thread", threadReturnPane: "library" },
      { kind: "thread", workerRef },
      { kind: "thread", workerRef, returnPane: "library" },
      {
        kind: "file",
        environmentId: ENV,
        filePath: "docs/plan.md",
        title: "Architecture Plan",
        returnPane: "library",
      },
      {
        kind: "file",
        environmentId: ENV,
        threadId: ThreadId.make("t-worker"),
        filePath: "docs/report.md",
        title: "Bench Report",
        returnPane: "library",
      },
    ];
    for (const mode of modes) {
      const search = serializeCoordinatorRightPaneMode(mode);
      const validated = validateCoordinatorHubSearch(search as Record<string, unknown>);
      expect(parseCoordinatorRightPaneMode(validated)).toEqual(mode);
    }
    expect(serializeCoordinatorRightPaneMode({ kind: "board" })).toEqual({});
    expect(
      coordinatorRightPaneModeKey({
        kind: "file",
        environmentId: ENV,
        threadId: ThreadId.make("t-worker-a"),
        filePath: "docs/report.md",
        title: "Report",
        returnPane: "library",
      }),
    ).not.toBe(
      coordinatorRightPaneModeKey({
        kind: "file",
        environmentId: ENV,
        threadId: ThreadId.make("t-worker-b"),
        filePath: "docs/report.md",
        title: "Report",
        returnPane: "library",
      }),
    );
  });

  it("preserves a clean 3-step history stack for board -> thread -> diff -> back -> back", () => {
    const workerRef = { environmentId: ENV, threadId: ThreadId.make("t-worker") };
    const harness = createHistoryHarness("proj-nav", { kind: "board" });

    expect(harness.navigate({ kind: "thread", workerRef })).toBe(true);
    expect(harness.navigate({ kind: "diff", workerRef, returnPane: "thread" })).toBe(true);
    expect(harness.length).toBe(3);
    expect(harness.index).toBe(2);

    expect(harness.inPageBack()).toBe("history.back");
    expect(harness.mode).toEqual({ kind: "thread", workerRef });
    expect(harness.index).toBe(1);

    expect(harness.inPageBack()).toBe("history.back");
    expect(harness.mode).toEqual({ kind: "board" });
    expect(harness.index).toBe(0);
  });

  it("does not poison back when opening Chat from top-level Diff", () => {
    const workerRef = { environmentId: ENV, threadId: ThreadId.make("t-worker") };
    const harness = createHistoryHarness("proj-nav", { kind: "board" });

    expect(harness.navigate({ kind: "diff", workerRef })).toBe(false);
    expect(harness.navigate({ kind: "thread", workerRef, returnPane: "board" })).toBe(false);
    expect(harness.length).toBe(1);

    expect(harness.inPageBack()).toBe("replace");
    expect(harness.mode).toEqual({ kind: "board" });
    expect(harness.length).toBe(1);
  });

  it("supports library -> file -> back -> forward -> back without duplicating history", () => {
    const fileA: CoordinatorRightPaneMode = {
      kind: "file",
      environmentId: ENV,
      filePath: "a.md",
      title: "a.md",
      returnPane: "library",
    };
    const fileB: CoordinatorRightPaneMode = {
      kind: "file",
      environmentId: ENV,
      filePath: "b.md",
      title: "b.md",
      returnPane: "library",
    };
    const harness = createHistoryHarness("proj-nav", { kind: "library" });

    expect(harness.navigate(fileA)).toBe(true);
    expect(harness.navigate(fileB)).toBe(false);
    expect(harness.length).toBe(2);

    expect(harness.inPageBack()).toBe("history.back");
    expect(harness.mode).toEqual({ kind: "library" });
    expect(harness.length).toBe(2);

    harness.browserForward();
    expect(harness.mode).toEqual(fileB);
    expect(harness.index).toBe(1);

    expect(harness.inPageBack()).toBe("history.back");
    expect(harness.mode).toEqual({ kind: "library" });
    expect(harness.length).toBe(2);
    expect(harness.index).toBe(0);
  });

  it("falls back cleanly from deep-linked thread-drilled diff without leaving the app", () => {
    const workerRef = { environmentId: ENV, threadId: ThreadId.make("t-worker") };
    const harness = createHistoryHarness("proj-nav", {
      kind: "diff",
      workerRef,
      returnPane: "thread",
      threadReturnPane: "library",
    });

    expect(harness.inPageBack()).toBe("replace");
    expect(harness.mode).toEqual({ kind: "thread", workerRef, returnPane: "library" });

    expect(harness.inPageBack()).toBe("replace");
    expect(harness.mode).toEqual({ kind: "library" });
    expect(harness.length).toBe(1);
  });
});

describe("resolveCoordinatorLibraryFilePreviewTarget", () => {
  const PROJ_SECOND = ProjectId.make("proj-2");
  const REMOTE_ENV = EnvironmentId.make("env-remote");
  const REMOTE_PROJ = ProjectId.make("proj-remote");
  const coordRef = { environmentId: ENV, threadId: ThreadId.make("t-coord") };

  const projectGroup = {
    displayName: "Demo",
    memberProjects: [
      { id: PROJ, environmentId: ENV, title: "Demo Main", workspaceRoot: "/repo/main" },
      { id: PROJ_SECOND, environmentId: ENV, title: "Demo Mirror", workspaceRoot: "/repo/mirror" },
    ],
  };

  it("resolves worktree-scoped Library items against the originating worker's worktree and thread", () => {
    const worker = makeShell({
      id: "t-worker-wt",
      projectId: PROJ,
      worktreePath: "/repo/main/.t3/worktrees/worker-1",
    });
    const archivedWorker = makeShell({
      id: "t-worker-archived",
      projectId: PROJ,
      worktreePath: "/repo/main/.t3/worktrees/worker-archived",
      archivedAt: "2026-12-15T10:00:00.000Z",
    });
    const allThreadShellByKey = new Map([
      [`${ENV}:${worker.id}`, worker],
      [`${ENV}:${archivedWorker.id}`, archivedWorker],
    ]);

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: ENV,
        threadId: worker.id,
        connected: true,
        projectGroup,
        allThreadShellByKey,
        projectThreads: [worker],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: ENV,
      projectId: PROJ,
      projectName: "Demo Main",
      workspaceRoot: "/repo/main/.t3/worktrees/worker-1",
      threadRef: { environmentId: ENV, threadId: worker.id },
      composerDraftTarget: coordRef,
    });

    // Archived threads still retain their worktree on disk; point-read threadShell also works when absent from the list map.
    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: ENV,
        threadId: archivedWorker.id,
        threadShell: archivedWorker,
        connected: true,
        projectGroup,
        allThreadShellByKey: new Map(),
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: ENV,
      projectId: PROJ,
      projectName: "Demo Main",
      workspaceRoot: "/repo/main/.t3/worktrees/worker-archived",
      threadRef: { environmentId: ENV, threadId: archivedWorker.id },
      composerDraftTarget: coordRef,
    });
  });

  it("uses the originating thread's matching checkout root when it has no worktree", () => {
    const mirrorWorker = makeShell({
      id: "t-worker-mirror",
      projectId: PROJ_SECOND,
      worktreePath: null,
    });
    const result = resolveCoordinatorLibraryFilePreviewTarget({
      environmentId: ENV,
      threadId: mirrorWorker.id,
      connected: true,
      projectGroup,
      allThreadShellByKey: new Map([[`${ENV}:${mirrorWorker.id}`, mirrorWorker]]),
      projectThreads: [mirrorWorker],
      coordinatorRef: coordRef,
    });

    expect(result).toEqual({
      environmentId: ENV,
      projectId: PROJ_SECOND,
      projectName: "Demo Mirror",
      workspaceRoot: "/repo/mirror",
      threadRef: { environmentId: ENV, threadId: mirrorWorker.id },
      composerDraftTarget: coordRef,
    });
  });

  it("resolves cross-project connected remote worker files via the worker's worktree or project root", () => {
    const remoteWorker = makeShell({
      id: "t-remote-worker",
      environmentId: REMOTE_ENV,
      projectId: REMOTE_PROJ,
      worktreePath: "/srv/repo/.t3/worktrees/bench",
    });
    const remoteMainWorker = makeShell({
      id: "t-remote-main",
      environmentId: REMOTE_ENV,
      projectId: REMOTE_PROJ,
      worktreePath: null,
    });
    const allProjects = [
      ...projectGroup.memberProjects,
      {
        id: REMOTE_PROJ,
        environmentId: REMOTE_ENV,
        title: "Remote Repo",
        workspaceRoot: "/srv/repo",
      },
    ];
    const allThreadShellByKey = new Map([
      [`${REMOTE_ENV}:${remoteWorker.id}`, remoteWorker],
      [`${REMOTE_ENV}:${remoteMainWorker.id}`, remoteMainWorker],
    ]);

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: REMOTE_ENV,
        threadId: remoteWorker.id,
        connected: true,
        projectGroup,
        allProjects,
        allThreadShellByKey,
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: REMOTE_ENV,
      projectId: REMOTE_PROJ,
      projectName: "Remote Repo",
      workspaceRoot: "/srv/repo/.t3/worktrees/bench",
      threadRef: { environmentId: REMOTE_ENV, threadId: remoteWorker.id },
      composerDraftTarget: coordRef,
    });

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: REMOTE_ENV,
        threadId: remoteMainWorker.id,
        connected: true,
        projectGroup,
        allProjects,
        allThreadShellByKey,
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: REMOTE_ENV,
      projectId: REMOTE_PROJ,
      projectName: "Remote Repo",
      workspaceRoot: "/srv/repo",
      threadRef: { environmentId: REMOTE_ENV, threadId: remoteMainWorker.id },
      composerDraftTarget: coordRef,
    });
  });

  it("falls back to the project root for project-level items or deleted threads, and returns null offline", () => {
    const deletedWorker = makeShell({
      id: "t-worker-deleted",
      projectId: PROJ,
      worktreePath: "/repo/main/.t3/worktrees/gone",
      deletedAt: "2026-12-15T12:00:00.000Z",
    });

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: ENV,
        threadId: null,
        connected: true,
        projectGroup,
        allThreadShellByKey: new Map(),
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: ENV,
      projectId: PROJ,
      projectName: "Demo Main",
      workspaceRoot: "/repo/main",
      threadRef: coordRef,
      composerDraftTarget: coordRef,
    });

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: ENV,
        threadId: deletedWorker.id,
        connected: true,
        projectGroup,
        allThreadShellByKey: new Map([[`${ENV}:${deletedWorker.id}`, deletedWorker]]),
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toEqual({
      environmentId: ENV,
      projectId: PROJ,
      projectName: "Demo Main",
      workspaceRoot: "/repo/main",
      threadRef: coordRef,
      composerDraftTarget: coordRef,
    });

    expect(
      resolveCoordinatorLibraryFilePreviewTarget({
        environmentId: ENV,
        threadId: null,
        connected: false,
        projectGroup,
        allThreadShellByKey: new Map(),
        projectThreads: [],
        coordinatorRef: coordRef,
      }),
    ).toBeNull();
  });
});

describe("Coordinator attachment server eligibility", () => {
  it("requires a persisted [Coordinator] title when attaching an ordinary root thread, and skips renaming already-eligible threads", () => {
    const ordinary = makeShell({ id: "t-ordinary", title: "Refactor auth" });
    const titled = makeShell({ id: "t-titled", title: "[Coordinator] Demo" });
    const providerNamed = makeShell({
      id: "t-provider",
      title: "Architecture",
      modelSelection: { instanceId: ProviderInstanceId.make("lead"), model: "model" },
    });
    const instanceNamed = makeShell({
      id: "t-instance",
      title: "Architecture",
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity-coordinator"),
        model: "model",
      },
    });
    const remoteDelegated = makeShell({
      id: "t-remote-worker",
      title: "[Coordinator] Demo",
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("t-parent"),
        title: "[Coordinator] Demo",
        projectId: PROJ,
      },
    });

    const leadEntry = {
      instanceId: ProviderInstanceId.make("lead"),
      displayName: "Antigravity Coordinator",
    };

    expect(isServerEligibleCoordinatorThread(ordinary, undefined)).toBe(false);
    expect(coordinatorAttachTitleUpdate(ordinary, undefined)).toBe("[Coordinator] Refactor auth");

    expect(isServerEligibleCoordinatorThread(titled, undefined)).toBe(true);
    expect(coordinatorAttachTitleUpdate(titled, undefined)).toBeNull();

    expect(isServerEligibleCoordinatorThread(providerNamed, leadEntry)).toBe(true);
    expect(coordinatorAttachTitleUpdate(providerNamed, leadEntry)).toBeNull();

    expect(isServerEligibleCoordinatorThread(instanceNamed, undefined)).toBe(true);
    expect(coordinatorAttachTitleUpdate(instanceNamed, undefined)).toBeNull();

    expect(isServerEligibleCoordinatorThread(remoteDelegated, undefined)).toBe(false);
  });

  it("hides non-eligible threads on read-only environments and sorts server-eligible Coordinators first", () => {
    const READONLY_ENV = EnvironmentId.make("env-readonly");
    const ordinaryOperable = makeShell({
      id: "t-ordinary-operable",
      title: "Feature work",
      updatedAt: "2026-12-15T12:00:00.000Z",
    });
    const ordinaryReadonly = makeShell({
      id: "t-ordinary-readonly",
      environmentId: READONLY_ENV,
      title: "Readonly ordinary",
      updatedAt: "2026-12-15T13:00:00.000Z",
    });
    const eligibleReadonly = makeShell({
      id: "t-eligible-readonly",
      environmentId: READONLY_ENV,
      title: "[Coordinator] Remote",
      updatedAt: "2026-12-15T10:00:00.000Z",
    });
    const eligibleProvider = makeShell({
      id: "t-eligible-provider",
      title: "Lead desk",
      modelSelection: { instanceId: ProviderInstanceId.make("lead"), model: "model" },
      updatedAt: "2026-12-15T11:00:00.000Z",
    });
    const delegatedWorker = makeShell({
      id: "t-delegated",
      title: "[Coordinator] Inherited",
      delegatedFrom: {
        environmentId: READONLY_ENV,
        threadId: ThreadId.make("t-parent"),
        title: "[Coordinator] Inherited",
        projectId: PROJ,
      },
      updatedAt: "2026-12-15T14:00:00.000Z",
    });
    const providerEntriesByEnvironment = new Map([
      [
        ENV,
        new Map([
          [
            ProviderInstanceId.make("lead"),
            { instanceId: ProviderInstanceId.make("lead"), displayName: "Claude Coordinator" },
          ],
        ]),
      ],
    ]);

    const result = selectAttachableCoordinatorRootThreads({
      projectThreads: [
        ordinaryOperable,
        ordinaryReadonly,
        eligibleReadonly,
        eligibleProvider,
        delegatedWorker,
      ],
      providerEntriesByEnvironment,
      operableEnvironmentIds: new Set([ENV]),
    });

    expect(result.map((thread) => thread.id)).toEqual([
      eligibleProvider.id,
      eligibleReadonly.id,
      ordinaryOperable.id,
    ]);
  });
});

describe("Coordinator Hub terminal target & capability resolution", () => {
  const REMOTE_ENV = EnvironmentId.make("env-remote");
  const coordRef = { environmentId: ENV, threadId: ThreadId.make("t-coord") };
  const localWorkerRef = { environmentId: ENV, threadId: ThreadId.make("t-worker-local") };
  const remoteWorkerRef = { environmentId: REMOTE_ENV, threadId: ThreadId.make("t-worker-remote") };

  it("isolates remote and worktree workers while reusing the project terminal for same-checkout workers", () => {
    expect(
      resolveCoordinatorShellTarget({
        sourceRef: coordRef,
        coordinatorRef: coordRef,
        sourceWorktreePath: null,
        coordinatorWorktreePath: null,
      }),
    ).toEqual(coordRef);

    expect(
      resolveCoordinatorShellTarget({
        sourceRef: localWorkerRef,
        coordinatorRef: coordRef,
        sourceWorktreePath: "/repo/.worktrees/fix-17",
        coordinatorWorktreePath: null,
      }),
    ).toEqual(localWorkerRef);

    expect(
      resolveCoordinatorShellTarget({
        sourceRef: localWorkerRef,
        coordinatorRef: coordRef,
        sourceWorktreePath: null,
        coordinatorWorktreePath: null,
      }),
    ).toEqual(coordRef);

    expect(
      resolveCoordinatorShellTarget({
        sourceRef: remoteWorkerRef,
        coordinatorRef: coordRef,
        sourceWorktreePath: null,
        coordinatorWorktreePath: null,
      }),
    ).toEqual(remoteWorkerRef);

    expect(
      resolveCoordinatorShellTarget({
        sourceRef: localWorkerRef,
        coordinatorRef: null,
        sourceWorktreePath: null,
        coordinatorWorktreePath: null,
      }),
    ).toEqual(localWorkerRef);
  });

  it("distinguishes offline, missing workspace, no permission, read-only, and full terminal access", () => {
    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: false,
        connected: true,
        hasWorkspace: true,
        canReadTerminal: true,
        canOperateTerminal: true,
      }),
    ).toEqual({
      drawerStatus: "no_target",
      runStatus: "no_target",
      canOpenDrawer: false,
      canRunCommand: false,
    });

    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: true,
        connected: false,
        hasWorkspace: true,
        canReadTerminal: true,
        canOperateTerminal: true,
      }),
    ).toEqual({
      drawerStatus: "offline",
      runStatus: "offline",
      canOpenDrawer: false,
      canRunCommand: false,
    });

    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: true,
        connected: true,
        hasWorkspace: false,
        canReadTerminal: true,
        canOperateTerminal: true,
      }),
    ).toEqual({
      drawerStatus: "no_workspace",
      runStatus: "no_workspace",
      canOpenDrawer: false,
      canRunCommand: false,
    });

    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: true,
        connected: true,
        hasWorkspace: true,
        canReadTerminal: false,
        canOperateTerminal: false,
      }),
    ).toEqual({
      drawerStatus: "no_permission",
      runStatus: "no_permission",
      canOpenDrawer: false,
      canRunCommand: false,
    });

    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: true,
        connected: true,
        hasWorkspace: true,
        canReadTerminal: true,
        canOperateTerminal: false,
      }),
    ).toEqual({
      drawerStatus: "read_only",
      runStatus: "no_permission",
      canOpenDrawer: true,
      canRunCommand: false,
    });

    expect(
      resolveCoordinatorTerminalCapability({
        hasTarget: true,
        connected: true,
        hasWorkspace: true,
        canReadTerminal: true,
        canOperateTerminal: true,
      }),
    ).toEqual({
      drawerStatus: "ready",
      runStatus: "ready",
      canOpenDrawer: true,
      canRunCommand: true,
    });
  });

  it("formats Unix and Windows worktree labels cleanly", () => {
    expect(coordinatorTerminalWorktreeLabel("/repo/.worktrees/fix-17/")).toBe("fix-17");
    expect(coordinatorTerminalWorktreeLabel("C:\\Users\\dev\\.worktrees\\feat-a\\")).toBe("feat-a");
    expect(coordinatorTerminalWorktreeLabel("   ")).toBeNull();
    expect(coordinatorTerminalWorktreeLabel(null)).toBeNull();
  });
});

describe("watchdog alert derivation", () => {
  it("surfaces alerted watchdog state on real parkAtIdle awaited-task shells across all worker card paths", () => {
    const silentSince = "2026-12-20T10:00:00.000Z";
    const alertedAt = "2026-12-20T11:00:00.000Z";
    const createdAt = DateTime.makeUnsafe(silentSince);
    const coordinator = makeShell({
      id: "coord-1",
      title: "[Coordinator] Demo",
    });
    const watchdog = {
      silentSince: silentSince as never,
      wakeCount: 3 as never,
      alertedAt: alertedAt as never,
      exhausted: true,
      lastWakeAt: alertedAt as never,
    };
    const makeRawWaitingShell = (id: string, envId: EnvironmentId, remote = false) => ({
      id: ThreadId.make(id),
      projectId: PROJ,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      title: `Worker ${id}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      lineage: remote
        ? {
            rootThreadId: ThreadId.make(id),
            parentThreadId: null,
            relationshipToParent: null,
          }
        : {
            rootThreadId: coordinator.id,
            parentThreadId: coordinator.id,
            relationshipToParent: "subagent" as const,
          },
      forkedFrom: null,
      ...(remote
        ? {
            delegatedFrom: {
              environmentId: ENV,
              threadId: coordinator.id,
              title: coordinator.title,
            },
          }
        : {}),
      activeProviderThreadId: null,
      latestRunId: RunId.make(`run-${id}`),
      latestRunRequestedAt: createdAt,
      latestRunStartedAt: createdAt,
      latestRunCompletedAt: createdAt,
      activeRunId: null,
      status: "completed" as const,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: createdAt,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [
        {
          taskId: `bg-${id}`,
          kind: "command" as const,
          description: "pnpm test:e2e",
          awaited: true as const,
        },
      ],
      providerInstanceHistory: [],
      itemCount: 1 as never,
      visibleItemCount: 1 as never,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      watchdog,
      deletedAt: null,
      _envId: envId,
    });

    const rawDescendant = makeRawWaitingShell("worker-desc", ENV);
    const presentedDescendant = presentThreadShell(ENV, rawDescendant);
    // Real presentThreadShell parks awaited-task threads at runtime.status === "idle".
    expect(presentedDescendant.runtime?.status).toBe("idle");

    const REMOTE_ENV = EnvironmentId.make("env-remote");
    const rawRemote = makeRawWaitingShell("worker-remote", REMOTE_ENV, true);
    const presentedRemote = presentThreadShell(REMOTE_ENV, rawRemote);
    expect(presentedRemote.runtime?.status).toBe("idle");

    const rawProjectWorker = makeRawWaitingShell("worker-proj", ENV);
    const presentedProjectWorker = presentThreadShell(ENV, rawProjectWorker);
    expect(presentedProjectWorker.runtime?.status).toBe("idle");

    const remoteSyncedSubagent: OrchestrationV2Subagent = {
      id: NodeId.make("task-remote-sync"),
      threadId: coordinator.id,
      runId: RunId.make("run-coord"),
      parentNodeId: NodeId.make("node-coord"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: null,
      remoteChild: {
        environmentId: REMOTE_ENV,
        threadId: ThreadId.make("worker-remote-noshell"),
        label: "GCP-DevBox",
        title: "Remote NoShell Worker",
      },
      nativeTaskRef: null,
      prompt: "Build firmware",
      title: "Remote NoShell Worker",
      model: "gpt-6.3-astra",
      status: "running",
      watchdog,
      result: null,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
    };

    const rawLiveClearedRemote = {
      ...makeRawWaitingShell("worker-remote-live-cleared", REMOTE_ENV, true),
      watchdog: null,
    };
    const presentedLiveClearedRemote = presentThreadShell(REMOTE_ENV, rawLiveClearedRemote);
    const staleSubagentWithLiveClearedShell: OrchestrationV2Subagent = {
      ...remoteSyncedSubagent,
      id: NodeId.make("task-remote-live-cleared"),
      remoteChild: {
        environmentId: REMOTE_ENV,
        threadId: presentedLiveClearedRemote.id,
        label: "GCP-DevBox",
        title: "Remote Live Cleared Worker",
      },
      title: "Remote Live Cleared Worker",
      // Stale alert still lingering on subagent record while connected childShell has watchdog cleared.
      watchdog,
    };

    const allThreadShellByKey = new Map<string, EnvironmentThreadShell>([
      [`${ENV}:${presentedDescendant.id}`, presentedDescendant],
      [`${REMOTE_ENV}:${presentedRemote.id}`, presentedRemote],
      [`${REMOTE_ENV}:${presentedLiveClearedRemote.id}`, presentedLiveClearedRemote],
    ]);

    const cards = deriveProjectWorkerCards({
      scope: "project",
      coordinatorThread: coordinator,
      coordinatorProjection: {
        thread: coordinator,
        runs: [],
        nodes: [],
        subagents: [remoteSyncedSubagent, staleSubagentWithLiveClearedShell],
        runtimeRequests: [],
        plans: [],
        checkpoints: [],
      } as unknown as ThreadStructure,
      descendantSubagents: [rawDescendant],
      projectThreads: [coordinator, presentedProjectWorker],
      allThreadShellByKey,
      hostEnvironmentId: ENV,
      ownEnvironmentsById: new Map([
        [ENV, { label: "Local", connected: true }],
        [REMOTE_ENV, { label: "GCP-DevBox", connected: true }],
      ]),
    });

    const expectedAlert = {
      silentSince,
      alertedAt,
      wakeCount: 3,
      exhausted: true,
      lastWakeAt: alertedAt,
    };

    for (const id of [
      `${ENV}:worker-desc`,
      `${REMOTE_ENV}:worker-remote`,
      `${ENV}:worker-proj`,
      `${REMOTE_ENV}:worker-remote-noshell`,
    ]) {
      const card = cards.find((candidate) => candidate.id === id);
      expect(card, `card ${id}`).toBeDefined();
      expect(card?.active, `card ${id} active`).toBe(true);
      expect(card?.column, `card ${id} column`).toBe("running");
      expect(card?.watchdogAlert, `card ${id} watchdogAlert`).toEqual(expectedAlert);
    }

    // Connected live childShell with cleared watchdog MUST NOT be overridden by stale subagent.watchdog.
    const liveClearedCard = cards.find(
      (candidate) => candidate.id === `${REMOTE_ENV}:worker-remote-live-cleared`,
    );
    expect(liveClearedCard).toBeDefined();
    expect(liveClearedCard?.active).toBe(true);
    expect(liveClearedCard?.watchdogAlert).toBeNull();

    expect(resolveShellWatchdogAlert(presentedDescendant, false)).toBeNull();
    expect(
      resolveShellWatchdogAlert(
        makeShell({
          id: "worker-early",
          watchdog: { silentSince: silentSince as never, wakeCount: 1 as never },
        }),
        true,
      ),
    ).toBeNull();
    expect(formatWatchdogSilentMinutes(silentSince, Date.parse("2026-12-20T11:12:30.000Z"))).toBe(
      72,
    );
    expect(formatWatchdogSilentMinutes(silentSince, Date.parse("2026-12-20T10:00:10.000Z"))).toBe(
      1,
    );
  });
});
