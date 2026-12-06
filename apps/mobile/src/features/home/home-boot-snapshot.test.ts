import { isListedSettledThread } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  isOlderSettledThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, expect, it } from "vite-plus/test";

import {
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "../../persistence/boot-snapshot";
import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import {
  captureHomeFirstScreenSnapshot,
  readHomeBootFirstScreenSync,
  resetHomeBootFirstScreenCacheForTests,
} from "./home-boot-snapshot";

function makeProject(envId: string, projectId: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(envId),
    id: ProjectId.make(projectId),
    title: `Project ${projectId}`,
    workspaceRoot: `/workspace/${projectId}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function makeThread(envId: string, projectId: string, id: string): EnvironmentThreadShell {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const threadId = ThreadId.make(id);
  return {
    environmentId: EnvironmentId.make(envId),
    connectionPhase: "offline",
    id: threadId,
    projectId: ProjectId.make(projectId),
    title: `Thread ${id}`,
    providerInstanceId,
    modelSelection: {
      instanceId: providerInstanceId,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      rootThreadId: threadId,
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
    providerInstanceHistory: [providerInstanceId],
    goal: null,
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T01:00:00.000Z",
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
      id: threadId,
      projectId,
      lineage: { relationshipToParent: null },
      delegatedFrom: null,
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-01-15T12:00:00.000Z"),
    } as unknown as EnvironmentThreadShell["source"],
  };
}

function makeThreadListItem(thread: EnvironmentThreadShell): ThreadListV2ListItem {
  return {
    type: "v2-thread",
    key: `v2-thread:${thread.environmentId}:${thread.id}`,
    item: {
      thread,
      variant: "card",
      snoozed: false,
      pinned: thread.pinnedAt !== null,
      wokeAt: null,
      isLast: false,
    },
    timeLabel: "1m",
    snoozeWakeLabelText: undefined,
    snoozePresetMinute: undefined,
    showTrailingDivider: true,
    hasQueuedMessages: false,
    reorderSupported: false,
    canMoveUp: false,
    canMoveDown: false,
  };
}

afterEach(() => {
  resetBootSnapshotMemoryCacheForTests();
  resetHomeBootFirstScreenCacheForTests();
});

// The Home list runs these predicates on boot rows at launch; a settledAt that came back from
// JSON as a string makes them throw.
it("round-trips settledAt so the settled shelf predicates work on boot rows", () => {
  const project = makeProject("env-1", "proj-1");
  const snapshot = captureHomeFirstScreenSnapshot({
    filterKey: "all:all",
    items: [makeThreadListItem(makeThread("env-1", "proj-1", "settled-1"))],
    layout: { workingCount: 0, snoozedCount: 0, settledCount: 1 },
    projectByKey: new Map([[scopedProjectKey(project.environmentId, project.id), project]]),
    settlementEnvironmentIds: new Set([project.environmentId]),
  });
  updateBootSnapshot({ homeFirstScreen: snapshot });
  resetHomeBootFirstScreenCacheForTests();

  const source = readHomeBootFirstScreenSync("all:all")!.threads[0]!.source;
  expect(isOlderSettledThreadShell(source, Date.parse("2026-02-01T00:00:00.000Z"))).toBe(true);
  expect(isListedSettledThread(source, { settledAt: "2026-02-01T00:00:00.000Z" })).toBe(false);
  expect(isListedSettledThread(source, { settledAt: "2026-01-01T00:00:00.000Z" })).toBe(true);
});
