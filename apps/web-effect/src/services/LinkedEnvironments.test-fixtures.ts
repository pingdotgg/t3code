import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { LinkedEnvironments } from "./LinkedEnvironments.ts";

/** Tests: each environment's linked machines, by name; others link to none. */
export const makeMemory = (
  links: ReadonlyMap<EnvironmentId, ReadonlyMap<EnvironmentId, string>> = new Map(),
) =>
  Layer.succeed(
    LinkedEnvironments,
    LinkedEnvironments.of({
      names: Effect.fn("LinkedEnvironments.names")(function* (environmentId) {
        return yield* Effect.succeed(links.get(environmentId) ?? new Map<EnvironmentId, string>());
      }),
    }),
  );

export const layerMemory = makeMemory();
