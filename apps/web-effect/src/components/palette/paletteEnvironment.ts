import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as EnvironmentServices from "../../services/EnvironmentServices.ts";

/** Runs an effect against one environment's services; the primary's are the app root's. */
export const makeInEnvironment = Effect.gen(function* () {
  const root = yield* Effect.context<EnvironmentServices.EnvironmentServiceSet>();
  const environments = yield* EnvironmentServices.EnvironmentServices;
  return <A, E>(
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E, EnvironmentServices.EnvironmentServiceSet>,
  ): Effect.Effect<A, E> =>
    Effect.flatMap(environments.primaryId, (primaryId) =>
      environmentId === primaryId
        ? Effect.provide(effect, root)
        : Effect.provide(effect, environments.get(environmentId)),
    );
});
