import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as PushTokenOwnerStore from "./PushTokenOwnerStore.ts";

export interface TokenClaim {
  readonly holder: PushTokenOwnerStore.TokenHolder;
  readonly registeredAt: number;
}

/** Decides which account and device one push token belongs to. Named by the token's digest. */
export class PushTokenOwnerObject extends Cloudflare.DurableObject<
  PushTokenOwnerObject,
  {
    /** The claim to check before each send, or null when the token has a later holder. */
    readonly claim: (
      claim: TokenClaim,
    ) => Effect.Effect<string | null, never, Alchemy.RuntimeContext>;
  }
>()("PushTokenOwnerObject") {}

export const layer = PushTokenOwnerObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom.pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(PushTokenOwnerStore.migrate);
      return {
        claim: Effect.fn("relay.push_token_owner.claim")(function* (claim: TokenClaim) {
          const newClaimId = yield* random.uuidV4().pipe(Effect.orDie);
          return yield* run(PushTokenOwnerStore.claim({ ...claim, newClaimId }));
        }),
      };
    });
  }),
);
