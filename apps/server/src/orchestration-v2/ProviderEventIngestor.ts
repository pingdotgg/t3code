import {
  NodeId,
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  ThreadId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  OrchestrationV2ProviderTurn,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { AgentScope } from "@t3tools/shared/AgentScope";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  ProviderTurnAnalytics,
  type ProviderTurnAnalyticsContext,
} from "../telemetry/ProviderUsageAnalytics.ts";
import { TOOL_COUNT_FIELDS, type ToolCountField } from "../telemetry/eventProjection.ts";
import { countToolNames, toolNameKey } from "../telemetry/toolNames.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isDelegatedResultItem, isLaunchNoticeItem } from "./NotificationMailbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailureTurnItem } from "@t3tools/provider-core/server/failure";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import { capToolItemForStorage } from "./toolItemStorage.ts";
import { boundFileChangeForStorage } from "./WireProjection.ts";

export class ProviderEventNormalizeError extends Schema.TaggedError<ProviderEventNormalizeError>()(
  "ProviderEventNormalizeError",
  {
    providerSessionId: ProviderSessionId,
    threadId: ThreadId,
    // The rejected payload cannot be validated again while reporting its normalization failure.
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to normalize provider event ${this.eventType} for thread ${this.threadId}.`;
  }
}

export class ProviderEventPublishError extends Schema.TaggedError<ProviderEventPublishError>()(
  "ProviderEventPublishError",
  {
    providerSessionId: ProviderSessionId,
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to publish ${this.eventCount} normalized provider event(s).`;
  }
}

// A write that outlasts busy_timeout at BEGIN IMMEDIATE fails before anything
// commits, and the sink publishes only after a commit, so repeating the whole
// write is safe. Failing it would fail the run over a brief lock.
const isLockTimeout = (error: EventSink.EventSinkV2Error) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const retryLockTimeout = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
  Effect.retry(write, { while: isLockTimeout, times: 2 });

export const ProviderEventIngestorV2Error = Schema.Union([
  ProviderEventNormalizeError,
  ProviderEventPublishError,
]);
export type ProviderEventIngestorV2Error = typeof ProviderEventIngestorV2Error.Type;

type TodoListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

function withPlanStepDurations(
  plan: TodoListPlan,
  previous: TodoListPlan | undefined,
  occurredAt: DateTime.Utc,
): TodoListPlan {
  const occurredAtIso = DateTime.formatIso(occurredAt);
  const occurredAtMs = DateTime.toEpochMillis(occurredAt);
  const previousById = new Map(previous?.steps.map((step) => [step.id, step]));
  // Provider step IDs may be positional. Changed text must not inherit another task's timing.
  const previousStep = (step: TodoListPlan["steps"][number]) => {
    const prior = previousById.get(step.id);
    return prior?.text === step.text ? prior : undefined;
  };
  const hasNewCompletion = plan.steps.some((step) => {
    const prior = previousStep(step);
    return step.status === "completed" && prior?.status !== "completed";
  });
  let fallbackCompletionConsumed = false;

  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const prior = previousStep(step);
      const baseStep = { id: step.id, text: step.text, status: step.status };
      if (step.status === "completed") {
        if (prior?.status === "completed") {
          return {
            ...baseStep,
            ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
          };
        }
        const durationAnchorAt =
          prior?.status === "running" || !fallbackCompletionConsumed
            ? prior?.durationAnchorAt
            : occurredAtIso;
        fallbackCompletionConsumed = true;
        const anchorMs =
          durationAnchorAt === undefined ? occurredAtMs : Date.parse(durationAnchorAt);
        const durationMs = Number.isFinite(anchorMs) ? Math.max(0, occurredAtMs - anchorMs) : 0;
        return {
          ...baseStep,
          ...(durationMs > 0 ? { durationMs } : {}),
        };
      }
      if (step.status === "running") {
        return {
          ...baseStep,
          durationAnchorAt:
            prior?.status === "running" ? (prior.durationAnchorAt ?? occurredAtIso) : occurredAtIso,
        };
      }
      return {
        ...baseStep,
        durationAnchorAt:
          hasNewCompletion || prior?.status !== "pending"
            ? occurredAtIso
            : (prior.durationAnchorAt ?? occurredAtIso),
      };
    }),
  };
}

const CONVERSATION_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
]);

function runsOffNativeBranch(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly providerThreadId: ProviderThreadId;
  readonly retainedNativeTurnIds: ReadonlySet<string>;
  readonly reportingRunId: RunId | undefined;
}): ReadonlyArray<OrchestrationV2Run> {
  const { attempts, providerTurns, runs } = input.projection;
  const attemptById = new Map<string, (typeof attempts)[number]>();
  for (const attempt of attempts) {
    if (!attemptById.has(attempt.id)) attemptById.set(attempt.id, attempt);
  }
  const turnIndexById = new Map<string, number>();
  const turnIndexByAttemptId = new Map<string, number>();
  providerTurns.forEach((turn, index) => {
    if (!turnIndexById.has(turn.id)) turnIndexById.set(turn.id, index);
    if (turn.runAttemptId !== null && !turnIndexByAttemptId.has(turn.runAttemptId)) {
      turnIndexByAttemptId.set(turn.runAttemptId, index);
    }
  });
  const nativeTurnId = (run: OrchestrationV2Run) => {
    if (run.activeAttemptId === null) return null;
    const attempt = attemptById.get(run.activeAttemptId);
    if (attempt === undefined) return null;
    // Earliest turn matching either key, as a single list scan would pick.
    const index = Math.min(
      (attempt.providerTurnId === null ? undefined : turnIndexById.get(attempt.providerTurnId)) ??
        Infinity,
      turnIndexByAttemptId.get(attempt.id) ?? Infinity,
    );
    const ref = providerTurns[index]?.nativeTurnRef;
    return ref?.strength === "strong" ? ref.nativeId : null;
  };
  const settled = runs.flatMap((run) =>
    run.providerThreadId === input.providerThreadId &&
    run.id !== input.reportingRunId &&
    CONVERSATION_RUN_STATUSES.has(run.status)
      ? [{ run, nativeTurnId: nativeTurnId(run) }]
      : [],
  );
  const lastRetainedOrdinal = settled.reduce(
    (last, { run, nativeTurnId }) =>
      nativeTurnId !== null && input.retainedNativeTurnIds.has(nativeTurnId)
        ? Math.max(last, run.ordinal)
        : last,
    0,
  );
  return settled
    .filter(({ run, nativeTurnId }) =>
      nativeTurnId === null
        ? run.ordinal > lastRetainedOrdinal
        : !input.retainedNativeTurnIds.has(nativeTurnId),
    )
    .map(({ run }) => run);
}

export interface ProviderEventIngestInput {
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly commandId?: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly nodeId?: NodeId;
  readonly rawEventId?: RawEventId;
  readonly event: ProviderAdapter.ProviderAdapterEvent;
  /** When the event arrived, for a write that a storage outage may hold until later. */
  readonly observedAt?: DateTime.Utc;
  readonly analyticsContext?: ProviderTurnAnalyticsContext;
}

export interface ProviderEventIngestorV2Shape {
  readonly normalize: (
    input: ProviderEventIngestInput,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, ProviderEventIngestorV2Error>;
  readonly ingestNormalized: (
    input: ProviderEventIngestInput & {
      /** The event may be stale: drop it if it would reopen work that ended after its snapshot. */
      readonly keepLaterEnd?: boolean;
      readonly writeIfRunCurrent?: {
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
      readonly writeIfProviderThreadOwner?: {
        readonly providerThreadId: ProviderThreadId;
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedLastRunOrdinal: number;
      };
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, ProviderEventIngestorV2Error>;
}

export class ProviderEventIngestorV2 extends Context.Service<
  ProviderEventIngestorV2,
  ProviderEventIngestorV2Shape
>()("t3/orchestration-v2/ProviderEventIngestor/ProviderEventIngestorV2") {}

function compactUndefined<T extends Record<string, unknown>>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
}

const decodeDomainEvent = Schema.decodeUnknownEffect(OrchestrationV2DomainEvent);
const sameProviderTurn = Schema.toEquivalence(OrchestrationV2ProviderTurn);

const isEndedProviderTurn = (status: OrchestrationV2ProviderTurn["status"]) =>
  status === "completed" ||
  status === "interrupted" ||
  status === "failed" ||
  status === "cancelled";

/**
 * A live question a running turn starts to wait on. Session-scoped requests (no turn) arrive
 * under the session's request permit and never block a steer, so they stay unlocked.
 */
const opensLiveTurnQuestion = (
  event: ProviderAdapter.ProviderAdapterEvent,
): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "runtime_request.updated" }> =>
  event.type === "runtime_request.updated" &&
  event.runtimeRequest.status === "pending" &&
  event.runtimeRequest.kind === "user_input" &&
  event.runtimeRequest.responseCapability.type === "live" &&
  event.runtimeRequest.providerTurnId !== null;

export const layer: Layer.Layer<
  ProviderEventIngestorV2,
  never,
  | EventSink.EventSinkV2
  | GitVcsDriver.GitVcsDriver
  | IdAllocator.IdAllocatorV2
  | ProjectionStore.ProjectionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | ProviderInstanceRegistry.ProviderInstanceRegistry
> = Layer.effect(
  ProviderEventIngestorV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const analytics = yield* ProviderTurnAnalytics;
    const agentScope = yield* AgentScope;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const usageLimitResets = yield* UsageLimitResetFallback;
    const scope = yield* Effect.scope;
    const completedTurnAnalytics = new Set<string>();
    // Goals known to be stored as blocked, so further updates of one block read nothing.
    const blockedGoals = new Set<ProviderThreadId>();
    // Events built here pass the domain schema; events assembled elsewhere (rewind retirements) do not.
    const decodedEvents = new WeakSet<OrchestrationV2DomainEvent>();
    // When each open provider turn first produced reasoning, a plan or text, for `ttftMs`.
    const firstOutputAt = new Map<string, number>();
    // The tool call items each open provider turn made, by item id, for the Full tool counts.
    // A generic tool call also keeps the key its name is counted under.
    interface CountedTool {
      readonly field: ToolCountField;
      readonly name?: string;
    }
    const toolItems = new Map<string, Map<string, CountedTool>>();
    const MAX_COUNTED_TOOL_ITEMS = 10_000;

    const makeDomainEvent =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        payloadInput: {
          readonly type: OrchestrationV2DomainEvent["type"];
          readonly payload: OrchestrationV2DomainEvent["payload"];
          readonly threadId?: ThreadId;
          readonly runId?: RunId | null;
          readonly nodeId?: NodeId | null;
          readonly occurredAt?: DateTime.Utc;
        },
      ) {
        const threadId = payloadInput.threadId ?? input.threadId;
        const eventId = yield* idAllocator.allocate.event({
          threadId,
          providerSessionId: input.providerSessionId,
        });
        const occurredAt = payloadInput.occurredAt ?? (yield* DateTime.now);
        const event = yield* decodeDomainEvent(
          compactUndefined({
            id: eventId,
            type: payloadInput.type,
            threadId,
            runId: payloadInput.runId ?? input.runId,
            nodeId: payloadInput.nodeId ?? input.nodeId,
            driver: input.event.driver,
            providerInstanceId: input.providerInstanceId,
            rawEventId: input.rawEventId,
            occurredAt,
            payload: payloadInput.payload,
          }),
        );
        decodedEvents.add(event);
        return event;
      });

    const dismissNativeRequests = Effect.fn("ProviderEventIngestor.dismissNativeRequests")(
      function* (
        input: ProviderEventIngestInput,
        providerTurnId: ProviderTurnId,
        threadId = input.threadId,
        retained: ReadonlyArray<RuntimeRequestId> = [],
      ) {
        const pending = yield* projections.getPendingNativeRequests(
          threadId,
          providerTurnId,
          retained,
        );
        if (pending.runtimeRequests.length === 0) return [];
        const now = yield* DateTime.now;
        const requests = yield* Effect.forEach(pending.runtimeRequests, (request) =>
          makeDomainEvent(input, {
            type: "runtime-request.updated",
            threadId,
            nodeId: request.nodeId,
            payload: { ...request, status: "cancelled", resolvedAt: now },
          }),
        );
        const nodes = yield* Effect.forEach(pending.nodes, (node) =>
          makeDomainEvent(input, {
            type: "node.updated",
            threadId,
            nodeId: node.id,
            runId: node.runId,
            payload: { ...node, status: "cancelled", completedAt: now },
          }),
        );
        const items = yield* Effect.forEach(pending.turnItems, (item) =>
          makeDomainEvent(input, {
            type: "turn-item.updated",
            threadId,
            nodeId: item.nodeId,
            runId: item.runId,
            payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
          }),
        );
        return [...requests, ...nodes, ...items];
      },
    );

    const storedProviderTurn = (threadId: ThreadId, providerTurnId: ProviderTurnId) =>
      projections
        .getThreadRecords(threadId, ["providerTurns"], { providerTurnIds: [providerTurnId] })
        .pipe(
          Effect.map(({ providerTurns }) => providerTurns[0]),
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.undefined }),
        );

    /** Stop and session release end stored work directly, without passing through the event stream. */
    const endedAfterSnapshot = Effect.fn("ProviderEventIngestor.endedAfterSnapshot")(function* (
      input: ProviderEventIngestInput,
    ) {
      const { event } = input;
      const endedTurn =
        event.type === "turn.terminal"
          ? { threadId: input.threadId, id: event.providerTurnId, status: event.status }
          : event.type === "provider_turn.updated" && isEndedProviderTurn(event.providerTurn.status)
            ? {
                threadId: event.threadId ?? input.threadId,
                id: event.providerTurn.id,
                status: event.providerTurn.status,
              }
            : undefined;
      if (endedTurn !== undefined) {
        const stored = yield* storedProviderTurn(endedTurn.threadId, endedTurn.id);
        return stored?.status === "interrupted" && endedTurn.status !== "interrupted";
      }
      const snapshot =
        event.type === "subagent.updated"
          ? event.subagent
          : event.type === "node.updated"
            ? event.node
            : event.type === "turn_item.updated"
              ? event.turnItem
              : event.type === "provider_turn.updated"
                ? event.providerTurn
                : undefined;
      if (snapshot === undefined || !isOrchestrationV2WorkActive(snapshot.status)) return false;
      const takenAt = "updatedAt" in snapshot ? snapshot.updatedAt : snapshot.startedAt;
      if (takenAt === null) return false;
      const stored =
        event.type === "subagent.updated"
          ? (yield* projections.getThreadRecords(event.subagent.threadId, ["subagents"], {
              subagentIds: [event.subagent.id],
            })).subagents[0]
          : event.type === "node.updated"
            ? (yield* projections.getThreadRecords(event.node.threadId, ["nodes"], {
                nodeIds: [event.node.id],
              })).nodes[0]
            : event.type === "turn_item.updated"
              ? yield* projections.getTurnItem({
                  threadId: event.turnItem.threadId,
                  itemId: event.turnItem.id,
                })
              : event.type === "provider_turn.updated"
                ? yield* storedProviderTurn(event.threadId ?? input.threadId, event.providerTurn.id)
                : undefined;
      return (
        stored != null &&
        !isOrchestrationV2WorkActive(stored.status) &&
        stored.completedAt !== null &&
        DateTime.isGreaterThan(stored.completedAt, takenAt)
      );
    });

    /** The root turn's `turn.terminal` ends its stored provider turn; adapters need not repeat it. */
    const endRootProviderTurn = Effect.fn("ProviderEventIngestor.endRootProviderTurn")(function* (
      input: ProviderEventIngestInput,
      terminal: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>,
    ) {
      const stored = yield* storedProviderTurn(input.threadId, terminal.providerTurnId);
      const promptDropped = terminal.promptDropped === true || stored?.promptDropped === true;
      if (
        stored === undefined ||
        (stored.status === terminal.status &&
          stored.completedAt !== null &&
          promptDropped === (stored.promptDropped === true))
      ) {
        return [];
      }
      return [
        yield* makeDomainEvent(input, {
          type: "provider-turn.updated",
          nodeId: stored.nodeId,
          payload: {
            ...stored,
            status: terminal.status,
            completedAt: stored.completedAt ?? input.observedAt ?? (yield* DateTime.now),
            ...(promptDropped ? { promptDropped: true } : {}),
          },
        }),
      ];
    });

    /**
     * A root turn's terminal `provider_turn.updated` that repeats what its `turn.terminal`
     * already stored. Only `completedAt` may differ, since the ingestor stamped it.
     */
    const repeatsEndedRootTurn = Effect.fn("ProviderEventIngestor.repeatsEndedRootTurn")(function* (
      input: ProviderEventIngestInput,
      event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_turn.updated" }>,
    ) {
      const incoming = event.providerTurn;
      // Child turns have no turn.terminal; their provider_turn.updated is their only end.
      if (incoming.runAttemptId === null || !isEndedProviderTurn(incoming.status)) return false;
      const stored = yield* storedProviderTurn(event.threadId ?? input.threadId, incoming.id);
      if (stored === undefined || stored.status !== incoming.status) return false;
      return sameProviderTurn(stored, {
        ...incoming,
        completedAt: stored.completedAt,
        // The projection keeps stored usage when an update omits it.
        ...(incoming.tokenUsage === undefined && stored.tokenUsage !== undefined
          ? { tokenUsage: stored.tokenUsage }
          : {}),
      });
    });

    /** Providers may reveal native subagent models late; lock full-row updates against concurrent thread commands. */
    const syncSubagentThreadModel = Effect.fn("ProviderEventIngestor.syncSubagentThreadModel")(
      function* (input: ProviderEventIngestInput, subagent: OrchestrationV2Subagent) {
        const { childThreadId, model } = subagent;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          (model === null && subagent.modelSelection === undefined)
        ) {
          return [];
        }
        const reportedSelection = ({ modelSelection }: { modelSelection: ModelSelection }) =>
          subagent.modelSelection ??
          (model === null || model === modelSelection.model
            ? modelSelection
            : { instanceId: modelSelection.instanceId, model });
        const staleThread = projections.getThread(childThreadId).pipe(
          Effect.map((thread) =>
            modelSelectionsEqual(thread.modelSelection, reportedSelection(thread)) ? null : thread,
          ),
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        );
        if ((yield* staleThread) === null) return [];
        return yield* threadCommands.withLock(
          childThreadId,
          Effect.gen(function* () {
            const thread = yield* staleThread;
            if (thread === null) return [];
            const now = yield* DateTime.now;
            const event = yield* makeDomainEvent(input, {
              type: "thread.model-selection-updated",
              threadId: thread.id,
              payload: {
                ...thread,
                modelSelection: reportedSelection(thread),
                updatedAt: now,
              },
              occurredAt: now,
            });
            return yield* eventSink.write({ events: [event] }).pipe(retryLockTimeout);
          }),
        );
      },
    );

    /** A native child has no runs, so the run-start unsettle never reaches it when its parent resumes the task. */
    const unsettleResumedSubagentThread = Effect.fn(
      "ProviderEventIngestor.unsettleResumedSubagentThread",
    )(function* (input: ProviderEventIngestInput, subagent: OrchestrationV2Subagent) {
      const { childThreadId, startedAt } = subagent;
      if (
        subagent.origin !== "provider_native" ||
        childThreadId === null ||
        startedAt === null ||
        !isOrchestrationV2WorkActive(subagent.status)
      ) {
        return [];
      }
      // Settled after the work started means the user settled it mid-task; keep that.
      const settledThread = projections.getThread(childThreadId).pipe(
        Effect.map((thread) =>
          thread.settledOverride === "settled" &&
          thread.settledAt !== null &&
          DateTime.isLessThanOrEqualTo(thread.settledAt, startedAt)
            ? thread
            : null,
        ),
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
      );
      if ((yield* settledThread) === null) return [];
      return yield* threadCommands.withLock(
        childThreadId,
        Effect.gen(function* () {
          const thread = yield* settledThread;
          if (thread === null) return [];
          const now = yield* DateTime.now;
          const event = yield* makeDomainEvent(input, {
            type: "thread.unsettled",
            threadId: thread.id,
            payload: {
              ...thread,
              settledOverride: null,
              settledAt: null,
              unsettledAt: now,
              updatedAt: now,
            },
            occurredAt: now,
          });
          return yield* eventSink.write({ events: [event] }).pipe(retryLockTimeout);
        }),
      );
    });

    /** A goal that becomes blocked needs the user, so it ends an earlier snooze or settlement. */
    const wakeOnBlockedGoal = Effect.fn("ProviderEventIngestor.wakeOnBlockedGoal")(function* (
      input: ProviderEventIngestInput,
      threadId: ThreadId,
    ) {
      const hiddenThread = projections.getThread(threadId).pipe(
        Effect.map((thread) =>
          thread.settledOverride === "settled" || thread.snoozedUntil != null ? thread : null,
        ),
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
      );
      if ((yield* hiddenThread) === null) return [];
      return yield* threadCommands.withLock(
        threadId,
        Effect.gen(function* () {
          const thread = yield* hiddenThread;
          if (thread === null) return [];
          const now = yield* DateTime.now;
          const settled = thread.settledOverride === "settled";
          const snoozed = thread.snoozedUntil != null;
          const event = yield* makeDomainEvent(input, {
            type: settled ? "thread.unsettled" : "thread.unsnoozed",
            threadId,
            payload: {
              ...thread,
              ...(settled ? { settledOverride: null, settledAt: null, unsettledAt: now } : {}),
              ...(snoozed ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now } : {}),
              updatedAt: now,
            },
            occurredAt: now,
          });
          return yield* eventSink.write({ events: [event] }).pipe(retryLockTimeout);
        }),
      );
    });

    /** Retire rewound runs like CheckpointRollbackService; retain the reporting run and its lastRunOrdinal. */
    const rollBackRewoundRuns = Effect.fn("ProviderEventIngestor.rollBackRewoundRuns")(function* (
      input: ProviderEventIngestInput,
      rewind: {
        readonly threadId: ThreadId;
        readonly providerThreadId: ProviderThreadId;
        readonly retainedNativeTurnIds: ReadonlySet<string>;
      },
    ) {
      const projection = yield* projections.getThreadRecords(rewind.threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "nodes",
        "checkpoints",
      ]);
      const runs = runsOffNativeBranch({
        projection,
        providerThreadId: rewind.providerThreadId,
        retainedNativeTurnIds: rewind.retainedNativeTurnIds,
        reportingRunId: input.runId,
      });
      if (runs.length === 0) return [];
      const now = yield* DateTime.now;
      const eventId = () =>
        idAllocator.allocate.event({
          threadId: rewind.threadId,
          providerSessionId: input.providerSessionId,
        });
      const runIds = new Set(runs.map((run) => run.id));
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const checkpoint of projection.checkpoints) {
        if (checkpoint.status !== "ready" || checkpoint.runId === null) continue;
        if (!runIds.has(checkpoint.runId)) continue;
        events.push({
          id: yield* eventId(),
          type: "checkpoint.captured",
          threadId: rewind.threadId,
          runId: checkpoint.runId,
          nodeId: checkpoint.nodeId,
          providerInstanceId: input.providerInstanceId,
          occurredAt: now,
          payload: { ...checkpoint, status: "stale" },
        });
      }
      for (const run of runs) {
        const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
        events.push({
          id: yield* eventId(),
          type: "run.updated",
          threadId: rewind.threadId,
          runId: run.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "rolled_back", completedAt: now },
        });
        if (rootNode !== undefined) {
          events.push({
            id: yield* eventId(),
            type: "node.updated",
            threadId: rewind.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "rolled_back", completedAt: now },
          });
        }
      }
      return events;
    });

    const normalize: (
      input: ProviderEventIngestInput,
      compareAtCommit?: boolean,
    ) => ReturnType<ProviderEventIngestorV2Shape["normalize"]> =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input, compareAtCommit = false) {
          switch (input.event.type) {
            case "app_thread.created": {
              const offered = input.event.appThread;
              const existing = yield* projections.findThread(offered.id);
              if (
                existing !== null &&
                (input.event.createOnly === true ||
                  (existing.title === offered.title &&
                    modelSelectionsEqual(existing.modelSelection, offered.modelSelection)))
              )
                return [];
              const now = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: existing === null ? "thread.created" : "thread.metadata-updated",
                  threadId: offered.id,
                  payload:
                    existing === null
                      ? offered
                      : {
                          ...existing,
                          title: offered.title,
                          modelSelection: offered.modelSelection,
                          updatedAt: now,
                        },
                  occurredAt: now,
                }),
              ];
            }
            case "thread_model_selection.updated": {
              const { instanceId, modelChange, changes } = input.event;
              const thread = yield* projections.getThread(input.event.threadId).pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                }),
              );
              const current = thread?.modelSelection;
              if (thread === null || current?.instanceId !== instanceId) return [];
              const model = modelChange?.from === current.model ? modelChange.to : current.model;
              let changed = model !== current.model;
              const options = current.options?.map((option) => {
                const change = changes.find(
                  (candidate) => candidate.id === option.id && candidate.from === option.value,
                );
                if (change === undefined) return option;
                changed = true;
                return { ...option, value: change.to };
              });
              if (!changed) return [];
              const now = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: "thread.model-selection-updated",
                  threadId: thread.id,
                  payload: {
                    ...thread,
                    modelSelection: { ...current, model, ...(options ? { options } : {}) },
                    updatedAt: now,
                  },
                  occurredAt: now,
                }),
              ];
            }
            case "provider_session.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "provider-session.updated",
                  payload: input.event.providerSession,
                }),
              ];
            case "provider_thread.updated": {
              const threadId = input.event.providerThread.appThreadId ?? input.threadId;
              const updated = yield* makeDomainEvent(input, {
                type: "provider-thread.updated",
                threadId,
                payload: input.event.providerThread,
              });
              return input.event.retainedNativeTurnIds === undefined
                ? [updated]
                : [
                    updated,
                    ...(yield* rollBackRewoundRuns(input, {
                      threadId,
                      providerThreadId: input.event.providerThread.id,
                      retainedNativeTurnIds: new Set(input.event.retainedNativeTurnIds),
                    })),
                  ];
            }
            case "provider_turn.updated":
              if (yield* repeatsEndedRootTurn(input, input.event)) return [];
              return [
                ...(isEndedProviderTurn(input.event.providerTurn.status)
                  ? yield* dismissNativeRequests(
                      input,
                      input.event.providerTurn.id,
                      input.event.threadId,
                      input.event.retainedRuntimeRequestIds,
                    )
                  : []),
                yield* makeDomainEvent(input, {
                  type: "provider-turn.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload: input.event.providerTurn,
                  nodeId: input.event.providerTurn.nodeId,
                }),
              ];
            case "node.updated":
              // Adapters send an unchanged node again with each text delta. Compare with the
              // stored node, not the last one sent, because the server also writes nodes.
              if (!compareAtCommit && (yield* projections.isNodeStored(input.event.node)))
                return [];
              return [
                yield* makeDomainEvent(input, {
                  type: "node.updated",
                  threadId: input.event.node.threadId,
                  payload: input.event.node,
                  runId: input.event.node.runId,
                  nodeId: input.event.node.id,
                }),
              ];
            case "subagent.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "subagent.updated",
                  threadId: input.event.subagent.threadId,
                  payload: input.event.subagent,
                  runId: input.event.subagent.runId,
                  nodeId: input.event.subagent.id,
                }),
              ];
            case "message.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "message.updated",
                  threadId: input.event.message.threadId,
                  payload: input.event.message,
                  runId: input.event.message.runId,
                  nodeId: input.event.message.nodeId,
                }),
              ];
            case "turn_item.updated": {
              const { type, providerTurnId } = input.event.turnItem;
              const outputKey = `${input.providerInstanceId}:${providerTurnId}`;
              // A late update of a turn already reported must not start its entries again.
              const open = providerTurnId != null && !completedTurnAnalytics.has(outputKey);
              if (
                open &&
                (type === "assistant_message" ||
                  type === "reasoning" ||
                  type === "proposed_plan") &&
                !firstOutputAt.has(outputKey)
              ) {
                firstOutputAt.set(outputKey, yield* Clock.currentTimeMillis);
                if (firstOutputAt.size > 4096) {
                  firstOutputAt.delete(firstOutputAt.keys().next().value!);
                }
              }
              if (open && Object.hasOwn(TOOL_COUNT_FIELDS, type)) {
                const items = toolItems.get(outputKey) ?? new Map<string, CountedTool>();
                const { turnItem } = input.event;
                // Each update of an item arrives here, so the count is by item id, up to a cap.
                if (items.size < MAX_COUNTED_TOOL_ITEMS || items.has(turnItem.id)) {
                  items.set(turnItem.id, {
                    field: TOOL_COUNT_FIELDS[type as keyof typeof TOOL_COUNT_FIELDS],
                    ...(turnItem.type === "dynamic_tool"
                      ? { name: toolNameKey(turnItem.toolName) }
                      : {}),
                  });
                }
                toolItems.set(outputKey, items);
                if (toolItems.size > 4096) toolItems.delete(toolItems.keys().next().value!);
              }
              return [
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId: input.event.turnItem.threadId,
                  payload: capToolItemForStorage(
                    boundFileChangeForStorage(
                      stripUnservedToolOutputImageBytes(input.event.turnItem),
                    ),
                  ),
                  runId: input.event.turnItem.runId,
                  nodeId: input.event.turnItem.nodeId,
                }),
              ];
            }
            case "runtime_request.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "runtime-request.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload: input.event.runtimeRequest,
                  nodeId: input.event.runtimeRequest.nodeId,
                }),
              ];
            case "plan.updated": {
              const occurredAt = yield* DateTime.now;
              const plan = input.event.plan;
              const previous =
                plan.kind === "todo_list"
                  ? yield* projections.getPlan(plan.threadId, plan.id)
                  : undefined;
              const payload =
                plan.kind === "todo_list"
                  ? {
                      ...withPlanStepDurations(
                        plan,
                        previous?.kind === "todo_list" ? previous : undefined,
                        occurredAt,
                      ),
                      ...(input.runId === undefined ? {} : { reportedByRunId: input.runId }),
                    }
                  : plan;
              return [
                yield* makeDomainEvent(input, {
                  type: "plan.updated",
                  threadId: plan.threadId,
                  payload,
                  runId: plan.runId,
                  nodeId: plan.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "steer.updated": {
              const item = yield* projections.getTurnItem({
                threadId: input.event.threadId,
                itemId: idAllocator.derive.userTurnItem({ messageId: input.event.messageId }),
              });
              // A delegated result the provider dropped unread is still owed when the run ends.
              const status =
                input.event.status === "cancelled" && item !== null && isDelegatedResultItem(item)
                  ? "pending"
                  : input.event.status;
              // A steered delegated completion or notification is shown as a notification item.
              if (
                (item?.type !== "user_message" && item?.type !== "notification") ||
                item.runId !== input.event.runId ||
                item.status === status ||
                (item.status !== "pending" && item.status !== "completed") ||
                // A launch notice the provider dropped unread stays pending so it is requeued.
                (status === "cancelled" && isLaunchNoticeItem(item))
              ) {
                return [];
              }
              const occurredAt = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId: item.threadId,
                  payload: {
                    ...item,
                    status,
                    completedAt: status === "pending" ? null : occurredAt,
                    updatedAt: occurredAt,
                  },
                  runId: item.runId,
                  nodeId: item.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "background_work.updated":
              return [];
            case "background_work.lost":
            case "command_output.delta":
            case "prompt_suggestion.updated":
              // The session manager handles these before ingestion.
              return [];
            case "turn.terminal":
              const ended = [
                ...(yield* dismissNativeRequests(
                  input,
                  input.event.providerTurnId,
                  undefined,
                  input.event.retainedRuntimeRequestIds,
                )),
                ...(yield* endRootProviderTurn(input, input.event)),
              ];
              if (input.event.status !== "failed") {
                return ended;
              }
              const occurredAt = yield* DateTime.now;
              const reported = (yield* agentScope.oomKilled(input.threadId))
                ? { ...input.event.failure, message: "Killed: out of memory.", code: "oom_kill" }
                : input.event.failure;
              // A proxied CLI can drop the reset time; the hub still knows when its pool refills.
              const endpoint =
                reported.class === "usage_limit" && reported.resetAt == null
                  ? (yield* Effect.flatMap(
                      instances.getInstance(input.providerInstanceId),
                      (instance) => instance?.snapshot.getSnapshot ?? Effect.undefined,
                    ))?.auth.endpoint
                  : undefined;
              const hubResetAt =
                endpoint === undefined
                  ? null
                  : yield* Effect.gen(function* () {
                      // The failing run's model, which may differ from a selection changed mid-turn.
                      const { runs } =
                        input.runId === undefined
                          ? { runs: [] }
                          : yield* projections.getThreadRecords(input.threadId, ["runs"], {
                              runIds: [input.runId],
                            });
                      return (
                        runs[0]?.modelSelection ??
                        (yield* projections.getThread(input.threadId)).modelSelection
                      ).model;
                    }).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.flatMap((model) =>
                        usageLimitResets.resetAt(input.event.driver, endpoint, model),
                      ),
                    );
              const failure = hubResetAt === null ? reported : { ...reported, resetAt: hubResetAt };
              return [
                ...ended,
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  payload: makeProviderFailureTurnItem({
                    ...(input.event.failureItemId === undefined
                      ? {}
                      : { id: input.event.failureItemId }),
                    driver: input.event.driver,
                    threadId: input.threadId,
                    runId: input.runId ?? null,
                    nodeId: input.nodeId ?? null,
                    providerThreadId: input.event.providerThreadId,
                    providerTurnId: input.event.providerTurnId,
                    itemOrdinal: input.event.failureItemOrdinal,
                    failure,
                    ...(input.event.retry === undefined ? {} : { retry: input.event.retry }),
                    ...(input.event.retryStartedAt === undefined
                      ? {}
                      : { retryStartedAt: input.event.retryStartedAt }),
                    occurredAt,
                  }),
                }),
              ];
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderEventNormalizeError({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  eventType: input.event.type,
                  cause,
                }),
            ),
          ),
      );

    return ProviderEventIngestorV2.of({
      normalize,
      ingestNormalized:
        /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
        Effect.fnUntraced(
          function* (input) {
            const compareAtCommit =
              input.event.type === "node.updated" &&
              input.event.node.kind === "tool_call" &&
              input.commandId === undefined &&
              input.writeIfRunCurrent === undefined &&
              input.writeIfProviderThreadOwner === undefined;
            const events = yield* normalize(input, compareAtCommit);
            if (events.length === 0) {
              return [];
            }
            const guardPendingRequestCancellations =
              input.event.type === "turn.terminal" ||
              input.event.type === "provider_turn.updated" ||
              (input.event.type === "runtime_request.updated" &&
                input.event.runtimeRequest.kind === "user_input");
            const mapWriteError = (cause: unknown) =>
              new ProviderEventPublishError({
                providerSessionId: input.providerSessionId,
                eventCount: events.length,
                cause,
              });
            if (input.writeIfProviderThreadOwner !== undefined) {
              const ownerResult = yield* eventSink
                .writeIfProviderThreadOwner({
                  guardPendingRequestCancellations,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  ...input.writeIfProviderThreadOwner,
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
              return ownerResult.storedEvents;
            }
            if (input.writeIfRunCurrent === undefined) {
              const update = events[0];
              return yield* eventSink
                .write({
                  ...(compareAtCommit && { skipUnchangedNode: true }),
                  ...(input.keepLaterEnd === true && {
                    onlyIf: endedAfterSnapshot(input).pipe(
                      Effect.map((ended) => !ended),
                      Effect.orDie,
                    ),
                  }),
                  ...(events.every((event) => decodedEvents.has(event)) && { decoded: true }),
                  guardPendingRequestCancellations,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  ...(input.event.type === "steer.updated" &&
                  input.event.status === "completed" &&
                  input.event.atPromptStart &&
                  update?.type === "turn-item.updated" &&
                  update.payload.type === "user_message"
                    ? { moveTurnItemToEnd: update.payload.id }
                    : {}),
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            }
            const result = yield* eventSink
              .writeIfRunCurrent({
                guardPendingRequestCancellations,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                threadId: input.threadId,
                ...input.writeIfRunCurrent,
                events,
              })
              .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            return result.storedEvents;
          },
          (effect, input) =>
            effect.pipe(
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  if (storedEvents.length === 0) return;
                  // Native children report their final failure without a root terminal.
                  const { event } = input;
                  const terminal =
                    event.type === "turn_item.updated" &&
                    event.retryModel &&
                    event.turnItem.type === "error"
                      ? event.turnItem
                      : event.type === "turn.terminal"
                        ? event
                        : undefined;
                  if (terminal?.status !== "failed" || terminal.failure.class !== "usage_limit")
                    return;
                  const instance = yield* instances.getInstance(input.providerInstanceId);
                  if (!instance?.snapshot.refreshUsage) return;
                  yield* instance.snapshot
                    .refreshUsage()
                    .pipe(
                      Effect.ignoreCause({ log: true }),
                      Effect.forkIn(scope, { startImmediately: true }),
                    );
                }),
              ),
              Effect.flatMap((storedEvents) =>
                Effect.gen(function* () {
                  if (input.event.type !== "app_thread.created") return storedEvents;
                  const created = storedEvents.find(
                    (stored) => stored.event.type === "thread.created",
                  );
                  if (created?.event.type !== "thread.created") return storedEvents;
                  const child = created.event.payload;
                  if (child.worktreePath === null || child.branch === null) return storedEvents;
                  // Git renames before scanning committed threads. If that scan missed this
                  // creation, HEAD already has the new name, even if the parent moved away.
                  const branch = yield* git.resolveBranchName(child.worktreePath, "HEAD");
                  if (branch === null || branch === child.branch) return storedEvents;
                  const now = yield* DateTime.now;
                  const event = yield* makeDomainEvent(input, {
                    type: "thread.metadata-updated",
                    threadId: child.id,
                    payload: { ...child, branch, updatedAt: now },
                    occurredAt: now,
                  });
                  const synced = yield* eventSink.write({ events: [event] });
                  return [...storedEvents, ...synced];
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Native thread worktree branch recheck failed", {
                      threadId:
                        input.event.type === "app_thread.created"
                          ? input.event.appThread.id
                          : input.threadId,
                      cause,
                    }).pipe(Effect.as(storedEvents)),
                  ),
                ),
              ),
              // oxlint-disable-next-line effecttsgo/flat-map-conditional-to-filter-or-fail -- The predicate narrows the captured event for the subagent update.
              Effect.flatMap((storedEvents) =>
                storedEvents.length === 0 || input.event.type !== "subagent.updated"
                  ? Effect.succeed(storedEvents)
                  : Effect.all([
                      syncSubagentThreadModel(input, input.event.subagent),
                      unsettleResumedSubagentThread(input, input.event.subagent),
                    ]).pipe(
                      Effect.map((written) => [...storedEvents, ...written.flat()]),
                      Effect.mapError(
                        (cause) =>
                          new ProviderEventPublishError({
                            providerSessionId: input.providerSessionId,
                            eventCount: 1,
                            cause,
                          }),
                      ),
                    ),
              ),
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  if (
                    input.event.type !== "provider_turn.updated" &&
                    input.event.type !== "turn.terminal"
                  )
                    return;
                  let providerTurn: OrchestrationV2ProviderTurn | undefined;
                  for (const { event } of storedEvents) {
                    if (
                      event.type === "provider-turn.updated" &&
                      isEndedProviderTurn(event.payload.status)
                    )
                      providerTurn = event.payload;
                  }
                  if (providerTurn === undefined) return;
                  const key = `${input.providerInstanceId}:${providerTurn.id}`;
                  if (completedTurnAnalytics.has(key)) return;
                  completedTurnAnalytics.add(key);
                  if (completedTurnAnalytics.size > 4096) {
                    const oldest = completedTurnAnalytics.values().next().value;
                    if (oldest !== undefined) completedTurnAnalytics.delete(oldest);
                  }
                  const outputAt = firstOutputAt.get(key);
                  firstOutputAt.delete(key);
                  const counted = [...(toolItems.get(key)?.values() ?? [])];
                  const toolCounts: Partial<Record<ToolCountField, number>> = {};
                  for (const { field } of counted) {
                    toolCounts[field] = (toolCounts[field] ?? 0) + 1;
                  }
                  toolItems.delete(key);
                  yield* analytics.turnCompleted({
                    driver: input.event.driver,
                    providerTurn,
                    toolCounts,
                    toolNameCounts: countToolNames(
                      counted.flatMap(({ name }) => (name === undefined ? [] : [name])),
                    ),
                    ...(outputAt === undefined || providerTurn.startedAt === null
                      ? {}
                      : {
                          ttftMs: Math.max(
                            0,
                            outputAt - DateTime.toEpochMillis(providerTurn.startedAt),
                          ),
                        }),
                    ...(input.analyticsContext === undefined
                      ? {}
                      : { context: input.analyticsContext }),
                  });
                }),
              ),
              (effect) => {
                const { event } = input;
                if (event.type !== "provider_thread.updated") return effect;
                const { id, appThreadId, goal } = event.providerThread;
                if (goal?.status !== "blocked") {
                  blockedGoals.delete(id);
                  return effect;
                }
                if (blockedGoals.has(id)) return effect;
                const threadId = appThreadId ?? input.threadId;
                // Only the change to blocked wakes: later updates of the same block must not end
                // a snooze the user chose since.
                const publishError = (cause: unknown) =>
                  new ProviderEventPublishError({
                    providerSessionId: input.providerSessionId,
                    eventCount: 1,
                    cause,
                  });
                return Effect.gen(function* () {
                  const stored = yield* projections
                    .getThreadRecords(threadId, ["providerThreads"], { providerThreadIds: [id] })
                    .pipe(
                      Effect.catchTags({
                        ProjectionStoreThreadNotFoundError: () => Effect.undefined,
                      }),
                      Effect.mapError(publishError),
                    );
                  const storedEvents = yield* effect;
                  if (storedEvents.length === 0) return storedEvents;
                  blockedGoals.add(id);
                  if (stored?.providerThreads[0]?.goal?.status === "blocked") return storedEvents;
                  const woken = yield* wakeOnBlockedGoal(input, threadId).pipe(
                    Effect.mapError(publishError),
                  );
                  return [...storedEvents, ...woken];
                });
              },
              (effect) =>
                input.event.type === "app_thread.created"
                  ? threadCommands.withLock(input.event.appThread.id, effect)
                  : input.event.type === "thread_model_selection.updated"
                    ? threadCommands.withLock(input.event.threadId, effect)
                    : opensLiveTurnQuestion(input.event)
                      ? // An agent's steer checks for this question under the same lock.
                        threadCommands.withLock(input.event.threadId ?? input.threadId, effect)
                      : effect,
            ),
        ),
    });
  }),
);
