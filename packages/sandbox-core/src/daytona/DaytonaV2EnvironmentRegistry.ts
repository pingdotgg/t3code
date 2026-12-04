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
  DAYTONA_V2_OWNER_LABEL,
  DAYTONA_V2_PROVIDER_KIND,
} from "./DaytonaV2SandboxProvider.ts";

const GONE_STATUSES = new Set(["deleting", "deleted", "lost"]);

/**
 * Resolves a T3 Connect environment to the Daytona v2 sandbox labelled with its environment id
 * and with the calling account, so the wake worker needs no mapping table of its own. Another
 * account that links the same environment id finds nothing.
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
            const labels = {
              [DAYTONA_V2_ENVIRONMENT_LABEL]: target.environmentId,
              [DAYTONA_V2_OWNER_LABEL]: target.userId,
            };
            const page = yield* client
              .search({ labels })
              .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
            // Checked here as well: how the search combines several labels is Daytona's rule,
            // and ownership must not depend on it.
            const sandbox = page.sandboxes.find(
              (s) =>
                !GONE_STATUSES.has(s.status) &&
                Object.entries(labels).every(([key, value]) => s.labels?.[key] === value),
            );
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
