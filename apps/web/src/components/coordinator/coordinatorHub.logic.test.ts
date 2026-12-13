import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  backgroundTasksForBanner,
  coordinatorRowRuntime,
  buildCoordinatorThreadTitle,
  classifyWorkerKanbanColumn,
  deriveProjectWorkerCards,
  groupWorkerCardsByColumn,
  isCoordinatorProviderEntry,
  isHardReadOnlyCoordinatorProvider,
  resolveCoordinatorProviderCandidate,
  resolveProjectCoordinatorThread,
  sidebarCoordinators,
  stripCoordinatorTitlePrefix,
} from "./coordinatorHub.logic";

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
    expect(result.byProject.get("demo")).toEqual({ latest, attention: "attention" });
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
      sidebarCoordinators([group], [lead], {}, providers).byProject.get("demo")?.attention,
    ).toBe("failed");
    expect(
      sidebarCoordinators(
        [group],
        [{ ...lead, hasPendingUserInput: true }],
        {},
        providers,
      ).byProject.get("demo")?.attention,
    ).toBe("attention");
  });
});

describe("coordinator background work", () => {
  const tasks = [{ kind: "subagent", taskId: "child" }] as const;

  it("only hides a worker-only roster while the board is visible", () => {
    expect(backgroundTasksForBanner(tasks, true)).toEqual([]);
    expect(backgroundTasksForBanner(tasks, false)).toBe(tasks);
    const mixed = [...tasks, { kind: "command", taskId: "build", awaited: true }] as const;
    expect(backgroundTasksForBanner(mixed, true)).toBe(mixed);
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
  it("detects dedicated read-only Antigravity and Claude Coordinator provider instances", () => {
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
    const codexCoordinator = {
      instanceId: ProviderInstanceId.make("codex-coordinator"),
      displayName: "Codex Coordinator",
      driverKind: ProviderDriverKind.make("codex"),
    } as const;

    expect(isCoordinatorProviderEntry(antigravityCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(antigravityCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularAntigravity)).toBe(false);
    expect(isCoordinatorProviderEntry(claudeCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(claudeCoordinator)).toBe(true);
    expect(isHardReadOnlyCoordinatorProvider(regularClaude)).toBe(false);
    expect(isHardReadOnlyCoordinatorProvider(codexCoordinator)).toBe(false);
    expect(buildCoordinatorThreadTitle("Project FOC")).toBe("[Coordinator] Project FOC");
    expect(stripCoordinatorTitlePrefix("[Coordinator] Project FOC")).toBe("Project FOC");
    expect(stripCoordinatorTitlePrefix("Custom topic")).toBe("Custom topic");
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
});
