import {
  CommandId,
  type OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2StoredEvent,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  ProviderUserInputAnswers,
  ThreadId,
  ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Statement from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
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
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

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

type StagedBatchWrite =
  | {
      readonly kind: "event";
      readonly write: ProgressWrite;
      readonly threadTouch: readonly [ThreadId, string] | undefined;
      readonly unit: ProviderCommitBatch.CommitUnitContext | undefined;
      readonly unitIndex: number;
    }
  | {
      readonly kind: "position";
      readonly statements: ReadonlyArray<Statement.Statement<unknown>>;
      readonly unit: ProviderCommitBatch.CommitUnitContext | undefined;
      readonly unitIndex: number;
    };
interface ProviderBatchStaging {
  readonly staged: Array<StagedBatchWrite>;
  readonly tx: NodeSqliteClient.DeferredAtomicTransaction;
  materialized: boolean;
  currentUnit: ProviderCommitBatch.CommitUnitContext | undefined;
  currentUnitIndex: number;
  currentUnitStart: number;
  unitSavepoint: boolean;
  rebaseCurrentUnitSnapshot:
    | ((prior: {
        readonly failedEvents: number;
        readonly failedWrites: number;
        readonly rebuiltTouches: boolean;
      }) => void)
    | undefined;
  readonly materialize: Effect.Effect<
    void,
    SqlError.SqlError | ProviderCommitBatch.CommitBatchError
  >;
}
interface ProviderBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  eventCount: number;
  writeCount: number;
  staging?: ProviderBatchStaging;
}
interface ProgressWrite {
  readonly event: OrchestrationV2DomainEvent;
  readonly prefix: ReadonlyArray<Statement.Statement<unknown>>;
  readonly insert: Statement.Statement<{
    readonly sequence: number;
    readonly ordinal?: number;
  }>;
  readonly projections: ReadonlyArray<Statement.Statement<unknown>>;
  readonly payloadLength: number;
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

type EffectCancellation = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["cancelUnsettled"]>[0],
  "threadId"
>;

export interface EventSinkV2Shape {
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2> | ((event: A) => Effect.Effect<boolean, never, R2>),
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
    readonly skipUnchangedNode?: boolean;
    /** Return no events if another thread owns this native session at commit time. */
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    /** Return no events unless this holds at commit time. */
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    /**
     * Rebuilds each run.updated from the stored row with only its delegatedCompletion replaced.
     * The batch must not also change that run's lifecycle.
     */
    readonly updateDelegatedCompletionOnly?: boolean;
    /** Each provider-thread.updated keeps the stored row's contextUsage. */
    readonly keepStoredContextUsage?: boolean;
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    readonly onlyIf?: Effect.Effect<boolean>;
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly guardPendingRequestCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /** Like writeWithEffects' keepStoredContextUsage. */
    readonly keepStoredContextUsage?: boolean;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the expected attempt and ordinal still own the provider thread, protecting newer attempts. */
  readonly writeIfProviderThreadOwner: (input: {
    readonly guardPendingRequestCancellations?: boolean;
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
    readonly cancelUnsettledEffects?: EffectCancellation;
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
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
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
    /** Runs before a new command commits, outside the transaction; a failure commits nothing. */
    readonly beforeCommit?: Effect.Effect<void, unknown>;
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
    /** Ends at this sequence instead of following live events. */
    readonly throughSequence?: number;
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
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
    // Channels per thread, counted rather than set: a released channel can close after its replacement opens.
    const threadChannelCounts = new Map<ThreadId, number>();
    const liveEventsByThread = yield* RcMap.make({
      lookup: (threadId: ThreadId) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            threadChannelCounts.set(threadId, (threadChannelCounts.get(threadId) ?? 0) + 1);
          }).pipe(Effect.andThen(PubSub.unbounded<OrchestrationV2StoredEvent>())),
          (pubsub) =>
            Effect.sync(() => {
              const count = (threadChannelCounts.get(threadId) ?? 1) - 1;
              if (count > 0) threadChannelCounts.set(threadId, count);
              else threadChannelCounts.delete(threadId);
            }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
        ),
    });
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        if (events.length === 0) return;
        yield* PubSub.publishAll(liveEvents, events);
        for (const [type, pubsub] of liveEventsByType) {
          const matched = events.filter((stored) => stored.event.type === type);
          if (matched.length > 0) yield* PubSub.publishAll(pubsub, matched);
        }
        if (!events.some((stored) => threadChannelCounts.has(stored.event.threadId))) return;
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        yield* Effect.scoped(
          Effect.gen(function* () {
            for (const [threadId, batch] of Map.groupBy(
              events,
              (stored) => stored.event.threadId,
            )) {
              if (!threadChannelCounts.has(threadId)) continue;
              const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
              if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
            }
          }),
        );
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
    const publishInOrder = <A, E, R>(
      commit: (
        takeLane: Effect.Effect<void>,
        restore: typeof Effect.interruptible,
      ) => Effect.Effect<A, E, R>,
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
        return commit(takeLane, restore).pipe(
          Effect.tap(publish),
          Effect.ensuring(Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void))),
        );
      });

    const commitThenPublishNow = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      publishInOrder(
        (takeLane, restore) =>
          sql.withTransaction(Effect.tap(restore(transaction), () => takeLane)),
        publish,
      );

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardRequestCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (event.type !== "runtime-request.updated" || event.payload.status !== "cancelled")
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== event.payload.kind ||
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
                (event.payload.type !== "user_input_request" &&
                  event.payload.type !== "approval_request") ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    // Live adapters report a resolved question from their own pending copy, which
    // never carries the user's answer. Keep the answer the orchestrator recorded.
    const decodeStoredAnswers = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ProviderUserInputAnswers),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepRecordedAnswer = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined
      ) {
        const rows = yield* sql<{ readonly answers: string | null }>`
          SELECT json_extract(payload_json, '$.answers') AS answers
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${event.threadId} AND runtime_request_id = ${event.payload.id}
        `;
        const stored = rows[0]?.answers;
        if (stored != null) {
          const answers = yield* decodeStoredAnswers(stored);
          return { ...event, payload: { ...event.payload, answers } };
        }
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined
      ) {
        const current = yield* projectionStore.getTurnItem({
          threadId: event.payload.threadId,
          itemId: event.payload.id,
        });
        if (
          current?.type === "user_input_request" &&
          current.questionAnswer?.requestId === event.payload.requestId
        ) {
          return {
            ...event,
            payload: { ...event.payload, questionAnswer: current.questionAnswer },
          };
        }
      }
      return event;
    });

    // Some agents report usage after their turn settles. The adapter publishes that report
    // session-scoped, so it is stored while the run's own older snapshots of the thread are
    // still queued. A run's snapshot never replaces usage stored from a newer report.
    const decodeStoredContextUsage = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ThreadTokenUsageSnapshot),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepNewerContextUsage = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      keepStored: boolean,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated" || (!keepStored && event.runId == null)) {
        return event;
      }
      const rows = yield* sql<{
        readonly context_usage: string | null;
        readonly updated_at: string | null;
      }>`
        SELECT
          json_extract(payload_json, '$.contextUsage') AS context_usage,
          json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const storedUpdatedAt =
        stored.updated_at === null ? null : DateTime.makeUnsafe(stored.updated_at);
      const olderSnapshot =
        storedUpdatedAt !== null &&
        DateTime.isGreaterThan(storedUpdatedAt, event.payload.updatedAt);
      if (!keepStored && !olderSnapshot) return event;
      const contextUsage =
        stored.context_usage === null
          ? null
          : yield* decodeStoredContextUsage(stored.context_usage);
      return {
        ...event,
        payload: {
          ...event.payload,
          contextUsage,
          // Keep the stored report's time, or the next older snapshot would look newer.
          ...(olderSnapshot && storedUpdatedAt !== null ? { updatedAt: storedUpdatedAt } : {}),
        },
      };
    });

    const normalizeEvents = (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      moveTurnItemToEnd?: OrchestrationV2TurnItem["id"],
      keepStoredContextUsage = false,
    ) => {
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      return Effect.forEach(
        events,
        (input) =>
          Effect.gen(function* (): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
            const event = yield* keepNewerContextUsage(
              yield* keepRecordedAnswer(input),
              keepStoredContextUsage,
            );
            if (event.type !== "turn-item.updated") return event;
            const payload = yield* turnItemPositions.normalize(
              event.payload,
              event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
              event.payload.id === moveTurnItemToEnd,
            );
            return { ...event, payload };
          }),
        { concurrency: 1 },
      );
    };

    const applyStoredEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>) {
        yield* projectionStore.applyStoredEvents(storedEvents);
        // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
        return yield* runOutcomes.prepare(storedEvents);
      });

    // The enclosing write or commit span already traces this per-event projection merge.
    const updateDelegatedCompletionOnly = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      includesRun: (runId: RunId) => boolean,
    ) {
      return yield* Effect.forEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated" || !includesRun(event.payload.id)) return event;
          const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
            runIds: [event.payload.id],
          });
          const current = runs[0];
          return current === undefined
            ? event
            : {
                ...event,
                payload: { ...current, delegatedCompletion: event.payload.delegatedCompletion },
              };
        }),
      );
    });

    type ProgressResult = OrchestrationV2StoredEvent | undefined | SqlError.SqlError;
    interface ProgressGroup {
      readonly writes: ProgressWrite[];
      length: number;
      readonly done: Deferred.Deferred<ReadonlyArray<ProgressResult>, SqlError.SqlError>;
    }
    let waiting: ProgressGroup | undefined;
    const commitProgress = (group: ProgressGroup) =>
      publishInOrder(
        (takeLane) =>
          NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            Effect.gen(function* () {
              if (waiting === group) waiting = undefined;
              const highWater = yield* ProjectionStore.finishProgress(sql);
              const execute = (writes: ProgressWrite[]) => {
                const statements: Statement.Statement<unknown>[] = [];
                const rows: number[] = [];
                for (const write of writes) {
                  statements.push(...write.prefix);
                  rows.push(statements.length);
                  statements.push(write.insert);
                  statements.push(...write.projections);
                }
                statements.push(highWater);
                return batch(statements).pipe(
                  Effect.map((results) =>
                    writes.map(({ event }, i) => {
                      const row = results[rows[i]!]![0] as
                        | { sequence: number; ordinal?: number }
                        | undefined;
                      if (!row) return undefined;
                      const normalized =
                        event.type === "turn-item.updated" && row.ordinal !== undefined
                          ? { ...event, payload: { ...event.payload, ordinal: row.ordinal } }
                          : event;
                      return { sequence: row.sequence, commandId: null, event: normalized };
                    }),
                  ),
                );
              };
              yield* takeLane;
              // Only a definite constraint rollback is safe to retry. Keep the writer
              // until every member settles so a newer snapshot cannot overtake it.
              return yield* execute(group.writes).pipe(
                Effect.catchIf(
                  (error) =>
                    group.writes.length > 1 &&
                    (error.reason._tag === "UniqueViolation" ||
                      error.reason._tag === "ConstraintError"),
                  () =>
                    Effect.forEach(group.writes, (write) =>
                      execute([write]).pipe(
                        Effect.match({
                          onFailure: (error) => error,
                          onSuccess: (events) => events[0],
                        }),
                      ),
                    ),
                ),
              );
            }),
          ),
        (events: ReadonlyArray<ProgressResult>) => {
          const committed = events.filter((event) => event !== undefined && "sequence" in event);
          return committed.length > 0 ? publishStoredEvents(committed, []) : Effect.void;
        },
      );

    // Only join writes already waiting for SQLite. A large group wakes every
    // producer in the same event loop turn, delaying interactive commands.
    const writeProgress = Effect.fnUntraced(function* (write: ProgressWrite) {
      let group = waiting;
      if (!group || group.writes.length >= 16 || group.length + write.payloadLength > 256 * 1024) {
        group = { writes: [], length: 0, done: Deferred.makeUnsafe() };
        waiting = group;
      }
      const index = group.writes.push(write) - 1;
      group.length += write.payloadLength;
      if (index === 0) {
        const exit = yield* Effect.exit(commitProgress(group));
        if (waiting === group) waiting = undefined;
        Deferred.doneUnsafe(group.done, exit);
      }
      const result = (yield* Deferred.await(group.done))[index];
      if (SqlError.isSqlError(result)) return yield* result;
      return result === undefined ? [] : [result];
    }, Effect.uninterruptible);

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0] &
        Pick<Parameters<EventSinkV2Shape["write"]>[0], "moveTurnItemToEnd" | "skipUnchangedNode">,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const event = input.events[0];
      const prepareInsert = eventStore.prepareProgressInsert;
      if (
        event !== undefined &&
        input.events.length === 1 &&
        input.effects.length === 0 &&
        input.onlyIf === undefined &&
        input.commandId === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        input.updateDelegatedCompletionOnly !== true &&
        input.guardPendingRequestCancellations !== true &&
        prepareInsert &&
        projectionStore.prepareProgress
      ) {
        const staging = batch?.staging;
        const canStageInBatch = staging !== undefined && !staging.materialized;
        if (
          canStageInBatch ||
          (batch === undefined &&
            Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
        ) {
          const position =
            event.type === "turn-item.updated" &&
            input.moveTurnItemToEnd === undefined &&
            (canStageInBatch
              ? event.payload.type !== "subagent" &&
                (event.payload.type !== "user_input_request" ||
                  event.payload.questionAnswer !== undefined)
              : event.payload.type === "dynamic_tool" || event.payload.type === "command_execution")
              ? TurnItemPositionStore.preparePosition(sql, {
                  threadId: event.payload.threadId,
                  turnItemId: event.payload.id,
                  runId: event.payload.runId,
                  keepExisting: event.payload.status === "pending",
                })
              : undefined;
          // A complete snapshot has no dependent reads, answer merge or outbox work.
          // Plan updates read the previous plan to compute step durations, so never defer them.
          if (
            position ||
            event.type === "node.updated" ||
            event.type === "message.updated" ||
            (!canStageInBatch && event.type === "plan.updated") ||
            (event.type === "provider-turn.updated" && event.payload.tokenUsage !== undefined)
          ) {
            const insert = yield* prepareInsert(event, position?.ordinal, input.skipUnchangedNode);
            const skipBatchTouch =
              input.skipUnchangedNode === true && event.type === "node.updated";
            const prepareProjections = projectionStore.prepareProgress(
              event,
              insert.payloadJson,
              position?.ordinal,
            );
            const projections = yield* skipBatchTouch
              ? Effect.provideService(
                  prepareProjections,
                  ProjectionStore.ProviderBatchProjectionState,
                  undefined,
                )
              : prepareProjections;
            const progressWrite: ProgressWrite = {
              event,
              prefix: position?.writes ?? [],
              insert: insert.statement,
              payloadLength: insert.payloadJson.length,
              projections,
            };
            if (canStageInBatch && batch !== undefined) {
              const touch: readonly [ThreadId, string] | undefined =
                event.cleanup === true || skipBatchTouch
                  ? undefined
                  : [event.threadId, DateTime.formatIso(event.occurredAt)];
              staging.staged.push({
                kind: "event",
                write: progressWrite,
                threadTouch: touch,
                unit: staging.currentUnit,
                unitIndex: staging.currentUnitIndex,
              });
              batch.writeCount++;
              return [{ sequence: 0, commandId: null, event }];
            }
            return yield* coordinator.barrier(writeProgress(progressWrite), [event.threadId]);
          }
        }
      }
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          if (
            input.skipUnchangedNode &&
            event?.type === "node.updated" &&
            input.events.length === 1 &&
            (yield* projectionStore.isNodeStored(event.payload))
          )
            return { committed: [], outcomes: [] };
          if (input.onlyIf !== undefined && !(yield* input.onlyIf)) {
            return { committed: [], outcomes: [] };
          }
          // Check ownership in the same transaction that claims the native session.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT provider_thread_id
              FROM orchestration_v2_projection_provider_threads
              WHERE driver = ${imported.driver}
                AND provider_instance_id = ${imported.providerInstanceId}
                AND thread_id IS NOT ${imported.appThreadId}
                AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) return { committed: [], outcomes: [] };
          }
          // Checkpoint capture can finish after a cohort writer reads its parent run.
          // Merge in this transaction so the event log and projection keep that completion.
          const events = input.updateDelegatedCompletionOnly
            ? yield* updateDelegatedCompletionOnly(input.events, () => true)
            : input.events;
          const normalized = yield* normalizeEvents(
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(events)
              : events,
            input.moveTurnItemToEnd,
            input.keepStoredContextUsage,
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
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            yield* publishStoredEvents(committed, outcomes);
          }),
      );
      return committed;
    });

    const cancelUnsettledEffects = (threadId: ThreadId, cancellation?: EffectCancellation) =>
      cancellation === undefined
        ? Effect.succeed([])
        : effectOutbox.cancelUnsettled({ threadId, ...cancellation });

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
            }>`
            SELECT
              status,
              json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${input.runId}
              AND thread_id = ${input.threadId}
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

            const normalized = yield* normalizeEvents(
              input.guardPendingRequestCancellations === true
                ? yield* guardRequestCancellations(input.events)
                : input.events,
              undefined,
              input.keepStoredContextUsage,
            );
            const storedEvents = yield* eventStore.append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            const outcomes = yield* applyStoredEvents(storedEvents);
            const cancelledEffectIds = yield* cancelUnsettledEffects(
              input.threadId,
              input.cancelUnsettledEffects,
            );
            yield* effectOutbox.enqueue(input.effects ?? []);
            return { committed: true as const, storedEvents, outcomes, cancelledEffectIds };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              if (result.cancelledEffectIds.length > 0) {
                yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
              }
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(
                  EffectOutbox.lanesForEffects(input.effects),
                  input.effects.length,
                );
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
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(input.events)
              : input.events,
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

          const normalized = yield* normalizeEvents(events);
          const storedEvents = yield* eventStore.append({ events: normalized });
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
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
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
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
          const projectExisting = yield* commandReceipts.getProjectByCommandId(commandId);
          if (Option.isSome(projectExisting)) {
            return yield* Effect.fail(
              `Command ${commandId} was already used by a project command.` as const,
            );
          }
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

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const reserved = yield* commandReceipts.insertIfAbsent({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          if (!reserved) {
            const existing = yield* existingCommandResult(input.commandId);
            return { ...existing, committed: false as const, cancelledEffectIds: [] };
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

          const runId = input.updateDelegatedCompletionOnlyRunId;
          const normalized = yield* normalizeEvents(
            runId === undefined
              ? input.events
              : yield* updateDelegatedCompletionOnly(input.events, (id) => id === runId),
          );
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
          const cancelledEffectIds = yield* cancelUnsettledEffects(
            input.threadId,
            input.cancelUnsettledEffects,
          );
          yield* effectOutbox.enqueue(input.effects);
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          yield* commandReceipts.upsert(receipt);
          return { receipt, storedEvents, outcomes, committed: true as const, cancelledEffectIds };
        }),
        (result) =>
          Effect.gen(function* () {
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            if (result.committed && input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            if (result.committed) yield* publishStoredEvents(result.storedEvents, result.outcomes);
          }),
        "command",
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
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
          if (inserted) {
            return receipt;
          }
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          return Option.getOrElse(existing, () => receipt);
        }),
      );
    });

    const usedByThreadCommand = (commandId: CommandId) =>
      Effect.fail(`Command ${commandId} was already used by a thread command.` as const);
    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => usedByThreadCommand(commandId),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectEvent = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0],
    ) {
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
        "command",
      );
      return { receipt: result.receipt, committed: result.event !== undefined };
    });

    // Project locks don't serialize one command id sent for two projects, so without this both
    // could run beforeCommit and the one that loses the receipt would still have written.
    const beforeCommitLane = yield* Semaphore.make(1);

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const { beforeCommit } = input;
        if (beforeCommit === undefined) return yield* commitProjectEvent(input);
        return yield* beforeCommitLane.withPermit(
          Effect.gen(function* () {
            const existing = yield* commandReceipts.getProjectByCommandId(input.commandId);
            if (Option.isSome(existing)) return { receipt: existing.value, committed: false };
            if (Option.isSome(yield* commandReceipts.getByCommandId(input.commandId))) {
              return yield* usedByThreadCommand(input.commandId);
            }
            yield* beforeCommit;
            return yield* commitProjectEvent(input);
          }),
        );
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
      if (input?.throughSequence !== undefined) {
        const replayed = replay(input.throughSequence);
        return input.bounded === true
          ? replayed.pipe(Stream.map(projectStoredEventForWire))
          : replayed;
      }
      const subscribe = Effect.gen(function* () {
        if (input?.threadId !== undefined) {
          const channel = yield* RcMap.get(liveEventsByThread, input.threadId);
          return yield* PubSub.subscribe(channel);
        }
        if (input?.eventType === undefined) return yield* PubSub.subscribe(liveEvents);
        let pubsub = liveEventsByType.get(input.eventType);
        if (pubsub === undefined) {
          const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
          pubsub = liveEventsByType.get(input.eventType) ?? created;
          liveEventsByType.set(input.eventType, pubsub);
        }
        return yield* PubSub.subscribe(pubsub);
      });
      if (input?.bounded === true) {
        return replayAndBufferProjectedLiveEvents({
          subscribe,
          latestSequence: eventStore.latestSequence(),
          afterSequence,
          filter: matches,
          replay,
          project: projectStoredEventForWire,
        });
      }
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* subscribe;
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
      priority: "command" | "background" = "background",
    ) =>
      Effect.flatMap(CurrentProviderBatch, (batch) =>
        batch === undefined
          ? Effect.flatMap(Effect.serviceOption(sql.transactionService), (existing) =>
              Option.isSome(existing)
                ? commitThenPublishNow(transaction, publish)
                : coordinator.barrier(
                    commitThenPublishNow(transaction, publish),
                    threadIds,
                    priority,
                  ),
            )
          : batch.staging !== undefined
            ? Effect.gen(function* () {
                if (!batch.staging!.materialized) yield* batch.staging!.materialize;
                const committed = yield* batch.staging!.tx.inTransaction(transaction);
                batch.publish.push(publish(committed));
                batch.writeCount++;
                return committed;
              })
            : transaction.pipe(
                Effect.tap((committed) =>
                  Effect.sync(() => {
                    batch.publish.push(publish(committed));
                    batch.writeCount++;
                  }),
                ),
              ),
      );

    // Executes inside the enclosing provider batch span.
    const executeStagedWrites = Effect.fnUntraced(function* (
      writes: ReadonlyArray<StagedBatchWrite>,
      runBatch: SqlClient.SqlClient["batch"],
      options: {
        readonly includeTouches: boolean;
        readonly highWater?: Statement.Statement<unknown>;
      },
    ) {
      const statements: Statement.Statement<unknown>[] = [];
      const eventRows: Array<{
        readonly rowIndex: number;
        readonly event: OrchestrationV2DomainEvent;
      }> = [];
      const touches = options.includeTouches ? new Map<ThreadId, string>() : undefined;
      for (const entry of writes) {
        if (entry.kind === "position") {
          statements.push(...entry.statements);
          continue;
        }
        statements.push(...entry.write.prefix);
        eventRows.push({ rowIndex: statements.length, event: entry.write.event });
        statements.push(entry.write.insert);
        statements.push(...entry.write.projections);
        if (touches !== undefined && entry.threadTouch !== undefined) {
          touches.set(entry.threadTouch[0], entry.threadTouch[1]);
        }
      }
      if (touches !== undefined) {
        for (const [threadId, updatedAt] of touches) {
          statements.push(ProjectionStore.threadTouch(sql, threadId, updatedAt));
        }
      }
      if (options.highWater !== undefined && eventRows.length > 0) {
        statements.push(options.highWater);
      }
      const results = yield* runBatch(statements);
      const committed: Array<OrchestrationV2StoredEvent> = [];
      for (const { rowIndex, event } of eventRows) {
        const row = results[rowIndex]![0] as
          | { readonly sequence: number; readonly ordinal?: number }
          | undefined;
        if (!row) continue;
        const normalized =
          event.type === "turn-item.updated" && row.ordinal !== undefined
            ? { ...event, payload: { ...event.payload, ordinal: row.ordinal } }
            : event;
        committed.push({ sequence: row.sequence, commandId: null, event: normalized });
      }
      return committed;
    });

    const groupStagedByUnit = (writes: ReadonlyArray<StagedBatchWrite>) => {
      const groups: Array<{
        readonly unitIndex: number;
        readonly unit: ProviderCommitBatch.CommitUnitContext | undefined;
        readonly writes: Array<StagedBatchWrite>;
      }> = [];
      for (const entry of writes) {
        const last = groups.at(-1);
        if (last !== undefined && last.unitIndex === entry.unitIndex) {
          last.writes.push(entry);
        } else {
          groups.push({ unitIndex: entry.unitIndex, unit: entry.unit, writes: [entry] });
        }
      }
      return groups;
    };

    const isRetryableConstraintError = (error: unknown): error is SqlError.SqlError =>
      SqlError.isSqlError(error) &&
      (error.reason._tag === "UniqueViolation" || error.reason._tag === "ConstraintError");

    const withProviderBatch: EventSinkV2Shape["withProviderBatch"] = Effect.fn(
      "orchestrationV2.EventSink.providerBatch",
    )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      if ((yield* CurrentProviderBatch) !== undefined) return yield* effect;
      const batch: ProviderBatchPublication = {
        publish: [],
        eventCount: 0,
        writeCount: 0,
        projection: {
          nodeReads: new Map(),
          threadTouches: new Map(),
          projectedSequence: undefined,
        },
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
              Effect.tap(() => ProjectionStore.finishProviderBatch(sql, batch.projection)),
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
        "orchestration_v2.batch_writes": batch.writeCount,
      });
      return result;
    });

    const commitProviderBatch = Effect.fn("orchestrationV2.EventSink.providerBatch")(function* (
      work: Effect.Effect<void, ProviderCommitBatch.CommitBatchError>,
    ) {
      const batch: ProviderBatchPublication = {
        publish: [],
        eventCount: 0,
        writeCount: 0,
        projection: {
          nodeReads: new Map(),
          threadTouches: new Map(),
          projectedSequence: undefined,
        },
      };
      yield* publishInOrder(
        (takeLane, restore) =>
          NodeSqliteClient.withDeferredAtomicTransaction(sql, (tx) =>
            Effect.gen(function* () {
              const staging: ProviderBatchStaging = {
                staged: [],
                tx,
                materialized: false,
                currentUnit: undefined,
                currentUnitIndex: 0,
                currentUnitStart: 0,
                unitSavepoint: false,
                rebaseCurrentUnitSnapshot: undefined,
                materialize: Effect.gen(function* () {
                  if (staging.materialized) return;
                  yield* tx.openTransaction;
                  const prior = staging.staged.slice(0, staging.currentUnitStart);
                  const current = staging.staged.slice(staging.currentUnitStart);
                  staging.staged.length = 0;
                  const recordCommitted = (
                    committed: ReadonlyArray<OrchestrationV2StoredEvent>,
                  ) => {
                    if (committed.length === 0) return;
                    batch.publish.push(publishStoredEvents(committed, []));
                    batch.projection.projectedSequence = committed.at(-1)!.sequence;
                  };
                  let priorFailedEvents = 0;
                  let priorFailedWrites = 0;
                  let priorRebuiltTouches = false;
                  if (prior.length > 0) {
                    const groups = groupStagedByUnit(prior);
                    const flushed = yield* tx
                      .inTransaction(
                        sql.withTransaction(
                          executeStagedWrites(prior, sql.batch, { includeTouches: false }),
                        ),
                      )
                      .pipe(
                        Effect.catchIf(
                          (error) =>
                            groups.some((group) => group.unit !== undefined) &&
                            isRetryableConstraintError(error),
                          () =>
                            Effect.gen(function* () {
                              priorRebuiltTouches = true;
                              const committed: Array<OrchestrationV2StoredEvent> = [];
                              const failedStreams = new Map<
                                object,
                                Cause.Cause<ProviderCommitBatch.CommitBatchError>
                              >();
                              batch.projection.threadTouches.clear();
                              for (const group of groups) {
                                const groupEventCount = group.writes.filter(
                                  (entry) => entry.kind === "event",
                                ).length;
                                const priorFailure =
                                  group.unit !== undefined
                                    ? failedStreams.get(group.unit.streamOwner)
                                    : undefined;
                                if (priorFailure !== undefined) {
                                  batch.writeCount -= groupEventCount;
                                  batch.eventCount -= groupEventCount;
                                  priorFailedWrites += groupEventCount;
                                  priorFailedEvents += groupEventCount;
                                  group.unit!.onDeferredFailure(priorFailure);
                                  continue;
                                }
                                const exit = yield* tx
                                  .inTransaction(
                                    sql.withTransaction(
                                      executeStagedWrites(group.writes, sql.batch, {
                                        includeTouches: false,
                                      }),
                                    ),
                                  )
                                  .pipe(Effect.exit);
                                if (exit._tag === "Success") {
                                  committed.push(...exit.value);
                                  for (const entry of group.writes) {
                                    if (entry.kind === "event" && entry.threadTouch !== undefined) {
                                      batch.projection.threadTouches.set(
                                        entry.threadTouch[0],
                                        entry.threadTouch[1],
                                      );
                                    }
                                  }
                                } else {
                                  batch.writeCount -= groupEventCount;
                                  batch.eventCount -= groupEventCount;
                                  priorFailedWrites += groupEventCount;
                                  priorFailedEvents += groupEventCount;
                                  if (group.unit !== undefined) {
                                    const failureCause = Cause.fail(
                                      new ProviderCommitBatch.CommitBatchError({
                                        cause: new EventSinkWriteError({
                                          eventCount: groupEventCount,
                                          cause: Cause.squash(exit.cause),
                                        }),
                                      }),
                                    );
                                    failedStreams.set(group.unit.streamOwner, failureCause);
                                    group.unit.onDeferredFailure(failureCause);
                                  }
                                }
                              }
                              return committed;
                            }),
                        ),
                      );
                    recordCommitted(flushed);
                  }
                  staging.materialized = true;
                  staging.rebaseCurrentUnitSnapshot?.({
                    failedEvents: priorFailedEvents,
                    failedWrites: priorFailedWrites,
                    rebuiltTouches: priorRebuiltTouches,
                  });
                  if (
                    staging.currentUnit !== undefined &&
                    !staging.currentUnit.streamOwner.active
                  ) {
                    return yield* new ProviderCommitBatch.CommitBatchError({
                      cause: new EventSinkWriteError({
                        eventCount: current.filter((entry) => entry.kind === "event").length,
                        cause: "Provider stream already failed earlier in batch.",
                      }),
                    });
                  }
                  if (staging.currentUnit?.isolated === true) {
                    yield* tx.inTransaction(sql.unsafe("SAVEPOINT effect_sql_unit"));
                    staging.unitSavepoint = true;
                  }
                  if (current.length > 0) {
                    const flushed = yield* tx.inTransaction(
                      executeStagedWrites(current, sql.batch, { includeTouches: false }),
                    );
                    recordCommitted(flushed);
                    for (const entry of current) {
                      if (entry.kind === "event" && entry.threadTouch !== undefined) {
                        batch.projection.threadTouches.set(
                          entry.threadTouch[0],
                          entry.threadTouch[1],
                        );
                      }
                    }
                  }
                }),
              };
              const positionCoordinator: TurnItemPositionStore.ProviderBatchPositionCoordinator = {
                stageWrites: (statements) => {
                  if (staging.materialized) return false;
                  staging.staged.push({
                    kind: "position",
                    statements,
                    unit: staging.currentUnit,
                    unitIndex: staging.currentUnitIndex,
                  });
                  return true;
                },
                inTransaction: (effect) =>
                  Effect.suspend(() =>
                    staging.materialized
                      ? staging.tx.inTransaction(effect)
                      : staging.materialize.pipe(Effect.andThen(staging.tx.inTransaction(effect))),
                  ),
              };
              batch.staging = staging;
              yield* restore(
                work.pipe(
                  Effect.provideService(CurrentProviderBatch, batch),
                  Effect.provideService(
                    ProjectionStore.ProviderBatchProjectionState,
                    batch.projection,
                  ),
                  Effect.provideService(
                    TurnItemPositionStore.ProviderBatchPositionState,
                    positionCoordinator,
                  ),
                ),
              );
              if (staging.materialized) {
                yield* tx.inTransaction(ProjectionStore.finishProviderBatch(sql, batch.projection));
                yield* takeLane;
                yield* tx.commitTransaction;
                return { kind: "materialized" as const, publish: batch.publish };
              }
              if (staging.staged.length === 0) {
                yield* tx.commitTransaction;
                return {
                  kind: "staged" as const,
                  committed: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
              const highWater = yield* ProjectionStore.finishProgress(sql);
              const groups = groupStagedByUnit(staging.staged);
              const runAtomic = (writes: ReadonlyArray<StagedBatchWrite>) =>
                executeStagedWrites(writes, tx.atomicBatch, {
                  includeTouches: true,
                  highWater,
                }).pipe(
                  Effect.retry({
                    while: (cause) =>
                      SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
                    times: 2,
                  }),
                );
              yield* takeLane;
              const committed = yield* runAtomic(staging.staged).pipe(
                Effect.catchIf(
                  (error) => groups.length > 1 && isRetryableConstraintError(error),
                  () =>
                    Effect.gen(function* () {
                      const succeeded: Array<OrchestrationV2StoredEvent> = [];
                      const failedStreams = new Map<
                        object,
                        Cause.Cause<ProviderCommitBatch.CommitBatchError>
                      >();
                      for (const group of groups) {
                        const groupEventCount = group.writes.filter(
                          (entry) => entry.kind === "event",
                        ).length;
                        const priorFailure =
                          group.unit !== undefined
                            ? failedStreams.get(group.unit.streamOwner)
                            : undefined;
                        if (priorFailure !== undefined) {
                          batch.writeCount -= groupEventCount;
                          batch.eventCount -= groupEventCount;
                          group.unit!.onDeferredFailure(priorFailure);
                          continue;
                        }
                        const exit = yield* runAtomic(group.writes).pipe(Effect.exit);
                        if (exit._tag === "Success") {
                          succeeded.push(...exit.value);
                        } else {
                          batch.writeCount -= groupEventCount;
                          batch.eventCount -= groupEventCount;
                          if (group.unit !== undefined) {
                            const failureCause = Cause.fail(
                              new ProviderCommitBatch.CommitBatchError({
                                cause: new EventSinkWriteError({
                                  eventCount: groupEventCount,
                                  cause: Cause.squash(exit.cause),
                                }),
                              }),
                            );
                            failedStreams.set(group.unit.streamOwner, failureCause);
                            group.unit.onDeferredFailure(failureCause);
                          }
                        }
                      }
                      return succeeded;
                    }),
                ),
              );
              yield* tx.commitTransaction;
              return { kind: "staged" as const, committed };
            }),
          ),
        (result) =>
          result.kind === "materialized"
            ? Effect.forEach(result.publish, (publish) => publish, { discard: true })
            : result.committed.length > 0
              ? publishStoredEvents(result.committed, [])
              : Effect.void,
      ).pipe(
        Effect.mapError((cause) =>
          ProviderCommitBatch.isCommitBatchError(cause)
            ? cause
            : new ProviderCommitBatch.CommitBatchError({
                cause: SqlError.isSqlError(cause)
                  ? new EventSinkWriteError({ eventCount: batch.eventCount, cause })
                  : cause,
              }),
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": batch.eventCount,
        "orchestration_v2.batch_writes": batch.writeCount,
      });
    });

    const coordinator = yield* ProviderCommitBatch.make(
      commitProviderBatch,
      yield* ProviderCommitBatch.enabled,
      // Each snapshot owns either an in-memory staging slice or a savepoint within the shared commit.
      Effect.fnUntraced(function* (
        work: Effect.Effect<void, ProviderCommitBatch.CommitBatchError>,
        unit: ProviderCommitBatch.CommitUnitContext,
      ) {
        const batch = yield* CurrentProviderBatch;
        const staging = batch?.staging;
        let publicationCount = batch?.publish.length ?? 0;
        let eventCount = batch?.eventCount ?? 0;
        let writeCount = batch?.writeCount ?? 0;
        let projectedSequence = batch?.projection.projectedSequence;
        let threadTouches = new Map(batch?.projection.threadTouches);
        const restoreBatchState = Effect.sync(() => {
          if (batch !== undefined) {
            batch.publish.length = publicationCount;
            batch.eventCount = eventCount;
            batch.writeCount = writeCount;
            batch.projection.projectedSequence = projectedSequence;
            batch.projection.nodeReads.clear();
            batch.projection.threadTouches.clear();
            for (const [threadId, updatedAt] of threadTouches)
              batch.projection.threadTouches.set(threadId, updatedAt);
          }
        });
        if (staging === undefined) {
          return yield* (unit.isolated ? sql.withTransaction(work) : work).pipe(
            Effect.onError(() => restoreBatchState),
            Effect.mapError((cause) =>
              ProviderCommitBatch.isCommitBatchError(cause)
                ? cause
                : new ProviderCommitBatch.CommitBatchError({ cause }),
            ),
          );
        }
        staging.currentUnitIndex++;
        let savedStaged = staging.staged.slice();
        staging.currentUnit = unit;
        staging.currentUnitStart = savedStaged.length;
        staging.unitSavepoint = false;
        staging.rebaseCurrentUnitSnapshot = (prior) => {
          savedStaged = [];
          if (batch !== undefined) {
            publicationCount = batch.publish.length;
            eventCount -= prior.failedEvents;
            writeCount -= prior.failedWrites;
            projectedSequence = batch.projection.projectedSequence;
            if (prior.rebuiltTouches) {
              threadTouches = new Map(batch.projection.threadTouches);
            }
          }
        };
        const runWork = staging.materialized
          ? unit.isolated
            ? staging.tx.inTransaction(sql.withTransaction(work))
            : staging.tx.inTransaction(work)
          : work;
        return yield* runWork.pipe(
          Effect.tap(() =>
            Effect.suspend(() => {
              if (!staging.unitSavepoint) return Effect.void;
              staging.unitSavepoint = false;
              return staging.tx.inTransaction(sql.unsafe("RELEASE SAVEPOINT effect_sql_unit"));
            }),
          ),
          Effect.onError(() =>
            Effect.suspend(() => {
              staging.staged.splice(0, staging.staged.length, ...savedStaged);
              if (!staging.unitSavepoint) return restoreBatchState;
              staging.unitSavepoint = false;
              return staging.tx
                .inTransaction(sql.unsafe("ROLLBACK TO SAVEPOINT effect_sql_unit"))
                .pipe(
                  Effect.andThen(
                    staging.tx.inTransaction(sql.unsafe("RELEASE SAVEPOINT effect_sql_unit")),
                  ),
                  Effect.ignore,
                  Effect.andThen(restoreBatchState),
                );
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              staging.currentUnit = undefined;
              staging.rebaseCurrentUnitSnapshot = undefined;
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
