import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationProjectShell,
  type OrchestrationProjectedTurnItem,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadProjection,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const fixtureNow = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const fixtureProjectId = ProjectId.make("project-v2");
export const fixtureThreadId = ThreadId.make("thread-v2");
const fixtureProviderInstanceId = ProviderInstanceId.make("codex");

export const fixtureProject: OrchestrationProjectShell = {
  id: fixtureProjectId,
  title: "Project",
  workspaceRoot: "/workspace/project",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
};

export const fixtureThreadShell: OrchestrationThreadShell = {
  id: fixtureThreadId,
  projectId: fixtureProjectId,
  title: "Thread",
  providerInstanceId: fixtureProviderInstanceId,
  modelSelection: { instanceId: fixtureProviderInstanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: fixtureThreadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: fixtureNow,
  updatedAt: fixtureNow,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};

export const fixtureProjection: OrchestrationThreadProjection = {
  thread: {
    id: fixtureThreadShell.id,
    projectId: fixtureThreadShell.projectId,
    title: fixtureThreadShell.title,
    providerInstanceId: fixtureThreadShell.providerInstanceId,
    modelSelection: fixtureThreadShell.modelSelection,
    runtimeMode: fixtureThreadShell.runtimeMode,
    interactionMode: fixtureThreadShell.interactionMode,
    branch: fixtureThreadShell.branch,
    worktreePath: fixtureThreadShell.worktreePath,
    activeProviderThreadId: fixtureThreadShell.activeProviderThreadId,
    lineage: fixtureThreadShell.lineage,
    forkedFrom: fixtureThreadShell.forkedFrom,
    createdBy: fixtureThreadShell.createdBy,
    creationSource: fixtureThreadShell.creationSource,
    createdAt: fixtureNow,
    updatedAt: fixtureNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: fixtureNow,
};

/** A completed user message row of `fixtureThreadId`, identified by its text. */
export function fixtureMessageRow(text: string, ordinal: number): OrchestrationProjectedTurnItem {
  const itemId = TurnItemId.make(text);
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: fixtureThreadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId: fixtureThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: fixtureNow,
      completedAt: fixtureNow,
      updatedAt: fixtureNow,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(text),
      inputIntent: "turn_start",
      text,
      attachments: [],
    },
  };
}

export const fixtureShellSnapshot: OrchestrationShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [fixtureProject],
  threads: [fixtureThreadShell],
  archivedThreads: [],
};
