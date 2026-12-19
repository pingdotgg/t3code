import {
  DEFAULT_THREAD_CONTINUITY_CONFIG,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ContinuitySnapshotResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { filterContinuityItems, mergeMultiEnvironmentContinuity } from "./threadContinuity.ts";

function makeShell(
  envId: string,
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: EnvironmentId.make(envId),
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: `Thread ${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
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
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: "2026-12-19T12:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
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
    source: {} as never,
    ...overrides,
  };
}

describe("threadContinuity client state", () => {
  it("counts each (environmentId, rootThreadId) once, separates unbound alerts, and keeps offline fallbacks out of can_resume", () => {
    const serverSnapshot: ContinuitySnapshotResult = {
      policyVersion: "v1",
      config: DEFAULT_THREAD_CONTINUITY_CONFIG,
      reconciledAt: "2026-12-19T12:00:00.000Z",
      partialCoverage: false,
      partialCoverageReason: null,
      activePilotCount: 0,
      items: [
        {
          threadId: ThreadId.make("t1"),
          rootThreadId: ThreadId.make("t1"),
          projectId: ProjectId.make("proj-1"),
          projectName: "Atlas",
          title: "Fix search",
          branch: "fix/search",
          worktreePath: "/wt/1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerDriver: "codex",
          latestRunId: null,
          latestRunStatus: "completed",
          lastActivityAt: "2026-12-19T12:00:00.000Z",
          destination: "can_resume",
          primaryCause: "premature_return",
          primaryReason: "eligible_for_resume",
          secondaryReasons: [],
          ownerKind: "continuity_pilot",
          explanation: "Eligible",
          nextStepLabel: "Run tests",
          canAutoAdmitInPilot: false,
          pilotBlockReason: "pilot_paused",
          providerPilotSupported: true,
          contract: null,
          workspace: null,
          lastDecisionId: null,
          lastDecisionOutcome: null,
          lastFeedbackVerdict: null,
          childCount: 2,
          pullRequestCount: 1,
        },
        {
          threadId: ThreadId.make("t1-dup"),
          rootThreadId: ThreadId.make("t1"),
          projectId: ProjectId.make("proj-1"),
          projectName: "Atlas",
          title: "Duplicate root",
          branch: "fix/search",
          worktreePath: "/wt/1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerDriver: "codex",
          latestRunId: null,
          latestRunStatus: "completed",
          lastActivityAt: "2026-12-19T12:00:00.000Z",
          destination: "waiting",
          primaryCause: "legitimate_wait",
          primaryReason: "native_owner_active",
          secondaryReasons: [],
          ownerKind: "provider_goal",
          explanation: "Dup",
          nextStepLabel: null,
          canAutoAdmitInPilot: false,
          pilotBlockReason: null,
          providerPilotSupported: true,
          contract: null,
          workspace: null,
          lastDecisionId: null,
          lastDecisionOutcome: null,
          lastFeedbackVerdict: null,
          childCount: 0,
          pullRequestCount: 0,
        },
      ],
      unboundAlerts: [
        {
          id: "alert-1",
          kind: "schedule_auto_disabled",
          title: "Schedule paused",
          detail: "Failed 10 times",
          severity: "warn",
          createdAt: "2026-12-19T12:00:00.000Z",
        },
      ],
      causeMetrics: [],
      openEpisodes: 1,
      indeterminateEpisodes: 0,
    };

    const merged = mergeMultiEnvironmentContinuity(
      [
        {
          environmentId: EnvironmentId.make("env-1"),
          environmentLabel: "Local",
          connected: true,
          snapshot: serverSnapshot,
        },
        {
          environmentId: EnvironmentId.make("env-2"),
          environmentLabel: "VPS",
          connected: false,
          snapshot: null,
          fallbackShells: [makeShell("env-2", "remote-1")],
        },
      ],
      "2026-12-19T12:00:00.000Z",
    );

    expect(merged.counts.all).toBe(2);
    expect(merged.counts.can_resume).toBe(1);
    expect(merged.counts.waiting).toBe(1);
    expect(merged.unboundAlerts).toHaveLength(1);
    expect(merged.partialCoverage).toBe(true);
    expect(merged.partialCoverageEnvironments).toEqual(["VPS"]);
    expect(
      filterContinuityItems(merged.items, {
        destination: "can_resume",
        environmentId: null,
        projectId: null,
        query: "search",
      }),
    ).toHaveLength(1);
  });
});
