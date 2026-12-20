import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeThreadWatchReducer, resumingThreadStream } from "./threadWatch.ts";

const threadId = ThreadId.make("thread-watch-1");
const projectId = ProjectId.make("project-watch-1");
const providerInstanceId = ProviderInstanceId.make("codex");
const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-01-01T00:00:01.000Z");
const t2 = DateTime.makeUnsafe("2026-01-01T00:00:02.000Z");
const t3 = DateTime.makeUnsafe("2026-01-01T00:00:03.000Z");
const t4 = DateTime.makeUnsafe("2026-01-01T00:00:04.000Z");

const makeThread = (id: ThreadId = threadId): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId,
  title: "Watch test thread",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: t0,
  updatedAt: t0,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});

const makeRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make("run-1"),
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make("msg-user-1"),
  rootNodeId: NodeId.make("node-1"),
  activeAttemptId: null,
  status: "starting",
  queuePosition: null,
  requestedAt: t0,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> = {},
): OrchestrationV2ExecutionNode => ({
  id: NodeId.make("node-1"),
  threadId,
  runId: RunId.make("run-1"),
  parentNodeId: null,
  rootNodeId: NodeId.make("node-1"),
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: t0,
  completedAt: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  id: MessageId.make("msg-1"),
  threadId,
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("node-1"),
  role: "assistant",
  text: "Done.",
  attachments: [],
  streaming: false,
  createdAt: t1,
  updatedAt: t1,
  ...overrides,
});

const makeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make("req-1"),
  nodeId: NodeId.make("node-1"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "message" },
  createdAt: t1,
  resolvedAt: null,
  ...overrides,
});

const makeProjection = (
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => ({
  thread: makeThread(),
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
  updatedAt: t0,
  ...overrides,
});

const makeSnapshotItem = (
  snapshotSequence: number,
  projection: OrchestrationV2ThreadProjection = makeProjection(),
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection,
});

const makeStoredEvent = (
  sequence: number,
  event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
  targetThreadId: ThreadId = threadId,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`evt-${sequence}`),
    threadId: targetThreadId,
    ...event,
  } as OrchestrationV2DomainEvent,
});

const makeStreamEventItem = (
  sequence: number,
  event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
  targetThreadId: ThreadId = threadId,
): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: makeStoredEvent(sequence, event, targetThreadId).event,
});

it("emits run_started, message_added, and run_finished once across a live turn lifecycle", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const completedRun = makeRun({
    id: RunId.make("run-0"),
    ordinal: 1,
    status: "completed",
    startedAt: t0,
    completedAt: t0,
  });
  const priorMessage = makeMessage({
    id: MessageId.make("msg-0"),
    runId: completedRun.id,
    text: "Old",
  });

  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(10, makeProjection({ runs: [completedRun], messages: [priorMessage] })),
    ),
    { events: [], done: false },
  );

  // Overlapping sequence <= snapshotSequence must be ignored.
  const run2 = makeRun({ id: RunId.make("run-2"), ordinal: 2, status: "starting" });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(10, { type: "run.created", occurredAt: t1, payload: run2 })),
    { events: [], done: false },
  );

  assert.deepStrictEqual(
    reduce(makeStreamEventItem(11, { type: "run.created", occurredAt: t1, payload: run2 })),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: run2.id,
          status: "starting",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  // Subsequent active status transitions must not duplicate run_started.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(12, {
        type: "run.updated",
        occurredAt: t1,
        payload: { ...run2, status: "running", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(13, {
        type: "run.updated",
        occurredAt: t1,
        payload: { ...run2, status: "waiting", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(14, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...run2, status: "running", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );

  // Queued runs wait until they actually become active.
  const queuedRun = makeRun({ id: RunId.make("run-queued"), ordinal: 3, status: "queued" });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(15, { type: "run.created", occurredAt: t2, payload: queuedRun })),
    { events: [], done: false },
  );

  // Streaming assistant messages emit only once settled, and ignore subsequent non-streaming updates.
  const msg2 = makeMessage({
    id: MessageId.make("msg-2"),
    runId: run2.id,
    text: "Partial",
    streaming: true,
  });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(16, { type: "message.updated", occurredAt: t2, payload: msg2 })),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(17, {
        type: "message.updated",
        occurredAt: t2,
        payload: { ...msg2, text: "Final reply", streaming: false, updatedAt: t2 },
      }),
    ),
    {
      events: [
        {
          type: "message_added",
          threadId,
          runId: run2.id,
          messageId: msg2.id,
          role: "assistant",
          text: "Final reply",
          occurredAt: DateTime.formatIso(t2),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(18, {
        type: "message.updated",
        occurredAt: t3,
        payload: { ...msg2, text: "Final reply", streaming: false, updatedAt: t3 },
      }),
    ),
    { events: [], done: false },
  );

  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(19, {
        type: "run.output-submitted",
        occurredAt: t3,
        payload: {
          runId: run2.id,
          output: { value: { ok: true }, submittedAt: DateTime.formatIso(t3) },
        },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(20, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...run2, status: "completed", startedAt: t1, completedAt: t3 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: run2.id,
          status: "completed",
          error: null,
          output: { ok: true },
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );

  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(21, {
        type: "thread.deleted",
        occurredAt: t3,
        payload: makeThread(),
      }),
    ),
    { events: [], done: true },
  );
});

it("emits active snapshot state once and skips stale historical interactive cards", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const activeRun = makeRun({ id: RunId.make("run-active"), status: "waiting", startedAt: t1 });
  const node = makeNode({ id: NodeId.make("node-active"), runId: activeRun.id });
  const pendingReq = makeRequest({
    id: RuntimeRequestId.make("req-pending"),
    nodeId: node.id,
    kind: "permission",
    status: "pending",
    createdAt: t1,
  });
  const resolvedReq = makeRequest({
    id: RuntimeRequestId.make("req-resolved"),
    nodeId: node.id,
    kind: "user_input",
    status: "resolved",
    createdAt: t0,
    resolvedAt: t1,
  });
  const activeSecretCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-secret"),
    threadId,
    runId: activeRun.id,
    nodeId: node.id,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: null,
    startedAt: t2,
    completedAt: null,
    updatedAt: t2,
    type: "secret_request",
    label: "API key",
    reason: "Needed for API call",
    secretStatus: "pending",
  };
  const activeLinkCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-link-active"),
    threadId,
    runId: activeRun.id,
    nodeId: node.id,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "waiting",
    title: null,
    startedAt: t3,
    completedAt: null,
    updatedAt: t3,
    type: "link_request",
    reason: "Link workstation",
    linkStatus: "pending",
  };
  const staleLinkCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-link-stale"),
    threadId,
    runId: RunId.make("run-old"),
    nodeId: NodeId.make("node-old"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "waiting",
    title: null,
    startedAt: t0,
    completedAt: null,
    updatedAt: t0,
    type: "link_request",
    reason: "Link VPS",
    linkStatus: "pending",
  };

  const laterUserMsg = makeMessage({
    id: MessageId.make("msg-user-later"),
    runId: activeRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Continue",
    createdAt: t1,
    updatedAt: t1,
  });

  const snap = reduce(
    makeSnapshotItem(
      5,
      makeProjection({
        runs: [activeRun],
        nodes: [node],
        messages: [laterUserMsg],
        runtimeRequests: [resolvedReq, pendingReq],
        turnItems: [staleLinkCard, activeSecretCard, activeLinkCard],
      }),
    ),
  );
  assert.deepStrictEqual(snap, {
    events: [
      {
        type: "run_started",
        threadId,
        runId: activeRun.id,
        status: "waiting",
        providerInstanceId,
        model: "gpt-5.4",
        occurredAt: DateTime.formatIso(t1),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "req-pending",
        kind: "approval",
        requestKind: "permission",
        occurredAt: DateTime.formatIso(t1),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "item-secret",
        kind: "user_input",
        requestKind: "secret_request",
        occurredAt: DateTime.formatIso(t2),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "item-link-active",
        kind: "user_input",
        requestKind: "link_request",
        occurredAt: DateTime.formatIso(t3),
      },
    ],
    done: false,
  });

  // Live re-delivery of the same pending request or resolved card does not duplicate.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "runtime-request.updated",
        occurredAt: t2,
        payload: pendingReq,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(7, {
        type: "turn-item.updated",
        occurredAt: t3,
        payload: activeSecretCard,
      }),
    ),
    { events: [], done: false },
  );

  // Pending link requests stay active after their own run completes until a later turn supersedes them.
  const finishedRun = makeRun({
    id: RunId.make("run-finished"),
    status: "completed",
    requestedAt: t0,
    startedAt: t0,
    completedAt: t1,
  });
  const initialUserMsg = makeMessage({
    id: MessageId.make("msg-user-initial"),
    runId: finishedRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Link my VPS",
    createdAt: t0,
    updatedAt: t0,
  });
  const postRunLinkCard: OrchestrationV2TurnItem = {
    ...activeLinkCard,
    id: TurnItemId.make("item-link-post-run"),
    runId: finishedRun.id,
    startedAt: t1,
    updatedAt: t1,
  };
  assert.deepStrictEqual(
    makeThreadWatchReducer(threadId)(
      makeSnapshotItem(
        8,
        makeProjection({
          runs: [finishedRun],
          messages: [initialUserMsg],
          turnItems: [postRunLinkCard],
        }),
      ),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: finishedRun.id,
          requestId: "item-link-post-run",
          kind: "user_input",
          requestKind: "link_request",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  const laterCompletedRun = makeRun({
    id: RunId.make("run-later"),
    ordinal: 2,
    status: "completed",
    requestedAt: t2,
    startedAt: t2,
    completedAt: t3,
  });
  assert.deepStrictEqual(
    makeThreadWatchReducer(threadId)(
      makeSnapshotItem(
        9,
        makeProjection({
          runs: [finishedRun, laterCompletedRun],
          turnItems: [{ ...staleLinkCard, runId: finishedRun.id }],
        }),
      ),
    ),
    { events: [], done: false },
  );
});

it("handles error attachment, role mapping, node runId lookup, and interactive cards", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const failRun = makeRun({ id: RunId.make("run-fail"), status: "running", startedAt: t1 });
  const dynamicNode = makeNode({ id: NodeId.make("node-dyn"), runId: failRun.id });
  assert.deepStrictEqual(
    reduce(makeSnapshotItem(0, makeProjection({ runs: [failRun] }))).events.map(
      (event) => event.type,
    ),
    ["run_started"],
  );

  assert.deepStrictEqual(
    reduce(makeStreamEventItem(1, { type: "node.updated", occurredAt: t1, payload: dynamicNode })),
    { events: [], done: false },
  );
  // auth_refresh and dynamic_tool_call are ignored; mcp-elicitation maps to user_input.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(2, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({ id: RuntimeRequestId.make("req-auth"), kind: "auth_refresh" }),
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(3, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({ id: RuntimeRequestId.make("req-dyn"), kind: "dynamic_tool_call" }),
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(4, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({
          id: RuntimeRequestId.make("req-mcp"),
          nodeId: dynamicNode.id,
          kind: "mcp-elicitation",
        }),
      }),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: failRun.id,
          requestId: "req-mcp",
          kind: "user_input",
          requestKind: "mcp-elicitation",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  // The root node's failed error item attaches to run_finished; a later subagent error does not.
  const failErrorItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-err"),
    threadId,
    runId: failRun.id,
    nodeId: failRun.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "failed",
    title: "Error",
    startedAt: t2,
    completedAt: t2,
    updatedAt: t2,
    type: "error",
    failure: {
      class: "provider_error",
      message: "Rate limit\nreached",
      code: "429",
      retryable: false,
    },
  };
  const subagentErrorItem: OrchestrationV2TurnItem = {
    ...failErrorItem,
    id: TurnItemId.make("item-err-subagent"),
    nodeId: dynamicNode.id,
    ordinal: 3,
    updatedAt: t3,
    failure: { ...failErrorItem.failure, message: "Subagent failed" },
  };
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(5, {
        type: "turn-item.updated",
        occurredAt: t2,
        payload: failErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "turn-item.updated",
        occurredAt: t2,
        payload: subagentErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(7, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...failRun, status: "failed", completedAt: t2 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: failRun.id,
          status: "failed",
          error: "Rate limit\nreached",
          occurredAt: DateTime.formatIso(t2),
        },
      ],
      done: false,
    },
  );

  // Message role mapping: user, system, idleCompaction -> system, empty skipped, attachment-only kept.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(8, {
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage({ id: MessageId.make("msg-empty"), role: "assistant", text: "" }),
      }),
    ),
    { events: [], done: false },
  );
  const attachmentUserMsg = makeMessage({
    id: MessageId.make("msg-attach"),
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "",
    attachments: [
      { type: "image", id: "att-1", name: "shot.png", mimeType: "image/png", sizeBytes: 12 },
    ],
  });
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(9, {
        type: "message.updated",
        occurredAt: t2,
        payload: attachmentUserMsg,
      }),
    ).events.map((event) => (event.type === "message_added" ? event.role : null)),
    ["user"],
  );
  const idleCompactionMsg = makeMessage({
    id: MessageId.make("msg-compact"),
    createdBy: "agent",
    creationSource: "server",
    role: "user",
    text: "/compact",
    idleCompaction: "beforeCacheExpires",
  });
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(10, {
        type: "message.updated",
        occurredAt: t3,
        payload: idleCompactionMsg,
      }),
    ).events.map((event) => (event.type === "message_added" ? event.role : null)),
    ["system"],
  );

  // A retried run that reuses the same run.id clears prior error/dedup state and emits again.
  const cancelledErrorItem: OrchestrationV2TurnItem = { ...failErrorItem, status: "cancelled" };
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(11, {
        type: "turn-item.updated",
        occurredAt: t3,
        payload: cancelledErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(12, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "preparing", completedAt: null },
      }),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: failRun.id,
          status: "preparing",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(13, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "running", completedAt: null },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(14, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "interrupted", completedAt: t3 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: failRun.id,
          status: "interrupted",
          error: null,
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        15,
        makeProjection({
          runs: [{ ...failRun, status: "preparing", startedAt: t3, completedAt: null }],
          turnItems: [cancelledErrorItem],
        }),
      ),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: failRun.id,
          status: "preparing",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
});

it("finishes announced runs on a resnapshot and asks for background work that needs the user", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const historyRun = makeRun({
    id: RunId.make("run-history"),
    status: "failed",
    startedAt: t0,
    completedAt: t0,
  });
  const activeRun = makeRun({
    id: RunId.make("run-active"),
    ordinal: 2,
    status: "running",
    startedAt: t1,
  });
  const queuedRun = makeRun({ id: RunId.make("run-queued"), ordinal: 3, status: "queued" });
  const historyMessage = makeMessage({
    id: MessageId.make("msg-history"),
    runId: historyRun.id,
    createdAt: t0,
    updatedAt: t0,
  });
  const activeReply = makeMessage({
    id: MessageId.make("msg-active-reply"),
    runId: activeRun.id,
    text: "Partial",
    streaming: true,
    createdAt: t0,
    updatedAt: t1,
  });
  const signInTask = {
    taskId: "task-sign-in",
    kind: "command" as const,
    runId: activeRun.id,
    awaited: true as const,
    needsUserAction: true as const,
    needsUserActionAt: DateTime.formatIso(t1),
  };
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-1"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [signInTask, { taskId: "task-dev-server", kind: "command" }],
    createdAt: t0,
    updatedAt: t1,
  };

  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        5,
        makeProjection({
          runs: [historyRun, activeRun, queuedRun],
          messages: [historyMessage, activeReply],
          providerThreads: [providerThread],
        }),
      ),
    ).events.map((event) => [event.type, "runId" in event ? event.runId : null]),
    [
      ["run_started", activeRun.id],
      ["waiting_for_input", activeRun.id],
    ],
  );

  // A queued run cancelled before it started was never announced, so it never finishes.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...queuedRun, status: "cancelled", completedAt: t2 },
      }),
    ),
    { events: [], done: false },
  );

  const rootError: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-root-error"),
    threadId,
    runId: activeRun.id,
    nodeId: activeRun.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 4,
    status: "failed",
    title: "Error",
    startedAt: t3,
    completedAt: t3,
    updatedAt: t3,
    type: "error",
    failure: { class: "provider_error", message: "Provider crashed", code: null, retryable: false },
  };
  // A run that started and ended while the stream was down, with its prompt.
  const outageRun = makeRun({
    id: RunId.make("run-outage"),
    ordinal: 4,
    status: "completed",
    userMessageId: MessageId.make("msg-outage-prompt"),
    requestedAt: t2,
    startedAt: t2,
    completedAt: t3,
  });
  const outagePrompt = makeMessage({
    id: MessageId.make("msg-outage-prompt"),
    runId: outageRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Next step",
    createdAt: t2,
    updatedAt: t2,
  });
  // An older message outside the first snapshot's window is history, not outage activity.
  const offWindowHistory = makeMessage({
    id: MessageId.make("msg-off-window"),
    runId: historyRun.id,
    text: "Old",
    createdAt: t0,
    updatedAt: t0,
  });
  // After a reconnect the server may answer with a fresh snapshot instead of a replay.
  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        9,
        makeProjection({
          runs: [
            historyRun,
            { ...activeRun, status: "failed", completedAt: t3 },
            { ...queuedRun, status: "cancelled", completedAt: t2 },
            outageRun,
          ],
          messages: [
            offWindowHistory,
            historyMessage,
            { ...activeReply, text: "Finished reply", streaming: false, updatedAt: t3 },
            outagePrompt,
          ],
          turnItems: [rootError],
          providerThreads: [providerThread],
        }),
      ),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: outageRun.id,
          status: "running",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t2),
        },
        {
          type: "message_added",
          threadId,
          runId: outageRun.id,
          messageId: outagePrompt.id,
          role: "user",
          text: "Next step",
          occurredAt: DateTime.formatIso(t2),
        },
        {
          type: "message_added",
          threadId,
          runId: activeRun.id,
          messageId: activeReply.id,
          role: "assistant",
          text: "Finished reply",
          occurredAt: DateTime.formatIso(t3),
        },
        {
          type: "run_finished",
          threadId,
          runId: activeRun.id,
          status: "failed",
          error: "Provider crashed",
          occurredAt: DateTime.formatIso(t3),
        },
        {
          type: "run_finished",
          threadId,
          runId: outageRun.id,
          status: "completed",
          error: null,
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );

  // The same task asking again later is a new wait.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(10, {
        type: "provider-thread.updated",
        occurredAt: t3,
        payload: {
          ...providerThread,
          pendingBackgroundTasks: [{ ...signInTask, needsUserActionAt: DateTime.formatIso(t3) }],
        },
      }),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: activeRun.id,
          requestId: "task-sign-in",
          kind: "user_input",
          requestKind: "background_task",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );

  // A retry that started and ended in an outage reuses its run id, a feedback card outlives its
  // run, and the snapshot sits below the cursor, so events right after it still count.
  const retriedRun = { ...activeRun, status: "completed" as const, startedAt: t4, completedAt: t4 };
  const feedbackCard: OrchestrationV2TurnItem = {
    ...rootError,
    id: TurnItemId.make("item-feedback"),
    runId: historyRun.id,
    status: "waiting",
    completedAt: null,
    type: "feedback_request",
    preview: {
      kind: "bug",
      subject: "t3 thread watch",
      expected: "A prompt",
      actual: "Silence",
      workaround: "None",
      trace: null,
    },
    feedbackStatus: "pending",
  };
  const retrySnapshot = makeProjection({
    runs: [historyRun, retriedRun, outageRun],
    turnItems: [{ ...rootError, status: "cancelled" }, feedbackCard],
  });
  assert.deepStrictEqual(
    reduce(makeSnapshotItem(6, retrySnapshot)).events.map((event) => [
      event.type,
      "runId" in event ? event.runId : null,
    ]),
    [
      ["waiting_for_input", historyRun.id],
      ["run_started", retriedRun.id],
      ["run_finished", retriedRun.id],
    ],
  );
  assert.deepStrictEqual(reduce(makeSnapshotItem(6, retrySnapshot)).events, []);
  assert.isTrue(
    reduce(
      makeStreamEventItem(7, { type: "thread.deleted", occurredAt: t4, payload: makeThread() }),
    ).done,
  );
});

it.effect("resumes a dropped stream from its last sequence and gives up after three tries", () =>
  Effect.gen(function* () {
    const dropped = { _tag: "Dropped" } as const;
    const refused = { _tag: "Refused" } as const;
    type TestStream = Stream.Stream<
      OrchestrationV2ThreadStreamItem,
      typeof dropped | typeof refused
    >;
    const opened: Array<number | undefined> = [];
    const attempts: ReadonlyArray<TestStream> = [
      Stream.concat(Stream.make(makeSnapshotItem(4)), Stream.fail(dropped)),
      Stream.fail(dropped),
      Stream.concat(
        Stream.make(
          makeStreamEventItem(7, {
            type: "thread.deleted",
            occurredAt: t1,
            payload: makeThread(),
          }),
        ),
        Stream.fail(dropped),
      ),
      // A snapshot below the cursor moves it back, without resetting the backoff.
      Stream.concat(Stream.make(makeSnapshotItem(2)), Stream.fail(dropped)),
      Stream.fail(dropped),
      Stream.fail(dropped),
    ];
    const fiber = yield* resumingThreadStream(
      (afterSequence) => {
        opened.push(afterSequence);
        return attempts[opened.length - 1] ?? Stream.fail(refused);
      },
      (error) => error._tag === "Dropped",
    ).pipe(
      Stream.map((item) => item.kind),
      Stream.runCollect,
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    // A newer sequence resets the backoff, so the delays run 250ms, 500ms, then 250ms, 500ms, 1s.
    for (const millis of [250, 500, 250, 500, 1000]) {
      yield* TestClock.adjust(Duration.millis(millis));
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), dropped);
    assert.deepStrictEqual(opened, [undefined, 4, 4, 7, 2, 2]);

    const neverDelivered: Array<number | undefined> = [];
    const initialFailure = yield* resumingThreadStream(
      (afterSequence) => {
        neverDelivered.push(afterSequence);
        return Stream.fail(dropped);
      },
      () => true,
    ).pipe(Stream.runCollect, Effect.flip);
    assert.deepStrictEqual(initialFailure, dropped);
    assert.deepStrictEqual(neverDelivered, [undefined]);

    const notResumable: Array<number | undefined> = [];
    yield* resumingThreadStream(
      (afterSequence): TestStream => {
        notResumable.push(afterSequence);
        return Stream.concat(Stream.make(makeSnapshotItem(4)), Stream.fail(refused));
      },
      (error) => error._tag === "Dropped",
    ).pipe(Stream.runCollect, Effect.flip);
    assert.deepStrictEqual(notResumable, [undefined]);
  }),
);
