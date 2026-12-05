import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  affectsAgentAttention,
  agentAttentionIdentity,
  resolveAgentAttention,
} from "./agentAttention.ts";

const THREAD_ID = ThreadId.make("attention-thread");
const NOW = "2026-09-04T12:00:00.000Z";

function thread(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: ProjectId.make("attention-project"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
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
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const attention = (overrides: Partial<OrchestrationV2ThreadShell>) =>
  resolveAgentAttention({
    environmentId: EnvironmentId.make("env"),
    thread: thread(overrides),
    project: { title: "Project" },
    pendingSubagentRequest: null,
  });

it("keeps only events that can change what a thread asks of the user", () => {
  assert.isTrue(affectsAgentAttention({ type: "runtime-request.updated" }));
  assert.isFalse(affectsAgentAttention({ type: "thread.pinned" }));
  assert.isFalse(affectsAgentAttention({ type: "thread.unsettled" }));
  assert.isFalse(
    affectsAgentAttention({ type: "thread.created", payload: { historyOrigin: "v1_import" } }),
  );
});

it("asks for approval, redacts failures, and ignores a new timestamp alone", () => {
  const waiting = attention({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
  });
  assert.strictEqual(waiting?.phase, "waiting_for_approval");
  assert.strictEqual(attention({ status: "failed" })?.detail, "The agent run failed.");

  const later = { ...waiting!, updatedAt: "2026-09-04T13:00:00.000Z" };
  assert.strictEqual(agentAttentionIdentity(later), agentAttentionIdentity(waiting));
  assert.notStrictEqual(agentAttentionIdentity(null), agentAttentionIdentity(waiting));
});
