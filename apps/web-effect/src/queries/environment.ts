import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as EnvironmentServices from "../services/EnvironmentServices.ts";

/**
 * Routes a fetch to the environment its args name, since one query cache serves them all. `R` is
 * what the fetch uses, read at Layer build: the primary's are the root's own, and another
 * environment's come from `EnvironmentServices`, held while the fetch runs.
 */
export const environmentRouter = <R extends EnvironmentServices.EnvironmentServiceSet>() =>
  Effect.map(
    Effect.context<R | EnvironmentServices.EnvironmentServices>(),
    (context) =>
      ({
        stream: <A, E>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          EnvironmentServices.streamInEnvironment(environmentId)(stream).pipe(
            Stream.provideContext(context),
          ),
        effect: <A, E>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          EnvironmentServices.inEnvironment(environmentId)(effect).pipe(
            Effect.provideContext(context),
          ),
      }) as const,
  );
