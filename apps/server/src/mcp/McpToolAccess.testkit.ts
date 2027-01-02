import {
  type MessageId,
  ProjectId,
  RunId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const liveThreadShell = (
  id: ThreadId,
  modes: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly activeRunId?: RunId | null;
  } = {},
): OrchestrationV2ThreadShell => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id,
    projectId: ProjectId.make("project:mcp-test"),
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: modes.runtimeMode ?? "full-access",
    interactionMode: modes.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: modes.activeRunId === undefined ? RunId.make("run:mcp-test") : modes.activeRunId,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

/** The message a launch records for the run it starts. */
export const launchedMessage = (
  threadId: ThreadId,
  runId: RunId,
  initialMessage: { readonly messageId?: MessageId; readonly text: string },
): OrchestrationV2ConversationMessage => ({
  id: initialMessage.messageId!,
  threadId,
  runId,
  nodeId: null,
  role: "user",
  text: initialMessage.text,
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "mcp",
  createdAt: EPOCH,
  updatedAt: EPOCH,
});

/** The real thread service, with some of its reads answered by the test. */
export const threadsLayer = (reads: Partial<ThreadManagement.ThreadManagementService["Service"]>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({ ...real, ...reads }),
    ),
  ).pipe(
    Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "mcp-tool-access-threads" })),
  );

export const liveThreadsLayer = threadsLayer({
  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
});

/**
 * Threads whose active run was started by one prompt, for code that asks what sent it.
 * `shell` overrides fields of every thread's shell.
 */
export const threadRunLayer = (run: {
  readonly runId: RunId;
  readonly userMessageId: MessageId;
  readonly runtimeMode: RuntimeMode;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
}) =>
  threadsLayer({
    getThreadShell: (threadId) =>
      Effect.succeed({
        ...liveThreadShell(threadId, { activeRunId: run.runId, runtimeMode: run.runtimeMode }),
        ...run.shell,
      }),
    getThreadRecords: () =>
      Effect.succeed({
        runs: [{ id: run.runId, ordinal: 1, startedAt: EPOCH, userMessageId: run.userMessageId }],
        messages: [
          {
            id: run.userMessageId,
            createdBy: "user",
            creationSource: "web",
            scheduledTaskId: run.scheduledTaskId,
            createdAt: EPOCH,
            updatedAt: EPOCH,
          },
        ],
        turnItems: [],
      } as never),
  });

export const idleThreadProjection = (
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadProjection => {
  const {
    status: _status,
    activeRunId: _activeRunId,
    latestRunId: _latestRunId,
    pendingRuntimeRequest: _pendingRuntimeRequest,
    latestVisibleMessage: _latestVisibleMessage,
    latestUserMessageAt: _latestUserMessageAt,
    hasActionableProposedPlan: _hasActionableProposedPlan,
    itemCount: _itemCount,
    visibleItemCount: _visibleItemCount,
    lastVisitedAt,
    ...thread
  } = shell;
  return {
    thread: { ...thread, lastVisitedAt: lastVisitedAt ?? null },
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
    updatedAt: shell.updatedAt,
  };
};
