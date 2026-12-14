import {
  EnvironmentId,
  type EventId,
  CheckpointId,
  CommandId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2TerminalRunStatus,
  OrchestrationV2AppThreadJson,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNodeJson,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  OrchestrationV2SubagentJson,
  type OrchestrationV2SharedWorktreeSettlement,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import * as WorkflowRefusal from "./workflowRefusal.ts";
import { readAcceptedQuotaWorkflows } from "./AutoWorkflowDemand.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import { projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { nodePayloadSql } from "./NodePayloadColumns.ts";
import { turnItemPayloadSql } from "./TurnItemPayloadColumns.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import {
  agentStartedSettlementBlockers,
  isCancelledBeforeStart,
} from "./agentStartedSettlement.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const decodeAutoRouteThread = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);

interface ParentTaskRebind {
  readonly observed: OrchestrationV2Subagent;
  readonly workflow?: {
    readonly projectId: ProjectId;
    readonly declarationId: NodeId;
    readonly fingerprint: string;
  };
  readonly driver: ProviderDriverKind;
  readonly selection: ModelSelection;
  readonly childProviderThreadId: ProviderThreadId;
  readonly taskEventId: EventId;
  readonly itemEventId: EventId;
  readonly nodeEventId: EventId;
  readonly at: DateTime.Utc;
}
const decodeReboundTask = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2SubagentJson));
const decodeReboundItem = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const decodeReboundNode = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJson),
);
const encodeWorkflowRetrySnapshot = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      ProviderWorkflowRounds,
      Schema.Array(
        Schema.Tuple([
          Schema.String,
          Schema.Struct({
            taskId: NodeId,
            driver: ProviderDriverKind,
            status: Schema.String,
            childThreadId: Schema.NullOr(ThreadId),
            childProjectId: Schema.NullOr(ProjectId),
            role: Schema.optional(DelegatedTaskRole),
            selection: Schema.optional(ModelSelection),
            environmentId: Schema.optional(EnvironmentId),
          }),
        ]),
      ),
    ]),
  ),
);
const workflowRetryFingerprint = Effect.fn("EventSink.workflowRetryFingerprint")(function* (
  projectId: ProjectId,
  declarationId: NodeId,
) {
  const plans = yield* readAcceptedQuotaWorkflows(projectId, declarationId);
  const plan = plans.find((entry) => entry.declarationTaskId === declarationId);
  return plan
    ? yield* encodeWorkflowRetrySnapshot([
        plan.rounds,
        [...plan.members].sort(([left], [right]) => left.localeCompare(right)),
      ])
    : null;
});
const reboundParentEvents = Effect.fn("EventSink.reboundParentEvents")(function* (
  binding: ParentTaskRebind,
  childThreadId: ThreadId,
  childTaskId: string | null,
) {
  const before = binding.observed;
  if (before.id !== childTaskId || before.runId === null || !before.modelSelection) return null;
  if (
    binding.workflow &&
    (yield* workflowRetryFingerprint(
      binding.workflow.projectId,
      binding.workflow.declarationId,
    )) !== binding.workflow.fingerprint
  )
    return null;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ task: string; item: string; node: string }>`
    SELECT task.payload_json AS task, ${sql.literal(turnItemPayloadSql("item"))} AS item, ${sql.literal(nodePayloadSql("node"))} AS node
    FROM orchestration_v2_projection_subagents task
    JOIN orchestration_v2_projection_runs owner ON owner.run_id = task.run_id AND owner.thread_id = task.thread_id
    JOIN orchestration_v2_projection_nodes node ON node.node_id = task.subagent_id AND node.thread_id = task.thread_id AND node.run_id = task.run_id
    JOIN orchestration_v2_projection_turn_items item ON item.thread_id = task.thread_id AND item.node_id = task.subagent_id AND item.run_id = task.run_id AND item.type = 'subagent'
    WHERE task.thread_id = ${before.threadId} AND task.run_id = ${before.runId} AND task.subagent_id = ${before.id}
      AND task.child_thread_id = ${childThreadId}
      AND owner.status NOT IN ('cancelled', 'rolled_back')
      AND COALESCE(json_extract(owner.payload_json, '$.delegatedCompletion.disposition'), 'open') != 'stopped'
    LIMIT 2
  `;
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  const task = yield* decodeReboundTask(row.task);
  const item = yield* decodeReboundItem(row.item);
  const node = yield* decodeReboundNode(row.node);
  if (
    !["running", "pending"].includes(task.status) ||
    task.status !== before.status ||
    task.origin !== "app_owned" ||
    task.remoteChild ||
    task.command ||
    task.completedAt !== null ||
    task.driver !== before.driver ||
    task.providerInstanceId !== before.providerInstanceId ||
    task.providerThreadId !== before.providerThreadId ||
    !task.modelSelection ||
    !modelSelectionsEqual(task.modelSelection, before.modelSelection) ||
    task.model !== before.model ||
    task.workflowRole !== before.workflowRole ||
    !Equal.equals(task.workflowParticipation, before.workflowParticipation) ||
    node.kind !== "subagent" ||
    !["running", "pending"].includes(node.status) ||
    (node.providerThreadId !== null && node.providerThreadId !== before.providerThreadId) ||
    node.completedAt !== null ||
    node.providerTurnId !== null ||
    item.type !== "subagent" ||
    item.subagentId !== task.id ||
    item.childThreadId !== childThreadId ||
    item.origin !== "app_owned" ||
    !["running", "pending"].includes(item.status) ||
    item.driver !== before.driver ||
    item.providerInstanceId !== before.providerInstanceId ||
    item.completedAt !== null
  )
    return null;
  const common = {
    threadId: task.threadId,
    runId: before.runId,
    nodeId: task.id,
    occurredAt: binding.at,
    driver: binding.driver,
    providerInstanceId: binding.selection.instanceId,
  };
  return [
    {
      ...common,
      id: binding.taskEventId,
      type: "subagent.updated",
      payload: {
        ...task,
        driver: binding.driver,
        providerInstanceId: binding.selection.instanceId,
        providerThreadId: binding.childProviderThreadId,
        model: binding.selection.model,
        modelSelection: binding.selection,
        updatedAt: binding.at,
      },
    },
    {
      ...common,
      id: binding.itemEventId,
      type: "turn-item.updated",
      payload: {
        ...item,
        driver: binding.driver,
        providerInstanceId: binding.selection.instanceId,
        updatedAt: binding.at,
      },
    },
    {
      ...common,
      id: binding.nodeEventId,
      type: "node.updated",
      payload: { ...node, providerThreadId: binding.childProviderThreadId },
    },
  ] satisfies OrchestrationV2DomainEvent[];
});

export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

/** A run.updated that would undo a commit its writer did not see: a reopened run or a lost checkpoint. */
export class EventSinkRunRegressionError extends Schema.TaggedError<EventSinkRunRegressionError>()(
  "EventSinkRunRegressionError",
  {
    commandId: Schema.optional(CommandId),
    runId: RunId,
    storedStatus: OrchestrationV2RunStatus,
    nextStatus: OrchestrationV2RunStatus,
    storedCheckpointId: Schema.NullOr(CheckpointId),
    nextCheckpointId: Schema.NullOr(CheckpointId),
  },
) {
  override get message(): string {
    return `Refused run.updated for ${this.runId}: ${this.storedStatus} (checkpoint ${this.storedCheckpointId ?? "none"}) to ${this.nextStatus} (checkpoint ${this.nextCheckpointId ?? "none"}).`;
  }
}

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

interface ProviderBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  /** The projection high-water mark, recorded once before the batch commits. */
  projectedSequence: number | undefined;
  eventCount: number;
}
const CurrentProviderBatch = Context.Reference<ProviderBatchPublication | undefined>(
  "t3/orchestration-v2/EventSink/CurrentProviderBatch",
  { defaultValue: () => undefined },
);
// Projecting `provider-thread.updated` also rewrites its app thread's row.
const projectedThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    event.type === "provider-thread.updated" && event.payload.appThreadId !== null
      ? [event.threadId, event.payload.appThreadId]
      : [event.threadId],
  );

export interface EventSinkV2Shape {
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2>,
    priority?: ProviderCommitBatch.StreamPriority,
  ) => Effect.Effect<
    void,
    E | E2 | ProviderCommitBatch.CommitBatchError | Schema.SchemaError,
    R | R2
  >;

  /** Normalize and persist an ordered group against one transaction; publish after its commit. */
  readonly withProviderBatch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EventSinkV2Error, R>;

  readonly write: (input: {
    /** Return no events if another thread owns this native session at commit time. */
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "appThreadId" | "nativeThreadRef"
    >;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "appThreadId" | "nativeThreadRef"
    >;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly workflowRetryFingerprint?: (
    projectId: ProjectId,
    declarationId: NodeId,
  ) => Effect.Effect<string | null, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly rebindThreadSelectionFrom?: ModelSelection;
    readonly rebindParentTask?: ParentTaskRebind;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId | null;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly parentTaskDeclined?: true;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the expected attempt and ordinal still own the provider thread, protecting newer attempts. */
  readonly writeIfProviderThreadOwner: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly providerThreadId: ProviderThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedLastRunOrdinal: number;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the full provider row equals expected; some writers do not advance updatedAt. */
  readonly writeIfProviderThreadUnchanged: (input: {
    readonly expected: OrchestrationV2ProviderThread;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  readonly commitCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: {
      readonly effectTypes: ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2["type"]>;
      readonly reason: string;
    };
    /** Rechecked inside the commit transaction so concurrent writes cannot invalidate an auto-settle. */
    readonly autoSettleGuard?: ProjectionStore.AutoSettleParentExpectation & {
      readonly snapshotAt: DateTime.Utc;
      readonly agentStarted?: true;
      readonly cancelledBeforeStart?: true;
      readonly parked?: true;
      readonly checkoutRemoved?: true;
      readonly sharedWorktree?: OrchestrationV2SharedWorktreeSettlement;
    };
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly rejectedByGuard?: boolean;
      readonly cancelledEffectCount: number;
    },
    EventSinkV2Error
  >;
  readonly commitRejectedCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.CommandReceiptV2; readonly inserted: boolean },
    EventSinkV2Error
  >;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  /** When events last committed; read at startup, about when the previous server stopped. */
  readonly lastCommittedAt: Effect.Effect<DateTime.Utc | null, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
}

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "t3/orchestration-v2/EventSink/EventSinkV2",
) {}

const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadViewers.ThreadViewers
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        yield* PubSub.publishAll(liveEvents, events);
        for (const [type, pubsub] of liveEventsByType) {
          yield* PubSub.publishAll(
            pubsub,
            events.filter((stored) => stored.event.type === type),
          );
        }
      });
    const runOutcomes = makeRunOutcomeRecorder((threadId) =>
      // One payload row; unlike the shell, it still resolves a deleted child thread.
      projectionStore
        .getThread(threadId)
        .pipe(Effect.map((thread) => thread.lineage.relationshipToParent === "subagent")),
    );
    // Recorded before publication, so an interrupted publish cannot lose a committed outcome.
    const publishStoredEvents = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
    ) =>
      runOutcomes
        .record(outcomes)
        .pipe(
          Effect.andThen(eventStore.publishCommitted(events)),
          Effect.andThen(publishLiveEvents(events)),
        );

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
    const commitThenPublishNow = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return sql
          .withTransaction(Effect.tap(restore(transaction), () => takeLane))
          .pipe(
            Effect.tap(publish),
            Effect.ensuring(
              Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void)),
            ),
          );
      });

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardUserInputCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (
            event.type !== "runtime-request.updated" ||
            event.payload.kind !== "user_input" ||
            event.payload.status !== "cancelled"
          )
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== "user_input" ||
            current.providerTurnId !== event.payload.providerTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return event.payload.status !== "cancelled" || !staleRequests.has(event.payload.id);
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                event.payload.type !== "user_input_request" ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    // Writers build run.updated from a projection they read before this transaction, so a commit in
    // between (a checkpoint capture) must not be undone. Replay applies history as recorded.
    const guardRunRegressions =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        events: ReadonlyArray<OrchestrationV2DomainEvent>,
        commandId: CommandId | undefined,
      ) {
        const latest = new Map<RunId, Pick<OrchestrationV2Run, "status" | "checkpointId">>();
        for (const event of events) {
          if (event.type === "run.created") {
            latest.set(event.payload.id, event.payload);
            continue;
          }
          if (event.type !== "run.updated") continue;
          const next = event.payload;
          let current = latest.get(next.id);
          if (current === undefined) {
            const rows = yield* sql<{
              readonly status: OrchestrationV2Run["status"];
              readonly checkpoint_id: string | null;
            }>`
              SELECT status, json_extract(payload_json, '$.checkpointId') AS checkpoint_id
              FROM orchestration_v2_projection_runs
              WHERE run_id = ${next.id}
              LIMIT 1
            `;
            const row = rows[0];
            current =
              row === undefined
                ? undefined
                : {
                    status: row.status,
                    checkpointId:
                      row.checkpoint_id === null ? null : CheckpointId.make(row.checkpoint_id),
                  };
          }
          latest.set(next.id, next);
          if (current === undefined) continue;
          const reopened =
            isOrchestrationV2TerminalRunStatus(current.status) &&
            !isOrchestrationV2TerminalRunStatus(next.status) &&
            event.reopensTerminalRun !== true;
          const lostCheckpoint = current.checkpointId !== null && next.checkpointId === null;
          if (!reopened && !lostCheckpoint) continue;
          const error = new EventSinkRunRegressionError({
            ...(commandId === undefined ? {} : { commandId }),
            runId: next.id,
            storedStatus: current.status,
            nextStatus: next.status,
            storedCheckpointId: current.checkpointId,
            nextCheckpointId: next.checkpointId,
          });
          yield* Effect.logError("orchestration_v2.run_regression_refused").pipe(
            Effect.annotateLogs({
              commandId: commandId ?? null,
              threadId: event.threadId,
              runId: next.id,
              storedStatus: current.status,
              nextStatus: next.status,
              storedCheckpointId: current.checkpointId,
              nextCheckpointId: next.checkpointId,
            }),
          );
          return yield* error;
        }
      });

    const normalizeEvents = Effect.fnUntraced(function* (
      input: ReadonlyArray<OrchestrationV2DomainEvent>,
      commandId: CommandId | undefined,
    ) {
      // Dedicated events own these fields, so a stale snapshot cannot carry an old value
      // and the large pin text is stored once per change, not on every provider-thread.updated.
      const events = input.map((event): OrchestrationV2DomainEvent => {
        if (event.type === "run.updated" && event.payload.delegatedCompletion !== undefined) {
          const { delegatedCompletion: _delegatedCompletion, ...payload } = event.payload;
          return { ...event, payload };
        }
        if (
          event.type === "provider-thread.updated" &&
          event.payload.pinnedSystemInstructions !== undefined
        ) {
          const { pinnedSystemInstructions: _pinnedSystemInstructions, ...payload } = event.payload;
          return { ...event, payload };
        }
        return event;
      });
      yield* guardRunRegressions(events, commandId);
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      return yield* Effect.forEach(
        events,
        (event): Effect.Effect<OrchestrationV2DomainEvent, unknown> =>
          event.type === "turn-item.updated"
            ? turnItemPositions
                .normalize(
                  event.payload,
                  event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
                )
                .pipe(Effect.map((payload) => ({ ...event, payload })))
            : Effect.succeed(event),
        { concurrency: 1 },
      );
    });

    // The enclosing write or commit span already traces this projection bookkeeping.
    const recordProjectedSequence = Effect.fnUntraced(function* (sequence: number) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name,
          schema_version,
          last_sequence,
          updated_at
        )
        VALUES (
          'thread-projections',
          ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${sequence},
          ${now}
        )
        ON CONFLICT(projection_name)
        DO UPDATE SET
          schema_version = excluded.schema_version,
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
    });

    const applyStoredEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>) {
        yield* Effect.forEach(storedEvents, (stored) => projectionStore.apply(stored.event), {
          concurrency: 1,
        });
        const sequence = storedEvents.at(-1)?.sequence;
        if (sequence !== undefined) {
          const batch = yield* CurrentProviderBatch;
          if (batch !== undefined) batch.projectedSequence = sequence;
          else yield* recordProjectedSequence(sequence);
        }
        // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
        return yield* runOutcomes.prepare(storedEvents);
      });

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0],
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          // Check ownership in the same transaction that claims the native session. Any account's
          // thread counts: accounts can share a sessions folder, which is scanned as only one of them.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT provider_thread_id
              FROM orchestration_v2_projection_provider_threads
              WHERE driver = ${imported.driver}
                AND thread_id IS NOT ${imported.appThreadId}
                AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) return { committed: [], outcomes: [] };
          }
          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(input.events)
              : input.events,
            input.commandId,
          );
          const committed = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          const outcomes = yield* applyStoredEvents(committed);
          yield* effectOutbox.enqueue(input.effects);
          return { committed, outcomes };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ committed, outcomes }) =>
          Effect.gen(function* () {
            if (input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(input.effects.length);
            }
            yield* publishStoredEvents(committed, outcomes);
          }),
      );
      return committed;
    });

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        return yield* commitThenPublish(
          [input.threadId, ...projectedThreadIds(input.events)],
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
              readonly delegated_task_id: string | null;
            }>`
            SELECT
              r.status,
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              COALESCE(
                json_extract(r.payload_json, '$.delegatedTaskId'),
                CASE
                  WHEN r.ordinal = 1
                   AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                   AND json_extract(t.payload_json, '$.forkedFrom.type') = 'node'
                  THEN json_extract(t.payload_json, '$.forkedFrom.nodeId')
                END
              ) AS delegated_task_id
            FROM orchestration_v2_projection_runs r
            LEFT JOIN orchestration_v2_projection_threads t
              ON t.thread_id = r.thread_id
            WHERE r.run_id = ${input.runId}
              AND r.thread_id = ${input.threadId}
            LIMIT 1
          `;
            const current = rows[0];
            if (
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (input.unlessInterruptRequested !== undefined) {
              const { requestId, resultId } = input.unlessInterruptRequested;
              const pending = yield* sql<{ readonly pending: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${requestId}
                ) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${resultId}
                ) AS pending
              `;
              if (pending[0]?.pending === 1) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
            }

            let events = input.events;
            if (input.rebindThreadSelectionFrom !== undefined) {
              const [row] = yield* sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${input.threadId}
              `;
              if (row === undefined) return { committed: false as const, storedEvents: [] };
              const currentThread = yield* decodeAutoRouteThread(row.payload_json);
              const from = input.rebindThreadSelectionFrom;
              events = events.flatMap((event): ReadonlyArray<OrchestrationV2DomainEvent> => {
                if (event.type !== "thread.model-selection-updated") return [event];
                if (
                  currentThread.autoRouteOwnerRunId !== input.runId ||
                  !modelSelectionsEqual(currentThread.modelSelection, from)
                )
                  return [];
                return [
                  {
                    ...event,
                    payload: {
                      ...currentThread,
                      providerInstanceId: event.payload.providerInstanceId,
                      modelSelection: event.payload.modelSelection,
                      activeProviderThreadId: event.payload.activeProviderThreadId,
                      updatedAt: event.payload.updatedAt,
                    },
                  },
                ];
              });
            }
            if (input.rebindParentTask) {
              const parentEvents = yield* reboundParentEvents(
                input.rebindParentTask,
                input.threadId,
                current.delegated_task_id,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (parentEvents === null)
                return {
                  committed: false as const,
                  parentTaskDeclined: true as const,
                  storedEvents: [],
                };
              events = [...parentEvents, ...events];
            }
            const normalized = yield* normalizeEvents(
              input.guardPendingUserInputCancellations === true
                ? yield* guardUserInputCancellations(events)
                : events,
              input.commandId,
            );
            const storedEvents = yield* eventStore.append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            const outcomes = yield* applyStoredEvents(storedEvents);
            yield* effectOutbox.enqueue(input.effects ?? []);
            return { committed: true as const, storedEvents, outcomes };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(input.effects.length);
              }
              yield* publishStoredEvents(result.storedEvents, result.outcomes);
            }),
        );
      },
    );

    const writeIfProviderThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.providerThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.provider_thread_id = ${input.providerThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          if (
            current === undefined ||
            current.active_attempt_id !== input.activeAttemptId ||
            current.last_run_ordinal !== input.expectedLastRunOrdinal
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(input.events)
              : input.events,
            input.commandId,
          );
          const storedEvents = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> = [],
    ) =>
      commitThenPublish(
        projectedThreadIds(events),
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          if (rows[0]?.payload_json !== expectedJson) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events, undefined);
          const storedEvents = yield* eventStore.append({ events: normalized });
          const outcomes = yield* applyStoredEvents(storedEvents);
          yield* effectOutbox.enqueue(effects);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          Effect.gen(function* () {
            if (!result.committed) return;
            if (effects.length > 0) yield* effectOutbox.notifyAvailable(effects.length);
            yield* publishStoredEvents(result.storedEvents, result.outcomes);
          }),
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const { payloadJson: expectedJson } =
        yield* ProjectionStore.encodeStoredProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
        input.effects,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.turn_item_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      // payload_json leaves out the keys its columns hold, so compare the item rebuilt from the row.
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT ${sql.literal(turnItemPayloadSql())} AS payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `.pipe(
          Effect.flatMap(
            Effect.forEach((row) =>
              ProjectionStore.decodeTurnItemPayload(row.payload_json).pipe(
                Effect.flatMap(ProjectionStore.encodeTurnItemPayload),
                Effect.map((payload_json) => ({ payload_json })),
              ),
            ),
          ),
        ),
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.subagent_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const existingCommandResult =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (commandId: CommandId) {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    const checkAutoSettleGuard = Effect.fnUntraced(function* (
      threadId: ThreadId,
      guard: NonNullable<Parameters<EventSinkV2Shape["commitCommand"]>[0]["autoSettleGuard"]>,
    ) {
      const thread = yield* projectionStore
        .getThread(threadId)
        .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
      if (
        thread === null ||
        thread.settledOverride !== null ||
        DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(guard.snapshotAt)
      ) {
        return `Thread ${threadId} changed before automatic settlement.`;
      }
      if (thread.lineage.relationshipToParent === "subagent") {
        const [candidate] = yield* projectionStore.getSettlementCandidates(threadId);
        if (!ProjectionStore.autoSettleParentHolds(candidate, guard)) {
          return `Thread ${threadId}'s parent task changed before automatic settlement.`;
        }
      }
      if (guard.agentStarted === true) {
        const [candidate] = yield* projectionStore.getSettlementCandidates(threadId);
        if (candidate === undefined || agentStartedSettlementBlockers(candidate).length > 0) {
          return `Thread ${threadId} no longer finished cleanly before automatic settlement.`;
        }
      }
      if (guard.cancelledBeforeStart === true) {
        const [candidate] = yield* projectionStore.getSettlementCandidates(threadId);
        if (candidate === undefined || !isCancelledBeforeStart(candidate)) {
          return `Thread ${threadId} no longer qualifies as cancelled before start.`;
        }
      }
      if (guard.parked === true) {
        const [candidate] = yield* projectionStore.getSettlementCandidates(threadId);
        // A removed folder has no checkout left for another chat to be using; owed work still counts.
        const worktreePath = guard.checkoutRemoved === true ? null : thread.worktreePath;
        const bound =
          worktreePath === null ? [] : yield* projectionStore.getCheckoutThreads(worktreePath);
        if (
          candidate === undefined ||
          candidate.hasPendingScheduledWork ||
          candidate.hasScheduledFollowUp ||
          candidate.hasActiveLaunchedChat ||
          bound.some((other) => other.threadId !== threadId && other.turnActive) ||
          (worktreePath !== null &&
            (yield* projectionStore.hasOtherLiveWorktreeOwner({ threadId, worktreePath })))
        ) {
          return `Thread ${threadId}'s work resumed before it was parked.`;
        }
      }
      if (
        guard.sharedWorktree !== undefined &&
        !(yield* projectionStore.hasOtherLiveWorktreeOwner({ threadId, ...guard.sharedWorktree }))
      ) {
        return `Thread ${threadId} became the last live chat in its worktree before automatic settlement.`;
      }
      return null;
    });

    const workflowParticipantRefusal = Effect.fn("EventSink.workflowParticipantRefusal")(function* (
      task: OrchestrationV2Subagent,
    ) {
      const membership = task.workflowParticipation;
      if (!membership) return;
      const members =
        membership.declaredBy === undefined
          ? []
          : (yield* projectionStore.getThreadRecords(task.threadId, ["subagents"], {
              workflowDeclarationId: membership.declaredBy,
            })).subagents;
      return WorkflowRefusal.workflowParticipantRefusal({
        membership,
        rounds:
          membership.declaredBy === undefined
            ? membership.rounds
            : members.find((member) => member.id === membership.declaredBy)?.workflowParticipation
                ?.rounds,
        roster: WorkflowRefusal.acceptedWorkflowRoster(members),
        ended: WorkflowRefusal.endedWorkflowParticipants(members),
        role: task.workflowRole ?? "general",
        choice: {
          driver: task.driver,
          selection: task.modelSelection,
          environmentId: task.remoteChild?.environmentId,
        },
      })?.message;
    });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const reserved: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
            const existing = yield* existingCommandResult(input.commandId);
            return {
              ...existing,
              committed: false as const,
              rejectedByGuard: false as const,
              cancelledEffectIds: [],
            };
          }

          const guardFailure =
            input.autoSettleGuard === undefined
              ? null
              : yield* checkAutoSettleGuard(input.threadId, input.autoSettleGuard);
          if (guardFailure !== null) {
            const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: sequence,
              status: "rejected",
              error: guardFailure,
            };
            yield* commandReceipts.upsert(receipt);
            return {
              receipt,
              storedEvents: [],
              outcomes: [],
              committed: false as const,
              rejectedByGuard: true as const,
              cancelledEffectIds: [],
            };
          }

          // Planning does not lock the source. Once deletion commits, maintenance
          // can remove its checkpoints, so a new fork must not revive that history.
          if (input.commandType === "thread.fork") {
            for (const event of input.events) {
              if (event.type !== "thread.created" || event.payload.forkedFrom?.type !== "run")
                continue;
              const sourceId = event.payload.forkedFrom.threadId;
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (source.length === 0) {
                const receipt: CommandReceiptStore.CommandReceiptV2 = {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  acceptedAt: input.acceptedAt,
                  resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
                  status: "rejected",
                  error: "Cannot fork a missing or deleted thread.",
                };
                yield* commandReceipts.upsert(receipt);
                return {
                  receipt,
                  storedEvents: [],
                  committed: false as const,
                  cancelledEffectIds: [],
                };
              }
            }
          }

          // A local pre-send retry can rebind a participant without taking the parent's dispatch lock.
          if (
            input.commandType === "delegated_task.request" ||
            input.commandType === "delegated_task.remote.request"
          ) {
            for (const event of input.events) {
              if (
                event.type !== "subagent.updated" ||
                !event.payload.workflowParticipation ||
                event.payload.replacedByTaskId !== undefined
              )
                continue;
              const error = yield* workflowParticipantRefusal(event.payload);
              if (error !== undefined) {
                const receipt = { ...reserved, status: "rejected" as const, error };
                yield* commandReceipts.upsert(receipt);
                return {
                  receipt,
                  storedEvents: [],
                  outcomes: [],
                  committed: true as const,
                  rejectedByGuard: false as const,
                  cancelledEffectIds: [],
                };
              }
            }
          }

          const normalized = yield* normalizeEvents(input.events, input.commandId);
          const storedEvents = yield* eventStore.append({
            commandId: input.commandId,
            events: normalized,
          });
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (input.effects.length === 0
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          const outcomes = yield* applyStoredEvents(storedEvents);
          yield* effectOutbox.enqueue(input.effects);
          const receipt = { ...reserved, resultSequence: sequence };
          yield* commandReceipts.upsert(receipt);
          const cancelledEffectIds =
            input.cancelUnsettledEffects === undefined
              ? []
              : yield* effectOutbox.cancelUnsettled({
                  threadId: input.threadId,
                  ...input.cancelUnsettledEffects,
                });
          return {
            receipt,
            storedEvents,
            outcomes,
            committed: true as const,
            rejectedByGuard: false as const,
            cancelledEffectIds,
          };
        }),
        (result) =>
          Effect.gen(function* () {
            if (result.receipt.status === "rejected") return;
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            if (result.committed && input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(input.effects.length);
            }
            if (result.committed) yield* publishStoredEvents(result.storedEvents, result.outcomes);
          }),
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        ...(result.rejectedByGuard ? { rejectedByGuard: true as const } : {}),
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: sequence,
            status: "rejected",
            error: input.error,
          };
          const inserted = yield* commandReceipts.insertIfAbsent(receipt);
          if (inserted) return { receipt, inserted };
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          if (Option.isNone(existing)) {
            return yield* Effect.fail(`Command ${input.commandId} has no thread receipt.`);
          }
          return { receipt: existing.value, inserted };
        }),
      );
    });

    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(`Command ${commandId} was already used by a thread command.` as const),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const result = yield* commitThenPublish(
          [],
          Effect.gen(function* () {
            const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
              commandId: input.commandId,
              projectId: input.projectId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: 0,
              status: "accepted",
              error: null,
            };
            if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
              return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
            }
            const event = yield* eventStore.appendProjectEvent(input.event);
            yield* projectStore.apply(event);
            const receipt = { ...reserved, resultSequence: event.sequence };
            yield* commandReceipts.upsert(receipt);
            return { receipt, event };
          }),
          (result) =>
            result.event === undefined ? Effect.void : eventStore.publishCommitted([result.event]),
        );
        return { receipt: result.receipt, committed: result.event !== undefined };
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
        Stream.unwrap(
          eventStore
            .read({
              afterSequence,
              throughSequence: input.throughSequence,
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
              limit: pageSize,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) => Array.from(chunk)),
              Effect.map((events) => {
                if (events.length === 0) {
                  return Stream.empty;
                }
                const current = Stream.fromIterable(events);
                const last = events.at(-1)?.sequence ?? input.throughSequence;
                return events.length < pageSize || last >= input.throughSequence
                  ? current
                  : Stream.concat(current, loop(last));
              }),
            ),
        );
      return loop(input.afterSequence);
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType);
      const replay = (throughSequence: number) =>
        catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      return Stream.unwrap(
        Effect.gen(function* () {
          let pubsub = liveEvents;
          if (input?.eventType !== undefined) {
            const existing = liveEventsByType.get(input.eventType);
            if (existing !== undefined) {
              pubsub = existing;
            } else {
              const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
              pubsub = liveEventsByType.get(input.eventType) ?? created;
              liveEventsByType.set(input.eventType, pubsub);
            }
          }
          if (input?.bounded === true) {
            return replayAndBufferProjectedLiveEvents({
              subscribe: PubSub.subscribe(pubsub),
              latestSequence: eventStore.latestSequence(),
              afterSequence,
              filter: matches,
              replay,
              project: projectStoredEventForWire,
            });
          }
          const subscription = yield* PubSub.subscribe(pubsub);
          const highWater = yield* eventStore.latestSequence();
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
            Stream.filter(matches),
          );
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    // Waits only for queued provider snapshots of `threadIds`, the threads this write touches.
    const commitThenPublish = <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.flatMap(CurrentProviderBatch, (batch) =>
        batch === undefined
          ? Effect.flatMap(Effect.serviceOption(sql.transactionService), (existing) =>
              Option.isSome(existing)
                ? commitThenPublishNow(transaction, publish)
                : coordinator.barrier(commitThenPublishNow(transaction, publish), threadIds),
            )
          : transaction.pipe(
              Effect.tap((committed) =>
                Effect.sync(() => {
                  batch.publish.push(publish(committed));
                }),
              ),
            ),
      );

    const withProviderBatch: EventSinkV2Shape["withProviderBatch"] = Effect.fn(
      "orchestrationV2.EventSink.providerBatch",
    )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      if ((yield* CurrentProviderBatch) !== undefined) return yield* effect;
      const batch: ProviderBatchPublication = {
        publish: [],
        eventCount: 0,
        projection: { nodeReads: new Map(), threadTouches: new Map() },
        projectedSequence: undefined,
      };
      let started = false;
      const result = yield* commitThenPublishNow(
        Effect.sync(() => {
          started = true;
        }).pipe(
          Effect.andThen(
            effect.pipe(
              Effect.provideService(CurrentProviderBatch, batch),
              Effect.provideService(ProjectionStore.ProviderBatchProjectionState, batch.projection),
              Effect.tap(() =>
                ProjectionStore.writeThreadTouches(sql, batch.projection.threadTouches).pipe(
                  Effect.andThen(
                    batch.projectedSequence === undefined
                      ? Effect.void
                      : recordProjectedSequence(batch.projectedSequence),
                  ),
                ),
              ),
            ),
          ),
        ),
        () => Effect.forEach(batch.publish, (publish) => publish, { discard: true }),
      ).pipe(
        // Normalization mutates run-local state, so only retry before its transaction body starts.
        Effect.retry({
          while: (cause) =>
            !started && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
          times: 2,
        }),
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause)
            ? new EventSinkWriteError({ eventCount: batch.eventCount, cause })
            : cause,
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": batch.eventCount,
        "orchestration_v2.batch_writes": batch.publish.length,
      });
      return result;
    });

    const coordinator = yield* ProviderCommitBatch.make(
      (work) =>
        withProviderBatch(work).pipe(
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        ),
      yield* ProviderCommitBatch.enabled,
      // Each snapshot owns a savepoint and its deferred publications within the shared commit.
      Effect.fnUntraced(function* (
        work: Effect.Effect<void, ProviderCommitBatch.CommitBatchError>,
      ) {
        const batch = yield* CurrentProviderBatch;
        const publicationCount = batch?.publish.length ?? 0;
        const eventCount = batch?.eventCount ?? 0;
        const projectedSequence = batch?.projectedSequence;
        const threadTouches = new Map(batch?.projection.threadTouches);
        return yield* sql.withTransaction(work).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (batch !== undefined) {
                batch.publish.length = publicationCount;
                batch.eventCount = eventCount;
                batch.projectedSequence = projectedSequence;
                batch.projection.nodeReads.clear();
                batch.projection.threadTouches.clear();
                for (const [threadId, updatedAt] of threadTouches)
                  batch.projection.threadTouches.set(threadId, updatedAt);
              }
            }),
          ),
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        );
      }),
      threadViewers.isViewed,
    );

    return EventSinkV2.of({
      consumeProviderEvents: coordinator.consume,
      withProviderBatch,
      write: (input) =>
        writeEffect({ ...input, effects: [] }).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      workflowRetryFingerprint: (projectId, declarationId) =>
        workflowRetryFingerprint(projectId, declarationId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadOwner: (input) =>
        writeIfProviderThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadUnchanged: (input) =>
        writeIfProviderThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      lastCommittedAt: sql<{ readonly updated_at: string }>`
        SELECT updated_at FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'thread-projections'
      `.pipe(
        Effect.map(([row]) =>
          row === undefined ? null : Option.getOrNull(DateTime.make(row.updated_at)),
        ),
        Effect.mapError((cause) => new EventSinkStreamError({ cause })),
        Effect.withSpan("EventSink.lastCommittedAt"),
      ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
    } satisfies EventSinkV2Shape);
  }),
);

/** Share the worker's outbox instance: enqueue wakeups are in-memory. */
export const layerFromStores = layerBase;

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerBase.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
      ThreadViewers.layer,
    ),
  ),
);
