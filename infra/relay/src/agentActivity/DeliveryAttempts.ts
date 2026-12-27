import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
      input: DeliveryAttemptInput & { readonly sourceJobId: string },
    ) => Effect.Effect<DeliverySourceJobClaimResult, DeliveryAttemptRecordPersistenceError>;
    readonly completeSourceJob: (
      input: DeliveryAttemptCompletionInput,
    ) => Effect.Effect<void, DeliveryAttemptRecordPersistenceError>;
    /** Delete attempts claimed before the retention period; returns how many were removed. */
    readonly pruneExpired: Effect.Effect<number, DeliveryAttemptRecordPersistenceError>;
  }
>()("t3code-relay/agentActivity/DeliveryAttempts") {}

const SOURCE_JOB_CLAIM_LEASE_MINUTES = 10;
// Covers both 10s APNs stages, but lets a queue retry recover after a crashed consumer.
const DEVICE_CLAIM_LEASE_SECONDS = 60;
const unfinished = and(
  isNull(relayDeliveryAttempts.apnsStatus),
  isNull(relayDeliveryAttempts.apnsReason),
  isNull(relayDeliveryAttempts.apnsId),
  isNull(relayDeliveryAttempts.transportError),
);
export const DELIVERY_ATTEMPT_RETENTION_DAYS = 1;
export const DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE = 5_000;
// Caps each cron run so draining the pre-retention backlog cannot monopolize the database.
export const DELIVERY_ATTEMPT_PRUNE_MAX_BATCHES = 4;

function insertValues(
  input: DeliveryAttemptInput,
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
    sourceJobId: input.sourceJobId ?? null,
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
      const { userId, deviceId, kind } = input;
      const liveActivity = kind === "live_activity_update" || kind === "live_activity_end";
      const claim = Effect.gen(function* () {
        let deviceBusy = false;
        // Serialize admission only. The unfinished attempt holds the device across the HTTP call.
        if (liveActivity && userId !== null && deviceId !== null) {
          yield* db.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`apns:${userId}:${deviceId}`}, 0))`,
          );
          const cutoff = DateTime.subtract(yield* DateTime.now, {
            seconds: DEVICE_CLAIM_LEASE_SECONDS,
          });
          const [busy] = yield* db
            .select({ id: relayDeliveryAttempts.id })
            .from(relayDeliveryAttempts)
            .where(
              and(
                eq(relayDeliveryAttempts.userId, userId),
                eq(relayDeliveryAttempts.deviceId, deviceId),
                inArray(relayDeliveryAttempts.kind, ["live_activity_update", "live_activity_end"]),
                gt(relayDeliveryAttempts.createdAt, DateTime.formatIso(cutoff)),
                unfinished,
              ),
            )
            .limit(1);
          deviceBusy = busy !== undefined;
        }
        const now = yield* DateTime.now;
        const createdAt = DateTime.formatIso(now);
        if (!deviceBusy) {
          const id = yield* random.uuidV4();
          const inserted = yield* db
            .insert(relayDeliveryAttempts)
            .values(insertValues(input, id, createdAt))
            .onConflictDoNothing({ target: relayDeliveryAttempts.sourceJobId })
            .returning({ id: relayDeliveryAttempts.id });
          if (inserted.length > 0) {
            return "claimed";
          }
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
        if (deviceBusy || !isExpiredClaim(row.createdAt, now)) {
          return "in_flight";
        }

        const reclaimed = yield* db
          .update(relayDeliveryAttempts)
          .set({
            createdAt,
          })
          .where(
            and(
              eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId),
              eq(relayDeliveryAttempts.createdAt, row.createdAt),
              unfinished,
            ),
          )
          .returning({ id: relayDeliveryAttempts.id });
        return reclaimed.length > 0 ? "claimed" : "in_flight";
      });
      return yield* (liveActivity ? db.$client.withTransaction(claim) : claim).pipe(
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
        DateTime.subtract(yield* DateTime.now, { days: DELIVERY_ATTEMPT_RETENTION_DAYS }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.delivery_attempts_prune.before": before });
      let deleted = 0;
      for (let batch = 0; batch < DELIVERY_ATTEMPT_PRUNE_MAX_BATCHES; batch += 1) {
        const rows = yield* db
          .delete(relayDeliveryAttempts)
          .where(
            inArray(
              relayDeliveryAttempts.id,
              // The Worker's db is a proxy whose builders render as nothing inside another query.
              new QueryBuilder()
                .select({ id: relayDeliveryAttempts.id })
                .from(relayDeliveryAttempts)
                .where(lt(relayDeliveryAttempts.createdAt, before))
                .limit(DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE),
            ),
          )
          .returning({ id: relayDeliveryAttempts.id });
        deleted += rows.length;
        if (rows.length < DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE) break;
      }
      yield* Effect.annotateCurrentSpan({ "relay.delivery_attempts_prune.deleted": deleted });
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
