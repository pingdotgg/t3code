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
  buildCoordinatorThreadTitle,
  classifyWorkerKanbanColumn,
  deriveProjectWorkerCards,
  groupWorkerCardsByColumn,
  isCoordinatorProviderEntry,
  isHardReadOnlyCoordinatorProvider,
  resolveProjectCoordinatorThread,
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
