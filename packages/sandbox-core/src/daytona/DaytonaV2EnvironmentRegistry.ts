import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SANDBOX_ENVIRONMENT_LABEL, SANDBOX_OWNER_LABEL } from "../bootstrap/sandboxBlueprint.ts";
import {
  EnvironmentSandboxRegistry,
  EnvironmentSandboxRegistryError,
} from "../wake/SandboxWakeWorker.ts";
import type { DaytonaV2Sandboxes } from "./DaytonaV2SandboxProvisioner.ts";

const GONE_STATUSES = new Set(["deleting", "deleted", "lost"]);

/**
 * Finds the Daytona v2 sandbox labelled with an environment id and with the calling account, so
 * the wake worker needs no mapping table of its own. Another account that links the same
 * environment id finds nothing.
 */
export const layer = ({ client, runtimeContext }: DaytonaV2Sandboxes) =>
  Layer.succeed(
    EnvironmentSandboxRegistry,
    EnvironmentSandboxRegistry.of({
      hasSandbox: Effect.fn("DaytonaV2EnvironmentRegistry.hasSandbox")(
        function* (target) {
          const labels = {
            [SANDBOX_ENVIRONMENT_LABEL]: target.environmentId,
            [SANDBOX_OWNER_LABEL]: target.userId,
          };
          const page = yield* client
            .search({ labels })
            .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
          // Checked here as well: how the search combines several labels is Daytona's rule,
          // and ownership must not depend on it.
          return page.sandboxes.some(
            (s) =>
              !GONE_STATUSES.has(s.status) &&
              Object.entries(labels).every(([key, value]) => s.labels?.[key] === value),
          );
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
    }),
  );
