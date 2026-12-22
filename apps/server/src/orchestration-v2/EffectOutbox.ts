import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ModelSelection,
  NodeId,
  NonNegativeInt,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
    handoffRunId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "provider-runtime.continue",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
  "thread-title.generate",
  "delegated-tasks.stop",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

const RESTART_CONTINUATION_BATCH_SIZE = 4;
const RESTART_CONTINUATION_BATCH_INTERVAL = Duration.seconds(30);
// Shorter than the interval, so a batch that starts seconds late does not push back the next one.
const RESTART_CONTINUATION_PACE_WINDOW = Duration.seconds(25);
// Resumed turns often run for an hour, so staggered starts alone still end up all working at once.
const MAX_ACTIVE_RESTART_CONTINUATIONS = 12;

export const EFFECT_LANES = ["control", "turns", "titles", "housekeeping"] as const;
export type EffectLane = (typeof EFFECT_LANES)[number];

// Each lane has its own worker pool, so a wedged provider turn cannot starve a Stop or a cleanup.
const EFFECT_LANE_BY_TYPE: Record<OrchestrationEffectRequestV2["type"], EffectLane> = {
  "provider-turn.interrupt": "control",
  "runtime-request.respond": "control",
  "provider-session.detach": "control",
  "provider-session.apply-model-selection": "control",
  "provider-session.apply-thread-title": "control",
  "delegated-tasks.stop": "control",
  "provider-turn.start": "turns",
  "provider-turn.restart": "turns",
  "provider-turn.steer": "turns",
  "provider-runtime.continue": "turns",
  "thread-title.generate": "titles",
  "checkpoint.capture": "housekeeping",
  "provider-thread.rollback": "housekeeping",
  "scheduled-tasks.cleanup": "housekeeping",
  "terminal.cleanup": "housekeeping",
  "preview.cleanup": "housekeeping",
  "attachment.cleanup": "housekeeping",
  "thread-content.purge": "housekeeping",
};

const EFFECT_TYPES_BY_LANE: Record<
  EffectLane,
  ReadonlyArray<OrchestrationEffectRequestV2["type"]>
> = (() => {
  const grouped: Record<EffectLane, Array<OrchestrationEffectRequestV2["type"]>> = {
    control: [],
    turns: [],
    titles: [],
    housekeeping: [],
  };
  for (const [effectType, lane] of Object.entries(EFFECT_LANE_BY_TYPE) as Array<
    [OrchestrationEffectRequestV2["type"], EffectLane]
  >) {
    grouped[lane].push(effectType);
  }
  return grouped;
})();

export const lanesForEffects = (
  effects: ReadonlyArray<{
    readonly request: { readonly type: OrchestrationEffectRequestV2["type"] };
  }>,
): ReadonlyArray<EffectLane> => {
  const seen = new Set<EffectLane>();
  for (const effect of effects) {
    seen.add(EFFECT_LANE_BY_TYPE[effect.request.type]);
  }
  return Array.from(seen);
};

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface ClaimOptions {
  readonly lane?: EffectLane;
  readonly delegateFilter?: "foreground" | readonly [string, string | null][] | undefined;
}

export interface EffectOutboxV2Shape {
  readonly awaitAvailable: (lane: EffectLane) => Effect.Effect<void>;
  /** Wakes up to `count` idle workers in each given lane (every lane by default). */
  readonly notifyAvailable: (
    lanes?: ReadonlyArray<EffectLane>,
    count?: number,
  ) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** Whether a turn is still to resume here; one a Stop or later run replaced does not count. */
  readonly hasUnsettledContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly listUnsettledCheckpointCaptureEffectIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  /** With a message id, only the steers that deliver that message. */
  readonly listUnsettledSteerEffectIds: (
    threadId: ThreadId,
    messageId?: MessageId,
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Each message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteers: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, OrchestrationEffectV2>, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (
    input: ClaimOptions & {
      readonly workerId: string;
      readonly excludeRestartContinuations?: boolean;
    },
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (
    input?: ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly setResendWaiting: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly waiting: boolean;
  }) => Effect.Effect<void, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = {
      control: yield* Queue.dropping<void>(64),
      turns: yield* Queue.dropping<void>(64),
      titles: yield* Queue.dropping<void>(64),
      housekeeping: yield* Queue.dropping<void>(64),
    } satisfies Record<EffectLane, Queue.Queue<void>>;
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (lanes: ReadonlyArray<EffectLane> = EFFECT_LANES, count = 1) => {
      const tokens = Array.from(
        { length: Math.min(64, Math.max(0, Math.floor(count))) },
        () => undefined,
      );
      return Effect.forEach(lanes, (lane) => Queue.offerAll(available[lane], tokens), {
        discard: true,
      });
    };
    // A Stop or a later run on the thread means this continuation only runs to skip itself.
    // Mirrors the "newer-run" and "stop-requested" checks in RestartContinuation.
    const supersededContinuation = sql`(
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items stop
        WHERE stop.thread_id = candidate.thread_id
          AND stop.run_id = json_extract(candidate.payload_json, '$.sourceRunId')
          AND stop.type = 'run_interrupt_request'
          AND stop.status = 'completed'
      )
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs source
        JOIN orchestration_v2_projection_runs later
          ON later.thread_id = source.thread_id AND later.run_id != source.run_id
        WHERE source.run_id = json_extract(candidate.payload_json, '$.sourceRunId')
          AND source.thread_id = candidate.thread_id
          AND later.status != 'queued'
          AND NOT (
            later.status = 'cancelled'
            AND json_extract(later.payload_json, '$.startedAt') IS NULL
            AND json_extract(later.payload_json, '$.restartContinuationOfRunId') IS NULL
          )
          AND CASE
            WHEN later.completed_at IS source.completed_at THEN later.ordinal > source.ordinal
            WHEN later.completed_at IS NULL THEN 1
            ELSE later.completed_at > source.completed_at
          END
      )
    )`;
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      now: DateTime.Utc,
      availableBefore?: string,
      lane?: EffectLane,
      delegateFilter?: ClaimOptions["delegateFilter"],
    ) => {
      const batchStart = DateTime.formatIso(
        DateTime.subtractDuration(now, RESTART_CONTINUATION_PACE_WINDOW),
      );
      return sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND ${
          delegateFilter
            ? sql`NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
                JOIN orchestration_v2_projection_messages m
                  ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
                WHERE candidate.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                  AND r.run_id = json_extract(candidate.payload_json, '$.runId')
                  AND ${
                    delegateFilter === "foreground"
                      ? sql`1 = 1`
                      : sql`(EXISTS (
                        SELECT 1 FROM json_each(${JSON.stringify(delegateFilter)}) block
                        WHERE block.value ->> 0 = r.provider_instance_id
                          AND (block.value ->> 1 IS NULL OR block.value ->> 1 = json_extract(r.payload_json, '$.modelSelection.model'))
                      )
                        OR (r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.model')) IN (
                        SELECT busy.provider_instance_id, json_extract(busy.payload_json, '$.modelSelection.model')
                        FROM orchestration_v2_effect_outbox running
                        JOIN orchestration_v2_projection_runs busy ON busy.run_id = json_extract(running.payload_json, '$.runId')
                        WHERE running.status = 'running' AND running.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                          AND busy.status = 'starting'
                      ))`
                  }
                  AND json_extract(m.payload_json, '$.createdBy') = 'agent'
                  AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL)
              )`
            : sql`1 = 1`
        }
        AND ${
          lane === undefined
            ? sql`1 = 1`
            : lane === "housekeeping"
              ? // Also claims types this build does not know (after a downgrade) so they fail as unreadable.
                sql`candidate.effect_type NOT IN ${sql.in(
                  EFFECT_LANES.filter((other) => other !== lane).flatMap(
                    (other) => EFFECT_TYPES_BY_LANE[other],
                  ),
                )}`
              : sql`candidate.effect_type IN ${sql.in(EFFECT_TYPES_BY_LANE[lane])}`
        }
        -- A delegate is never held: the parent waiting for it may be using one of the places.
        AND (
          candidate.effect_type != 'provider-runtime.continue'
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = candidate.thread_id
              AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL)
          )
          OR (
            (
              SELECT COUNT(*) FROM orchestration_v2_effect_outbox resuming
              WHERE resuming.status = 'running'
                AND resuming.effect_type = 'provider-runtime.continue'
            ) + (
              SELECT COUNT(*) FROM orchestration_v2_projection_runs resumed
              -- Repeats the recovery index's condition so SQLite can use it.
              WHERE resumed.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND resumed.status IN ('preparing', 'starting', 'running')
                AND json_extract(resumed.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                -- A run stays running while its own turn waits for the user, but does no work.
                -- Background work asks without a provider turn, and its thread keeps working.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                  JOIN orchestration_v2_projection_provider_turns turn
                    ON turn.provider_turn_id = request.provider_turn_id
                  WHERE request.thread_id = resumed.thread_id
                    AND request.status = 'pending'
                    AND request.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
                    AND json_extract(request.payload_json, '$.responseCapability.type') != 'message'
                    AND turn.run_attempt_id = json_extract(resumed.payload_json, '$.activeAttemptId')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items secret
                  WHERE secret.thread_id = resumed.thread_id
                    AND secret.run_id = resumed.run_id
                    AND secret.status IN ('pending', 'running', 'waiting')
                    AND secret.type = 'secret_request'
                    AND json_extract(secret.payload_json, '$.secretStatus') = 'pending'
                )
            ) < ${MAX_ACTIVE_RESTART_CONTINUATIONS}
            -- Reconciliation spaces the first deadlines. Continuations held past theirs would
            -- otherwise all start when several places open together.
            AND (
              SELECT COUNT(*) FROM orchestration_v2_effect_outbox started
              WHERE started.effect_type = 'provider-runtime.continue'
                AND (
                  started.status = 'running'
                  OR (
                    -- Repeats the prune index's condition so SQLite can use it.
                    started.status IN ('succeeded', 'cancelled')
                    AND started.status = 'succeeded'
                    AND started.completed_at > ${batchStart}
                    AND EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_runs resumed
                      WHERE resumed.thread_id = started.thread_id
                        AND json_valid(resumed.payload_json)
                        AND json_extract(resumed.payload_json, '$.restartContinuationOfRunId') =
                          json_extract(started.payload_json, '$.sourceRunId')
                    )
                  )
                )
            ) < ${RESTART_CONTINUATION_BATCH_SIZE}
          )
          OR ${supersededContinuation}
        )
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.status IN ('running', 'pending')
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                -- A pending continuation yields to everything else on its thread, including later
                -- effects in retry backoff, so it cannot resume work a rollback is removing.
                AND CASE
                  WHEN candidate.effect_type = 'provider-runtime.continue'
                    AND active.effect_type != 'provider-runtime.continue' THEN 1
                  WHEN active.effect_type = 'provider-runtime.continue'
                    AND candidate.effect_type != 'provider-runtime.continue' THEN 0
                  ELSE active.rowid < candidate.rowid
                END
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
            -- A conversation-only rewind touches no files, and a capture that commits after it
            -- finds its run rolled back and discards itself.
            AND NOT (
              candidate.effect_type = 'provider-thread.rollback'
              AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0
              AND active.effect_type = 'checkpoint.capture'
            )
            -- A provider can hold a steer for minutes (Cursor while subagents run); Stop must
            -- not wait for it. A steer the interrupt overtakes is requeued as unread.
            AND NOT (
              candidate.effect_type = 'provider-turn.interrupt'
              AND active.effect_type = 'provider-turn.steer'
            )
        )
      `;
    };

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO NOTHING
            `,
            { concurrency: 1, discard: true },
          );
          // EventSink owns the corresponding post-commit notification.
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      hasUnsettledCheckpointCapture: Effect.fn("EffectOutbox.hasUnsettledCheckpointCapture")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'checkpoint.capture'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-unsettled-checkpoint-capture", cause }),
            ),
          ),
      ),
      hasUnsettledContinuation: Effect.fn("EffectOutbox.hasUnsettledContinuation")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE candidate.thread_id = ${threadId}
              AND candidate.status IN ('pending', 'running')
              AND candidate.effect_type = 'provider-runtime.continue'
              AND NOT ${supersededContinuation}
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "has-unsettled-continuation", cause }),
            ),
          ),
      ),
      listUnsettledCheckpointCaptureEffectIds: Effect.fn(
        "EffectOutbox.listUnsettledCheckpointCaptureEffectIds",
      )(
        (threadId) =>
          sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'checkpoint.capture'
            ORDER BY created_at ASC, effect_id ASC
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.map(({ effect_id }) => effect_id)),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "list-unsettled-checkpoint-captures", cause }),
            ),
          ),
      ),
      listUnsettledSteerEffectIds: Effect.fn("EffectOutbox.listUnsettledSteerEffectIds")(
        (threadId, messageId) =>
          sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.steer'
              ${messageId === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') = ${messageId}`}
            ORDER BY created_at ASC, effect_id ASC
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.map(({ effect_id }) => effect_id)),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
            ),
          ),
      ),
      notifyAvailable,
      awaitAvailable: (lane) => Queue.take(available[lane]),
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      firstSteers: (threadId, messageIds) =>
        (messageIds.length === 0
          ? Effect.succeed([])
          : sql<EffectRow>`
              SELECT *
              FROM orchestration_v2_effect_outbox
              WHERE rowid IN (
                SELECT MIN(rowid)
                FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId}
                  AND effect_type = 'provider-turn.steer'
                  AND json_extract(payload_json, '$.messageId') IN ${sql.in(messageIds)}
                GROUP BY json_extract(payload_json, '$.messageId')
              )
            `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map(
            (effects) =>
              new Map(
                effects.flatMap((effect) =>
                  effect.request.type === "provider-turn.steer"
                    ? [[effect.request.messageId, effect] as const]
                    : [],
                ),
              ),
          ),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, threadIds, effectTypes, reason }) {
          const targetThreadIds = Array.from(new Set(threadIds ?? [threadId]));
          if (effectTypes.length === 0 || targetThreadIds.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id IN ${sql.in(targetThreadIds)}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(EFFECT_LANES, effectIds.length);
      }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) =>
        Effect.sync(() => {
          cancellationSignals.delete(effectId);
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const effect = yield* service.get(effectId);
        if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const startedAt = yield* DateTime.now;
        const now = DateTime.formatIso(startedAt);
        const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
          RETURNING effect_id
        `;
        const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
          RETURNING effect_id
        `;
        // Resuming every thread at once starts all their builds and tests together. A retry
        // already waiting longer keeps its own backoff and counts toward the batch it lands in.
        const continuations = yield* sql<{
          readonly effect_id: string;
          readonly available_at: string;
        }>`
          SELECT effect_id, available_at FROM orchestration_v2_effect_outbox
          WHERE status = 'pending' AND effect_type = 'provider-runtime.continue'
          ORDER BY MAX(available_at, ${now}), created_at, effect_id
        `;
        const resumeAt: Array<DateTime.Utc> = [];
        yield* Effect.forEach(
          continuations,
          ({ effect_id, available_at }, index) => {
            const previousBatch = resumeAt[index - RESTART_CONTINUATION_BATCH_SIZE];
            const at = DateTime.max(
              DateTime.makeUnsafe(available_at),
              previousBatch === undefined
                ? startedAt
                : DateTime.addDuration(previousBatch, RESTART_CONTINUATION_BATCH_INTERVAL),
            );
            resumeAt.push(at);
            return sql`
              UPDATE orchestration_v2_effect_outbox
              SET available_at = ${DateTime.formatIso(at)}
              WHERE effect_id = ${effect_id}
            `;
          },
          { discard: true },
        );
        if (requeuedRows.length > 0 || cancelledRows.length > 0) {
          yield* notifyAvailable(EFFECT_LANES, requeuedRows.length + cancelledRows.length);
        }
        return { requeued: requeuedRows.length, cancelled: cancelledRows.length };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({ workerId, lane, excludeRestartContinuations = false, delegateFilter }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const eligible = sql`
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(now, nowIso, lane, delegateFilter)}
              AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
          `;
          const first = sql`ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id LIMIT 1`;
          const demoteDeletedThreadCleanup = lane === undefined || lane === "housekeeping";
          const deletedThreadCleanup = sql`
            candidate.effect_type IN (
              'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
              'attachment.cleanup', 'thread-content.purge'
            )
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS purge
              WHERE purge.thread_id = candidate.thread_id
                AND purge.status IN ('pending', 'running')
                AND purge.effect_type = 'thread-content.purge'
            )
          `;
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              updated_at = ${nowIso},
              last_error = NULL
            -- Only look past the first eligible job when this lane can contain deletion cleanup.
            -- Sorting by this priority would scan the entire backlog on every claim.
            WHERE effect_id = (
              ${
                demoteDeletedThreadCleanup
                  ? sql`
                      SELECT COALESCE((
                        SELECT candidate.effect_id ${eligible}
                          AND oldest.cleanup AND NOT (${deletedThreadCleanup})
                        ${first}
                      ), oldest.effect_id)
                      FROM (
                        SELECT candidate.effect_id, (${deletedThreadCleanup}) AS cleanup
                        ${eligible} ${first}
                      ) AS oldest
                    `
                  : sql`SELECT candidate.effect_id ${eligible} ${first}`
              }
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({ lane, delegateFilter }: ClaimOptions = {}) {
          const now = yield* DateTime.now;
          const rows = yield* sql<{ readonly available_at: string | null }>`
            SELECT candidate.available_at AS available_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(now, undefined, lane, delegateFilter)}
            ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          const availableAt = rows[0]?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      setResendWaiting: Effect.fn("EffectOutbox.setResendWaiting")(
        function* ({ effectId, workerId, waiting }) {
          // Recovery counts resends that reached startup. Keep the lease while
          // waiting for admission, without spending a crash retry on the wait.
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET attempt_count = ${waiting ? 0 : 1}
            WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId}
              AND attempt_count = ${waiting ? 1 : 0}
            RETURNING effect_id
          `;
          if (!rows.length) return yield* Effect.interrupt;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "resend-wait", effectId, cause }),
            ),
          ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, workerId }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, error, delayMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, workerId, error }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
