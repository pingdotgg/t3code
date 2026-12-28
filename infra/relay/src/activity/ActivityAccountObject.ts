import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { AccountCopy, AppliedCopy } from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";
import * as PushTokenOwnerObject from "./PushTokenOwnerObject.ts";
import {
  observePublish,
  type PublishComparison,
  type PublishObservation,
} from "./shadowPublish.ts";
import { claimDeviceTokens, releaseDroppedTokens } from "./tokenClaims.ts";

const PRUNE_INTERVAL_MS = 60 * 60_000;

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

/** One Clerk account's agent activity. */
export class ActivityAccountObject extends Cloudflare.DurableObject<
  ActivityAccountObject,
  {
    readonly applyCopy: (userId: string, copy: AccountCopy) => Call<AppliedCopy>;
    readonly observePublish: (observation: PublishObservation) => Call<PublishComparison>;
  }
>()("ActivityAccountObject") {}

export const layer = ActivityAccountObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const owners = yield* PushTokenOwnerObject.PushTokenOwnerObject;
    // Only the per-object inner Effect may access storage.
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(ActivityAccountStore.migrate);

      const schedulePrune = Effect.gen(function* () {
        if ((yield* state.storage.getAlarm()) !== null) return;
        yield* state.storage.setAlarm((yield* Clock.currentTimeMillis) + PRUNE_INTERVAL_MS);
      });

      return {
        applyCopy: Effect.fn("relay.activity_account.apply_copy")(function* (
          userId: string,
          copy: AccountCopy,
        ) {
          const after = copy.state?.devices ?? [];
          // Before the copy is stored, so a failure here is repeated with it.
          yield* releaseDroppedTokens({
            userId,
            before: yield* run(ActivityAccountStore.devices),
            after,
            release: (digest, release) => owners.getByName(digest).release(release),
          });
          const generation = yield* run(ActivityAccountStore.applyCopy(copy));
          const { refused } = yield* claimDeviceTokens({
            userId,
            devices: after,
            claim: (digest, claim) => owners.getByName(digest).claim(claim),
          });
          yield* Effect.annotateCurrentSpan({ "relay.activity_shadow.tokens_refused": refused });
          if (copy.state !== null) yield* schedulePrune;
          return { generation };
        }),
        observePublish: Effect.fn("relay.activity_account.observe_publish")(function* (
          observation: PublishObservation,
        ) {
          const comparison = yield* run(observePublish(observation));
          if (comparison.status === "compared") yield* schedulePrune;
          return comparison;
        }),
        alarm: () =>
          run(ActivityAccountStore.pruneThreads).pipe(
            Effect.flatMap((left) => (left ? schedulePrune : Effect.void)),
            Effect.withSpan("relay.activity_account.prune", { root: true }),
          ),
      };
    });
  }),
);
