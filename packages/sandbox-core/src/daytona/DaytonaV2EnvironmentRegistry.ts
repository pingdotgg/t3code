import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  EnvironmentSandboxRegistry,
  EnvironmentSandboxRegistryError,
} from "../wake/SandboxWakeWorker.ts";
import { DaytonaV2SandboxPool } from "./DaytonaV2SandboxPool.ts";
import {
  DAYTONA_V2_ENVIRONMENT_LABEL,
  DAYTONA_V2_PROVIDER_KIND,
} from "./DaytonaV2SandboxProvider.ts";

const GONE_STATUSES = new Set(["deleting", "deleted", "lost"]);

/**
 * Resolves a T3 Connect environment to the Daytona v2 sandbox that the provider labelled with
 * its environment id, so the wake worker needs no mapping table of its own.
 */
export const layer = (providerInstanceId: string) =>
  Layer.effect(
    EnvironmentSandboxRegistry,
    Effect.gen(function* () {
      const pool = yield* DaytonaV2SandboxPool;
      return EnvironmentSandboxRegistry.of({
        findByEnvironment: Effect.fn("DaytonaV2EnvironmentRegistry.findByEnvironment")(
          function* (target) {
            const { client, runtimeContext } = yield* pool.resolve(providerInstanceId);
            const page = yield* client
              .search({ labels: { [DAYTONA_V2_ENVIRONMENT_LABEL]: target.environmentId } })
              .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
            const sandbox = page.sandboxes.find((s) => !GONE_STATUSES.has(s.status));
            return sandbox === undefined
              ? Option.none()
              : Option.some({
                  providerKind: DAYTONA_V2_PROVIDER_KIND,
                  providerInstanceId,
                  externalId: sandbox.id,
                });
          },
          (effect, target) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new EnvironmentSandboxRegistryError({
                    environmentId: target.environmentId,
                    cause,
                  }),
              ),
            ),
        ),
      });
    }),
  );
