import {
  CommandId,
  type OrchestrationV2AppThread,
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
import type {
  ProgressRow,
  UnsequencedProjectEvent,
} from "../persistence/OrchestrationEventStore.ts";
import { projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { ExclusiveServerLockId } from "../serverOwnership.ts";
import * as WorkspaceSetupOwner from "./workspaceSetupOwner.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  normalizeTranscript,
  prepareTranscriptKeys,
  withTranscriptIds,
} from "./workflowTranscriptIdentity.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const RunSetup = Schema.Struct({
  commandId: CommandId,
  previousPath: Schema.NullOr(Schema.String),
  owner: CommandReceiptStore.SetupOwner,
});
export type RunSetup = typeof RunSetup.Type;
const RunSetupJson = Schema.fromJsonString(RunSetup);
const decodeRunSetup = Schema.decodeUnknownEffect(RunSetupJson);
const encodeRunSetup = Schema.encodeEffect(RunSetupJson);
const decodeEmptyOwner = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CommandReceiptStore.EmptySetupState),
);
const unclaimedSetup = JSON.stringify({ setupOwner: null });

export type LaunchDraft = Pick<
  OrchestrationV2AppThread,
  "projectId" | "worktreePath" | "branch" | "archivedAt"
> & {
  /** Only an explicit launch requires a fully empty history. A normal first run can follow an import. */
  readonly allowExistingMessages: boolean;
  readonly requireVerifiedSetup?: boolean;
  readonly launchSequence?: number;
};

export const pendingWorkspaceMessage =
  "Try again after workspace setup finishes. If setup stopped, move this thread to another project or start a new thread. If the launch used a clientRequestId, the original caller can retry with the same ID, an explicit worktree and no prompt.";

export const unknownWorkspaceSetupMessage =
  "The previous server did not record whether setup finished. Check the workspace before sending the prompt directly to the thread.";

export const missingWorkspaceMessage =
  "The previous server did not save a workspace for this thread. Move it to another project or start a new thread. For a worktree launch, the original caller can retry with the same clientRequestId, an explicit worktree and no prompt.";

export class LaunchDraftChangedError extends Schema.TaggedError<LaunchDraftChangedError>()(
  "LaunchDraftChangedError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["invalid-draft", "preparing", "unknown-setup", "missing-workspace"]),
  },
) {
  override get message(): string {
    if (this.reason === "missing-workspace") return missingWorkspaceMessage;
    if (this.reason === "unknown-setup") return unknownWorkspaceSetupMessage;
    if (this.reason === "preparing") return pendingWorkspaceMessage;
    return "The thread changed. Check its workspace and messages, then try again.";
  }
}
export const isLaunchDraftChangedError = Schema.is(LaunchDraftChangedError);

class WorkspaceSetupChangedError extends Schema.TaggedError<WorkspaceSetupChangedError>()(
  "WorkspaceSetupChangedError",
  { runId: RunId, commandType: Schema.String },
) {
  override get message(): string {
    return "Workspace preparation changed. Retry after cleanup finishes.";
  }
}
export const isWorkspaceSetupChangedError = Schema.is(WorkspaceSetupChangedError);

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

interface ProviderBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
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
    readonly onlyIf?: Effect.Effect<
      boolean,
      EventSinkStreamError | ProjectionStore.ProjectionStoreV2Error
    >;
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
    readonly onlyIf?: Effect.Effect<
      boolean,
      EventSinkStreamError | ProjectionStore.ProjectionStoreV2Error
    >;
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
  readonly getRunSetup: (runId: RunId) => Effect.Effect<RunSetup | null, EventSinkV2Error>;
  readonly changeRunSetup: (
    runId: RunId,
    expected: RunSetup | null,
    next: RunSetup,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly findUnfinishedSetup: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ThreadId | undefined, EventSinkStreamError>;
  readonly getEmptySetupState: (
    threadId: ThreadId,
  ) => Effect.Effect<"owned" | "released" | undefined, EventSinkStreamError>;
  readonly isLegacyWorkspaceDraft: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EventSinkStreamError>;
  readonly isPendingLegacyMcpLaunch: (
    threadId: ThreadId,
    projectId: ProjectId,
  ) => Effect.Effect<boolean, EventSinkStreamError>;
  readonly recoverUnboundLaunch: (
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    originalBranch: string | null,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly commitCommand: (input: {
    readonly preparedRunId?: RunId;
    readonly workspaceSetup?: RunSetup | undefined;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly expectedDraft?: LaunchDraft;
    readonly launchResult?: CommandReceiptStore.CommandReceiptV2["launchResult"];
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
    const liveEventsByThread = yield* RcMap.make({
      lookup: (_threadId: ThreadId) =>
        Effect.acquireRelease(PubSub.unbounded<OrchestrationV2StoredEvent>(), PubSub.shutdown),
    });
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
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        for (const [threadId, batch] of Map.groupBy(events, (stored) => stored.event.threadId)) {
          const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
          if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
        }
      }, Effect.scoped);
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
            const resolved = yield* normalizeTranscript(sql, input);
            const event = yield* keepNewerContextUsage(
              yield* keepRecordedAnswer(resolved),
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

    interface ProgressWrite {
      readonly event: OrchestrationV2DomainEvent;
      readonly prefix: ReadonlyArray<Statement.Statement<unknown>>;
      readonly insert: Statement.Statement<ProgressRow>;
      readonly projections: ReadonlyArray<Statement.Statement<unknown>>;
      readonly payloadLength: number;
    }
    const progressResult = (
      input: OrchestrationV2DomainEvent,
      row: ProgressRow | undefined,
    ): OrchestrationV2StoredEvent | undefined => {
      if (!row) return undefined;
      const event = withTranscriptIds(input, row);
      const normalized =
        event.type === "turn-item.updated" && row.ordinal !== undefined
          ? { ...event, payload: { ...event.payload, ordinal: row.ordinal } }
          : event;
      return { sequence: row.sequence, commandId: null, event: normalized };
    };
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
                    writes.map(({ event }, i) =>
                      progressResult(event, results[rows[i]!]![0] as ProgressRow | undefined),
                    ),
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
      const keys =
        event && input.events.length === 1 ? prepareTranscriptKeys(sql, event) : undefined;
      if (
        event !== undefined &&
        input.events.length === 1 &&
        input.effects.length === 0 &&
        input.onlyIf === undefined &&
        input.commandId === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        prepareInsert &&
        projectionStore.prepareProgress &&
        (batch === undefined
          ? Option.isNone(yield* Effect.serviceOption(sql.transactionService))
          : keys !== undefined)
      ) {
        const position =
          event.type === "turn-item.updated" &&
          (event.payload.type === "dynamic_tool" ||
            event.payload.type === "command_execution" ||
            (keys &&
              (event.payload.type === "reasoning" ||
                event.payload.type === "assistant_message"))) &&
          input.moveTurnItemToEnd === undefined
            ? TurnItemPositionStore.preparePosition(sql, {
                threadId: event.payload.threadId,
                turnItemId: keys?.turnItemId ?? event.payload.id,
                runId: event.payload.runId,
                keepExisting: event.payload.status === "pending",
              })
            : undefined;
        // A complete snapshot has no dependent reads, answer merge or outbox work.
        if (
          position ||
          event.type === "node.updated" ||
          event.type === "message.updated" ||
          event.type === "plan.updated" ||
          (event.type === "provider-turn.updated" && event.payload.tokenUsage !== undefined)
        ) {
          const insert = yield* prepareInsert(
            event,
            position?.ordinal,
            input.skipUnchangedNode,
            keys,
          );
          const prefix = position?.writes ?? [];
          if (keys?.reclaim) prefix.unshift(keys.reclaim);
          const previousTouch = batch?.projection.threadTouches.get(event.threadId);
          const projections = yield* projectionStore.prepareProgress(
            event,
            insert.payloadJson,
            position?.ordinal,
          );
          if (batch !== undefined) {
            // This provider batch already holds the transaction. Keep its deferred
            // publication and preserve the prior thread time when a node was unchanged.
            const results = yield* sql.batch([...prefix, insert.statement, ...projections]);
            const stored = progressResult(
              event,
              results[prefix.length]?.[0] as ProgressRow | undefined,
            );
            if (!stored) {
              if (previousTouch === undefined)
                batch.projection.threadTouches.delete(event.threadId);
              else batch.projection.threadTouches.set(event.threadId, previousTouch);
              return [];
            }
            batch.projection.projectedSequence = stored.sequence;
            batch.publish.push(publishStoredEvents([stored], []));
            return [stored];
          }
          return yield* coordinator.barrier(
            writeProgress({
              event,
              prefix,
              insert: insert.statement,
              payloadLength: insert.payloadJson.length,
              projections,
            }),
            [event.threadId],
          );
        }
      }
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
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
          if (
            input.skipUnchangedNode &&
            normalized.length === 1 &&
            normalized[0]?.type === "node.updated" &&
            (yield* projectionStore.isNodeStored(normalized[0].payload))
          )
            return { committed: [], outcomes: [] };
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

    const lockId = yield* ExclusiveServerLockId;
    const emptySetup = (threads: ThreadId | ReadonlyArray<ThreadId>) => sql<{
      readonly aggregate_id: ThreadId;
      readonly command_id: CommandId;
      readonly owner: string;
    }>`
      SELECT aggregate_id, command_id, NULLIF(launch_result, '') -> '$.setupOwner' AS owner
      FROM orchestration_command_receipts
      WHERE aggregate_kind = 'thread'
        AND aggregate_id ${
          typeof threads === "string"
            ? sql`= ${threads}`
            : sql`IN (SELECT value FROM json_each(${JSON.stringify(threads)}))`
        }
        AND json_type(NULLIF(launch_result, ''), '$.setupOwner') IS NOT NULL
      LIMIT 1
    `;
    const readEmptySetup = Effect.fn("orchestrationV2.EventSink.readEmptySetup")(function* (
      threadId: ThreadId,
    ) {
      const [row] = yield* emptySetup(threadId).pipe(NodeSqliteClient.readOnly);
      if (!row) return;
      const owner = yield* decodeEmptyOwner(row.owner);
      const owned =
        owner !== null && "pid" in owner && (yield* WorkspaceSetupOwner.isLive(owner, lockId));
      const state: "owned" | "released" = owned ? "owned" : "released";
      return { commandId: row.command_id, owner, state };
    });

    // Older launches recorded even a root binding as a :workspace command.
    // A branch choice invalidates older launches without confirming the checkout.
    const latestWorkspaceChange = (threadId: ThreadId, scope: "binding" | "selection") => sql<{
      readonly legacy: number;
    }>`
      SELECT result_sequence, command_type = 'thread.metadata.update' AND launch_result = '' AS legacy
      FROM orchestration_command_receipts
      WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId} AND status = 'accepted'
        ${scope === "binding" ? sql`AND launch_result IS NOT '"branch"'` : sql``}
        AND (command_type IN ('thread.workspace.move', 'thread.project.adopt-folder')
          OR (command_type = 'thread.metadata.update' AND (
            launch_result NOT IN ('', '"draft"') OR (launch_result = ''
              AND substr(CAST(command_id AS BLOB), -length(':workspace')) = CAST(':workspace' AS BLOB))
          )))
      ORDER BY result_sequence DESC LIMIT 1
    `;
    const draftWithoutBindingReceipt = (threadId: ThreadId, projectId: ProjectId) => sql`
      SELECT payload_json FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND project_id = ${projectId}
        AND archived_at IS NULL AND deleted_at IS NULL
        AND NOT EXISTS (${latestWorkspaceChange(threadId, "binding")})
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId})
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId})
    `;

    // Only t3_thread_launch used its generated MCP command ID as the thread ID.
    // Other pre-upgrade creates also include ordinary drafts that need no setup.
    const legacyMcpLaunchId =
      /^mcp:(?:launch:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;

    const isPendingLegacyMcpLaunch: EventSinkV2Shape["isPendingLegacyMcpLaunch"] = Effect.fn(
      "orchestrationV2.EventSink.isPendingLegacyMcpLaunch",
    )((threadId, projectId) =>
      legacyMcpLaunchId.test(threadId)
        ? sql`
            SELECT 1 FROM (${draftWithoutBindingReceipt(threadId, projectId)})
            WHERE json_extract(payload_json, '$.createdBy') = 'agent'
              AND json_extract(payload_json, '$.creationSource') = 'mcp'
              AND EXISTS (
                SELECT 1 FROM orchestration_command_receipts
                WHERE command_id = ${threadId} AND aggregate_id = ${threadId}
                  AND aggregate_kind = 'thread' AND command_type = 'thread.create'
                  AND status = 'accepted' AND launch_result = ''
              )
          `.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.mapError((cause) => new EventSinkStreamError({ cause })),
          )
        : Effect.succeed(false),
    );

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

          // A retry reuses the run. Commit its new command id before a replay can
          // start preparation, and do not race cleanup of an interrupted checkout.
          const setup =
            input.workspaceSetup === undefined ? null : yield* encodeRunSetup(input.workspaceSetup);
          if (input.preparedRunId !== undefined) {
            const changed =
              input.commandType === "prepared-run.retry"
                ? yield* sql`
                  UPDATE orchestration_v2_projection_runs
                  SET workspace_setup = ${setup}
                  WHERE run_id = ${input.preparedRunId}
                    AND (status = 'failed' OR (status = 'interrupted'
                      AND json_extract(workspace_setup, '$.owner') IS NULL))
                  RETURNING run_id
                `
                : yield* sql`
                  UPDATE orchestration_v2_projection_runs
                  SET workspace_setup = CASE WHEN ${input.commandType} = 'prepared-run.fail'
                    THEN json_set(workspace_setup, '$.owner', NULL) END
                  WHERE run_id = ${input.preparedRunId} AND status = 'preparing'
                    AND workspace_setup IS ${setup}
                  RETURNING run_id
                `;
            if (changed.length === 0)
              return yield* new WorkspaceSetupChangedError({
                runId: input.preparedRunId,
                commandType: input.commandType,
              });
          }

          // Existing commands replay above. Another server may still be setting up
          // this draft, or have finished and changed the checkout since planning.
          if (input.expectedDraft !== undefined) {
            // A deliberate move can replace a stopped empty launch. Retire its
            // claim under the same writer lock as the move so a retry cannot take it.
            if (
              input.commandType === "thread.workspace.move" ||
              input.launchResult === "workspace"
            ) {
              const pending = yield* readEmptySetup(input.threadId);
              if (pending?.state === "released") {
                yield* commandReceipts.changeWorkspaceSetup(
                  pending.commandId,
                  pending.owner,
                  "empty",
                );
              }
            }
            // The old server wrote its own binding after creation. Only a later
            // choice of workspace must invalidate a prompt under the original key.
            const { launchSequence, archivedAt } = input.expectedDraft;
            const moved =
              launchSequence === undefined
                ? sql`0`
                : sql`EXISTS (
                  SELECT 1 FROM (${latestWorkspaceChange(input.threadId, "selection")})
                  WHERE legacy = 0 AND result_sequence > ${launchSequence}
                )`;
            const startsRun = input.events.some(
              (event) => event.type === "run.created" && event.threadId === input.threadId,
            );
            const needsSetup =
              input.commandType !== "thread.metadata.update" ||
              input.launchResult !== undefined ||
              startsRun;
            // Branch sync includes archived drafts. Match the archive time so a restore wins.
            const blockedByArchive = archivedAt !== null && input.launchResult !== "branch";
            const [draft] = yield* sql<{ readonly preparing: number; readonly changed: number }>`
              SELECT json_extract(payload_json, '$.worktreePath') IS NOT ${input.expectedDraft.worktreePath}
                OR json_extract(payload_json, '$.branch') IS NOT ${input.expectedDraft.branch}
                OR ${moved} AS changed,
                ${needsSetup ? sql`EXISTS (${emptySetup(input.threadId)})` : sql`0`} AS preparing
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${input.threadId} AND project_id = ${input.expectedDraft.projectId}
                AND archived_at IS ${archivedAt === null ? null : DateTime.formatIso(archivedAt)}
                AND deleted_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${input.threadId}
                )
                AND (${input.expectedDraft.allowExistingMessages ? 1 : 0} OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = ${input.threadId}
                ))
            `;
            if (!draft || blockedByArchive || draft.preparing || draft.changed) {
              return yield* new LaunchDraftChangedError({
                threadId: input.threadId,
                reason: draft?.preparing ? "preparing" : "invalid-draft",
              });
            }
            // Legacy launches wrote the binding before setup. Current script settings cannot
            // prove completion. Only a direct send after inspection may start there.
            const bound = input.expectedDraft.worktreePath !== null;
            if (
              (!bound || input.expectedDraft.requireVerifiedSetup) &&
              startsRun &&
              ((bound &&
                (yield* latestWorkspaceChange(input.threadId, "binding"))[0]?.legacy === 1) ||
                (yield* isPendingLegacyMcpLaunch(input.threadId, input.expectedDraft.projectId)))
            ) {
              return yield* new LaunchDraftChangedError({
                threadId: input.threadId,
                reason: bound ? "unknown-setup" : "missing-workspace",
              });
            }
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
          if (setup !== null && input.preparedRunId === undefined) {
            for (const event of input.events) {
              if (event.type !== "run.created" || event.payload.status !== "preparing") continue;
              yield* sql`
                UPDATE orchestration_v2_projection_runs SET workspace_setup = ${setup}
                WHERE run_id = ${event.payload.id}
              `;
            }
          }
          const cancelledEffectIds = yield* cancelUnsettledEffects(
            input.threadId,
            input.cancelUnsettledEffects,
          );
          yield* effectOutbox.enqueue(input.effects);
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            ...(input.launchResult === undefined ? {} : { launchResult: input.launchResult }),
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
              yield* effectOutbox.notifyAvailable(input.effects.length);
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
        const projectedSequence = batch?.projection.projectedSequence;
        const threadTouches = new Map(batch?.projection.threadTouches);
        return yield* sql.withTransaction(work).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (batch !== undefined) {
                batch.publish.length = publicationCount;
                batch.eventCount = eventCount;
                batch.projection.projectedSequence = projectedSequence;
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
      isPendingLegacyMcpLaunch,
      findUnfinishedSetup: Effect.fn("orchestrationV2.EventSink.findUnfinishedSetup")((ids) =>
        emptySetup(ids).pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows[0]?.aggregate_id),
          Effect.mapError((cause) => new EventSinkStreamError({ cause })),
        ),
      ),
      getEmptySetupState: Effect.fn("orchestrationV2.EventSink.getEmptySetupState")((threadId) =>
        readEmptySetup(threadId).pipe(
          Effect.map((pending) => pending?.state),
          Effect.mapError((cause) => new EventSinkStreamError({ cause })),
        ),
      ),
      isLegacyWorkspaceDraft: Effect.fn("orchestrationV2.EventSink.isLegacyWorkspaceDraft")(
        (threadId) =>
          sql`
            SELECT 1 FROM (${latestWorkspaceChange(threadId, "binding")}) WHERE legacy = 1
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
              )
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError((cause) => new EventSinkStreamError({ cause })),
          ),
      ),
      getRunSetup: Effect.fn("orchestrationV2.EventSink.getRunSetup")((runId) =>
        sql<{ readonly workspace_setup: string | null }>`
          SELECT workspace_setup FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
        `.pipe(
          Effect.flatMap(([row]) =>
            row?.workspace_setup == null
              ? Effect.succeed(null)
              : decodeRunSetup(row.workspace_setup),
          ),
          Effect.mapError((cause) => new EventSinkStreamError({ cause })),
        ),
      ),
      changeRunSetup: Effect.fn("orchestrationV2.EventSink.changeRunSetup")(
        (runId, expected, next) =>
          sql`
            UPDATE orchestration_v2_projection_runs
            SET workspace_setup = ${JSON.stringify(next)}
            WHERE run_id = ${runId}
              AND workspace_setup IS ${expected === null ? null : JSON.stringify(expected)}
              AND (status = 'preparing' OR ${next.owner === null ? 1 : 0})
            RETURNING run_id
          `.pipe(
            Effect.map((rows) => rows.length === 1),
            Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
          ),
      ),
      // A concurrent first prompt can mark setup pending before the promptless
      // retry gets here. Both can see it pending. Only one can claim ownership.
      recoverUnboundLaunch: Effect.fn("orchestrationV2.EventSink.recoverUnboundLaunch")(
        (commandId, threadId, projectId, originalBranch) =>
          sql`
            UPDATE orchestration_command_receipts SET launch_result = ${unclaimedSetup}
            WHERE command_id = ${commandId} AND launch_result IN ('', ${unclaimedSetup}) AND command_type = 'thread.create'
              AND aggregate_kind = 'thread' AND aggregate_id = ${threadId} AND status = 'accepted'
              AND EXISTS (
                SELECT 1 FROM (${draftWithoutBindingReceipt(threadId, projectId)})
                WHERE json_extract(payload_json, '$.worktreePath') IS NULL
                  AND json_extract(payload_json, '$.branch') IS ${originalBranch}
              )
            RETURNING command_id
          `.pipe(
            Effect.map((rows) => rows.length === 1),
            Effect.mapError(
              (cause) => new EventSinkWriteError({ commandId, eventCount: 0, cause }),
            ),
          ),
      ),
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
