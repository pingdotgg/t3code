import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { lt } from "drizzle-orm";

import {
  DPOP_MAX_CLOCK_SKEW_SECONDS,
  DpopVerificationFailureCode,
  verifyDpopProof,
} from "@t3tools/shared/dpop";
import * as RelayDb from "../db.ts";
import { relayDpopProofs } from "../persistence/schema.ts";

export class DpopProofReplayPersistenceError extends Schema.TaggedError<DpopProofReplayPersistenceError>()(
  "DpopProofReplayPersistenceError",
  {
    operation: Schema.Literals(["consume", "prune-expired"]),
    thumbprint: Schema.optionalKey(Schema.String),
    jti: Schema.optionalKey(Schema.String),
    iat: Schema.optionalKey(Schema.Number),
    expiresBefore: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist DPoP proof replay state during '${this.operation}'`;
  }
}

export const DpopProofFailureCode = Schema.Union([
  DpopVerificationFailureCode,
  Schema.Literal("replayed"),
]);
export type DpopProofFailureCode = typeof DpopProofFailureCode.Type;

export class DpopProofRejected extends Schema.TaggedError<DpopProofRejected>()(
  "DpopProofRejected",
  {
    code: DpopProofFailureCode,
  },
) {
  override get message(): string {
    return `DPoP proof rejected: ${this.code}`;
  }
}

interface DpopProofInput {
  readonly proof: string | undefined;
  readonly method: string;
  readonly url: string;
  readonly expectedThumbprint?: string;
  readonly expectedAccessToken?: string;
  readonly now: DateTime.DateTime;
}

/** A proof that passed every check except whether it was used before. */
export interface VerifiedDpopProof {
  readonly thumbprint: string;
  readonly jti: string;
  readonly iat: number;
  readonly expiresAt: DateTime.DateTime;
}

export class DpopProofReplay extends Context.Service<
  DpopProofReplay,
  {
    /** Leaves the proof unspent: the caller must `spend` it before returning anything it guards. */
    readonly verify: (input: DpopProofInput) => Effect.Effect<VerifiedDpopProof, DpopProofRejected>;
    /** Fails when the proof was already spent, or expired since it was verified. */
    readonly spend: (
      proof: VerifiedDpopProof,
    ) => Effect.Effect<void, DpopProofRejected | DpopProofReplayPersistenceError>;
    readonly verifyAndConsume: (
      input: DpopProofInput,
    ) => Effect.Effect<string, DpopProofRejected | DpopProofReplayPersistenceError>;
    readonly consume: (input: {
      readonly thumbprint: string;
      readonly jti: string;
      readonly iat: number;
      readonly expiresAt: DateTime.DateTime;
    }) => Effect.Effect<boolean, DpopProofReplayPersistenceError>;
    readonly pruneExpired: Effect.Effect<void, DpopProofReplayPersistenceError>;
  }
>()("t3code-relay/auth/DpopProofs/DpopProofReplay") {}

// How long a recorded proof outlives its expiry. Far longer than a relay request can run, so a slow
// write cannot outlive its cleanup. Stored in `expires_at` so that every version's cleanup keeps the
// row, and subtracted in this one's for rows stored without it.
const RECORDED_PROOF_RETENTION = { seconds: 60 } as const;

/** Fits the `jti` column. */
const MAX_PROOF_JTI_LENGTH = 255;

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  const consume: DpopProofReplay["Service"]["consume"] = Effect.fn("relay.dpop_proofs.consume")(
    function* (input) {
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const inserted = yield* db
        .insert(relayDpopProofs)
        .values({
          thumbprint: input.thumbprint,
          jti: input.jti,
          iat: input.iat,
          expiresAt: DateTime.formatIso(DateTime.add(input.expiresAt, RECORDED_PROOF_RETENTION)),
          createdAt,
        })
        .onConflictDoNothing()
        .returning({ jti: relayDpopProofs.jti })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DpopProofReplayPersistenceError({
                operation: "consume",
                thumbprint: input.thumbprint,
                jti: input.jti,
                iat: input.iat,
                cause,
              }),
          ),
        );
      return inserted.length > 0;
    },
  );

  const verify: DpopProofReplay["Service"]["verify"] = Effect.fn("relay.dpop_proofs.verify")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.dpop.method": input.method,
        "relay.dpop.expected_thumbprint_present": input.expectedThumbprint !== undefined,
        "relay.dpop.expected_access_token_present": input.expectedAccessToken !== undefined,
      });
      const result = verifyDpopProof({
        proof: input.proof,
        method: input.method,
        url: input.url,
        nowEpochSeconds: Math.floor(input.now.epochMilliseconds / 1_000),
        ...(input.expectedThumbprint ? { expectedThumbprint: input.expectedThumbprint } : {}),
        ...(input.expectedAccessToken ? { expectedAccessToken: input.expectedAccessToken } : {}),
      });
      if (!result.ok) {
        yield* Effect.logWarning("relay dpop proof rejected", {
          code: result.code,
          reason: result.reason,
          method: input.method,
          url: input.url,
          expectedThumbprintPresent: input.expectedThumbprint !== undefined,
          expectedAccessTokenPresent: input.expectedAccessToken !== undefined,
        });
        return yield* new DpopProofRejected({
          code: result.code,
        });
      }
      if (result.jti.length > MAX_PROOF_JTI_LENGTH) {
        return yield* new DpopProofRejected({ code: "invalid_proof" });
      }
      yield* Effect.annotateCurrentSpan({
        "relay.dpop.thumbprint": result.thumbprint,
        "relay.dpop.iat": result.iat,
      });
      return {
        thumbprint: result.thumbprint,
        jti: result.jti,
        iat: result.iat,
        // The time check floors the clock to seconds, so the proof passes until the
        // end of second `iat + DPOP_MAX_CLOCK_SKEW_SECONDS`.
        expiresAt: DateTime.makeUnsafe((result.iat + DPOP_MAX_CLOCK_SKEW_SECONDS + 1) * 1_000),
      };
    },
  );

  const spend: DpopProofReplay["Service"]["spend"] = Effect.fn("relay.dpop_proofs.spend")(
    function* (proof) {
      if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, proof.expiresAt)) {
        return yield* new DpopProofRejected({ code: "time_window" });
      }
      if (yield* consume(proof)) return;
      yield* Effect.logWarning("relay dpop proof replay rejected", {
        thumbprint: proof.thumbprint,
        jti: proof.jti,
        iat: proof.iat,
      });
      return yield* new DpopProofRejected({
        code: "replayed",
      });
    },
  );

  const verifyAndConsume: DpopProofReplay["Service"]["verifyAndConsume"] = Effect.fn(
    "relay.dpop_proofs.verify_and_consume",
  )(function* (input) {
    const proof = yield* verify(input);
    yield* spend(proof);
    return proof.thumbprint;
  });

  const pruneExpired: DpopProofReplay["Service"]["pruneExpired"] = Effect.gen(function* () {
    const before = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, RECORDED_PROOF_RETENTION),
    );
    yield* Effect.annotateCurrentSpan({ "relay.dpop_prune.before": before });
    yield* db
      .delete(relayDpopProofs)
      .where(lt(relayDpopProofs.expiresAt, before))
      .pipe(
        Effect.mapError(
          (cause) =>
            new DpopProofReplayPersistenceError({
              operation: "prune-expired",
              expiresBefore: before,
              cause,
            }),
        ),
      );
  }).pipe(Effect.withSpan("relay.dpop_proofs.prune_expired"));

  return DpopProofReplay.of({
    verify,
    spend,
    verifyAndConsume,
    consume,
    pruneExpired,
  });
});

export const layer = Layer.effect(DpopProofReplay, make);
