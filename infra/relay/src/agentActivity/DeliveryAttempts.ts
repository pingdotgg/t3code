import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { relayDeliveryAttempts } from "../persistence/schema.ts";

export class DeliveryAttemptRecordPersistenceError extends Schema.TaggedError<DeliveryAttemptRecordPersistenceError>()(
  "DeliveryAttemptRecordPersistenceError",
  {
    operation: Schema.Literals(["claim-source-job", "complete-source-job", "prune-expired"]),
    sourceJobId: Schema.NullOr(Schema.String),
    userId: Schema.NullOr(Schema.String),
    environmentId: Schema.NullOr(Schema.String),
    threadId: Schema.NullOr(Schema.String),
    deviceId: Schema.NullOr(Schema.String),
    kind: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist APNs delivery attempt during ${this.operation}.`;
  }
}

export interface DeliveryAttemptInput {
  readonly userId: string | null;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly deviceId: string | null;
  readonly kind: string;
  readonly sourceJobId?: string | null;
  readonly token: string | null;
  readonly apnsStatus?: number;
  readonly apnsReason?: string;
  readonly apnsId?: string | null;
  readonly transportError?: string;
}

export interface DeliveryAttemptCompletionInput {
  readonly sourceJobId: string;
  readonly apnsStatus?: number;
  readonly apnsReason?: string;
  readonly apnsId?: string | null;
  readonly transportError?: string;
}

export type DeliverySourceJobClaimResult = "claimed" | "completed" | "in_flight";

export class DeliveryAttempts extends Context.Service<
  DeliveryAttempts,
  {
    readonly claimSourceJob: (
      input: DeliveryAttemptInput & { readonly sourceJobId: string; readonly attemptId?: string },
    ) => Effect.Effect<DeliverySourceJobClaimResult, DeliveryAttemptRecordPersistenceError>;
    readonly releaseUnsent: (input: {
      readonly sourceJobId: string;
      readonly attemptId: string;
    }) => Effect.Effect<void>;
    readonly completeSourceJob: (
      input: DeliveryAttemptCompletionInput,
    ) => Effect.Effect<void, DeliveryAttemptRecordPersistenceError>;
    /** Delete attempts claimed before the retention period; returns how many were removed. */
    readonly pruneExpired: Effect.Effect<number, DeliveryAttemptRecordPersistenceError>;
  }
>()("t3code-relay/agentActivity/DeliveryAttempts") {}

export const deliveryWriteRetry = { schedule: Schedule.exponential("200 millis"), times: 3 };

const pendingAttempt = and(
  isNull(relayDeliveryAttempts.apnsStatus),
  isNull(relayDeliveryAttempts.apnsReason),
  isNull(relayDeliveryAttempts.apnsId),
  isNull(relayDeliveryAttempts.transportError),
);

const SOURCE_JOB_CLAIM_LEASE_MINUTES = 10;
// Jobs expire 10 minutes after creation, so an older claim can no longer stop a repeat.
const DELIVERY_ATTEMPT_RETENTION_MINUTES = 30;
export const DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE = 5_000;
// Up to ~250k rows a run, so deletes stay ahead of inserts: a 20k cap let the table grow far past
// its retention. Pauses spread the WAL; the limit ends a run before the next 5-minute cron.
const PRUNE_BATCH_PAUSE_MS = 2_000;
const PRUNE_TIME_LIMIT_MS = 2 * 60_000;
// Batches normally take ~400 ms. A slow one means the database is busy; the next run resumes.
const PRUNE_SLOW_BATCH_MS = 2_000;

function insertValues(
  input: DeliveryAttemptInput & { readonly sourceJobId: string },
  id: string,
  createdAt: string,
): typeof relayDeliveryAttempts.$inferInsert {
  return {
    id,
    createdAt,
    userId: input.userId,
    environmentId: input.environmentId,
    threadId: input.threadId,
    deviceId: input.deviceId,
    kind: input.kind,
    sourceJobId: input.sourceJobId,
    tokenSuffix: input.token?.slice(-8) ?? null,
    apnsStatus: input.apnsStatus ?? null,
    apnsReason: input.apnsReason ?? null,
    apnsId: input.apnsId ?? null,
    transportError: input.transportError ?? null,
  };
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const random = yield* SecureRandom.SecureRandom;

  const isExpiredClaim = (claimedAt: string | null, now: DateTime.DateTime) => {
    if (claimedAt === null) {
      return true;
    }
    return Option.match(DateTime.make(claimedAt), {
      onNone: () => true,
      onSome: (dateTime) =>
        now.epochMilliseconds - dateTime.epochMilliseconds >=
        SOURCE_JOB_CLAIM_LEASE_MINUTES * 60 * 1_000,
    });
  };

  return DeliveryAttempts.of({
    claimSourceJob: Effect.fn("relay.delivery_attempts.claim_source_job")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.delivery.kind": input.kind,
        "relay.delivery.job_id": input.sourceJobId,
        ...(input.deviceId ? { "relay.mobile.device_id": input.deviceId } : {}),
        ...(input.environmentId ? { "relay.environment_id": input.environmentId } : {}),
        ...(input.threadId ? { "relay.thread_id": input.threadId } : {}),
      });
      return yield* Effect.gen(function* () {
        const id = input.attemptId ?? (yield* random.uuidV4());
        const now = yield* DateTime.now;
        const createdAt = DateTime.formatIso(now);
        const inserted = yield* db
          .insert(relayDeliveryAttempts)
          .values(insertValues(input, id, createdAt))
          .onConflictDoNothing({ target: relayDeliveryAttempts.sourceJobId })
          .returning({ id: relayDeliveryAttempts.id });
        if (inserted.length > 0) {
          return "claimed";
        }

        const existing = yield* db
          .select({
            createdAt: relayDeliveryAttempts.createdAt,
            apnsStatus: relayDeliveryAttempts.apnsStatus,
            apnsReason: relayDeliveryAttempts.apnsReason,
            apnsId: relayDeliveryAttempts.apnsId,
            transportError: relayDeliveryAttempts.transportError,
          })
          .from(relayDeliveryAttempts)
          .where(eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId))
          .limit(1);
        const row = existing[0];
        if (!row) {
          return "in_flight";
        }
        if (
          row.apnsStatus !== null ||
          row.apnsReason !== null ||
          row.apnsId !== null ||
          row.transportError !== null
        ) {
          return "completed";
        }
        if (!isExpiredClaim(row.createdAt, now)) {
          return "in_flight";
        }

        const reclaimed = yield* db
          .update(relayDeliveryAttempts)
          .set({ id, createdAt })
          .where(
            and(
              eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId),
              eq(relayDeliveryAttempts.createdAt, row.createdAt),
              pendingAttempt,
            ),
          )
          .returning({ id: relayDeliveryAttempts.id });
        return reclaimed.length > 0 ? "claimed" : "in_flight";
      }).pipe(
        Effect.mapError(
          (cause) =>
            new DeliveryAttemptRecordPersistenceError({
              operation: "claim-source-job",
              sourceJobId: input.sourceJobId,
              userId: input.userId,
              environmentId: input.environmentId,
              threadId: input.threadId,
              deviceId: input.deviceId,
              kind: input.kind,
              cause,
            }),
        ),
      );
    }),
    releaseUnsent: Effect.fn("relay.delivery_attempts.release_unsent")(function* (input) {
      yield* db
        .delete(relayDeliveryAttempts)
        .where(
          and(
            eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId),
            eq(relayDeliveryAttempts.id, input.attemptId),
            pendingAttempt,
          ),
        )
        .pipe(
          Effect.tapError(() => Effect.logWarning("Failed to release unsent APNs attempt", input)),
          // A stranded claim lasts ten minutes, longer than all five queue retries.
          // Back off for 25.4 seconds in total, within one 30-second retry interval.
          Effect.retry({ ...deliveryWriteRetry, times: 7 }),
          Effect.catch(() =>
            Effect.logError("Unsent APNs attempt still reserved after retries", input),
          ),
        );
    }),
    completeSourceJob: Effect.fn("relay.delivery_attempts.complete_source_job")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": input.sourceJobId });
      // Only unindexed columns change, so with the table's fillfactor headroom this stays a HOT update.
      yield* db
        .update(relayDeliveryAttempts)
        .set({
          apnsStatus: input.apnsStatus ?? null,
          apnsReason: input.apnsReason ?? null,
          apnsId: input.apnsId ?? null,
          transportError: input.transportError ?? null,
        })
        .where(eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId))
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeliveryAttemptRecordPersistenceError({
                operation: "complete-source-job",
                sourceJobId: input.sourceJobId,
                userId: null,
                environmentId: null,
                threadId: null,
                deviceId: null,
                kind: null,
                cause,
              }),
          ),
        );
    }),
    pruneExpired: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { minutes: DELIVERY_ATTEMPT_RETENTION_MINUTES }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.delivery_attempts_prune.before": before });
      const startedMs = yield* Clock.currentTimeMillis;
      let deleted = 0;
      let caughtUp = false;
      while (true) {
        const batchStartedMs = yield* Clock.currentTimeMillis;
        const rows = yield* db
          .delete(relayDeliveryAttempts)
          .where(
            inArray(
              relayDeliveryAttempts.sourceJobId,
              // The Worker's db is a proxy whose builders render as nothing inside another query.
              new QueryBuilder()
                .select({ sourceJobId: relayDeliveryAttempts.sourceJobId })
                .from(relayDeliveryAttempts)
                .where(lt(relayDeliveryAttempts.createdAt, before))
                .limit(DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE),
            ),
          )
          .returning({ sourceJobId: relayDeliveryAttempts.sourceJobId });
        deleted += rows.length;
        caughtUp = rows.length < DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE;
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          caughtUp ||
          nowMs - batchStartedMs >= PRUNE_SLOW_BATCH_MS ||
          nowMs - startedMs >= PRUNE_TIME_LIMIT_MS
        ) {
          break;
        }
        yield* Effect.sleep(PRUNE_BATCH_PAUSE_MS);
      }
      yield* Effect.annotateCurrentSpan({
        "relay.delivery_attempts_prune.deleted": deleted,
        "relay.delivery_attempts_prune.caught_up": caughtUp,
      });
      return deleted;
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DeliveryAttemptRecordPersistenceError({
            operation: "prune-expired",
            sourceJobId: null,
            userId: null,
            environmentId: null,
            threadId: null,
            deviceId: null,
            kind: null,
            cause,
          }),
      ),
      Effect.withSpan("relay.delivery_attempts.prune_expired"),
    ),
  });
});

export const layer = Layer.effect(DeliveryAttempts, make);
