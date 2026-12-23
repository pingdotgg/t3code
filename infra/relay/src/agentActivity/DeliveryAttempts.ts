import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { lt } from "drizzle-orm";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { relayDeliveryAttempts, relayDeliveryClaims } from "../persistence/schema.ts";

export class DeliveryAttemptRecordPersistenceError extends Schema.TaggedError<DeliveryAttemptRecordPersistenceError>()(
  "DeliveryAttemptRecordPersistenceError",
  {
    operation: Schema.Literals(["claim-source-job", "prune-expired"]),
    sourceJobId: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist APNs delivery attempt during ${this.operation}.`;
  }
}

export class DeliveryAttempts extends Context.Service<
  DeliveryAttempts,
  {
    /**
     * True for the first caller only. A claim is never released: a job whose Worker died after
     * claiming it is dropped, because sending it again could alert twice.
     */
    readonly claimSourceJob: (
      sourceJobId: string,
    ) => Effect.Effect<boolean, DeliveryAttemptRecordPersistenceError>;
    /** Deletes claims whose jobs expired long ago; returns how many were removed. */
    readonly pruneExpired: Effect.Effect<number, DeliveryAttemptRecordPersistenceError>;
  }
>()("t3code-relay/agentActivity/DeliveryAttempts") {}

// Must outlast a job's signed lifetime (10 minutes), after which a redelivery is rejected anyway.
const DELIVERY_CLAIM_RETENTION_MINUTES = 30;

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return DeliveryAttempts.of({
    claimSourceJob: Effect.fn("relay.delivery_attempts.claim_source_job")(
      function* (sourceJobId) {
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": sourceJobId });
        const claimedAt = DateTime.formatIso(yield* DateTime.now);
        // Workers from before `relay_delivery_claims` only see this table, and read any outcome as
        // completed. Delete this insert once no such Worker can come back.
        const legacy = yield* db
          .insert(relayDeliveryAttempts)
          .values({
            id: sourceJobId,
            createdAt: claimedAt,
            kind: "claim",
            sourceJobId,
            apnsReason: "claimed",
          })
          .onConflictDoNothing({ target: relayDeliveryAttempts.sourceJobId })
          .returning({ id: relayDeliveryAttempts.id });
        if (legacy.length === 0) return false;

        const claimed = yield* db
          .insert(relayDeliveryClaims)
          .values({ sourceJobId, claimedAt })
          .onConflictDoNothing()
          .returning({ sourceJobId: relayDeliveryClaims.sourceJobId });
        return claimed.length > 0;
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
    pruneExpired: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { minutes: DELIVERY_CLAIM_RETENTION_MINUTES }),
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
