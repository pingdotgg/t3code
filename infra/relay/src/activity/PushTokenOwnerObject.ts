import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

import * as PushTokenOwnerStore from "./PushTokenOwnerStore.ts";

export interface TokenClaim {
  readonly holder: PushTokenOwnerStore.TokenHolder;
  readonly registeredAt: number;
}

export interface TokenRelease {
  readonly holder: PushTokenOwnerStore.TokenHolder;
  readonly releasedAt: number;
}

/** Decides which account and device one push token belongs to. Named by the token's digest. */
export class PushTokenOwnerObject extends Cloudflare.DurableObject<
  PushTokenOwnerObject,
  {
    /** False when the token has a later holder. */
    readonly claim: (claim: TokenClaim) => Effect.Effect<boolean, never, Alchemy.RuntimeContext>;
    readonly release: (release: TokenRelease) => Effect.Effect<void, never, Alchemy.RuntimeContext>;
    readonly isHeldBy: (
      holder: PushTokenOwnerStore.TokenHolder,
    ) => Effect.Effect<boolean, never, Alchemy.RuntimeContext>;
  }
>()("PushTokenOwnerObject") {}

export const layer = PushTokenOwnerObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(PushTokenOwnerStore.migrate);
      return {
        claim: Effect.fn("relay.push_token_owner.claim")((claim: TokenClaim) =>
          run(PushTokenOwnerStore.claim(claim)),
        ),
        release: Effect.fn("relay.push_token_owner.release")((release: TokenRelease) =>
          run(PushTokenOwnerStore.release(release)),
        ),
        isHeldBy: Effect.fn("relay.push_token_owner.is_held_by")((holder) =>
          run(PushTokenOwnerStore.isHeldBy(holder)),
        ),
      };
    });
  }),
);
