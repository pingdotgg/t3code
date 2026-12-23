import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { and, eq, lt, sql } from "drizzle-orm";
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

  // Workers from before `relay_delivery_claims` only see this table, so a claim must win here too.
  // Delete it, and the matching completion below, once no such Worker can come back.
  const claimLegacy = Effect.fnUntraced(function* (input: {
    readonly sourceJobId: string;
    readonly now: string;
    readonly leaseExpiredBefore: string;
  }) {
    const noOutcome = sql`${relayDeliveryAttempts.apnsStatus} is null and ${relayDeliveryAttempts.apnsReason} is null and ${relayDeliveryAttempts.apnsId} is null and ${relayDeliveryAttempts.transportError} is null`;
    const claimed = yield* db
      .insert(relayDeliveryAttempts)
      .values({
        id: input.sourceJobId,
        createdAt: input.now,
        kind: "claim",
        sourceJobId: input.sourceJobId,
      })
      .onConflictDoUpdate({
        target: relayDeliveryAttempts.sourceJobId,
        set: { createdAt: input.now },
        setWhere: sql`${noOutcome} and ${relayDeliveryAttempts.createdAt} <= ${input.leaseExpiredBefore}`,
      })
      .returning({ id: relayDeliveryAttempts.id });
    if (claimed.length > 0) return "claimed";
    const pending = yield* db
      .select({ id: relayDeliveryAttempts.id })
      .from(relayDeliveryAttempts)
      .where(and(eq(relayDeliveryAttempts.sourceJobId, input.sourceJobId), noOutcome));
    return pending.length > 0 ? "in_flight" : "completed";
  });

  return DeliveryAttempts.of({
    claimSourceJob: Effect.fn("relay.delivery_attempts.claim_source_job")(
      function* (sourceJobId) {
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": sourceJobId });
        const startedAt = yield* DateTime.now;
        const now = DateTime.formatIso(startedAt);
        const leaseExpiredBefore = DateTime.formatIso(
          DateTime.subtract(startedAt, { minutes: SOURCE_JOB_CLAIM_LEASE_MINUTES }),
        );
        const legacy = yield* claimLegacy({ sourceJobId, now, leaseExpiredBefore });
        if (legacy !== "claimed") return legacy;

        const claimed = yield* db
          .insert(relayDeliveryClaims)
          .values({ sourceJobId, claimedAt: now })
          .onConflictDoUpdate({
            target: relayDeliveryClaims.sourceJobId,
            set: { claimedAt: now },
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
        yield* db
          .update(relayDeliveryAttempts)
          .set({ apnsReason: "completed" })
          .where(eq(relayDeliveryAttempts.sourceJobId, sourceJobId));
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
