import { makeAssistantStreamingFilter, streamedThreadId } from "./assistantStreaming.ts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type EventId,
  type NodeId,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_PROVIDER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { ThreadViewers } from "./ThreadViewers.ts";
import { makeTurnUsageCheckpoints } from "./turnUsageCheckpoints.ts";
import { shouldPrepareBackgroundCompaction } from "./BackgroundCompaction.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import { readMessageMediaSizes, readViewedImageSize } from "../assets/MessageMediaSizes.ts";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import {
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { userFacingDatabaseErrorMessage } from "./UserFacingErrors.ts";

const isDelegatedTurnStartTimeout = Schema.is(DelegateLaunches.DelegatedTurnStartTimeout);

interface ChildCall {
  readonly id: NodeId;
  /** Null for a call made by a child, which belongs to the run that owns that child. */
  readonly runId: OrchestrationV2Run["id"] | null;
  readonly startedAt: OrchestrationV2Subagent["startedAt"];
  readonly active: boolean;
}

export interface ProviderEventRoutingState {
  readonly ownedThreadIds: ReadonlySet<ThreadId>;
  /** The latest call to each child, by any run. While it is active, its run takes in what the child starts. */
  readonly latestCalls: ReadonlyMap<ThreadId, ChildCall>;
  // After root settlement, new children belong to the live run unless their coordinator still holds this run open.
  readonly rootTurnEnded: boolean;
  readonly workflowMemberParents: ReadonlyMap<ThreadId, ThreadId>;
  /** Each with the child it was reported for, when known. */
  readonly ownedProviderThreadIds: ReadonlyMap<ProviderThreadId, ThreadId | null>;
  /** Provider threads of children handed to another run, which this run's older calls still name. */
  readonly releasedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  readonly ownedProviderTurns: ReadonlyMap<ProviderTurnId, ProviderThreadId>;
  readonly inheritedBackgroundTurnItems: ReadonlyMap<TurnItemId, InheritedBackgroundTurnItemRoute>;
  readonly rootProviderTurnId: ProviderTurnId | null;
}

export interface ProviderEventRouteIdentity {
  readonly threadId: ThreadId;
  readonly runId: OrchestrationV2Run["id"];
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
}

export interface InheritedBackgroundTurnItemRoute {
  readonly id: TurnItemId;
  readonly runId: OrchestrationV2Run["id"];
  readonly nodeId: NodeId | null;
}

type ProviderTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "turn.terminal" }
>;

function isTerminalProviderTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isSettledSubagentStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

/** A provider-native subagent's turns arrive on its parent's run, but the parent agent started them. */
const NATIVE_SUBAGENT_TURN_ORIGIN: ProviderUsageAnalytics.ProviderTurnOrigin = {
  createdBy: "agent",
  creationSource: "provider",
  scheduled: false,
  subagent: true,
};

const backgroundCapableTurnItemTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

function isSettledTurnItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

function isSettledRunEligibleForInheritedBackground(status: OrchestrationV2Run["status"]): boolean {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

/** Use durable provider-thread lineage; sessions can host multiple threads. */
export function selectInheritedBackgroundTurnItems(input: {
  readonly threadId: ThreadId;
  readonly currentProviderThreadId: ProviderThreadId;
  readonly currentRunOrdinal: number;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlyArray<InheritedBackgroundTurnItemRoute> {
  const settledPriorRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.threadId === input.threadId &&
          run.ordinal < input.currentRunOrdinal &&
          isSettledRunEligibleForInheritedBackground(run.status),
      )
      .map((run) => run.id),
  );
  return input.turnItems.flatMap((turnItem) =>
    turnItem.threadId === input.threadId &&
    turnItem.providerThreadId === input.currentProviderThreadId &&
    turnItem.runId !== null &&
    settledPriorRunIds.has(turnItem.runId) &&
    backgroundCapableTurnItemTypes.has(turnItem.type) &&
    !isSettledTurnItemStatus(turnItem.status)
      ? [{ id: turnItem.id, runId: turnItem.runId, nodeId: turnItem.nodeId }]
      : [],
  );
}

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

// How long a released session's own process gets to exit after it refused an interrupt.
const RELEASED_PROCESS_EXIT_WAIT = Duration.seconds(3);

// Tool calls that only a live provider process can end.
const processBoundToolCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
]);

// Rows an agent's call creates. Other rows, such as a compaction, are not introduced by its text.
const agentCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "approval_request",
  "user_input_request",
  "todo_list",
  "proposed_plan",
]);

type WorktreeHandoffTool = {
  readonly item: OrchestrationV2TurnItem;
  readonly node: OrchestrationV2ExecutionNode | undefined;
};

type OpenRunOwnedSubagentProjection = {
  readonly subagents: ReadonlyMap<NodeId, OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyMap<NodeId, SubagentTurnItem>;
  readonly childTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
  readonly linkedChildThreadIds: ReadonlySet<ThreadId>;
};

export type UnsettledWork = {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};

/** Stored replies, reasoning and compactions of one provider turn that have not ended. */
export type OpenStreamedSteps = {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};

type RunOwnedSubagentTerminalStatus = Extract<
  OrchestrationV2Subagent["status"],
  "interrupted" | "failed" | "cancelled"
>;

function isOpenExecutionNodeStatus(status: OrchestrationV2ExecutionNode["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isRunOwnedSubagentTerminalStatus(
  status: ProviderTerminalEvent["status"],
): status is RunOwnedSubagentTerminalStatus {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

function childTurnsContinue(terminal: ProviderTerminalEvent): boolean {
  return (
    (terminal.status === "failed" || terminal.status === "interrupted") &&
    terminal.childTurnsContinue === true
  );
}

function emptyOpenRunOwnedSubagentProjection(): OpenRunOwnedSubagentProjection {
  return {
    subagents: new Map(),
    turnItems: new Map(),
    childTurnItems: new Map(),
    nodes: new Map(),
    linkedChildThreadIds: new Set(),
  };
}

function withLinkedChildThreadId(
  current: OpenRunOwnedSubagentProjection,
  childThreadId: ThreadId | null,
): OpenRunOwnedSubagentProjection {
  if (childThreadId === null || current.linkedChildThreadIds.has(childThreadId)) {
    return current;
  }
  const linkedChildThreadIds = new Set(current.linkedChildThreadIds);
  linkedChildThreadIds.add(childThreadId);
  return { ...current, linkedChildThreadIds };
}

export const cascadeTerminalizeRunOwnedSubagents = Effect.fn(
  "RunExecutionService.cascadeTerminalizeRunOwnedSubagents",
)(function* (input: {
  readonly run: OrchestrationV2Run;
  readonly open: OpenRunOwnedSubagentProjection;
  readonly status: RunOwnedSubagentTerminalStatus;
  readonly completedAt: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, IdAllocator.IdAllocatorV2AllocationError>;
}): Effect.fn.Return<
  ReadonlyArray<OrchestrationV2DomainEvent>,
  IdAllocator.IdAllocatorV2AllocationError
> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  // Prefer lifetime linkage over currently-open rows: subagent/turn-item
  // snapshots may terminalize before the linked child-thread node settles.
  const childThreadIds = new Set(input.open.linkedChildThreadIds);
  for (const item of [...input.open.subagents.values(), ...input.open.turnItems.values()]) {
    if (item.childThreadId !== null) {
      childThreadIds.add(item.childThreadId);
    }
  }
  const keys = new Set<NodeId>([
    ...input.open.subagents.keys(),
    ...input.open.turnItems.keys(),
    ...input.open.nodes.keys(),
  ]);
  for (const key of keys) {
    const subagent = input.open.subagents.get(key);
    if (subagent !== undefined && !isSettledSubagentStatus(subagent.status)) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        threadId: subagent.threadId,
        runId: input.run.id,
        nodeId: subagent.id,
        driver: subagent.driver,
        providerInstanceId: subagent.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...subagent,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    const node = input.open.nodes.get(key);
    if (
      node !== undefined &&
      ((node.threadId === input.run.threadId && node.runId === input.run.id) ||
        childThreadIds.has(node.threadId)) &&
      isOpenExecutionNodeStatus(node.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "node.updated",
        threadId: node.threadId,
        runId: node.runId ?? input.run.id,
        nodeId: node.id,
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...node,
          status: input.status,
          completedAt: input.completedAt,
        },
      });
    }
    const turnItem = input.open.turnItems.get(key);
    if (
      turnItem !== undefined &&
      turnItem.runId === input.run.id &&
      !isSettledTurnItemStatus(turnItem.status)
    ) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: turnItem.threadId,
        runId: input.run.id,
        ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...turnItem,
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
  }
  for (const turnItem of input.open.childTurnItems.values()) {
    if (!childThreadIds.has(turnItem.threadId) || isSettledTurnItemStatus(turnItem.status)) {
      continue;
    }
    events.push({
      id: yield* input.allocateEventId(),
      type: "turn-item.updated",
      threadId: turnItem.threadId,
      runId: turnItem.runId ?? input.run.id,
      ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
      providerInstanceId: input.run.providerInstanceId,
      occurredAt: input.completedAt,
      payload: {
        ...turnItem,
        ...("streaming" in turnItem ? { streaming: false } : {}),
        status: input.status,
        completedAt: input.completedAt,
        updatedAt: input.completedAt,
      },
    });
  }
  return events;
});

const interruptLostToolCalls = Effect.fn("RunExecutionService.interruptLostToolCalls")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly toolCalls: Iterable<OrchestrationV2TurnItem>;
    readonly completedAt: DateTime.Utc;
    readonly allocateEventId: () => Effect.Effect<
      EventId,
      IdAllocator.IdAllocatorV2AllocationError
    >;
  }) {
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const toolCall of input.toolCalls) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: toolCall.threadId,
        runId: toolCall.runId ?? input.run.id,
        ...(toolCall.nodeId === null ? {} : { nodeId: toolCall.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...toolCall,
          status: "interrupted",
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  },
);

const interruptStreamedSteps = Effect.fn("RunExecutionService.interruptStreamedSteps")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly steps: OpenStreamedSteps;
    readonly completedAt: DateTime.Utc;
    readonly allocateEventId: () => Effect.Effect<
      EventId,
      IdAllocator.IdAllocatorV2AllocationError
    >;
  }) {
    const { completedAt, run, steps } = input;
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const message of steps.messages) {
      events.push({
        id: yield* input.allocateEventId(),
        type: "message.updated",
        threadId: run.threadId,
        runId: run.id,
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: completedAt,
        payload: { ...message, streaming: false, updatedAt: completedAt },
      });
    }
    const ended = yield* cascadeTerminalizeRunOwnedSubagents({
      run,
      open: {
        ...emptyOpenRunOwnedSubagentProjection(),
        nodes: new Map(steps.nodes.map((node) => [node.id, node])),
        childTurnItems: new Map(steps.turnItems.map((item) => [item.id, item])),
        linkedChildThreadIds: new Set([run.threadId]),
      },
      status: "interrupted",
      completedAt,
      allocateEventId: input.allocateEventId,
    });
    return [...events, ...ended];
  },
);

function finalProviderThreadStatus(
  disposition: ProviderTerminalEvent["threadDisposition"],
): OrchestrationV2ProviderThread["status"] {
  return disposition === "broken" ? "error" : "idle";
}

export function makeProviderEventRoutingState(input: {
  readonly identity: ProviderEventRouteIdentity;
  readonly inheritedBackgroundTurnItems?: ReadonlyArray<InheritedBackgroundTurnItemRoute>;
  readonly providerTurnId: ProviderTurnId | null;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
}): ProviderEventRoutingState {
  return {
    ownedThreadIds: new Set([input.identity.threadId, ...(input.relatedThreadIds ?? [])]),
    latestCalls: new Map(),
    rootTurnEnded: false,
    workflowMemberParents: new Map(),
    ownedProviderThreadIds: new Map(
      [input.identity.providerThreadId, ...(input.relatedProviderThreadIds ?? [])].map((id) => [
        id,
        null,
      ]),
    ),
    releasedProviderThreadIds: new Set(),
    ownedProviderTurns:
      input.providerTurnId === null
        ? new Map()
        : new Map([[input.providerTurnId, input.identity.providerThreadId]]),
    inheritedBackgroundTurnItems: new Map(
      (input.inheritedBackgroundTurnItems ?? []).map((item) => [item.id, item]),
    ),
    rootProviderTurnId: input.providerTurnId,
  };
}

// The pump can run ahead of ingestion. Keep every possible child from the point it is
// announced, even across handoffs. The ordered router still checks ownership at consumption.
export function makeProviderSnapshotFilter(
  identity: ProviderEventRouteIdentity,
  relatedThreadIds: ReadonlyArray<ThreadId> = [],
  initialTurnId: ProviderTurnId | null = null,
) {
  const threads = new Set([identity.threadId, ...relatedThreadIds]);
  let rootTurnId = initialTurnId;
  let ended = false;
  const possibleOwner = (item: {
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2Run["id"] | null;
  }) => item.runId === identity.runId || threads.has(item.threadId);
  return (event: ProviderAdapter.ProviderAdapterEvent) => {
    // Once the root ends, even a rejected event can wake a pending background-work check.
    if (ended) return true;
    switch (event.type) {
      case "app_thread.created": {
        const parent = event.appThread.lineage.parentThreadId;
        if (parent !== null && threads.has(parent)) threads.add(event.appThread.id);
        break;
      }
      case "subagent.updated":
        if (event.subagent.runId === identity.runId && event.subagent.childThreadId !== null)
          threads.add(event.subagent.childThreadId);
        break;
      case "provider_turn.updated":
        if (event.providerTurn.runAttemptId === identity.attemptId)
          rootTurnId = event.providerTurn.id;
        break;
      case "turn.terminal":
        if (event.providerTurnId === rootTurnId) ended = true;
        break;
      case "message.updated":
        return possibleOwner(event.message);
      case "turn_item.updated":
        return possibleOwner(event.turnItem);
      case "node.updated":
        return possibleOwner(event.node);
      case "plan.updated":
        return possibleOwner(event.plan);
    }
    return true;
  };
}

function releaseChildThread(
  state: ProviderEventRoutingState,
  childThreadId: ThreadId,
  providerThreadId: ProviderThreadId | null,
): ProviderEventRoutingState {
  const ownedThreadIds = new Set(state.ownedThreadIds);
  ownedThreadIds.delete(childThreadId);
  const ownedProviderThreadIds = new Map(state.ownedProviderThreadIds);
  const releasedProviderThreadIds = new Set(state.releasedProviderThreadIds);
  const ownedProviderTurns = new Map(state.ownedProviderTurns);
  // Claude reports a child's provider thread without naming it on the child or its call.
  const childProviderThreadIds = new Set(
    [...ownedProviderThreadIds].flatMap(([id, threadId]) =>
      threadId === childThreadId ? [id] : [],
    ),
  );
  if (providerThreadId !== null) childProviderThreadIds.add(providerThreadId);
  for (const id of childProviderThreadIds) {
    ownedProviderThreadIds.delete(id);
    releasedProviderThreadIds.add(id);
  }
  for (const [turnId, id] of ownedProviderTurns) {
    if (childProviderThreadIds.has(id)) ownedProviderTurns.delete(turnId);
  }
  return {
    ...state,
    ownedThreadIds,
    ownedProviderThreadIds,
    releasedProviderThreadIds,
    ownedProviderTurns,
  };
}

/** Whether `call` was made before the latest known call to the same child. */
function isOlderCall(
  call: OrchestrationV2Subagent,
  latest: ChildCall | undefined,
  runId: OrchestrationV2Run["id"],
): boolean {
  // One record that changes runs is a resume, never an older call.
  if (latest === undefined || latest.id === call.id) return false;
  if (call.startedAt === null || latest.startedAt === null) {
    return latest.runId === runId && call.runId !== runId;
  }
  return DateTime.isLessThan(call.startedAt, latest.startedAt);
}

function withLatestCall(
  state: ProviderEventRoutingState,
  call: OrchestrationV2Subagent,
  runId: OrchestrationV2Run["id"],
): ProviderEventRoutingState {
  // A workflow's coordinator lists its members, so they are taken in by that list instead.
  if (
    call.origin !== "provider_native" ||
    call.childThreadId === null ||
    call.workflow !== undefined
  ) {
    return state;
  }
  const latest = state.latestCalls.get(call.childThreadId);
  const active = isOrchestrationV2WorkActive(call.status);
  if (
    isOlderCall(call, latest, runId) ||
    (latest?.id === call.id && latest.runId === call.runId && latest.active === active)
  ) {
    return state;
  }
  return {
    ...state,
    latestCalls: new Map(state.latestCalls).set(call.childThreadId, {
      id: call.id,
      runId: call.runId,
      startedAt: call.startedAt,
      active,
    }),
  };
}

export function routeProviderEvent(
  event: ProviderAdapter.ProviderAdapterEvent,
  input: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
): readonly [boolean, ProviderEventRoutingState] {
  const ownsThread = (threadId: ThreadId): boolean => state.ownedThreadIds.has(threadId);
  const ownsChildThread = (threadId: ThreadId): boolean =>
    threadId !== input.threadId && ownsThread(threadId);
  const ownsRun = (runId: string | null): boolean => runId === input.runId;
  // ACP plan ids are session-scoped, so a turn can update a plan an earlier turn of this
  // thread reported. Only an active root turn adopts those rows, never a lingering run.
  const adoptsEarlierPlan = (threadId: ThreadId): boolean =>
    threadId === input.threadId && !state.rootTurnEnded;
  const addProviderThread = (
    providerThreadId: ProviderThreadId,
    threadId = state.ownedProviderThreadIds.get(providerThreadId) ?? null,
  ): ProviderEventRoutingState => ({
    ...state,
    ownedProviderThreadIds: new Map(state.ownedProviderThreadIds).set(providerThreadId, threadId),
  });
  const addProviderTurn = (
    providerTurnId: ProviderTurnId,
    providerThreadId: ProviderThreadId,
    root: boolean,
  ): ProviderEventRoutingState => ({
    ...state,
    ownedProviderTurns: new Map(state.ownedProviderTurns).set(providerTurnId, providerThreadId),
    rootProviderTurnId: root ? providerTurnId : state.rootProviderTurnId,
  });

  switch (event.type) {
    case "provider_session.updated":
      return [false, state];
    case "app_thread.created": {
      if (event.appThread.id === input.threadId) {
        return [true, state];
      }
      const parentThreadId = event.appThread.lineage.parentThreadId;
      const parentCall =
        parentThreadId === null ? undefined : state.latestCalls.get(parentThreadId);
      const isOwnedSubagent =
        event.appThread.lineage.relationshipToParent === "subagent" &&
        parentThreadId !== null &&
        ownsThread(parentThreadId) &&
        (!state.rootTurnEnded ||
          event.runId === input.runId ||
          // Not every provider names the run, and no newer run owns a parent this run still calls.
          (event.runId === undefined &&
            parentCall?.active === true &&
            (parentCall.runId === null || ownsRun(parentCall.runId))) ||
          state.workflowMemberParents.get(event.appThread.id) === parentThreadId);
      if (!isOwnedSubagent) {
        // The run whose active call has the parent takes this child in with this event.
        // Without such a call no other run may know the child, so it stays here.
        return parentThreadId !== null &&
          !ownsThread(parentThreadId) &&
          parentCall?.active === true &&
          ownsChildThread(event.appThread.id)
          ? [
              false,
              releaseChildThread(state, event.appThread.id, event.appThread.activeProviderThreadId),
            ]
          : [false, state];
      }
      return [
        true,
        {
          ...state,
          ownedThreadIds: new Set([...state.ownedThreadIds, event.appThread.id]),
        },
      ];
    }
    case "thread_model_selection.updated":
      return [event.threadId === input.threadId, state];
    case "provider_thread.updated": {
      const belongs =
        state.ownedProviderThreadIds.has(event.providerThread.id) ||
        (event.providerThread.appThreadId !== null && ownsThread(event.providerThread.appThreadId));
      return belongs
        ? [
            true,
            addProviderThread(
              event.providerThread.id,
              event.providerThread.appThreadId ?? undefined,
            ),
          ]
        : [false, state];
    }
    case "provider_turn.updated": {
      const isRoot = event.providerTurn.runAttemptId === input.attemptId;
      const belongs =
        isRoot ||
        (event.providerTurn.providerThreadId !== input.providerThreadId &&
          state.ownedProviderThreadIds.has(event.providerTurn.providerThreadId)) ||
        state.ownedProviderTurns.has(event.providerTurn.id) ||
        (event.threadId !== undefined && ownsChildThread(event.threadId));
      return belongs
        ? [
            true,
            addProviderTurn(event.providerTurn.id, event.providerTurn.providerThreadId, isRoot),
          ]
        : [false, state];
    }
    case "node.updated": {
      const belongs =
        ownsRun(event.node.runId) ||
        ownsChildThread(event.node.threadId) ||
        ((event.node.kind === "todo_list" || event.node.kind === "plan") &&
          adoptsEarlierPlan(event.node.threadId)) ||
        // Adapters send an item's node before the item, whose settlement ends this route.
        (event.node.threadId === input.threadId &&
          state.inheritedBackgroundTurnItems
            .values()
            .some((item) => item.nodeId === event.node.id && item.runId === event.node.runId));
      if (
        !belongs ||
        event.node.providerThreadId === null ||
        state.releasedProviderThreadIds.has(event.node.providerThreadId)
      ) {
        return [belongs, state];
      }
      return [true, addProviderThread(event.node.providerThreadId)];
    }
    case "subagent.updated": {
      const moved = event.subagent;
      const called = withLatestCall(state, moved, input.runId);
      if (
        moved.origin === "provider_native" &&
        moved.threadId === input.threadId &&
        moved.runId !== null &&
        !ownsRun(moved.runId) &&
        moved.childThreadId !== null &&
        ownsChildThread(moved.childThreadId) &&
        !isOlderCall(moved, state.latestCalls.get(moved.childThreadId), input.runId)
      ) {
        return [false, releaseChildThread(called, moved.childThreadId, moved.providerThreadId)];
      }
      const belongs = ownsRun(event.subagent.runId) || ownsChildThread(event.subagent.threadId);
      const coordinator = event.subagent;
      // Resumes reattribute child threads to the live run, which may not have observed their creation.
      const adopted =
        ownsRun(coordinator.runId) &&
        !state.rootTurnEnded &&
        isOrchestrationV2WorkActive(coordinator.status) &&
        coordinator.origin === "provider_native" &&
        coordinator.childThreadId !== null &&
        !ownsThread(coordinator.childThreadId)
          ? {
              ...called,
              ownedThreadIds: new Set([...state.ownedThreadIds, coordinator.childThreadId]),
            }
          : called;
      if (
        !ownsRun(coordinator.runId) ||
        coordinator.workflow === undefined ||
        coordinator.childThreadId === null
      ) {
        return [belongs, adopted];
      }
      const workflowMemberParents = new Map(state.workflowMemberParents);
      for (const member of coordinator.workflow.agents) {
        if (member.childThreadId !== undefined) {
          workflowMemberParents.set(member.childThreadId, coordinator.childThreadId);
        }
      }
      return [true, { ...adopted, workflowMemberParents }];
    }
    case "message.updated":
      return [ownsRun(event.message.runId) || ownsChildThread(event.message.threadId), state];
    case "steer.updated":
      return [ownsRun(event.runId), state];
    case "turn_item.updated": {
      if (
        ownsRun(event.turnItem.runId) ||
        ownsChildThread(event.turnItem.threadId) ||
        ((event.turnItem.type === "todo_list" || event.turnItem.type === "proposed_plan") &&
          adoptsEarlierPlan(event.turnItem.threadId))
      ) {
        return [true, state];
      }
      const inheritedRunId = state.inheritedBackgroundTurnItems.get(event.turnItem.id)?.runId;
      const isInheritedBackgroundItem =
        event.turnItem.threadId === input.threadId &&
        event.turnItem.runId !== null &&
        event.turnItem.runId === inheritedRunId &&
        backgroundCapableTurnItemTypes.has(event.turnItem.type);
      if (!isInheritedBackgroundItem) {
        return [false, state];
      }
      if (!isSettledTurnItemStatus(event.turnItem.status)) {
        return [true, state];
      }
      const inheritedBackgroundTurnItems = new Map(state.inheritedBackgroundTurnItems);
      inheritedBackgroundTurnItems.delete(event.turnItem.id);
      return [true, { ...state, inheritedBackgroundTurnItems }];
    }
    case "plan.updated":
      return [
        ownsRun(event.plan.runId) ||
          ownsChildThread(event.plan.threadId) ||
          adoptsEarlierPlan(event.plan.threadId),
        state,
      ];
    case "runtime_request.updated":
      return [
        (event.threadId !== undefined && ownsChildThread(event.threadId)) ||
          (event.runtimeRequest.providerTurnId !== null &&
            state.ownedProviderTurns.has(event.runtimeRequest.providerTurnId)),
        state,
      ];
    case "background_work.updated":
      return [state.ownedProviderTurns.has(event.providerTurnId), state];
    case "background_work.lost":
    case "command_output.delta":
    case "prompt_suggestion.updated":
      // The session manager handles these itself; runs never see them.
      return [false, state];
    case "turn.terminal":
      return event.providerTurnId === state.rootProviderTurnId
        ? [true, { ...state, rootTurnEnded: true }]
        : [false, state];
  }
}

export class RunExecutionStartError extends Schema.TaggedError<RunExecutionStartError>()(
  "RunExecutionStartError",
  {
    commandId: CommandId,
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start orchestration V2 run execution ${this.runId}.`;
  }
}

const isProviderEventStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);

export class RunExecutionIngestError extends Schema.TaggedError<RunExecutionIngestError>()(
  "RunExecutionIngestError",
  {
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while ingesting orchestration V2 run execution ${this.runId}.`;
  }
}
const isRunExecutionIngestError = Schema.is(RunExecutionIngestError);

function hasUniqueViolation(cause: Cause.Cause<unknown>): boolean {
  const seen = new Set<unknown>();
  let value: unknown = Cause.squash(cause);
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    if (SqlError.isSqlError(value) && value.reason._tag === "UniqueViolation") return true;
    value = value.cause;
  }
  return false;
}

// SQLite's primary codes for BUSY, LOCKED, NOMEM, READONLY, IOERR, FULL and CANTOPEN: the storage
// refused the write, not the row, so the same write can succeed later.
const STORAGE_UNAVAILABLE_CODES: ReadonlySet<number> = new Set([5, 6, 7, 8, 10, 13, 14]);

function isStorageUnavailable(cause: Cause.Cause<unknown>): boolean {
  const seen = new Set<unknown>();
  let value: unknown = Cause.squash(cause);
  while (Predicate.isObject(value) && !seen.has(value)) {
    seen.add(value);
    // Extended result codes keep the primary code in their low byte.
    if (typeof value.errcode === "number" && STORAGE_UNAVAILABLE_CODES.has(value.errcode & 0xff))
      return true;
    value = value.cause;
  }
  return false;
}

export const RunExecutionServiceV2Error = Schema.Union([
  RunExecutionStartError,
  RunExecutionIngestError,
]);
export type RunExecutionServiceV2Error = typeof RunExecutionServiceV2Error.Type;

export interface RunExecutionServiceV2StartRootRunInput {
  readonly commandId: CommandId;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerSessionId: ProviderSessionId;
  readonly session: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly attemptId: RunAttemptId;
  /** Waits for a baseline started with `forkBaseline`; without it the run captures one itself. */
  readonly baseline?: Effect.Effect<void>;
  readonly providerTurnOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly resume?: boolean;
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<InheritedBackgroundTurnItemRoute>,
    unknown
  >;
  /** Work can end between the snapshot in `providerThread` and the turn's start. */
  readonly loadPendingBackgroundTasks?: () => Effect.Effect<
    OrchestrationV2ProviderThread["pendingBackgroundTasks"]
  >;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly readLatestProviderTurnOrdinal?: ProviderAdapter.ProviderAdapterTurnInput["readLatestProviderTurnOrdinal"];
  /** Ends the thread's session after a delegated start timed out, so a late turn cannot run unseen. */
  readonly abandonStart?: Effect.Effect<void, ProviderSessionManager.ProviderSessionManagerV2Error>;
  readonly shouldStartProviderTurn?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  /** Whether this provider turn asked for something and no acceptance or answer is stored. */
  readonly hasUnacceptedRequest?: (providerTurnId: ProviderTurnId) => Effect.Effect<boolean>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadWorktreeHandoffTool?: (
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<WorktreeHandoffTool | undefined>;
  /** Restores inline context handoffs if the provider drops this turn's prompt before persisting it. */
  readonly loadDroppedInlineHandoffs?: () => Effect.Effect<
    ReadonlyArray<OrchestrationV2ContextHandoff>,
    never
  >;
  /**
   * Stored rows of a thread's unsettled work. Work a dead runtime left is ended from these, since
   * Stop may have settled it after the snapshots this run holds.
   */
  readonly loadUnsettledWork?: (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<UnsettledWork, ProjectionStoreV2Error>;
  /** Read when the event stream fails, since a streamed snapshot may never have been stored. */
  readonly loadOpenStreamedSteps?: (
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<OpenStreamedSteps, ProjectionStoreV2Error>;
  /**
   * Runs the turn in a fresh native session when its start found the native session gone,
   * returning that session's thread, or undefined to let the start fail.
   */
  readonly recoverLostNativeSession?: (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    error: ProviderAdapter.ProviderAdapterError,
  ) => Effect.Effect<
    OrchestrationV2ProviderThread | undefined,
    ProviderAdapter.ProviderAdapterError
  >;
  readonly message: ProviderAdapter.ProviderAdapterTurnMessage;
  /** Joins the write that stores the provider's turn, which then waits until the prompt is taken. */
  readonly onPromptAccepted?: Effect.Effect<
    void,
    EventSink.EventSinkV2Error | IdAllocator.IdAllocatorV2Error | ProjectionStoreV2Error
  >;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
}

type RunBaselineInput = Pick<
  RunExecutionServiceV2StartRootRunInput,
  "appThread" | "run" | "checkpointScope"
> & {
  readonly sourceOrdinalWithinScope?: number | undefined;
  readonly folders?: ProviderAdapter.ProviderAdapterRuntimeWorkspace["folders"];
};

export interface RunExecutionServiceV2Shape {
  readonly startRootRun: (
    input: RunExecutionServiceV2StartRootRunInput,
  ) => Effect.Effect<void, RunExecutionServiceV2Error>;
  /**
   * Starts the run's baseline capture on a child fiber so it overlaps provider session startup.
   * Pass the returned effect to `startRootRun`, which awaits it before prompting the provider.
   */
  readonly forkBaseline: (input: RunBaselineInput) => Effect.Effect<Effect.Effect<void>>;
}

export class RunExecutionServiceV2 extends Context.Service<
  RunExecutionServiceV2,
  RunExecutionServiceV2Shape
>()("t3/orchestration-v2/RunExecutionService/RunExecutionServiceV2") {}

export const layer: Layer.Layer<
  RunExecutionServiceV2,
  never,
  | DelegateLaunches.DelegateLaunches
  | CheckpointService.CheckpointServiceV2
  | ThreadViewers
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ServerSettings.ServerSettingsService
  | McpAppModelContext.McpAppModelContext
  | PreviewAgentActivity.PreviewAgentActivity
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
> = Layer.effect(
  RunExecutionServiceV2,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const checkpointService = yield* CheckpointService.CheckpointServiceV2;
    const viewers = yield* ThreadViewers;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundCompactionEnabled = serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.backgroundCompactionEnabled),
      Effect.orElseSucceed(() => true),
    );
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    const previewAgentActivity = yield* PreviewAgentActivity.PreviewAgentActivity;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const finalizationObserver = yield* RunFinalizationService.RunFinalizationObserver;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stalled read (an unresponsive mount) must not hold the run's event stream.
    const readWithinDeadline = <A, E>(
      read: Effect.Effect<
        A,
        E,
        Path.Path | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >,
    ) =>
      read.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        // Detached: a stuck file open finishes uninterruptibly, so the deadline waits on the join.
        Effect.forkDetach,
        Effect.flatMap((read) =>
          Fiber.join(read).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.tap((sizes) =>
              Option.isNone(sizes) ? Effect.forkDetach(Fiber.interrupt(read)) : Effect.void,
            ),
          ),
        ),
        Effect.map(Option.getOrUndefined),
      );
    const readMediaSizes = (markdown: string, workspaceRoot: string) =>
      readWithinDeadline(readMessageMediaSizes(markdown, workspaceRoot));

    const writeFinalRunEvents = Effect.fn("RunExecutionService.writeFinalRunEvents")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly checkpointScope: OrchestrationV2CheckpointScope;
        readonly providerThread: OrchestrationV2ProviderThread;
        /** Set when the roster in `providerThread` was changed for this write. */
        readonly loadedFromBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
        readonly attempt: OrchestrationV2RunAttempt;
        readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
        readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
        readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
        readonly hasUnacceptedRequest?: (providerTurnId: ProviderTurnId) => Effect.Effect<boolean>;
        readonly openRunOwnedSubagents?: OpenRunOwnedSubagentProjection;
        readonly openRunOwnedSubagentsTerminal?: ProviderTerminalEvent;
        // Root turn snapshot written with the run when T3 ends the run itself.
        readonly abandonedProviderTurn?: OrchestrationV2ProviderTurn;
        // Stored root tool calls whose endings can no longer be recorded; nothing else ends them.
        readonly lostToolCalls?: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly openStreamedSteps?: OpenStreamedSteps | undefined;
        readonly handoffTool?: WorktreeHandoffTool;
        readonly restoredHandoffs?: ReadonlyArray<OrchestrationV2ContextHandoff>;
        readonly terminal: ProviderTerminalEvent;
        readonly completedAt?: DateTime.Utc;
        readonly failureItemPersisted: boolean;
        readonly refreshAfterTurn: Effect.Effect<void>;
        readonly writeIfRunCurrent?: {
          readonly activeAttemptId: RunAttemptId;
          readonly expectedStatus: OrchestrationV2Run["status"];
          readonly unlessInterruptRequested?: boolean;
        };
      }) {
        const completedAt = input.completedAt ?? (yield* DateTime.now);
        const finalizedAttempt: OrchestrationV2RunAttempt = {
          ...input.attempt,
          status: input.terminal.status,
          completedAt,
        };
        const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
        const buildRestoredHandoffEvents = () =>
          input.terminal.promptDropped === true &&
          input.restoredHandoffs !== undefined &&
          input.restoredHandoffs.length > 0
            ? Effect.forEach(input.restoredHandoffs, (handoff) =>
                Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: completedAt,
                  payload: { ...handoff, updatedAt: completedAt },
                })),
              )
            : Effect.succeed([]);
        const shouldFinalizeRun =
          input.shouldFinalizeRun === undefined ? true : yield* input.shouldFinalizeRun();
        if (!shouldFinalizeRun) {
          const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
          const unpairedInterruptEvents =
            input.terminal.status === "interrupted" &&
            (input.hasUnpairedRunInterruptRequest === undefined
              ? false
              : yield* input.hasUnpairedRunInterruptRequest())
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      reason:
                        input.loadRunInterruptReason === undefined
                          ? undefined
                          : yield* input.loadRunInterruptReason(),
                      completedAt,
                    }),
                  },
                ]
              : [];
          const earlyEvents = [...unpairedInterruptEvents, ...restoredHandoffEvents];
          if (earlyEvents.length > 0) {
            yield* eventSink.writeWithEffects({
              effects: [],
              events: earlyEvents,
            });
            yield* input.refreshAfterTurn;
          }
          return false;
        }
        // A provider can announce a running turn and then reject the prompt.
        if (input.terminal.promptDropped && input.run.restartContinuationOfRunId !== undefined) {
          yield* Effect.logWarning("orchestration-v2.restart-continuation.prompt-dropped", {
            threadId: input.run.threadId,
            sourceRunId: input.run.restartContinuationOfRunId,
            runId: input.run.id,
          });
        }
        const reason =
          input.terminal.status === "interrupted"
            ? ((input.loadRunInterruptReason === undefined
                ? undefined
                : yield* input.loadRunInterruptReason()) ?? input.terminal.reason)
            : undefined;
        // Codex reports a hook that stops the turn as completed. A cancel nobody here asked for
        // would otherwise end the run in silence; "broken" means the session itself closed.
        const providerStopReason =
          input.terminal.status === "completed"
            ? input.terminal.reason
            : input.terminal.status === "cancelled" &&
                input.terminal.threadDisposition === "reusable" &&
                !(yield* input.hasUnpairedRunInterruptRequest?.() ?? Effect.succeed(false)) &&
                !(yield* (
                  input.hasUnacceptedRequest?.(input.terminal.providerTurnId) ??
                  Effect.succeed(true)
                ))
              ? (input.terminal.reason ?? RUN_STOPPED_BY_PROVIDER_REASON)
              : undefined;
        const open = input.openRunOwnedSubagents ?? emptyOpenRunOwnedSubagentProjection();
        const hasOpenSubagentProjection =
          open.subagents.size > 0 ||
          open.turnItems.size > 0 ||
          open.childTurnItems.size > 0 ||
          open.nodes.size > 0;
        const subagentTerminal = input.openRunOwnedSubagentsTerminal ?? input.terminal;
        const cascadedSubagentEvents =
          isRunOwnedSubagentTerminalStatus(subagentTerminal.status) &&
          !childTurnsContinue(subagentTerminal) &&
          hasOpenSubagentProjection
            ? yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open,
                status: subagentTerminal.status,
                completedAt,
                allocateEventId,
              })
            : [];
        // The run settles now; turn-end checkpoint capture follows on this thread's effect lane.
        const persistedStatus = input.terminal.status;
        // The startup snapshot must not overwrite newer acknowledgements, successors, or Stop
        // barriers, nor the task a captain that took over the thread gave this run.
        const {
          delegatedCompletion: _delegatedCompletion,
          delegatedTaskId: _delegatedTaskId,
          ...runWithoutDelegation
        } = input.run;
        const finalizedRun: OrchestrationV2Run = {
          ...runWithoutDelegation,
          status: persistedStatus,
          completedAt,
          ...(input.terminal.status === "completed" && input.terminal.permissionDenied === true
            ? { permissionDenied: true as const }
            : {}),
        };
        const finalizedRootNode: OrchestrationV2ExecutionNode = {
          ...input.rootNode,
          status: persistedStatus,
          completedAt,
          checkpointScopeId: input.checkpointScope.id,
        };
        const finalizedProviderThread: OrchestrationV2ProviderThread = {
          ...input.providerThread,
          status: finalProviderThreadStatus(input.terminal.threadDisposition),
          updatedAt: completedAt,
        };
        const restoredHandoffEvents = yield* buildRestoredHandoffEvents();
        // Detaching can interrupt the tool before it can report success. Commit its outcome
        // with the handoff run so a racing Stop rejects both updates together.
        const handoffEvents: Array<OrchestrationV2DomainEvent> = [];
        if (input.handoffTool !== undefined) {
          const { item, node } = input.handoffTool;
          const common = {
            threadId: input.run.threadId,
            runId: input.run.id,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: completedAt,
          };
          if (node !== undefined) {
            handoffEvents.push({
              ...common,
              id: yield* allocateEventId(),
              type: "node.updated",
              nodeId: node.id,
              payload: { ...node, status: "completed", completedAt },
            });
          }
          handoffEvents.push({
            ...common,
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            payload: { ...item, status: "completed", completedAt, updatedAt: completedAt },
          });
        }
        const runEventId = yield* allocateEventId();
        const nodeEventId = yield* allocateEventId();
        const providerThreadEventId = yield* allocateEventId();
        const checkpointCaptureCommandId = CommandId.make(
          `command:effect:checkpoint.capture:${input.run.id}`,
        );
        // Every settled run, failed or stopped included, captures a rollback point for the next message; enqueue before later starts on this effect lane.
        const finalization = {
          // Stored usage is never older than this run's snapshot, and a report that arrived
          // after the turn settled may only be in the store.
          keepStoredContextUsage: true,
          effects: [
            {
              id: `effect:checkpoint.capture:${input.run.id}`,
              commandId: checkpointCaptureCommandId,
              threadId: input.run.threadId,
              request: {
                type: "checkpoint.capture" as const,
                runId: input.run.id,
                scopeId: input.checkpointScope.id,
              },
            },
          ],
          events: [
            ...cascadedSubagentEvents,
            ...handoffEvents,
            ...(yield* interruptLostToolCalls({
              run: input.run,
              toolCalls: input.lostToolCalls ?? [],
              completedAt,
              allocateEventId,
            })),
            ...(input.openStreamedSteps === undefined
              ? []
              : yield* interruptStreamedSteps({
                  run: input.run,
                  steps: input.openStreamedSteps,
                  completedAt,
                  allocateEventId,
                })),
            ...(input.abandonedProviderTurn === undefined
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "provider-turn.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: input.abandonedProviderTurn,
                  },
                ]),
            {
              id: yield* allocateEventId(),
              type: "run-attempt.updated" as const,
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedAttempt,
            },
            ...(input.terminal.status === "interrupted"
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      reason,
                      completedAt,
                    }),
                  },
                ]
              : []),
            ...(providerStopReason !== undefined
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: {
                      id: idAllocator.derive.runSignalTurnItem({
                        runId: input.run.id,
                        // A Stop stored later replaces this row when the checkpoint settles it.
                        signal:
                          input.terminal.status === "cancelled"
                            ? "interrupt-result"
                            : PROVIDER_STOP_REASON_SIGNAL,
                      }),
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: input.rootNode.providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: input.run.ordinal * 100 + 98,
                      status: "completed" as const,
                      title: "Stopped by the provider",
                      startedAt: completedAt,
                      completedAt,
                      updatedAt: completedAt,
                      type: "system_notice" as const,
                      level: "warning" as const,
                      message: providerStopReason,
                    },
                  },
                ]
              : []),
            ...(input.terminal.status === "failed" && !input.failureItemPersisted
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeProviderFailureTurnItem({
                      ...(input.terminal.failureItemId === undefined
                        ? {}
                        : { id: input.terminal.failureItemId }),
                      driver: input.terminal.driver,
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerThreadId: input.terminal.providerThreadId,
                      providerTurnId: input.terminal.providerTurnId,
                      itemOrdinal: input.terminal.failureItemOrdinal,
                      failure: input.terminal.failure,
                      occurredAt: completedAt,
                    }),
                  },
                ]
              : []),
            {
              id: runEventId,
              type: "run.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRun,
            },
            {
              id: nodeEventId,
              type: "node.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRootNode,
            },
            {
              id: providerThreadEventId,
              type: "provider-thread.updated",
              threadId: input.run.threadId,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedProviderThread,
            },
            ...restoredHandoffEvents,
          ],
        } satisfies Parameters<typeof eventSink.writeWithEffects>[0];
        if (input.writeIfRunCurrent !== undefined) {
          const result = yield* eventSink.writeIfRunCurrent({
            threadId: input.run.threadId,
            runId: input.run.id,
            activeAttemptId: input.writeIfRunCurrent.activeAttemptId,
            expectedStatus: input.writeIfRunCurrent.expectedStatus,
            ...(input.writeIfRunCurrent.unlessInterruptRequested === true
              ? {
                  unlessInterruptRequested: {
                    requestId: idAllocator.derive.runSignalTurnItem({
                      runId: input.run.id,
                      signal: "interrupt-request",
                    }),
                    resultId: idAllocator.derive.runSignalTurnItem({
                      runId: input.run.id,
                      signal: "interrupt-result",
                    }),
                  },
                }
              : {}),
            events: finalization.events,
            effects: finalization.effects,
            // A failed attempt can leave a steer waiting forever ahead of its checkpoint.
            ...(persistedStatus === "failed"
              ? {
                  cancelUnsettledEffects: {
                    effectTypes: ["provider-turn.steer"],
                    reason: `Run ${input.run.id} failed during steer delivery.`,
                  },
                }
              : {}),
            keepStoredContextUsage: true,
            // An older run can store the end of its background work after this run read the roster.
            loadedFromBackgroundTasks:
              input.loadedFromBackgroundTasks ?? input.providerThread.pendingBackgroundTasks ?? [],
          });
          if (!result.committed) {
            if (restoredHandoffEvents.length > 0) {
              yield* eventSink.writeWithEffects({
                effects: [],
                events: restoredHandoffEvents,
              });
              yield* input.refreshAfterTurn;
            }
            return false;
          }
        } else {
          yield* eventSink.writeWithEffects(finalization);
        }
        yield* turnAnalytics.runSettled({
          runId: input.run.id,
          status: input.terminal.status,
          completedAt,
          childrenRunning: hasOpenSubagentProjection && cascadedSubagentEvents.length === 0,
          ...(input.terminal.failure == null
            ? {}
            : {
                failureClass: input.terminal.failure.class,
                failureCode: input.terminal.failure.code,
              }),
        });
        yield* input.refreshAfterTurn;
        return true;
      },
    );

    const captureRunBaseline = Effect.fn("RunExecutionService.captureBaseline")(function* (
      input: RunBaselineInput,
    ) {
      // Side chats share the parent's worktree; a snapshot would capture the parent's edits.
      if (input.appThread.lineage.sideChat === true) return;
      yield* checkpointService
        .captureBaseline({
          scope: input.checkpointScope,
          ordinalWithinScope: Math.max(0, input.run.ordinal - 1),
          sourceOrdinalWithinScope: input.sourceOrdinalWithinScope,
          thread: input.appThread,
          folders: input.folders,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  "orchestration V2 checkpoint baseline capture failed; starting provider without a baseline",
                  { runId: input.run.id, cause },
                ),
          ),
        );
    });

    return RunExecutionServiceV2.of({
      forkBaseline: (input) =>
        captureRunBaseline(input).pipe(
          Effect.forkChild({ startImmediately: true }),
          Effect.map(Fiber.join),
        ),
      startRootRun: Effect.fn("RunExecutionService.startRootRun")(function* (input) {
        const rootTurnOrigin: ProviderUsageAnalytics.ProviderTurnOrigin = {
          createdBy: input.message.createdBy,
          creationSource: input.message.creationSource,
          scheduled: input.message.scheduledTaskId !== undefined,
          subagent: input.appThread.lineage.relationshipToParent === "subagent",
        };
        // Startup failure and stream shutdown can report the same attempt.
        const refreshAfterTurn = yield* Effect.cached(
          finalizationObserver.refreshAfterTurn(input.appThread.projectId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to refresh pull requests after run termination", {
                threadId: input.run.threadId,
                runId: input.run.id,
                cause,
              }),
            ),
          ),
        );
        const failedProviderTurnId =
          input.attempt.providerTurnId ??
          idAllocator.derive.providerTurn({
            driver: input.providerThread.driver,
            nativeTurnId: `failed:${input.attempt.id}`,
          });
        const makeFailedTerminalEvent = (
          failure: OrchestrationV2ProviderFailure,
          failureItemOrdinal: number,
        ): ProviderTerminalEvent => ({
          type: "turn.terminal",
          driver: input.providerThread.driver,
          providerThreadId: input.providerThread.id,
          providerTurnId: failedProviderTurnId,
          runOrdinal: input.run.ordinal,
          failureItemOrdinal,
          status: "failed",
          failure,
          threadDisposition: "reusable",
        });
        const loadProviderThread = Effect.gen(function* () {
          if (input.loadPendingBackgroundTasks === undefined) return input.providerThread;
          const pendingBackgroundTasks = yield* input.loadPendingBackgroundTasks();
          return { ...input.providerThread, pendingBackgroundTasks };
        });
        const responseStreamingMode = yield* Effect.gen(function* () {
          const responseStreamingMode = yield* serverSettings.getSettings.pipe(
            Effect.map(
              (settings) =>
                resolveProjectSettings(settings, input.appThread.projectId).settings
                  .responseStreamingMode,
            ),
          );
          yield* input.baseline ?? captureRunBaseline(input);
          if (
            input.shouldStartProviderTurn !== undefined &&
            !(yield* input.shouldStartProviderTurn())
          ) {
            return null;
          }
          return responseStreamingMode;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              yield* Effect.logError("orchestration V2 run preparation failed", {
                runId: input.run.id,
                cause,
              });
              yield* writeFinalRunEvents({
                run: input.run,
                rootNode: input.rootNode,
                checkpointScope: input.checkpointScope,
                providerThread: yield* loadProviderThread,
                attempt: input.attempt,
                terminal: makeFailedTerminalEvent(
                  makeProviderFailure({
                    cause: Cause.squash(cause),
                    message: "Run preparation failed.",
                    class: "unknown",
                  }),
                  input.providerTurnOrdinal * 100 + 1,
                ),
                failureItemPersisted: false,
                refreshAfterTurn,
                writeIfRunCurrent: {
                  activeAttemptId: input.attemptId,
                  expectedStatus: "running",
                },
              });
              return null;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new RunExecutionStartError({
                commandId: input.commandId,
                runId: input.run.id,
                cause,
              }),
          ),
        );
        if (responseStreamingMode === null) {
          return;
        }
        const terminalEvent = yield* Ref.make<ProviderTerminalEvent | null>(null);
        const terminalObservedAt = yield* Ref.make<DateTime.Utc | null>(null);
        const latestTurnItemOrdinal = yield* Ref.make(input.providerTurnOrdinal * 100);
        const latestProviderThread = yield* Ref.make(input.providerThread);
        const latestRootProviderTurn = yield* Ref.make<OrchestrationV2ProviderTurn | null>(null);
        // Later root turns in one attempt are provider continuations, such as Codex goal turns.
        let firstRootProviderTurnId: ProviderTurnId | undefined;
        const analyticsContext = {
          runId: input.run.id,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimePolicy.runtimeMode,
          interactionMode: input.runtimePolicy.interactionMode,
          origin: rootTurnOrigin,
          ...(input.run.restartContinuationOfRunId === undefined
            ? {}
            : { restartContinuation: true }),
        } satisfies ProviderUsageAnalytics.ProviderTurnAnalyticsContext;
        if (input.attempt.reason === "initial") {
          yield* turnAnalytics.runStarted({
            runId: input.run.id,
            driver: input.providerThread.driver,
            context: { ...analyticsContext, segment: "initial" },
          });
        }
        const routeIdentity: ProviderEventRouteIdentity = {
          threadId: input.run.threadId,
          runId: input.run.id,
          attemptId: input.attempt.id,
          providerThreadId: input.providerThread.id,
        };
        const eventSubscription =
          input.session.subscribeEvents === undefined
            ? { events: input.session.events, close: Effect.void }
            : yield* input.session.subscribeEvents(
                input.session.providerSession.capabilities.sessions
                  .supportsMultipleProviderThreadsPerSession
                  ? makeProviderSnapshotFilter(
                      routeIdentity,
                      input.relatedThreadIds,
                      input.attempt.providerTurnId,
                    )
                  : undefined,
              );
        const inheritedBackgroundTurnItems = yield* (
          input.loadInheritedBackgroundTurnItems?.() ?? Effect.succeed([])
        ).pipe(
          Effect.onError(() => eventSubscription.close),
          Effect.mapError(
            (cause) =>
              new RunExecutionStartError({
                commandId: input.commandId,
                runId: input.run.id,
                cause,
              }),
          ),
        );
        const inheritedBackgroundTurnItemsById = new Map(
          inheritedBackgroundTurnItems.map((item) => [item.id, item.runId]),
        );
        const eventRouting = yield* Ref.make<ProviderEventRoutingState>(
          makeProviderEventRoutingState({
            identity: routeIdentity,
            inheritedBackgroundTurnItems,
            providerTurnId: input.attempt.providerTurnId,
            ...(input.relatedThreadIds === undefined
              ? {}
              : { relatedThreadIds: input.relatedThreadIds }),
            ...(input.relatedProviderThreadIds === undefined
              ? {}
              : { relatedProviderThreadIds: input.relatedProviderThreadIds }),
          }),
        );
        const rootTerminalSeen = yield* Ref.make(false);
        const rootRunFinalized = yield* Ref.make(false);
        const providerThreadOwnerLost = yield* Ref.make(false);
        const pendingBackgroundProviderTurns = new Set<ProviderTurnId>();
        const activeChildProviderTurns = yield* Ref.make<ReadonlySet<ProviderTurnId>>(new Set());
        const activeChildSubagents = yield* Ref.make<ReadonlyMap<NodeId, ThreadId>>(new Map());
        const activeBackgroundTurnItems = yield* Ref.make<
          ReadonlySet<OrchestrationV2TurnItem["id"]>
        >(new Set(inheritedBackgroundTurnItemsById.keys()));
        const openRunOwnedSubagents = yield* Ref.make(emptyOpenRunOwnedSubagentProjection());
        // Open tool calls on the root thread, to end from their stored rows if the runtime is lost.
        const openRootToolCalls = new Map<TurnItemId, NodeId | null>();
        // The last stored root snapshot still reports background work, by flag or task roster.
        let rootSnapshotPendingWork = false;
        // Owned child threads whose last snapshot reported pending work, such as a queued native
        // continuation. Unlike the root's, these must hold the stream past owner loss.
        const childSnapshotPendingWork = new Set<ProviderThreadId>();
        let rootTurnOwnershipChecked = false;
        const promptAccepted = yield* Deferred.make<boolean>();
        const compact =
          input.message.attachments.length === 0 &&
          input.message.text.trim().toLowerCase() === "/compact";
        const startTimeout =
          isDelegatedAppThread(input.appThread) && !compact
            ? yield* Deferred.make<never, DelegateLaunches.DelegatedTurnStartTimeout>()
            : undefined;
        const usage = makeTurnUsageCheckpoints();
        // The turn and threshold whose background compaction trigger was last stored at once.
        let compactionTrigger: string | undefined;
        const assistantStreaming = makeAssistantStreamingFilter(responseStreamingMode);
        // Set when ingestion ends or finalization settles the run's open items, which a later
        // streaming snapshot must not reopen.
        let idleFlushClosed = false;
        // Adapters report the ended turn before their turn.terminal. A continuation turn that starts
        // running makes this false again.
        const rootTurnReportedEnded = Effect.gen(function* () {
          if ((yield* Ref.get(terminalEvent)) !== null) return true;
          const turn = yield* Ref.get(latestRootProviderTurn);
          return turn !== null && isTerminalProviderTurnStatus(turn.status);
        });
        const eventArrivals = yield* Queue.sliding<void>(1);
        // From the first held write on, later events of this stream can be stale when stored too.
        let writesDelayed = false;
        const retryStorageUnavailable = <A, E, R>(
          write: Effect.Effect<A, E, R>,
          logMessage: string,
          retryDelayMs = 1_000,
        ): Effect.Effect<A, E, R> =>
          write.pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause) && isStorageUnavailable(cause),
              (cause) =>
                Effect.gen(function* () {
                  // One warning per held write: repeating it would flood the same full disk.
                  if (retryDelayMs === 1_000) {
                    yield* Effect.logWarning(logMessage, {
                      runId: input.run.id,
                      retrying: true,
                      cause,
                    });
                  }
                  writesDelayed = true;
                  yield* Effect.raceFirst(
                    Effect.sleep(Duration.millis(retryDelayMs)),
                    Queue.take(eventArrivals),
                  );
                  return yield* retryStorageUnavailable(
                    write,
                    logMessage,
                    Math.min(retryDelayMs * 2, 30_000),
                  );
                }),
            ),
          );
        const workspaceHandedOff = Effect.suspend(() =>
          input.shouldFinalizeRun === undefined || input.hasWorkspaceMoved === undefined
            ? Effect.succeed(false)
            : input.hasWorkspaceMoved(),
        );
        const finalizeRootRun = Effect.fn("RunExecutionService.finalizeRootRun")(function* (
          terminal: ProviderTerminalEvent,
          completedAt: DateTime.Utc,
          abandonedProviderTurn?: OrchestrationV2ProviderTurn,
        ) {
          if (yield* Ref.get(rootRunFinalized)) {
            return;
          }
          const providerThread = yield* Ref.get(latestProviderThread);
          const openSubagents = yield* Ref.get(openRunOwnedSubagents);
          const writeTerminal = Effect.fnUntraced(
            function* (settledTerminal: ProviderTerminalEvent) {
              const completingHandoff =
                terminal.status === "interrupted" && settledTerminal.status === "completed";
              const handoffTool =
                completingHandoff && input.loadWorktreeHandoffTool !== undefined
                  ? yield* input.loadWorktreeHandoffTool(terminal.providerTurnId)
                  : undefined;
              const restoredHandoffs =
                settledTerminal.promptDropped === true &&
                input.loadDroppedInlineHandoffs !== undefined
                  ? yield* input.loadDroppedInlineHandoffs()
                  : undefined;
              return yield* writeFinalRunEvents({
                run: input.run,
                rootNode: input.rootNode,
                checkpointScope: input.checkpointScope,
                providerThread,
                attempt: input.attempt,
                ...(input.shouldFinalizeRun === undefined
                  ? {}
                  : {
                      shouldFinalizeRun: input.shouldFinalizeRun,
                      // Stop may commit between the ownership read and this
                      // terminal write. Gate the events and checkpoint together.
                      writeIfRunCurrent: {
                        activeAttemptId: input.attempt.id,
                        expectedStatus: "running" as const,
                        unlessInterruptRequested: completingHandoff,
                      },
                    }),
                ...(input.hasUnpairedRunInterruptRequest === undefined
                  ? {}
                  : {
                      hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
                    }),
                ...(input.loadRunInterruptReason === undefined
                  ? {}
                  : { loadRunInterruptReason: input.loadRunInterruptReason }),
                ...(input.hasUnacceptedRequest === undefined
                  ? {}
                  : { hasUnacceptedRequest: input.hasUnacceptedRequest }),
                openRunOwnedSubagents: openSubagents,
                openRunOwnedSubagentsTerminal: terminal,
                ...(handoffTool === undefined ? {} : { handoffTool }),
                ...(abandonedProviderTurn === undefined ? {} : { abandonedProviderTurn }),
                ...(restoredHandoffs === undefined ? {} : { restoredHandoffs }),
                terminal: settledTerminal,
                completedAt,
                failureItemPersisted: settledTerminal.status === "failed",
                refreshAfterTurn,
              });
            },
            (effect) =>
              effect.pipe(
                Effect.mapError(
                  (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              ),
          );
          // A workspace handoff detaches the session and stops the turn that asked
          // for it: the run completes, while its native subagents still settle
          // as interrupted. The completed write refuses in the same transaction
          // as a stored Stop request, so a racing Stop stays authoritative.
          const settle = Effect.gen(function* () {
            const handedOff = terminal.status === "interrupted" && (yield* workspaceHandedOff);
            if (!handedOff || !(yield* writeTerminal({ ...terminal, status: "completed" }))) {
              yield* writeTerminal(terminal);
            }
          });
          yield* retryStorageUnavailable(
            settle,
            "orchestration V2 root run finalization write failed",
          );
          if (isRunOwnedSubagentTerminalStatus(terminal.status) && !childTurnsContinue(terminal)) {
            yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
            idleFlushClosed = true;
          }
          yield* Ref.set(rootRunFinalized, true);
        });
        // The stored rows of the work this run still tracks as open on the given threads.
        const loadTrackedWork = Effect.fn("RunExecutionService.loadTrackedWork")(function* (
          threadIds: Iterable<ThreadId>,
        ) {
          const open = yield* Ref.get(openRunOwnedSubagents);
          const subagents = new Map<NodeId, OrchestrationV2Subagent>();
          const nodes = new Map<NodeId, OrchestrationV2ExecutionNode>();
          const turnItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
          if (input.loadUnsettledWork === undefined) return { subagents, nodes, turnItems };
          const trackedItemIds = new Set<TurnItemId>([
            ...openRootToolCalls.keys(),
            ...open.childTurnItems.keys(),
            ...[...open.turnItems.values()].map((item) => item.id),
          ]);
          for (const threadId of new Set(threadIds)) {
            const stored = yield* input.loadUnsettledWork(
              threadId,
              [...open.nodes.values(), ...open.subagents.values()]
                .filter((record) => record.threadId === threadId)
                .map((record) => record.id),
            );
            for (const subagent of stored.subagents) {
              if (open.subagents.has(subagent.id) && !isSettledSubagentStatus(subagent.status)) {
                subagents.set(subagent.id, subagent);
              }
            }
            for (const node of stored.nodes) {
              if (open.nodes.has(node.id) && isOpenExecutionNodeStatus(node.status)) {
                nodes.set(node.id, node);
              }
            }
            for (const item of stored.turnItems) {
              if (trackedItemIds.has(item.id) && !isSettledTurnItemStatus(item.status)) {
                turnItems.set(item.id, item);
              }
            }
          }
          return { subagents, nodes, turnItems };
        });
        const loadLostRootToolCalls = loadTrackedWork([input.run.threadId]).pipe(
          Effect.map(({ turnItems }) =>
            [...turnItems.values()].filter((item) => openRootToolCalls.has(item.id)),
          ),
        );
        // Subagents and tool calls that outlived the root run die with the provider runtime. Stop
        // can settle them meanwhile, so each write holds only while its stored row is unchanged.
        const endWorkLostAfterRootRun = Effect.fn("RunExecutionService.endWorkLostAfterRootRun")(
          function* (completedAt: DateTime.Utc) {
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId: input.run.threadId });
            const open = yield* Ref.get(openRunOwnedSubagents);
            const stored = yield* loadTrackedWork([
              input.run.threadId,
              ...[
                ...open.subagents.values(),
                ...open.nodes.values(),
                ...open.childTurnItems.values(),
              ].map((record) => record.threadId),
            ]);
            for (const subagent of stored.subagents.values()) {
              const subagentItemId = open.turnItems.get(subagent.id)?.id;
              const subagentItem =
                subagentItemId === undefined ? undefined : stored.turnItems.get(subagentItemId);
              const events = yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open: {
                  subagents: new Map([[subagent.id, subagent]]),
                  turnItems: new Map(
                    subagentItem?.type === "subagent" ? [[subagent.id, subagentItem]] : [],
                  ),
                  childTurnItems: new Map(
                    [...stored.turnItems].filter(
                      ([id, item]) =>
                        open.childTurnItems.has(id) && item.threadId === subagent.childThreadId,
                    ),
                  ),
                  nodes: new Map(
                    [...stored.nodes].filter(
                      ([id, node]) =>
                        id === subagent.id || node.threadId === subagent.childThreadId,
                    ),
                  ),
                  linkedChildThreadIds: new Set(
                    subagent.childThreadId === null ? [] : [subagent.childThreadId],
                  ),
                },
                status: "failed",
                completedAt,
                allocateEventId,
              });
              yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
            }
            for (const toolCall of stored.turnItems.values()) {
              if (!openRootToolCalls.has(toolCall.id)) continue;
              yield* eventSink.writeIfTurnItemUnchanged({
                expected: toolCall,
                events: yield* interruptLostToolCalls({
                  run: input.run,
                  toolCalls: [toolCall],
                  completedAt,
                  allocateEventId,
                }),
              });
            }
            yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
            openRootToolCalls.clear();
          },
          (effect) =>
            effect.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning(
                    "orchestration V2 failed to end work lost with the provider runtime",
                    { runId: input.run.id, cause },
                  ),
              ),
            ),
        );
        // Runs for every provider event, including streamed text updates; avoid a per-event span.
        // Failure recovery needs the last committed set of open tools and child work.
        const trackChildLifecycle = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterEvent,
          deliverable: boolean,
        ) {
          const routing = yield* Ref.get(eventRouting);
          if (event.type === "provider_turn.updated") {
            const isRoot =
              event.providerTurn.runAttemptId === input.attempt.id ||
              event.providerTurn.id === routing.rootProviderTurnId;
            if (!isRoot) {
              yield* Ref.update(activeChildProviderTurns, (current) => {
                const next = new Set(current);
                if (isTerminalProviderTurnStatus(event.providerTurn.status)) {
                  next.delete(event.providerTurn.id);
                } else {
                  next.add(event.providerTurn.id);
                }
                return next;
              });
            }
          }
          if (event.type === "subagent.updated") {
            const belongsToRootRun = event.subagent.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.subagent.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.subagent.threadId);
            if (belongsToRootRun || belongsToOwnedChildThread) {
              yield* Ref.update(activeChildSubagents, (current) => {
                const next = new Map(current);
                if (isSettledSubagentStatus(event.subagent.status)) {
                  next.delete(event.subagent.id);
                } else {
                  next.set(event.subagent.id, event.subagent.threadId);
                }
                return next;
              });
            }
            // Preserve childThreadId linkage for the root-run lifetime even after the subagent
            // row terminalizes, so open child-thread nodes can still be proven linked on a
            // later root interrupt. A provider records nested native subagents on the child
            // thread, runless; they die with this run too.
            if (
              belongsToRootRun ||
              (belongsToOwnedChildThread &&
                event.subagent.runId === null &&
                event.subagent.origin === "provider_native")
            ) {
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const withLink = withLinkedChildThreadId(current, event.subagent.childThreadId);
                const subagents = new Map(withLink.subagents);
                if (isSettledSubagentStatus(event.subagent.status)) {
                  subagents.delete(event.subagent.id);
                } else {
                  subagents.set(event.subagent.id, event.subagent);
                }
                return { ...withLink, subagents };
              });
            }
          }
          if (event.type === "node.updated") {
            const belongsToRootSubagent =
              event.node.kind === "subagent" && event.node.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.node.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.node.threadId);
            if (
              !belongsToRootSubagent &&
              !(
                belongsToOwnedChildThread &&
                (event.node.runId === null || event.node.runId === input.run.id)
              )
            ) {
              return;
            }
            yield* Ref.update(openRunOwnedSubagents, (current) => {
              const nodes = new Map(current.nodes);
              if (isOpenExecutionNodeStatus(event.node.status)) {
                nodes.set(event.node.id, event.node);
              } else {
                nodes.delete(event.node.id);
              }
              return { ...current, nodes };
            });
          }
          if (event.type === "turn_item.updated") {
            const belongsToRootRun = event.turnItem.runId === input.run.id;
            const belongsToOwnedChildThread =
              event.turnItem.threadId !== input.run.threadId &&
              routing.ownedThreadIds.has(event.turnItem.threadId);
            const belongsToInheritedBackgroundItem =
              event.turnItem.threadId === input.run.threadId &&
              event.turnItem.runId !== null &&
              inheritedBackgroundTurnItemsById.get(event.turnItem.id) === event.turnItem.runId;
            if (
              backgroundCapableTurnItemTypes.has(event.turnItem.type) &&
              (belongsToRootRun || belongsToOwnedChildThread || belongsToInheritedBackgroundItem)
            ) {
              yield* Ref.update(activeBackgroundTurnItems, (current) => {
                const next = new Set(current);
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  next.delete(event.turnItem.id);
                } else {
                  next.add(event.turnItem.id);
                }
                return next;
              });
              if (isSettledTurnItemStatus(event.turnItem.status)) {
                openRootToolCalls.delete(event.turnItem.id);
              }
            }
            if (
              belongsToOwnedChildThread &&
              (event.turnItem.runId === null || belongsToRootRun) &&
              deliverable
            ) {
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const childTurnItems = new Map(current.childTurnItems);
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  childTurnItems.delete(event.turnItem.id);
                } else {
                  childTurnItems.set(event.turnItem.id, event.turnItem);
                }
                return { ...current, childTurnItems };
              });
            }
            if (belongsToRootRun && event.turnItem.type === "subagent") {
              const subagentItem = event.turnItem;
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const withLink = withLinkedChildThreadId(current, subagentItem.childThreadId);
                const turnItems = new Map(withLink.turnItems);
                if (isSettledTurnItemStatus(subagentItem.status)) {
                  turnItems.delete(subagentItem.subagentId);
                } else {
                  turnItems.set(subagentItem.subagentId, subagentItem);
                }
                return { ...withLink, turnItems };
              });
            }
          }
        }, eventSink.afterProviderCommit);
        const agentTurnsSettled = Effect.gen(function* () {
          if (!(yield* Ref.get(rootTerminalSeen))) {
            return false;
          }
          const terminal = yield* Ref.get(terminalEvent);
          if (
            terminal !== null &&
            terminal.status !== "completed" &&
            !childTurnsContinue(terminal)
          ) {
            return true;
          }
          if (pendingBackgroundProviderTurns.size > 0) {
            return false;
          }
          const childProviderTurns = yield* Ref.get(activeChildProviderTurns);
          if (childProviderTurns.size > 0) {
            return false;
          }
          const childSubagents = yield* Ref.get(activeChildSubagents);
          return childSubagents.size === 0;
        });
        // Claude background Bash has no turn-item projection. Use only the
        // thread-scoped probe: session-wide pending work (siblings, wake
        // buffers, session subagents) must not pin this root subscription.
        const threadHasPendingBackgroundWork = Effect.gen(function* () {
          // The live probe reads adapter state, which can be ahead of the events consumed here.
          if (rootSnapshotPendingWork) {
            return true;
          }
          if (input.session.hasPendingBackgroundWorkForThread === undefined) {
            return false;
          }
          return yield* input.session
            .hasPendingBackgroundWorkForThread(yield* Ref.get(latestProviderThread))
            .pipe(Effect.catchCause(() => Effect.succeed(false)));
        });
        const shouldStopProviderEventIngestion = Effect.gen(function* () {
          if (!(yield* agentTurnsSettled)) {
            return false;
          }
          const terminal = yield* Ref.get(terminalEvent);
          if (
            terminal !== null &&
            terminal.status !== "completed" &&
            !childTurnsContinue(terminal)
          ) {
            // A failed turn can leave background work running in a live provider process.
            return (
              terminal.status !== "failed" ||
              (yield* Ref.get(providerThreadOwnerLost)) ||
              !(yield* threadHasPendingBackgroundWork)
            );
          }
          // Newly owned items depend on adapters emitting a non-terminal event before the root
          // terminal. Owner loss (a newer run claimed lastRunOrdinal) must not close this stream
          // while these sets are non-empty: turn_item.updated writes are not ownership-gated, so
          // late completions still land.
          const backgroundItems = yield* Ref.get(activeBackgroundTurnItems);
          if (backgroundItems.size > 0 || childSnapshotPendingWork.size > 0) {
            return false;
          }
          if (yield* Ref.get(providerThreadOwnerLost)) {
            return true;
          }
          return !(yield* threadHasPendingBackgroundWork);
        });
        // Held text writes nothing, so its item would take a position only
        // when finally written, behind every item that began after it.
        const reservedHeldTurnItemIds = new Set<TurnItemId>();
        const storedCallIds = new Set<TurnItemId>();
        // Text items the provider has not closed, by thread, as of the last event read from the
        // stream. The filter cannot answer this: it has not seen snapshots still queued.
        const openTextItems = new Map<TurnItemId, ThreadId>();
        // Ends once the root turn and the children it drives settle. Background commands such
        // as a dev server keep this consumer alive afterwards and must not pin preview focus.
        const endPreviewActivity = yield* previewAgentActivity.begin(input.run.threadId);
        // Per-event routing and lifecycle bookkeeping share the run's tracing boundary.
        // A finished reply records its images' sizes once, so clients reserve their space on
        // first render instead of resizing rows as each asset URL arrives.
        const withMessageMediaSizes = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterEvent,
        ) {
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            !event.message.streaming &&
            event.message.mediaSizes === undefined
          ) {
            const mediaSizes = yield* readMediaSizes(event.message.text, input.checkpointScope.cwd);
            return mediaSizes === undefined
              ? event
              : { ...event, message: { ...event.message, mediaSizes } };
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            !event.turnItem.streaming &&
            event.turnItem.mediaSizes === undefined
          ) {
            const mediaSizes = yield* readMediaSizes(
              event.turnItem.text,
              input.checkpointScope.cwd,
            );
            return mediaSizes === undefined
              ? event
              : { ...event, turnItem: { ...event.turnItem, mediaSizes } };
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.status === "completed" &&
            event.turnItem.viewedImagePath !== undefined &&
            event.turnItem.viewedImageDimensions === undefined
          ) {
            const viewedImageDimensions = yield* readWithinDeadline(
              readViewedImageSize(event.turnItem.viewedImagePath, input.checkpointScope.cwd),
            );
            return viewedImageDimensions
              ? { ...event, turnItem: { ...event.turnItem, viewedImageDimensions } }
              : event;
          }
          return event;
        });
        const routeEvent = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterEvent,
        ) {
          const previous = yield* Ref.get(eventRouting);
          const [accepted, routing] = routeProviderEvent(event, routeIdentity, previous);
          yield* Ref.set(eventRouting, routing);
          const moved =
            event.type === "subagent.updated"
              ? { id: event.subagent.id, childThreadId: event.subagent.childThreadId }
              : event.type === "app_thread.created"
                ? { id: null, childThreadId: event.appThread.id }
                : null;
          if (
            moved !== null &&
            moved.childThreadId !== null &&
            previous.ownedThreadIds.has(moved.childThreadId) &&
            !routing.ownedThreadIds.has(moved.childThreadId)
          ) {
            const detached = yield* Ref.modify(openRunOwnedSubagents, (current) => {
              const subagentIds = new Set(moved.id === null ? [] : [moved.id]);
              for (const subagent of current.subagents.values()) {
                if (subagent.threadId === moved.childThreadId) subagentIds.add(subagent.id);
              }
              const childTurnItems = new Map(
                [...current.childTurnItems].filter(
                  ([, item]) => item.threadId !== moved.childThreadId,
                ),
              );
              const turnItems = new Map(current.turnItems);
              if (moved.id !== null) turnItems.delete(moved.id);
              const detachedItems = new Set(
                [...current.childTurnItems.values(), ...current.turnItems.values()]
                  .filter(
                    (item) =>
                      item.threadId === moved.childThreadId ||
                      (moved.id !== null && item.nodeId === moved.id),
                  )
                  .map((item) => item.id),
              );
              return [
                { itemIds: detachedItems, subagentIds },
                {
                  subagents: new Map([...current.subagents].filter(([id]) => !subagentIds.has(id))),
                  turnItems,
                  childTurnItems,
                  nodes: new Map(
                    [...current.nodes].filter(
                      ([id, node]) => id !== moved.id && node.threadId !== moved.childThreadId,
                    ),
                  ),
                  linkedChildThreadIds: new Set(
                    [...current.linkedChildThreadIds].filter((id) => id !== moved.childThreadId),
                  ),
                },
              ];
            });
            yield* Ref.update(
              activeChildSubagents,
              (current) =>
                new Map(
                  [...current].filter(
                    ([id, threadId]) =>
                      !detached.subagentIds.has(id) && threadId !== moved.childThreadId,
                  ),
                ),
            );
            yield* Ref.update(
              activeChildProviderTurns,
              (current) => new Set([...current].filter((id) => routing.ownedProviderTurns.has(id))),
            );
            for (const id of pendingBackgroundProviderTurns) {
              if (!routing.ownedProviderTurns.has(id)) {
                pendingBackgroundProviderTurns.delete(id);
              }
            }
            // Routing now rejects the moved thread's snapshots, so none would clear its entry.
            for (const id of childSnapshotPendingWork) {
              if (!routing.ownedProviderThreadIds.has(id)) childSnapshotPendingWork.delete(id);
            }
            yield* Ref.update(
              activeBackgroundTurnItems,
              (current) => new Set([...current].filter((id) => !detached.itemIds.has(id))),
            );
          }
          return { event, accepted };
        });
        const timedRetries = new Map<string, number>();
        // Once the provider has reported the root turn ended (or the run has finalized), a transient
        // storage outage holds the stream in order instead of failing a completed turn or
        // stranding children it still tracks; after finalization, permanent write errors are skipped.
        // Untraced: wraps every delivered provider event.
        const outliveFailedWrite = Effect.fnUntraced(function* <E, R>(
          write: Effect.Effect<number, E, R>,
        ) {
          const finalized = yield* Ref.get(rootRunFinalized);
          if (!finalized && !(yield* rootTurnReportedEnded)) {
            return yield* write;
          }
          const logMessage = finalized
            ? "orchestration V2 provider event write failed after its run ended"
            : "orchestration V2 terminal event write failed";
          return yield* retryStorageUnavailable(write, logMessage).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause) && finalized,
              (cause) =>
                Effect.logWarning(logMessage, {
                  runId: input.run.id,
                  retrying: false,
                  cause,
                }).pipe(Effect.as(0)),
            ),
          );
        });
        // Per-event ingestion avoids adding a span for every provider snapshot.
        const storeDelivered = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterEvent,
          deliveredEvent: ProviderAdapter.ProviderAdapterEvent,
        ) {
          const rootTerminalAlreadySeen = yield* Ref.get(rootTerminalSeen);
          const isRootProviderThreadUpdate =
            event.type === "provider_thread.updated" &&
            event.providerThread.id === input.providerThread.id;
          const nativeChildTurn =
            event.type === "provider_turn.updated" &&
            event.providerTurn.providerThreadId !== input.providerThread.id;
          // A root turn may report only its turn.terminal, which the ingestor turns into its update.
          const rootProviderTurnId =
            event.type === "turn.terminal"
              ? event.providerTurnId
              : event.type === "provider_turn.updated" && !nativeChildTurn
                ? event.providerTurn.id
                : undefined;
          firstRootProviderTurnId ??= rootProviderTurnId;
          const observedAt =
            event.type === "turn.terminal" ? yield* Ref.get(terminalObservedAt) : null;
          const storedEvents = yield* providerEventIngestor.ingestNormalized({
            analyticsContext: nativeChildTurn
              ? {
                  ...analyticsContext,
                  origin: NATIVE_SUBAGENT_TURN_ORIGIN,
                  segment: "native_child",
                }
              : {
                  ...analyticsContext,
                  segment:
                    rootProviderTurnId !== undefined &&
                    rootProviderTurnId !== firstRootProviderTurnId
                      ? "continuation"
                      : input.attempt.reason,
                },
            providerSessionId: input.providerSessionId,
            providerInstanceId: input.run.providerInstanceId,
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
            event: deliveredEvent,
            ...(observedAt === null ? {} : { observedAt }),
            ...(writesDelayed ? { keepLaterEnd: true } : {}),
            ...(isRootProviderThreadUpdate
              ? rootTerminalAlreadySeen
                ? {
                    writeIfProviderThreadOwner: {
                      providerThreadId: input.providerThread.id,
                      runId: input.run.id,
                      activeAttemptId: input.attempt.id,
                      expectedLastRunOrdinal: input.run.ordinal,
                    },
                  }
                : {
                    writeIfRunCurrent: {
                      runId: input.run.id,
                      activeAttemptId: input.attempt.id,
                      expectedStatus: "running" as const,
                    },
                  }
              : {}),
          });
          if (
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "error")
          ) {
            for (const { event: stored } of storedEvents) {
              if (stored.type === "turn-item.updated" && stored.payload.type === "error") {
                const cooldown = "modelCooldown" in event ? event.modelCooldown : undefined;
                // The ingestor fills a missing reset from the hub's routes for this model.
                const hubReset =
                  event.type === "turn.terminal" &&
                  event.status === "failed" &&
                  !event.failure.resetAt
                    ? stored.payload.failure.resetAt
                    : undefined;
                const modelCooldown =
                  hubReset && (!cooldown?.resetAt || hubReset > cooldown.resetAt)
                    ? { resetAt: hubReset, accountResetAt: cooldown?.accountResetAt }
                    : cooldown;
                yield* launches.observe(input.run.providerInstanceId, stored.payload, {
                  timedRetries,
                  cwd: input.runtimePolicy.cwd,
                  isUsageReportCurrent: input.session.usageLoginForEvent?.(event),
                  isUsageLoginCurrent: input.session.isUsageLoginCurrent,
                  model:
                    (event.type === "turn_item.updated" && event.retryModel) ||
                    input.run.modelSelection.model,
                  rateLimited: "rateLimited" in event && event.rateLimited === true,
                  modelCooldown: modelCooldown
                    ? { ...modelCooldown, model: input.run.modelSelection.model }
                    : undefined,
                });
              }
            }
          }
          if (isRootProviderThreadUpdate && rootTerminalAlreadySeen && storedEvents.length === 0) {
            yield* Ref.set(providerThreadOwnerLost, true);
          }
          return storedEvents.length;
        });
        const ingestDelivered = (...events: Parameters<typeof storeDelivered>) =>
          outliveFailedWrite(storeDelivered(...events));
        // Routing can mark the turn ended before its final checkpoint commits. Keep the
        // snapshot available to the failed-run transaction until ingestion succeeds.
        let flushingUsage: OrchestrationV2ProviderTurn | undefined;
        const flushUsage = Effect.fnUntraced(function* (
          update: NonNullable<ReturnType<typeof usage.finish>>,
        ) {
          flushingUsage = update.providerTurn;
          yield* ingestDelivered(update, update);
          flushingUsage = undefined;
        });
        // The timer only wakes ingestion. The flush runs as an ingestion step outside any provider
        // batch, so it stays ordered with routing and snapshots, and a write has committed when
        // it returns.
        const idleFlushTicks = yield* Queue.sliding<{
          readonly type: "idle_flush";
          readonly at: number | "view";
        }>(1);
        let idleFlushWake:
          | {
              readonly at: number;
              readonly watchesUsage: boolean;
              readonly fiber: Fiber.Fiber<void>;
            }
          | undefined;
        const scheduleIdleFlush = Effect.suspend(() => {
          const at = Math.min(assistantStreaming.nextIdleFlushAt() ?? Infinity, usage.dueAt());
          const watchesUsage = usage.dueAt() !== Infinity;
          if (
            idleFlushClosed ||
            at === Infinity ||
            (idleFlushWake !== undefined &&
              idleFlushWake.at <= at &&
              (!watchesUsage || idleFlushWake.watchesUsage))
          )
            return Effect.void;
          const previous = idleFlushWake?.fiber;
          return Effect.gen(function* () {
            if (previous !== undefined) yield* Fiber.interrupt(previous);
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const timer = Effect.sleep(Duration.millis(Math.max(0, at - now))).pipe(Effect.as(at));
            const wake = watchesUsage
              ? Effect.raceFirst(
                  timer,
                  viewers.whenViewed(input.run.threadId).pipe(Effect.as("view" as const)),
                )
              : timer;
            const fiber = yield* wake.pipe(
              Effect.flatMap((scheduled) =>
                Queue.offer(idleFlushTicks, { type: "idle_flush", at: scheduled }),
              ),
              Effect.asVoid,
              Effect.forkDetach,
            );
            idleFlushWake = { at, watchesUsage, fiber };
          });
        });
        const closeIdleFlush = Effect.suspend(() => {
          idleFlushClosed = true;
          const wake = idleFlushWake;
          idleFlushWake = undefined;
          return wake === undefined ? Effect.void : Fiber.interrupt(wake.fiber);
        });
        // Untraced: shares its callers' per-event and per-tick boundary.
        const storeReleased = Effect.fnUntraced(function* (
          released: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        ) {
          const rootSettled = yield* Ref.get(rootRunFinalized);
          for (const event of released) {
            // Settling the root run closed its messages; only children may still stream.
            if (rootSettled && streamedThreadId(event) === input.run.threadId) continue;
            // The held text's child may have been handed to another run since it arrived.
            if (!routeProviderEvent(event, routeIdentity, yield* Ref.get(eventRouting))[0])
              continue;
            // A failed write fails ingestion like any provider write.
            yield* ingestDelivered(event, event);
            yield* trackChildLifecycle(event, true);
          }
        });
        // Later updates of a call's row release nothing, so its progress does not break up paragraphs.
        const startsAgentCall = (item: OrchestrationV2TurnItem) =>
          responseStreamingMode === "paragraph" &&
          agentCallTypes.has(item.type) &&
          !storedCallIds.has(item.id) &&
          !inheritedBackgroundTurnItemsById.has(item.id);
        // Per-tick ingestion avoids adding a span for every idle wake.
        const flushIdleSnapshots = Effect.fnUntraced(function* (wokeAt: number | "view") {
          // A tick means its timer slept until `wokeAt`, but the wall clock can still read up
          // to a millisecond earlier; trusting it would keep the finished wake and never re-arm.
          const now = Math.max(
            DateTime.toEpochMillis(yield* DateTime.now),
            wokeAt === "view" ? 0 : wokeAt,
          );
          // Another event may have replaced this timer while the wake was queued.
          if (idleFlushWake) yield* Fiber.interrupt(idleFlushWake.fiber);
          idleFlushWake = undefined;
          if (idleFlushClosed) return;
          const pending =
            wokeAt === "view" || viewers.isViewed(input.run.threadId)
              ? usage.finish()
              : usage.takeDue(now);
          if (pending) yield* flushUsage(pending);
          yield* storeReleased(assistantStreaming.takeIdleFlushes(now));
          yield* scheduleIdleFlush;
        });
        // Untraced: DelegateLaunches.finish already has a span.
        const finishLaunch = Effect.fnUntraced(function* (succeeded: boolean) {
          const { isUsageLoginCurrent } = input.session;
          // A command the adapter answers itself has no native turn, so its
          // success says nothing about the account's quota.
          const rootTurn = yield* Ref.get(latestRootProviderTurn);
          const usage = rootTurn?.turnTokenUsage;
          const startedAt = rootTurn?.startedAt ?? input.attempt.startedAt;
          yield* launches.finish(
            input.attempt.id,
            succeeded,
            startedAt &&
              isUsageLoginCurrent &&
              rootTurn?.nativeTurnRef != null &&
              rootTurn.model &&
              !rootTurn.promptDropped &&
              usage?.usageStatus === "complete" &&
              !usage.localCommand &&
              ((usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0)
              ? {
                  instanceId: input.run.providerInstanceId,
                  model: rootTurn.model,
                  startedAt,
                  isUsageLoginCurrent,
                }
              : undefined,
          );
        });
        const ingestEvent = Effect.fnUntraced(function* ({
          event,
          accepted,
        }: {
          event: ProviderAdapter.ProviderAdapterEvent;
          accepted: boolean;
        }) {
          if (!accepted) return;
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          if (event.type === "turn.terminal") {
            yield* Ref.set(terminalEvent, event);
            const endedTurn = yield* Ref.get(latestRootProviderTurn);
            // This event may have waited behind the held write of the ended turn.
            const heldSince =
              writesDelayed && endedTurn?.id === event.providerTurnId
                ? endedTurn.completedAt
                : null;
            yield* Ref.set(terminalObservedAt, heldSince ?? DateTime.makeUnsafe(now));
            const pending = usage.finish();
            if (pending) yield* flushUsage(pending);
          }
          if (
            event.type === "provider_turn.updated" &&
            event.providerTurn.runAttemptId === input.attempt.id &&
            event.providerTurn.providerThreadId === input.providerThread.id
          ) {
            yield* Ref.set(latestRootProviderTurn, event.providerTurn);
            // BackgroundCompactionService starts from committed running-turn usage. A held
            // threshold crossing could otherwise go unseen until the turn has ended.
            const tokenUsage = event.providerTurn.tokenUsage;
            // A queued update has already waited for its deadline or a command barrier.
            // Never put it back into the separate ten-second usage buffer.
            const batched = yield* EventSink.inProviderBatch;
            let crossesCompactionTrigger = false;
            if (
              !batched &&
              input.session.prepareCompaction !== undefined &&
              event.providerTurn.status === "running" &&
              tokenUsage !== undefined &&
              (yield* backgroundCompactionEnabled)
            ) {
              const nativeThreadId = (yield* Ref.get(latestProviderThread)).nativeThreadRef
                ?.nativeId;
              const threshold =
                tokenUsage.autoCompactThreshold ??
                (nativeThreadId == null
                  ? undefined
                  : yield* input.session.compactionThreshold?.(nativeThreadId) ?? Effect.undefined);
              const trigger = shouldPrepareBackgroundCompaction(tokenUsage, threshold)
                ? `${event.providerTurn.id}:${threshold}`
                : undefined;
              crossesCompactionTrigger = trigger !== undefined && trigger !== compactionTrigger;
              compactionTrigger = trigger;
            }
            const immediate =
              batched || viewers.isViewed(input.run.threadId) || crossesCompactionTrigger;
            const { flush, hold } = usage.offer(event, now, immediate);
            if (flush) yield* flushUsage(flush);
            if (hold) return yield* scheduleIdleFlush;
          }
          let storedEventCount = 0;
          // The words before a call belong above its row, so they are stored first.
          if (
            event.type === "turn_item.updated" &&
            !idleFlushClosed &&
            startsAgentCall(event.turnItem)
          ) {
            yield* storeReleased(assistantStreaming.takeThread(event.turnItem.threadId, now));
          }
          const deliveredEvent = assistantStreaming.filter(event, now);
          const startedRootTurn =
            event.type === "provider_turn.updated" &&
            event.providerTurn.runAttemptId === input.attempt.id &&
            event.providerTurn.providerThreadId === input.providerThread.id &&
            !isTerminalProviderTurnStatus(event.providerTurn.status) &&
            !rootTurnOwnershipChecked
              ? event.providerTurn
              : undefined;
          const shouldStartProviderTurn = input.shouldStartProviderTurn;
          if (deliveredEvent && startedRootTurn !== undefined && shouldStartProviderTurn) {
            rootTurnOwnershipChecked = true;
            const { onPromptAccepted } = input;
            // Some providers report the turn before a send that can still be refused.
            if (onPromptAccepted && !(yield* Deferred.await(promptAccepted))) return;
            // Stop plans under this lock from stored turns. Storing the first turn and rechecking
            // the attempt under it means Stop either saw the turn or already settled the run. A read
            // that keeps failing fails ingestion, but only once the turn is stored: the next start
            // finds the turn by its row and waits for it to stop.
            const storeTurn = Effect.all([
              ingestDelivered(event, deliveredEvent),
              shouldStartProviderTurn().pipe(Effect.retry({ times: 2 }), Effect.exit),
            ]);
            const [stored, ownership] = yield* threadCommands.withLock(
              input.run.threadId,
              onPromptAccepted === undefined
                ? storeTurn
                : eventSink.withProviderBatch(
                    Effect.tap(storeTurn, ([, ownership]) =>
                      Exit.isSuccess(ownership) && ownership.value ? onPromptAccepted : Effect.void,
                    ),
                  ),
            );
            storedEventCount = stored;
            if (!(yield* ownership)) {
              // Steering also supersedes an attempt. Only a recorded Stop should end its children.
              const closeSession =
                input.session.closeSessionOnStop === true &&
                (yield* input.loadRunInterruptReason?.() ?? Effect.undefined) !== undefined;
              yield* Effect.gen(function* () {
                if ((yield* Ref.get(terminalEvent)) !== null) return;
                yield* input.session.interruptTurn({
                  providerThread: yield* Ref.get(latestProviderThread),
                  providerTurnId: startedRootTurn.id,
                  ...(closeSession ? { requestRuntimeRestart: true } : {}),
                });
              }).pipe(
                // The run is already settled, so another Stop cannot reach this turn.
                Effect.retry({ times: 2, schedule: Schedule.spaced("15 seconds") }),
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning(
                      "orchestration V2 failed to interrupt a provider turn that started after Stop",
                      { runId: input.run.id, cause },
                    ),
                ),
                Effect.forkIn(scope),
              );
            } else if (
              input.run.restartContinuationOfRunId !== undefined &&
              startedRootTurn.status === "running"
            ) {
              yield* Effect.logInfo("orchestration-v2.restart-continuation.started", {
                threadId: input.run.threadId,
                sourceRunId: input.run.restartContinuationOfRunId,
                runId: input.run.id,
              });
            }
          } else if (deliveredEvent) {
            // Before the write: a failed start can end this fiber right after it.
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === input.run.threadId &&
              processBoundToolCallTypes.has(event.turnItem.type) &&
              !isSettledTurnItemStatus(event.turnItem.status)
            ) {
              openRootToolCalls.set(event.turnItem.id, event.turnItem.nodeId);
            }
            storedEventCount = yield* ingestDelivered(event, deliveredEvent);
            if (event.type === "turn_item.updated" && agentCallTypes.has(event.turnItem.type))
              storedCallIds.add(event.turnItem.id);
          } else if (
            event.type === "turn_item.updated" &&
            (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning") &&
            event.turnItem.streaming &&
            !reservedHeldTurnItemIds.has(event.turnItem.id)
          ) {
            yield* outliveFailedWrite(
              turnItemPositions.allocate({
                threadId: event.turnItem.threadId,
                turnItemId: event.turnItem.id,
                runId: event.turnItem.runId,
              }),
            );
            reservedHeldTurnItemIds.add(event.turnItem.id);
          }
          if (event.type === "provider_thread.updated") {
            if (event.providerThread.id === input.providerThread.id && storedEventCount > 0) {
              yield* Ref.set(latestProviderThread, event.providerThread);
              rootSnapshotPendingWork =
                event.pendingBackgroundWork === true ||
                (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
            } else if (event.providerThread.id !== input.providerThread.id) {
              if (event.pendingBackgroundWork === true) {
                childSnapshotPendingWork.add(event.providerThread.id);
              } else if (event.pendingBackgroundWork === false) {
                childSnapshotPendingWork.delete(event.providerThread.id);
              }
            }
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.providerTurnId === (yield* Ref.get(eventRouting)).rootProviderTurnId
          ) {
            yield* Ref.update(latestTurnItemOrdinal, (current) =>
              Math.max(current, event.turnItem.ordinal),
            );
          }
          if (event.type === "turn.terminal") {
            yield* Ref.set(rootTerminalSeen, true);
            yield* finishLaunch(event.status === "completed");
            yield* finalizeRootRun(
              event,
              (yield* Ref.get(terminalObservedAt)) ?? DateTime.makeUnsafe(now),
            );
          }
          if (event.type === "background_work.updated") {
            if (event.pending) {
              pendingBackgroundProviderTurns.add(event.providerTurnId);
            } else {
              pendingBackgroundProviderTurns.delete(event.providerTurnId);
            }
          }
          yield* trackChildLifecycle(event, deliveredEvent !== null);
          yield* scheduleIdleFlush;
        });
        const consumeEvents = eventSink
          .consumeProviderEvents(
            // Image reads happen here, before an event can join the shared provider commit.
            eventSubscription.events.pipe(
              Stream.tap(() => Queue.offer(eventArrivals, undefined)),
              // The session manager already handled these. They carry no run state or writes.
              Stream.filter(
                (event) =>
                  event.type !== "command_output.delta" &&
                  event.type !== "background_work.lost" &&
                  event.type !== "prompt_suggestion.updated" &&
                  event.type !== "provider_session.updated",
              ),
              Stream.mapEffect(withMessageMediaSizes),
              Stream.merge(Stream.fromQueue(idleFlushTicks), { haltStrategy: "left" }),
            ),
            (event) =>
              event.type === "idle_flush"
                ? flushIdleSnapshots(event.at)
                : Effect.gen(function* () {
                    yield* ingestEvent(yield* routeEvent(event));
                  }),
            Effect.gen(function* () {
              if (yield* agentTurnsSettled) yield* endPreviewActivity;
              return yield* shouldStopProviderEventIngestion;
            }),
            // Keep state transitions that release other work ordered outside the shared commit.
            // Untraced: it runs for every snapshot.
            Effect.fnUntraced(function* (
              event: ProviderAdapter.ProviderAdapterEvent | { readonly type: "idle_flush" },
            ) {
              if (event.type === "idle_flush") return false;
              if (
                event.type === "turn_item.updated" &&
                (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
              ) {
                if (event.turnItem.streaming)
                  openTextItems.set(event.turnItem.id, event.turnItem.threadId);
                else openTextItems.delete(event.turnItem.id);
              }
              // A write that may be held must not hold the shared commit with it.
              if (yield* rootTurnReportedEnded) return false;
              // The first root report takes the command lock and proves ownership outside the batch.
              if (event.type === "provider_turn.updated") {
                return (
                  rootTurnOwnershipChecked &&
                  event.providerTurn.runAttemptId === input.attempt.id &&
                  event.providerTurn.providerThreadId === input.providerThread.id &&
                  event.providerTurn.tokenUsage !== undefined &&
                  event.providerTurn.id === (yield* Ref.get(latestRootProviderTurn))?.id &&
                  // Compaction must see the exact threshold crossing. Its existing usage
                  // checkpoints already coalesce counters on both sides of that transition.
                  !(input.session.prepareCompaction && (yield* backgroundCompactionEnabled))
                );
              }
              if (event.type === "turn_item.updated") {
                // A pending request must show its questions or approval choices immediately.
                if (
                  event.turnItem.type === "user_input_request" ||
                  event.turnItem.type === "approval_request"
                )
                  return false;
                // May release held text, which a retried shared commit would find already
                // counted as delivered.
                if (
                  openTextItems.size > 0 &&
                  startsAgentCall(event.turnItem) &&
                  Array.from(openTextItems.values()).includes(event.turnItem.threadId)
                )
                  return false;
                // Completing an inherited item revokes its route. A later replay must not
                // coalesce away that transition when unrelated snapshots no longer intervene.
                if (
                  inheritedBackgroundTurnItemsById.has(event.turnItem.id) &&
                  isSettledTurnItemStatus(event.turnItem.status)
                )
                  return false;
              }
              return true;
            }),
            { threadId: input.run.threadId, delegated: isDelegatedAppThread(input.appThread) },
          )
          .pipe(
            (ingestion) =>
              startTimeout === undefined
                ? ingestion
                : Effect.raceFirst(ingestion, Deferred.await(startTimeout)),
            Effect.ensuring(closeIdleFlush),
            Effect.mapError((cause) => new RunExecutionIngestError({ runId: input.run.id, cause })),
            Effect.flatMap(() =>
              Effect.gen(function* () {
                const terminal = yield* Ref.get(terminalEvent);
                if (terminal === null) {
                  // A session release interrupts or fails the stream; a clean
                  // end without a terminal means the run would never settle.
                  return yield* new RunExecutionIngestError({
                    runId: input.run.id,
                    cause: new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: input.providerThread.driver,
                      providerSessionId: input.providerSessionId,
                      raisedByT3: true,
                      cause: "Provider event stream ended without a root terminal.",
                    }),
                  });
                }
                yield* finalizeRootRun(
                  terminal,
                  (yield* Ref.get(terminalObservedAt)) ?? (yield* DateTime.now),
                );
              }),
            ),
            // Server shutdown interrupts the subscription and leaves the run to
            // restart recovery; every other failure settles the run (keeping an
            // already-seen provider terminal if one arrived before the failure).
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.gen(function* () {
                  const terminal = yield* Ref.get(terminalEvent);
                  yield* finishLaunch(terminal?.status === "completed");
                  const failureObservedAt = yield* DateTime.now;
                  const completedAt = (yield* Ref.get(terminalObservedAt)) ?? failureObservedAt;
                  const routing = yield* Ref.get(eventRouting);
                  const latestTurn = yield* Ref.get(latestRootProviderTurn);
                  // A terminal provider update can omit counters and rely on the preceding write.
                  const rootProviderTurn =
                    flushingUsage?.tokenUsage &&
                    latestTurn?.id === flushingUsage.id &&
                    !latestTurn.tokenUsage
                      ? { ...latestTurn, tokenUsage: flushingUsage.tokenUsage }
                      : latestTurn;
                  const squashed = Cause.squash(cause);
                  // An exclusive session closes when its thread detaches, and no terminal
                  // follows. The process is gone, so a handoff settles here with no interrupt.
                  if (
                    isRunExecutionIngestError(squashed) &&
                    isProviderEventStreamError(squashed.cause) &&
                    squashed.cause.detachedThreadId === input.run.threadId &&
                    (yield* workspaceHandedOff)
                  ) {
                    const handedOff = yield* finalizeRootRun(
                      {
                        type: "turn.terminal",
                        driver: input.providerThread.driver,
                        providerThreadId: input.providerThread.id,
                        providerTurnId: routing.rootProviderTurnId ?? failedProviderTurnId,
                        runOrdinal: input.run.ordinal,
                        status: "interrupted",
                        failure: null,
                        threadDisposition: "reusable",
                      },
                      failureObservedAt,
                      rootProviderTurn === null ||
                        isTerminalProviderTurnStatus(rootProviderTurn.status)
                        ? undefined
                        : {
                            ...rootProviderTurn,
                            status: "interrupted",
                            completedAt: failureObservedAt,
                          },
                    ).pipe(
                      Effect.as(true),
                      Effect.catchCauseIf(
                        (settleCause) => !Cause.hasInterruptsOnly(settleCause),
                        (settleCause) =>
                          Effect.logWarning(
                            "orchestration V2 failed to settle a run after its workspace handoff",
                            { runId: input.run.id, cause: settleCause },
                          ).pipe(Effect.as(false)),
                      ),
                    );
                    if (handedOff) {
                      // Any other open tools died with the process.
                      yield* endWorkLostAfterRootRun(failureObservedAt);
                      return;
                    }
                  }
                  yield* Effect.logWarning("orchestration V2 provider event ingestion failed", {
                    runId: input.run.id,
                    cause,
                  });
                  // An adapter fails its stream when its runtime is gone. A failed write, or a session T3
                  // released or saw end, can leave work that still reports or that the releaser settles.
                  const streamError =
                    isRunExecutionIngestError(squashed) &&
                    isProviderEventStreamError(squashed.cause)
                      ? squashed.cause
                      : undefined;
                  const runtimeLost = streamError !== undefined && streamError.raisedByT3 !== true;
                  if (yield* Ref.get(rootRunFinalized)) {
                    if (runtimeLost) yield* endWorkLostAfterRootRun(failureObservedAt);
                    return;
                  }
                  const providerThread = yield* Ref.get(latestProviderThread);
                  const rootTerminalPersisted = yield* Ref.get(rootTerminalSeen);
                  const pendingTurn = flushingUsage ?? usage.finish()?.providerTurn;
                  // The turn the provider ended, when its stored row may still be running.
                  const endedTurn =
                    terminal === null
                      ? null
                      : pendingTurn?.id === terminal.providerTurnId
                        ? pendingTurn
                        : !rootTerminalPersisted &&
                            rootProviderTurn?.id === terminal.providerTurnId &&
                            !isTerminalProviderTurnStatus(rootProviderTurn.status)
                          ? rootProviderTurn
                          : null;
                  const openRootTurnId = routing.rootTurnEnded ? null : routing.rootProviderTurnId;
                  let interruptUnconfirmed = false;
                  // Stop background work too; the failed consumer cannot persist terminal events.
                  const abandonedProviderTurn =
                    openRootTurnId !== null
                      ? yield* input.session
                          .interruptTurn({
                            providerThread,
                            providerTurnId: openRootTurnId,
                            requestRuntimeRestart: true,
                          })
                          .pipe(
                            Effect.as(true),
                            // An adapter whose session scope is closing exits interrupted. That is
                            // its fiber, not this one: Effect never hands a fiber its own interrupt.
                            Effect.catchCause((interruptCause) =>
                              Effect.logWarning(
                                "orchestration V2 failed to interrupt turn after ingestion failure",
                                { runId: input.run.id, cause: interruptCause },
                              ).pipe(Effect.as(false)),
                            ),
                            Effect.map((interrupted) => {
                              interruptUnconfirmed = !interrupted;
                              // Replay even a snapshot that superseded held counters before its
                              // write failed. A failed interrupt must leave a live turn retryable.
                              if (
                                !interrupted ||
                                rootProviderTurn === null ||
                                isTerminalProviderTurnStatus(rootProviderTurn.status)
                              ) {
                                return rootProviderTurn;
                              }
                              return {
                                ...rootProviderTurn,
                                status: "interrupted" as const,
                                completedAt,
                              };
                            }),
                          )
                      : terminal !== null && endedTurn !== null
                        ? {
                            ...endedTurn,
                            status: terminal.status,
                            completedAt,
                            ...(terminal.promptDropped ? { promptDropped: true as const } : {}),
                          }
                        : null;
                  if (
                    input.abandonStart !== undefined &&
                    isRunExecutionIngestError(squashed) &&
                    isDelegatedTurnStartTimeout(squashed.cause)
                  )
                    // Before the run settles: the thread's next run would reuse this session.
                    yield* input.abandonStart.pipe(
                      Effect.timeout("1 minute"),
                      Effect.ignoreCause({
                        log: true,
                        message: "Failed to end the session of a delegated start that timed out.",
                      }),
                    );
                  const latestItemOrdinal = yield* Ref.get(latestTurnItemOrdinal);
                  const openSubagents = yield* Ref.get(openRunOwnedSubagents);
                  const droppedPrompt =
                    terminal?.promptDropped === true || rootProviderTurn?.promptDropped === true;
                  const recoveredHandoffs =
                    droppedPrompt && input.loadDroppedInlineHandoffs !== undefined
                      ? yield* input.loadDroppedInlineHandoffs()
                      : undefined;
                  // After a failed write, the interrupt above ends the open turn's tool calls unrecorded.
                  // A turn that had already ended keeps its background work for the next run to track.
                  // A session T3 released takes that interrupt too, and its releaser only ends the tool
                  // calls of a process-bound runtime.
                  const releasedWithOpenToolCalls =
                    streamError?.raisedByT3 === true &&
                    openRootTurnId !== null &&
                    openRootToolCalls.size > 0 &&
                    input.session.backgroundTasksEndWithProcess !== true;
                  // A process T3 owns takes all of that work with it. Its kill can trail the release,
                  // and a refused interrupt is the first sign of it.
                  const processExited =
                    releasedWithOpenToolCalls && input.session.processExit !== undefined
                      ? yield* input.session.processExit.pipe(
                          Effect.as(true),
                          Effect.raceFirst(
                            interruptUnconfirmed
                              ? Effect.sleep(RELEASED_PROCESS_EXIT_WAIT).pipe(Effect.as(false))
                              : Effect.succeed(false),
                          ),
                        )
                      : false;
                  // An interrupt ends the turn, not the native tasks the provider still reports running.
                  const survivesRelease =
                    releasedWithOpenToolCalls &&
                    !processExited &&
                    input.session.backgroundTaskProbeAfterStop !== undefined
                      ? yield* (
                          input.session
                            .backgroundTaskProbeAfterStop(providerThread)
                            // A failed probe cannot confirm that the work ended.
                            .pipe(Effect.catchCause(() => Effect.succeed(() => true)))
                        )
                      : undefined;
                  const rosteredTaskIds = new Set(
                    (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                  );
                  // A process that may go on keeps the work of a turn it never confirmed stopping.
                  // The provider stops its listed tasks apart from the turn, so one it no longer
                  // reports has ended either way.
                  const endedWithRelease = (item: OrchestrationV2TurnItem) => {
                    if (processExited) return true;
                    const nativeId = item.nativeItemRef?.nativeId;
                    if (!interruptUnconfirmed) {
                      return nativeId == null || survivesRelease?.(nativeId) !== true;
                    }
                    return (
                      nativeId != null &&
                      rosteredTaskIds.has(nativeId) &&
                      survivesRelease?.(nativeId) === false
                    );
                  };
                  const toolCallsLost =
                    runtimeLost ||
                    (streamError === undefined && openRootTurnId !== null) ||
                    (releasedWithOpenToolCalls &&
                      (processExited ||
                        !interruptUnconfirmed ||
                        (survivesRelease !== undefined && rosteredTaskIds.size > 0)));
                  let toolCallsReadFailureLogged = false;
                  // Read again on each write retry: the database that failed the run may fail this too.
                  const loadLostToolCalls = toolCallsLost
                    ? loadLostRootToolCalls.pipe(
                        Effect.map((toolCalls) =>
                          releasedWithOpenToolCalls
                            ? toolCalls.filter(endedWithRelease)
                            : toolCalls,
                        ),
                        Effect.catchCauseIf(
                          // An unavailable database goes to the write retry: settling without these leaves
                          // them running for good. An unreadable row would hold up the run forever.
                          (loadCause) =>
                            !Cause.hasInterruptsOnly(loadCause) && !isStorageUnavailable(loadCause),
                          (loadCause) => {
                            if (toolCallsReadFailureLogged) return Effect.succeed([]);
                            toolCallsReadFailureLogged = true;
                            return Effect.logWarning(
                              "orchestration V2 failed to read tool calls cut off by a failed run",
                              { runId: input.run.id, cause: loadCause },
                            ).pipe(Effect.as([]));
                          },
                        ),
                      )
                    : Effect.succeed([]);
                  let nextRetryWarningAt = completedAt;
                  const failedTerminal = makeFailedTerminalEvent(
                    makeProviderFailure({
                      cause: squashed,
                      message:
                        knownProviderFailureMessage(squashed) ??
                        userFacingDatabaseErrorMessage(squashed),
                      class: "unknown",
                    }),
                    latestItemOrdinal + 1,
                  );
                  const settledTerminal = {
                    ...(terminal ?? failedTerminal),
                    ...(droppedPrompt ? { promptDropped: true as const } : {}),
                  };
                  let stepsReadFailureLogged = false;
                  const loadOpenStreamedSteps =
                    routing.rootProviderTurnId === null || input.loadOpenStreamedSteps === undefined
                      ? Effect.undefined
                      : input.loadOpenStreamedSteps(routing.rootProviderTurnId).pipe(
                          Effect.catchCauseIf(
                            (loadCause) => !Cause.hasInterruptsOnly(loadCause),
                            (loadCause) => {
                              // Each write retry reads again; only the first failure is logged.
                              if (stepsReadFailureLogged) return Effect.undefined;
                              stepsReadFailureLogged = true;
                              return Effect.logWarning(
                                "orchestration V2 failed to read steps cut off by a failed event stream",
                                { runId: input.run.id, cause: loadCause },
                              ).pipe(Effect.as(undefined));
                            },
                          ),
                        );
                  const writeFailedRun = Effect.fnUntraced(function* (
                    snapshot: typeof abandonedProviderTurn,
                  ) {
                    const lostToolCalls = yield* loadLostToolCalls;
                    return yield* writeFinalRunEvents({
                      run: input.run,
                      rootNode: input.rootNode,
                      checkpointScope: input.checkpointScope,
                      // Work the provider never confirmed stopping stays listed, so Stop can reach it
                      // again. Unlike the ended items, the provider's next roster replaces the list.
                      // A released session reports no roster again, so its ended work leaves the list.
                      providerThread:
                        lostToolCalls.length === 0
                          ? providerThread
                          : releasedWithOpenToolCalls
                            ? {
                                ...providerThread,
                                pendingBackgroundTasks: (
                                  providerThread.pendingBackgroundTasks ?? []
                                ).filter(
                                  (task) =>
                                    !lostToolCalls.some(
                                      (item) =>
                                        task.taskId ===
                                        (item.nativeItemRef?.nativeId || String(item.id)),
                                    ),
                                ),
                              }
                            : interruptUnconfirmed && streamError === undefined
                              ? {
                                  ...providerThread,
                                  pendingBackgroundTasks: derivePendingBackgroundWork({
                                    latestRun: { ...input.run, status: "failed" },
                                    providerThreads: [providerThread],
                                    turnItems: lostToolCalls,
                                  }),
                                }
                              : providerThread,
                      loadedFromBackgroundTasks: providerThread.pendingBackgroundTasks ?? [],
                      attempt: input.attempt,
                      writeIfRunCurrent: {
                        activeAttemptId: input.attempt.id,
                        expectedStatus: "running",
                      },
                      openRunOwnedSubagents: openSubagents,
                      // The subscription is closing, so no child can settle later, whatever the root's
                      // terminal says about its children continuing.
                      openRunOwnedSubagentsTerminal: failedTerminal,
                      ...(snapshot === null ? {} : { abandonedProviderTurn: snapshot }),
                      ...(recoveredHandoffs === undefined
                        ? {}
                        : { restoredHandoffs: recoveredHandoffs }),
                      lostToolCalls,
                      openStreamedSteps: yield* loadOpenStreamedSteps,
                      completedAt,
                      terminal: settledTerminal,
                      failureItemPersisted:
                        terminal !== null && terminal.status === "failed" && rootTerminalPersisted,
                      refreshAfterTurn,
                    });
                  });
                  yield* writeFailedRun(abandonedProviderTurn).pipe(
                    // A unique violation repeats on every retry, and the turn snapshot is the one
                    // row keyed by provider data: settle without it, and stop if that still collides.
                    Effect.catchCauseIf(
                      (writeCause) =>
                        abandonedProviderTurn !== null && hasUniqueViolation(writeCause),
                      () => writeFailedRun(null),
                    ),
                    // Storage failures can be defects; retry both failure channels.
                    Effect.catchCause((writeCause) =>
                      Effect.gen(function* () {
                        if (Cause.hasInterruptsOnly(writeCause)) {
                          return yield* Effect.failCause(writeCause);
                        }
                        const now = yield* DateTime.now;
                        if (DateTime.isGreaterThanOrEqualTo(now, nextRetryWarningAt)) {
                          yield* Effect.logWarning(
                            "orchestration V2 run failure finalization retry",
                            {
                              runId: input.run.id,
                              attemptId: input.attempt.id,
                              cause: writeCause,
                            },
                          );
                          // Persistent storage failures must not flood the same disk.
                          nextRetryWarningAt = DateTime.add(now, { minutes: 10 });
                        }
                        return yield* Effect.fail(writeCause);
                      }),
                    ),
                    // oxlint-disable-next-line t3code/no-unbounded-retry -- a failed run must reach its terminal write; forked in the service scope, so only shutdown ends it
                    Effect.retry({
                      schedule: Schedule.exponential("1 second").pipe(
                        Schedule.modifyDelay(({ duration }) =>
                          Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                        ),
                      ),
                      while: (failure) => !(Cause.isCause(failure) && hasUniqueViolation(failure)),
                    }),
                    // Startup may cancel the consumer and fail its own terminal
                    // write. Only service shutdown or the atomic gate ends recovery.
                    Effect.forkIn(scope),
                    Effect.flatMap(Fiber.join),
                  );
                }),
            ),
            Effect.ensuring(endPreviewActivity),
            Effect.ensuring(eventSubscription.close),
          );

        // A provider turn is a sign that the session is still alive. Keep
        // its already-issued MCP credential valid even when the agent goes
        // a long time between browser-tool calls.
        const touchMcpCredential = McpSessionRegistry.touchActiveMcpThread(input.run.threadId).pipe(
          Effect.ignoreCause({
            log: true,
            message: "Failed to refresh MCP credential liveness.",
          }),
        );
        // Install the consumer's finalizers before Stop can interrupt startup. Once we
        // submit the turn, the consumer must outlive the startup worker.
        const prepared = yield* Effect.acquireUseRelease(
          Effect.forkDetach(consumeEvents, { startImmediately: true }),
          (providerEventFiber) =>
            Effect.gen(function* () {
              yield* touchMcpCredential;
              const appContext = yield* McpAppModelContext.forProvider(
                mcpAppModelContext,
                input.run.threadId,
              );
              // Ingestion can settle the run during the context read. A failed
              // ownership read fails the start below.
              const shouldStart =
                input.shouldStartProviderTurn === undefined
                  ? Exit.succeed(true)
                  : yield* Effect.exit(input.shouldStartProviderTurn());
              if (Exit.isSuccess(shouldStart) && !shouldStart.value) return null;
              const providerThread = yield* loadProviderThread;
              yield* Ref.update(latestProviderThread, (latest) =>
                latest === input.providerThread ? providerThread : latest,
              );
              return { providerEventFiber, appContext, providerThread, shouldStart };
            }),
          (fiber, exit) =>
            Exit.isFailure(exit) || exit.value === null ? Fiber.interrupt(fiber) : Effect.void,
        );
        if (prepared === null) return;
        const { providerEventFiber, appContext, providerThread, shouldStart } = prepared;
        const turnInput = {
          appThread: input.appThread,
          responseStreamingMode,
          threadId: input.run.threadId,
          runId: input.run.id,
          runOrdinal: input.run.ordinal,
          providerTurnOrdinal: input.providerTurnOrdinal,
          ...(input.nativeThreadHasTurns === undefined
            ? {}
            : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
          ...(input.run.restartContinuationOfRunId === undefined
            ? {}
            : {
                restartContinuationOfRunId: input.run.restartContinuationOfRunId,
              }),
          attemptId: input.attemptId,
          rootNodeId: input.rootNode.id,
          providerThread,
          message: input.message,
          modelSelection: input.modelSelection,
          runtimePolicy: input.runtimePolicy,
          ...(appContext.length === 0 ? {} : { appContext }),
          ...(input.readLatestProviderTurnOrdinal === undefined
            ? {}
            : { readLatestProviderTurnOrdinal: input.readLatestProviderTurnOrdinal }),
        };
        const { message: _message, ...resumeInput } = turnInput;
        const startTurn =
          input.resume === true
            ? (input.session.resumeTurn?.({ ...resumeInput, messageId: input.message.messageId }) ??
              Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.session.driver,
                  threadId: input.run.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.run.id,
                  cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                    driver: input.session.driver,
                    providerThreadId: input.providerThread.id,
                  }),
                }),
              ))
            : compact
              ? (input.session.compactThread?.(turnInput) ??
                Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: input.session.driver,
                    threadId: input.run.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.run.id,
                    cause: new ProviderAdapter.ProviderCompactionUnsupportedError({
                      driver: input.session.driver,
                      providerThreadId: input.providerThread.id,
                    }),
                  }),
                ))
              : input.session
                  .startTurn(turnInput)
                  .pipe(
                    Effect.catch((error) =>
                      input.recoverLostNativeSession === undefined
                        ? Effect.fail(error)
                        : input
                            .recoverLostNativeSession(turnInput, error)
                            .pipe(
                              Effect.flatMap((recovered) =>
                                recovered === undefined
                                  ? Effect.fail(error)
                                  : Ref.set(latestProviderThread, recovered),
                              ),
                            ),
                    ),
                  );
        // A failed start ends ingestion, but commands its agent began can still be running.
        const toolCallEnds =
          input.session.subscribeEvents === undefined
            ? { events: Stream.empty, close: Effect.void }
            : yield* input.session.subscribeEvents((event) =>
                event.type === "node.updated"
                  ? !isOpenExecutionNodeStatus(event.node.status)
                  : event.type === "turn_item.updated" &&
                    processBoundToolCallTypes.has(event.turnItem.type) &&
                    isSettledTurnItemStatus(event.turnItem.status),
              );
        const storeToolCallEnds = Effect.suspend(() =>
          openRootToolCalls.size === 0
            ? Effect.void
            : toolCallEnds.events.pipe(
                // Adapters send an item's node before the item, whose end closes this listener.
                Stream.filter((event) =>
                  event.type === "node.updated"
                    ? openRootToolCalls.values().some((nodeId) => nodeId === event.node.id)
                    : event.type === "turn_item.updated" &&
                      openRootToolCalls.delete(event.turnItem.id),
                ),
                Stream.mapEffect((event) => ingestDelivered(event, event)),
                Stream.takeUntil(() => openRootToolCalls.size === 0),
                Stream.runDrain,
              ),
        ).pipe(Effect.ensuring(toolCallEnds.close), Effect.ignoreCause({ log: true }));
        // A refused send reports no error item for ingestion to observe.
        const observeStartRefusal = Effect.fnUntraced(function* (
          failure: ReturnType<typeof makeProviderFailure>,
        ) {
          if (failure.class !== "usage_limit") return;
          const updatedAt = yield* DateTime.now;
          yield* launches.observe(
            input.run.providerInstanceId,
            {
              id: TurnItemId.make(`start-refusal:${input.attempt.id}`),
              providerThreadId: input.providerThread.id,
              startedAt: updatedAt,
              updatedAt,
              status: "failed",
              failure,
            },
            {
              timedRetries,
              cwd: input.runtimePolicy.cwd,
              isUsageReportCurrent: () => Effect.succeed(true),
              isUsageLoginCurrent: input.session.isUsageLoginCurrent,
              model: input.run.modelSelection.model,
            },
          );
        });
        if (startTimeout !== undefined) {
          const expired = DelegateLaunches.boundDelegatedTurnStart(Effect.never).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const rootTurn = yield* Ref.get(latestRootProviderTurn);
                if (
                  (yield* Ref.get(terminalEvent)) !== null ||
                  (rootTurn !== null &&
                    (yield* (
                      input.session.hasTurnProgress?.(rootTurn.id) ??
                      // An adapter can report the turn before its send is acknowledged.
                      Effect.zipWith(
                        Deferred.isDone(promptAccepted),
                        Ref.get(latestTurnItemOrdinal),
                        (sent, ordinal) => sent || ordinal > input.providerTurnOrdinal * 100,
                      )
                    )))
                )
                  return yield* Effect.never;
                return yield* Deferred.fail(startTimeout, error);
              }),
            ),
          );
          yield* Effect.raceFirst(Fiber.await(providerEventFiber), expired).pipe(
            Effect.forkIn(scope),
          );
        }
        yield* Effect.andThen(
          shouldStart,
          startTimeout === undefined
            ? startTurn
            : Effect.raceFirst(startTurn, Deferred.await(startTimeout)),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
              ? toolCallEnds.close
              : Effect.void,
          ),
          // An interrupted send may have arrived, so only an error counts as a refusal.
          Effect.onExit((exit) =>
            Deferred.succeed(
              promptAccepted,
              Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause),
            ),
          ),
          Effect.tap(() => launches.accepted(input.attempt.id)),
          // Wait for acceptance so abandoned startup cannot leave a refresher
          // on the already-detached ingestion fiber.
          Effect.tap(() =>
            Fiber.await(providerEventFiber).pipe(
              Effect.raceFirst(touchMcpCredential.pipe(Effect.delay("1 hour"), Effect.forever)),
              Effect.forkDetach,
            ),
          ),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            // The event consumer settles a start that timed out.
            if (isDelegatedTurnStartTimeout(error))
              return Effect.andThen(
                toolCallEnds.close,
                Effect.asVoid(Fiber.await(providerEventFiber)),
              );
            const startFailure = makeProviderFailure({
              cause: error,
              class: Exit.isFailure(shouldStart) ? "unknown" : "provider_error",
            });
            return Effect.logError("orchestration V2 provider turn start failed", {
              runId: input.run.id,
              cause,
            }).pipe(
              Effect.andThen(observeStartRefusal(startFailure)),
              Effect.andThen(launches.finish(input.attempt.id, false)),
              Effect.andThen(eventSink.flushProviderEvents([input.run.threadId])),
              Effect.andThen(Fiber.interrupt(providerEventFiber)),
              // From here a refused write is skipped, so it cannot end the listener below.
              Effect.andThen(Ref.set(rootRunFinalized, true)),
              Effect.andThen(Effect.forkIn(storeToolCallEnds, scope)),
              Effect.andThen(Ref.get(latestProviderThread)),
              Effect.flatMap((providerThread) =>
                Ref.get(latestTurnItemOrdinal).pipe(
                  Effect.flatMap((latestItemOrdinal) =>
                    Ref.get(openRunOwnedSubagents).pipe(
                      Effect.flatMap((openSubagents) =>
                        writeFinalRunEvents({
                          run: input.run,
                          rootNode: input.rootNode,
                          checkpointScope: input.checkpointScope,
                          providerThread,
                          attempt: input.attempt,
                          writeIfRunCurrent: {
                            activeAttemptId: input.attempt.id,
                            expectedStatus: "running",
                          },
                          openRunOwnedSubagents: openSubagents,
                          terminal: makeFailedTerminalEvent(startFailure, latestItemOrdinal + 1),
                          failureItemPersisted: false,
                          refreshAfterTurn,
                        }),
                      ),
                    ),
                  ),
                ),
              ),
              Effect.mapError(
                (writeCause) =>
                  new RunExecutionStartError({
                    commandId: input.commandId,
                    runId: input.run.id,
                    cause: { start: cause, write: writeCause },
                  }),
              ),
            );
          }),
        );
      }),
    } satisfies RunExecutionServiceV2Shape);
  }),
);
