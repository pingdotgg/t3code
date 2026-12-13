import * as NodeSqlite from "node:sqlite";

import { assert, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  CommandId,
  CheckpointId,
  ContextTransferId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadShellSnapshot,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ThreadPullRequestLink,
  isLiveSubagentShell,
  isListedThreadLineage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeInstance = ProviderInstanceId.make("claudeAgent");
const claudeModel: ModelSelection = { instanceId: claudeInstance, model: "claude-sonnet-4-6" };
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const DEFAULT_AT = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
const DEFAULT_AT_ISO = DateTime.formatIso(DEFAULT_AT);
const idsOf = <T extends { readonly id: string }>(rows: ReadonlyArray<T>) =>
  rows.map((row) => row.id);
const srcIdsOf = (rows: ReadonlyArray<{ readonly sourceItemId: TurnItemId }>) =>
  rows.map((row) => String(row.sourceItemId));
const ordsOf = (rows: ReadonlyArray<{ readonly ordinal: number }>) =>
  rows.map((row) => row.ordinal);
const rowTexts = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
  rows.map((r) =>
    r.item.type === "user_message" || r.item.type === "assistant_message"
      ? r.item.text
      : r.item.type,
  );

let eventCounter = 0;
const nextEventId = (prefix = "ev") => EventId.make(`${prefix}:${++eventCounter}`);

type PayloadOf<T extends OrchestrationV2DomainEvent["type"]> =
  OrchestrationV2DomainEvent extends infer E
    ? E extends { readonly type: infer U; readonly payload: infer P }
      ? T extends U
        ? P
        : never
      : never
    : never;
type WithAt<T> = Partial<T> & { readonly at?: DateTime.Utc };
type ThreadPayload = PayloadOf<"thread.created">;
type RunPayload = PayloadOf<"run.created">;
type ThreadEventType = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: ThreadPayload }
>["type"];
type TurnItemOf<T extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: T }
>;
type TurnItemBase = {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: OrchestrationV2TurnItem["nativeItemRef"];
  readonly parentItemId: TurnItemId | null;
  readonly ordinal: number;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
};

const subagentLineage = (parentThreadId: ThreadId, rootThreadId = parentThreadId) => ({
  parentThreadId,
  relationshipToParent: "subagent" as const,
  rootThreadId,
});
const isLiveStatus = (s: string) =>
  s === "pending" || s === "running" || s === "waiting" || s === "idle";
const idSet = (rows: ReadonlyArray<{ readonly sourceItemId: TurnItemId }>) =>
  new Set(rows.map((row) => String(row.sourceItemId)));
const assertIdSet = (
  ids: ReadonlySet<string>,
  expect: { readonly has?: ReadonlyArray<string>; readonly lacks?: ReadonlyArray<string> },
) => {
  for (const id of expect.has ?? []) assert.isTrue(ids.has(id), `Expected set to contain ${id}`);
  for (const id of expect.lacks ?? []) assert.isFalse(ids.has(id), `Expected set to omit ${id}`);
};
const ordinalsFrom = (first: number, length: number) =>
  Array.from({ length }, (_, index) => first + index);
const cursorOf = (
  sourceThreadId: ThreadId,
  sourceItemId: string,
  position: number,
  extra?: Partial<
    Omit<
      Parameters<typeof encodeThreadHistoryCursor>[0],
      "sourceThreadId" | "sourceItemId" | "position"
    >
  >,
) =>
  encodeThreadHistoryCursor({
    snapshotSequence: 0,
    sourceThreadId,
    sourceItemId,
    position,
    ...extra,
  });

const emit = Effect.fn("test.emit")(function* <T extends OrchestrationV2DomainEvent["type"]>(
  type: T,
  threadId: ThreadId,
  payload: PayloadOf<T>,
  occurredAt: DateTime.Utc,
  extra?: {
    readonly runId?: RunId | null;
    readonly nodeId?: NodeId | null;
    readonly driver?: ProviderDriverKind;
    readonly providerInstanceId?: ProviderInstanceId;
  },
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: nextEventId(type),
    type,
    threadId,
    occurredAt,
    payload,
    ...(extra?.runId != null ? { runId: extra.runId } : {}),
    ...(extra?.nodeId != null ? { nodeId: extra.nodeId } : {}),
    ...(extra?.driver === undefined ? {} : { driver: extra.driver }),
    ...(extra?.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: extra.providerInstanceId }),
  } as OrchestrationV2DomainEvent);
  return payload;
});

const NULL_ITEM_LINKS = {
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
} as const;

const putThread = (
  id: ThreadId,
  overrides: WithAt<ThreadPayload> = {},
  occurredAt?: DateTime.Utc,
) => {
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: ThreadPayload = {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:test"),
    title: String(id),
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...rest,
  };
  return emit("thread.created", id, p, occurredAt ?? p.createdAt);
};

const putFork = (
  forkId: ThreadId,
  parentId: ThreadId,
  runId: RunId,
  overrides: WithAt<ThreadPayload> & {
    readonly rootId?: ThreadId;
    readonly sideChat?: boolean;
  } = {},
  occurredAt?: DateTime.Utc,
) => {
  const { rootId = parentId, sideChat, ...rest } = overrides;
  return putThread(
    forkId,
    {
      lineage: {
        parentThreadId: parentId,
        relationshipToParent: "fork",
        rootThreadId: rootId,
        ...(sideChat === undefined ? {} : { sideChat }),
      },
      forkedFrom: { type: "run", threadId: parentId, runId },
      ...rest,
    },
    occurredAt,
  );
};

const makeItemBase = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<TurnItemBase> = {},
): TurnItemBase => {
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "completed";
  return {
    id: TurnItemId.make(rawId),
    threadId,
    ...NULL_ITEM_LINKS,
    ordinal: 1,
    status,
    title: null,
    startedAt: at,
    completedAt: isLiveStatus(status) ? null : at,
    updatedAt: at,
    ...rest,
  };
};

const putThreadEvent = (type: ThreadEventType, p: ThreadPayload, occurredAt = p.updatedAt) =>
  emit(type, p.id, p, occurredAt);

const putRun = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<RunPayload> = {},
  type: "run.created" | "run.updated" = "run.created",
  occurredAt?: DateTime.Utc,
) => {
  const id = RunId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "completed";
  const p: RunPayload = {
    id,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at,
    startedAt: status === "queued" || status === "preparing" ? null : at,
    completedAt: ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(status)
      ? at
      : null,
    checkpointId: null,
    contextHandoffId: null,
    ...rest,
  };
  return emit(type, threadId, p, occurredAt ?? overrides.at ?? p.requestedAt, {
    runId: id,
    nodeId: p.rootNodeId,
    driver,
    providerInstanceId: p.providerInstanceId,
  });
};

const updRun = (run: RunPayload, patch: WithAt<RunPayload>, occurredAt?: DateTime.Utc) =>
  putRun(run.threadId, patch.id ?? run.id, { ...run, ...patch }, "run.updated", occurredAt);

const putAttempt = (
  threadId: ThreadId,
  runId: RunId,
  rawId: string,
  overrides: WithAt<PayloadOf<"run-attempt.created">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = RunAttemptId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "completed";
  const p: PayloadOf<"run-attempt.created"> = {
    id,
    runId,
    attemptOrdinal: 1,
    rootNodeId: NodeId.make(`node:${id}`),
    providerInstanceId,
    providerThreadId: ProviderThreadId.make(`provider-thread:${id}`),
    providerTurnId: null,
    reason: "initial",
    status,
    startedAt: at,
    completedAt: status === "running" ? null : at,
    ...rest,
  };
  return emit("run-attempt.created", threadId, p, occurredAt ?? p.startedAt ?? at, {
    runId,
    nodeId: p.rootNodeId,
    driver,
  });
};

const putNode = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"node.updated">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = NodeId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "completed";
  const p: PayloadOf<"node.updated"> = {
    id,
    threadId,
    runId: null,
    rootNodeId: id,
    parentNodeId: null,
    kind: "root_turn",
    status,
    countsForRun: rest.kind === undefined || rest.kind === "root_turn",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: at,
    completedAt: status === "running" ? null : at,
    ...rest,
  };
  return emit("node.updated", threadId, p, occurredAt ?? p.startedAt ?? at, {
    runId: p.runId,
    nodeId: id,
    driver,
  });
};

const putProviderSession = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"provider-session.attached">> = {},
  type: "provider-session.attached" | "provider-session.updated" = "provider-session.attached",
  occurredAt?: DateTime.Utc,
) => {
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: PayloadOf<"provider-session.attached"> = {
    id: ProviderSessionId.make(rawId),
    driver,
    providerInstanceId,
    status: "ready",
    cwd: "/workspace",
    model: modelSelection.model,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: at,
    updatedAt: at,
    lastError: null,
    ...rest,
  };
  return emit(type, threadId, p, occurredAt ?? p.updatedAt, {
    driver: p.driver,
    providerInstanceId: p.providerInstanceId,
  });
};

const putProviderThread = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"provider-thread.updated">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: PayloadOf<"provider-thread.updated"> = {
    id: ProviderThreadId.make(rawId),
    appThreadId: threadId,
    driver,
    providerInstanceId,
    providerSessionId: null,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    ...rest,
  };
  return emit("provider-thread.updated", threadId, p, occurredAt ?? p.updatedAt, {
    driver: p.driver,
    providerInstanceId: p.providerInstanceId,
  });
};

const putProviderTurn = (
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"provider-turn.updated">> & {
    readonly driver?: ProviderDriverKind;
  } = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = ProviderTurnId.make(rawId);
  const { at = DEFAULT_AT, driver: eventDriver = driver, ...rest } = overrides;
  const status = rest.status ?? "completed";
  const p: PayloadOf<"provider-turn.updated"> = {
    id,
    providerThreadId,
    nodeId: NodeId.make(`node:${id}`),
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: 1,
    status,
    startedAt: at,
    completedAt: status === "running" ? null : at,
    ...rest,
  };
  return emit("provider-turn.updated", threadId, p, occurredAt ?? p.startedAt ?? at, {
    nodeId: p.nodeId,
    driver: eventDriver,
  });
};

const putMessage = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"message.updated">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = MessageId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const role = rest.role ?? "user";
  const p: PayloadOf<"message.updated"> = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    role,
    text: `body:${id}`,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: at,
    updatedAt: at,
    ...rest,
  };
  return emit("message.updated", threadId, p, occurredAt ?? p.updatedAt, {
    runId: p.runId,
    nodeId: p.nodeId,
  });
};

const putTurnItem = <T extends OrchestrationV2TurnItem>(p: T, occurredAt = p.updatedAt) =>
  emit("turn-item.updated", p.threadId, p, occurredAt, {
    runId: p.runId,
    nodeId: p.nodeId,
    driver,
    providerInstanceId,
  }) as Effect.Effect<T, ProjectionStore.ProjectionStoreV2Error, ProjectionStore.ProjectionStoreV2>;

const putUserItem = (
  threadId: ThreadId,
  id: string,
  messageId: string,
  text: string,
  overrides: WithAt<TurnItemOf<"user_message">> = {},
  occurredAt?: DateTime.Utc,
) =>
  putTurnItem(
    {
      ...makeItemBase(threadId, id, overrides),
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(messageId),
      inputIntent: "turn_start",
      text,
      attachments: [],
      ...overrides,
    },
    occurredAt,
  );

const putAssistantItem = (
  threadId: ThreadId,
  id: string,
  messageId: string,
  text: string,
  overrides: WithAt<TurnItemOf<"assistant_message">> = {},
  occurredAt?: DateTime.Utc,
) =>
  putTurnItem(
    {
      ...makeItemBase(threadId, id, overrides),
      type: "assistant_message",
      messageId: MessageId.make(messageId),
      text,
      streaming: false,
      ...overrides,
    },
    occurredAt,
  );

const putCommandItem = (
  threadId: ThreadId,
  id: string,
  overrides: WithAt<TurnItemOf<"command_execution">> = {},
  occurredAt?: DateTime.Utc,
) =>
  putTurnItem(
    {
      ...makeItemBase(threadId, id, overrides),
      type: "command_execution",
      input: "echo ok",
      ...overrides,
    },
    occurredAt,
  );

const putSubagentItem = (
  threadId: ThreadId,
  id: string,
  subagentId: NodeId,
  overrides: WithAt<TurnItemOf<"subagent">> = {},
  occurredAt?: DateTime.Utc,
) =>
  putTurnItem(
    {
      ...makeItemBase(threadId, id, overrides),
      type: "subagent",
      subagentId,
      origin: "app_owned",
      driver,
      providerInstanceId,
      childThreadId: null,
      prompt: "Do the work",
      result: null,
      ...overrides,
    },
    occurredAt,
  );

const putSubagent = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"subagent.updated">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = NodeId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "completed";
  const p: PayloadOf<"subagent.updated"> = {
    id,
    threadId,
    runId: null,
    parentNodeId: NodeId.make(`node:${id}:parent`),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Do the work",
    title: null,
    model: null,
    status,
    result: null,
    startedAt: at,
    completedAt: isLiveStatus(status) ? null : at,
    updatedAt: at,
    ...rest,
  };
  return emit("subagent.updated", threadId, p, occurredAt ?? p.updatedAt, {
    runId: p.runId,
    nodeId: id,
    driver: p.driver,
    providerInstanceId: p.providerInstanceId,
  });
};

const putRuntimeRequest = (
  threadId: ThreadId,
  nodeId: NodeId,
  rawId: string,
  overrides: WithAt<PayloadOf<"runtime-request.updated">> & { readonly runId?: RunId } = {},
  occurredAt?: DateTime.Utc,
) => {
  const { at = DEFAULT_AT, runId, ...rest } = overrides;
  const status = rest.status ?? "pending";
  const p: PayloadOf<"runtime-request.updated"> = {
    id: RuntimeRequestId.make(rawId),
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status,
    responseCapability: { type: "message" },
    createdAt: at,
    resolvedAt: status === "pending" ? null : at,
    ...rest,
  };
  return emit("runtime-request.updated", threadId, p, occurredAt ?? p.createdAt, {
    ...(runId === undefined ? {} : { runId }),
    nodeId,
    driver,
  });
};

const putCheckpointScope = (
  threadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"checkpoint-scope.created">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = CheckpointScopeId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: PayloadOf<"checkpoint-scope.created"> = {
    id,
    threadId,
    runId: RunId.make(`run:${id}`),
    nodeId: NodeId.make(`node:${id}`),
    parentScopeId: null,
    providerThreadId: null,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: "/workspace",
    createdAt: at,
    ...rest,
  };
  return emit("checkpoint-scope.created", threadId, p, occurredAt ?? p.createdAt, {
    runId: p.runId,
    nodeId: p.nodeId,
  });
};

const putCheckpoint = (
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  rawId: string,
  overrides: WithAt<PayloadOf<"checkpoint.captured">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = CheckpointId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: PayloadOf<"checkpoint.captured"> = {
    id,
    threadId,
    scopeId,
    runId: null,
    nodeId: NodeId.make(`node:${id}`),
    parentCheckpointId: null,
    ordinalWithinScope: 1,
    appRunOrdinal: 1,
    ref: CheckpointRef.make(`refs/t3/test/${id}`),
    status: "ready",
    files: [],
    capturedAt: at,
    ...rest,
  };
  return emit("checkpoint.captured", threadId, p, occurredAt ?? p.capturedAt, {
    runId: p.runId,
    nodeId: p.nodeId,
  });
};

const putContextTransfer = (
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"context-transfer.created">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const { at = DEFAULT_AT, ...rest } = overrides;
  const status = rest.status ?? "pending";
  const p: PayloadOf<"context-transfer.created"> = {
    id: ContextTransferId.make(rawId),
    type: "merge_back",
    sourceThreadId,
    targetThreadId: threadId,
    sourcePoint: { threadId: sourceThreadId },
    basePoint: null,
    sourceProviderInstanceId: providerInstanceId,
    targetProviderInstanceId: providerInstanceId,
    targetRunId: null,
    status,
    resolution: null,
    createdBy: "user",
    error: null,
    createdAt: at,
    updatedAt: at,
    consumedAt: status === "pending" ? null : at,
    ...rest,
  };
  return emit("context-transfer.created", threadId, p, occurredAt ?? p.createdAt);
};

const putContextHandoff = (
  threadId: ThreadId,
  toProviderThreadId: ProviderThreadId,
  rawId: string,
  overrides: WithAt<PayloadOf<"context-handoff.updated">> = {},
  occurredAt?: DateTime.Utc,
) => {
  const id = ContextHandoffId.make(rawId);
  const { at = DEFAULT_AT, ...rest } = overrides;
  const p: PayloadOf<"context-handoff.updated"> = {
    id,
    transferId: null,
    threadId,
    targetRunId: RunId.make(`run:${id}`),
    fromProviderThreadIds: [],
    toProviderThreadId,
    coveredRunOrdinals: { from: 1, to: 1 },
    strategy: "full_thread_summary",
    status: "ready",
    summaryMessageId: null,
    summaryText: `Summary ${id}`,
    createdByProviderInstanceId: providerInstanceId,
    createdAt: at,
    updatedAt: at,
    ...rest,
  };
  return emit("context-handoff.updated", threadId, p, occurredAt ?? p.updatedAt);
};

const getTurnWindow = Effect.fn("test.getTurnWindow")(function* (
  threadId: ThreadId,
  options?: {
    readonly deferWork?: "work" | "turn";
    readonly rowLimit?: number;
    readonly anchorItemId?: TurnItemId;
  },
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  return yield* store.getThreadSnapshotWindow(threadId, {
    rowLimit: options?.rowLimit ?? THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
    userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    deferWork: options?.deferWork ?? "turn",
    ...(options?.anchorItemId === undefined ? {} : { anchorItemId: options.anchorItemId }),
  });
});

type DeferredAnchor = {
  readonly sourceItemId: TurnItemId;
  readonly item: { readonly deferredWork?: { readonly cursor: string } };
};

const workPage = Effect.fn("test.workPage")(function* (threadId: ThreadId, anchor: DeferredAnchor) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  return yield* store.getThreadHistoryPage(
    threadId,
    anchor.item.deferredWork!.cursor,
    String(anchor.sourceItemId),
    false,
    "work",
  );
});

const drainWorkPages = Effect.fn("test.drainWorkPages")(function* (
  threadId: ThreadId,
  anchor: DeferredAnchor,
  opts?: {
    readonly assertDeferredTurn?: boolean;
    readonly assertDs?: boolean;
    readonly assertByteBudget?: boolean;
    readonly firstPage?: OrchestrationV2ThreadHistoryPage;
  },
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const anchorItemId = anchor.sourceItemId;
  const startCursor = anchor.item.deferredWork!.cursor;
  const [itemIds, messageIds, subagentIds, seen] = [
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
  ];
  let pages = 0;
  const addUnique = (set: Set<string>, id: string, check = true) => {
    if (check) assert.isFalse(set.has(id));
    set.add(id);
  };
  const collect = (page: OrchestrationV2ThreadHistoryPage) => {
    if (opts?.assertDeferredTurn) assert.isTrue(page.deferredTurn);
    if (opts?.assertByteBudget) {
      const wire = {
        items: page.items,
        messages: page.messages ?? [],
        subagents: page.subagents ?? [],
      };
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(wire), "utf8"),
        OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
    }
    for (const r of page.items) addUnique(itemIds, String(r.sourceItemId));
    for (const m of page.messages ?? []) addUnique(messageIds, String(m.id));
    for (const s of page.subagents ?? [])
      addUnique(subagentIds, String(s.id), !opts?.assertByteBudget);
    if (page.nextCursor !== null) {
      const d = decodeThreadHistoryCursor(page.nextCursor);
      if (opts?.assertDeferredTurn || opts?.assertByteBudget) assert.isTrue(d.dt);
      if (opts?.assertDs) assert.isTrue(d.ds);
    }
  };
  let cursor: string | null = startCursor;
  if (opts?.firstPage !== undefined) {
    seen.add(startCursor);
    collect(opts.firstPage);
    pages = 1;
    cursor = opts.firstPage.nextCursor;
  }
  while (cursor !== null) {
    addUnique(seen, cursor);
    pages += 1;
    const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
      threadId,
      cursor,
      String(anchorItemId),
      false,
      "work",
    );
    collect(page);
    cursor = page.nextCursor;
  }
  return { itemIds, messageIds, subagentIds, pages };
});

type ImageAttachment = {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
};

const putMsgWithItem = Effect.fn("test.putMsgWithItem")(function* (
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  ordinal: number,
  role: "user" | "assistant",
  text: string,
  opts?: {
    readonly messageId?: MessageId;
    readonly itemId?: TurnItemId;
    readonly inputIntent?: "turn_start" | "steer";
    readonly attachments?: ReadonlyArray<ImageAttachment>;
    readonly delivery?: "async";
  },
) {
  const k = role === "user" ? "u" : "a";
  const messageId = opts?.messageId ?? MessageId.make(`msg:${threadId}:${k}:${ordinal}`);
  const itemId = opts?.itemId ?? TurnItemId.make(`item:${threadId}:${k}:${ordinal}`);
  yield* putMessage(threadId, messageId, {
    runId,
    nodeId,
    role,
    text,
    attachments: opts?.attachments ?? [],
    creationSource: "web",
  });
  if (role === "user") {
    yield* putUserItem(threadId, itemId, messageId, text, {
      runId,
      nodeId,
      ordinal,
      inputIntent: opts?.inputIntent ?? "turn_start",
    });
  } else {
    yield* putAssistantItem(threadId, itemId, messageId, text, {
      runId,
      nodeId,
      ordinal,
      ...(opts?.delivery === undefined ? {} : { delivery: opts.delivery }),
    });
  }
  return { itemId, messageId };
});

const makeTurnBuilder = (threadId: ThreadId, startOrd = 0) => {
  let ord = startOrd;
  let curRun = RunId.make(`run:${threadId}:0`);
  let curNode = NodeId.make(`node:${threadId}:0`);
  let curPrompt = MessageId.make(`msg:${threadId}:u:0`);
  const run = Effect.fn("test.turnBuilder.run")(function* (
    tag: string,
    ordinal: number,
    extra?: WithAt<RunPayload>,
  ) {
    curRun = RunId.make(`run:${tag}`);
    curNode = NodeId.make(`node:${tag}`);
    curPrompt = MessageId.make(`msg:${tag}:u`);
    const created = yield* putRun(threadId, curRun, {
      ordinal,
      userMessageId: curPrompt,
      rootNodeId: curNode,
      ...extra,
    });
    return { runId: curRun, nodeId: curNode, promptId: curPrompt, run: created };
  });
  return {
    ord: () => ord,
    nextOrd: () => ++ord,
    run,
    prompt: (text: string) =>
      putUserItem(threadId, `item:${threadId}:u:${++ord}`, curPrompt, text, {
        runId: curRun,
        nodeId: curNode,
        ordinal: ord,
      }),
    user: (text: string, opts?: Parameters<typeof putMsgWithItem>[6]) =>
      putMsgWithItem(threadId, curRun, curNode, ++ord, "user", text, opts),
    asst: (text: string, opts?: Parameters<typeof putMsgWithItem>[6]) =>
      putMsgWithItem(threadId, curRun, curNode, ++ord, "assistant", text, opts),
    work: Effect.fn("test.turnBuilder.work")(function* (count: number) {
      const start = ord + 1;
      for (let i = 0; i < count; i += 1) {
        ord += 1;
        yield* putCommandItem(threadId, `item:${threadId}:cmd:${ord}`, {
          runId: curRun,
          nodeId: curNode,
          ordinal: ord,
          title: `step ${ord}`,
          input: `echo ${ord}`,
          output: "ok",
          exitCode: 0,
        });
      }
      return start;
    }),
    sub: Effect.fn("test.turnBuilder.sub")(function* (
      subId: NodeId,
      opts?: {
        readonly status?: "completed" | "running" | "idle";
        readonly prompt?: string;
        readonly title?: string;
        readonly workflow?: true;
        readonly remoteChild?: true;
        readonly repeats?: number;
      },
    ) {
      const status = opts?.status ?? "completed";
      const remoteChild = opts?.remoteChild
        ? {
            environmentId: EnvironmentId.make("env:defer-v2:remote"),
            threadId: ThreadId.make(`thread:defer-v2:remote:${subId}`),
            label: "Remote host",
          }
        : undefined;
      const common = {
        runId: curRun,
        title: opts?.title ?? `Subagent ${subId}`,
        prompt: opts?.prompt ?? "Inspect module",
        status,
        result: status === "completed" ? "Looks good" : null,
        ...(remoteChild ? { remoteChild } : {}),
      };
      yield* putSubagent(threadId, subId, {
        ...common,
        parentNodeId: curNode,
        model: modelSelection.model,
        ...(opts?.workflow ? { workflow: { phases: [], agents: [] } } : {}),
      });
      const itemIds: Array<TurnItemId> = [];
      for (let rep = 0; rep < (opts?.repeats ?? 1); rep += 1) {
        const itemId = TurnItemId.make(`item:${threadId}:sub:${++ord}`);
        itemIds.push(itemId);
        yield* putSubagentItem(threadId, itemId, subId, {
          ...common,
          nodeId: curNode,
          ordinal: ord,
        });
      }
      return itemIds;
    }),
    tool: (toolName: string) =>
      putTurnItem({
        ...makeItemBase(threadId, `item:${threadId}:tool:${++ord}`, {
          runId: curRun,
          nodeId: curNode,
          ordinal: ord,
          title: toolName,
        }),
        type: "dynamic_tool",
        toolName,
        input: null,
        output: "ok",
      }),
  };
};

const inTx = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(eff));

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

const traceSpans = () => {
  const spans: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  return { spans, tracer };
};

const queryPlan = Effect.fn("test.queryPlan")(function* (
  statement: string | undefined,
  params?: ReadonlyArray<unknown>,
) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows =
    params === undefined
      ? yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
      : yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, params);
  return rows.map((row) => row.detail);
});

const assertPlanMatches = Effect.fn("test.assertPlanMatches")(function* (
  statement: string | undefined,
  patterns: ReadonlyArray<string | RegExp>,
  opts?: {
    readonly params?: ReadonlyArray<unknown>;
    readonly forbid?: ReadonlyArray<string | RegExp>;
  },
) {
  const plan = yield* queryPlan(statement, opts?.params);
  const joined = plan.join("\n");
  for (const pat of patterns) {
    if (typeof pat === "string") assert.include(joined, pat);
    else
      assert.isTrue(
        plan.some((d) => pat.test(d)),
        `Expected ${pat} in:\n${joined}`,
      );
  }
  for (const pat of opts?.forbid ?? []) {
    if (typeof pat === "string") assert.notInclude(joined, pat);
    else
      assert.isFalse(
        plan.some((d) => pat.test(d)),
        `Unexpected ${pat} in:\n${joined}`,
      );
  }
  return plan;
});

const captureCompiled = Effect.fn("test.captureCompiled")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
  const value = yield* effect.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) => {
      statements.push(statement.compile());
      return Effect.succeed(statement);
    }),
  );
  return { value, statements };
});

const traced = Effect.fn("test.traced")(function* <A, E, R>(eff: Effect.Effect<A, E, R>) {
  const t = traceSqlStatements();
  return { value: yield* eff.pipe(Effect.withTracer(t.tracer)), ...t };
});

const findShell = Effect.fn("test.findShell")(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  return (yield* store.getShellSnapshot()).threads.find((t) => t.id === threadId);
});

const getSqlAndMemoryShells = Effect.fn("test.getSqlAndMemoryShells")(function* (
  threadId: ThreadId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const projection = yield* store.getThreadProjection(threadId);
  return {
    sqlShell: yield* findShell(threadId),
    memoryShell: ProjectionStore.threadShellFromProjection(projection),
    projection,
  };
});

const bothShells = Effect.fn("test.bothShells")(function* (threadId: ThreadId) {
  const { sqlShell, memoryShell } = yield* getSqlAndMemoryShells(threadId);
  assert.isDefined(sqlShell);
  return [sqlShell, memoryShell] as const;
});

const insertSqlRuns = Effect.fn("test.insertSqlRuns")(function* (
  threadId: ThreadId,
  runs: ReadonlyArray<Record<string, unknown>>,
  nowIso = DEFAULT_AT_ISO,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
    ) SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.ordinal'),
      COALESCE(json_extract(value, '$.providerInstanceId'), 'codex'),
      json_extract(value, '$.providerThreadId'), json_extract(value, '$.status'),
      COALESCE(json_extract(value, '$.requestedAt'), ${nowIso}),
      json_extract(value, '$.completedAt'), value
    FROM json_each(${encodeUnknownJsonString(runs)})`;
});

const insertSqlAttempts = Effect.fn("test.insertSqlAttempts")(function* (
  threadId: ThreadId,
  attempts: ReadonlyArray<Record<string, unknown>>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (
      attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
      provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
    ) SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'),
      COALESCE(json_extract(value, '$.attemptOrdinal'), 1), json_extract(value, '$.rootNodeId'),
      COALESCE(json_extract(value, '$.providerInstanceId'), ${providerInstanceId}),
      COALESCE(json_extract(value, '$.providerInstanceId'), ${providerInstanceId}),
      json_extract(value, '$.providerThreadId'), json_extract(value, '$.providerTurnId'),
      json_extract(value, '$.status'), value
    FROM json_each(${encodeUnknownJsonString(attempts)})`;
});

const insertSqlTurnItems = Effect.fn("test.insertSqlTurnItems")(function* (
  threadId: ThreadId,
  items: ReadonlyArray<Record<string, unknown>>,
  nowIso = DEFAULT_AT_ISO,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
      parent_item_id, ordinal, type, status, updated_at, payload_json
    ) SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'),
      json_extract(value, '$.nodeId'), json_extract(value, '$.providerThreadId'),
      json_extract(value, '$.providerTurnId'), json_extract(value, '$.parentItemId'),
      json_extract(value, '$.ordinal'), json_extract(value, '$.type'),
      COALESCE(json_extract(value, '$.status'), 'completed'),
      COALESCE(json_extract(value, '$.updatedAt'), ${nowIso}), value
    FROM json_each(${encodeUnknownJsonString(items)})`;
});

const sqlRunJson = (
  threadId: ThreadId,
  id: string,
  ordinal: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  threadId,
  ordinal,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: `message:${id}`,
  rootNodeId: `node:${id}`,
  activeAttemptId: null,
  status: "completed",
  requestedAt: DEFAULT_AT_ISO,
  startedAt: DEFAULT_AT_ISO,
  completedAt: DEFAULT_AT_ISO,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const sqlAttemptJson = (
  id: string,
  runId: string,
  rootNodeId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  runId,
  attemptOrdinal: 1,
  rootNodeId,
  providerInstanceId,
  providerThreadId: `provider-thread:${id}`,
  providerTurnId: null,
  reason: "initial",
  status: "superseded",
  startedAt: DEFAULT_AT_ISO,
  completedAt: DEFAULT_AT_ISO,
  ...overrides,
});

const sqlTurnItemJson = (
  threadId: ThreadId,
  id: string,
  ordinal: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  threadId,
  ...NULL_ITEM_LINKS,
  ordinal,
  status: "completed",
  title: null,
  startedAt: DEFAULT_AT_ISO,
  completedAt: DEFAULT_AT_ISO,
  updatedAt: DEFAULT_AT_ISO,
  type: "command_execution",
  input: "echo",
  output: "ok",
  exitCode: 0,
  ...overrides,
});

const appendRevisionEvent = Effect.fn("test.appendRevisionEvent")(function* (
  threadId: ThreadId,
  revision: number,
  nowIso = DEFAULT_AT_ISO,
  eventId = `event:${threadId}:revision:${revision}`,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (${eventId}, 'thread', ${threadId}, ${revision}, 'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2)`;
});

const assertVmStepsBounded = Effect.fn("test.assertVmStepsBounded")(function* (
  path: string,
  statements: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]>,
  mutate: (db: NodeSqlite.DatabaseSync) => void,
) {
  const sql = yield* SqlClient.SqlClient;
  using copy = new NodeSqlite.DatabaseSync(path);
  yield* sql`VACUUM INTO ${path}`;
  const runSteps = () =>
    statements.reduce((steps, [query, params]) => {
      const statement = copy.prepare(query);
      statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
      return steps + statement.stat("vmStep");
    }, 0);
  const fullSteps = runSteps();
  assert.isAbove(fullSteps, 0);
  mutate(copy);
  assert.isAtMost(fullSteps, runSteps() * 1.1);
});

const assertReadsThroughMessageOrdinalIndex = Effect.fn("assertReadsThroughMessageOrdinalIndex")(
  function* (statement: string | undefined, keys: ReadonlyArray<string>) {
    const plan = yield* queryPlan(statement);
    const search = plan.find((detail) =>
      detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
    );
    assert.isDefined(search, plan.join("\n"));
    for (const key of keys) assert.include(search, key);
    assert.isFalse(
      plan.some((detail) => detail.includes("TEMP B-TREE")),
      plan.join("\n"),
    );
  },
);

const seedClaudePruneBase = Effect.fn("test.seedClaudePruneBase")(function* (opts: {
  readonly prefix: string;
  readonly bgRun: RunId;
  readonly activeRun: RunId;
  readonly lastRunOrdinal: number;
  readonly bgTaskId: string;
  readonly offCount: number;
  readonly offPad: number;
  readonly offStartSec: number;
  readonly tailCount: number;
  readonly tailStartOrd: number;
  readonly tailStartSec: number;
}) {
  const threadId = ThreadId.make(`thread:${opts.prefix}`);
  const ptId = ProviderThreadId.make(`pt:${opts.prefix}`);
  const ts = (s: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, s));
  const cr = {
    providerInstanceId: claudeInstance,
    modelSelection: claudeModel,
    providerThreadId: ptId,
  };
  yield* putThread(threadId, {
    providerInstanceId: claudeInstance,
    modelSelection: claudeModel,
    activeProviderThreadId: ptId,
    at: ts(0),
  });
  yield* putProviderThread(threadId, ptId, {
    driver: claudeDriver,
    providerInstanceId: claudeInstance,
    lastRunOrdinal: opts.lastRunOrdinal,
    pendingBackgroundTasks: [{ kind: "command", taskId: opts.bgTaskId, runId: opts.bgRun }],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    at: ts(1),
  });
  const run = (
    id: RunId,
    ordinal: number,
    userMessageId: MessageId,
    sec: number,
    extra: WithAt<RunPayload> = {},
  ) => putRun(threadId, id, { ...cr, ordinal, userMessageId, at: ts(sec), ...extra });
  const msg = (
    id: MessageId,
    role: "user" | "assistant",
    runId: RunId | null,
    sec: number,
    extra: WithAt<PayloadOf<"message.updated">> = {},
  ) => putMessage(threadId, id, { role, runId, at: ts(sec), ...extra });
  const seedOffAndTail = Effect.fn("test.seedPruneItems")(function* (
    mid: (s: string) => MessageId,
  ) {
    for (let i = 0; i < opts.offCount; i += 1) {
      const p = String(i).padStart(opts.offPad, "0");
      const m = mid(`off-${p}`);
      const at = ts(opts.offStartSec + i);
      yield* msg(m, "assistant", opts.activeRun, opts.offStartSec + i);
      yield* putAssistantItem(threadId, `item:${opts.prefix}:off-${p}`, m, `Off-window step ${i}`, {
        runId: opts.activeRun,
        providerThreadId: ptId,
        ordinal: 10 + i,
        at,
      });
    }
    for (let i = 0; i < opts.tailCount; i += 1) {
      yield* putCommandItem(threadId, `item:${opts.prefix}:tail-${i}`, {
        runId: opts.activeRun,
        providerThreadId: ptId,
        ordinal: opts.tailStartOrd + i,
        input: `echo ${i}`,
        exitCode: 0,
        at: ts(opts.tailStartSec + i),
      });
    }
  });
  return { threadId, ptId, ts, cr, run, msg, seedOffAndTail };
});

const assertPrunedMessagesQueryPlan = Effect.fn("test.assertPrunedMessagesQueryPlan")(function* (
  statements: ReadonlyArray<string>,
) {
  const query = statements.find(
    (s) =>
      s.includes("orchestration_v2_projection_messages_latest_user_idx") &&
      s.includes("orchestration_v2_projection_messages_run_idx"),
  );
  assert.isDefined(query);
  assert.notInclude(query!, "$.workflowScript");
  assert.notInclude(query!, "orchestration_v2_projection_messages_delegated_task_idx");
  assert.isAtMost((query!.match(/\bUNION\b/g) ?? []).length + 1, 7);
  const plan = yield* queryPlan(query);
  const joined = plan.join("\n");
  for (const [re, expected] of [
    [/^SEARCH message USING INDEX sqlite_autoindex_orchestration_v2_projection_messages_1\b/, 3],
    [/^SEARCH run USING INDEX \w+ \(run_id=\?\)/, 1],
    [/^SEARCH message USING INDEX orchestration_v2_projection_messages_latest_user_idx\b/, 1],
    [/^SEARCH (?:message|candidate) USING INDEX orchestration_v2_projection_messages_run_idx\b/, 2],
  ] as const) {
    assert.equal(plan.filter((d) => re.test(d)).length, expected, joined);
  }
  assert.isFalse(
    plan.some(
      (d) =>
        d.includes("orchestration_v2_projection_messages_delegated_task_idx") ||
        d.includes("orchestration_v2_projection_messages_thread_created_idx"),
    ),
  );
  for (const d of plan.filter((x) => /\bSCAN\b/.test(x))) {
    assert.match(
      d,
      /^SCAN (?:(?:wanted|extra_run|active_run|target_run) VIRTUAL TABLE INDEX\b|\(subquery-\d+\)$|SUBQUERY \d+$)/,
      `Unexpected scan: ${d}\n${joined}`,
    );
  }
});

/** The shell index flags every live shell and matches its shells on the fields subscriber trims read. */
const assertShellIndexCoversShells = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* store.getShellSnapshot();
  const shells = snapshot.threads;
  const index = yield* store.listActiveShellIndex();
  const {
    value: activity,
    statements,
    queryTransactions,
    tracer,
  } = yield* traced(store.getAgentAwarenessSnapshot());
  const awareness = (thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"]) =>
    projectThreadAwarenessV2({
      environmentId: EnvironmentId.make("test"),
      project: { title: "Test" },
      thread,
    });
  const listed = shells.filter((t) => isListedThreadLineage(t.lineage));
  assert.deepEqual(activity.threads.map(awareness), listed.map(awareness));
  assert.deepEqual(
    activity.threads.map((t) => [t.id, t.projectId, t.latestRunCompletedAt]),
    listed.map((t) => [t.id, t.projectId, t.latestRunCompletedAt]),
  );
  assert.isFalse(statements.some((s) => /COUNT\(\*\)|GROUP BY/i.test(s)));
  assert.isTrue(queryTransactions.every((tx) => tx !== null));
  assert.equal(new Set(queryTransactions).size, 1);
  for (const shell of [...shells, ...snapshot.archivedThreads]) {
    const targeted = yield* store
      .getAgentAwarenessSnapshot(shell.id)
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(targeted.threads.map(awareness), [awareness(shell)]);
    assert.deepEqual(targeted.threads[0]?.archivedAt, shell.archivedAt);
  }
  // The relay reads this per thread event; the event log is not awareness state.
  assert.isFalse(statements.some((s) => /COUNT\(\*\)|GROUP BY|\borchestration_events\b/i.test(s)));

  const iso = (v: DateTime.Utc | null | undefined) => (v == null ? null : DateTime.formatIso(v));
  const trim = (
    r: Pick<
      ProjectionStore.ActiveShellIndexEntry,
      | "id"
      | "projectId"
      | "lineage"
      | "settledOverride"
      | "settledAt"
      | "pinnedAt"
      | "pinOrderKey"
      | "snoozedUntil"
    >,
  ) => [
    r.id,
    r.projectId,
    r.lineage,
    r.settledOverride,
    iso(r.settledAt),
    iso(r.pinnedAt),
    r.pinOrderKey ?? null,
    iso(r.snoozedUntil),
  ];
  assert.deepEqual(index.map(trim), shells.map(trim));
  shells.forEach((s, i) => {
    if (isLiveSubagentShell(s)) assert.isTrue(index[i]?.mayBeLive, s.id);
  });
});

const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(function* (
  suffix: string,
) {
  const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
  const runId = RunId.make(`run:${suffix}:rolled-back`);
  const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
  yield* putThread(threadId, { projectId: ProjectId.make(`project:${suffix}`) });
  const run = yield* putRun(threadId, runId, {
    userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
    rootNodeId,
    status: "running",
  });
  yield* putCommandItem(threadId, `item:${suffix}:rolled-back`, {
    runId,
    nodeId: rootNodeId,
    status: "running",
    title: "abandoned command",
    input: "sleep 60",
  });
  yield* updRun(run, { status: "rolled_back", completedAt: DEFAULT_AT });
  return threadId;
});

it.effect("routes full projection reads to readers and retains uncommitted writer state", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = yield* addRolledBackRecoveryCandidate("reader-routing");
    const parent = yield* store.getThreadProjection(parentId);
    const threadId = ThreadId.make("thread:reader-routing:fork");
    yield* putThread(threadId, {
      ...parent.thread,
      id: threadId,
      forkedFrom: { type: "run", threadId: parentId, runId: parent.runs[0]!.id },
    });
    // Historical forks use the timestamp fallback even when their source run is now rolled back.
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${threadId}`;
    const messageId = MessageId.make("message:reader-routing");
    yield* putMessage(threadId, messageId, {
      text: "Committed message",
      at: parent.thread.createdAt,
    });
    const { queries, trace } = traceSqlRouting();
    yield* store.getAgentAwarenessSnapshot().pipe(trace);
    const projection = yield* store.getThreadProjection(threadId).pipe(trace);
    assert.equal(projection.thread.id, threadId);
    assert.deepEqual(
      srcIdsOf(projection.visibleTurnItems.filter((r) => r.visibility === "inherited")),
      idsOf(parent.turnItems),
    );
    assert.equal(
      (yield* store.getMessagesById(threadId, [messageId]).pipe(trace)).get(messageId)?.text,
      "Committed message",
    );
    assert.isAbove(queries.length, 1);
    assert.deepEqual([...new Set(queries.map((r) => r.connection))], ["reader"]);
    const commitRequested = yield* Deferred.make<void>();
    const writer = yield* Deferred.await(commitRequested).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.title', 'Committed title') WHERE thread_id = ${threadId}`;
            yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.title', 'Committed command') WHERE thread_id = ${parentId}`;
          }),
        ),
      ),
      Effect.forkChild,
    );
    let commitInjected = false;
    const duringCommit = yield* store.getThreadProjection(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (stmt) => {
        if (
          !commitInjected &&
          stmt.compile()[0].includes("FROM orchestration_v2_projection_turn_items")
        ) {
          commitInjected = true;
          return Deferred.succeed(commitRequested, undefined).pipe(
            Effect.andThen(Fiber.join(writer).pipe(Effect.orDie)),
            Effect.as(stmt),
          );
        }
        return Effect.succeed(stmt);
      }),
    );
    assert.isTrue(commitInjected);
    assert.deepEqual(duringCommit, projection);
    const afterCommit = yield* store.getThreadProjection(threadId);
    assert.equal(afterCommit.thread.title, "Committed title");
    assert.equal(
      afterCommit.visibleTurnItems.find((r) => r.visibility === "inherited")?.item.title,
      "Committed command",
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.title', 'Uncommitted title') WHERE thread_id = ${threadId}`;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'Uncommitted message') WHERE message_id = ${messageId}`;
        assert.equal(
          (yield* store.getMessagesById(threadId, [messageId])).get(messageId)?.text,
          "Uncommitted message",
        );
        assert.equal(
          (yield* store.getAgentAwarenessSnapshot()).threads.find((t) => t.id === threadId)?.title,
          "Uncommitted title",
        );
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.title,
          "Uncommitted title",
        );
      }),
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(layerReaderDatabase),
      ),
    ),
  ),
);

it.effect("record reads restrict provider histories to delivery identities", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delivery-identities");
    const sql = yield* SqlClient.SqlClient;
    for (const sfx of ["selected", "history"])
      yield* putProviderThread(threadId, `provider-thread:${sfx}`);
    const selectedPt = ProviderThreadId.make("provider-thread:selected");
    for (const [ordinal, sfx, attempt] of [
      [1, "selected", "current"],
      [2, "history", "old"],
      [3, "runless", null],
    ] as const) {
      yield* putProviderTurn(threadId, selectedPt, `turn:${sfx}`, {
        nodeId: NodeId.make("node:delivery"),
        runAttemptId: attempt === null ? null : RunAttemptId.make(attempt),
        ordinal,
      });
    }
    const readTurns = (ids: ReadonlyArray<RunAttemptId>) =>
      store
        .getThreadRecords(threadId, ["providerTurns"], { providerTurnAttemptIds: ids })
        .pipe(Effect.map((r) => idsOf(r.providerTurns)));
    const readPts = (ids?: ReadonlyArray<ProviderThreadId>) =>
      store
        .getThreadRecords(
          threadId,
          ["providerThreads"],
          ids ? { providerThreadIds: ids } : undefined,
        )
        .pipe(Effect.map((r) => idsOf(r.providerThreads)));
    assert.deepEqual(yield* readTurns([RunAttemptId.make("current")]), ["turn:selected"]);
    assert.deepEqual(yield* readTurns([]), []);
    assert.deepEqual(yield* readPts([selectedPt]), ["provider-thread:selected"]);
    assert.deepEqual(yield* readPts([]), []);
    const ownerNodeId = NodeId.make("node:delivery-identities:owner");
    const rootNodeId = NodeId.make("node:delivery-identities:rolled-back");
    yield* putNode(threadId, ownerNodeId, {
      runId: RunId.make("run:delivery-identities:rolled-back"),
      rootNodeId,
      parentNodeId: rootNodeId,
      kind: "subagent",
    });
    yield* putProviderThread(threadId, "provider-thread:owned", {
      appThreadId: ThreadId.make("thread:delivery-identities:child"),
      ownerNodeId,
      status: "idle",
      firstRunOrdinal: 2,
    });
    assert.deepEqual(yield* readPts(), [
      "provider-thread:history",
      "provider-thread:selected",
      "provider-thread:owned",
    ]);
    // Unselected history must not be decoded, even if its payload is unreadable.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}' WHERE provider_thread_id = 'provider-thread:history'`;
    assert.lengthOf(yield* readPts([selectedPt]), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("idle compaction filters keep the latest run, live work and the newest usage", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Its rolled-back run 1 still has a running item, which background work must ignore.
    const threadId = yield* addRolledBackRecoveryCandidate("ic");
    const mins = (n: number) => DateTime.add(DEFAULT_AT, { minutes: n });
    const selected = ProviderThreadId.make("pt:ic:sel");
    const nodeId = NodeId.make("n:ic");
    const tblStmt = (stmts: ReadonlyArray<string>, tbl: string) =>
      stmts.find((s) => s.includes(`FROM orchestration_v2_projection_${tbl}`));
    const recs = <F extends ReadonlyArray<ProjectionStore.ProjectionRecordField>>(
      fields: F,
      filter?: ProjectionStore.ProjectionRecordFilter,
    ) => store.getThreadRecords(threadId, fields, filter);

    for (const [ordinal, status] of [
      [2, "completed"],
      [3, "completed"],
      [4, "failed"],
      // A removed or steered queued message.
      [5, "cancelled"],
    ] as const) {
      yield* putRun(threadId, `r:ic:${ordinal}`, {
        ordinal,
        providerThreadId: selected,
        rootNodeId: nodeId,
        status,
        startedAt: status === "cancelled" ? null : DEFAULT_AT,
      });
    }
    for (const [id, ptId, ordinal, usageAt] of [
      ["turn:old", selected, 1, mins(1)],
      ["turn:newest", selected, 2, mins(3)],
      ["turn:later", selected, 3, mins(2)],
      ["turn:none", selected, 4, null],
      ["turn:other", ProviderThreadId.make("pt:ic:other"), 1, mins(9)],
    ] as const) {
      yield* putProviderTurn(threadId, ptId, id, {
        nodeId,
        ordinal,
        ...(usageAt === null
          ? {}
          : { tokenUsage: { usedTokens: 150_000, updatedAt: DateTime.formatIso(usageAt) } }),
      });
    }
    for (const status of ["pending", "resolved"] as const)
      yield* putRuntimeRequest(threadId, nodeId, `req:ic:${status}`, { status });
    for (const status of ["pending", "consumed"] as const)
      yield* putContextTransfer(threadId, ThreadId.make("t:ic:side"), `xf:ic:${status}`, {
        status,
      });

    const records = yield* recs(["runs", "providerTurns", "runtimeRequests", "contextTransfers"], {
      runStatuses: ["preparing", "starting", "running", "rolled_back"],
      includeLatestRun: true,
      providerTurnThreadIds: [selected],
      latestProviderTurnUsageOnly: true,
      runtimeRequestStatuses: ["pending"],
      contextTransferStatuses: ["pending"],
    });
    // The failed latest run stays, so a completed earlier run is not mistaken for the latest,
    // and a cancelled queued run never counts as the latest.
    assert.deepEqual(idsOf(records.runs), ["run:ic:rolled-back", "r:ic:4"]);
    const { value: statusOnly, statements: statusStmts } = yield* traced(
      recs(["runs"], { runStatuses: ["preparing", "starting", "running", "rolled_back"] }),
    );
    assert.deepEqual(idsOf(statusOnly.runs), ["run:ic:rolled-back"]);
    // Read only the matching runs, not every run in ordinal order.
    yield* assertPlanMatches(
      tblStmt(statusStmts, "runs"),
      [/SEARCH orchestration_v2_projection_runs USING INDEX \w*status\w*/],
      { forbid: ["orchestration_v2_projection_runs_thread_ordinal_idx"] },
    );

    for (const [filter, expected] of [
      [{ latestRunLimit: 2 }, [4, 5]],
      [{ latestRunLimit: 2, runStatuses: ["rolled_back"] as const }, [1, 4, 5]],
      [{ includeLatestExecutedRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
    ] as const) {
      const { value: recent, statements } = yield* traced(recs(["runs"], filter));
      assert.deepEqual(ordsOf(recent.runs), [...expected]);
      yield* assertPlanMatches(tblStmt(statements, "runs"), [
        /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
      ]);
    }

    const { value: found, statements: byIdStmts } = yield* traced(
      Effect.gen(function* () {
        const res = yield* recs(
          ["runs", "nodes", "subagents", "messages", "attempts", "providerTurns", "checkpoints"],
          {
            runIds: [RunId.make("r:ic:4")],
            nodeIds: [nodeId],
            subagentIds: [nodeId],
            messageIds: [MessageId.make("message:r:ic:4")],
            attemptIds: [RunAttemptId.make("a:ic")],
            providerTurnIds: [ProviderTurnId.make("turn:old")],
            checkpointIds: [CheckpointId.make("cp:ic")],
          },
        );
        yield* recs(["subagents", "turnItems"], {
          subagentChildThreadIds: [threadId],
          turnItemNodeIds: [nodeId],
        });
        yield* recs(["subagents"], {
          subagentRunIds: [res.runs[0]!.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        return res;
      }),
    );
    assert.deepEqual(idsOf(found.runs), ["r:ic:4"]);
    assert.deepEqual(idsOf(found.providerTurns), ["turn:old"]);
    for (const [table, index] of [
      ...[
        "runs",
        "nodes",
        "subagents",
        "messages",
        "run_attempts",
        "provider_turns",
        "checkpoints",
      ].map((n) => [n, `sqlite_autoindex_orchestration_v2_projection_${n}_1`] as const),
      ["subagents", "orchestration_v2_projection_subagents_child_thread_idx"],
      ["subagents", "orchestration_v2_projection_subagents_settled_idx (thread_id=? AND status=?)"],
      ["turn_items", "orchestration_v2_projection_turn_items_node_ordinal_idx"],
    ] as const) {
      const plans = yield* Effect.forEach(
        byIdStmts.filter((s) => s.includes(`FROM orchestration_v2_projection_${table}`)),
        (q) => queryPlan(q),
      );
      assert.isTrue(
        plans.some((p) => p.some((d) => d.includes(`USING INDEX ${index}`))),
        `${table} is not read through ${index}`,
      );
    }

    const { statements: cmdStmts } = yield* traced(
      recs(["nodes", "subagents", "turnItems", "contextTransfers"], {
        turnItemTypes: ["user_message", "error"],
        omitSettledLeafNodes: true,
        omitSettledSubagents: true,
        contextTransferStatuses: ["pending"],
      }),
    );
    for (const [table, seeks] of [
      ["turn_items", ["turn_items_thread_type_idx (thread_id=? AND type=?)"]],
      ["nodes", ["nodes_settled_leaf_idx (thread_id=? AND <expr>=?)"]],
      ["subagents", ["USING COVERING INDEX orchestration_v2_projection_subagents_settled_idx"]],
      [
        "context_transfers",
        [
          "source_thread_status_idx (source_thread_id=? AND status=?)",
          "target_thread_idx (target_thread_id=? AND status=?)",
        ],
      ],
    ] as const) {
      yield* assertPlanMatches(tblStmt(cmdStmts, table), seeks);
    }

    const { value: liveItems, statements: liveStmts } = yield* traced(
      recs(["turnItems"], { turnItemStatuses: ["pending", "running", "waiting"] }),
    );
    assert.deepEqual(idsOf(liveItems.turnItems), ["item:ic:rolled-back"]);
    yield* assertPlanMatches(tblStmt(liveStmts, "turn_items"), [
      "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx",
    ]);

    const rolledBackRun = RunId.make("run:ic:rolled-back");
    const rolledBackItem = TurnItemId.make("item:ic:rolled-back");
    const runlessItem = TurnItemId.make("i:ic:runless");
    yield* putCommandItem(threadId, runlessItem, {
      ordinal: 2,
      title: "run-less note",
      input: "true",
    });
    for (const [runFilter, expectedIds] of [
      [{ turnItemRunIds: [rolledBackRun] }, [rolledBackItem]],
      [{ turnItemRunIds: [null] }, [runlessItem]],
      [{ turnItemRunIds: [rolledBackRun, null] }, [rolledBackItem, runlessItem]],
      [{ turnItemRunId: rolledBackRun }, [rolledBackItem]],
    ] as const) {
      const { value: runItems, statements } = yield* traced(recs(["turnItems"], runFilter));
      assert.deepEqual(idsOf(runItems.turnItems), [...expectedIds]);
      yield* assertPlanMatches(tblStmt(statements, "turn_items"), [
        "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_run_idx (thread_id=? AND run_id=?)",
      ]);
    }
    assert.deepEqual(idsOf(records.providerTurns), ["turn:newest"]);
    assert.deepEqual(idsOf(records.runtimeRequests), ["req:ic:pending"]);
    assert.deepEqual(idsOf(records.contextTransfers), ["xf:ic:pending"]);
    const empty = yield* recs(["runs", "providerTurns"], {
      runStatuses: [],
      providerTurnThreadIds: [],
      latestProviderTurnUsageOnly: true,
    });
    assert.deepEqual([empty.runs, empty.providerTurns], [[], []]);
  }).pipe(Effect.provide(layerTest)),
);

// One thread holds every way a run can still matter to a command. A run is requested at
// its ordinal in minutes and ends 30 seconds later, unless the table says otherwise.
it.effect("command reads narrow records and prompts without compaction", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("c");
    const at = (m: number) => DateTime.add(DEFAULT_AT, { minutes: m });
    const runId = (o: number) => RunId.make(`r:c:${o}`);
    const rootNodeId = (o: number) => NodeId.make(`n:c:${o}`);
    const attemptId = (o: number) => RunAttemptId.make(`a:c:${o}`);
    const ptId = ProviderThreadId.make("pt:c");
    const messageId = (o: number) => MessageId.make(`m:c:${o}`);
    for (const [ordinal, status, endedAt, fresh] of [
      [2, "queued", null],
      // A fresh-context run starts its own conversation, so its prompt is read for the schedule check.
      [3, "completed", undefined, true],
      // A held queue ran this old run after the compactions.
      [4, "completed", at(11.5)],
      ...[5, 6, 7, 8, 9, 10, 11, 12, 14].map((o) => [o, "completed"] as const),
      [13, "rolled_back"],
      [15, "running", null],
    ] as const) {
      const nodeId = rootNodeId(ordinal);
      const ended = endedAt === undefined ? at(ordinal + 0.5) : endedAt;
      const runStatus = ended === null ? ("running" as const) : ("completed" as const);
      const t = at(ordinal);
      const times = { status: runStatus, startedAt: t, completedAt: ended, at: t };
      yield* putRun(threadId, runId(ordinal), {
        ordinal,
        userMessageId: messageId(ordinal),
        rootNodeId: nodeId,
        activeAttemptId: attemptId(ordinal),
        status,
        requestedAt: t,
        startedAt: status === "queued" ? null : t,
        completedAt: ended,
        ...(fresh ? { freshContext: true } : {}),
        at: t,
      });
      yield* putAttempt(threadId, runId(ordinal), attemptId(ordinal), {
        rootNodeId: nodeId,
        providerThreadId: ptId,
        ...times,
      });
      yield* putNode(threadId, nodeId, { runId: runId(ordinal), providerThreadId: ptId, ...times });
      yield* putProviderTurn(threadId, ptId, `t:c:${ordinal}`, {
        nodeId,
        runAttemptId: attemptId(ordinal),
        ordinal,
        ...times,
      });
      yield* putMessage(threadId, messageId(ordinal), {
        runId: runId(ordinal),
        nodeId,
        text: `Prompt ${ordinal}`,
        at: t,
      });
      yield* putUserItem(threadId, `i:c:p-${ordinal}`, messageId(ordinal), `Prompt ${ordinal}`, {
        runId: runId(ordinal),
        nodeId,
        ordinal: ordinal * 10,
        status: status === "queued" ? "pending" : "completed",
        inputIntent: status === "queued" ? "queued_turn" : "turn_start",
        at: t,
      });
    }

    const ordinals = (ids: ReadonlyArray<string | null>) =>
      [...new Set(ids.map((id) => Number(id?.split(":").at(-1)) || 1))].toSorted((a, b) => a - b);
    const read = (keepRunIds: ReadonlyArray<RunId> = [], keepMessageId?: MessageId) =>
      store
        .getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "providerTurns", "messages", "turnItems"],
          {
            messageRoles: ["user"],
            omitSettledLeafNodes: true,
            recentCommandRuns: {
              keepRunIds,
              ...(keepMessageId === undefined ? {} : { keepMessageId }),
            },
          },
        )
        .pipe(
          Effect.map((r) => ({
            runs: r.runs.length,
            attempts: ordinals(r.attempts.map((a) => a.runId)),
            nodes: ordinals(r.nodes.map((n) => n.runId)),
            providerTurns: ordinals(r.providerTurns.map((t) => t.runAttemptId)),
            messages: ordinals(r.messages.map((m) => m.runId)),
            turnItems: ordinals(r.turnItems.map((i) => i.runId)),
          })),
        );
    const all = ordinalsFrom(2, 14);
    const expected = (
      recent: ReadonlyArray<number>,
      prompts: ReadonlyArray<number> = [...recent, 3],
    ) => ({
      runs: 15,
      attempts: recent,
      nodes: recent,
      providerTurns: recent,
      messages: recent,
      turnItems: [...new Set([5, ...prompts])].toSorted((a, b) => a - b),
    });

    yield* putTurnItem({
      ...makeItemBase(threadId, "item:compacted:error-5", {
        runId: runId(5),
        nodeId: rootNodeId(5),
        ordinal: 52,
        status: "failed",
        at: at(5),
      }),
      type: "error",
      failure: {
        class: "usage_limit",
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      },
    });
    const { value: readRes, statements: readStmts } = yield* traced(read());
    assert.deepEqual(readRes, expected([2, 15]));
    yield* assertPlanMatches(
      readStmts.find((q) => q.includes("orchestration_v2_projection_runs_recovery_idx")),
      ["runs_recovery_idx", "runs_thread_ordinal_idx", "runs_last_executed_idx"].map(
        (idx) => `orchestration_v2_projection_${idx}`,
      ),
    );
    yield* assertPlanMatches(
      readStmts.find(
        (q) =>
          q.includes("FROM orchestration_v2_projection_provider_turns") &&
          q.includes("run_attempt_id IN"),
      ),
      ["orchestration_v2_projection_provider_turns_attempt_idx"],
    );

    // Compaction items do not widen the working set back to every run since compaction.
    yield* putTurnItem({
      ...makeItemBase(threadId, "item:compacted:compaction-7", {
        runId: runId(7),
        nodeId: rootNodeId(7),
        ordinal: 71,
        at: at(7),
      }),
      type: "compaction",
      driver,
    });
    assert.deepEqual(yield* read(), expected([2, 15]));
    assert.deepEqual(yield* read([runId(3)], messageId(6)), expected([2, 3, 6, 15]));

    const itemRuns = (fields: ReadonlyArray<"runs" | "turnItems">, filter: object) =>
      store
        .getThreadRecords(threadId, fields, {
          recentCommandRuns: { keepRunIds: [], keepMessageId: messageId(0) },
          ...filter,
        })
        .pipe(Effect.map((r) => ordinals(r.turnItems.map((i) => i.runId))));
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [runId(5)] }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [] }), []);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunId: runId(5) }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { runIds: [runId(15)] }), [1, ...all]);
    assert.deepEqual(yield* itemRuns(["turnItems"], {}), [1, ...all]);

    yield* putProviderThread(threadId, ptId, { status: "idle", firstRunOrdinal: null });
    for (const [name, ordinal, delivery] of [
      ["old-delivered", 5, "delivered"],
      ["old-pending", 5, "pending"],
      ["old-own-thread", 5, "delivered"],
      ["recent-delivered", 3, "delivered"],
      ["recent-pending", 3, "pending"],
    ] as const) {
      const id = NodeId.make(`n:c:t:${name}`);
      const taskPt = name === "old-own-thread" ? ptId : ProviderThreadId.make(`pt:c:t:${name}`);
      if (taskPt !== ptId) {
        yield* putProviderThread(threadId, taskPt, {
          appThreadId: ThreadId.make(`t:c:child:${name}`),
          status: "idle",
          firstRunOrdinal: null,
        });
      }
      yield* putSubagent(threadId, id, {
        runId: runId(ordinal),
        parentNodeId: rootNodeId(ordinal),
        providerThreadId: taskPt,
        title: name,
        completionDelivery: { state: delivery, observedByRunId: null },
        at: at(ordinal),
      });
      yield* putNode(threadId, id, {
        runId: runId(ordinal),
        rootNodeId: rootNodeId(ordinal),
        parentNodeId: rootNodeId(ordinal),
        kind: "subagent",
        at: at(ordinal),
      });
    }
    const names = (ids: ReadonlyArray<string>) => ids.map((id) => id.split(":").at(-1)).toSorted();
    const readWithTasks = (filter: ProjectionStore.ProjectionRecordFilter) =>
      store
        .getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerThreads",
            "providerTurns",
            "messages",
            "turnItems",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, ...filter },
        )
        .pipe(
          Effect.map((r) => ({
            runs: names(idsOf(r.runs)),
            turnItems: names(idsOf(r.turnItems)),
            attempts: names(idsOf(r.attempts)),
            rootNodes: names(r.nodes.flatMap((n) => (n.kind === "root_turn" ? [n.id] : []))),
            taskNodes: names(r.nodes.flatMap((n) => (n.kind === "subagent" ? [n.id] : []))),
            providerThreads: names(idsOf(r.providerThreads)),
            providerTurns: names(idsOf(r.providerTurns)),
            messages: names(idsOf(r.messages)),
          })),
        );
    const window = { recentCommandRuns: { keepRunIds: [runId(3)], keepMessageId: messageId(6) } };
    const [windowed, unsettled, both] = yield* Effect.all([
      readWithTasks(window),
      readWithTasks({ omitSettledSubagentRecords: true }),
      readWithTasks({ ...window, omitSettledSubagentRecords: true }),
    ]);
    assert.deepEqual(windowed.taskNodes, ["recent-delivered", "recent-pending"]);
    assert.lengthOf(windowed.providerThreads, 5);
    assert.deepEqual(unsettled.taskNodes, ["old-pending", "recent-pending"]);
    assert.deepEqual(unsettled.providerThreads, ["c", "old-pending", "recent-pending"]);
    assert.lengthOf(unsettled.rootNodes, all.length);
    assert.lengthOf(unsettled.runs, 15);
    const recentRuns = ["15", "2", "3", "6"];
    assert.deepEqual(both, {
      ...unsettled,
      turnItems: windowed.turnItems,
      attempts: recentRuns,
      rootNodes: recentRuns,
      taskNodes: ["recent-pending"],
      providerTurns: recentRuns,
      messages: recentRuns,
    });
    const keptUnsettled = new Map(Object.entries(unsettled));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(windowed).map(([k, kept]) => [
          k,
          kept.filter((n) => keptUnsettled.get(k)?.includes(n)),
        ]),
      ),
      both,
    );

    const storedRuns = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    const readPlanning = () =>
      store.getThreadRecords(threadId, ["runs", "turnItems"], {
        recentCommandRuns: {
          keepRunIds: [],
          keepMessageId: messageId(6),
          omitOlderCompletedRuns: true,
        },
      });
    assert.lengthOf((yield* readPlanning()).runs, 15);

    const runBy = (o: number) => storedRuns.find((r) => r.id === runId(o))!;
    const movedQueue = { ...runBy(2), ordinal: 16 };
    const endedRun = { ...runBy(15), status: "interrupted" as const, completedAt: at(15.5) };
    const changed = [
      movedQueue,
      endedRun,
      { ...runBy(4), completedAt: at(17) },
      { ...runBy(5), status: "failed" as const },
      { ...runBy(8), startedAt: at(14.1), completedAt: at(14.2) },
    ];
    const updateRuns = Effect.fn("test.updatePlanningRuns")(function* (runs: typeof storedRuns) {
      for (const run of runs) yield* updRun(run, {}, DEFAULT_AT);
    });
    yield* updateRuns([endedRun]);
    assert.lengthOf((yield* readPlanning()).runs, 15);
    yield* updateRuns(changed);
    assert.deepEqual(ordsOf((yield* readPlanning()).runs), [1, 3, 4, 5, 6, 8, 13, 14, 15, 16]);
    yield* updateRuns(storedRuns.filter((r) => changed.some((e) => e.id === r.id)));

    // A prompt that clients do not show cannot anchor a model switch.
    for (const ordinal of [4, 11, 12, 14, 15]) {
      const answerMsgId = MessageId.make(`async-answer:${ordinal}`);
      yield* updRun(runBy(ordinal), { userMessageId: answerMsgId }, at(ordinal));
      yield* putUserItem(threadId, `i:c:p-${ordinal}`, answerMsgId, `Answer ${ordinal}`, {
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        ordinal: ordinal * 10,
        at: at(ordinal),
      });
    }
    assert.deepEqual(
      (yield* read()).turnItems,
      expected([2, 15], [2, 3, 4, 9, 10, 11, 12, 14, 15]).turnItems,
    );
    yield* updateRuns([movedQueue, endedRun]);
    assert.lengthOf((yield* readPlanning()).runs, 15);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("record reads filter notification sources without dropping matching message bodies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("notification-filter");
    for (const [id, role, kind] of [
      ["ordinary", "user", null],
      ["monitor", "user", "monitor"],
      ["system", "user", "system"],
      ["assistant-monitor", "assistant", "monitor"],
      ["wake", "user", "wake"],
    ] as const) {
      yield* putMessage(threadId, id, {
        createdBy: "agent",
        creationSource: "server",
        role,
        text: `Complete body for ${id}`,
        ...(kind === null
          ? {}
          : kind === "wake"
            ? {
                delegatedCompletion: {
                  parentRunId: RunId.make("run:wake-parent"),
                  generation: 1,
                  taskIds: [],
                },
              }
            : {
                notification: {
                  source: { kind },
                  outcome: "updated",
                  summary: "Background notification",
                },
              }),
      });
    }
    const readMsgs = (filter?: ProjectionStore.ProjectionRecordFilter) =>
      store.getThreadRecords(threadId, ["messages"], filter).pipe(Effect.map((r) => r.messages));
    assert.deepEqual(
      (yield* readMsgs({ messageRoles: ["user"], monitorNotificationsOnly: true })).map((m) => [
        m.id,
        m.text,
      ]),
      [["monitor", "Complete body for monitor"]],
    );
    assert.deepEqual(
      idsOf(yield* readMsgs({ messageRoles: ["user"], delegatedTaskMessagesOnly: true })),
      ["monitor", "wake"],
    );
    const { value: userMessages, statements } = yield* traced(readMsgs({ messageRoles: ["user"] }));
    assert.lengthOf(userMessages, 4);
    yield* assertReadsThroughMessageOrdinalIndex(
      statements.find((s) => s.includes("MIN(ordinal)")),
      ["thread_id=?", "<expr>=?"],
    );
    const { value: ordered, statements: withItemStmts } = yield* traced(
      store.getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      }),
    );
    assert.deepEqual(ordered.messages, userMessages);
    assert.isFalse(withItemStmts.some((s) => s.includes("MIN(ordinal)")));
    assert.lengthOf(yield* readMsgs(), 5);
    assert.lengthOf(yield* readMsgs({ monitorNotificationsOnly: true }), 2);
    assert.lengthOf(yield* readMsgs({ monitorNotificationsOnly: false }), 5);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a delegated child's recent, unfinished and task runs without its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delegated-child-runs");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const at = (m: number) => DateTime.add(first.requestedAt, { minutes: m + 60 });
    const id = (o: number) => RunId.make(`run:delegated-child-runs:${o}`);
    const unstartedCancel = { status: "cancelled", startedAt: null } as const;
    for (const [ordinal, patch] of [
      [3, { status: "running", completedAt: null }],
      // Unstarted cancelled runs are outside the window's index: one ends after the floor.
      [4, { ...unstartedCancel, completedAt: at(20) }],
      [5, { ...unstartedCancel, completedAt: at(1) }],
      ...[2, 6, 7, 8, 9, 10, 11, 12].map((o) => [o, {}] as const),
    ] as const) {
      yield* putRun(
        threadId,
        id(ordinal),
        {
          ...first,
          id: id(ordinal),
          ordinal,
          status: "completed",
          startedAt: at(ordinal),
          completedAt: at(ordinal),
          delegatedTaskId: NodeId.make(`node:delegated-child-runs:task:${ordinal}`),
          ...patch,
        },
        "run.created",
        first.requestedAt,
      );
    }
    const taskIds = [NodeId.make("node:delegated-child-runs:task:2")];
    const bounded = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 3 });
    assert.equal(bounded.runsFloor?.id, id(11));
    assert.deepEqual(idsOf(bounded.runs), [2, 3, 4, 11, 12].map(id));
    const whole = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 100 });
    assert.isUndefined(whole.runsFloor);
    assert.deepEqual(
      idsOf(whole.runs),
      idsOf((yield* store.getThreadRecords(threadId, ["runs"])).runs),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL queue readiness skips held runs without bypassing active work", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("held-queue");
    const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
    const held = yield* updRun(run, { status: "queued", queueHeld: true });
    assert.isFalse(yield* store.canStartQueuedRun(threadId));
    const wakeId = RunId.make("held-queue:wake");
    for (const status of ["running", "queued", "completed"] as const) {
      yield* updRun(run, { id: wakeId, ordinal: 2, status });
      assert.equal(yield* store.canStartQueuedRun(threadId), status === "queued");
    }
    assert.deepEqual((yield* store.getThreadProjection(threadId)).runs[0], held);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "SQL and memory shells count active subagents during a running turn without counting owed deliveries",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("running-subagent-count");
      const initial = yield* store.getThreadProjection(threadId);
      const owedNodeId = NodeId.make("node:running-subagent-count:owed");
      const owedChildId = ThreadId.make("thread:running-subagent-count:owed-child");

      const earlierRun = yield* updRun(initial.runs[0]!, {
        status: "completed",
        completedAt: DEFAULT_AT,
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: MessageId.make("message:running-subagent-count:delivery"),
            taskIds: [owedNodeId],
          },
        },
      });
      yield* putSubagent(threadId, owedNodeId, {
        runId: earlierRun.id,
        parentNodeId: earlierRun.rootNodeId ?? NodeId.make("node:running-subagent-count:root"),
        childThreadId: owedChildId,
        prompt: "Finished task",
        title: "Finished task",
        completionDelivery: { state: "claimed", observedByRunId: null },
        result: "done",
      });
      yield* putSubagentItem(threadId, "item:running-subagent-count:owed", owedNodeId, {
        runId: earlierRun.id,
        nodeId: owedNodeId,
        childThreadId: owedChildId,
        prompt: "Finished task",
        result: "done",
      });

      // While settled and waiting only on the finished delegate's delivery, send an explicit 0
      // so clients do not fall back to counting the pending delivery row as a running subagent.
      const settled = yield* store.getThreadShell(threadId);
      assert.isTrue(settled?.pendingBackgroundTasks?.some((t) => t.kind === "subagent") === true);
      assert.equal(settled?.runningSubagentCount, 0);

      const activeRun = yield* putRun(threadId, "run:running-subagent-count:active", {
        ...initial.runs[0]!,
        id: RunId.make("run:running-subagent-count:active"),
        ordinal: 2,
        status: "running",
        completedAt: null,
      });
      const emitSub = (id: string, status: "running" | "pending" | "idle" | "completed") => {
        const nodeId = NodeId.make(`node:running-subagent-count:${id}`);
        return putSubagentItem(threadId, `item:running-subagent-count:${id}`, nodeId, {
          runId: activeRun.id,
          nodeId,
          childThreadId: ThreadId.make(`thread:running-subagent-count:${id}`),
          prompt: id,
          result: status === "completed" ? "done" : null,
          status,
        });
      };
      for (const [id, st] of [
        ["a", "running"],
        ["b", "pending"],
        ["idle", "idle"],
      ] as const)
        yield* emitSub(id, st);

      const assertCount = Effect.fnUntraced(function* (expected: number | undefined) {
        const fromGet = yield* store.getThreadShell(threadId);
        for (const shell of [fromGet, ...(yield* bothShells(threadId))]) {
          assert.equal(shell?.status, "running");
          assert.deepEqual(shell?.pendingBackgroundTasks, []);
          assert.equal(shell?.runningSubagentCount, expected);
        }
      });
      yield* assertCount(2);
      yield* emitSub("a", "completed");
      yield* assertCount(1);
      yield* emitSub("b", "completed");
      yield* assertCount(undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL projection keeps background thread updates out of updatedAt", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const createdAt = DateTime.makeUnsafe("2026-10-06T14:00:00.000Z");
    const mins = (n: number) => DateTime.add(createdAt, { minutes: n });
    const threadId = ThreadId.make("thread:background-updates");
    const thread = yield* putThread(threadId, {
      projectId: ProjectId.make("project:background-updates"),
      title: "Background updates",
      at: createdAt,
    });
    const readActivity = Effect.fn("test.readBackgroundActivity")(function* () {
      const projection = yield* store.getThreadProjection(threadId);
      for (const ts of [
        projection.thread.updatedAt,
        (yield* store.getThread(threadId)).updatedAt,
        (yield* store.getThreadShell(threadId))?.updatedAt,
        (yield* findShell(threadId))?.updatedAt,
      ]) {
        assert.deepEqual(ts, createdAt);
      }
      return projection;
    });
    const link = {
      host: "github.com",
      repository: "owner/repository",
      number: 42,
      url: "https://github.com/owner/repository/pull/42",
      source: "manual" as const,
      linkedAt: DateTime.formatIso(createdAt),
      snapshot: null,
      stack: null,
    };
    yield* putThreadEvent(
      "thread.pull-request-synced",
      { ...thread, pullRequests: [link] },
      mins(45),
    );
    const synced = yield* readActivity();
    assert.deepEqual([synced.updatedAt, synced.thread.pullRequests?.[0]?.number], [createdAt, 42]);

    const snapshot = {
      state: "open" as const,
      title: "Ship it",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: DateTime.formatIso(mins(46)),
      syncedAt: DateTime.formatIso(mins(47)),
      closedAt: null,
      mergedAt: null,
    };
    yield* emit("thread.pull-request-link-updated", threadId, { ...link, snapshot }, mins(48));
    const refreshed = yield* readActivity();
    assert.deepEqual(
      [refreshed.updatedAt, refreshed.thread.pullRequests?.[0]?.snapshot],
      [createdAt, snapshot],
    );

    yield* putThreadEvent(
      "thread.active-reordered",
      { ...refreshed.thread, activeOrderKey: "a" },
      mins(50),
    );
    const reordered = yield* readActivity();
    assert.deepEqual([reordered.updatedAt, reordered.thread.activeOrderKey], [createdAt, "a"]);

    yield* putThreadEvent(
      "thread.pinned",
      { ...reordered.thread, pinnedAt: mins(52), pinOrderKey: "m" },
      mins(52),
    );
    const pinned = yield* readActivity();
    yield* assertShellIndexCoversShells();
    yield* putThreadEvent(
      "thread.unpinned",
      { ...pinned.thread, pinnedAt: null, pinOrderKey: null },
      mins(55),
    );
    yield* readActivity();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stopping a settled thread's idle provider session keeps its updatedAt", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const createdAt = DateTime.makeUnsafe("2026-10-11T00:00:00.000Z");
    const settledAt = DateTime.add(createdAt, { minutes: 30 });
    const restartedAt = DateTime.add(createdAt, { days: 60 });
    const threadId = ThreadId.make("thread:settled-session-stop");
    const thread = yield* putThread(threadId, {
      projectId: ProjectId.make("project:settled-session-stop"),
      title: "Settled",
      at: createdAt,
    });
    const sessionId = ProviderSessionId.make("session:settled-session-stop");
    const session = yield* putProviderSession(threadId, sessionId, { at: createdAt });
    yield* putThreadEvent(
      "thread.settled",
      { ...thread, updatedAt: settledAt, settledAt },
      settledAt,
    );
    // Runtime recovery on server restart stops every session left open.
    yield* putProviderSession(
      threadId,
      sessionId,
      { ...session, status: "stopped", updatedAt: restartedAt },
      "provider-session.updated",
      restartedAt,
    );
    const projection = yield* store.getThreadProjection(threadId);
    const listed = yield* findShell(threadId);
    assert.deepEqual(projection.thread.updatedAt, settledAt);
    assert.deepEqual(listed?.updatedAt, settledAt);
  }).pipe(Effect.provide(layerTest)),
);

// Each message's first item orders it, not the stored message order (the assistant reply is stored
// first); the message-ordinal statement reads those ordinals through migration 94's index.
it.effect("reads message ordinals through their index", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = (s: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, s));
    const threadId = ThreadId.make("thread:message-ordinals");
    yield* putThread(threadId, { projectId: ProjectId.make("project:records"), at: at(0) });
    const seed = Effect.fn("test.seedOrdinalConversation")(function* (
      name: string,
      firstOrd: number,
    ) {
      const runId = RunId.make(`run:${name}`);
      const nodeId = NodeId.make(`node:${name}:root`);
      const user = MessageId.make(`message:${name}:user`);
      const assistant = MessageId.make(`message:${name}:assistant`);
      yield* putMessage(threadId, assistant, {
        runId,
        nodeId,
        role: "assistant",
        text: `${name} assistant`,
        at: at(1),
      });
      yield* putMessage(threadId, user, {
        runId,
        nodeId,
        role: "user",
        text: `${name} user`,
        at: at(2),
      });
      const base = (i: number) => ({ runId, nodeId, ordinal: firstOrd + i, at: at(2) });
      yield* putUserItem(threadId, `item:${name}:0`, user, `${name} user`, base(0));
      // A message streamed over two items keeps its first ordinal.
      for (const i of [1, 2])
        yield* putAssistantItem(
          threadId,
          `item:${name}:${i}`,
          assistant,
          `${name} assistant ${i}`,
          base(i),
        );
      yield* putTurnItem({
        ...makeItemBase(threadId, `item:${name}:3`, base(3)),
        type: "dynamic_tool",
        toolName: "tool",
        input: {},
        output: { messageId: user },
      });
      return { user, assistant };
    });
    const first = yield* seed("first", 1);
    const second = yield* seed("second", 10);

    for (const [filter, loaded, keys] of [
      [undefined, [first.user, first.assistant, second.user, second.assistant], ["thread_id=?"]],
      [
        { messageIds: [second.assistant, first.user] },
        [first.user, second.assistant],
        ["thread_id=?", "<expr>=?"],
      ],
      [
        { messageRunIds: [RunId.make("run:first")] },
        [first.user, first.assistant],
        ["thread_id=?", "<expr>=?"],
      ],
      [{ messageRoles: ["user" as const] }, [first.user, second.user], ["thread_id=?", "<expr>=?"]],
    ] as const) {
      const { value: res, statements } = yield* traced(
        store.getThreadRecords(threadId, ["messages"], filter),
      );
      assert.deepEqual(idsOf(res.messages), [...loaded]);
      yield* assertReadsThroughMessageOrdinalIndex(
        statements.find((s) => s.includes("MIN(ordinal) AS ordinal")),
        keys,
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells read a subagent family and a worktree's threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:family");
    const worktreePath = "/repo/.t3/worktrees/family";
    const id = (name: string) => ThreadId.make(`thread:family:${name}`);
    const createThread = (
      name: string,
      opts?: {
        readonly parent?: string;
        readonly root?: string;
        readonly worktreePath?: string;
        readonly archived?: boolean;
      },
    ) =>
      putThread(id(name), {
        creationSource: opts?.parent === undefined ? "web" : "mcp",
        projectId,
        title: name,
        worktreePath: opts?.worktreePath ?? null,
        lineage:
          opts?.parent === undefined
            ? {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: id(opts?.root ?? name),
              }
            : subagentLineage(id(opts.parent), id(opts.root ?? name)),
        archivedAt: opts?.archived === true ? DEFAULT_AT : null,
      });
    const rootThread = yield* createThread("root", { worktreePath });
    for (const [name, opts] of [
      ["child", { parent: "root", root: "root", worktreePath }],
      ["grandchild", { parent: "child", root: "root" }],
      ["archived-child", { parent: "root", root: "root", archived: true }],
      ["other", { worktreePath: "/repo" }],
      ["other-child", { parent: "other", root: "other", worktreePath }],
      ["aliased-child", { parent: "other", root: "other", worktreePath: `${worktreePath}/` }],
      ["cased", { worktreePath: worktreePath.toUpperCase() }],
      ["windows", { worktreePath: "C:\\Répo\\WT" }],
      ["nested", { worktreePath: `${worktreePath}/nested` }],
      ["sibling", { worktreePath: `${worktreePath}-2` }],
    ] as const) {
      yield* createThread(name, opts);
    }

    const family = (threadId: ThreadId) =>
      store
        .getShellSnapshot({ location: "active", familyOf: threadId })
        .pipe(Effect.map((s) => idsOf(s.threads)));
    const tree = [id("root"), id("child"), id("grandchild")];
    assert.sameMembers([...(yield* family(id("root")))], tree);
    assert.sameMembers([...(yield* family(id("grandchild")))], tree);
    assert.deepEqual([...(yield* family(id("missing")))], []);

    const discovery = yield* store.getPullRequestSnapshot({});
    const sweep = yield* store.getPullRequestSnapshot({
      excludeSubagents: true,
      unsettledOnly: true,
    });
    assert.deepEqual(
      sweep.threads,
      discovery.threads.filter((t) => t.lineage.relationshipToParent !== "subagent"),
    );
    const child = discovery.threads.find((t) => t.id === id("child"));
    assert.isDefined(child);
    assert.deepEqual((yield* store.getPullRequestSnapshot({ threadId: id("child") })).threads, [
      child,
    ]);

    const {
      value: [onWorktree, onWin],
      statements,
    } = yield* traced(
      Effect.all([
        store.getShellSnapshot({ location: "active", worktreePath }),
        store.getShellSnapshot({ location: "active", worktreePath: "c:/Répo/wt/" }),
      ]),
    );
    assert.sameMembers(idsOf(onWorktree.threads), [
      id("root"),
      id("child"),
      id("other-child"),
      id("aliased-child"),
    ]);
    assert.deepEqual(idsOf(onWin.threads), [id("windows")]);
    const threadQueries = statements.filter((s) => s.includes("AS latest_run_stop_requested"));
    assert.lengthOf(threadQueries, 2);
    for (const q of threadQueries)
      yield* assertPlanMatches(q, [], { params: [], forbid: [/^SCAN t /] });
    yield* putThreadEvent("thread.deleted", { ...rootThread, deletedAt: DEFAULT_AT }, DEFAULT_AT);
    assert.sameMembers([...(yield* family(id("root")))], [id("child"), id("grandchild")]);

    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DEFAULT_AT_ISO} WHERE thread_id = ${id("other-child")}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = ${id("aliased-child")}`;
    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [id("child"), id("grandchild")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL list older settled threads below a cursor", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = (name: string) => ThreadId.make(`thread:older:${name}`);
    const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, day));
    const projA = ProjectId.make("project:a");
    const projB = ProjectId.make("project:b");
    for (const [name, settledDay, extra] of [
      ["a", 5, {}],
      ["b", 4, {}],
      ["c", 4, {}],
      ["d", 3, { projectId: projB }],
      ["snoozed", 2, { snoozedUntil: at(30) }],
      ["recent", 20, {}],
      ["unsettled", null, {}],
      ["child", 1, { lineage: subagentLineage(id("b")) }],
      [
        "remote",
        3,
        {
          projectId: projB,
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote"),
            threadId: id("b"),
            title: "b",
          },
        },
      ],
      ["archived", 1, { archivedAt: DEFAULT_AT }],
    ] as const) {
      yield* putThread(id(name), {
        projectId: projA,
        title: name,
        settledOverride: settledDay === null ? null : "settled",
        settledAt: settledDay === null ? null : at(settledDay),
        ...extra,
      });
    }
    const list = (
      before: { readonly settledAt: string; readonly threadId?: ThreadId },
      limit: number,
      projectIds?: ReadonlyArray<ProjectId>,
    ) => store.listOlderSettledThreads({ before, projectIds, limit });
    const before = { settledAt: DateTime.formatIso(at(10)) };
    assert.deepEqual(yield* list(before, 2), { threadIds: [id("a"), id("b")], counts: [] });
    assert.sameDeepMembers(
      [...(yield* list(before, 0)).counts],
      [
        { projectId: projA, count: 4 },
        { projectId: projB, count: 1 },
      ],
    );
    assert.sameDeepMembers(
      [...(yield* list({ settledAt: DateTime.formatIso(at(4)) }, 0)).counts],
      [
        { projectId: projA, count: 1 },
        { projectId: projB, count: 1 },
      ],
    );
    assert.deepEqual(
      (yield* list({ settledAt: DateTime.formatIso(at(4)), threadId: id("b") }, 10)).threadIds,
      [id("c"), id("d"), id("snoozed")],
    );
    assert.deepEqual(yield* list(before, 25, []), { threadIds: [], counts: [] });
    yield* assertShellIndexCoversShells();
    assert.deepEqual(yield* list(before, 0, [projB]), {
      threadIds: [],
      counts: [{ projectId: projB, count: 1 }],
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new settlement of a worktree thread queues its settle script in the same write", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, day));
    const idOf = (name: string) => ThreadId.make(`thread:settle-script:${name}`);
    const settle = Effect.fn("test.settleThread")(function* (name: string, day: number) {
      const thread = yield* store.getThread(idOf(name));
      yield* putThreadEvent(
        "thread.settled",
        { ...thread, settledOverride: "settled", settledAt: at(day) },
        DEFAULT_AT,
      );
    });
    const queued = () =>
      sql<{
        readonly threadId: string;
        readonly settledAt: string;
      }>`SELECT thread_id AS "threadId", settled_at AS "settledAt" FROM pending_settle_scripts ORDER BY thread_id`;
    yield* putThread(idOf("worktree"), {
      projectId: ProjectId.make("project:a"),
      title: "worktree",
      worktreePath: "/worktrees/a",
      snoozedUntil: null,
    });
    yield* putThread(idOf("local"), {
      projectId: ProjectId.make("project:a"),
      title: "local",
      worktreePath: null,
      snoozedUntil: null,
    });
    yield* settle("worktree", 1);
    yield* settle("local", 1);
    assert.deepEqual(yield* queued(), [
      { threadId: "thread:settle-script:worktree", settledAt: DateTime.formatIso(at(1)) },
    ]);
    yield* sql`DELETE FROM pending_settle_scripts`;
    yield* settle("worktree", 1);
    assert.deepEqual(yield* queued(), []);
    yield* settle("worktree", 2);
    assert.deepEqual(yield* queued(), [
      { threadId: "thread:settle-script:worktree", settledAt: DateTime.formatIso(at(2)) },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25806 pending request cards outlive the history window that drops their turn
it.effect("SQL snapshot windows keep cards for requests still pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("t:prw");
    yield* putThread(threadId);
    let ordinal = 0;
    const liveCap = { type: "live" as const, providerSessionId: ProviderSessionId.make("s:prw") };
    const reqId = (id: string) => RuntimeRequestId.make(`req:prw:${id}`);
    const iid = (id: string) => TurnItemId.make(`i:prw:${id}`);
    const turnCount = THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 4;
    for (let turn = 1; turn <= turnCount; turn += 1) {
      const [runId, nodeId] = [RunId.make(`r:prw:${turn}`), NodeId.make(`n:prw:${turn}`)];
      yield* putRun(threadId, runId, { ordinal: turn, rootNodeId: nodeId });
      const itemBase = (id: string) =>
        makeItemBase(threadId, iid(id), { runId, nodeId, ordinal: ++ordinal });
      yield* putUserItem(threadId, iid(`m:${turn}`), `message:${runId}`, `Turn ${turn}`, {
        runId,
        nodeId,
        ordinal: ++ordinal,
      });
      if (turn === 1) {
        const question = {
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "All", description: "Everything" }],
        };
        for (const [id, kind, status] of [
          ["q:p", "user_input", "pending"],
          ["a:p", "command", "pending"],
          ["q:r", "user_input", "resolved"],
        ] as const) {
          yield* putRuntimeRequest(threadId, nodeId, reqId(id), {
            kind,
            status,
            responseCapability: liveCap,
          });
        }
        yield* putTurnItem({
          ...itemBase("q:p"),
          status: "running",
          type: "user_input_request",
          requestId: reqId("q:p"),
          questions: [question],
        });
        yield* putTurnItem({
          ...itemBase("a:p"),
          status: "running",
          type: "approval_request",
          requestId: reqId("a:p"),
          requestKind: "command",
          prompt: "rm -rf build",
        });
        yield* putTurnItem({
          ...itemBase("q:r"),
          type: "user_input_request",
          requestId: reqId("q:r"),
          questions: [question],
        });
      }
    }

    const pendingCardIds = [iid("q:p"), iid("a:p")];
    const { value: snapshot, statements } = yield* traced(
      store.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      }),
    );
    yield* assertPlanMatches(
      statements.find(
        (s) =>
          s.includes("FROM orchestration_v2_projection_runtime_requests AS request") &&
          s.includes("SELECT item.payload_json"),
      ),
      [
        "SEARCH request USING INDEX orchestration_v2_projection_runtime_requests_thread_status_idx",
        "SEARCH item USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
      ],
    );
    const bounded = buildBoundedThreadProjection({
      projection: snapshot.projection,
      snapshotSequence: snapshot.snapshotSequence,
    });
    assert.isTrue(bounded.hasMoreHistory);
    assert.notInclude(idsOf(bounded.projection.turnItems), iid("q:r"));
    for (const p of [snapshot.projection, bounded.projection]) {
      const visibleIds = srcIdsOf(p.visibleTurnItems);
      assert.notInclude(visibleIds, iid("m:1"));
      assert.includeMembers(idsOf(p.turnItems), pendingCardIds);
      for (const id of pendingCardIds) assert.notInclude(visibleIds, id);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL snapshot windows leave handoff bodies in SQLite without changing the wire", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("t:hw");
    yield* putThread(threadId);
    const ptId = ProviderThreadId.make("pt:hw");
    const earlierItemId = TurnItemId.make("i:hw:earlier");
    const handoffs = yield* Effect.forEach(
      [
        ["ready", "ready"],
        ["shown", "superseded"],
        ["old", "superseded"],
      ] as const,
      ([id, status]) =>
        putContextHandoff(threadId, ptId, `ho:hw:${id}`, {
          targetRunId: RunId.make("r:hw"),
          fromProviderThreadIds: [ptId],
          status,
          history: {
            messages: [
              {
                role: "user",
                text: "Earlier request ".repeat(1_000),
                threadId,
                runId: null,
                itemId: earlierItemId,
                providerThreadId: ptId,
                status: "completed",
                kind: "user_message",
              },
            ],
            coverage: "full",
            omittedItems: 0,
          },
          delivery: { nativeThreadId: "native", status: "injected", itemIds: [earlierItemId] },
        }),
    );
    yield* putTurnItem({
      ...makeItemBase(threadId, "i:hw:ho"),
      type: "handoff",
      contextHandoffId: handoffs[1]!.id,
      fromProviderThreadIds: [ptId],
      toProviderThreadId: ptId,
      fromProviderInstanceIds: [providerInstanceId],
      toProviderInstanceId: providerInstanceId,
      strategy: "full_thread_summary",
    });

    const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    const windowHandoffs = window.projection.contextHandoffs;
    assert.deepEqual(idsOf(windowHandoffs), [handoffs[0]!.id, handoffs[1]!.id]);
    for (const row of windowHandoffs) {
      assert.isUndefined(row.history);
      assert.deepEqual(row.delivery, { nativeThreadId: "native", status: "injected", itemIds: [] });
    }
    assert.deepEqual(
      (yield* store.getThreadSnapshot(threadId)).projection.contextHandoffs,
      handoffs,
    );
    assert.deepEqual(
      buildBoundedThreadStreamSnapshot(window),
      buildBoundedThreadStreamSnapshot({
        ...window,
        projection: { ...window.projection, contextHandoffs: handoffs.slice(0, 2) },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fork's bounded snapshot pages into an inherited turn longer than a window", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const customModel = { instanceId: providerInstanceId, model: "gpt-5.5" };
    const projectId = ProjectId.make("project:fork-long-turn");
    const parentId = ThreadId.make("thread:fork-long-turn:parent");
    const forkId = ThreadId.make("thread:fork-long-turn:fork");
    const parentRunId = RunId.make("run:fork-long-turn:parent");
    const completedTurn = Effect.fn("test.forkLongTurn")(function* (
      threadId: ThreadId,
      runId: RunId,
      assistantRows: number,
      offset = 0,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* putRun(
        threadId,
        runId,
        { ordinal: offset + 1, modelSelection: customModel, userMessageId, rootNodeId: nodeId },
        "run.updated",
      );
      yield* putUserItem(threadId, `turn-item:${runId}:0`, userMessageId, "Start", {
        runId,
        nodeId,
        ordinal: offset,
      });
      for (let i = 1; i <= assistantRows; i++) {
        yield* putAssistantItem(
          threadId,
          `turn-item:${runId}:${i}`,
          `message:${runId}:${i}`,
          `Step ${i}`,
          { runId, nodeId, ordinal: offset + i },
        );
      }
    });

    yield* putThread(parentId, { projectId, modelSelection: customModel });
    yield* completedTurn(parentId, parentRunId, THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 40);
    yield* putFork(forkId, parentId, parentRunId, { projectId, modelSelection: customModel });
    yield* completedTurn(forkId, RunId.make("run:fork-long-turn:fork"), 20);

    const full = yield* store.getThreadSnapshot(forkId);
    const readWin = () =>
      store.getThreadSnapshotWindow(forkId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
    const bounded = buildBoundedThreadProjection(yield* readWin());
    assert.isTrue(bounded.hasMoreHistory);
    const seen = srcIdsOf(bounded.projection.visibleTurnItems);
    for (let c = bounded.historyCursor; c !== null;) {
      const page = yield* store.getThreadHistoryPage(forkId, c);
      seen.unshift(...srcIdsOf(page.items));
      c = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.deepEqual(seen, srcIdsOf(full.projection.visibleTurnItems));

    // Two local turns fill the initial page even though neither is longer than a window.
    yield* completedTurn(forkId, RunId.make("run:fork-long-turn:next"), 490, 21);
    const filled = yield* readWin();
    assert.isTrue(filled.projection.visibleTurnItems.every((r) => r.visibility === "local"));
    const recent = buildBoundedThreadProjection(filled);
    assert.isDefined(decodeThreadHistoryCursor(recent.historyCursor!).o);
    const older = yield* store.getThreadHistoryPage(forkId, recent.historyCursor!);
    assert.isTrue(older.items.some((r) => r.visibility === "inherited"));
    assert.equal(
      older.items.at(-1)?.item.ordinal,
      recent.projection.visibleTurnItems[0]!.item.ordinal - 1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fork reads older local history without indexing its parent", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const customModel = { instanceId: providerInstanceId, model: "gpt-5.5" };
    const projectId = ProjectId.make("project:fork-local-older");
    const parentId = ThreadId.make("thread:fork-local-older:parent");
    const forkId = ThreadId.make("thread:fork-local-older:fork");
    const parentRunId = RunId.make("run:fork-local-older:parent");
    const completedTurn = Effect.fn("test.forkLocalOlderTurn")(function* (
      threadId: ThreadId,
      runId: RunId,
      turn: number,
      commands = 0,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* putRun(
        threadId,
        runId,
        { ordinal: turn + 1, modelSelection: customModel, userMessageId, rootNodeId: nodeId },
        "run.updated",
      );
      const base = (i: number) => ({ runId, nodeId, ordinal: turn * 1000 + i });
      yield* putUserItem(threadId, `turn-item:${runId}:0`, userMessageId, "Start", base(0));
      for (let i = 1; i <= commands; i++) {
        if (i === commands / 2)
          yield* putAssistantItem(
            threadId,
            `turn-item:${runId}:${i}`,
            `message:${runId}:progress`,
            "Checking",
            base(i),
          );
        else
          yield* putCommandItem(threadId, `turn-item:${runId}:${i}`, {
            ...base(i),
            input: `check ${i}`,
          });
      }
      yield* putAssistantItem(
        threadId,
        `turn-item:${runId}:${commands + 1}`,
        `message:${runId}:reply`,
        "Done",
        base(commands + 1),
      );
    });

    yield* putThread(parentId, { projectId, modelSelection: customModel });
    yield* completedTurn(parentId, parentRunId, 0);
    yield* putFork(forkId, parentId, parentRunId, { projectId, modelSelection: customModel });
    for (let turn = 0; turn < 60; turn++) {
      yield* completedTurn(
        forkId,
        RunId.make(`run:fork-local-older:${turn}`),
        turn,
        turn === 0 ? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT + 10 : 0,
      );
    }

    const recent = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(forkId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      }),
    );
    assert.isTrue(recent.projection.visibleTurnItems.every((r) => r.visibility === "local"));
    const visit = Effect.fn("test.visitFork")(function* () {
      const { thread } = yield* store.getThreadProjection(forkId);
      yield* putThreadEvent("thread.visited", { ...thread, lastVisitedAt: DEFAULT_AT }, DEFAULT_AT);
    });
    yield* visit();

    const { spans, tracer } = traceSpans();
    const read = (target?: string) =>
      store
        .getThreadHistoryPage(forkId, recent.historyCursor!, target)
        .pipe(Effect.withTracer(tracer));
    const older = yield* read();
    assert.isAbove(older.items.length, 0);
    assert.isTrue(older.items.every((r) => r.visibility === "local"));
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");

    let group: (typeof older.items)[number] | undefined;
    for (let c: string | null = recent.historyCursor!; c !== null && group === undefined;) {
      const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
        forkId,
        c,
        undefined,
        false,
        "deferred-turns",
      );
      group = page.items.find((r) => r.item.deferredWork?.deferredTurn === true);
      c = page.nextCursor;
    }
    assert.isDefined(group);
    assert.equal(group!.visibility, "local");
    yield* visit();
    spans.length = 0;
    const expanded = yield* store
      .getThreadHistoryPage(
        forkId,
        group!.item.deferredWork!.cursor,
        String(group!.sourceItemId),
        false,
        "work",
      )
      .pipe(Effect.withTracer(tracer));
    assert.isTrue(expanded.items.some((r) => r.item.type === "command_execution"));
    assert.isTrue(expanded.items.every((r) => r.visibility === "local"));
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");

    const reply = older.items.find((r) => r.item.type === "assistant_message")!;
    const append = (bytes: number) => sql`
      UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.text', json_extract(payload_json, '$.text') || ${"x".repeat(bytes)})
      WHERE turn_item_id = ${reply.sourceItemId}`;
    const used = older.items.reduce((sum, r) => sum + projectedRowEncodedBytes(r), 0);
    yield* append(OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes - used);
    const exact = yield* read();
    assert.lengthOf(exact.items, older.items.length);
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");
    yield* read(older.items[0]!.sourceItemId);
    assert.include(spans, "ProjectionStore.readTimelineIndex");
    assert.deepEqual((yield* read()).items, exact.items);
    yield* append(1);
    assert.lengthOf((yield* read()).items, older.items.length - 1);
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  // regression: #25157 streamed payloads are not re-parsed to read their indexed timestamps
  it.effect("indexes streamed payload timestamps without parsing the payload JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("streamed-payload-parse");
      const runId = RunId.make("run:streamed-payload-parse:rolled-back");
      const createdAt = DateTime.makeUnsafe("2026-01-02T03:04:05.006Z");
      const updatedAt = DateTime.makeUnsafe("2026-01-02T03:04:06.007Z");
      const text = "x".repeat(128 * 1024);
      const messageId = MessageId.make("message:streamed-payload-parse");
      const itemId = TurnItemId.make("item:streamed-payload-parse");

      const parsedPayloads = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (parse) =>
          Effect.gen(function* () {
            yield* putMessage(
              threadId,
              messageId,
              {
                createdBy: "agent",
                creationSource: "server",
                runId,
                role: "assistant",
                text,
                streaming: true,
                createdAt,
                updatedAt,
              },
              updatedAt,
            );
            yield* putAssistantItem(
              threadId,
              itemId,
              messageId,
              text,
              {
                runId,
                status: "running",
                title: "Assistant",
                streaming: true,
                startedAt: createdAt,
                completedAt: null,
                updatedAt,
              },
              updatedAt,
            );
            return parse.mock.calls
              .filter(([json]) => typeof json === "string" && json.includes(text))
              .map(([json]) => (JSON.parse(json) as { readonly id: string }).id);
          }),
        (parse) => Effect.sync(() => parse.mockRestore()),
      );

      assert.deepStrictEqual(parsedPayloads, []);
      assert.deepStrictEqual(
        yield* sql`SELECT created_at, updated_at FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}`,
        [{ created_at: DateTime.formatIso(createdAt), updated_at: DateTime.formatIso(updatedAt) }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT updated_at FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}`,
        [{ updated_at: DateTime.formatIso(updatedAt) }],
      );
    }),
  );

  it.effect("SQL recovery selects unfinished runless native subagents", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("runless-native-recovery");
      const id = NodeId.make("node:runless-native-recovery");
      assert.notInclude(yield* store.getRecoveryThreadIds("runtime"), threadId);
      for (const status of ["pending", "running", "waiting", "completed"] as const) {
        yield* putSubagent(threadId, id, {
          parentNodeId: NodeId.make("node:runless-native-parent"),
          origin: "provider_native",
          nativeTaskRef: { driver, nativeId: "runless-native", strength: "strong" },
          title: "Workflow member",
          status,
        });
        assert.equal(
          (yield* store.getRecoveryThreadIds("runtime")).includes(threadId),
          status !== "completed",
        );
      }
    }),
  );

  it.effect(
    "worktree path and title lookups skip deleted threads, and can include archived ones",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:worktree-paths");
        const create = (id: string, worktreePath: string | null, archived = false) =>
          putThread(ThreadId.make(id), {
            projectId,
            title: `Title for ${id}`,
            branch: worktreePath === null ? null : id,
            worktreePath,
            archivedAt: archived ? DEFAULT_AT : null,
          });
        yield* create("thread:active", "/worktrees/active");
        yield* create("thread:archived", "/worktrees/archived", true);
        yield* create("thread:local", null);
        const deleted = yield* create("thread:deleted", "/worktrees/deleted");
        yield* putThreadEvent("thread.deleted", { ...deleted, deletedAt: DEFAULT_AT }, DEFAULT_AT);

        const active = ThreadId.make("thread:active");
        const archived = ThreadId.make("thread:archived");
        assert.deepEqual(yield* store.getThreadWorktreePaths(), [
          { threadId: active, worktreePath: "/worktrees/active" },
        ]);
        assert.deepEqual(yield* store.getThreadWorktreePaths({ includeArchived: true }), [
          { threadId: active, worktreePath: "/worktrees/active" },
          { threadId: archived, worktreePath: "/worktrees/archived" },
        ]);
        assert.deepEqual(
          yield* store.getThreadLinkMetadata([
            deleted.id,
            active,
            archived,
            ThreadId.make("unknown"),
          ]),
          {
            [active]: { title: "Title for thread:active", projectId },
            [archived]: { title: "Title for thread:archived", projectId },
          },
        );
        assert.deepEqual(yield* store.getThreadTitles([deleted.id, active, archived]), {
          [active]: "Title for thread:active",
          [archived]: "Title for thread:archived",
        });
      }),
  );

  it.effect("keeps a run's explicit queue marker through a run.updated that omits it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("explicit-queue-stale-update");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      yield* updRun(run, { explicitQueue: true });
      yield* updRun(run, { status: "completed", completedAt: DEFAULT_AT });
      const updated = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.deepEqual([updated?.status, updated?.explicitQueue], ["completed", true]);
    }),
  );

  it.effect("records restart-cancelled work without regressing a run that completed since", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      yield* updRun(run, { status: "completed", completedAt: DEFAULT_AT });
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* emit(
        "run.background-work-cancelled",
        threadId,
        { runId: run.id, restartCancelledBackgroundWork: work },
        DEFAULT_AT,
        {
          runId: run.id,
          providerInstanceId,
        },
      );
      const recorded = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.deepEqual(
        [recorded?.status, recorded?.restartCancelledBackgroundWork],
        ["completed", work],
      );
      const [recovery] = (yield* store.getThreadRecords(threadId, ["runs"], { runIds: [run.id] }))
        .runs;
      assert.deepEqual(
        [recovery?.status, recovery?.restartCancelledBackgroundWork],
        ["completed", work],
      );
    }),
  );

  it.effect("command reads skip finished leaf nodes of finished runs", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const sharedSessionId = ProviderSessionId.make("s:ss:shared");
      const threadId = yield* addRolledBackRecoveryCandidate("sln");
      const settledRun = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const activeRun = yield* putRun(threadId, "r:sln:active", {
        ordinal: 2,
        rootNodeId: NodeId.make("n:sln:active-root"),
        status: "running",
      });
      const nodes = [
        ["settled-root", settledRun, "root_turn", "completed"],
        ["settled-tool", settledRun, "tool_call", "completed"],
        ["settled-message", settledRun, "assistant_message", "failed"],
        ["settled-reasoning", settledRun, "reasoning", "cancelled"],
        ["settled-subagent", settledRun, "subagent", "completed"],
        ["settled-run-live-tool", settledRun, "tool_call", "running"],
        ["settled-run-todo", settledRun, "todo_list", "running"],
        ["active-run-done-tool", activeRun, "tool_call", "completed"],
        ["active-run-todo", activeRun, "todo_list", "running"],
      ] as const;
      for (const [name, run, kind, status] of nodes) {
        const id = NodeId.make(`n:sln:${name}`);
        yield* putNode(threadId, id, {
          runId: run.id,
          rootNodeId: kind === "root_turn" ? id : run.rootNodeId!,
          parentNodeId: kind === "root_turn" ? null : run.rootNodeId,
          kind,
          status,
          countsForRun: kind === "root_turn",
        });
        if (kind === "todo_list") {
          yield* emit(
            "plan.updated",
            threadId,
            {
              id: PlanId.make(`p:sln:${name}`),
              threadId,
              runId: run.id,
              nodeId: id,
              status: "active",
              kind: "todo_list",
              steps: [],
            },
            DEFAULT_AT,
            { runId: run.id, nodeId: id, driver },
          );
        }
      }
      const settledCpId = CheckpointId.make("cp:sln:earlier");
      yield* putCheckpoint(threadId, CheckpointScopeId.make("s:sln:root"), settledCpId, {
        runId: RunId.make("r:sln:earlier"),
        nodeId: NodeId.make("n:sln:earlier-root"),
        ref: CheckpointRef.make("refs/t3/sln/1"),
      });
      const nodeNames = (records: { readonly nodes: ReadonlyArray<{ readonly id: string }> }) =>
        records.nodes
          .map((n) => n.id.replace("n:sln:", ""))
          .filter((name) => nodes.some(([c]) => c === name))
          .toSorted();

      assert.deepEqual(
        nodeNames(
          yield* store.getThreadRecords(threadId, ["nodes"], { omitSettledLeafNodes: true }),
        ),
        [
          "active-run-done-tool",
          "active-run-todo",
          "settled-root",
          "settled-run-live-tool",
          "settled-run-todo",
          "settled-subagent",
        ],
      );
      assert.deepEqual(
        nodeNames(yield* store.getThreadRecords(threadId, ["nodes"])),
        nodes.map(([n]) => n).toSorted(),
      );
      // A todo list stays running after its run ends; counted as live work, old runs would ride along.
      const liveWindow = (yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 }))
        .projection;
      assert.deepEqual(nodeNames(liveWindow), ["active-run-todo", "settled-run-live-tool"]);
      assert.deepEqual(idsOf(liveWindow.plans), [PlanId.make("p:sln:active-run-todo")]);
      assert.deepEqual(idsOf(liveWindow.checkpoints), [settledCpId]);

      const subagents = [
        ["delivered", settledRun, "completed", "delivered"],
        ["acknowledged", settledRun, "failed", "acknowledged"],
        ["disposed", settledRun, "cancelled", "disposed"],
        ["pending-delivery", settledRun, "completed", "pending"],
        ["claimed", settledRun, "completed", "claimed"],
        ["no-delivery", settledRun, "interrupted", null],
        ["running", settledRun, "running", null],
        ["active-run-delivered", activeRun, "completed", "delivered"],
      ] as const;
      const childThreadIds: Partial<Record<(typeof subagents)[number][0], ThreadId>> = {
        delivered: ThreadId.make("t:ss:child-a"),
        running: ThreadId.make("t:ss:child-a"),
        "no-delivery": ThreadId.make("t:ss:child-b"),
      };
      for (const [index, [name, run, status, delivery]] of subagents.entries()) {
        const id = NodeId.make(`n:ss:${name}`);
        const childThreadId = childThreadIds[name] ?? null;
        const ptId = ProviderThreadId.make(`pt:ss:${name}`);
        yield* putSubagentItem(threadId, `i:ss:${name}`, id, {
          runId: run.id,
          nodeId: id,
          ordinal: 100 + index,
          status: status === "running" ? "running" : "completed",
          title: name,
          childThreadId,
        });
        yield* putSubagent(threadId, id, {
          runId: run.id,
          parentNodeId: run.rootNodeId!,
          providerThreadId: ptId,
          childThreadId,
          title: name,
          status,
          ...(delivery === null
            ? {}
            : { completionDelivery: { state: delivery, observedByRunId: null } }),
        });
        yield* putNode(threadId, id, {
          runId: run.id,
          rootNodeId: run.rootNodeId!,
          parentNodeId: run.rootNodeId,
          kind: "subagent",
          status,
        });
        yield* putProviderThread(threadId, ptId, {
          appThreadId: ThreadId.make(`t:ss:child:${name}`),
          providerSessionId: name === "acknowledged" ? sharedSessionId : null,
          status: "idle",
          firstRunOrdinal: null,
        });
      }
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id) VALUES (${sharedSessionId}, ${threadId})`;
      const kept = [
        "active-run-delivered",
        "claimed",
        "no-delivery",
        "pending-delivery",
        "running",
      ];
      const { value: commandRecords, statements: cmdStmts } = yield* traced(
        store.getThreadRecords(threadId, ["nodes", "providerThreads"], {
          omitSettledLeafNodes: true,
          omitSettledSubagentRecords: true,
        }),
      );
      assert.deepEqual(
        commandRecords.nodes
          .flatMap((n) => (n.kind === "subagent" ? [n.id.split(":").at(-1)] : []))
          .toSorted(),
        [...kept, "settled-subagent"],
      );
      assert.deepEqual(
        commandRecords.providerThreads.map((t) => t.id.split(":").at(-1)).toSorted(),
        ["acknowledged", ...kept],
      );
      assert.lengthOf(
        (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
        subagents.length,
      );
      // A dispatcher's statistics: the mostly NULL owner and session indexes match every row.
      yield* sql`ANALYZE orchestration_v2_projection_provider_threads`;
      yield* sql`DELETE FROM sqlite_stat1 WHERE tbl = 'orchestration_v2_projection_provider_threads'`;
      for (const [index, stat] of [
        ["sqlite_autoindex_orchestration_v2_projection_provider_threads_1", "5531 1"],
        ["orchestration_v2_projection_provider_threads_thread_idx", "5531 1"],
        ["orchestration_v2_projection_provider_threads_owner_idx", "5531 5531"],
        ["orchestration_v2_projection_provider_threads_session_idx", "5531 2766"],
      ] as const) {
        yield* sql`INSERT INTO sqlite_stat1 VALUES ('orchestration_v2_projection_provider_threads', ${index}, ${stat})`;
      }
      yield* sql`ANALYZE sqlite_schema`;
      for (const [table, seeks] of [
        [
          "nodes",
          [
            "SEARCH node USING INTEGER PRIMARY KEY",
            "SEARCH settled USING COVERING INDEX",
            "SEARCH settled_node USING COVERING INDEX",
            "subagents_settled_idx (thread_id=?)",
            "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
          ],
        ],
        [
          "provider_threads",
          [
            "SEARCH orchestration_v2_projection_provider_threads USING INTEGER PRIMARY KEY",
            "provider_threads_session_idx (provider_session_id=?)",
            "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
          ],
        ],
      ] as const) {
        yield* assertPlanMatches(
          cmdStmts.find((s) => s.includes(`FROM orchestration_v2_projection_${table}`)),
          seeks,
          { forbid: [`SCAN orchestration_v2_projection_${table}`] },
        );
      }
      const subagentNames = (r: {
        readonly subagents: ReadonlyArray<{ readonly title: string | null }>;
      }) => r.subagents.map((s) => s.title ?? "").toSorted();
      assert.deepEqual(
        subagentNames(
          yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }),
        ),
        kept,
      );
      assert.deepEqual(
        subagentNames(yield* store.getThreadRecords(threadId, ["subagents"])),
        subagents.map(([n]) => n).toSorted(),
      );
      const deliveredId = NodeId.make("n:ss:delivered");
      const forTask = yield* store.getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
        omitSettledSubagents: { except: [deliveredId] },
        nodeIds: [NodeId.make("n:sln:settled-tool")],
        turnItemNodeIds: [deliveredId],
      });
      assert.deepEqual(subagentNames(forTask), [...kept, "delivered"].toSorted());
      assert.deepEqual(nodeNames(forTask), ["settled-tool"]);
      assert.deepEqual(
        forTask.turnItems.map((i) => i.title),
        ["delivered"],
      );
      assert.strictEqual(yield* store.getSubagentCount(threadId), subagents.length);
      assert.deepEqual(
        [...(yield* store.listAppOwnedChildThreadIds(threadId))],
        [childThreadIds.delivered, childThreadIds["no-delivery"]],
      );
      const { statements } = yield* traced(store.getThreadShell(threadId));
      const plan = (yield* queryPlan(
        statements.find((s) => s.includes("FROM orchestration_v2_projection_subagents task")),
      )).filter((d) => d.startsWith("SEARCH "));
      const holdStart = plan.findIndex((d) => d.startsWith("SEARCH task "));
      assert.isAtLeast(holdStart, 0);
      const [taskLookup, runLookup, itemLookup] = plan.slice(holdStart, holdStart + 3);
      assert.include(taskLookup, "orchestration_v2_projection_subagents_settled_idx");
      assert.include(
        runLookup,
        "SEARCH r USING INDEX sqlite_autoindex_orchestration_v2_projection_runs_1",
      );
      assert.include(
        itemLookup,
        "SEARCH i USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
      );
    }),
  );

  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:provider-usage-reload");
      const ptId = ProviderThreadId.make("provider-thread:provider-usage-reload");
      const turnId = ProviderTurnId.make("provider-turn:provider-usage-reload");
      const opencode = ProviderDriverKind.make("opencode");
      const initialUsage = {
        usedTokens: 12_000,
        maxTokens: 200_000,
        inputTokens: 11_000,
        outputTokens: 1_000,
        updatedAt: "2026-08-29T12:00:00.000Z",
      } as const;
      const replacementUsage = {
        usedTokens: 18_000,
        maxTokens: 200_000,
        inputTokens: 16_000,
        outputTokens: 2_000,
        updatedAt: "2026-08-29T12:00:01.000Z",
      } as const;
      yield* putThread(threadId, {
        projectId: ProjectId.make("project:provider-usage-reload"),
        title: "Provider usage reload",
      });
      const turnBase = {
        nodeId: NodeId.make("node:provider-usage-reload"),
        nativeTurnRef: { driver: opencode, nativeId: "prompt", strength: "weak" as const },
        driver: opencode,
      };
      yield* putProviderTurn(threadId, ptId, turnId, {
        ...turnBase,
        status: "running",
        tokenUsage: initialUsage,
      });
      yield* putProviderTurn(threadId, ptId, turnId, { ...turnBase, status: "completed" });
      const reloaded = (yield* store.getThreadProjection(threadId)).providerTurns[0];
      assert.deepEqual([reloaded?.tokenUsage, reloaded?.status], [initialUsage, "completed"]);
      yield* putProviderTurn(threadId, ptId, turnId, {
        ...turnBase,
        status: "completed",
        tokenUsage: replacementUsage,
      });
      assert.deepEqual(
        (yield* store.getThreadProjection(threadId)).providerTurns[0]?.tokenUsage,
        replacementUsage,
      );
      // OpenCode compacted after the last step, so the final report has no current context size.
      yield* putProviderTurn(threadId, ptId, turnId, {
        ...turnBase,
        status: "completed",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "unavailable",
          hasSubagents: false,
        },
      });
      assert.isUndefined((yield* store.getThreadProjection(threadId)).providerTurns[0]?.tokenUsage);
    }),
  );

  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("t:bsh");
      const iid = (n: number | string) => TurnItemId.make(`i:bsh:${n}`);
      const rid = (n: number | string) => RunId.make(`r:bsh:${n}`);
      const mid = (n: number | string) => MessageId.make(`m:bsh:${n}`);
      const nid = (n: number | string) => NodeId.make(`n:bsh:${n}`);
      // The raw SQL edits below stand in for committed writes, which always append a thread event.
      let revision = 0;
      const committed = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        appendRevisionEvent(threadId, ++revision).pipe(Effect.andThen(read));
      const historyPage = (c: string, target?: string, mode?: "deferred" | "work") =>
        committed(store.getThreadHistoryPage(threadId, c, target, false, mode));
      const setRun = (where: string, runId: string | null) =>
        runId === null
          ? updItems("run_id = NULL, payload_json = json_set(payload_json, '$.runId', NULL)", where)
          : updItems("run_id = ?, payload_json = json_set(payload_json, '$.runId', ?)", where, [
              runId,
              runId,
            ]);
      const setDelegateToolAt = (ord: number) =>
        updItems(
          "type = 'dynamic_tool', payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'), inline_work_output = 1",
          `ordinal = ${ord}`,
        );
      const win = (opts: Parameters<typeof store.getThreadSnapshotWindow>[1]) =>
        store.getThreadSnapshotWindow(threadId, opts);
      const sqlPageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const defWin = (extra?: Partial<Parameters<typeof store.getThreadSnapshotWindow>[1]>) =>
        win({ rowLimit: sqlPageLimit, userTurnLimit: 10, deferWork: true, ...extra });
      const flatPolicy = { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined };
      const updItems = (setSql: string, where = "1=1", params: ReadonlyArray<unknown> = []) =>
        sql.unsafe(
          `UPDATE orchestration_v2_projection_turn_items SET ${setSql} WHERE thread_id = ? AND ${where}`,
          [...params, threadId],
        );
      const setItemTypeAt = (ord: number, type: "command_execution" | "user_message") =>
        updItems(
          "type = ?, payload_json = json_set(payload_json, '$.type', ?)",
          `ordinal = ${ord}`,
          [type, type],
        );
      const resetCmdRange = (lo: number, hi: number) =>
        updItems(
          "type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')",
          `ordinal BETWEEN ${lo} AND ${hi}`,
        );
      const setRunStatus = (runId: string, status: string) =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${runId}`;
      const itemRow = (id: string, ord: number, extra: Record<string, unknown> = {}) =>
        sqlTurnItemJson(threadId, id, ord, extra);
      const runRow = (id: string, ord: number, extra: Record<string, unknown> = {}) =>
        sqlRunJson(threadId, id, ord, extra);

      yield* putThread(threadId);
      const runRows: Array<Record<string, unknown>> = [];
      const itemRows: Array<Record<string, unknown>> = [];
      for (let ord = 1; ord <= 1_000; ord += 1) {
        const runId = rid(ord);
        runRows.push(runRow(runId, ord, { userMessageId: mid(ord), rootNodeId: nid(ord) }));
        itemRows.push(
          itemRow(iid(ord), ord, {
            runId,
            title: `command ${ord}`,
            input: `echo ${ord}`,
            ...(ord === 1 || ord === 1_000
              ? {
                  type: "user_message",
                  createdBy: "user",
                  creationSource: "web",
                  messageId: mid(ord),
                  inputIntent: "turn_start",
                  text: `Turn ${ord}`,
                  attachments: [],
                }
              : {}),
          }),
        );
      }
      yield* insertSqlRuns(threadId, runRows);
      yield* insertSqlTurnItems(threadId, itemRows);
      for (const ord of [1, 1_000])
        yield* putMessage(threadId, mid(ord), {
          runId: rid(ord),
          nodeId: nid(ord),
          text: `Turn ${ord}`,
        });

      const scopeId = CheckpointScopeId.make("s:bsh:root");
      const baselineId = CheckpointId.make("cp:bsh:base");
      yield* putCheckpointScope(threadId, scopeId, {
        runId: rid(1000),
        nodeId: nid(1000),
        cwd: "/repo/worktree",
      });
      // A reused root scope can retain its original baseline on a node outside the window.
      yield* putCheckpoint(threadId, scopeId, baselineId, {
        nodeId: nid(1),
        ordinalWithinScope: 0,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/t3/bsh/0"),
      });
      const repoScope = yield* putCheckpointScope(threadId, "s:bsh:repo", {
        runId: rid(1),
        nodeId: nid(1),
        parentScopeId: scopeId,
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
        cwd: "/repo/worktree/api",
        label: "api",
        repositoryPath: "/repo/worktree/api",
      });
      const repoCpId = CheckpointId.make("cp:bsh:repo");
      yield* putCheckpoint(threadId, repoScope.id, repoCpId, {
        runId: rid(1000),
        nodeId: nid(1000),
        ordinalWithinScope: 1_000,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/t3/bsh/repo/1000"),
        files: [{ path: "src/main.ts", kind: "modified", additions: 1, deletions: 0 }],
      });

      const snapshots = yield* Effect.all(
        Array.from({ length: 4 }, () => win({ rowLimit: 76 })),
        { concurrency: 4 },
      );
      for (const { projection: p } of snapshots) {
        assert.deepEqual(
          [
            p.turnItems.length,
            p.runs.length,
            p.visibleTurnItems.length,
            p.turnItems[0]?.ordinal,
            p.turnItems.at(-1)?.ordinal,
          ],
          [76, 76, 76, 925, 1_000],
        );
        assert.deepEqual(idsOf(p.messages), [mid(1000)]);
        assert.deepEqual(idsOf(p.checkpointScopes), [scopeId, repoScope.id]);
        assert.deepEqual(p.checkpointScopes[1], repoScope);
        assert.deepEqual(idsOf(p.checkpoints), [repoCpId, baselineId]);
      }

      const humanWin = () =>
        win({ rowLimit: 77, userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns });
      assert.lengthOf(
        (yield* humanWin()).projection.turnItems,
        THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      );
      yield* setItemTypeAt(1000, "command_execution");
      assert.lengthOf((yield* humanWin()).projection.turnItems, 77);
      yield* setItemTypeAt(1000, "user_message");

      // Fewer than 75 rows still need a byte pass after materializing wire payloads.
      yield* updItems(
        "type = 'assistant_message', payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', ?, '$.messageId', turn_item_id, '$.streaming', json('false'))",
        "ordinal BETWEEN 2 AND 70",
        ["x".repeat(40_000)],
      );
      let byteMat = 0;
      const bytePage = yield* historyPage(cursorOf(threadId, iid(71), 70)).pipe(
        Effect.provideService(Statement.CurrentTransformer, (stmt) => {
          const [q, params] = stmt.compile();
          if (
            q.includes("SELECT item.thread_id, item.turn_item_id, item.payload_json") &&
            typeof params[0] === "string"
          ) {
            byteMat += (JSON.parse(params[0]) as ReadonlyArray<unknown>).length;
          }
          return Effect.succeed(stmt);
        }),
      );
      assert.isAbove(bytePage.items.length, 0);
      assert.isBelow(bytePage.items.length, 70);
      assert.isAtMost(byteMat, bytePage.items.length + 2);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bytePage.items), "utf8"),
        OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
      const byteIds = srcIdsOf(bytePage.items);
      for (let next = bytePage.nextCursor, pages = 0; next !== null; pages += 1) {
        assert.isBelow(pages, 70);
        const page = yield* historyPage(next);
        assert.isAbove(page.items.length, 0);
        byteIds.unshift(...srcIdsOf(page.items));
        next = page.nextCursor;
      }
      assert.deepEqual(
        byteIds,
        ordinalsFrom(1, 70).map((n) => String(iid(n))),
      );

      // Selected message reads recover ordinals for only the loaded messages.
      const [m1, m1000, mAbs] = [mid(1), mid(1000), mid("absent")];
      for (const [sfx, tId, ord, mId] of [
        ["dup", threadId, 0, m1000],
        ["other", "t:bsh:other", -1, m1],
        ["null", threadId, -2, null],
        ["miss", threadId, -3, undefined],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
          VALUES (${iid(`ord-${sfx}`)}, ${tId}, ${ord}, 'user_message', 'completed', ${DEFAULT_AT_ISO}, ${encodeUnknownJsonString({ messageId: mId })})`;
      }
      const { value: selected, statements: msgStmts } = yield* traced(
        store.getMessagesById(threadId, [m1, m1000, m1, mAbs]),
      );
      assert.isFalse(msgStmts.some((q) => q.includes("turn_items")));
      assert.deepEqual(
        [selected.size, selected.get(m1)?.id, selected.get(m1000)?.id, selected.has(mAbs)],
        [2, m1, m1000, false],
      );
      assert.equal((yield* store.getMessagesById(threadId, [])).size, 0);
      assert.equal((yield* store.getMessagesById(ThreadId.make("other-thread"), [m1])).size, 0);
      const readMsgIds = (f?: ProjectionStore.ProjectionRecordFilter) =>
        store
          .getThreadRecords(threadId, ["messages"], f)
          .pipe(Effect.map((r) => idsOf(r.messages)));
      for (const m of (yield* store.getThreadRecords(threadId, ["messages"])).messages)
        assert.deepEqual(selected.get(m.id), m);
      for (const f of [
        undefined,
        { messageRoles: ["user", "assistant"] as const },
        { messageIds: [m1, m1000, mAbs] },
        { messageRoles: ["user"] as const },
        { messageRunIds: [rid(1), rid(1000)] },
      ]) {
        assert.deepEqual(yield* readMsgIds(f), [m1000, m1]);
      }
      assert.deepEqual(yield* readMsgIds({ messageIds: [] }), []);
      assert.deepEqual(yield* readMsgIds({ messageIds: [m1] }), [m1]);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'i:bsh:ord-%'`;
      yield* resetCmdRange(2, 70);

      // Targeted page across >maxUserTurns human turns still reaches its target.
      yield* updItems(
        "type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn', '$.attachments', json('[]'))",
        "ordinal BETWEEN 600 AND 644",
      );
      assert.strictEqual(
        String(
          (yield* historyPage(cursorOf(threadId, iid(645), 644), iid(600))).items[0]?.sourceItemId,
        ),
        iid(600),
      );
      yield* resetCmdRange(600, 644);

      // A turn split by the row budget keeps an interrupt result's request on the same page.
      yield* setItemTypeAt(1, "command_execution");
      yield* updItems(
        "run_id = 'r:bsh:400', type = CASE ordinal WHEN 400 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END, payload_json = json_set(payload_json, '$.runId', 'r:bsh:400', '$.message', 'Stop', '$.type', CASE ordinal WHEN 400 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END)",
        "ordinal IN (400, 580)",
      );
      assertIdSet(idSet((yield* historyPage(cursorOf(threadId, iid(590), 589))).items), {
        has: [iid(580), iid(400)],
        lacks: [iid(401)],
      });
      yield* updItems(
        "run_id = 'r:bsh:' || ordinal, type = 'command_execution', payload_json = json_set(payload_json, '$.runId', 'r:bsh:' || ordinal, '$.type', 'command_execution')",
        "ordinal IN (400, 580)",
      );
      yield* setItemTypeAt(1, "user_message");

      // A settled subagent of an old run is outside the window; its page carries its record.
      const subId = nid("subagent");
      yield* updItems(
        "type = 'subagent', payload_json = json_set(payload_json, '$.type', 'subagent', '$.subagentId', ?, '$.origin', 'provider_native', '$.driver', ?, '$.providerInstanceId', ?, '$.childThreadId', json('null'), '$.prompt', 'Look', '$.result', 'Done')",
        "ordinal = 580",
        [subId, driver, providerInstanceId],
      );
      yield* putSubagent(threadId, subId, {
        runId: rid(580),
        parentNodeId: nid(580),
        origin: "provider_native",
        prompt: "Look",
        title: "Old child",
        model: "claude-haiku-4-5-20251001",
        result: "Done",
      });
      assert.deepEqual((yield* win({ rowLimit: 76 })).projection.subagents, []);
      const subPage = yield* historyPage(cursorOf(threadId, iid(590), 589));
      assert.deepEqual(
        subPage.subagents?.map((a) => [a.id, a.model]),
        [[subId, "claude-haiku-4-5-20251001"]],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${subId}`;
      yield* setItemTypeAt(580, "command_execution");

      // Older pages and timeline pages read the rows near the page, not the whole history.
      yield* setItemTypeAt(1, "command_execution");
      const pageStmts: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recStmts = Effect.fn("test.recordPageStatements")(function* <A, E, R>(
        read: Effect.Effect<A, E, R>,
      ) {
        const { value, statements } = yield* committed(captureCompiled(read));
        pageStmts.push(...statements);
        return value;
      });
      const olderCursor = cursorOf(threadId, iid(990), 989);
      const olderMax = OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems;
      for (const workMode of [undefined, "deferred"] as const) {
        const read = (target?: string) =>
          store.getThreadHistoryPage(threadId, olderCursor, target, false, workMode);
        const page = yield* recStmts(read());
        assert.deepEqual(
          page.items.map((r) => r.item.ordinal),
          ordinalsFrom(990 - olderMax, olderMax),
        );
        assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor!).p, 989 - olderMax);
        assert.strictEqual(
          (yield* captureCompiled(read(iid(950)))).statements.filter(([q]) =>
            q.includes("item.inline_work_output = 1"),
          ).length,
          0,
        );
        assert.deepEqual(yield* read(), page);
      }
      for (const [view, ords] of [
        ["activity", ordinalsFrom(902, 20)],
        ["messages", [1000]],
      ] as const) {
        const read = store.getTimelinePage(threadId, { afterPosition: 900, limit: 20, view });
        const page = yield* recStmts(read);
        assert.deepEqual(
          page.items.map((r) => [r.item.ordinal, r.position]),
          ords.map((o) => [o, o - 1]),
        );
        assert.strictEqual(page.totalItems, 1000);
        if (view === "messages") {
          assert.deepEqual(
            yield* recStmts(
              store.getTimelinePage(threadId, {
                view,
                beforePosition: Number.POSITIVE_INFINITY,
                limit: 20,
              }),
            ),
            page,
          );
        }
        yield* store.getTimelinePage(threadId, { attachmentId: "absent", limit: 1 });
        assert.deepEqual(yield* read, page);
      }
      {
        const isCount = ([q]: readonly [string, ReadonlyArray<unknown>]) =>
          /COUNT\(\*\)|OFFSET/.test(q);
        const pagePath = "file:/history-page-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(pagePath);
        yield* sql`VACUUM INTO ${pagePath}`;
        for (const [q, params] of pageStmts.filter(isCount)) {
          const plan = copy
            .prepare(`EXPLAIN QUERY PLAN ${q}`)
            .all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((r) => String(r.detail))
            .filter((d) => d.includes("orchestration_v2_projection_turn_items"));
          assert.isTrue(
            plan.every((d) => d.includes("COVERING INDEX")),
            `${q}\n${plan.join("\n")}`,
          );
        }
        yield* assertVmStepsBounded(
          "file:/history-page-row-steps?vfs=memdb",
          pageStmts.filter((s) => !isCount(s)),
          (db) => {
            db.exec(
              "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 400",
            );
          },
        );
      }
      // Rows that a rolled-back run hides below the page still shift every position above them.
      const setOldRuns = (status: "rolled_back" | "completed") =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status}) WHERE thread_id = ${threadId} AND ordinal BETWEEN 100 AND 109`;
      yield* setOldRuns("rolled_back");
      assert.strictEqual(
        decodeThreadHistoryCursor((yield* historyPage(olderCursor)).nextCursor!).p,
        989 - olderMax - 10,
      );
      const shiftedTl = yield* committed(
        store.getTimelinePage(threadId, { afterPosition: 900, limit: 1, view: "activity" }),
      );
      assert.deepEqual([shiftedTl.totalItems, shiftedTl.items[0]?.item.ordinal], [990, 912]);
      yield* setOldRuns("completed");
      yield* setItemTypeAt(1, "user_message");

      const retainedReqPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH selected AS (SELECT run_id, type FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} ORDER BY ordinal DESC, turn_item_id DESC LIMIT 77)
        SELECT request.payload_json FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (SELECT run_id FROM selected WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL)
          AND request.type = 'run_interrupt_request'`;
      assert.isTrue(
        retainedReqPlan.some((r) =>
          r.detail.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
        ),
      );

      const itemId = iid(925);
      const older = (yield* win({ rowLimit: 76, anchorItemId: itemId })).projection;
      assert.deepEqual(
        [
          older.turnItems.length,
          older.runs.length,
          older.turnItems[0]?.ordinal,
          older.turnItems.at(-1)?.ordinal,
        ],
        [76, 76, 850, 925],
      );
      const stored = yield* store.getTurnItem({ threadId, itemId });
      assert.strictEqual(stored?.type === "command_execution" ? stored.output : undefined, "ok");
      assert.isNull(yield* store.getTurnItem({ threadId: ThreadId.make("thread:other"), itemId }));

      const initPage = buildBoundedThreadProjection(
        yield* win({
          rowLimit: sqlPageLimit,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        }),
      );
      const loadedIds = srcIdsOf(initPage.projection.visibleTurnItems);
      let pageCount = 1;
      for (let cursor = initPage.historyCursor; cursor !== null; pageCount += 1) {
        const snap = yield* win({
          rowLimit: olderMax + 2,
          userTurnLimit: OLDER_THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          anchorItemId: TurnItemId.make(decodeThreadHistoryCursor(cursor).si),
        });
        assert.isAtMost(
          snap.projection.visibleTurnItems.length,
          THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        );
        const page = selectHistoryPageFromCursor({
          items: snap.projection.visibleTurnItems,
          cursor,
          snapshotSequence: snap.snapshotSequence,
        });
        loadedIds.push(...srcIdsOf(page.items));
        cursor = page.nextCursor;
      }
      assert.isAtLeast(pageCount, 3);
      assert.deepEqual([loadedIds.length, new Set(loadedIds).size], [1_000, 1_000]);
      assert.deepEqual(
        loadedIds.toSorted((a, b) => Number(a.split(":").at(-1)) - Number(b.split(":").at(-1))),
        ordinalsFrom(1, 1_000).map((n) => String(iid(n))),
      );

      yield* setItemTypeAt(1000, "command_execution");
      const sharedRunId = rid(1);
      yield* setRun("1=1", sharedRunId);
      yield* updItems(
        "ordinal = 1000, payload_json = json_set(payload_json, '$.ordinal', 1000)",
        "ordinal = 999",
      );
      const { value: defSnap, statements: defStmts } = yield* traced(defWin());
      const deferred = defSnap.projection.visibleTurnItems;
      const defQuery = defStmts.find((s) => s.includes("blocked_runs AS MATERIALIZED"));
      assert.isDefined(defQuery);
      const defPlan = yield* sql.unsafe<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>(`EXPLAIN QUERY PLAN ${defQuery}`);
      const blockedNode = defPlan.find((r) => r.detail === "MATERIALIZE blocked_runs");
      assert.isDefined(blockedNode);
      assert.include(
        defPlan.find((r) => r.parent === blockedNode!.id && r.detail.startsWith("SEARCH "))
          ?.detail ?? "",
        "run_id=?",
      );
      assert.lengthOf(deferred, 3);
      assert.strictEqual(deferred[0]?.sourceItemId, iid(1));
      const anchor = deferred[1]!;
      assert.strictEqual(anchor.item.deferredWork?.itemCount, 999);
      const drainCommittedWork = Effect.fn("test.drainCommittedWork")(function* (
        workAnchor: typeof anchor,
        checkPos = false,
      ) {
        const ids: Array<string> = [];
        let pages = 0;
        for (
          let wc: string | null = workAnchor.item.deferredWork!.cursor;
          wc !== null;
          pages += 1
        ) {
          assert.isBelow(pages, 20);
          const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
            wc,
            workAnchor.sourceItemId,
            "work",
          );
          assert.isAtMost(page.items.length, olderMax);
          assert.strictEqual(page.hasMoreHistory, page.nextCursor !== null);
          ids.unshift(...srcIdsOf(page.items));
          if (checkPos && page.nextCursor !== null)
            assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor).p, 1_000 - ids.length);
          wc = page.nextCursor;
        }
        return { ids, pages };
      });
      const drained = yield* drainCommittedWork(anchor, true);
      assert.isAtLeast(drained.pages, 3);
      assert.deepEqual(drained.ids, [
        ...ordinalsFrom(2, 997).map((n) => String(iid(n))),
        iid(1000),
        iid(999),
      ]);

      const secondId = iid(2);
      const secondBase = makeItemBase(threadId, secondId, {
        runId: (yield* store.getTurnItem({ threadId, itemId: secondId }))!.runId,
        ordinal: 2,
        title: "command 2",
      });
      const newestCursor = cursorOf(threadId, iid(1000), 1000);
      for (const inline of [
        { toolName: "t3-code.delegate_task" },
        { toolName: "mcp__t3_code__delegate_task" },
        { toolName: "mcp__docs__search", output: { next: "Delegate-Task" } },
        { toolName: "view_image", viewedImagePath: "/repo/screenshot.png" },
        { toolName: "mcp__docs__chart", output: { [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" } } },
        { toolName: "mcp__t3-code__send_to_user" },
        // OpenCode Code Mode reports a nested send_to_user call as one `execute` item.
        { toolName: "execute", output: JSON.stringify({ sentMessage: "Draft" }) },
      ]) {
        yield* putTurnItem({ ...secondBase, type: "dynamic_tool", input: {}, ...inline });
        const rows = (yield* defWin()).projection.visibleTurnItems;
        assert.isUndefined(rows.find((r) => r.item.ordinal === 2)?.item.deferredWork);
        assert.strictEqual(rows.find((r) => r.item.deferredWork)?.item.ordinal, 3);
        const page = yield* historyPage(newestCursor, undefined, "deferred");
        assert.isUndefined(page.items.find((r) => r.item.ordinal === 2)?.item.deferredWork);
        const { value: jump, statements: pageReadStmts } = yield* traced(
          historyPage(newestCursor, iid(2), "deferred"),
        );
        const inlineItem = jump.items.find((r) => r.sourceItemId === secondId)?.item;
        assert.deepEqual([inlineItem?.type, inlineItem?.deferredWork], ["dynamic_tool", undefined]);
        assert.isFalse(pageReadStmts.some((s) => s.includes("item.inline_work_output = 1")));
      }

      // A cursor on inline output must resolve to its own row, even inside a work group.
      yield* setDelegateToolAt(4);
      yield* updItems("run_id = NULL", "ordinal BETWEEN 3 AND 6");
      assert.deepEqual(
        (yield* historyPage(
          cursorOf(threadId, iid(6), 6, { inclusive: true }),
          iid(3),
          "work",
        )).items.map((r) => r.item.ordinal),
        [3, 5, 6],
      );
      yield* updItems("run_id = ?", "ordinal BETWEEN 3 AND 6", [sharedRunId]);
      for (const [pos, laterStatus, laterRun] of [
        [0, "completed", sharedRunId],
        [999, "running", rid(300)],
      ] as const) {
        yield* updItems(
          "status = ?, run_id = ?, payload_json = json_set(payload_json, '$.status', ?, '$.runId', ?)",
          "ordinal >= 300",
          [laterStatus, laterRun, laterStatus, laterRun],
        );
        assert.deepEqual(
          (yield* historyPage(cursorOf(threadId, iid(4), pos), undefined, "deferred")).items.map(
            (r) => r.item.ordinal,
          ),
          [1, 2, 3],
        );
      }
      // Missing cursor row falls back to position.
      yield* updItems(
        "status = CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END, run_id = CASE WHEN ordinal <= 700 THEN 'r:bsh:300' ELSE ? END, payload_json = json_set(payload_json, '$.status', CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END, '$.runId', CASE WHEN ordinal <= 700 THEN 'r:bsh:300' ELSE ? END)",
        "ordinal >= 100",
        [sharedRunId, sharedRunId],
      );
      yield* setDelegateToolAt(720);
      assert.strictEqual(
        (yield* historyPage(cursorOf(threadId, iid("gone"), 800), undefined, "deferred")).items.at(
          -1,
        )?.item.ordinal,
        720,
      );
      yield* updItems(
        "status = 'completed', run_id = ?, payload_json = json_set(payload_json, '$.status', 'completed', '$.runId', ?)",
        "ordinal >= 100",
        [sharedRunId, sharedRunId],
      );
      yield* updItems(
        "type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution'), inline_work_output = 0",
        "ordinal IN (4, 720)",
      );
      yield* putTurnItem({
        ...secondBase,
        type: "command_execution",
        input: "echo 2",
        output: "ok",
        exitCode: 0,
      });

      yield* insertSqlAttempts(
        threadId,
        (
          [
            [0, "completed"],
            [1, "superseded"],
            [2, "running"],
          ] as const
        ).map(([ord, status]) =>
          sqlAttemptJson(`a:bsh:${ord}`, sharedRunId, `n:bsh:a-${ord === 0 ? 1 : ord}`, {
            attemptOrdinal: ord + 1,
            providerThreadId: "pt:bsh",
            reason: ord === 1 ? "initial" : "steering_restart",
            status,
            completedAt: status === "superseded" ? DEFAULT_AT_ISO : null,
          }),
        ),
      );
      yield* updItems(
        "node_id = CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'n:bsh:a-1' ELSE 'n:bsh:a-2' END, payload_json = json_set(payload_json, '$.nodeId', CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'n:bsh:a-1' ELSE 'n:bsh:a-2' END)",
      );
      for (const status of ["completed", "running"] as const) {
        yield* setRunStatus(sharedRunId, status);
        const oldWork = (yield* defWin()).projection.visibleTurnItems.find(
          (r) => r.item.deferredWork,
        )!;
        assert.strictEqual(oldWork.item.deferredWork?.itemCount, 987);
        const jump = yield* historyPage(newestCursor, oldWork.sourceItemId, "deferred");
        assert.strictEqual(
          jump.items.find((r) => r.item.deferredWork)?.item.deferredWork?.itemCount,
          987,
        );
        const loaded = new Set((yield* drainCommittedWork(oldWork)).ids);
        assert.deepEqual([loaded.size, loaded.has(iid(10))], [987, false]);
      }
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
      yield* setRunStatus(sharedRunId, "completed");
      yield* updItems("node_id = NULL, payload_json = json_set(payload_json, '$.nodeId', NULL)");
      yield* setRun("ordinal > 1 AND ordinal < 851", null);
      assert.isFalse(
        (yield* defWin()).projection.visibleTurnItems.some((r) => r.item.deferredWork),
      );
      yield* setRun("ordinal = 850", sharedRunId);
      assert.isTrue(
        (yield* defWin()).projection.visibleTurnItems.some(
          (r) => r.item.deferredWork?.itemCount === 151,
        ),
      );
      yield* setRun("1=1", sharedRunId);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 999, payload_json = json_set(payload_json, '$.ordinal', 999) WHERE turn_item_id = ${iid(999)}`;

      yield* updItems(
        "type = 'assistant_message', payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false'))",
        "ordinal BETWEEN 300 AND 899",
      );
      const straddled = [...ordinalsFrom(900 - sqlPageLimit, sqlPageLimit), 1000];
      assert.deepEqual(ordsOf((yield* defWin()).projection.turnItems), straddled);
      yield* setRun("ordinal = 1", rid(2));
      assert.deepEqual(ordsOf((yield* defWin()).projection.turnItems), straddled);
      yield* setRun("ordinal = 1", sharedRunId);

      const setItem = (ord: number, type: string, status: string) =>
        updItems("type = ?, status = ?", `ordinal = ${ord}`, [type, status]);
      yield* setItem(100, "user_message", "completed");
      yield* setItem(2, "error", "failed");
      const blocked = (yield* defWin()).projection;
      assert.isFalse(blocked.visibleTurnItems.some((r) => r.item.deferredWork));
      assert.deepEqual(ordsOf(blocked.turnItems), ordinalsFrom(1001 - sqlPageLimit, sqlPageLimit));
      yield* setItem(2, "command_execution", "completed");
      yield* setItem(100, "command_execution", "completed");
      yield* resetCmdRange(300, 899);

      // Runless rows below a run that starts after the newest 502 visible rows stay in the window.
      yield* updItems(
        "run_id = CASE WHEN ordinal > 990 THEN 'r:bsh:991' END, type = CASE WHEN ordinal = 991 THEN 'user_message' ELSE 'assistant_message' END, payload_json = CASE WHEN ordinal = 991 THEN json_set(payload_json, '$.type', 'user_message', '$.runId', 'r:bsh:991', '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn 991', '$.attachments', json('[]')) ELSE json_set(payload_json, '$.type', 'assistant_message', '$.runId', CASE WHEN ordinal > 990 THEN 'r:bsh:991' END, '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false')) END",
        "ordinal > 1",
      );
      const { value: runlessWin, statements: winStmts } = yield* captureCompiled(defWin());
      assert.isNotEmpty(winStmts);
      yield* assertVmStepsBounded("file:/thread-window-steps?vfs=memdb", winStmts, (db) => {
        db.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
        );
      });
      assert.deepEqual(
        ordsOf(runlessWin.projection.turnItems),
        ordinalsFrom(499, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT),
      );
      const runlessPage = buildBoundedThreadProjection(runlessWin);
      assert.isTrue(runlessPage.hasMoreHistory);
      assert.isNotNull(runlessPage.historyCursor);
      const countFor = (rowLimit: number) =>
        defWin({ rowLimit }).pipe(Effect.map((w) => w.projection.turnItems.length));
      assert.strictEqual(yield* countFor(502.5), THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      yield* updItems(
        "payload_json = json_set(payload_json, '$.inputIntent', 'steer')",
        "ordinal = 991",
      );
      assert.strictEqual(yield* countFor(-1), 1000);
      yield* updItems(
        "run_id = ?, type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution', '$.runId', ?)",
        "ordinal > 1",
        [sharedRunId, sharedRunId],
      );
      yield* setItemTypeAt(1, "command_execution");
      assert.lengthOf((yield* defWin()).projection.visibleTurnItems, sqlPageLimit);
      yield* setItemTypeAt(1, "user_message");

      // A running run folds nothing; reading its newest rows must not walk the rest of the turn.
      yield* setRunStatus(sharedRunId, "running");
      const foreignId = "t:bsh:foreign";
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        SELECT turn_item_id || ':f', ${foreignId}, run_id, ordinal + 5000, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND ordinal > 400`;
      const { value: liveWin, statements: liveStmts } = yield* captureCompiled(defWin());
      assert.deepEqual(
        ordsOf(liveWin.projection.turnItems),
        ordinalsFrom(1001 - sqlPageLimit, sqlPageLimit),
      );
      yield* assertVmStepsBounded("file:/thread-window-live-steps?vfs=memdb", liveStmts, (db) => {
        db.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
        );
      });
      const rowStmts = liveStmts.filter(([q]) => q.includes("retained AS MATERIALIZED"));
      assert.lengthOf(rowStmts, 1);
      yield* assertVmStepsBounded(
        "file:/thread-window-live-row-steps?vfs=memdb",
        rowStmts,
        (db) => {
          db.exec(
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 499 AND 900",
          );
        },
      );
      const tailSearch = liveStmts.find(([q]) => q.includes("visible_tail"));
      assert.isDefined(tailSearch);
      yield* assertPlanMatches(tailSearch![0], ["turn_items_conversation_idx"], {
        params: tailSearch![1],
      });

      assert.deepEqual(
        ordsOf((yield* defWin({ anchorItemId: iid(600) })).projection.turnItems),
        ordinalsFrom(601 - sqlPageLimit, sqlPageLimit),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${foreignId}`;
      yield* setRunStatus(sharedRunId, "completed");
      yield* updItems(
        "run_id = 'r:bsh:' || ordinal, payload_json = json_set(payload_json, '$.runId', 'r:bsh:' || ordinal)",
      );
      yield* setItemTypeAt(1000, "user_message");

      // Turn-fold candidate discovery must seek ordinal >= workStart, not walk the whole thread.
      yield* updItems(
        "type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn ' || ordinal, '$.attachments', json('[]'))",
        "ordinal IN (800, 900)",
      );
      yield* setRun("ordinal = 1", rid(999));
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        SELECT turn_item_id || ':w', thread_id, 'r:bsh:1000', ordinal + 1000, type, status, updated_at,
          json_set(payload_json, '$.id', turn_item_id || ':w', '$.ordinal', ordinal + 1000, '$.runId', 'r:bsh:1000')
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 601`;
      for (const [userTurnLimit, discardThrough] of [
        [1, 799],
        [10, 999 - THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT],
      ] as const) {
        const { statements: tfStmts } = yield* captureCompiled(
          win({ rowLimit: sqlPageLimit, userTurnLimit, deferWork: "turn" }),
        );
        const candQ = tfStmts.find(([q]) => q.includes("candidate_runs AS"));
        assert.isDefined(candQ);
        if (userTurnLimit === 1)
          yield* assertPlanMatches(candQ![0], ["turn_items_thread_ordinal_idx"], {
            params: candQ![1],
          });
        yield* assertVmStepsBounded(
          `file:/thread-window-turn-fold-steps-${userTurnLimit}?vfs=memdb`,
          [candQ!],
          (db) => {
            db.prepare(
              "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND ?",
            ).run(discardThrough);
          },
        );
      }
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND ordinal > 1000`;
      yield* setRun("ordinal = 1", sharedRunId);
      yield* updItems(
        "type = 'command_execution', payload_json = json_remove(json_set(payload_json, '$.type', 'command_execution'), '$.inputIntent', '$.createdBy')",
        "ordinal IN (800, 900)",
      );

      const [tieB, tieA] = [iid("tie:b"), iid("tie:a")] as const;
      const tiedIds = [tieB, tieA];
      for (const id of tiedIds) {
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json)
          SELECT ${id}, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, 2000, type, status, updated_at, json_set(payload_json, '$.id', ${id}, '$.ordinal', 2000)
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}`;
      }
      assert.deepEqual(idsOf((yield* win({ rowLimit: 3 })).projection.turnItems), [
        iid(1000),
        tieA,
        tieB,
      ]);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id IN ${sql.in(tiedIds)}`;

      const hiddenRunId = rid("hidden");
      yield* insertSqlRuns(threadId, [runRow(hiddenRunId, 1001, { status: "rolled_back" })]);
      yield* insertSqlTurnItems(
        threadId,
        ordinalsFrom(1_001, 100).map((ord) =>
          itemRow(iid(`hidden:${ord}`), ord, {
            runId: hiddenRunId,
            title: "rolled back",
            input: "echo hidden",
            output: "hidden",
          }),
        ),
      );
      const hiddenPage = buildBoundedThreadProjection({
        policy: flatPolicy,
        ...(yield* win({ rowLimit: sqlPageLimit })),
      });
      assert.deepEqual(
        [
          hiddenPage.projection.visibleTurnItems.length,
          hiddenPage.latestLocalTurnOrdinal,
          hiddenPage.hasMoreHistory,
        ],
        [75, 1_100, true],
      );
      assert.isFalse(
        hiddenPage.projection.visibleTurnItems.some((r) =>
          String(r.sourceItemId).includes(":hidden:"),
        ),
      );
      assert.isNotNull(hiddenPage.historyCursor);
      const hiddenOlderSnap = yield* win({
        rowLimit: sqlPageLimit,
        anchorItemId: TurnItemId.make(decodeThreadHistoryCursor(hiddenPage.historyCursor!).si),
      });
      const hiddenOlderPage = selectHistoryPageFromCursor({
        policy: flatPolicy,
        items: hiddenOlderSnap.projection.visibleTurnItems,
        cursor: hiddenPage.historyCursor!,
        snapshotSequence: hiddenOlderSnap.snapshotSequence,
      });
      assert.deepEqual([hiddenOlderPage.items.length, hiddenOlderPage.hasMoreHistory], [75, true]);

      const cancelledRunId = rid("cancelled");
      yield* insertSqlRuns(threadId, [
        runRow(cancelledRunId, 1002, { status: "cancelled", startedAt: null }),
      ]);
      const runlessQueuedId = iid("runless-queued");
      const queuedUserRow = (
        id: string,
        runId: string | null,
        ord: number,
        title: string,
        text: string,
      ) =>
        itemRow(id, ord, {
          runId,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          title,
          messageId: `m:${id}`,
          inputIntent: "queued_turn",
          text,
          attachments: [],
        });
      yield* insertSqlTurnItems(threadId, [
        ...ordinalsFrom(1_101, 100).map((ord) =>
          queuedUserRow(
            iid(`cancelled:${ord}`),
            cancelledRunId,
            ord,
            "cancelled queued",
            "cancelled",
          ),
        ),
        queuedUserRow(runlessQueuedId, null, 1201, "runless queued", "still visible"),
        queuedUserRow(iid("cancelled:1202"), cancelledRunId, 1202, "later cancelled", "cancelled"),
      ]);
      for (const status of ["queued", "cancelled"] as const) {
        yield* setRunStatus(cancelledRunId, status);
        const page = buildBoundedThreadProjection({
          policy: flatPolicy,
          ...(yield* win({ rowLimit: sqlPageLimit })),
        });
        assert.deepEqual(
          [page.latestLocalTurnOrdinal, page.projection.visibleTurnItems.length],
          [1_202, 75],
        );
        assert.isFalse(
          page.projection.visibleTurnItems.some((r) =>
            String(r.sourceItemId).includes(":cancelled:"),
          ),
          status,
        );
        assert.isTrue(
          page.projection.visibleTurnItems.some((r) => r.sourceItemId === runlessQueuedId),
        );
      }
      const setCancelledStart = (s: string | null) =>
        sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.startedAt', ${s}) WHERE run_id = ${cancelledRunId}`;
      yield* setCancelledStart(DEFAULT_AT_ISO);
      assert.isTrue(
        (yield* win({ rowLimit: sqlPageLimit })).projection.visibleTurnItems.some((r) =>
          String(r.sourceItemId).includes(":cancelled:"),
        ),
      );
      yield* setCancelledStart(null);

      const steeredId = iid("steered");
      yield* insertSqlTurnItems(threadId, [
        itemRow(steeredId, 1203, {
          runId: rid(1000),
          title: "steered",
          input: "echo steered",
          output: "steered",
        }),
      ]);
      const steered = (yield* win({ rowLimit: sqlPageLimit })).projection;
      assert.isFalse(steered.turnItems.some((i) => i.runId === cancelledRunId));
      const latestRunId = (yield* findShell(threadId))?.latestRunId;
      assert.equal(latestRunId, hiddenRunId);
      assert.isFalse(steered.turnItems.some((i) => i.runId === latestRunId));
      assert.isTrue(steered.runs.some((r) => r.id === latestRunId));
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steeredId}`;

      const [intrRunId, intrNodeId, intrReqId, intrResId] = [
        rid("intr"),
        nid("intr"),
        iid("intr-req"),
        iid("intr-res"),
      ];
      yield* insertSqlRuns(threadId, [
        runRow(intrRunId, 1003, {
          providerThreadId: "pt:intr",
          rootNodeId: intrNodeId,
          activeAttemptId: "a:bsh:intr",
        }),
      ]);
      yield* insertSqlAttempts(threadId, [
        sqlAttemptJson("a:bsh:intr", intrRunId, intrNodeId, { providerThreadId: "pt:intr" }),
      ]);
      yield* insertSqlTurnItems(threadId, [
        itemRow(intrReqId, 1_201, {
          runId: intrRunId,
          nodeId: intrNodeId,
          type: "run_interrupt_request",
          title: "run_interrupt_request",
          message: "Stopping",
        }),
        ...ordinalsFrom(1_202, 80).map((ord) =>
          itemRow(iid(`intr-fill:${ord}`), ord, { title: "filler", input: "echo filler" }),
        ),
        itemRow(intrResId, 1_282, {
          runId: intrRunId,
          nodeId: intrNodeId,
          type: "run_interrupt_result",
          title: "run_interrupt_result",
          message: "Stopped",
        }),
      ]);
      const intrSnap = (yield* win({ rowLimit: sqlPageLimit })).projection;
      assert.isTrue(intrSnap.turnItems.some((i) => i.id === intrReqId));
      assert.isTrue(intrSnap.visibleTurnItems.some((r) => r.sourceItemId === intrResId));

      yield* updItems(
        "payload_json = json_set(payload_json, '$.createdBy', 'agent')",
        "type = 'user_message'",
      );
      const agentPromptId = iid("intr-fill:1281");
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message', '$.inputIntent', 'turn_start', '$.createdBy', 'agent', '$.creationSource', 'provider', '$.messageId', 'm:bsh:agent-prompt', '$.text', 'Continue the child task', '$.attachments', json('[]'))
        WHERE turn_item_id = ${agentPromptId}`;
      const agentRows = (yield* win({
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })).projection.visibleTurnItems;
      assert.lengthOf(
        agentRows.filter((r) => r.item.type !== "run_interrupt_request"),
        sqlPageLimit,
      );
      assert.isTrue(agentRows.some((r) => r.sourceItemId === agentPromptId));
    }),
  );

  it.effect("pages a whole thread without re-reading its full timeline for every page", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:paged-scrollback");
      const threadId = ThreadId.make("t:scroll");
      const runId = RunId.make("r:scroll");
      const itemCount = 1_200;
      yield* putThread(threadId, { projectId });
      yield* insertSqlRuns(threadId, [sqlRunJson(threadId, runId, 1)]);
      const itemIds = Array.from({ length: itemCount }, (_, i) => `i:scroll:${i}`);
      yield* insertSqlTurnItems(
        threadId,
        itemIds.map((id, ord) =>
          sqlTurnItemJson(threadId, id, ord, {
            runId,
            title: `item ${ord}`,
            ...(ord % 9 === 0
              ? {
                  type: "user_message",
                  createdBy: "user",
                  creationSource: "web",
                  messageId: `m:scroll:${ord}`,
                  inputIntent: "turn_start",
                  text: `Turn ${ord}`,
                  attachments: [],
                }
              : {}),
          }),
        ),
      );

      const wholeReads = (stmts: ReadonlyArray<string>) =>
        stmts.filter(
          (s) =>
            /FROM orchestration_v2_projection_turn_items(\s+AS item)?\s+WHERE (item\.)?thread_id = \?\s*(ORDER BY|$)/.test(
              s,
            ) && !/\bLIMIT\b/.test(s),
        ).length;
      const timeline = traceSqlStatements();
      const timelineIds: Array<string> = [];
      let tlPages = 0;
      for (let afterPosition = -1, hasMore = true; hasMore; tlPages += 1) {
        const page = yield* store
          .getTimelinePage(threadId, { view: "activity", afterPosition, limit: 100 })
          .pipe(Effect.withTracer(timeline.tracer));
        timelineIds.push(...srcIdsOf(page.items));
        afterPosition = page.items.at(-1)?.position ?? afterPosition;
        hasMore = page.hasMore;
      }
      assert.deepEqual(timelineIds, itemIds);
      assert.isAtLeast(tlPages, 4);

      const snapshot = yield* store.getThreadSnapshot(threadId);
      const history = traceSqlStatements();
      const historyIds: Array<string> = [];
      let histPages = 0;
      for (
        let c: string | null = cursorOf(threadId, "absent", itemCount, {
          snapshotSequence: snapshot.snapshotSequence,
        });
        c !== null;
        histPages += 1
      ) {
        const page: OrchestrationV2ThreadHistoryPage = yield* store
          .getThreadHistoryPage(threadId, c)
          .pipe(Effect.withTracer(history.tracer));
        historyIds.push(...srcIdsOf(page.items));
        c = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.strictEqual(new Set(historyIds).size, itemCount);
      assert.isAtLeast(histPages, 4);
      assert.isAtMost(
        wholeReads(history.statements),
        1,
        `getThreadHistoryPage read the whole thread on each of ${histPages} pages`,
      );
      assert.isAtMost(
        wholeReads(timeline.statements),
        1,
        `getTimelinePage read the whole thread on each of ${tlPages} pages`,
      );

      // A write to the thread a fork inherits from must reach the fork's next page.
      const forkId = ThreadId.make("t:scroll:fork");
      yield* putFork(forkId, threadId, runId, { projectId });
      const forkTotal = () =>
        store
          .getTimelinePage(forkId, { view: "activity", limit: 1 })
          .pipe(Effect.map((p) => p.totalItems));
      const baseTotal = yield* forkTotal();
      assert.strictEqual(yield* forkTotal(), baseTotal);
      yield* putCommandItem(threadId, "i:scroll:late", {
        runId,
        ordinal: itemCount,
        title: "late",
        input: "echo",
      });
      assert.strictEqual(yield* forkTotal(), baseTotal + 1);
      yield* insertSqlTurnItems(threadId, [
        sqlTurnItemJson(threadId, "i:scroll:direct", itemCount + 1, { runId, title: "direct" }),
      ]);
      yield* appendRevisionEvent(threadId, 1, DEFAULT_AT_ISO, "ev:scroll:direct");
      assert.strictEqual(yield* forkTotal(), baseTotal + 2);

      // A page split before an earlier human user turn reports hasEarlierUserMessage across fork ancestry.
      const forkedHumanId = ThreadId.make("t:scroll:fork-human");
      yield* putFork(forkedHumanId, threadId, runId, { projectId });
      const localRunId = RunId.make("r:scroll:fork-local");
      yield* insertSqlRuns(forkedHumanId, [sqlRunJson(forkedHumanId, localRunId, 1)]);
      const localRows = OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 20;
      yield* insertSqlTurnItems(
        forkedHumanId,
        Array.from({ length: localRows }, (_, ord) =>
          sqlTurnItemJson(forkedHumanId, `i:fork-local:${ord}`, ord, {
            runId: localRunId,
            type: "notification",
            source: { kind: "monitor" },
            outcome: "completed",
            summary: `Notice ${ord}`,
          }),
        ),
      );
      const forkFirst = yield* store.getThreadHistoryPage(
        forkedHumanId,
        cursorOf(forkedHumanId, `i:fork-local:${localRows - 1}`, 0),
      );
      assert.strictEqual(forkFirst.hasEarlierUserMessage, true);
      const forkSecond = yield* store.getThreadHistoryPage(forkedHumanId, forkFirst.nextCursor!);
      assert.isUndefined(forkSecond.hasEarlierUserMessage);
      assert.isTrue(
        forkSecond.items.some((r) => r.item.type === "user_message" && r.item.createdBy === "user"),
      );

      // Agent-started thread: snapshot folds nothing; older page folds into the run's one work group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET type = CASE WHEN ordinal = 0 THEN type ELSE 'assistant_message' END,
          payload_json = CASE WHEN ordinal = 0 THEN json_set(payload_json, '$.createdBy', 'agent')
            ELSE json_set(payload_json, '$.type', 'assistant_message', '$.messageId', turn_item_id, '$.streaming', json('false')) END
        WHERE thread_id = ${threadId} AND type = 'user_message'`;
      yield* appendRevisionEvent(threadId, 2, DEFAULT_AT_ISO, "ev:scroll:agent-started");
      const bounded = buildBoundedThreadProjection(
        yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: true,
        }),
      );
      const loaded = [bounded.projection.visibleTurnItems];
      for (let c = bounded.hasMoreHistory ? bounded.historyCursor : null; c !== null;) {
        assert.isBelow(loaded.length, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
          threadId,
          c,
          undefined,
          false,
          "deferred",
        );
        loaded.unshift(page.items);
        c = page.hasMoreHistory ? page.nextCursor : null;
      }
      const heldOrds = loaded.flat().map((r) => r.item.ordinal);
      assert.deepEqual(
        heldOrds,
        [...new Set(heldOrds)].toSorted((a, b) => a - b),
      );
      const folded = loaded.flat().find((r) => r.item.deferredWork)?.item;
      assert.isAbove(folded?.deferredWork?.itemCount ?? 0, 150);
      const everyRow = yield* store.getTimelinePage(threadId, {
        view: "activity",
        limit: itemCount + 2,
      });
      assert.deepEqual(
        everyRow.items
          .filter(
            ({ item }) =>
              !heldOrds.includes(item.ordinal) &&
              !(
                item.type === "command_execution" &&
                folded?.deferredWork &&
                item.ordinal > folded.ordinal &&
                item.ordinal <= folded.deferredWork.lastOrdinal
              ),
          )
          .map(({ item }) => item.ordinal),
        [],
      );
    }),
  );

  it.effect("a page read from a window equals the page read from the full index", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      let seed = 0x5eed;
      const random = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
      const chance = (p: number) => random() < p;
      const { spans, tracer } = traceSpans();
      let windowReads = 0;
      let foldedGroups = 0;
      const statusMap: Record<string, string> = {
        active: "running",
        "rolled back": "rolled_back",
        "cancelled queued turn": "cancelled",
        "held queued turn": "queued",
      };

      for (let round = 0; round < 5; round += 1) {
        const threadId = ThreadId.make(`t:weq:${round}`);
        const threadPayload = yield* putThread(threadId);
        const windowEdges = round === 4;
        const kinds =
          round === 3
            ? ["rolled back", "late wake", ...Array.from({ length: 149 }, () => "one row")]
            : windowEdges
              ? ["short", "cancelled queued turn", "folds work", "long fold", "stopped"]
              : [
                  "rolled back",
                  "cancelled queued turn",
                  "held queued turn",
                  "replaced attempt",
                  "stopped",
                  "stopped",
                  "folds work",
                  "folds work",
                  "short",
                  "short",
                  "short",
                ]
                  .map((kind) => ({ kind, order: random() }))
                  .toSorted((a, b) => a.order - b.order)
                  .map(({ kind }) => kind);
        const agentDriven = round === 1;
        const runs: Array<Record<string, unknown>> = [];
        const attempts: Array<Record<string, unknown>> = [];
        const items: Array<Record<string, unknown>> = [];
        const tiedWithHidden: Array<TurnItemId> = [];
        const pageEnds: Array<string> = [];
        let ordinal = 0;
        for (const [index, kind] of [...kinds, "active"].entries()) {
          const run = index + 1;
          const runId = `r:weq:${round}:${run}`;
          const nodeId = `n:weq:${round}:${run}`;
          const status =
            statusMap[kind] ?? (kind === "short" && chance(0.5) ? "interrupted" : "completed");
          runs.push(sqlRunJson(threadId, runId, run, { rootNodeId: nodeId, status }));
          attempts.push(
            sqlAttemptJson(`a:weq:${round}:${run}`, runId, nodeId, {
              providerThreadId: "pt:weq",
              status: kind === "replaced attempt" || chance(0.2) ? "superseded" : "completed",
            }),
          );
          let tie = kinds[index - 1] === "rolled back";
          const nextId = () => `i:weq:${round}:${items.length}`;
          if (tie) tiedWithHidden.push(TurnItemId.make(nextId()));
          const add = (type: string, fields: Record<string, unknown> = {}) => {
            if (ordinal === 0 || !(tie || chance(0.04))) ordinal += 1;
            tie = false;
            items.push(
              sqlTurnItemJson(threadId, nextId(), ordinal, { runId, nodeId, type, ...fields }),
            );
          };
          const userMsg = (inputIntent: string) =>
            add("user_message", {
              createdBy: "user",
              creationSource: "web",
              messageId: `m:weq:${round}:${items.length}`,
              inputIntent,
              text: "Turn",
              attachments: [],
            });
          const notify = () =>
            add("notification", {
              source: { kind: "system" },
              outcome: "completed",
              summary: "Wake",
            });
          const wakes =
            kind === "one row"
              ? run % 10 !== 0
              : windowEdges
                ? ["folds work", "long fold", "stopped"].includes(kind)
                : kind !== "late wake" && (agentDriven ? run > 1 : chance(0.2));
          if (round === 3 && kind === "active") pageEnds.push(nextId());
          if (wakes) notify();
          else
            userMsg(
              kind === "cancelled queued turn" || kind === "held queued turn"
                ? "queued_turn"
                : "turn_start",
            );
          const work =
            kind === "late wake"
              ? 420 + Math.floor(random() * 40)
              : kind === "stopped"
                ? 320 + Math.floor(random() * 60)
                : kind === "folds work"
                  ? 155 + Math.floor(random() * 60)
                  : kind === "long fold"
                    ? 300
                    : kind === "one row"
                      ? 0
                      : Math.floor(random() * 30);
          for (let row = 0; row < work; row += 1) {
            const owner =
              (kind === "long fold" && row < 140) || kind === "late wake"
                ? { runId: `r:weq:${round}:${run - 1}`, nodeId: `n:weq:${round}:${run - 1}` }
                : {};
            if (chance(0.5))
              add("command_execution", { input: "echo", output: "ok", exitCode: 0, ...owner });
            else add("reasoning", { text: "", streaming: false, ...owner });
            const reply = kind === "stopped" && row === 200;
            if (reply) pageEnds.push(nextId());
            if (
              reply ||
              ((kind === "long fold" || kind === "late wake") && row % 5 === 0) ||
              chance(0.02)
            ) {
              add("assistant_message", {
                messageId: `m:weq:${round}:${items.length}`,
                text: "Reply",
                streaming: false,
              });
            }
            if (chance(0.01) && kind !== "late wake") notify();
            if (chance(0.004) && !agentDriven && !windowEdges && kind !== "late wake")
              userMsg("steer");
          }
          if (kind === "late wake") notify();
          if (kind === "stopped") add("run_interrupt_request", { message: "Stop" });
          if (kind === "replaced attempt" || (kind === "stopped" && chance(0.5)))
            add("run_interrupt_result", { message: "Stopped" });
          if (round === 0 && kind === "active")
            add("reasoning", { runId: "run:pending", nodeId: null, text: "", streaming: false });
          if (kind === "short" && chance(0.3))
            add("error", {
              status: "failed",
              failure: { class: "unknown", message: "Failed", code: null, retryable: false },
            });
        }
        yield* insertSqlRuns(threadId, runs);
        yield* insertSqlAttempts(threadId, attempts);
        yield* insertSqlTurnItems(threadId, items);

        const requests: Array<{
          readonly read: Effect.Effect<unknown, ProjectionStore.ProjectionStoreV2Error>;
          readonly page: unknown;
        }> = [];
        const windowed = Effect.fn("test.windowedRead")(function* <A>(
          read: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>,
        ) {
          yield* putThreadEvent("thread.created", threadPayload, DEFAULT_AT);
          spans.length = 0;
          const page = yield* read.pipe(Effect.withTracer(tracer));
          if (
            spans.includes("ProjectionStore.readTimelineWindow") ||
            spans.includes("ProjectionStore.readLocalTimelinePage")
          )
            windowReads += 1;
          requests.push({ read, page });
          return page;
        });
        const history = (
          cursor: string,
          target?: string,
          convOnly?: boolean,
          workMode?: "deferred" | "work",
        ) => store.getThreadHistoryPage(threadId, cursor, target, convOnly, workMode);
        const timeline = (opts: ProjectionStore.ProjectionTimelinePageOptions) =>
          store.getTimelinePage(threadId, opts);

        const { totalItems } = yield* windowed(timeline({ limit: 0 }));
        const newest = (yield* windowed(
          timeline({ view: "activity", afterPosition: totalItems - 2, limit: 1 }),
        )).items[0]!;
        const firstCursor = cursorOf(threadId, newest.sourceItemId, newest.position);
        const groups = new Map<string, string>();
        for (const [convOnly, workMode] of [
          [false, "deferred"],
          [false, undefined],
          [true, undefined],
        ] as const) {
          for (let c: string | null = firstCursor; c !== null;) {
            const page: OrchestrationV2ThreadHistoryPage = yield* windowed(
              history(c, undefined, convOnly, workMode),
            );
            for (const { item } of page.items)
              if (item.deferredWork) groups.set(item.id, item.deferredWork.cursor);
            c = page.nextCursor;
          }
        }
        for (const sourceItemId of pageEnds)
          yield* windowed(
            history(cursorOf(threadId, sourceItemId, 0), undefined, false, "deferred"),
          );
        foldedGroups += groups.size;
        for (const [anchorId, gc] of groups) {
          for (let c: string | null = gc; c !== null;)
            c = (yield* windowed(history(c, anchorId, false, "work"))).nextCursor;
        }
        for (const view of ["messages", "activity"] as const) {
          for (const afterPosition of [-1, Math.floor(totalItems / 3), totalItems - 5])
            yield* windowed(timeline({ view, afterPosition, limit: 20 }));
          for (const beforePosition of [
            Number.POSITIVE_INFINITY,
            Math.floor(totalItems / 3),
            totalItems - 5,
          ])
            yield* windowed(timeline({ view, beforePosition, limit: 20 }));
          yield* windowed(timeline({ view, afterPosition: 3, beforePosition: 40, limit: 20 }));
        }
        for (const itemId of [newest.sourceItemId, ...tiedWithHidden])
          yield* windowed(timeline({ itemId, limit: 1 }));

        if (round === 0) {
          const pastEnd = yield* windowed(timeline({ afterPosition: items.length, limit: 1 }));
          assert.deepEqual(pastEnd, { items: [], totalItems, hasEarlier: true, hasMore: false });
          assert.deepEqual(
            yield* windowed(
              timeline({ afterPosition: newest.position, beforePosition: 0, limit: 1 }),
            ),
            { ...pastEnd, hasMore: true },
          );
          assert.deepEqual(
            yield* windowed(
              timeline({ itemId: newest.sourceItemId, beforePosition: newest.position, limit: 1 }),
            ),
            { items: [newest], totalItems, hasEarlier: false, hasMore: true },
          );
        }

        // Attachment lookup and jump warm the full index cache; every prior request must match.
        yield* timeline({ attachmentId: "absent", limit: 1 });
        yield* history(firstCursor, "absent", false, "deferred");
        spans.length = 0;
        for (const { read, page } of requests)
          assert.deepEqual(yield* read.pipe(Effect.withTracer(tracer)), page);
        assert.notInclude(spans, "ProjectionStore.readTimelineWindow");
        assert.notInclude(spans, "ProjectionStore.readLocalTimelinePage");
      }
      assert.isAtLeast(foldedGroups, 2);
      assert.isAbove(windowReads, 60);
    }),
  );

  it.effect("scopes actionable provider state to the requested bounded thread", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:bounded-provider-scope");
      const targetId = ThreadId.make("thread:bounded-provider-scope:target");
      const otherId = ThreadId.make("thread:bounded-provider-scope:unrelated");
      for (const tid of [targetId, otherId]) {
        yield* putThread(tid, { projectId });
        const sid = ProviderSessionId.make(`provider-session:${tid}`);
        yield* putProviderSession(tid, sid, { status: "running" });
        yield* putProviderThread(tid, `provider-thread:${tid}`, {
          providerSessionId: sid,
          firstRunOrdinal: null,
        });
      }
      const p = (yield* store.getThreadSnapshotWindow(targetId, { rowLimit: 10 })).projection;
      assert.deepEqual(idsOf(p.providerSessions), [`provider-session:${targetId}`]);
      assert.deepEqual(idsOf(p.providerThreads), [`provider-thread:${targetId}`]);
    }),
  );

  // regression: #17141 shell snapshot decoding blocked other database reads
  it.effect("reads the shell snapshot first and decodes it in a separate step", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const readThreadId = ThreadId.make("t:sr:before");
      const laterThreadId = ThreadId.make("t:sr:after");
      const shellIds = (s: OrchestrationV2ThreadShellSnapshot) =>
        idsOf(s.threads).filter((id) => id === readThreadId || id === laterThreadId);

      yield* putThread(readThreadId, { projectId: ProjectId.make("p:sr"), title: "Shell read" });
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.linkedPullRequest', json(${JSON.stringify({
          projectId: "p:sr",
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        })})) WHERE thread_id = ${readThreadId}`;
      const [latest] = yield* sql<{
        readonly sequence: number;
      }>`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`;
      const {
        value: discovery,
        statements: discStmts,
        queryTransactions: discTxs,
      } = yield* traced(store.getPullRequestSnapshot({}));
      assert.deepEqual(
        idsOf(discovery.threads).filter((id) => id === readThreadId || id === laterThreadId),
        [readThreadId],
      );
      assert.strictEqual(discovery.snapshotSequence, latest?.sequence);
      assert.deepEqual([discTxs.length, new Set(discTxs).size], [2, 1]);
      assert.isNotNull(discTxs[0]);
      assert.isFalse(
        discStmts.some((q) =>
          /orchestration_v2_projection_(runs|messages|turn_items|provider_threads)/.test(q),
        ),
      );
      const fullShell = (yield* findShell(readThreadId))!;
      const metadata = discovery.threads.find((t) => t.id === readThreadId)!;
      for (const key of Object.keys(metadata) as Array<keyof typeof metadata>)
        assert.deepEqual(metadata[key], fullShell[key]);
      assert.deepEqual((yield* store.getPullRequestSnapshot({ threadId: readThreadId })).threads, [
        metadata,
      ]);
      const setState = (settledAt: string | null, archivedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${settledAt}, '$.archivedAt', ${archivedAt}), archived_at = ${archivedAt}
        WHERE thread_id = ${readThreadId}`;
      yield* setState(DEFAULT_AT_ISO, null);
      assert.isFalse(
        (yield* store.getPullRequestSnapshot({ unsettledOnly: true })).threads.some(
          (t) => t.id === readThreadId,
        ),
      );
      assert.lengthOf((yield* store.getPullRequestSnapshot({ threadId: readThreadId })).threads, 1);
      yield* setState(null, DEFAULT_AT_ISO);
      assert.isFalse(
        (yield* store.getPullRequestSnapshot({})).threads.some((t) => t.id === readThreadId),
      );
      assert.lengthOf((yield* store.getPullRequestSnapshot({ threadId: readThreadId })).threads, 1);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-11-03T00:00:00.000Z' WHERE thread_id = ${readThreadId}`;
      assert.deepEqual(
        (yield* store.getPullRequestSnapshot({ threadId: readThreadId })).threads,
        [],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${readThreadId}`;
      yield* setState(null, null);

      const decode = yield* sql.withTransaction(store.readShellSnapshot());
      yield* putThread(laterThreadId, { projectId: ProjectId.make("p:sr"), title: "Shell read" });
      assert.deepEqual(shellIds(yield* decode), [readThreadId]);
      assert.sameMembers(shellIds(yield* store.getShellSnapshot()), [readThreadId, laterThreadId]);

      const [stored] = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${laterThreadId}`;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${laterThreadId}`;
      yield* setPayload("{}");
      const failure = yield* sql
        .withTransaction(store.readShellSnapshot())
        .pipe(
          Effect.flatMap(Effect.flip),
          Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  it.effect("reads only the requested project's threads into a scoped shell snapshot", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const [projectId, otherProjectId] = [ProjectId.make("p:ps:a"), ProjectId.make("p:ps:b")];
      const [activeId, archivedId, forkId, sourceId, otherId, missingId] = [
        "a-act",
        "a-arc",
        "a-fk",
        "b-src",
        "b-oth",
        "miss",
      ].map((s) => ThreadId.make(`t:ps:${s}`));
      const sourceRunId = RunId.make("r:ps:src");

      yield* putThread(sourceId!, { projectId: otherProjectId, archivedAt: DEFAULT_AT });
      yield* putThread(otherId!, { projectId: otherProjectId });
      yield* putThread(activeId!, { projectId });
      yield* putThread(archivedId!, { projectId, archivedAt: DEFAULT_AT });
      yield* putFork(forkId!, sourceId!, sourceRunId, { projectId });
      yield* putRun(sourceId!, sourceRunId, { rootNodeId: NodeId.make("n:ps:src") });
      yield* putAssistantItem(sourceId!, "i:ps:src", "m:ps:src", "Source answer", {
        runId: sourceRunId,
      });

      const unscoped = yield* store.getShellSnapshot();
      const inProject = (t: { readonly projectId: ProjectId }) => t.projectId === projectId;
      const active = yield* store.getShellSnapshot({ projectId, location: "active" });
      assert.deepEqual(active.threads, unscoped.threads.filter(inProject));
      assert.deepEqual(active.archivedThreads, []);
      assert.sameMembers(idsOf(active.threads), [activeId!, forkId!]);
      assert.isAbove(active.threads.find((t) => t.id === forkId)?.visibleItemCount ?? 0, 0);

      const all = yield* store.getShellSnapshot({ projectId });
      assert.deepEqual(all.threads, active.threads);
      assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProject));
      assert.sameMembers(idsOf(all.archivedThreads), [archivedId!]);

      const targeted = yield* store.getShellSnapshot({
        threadIds: [forkId!, archivedId!, missingId!],
      });
      for (const id of [forkId!, archivedId!, missingId!]) {
        assert.deepEqual(
          [...targeted.threads, ...targeted.archivedThreads].find((s) => s.id === id) ?? null,
          yield* store.getThreadShell(id),
        );
      }

      const [stored] = yield* sql<{
        readonly payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${otherId!}`;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${otherId!}`;
      yield* setPayload("{}");
      const [unscopedErr, scoped] = yield* Effect.all([
        store.getShellSnapshot().pipe(Effect.flip),
        store.getShellSnapshot({ projectId, location: "active" }),
      ]).pipe(Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))));
      assert.strictEqual(unscopedErr._tag, "ProjectionStoreReadError");
      assert.sameMembers(idsOf(scoped.threads), [activeId!, forkId!]);
    }),
  );

  it.effect("reads a run's turn-start items by thread and run, not by walking thread history", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const [threadId, otherThreadId] = [ThreadId.make("t:tsi"), ThreadId.make("t:tsi:other")];
      const [selectedRunId, emptyRunId, siblingRunId] = [
        RunId.make("r:tsi:sel"),
        RunId.make("r:tsi:empty"),
        RunId.make("r:tsi:sib"),
      ];

      for (const id of [threadId, otherThreadId]) yield* putThread(id);
      yield* insertSqlRuns(
        threadId,
        [selectedRunId, emptyRunId, siblingRunId].map((r, i) => sqlRunJson(threadId, r, i + 1)),
      );

      const selectedIds: Array<string> = [];
      const mainItems: Array<Record<string, unknown>> = [];
      for (let slot = 1; slot <= 12; slot += 1) {
        const pad = String(slot).padStart(2, "0");
        for (const sfx of ["b", "a"]) {
          const id = `i:tsi:sel:${pad}:${sfx}`;
          mainItems.push(
            sqlTurnItemJson(threadId, id, slot * 100, { runId: selectedRunId, title: id }),
          );
        }
        selectedIds.push(`i:tsi:sel:${pad}:a`, `i:tsi:sel:${pad}:b`);
      }
      mainItems.push(
        sqlTurnItemJson(threadId, "i:tsi:no-run", 100),
        sqlTurnItemJson(threadId, "i:tsi:sib:1", 100, { runId: siblingRunId }),
        sqlTurnItemJson(threadId, "i:tsi:sib:2", 101, { runId: siblingRunId }),
      );
      yield* insertSqlTurnItems(threadId, mainItems);
      yield* insertSqlTurnItems(otherThreadId, [
        sqlTurnItemJson(otherThreadId, "i:tsi:oth:b", 100, { runId: selectedRunId }),
        sqlTurnItemJson(otherThreadId, "i:tsi:oth:a", 100, { runId: selectedRunId }),
      ]);

      const addHistory = (from: number, to: number) => sql`
        WITH RECURSIVE history(position) AS (SELECT ${from} UNION ALL SELECT position + 1 FROM history WHERE position < ${to})
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) SELECT 'i:tsi:h:' || position, ${threadId}, 'r:tsi:h:' || (position % 100),
          NULL, NULL, NULL, NULL, position, 'command_execution', 'completed', ${DEFAULT_AT_ISO},
          json_object('id', 'i:tsi:h:' || position, 'threadId', ${threadId},
            'runId', 'r:tsi:h:' || (position % 100),
            'nodeId', NULL, 'providerThreadId', NULL, 'providerTurnId', NULL, 'nativeItemRef', NULL, 'parentItemId', NULL,
            'ordinal', position, 'status', 'completed', 'title', 'history', 'input', 'echo', 'output', 'ok',
            'exitCode', 0, 'startedAt', ${DEFAULT_AT_ISO}, 'completedAt', ${DEFAULT_AT_ISO}, 'updatedAt', ${DEFAULT_AT_ISO}, 'type', 'command_execution')
        FROM history`;
      const readItems = Effect.fn("test.readTurnStartItems")(function* (
        readTid: ThreadId,
        readRid: RunId,
      ) {
        const { value: context, statements } = yield* traced(
          store.getTurnStartContext(readTid, readRid),
        );
        const lookups = statements.filter((s) =>
          s.includes("FROM orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookups, 1);
        return {
          ids: idsOf(context.turnItems),
          plan: yield* queryPlan(lookups[0], [readTid, readRid]),
        };
      });

      const lookupPlans: Array<ReadonlyArray<string>> = [];
      for (const [from, to] of [
        [1, 1_000],
        [1_001, 10_000],
      ] as const) {
        yield* addHistory(from, to);
        const { ids, plan } = yield* readItems(threadId, selectedRunId);
        assert.deepEqual(ids, selectedIds);
        lookupPlans.push(plan);
      }

      assert.deepEqual((yield* readItems(threadId, emptyRunId)).ids, []);
      assert.deepEqual((yield* readItems(threadId, RunId.make("r:tsi:missing"))).ids, []);
      assert.deepEqual((yield* readItems(threadId, siblingRunId)).ids, [
        "i:tsi:sib:1",
        "i:tsi:sib:2",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, selectedRunId)).ids, [
        "i:tsi:oth:a",
        "i:tsi:oth:b",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, siblingRunId)).ids, []);
      for (const plan of lookupPlans) {
        const lookup = plan.filter((d) => d.includes("orchestration_v2_projection_turn_items"));
        assert.lengthOf(lookup, 1);
        assert.match(
          lookup[0]!,
          /^SEARCH .*\((?:thread_id=\? AND )?run_id=\?(?: AND thread_id=\?)?\)$/,
        );
      }
    }),
  );

  it.effect(
    "a turn start reads a long thread's deferred commands, routable tasks and fork by index",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("tsc");
        const runId = RunId.make("run:tsc:rolled-back");
        for (const [id, role, text, minutes] of [
          ["rolled-back", "user", "Own prompt", 5],
          ["compact", "user", "\u00a0 /Compact\n", 1],
          ["goal", "user", "/goal ship it", 2],
          ["plain", "user", "Plain prompt", 3],
          ["later", "user", "/compact later", 4],
          ["assistant", "assistant", "/compact", 6],
        ] as const) {
          const at = DateTime.add(DEFAULT_AT, { minutes });
          yield* putMessage(
            threadId,
            `message:tsc:${id}`,
            { role, text, createdBy: "user", creationSource: "web", at },
            DEFAULT_AT,
          );
        }
        const otherThreadId = ThreadId.make("t:other");
        yield* putContextTransfer(threadId, otherThreadId, "xf:tsc:fork", { type: "fork" });
        yield* putContextTransfer(threadId, otherThreadId, "xf:tsc:ref", { type: "merge_back" });
        yield* putContextHandoff(threadId, ProviderThreadId.make("pt:tsc"), "ho:tsc", {
          transferId: ContextTransferId.make("xf:tsc:ref"),
          targetRunId: runId,
        });
        const [nativePt, nativeChild] = [
          ProviderThreadId.make("pt:tsc:native"),
          ThreadId.make("t:tsc:native"),
        ];
        yield* putSubagent(threadId, "sub:tsc:native", {
          runId,
          parentNodeId: NodeId.make("node:tsc:rolled-back"),
          origin: "provider_native",
          providerThreadId: nativePt,
          childThreadId: nativeChild,
          title: "native",
          completionDelivery: { state: "delivered", observedByRunId: null },
        });
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json
        ) VALUES
          ('sub:tsc:delegated', ${threadId}, NULL, 'node', 'codex', 'app_owned', 'completed', ${DEFAULT_AT_ISO}, '{}'),
          ('sub:tsc:running', ${threadId}, NULL, 'node', 'codex', 'provider_native', 'running', ${DEFAULT_AT_ISO}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json
        ) VALUES
          ('xf:tsc:result', 't:other', ${threadId}, 'subagent_result', 'consumed', ${DEFAULT_AT_ISO}, '{}'),
          ('xf:tsc:other-fork', ${threadId}, 't:other', 'fork', 'pending', ${DEFAULT_AT_ISO}, '{}')`;

        const { value: context, statements } = yield* traced(
          store.getTurnStartContext(threadId, runId),
        );
        assert.deepEqual(idsOf(context.messages), [
          "message:tsc:compact",
          "message:tsc:goal",
          "message:tsc:later",
          "message:tsc:rolled-back",
        ]);
        assert.deepEqual(context.routableSubagents, [
          { childThreadId: nativeChild, providerThreadId: nativePt },
        ]);
        assert.deepEqual(idsOf(context.contextTransfers), ["xf:tsc:fork", "xf:tsc:ref"]);
        for (const [table, index] of [
          ["messages", "orchestration_v2_projection_messages_deferred_command_idx"],
          ["subagents", "orchestration_v2_projection_subagents_routable_idx"],
          ["context_transfers", "orchestration_v2_projection_context_transfers_fork_idx"],
        ] as const) {
          const stmt = statements.find((q) =>
            q.includes(`FROM orchestration_v2_projection_${table}`),
          )!;
          yield* assertPlanMatches(stmt, [index], {
            params: Array.from({ length: stmt.split("?").length - 1 }, () => threadId),
          });
        }
      }),
  );

  it.effect(
    "counts each shell's own runless and live-run items, skipping rolled back and missing runs",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("p:sic");
        const [busyId, emptyId, otherId] = ["busy", "empty", "other"].map((s) =>
          ThreadId.make(`t:sic:${s}`),
        );
        for (const tid of [busyId!, emptyId!, otherId!]) yield* putThread(tid, { projectId });
        const applyRun = Effect.fn("test.shellCountRun")(function* (
          tid: ThreadId,
          sfx: string,
          ordinal: number,
          rolledBack: boolean,
        ) {
          const runId = RunId.make(`r:sic:${sfx}`);
          yield* putRun(tid, runId, {
            ordinal,
            rootNodeId: NodeId.make(`n:sic:${sfx}`),
            status: rolledBack ? "rolled_back" : "completed",
          });
          return runId;
        });
        let items = 0;
        const applyItem = (tid: ThreadId, runId: RunId | null, rewrite?: number) => {
          const ordinal = rewrite ?? (items += 1);
          return putAssistantItem(tid, `i:sic:${ordinal}`, `m:sic:${ordinal}`, `item ${ordinal}`, {
            runId,
            ordinal,
          });
        };

        const completedRunId = yield* applyRun(busyId!, "ok", 1, false);
        const rolledBackRunId = yield* applyRun(busyId!, "rb", 2, true);
        const otherRunId = yield* applyRun(otherId!, "oth", 1, false);
        for (const r of [
          null,
          null,
          completedRunId,
          completedRunId,
          rolledBackRunId,
          RunId.make("r:sic:miss"),
        ])
          yield* applyItem(busyId!, r);
        yield* applyItem(otherId!, otherRunId);

        const snapshot = yield* store.getShellSnapshot({ projectId });
        for (const [tid, count] of [
          [busyId!, 4],
          [emptyId!, 0],
          [otherId!, 1],
        ] as const) {
          const shell = yield* store.getThreadShell(tid);
          assert.deepEqual(
            snapshot.threads.find((t) => t.id === tid),
            shell ?? undefined,
          );
          assert.equal(shell?.itemCount, count);
        }
        const countOf = (tid: ThreadId) =>
          store.getThreadShell(tid).pipe(Effect.map((s) => s?.itemCount));
        yield* applyItem(busyId!, completedRunId, 3);
        assert.equal(yield* countOf(busyId!), 4);
        yield* applyItem(busyId!, rolledBackRunId, 3);
        assert.equal(yield* countOf(busyId!), 3);
        yield* applyItem(busyId!, null, 3);
        assert.equal(yield* countOf(busyId!), 4);
        yield* applyRun(busyId!, "ok", 1, true);
        assert.equal(yield* countOf(busyId!), 3);
        yield* applyRun(busyId!, "ok", 1, false);
        assert.equal(yield* countOf(busyId!), 4);
        yield* applyItem(otherId!, RunId.make("r:sic:late"));
        assert.equal(yield* countOf(otherId!), 1);
        yield* applyRun(otherId!, "late", 2, false);
        assert.equal(yield* countOf(otherId!), 2);
      }),
  );

  it.effect("does not treat visited or marked-unread state as thread activity", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("t:rs");
      const thread = yield* putThread(threadId);
      yield* putThreadEvent(
        "thread.visited",
        { ...thread, lastVisitedAt: DEFAULT_AT },
        DateTime.add(DEFAULT_AT, { seconds: 1 }),
      );
      const visited = (yield* store.getThreadProjection(threadId)).thread;
      assert.deepEqual([visited.lastVisitedAt, visited.updatedAt], [DEFAULT_AT, DEFAULT_AT]);
      yield* putThreadEvent(
        "thread.marked-unread",
        thread,
        DateTime.add(DEFAULT_AT, { seconds: 2 }),
      );
      const unread = (yield* store.getThreadProjection(threadId)).thread;
      assert.deepEqual([unread.lastVisitedAt, unread.updatedAt], [null, DEFAULT_AT]);
    }),
  );

  it.effect("dates thread activity by a run event and leaves the rest of the thread alone", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const runOccurredAt = DateTime.add(DEFAULT_AT, { seconds: 5 });
      const threadId = ThreadId.make("t:act");
      yield* putThread(threadId, { branch: "feature/activity", lastVisitedAt: DEFAULT_AT });
      const created = (yield* store.getThreadProjection(threadId)).thread;
      const { statements } = yield* traced(
        putRun(
          threadId,
          "r:act",
          { rootNodeId: NodeId.make("n:act"), status: "running", at: runOccurredAt },
          "run.created",
          runOccurredAt,
        ),
      );
      assert.isEmpty(
        statements.filter(
          (s) => /^\s*SELECT/i.test(s) && s.includes("orchestration_v2_projection_threads"),
        ),
      );
      assert.deepEqual((yield* store.getThreadProjection(threadId)).thread, {
        ...created,
        updatedAt: runOccurredAt,
      });
      assert.deepEqual((yield* findShell(threadId))?.updatedAt, runOccurredAt);
    }),
  );

  it.effect("preserves delegated completion ownership across stale run and task updates", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const later = DateTime.add(DEFAULT_AT, { seconds: 1 });
      const [threadId, runId, rootNodeId, taskId] = [
        ThreadId.make("t:dc"),
        RunId.make("r:dc"),
        NodeId.make("n:dc:root"),
        NodeId.make("n:dc:task"),
      ];
      yield* putThread(threadId);
      const run = yield* putRun(
        threadId,
        runId,
        {
          rootNodeId,
          status: "running",
          delegatedCompletion: { disposition: "stopped", nextGeneration: 2, delivery: null },
        },
        "run.updated",
      );
      const task = yield* putSubagent(threadId, taskId, {
        runId,
        parentNodeId: rootNodeId,
        completionWake: "always",
        completionDelivery: { state: "disposed", observedByRunId: null },
        status: "running",
      });
      const output = { value: { verdict: "merge" }, submittedAt: "2026-11-11T00:00:00.000Z" };
      yield* emit("run.output-submitted", threadId, { runId, output }, DEFAULT_AT, {
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
      });

      const { delegatedCompletion: _dc, ...staleRun } = run;
      const { completionDelivery: _cd, ...staleTask } = task;
      yield* updRun(
        staleRun,
        {
          output: { value: { verdict: "fix-first" }, submittedAt: "2026-11-10T00:00:00.000Z" },
          status: "interrupted",
          completedAt: later,
        },
        later,
      );
      yield* putSubagent(
        threadId,
        taskId,
        { ...staleTask, status: "interrupted", completedAt: later, updatedAt: later },
        later,
      );

      const projection = yield* store.getThreadProjection(threadId);
      assert.deepEqual(projection.runs[0]?.delegatedCompletion, run.delegatedCompletion);
      assert.deepEqual(projection.runs[0]?.output, output);
      assert.deepEqual(projection.subagents[0]?.completionDelivery, task.completionDelivery);
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }))
          .subagents,
        [],
      );
    }),
  );

  it.effect.each([
    ["T3 Code's idle compaction", "agent", "server", undefined, true, "/compact"],
    ["compacting on return", "user", "web", "onReturn", true, "/compact"],
    ["a typed /compact", "user", "mobile", undefined, false, "/compact"],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const key = name.replaceAll(/\W+/g, "-");
        const [threadId, runId, messageId] = [
          ThreadId.make(`t:ss:${key}`),
          RunId.make(`r:ss:${key}`),
          MessageId.make(`m:ss:${key}`),
        ];
        yield* putThread(threadId);
        yield* putMessage(threadId, messageId, {
          createdBy,
          creationSource,
          ...(idleCompaction === undefined ? {} : { idleCompaction }),
          runId,
          text,
        });
        const running = yield* putRun(threadId, runId, {
          userMessageId: messageId,
          status: "running",
        });

        const presented = Effect.fn("test.presentedSilentShell")(function* () {
          return (yield* bothShells(threadId)).map((s) => ({
            latestRunId: s.latestRunId ?? null,
            activityRunStatus: s.activityRunStatus ?? null,
            activeRunId: s.activeRunId ?? null,
            latestUserMessageAt: s.latestUserMessageAt != null,
          }));
        });
        const visible = {
          latestRunId: runId,
          activityRunStatus: "running" as const,
          activeRunId: runId,
          latestUserMessageAt: true,
        };
        const hidden = {
          latestRunId: null,
          activityRunStatus: null,
          activeRunId: null,
          latestUserMessageAt: false,
        };
        assert.deepStrictEqual(yield* presented(), [
          silent ? hidden : visible,
          silent ? hidden : visible,
        ]);

        const removedRunId = RunId.make(`r:ss:${key}:rm`);
        yield* updRun(running, {
          id: removedRunId,
          ordinal: 2,
          userMessageId: MessageId.make(`m:ss:${key}:rm`),
          status: "cancelled",
          startedAt: null,
          completedAt: DEFAULT_AT,
        });
        assert.deepStrictEqual(
          (yield* presented()).map((s) => s.latestRunId),
          silent ? [removedRunId, removedRunId] : [runId, runId],
        );
        yield* updRun(running, { status: "failed", completedAt: DEFAULT_AT });
        assert.deepStrictEqual(
          (yield* presented()).map((s) => s.latestRunId),
          [runId, runId],
        );
        yield* updRun(running, { status: "running", completedAt: null });

        yield* putTurnItem({
          ...makeItemBase(threadId, `i:ss:${key}:c`, {
            runId,
            status: "failed",
            title: "Context compaction failed",
          }),
          type: "compaction",
          driver,
          summary: "Not enough messages to compact.",
        });
        assert.deepStrictEqual(
          yield* presented(),
          [visible, visible].map((s) => (silent ? { ...s, latestUserMessageAt: false } : s)),
        );
      }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const later = DateTime.add(DEFAULT_AT, { hours: 1 });
      const threadId = ThreadId.make("t:intr");
      const runId = RunId.make("r:intr");
      const rootNodeId = NodeId.make("n:intr");
      yield* putThread(threadId);
      const run = yield* putRun(threadId, runId, { rootNodeId, status: "running" });
      const ts = (v: DateTime.Utc | null | undefined) =>
        v == null ? null : DateTime.toEpochMillis(v);
      const nowMs = DateTime.toEpochMillis(DEFAULT_AT);

      let shell = yield* findShell(threadId);
      assert.deepEqual(
        [
          shell?.status,
          shell?.activeRunId,
          ts(shell?.latestRunRequestedAt),
          ts(shell?.latestRunStartedAt),
          shell?.latestRunCompletedAt,
        ],
        ["running", runId, nowMs, nowMs, null],
      );

      const requestId = RuntimeRequestId.make("req:intr:q");
      for (const [responseCapability, blocking] of [
        [{ type: "message" }, false],
        [{ type: "live", providerSessionId: ProviderSessionId.make("session:question") }, true],
      ] as const) {
        yield* putRuntimeRequest(threadId, rootNodeId, requestId, { responseCapability });
        yield* assertShellIndexCoversShells();
        for (const s of yield* bothShells(threadId)) {
          assert.equal(s.activeRunId, runId);
          assert.deepEqual(s.pendingRuntimeRequest, {
            id: requestId,
            kind: "user_input",
            createdAt: DEFAULT_AT,
            blocking,
          });
        }
      }

      yield* updRun(run, { status: "waiting" });
      shell = yield* findShell(threadId);
      assert.deepEqual([shell?.status, shell?.activeRunId], ["waiting", null]);

      const newerRunId = RunId.make("r:clock:newer");
      for (const status of ["queued", "cancelled"] as const) {
        yield* updRun(
          run,
          {
            id: newerRunId,
            ordinal: 2,
            status,
            requestedAt: later,
            startedAt: null,
            completedAt: status === "cancelled" ? later : null,
          },
          later,
        );
        for (const activityStatus of ["preparing", "running", "waiting", "completed"] as const) {
          yield* updRun(
            run,
            {
              status: activityStatus,
              startedAt: activityStatus === "preparing" ? null : DEFAULT_AT,
              completedAt: activityStatus === "completed" ? later : null,
            },
            later,
          );
          for (const s of yield* bothShells(threadId)) {
            assert.equal(ts(s.activityRunStartedAt), activityStatus === "completed" ? null : nowMs);
            assert.equal(s.latestRunId, status === "cancelled" ? runId : newerRunId);
          }
        }
      }

      yield* updRun(
        run,
        { status: "completed", startedAt: DEFAULT_AT, completedAt: DEFAULT_AT },
        later,
      );
      for (const s of yield* bothShells(threadId)) assert.equal(s.latestRunId, newerRunId);
      yield* updRun(
        run,
        {
          id: newerRunId,
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          requestedAt: later,
          startedAt: null,
          completedAt: null,
        },
        later,
      );
      for (const s of yield* bothShells(threadId))
        assert.deepEqual([s.latestRunId, s.status], [runId, "completed"]);
      yield* updRun(
        run,
        { status: "queued", queueHeld: true, startedAt: null, completedAt: null },
        later,
      );
      for (const s of yield* bothShells(threadId))
        assert.deepEqual([s.latestRunId, s.status], [null, "idle"]);
      yield* updRun(
        run,
        { status: "running", requestedAt: later, startedAt: later, workStartedAt: DEFAULT_AT },
        later,
      );
      for (const s of yield* bothShells(threadId)) assert.equal(ts(s.activityRunStartedAt), nowMs);
    }),
  );

  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const [settledId, runningId, memberId, childId, orphanedId] = [
        "settled",
        "running",
        "member",
        "child",
        "orphaned",
      ].map((s) => ThreadId.make(`t:rc:${s}`));
      const rolledBackId = yield* addRolledBackRecoveryCandidate("rc");

      for (const id of [settledId!, runningId!, memberId!, childId!, orphanedId!])
        yield* putThread(id);
      yield* putCommandItem(orphanedId!, "i:rc:orphaned", {
        runId: RunId.make("r:rc:missing"),
        nodeId: NodeId.make("n:rc:orphaned"),
        status: "running",
        title: "orphaned command",
        input: "sleep 60",
      });
      yield* putRun(runningId!, "r:rc:running", {
        rootNodeId: NodeId.make("n:rc:running"),
        status: "running",
      });

      const [memberNodeId, childRootId, coordRootId] = [
        NodeId.make("n:rc:member"),
        NodeId.make("n:rc:child-root"),
        NodeId.make("n:rc:coord-root"),
      ];
      const nativeTaskRef = { driver, nativeId: "workflow:agent:1", strength: "strong" as const };
      const memberSub = yield* putSubagent(memberId!, memberNodeId, {
        parentNodeId: coordRootId,
        origin: "provider_native",
        childThreadId: childId!,
        nativeTaskRef,
        title: "Member",
        status: "running",
      });
      yield* putNode(memberId!, memberNodeId, {
        parentNodeId: coordRootId,
        rootNodeId: coordRootId,
        kind: "subagent",
        status: "running",
        nativeItemRef: nativeTaskRef,
      });
      yield* putNode(childId!, childRootId, {
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        nativeItemRef: nativeTaskRef,
      });

      const recoveryIds = yield* store.getRecoveryThreadIds("runtime");
      assert.includeMembers([...recoveryIds], [runningId!, orphanedId!, memberId!, childId!]);
      assert.notInclude(recoveryIds, settledId!);
      assert.notInclude(recoveryIds, rolledBackId);
      const memberRecovery = yield* store.getRuntimeRecoveryProjection(memberId!);
      assert.deepEqual(
        [idsOf(memberRecovery.subagents), idsOf(memberRecovery.nodes)],
        [[memberNodeId], [memberNodeId]],
      );
      assert.deepEqual(idsOf((yield* store.getRuntimeRecoveryProjection(childId!)).nodes), [
        childRootId,
      ]);

      yield* putSubagent(memberId!, memberNodeId, {
        ...memberSub,
        status: "cancelled",
        completedAt: DEFAULT_AT,
        updatedAt: DEFAULT_AT,
      });
      assert.include(yield* store.getRecoveryThreadIds("runtime"), childId!);
    }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("limit-shell");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("other-limit-shell");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const resetAtIso = "2099-01-01T00:00:00.000Z";
      const limitItem = {
        ...makeItemBase(threadId, "limit-shell:error", {
          runId: original.id,
          nodeId: original.rootNodeId,
          ordinal: 2,
          status: "failed",
          title: "Usage limit reached",
        }),
        type: "error" as const,
        failure: {
          class: "usage_limit" as const,
          message: "Plan limit reached.",
          resetAt: resetAtIso,
          code: "usageLimitExceeded",
          retryable: null,
        },
      };
      const applyRun = (status: typeof original.status, rootNodeId = original.rootNodeId) =>
        updRun(original, { rootNodeId, status });
      const findCandidate = (opts: Parameters<typeof store.getLimitRecoveryCandidates>[0]) =>
        store
          .getLimitRecoveryCandidates(opts)
          .pipe(Effect.map((rows) => rows.find((r) => r.id === threadId)));
      const setThread = (setSql: string, params: ReadonlyArray<unknown> = []) =>
        sql.unsafe(`UPDATE orchestration_v2_projection_threads SET ${setSql} WHERE thread_id = ?`, [
          ...params,
          threadId,
        ]);
      const assertSummary = Effect.fnUntraced(function* (
        lastError: string | null,
        lastErrorClass: string | null,
      ) {
        const [sqlShell, memoryShell] = yield* bothShells(threadId);
        for (const s of [memoryShell, sqlShell]) {
          assert.deepEqual(
            [s.lastError, s.lastErrorClass, s.usageLimitResetAt],
            [lastError, lastErrorClass, lastErrorClass === "usage_limit" ? resetAtIso : null],
          );
        }
        assert.isNull((yield* findShell(otherThreadId))!.lastErrorClass);
        const candidates = yield* store.getLimitRecoveryCandidates({
          now: DEFAULT_AT,
          autoResume: true,
          snooze: false,
        });
        const candidate = candidates.find((r) => r.id === threadId);
        if (lastErrorClass === "usage_limit") {
          assert.deepEqual(candidate, {
            id: sqlShell.id,
            status: sqlShell.status,
            lastErrorClass: sqlShell.lastErrorClass,
            usageLimitResetAt: sqlShell.usageLimitResetAt,
            latestRunId: sqlShell.latestRunId,
            latestRunCompletedAt: sqlShell.latestRunCompletedAt,
            updatedAt: sqlShell.updatedAt,
            archivedAt: sqlShell.archivedAt,
            settledOverride: sqlShell.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sqlShell.limitRecovery,
            snoozedUntil: sqlShell.snoozedUntil,
          });
        } else assert.isUndefined(candidate);
        assert.isUndefined(candidates.find((r) => r.id === otherThreadId));
      });

      yield* putTurnItem(limitItem);
      yield* applyRun("failed");
      yield* assertSummary("Plan limit reached.", "usage_limit");

      const queuedRunId = RunId.make("r:lim:q");
      yield* putRun(threadId, queuedRunId, {
        ordinal: original.ordinal + 1,
        rootNodeId: NodeId.make("n:lim:q"),
        status: "queued",
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      for (const s of yield* bothShells(threadId))
        assert.deepEqual([s.status, s.latestRunId], ["failed", original.id]);
      assert.equal(
        (yield* store.getThreadProjection(threadId)).runs.find((r) => r.id === queuedRunId)?.status,
        "queued",
      );

      const cancelledRunId = RunId.make("r:lim:cq");
      const cancelledNodeId = NodeId.make("n:lim:cq");
      yield* putRun(threadId, cancelledRunId, {
        ordinal: original.ordinal + 2,
        rootNodeId: cancelledNodeId,
        status: "cancelled",
        startedAt: null,
      });
      yield* putUserItem(
        threadId,
        "lim:cq-msg",
        `message:${cancelledRunId}`,
        "cancelled before the provider started",
        { runId: cancelledRunId, nodeId: cancelledNodeId, ordinal: 3 },
      );
      yield* assertSummary("Plan limit reached.", "usage_limit");

      const aheadRunId = RunId.make("r:lim:ahead");
      yield* putRun(threadId, aheadRunId, {
        ordinal: original.ordinal + 3,
        rootNodeId: NodeId.make("n:lim:ahead"),
        startedAt: DateTime.subtract(DEFAULT_AT, { minutes: 10 }),
        completedAt: DateTime.subtract(DEFAULT_AT, { minutes: 5 }),
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");

      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id IN (${aheadRunId}, ${queuedRunId})`;
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cancelledRunId}`;

      const [originalRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      const limitThread = (yield* store.getThreadProjection(threadId)).thread;
      const autoResumeOpts = { now: DEFAULT_AT, autoResume: true, snooze: false };
      for (const archivedAt of [DEFAULT_AT, null]) {
        yield* putThreadEvent(
          archivedAt === null ? "thread.unarchived" : "thread.archived",
          { ...limitThread, archivedAt },
          DEFAULT_AT,
        );
        assert.strictEqual(
          (yield* findCandidate(autoResumeOpts)) !== undefined,
          archivedAt === null,
        );
      }
      yield* setThread("payload_json = json_set(payload_json, '$.settledOverride', 'settled')");
      assert.isUndefined(yield* findCandidate(autoResumeOpts));
      yield* setThread("payload_json = ?", [originalRow!.payload_json]);
      yield* setThread("deleted_at = ?", [DEFAULT_AT_ISO]);
      assert.isUndefined(yield* findCandidate(autoResumeOpts));
      yield* setThread("deleted_at = NULL");
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('limit-shell:malformed-error', ${threadId}, ${original.id}, ${original.rootNodeId}, 99, 'error', 'failed', '2999-01-01T00:00:00.000Z', '{broken')`;
      assert.isUndefined(yield* findCandidate(autoResumeOpts));
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'limit-shell:malformed-error'`;

      const recoveryOpts = { now: DEFAULT_AT, autoResume: false, snooze: false };
      assert.isUndefined(yield* findCandidate(recoveryOpts));
      const reset = DateTime.makeUnsafe(resetAtIso);
      const recovery = {
        runId: original.id,
        resetAt: resetAtIso,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      yield* setThread("payload_json = json_set(payload_json, '$.limitRecovery', json(?))", [
        encodeUnknownJsonString(recovery),
      ]);
      assert.isUndefined(yield* findCandidate({ ...recoveryOpts, autoResume: true }));
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(DEFAULT_AT),
        DateTime.toEpochMillis(reset),
      );
      assert.isNull(yield* store.getLimitRecoveryWakeAt(reset));
      assert.deepEqual(
        (yield* findCandidate({ ...recoveryOpts, now: reset }))!.limitRecovery,
        recovery,
      );
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('limit-shell:pending-request', ${threadId}, ${original.rootNodeId}, 'approval', 'pending', ${DEFAULT_AT_ISO}, '{}')`;
      assert.isUndefined(yield* findCandidate({ ...recoveryOpts, now: reset }));
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'limit-shell:pending-request'`;
      const snoozed = DateTime.add(reset, { minutes: 1 });
      yield* setThread("payload_json = json_set(payload_json, '$.snoozedUntil', ?)", [
        DateTime.formatIso(snoozed),
      ]);
      assert.isUndefined(yield* findCandidate({ ...recoveryOpts, now: reset }));
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(reset),
        DateTime.toEpochMillis(snoozed),
      );
      yield* setThread(
        "payload_json = json_set(payload_json, '$.snoozedUntil', NULL, '$.limitRecovery.autoResume', json('false'))",
      );
      assert.isNull(yield* store.getLimitRecoveryWakeAt(DEFAULT_AT));
      assert.isUndefined(yield* findCandidate({ ...recoveryOpts, now: reset, autoResume: true }));
      yield* setThread("payload_json = ?", [originalRow!.payload_json]);

      const sessionId = ProviderSessionId.make("session:limit-shell:shared");
      const session = yield* putProviderSession(threadId, sessionId);
      yield* putProviderSession(otherThreadId, sessionId, session);
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* putProviderSession(
        threadId,
        sessionId,
        { ...session, status: "error", lastError: "Provider process exited." },
        "provider-session.updated",
      );
      yield* assertSummary("Provider process exited.", null);
      yield* putProviderSession(threadId, sessionId, session, "provider-session.updated");
      yield* assertSummary("Plan limit reached.", "usage_limit");

      yield* putTurnItem({
        ...limitItem,
        id: TurnItemId.make("limit-shell:child-error"),
        nodeId: NodeId.make("child-node"),
        ordinal: 3,
        failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* putTurnItem({
        ...limitItem,
        id: TurnItemId.make("limit-shell:replacement"),
        ordinal: 4,
        failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
      });
      yield* assertSummary("Provider failed.", "provider_error");
      for (const status of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* applyRun(status);
        yield* assertSummary(null, null);
      }
      yield* applyRun("failed", NodeId.make("new-attempt-root"));
      yield* assertSummary(null, null);
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const [firstId, secondId] = [ThreadId.make("t:sps:1"), ThreadId.make("t:sps:2")];
      const sessionId = ProviderSessionId.make("ps:sps");
      for (const tid of [firstId, secondId]) {
        yield* putThread(tid);
        yield* putProviderSession(tid, sessionId, {
          status: "error",
          lastError: "provider process exited",
        });
        assert.deepEqual(idsOf((yield* store.getThreadProjection(tid)).providerSessions), [
          sessionId,
        ]);
      }
      assert.deepEqual(
        (yield* store.getShellSnapshot()).threads
          .filter((t) => t.id === firstId || t.id === secondId)
          .map((t) => [t.id, t.lastError]),
        [
          [firstId, "provider process exited"],
          [secondId, "provider process exited"],
        ],
      );
      yield* emit(
        "provider-session.detached",
        firstId,
        { providerSessionId: sessionId, detachedAt: DEFAULT_AT },
        DEFAULT_AT,
        { driver, providerInstanceId },
      );
      assert.lengthOf((yield* store.getThreadProjection(firstId)).providerSessions, 0);
      assert.lengthOf((yield* store.getThreadProjection(secondId)).providerSessions, 1);
    }),
  );

  it.effect("selects the latest waiting secret only from active runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const suffix = "shell-pending-secret";
      const threadId = yield* addRolledBackRecoveryCandidate(suffix);
      const runId = RunId.make(`run:${suffix}:rolled-back`);
      const nodeId = NodeId.make(`node:${suffix}:rolled-back`);
      for (const [id, ordinal, status] of [
        ["secret:a", 2, "waiting"],
        ["secret:b", 3, "waiting"],
        ["secret:c", 4, "completed"],
      ] as const) {
        yield* putTurnItem({
          ...makeItemBase(threadId, id, {
            runId,
            nodeId,
            ordinal,
            status,
            completedAt: null,
            updatedAt: DateTime.add(DEFAULT_AT, { seconds: ordinal }),
          }),
          type: "secret_request",
          label: "Test credential",
          reason: "Test pending input",
          secretStatus: status === "waiting" ? "pending" : "saved",
        });
      }
      const setRunStatus = (status: string) => sql`
        UPDATE orchestration_v2_projection_runs SET status = ${status},
          payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${runId}`;

      yield* setRunStatus("running");
      yield* assertShellIndexCoversShells();
      for (const s of yield* bothShells(threadId)) {
        assert.deepEqual(
          [
            s.pendingRuntimeRequest?.id,
            s.pendingRuntimeRequest?.blocking,
            s.pendingRuntimeRequest?.userOnly,
          ],
          ["secret:b", true, true],
        );
      }

      const requestId = RuntimeRequestId.make(`request:${suffix}:async`);
      yield* putRuntimeRequest(threadId, nodeId, requestId, {
        runId,
        createdAt: DateTime.subtract(DEFAULT_AT, { seconds: 1 }),
      });
      for (const responseCapability of [
        { type: "live", providerSessionId: ProviderSessionId.make("session:pending-secret") },
        { type: "message" },
      ] as const) {
        for (const fresh of [true, false]) {
          yield* putRuntimeRequest(threadId, nodeId, requestId, {
            runId,
            responseCapability,
            createdAt: fresh
              ? DateTime.add(DEFAULT_AT, { seconds: 5 })
              : DateTime.subtract(DEFAULT_AT, { seconds: 1 }),
          });
          for (const s of yield* bothShells(threadId))
            assert.equal(s.pendingRuntimeRequest?.id, fresh ? requestId : "secret:b");
        }
      }

      for (const status of [
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "rolled_back",
      ]) {
        yield* setRunStatus(status);
        const terminal = status === "completed" || status === "rolled_back";
        for (const s of yield* bothShells(threadId)) {
          assert.deepEqual(
            [
              s.pendingRuntimeRequest?.id,
              s.pendingRuntimeRequest?.blocking,
              s.pendingRuntimeRequest?.userOnly,
            ],
            terminal ? [requestId, false, undefined] : ["secret:b", true, true],
          );
        }
      }
    }),
  );

  it.effect("counts history inherited by fork shells, but not by side chats", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const [sourceId, targetId, sideChatId] = [
        ThreadId.make("t:ifs:src"),
        ThreadId.make("t:ifs:tgt"),
        ThreadId.make("t:ifs:side"),
      ];
      const sourceRunId = RunId.make("r:ifs:src");

      yield* putThread(sourceId, {
        createdBy: "system",
        creationSource: "server",
        historyOrigin: "v1_import",
      });
      const applySourceRun = (runId: RunId, ordinal: number, status: "completed" | "rolled_back") =>
        putRun(sourceId, runId, { ordinal, rootNodeId: NodeId.make(`n:${runId}`), status });
      yield* applySourceRun(sourceRunId, 1, "completed");

      yield* putFork(targetId, sourceId, sourceRunId, { sideChat: false });
      yield* putFork(sideChatId, sourceId, sourceRunId, { sideChat: true });
      const applyItem = (sfx: string, runId: RunId | null, ordinal: number) =>
        putAssistantItem(sourceId, `i:ifs:${sfx}`, `m:ifs:${sfx}`, sfx, { runId, ordinal });
      yield* applyItem("imp-1", null, 1);
      yield* applyItem("imp-2", null, 2);
      yield* applyItem("nat", sourceRunId, 3);

      const targetShell = yield* findShell(targetId);
      assert.isDefined(targetShell);
      assert.deepEqual([targetShell.itemCount, targetShell.visibleItemCount], [0, 4]);
      assert.lengthOf((yield* store.getThreadProjection(targetId)).visibleTurnItems, 4);

      const measureShell = Effect.fn("test.measureForkShell")(function* (sourceRuns: number) {
        const { value: single, statements } = yield* captureCompiled(
          store.getThreadShell(targetId),
        );
        assert.deepEqual(single, targetShell);
        const path = `file:/fork-shell-${sourceRuns}?vfs=memdb`;
        using copy = new NodeSqlite.DatabaseSync(path);
        yield* sql`VACUUM INTO ${path}`;
        assert.equal(
          copy
            .prepare(
              "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ?",
            )
            .get(sourceId)?.count,
          sourceRuns,
        );
        const steps = statements.reduce((sum, [q, params]) => {
          const stmt = copy.prepare(q);
          stmt.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
          return sum + stmt.stat("vmStep");
        }, 0);
        assert.isAbove(steps, 0);
        return steps;
      });
      const initial = yield* measureShell(1);
      for (let ordinal = 2; ordinal <= 100; ordinal++) {
        const runId = RunId.make(`${sourceRunId}:${ordinal}`);
        yield* applySourceRun(runId, ordinal, "rolled_back");
        yield* applyItem(`l:${ordinal}`, runId, ordinal + 2);
      }
      assert.isAtMost(yield* measureShell(100), initial * 1.1);

      assert.equal((yield* findShell(sideChatId))?.visibleItemCount, 0);
      assert.deepEqual((yield* store.getThreadProjection(sideChatId)).visibleTurnItems, []);
      assert.equal(
        (yield* store.getTimelinePage(sideChatId, { limit: 20, view: "activity" })).totalItems,
        0,
      );
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("t:rbp");
      const [runId, attemptId, rootNodeId, asstNodeId, ptId, turnId, userMsgId, asstMsgId] = [
        RunId.make("r:rbp"),
        RunAttemptId.make("a:rbp"),
        NodeId.make("n:rbp:root"),
        NodeId.make("n:rbp:asst"),
        ProviderThreadId.make("pt:rbp"),
        ProviderTurnId.make("t:rbp:turn"),
        MessageId.make("m:rbp:u"),
        MessageId.make("m:rbp:a"),
      ];

      yield* putThread(threadId, { activeProviderThreadId: ptId });
      yield* putProviderThread(threadId, ptId, { lastRunOrdinal: 1 });
      const run = yield* putRun(threadId, runId, {
        providerThreadId: ptId,
        userMessageId: userMsgId,
        rootNodeId,
        activeAttemptId: attemptId,
      });
      yield* putAttempt(threadId, runId, attemptId, {
        rootNodeId,
        providerThreadId: ptId,
        providerTurnId: turnId,
      });
      const rootNode = yield* putNode(threadId, rootNodeId, {
        runId,
        providerThreadId: ptId,
        providerTurnId: turnId,
      });
      yield* putNode(threadId, asstNodeId, {
        runId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind: "assistant_message",
        providerThreadId: ptId,
        providerTurnId: turnId,
      });
      yield* putProviderTurn(threadId, ptId, turnId, {
        nodeId: rootNodeId,
        runAttemptId: attemptId,
      });
      yield* putMessage(threadId, userMsgId, {
        runId,
        nodeId: rootNodeId,
        text: "rolled back user",
      });
      yield* putMessage(threadId, asstMsgId, {
        runId,
        nodeId: asstNodeId,
        role: "assistant",
        text: "rolled back assistant",
      });
      yield* putUserItem(threadId, "i:rbp:u", userMsgId, "rolled back user", {
        runId,
        nodeId: rootNodeId,
        providerThreadId: ptId,
        ordinal: 100,
      });
      yield* putAssistantItem(threadId, "i:rbp:a", asstMsgId, "rolled back assistant", {
        runId,
        nodeId: asstNodeId,
        providerThreadId: ptId,
        providerTurnId: turnId,
        ordinal: 101,
      });
      yield* putCommandItem(threadId, "i:rbp:bg", {
        runId,
        nodeId: rootNodeId,
        providerThreadId: ptId,
        ordinal: 300,
        status: "running",
        title: "rolled back background command",
        input: "sleep 60",
      });
      yield* updRun(run, { status: "rolled_back" });
      // The root was written before the upgrade. The assistant node is a fresh insert.
      yield* sql`UPDATE orchestration_v2_projection_nodes SET provider_thread_id = ${ptId}, provider_turn_id = ${turnId} WHERE node_id = ${rootNodeId}`;
      yield* putNode(threadId, rootNodeId, { ...rootNode, status: "rolled_back" });

      const p = yield* store.getThreadProjection(threadId);
      assert.deepEqual(
        p.runs.map((r) => r.status),
        ["rolled_back"],
      );
      assert.deepEqual(
        p.nodes.map((n) => [n.id, n.status]),
        [
          [asstNodeId, "completed"],
          [rootNodeId, "rolled_back"],
        ],
      );
      for (const node of p.nodes)
        assert.include(node, { providerThreadId: ptId, providerTurnId: turnId });
      assert.isEmpty(
        yield* sql`SELECT node_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId} AND (provider_thread_id IS NOT NULL OR provider_turn_id IS NOT NULL)`,
      );
      assert.deepEqual(
        [p.providerTurns.length, p.messages.length, p.turnItems.length, p.visibleTurnItems.length],
        [1, 2, 3, 0],
      );
      const shell = yield* findShell(threadId);
      assert.isDefined(shell);
      assert.deepEqual(
        [shell.latestVisibleMessage, shell.pendingBackgroundTasks ?? []],
        [null, []],
      );
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const tid = (s: string) => ThreadId.make(`t:frb:${s}`);
      const rid = (s: string) => RunId.make(`r:frb:${s}`);
      const nid = (s: string) => NodeId.make(`n:frb:${s}`);
      const mid = (s: string) => MessageId.make(`m:frb:${s}`);
      const iid = (s: string) => TurnItemId.make(`i:frb:${s}`);
      const [sourceId, targetId] = [tid("src"), tid("tgt")];
      const [sourcePt, targetPt] = [
        ProviderThreadId.make("pt:frb:src"),
        ProviderThreadId.make("pt:frb:tgt"),
      ];
      const [r1, r2, r3] = [rid("s:1"), rid("s:2"), rid("s:3")];
      const [n1, n2, n3] = [nid("s:1"), nid("s:2"), nid("s:3")];
      const winRows = (t: ThreadId, opts: Parameters<typeof store.getThreadSnapshotWindow>[1]) =>
        store
          .getThreadSnapshotWindow(t, opts)
          .pipe(Effect.map((w) => w.projection.visibleTurnItems));
      const setForkRun = (runId: RunId) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${runId}) WHERE thread_id = ${targetId}`;

      const sourceThread = yield* putThread(sourceId, { activeProviderThreadId: sourcePt });
      const runs = [];
      for (const [ord, runId, nodeId, promptText, replyText] of [
        [1, r1, n1, "source one", "one"],
        [2, r2, n2, "source two", "two"],
      ] as const) {
        const userMessageId = mid(`u:${ord}`);
        runs.push(
          yield* putRun(sourceId, runId, {
            ordinal: ord,
            providerThreadId: sourcePt,
            userMessageId,
            rootNodeId: nodeId,
          }),
        );
        yield* putUserItem(sourceId, iid(`u:${ord}`), userMessageId, promptText, {
          runId,
          nodeId,
          providerThreadId: sourcePt,
          ordinal: ord * 100,
        });
        yield* putAssistantItem(sourceId, iid(`a:${ord}`), mid(`a:${ord}`), replyText, {
          runId,
          nodeId,
          providerThreadId: sourcePt,
          ordinal: ord * 100 + 1,
        });
      }

      yield* putFork(targetId, sourceId, r2, { activeProviderThreadId: targetPt });
      assert.deepEqual(
        (yield* store.getThreadProjection(targetId)).visibleTurnItems.map((r) => r.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );

      yield* updRun(runs[1]!, { status: "rolled_back" });

      assert.deepEqual(
        (yield* store.getThreadRecords(sourceId, ["messages"])).messages,
        (yield* store.getThreadProjection(sourceId)).messages,
      );
      const targetAfter = yield* store.getThreadProjection(targetId);
      const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
        store,
        targetAfter.thread,
      );
      assert.deepEqual(
        idsOf(handoff),
        targetAfter.visibleTurnItems
          .filter((r) => r.visibility === "inherited")
          .map((r) => r.item.id),
      );
      const snap = yield* store.getShellSnapshot();
      for (const s of [
        yield* store.getThreadShell(sourceId),
        snap.threads.find((t) => t.id === sourceId),
      ])
        assert.equal(s?.itemCount, 2);
      for (const s of [
        yield* store.getThreadShell(targetId),
        snap.threads.find((t) => t.id === targetId),
      ])
        assert.equal(s?.visibleItemCount, targetAfter.visibleTurnItems.length);

      const tl = (opts: ProjectionStore.ProjectionTimelinePageOptions) =>
        store.getTimelinePage(targetId, { view: "activity", ...opts });
      const fwd = yield* tl({ limit: 2 });
      assert.deepEqual(
        [fwd.items, fwd.totalItems, fwd.hasMore],
        [targetAfter.visibleTurnItems.slice(0, 2), targetAfter.visibleTurnItems.length, true],
      );
      const fol = yield* tl({ limit: 10, afterPosition: 1 });
      assert.deepEqual(
        [fol.items, fol.hasMore, fol.hasEarlier],
        [targetAfter.visibleTurnItems.slice(2), false, true],
      );
      const newest = yield* tl({ limit: 2, beforePosition: Number.POSITIVE_INFINITY });
      assert.deepEqual(
        [newest.items, newest.hasMore, newest.hasEarlier],
        [targetAfter.visibleTurnItems.slice(-2), false, true],
      );
      const earlier = yield* tl({ limit: 10, beforePosition: newest.items[0]!.position });
      assert.deepEqual(
        [earlier.items, earlier.hasMore, earlier.hasEarlier],
        [targetAfter.visibleTurnItems.slice(0, -2), true, false],
      );

      const [singlePage, fullPage] = yield* Effect.all([
        traced(tl({ limit: 1 })),
        traced(tl({ limit: 10 })),
      ]);
      assert.deepEqual(fullPage.value.items, targetAfter.visibleTurnItems);
      assert.lengthOf(fullPage.statements, singlePage.statements.length);
      assert.deepEqual(
        targetAfter.visibleTurnItems.map((r) => [
          r.visibility,
          r.item.type,
          r.item.type === "user_message" || r.item.type === "assistant_message"
            ? r.item.text
            : r.item.title,
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* putRun(
        sourceId,
        r3,
        { ordinal: 4, providerThreadId: sourcePt, rootNodeId: n3 },
        "run.updated",
      );
      yield* insertSqlTurnItems(
        sourceId,
        Array.from({ length: 300 }, (_, i) =>
          sqlTurnItemJson(sourceId, iid(`pf:${i}`), i < 10 ? 190 + i : 300 + i, {
            runId: r3,
            nodeId: n3,
            providerThreadId: sourcePt,
          }),
        ),
      );

      const { value: boundedFork, statements } = yield* traced(
        store.getThreadSnapshotWindow(targetId, { rowLimit: 2 }),
      );
      const retained = statements.filter((s) => s.includes("WITH RECURSIVE retained"));
      assert.lengthOf(retained, 1);
      yield* assertPlanMatches(retained[0], [/^SEARCH live .*nodes_live_idx/]);
      assert.lengthOf(
        statements.filter((s) => s.includes("SELECT node.payload_json")),
        1,
      );
      assert.lengthOf(boundedFork.projection.turnItems, 0);
      assert.deepEqual(
        boundedFork.projection.visibleTurnItems.map((r) => [r.visibility, r.item.type]),
        [
          ["inherited", "user_message"],
          ["inherited", "assistant_message"],
          ["synthetic", "fork"],
        ],
      );
      assert.deepEqual(
        rowTexts(yield* winRows(targetId, { rowLimit: 2, anchorItemId: iid("a:1") })),
        ["source one", "one", "fork"],
      );

      const emptyBoundaryRunId = rid("s:empty");
      yield* putRun(
        sourceId,
        emptyBoundaryRunId,
        { ordinal: 3, providerThreadId: sourcePt, rootNodeId: nid("s:empty") },
        "run.updated",
      );
      yield* setForkRun(emptyBoundaryRunId);
      assert.deepEqual(rowTexts(yield* winRows(targetId, { rowLimit: 2 })), [
        "source two",
        "two",
        "fork",
      ]);
      yield* setForkRun(r2);

      const targetRunId = rid("t:1");
      const targetNodeId = nid("t:1");
      yield* putRun(
        targetId,
        targetRunId,
        { providerThreadId: targetPt, rootNodeId: targetNodeId },
        "run.updated",
      );
      yield* insertSqlTurnItems(
        targetId,
        ordinalsFrom(1, 102).map((ord) =>
          sqlTurnItemJson(targetId, iid(`t:${ord}`), ord, {
            runId: targetRunId,
            nodeId: targetNodeId,
            providerThreadId: targetPt,
          }),
        ),
      );
      const supersededNodeId = nid("sup");
      yield* insertSqlAttempts(sourceId, [
        sqlAttemptJson("a:frb:sup", r2, supersededNodeId, {
          attemptOrdinal: 2,
          providerThreadId: sourcePt,
          reason: "retry",
        }),
      ]);
      yield* insertSqlTurnItems(sourceId, [
        ...[...ordinalsFrom(1, 99), ...ordinalsFrom(101, 99)].map((ord) =>
          sqlTurnItemJson(sourceId, iid(`lin:${ord}`), ord, { runId: ord < 100 ? r1 : r2 }),
        ),
        ...ordinalsFrom(201, 100).map((ord) =>
          sqlTurnItemJson(sourceId, iid(`hi:${ord}`), ord, {
            runId: r2,
            nodeId: supersededNodeId,
            providerThreadId: sourcePt,
            type: "run_interrupt_result",
            title: "Stopped",
            message: "Stopped",
          }),
        ),
      ]);

      const nestedId = tid("nested");
      yield* putFork(nestedId, targetId, targetRunId, { rootId: sourceId });
      assert.deepEqual(
        (yield* winRows(nestedId, { rowLimit: 2 })).map((r) => r.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );

      const fullNested = yield* store.getThreadProjection(nestedId);
      const expectedNestedIds = srcIdsOf(fullNested.visibleTurnItems);
      const pageAllWindowed = Effect.fn("test.pageAllWindowed")(function* (
        rowLimit: number,
        userTurnLimit?: number,
        policy?: Parameters<typeof buildBoundedThreadProjection>[0]["policy"],
      ) {
        const initial = buildBoundedThreadProjection({
          ...(policy === undefined ? {} : { policy }),
          projection: (yield* store.getThreadSnapshotWindow(nestedId, {
            rowLimit,
            ...(userTurnLimit === undefined ? {} : { userTurnLimit }),
          })).projection,
          snapshotSequence: 1,
        });
        const ids = srcIdsOf(initial.projection.visibleTurnItems);
        let pages = 1;
        for (let cursor = initial.historyCursor; cursor !== null; pages += 1) {
          const d = decodeThreadHistoryCursor(cursor);
          const s = yield* store.getThreadSnapshotWindow(nestedId, {
            rowLimit,
            ...(userTurnLimit === undefined ? {} : { userTurnLimit: 20 }),
            anchorItemId: TurnItemId.make(d.si),
            anchorThreadId: ThreadId.make(d.st),
          });
          const page = selectHistoryPageFromCursor({
            ...(policy === undefined ? {} : { policy }),
            items: s.projection.visibleTurnItems,
            cursor,
            snapshotSequence: s.snapshotSequence,
          });
          ids.unshift(...srcIdsOf(page.items));
          cursor = page.nextCursor;
        }
        return { ids, pages };
      });
      const flatPaged = yield* pageAllWindowed(THREAD_HISTORY_PAGE_POLICY.maxItems + 2, undefined, {
        ...THREAD_HISTORY_PAGE_POLICY,
        maxUserTurns: undefined,
      });
      assert.isAtLeast(flatPaged.pages, 3);
      assert.deepEqual(flatPaged.ids, expectedNestedIds);
      assert.deepEqual((yield* pageAllWindowed(77, 10)).ids, expectedNestedIds);

      assert.deepEqual(
        (yield* store.getTimelinePage(nestedId, {
          view: "activity",
          limit: expectedNestedIds.length + 1,
        })).items,
        fullNested.visibleTurnItems,
      );
      assert.deepEqual(
        (yield* store.getTimelinePage(nestedId, { view: "messages", limit: 2 })).items,
        fullNested.visibleTurnItems
          .filter((r) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(r.item.type),
          )
          .slice(0, 2),
      );

      const emptyMidId = tid("empty-mid");
      const emptyMidRunId = rid("empty-mid");
      yield* putFork(emptyMidId, sourceId, r2);
      yield* putRun(emptyMidId, emptyMidRunId, { rootNodeId: nid("empty-mid") }, "run.updated");
      const emptyLeafId = tid("empty-leaf");
      yield* putFork(emptyLeafId, emptyMidId, emptyMidRunId, { rootId: sourceId });
      assert.deepEqual(
        (yield* winRows(emptyLeafId, { rowLimit: 2 })).map((r) => [r.sourceThreadId, r.item.type]),
        [
          [sourceId, "user_message"],
          [sourceId, "assistant_message"],
          [sourceId, "fork"],
          [emptyMidId, "fork"],
        ],
      );

      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE run_id IN (${r1}, ${r2})`;
      yield* insertSqlTurnItems(sourceId, [
        sqlTurnItemJson(sourceId, iid("legacy"), 50, {
          type: "assistant_message",
          messageId: mid("legacy"),
          text: "legacy import before empty fork",
          streaming: false,
          historyOrigin: "v1_import",
        }),
      ]);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import') WHERE thread_id = ${sourceId}`;
      yield* setForkRun(emptyBoundaryRunId);
      assert.deepEqual(
        (yield* winRows(targetId, { rowLimit: 2 })).map((r) => [
          r.visibility,
          r.sourceThreadId,
          r.item.type === "assistant_message" ? r.item.text : r.item.type,
        ]),
        [
          ["inherited", sourceId, "legacy import before empty fork"],
          ["synthetic", sourceId, "fork"],
          ["local", targetId, "command_execution"],
          ["local", targetId, "command_execution"],
        ],
      );

      yield* putThreadEvent(
        "thread.deleted",
        { ...sourceThread, deletedAt: DEFAULT_AT },
        DEFAULT_AT,
      );
      const afterDeleted = yield* store.getShellSnapshot();
      assert.isUndefined(afterDeleted.threads.find((t) => t.id === sourceId));
      for (const forkId of [targetId, nestedId]) {
        const expected = (yield* store.getThreadProjection(forkId)).visibleTurnItems.length;
        assert.equal((yield* store.getThreadShell(forkId))?.visibleItemCount, expected);
        assert.equal(afterDeleted.threads.find((t) => t.id === forkId)?.visibleItemCount, expected);
      }
    }),
  );

  it.effect("hides source turns rewound before the fork from a fork's visible items", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const rewoundAt = DateTime.add(DEFAULT_AT, { minutes: 1 });
      const forkedAt = DateTime.add(DEFAULT_AT, { minutes: 2 });
      const sourceId = ThreadId.make("t:far:src");
      const targetId = ThreadId.make("t:far:tgt");
      const sourcePt = ProviderThreadId.make("pt:far:src");

      yield* putThread(sourceId, { activeProviderThreadId: sourcePt });
      const runs = [];
      for (const [index, text] of ["one", "two", "three"].entries()) {
        const ord = index + 1;
        const [runId, nodeId, userMessageId] = [
          RunId.make(`r:far:${ord}`),
          NodeId.make(`n:far:${ord}`),
          MessageId.make(`m:far:u:${ord}`),
        ];
        const run = yield* putRun(sourceId, runId, {
          ordinal: ord,
          providerThreadId: sourcePt,
          userMessageId,
          rootNodeId: nodeId,
        });
        runs.push(run);
        yield* putUserItem(sourceId, `i:far:u:${ord}`, userMessageId, `prompt ${text}`, {
          runId,
          nodeId,
          providerThreadId: sourcePt,
          ordinal: ord * 100,
        });
        yield* putAssistantItem(sourceId, `i:far:a:${ord}`, `m:far:a:${ord}`, `reply ${text}`, {
          runId,
          nodeId,
          providerThreadId: sourcePt,
          ordinal: ord * 100 + 1,
        });
        if (ord === 2)
          yield* updRun(run, { status: "rolled_back", completedAt: rewoundAt }, rewoundAt);
      }

      const targetPayload = yield* putFork(
        targetId,
        sourceId,
        runs[2]!.id,
        { activeProviderThreadId: sourcePt },
        forkedAt,
      );

      const expected = ["prompt one", "reply one", "prompt three", "reply three", "fork"];
      assert.deepEqual(
        rowTexts((yield* store.getThreadProjection(sourceId)).visibleTurnItems),
        expected.slice(0, -1),
      );
      const assertHistory = Effect.fn("test.assertForkHistory")(function* () {
        const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
          store,
          (yield* store.getThreadRecords(targetId, [])).thread,
        );
        assert.deepEqual(rowTexts(handoff.map((item) => ({ item }))), expected.slice(0, -1));
        assert.deepEqual(
          rowTexts((yield* store.getThreadProjection(targetId)).visibleTurnItems),
          expected,
        );
        assert.deepEqual(
          rowTexts((yield* store.getTimelinePage(targetId, { view: "activity", limit: 10 })).items),
          expected,
        );
        assert.deepEqual(
          rowTexts(
            (yield* store.getThreadSnapshotWindow(targetId, { rowLimit: 10 })).projection
              .visibleTurnItems,
          ),
          expected,
        );
        assert.equal((yield* store.getThreadShell(targetId))?.visibleItemCount, expected.length);
      });
      yield* assertHistory();
      for (const index of [2, 0]) {
        yield* updRun(runs[index]!, { status: "rolled_back" }, forkedAt);
        yield* putThreadEvent("thread.created", targetPayload, forkedAt);
        yield* assertHistory();
      }
    }),
  );

  it.effect("a pull request watch keeps a finished thread working until it ends", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:watched-pull-request");
      const at = DateTime.makeUnsafe("2026-10-05T12:00:00.000Z");
      const atIso = DateTime.formatIso(at);
      const thread = yield* putThread(threadId, {
        projectId: ProjectId.make("project:watched-pull-request"),
        title: "Babysit the PR",
        at,
      });
      yield* putRun(threadId, "run:watched-pull-request", {
        userMessageId: MessageId.make("message:watched-pull-request"),
        at,
      });
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent",
        linkedAt: atIso,
        snapshot: null,
        stack: null,
      };
      const phase = Effect.fn("test.prWatchPhase")(function* () {
        const shell = yield* store.getThreadShell(threadId);
        assert.deepEqual(
          (yield* findShell(threadId))?.pendingBackgroundTasks,
          shell?.pendingBackgroundTasks,
        );
        yield* assertShellIndexCoversShells();
        return (
          shell &&
          projectThreadAwarenessV2({
            environmentId: EnvironmentId.make("environment:watched-pull-request"),
            project: { title: "Project" },
            thread: shell,
          })?.phase
        );
      });
      yield* putThreadEvent(
        "thread.pull-request-synced",
        {
          ...thread,
          pullRequests: [
            {
              ...link,
              watch: {
                startedAt: atIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: atIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        },
        at,
      );
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
        {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
          description: "Watching pull request #7",
          kind: "monitor",
          awaited: true,
        },
      ]);
      assert.equal(yield* phase(), "running");
      yield* putThreadEvent("thread.pull-request-synced", { ...thread, pullRequests: [link] }, at);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, []);
      assert.equal(yield* phase(), "completed");
    }),
  );

  it.effect("dates a completion released by held background work at the release", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:held-completion");
      const runId = RunId.make("run:held-completion");
      const ptId = ProviderThreadId.make("provider-thread:held-completion");
      const completedAt = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
      const releasedAt = DateTime.makeUnsafe("2026-09-28T12:05:00.000Z");
      yield* putThread(threadId, {
        projectId: ProjectId.make("project:held-completion"),
        title: "Watch the build",
        at: completedAt,
      });
      const firstRun = yield* putRun(threadId, runId, {
        providerThreadId: ptId,
        userMessageId: MessageId.make("message:held-completion"),
        at: completedAt,
      });
      const pt = yield* putProviderThread(threadId, ptId, {
        status: "idle",
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor", awaited: true }],
        at: completedAt,
      });
      const awarenessOf = Effect.fn("test.heldAwareness")(function* () {
        yield* assertShellIndexCoversShells();
        const shell = yield* store.getThreadShell(threadId);
        return (
          shell &&
          projectThreadAwarenessV2({
            environmentId: EnvironmentId.make("environment:held-completion"),
            project: { title: "Project" },
            thread: shell,
          })
        );
      });
      assert.equal((yield* awarenessOf())?.phase, "running");

      yield* putProviderThread(
        threadId,
        ptId,
        { ...pt, pendingBackgroundTasks: [], updatedAt: releasedAt },
        releasedAt,
      );
      const released = yield* awarenessOf();
      assert.deepEqual(
        [released?.phase, released?.updatedAt],
        ["completed", DateTime.formatIso(releasedAt)],
      );

      yield* putProviderThread(threadId, ptId, { ...pt, updatedAt: releasedAt }, releasedAt);
      const newerRunId = RunId.make("run:held-completion:new-provider");
      yield* putRun(
        threadId,
        newerRunId,
        {
          ...firstRun,
          id: newerRunId,
          ordinal: 2,
          providerThreadId: ProviderThreadId.make("provider-thread:held-completion:new-provider"),
          requestedAt: releasedAt,
          startedAt: releasedAt,
          completedAt: releasedAt,
        },
        "run.created",
        releasedAt,
      );
      const { value: rec, statements } = yield* traced(
        store.getRuntimeRecoveryProjection(threadId),
      );
      assert.deepEqual(idsOf(rec.runs), [runId, newerRunId]);
      assert.lengthOf(statements, 2);
      for (const s of statements.filter((q) => q.includes("turn_items"))) {
        yield* assertPlanMatches(s, [], {
          forbid: [/turn_items_(thread_ordinal|thread_run)_idx \(thread_id=\?\)$/],
        });
      }
    }),
  );

  it.effect(
    "getCheckpointRefresh matches repository checkpoints for one run without scanning checkpoint history",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("t:cpr");
        const [run1, run2] = [RunId.make("r:cpr:1"), RunId.make("r:cpr:2")];
        const [rootScope, busyScope, idleScope] = ["root", "busy", "idle"].map((s) =>
          CheckpointScopeId.make(`s:cpr:${s}`),
        );
        const nodeId = NodeId.make("n:cpr:root");

        assert.equal(
          (yield* store
            .getCheckpointRefresh(ThreadId.make("t:cpr:missing"), run2)
            .pipe(Effect.flip))._tag,
          "ProjectionStoreThreadNotFoundError",
        );
        yield* putThread(threadId);
        yield* putRun(threadId, run1, { ordinal: 1, rootNodeId: nodeId });
        yield* putRun(threadId, run2, { ordinal: 2, rootNodeId: nodeId });
        for (const [i, [id, kind, cwd, repositoryPath]] of [
          [rootScope!, "root_run", "/workspace/root", undefined],
          [busyScope!, "manual", "/workspace/api", "/workspace/api"],
          [idleScope!, "manual", "/workspace/docs", "/workspace/docs"],
        ].entries()) {
          yield* putCheckpointScope(threadId, id as CheckpointScopeId, {
            runId: run1,
            nodeId,
            kind: kind as "root_run" | "manual",
            ordinalWithinParent: i,
            advancesAppRunCount: i === 0,
            cwd: cwd as string,
            ...(repositoryPath === undefined ? {} : { repositoryPath: repositoryPath as string }),
          });
        }
        yield* putCheckpoint(threadId, busyScope!, "cp:cpr:busy", {
          runId: run2,
          nodeId,
          ordinalWithinScope: 2,
          appRunOrdinal: 2,
          ref: CheckpointRef.make("refs/t3/test/busy"),
        });
        yield* putCheckpoint(threadId, idleScope!, "cp:cpr:idle", {
          runId: run1,
          nodeId,
          ref: CheckpointRef.make("refs/t3/test/idle"),
        });

        const { value: refresh, statements } = yield* captureCompiled(
          store.getCheckpointRefresh(threadId, run2),
        );
        assert.deepEqual(refresh.scopes, [
          { id: rootScope!, cwd: "/workspace/root", hasCheckpointForRun: false },
          { id: busyScope!, cwd: "/workspace/api", hasCheckpointForRun: true },
          { id: idleScope!, cwd: "/workspace/docs", hasCheckpointForRun: false },
        ]);
        assert.deepEqual(
          (yield* store.getCheckpointRefresh(threadId, RunId.make("r:cpr:missing"))).scopes,
          [
            { id: rootScope!, cwd: "/workspace/root", hasCheckpointForRun: false },
            { id: busyScope!, cwd: "/workspace/api", hasCheckpointForRun: false },
            { id: idleScope!, cwd: "/workspace/docs", hasCheckpointForRun: false },
          ],
        );
        const [query, params] = statements.find(([s]) =>
          s.includes("orchestration_v2_projection_checkpoint_scopes"),
        )!;
        yield* assertPlanMatches(
          query,
          [
            /USING INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx \(scope_id=\? AND ordinal_within_scope=\?\)/,
          ],
          { params, forbid: [/orchestration_v2_projection_checkpoints USING INDEX .*thread/] },
        );
      }),
  );

  it.effect(
    "getInheritedBackgroundTurnItems matches active items from earlier settled runs on the same provider thread",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("t:ibg");
        const [pt1, pt2] = [ProviderThreadId.make("pt:ibg:1"), ProviderThreadId.make("pt:ibg:2")];
        const [interruptedRun, completedRun, currentRun] = [1, 2, 3].map((o) =>
          RunId.make(`r:ibg:${o}`),
        );

        assert.equal(
          (yield* store
            .getInheritedBackgroundTurnItems({
              threadId: ThreadId.make("t:ibg:missing"),
              currentProviderThreadId: pt1,
              currentRunOrdinal: 3,
            })
            .pipe(Effect.flip))._tag,
          "ProjectionStoreThreadNotFoundError",
        );
        yield* putThread(threadId, { activeProviderThreadId: pt1 });
        for (const [id, ordinal, status] of [
          [interruptedRun!, 1, "interrupted"],
          [completedRun!, 2, "completed"],
          [currentRun!, 3, "running"],
        ] as const) {
          yield* putRun(threadId, id, { ordinal, providerThreadId: pt1, status });
        }
        const matchId = TurnItemId.make("i:ibg:match");
        for (const [id, runId, providerThreadId, status, ordinal] of [
          [matchId, interruptedRun!, pt1, "running", 1],
          ["i:ibg:settled", interruptedRun!, pt1, "completed", 2],
          ["i:ibg:other-pt", interruptedRun!, pt2, "running", 3],
          ["i:ibg:done-run", completedRun!, pt1, "running", 4],
          ["i:ibg:cur-run", currentRun!, pt1, "running", 5],
        ] as const) {
          yield* putCommandItem(threadId, id, {
            runId,
            providerThreadId,
            ordinal,
            status,
            title: "cmd",
            input: "echo hi",
            output: "x".repeat(4096),
          });
        }
        assert.deepEqual(
          yield* store.getInheritedBackgroundTurnItems({
            threadId,
            currentProviderThreadId: pt1,
            currentRunOrdinal: 3,
          }),
          [{ id: matchId, runId: interruptedRun! }],
        );
      }),
  );

  it.effect(
    "getProviderSwitchHistory skips ineligible payloads while preserving boundary item IDs",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("t:psh");
        const [run1, run2] = [RunId.make("r:psh:1"), RunId.make("r:psh:2")];
        assert.equal(
          (yield* store.getProviderSwitchHistory(ThreadId.make("t:psh:missing")).pipe(Effect.flip))
            ._tag,
          "ProjectionStoreThreadNotFoundError",
        );
        yield* putThread(threadId);
        const [msgId, reasoningId] = [TurnItemId.make("i:psh:msg"), TurnItemId.make("i:psh:reas")];
        yield* putAssistantItem(threadId, msgId, "m:psh:1", "Answer", { runId: run1, ordinal: 1 });
        yield* putTurnItem({
          ...makeItemBase(threadId, reasoningId, { runId: run1, ordinal: 2 }),
          type: "reasoning",
          text: "r".repeat(10_000),
          streaming: false,
        });
        yield* putAssistantItem(threadId, "i:psh:r2", "m:psh:2", "Second run", {
          runId: run2,
          ordinal: 3,
        });

        const run1Items = yield* store.getProviderSwitchHistory(threadId, [run1]);
        assert.lengthOf(run1Items, 2);
        assert.equal(run1Items[0]?.id, msgId);
        assert.isFalse("skipped" in run1Items[0]!);
        assert.deepEqual(run1Items[1], { id: reasoningId, skipped: true });
        assert.deepEqual(yield* store.getProviderSwitchHistory(threadId, []), []);
        // Exceeds SQLite's default 32,766 bound-parameter limit.
        const manyRunIds = [
          run1,
          ...Array.from({ length: 33_000 }, (_, i) => RunId.make(`r:p:${i}`)),
        ];
        assert.deepEqual(yield* store.getProviderSwitchHistory(threadId, manyRunIds), run1Items);
        assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
        assert.deepEqual(idsOf(yield* store.getTurnStartHistory(threadId, manyRunIds)), [msgId]);
      }),
  );

  it.effect(
    "getAgentAwarenessSnapshot filters catch-up candidates by live work and completedAfter cutoff",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("p:aw");
        const cutoff = DateTime.makeUnsafe("2026-09-29T14:00:00.000Z");
        const before = DateTime.makeUnsafe("2026-09-29T13:59:59.000Z");
        const after = DateTime.makeUnsafe("2026-09-29T14:00:01.000Z");
        const [idleOld, exact, recent, runningParent, liveChild, idleChild, delivParent] = [
          "idle-old",
          "exact",
          "recent",
          "run-p",
          "live-c",
          "idle-c",
          "deliv-p",
        ].map((s) => ThreadId.make(`t:aw:${s}`));

        for (const [id, threadAt, status, completedAt, runAt, parent] of [
          [idleOld!, before, "completed", before, before, null],
          [exact!, cutoff, "completed", cutoff, cutoff, null],
          // Keep updatedAt before cutoff so only the run completion proves recency.
          [recent!, before, "completed", after, before, null],
          [runningParent!, after, "running", null, after, null],
          [liveChild!, before, "running", null, after, runningParent!],
          [idleChild!, after, "completed", after, after, runningParent!],
        ] as const) {
          yield* putThread(id, {
            projectId,
            ...(parent === null ? {} : { lineage: subagentLineage(parent) }),
            at: threadAt,
          });
          yield* putRun(
            id,
            `r:aw:${id}`,
            { status, requestedAt: before, startedAt: before, completedAt },
            "run.created",
            runAt,
          );
        }

        const [delivRun, delivRoot, delivTask] = [
          RunId.make("r:aw:deliv"),
          NodeId.make("n:aw:root"),
          NodeId.make("sub:aw:claimed"),
        ];
        yield* putThread(delivParent!, { projectId, at: before });
        yield* putRun(delivParent!, delivRun, {
          rootNodeId: delivRoot,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: MessageId.make("m:aw:d"), taskIds: [delivTask] },
          },
          at: before,
        });
        yield* putSubagent(delivParent!, delivTask, {
          runId: delivRun,
          parentNodeId: delivRoot,
          completionWake: "always",
          completionDelivery: { state: "claimed", observedByRunId: null },
          at: before,
        });
        yield* putSubagentItem(delivParent!, "i:aw:claimed", delivTask, {
          runId: delivRun,
          nodeId: delivTask,
          at: before,
        });

        const { value: filtered, statements } = yield* captureCompiled(
          store.getAgentAwarenessSnapshot(undefined, {
            completedAfter: DateTime.formatIso(cutoff),
          }),
        );
        const matched = filtered.threads.filter((t) => t.projectId === projectId);
        assert.deepEqual(idsOf(matched), [delivParent!, recent!, runningParent!, liveChild!]);
        assert.isNotEmpty(matched.find((t) => t.id === delivParent)?.pendingBackgroundTasks ?? []);

        const [recentRow] = yield* sql<{
          readonly updated_at: string;
        }>`SELECT updated_at FROM orchestration_v2_projection_threads WHERE thread_id = ${recent!}`;
        assert.equal(recentRow?.updated_at, DateTime.formatIso(before));
        const [candQuery, candParams] = statements.find(([s]) =>
          s.includes("$.delegatedCompletion.delivery"),
        )!;
        yield* assertPlanMatches(
          candQuery,
          [
            "USING INDEX orchestration_v2_projection_runs_delegated_delivery_idx",
            /USING INDEX orchestration_v2_projection_runs_last_executed_idx \(thread_id=\? AND <expr>=\? AND completed_at>\?\)/,
          ],
          { params: candParams },
        );
      }),
  );

  it.effect(
    "getThreadRecords filters a message's current run and first user_message item through the message index",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("t:srf");
        const [run1, run2] = [RunId.make("r:srf:1"), RunId.make("r:srf:2")];
        const [msg1, msg2] = [MessageId.make("m:srf:1"), MessageId.make("m:srf:2")];

        yield* putThread(threadId);
        for (const [ordinal, runId, messageId] of [
          [1, run1, msg1],
          [2, run2, msg2],
        ] as const) {
          yield* putRun(threadId, runId, { ordinal, userMessageId: messageId });
          yield* putMessage(threadId, messageId, { runId, text: `Message ${ordinal}` });
        }
        const firstMsg2ItemId = TurnItemId.make("i:srf:m2a");
        for (const [id, messageId, ordinal] of [
          ["i:srf:m1", msg1, 1],
          [firstMsg2ItemId, msg2, 2],
          ["i:srf:m2b", msg2, 3],
        ] as const) {
          yield* putUserItem(threadId, id, messageId, "prompt", {
            runId: messageId === msg1 ? run1 : run2,
            ordinal,
          });
        }

        const [idlePt, pendingPt, ownerIdlePt, ownerPendingPt, subIdlePt, subPendingPt] = [
          "idle",
          "pend",
          "own-idle",
          "own-pend",
          "sub-idle",
          "sub-pend",
        ].map((s) => ProviderThreadId.make(`pt:srf:${s}`));
        const ownerNodeId = NodeId.make("n:srf:own");
        const childThreadId = ThreadId.make("t:srf:child");

        yield* putNode(threadId, ownerNodeId, { runId: run2, kind: "subagent" });
        for (const [subId, providerThreadId] of [
          ["n:srf:sub-idle", subIdlePt!],
          ["n:srf:sub", subPendingPt!],
        ] as const) {
          yield* putSubagent(threadId, subId, {
            runId: run2,
            parentNodeId: ownerNodeId,
            origin: "provider_native",
            providerThreadId,
            childThreadId,
            completionDelivery: { state: "delivered", observedByRunId: run2 },
          });
        }
        for (const [id, appThreadId, ptOwner, taskId] of [
          [idlePt!, threadId, null, null],
          [pendingPt!, threadId, null, "bg-1"],
          [ownerIdlePt!, childThreadId, ownerNodeId, null],
          [ownerPendingPt!, childThreadId, ownerNodeId, "bg-2"],
          [subIdlePt!, childThreadId, null, null],
          [subPendingPt!, childThreadId, null, "bg-3"],
        ] as const) {
          yield* putProviderThread(appThreadId, id, {
            ownerNodeId: ptOwner,
            status: "idle",
            pendingBackgroundTasks:
              taskId === null ? [] : [{ kind: "command", taskId, runId: run2, awaited: true }],
          });
        }
        yield* sql`ANALYZE`;

        const { value: records, statements } = yield* captureCompiled(
          store.getThreadRecords(threadId, ["runs", "messages", "turnItems", "providerThreads"], {
            messageIds: [msg2],
            runForMessageId: msg2,
            firstUserMessageItemForMessageId: msg2,
            providerThreadsWithPendingBackgroundTasksOnly: true,
          }),
        );
        assert.deepEqual(idsOf(records.runs), [run2]);
        assert.deepEqual(idsOf(records.messages), [msg2]);
        assert.deepEqual(idsOf(records.turnItems), [firstMsg2ItemId]);
        assert.deepEqual(idsOf(records.providerThreads), [
          ownerPendingPt!,
          pendingPt!,
          subPendingPt!,
        ]);

        for (const [filter, expected] of [
          [{ firstUserMessageItemForMessageId: msg2, turnItemStatuses: ["running"] as const }, []],
          [{ firstUserMessageItemForMessageId: msg2, turnItemRunIds: [run1] }, []],
          [
            {
              firstUserMessageItemForMessageId: msg2,
              turnItemTypes: ["assistant_message"] as const,
            },
            [],
          ],
          [
            {
              firstUserMessageItemForMessageId: msg2,
              turnItemStatuses: ["completed"] as const,
              turnItemRunIds: [run2],
            },
            [firstMsg2ItemId],
          ],
        ] as const) {
          assert.deepEqual(
            idsOf((yield* store.getThreadRecords(threadId, ["turnItems"], filter)).turnItems),
            [...expected],
          );
        }

        const [itemQ, itemP] = statements.find(([s]) =>
          s.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
        )!;
        yield* assertPlanMatches(
          itemQ,
          [
            /USING INDEX orchestration_v2_projection_turn_items_message_ordinal_idx \(thread_id=\? AND <expr>=\?\)/,
          ],
          { params: itemP },
        );
        const [ptQ, ptP] = statements.find(([s]) =>
          s.includes("orchestration_v2_projection_provider_threads"),
        )!;
        yield* assertPlanMatches(
          ptQ,
          [
            /USING INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx \(thread_id=\?\)/,
            /USING INDEX orchestration_v2_projection_provider_threads_owner_idx/,
            /SEARCH pt USING INTEGER PRIMARY KEY \(rowid=\?\)/,
          ],
          { params: ptP, forbid: [/\bSCAN (?:orchestration_v2_projection_provider_threads|pt)\b/] },
        );
      }),
  );

  it.effect(
    "prunes off-window running messages via indexed lookups while retaining pending-task, checkpoint, handoff, and delegated references",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const rid = (s: string) => RunId.make(`run:prune:${s}`);
        const mid = (s: string) => MessageId.make(`msg:prune:${s}`);
        const [bgRun, wakeRun, cpRun, activeRun, queuedRun] = [
          "bg-task",
          "delivered-wake",
          "checkpoint",
          "active",
          "queued-wake",
        ].map(rid);
        const bgCmdId = TurnItemId.make("item:prune:bg-cmd");

        const { threadId } = yield* inTx(
          Effect.gen(function* () {
            const base = yield* seedClaudePruneBase({
              prefix: "prune-off-window-messages",
              bgRun: bgRun!,
              activeRun: activeRun!,
              lastRunOrdinal: 3,
              bgTaskId: "bg_task_1",
              offCount: 100,
              offPad: 3,
              offStartSec: 20,
              tailCount: 8,
              tailStartOrd: 201,
              tailStartSec: 140,
            });
            const { threadId, ptId, ts, run, msg, seedOffAndTail } = base;
            for (const [id, ordinal, userKey, sec, extra] of [
              [bgRun!, 1, "bg-user", 1, {}],
              [wakeRun!, 2, "delivered-wake", 2, {}],
              [cpRun!, 3, "cp-user", 3, {}],
              [
                activeRun!,
                4,
                "active-user",
                4,
                {
                  status: "running" as const,
                  delegatedCompletion: {
                    disposition: "open" as const,
                    nextGeneration: 2,
                    delivery: {
                      generation: 1,
                      messageId: mid("delivery"),
                      taskIds: [NodeId.make("task:prune:1")],
                    },
                  },
                },
              ],
              [queuedRun!, 5, "queued-wake", 11, { status: "queued" as const }],
            ] as const) {
              yield* run(id, ordinal, mid(userKey), sec, extra);
            }
            const scopeId = CheckpointScopeId.make("scope:prune:1");
            const cpNode = NodeId.make("node:prune:cp");
            yield* putCheckpointScope(threadId, scopeId, {
              runId: cpRun!,
              nodeId: cpNode,
              at: ts(2),
            });
            yield* putCheckpoint(threadId, scopeId, "cp:prune:1", {
              runId: cpRun!,
              nodeId: cpNode,
              appRunOrdinal: 2,
              ref: CheckpointRef.make("refs/t3/checkpoints/prune-1"),
              at: ts(2),
            });
            yield* putContextHandoff(threadId, ptId, "handoff:prune:1", {
              targetRunId: activeRun!,
              coveredRunOrdinals: { from: 1, to: 2 },
              summaryMessageId: mid("handoff-summary"),
              createdByProviderInstanceId: claudeInstance,
              at: ts(3),
            });

            for (const [k, role, runId, sec, dc] of [
              ["bg-user", "user", bgRun!, 1],
              ["bg-asst-old", "assistant", bgRun!, 2],
              ["bg-asst-latest", "assistant", bgRun!, 3],
              [
                "delivered-wake",
                "user",
                wakeRun!,
                3,
                {
                  parentRunId: bgRun!,
                  generation: 1,
                  taskIds: [NodeId.make("task:prune:delivered")],
                },
              ],
              ["cp-user", "user", cpRun!, 4],
              ["cp-asst-latest", "assistant", cpRun!, 5],
              ["handoff-summary", "assistant", null, 6],
              ["active-user", "user", activeRun!, 7],
              ["delivery", "user", null, 8],
              [
                "active-wake",
                "user",
                activeRun!,
                9,
                { parentRunId: activeRun!, generation: 1, taskIds: [NodeId.make("task:prune:2")] },
              ],
              ["steer-user", "user", activeRun!, 10],
              [
                "queued-wake",
                "user",
                queuedRun!,
                11,
                {
                  parentRunId: activeRun!,
                  generation: 2,
                  taskIds: [NodeId.make("task:prune:queued")],
                },
              ],
            ] as const) {
              yield* msg(mid(k), role, runId, sec, dc ? { delegatedCompletion: dc } : {});
            }
            yield* putCommandItem(threadId, bgCmdId, {
              runId: bgRun!,
              providerThreadId: ptId,
              nativeItemRef: { driver: claudeDriver, nativeId: "bg_task_1", strength: "strong" },
              title: "tail -f server.log",
              input: "tail -f server.log",
              exitCode: 0,
              at: ts(2),
            });
            yield* seedOffAndTail(mid);
            yield* msg(mid("streaming"), "assistant", activeRun!, 130, { streaming: true });
            yield* msg(mid("visible-assistant"), "assistant", activeRun!, 131);
            yield* putAssistantItem(
              threadId,
              "item:prune:visible",
              mid("visible-assistant"),
              "Visible reply",
              { runId: activeRun!, providerThreadId: ptId, ordinal: 200, at: ts(131) },
            );
            return base;
          }),
        );

        assert.isAbove(
          (yield* store.getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          })).projection.messages.length,
          100,
        );
        const { value: pruned, statements } = yield* traced(
          store.getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            pruneOffWindowMessages: true,
          }),
        );
        const msgIds = (p: typeof pruned.projection) => new Set(idsOf(p.messages));
        assertIdSet(msgIds(pruned.projection), {
          lacks: ["off-000", "off-020", "bg-asst-old", "delivered-wake"].map(mid),
          has: [
            "bg-user",
            "bg-asst-latest",
            "cp-user",
            "cp-asst-latest",
            "handoff-summary",
            "active-user",
            "delivery",
            "active-wake",
            "queued-wake",
            "steer-user",
            "streaming",
            "visible-assistant",
          ].map(mid),
        });
        yield* assertPrunedMessagesQueryPlan(statements);

        const bounded = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          pruneOffWindowMessages: true,
        });
        assertIdSet(msgIds(bounded.projection), {
          lacks: [mid("delivered-wake")],
          has: [mid("delivery"), mid("active-wake"), mid("queued-wake")],
        });
        const tight = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
          pruneOffWindowMessages: true,
        });
        assert.isFalse(
          tight.projection.turnItems.some(
            (i) => "messageId" in i && i.messageId === mid("visible-assistant"),
          ),
        );
        assertIdSet(msgIds(tight.projection), {
          has: [mid("visible-assistant"), mid("streaming")],
        });

        assert.isNotNull(bounded.historyCursor);
        const page = yield* store.getThreadHistoryPage(threadId, bounded.historyCursor!, bgCmdId);
        assert.deepEqual(page.items.find((r) => r.sourceItemId === bgCmdId)?.item.nativeItemRef, {
          driver: claudeDriver,
          nativeId: "bg_task_1",
          strength: "strong",
        });
      }),
  );

  it.effect(
    "opens pruned bounded snapshot with 520 queued runs without hitting SQLite's compound-SELECT limit",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const mid = (s: string) => MessageId.make(`msg:queued-limit:${s}`);
        const bgRun = RunId.make("run:queued-limit:bg");
        const activeRun = RunId.make("run:queued-limit:active");
        const queuedCount = 520;
        const queuedUserIds: MessageId[] = [];

        const { threadId } = yield* inTx(
          Effect.gen(function* () {
            const base = yield* seedClaudePruneBase({
              prefix: "prune-520-queued-runs",
              bgRun,
              activeRun,
              lastRunOrdinal: queuedCount + 2,
              bgTaskId: "bg_task_tie",
              offCount: 15,
              offPad: 2,
              offStartSec: 10,
              tailCount: 12,
              tailStartOrd: 40,
              tailStartSec: 40,
            });
            const { ts, run, msg, seedOffAndTail } = base;
            yield* run(bgRun, 1, mid("bg-user"), 1, { completedAt: ts(2) });
            yield* msg(mid("bg-user"), "user", bgRun, 1);
            yield* msg(mid("bg-asst-a"), "assistant", bgRun, 2);
            yield* msg(mid("bg-asst-z"), "assistant", bgRun, 2);
            yield* run(activeRun, 2, mid("active-user"), 3, { status: "running" });
            yield* msg(mid("active-user"), "user", activeRun, 3);
            yield* seedOffAndTail(mid);
            yield* msg(mid("active-streaming"), "assistant", activeRun, 60, { streaming: true });
            for (let i = 0; i < queuedCount; i += 1) {
              const s = String(i).padStart(3, "0");
              const runId = RunId.make(`r:ql:q-${s}`);
              const u = mid(`q-user-${s}`);
              queuedUserIds.push(u);
              yield* run(runId, 3 + i, u, 100 + i, { status: "queued" });
              yield* msg(u, "user", runId, 100 + i);
            }
            return base;
          }),
        );

        const { value: pruned, statements } = yield* traced(
          store.getThreadSnapshotWindow(threadId, { rowLimit: 10, pruneOffWindowMessages: true }),
        );
        assertIdSet(new Set(idsOf(pruned.projection.messages)), {
          lacks: [mid("bg-asst-a"), mid("off-00"), mid("off-13")],
          has: [
            mid("bg-user"),
            mid("bg-asst-z"),
            mid("active-user"),
            mid("off-14"),
            mid("active-streaming"),
            ...queuedUserIds,
          ],
        });
        const bounded = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          pruneOffWindowMessages: true,
        });
        assertIdSet(new Set(idsOf(bounded.projection.messages)), {
          lacks: [mid("bg-asst-a"), mid("off-00")],
          has: [
            mid("bg-asst-z"),
            mid("off-14"),
            mid("active-streaming"),
            queuedUserIds[0]!,
            queuedUserIds.at(-1)!,
          ],
        });
        yield* assertPrunedMessagesQueryPlan(statements);
      }),
  );

  it.effect(
    "defers full folded turns under deferWork=turn and restores items, messages, and subagents on view=work",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("t:dv2");
        const scopeId = CheckpointScopeId.make("s:dv2");
        yield* putThread(threadId);
        const tb = makeTurnBuilder(threadId);

        const writeLongRun = Effect.fn("test.writeDeferV2LongRun")(function* (
          runIndex: number,
          liveSubagent = false,
        ) {
          const [sub1, sub2, wfSub] = ["1", "2", "wf"].map((s) =>
            NodeId.make(`sub:dv2:${runIndex}:${s}`),
          );
          const cpId = CheckpointId.make(`cp:dv2:${runIndex}`);
          return yield* inTx(
            Effect.gen(function* () {
              const { runId, nodeId, promptId } = yield* tb.run(`dv2:${runIndex}`, runIndex, {
                checkpointId: cpId,
              });
              yield* tb.user(`Run ${runIndex} request`, { messageId: promptId });
              yield* tb.work(80);
              const mid1 = yield* tb.asst("Inspecting files...");
              const [subItem1] = yield* tb.sub(sub1!);
              if (runIndex === 1)
                yield* putCheckpointScope(threadId, scopeId, {
                  runId,
                  nodeId,
                  cwd: "/workspace/defer-work-v2",
                });
              const files = [
                { path: "src/app.ts", kind: "modified" as const, additions: 5, deletions: 2 },
              ];
              yield* putCheckpoint(threadId, scopeId, cpId, {
                runId,
                nodeId,
                ordinalWithinScope: runIndex,
                appRunOrdinal: runIndex,
                ref: CheckpointRef.make(`refs/t3/dv2/${runIndex}`),
                files,
              });
              const cpItemId = TurnItemId.make(`i:dv2:${runIndex}:cp:${tb.nextOrd()}`);
              yield* putTurnItem({
                ...makeItemBase(threadId, cpItemId, {
                  runId,
                  nodeId,
                  ordinal: tb.ord(),
                  title: "Checkpoint",
                }),
                type: "checkpoint",
                checkpointId: cpId,
                scopeId,
                files,
              });
              const mid2 = yield* tb.asst("Updating tests...");
              const [subItem2] = yield* tb.sub(
                sub2!,
                liveSubagent ? { status: "idle" } : { remoteChild: true },
              );
              const [wfItem] = yield* tb.sub(wfSub!, { workflow: true });
              yield* tb.work(80);
              const preSteer = yield* tb.asst(
                "Completed the first pass across server and client-runtime projections, and verified that all existing wire invariants remain intact before handling follow-ups.",
              );
              yield* tb.user("Also check the follow-up case", { inputIntent: "steer" });
              const final = yield* tb.asst(
                "Finished the follow-up pass as well and verified that every snapshot, history page, and expansion restores full fidelity.",
              );
              return {
                runId,
                mid1,
                mid2,
                preSteer,
                final,
                sub1: sub1!,
                sub2: sub2!,
                wfSub: wfSub!,
                subItem1: subItem1!,
                subItem2: subItem2!,
                wfItem: wfItem!,
                cpId,
                cpItemId,
              };
            }),
          );
        });

        const run1 = yield* writeLongRun(1);
        const legacy = yield* getTurnWindow(threadId, { deferWork: "work" });
        assertIdSet(idSet(legacy.projection.visibleTurnItems), {
          has: [run1.mid1.itemId, run1.mid2.itemId, run1.subItem1, run1.cpItemId],
        });
        const legacyDw = legacy.projection.visibleTurnItems.find((r) => r.item.deferredWork)?.item
          .deferredWork;
        assert.isDefined(legacyDw);
        assert.isUndefined(legacyDw!.deferredTurn);
        assert.isUndefined(decodeThreadHistoryCursor(legacyDw!.cursor).dt);

        const v2 = yield* getTurnWindow(threadId);
        assertIdSet(idSet(v2.projection.visibleTurnItems), {
          lacks: [run1.mid1.itemId, run1.mid2.itemId, run1.cpItemId],
          has: [run1.subItem1, run1.subItem2, run1.wfItem, run1.preSteer.itemId, run1.final.itemId],
        });
        assertIdSet(new Set(idsOf(v2.projection.messages)), {
          lacks: [run1.mid1.messageId, run1.mid2.messageId],
          has: [run1.preSteer.messageId, run1.final.messageId],
        });
        assert.deepEqual(
          new Set(idsOf(v2.projection.subagents)),
          new Set([run1.sub1, run1.sub2, run1.wfSub]),
        );
        assert.include(idsOf(v2.projection.checkpoints), run1.cpId);
        const v2Dw = v2.projection.visibleTurnItems.find((r) => r.item.deferredWork)!.item
          .deferredWork!;
        assert.isTrue(v2Dw.deferredTurn);
        assert.isTrue(decodeThreadHistoryCursor(v2Dw.cursor).dt);

        // Follow-up run makes run1 older; non-workflow subagents defer while workflow stays inline.
        const f = yield* tb.run("dv2:followup", 2);
        yield* tb.prompt("Follow-up turn");
        yield* putSubagentItem(threadId, `i:dv2:f:s:${tb.nextOrd()}`, run1.sub1, {
          runId: f.runId,
          nodeId: f.nodeId,
          ordinal: tb.ord(),
          title: `Resumed ${run1.sub1}`,
          prompt: "Continue module review",
          result: "Updated",
        });
        yield* putAssistantItem(
          threadId,
          `i:dv2:f:r:${tb.nextOrd()}`,
          "m:dv2:f:reply",
          "Follow-up done.",
          { runId: f.runId, nodeId: f.nodeId, ordinal: tb.ord() },
        );

        const afterFollowup = yield* getTurnWindow(threadId);
        assertIdSet(idSet(afterFollowup.projection.visibleTurnItems), {
          lacks: [run1.subItem1, run1.subItem2],
          has: [run1.wfItem],
        });
        assertIdSet(new Set(idsOf(afterFollowup.projection.subagents)), {
          has: [run1.sub1, run1.sub2, run1.wfSub],
        });
        assert.isDefined(
          afterFollowup.projection.subagents.find((s) => s.id === run1.sub2)?.remoteChild,
        );

        const afterAnchor = afterFollowup.projection.visibleTurnItems.find(
          (r) => r.item.runId === run1.runId && r.item.deferredWork,
        )!;
        assert.isTrue(decodeThreadHistoryCursor(afterAnchor.item.deferredWork!.cursor).ds);
        const restored = yield* drainWorkPages(threadId, afterAnchor, {
          assertDeferredTurn: true,
          assertDs: true,
        });
        assert.isAbove(restored.pages, 1);
        assert.equal(restored.itemIds.size, afterAnchor.item.deferredWork!.itemCount);
        assertIdSet(restored.itemIds, {
          has: [run1.mid1.itemId, run1.mid2.itemId, run1.subItem1, run1.subItem2, run1.cpItemId],
          lacks: [run1.wfItem, run1.preSteer.itemId, run1.final.itemId],
        });
        assertIdSet(restored.messageIds, {
          has: [run1.mid1.messageId, run1.mid2.messageId],
          lacks: [run1.preSteer.messageId, run1.final.messageId],
        });
        assertIdSet(restored.subagentIds, { has: [run1.sub1, run1.sub2], lacks: [run1.wfSub] });

        // Undoing the subsequent run still honors previously issued cursor eligibility.
        yield* updRun(f.run, { status: "rolled_back" });
        const afterUndo = yield* drainWorkPages(threadId, afterAnchor, {
          assertDeferredTurn: true,
        });
        assert.equal(afterUndo.itemIds.size, afterAnchor.item.deferredWork!.itemCount);
        assertIdSet(afterUndo.itemIds, { has: [run1.subItem1, run1.subItem2] });

        // Idle/live subagent prevents subagent deferral even after a newer run starts.
        const run3 = yield* writeLongRun(3, true);
        const r4 = yield* tb.run("dv2:after-live", 4);
        yield* tb.prompt("Latest run after live subagent");
        yield* putAssistantItem(
          threadId,
          `i:dv2:al:r:${tb.nextOrd()}`,
          "m:dv2:al:reply",
          "Acknowledged.",
          { runId: r4.runId, nodeId: r4.nodeId, ordinal: tb.ord() },
        );
        const withLive = yield* getTurnWindow(threadId);
        assertIdSet(idSet(withLive.projection.visibleTurnItems), {
          has: [run3.subItem1, run3.subItem2],
          lacks: [run3.mid1.itemId],
        });
        assertIdSet(new Set(idsOf(withLive.projection.subagents)), { has: [run3.sub1, run3.sub2] });

        const run3First = withLive.projection.visibleTurnItems.find(
          (r) => r.item.runId === run3.runId,
        )!;
        const olderPage = yield* store.getThreadHistoryPage(
          threadId,
          cursorOf(threadId, run3First.sourceItemId, run3First.position, {
            snapshotSequence: withLive.snapshotSequence,
            ordinal: run3First.item.ordinal,
          }),
          undefined,
          false,
          "deferred-turns",
        );
        assertIdSet(idSet(olderPage.items), {
          lacks: [run1.mid1.itemId, run1.subItem1, run1.cpItemId],
          has: [run1.wfItem, run1.preSteer.itemId, run1.final.itemId],
        });
        const olderDw = olderPage.items.find((r) => r.item.deferredWork)!.item.deferredWork!;
        assert.isTrue(olderDw.deferredTurn);
        assert.isTrue(decodeThreadHistoryCursor(olderDw.cursor).dt);
      }),
  );

  it.effect("expands a fork's inherited turn fold after the source undoes that run", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const later = DateTime.makeUnsafe("2026-09-29T13:00:00.000Z");
      const sourceId = ThreadId.make("t:fork-undo-dt:src");
      const forkId = ThreadId.make("t:fork-undo-dt:fork");
      const tb = makeTurnBuilder(sourceId);

      const { run, midItem, finalItem } = yield* inTx(
        Effect.gen(function* () {
          yield* putThread(sourceId);
          const { run, runId, promptId } = yield* tb.run("fork-undo-dt:1", 1);
          yield* tb.user("Inspect the module", { messageId: promptId });
          yield* tb.work(80);
          const midItem = (yield* tb.asst("Inspecting files...")).itemId;
          yield* tb.work(80);
          const finalItem = (yield* tb.asst("Finished the inspection and every check passed."))
            .itemId;
          yield* putFork(forkId, sourceId, runId);
          return { run, midItem, finalItem };
        }),
      );

      const win = yield* getTurnWindow(forkId, {
        rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      });
      const anchor = win.projection.visibleTurnItems.find(
        (r) => r.item.deferredWork?.deferredTurn === true,
      )!;
      assert.isDefined(anchor);
      assert.equal(anchor.visibility, "inherited");
      const dw = anchor.item.deferredWork!;
      assert.isTrue(decodeThreadHistoryCursor(dw.cursor).dt);

      yield* updRun(run, { status: "rolled_back", completedAt: later }, later);
      const afterUndo = yield* getTurnWindow(forkId, {
        rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        deferWork: "work",
      });
      assert.isTrue(
        afterUndo.projection.visibleTurnItems.some(
          (r) => String(r.sourceItemId) === String(finalItem),
        ),
      );

      const { itemIds: restored } = yield* drainWorkPages(forkId, anchor, {
        assertDeferredTurn: true,
      });
      assert.equal(restored.size, dw.itemCount);
      assertIdSet(restored, { has: [midItem], lacks: [finalItem] });

      const causeTags = (err: unknown): ReadonlyArray<unknown> =>
        err instanceof Error ? [Reflect.get(err, "_tag"), ...causeTags(err.cause)] : [];
      const tampered = yield* Effect.flip(
        store.getThreadHistoryPage(forkId, dw.cursor, String(midItem), false, "work"),
      );
      assert.include(causeTags(tampered), "InvalidThreadHistoryCursorError");
    }),
  );

  it.effect(
    "preserves turn deferral invariants across >500-reply turns, anchored snapshots, backing attachments, detached reads, and backing message budgets",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;

        // 1. >500 foldable intermediate replies + backing attachments + delivery="async".
        const longThread = ThreadId.make("t:dinv:long");
        const longSeed = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(longThread);
            const tb = makeTurnBuilder(longThread);
            yield* tb.run("dinv:long", 1);
            yield* tb.prompt("Do 520 steps");
            const anchorOrd = yield* tb.work(10);
            const attached = yield* tb.asst("Attached generated image.", {
              attachments: [
                {
                  type: "image",
                  id: "att-backing-1",
                  name: "chart.png",
                  mimeType: "image/png",
                  sizeBytes: 128,
                },
              ],
            });
            const asyncReply = yield* tb.asst("Mid-turn async ping.", { delivery: "async" });
            let firstFolded: TurnItemId | null = null;
            for (let i = 0; i < 520; i += 1) {
              const r = yield* tb.asst(`Intermediate reply ${i}`);
              if (firstFolded === null) firstFolded = r.itemId;
            }
            const finalReply = yield* tb.asst("Completed all 520 steps cleanly.");
            return { anchorOrd, attached, asyncReply, firstFolded: firstFolded!, finalReply };
          }),
        );
        const longSnap = yield* getTurnWindow(longThread);
        assertIdSet(idSet(longSnap.projection.visibleTurnItems), {
          has: [
            `item:${longThread}:u:1`,
            `item:${longThread}:cmd:${longSeed.anchorOrd}`,
            longSeed.attached.itemId,
            longSeed.asyncReply.itemId,
            longSeed.finalReply.itemId,
          ],
          lacks: [longSeed.firstFolded],
        });
        assert.isTrue(
          longSnap.projection.visibleTurnItems.find((r) => r.item.deferredWork)?.item.deferredWork
            ?.deferredTurn,
        );

        // 2. Anchored snapshot classifies against full-run metadata while keeping its row cutoff.
        const anchorThread = ThreadId.make("t:dinv:anchor");
        const { substantiveAnswer, watchItem, thinSignoff } = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(anchorThread);
            const tb = makeTurnBuilder(anchorThread);
            yield* tb.run("dinv:anchor", 1);
            yield* tb.prompt("Review PR");
            yield* tb.work(160);
            const substantiveAnswer = yield* tb.asst(
              "Closed #25391, #24213, and #16016 as fixed, verified all contract schemas and client caches, updated the retry loop, and pushed the rebased branch cleanly after running every targeted test suite.",
            );
            const watchItem = yield* tb.tool("mcp__t3-code__watch_pull_request");
            const thinSignoff = yield* tb.asst("Watching PR now.");
            return { substantiveAnswer, watchItem, thinSignoff };
          }),
        );
        assertIdSet(
          idSet(
            (yield* getTurnWindow(anchorThread, { anchorItemId: watchItem.id })).projection
              .visibleTurnItems,
          ),
          {
            has: [substantiveAnswer.itemId],
            lacks: [thinSignoff.itemId],
          },
        );

        // 3. Detached turn-mode read into a large reply-only completed run stays bounded.
        const detachedThread = ThreadId.make("t:dinv:detached");
        const { targetId, lastId, lastOrd } = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(detachedThread);
            const tb = makeTurnBuilder(detachedThread);
            yield* tb.run("dinv:detached", 1);
            yield* tb.prompt("Reply-only stream");
            let targetId: TurnItemId | null = null;
            let lastId: TurnItemId | null = null;
            for (let i = 0; i < 2_000; i += 1) {
              const r = yield* tb.asst(`Note ${i}`);
              if (i === 700) targetId = r.itemId;
              lastId = r.itemId;
            }
            return { targetId: targetId!, lastId: lastId!, lastOrd: tb.ord() };
          }),
        );
        const { value: detachedPage, statements: detachedStmts } = yield* traced(
          store.getThreadHistoryPage(
            detachedThread,
            cursorOf(detachedThread, lastId, 2_000, { ordinal: lastOrd }),
            String(targetId),
            false,
            "detached-turns",
          ),
        );
        assert.isTrue(detachedPage.detached);
        assertIdSet(idSet(detachedPage.items), {
          has: [targetId],
          lacks: [`item:${detachedThread}:u:1`],
        });
        assert.isEmpty(
          detachedStmts.filter((s) => /AND item\.ordinal >= \? AND item\.ordinal < \?/.test(s)),
        );

        // 4. view=work expansion with dt=true includes backing messages[] bytes in the byte budget.
        const budgetThread = ThreadId.make("t:dinv:budget");
        const bigReplies = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(budgetThread);
            const tb = makeTurnBuilder(budgetThread);
            yield* tb.run("dinv:budget", 1);
            yield* tb.prompt("Big replies");
            yield* tb.work(155);
            const body = "x".repeat(400_000);
            const replies = yield* Effect.forEach([0, 1, 2, 3], (i) => tb.asst(`${i}:${body}`));
            yield* tb.work(1);
            yield* tb.asst("Budget run finished.");
            return replies;
          }),
        );
        const budgetAnchor = (yield* getTurnWindow(budgetThread)).projection.visibleTurnItems.find(
          (r) => r.item.deferredWork,
        )!;
        const firstWorkPage = yield* workPage(budgetThread, budgetAnchor);
        assert.isNotNull(firstWorkPage.nextCursor);
        assert.isTrue(decodeThreadHistoryCursor(firstWorkPage.nextCursor!).dt);
        const firstPageBigCount = (firstWorkPage.messages ?? []).filter((m) =>
          bigReplies.some((r) => r.messageId === m.id),
        ).length;
        assert.isAbove(firstPageBigCount, 0);
        assert.isBelow(firstPageBigCount, bigReplies.length);
        const { messageIds: restoredBigMsgIds } = yield* drainWorkPages(
          budgetThread,
          budgetAnchor,
          { assertByteBudget: true, firstPage: firstWorkPage },
        );
        assertIdSet(restoredBigMsgIds, { has: bigReplies.map((r) => r.messageId) });

        // 5. view=work expansion with dt=true counts backing subagents[] bytes once per distinct subagent.
        const subThread = ThreadId.make("t:dinv:sub");
        const { runSub1, bigSubIds, bigSubItemIds } = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(subThread);
            const tb = makeTurnBuilder(subThread);
            const r1 = yield* tb.run("dinv:sub:1", 1);
            yield* tb.prompt("Run heavy subagents");
            yield* tb.work(155);
            const largePrompt = "s".repeat(650_000);
            const bigSubIds: NodeId[] = [];
            const bigSubItemIds: TurnItemId[] = [];
            for (let i = 0; i < 4; i += 1) {
              const subId = NodeId.make(`sub:dinv:${i}`);
              bigSubIds.push(subId);
              bigSubItemIds.push(
                ...(yield* tb.sub(subId, {
                  prompt: `${i}:${largePrompt}`,
                  title: `Heavy subagent ${i}`,
                  repeats: i === 3 ? 2 : 1,
                })),
              );
            }
            yield* tb.work(1);
            yield* tb.asst("Subagents finished.");
            yield* tb.run("dinv:sub:2", 2);
            yield* tb.prompt("Next");
            yield* tb.asst("Ok.");
            return { runSub1: r1.runId, bigSubIds, bigSubItemIds };
          }),
        );
        const subAnchor = (yield* getTurnWindow(subThread)).projection.visibleTurnItems.find(
          (r) => r.item.runId === runSub1 && r.item.deferredWork,
        )!;
        assert.isTrue(subAnchor.item.deferredWork!.deferredTurn);
        const firstSubPage = yield* workPage(subThread, subAnchor);
        assert.isNotNull(firstSubPage.nextCursor);
        assert.isTrue(decodeThreadHistoryCursor(firstSubPage.nextCursor!).dt);
        assert.lengthOf(firstSubPage.subagents ?? [], 3);
        const { itemIds: restoredSubItems, subagentIds: restoredBigSubs } = yield* drainWorkPages(
          subThread,
          subAnchor,
          { assertByteBudget: true, firstPage: firstSubPage },
        );
        assert.equal(restoredSubItems.size, subAnchor.item.deferredWork!.itemCount);
        assertIdSet(restoredSubItems, { has: bigSubItemIds });
        assertIdSet(restoredBigSubs, { has: bigSubIds });

        // 6. Non-detached jump never extracts assistant text in the full index and scopes turn-fold metadata.
        const idxThread = ThreadId.make("t:dinv:idx");
        const idx = yield* inTx(
          Effect.gen(function* () {
            yield* putThread(idxThread);
            const tb = makeTurnBuilder(idxThread);
            const old = yield* tb.run("dinv:idx:old", 1);
            yield* tb.prompt("Old run");
            yield* tb.work(10);
            yield* tb.asst(`Old huge: ${"z".repeat(120_000)}`);
            yield* tb.asst("Old done.");

            const sel = yield* tb.run("dinv:idx:sel", 2);
            yield* tb.prompt("Selected run");
            const selAnchorOrd = yield* tb.work(10);
            const selInter = yield* tb.asst("Checking diff...");
            const selSubst = yield* tb.asst(
              `Completed the full review across every contract, store query, and client merge path, verified all wire bounds, and confirmed no duplicate rows remain across pages. ${"Detailed verification notes. ".repeat(15)}`,
            );
            yield* tb.tool("mcp__t3-code__watch_pull_request");
            const selSign = yield* tb.asst("Watching PR.");

            yield* tb.run("dinv:idx:reply-only", 3);
            yield* tb.prompt("Quick question");
            const replyOnlyAns = yield* tb.asst("Quick answer.");

            yield* tb.run("dinv:idx:tail", 4);
            yield* tb.prompt("Tail");
            const tailPromptOrd = tb.ord();
            yield* tb.asst("Tail reply.");
            return {
              runOld: old.runId,
              runSel: sel.runId,
              promptSel: sel.promptId,
              selAnchorOrd,
              selInter,
              selSubst,
              selSign,
              replyOnlyAns,
              tailPromptOrd,
            };
          }),
        );

        const tailCursor = cursorOf(
          idxThread,
          `item:${idxThread}:u:${idx.tailPromptOrd}`,
          idx.tailPromptOrd - 1,
          { ordinal: idx.tailPromptOrd },
        );
        const { value: noFoldJump, statements: noFoldStmts } = yield* traced(
          store.getThreadHistoryPage(
            idxThread,
            tailCursor,
            String(idx.replyOnlyAns.messageId),
            false,
            "deferred-turns",
          ),
        );
        assert.isTrue(noFoldJump.items.some((r) => r.sourceItemId === idx.replyOnlyAns.itemId));
        assert.isEmpty(noFoldStmts.filter((s) => /json_extract\([^)]*'\$\.text'/.test(s)));

        const { value: foldJump, statements: foldCompiled } = yield* captureCompiled(
          store.getThreadHistoryPage(
            idxThread,
            tailCursor,
            String(idx.promptSel),
            false,
            "deferred-turns",
          ),
        );
        assertIdSet(idSet(foldJump.items), {
          has: [idx.selSubst.itemId, idx.selSign.itemId],
          lacks: [idx.selInter.itemId],
        });
        assert.isFalse(foldJump.items.some((r) => r.item.runId === idx.runOld));
        const selAnchor = foldJump.items.find(
          (r) => r.sourceItemId === `item:${idxThread}:cmd:${idx.selAnchorOrd}`,
        )!;
        assert.isTrue(selAnchor.item.deferredWork!.deferredTurn);
        assert.isEmpty(
          foldCompiled.filter(
            ([q]) =>
              q.includes("FROM orchestration_v2_projection_turn_items AS item") &&
              !q.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
          ),
        );
        const turnMetaQueries = foldCompiled.filter(([q]) =>
          q.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
        );
        assert.lengthOf(turnMetaQueries, 1);
        const [turnMetaSql, turnMetaParams] = turnMetaQueries[0]!;
        const wantedIdx = turnMetaSql.indexOf("FROM json_each(?) AS wanted");
        assert.isAtLeast(wantedIdx, 0);
        const wantedParam = turnMetaParams[turnMetaSql.slice(0, wantedIdx).split("?").length - 1];
        if (typeof wantedParam !== "string")
          assert.fail(`Expected JSON string for wanted runs param, got ${typeof wantedParam}`);
        assert.deepEqual(JSON.parse(wantedParam), [
          { threadId: String(idxThread), id: String(idx.runSel) },
        ]);

        assertIdSet(idSet((yield* workPage(idxThread, selAnchor)).items), {
          has: [idx.selInter.itemId],
          lacks: [idx.selSubst.itemId, idx.selSign.itemId],
        });
      }),
  );
});
