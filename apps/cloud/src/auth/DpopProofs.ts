import {
  DPOP_MAX_CLOCK_SKEW_SECONDS,
  DpopVerificationFailureCode,
  verifyDpopProof,
} from "@t3tools/shared/dpop";
import { lt } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as CloudDb from "../db.ts";
import { dpopProofs } from "../persistence/schema.ts";

export const DpopProofFailureCode = Schema.Union([
  DpopVerificationFailureCode,
  Schema.Literal("replayed"),
]);
export type DpopProofFailureCode = typeof DpopProofFailureCode.Type;

export class DpopProofRejected extends Schema.TaggedError<DpopProofRejected>()(
  "DpopProofRejected",
  { code: DpopProofFailureCode },
) {
  override get message(): string {
    return `DPoP proof rejected: ${this.code}`;
  }
}

export class DpopProofs extends Context.Service<
  DpopProofs,
  {
    /** Returns the proof key's thumbprint. */
    readonly verifyAndConsume: (input: {
      readonly proof: string | undefined;
      readonly method: string;
      readonly url: string;
      readonly expectedThumbprint?: string;
      readonly expectedAccessToken?: string;
    }) => Effect.Effect<string, DpopProofRejected | CloudDb.CloudDbError>;
    /** Spends any signed proof's `jti` once. False when it was spent before. */
    readonly consume: (input: {
      readonly thumbprint: string;
      readonly jti: string;
      readonly iat: number;
      readonly expiresAtEpochSeconds: number;
    }) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    readonly pruneExpired: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/auth/DpopProofs") {}

export const layer = Layer.effect(
  DpopProofs,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;

    const consume: DpopProofs["Service"]["consume"] = Effect.fn("DpopProofs.consume")(function* ({
      expiresAtEpochSeconds,
      ...proof
    }) {
      const expiresAt = DateTime.toDateUtc(DateTime.makeUnsafe(expiresAtEpochSeconds * 1_000));
      const inserted = yield* db.run("consume-proof", (tx) =>
        tx
          .insert(dpopProofs)
          .values({ ...proof, expiresAt })
          .onConflictDoNothing()
          .returning({ jti: dpopProofs.jti }),
      );
      return inserted.length > 0;
    });

    return DpopProofs.of({
      consume,
      verifyAndConsume: Effect.fn("DpopProofs.verifyAndConsume")(function* (input) {
        const now = yield* DateTime.now;
        const result = verifyDpopProof({
          ...input,
          nowEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
        });
        if (!result.ok) {
          yield* Effect.logWarning("DPoP proof rejected", {
            code: result.code,
            reason: result.reason,
            method: input.method,
            url: input.url,
          });
          return yield* new DpopProofRejected({ code: result.code });
        }
        const consumed = yield* consume({
          thumbprint: result.thumbprint,
          jti: result.jti,
          iat: result.iat,
          // The time check floors the clock to seconds, so the proof passes until the end of its
          // last second.
          expiresAtEpochSeconds: result.iat + DPOP_MAX_CLOCK_SKEW_SECONDS + 1,
        });
        if (!consumed) return yield* new DpopProofRejected({ code: "replayed" });
        return result.thumbprint;
      }),
      pruneExpired: Effect.gen(function* () {
        const now = DateTime.toDateUtc(yield* DateTime.now);
        yield* db.run("prune-proofs", (tx) =>
          tx.delete(dpopProofs).where(lt(dpopProofs.expiresAt, now)),
        );
      }).pipe(Effect.withSpan("DpopProofs.pruneExpired")),
    });
  }),
);
