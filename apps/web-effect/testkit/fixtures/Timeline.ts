import {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

// Each piece is written in its encoded form (plain string ids) and decoded as the client
// decodes the wire, so a fixture can't leave out a field the schema requires.

type TurnItemEncoded = (typeof OrchestrationV2ProjectedTurnItem.Encoded)["item"];
type ItemBaseKey =
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt";
/** One turn item's own fields, checked against its `type`; `item` fills the shared ones. */
export type TurnItemFields = TurnItemEncoded extends infer Item
  ? Item extends { readonly type: string }
    ? Omit<Item, ItemBaseKey> & { readonly [K in ItemBaseKey & keyof Item]?: Item[K] }
    : never
  : never;

const decodeThread = Schema.decodeSync(OrchestrationV2AppThread);
const decodeRun = Schema.decodeSync(OrchestrationV2Run);
const decodeMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const decodeCheckpointScope = Schema.decodeSync(OrchestrationV2CheckpointScope);
const decodeCheckpoint = Schema.decodeSync(OrchestrationV2Checkpoint);
const decodeProviderSession = Schema.decodeSync(OrchestrationV2ProviderSession);
const decodeProviderThread = Schema.decodeSync(OrchestrationV2ProviderThread);

/** 2026-11-01 12:00 plus `seconds`. */
export const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 12, 0, seconds));

export const appThread = (
  threadId: string,
  fields: Partial<typeof OrchestrationV2AppThread.Encoded> = {},
) =>
  decodeThread({
    id: threadId,
    projectId: "proj-1",
    title: "Timeline thread",
    providerInstanceId: "devReplay",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    deletedAt: null,
    ...fields,
  });

/** An empty projection of `threadId`, under `fields`. */
export const projection = (
  threadId: string,
  fields: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => ({
  thread: appThread(threadId),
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
  updatedAt: at(0),
  ...fields,
});

export const run = (
  threadId: string,
  id: string,
  ordinal: number,
  status: (typeof OrchestrationV2Run.Encoded)["status"],
  userMessageId: string,
  fields: Partial<typeof OrchestrationV2Run.Encoded> = {},
) =>
  decodeRun({
    id,
    threadId,
    ordinal,
    providerInstanceId: "devReplay",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: null,
    status,
    queuePosition: status === "queued" ? 1 : null,
    requestedAt: at(0),
    startedAt: status === "queued" ? null : at(0),
    completedAt: status === "queued" ? null : at(12),
    checkpointId: null,
    contextHandoffId: null,
    ...fields,
  });

export const userMessage = (threadId: string, id: string, runId: string, text: string) =>
  decodeMessage({
    id,
    threadId,
    runId,
    nodeId: null,
    role: "user",
    text,
    attachments: [],
    streaming: false,
    createdAt: at(0),
    updatedAt: at(0),
    createdBy: "user",
    creationSource: "web",
  });

export const checkpointScope = (threadId: string, id: string) =>
  decodeCheckpointScope({
    id,
    threadId,
    runId: null,
    nodeId: "node-root",
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/repo",
    createdAt: at(0),
  });

export const checkpoint = (threadId: string, id: string, scopeId: string) =>
  decodeCheckpoint({
    id,
    threadId,
    scopeId,
    runId: null,
    nodeId: "node-root",
    parentCheckpointId: null,
    ordinalWithinScope: 0,
    appRunOrdinal: null,
    ref: `refs/t3/checkpoints/${id}`,
    status: "ready",
    files: [],
    capturedAt: at(0),
  });

const decodeItem = Schema.decodeUnknownSync(OrchestrationV2ProjectedTurnItem);

/** A visible turn item at `ordinal`, completed in run-1 at that second. */
export const item = (threadId: string, ordinal: number, fields: TurnItemFields) =>
  decodeItem({
    position: ordinal,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: fields.id,
    item: {
      threadId,
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed",
      title: null,
      ordinal,
      startedAt: at(ordinal),
      completedAt: at(ordinal),
      updatedAt: at(ordinal),
      ...fields,
    },
  });

/** A provider that supports nothing optional, for fixtures that only need a session to exist. */
const minimalCapabilities: (typeof OrchestrationV2ProviderSession.Encoded)["capabilities"] = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: false,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "weak",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: false,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
};

export const providerSession = (
  fields: Partial<typeof OrchestrationV2ProviderSession.Encoded> = {},
) =>
  decodeProviderSession({
    id: "session-1",
    driver: "devReplay",
    providerInstanceId: "devReplay",
    status: "ready",
    cwd: "/repo",
    model: "showcase",
    capabilities: minimalCapabilities,
    createdAt: at(0),
    updatedAt: at(0),
    lastError: null,
    ...fields,
  });

/** The provider's conversation behind `threadId`, active in the Replay instance. */
export const providerThread = (
  threadId: string,
  id: string,
  fields: Partial<typeof OrchestrationV2ProviderThread.Encoded> = {},
) =>
  decodeProviderThread({
    id,
    driver: "devReplay",
    providerInstanceId: "devReplay",
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    ...fields,
  });
