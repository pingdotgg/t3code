import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { eq, lt, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { relayDeliveryAttempts, relayDeliveryClaims } from "../persistence/schema.ts";

export class DeliveryAttemptRecordPersistenceError extends Schema.TaggedError<DeliveryAttemptRecordPersistenceError>()(
  "DeliveryAttemptRecordPersistenceError",
  {
    operation: Schema.Literals(["claim-source-job", "complete-source-job", "prune-expired"]),
    sourceJobId: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist APNs delivery attempt during ${this.operation}.`;
  }
}

export type DeliverySourceJobClaimResult = "claimed" | "completed" | "in_flight";

export class DeliveryAttempts extends Context.Service<
  DeliveryAttempts,
  {
    readonly claimSourceJob: (
      sourceJobId: string,
    ) => Effect.Effect<DeliverySourceJobClaimResult, DeliveryAttemptRecordPersistenceError>;
    readonly completeSourceJob: (
      sourceJobId: string,
    ) => Effect.Effect<void, DeliveryAttemptRecordPersistenceError>;
    /** Deletes claims whose jobs expired long ago; returns how many were removed. */
    readonly pruneExpired: Effect.Effect<number, DeliveryAttemptRecordPersistenceError>;
  }
>()("t3code-relay/agentActivity/DeliveryAttempts") {}

const SOURCE_JOB_CLAIM_LEASE_MINUTES = 10;
// Must outlast a job's signed lifetime (10 minutes), after which a redelivery is rejected anyway.
const DELIVERY_CLAIM_RETENTION_HOURS = 2;

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  // Jobs claimed before the switch to `relay_delivery_claims` can still be redelivered.
  // Delete this together with the `relay_delivery_attempts` table.
  const legacyClaim = Effect.fnUntraced(function* (sourceJobId: string) {
    const [row] = yield* db
      .select({
        apnsStatus: relayDeliveryAttempts.apnsStatus,
        apnsReason: relayDeliveryAttempts.apnsReason,
        apnsId: relayDeliveryAttempts.apnsId,
        transportError: relayDeliveryAttempts.transportError,
      })
      .from(relayDeliveryAttempts)
      .where(eq(relayDeliveryAttempts.sourceJobId, sourceJobId))
      .limit(1);
    if (!row) return null;
    return Object.values(row).some((value) => value !== null) ? "completed" : "in_flight";
  });

  return DeliveryAttempts.of({
    claimSourceJob: Effect.fn("relay.delivery_attempts.claim_source_job")(
      function* (sourceJobId) {
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": sourceJobId });
        const legacy = yield* legacyClaim(sourceJobId);
        if (legacy !== null) return legacy;

        const now = yield* DateTime.now;
        const leaseExpiredBefore = DateTime.formatIso(
          DateTime.subtract(now, { minutes: SOURCE_JOB_CLAIM_LEASE_MINUTES }),
        );
        const claimed = yield* db
          .insert(relayDeliveryClaims)
          .values({ sourceJobId, claimedAt: DateTime.formatIso(now) })
          .onConflictDoUpdate({
            target: relayDeliveryClaims.sourceJobId,
            set: { claimedAt: DateTime.formatIso(now) },
            setWhere: sql`${relayDeliveryClaims.completedAt} is null and ${relayDeliveryClaims.claimedAt} <= ${leaseExpiredBefore}`,
          })
          .returning({ sourceJobId: relayDeliveryClaims.sourceJobId });
        if (claimed.length > 0) return "claimed";

        const [existing] = yield* db
          .select({ completedAt: relayDeliveryClaims.completedAt })
          .from(relayDeliveryClaims)
          .where(eq(relayDeliveryClaims.sourceJobId, sourceJobId));
        return existing?.completedAt ? "completed" : "in_flight";
      },
      (effect, sourceJobId) =>
        Effect.mapError(
          effect,
          (cause) =>
            new DeliveryAttemptRecordPersistenceError({
              operation: "claim-source-job",
              sourceJobId,
              cause,
            }),
        ),
    ),
    completeSourceJob: Effect.fn("relay.delivery_attempts.complete_source_job")(
      function* (sourceJobId) {
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": sourceJobId });
        yield* db
          .update(relayDeliveryClaims)
          .set({ completedAt: DateTime.formatIso(yield* DateTime.now) })
          .where(eq(relayDeliveryClaims.sourceJobId, sourceJobId));
      },
      (effect, sourceJobId) =>
        Effect.mapError(
          effect,
          (cause) =>
            new DeliveryAttemptRecordPersistenceError({
              operation: "complete-source-job",
              sourceJobId,
              cause,
            }),
        ),
    ),
    pruneExpired: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { hours: DELIVERY_CLAIM_RETENTION_HOURS }),
      );
      const rows = yield* db
        .delete(relayDeliveryClaims)
        .where(lt(relayDeliveryClaims.claimedAt, before))
        .returning({ sourceJobId: relayDeliveryClaims.sourceJobId });
      yield* Effect.annotateCurrentSpan({
        "relay.delivery_attempts_prune.before": before,
        "relay.delivery_attempts_prune.deleted": rows.length,
      });
      return rows.length;
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DeliveryAttemptRecordPersistenceError({
            operation: "prune-expired",
            sourceJobId: null,
            cause,
          }),
      ),
      Effect.withSpan("relay.delivery_attempts.prune_expired"),
    ),
  });
});

export const layer = Layer.effect(DeliveryAttempts, make);
